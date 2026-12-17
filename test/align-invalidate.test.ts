// 0.8.4 对齐入口的 skill 目录缓存失效回归（实证 S-C 缺陷）：
// /apply（面板「同步到当前默认」）与 /apply-all（设置页「应用到已打开的会话」）只做
// enforce + frozen.set——不写 store 不走 persist。会话层 shadow provider 的 list 虽按新
// 冻结基准现算，但宿主目录缓存不失效就不重拉 → 模型侧维持旧技能目录（实证：UI 报
// 「生效 4」、插件 state 已刷新，模型目录里 skill 仍可见——面板徽标与实际清单分裂）。
// 修法：两入口在 frozen.set / 循环结束后各调一次 invalidateSkillCatalog（全局句柄幂等）。
//
// 本文件真跑 apply()：替身宿主提供 registerProvider seam（0.3.0-rc.1 形态）——
//   全局层 control.invalidate 计数 = invalidateSkillCatalog 的落点；
//   会话层 provider 的 list() 按 wantFor 现算 shadow（与宿主 seam 同语义）。
// 用例：K1 /apply-all 失效一次且模型可见集更新；K2 /apply 同样；
//   K3 既有 /set → persist → 失效路径不受影响（防回归）；K4 工具侧 enforce 回归。
// 变异验证：撤掉 applyToSession 的新调用 → K2 红；撤掉 alignAllLive 的新调用 → K1 红。
import { describe, it, expect, vi, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/index.ts'

const API = '/skillmcp-gate/api'
const HOST = '127.0.0.1:3082'
const normSid = (id: string): string => (id.startsWith('session-') ? id.slice('session-'.length) : id)

type Route = { kind: string; path: string; handler: (req: any, res: any, peer?: unknown) => Promise<void> | void }
type Host = {
  dir: string
  disposers: Array<() => void>
  handler: (req: any, res: any, peer?: unknown) => Promise<void> | void
  ctx: any
  /** 每次 restrict 调用：{ sid, deny } */
  restrictCalls: Array<{ sid: string; deny: string[] }>
  /** 各会话当前可见集（restrict 之后的视图） */
  visibleBySid: Map<string, Set<string>>
  /** 全局层目录失效句柄的调用计数（invalidateSkillCatalog 的落点） */
  invalidateCalls: () => number
  /** 模型可见的 skill 目录：真实 skill 经会话层 shadow 按 name 覆盖、再过滤 modelInvocable */
  modelVisibleSkills: (sid: string) => Promise<string[]>
  spawn: (sid: string, visible: string[], realSkills: string[]) => void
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
 * 替身宿主（enforce-absent.test.ts 的替身 + registerProvider seam）。
 * 预置 store 全局空；会话带着各自的真实 skill 目录出生。
 */
const setup = async (spec: {
  globalDeniedSkills?: string[]
  globalDeniedTools?: string[]
  sessions: Array<{ sid: string; visible: string[]; realSkills?: string[] }>
}): Promise<Host> => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-align-'))
  vi.stubEnv('DSH_HOME', dir)
  const storeFile = join(dir, 'skillmcp-gate.json')
  writeFileSync(storeFile, JSON.stringify({
    global: {
      deniedTools: spec.globalDeniedTools ?? [],
      deniedSkills: spec.globalDeniedSkills ?? [],
      releasedTools: [],
      releasedSkills: [],
    },
    sessions: {},
  }))
  const disposers: Array<() => void> = []
  const routes: Route[] = []
  const visibleBySid = new Map<string, Set<string>>()
  const realSkillsBySid = new Map<string, string[]>()
  const restrictCalls: Array<{ sid: string; deny: string[] }> = []
  let globalInvalidateCalls = 0
  const sessionProviders = new Map<string, { list: () => Promise<Array<Record<string, unknown>>> }>()

  const mkAgent = (sid: string, visible: string[], realSkills: string[]): any => {
    visibleBySid.set(sid, new Set(visible))
    realSkillsBySid.set(sid, realSkills)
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
        // 会话作用域注入：本文件场景只挂 skill provider（['skills']）；
        // MCP 遮蔽的 ['systemPrompt'] 分支不触发（无 MCP server 整组禁用）
        inject: (deps: string[], cb: (scoped: any) => any): any => {
          if (!deps.includes('skills')) return undefined
          const scoped = {
            skills: {
              registerProvider: (create: (control: any) => any) => {
                const p = create({ invalidate: () => { /* 会话层 control 不是失效句柄 */ } })
                sessionProviders.set(sid, p)
                return () => { sessionProviders.delete(sid) }
              },
            },
          }
          return cb(scoped)
        },
      },
    }
  }
  const agents: any[] = spec.sessions.map((s) => mkAgent(s.sid, s.visible, s.realSkills ?? []))
  const findById = (id: string): any => {
    for (const key of [String(id ?? ''), normSid(String(id ?? '')), 'session-' + normSid(String(id ?? ''))]) {
      const hit = agents.find((a) => a.id === key)
      if (hit) return hit
    }
    return undefined
  }
  const allVisible = (): Set<string> => {
    const s = new Set<string>()
    for (const v of visibleBySid.values()) for (const n of v) s.add(n)
    return s
  }
  const namesOf = (scope: unknown): string[] => {
    if (scope && typeof scope === 'object') {
      const v = visibleBySid.get(normSid(String((scope as any).id ?? '')))
      return v ? [...v] : []
    }
    return [...allVisible()] // 无作用域 = 全局视图
  }
  const ctx: any = {
    effect: (fn: () => unknown) => { const d = fn(); if (typeof d === 'function') disposers.push(d as () => void); return d },
    get: (name: string) => (name === 'connection' ? { admit: () => ({ peer: { principal: { kind: 'owner' } } }) } : undefined),
    on: () => () => {},
    logger: { info() {}, warn() {}, error() {} },
    tools: { getAll: (scope?: unknown) => namesOf(scope).map((name) => ({ name })) },
    // registerProvider seam（0.3.0-rc.1 形态）：全局层（unscoped ctx）注册，
    // create(control) 的 control.invalidate = 宿主技能目录缓存失效句柄
    skills: {
      registerProvider: (create: (control: any) => any) => {
        create({ invalidate: () => { globalInvalidateCalls += 1 } })
        return () => { /* 全局 provider dispose：本文件不卸载 */ }
      },
      // snapshot = 宿主全局视图：列出各会话的真实 skill（/set 的幽灵名白名单据此放行；
      // 白名单为空时 fail-open，但 process.cwd() 下 scanSkillDirs 可能扫到真实目录使名单非空——
      // 不提供本清单则测试 skill 名会被当幽灵剥除，对齐入口拿不到 deny）
      snapshot: async () => ({
        skills: [...realSkillsBySid.values()].flat().map((name) => ({ name, description: `test skill ${name}`, provider: 'filesystem' })),
        complete: true,
      }),
      register: () => () => {},
    },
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
    invalidateCalls: () => globalInvalidateCalls,
    modelVisibleSkills: async (sid: string): Promise<string[]> => {
      const real = realSkillsBySid.get(sid) ?? []
      const p = sessionProviders.get(sid)
      const shadows = p ? await p.list() : []
      // 宿主合并语义（collectFresh：近作用域按 name 整体覆盖）+ 模型目录过滤（isModelInvocable）：
      // 会话层 shadow（modelInvocable=false）压掉同名真实 skill → 模型看不到
      const hidden = new Set(
        shadows.filter((c) => (c as any).invocation?.modelInvocable === false).map((c) => String(c.name)),
      )
      return real.filter((n) => !hidden.has(n))
    },
    spawn: (sid, visible, realSkills) => { agents.push(mkAgent(sid, visible, realSkills)) },
  }
}

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  vi.unstubAllEnvs()
})
const boot = async (spec: Parameters<typeof setup>[0]): Promise<Host> => {
  const h = await setup(spec)
  // apply() 内 agents wrap 的 effect 回调同步跑首轮 list()，但 providerCapable 声明在 wrap 之后（TDZ）
  // → 首轮被 catch 吞掉；这里显式跑一次包装后的 list() = 首个 sweep tick（与 enforce-absent.test.ts 同法）
  h.ctx.agents.list()
  cleanups.push(() => {
    for (const d of h.disposers) { try { d() } catch { /* ignore */ } }
    try { rmSync(h.dir, { recursive: true }) } catch { /* already gone */ }
  })
  return h
}

const setGlobal = async (h: Host, body: Record<string, unknown>): Promise<any> => {
  const res = mkRes()
  await h.handler(postReq(`${API}/set`, { scope: 'global', ...body }), res, undefined)
  expect(res.statusCode).toBe(200)
  return JSON.parse(res.body)
}
const setSession = async (h: Host, sid: string, body: Record<string, unknown>): Promise<any> => {
  const res = mkRes()
  await h.handler(postReq(`${API}/set`, { scope: 'session', sessionId: sid, ...body }), res, undefined)
  expect(res.statusCode).toBe(200)
  return JSON.parse(res.body)
}
const applyNow = async (h: Host, sid: string): Promise<any> => {
  const res = mkRes()
  await h.handler(postReq(`${API}/apply`, { sessionId: sid }), res, undefined)
  expect(res.statusCode).toBe(200)
  return JSON.parse(res.body)
}
const applyAll = async (h: Host): Promise<any> => {
  const res = mkRes()
  await h.handler(postReq(`${API}/apply-all`, {}), res, undefined)
  expect(res.statusCode).toBe(200)
  return JSON.parse(res.body)
}

describe('0.8.4 对齐入口的 skill 目录缓存失效（实证 S-C 缺陷回归）', () => {
  it('K1 /apply-all（设置页「应用到已打开的会话」）：skill 侧 deny 对齐后触发一次目录失效，模型可见集随之更新', async () => {
    const sid = 'aaaa1111-0000-4000-8000-0000000000a1'
    const h = await boot({ sessions: [{ sid, visible: ['pwsh', 'read'], realSkills: ['ghost-skill', 'real-skill'] }] })
    // 出生基准 = 全局空 → 冻结为空 → 会话层现算无 shadow → 模型看到全部 skill
    expect(h.invalidateCalls()).toBe(0)
    expect(await h.modelVisibleSkills(sid)).toEqual(['ghost-skill', 'real-skill'])

    // 设置页保存全局禁用（实证 S-C 时序）：persist 路径失效一次（既有行为，K3 锁定）；
    // 但 S6 冻结语义下活会话不追平 → 会话层现算仍是旧冻结基准 → 模型目录不变（正确）
    await setGlobal(h, { deniedSkills: ['ghost-skill'] })
    expect(h.invalidateCalls()).toBe(1)
    expect(await h.modelVisibleSkills(sid)).toEqual(['ghost-skill', 'real-skill'])

    // 「应用到已打开的会话」：对齐 + 失效（0.8.4 修复点。变异：撤掉 alignAllLive 的新调用 → 计数断言红）
    const before = h.invalidateCalls()
    const r = await applyAll(h)
    expect(r.applied).toMatchObject({ attempted: 1, aligned: 1, skipped: 0, failed: 0 })
    expect(h.invalidateCalls()).toBe(before + 1)
    // 语义断言：对齐冻结基准后，会话层按新基准现算 shadow → 模型可见集更新（ghost-skill 消失）
    expect(await h.modelVisibleSkills(sid)).toEqual(['real-skill'])
  })

  it('K2 /apply（面板「同步到当前默认」）：同样触发一次目录失效，模型可见集随之更新', async () => {
    const sid = 'aaaa1111-0000-4000-8000-0000000000a2'
    const h = await boot({ sessions: [{ sid, visible: ['pwsh', 'read'], realSkills: ['ghost-skill', 'real-skill'] }] })
    // 混合禁用（skill + 工具）= 实证「同步到当前默认」的常见形态。
    // 注：纯 skill 禁用 + 会话无 store 条目时 /apply 会命中 applyToSession 的
    // session-not-found 早退（判据只看 deniedTools，0.8.0 遗留盲区，遗留观察 L-1）——
    // 故本用例走混合形态，聚焦目录失效修复点本身。
    await setGlobal(h, { deniedSkills: ['ghost-skill'], deniedTools: ['pwsh'] })
    // /apply 前：冻结基准仍是旧的 → 模型目录未变（S6 冻结语义）
    expect(await h.modelVisibleSkills(sid)).toEqual(['ghost-skill', 'real-skill'])
    const before = h.invalidateCalls()
    const r = await applyNow(h, sid)
    expect(r.applied).toMatchObject({ ok: true })
    // 0.8.4 修复点（变异：撤掉 applyToSession 的新调用 → 计数断言红）
    expect(h.invalidateCalls()).toBe(before + 1)
    expect(await h.modelVisibleSkills(sid)).toEqual(['real-skill'])
    // 工具侧同步挂上（混合形态顺带验证）
    expect(h.restrictCalls).toContainEqual({ sid, deny: ['pwsh'] })
  })

  it('K3 既有面板路径防回归：/set → persist → 目录失效不受 0.8.4 影响', async () => {
    const sid = 'aaaa1111-0000-4000-8000-0000000000a3'
    const h = await boot({ sessions: [{ sid, visible: ['pwsh'], realSkills: ['ghost-skill', 'session-skill', 'other-skill'] }] })
    // global scope 不经 applyToSession → 失效恰好一次（persist 内既有调用；修复前后同绿）
    let before = h.invalidateCalls()
    await setGlobal(h, { deniedSkills: ['ghost-skill'] })
    expect(h.invalidateCalls()).toBe(before + 1)
    // session scope：persist 一次必达；0.8.4 后 /set session 尾随的 applyToSession 再失效一次（≥ persist 份额）
    before = h.invalidateCalls()
    await setSession(h, sid, { deniedSkills: ['session-skill'] })
    expect(h.invalidateCalls()).toBeGreaterThanOrEqual(before + 1)
    // 语义断言：/set session 经 applyToSession 对齐后，effective = global ∪ session → 两个都被 shadow
    expect(await h.modelVisibleSkills(sid)).toEqual(['other-skill'])
  })

  it('K4 工具侧 enforce 回归：对齐入口仍照常挂 restrict（skill 失效修复不触碰工具链路）', async () => {
    const sid = 'aaaa1111-0000-4000-8000-0000000000a4'
    const h = await boot({ sessions: [{ sid, visible: ['pwsh', 'read', 'grep'], realSkills: [] }] })
    // 设置页全局禁 pwsh → /apply-all → restrict 挂上、工具从会话视图消失
    await setGlobal(h, { deniedTools: ['pwsh'] })
    const r = await applyAll(h)
    expect(r.applied).toMatchObject({ attempted: 1, aligned: 1 })
    expect(h.restrictCalls).toContainEqual({ sid, deny: ['pwsh'] })
    expect(h.visibleBySid.get(sid)!.has('pwsh')).toBe(false)
    // /apply 同样生效（detach 撤旧 → 重挂）
    const r2 = await applyNow(h, sid)
    expect(r2.applied).toMatchObject({ ok: true, result: { okTools: 1, attempted: 1, partial: false } })
    expect(h.restrictCalls.filter((c) => c.deny.includes('pwsh')).length).toBe(2)
    expect(h.visibleBySid.get(sid)!.has('pwsh')).toBe(false)
  })
})