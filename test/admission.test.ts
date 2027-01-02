// 0.8.2 宿主准入（市场安全披露处置）：/skillmcp-gate/api/* 路由必须先过宿主 connection 服务的连接准入。
// 两代宿主接口不同（与 fleet 的 streamRequestRejection 同一模式）：
//   0.2.x —— webServer.register 不做准入，插件自己调 connection.requestRejection(req) → undefined | 401/403/503
//   0.3.0-rc.1 —— requestRejection 已移除；webServer 先准入再把 Peer 作 handler 第三参传入；也可经 connection.admit() 取判定
// 本文件两层：A. 纯函数 requestAdmission 的三级回退；B. 真跑 apply() 拿到注册的 handler，证明接线（撤掉接线本文件 B 段必红）。
import { describe, it, expect, vi, afterEach } from 'vitest'
import { mkdtempSync, existsSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, requestAdmission } from '../src/index.ts'

const API = '/skillmcp-gate/api'
const STATE = `${API}/state?sessionId=abc`
const HOST = '127.0.0.1:3082'

const mkReq = (over: Record<string, unknown> = {}): any => ({
  method: 'GET',
  url: STATE,
  headers: { host: HOST },
  socket: { destroyed: false },
  ...over,
})
const mkRes = (): any => {
  const res: any = { statusCode: 0, headers: {} as Record<string, string>, body: '', ended: false }
  res.writeHead = (code: number, headers: Record<string, string>) => { res.statusCode = code; res.headers = headers }
  res.end = (body?: string) => { res.body = body ?? ''; res.ended = true }
  return res
}
/** POST 用请求：body 为 async iterable（handler 的 readBody 用 for await 读） */
const postReq = (url: string, body: unknown, headers: Record<string, string> = {}): any => {
  const chunk = Buffer.from(JSON.stringify(body))
  const req = mkReq({ method: 'POST', url, headers: { host: HOST, 'content-type': 'application/json', ...headers } })
  req[Symbol.asyncIterator] = async function* () { yield chunk }
  return req
}

// ── A. 纯函数：三级回退 ──────────────────────────────────────────────
describe('requestAdmission（宿主准入三级回退）', () => {
  it('A1 旧宿主（0.2.x）：requestRejection 单独决定——undefined 放行、401/403/503 原样拒绝、收到原始 req、已准入 Peer 不能绕过', () => {
    const req = mkReq()
    const seen: unknown[] = []
    const legacy = (verdict: number | undefined) => ({ requestRejection: (r: unknown) => { seen.push(r); return verdict } })
    const peer = { principal: { kind: 'owner' } }
    expect(requestAdmission(legacy(undefined), req, undefined)).toBeUndefined()
    expect(requestAdmission(legacy(403), req, undefined)).toBe(403)
    expect(requestAdmission(legacy(401), req, undefined)).toBe(401)
    expect(requestAdmission(legacy(503), req, undefined)).toBe(503)
    expect(seen[0]).toBe(req)
    expect(requestAdmission(legacy(403), req, peer)).toBe(403)
    // 旧宿主上 admit() 不得被咨询（requestRejection 优先）
    const admit = vi.fn(() => ({ rejection: 403 }))
    expect(requestAdmission({ requestRejection: () => undefined, admit }, req, undefined)).toBeUndefined()
    expect(admit).toHaveBeenCalledTimes(0)
  })

  it('A2 新宿主（0.3.0-rc.1）：webServer 已准入的 Peer 放行且 admit() 不被咨询；无 Peer 时 admit() 决定', () => {
    const peer = { principal: { kind: 'owner' } }
    const admit = vi.fn(() => ({ rejection: 403 }))
    expect(requestAdmission({ admit }, mkReq(), peer)).toBeUndefined()
    expect(admit).toHaveBeenCalledTimes(0)
    expect(requestAdmission({ admit: () => ({ rejection: 403 }) }, mkReq(), undefined)).toBe(403)
    expect(requestAdmission({ admit: () => ({ rejection: 401 }) }, mkReq(), null)).toBe(401)
    expect(requestAdmission({ admit: () => ({ rejection: 503 }) }, mkReq(), undefined)).toBe(503)
    expect(requestAdmission({ admit: () => ({ peer }) }, mkReq(), undefined)).toBeUndefined()
  })

  it('A3 admit() 收到的请求事实与宿主围栏读取的字段一致（headers/method/url/socket.destroyed）；缺字段时只传 headers', () => {
    const facts: unknown[] = []
    const admit = (value: unknown) => { facts.push(value); return { rejection: 403 } }
    const req = mkReq()
    requestAdmission({ admit }, req, undefined)
    expect(facts[0]).toEqual({ headers: { host: HOST }, method: 'GET', url: STATE, socket: { destroyed: false } })
    requestAdmission({ admit }, mkReq({ socket: { destroyed: true } }), undefined)
    expect((facts[1] as any).socket.destroyed).toBe(true)
    requestAdmission({ admit }, mkReq({ socket: undefined }), undefined)
    expect(Object.hasOwn(facts[2] as object, 'socket')).toBe(false)
    requestAdmission({ admit }, { headers: {} }, undefined)
    expect(facts[3]).toEqual({ headers: {} })
  })

  it('A4 没有任何宿主准入能力（connection 缺失 / 空对象 / 无这两个方法）→ 403，绝不放行', () => {
    expect(requestAdmission(undefined, mkReq(), undefined)).toBe(403)
    expect(requestAdmission(null, mkReq(), null)).toBe(403)
    expect(requestAdmission({}, mkReq(), undefined)).toBe(403)
    expect(requestAdmission({ requestRejection: 'nope', admit: 42 }, mkReq(), undefined)).toBe(403)
    // admit 返回 null（非对象）视作放行失败以外的情况——函数契约：只有对象且含 rejection 才拒绝；此处验证 null 不抛
    expect(requestAdmission({ admit: () => null }, mkReq(), undefined)).toBeUndefined()
  })
})

// ── B. 穿透：真跑 apply()，拿注册的 handler 发请求 ───────────────────
type Route = { kind: string; path: string; handler: (req: any, res: any, peer?: unknown) => Promise<void> | void }
const setup = async (connection: unknown) => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-admission-'))
  vi.stubEnv('DSH_HOME', dir)
  const storeFile = join(dir, 'skillmcp-gate.json')
  const disposers: Array<() => void> = []
  const routes: Route[] = []
  const snapshot = vi.fn(async () => ({ skills: [], complete: true }))
  const ctx: any = {
    effect: (fn: () => unknown) => { const d = fn(); if (typeof d === 'function') disposers.push(d as () => void); return d },
    get: (name: string) => (name === 'connection' ? connection : undefined),
    on: () => () => {},
    logger: { info() {}, warn() {}, error() {} },
    tools: { getAll: () => [], schemas: () => [] },
    skills: { snapshot, register: () => () => {} },
    agents: { get: () => undefined, list: () => [] },
    webServer: { register: (route: Route) => { routes.push(route); return () => {} } },
  }
  await apply(ctx, { storeFile })
  expect(routes.length).toBe(1)
  expect(routes[0].path).toBe(API)
  return { dir, storeFile, disposers, handler: routes[0].handler, snapshot }
}
const teardown = (s: { dir: string; disposers: Array<() => void> }) => {
  for (const d of s.disposers) { try { d() } catch { /* ignore */ } }
  try { rmSync(s.dir, { recursive: true }) } catch { /* already gone */ }
}
const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  vi.unstubAllEnvs()
})
const run = async (connection: unknown) => {
  const s = await setup(connection)
  cleanups.push(() => teardown(s))
  return s
}

describe('API 路由准入接线（真跑 apply）', () => {
  it('B1 带守卫的替身宿主（admit 放行）：GET /state 正常 200 且进入业务（snapshot 被调用）', async () => {
    const admit = vi.fn(() => ({ peer: { principal: { kind: 'owner' } } }))
    const s = await run({ admit })
    const res = mkRes()
    await s.handler(mkReq(), res, undefined)
    expect(res.statusCode).toBe(200)
    expect((JSON.parse(res.body) as any).sessionId).toBe('abc')
    expect(s.snapshot).toHaveBeenCalled()
    expect(admit).toHaveBeenCalledTimes(1)
  })

  it('B2 未准入请求（admit → 403）：GET /state 403 forbidden，业务未进入；POST /set 同样 403 且 store 未落盘', async () => {
    const s = await run({ admit: () => ({ rejection: 403 }) })
    const res = mkRes()
    await s.handler(mkReq(), res, undefined)
    expect(res.statusCode).toBe(403)
    expect(JSON.parse(res.body)).toEqual({ error: 'forbidden' })
    expect(s.snapshot).toHaveBeenCalledTimes(0)
    const res2 = mkRes()
    await s.handler(postReq(`${API}/set`, { scope: 'global', deniedTools: ['pwsh'] }), res2, undefined)
    expect(res2.statusCode).toBe(403)
    expect(JSON.parse(res2.body)).toEqual({ error: 'forbidden' })
    expect(existsSync(s.storeFile)).toBe(false)
  })

  it('B3 旧宿主形态回归（requestRejection）：放行时 GET/POST 照常（store 落盘）；401/503 原样透出', async () => {
    const seen: unknown[] = []
    const s = await run({ requestRejection: (r: unknown) => { seen.push(r); return undefined } })
    const req = mkReq()
    const res = mkRes()
    await s.handler(req, res, undefined)
    expect(res.statusCode).toBe(200)
    const req2 = postReq(`${API}/set`, { scope: 'global', deniedTools: ['pwsh'] })
    const res2 = mkRes()
    await s.handler(req2, res2, undefined)
    expect(res2.statusCode).toBe(200)
    expect((JSON.parse(res2.body) as any).ok).toBe(true)
    expect(existsSync(s.storeFile)).toBe(true)
    expect(seen).toEqual([req, req2])
    const req3 = mkReq()
    const s401 = await run({ requestRejection: () => 401 })
    const res3 = mkRes()
    await s401.handler(req3, res3, undefined)
    expect(res3.statusCode).toBe(401)
    expect(JSON.parse(res3.body)).toEqual({ error: 'unauthorized' })
    const s503 = await run({ requestRejection: () => 503 })
    const res4 = mkRes()
    await s503.handler(mkReq(), res4, undefined)
    expect(res4.statusCode).toBe(503)
    expect(JSON.parse(res4.body)).toEqual({ error: 'authentication unavailable' })
  })

  it('B4 宿主无 connection 服务（ctx.get → undefined）：即使 host 合法且无跨站标记也 403（信任门不会单独放行）', async () => {
    const s = await run(undefined)
    const res = mkRes()
    await s.handler(mkReq(), res, undefined)
    expect(res.statusCode).toBe(403)
    expect(JSON.parse(res.body)).toEqual({ error: 'forbidden' })
    expect(s.snapshot).toHaveBeenCalledTimes(0)
  })

  it('B5 新宿主形态（0.3.0-rc.1）：webServer 透传已准入 Peer → 放行，admit() 不被咨询', async () => {
    const admit = vi.fn(() => ({ rejection: 403 }))
    const s = await run({ admit })
    const res = mkRes()
    await s.handler(mkReq(), res, { principal: { kind: 'owner' } })
    expect(res.statusCode).toBe(200)
    expect(admit).toHaveBeenCalledTimes(0)
  })

  it('B6 两道门独立：准入放行后，跨站 sec-fetch-site 仍被既有信任门 403（0.5.5 加固不动）', async () => {
    const s = await run({ admit: () => ({ peer: {} }) })
    const res = mkRes()
    await s.handler(mkReq({ headers: { host: HOST, 'sec-fetch-site': 'cross-site' } }), res, undefined)
    expect(res.statusCode).toBe(403)
    expect(JSON.parse(res.body)).toEqual({ error: 'cross-origin request rejected' })
  })
})

// ── C. 0.9.1 信任门：dsh-remote-mobile 1.12.4 网关转发形态 ────────────
// 现场：另一台电脑经 dsh-remote-mobile 的 3081 远程入口访问本机 DSH，右侧栏「Skill & MCP」报
// 「加载失败：state 403」。网关把请求转发到内部核心 127.0.0.1:3080 时（lib/gateway/server.js）：
//   · 恒注入 x-original-host = 原始浏览器 Host（如 192.168.92.99:3081）（L424）
//   · Host 改写为内部回环权威源 127.0.0.1:3080（L425 / L462 / L493 / L521）
//   · 无 Origin 的同源 GET（fetch 的常态）**只**改写 Host，Referer 仍保留外部地址（L520-525）
// → 「Referer 的 authority == Host」必然不成立 → 旧信任门把合法远程流量判成异源 403。
// 本组用例真跑 apply() 拿注册的 handler：既证放行（T1/T2），也证仍拒绝（T3）。
const GW_HOST = '127.0.0.1:3080' // 网关转发后的内部核心 Host
const GW_ORIGIN = 'http://192.168.92.99:3081' // 外部浏览器的 authority
const GW_ORIGIN_HOST = '192.168.92.99:3081' // 浏览器 Host（= 网关注入的 x-original-host）
/** 网关转发的标准头（无 Origin —— 同源 GET fetch 的常态） */
const gwHeaders = (over: Record<string, string> = {}): Record<string, string> => ({
  host: GW_HOST,
  'sec-fetch-site': 'same-origin',
  'x-original-host': GW_ORIGIN_HOST,
  ...over,
})

describe('API 信任门：remote-mobile 网关转发形态（0.9.1）', () => {
  it('C1/T1 网关转发的 GET /state（无 Origin，Referer 为外部地址）→ 200 且进入业务（snapshot 被调用）', async () => {
    const s = await run({ admit: () => ({ peer: { principal: { kind: 'owner' } } }) })
    const res = mkRes()
    await s.handler(mkReq({ headers: gwHeaders({ referer: `${GW_ORIGIN}/` }) }), res, undefined)
    expect(res.statusCode).toBe(200)
    expect((JSON.parse(res.body) as any).sessionId).toBe('abc')
    expect(s.snapshot).toHaveBeenCalled()
  })

  it('C2/T2 网关转发形态的变体（外部 Origin / 混合改写 / 回环变体 / POST 落盘）→ 200', async () => {
    const s = await run({ admit: () => ({ peer: {} }) })

    // (a) 带外部 Origin（浏览器跨源写请求才有 Origin）
    const res = mkRes()
    await s.handler(mkReq({ headers: gwHeaders({ origin: GW_ORIGIN, referer: `${GW_ORIGIN}/` }) }), res, undefined)
    expect(res.statusCode).toBe(200)

    // (b) 混合：Origin 已被网关成对改写成内部、Referer 仍是外部地址
    const res2 = mkRes()
    await s.handler(mkReq({ headers: gwHeaders({ origin: `http://${GW_HOST}`, referer: `${GW_ORIGIN}/` }) }), res2, undefined)
    expect(res2.statusCode).toBe(200)

    // (c) 外部入口是回环变体（localhost:3080）
    const res3 = mkRes()
    await s.handler(mkReq({ headers: gwHeaders({ referer: 'http://localhost:3080/', 'x-original-host': 'localhost:3080' }) }), res3, undefined)
    expect(res3.statusCode).toBe(200)

    // (d) POST /set 带外部 Origin → 200 且落盘
    const res4 = mkRes()
    await s.handler(
      postReq(`${API}/set`, { scope: 'global', deniedTools: ['pwsh'] }, gwHeaders({ origin: GW_ORIGIN, referer: `${GW_ORIGIN}/` })),
      res4,
      undefined,
    )
    expect(res4.statusCode).toBe(200)
    expect((JSON.parse(res4.body) as any).ok).toBe(true)
    expect(existsSync(s.storeFile)).toBe(true)
    expect(JSON.parse(readFileSync(s.storeFile, 'utf8')).global.deniedTools).toContain('pwsh')

    // (e) POST /set 只有外部 Referer（无 Origin）→ 200 且落盘
    const s2 = await run({ admit: () => ({ peer: {} }) })
    const res5 = mkRes()
    await s2.handler(
      postReq(`${API}/set`, { scope: 'global', deniedSkills: ['demo-skill'] }, gwHeaders({ referer: `${GW_ORIGIN}/` })),
      res5,
      undefined,
    )
    expect(res5.statusCode).toBe(200)
    expect((JSON.parse(res5.body) as any).ok).toBe(true)
    expect(existsSync(s2.storeFile)).toBe(true)
  })

  it('C3/T3 防误放行：第三方 / 跨站 / 缺头 / 非回环 Host / 无 x-original-host → 全部 403', async () => {
    const s = await run({ admit: () => ({ peer: {} }) })
    const cases: Array<[string, Record<string, string>]> = [
      ['第三方 Referer', gwHeaders({ referer: 'http://evil.example/' })],
      ['第三方 Origin（Referer 仍是外部）', gwHeaders({ origin: 'http://evil.example/', referer: `${GW_ORIGIN}/` })],
      ['sec-fetch-site: cross-site', gwHeaders({ referer: `${GW_ORIGIN}/`, 'sec-fetch-site': 'cross-site' })],
      ['sec-fetch-site 缺失', { host: GW_HOST, referer: `${GW_ORIGIN}/`, 'x-original-host': GW_ORIGIN_HOST }],
      ['sec-fetch-site: same-site', gwHeaders({ referer: `${GW_ORIGIN}/`, 'sec-fetch-site': 'same-site' })],
      ['sec-fetch-site: none', gwHeaders({ referer: `${GW_ORIGIN}/`, 'sec-fetch-site': 'none' })],
      ['无 x-original-host（回环 Host + 外部 Referer）', { host: GW_HOST, referer: `${GW_ORIGIN}/`, 'sec-fetch-site': 'same-origin' }],
      ['无 x-original-host（回环 Host + localhost Referer）', { host: GW_HOST, referer: 'http://localhost:3080/', 'sec-fetch-site': 'same-origin' }],
      ['非回环 Host（外部地址自封）', { host: GW_ORIGIN_HOST, referer: `${GW_ORIGIN}/`, 'sec-fetch-site': 'same-origin', 'x-original-host': GW_ORIGIN_HOST }],
      ['非回环 Host（evil.example）', { host: 'evil.example', referer: 'http://evil.example/', 'sec-fetch-site': 'same-origin', 'x-original-host': 'evil.example' }],
      ['x-original-host 为空白串', gwHeaders({ referer: `${GW_ORIGIN}/`, 'x-original-host': '   ' })],
      ['Host 缺失', { referer: `${GW_ORIGIN}/`, 'sec-fetch-site': 'same-origin', 'x-original-host': GW_ORIGIN_HOST }],
      ['x-original-host 缺端口（authority 不做前缀/包含匹配）', gwHeaders({ referer: `${GW_ORIGIN}/`, 'x-original-host': '192.168.92.99' })],
      ['回环 Host 但 Referer 指向第三方', { host: GW_HOST, referer: 'http://evil.example/', 'sec-fetch-site': 'same-origin', 'x-original-host': GW_ORIGIN_HOST }],
    ]
    for (const [label, headers] of cases) {
      const res = mkRes()
      await s.handler(mkReq({ headers }), res, undefined)
      expect(res.statusCode, label).toBe(403)
      expect(JSON.parse(res.body), label).toEqual({ error: 'cross-origin request rejected' })
    }
    // 全部在信任门被拒 —— 业务分支一次都没进
    expect(s.snapshot).toHaveBeenCalledTimes(0)
  })

  it('C4/T3 POST 带第三方 Origin → 403 且不落盘（写请求同样被信任门守住）', async () => {
    const s = await run({ admit: () => ({ peer: {} }) })
    const res = mkRes()
    await s.handler(
      postReq(`${API}/set`, { scope: 'global', deniedTools: ['pwsh'] }, gwHeaders({ origin: 'http://evil.example/', referer: `${GW_ORIGIN}/` })),
      res,
      undefined,
    )
    expect(res.statusCode).toBe(403)
    expect(JSON.parse(res.body)).toEqual({ error: 'cross-origin request rejected' })
    expect(existsSync(s.storeFile)).toBe(false)
  })

  it('C5 旧口径零回归：无网关头时同源（本机 127.0.0.1）仍 200，异源仍 403', async () => {
    const s = await run({ admit: () => ({ peer: {} }) })
    const ok = mkRes()
    await s.handler(mkReq({ headers: { host: HOST, referer: `http://${HOST}/` } }), ok, undefined)
    expect(ok.statusCode).toBe(200)
    const bad = mkRes()
    await s.handler(mkReq({ headers: { host: HOST, referer: 'http://evil.example/' } }), bad, undefined)
    expect(bad.statusCode).toBe(403)
    expect(JSON.parse(bad.body)).toEqual({ error: 'cross-origin request rejected' })
  })
})
