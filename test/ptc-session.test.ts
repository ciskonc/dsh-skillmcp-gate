// 0.9.0 PTC 根预设会话的管控修复（宿主 DSH 0.4.0-rc.1 口径）。
//
// 背景（证据在 src/index.ts 注释里逐条给了宿主路径:行号）：
//   - `ctx.tools.getAll(scope)` 走**根注册表**：PTC 根下只有程序入口 `run_code`
//     （dsh-tools/src/index.ts:384-386；dsh-tool-registry-ptc/src/index.ts:107-109）
//     → 0.8.x 的面板清单只剩 run_code，真实工具列不出来；
//   - 0.8.3 的 absent-ok 规则把「不在会话当前可见集」一律当「禁用目的已达成」
//     → PTC 会话里**真实工具全被 absent-ok 静默放过**，deny 名单根本没进 restrict
//     = 禁用静默失效，面板还写「已禁用」；
//   - `ctx.tools.getRegistration(name, scope)` 才是 PTC 会话里「真实工具」的公共入口
//     （dsh-tools/src/index.ts:344-358）。
//
// 本文件的替身宿主按上述语义建模（PTC 根 + 注册级解析 + restrict 真的改变可见性），
// 断言必须能证旧逻辑红 → 新逻辑绿：
//   D1 旧逻辑：PTC 会话首轮不调 restrict（真实工具全被 absent-ok 放过）→ 新逻辑必须调。
//   D2 旧逻辑：面板清单 = [run_code] → 新逻辑必须列出真实工具且不含 run_code。
//   D6 旧逻辑：/set 入口的幽灵名过滤把 PTC 会话的真实工具当幽灵剥除 → 新逻辑必须保留。
//   D8 旧逻辑：MCP server「整组已禁用」在禁用没生效时也判为已隐藏 → 新逻辑必须如实报告。
//   D3/D4/D5/D7：生效自检、保留名 run_code、普通 native 会话零回归。
import { describe, it, expect, vi, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/index.ts'
import { bucketDeniedToolsPtc, compareEnforcement, isPtcProgramRoot, readScopeKnownNames, resolveScopeTools } from '../src/derive.ts'

const API = '/skillmcp-gate/api'
const HOST = '127.0.0.1:3082'
const normSid = (id: string): string => (id.startsWith('session-') ? id.slice('session-'.length) : id)

type Route = { kind: string; path: string; handler: (req: any, res: any, peer?: unknown) => Promise<void> | void }

/** 一个作用域的模型：known = 该作用域注册过的工具（restrict 之前）；restricted = 本插件禁掉的 */
type ScopeState = { known: Set<string>; restricted: Set<string> }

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

type Host = {
  dir: string
  disposers: Array<() => void>
  handler: (req: any, res: any, peer?: unknown) => Promise<void> | void
  ctx: any
  /** 每次 restrict 调用：{ sid, deny } */
  restrictCalls: Array<{ sid: string; deny: string[] }>
  /** 会话作用域状态（可见性 = known − restricted） */
  scopes: Map<string, ScopeState>
  /** 让宿主「不理会」restrict（模拟禁用没真正生效） */
  setHonorRestrict(on: boolean): void
  spawn(sid: string, known: string[]): void
  agents(): any[]
}

/**
 * 替身宿主：0.4.0-rc.1 形态（getAll / getRegistration / 私有 names），可选 PTC 根。
 * @param globalDenied 预置 store 的全局默认禁用集
 * @param sessions 初始活会话：sid + 该会话作用域已注册的工具名（restrict 之前的继承面）
 * @param opts.ptc true = 该会话的根是 PTC 程序根（getAll 只有 run_code）
 * @param opts.globalKnown 全局层已注册的工具名（全局视图）
 * @param opts.registrationThrows getRegistration 对这些名字**抛错**（宿主 @throws ToolCompositionError
 *   「the deciding scope offers several definitions for the name」，dsh-tools/src/index.ts:342）
 *   —— 探测失败 ≠ 确定不存在，必须被单独记账
 * @param opts.noNames 宿主不提供私有 names()（拿不到作用域级已知名集 → 降级路径）
 */
const setup = async (
  globalDenied: string[],
  sessions: Array<{ sid: string; known: string[] }>,
  opts: { ptc?: boolean; globalKnown?: string[]; registrationThrows?: string[]; noNames?: boolean } = {},
): Promise<Host> => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-ptc-'))
  vi.stubEnv('DSH_HOME', dir)
  writeFileSync(join(dir, 'skillmcp-gate.json'), JSON.stringify({
    global: { deniedTools: globalDenied, deniedSkills: [], releasedTools: [], releasedSkills: [] },
    sessions: {},
  }))
  const disposers: Array<() => void> = []
  const routes: Route[] = []
  const restrictCalls: Array<{ sid: string; deny: string[] }> = []
  const scopes = new Map<string, ScopeState>()
  const globalScope: ScopeState = { known: new Set(opts.globalKnown ?? []), restricted: new Set() }
  let honorRestrict = true

  const scopeOf = (scope: unknown): ScopeState | undefined => {
    if (scope && typeof scope === 'object') {
      const key = normSid(String((scope as any).id ?? ''))
      return scopes.get(key)
    }
    return globalScope
  }
  const mkAgent = (sid: string, known: string[]): any => {
    scopes.set(sid, { known: new Set(known), restricted: new Set() })
    return {
      id: 'session-' + sid,
      session: { header: { cwd: dir } },
      ctx: {
        tools: {
          restrict({ deny }: { deny: string[] }) {
            // 宿主保留名：dsh-tools/src/index.ts:281-283 明确拒绝 run_code
            if (deny.includes('run_code')) {
              throw new Error('tools.restrict() cannot name reserved PTC program entry "run_code"; restrict the tools programs call instead')
            }
            restrictCalls.push({ sid, deny: [...deny] })
            if (!honorRestrict) return () => {}
            const sc = scopes.get(sid)!
            for (const n of deny) sc.restricted.add(n)
            return () => { for (const n of deny) sc.restricted.delete(n) }
          },
        },
      },
    }
  }
  const agents: any[] = sessions.map((s) => mkAgent(s.sid, s.known))
  const findById = (id: string): any => {
    for (const key of [String(id ?? ''), normSid(String(id ?? '')), 'session-' + normSid(String(id ?? ''))]) {
      const hit = agents.find((a) => a.id === key)
      if (hit) return hit
    }
    return undefined
  }
  const isPtc = opts.ptc === true
  const registrationThrows = new Set(opts.registrationThrows ?? [])
  const tools: any = {
    /** 根视图：PTC 根只有程序入口；native 根 = 该作用域当前可见条目 */
    getAll: (scope?: unknown) => {
      const sc = scopeOf(scope)
      if (isPtc && sc !== globalScope) return [{ name: 'run_code' }]
      if (!sc) return []
      return [...sc.known].filter((n) => !sc.restricted.has(n)).map((name) => ({ name }))
    },
    /** 注册级解析：绕过根注册表，反映 restrict（被禁 = 解析不出定义） */
    getRegistration: (name: string, scope?: unknown) => {
      // 宿主真的会抛：同名有多个定义时 getRegistration 抛 ToolCompositionError
      if (registrationThrows.has(name)) {
        throw new Error(`ToolCompositionError: the deciding scope offers several definitions for "${name}"`)
      }
      const sc = scopeOf(scope)
      if (!sc) return undefined
      if (!sc.known.has(name)) return undefined
      if (sc.restricted.has(name)) return undefined
      return { name }
    },
    /** 宿主私有方法（dsh-tools/src/index.ts:323，公开类型面没有）= restrict 之前的已知名集 */
    names: (scope?: unknown) => {
      const sc = scopeOf(scope)
      if (!sc) return { known: new Set<string>(), restrictable: new Set<string>() }
      return { known: new Set(sc.known), restrictable: new Set(sc.known) }
    },
  }
  // 降级路径：宿主不提供私有 names() → 作用域级已知名集不可得
  if (opts.noNames === true) delete tools.names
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
  await apply(ctx, { storeFile: join(dir, 'skillmcp-gate.json') })
  expect(routes.length).toBe(1)
  return {
    dir,
    disposers,
    handler: routes[0].handler,
    ctx,
    restrictCalls,
    scopes,
    setHonorRestrict: (on: boolean) => { honorRestrict = on },
    spawn: (sid, known) => { agents.push(mkAgent(sid, known)) },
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
  // 包装后的 agents.list() = 首个 sweep tick（与 setInterval 回调同一入口）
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
const setNow = async (h: Host, body: unknown): Promise<any> => {
  const res = mkRes()
  await h.handler(postReq(`${API}/set`, body), res, undefined)
  expect(res.statusCode).toBe(200)
  return JSON.parse(res.body)
}
const sweep = (h: Host, n: number): void => { for (let i = 0; i < n; i += 1) h.ctx.agents.list() }

const SID1 = 'aaaa1111-0000-4000-8000-0000000000a1'

describe('PTC 根会话：真实工具清单 + 禁用真正生效（0.9.0）', () => {
  it('D1 PTC 会话：真实工具在禁用名单里 → 首轮就挂 restrict（旧逻辑：全被 absent-ok 放过，restrictCalls 为空）', async () => {
    const h = await boot(['pwsh'], [{ sid: SID1, known: ['pwsh', 'read', 'grep', 'mcp__lark__t0'] }], { ptc: true, globalKnown: ['present'] })
    expect(h.restrictCalls).toEqual([{ sid: SID1, deny: ['pwsh'] }])
    expect(h.scopes.get(SID1)!.restricted.has('pwsh')).toBe(true)
    // 面板不再把「不在可见集」当成失败（0.8.3 口径保留）：无失败、无重试
    const st = await getState(h, SID1)
    expect(st.failures).toEqual([])
    expect(st.applied).toMatchObject({ partial: false, absentOk: 0 })
  })

  it('D2 PTC 会话：面板清单列出该会话真实工具，且不含程序入口 run_code（旧逻辑：清单只有 run_code）', async () => {
    const h = await boot([], [{ sid: SID1, known: ['pwsh', 'read', 'grep', 'mcp__lark__t0'] }], { ptc: true, globalKnown: ['present'] })
    const st = await getState(h, SID1)
    const names = st.tools.map((t: any) => t.name)
    expect(names).toContain('pwsh')
    expect(names).toContain('read')
    expect(names).toContain('grep')
    expect(names).toContain('mcp__lark__t0')
    expect(names).not.toContain('run_code')
    expect(st.ptcRoot).toBe(true)
    expect(st.toolListComplete).toBe(true)
  })

  it('D6 PTC 会话：/set 入口的幽灵名过滤不再剥除该会话的真实工具（旧逻辑：preset/全局视图没有它们 → 被当幽灵剥掉）', async () => {
    const h = await boot([], [{ sid: SID1, known: ['pwsh', 'read'] }], { ptc: true, globalKnown: ['present'] })
    const r = await setNow(h, { scope: 'session', sessionId: SID1, deniedTools: ['pwsh'], releasedTools: [] })
    expect(r.ok).toBe(true)
    const st = await getState(h, SID1)
    expect(st.session.deniedTools).toEqual(['pwsh'])
  })

  it('D6b PTC 会话：工具已被本插件禁用（当前不可见）后再提交同一份禁用名单，不得被当幽灵剥除', async () => {
    const h = await boot([], [{ sid: SID1, known: ['pwsh', 'read'] }], { ptc: true, globalKnown: ['present'] })
    await setNow(h, { scope: 'session', sessionId: SID1, deniedTools: ['pwsh'], releasedTools: [] })
    await applyNow(h, SID1)
    expect(h.scopes.get(SID1)!.restricted.has('pwsh')).toBe(true) // 已生效 → 该工具已从「可见集」消失
    // 面板再次提交同一份名单（用户改了别的项后一起应用）→ 禁用项必须保住，不能被幽灵过滤剥掉
    await setNow(h, { scope: 'session', sessionId: SID1, deniedTools: ['pwsh'], releasedTools: [] })
    const st = await getState(h, SID1)
    expect(st.session.deniedTools).toEqual(['pwsh'])
  })
})

describe('PTC 根会话：生效自检（读回宿主实际状态）', () => {
  it('D3 宿主真的执行了禁用 → 自检通过（stillVisible 为空）', async () => {
    const h = await boot(['pwsh', 'read'], [{ sid: SID1, known: ['pwsh', 'read', 'grep'] }], { ptc: true })
    const st = await getState(h, SID1)
    expect(st.enforceCheck).toMatchObject({ checked: 2, stillVisible: [], unverified: [] })
  })

  it('D4 宿主没真正执行禁用 → 自检点名「仍可见」的工具（不得显示为已禁用）', async () => {
    const h = await boot(['pwsh'], [{ sid: SID1, known: ['pwsh', 'read'] }], { ptc: true })
    h.setHonorRestrict(false) // 宿主收下了 restrict 但没改变可见性
    await applyNow(h, SID1)
    const st = await getState(h, SID1)
    expect(st.enforceCheck.stillVisible).toEqual(['pwsh'])
    expect(st.enforceCheck.checked).toBe(1)
    // 关键：这类项绝不能被当成「已禁用（当前工具集中不可见）」——它仍然可见
    const row = st.tools.find((t: any) => t.name === 'pwsh')
    expect(row.description).not.toBe('已禁用（当前工具集中不可见）')
  })

  it('D5 保留名 run_code：不可禁用 → 报永久失败，不静默吞掉，也不标成「已禁用」', async () => {
    const h = await boot(['run_code'], [{ sid: SID1, known: ['pwsh', 'run_code'] }], { ptc: true })
    const st = await getState(h, SID1)
    expect(st.failures).toEqual([{ name: 'run_code', kind: 'permanent', reason: expect.stringContaining('reserved PTC program entry'), fails: 1 }])
    const row = st.tools.find((t: any) => t.name === 'run_code')
    expect(row.description).toBe('不可禁用（PTC 程序入口）')
    // 保留名不得进 deny 名单（宿主会整批抛错，连带真实工具一起被降级）
    expect(h.restrictCalls.every((c) => !c.deny.includes('run_code'))).toBe(true)
  })
})

describe('探测失败（宿主抛错）不得被谎报为「已核对通过」（0.9.0 补丁）', () => {
  it('E1 getRegistration 抛错 → 该名进 unverified、不计入 checked；面板行写「无法核对」而非「已禁用」；清单标为不完整', async () => {
    const h = await boot(['pwsh'], [{ sid: SID1, known: ['pwsh', 'read'] }], { ptc: true, registrationThrows: ['pwsh'] })
    // 旧逻辑：probeRegistration 把异常吞成 undefined → 该名被算成「已核对通过」（checked=1、stillVisible 空）
    const st = await getState(h, SID1)
    expect(st.enforceCheck.unverified).toEqual(['pwsh'])
    expect(st.enforceCheck.stillVisible).toEqual([])
    expect(st.enforceCheck.checked).toBe(0) // 探测失败 ≠ 核对通过
    // 面板行必须说「无法核对」，绝不能说「已禁用（当前工具集中不可见）」
    const row = st.tools.find((t: any) => t.name === 'pwsh')
    expect(row.description).toContain('无法核对')
    expect(row.description).not.toContain('已禁用')
    // 任一探测失败 → 清单可能不完整（面板须提示）
    expect(st.toolListComplete).toBe(false)
    // enforcement 本身不受影响：restrict 仍挂上（禁用不因探测失败而漏挂）
    expect(h.restrictCalls).toEqual([{ sid: SID1, deny: ['pwsh'] }])
    expect(st.failures).toEqual([])
  })

  it('E2 getRegistration 返回 undefined（确定不存在）→ 仍按「已禁用」处理，不进 unverified', async () => {
    const h = await boot(['pwsh'], [{ sid: SID1, known: ['pwsh', 'read'] }], { ptc: true })
    const st = await getState(h, SID1)
    // 确定性 absent 与「探测失败」是两回事：absent = 禁用目的已达成 → 计入核对、不进 unverified
    expect(st.enforceCheck.unverified).toEqual([])
    expect(st.enforceCheck.checked).toBe(1)
    expect(st.enforceCheck.stillVisible).toEqual([])
    const row = st.tools.find((t: any) => t.name === 'pwsh')
    expect(row.description).toBe('已禁用（当前工具集中不可见）')
    // 零回归：无探测失败 → 清单仍算完整
    expect(st.toolListComplete).toBe(true)
  })

  it('E3 宿主没有 names()（拿不到作用域级已知名集）→ 清单标为不完整 + 保守全量 enforce', async () => {
    const h = await boot(['pwsh', 'read'], [{ sid: SID1, known: ['pwsh', 'read'] }], { ptc: true, noNames: true, globalKnown: ['pwsh', 'read'] })
    const st = await getState(h, SID1)
    expect(st.toolListComplete).toBe(false)
    // 保守：已知名集不可得 → 一律 enforce（宁可多禁，不静默放过）
    expect(h.restrictCalls).toEqual([{ sid: SID1, deny: ['pwsh', 'read'] }])
    expect(st.failures).toEqual([])
  })
})

describe('PTC 根会话：MCP 整组禁用判定如实反映实际生效情况', () => {
  it('D8 禁用没生效时不得判为「整组已隐藏」（旧逻辑：根视图只有 run_code → 恒判已隐藏）', async () => {
    const h = await boot(['mcp__lark__t0'], [{ sid: SID1, known: ['mcp__lark__t0', 'mcp__lark__t1'] }], { ptc: true })
    h.setHonorRestrict(false)
    await applyNow(h, SID1)
    const st = await getState(h, SID1)
    expect(st.mcpHiddenServers).toEqual([])
  })

  it('D8b 禁用真的生效后，整组 server 才判为已隐藏', async () => {
    const h = await boot(['mcp__lark__t0', 'mcp__lark__t1'], [{ sid: SID1, known: ['mcp__lark__t0', 'mcp__lark__t1'] }], { ptc: true })
    const st = await getState(h, SID1)
    expect(st.mcpHiddenServers).toEqual(['lark'])
  })
})

describe('普通 native 会话零回归', () => {
  it('D7 native 根：可见集里的工具照常挂 restrict，不可见的照旧 absent-ok（口径与 0.8.x 一致）', async () => {
    const h = await boot(['pwsh', 'mcp__lark__ghost'], [{ sid: SID1, known: ['pwsh', 'read'] }], { ptc: false, globalKnown: ['pwsh', 'read', 'mcp__lark__ghost'] })
    expect(h.restrictCalls).toEqual([{ sid: SID1, deny: ['pwsh'] }])
    const st = await getState(h, SID1)
    expect(st.failures).toEqual([])
    expect(st.applied).toMatchObject({ absentOk: 1, partial: false })
    expect(st.ptcRoot).toBe(false)
    // native 会话自检同样可用（宿主有 getRegistration）
    expect(st.enforceCheck).toMatchObject({ checked: 2, stillVisible: [] })
  })
})

describe('纯逻辑（derive.ts）', () => {
  it('U1 根视图含 run_code = PTC 程序根；否则不是', () => {
    expect(isPtcProgramRoot([{ name: 'run_code' }])).toBe(true)
    expect(isPtcProgramRoot([{ name: 'pwsh' }, { name: 'read' }])).toBe(false)
    expect(isPtcProgramRoot([])).toBe(false)
  })

  it('U2 resolveScopeTools：PTC 根按名探测可见集；native 根原样返回根视图', () => {
    const probe = (n: string): { name: string } | undefined => (n === 'pwsh' ? { name: 'pwsh' } : undefined)
    const ptc = resolveScopeTools([{ name: 'run_code' }], ['pwsh', 'read', 'run_code'], probe, true)
    expect(ptc.ptcRoot).toBe(true)
    expect(ptc.visible.map((t) => t.name)).toEqual(['pwsh'])
    const native = resolveScopeTools([{ name: 'pwsh' }, { name: 'read' }], ['pwsh'], probe, true)
    expect(native.ptcRoot).toBe(false)
    expect(native.visible.map((t) => t.name)).toEqual(['pwsh', 'read'])
  })

  it('U3 bucketDeniedToolsPtc：作用域已知名集里的名字一律 enforce；不存在的才 absent-ok；已知集缺失时保守全禁', () => {
    const known = new Set(['pwsh', 'read'])
    const b1 = bucketDeniedToolsPtc(['pwsh', 'read', 'ghost'], new Set(), known)
    expect(b1.enforce).toEqual(['pwsh', 'read'])
    expect(b1.absentOk).toEqual(['ghost'])
    const b2 = bucketDeniedToolsPtc(['pwsh', 'ghost'], new Set(), undefined)
    expect(b2.enforce).toEqual(['pwsh', 'ghost'])
    expect(b2.absentOk).toEqual([])
  })

  it('U4 compareEnforcement：仍可见的名字被点名；探测抛错不计入', () => {
    const r = compareEnforcement(['a', 'b', 'c'], (n) => {
      if (n === 'a') return true
      if (n === 'b') throw new Error('probe failed')
      return false
    })
    expect(r.stillVisible).toEqual(['a'])
    expect(r.checked).toBe(2)
    // 0.9.0 补丁：探测抛错的名字进 unverified（既不算通过，也不算未生效）
    expect(r.unverified).toEqual(['b'])
  })

  it('U5 readScopeKnownNames：只接受 {known: Set<string>} 形状', () => {
    expect(readScopeKnownNames({ known: new Set(['a']) })).toEqual(new Set(['a']))
    expect(readScopeKnownNames({ known: ['a'] })).toBeUndefined()
    expect(readScopeKnownNames(null)).toBeUndefined()
  })
})
