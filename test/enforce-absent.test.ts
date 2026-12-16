// 0.8.3 禁用判定（现网「专利」会话假警报）：工具不在会话当前可见集 = 禁用目的已达成（absent-ok），不入失败。
// 本文件真跑 apply()：替身宿主的 tools.getAll(agent) 返回 **restrict 之后** 的视图（restrict 挂上后名字从视图
// 消失、disposer 调用后恢复），与 dsh-tools 0.3.0-rc.1 的语义一致。撤掉判定修复（把 absent-ok 改回
// permanent）本文件 D1/D3/D4 必红；D5 锁定 0.2.x 取舍；D6 证明子 agent 派出的后代 agent 也在 sweep 遍历面内。
import { describe, it, expect, vi, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/index.ts'

const API = '/skillmcp-gate/api'
const HOST = '127.0.0.1:3082'
const larks = Array.from({ length: 23 }, (_, i) => `mcp__lark__t${i}`)
const larksSorted = [...larks].sort() // computeEffective 输出按字典序（t0,t1,t10,…,t2,…）
const normSid = (id: string): string => (id.startsWith('session-') ? id.slice('session-'.length) : id)

type Route = { kind: string; path: string; handler: (req: any, res: any, peer?: unknown) => Promise<void> | void }
type Host = {
  dir: string
  disposers: Array<() => void>
  handler: (req: any, res: any, peer?: unknown) => Promise<void> | void
  ctx: any
  /** 每次 restrict 调用：{ sid, deny } */
  restrictCalls: Array<{ sid: string; deny: string[] }>
  /** 各会话当前可见集（restrict 之后的视图）；测试可直接改它模拟宿主注册/注销工具 */
  visibleBySid: Map<string, Set<string>>
  /** 在 sweep 运行期新增一个后代 agent（模拟 dsh-subagent 经 agents.create() 派出子 agent） */
  spawn: (sid: string, visible: string[]) => void
  agents: () => any[]
}

const mkReq = (url: string, over: Record<string, unknown> = {}): any => ({
  method: 'GET',
  url,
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
const postReq = (url: string, body: unknown): any => {
  const chunk = Buffer.from(JSON.stringify(body))
  const req = mkReq(url, { method: 'POST', headers: { host: HOST, 'content-type': 'application/json' } })
  req[Symbol.asyncIterator] = async function* () { yield chunk }
  return req
}

/**
 * 替身宿主。
 * @param globalDenied 预置 store 的全局默认禁用集（新会话经 computeEffective 继承）
 * @param sessions 初始活会话：sid + 该会话当前可见的工具名
 * @param legacy true = 0.2.x 形态：有 tools.view / tools.schemas、无 getAll（restrict 之前的继承面可知）
 */
const setup = async (globalDenied: string[], sessions: Array<{ sid: string; visible: string[] }>, legacy = false): Promise<Host> => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-absent-'))
  vi.stubEnv('DSH_HOME', dir)
  const storeFile = join(dir, 'skillmcp-gate.json')
  writeFileSync(storeFile, JSON.stringify({ global: { deniedTools: globalDenied, deniedSkills: [], releasedTools: [], releasedSkills: [] }, sessions: {} }))
  const disposers: Array<() => void> = []
  const routes: Route[] = []
  const visibleBySid = new Map<string, Set<string>>()
  const restrictCalls: Array<{ sid: string; deny: string[] }> = []
  const allTools = [...new Set([...larks, 'pwsh', 'read', 'grep', 'mcp__lark__ghost_probe'])]
  const mkAgent = (sid: string, visible: string[]): any => {
    visibleBySid.set(sid, new Set(visible))
    return {
      id: 'session-' + sid,
      session: { header: { cwd: dir } },
      ctx: {
        tools: {
          restrict({ deny }: { deny: string[] }) {
            restrictCalls.push({ sid, deny: [...deny] })
            const v = visibleBySid.get(sid)!
            for (const n of deny) v.delete(n) // dsh-tools：restrict 之后 getAll(agent) 不再列出被禁工具
            return () => { for (const n of deny) v.add(n) } // disposer = 解除该 restriction
          },
        },
      },
    }
  }
  const agents: any[] = sessions.map((s) => mkAgent(s.sid, s.visible))
  const findById = (id: string): any => {
    for (const key of [String(id ?? ''), normSid(String(id ?? '')), 'session-' + normSid(String(id ?? ''))]) {
      const hit = agents.find((a) => a.id === key)
      if (hit) return hit
    }
    return undefined
  }
  const namesOf = (scope: unknown): string[] => {
    if (scope && typeof scope === 'object') {
      const v = visibleBySid.get(normSid(String((scope as any).id ?? '')))
      return v ? [...v] : []
    }
    return allTools // 无作用域 = 全局视图
  }
  const tools: any = legacy
    ? {
        schemas: (scope?: unknown) => namesOf(scope).map((name) => ({ name })),
        view: (scope?: unknown) => {
          const visible = namesOf(scope)
          const knownNames = new Set(allTools) // 0.2.x：knownNames = 继承面（含被 restrict 隐藏的）
          return { visible: new Map(visible.map((n) => [n, true])), knownNames }
        },
      }
    : { getAll: (scope?: unknown) => namesOf(scope).map((name) => ({ name })) }
  const ctx: any = {
    effect: (fn: () => unknown) => { const d = fn(); if (typeof d === 'function') disposers.push(d as () => void); return d },
    get: (name: string) => (name === 'connection' ? { admit: () => ({ peer: { principal: { kind: 'owner' } } }) } : undefined),
    on: () => () => {},
    logger: { info() {}, warn() {}, error() {} },
    tools,
    skills: { snapshot: async () => ({ skills: [], complete: true }), register: () => () => {} },
    agents: { get: findById, list: () => [...agents] },
    webServer: { register: (route: Route) => { routes.push(route); return () => {} } },
  }
  await apply(ctx, { storeFile })
  expect(routes.length).toBe(1)
  return {
    dir,
    disposers,
    handler: routes[0].handler,
    ctx,
    restrictCalls,
    visibleBySid,
    spawn: (sid, visible) => { agents.push(mkAgent(sid, visible)) },
    agents: () => agents,
  }
}
const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  vi.unstubAllEnvs()
})
const boot = async (...args: Parameters<typeof setup>): Promise<Host> => {
  const h = await setup(...args)
  // apply() 内 agents wrap 的 effect 回调会同步跑一次 list()，但 ensureSessionSkillProvider 读的 providerCapable
// 声明在 wrap 之后（TDZ）→ 首轮被 `catch {}` 吞掉，真实宿主里由 2s 后的首个 interval tick 接管（0.5.1 起既有，
// 不在本版范围）。这里显式跑一次包装后的 list() = 首个 sweep tick，与 interval 回调同一入口。
  h.ctx.agents.list()
  cleanups.push(() => {
    for (const d of h.disposers) { try { d() } catch { /* ignore */ } }
    try { rmSync(h.dir, { recursive: true }) } catch { /* already gone */ }
  })
  return h
}
const getState = async (h: Host, sid: string): Promise<any> => {
  const res = mkRes()
  await h.handler(mkReq(`${API}/state?sessionId=${sid}`), res, undefined)
  expect(res.statusCode).toBe(200)
  return JSON.parse(res.body)
}
const applyNow = async (h: Host, sid: string): Promise<any> => {
  const res = mkRes()
  await h.handler(postReq(`${API}/apply`, { sessionId: sid }), res, undefined)
  expect(res.statusCode).toBe(200)
  return JSON.parse(res.body)
}
/** 跑 n 轮 sweep（包装后的 agents.list()，与 setInterval 回调同一入口） */
const sweep = (h: Host, n: number): void => { for (let i = 0; i < n; i += 1) h.ctx.agents.list() }

describe('禁用判定：不在会话可见集 = absent-ok（0.8.3，新宿主 getAll 形态）', () => {
  it('D1 现网「专利」回放：全局默认禁用 23 个 lark，会话可见集里没有它们 → 不挂 restrict、failures 恒空、absentOk=23；10 轮 sweep 后仍无失败无重试', async () => {
    const h = await boot(larks, [{ sid: 'aaaa1111-0000-4000-8000-000000000001', visible: ['pwsh', 'read', 'grep'] }])
    // 首个 sweep tick：判 absent-ok，不调 restrict
    expect(h.restrictCalls).toEqual([])
    const st = await getState(h, 'aaaa1111-0000-4000-8000-000000000001')
    expect(st.failures).toEqual([])
    expect(st.agentLive).toBe(true)
    expect(st.applied).toMatchObject({ partial: false, failCount: 0, absentOk: 23 })
    // 面板仍能看到这 23 项（/state 补回「已禁用但当前不可见」条目 → 勾选态 = 禁用，徽标走「已禁用」）
    const hidden = st.tools.filter((t: any) => t.name.startsWith('mcp__lark__'))
    expect(hidden.length).toBe(23)
    expect(hidden.every((t: any) => t.description === '已禁用（当前工具集中不可见）')).toBe(true)
    // 此前：每轮 sweep 重判一次 → fails 累加（现网 1292 次）+ 每轮一行 trace
    sweep(h, 10)
    expect(h.restrictCalls).toEqual([])
    const st2 = await getState(h, 'aaaa1111-0000-4000-8000-000000000001')
    expect(st2.failures).toEqual([])
    expect(st2.applied).toMatchObject({ partial: false, failCount: 0, absentOk: 23 })
    // enforce 的直接返回值（/apply 回复）同样不得带任何失败：此前这里回 23 条 permanent
    const r = await applyNow(h, 'aaaa1111-0000-4000-8000-000000000001')
    expect(r.applied.result).toMatchObject({ okTools: 0, attempted: 23, partial: false, failures: [], absentOk: larksSorted })
    expect(h.restrictCalls).toEqual([])
  })

  it('D2 lark 在会话可见集（正常路径）：首轮 restrict deny=23 → 之后从视图消失；后续 sweep 短路不重挂；强制 /apply 重跑也不把「被自己禁掉」误判为失败', async () => {
    const sid = 'aaaa1111-0000-4000-8000-000000000002'
    const h = await boot(larks, [{ sid, visible: [...larks, 'pwsh'] }])
    expect(h.restrictCalls).toEqual([{ sid, deny: larksSorted }])
    expect(h.visibleBySid.get(sid)!.has('mcp__lark__t0')).toBe(false)
    sweep(h, 5)
    expect(h.restrictCalls.length).toBe(1) // deny 未变且无 partial → 短路
    const st = await getState(h, sid)
    expect(st.failures).toEqual([])
    expect(st.applied).toMatchObject({ absentOk: 0, partial: false })
    // applyToSession 不经短路：detach（disposer 恢复可见）→ 重新分桶 → 仍在可见集 → 再挂一次
    const r = await applyNow(h, sid)
    expect(r.applied).toMatchObject({ ok: true, result: { okTools: 23, attempted: 23, partial: false, failures: [], absentOk: [] } })
    expect(h.restrictCalls.length).toBe(2)
    expect(h.restrictCalls[1]).toEqual({ sid, deny: larksSorted })
  })

  it('D3 absent-ok 名字之后重新出现在会话可见集（MCP 重连 / 宿主补注册）→ 下一轮 sweep 立刻 enforce，不靠死循环也能自愈', async () => {
    const sid = 'aaaa1111-0000-4000-8000-000000000003'
    const h = await boot(['mcp__lark__t0'], [{ sid, visible: ['pwsh'] }])
    expect(h.restrictCalls).toEqual([])
    expect((await getState(h, sid)).applied).toMatchObject({ absentOk: 1 })
    sweep(h, 3)
    expect(h.restrictCalls).toEqual([])
    // 宿主此刻才把工具给到该会话
    h.visibleBySid.get(sid)!.add('mcp__lark__t0')
    sweep(h, 1)
    expect(h.restrictCalls).toEqual([{ sid, deny: ['mcp__lark__t0'] }])
    const st = await getState(h, sid)
    expect(st.applied).toMatchObject({ absentOk: 0, partial: false })
    expect(st.failures).toEqual([])
    expect(h.visibleBySid.get(sid)!.has('mcp__lark__t0')).toBe(false)
  })

  it('D4 混合：23 个在集内（挂 restrict）+ 1 个不在集内 → absentOk=1、failures 空、非 partial；/apply 回复 okTools=23/attempted=24', async () => {
    const sid = 'aaaa1111-0000-4000-8000-000000000004'
    const h = await boot([...larks, 'mcp__lark__ghost_probe'], [{ sid, visible: [...larks, 'pwsh'] }])
    expect(h.restrictCalls).toEqual([{ sid, deny: larksSorted }])
    const st = await getState(h, sid)
    expect(st.failures).toEqual([])
    expect(st.applied).toMatchObject({ absentOk: 1, partial: false })
    const r = await applyNow(h, sid)
    expect(r.applied.result).toMatchObject({ okTools: 23, attempted: 24, partial: false, failures: [], absentOk: ['mcp__lark__ghost_probe'] })
    // 面板：ghost 行仍在（hidden 补回），其余 23 行也都在
    expect((await getState(h, sid)).tools.filter((t: any) => t.name.startsWith('mcp__lark__')).length).toBe(24)
  })

  it('D5 全部放行后 applied 记录随 detach 清掉（absent-only 会话不会把「已应用」残留成 session-not-found 的例外）', async () => {
    const sid = 'aaaa1111-0000-4000-8000-000000000005'
    const h = await boot(['mcp__lark__t0'], [{ sid, visible: ['pwsh'] }])
    expect((await getState(h, sid)).applied).toMatchObject({ absentOk: 1 })
    // 用户在本会话放行该工具：/set session 写 releasedTools → effective 为空 → enforce 走空集早退
    const res = mkRes()
    await h.handler(postReq(`${API}/set`, { scope: 'session', sessionId: sid, deniedTools: [], releasedTools: ['mcp__lark__t0'] }), res, undefined)
    expect(res.statusCode).toBe(200)
    const st = await getState(h, sid)
    expect(st.applied).toBeNull()
    expect(st.failures).toEqual([])
  })
})

describe('禁用判定：0.2.x 旧宿主取舍（有 tools.view → restrict 之前的继承面可知）', () => {
  it('D6 继承面里确有的名字（被 restrict 隐藏）→ absent-ok；继承面里也没有的名字 → 维持 permanent 告警（多半是拼写错误 / 已下线）', async () => {
    const sid = 'bbbb2222-0000-4000-8000-000000000001'
    // 0.2.x：schemas(agent)=当前可见；view(agent).knownNames=继承面。本会话可见 pwsh；mcp__lark__t0 在继承面但被隐藏；typo_tool 哪里都没有
    const h = await setup(['mcp__lark__t0', 'typo_tool'], [], true)
    cleanups.push(() => {
      for (const d of h.disposers) { try { d() } catch { /* ignore */ } }
      try { rmSync(h.dir, { recursive: true }) } catch { /* already gone */ }
    })
    // 让该会话的继承面 = 全部工具减去 typo_tool（即 typo_tool 是宿主明确否认的名字）
    const tools = h.ctx.tools
    tools.view = (scope?: unknown) => {
      const visible = tools.schemas(scope).map((t: any) => t.name)
      return { visible: new Map(visible.map((n: string) => [n, true])), knownNames: new Set([...larks, 'pwsh', 'read', 'grep']) }
    }
    h.spawn(sid, ['pwsh'])
    sweep(h, 1)
    expect(h.restrictCalls).toEqual([]) // 0.2.x restrict 未知名会 throw → 可见面里没有的名字不进 denyList
    const st = await getState(h, sid)
    expect(st.applied).toMatchObject({ absentOk: 1 })
    expect(st.failures).toEqual([{ name: 'typo_tool', kind: 'permanent', reason: 'not present in this session tool set', fails: 1 }])
  })
})

describe('子 agent 探针：sweep 的遍历面 = agents.list() 返回的全部 agent（含后代）', () => {
  it('D7 root / child / grandchild 同在 list() 里 → 各自被 enforce；sweep 运行期新派出的孙 agent 下一轮即被覆盖', async () => {
    const h = await boot(['pwsh'], [
      { sid: 'cccc3333-0000-4000-8000-000000000001', visible: ['pwsh', 'read'] },
      { sid: 'cccc3333-0000-4000-8000-000000000002', visible: ['pwsh', 'grep'] },
      { sid: 'cccc3333-0000-4000-8000-000000000003', visible: ['pwsh'] },
    ])
    expect([...h.restrictCalls].sort((a, b) => a.sid.localeCompare(b.sid))).toEqual([
      { sid: 'cccc3333-0000-4000-8000-000000000001', deny: ['pwsh'] },
      { sid: 'cccc3333-0000-4000-8000-000000000002', deny: ['pwsh'] },
      { sid: 'cccc3333-0000-4000-8000-000000000003', deny: ['pwsh'] },
    ])
    // 三个会话各自可见集里 pwsh 都已消失；各自独立记账
    for (const sid of ['cccc3333-0000-4000-8000-000000000001', 'cccc3333-0000-4000-8000-000000000002', 'cccc3333-0000-4000-8000-000000000003']) {
      expect(h.visibleBySid.get(sid)!.has('pwsh')).toBe(false)
      expect((await getState(h, sid)).applied).toMatchObject({ absentOk: 0, partial: false })
    }
    sweep(h, 3)
    expect(h.restrictCalls.length).toBe(3) // 已应用的会话短路
    // 运行期再派一个后代 agent（dsh-subagent 经 ctx.agents.create() 创建 → 进入 agents.list()）
    h.spawn('cccc3333-0000-4000-8000-000000000004', ['pwsh', 'read'])
    sweep(h, 1)
    expect(h.restrictCalls.length).toBe(4)
    expect(h.restrictCalls[3]).toEqual({ sid: 'cccc3333-0000-4000-8000-000000000004', deny: ['pwsh'] })
  })
})
