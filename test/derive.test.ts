/**
 * 特征测试（阶段 0.5）：锁定 derive.ts 三函数的当前行为。
 * 这些断言全部来自 0.6.9 已发布实现的实际语义（含历史缺陷修复的回归锚点），
 * 重构只许「行为保持」——任何一条红 = 语义漂移。
 */
import { describe, it, expect } from 'vitest'
import { absentReappeared, bucketDeniedTools, computeEffective, computeFullyDisabled, filterMaskedSection, groupFailures, listVisibleTools, projectToolView, sameDenial } from '../src/derive.ts'
import type { DenialSet, ToolView } from '../src/derive.ts'

const ds = (partial: Partial<DenialSet>): DenialSet => ({
  deniedTools: [],
  deniedSkills: [],
  ...partial,
})

describe('computeEffective（V2-1 继承+覆写）', () => {
  it('空 store → 全空集', () => {
    expect(computeEffective(ds({}), undefined)).toEqual({
      deniedTools: [],
      deniedSkills: [],
      releasedTools: [],
      releasedSkills: [],
    })
  })

  it('session 无记录 = 纯 global', () => {
    const g = ds({ deniedTools: ['mcp__lark__a', 'pwsh'], deniedSkills: ['humanizer'] })
    expect(computeEffective(g, undefined)).toEqual({
      deniedTools: ['mcp__lark__a', 'pwsh'],
      deniedSkills: ['humanizer'],
      releasedTools: [],
      releasedSkills: [],
    })
  })

  it('session.denied 并入 global（额外禁用）', () => {
    const g = ds({ deniedTools: ['pwsh'] })
    const s = ds({ deniedTools: ['grep'] })
    expect(computeEffective(g, s).deniedTools).toEqual(['grep', 'pwsh'])
  })

  it('session.released 只放行本会话（released 不进 denied，也不清 global 放行语义）', () => {
    const g = ds({ deniedSkills: ['humanizer', 'grilling'] })
    const s = ds({ releasedSkills: ['humanizer'] })
    const eff = computeEffective(g, s)
    expect(eff.deniedSkills).toEqual(['grilling'])
    // released 原样回带（供面板灰显继承项）
    expect(eff.releasedSkills).toEqual(['humanizer'])
  })

  it('global.released 也能解禁（全局层面放行）', () => {
    const g = ds({ deniedTools: ['pwsh', 'grep'], releasedTools: ['pwsh'] })
    expect(computeEffective(g, undefined).deniedTools).toEqual(['grep'])
  })

  it('排序确定性：denied*/released* 均按字典序输出', () => {
    const eff = computeEffective(
      ds({ deniedTools: ['z', 'a', 'm'] }),
      ds({ deniedTools: ['b'], releasedTools: ['y', 'c'] }),
    )
    expect(eff.deniedTools).toEqual(['a', 'b', 'm', 'z'])
    expect(eff.releasedTools).toEqual(['c', 'y'])
  })

  it('读取侧不过滤陈旧放行（0.6.8 ⑧ 数学 no-op 定案的回归锚点）：released ∉ denied 不报错也不影响', () => {
    const g = ds({ deniedTools: ['pwsh'] })
    const s = ds({ releasedTools: ['never-denied'] })
    const eff = computeEffective(g, s)
    expect(eff.deniedTools).toEqual(['pwsh'])
    expect(eff.releasedTools).toEqual(['never-denied'])
  })

  it('同一项同时出现在 session.released 与 session.denied → released 胜（后处理优先）', () => {
    const s = ds({ deniedTools: ['x'], releasedTools: ['x'] })
    expect(computeEffective(ds({}), s).deniedTools).toEqual([])
  })
})

describe('computeFullyDisabled（0.6.9 server 整体禁用判定）', () => {
  const view = (known: string[], visible: string[]): ToolView => ({
    knownNames: new Set(known),
    visible: new Map(visible.map((n) => [n, {}])),
  })

  it('null/undefined view 或缺字段 → null（fail-open：宿主无 view 能力时不遮蔽）', () => {
    expect(computeFullyDisabled(null)).toBeNull()
    expect(computeFullyDisabled(undefined)).toBeNull()
    expect(computeFullyDisabled({ knownNames: undefined as never, visible: new Map() })).toBeNull()
    expect(computeFullyDisabled({ knownNames: new Set(), visible: undefined as never })).toBeNull()
  })

  it('server 工具全可见 → 不判定整体禁用', () => {
    expect(computeFullyDisabled(view(['mcp__lark__a', 'mcp__lark__b'], ['mcp__lark__a', 'mcp__lark__b']))).toEqual(new Set())
  })

  it('server 部分可见 → 不判定（判据是 visible===0，不是「有禁用」）', () => {
    expect(computeFullyDisabled(view(['mcp__lark__a', 'mcp__lark__b'], ['mcp__lark__b']))).toEqual(new Set())
  })

  it('server 全禁（known>0 且 visible=0）→ 判定整体禁用', () => {
    expect(computeFullyDisabled(view(['mcp__lark__a', 'mcp__lark__b'], []))).toEqual(new Set(['lark']))
  })

  it('多 server 混合：只挑出全禁的那个', () => {
    const v = view(
      ['mcp__lark__a', 'mcp__lark__b', 'mcp__win__x', 'pwsh'],
      ['mcp__lark__a', 'pwsh'],
    )
    expect(computeFullyDisabled(v)).toEqual(new Set(['win']))
  })

  it('贪心版 MCP_RE（0.5.1）：取最后一个 __ 作分隔，兼容含点的 server 名', () => {
    const v = view(['mcp__my.server__tool__extra'], [])
    expect(computeFullyDisabled(v)).toEqual(new Set(['my.server__tool']))
  })

  it('非 mcp__ 名不计数（内置工具不影响判定）', () => {
    const v = view(['pwsh', 'grep', 'mcp__x__t'], ['pwsh', 'grep'])
    expect(computeFullyDisabled(v)).toEqual(new Set(['x']))
  })

  it('known 里没有但 visible 里有的名字不产生判定（以 registered 为基准）', () => {
    const v = view([], ['mcp__ghost__t'])
    expect(computeFullyDisabled(v)).toEqual(new Set())
  })
})

describe('filterMaskedSection（0.6.9 名单节遮蔽）', () => {
  const list = (names: string[]): string =>
    `## MCP resource servers\n\nThe following servers provide resources: ${JSON.stringify(names)}.`

  it('hidden 空/null → 原文直通（parsed=false，调用方语义 = 不触碰诊断状态）', () => {
    const raw = list(['a', 'b'])
    expect(filterMaskedSection(raw, new Set())).toEqual({ out: raw, parsed: false })
    expect(filterMaskedSection(raw, null)).toEqual({ out: raw, parsed: false })
  })

  it('剔除隐藏 server，保留其余并保持 JSON 数组形态', () => {
    const res = filterMaskedSection(list(['lark', 'win', 'other']), new Set(['win']))
    expect(res.parsed).toBe(true)
    expect(res.out).toBe(
      `## MCP resource servers\n\nThe following servers provide resources: ${JSON.stringify(['lark', 'other'])}.`,
    )
  })

  it('全部剔除 → 整节输出空串（与「没有这一节」等价）', () => {
    const res = filterMaskedSection(list(['lark']), new Set(['lark']))
    expect(res).toEqual({ out: '', parsed: true })
  })

  it('hidden 名不在名单里 → 原样保留（无多余改动）', () => {
    const raw = list(['lark'])
    const res = filterMaskedSection(raw, new Set(['nope']))
    expect(res.out).toBe(raw)
    expect(res.parsed).toBe(true)
  })

  it('名单形状不认识（宿主改措辞：无结尾句点）→ 原文照发 + parsed=false（诊断可见）', () => {
    const raw = 'servers: ["a","b"]'
    expect(filterMaskedSection(raw, new Set(['a']))).toEqual({ out: raw, parsed: false })
  })

  it('名单非字符串数组（数字）→ 原文照发 + parsed=false', () => {
    const raw = 'servers: [1,2].'
    expect(filterMaskedSection(raw, new Set(['a']))).toEqual({ out: raw, parsed: false })
  })

  it('JSON 损坏 → 原文照发 + parsed=false', () => {
    const raw = 'servers: ["a",. '
    expect(filterMaskedSection(raw, new Set(['a']))).toEqual({ out: raw, parsed: false })
  })

  it('原文前缀含多行/冒号（[\s\S]* 贪婪匹配从最后一个「: 」起锚名单）', () => {
    const raw = '# Title\n## MCP resource servers\n\nResources: ["a","b"].'
    const res = filterMaskedSection(raw, new Set(['b']))
    expect(res.out).toBe('# Title\n## MCP resource servers\n\nResources: ["a"].')
    expect(res.parsed).toBe(true)
  })
})

// ── isBackingOff（阶段 2 抽出：0.5.2 W6 / 0.5.5 H4 退避语义）────────
import { isBackingOff, BACKOFF_MIN_FAILS, BACKOFF_WINDOW_MS } from '../src/derive.ts'

describe('isBackingOff', () => {
  const rec = (partial: boolean, failCount: number, lastFailAt: number) => ({ partial, failCount, lastFailAt })

  it('null/undefined（首次执行）永不退避', () => {
    expect(isBackingOff(null, 1000)).toBe(false)
    expect(isBackingOff(undefined, 1000)).toBe(false)
  })
  it('failCount 未达阈值不退避（W6 阈值 = 5）', () => {
    expect(BACKOFF_MIN_FAILS).toBe(5)
    expect(isBackingOff(rec(true, 4, 1000), 2000)).toBe(false)
  })
  it('达标且在窗口内 → 退避', () => {
    expect(BACKOFF_WINDOW_MS).toBe(30000)
    expect(isBackingOff(rec(true, 5, 1000), 30000)).toBe(true)
    expect(isBackingOff(rec(true, 7, 1000), 30999)).toBe(true)
  })
  it('窗口外（>=30s）不退避 → 恢复重试（H4：退避真实可达且有出口）', () => {
    expect(isBackingOff(rec(true, 5, 1000), 31000)).toBe(false)
  })
  it('非 partial（成功过）不退避', () => {
    expect(isBackingOff(rec(false, 9, 1000), 2000)).toBe(false)
  })
  it('窗口边界恰为 30000ms → 不退避（< 严格小于）', () => {
    expect(isBackingOff(rec(true, 5, 1000), 1000 + 30000)).toBe(false)
  })
})

// ── S6（2026-11-30 冻结语义）：sameDenial ──────────────────────────
describe('sameDenial（冻结基准 vs 当前期望的一致性判定）', () => {
  const full = (t: string[], s: string[]): DenialSet => ({ deniedTools: t, deniedSkills: s })
  it('deny 集一致 → true', () => {
    expect(sameDenial(full(['a', 'b'], ['s1']), full(['a', 'b'], ['s1']))).toBe(true)
  })
  it('deniedTools 不同 → false', () => {
    expect(sameDenial(full(['a'], []), full(['a', 'b'], []))).toBe(false)
  })
  it('deniedSkills 不同 → false', () => {
    expect(sameDenial(full([], ['s1']), full([], ['s1', 's2']))).toBe(false)
  })
  it('released 不同但 deny 集相同 → true（released 是派生展示，不影响实际禁用集）', () => {
    expect(sameDenial(
      { deniedTools: ['a'], deniedSkills: [], releasedTools: ['x'] },
      { deniedTools: ['a'], deniedSkills: [], releasedTools: ['y'] },
    )).toBe(true)
  })
  it('任一侧 null/undefined → false（null = 从未冻结，需要对齐）', () => {
    expect(sameDenial(null, full([], []))).toBe(false)
    expect(sameDenial(full([], []), undefined)).toBe(false)
    expect(sameDenial(null, null)).toBe(false)
  })
})

// ── 0.8.1（DSH 0.3.0-rc.1 适配）：listVisibleTools / projectToolView ──────────────
// 背景：dsh-tools 0.2.3-alpha.2 起移除 schemas() 与 view()；0.8.0 在 0.3.0-rc.1 上
// `ctx.tools.schemas is not a function` → 已知工具集恒空 → 工具禁用整体失效。
describe('listVisibleTools（0.8.1 宿主工具枚举版本适配）', () => {
  const entries = [
    { name: 'pwsh', description: 'run powershell', parameters: {}, output: {} },
    { name: 'mcp__lark__a', description: 'lark a', parameters: {}, output: {} },
  ]
  it('新宿主（仅 getAll）：走 getAll(scope)，并把条目投影为 {name, description}', () => {
    const seen: unknown[] = []
    const tools = { getAll(scope?: unknown) { seen.push(scope); return entries } }
    expect(listVisibleTools(tools, 'AGENT')).toEqual([
      { name: 'pwsh', description: 'run powershell' },
      { name: 'mcp__lark__a', description: 'lark a' },
    ])
    expect(seen).toEqual(['AGENT'])
  })
  it('旧宿主（仅 schemas）：回退 schemas(scope)', () => {
    const seen: unknown[] = []
    const tools = { schemas(scope?: unknown) { seen.push(scope); return entries } }
    expect(listVisibleTools(tools, 'AGENT').map((t) => t.name)).toEqual(['pwsh', 'mcp__lark__a'])
    expect(seen).toEqual(['AGENT'])
  })
  it('两者都有 → getAll 优先（0.3 宿主上 schemas 已不存在，但以优先级锁定语义）', () => {
    const tools = {
      getAll: () => [{ name: 'from-getAll' }],
      schemas: () => [{ name: 'from-schemas' }],
    }
    expect(listVisibleTools(tools).map((t) => t.name)).toEqual(['from-getAll'])
  })
  it('两者都没有（异常宿主）→ 空数组（fail-open，调用方按空集处理）', () => {
    expect(listVisibleTools({})).toEqual([])
    expect(listVisibleTools({} as never, 'AGENT')).toEqual([])
  })
  it('缺 description / description 非字符串 / 缺 name 的条目 → 丢弃坏条目，其余保留', () => {
    const tools = { getAll: () => [{ name: 'a' }, { name: 'b', description: 42 }, { description: 'no name' }, { name: '' }, { name: 'c', description: 'ok' }] }
    expect(listVisibleTools(tools)).toEqual([{ name: 'a' }, { name: 'b' }, { name: 'c', description: 'ok' }])
  })
  it('宿主方法 throw → 原样抛出（不吞错：空数组会掩盖故障）', () => {
    const tools = { getAll() { throw new Error('TOOL_REGISTRY_UNAVAILABLE') } }
    expect(() => listVisibleTools(tools)).toThrow('TOOL_REGISTRY_UNAVAILABLE')
  })
  it('以服务对象为 this 调用（方法调用语法，宿主实现依赖 this）', () => {
    const tools = {
      label: 'svc',
      getAll() { return [{ name: this.label }] },
    }
    expect(listVisibleTools(tools)).toEqual([{ name: 'svc' }])
  })
})

describe('projectToolView（0.8.1 tools.view 缺失时的等价投影）', () => {
  const mcpRe = /^mcp__(.+)__(.+)$/
  it('server 工具全部被本插件 deny（可见集中没有）→ 整体禁用命中', () => {
    const view = projectToolView(['pwsh'], ['mcp__lark__a', 'mcp__lark__b'])
    expect(computeFullyDisabled(view, mcpRe)).toEqual(new Set(['lark']))
  })
  it('server 仍有可见工具 → 不命中（即使另一个工具被 deny）', () => {
    const view = projectToolView(['mcp__lark__a', 'pwsh'], ['mcp__lark__b'])
    expect(computeFullyDisabled(view, mcpRe)).toEqual(new Set())
  })
  it('restrict 尚未生效（deny 已记录但工具仍可见）→ 不命中（遮蔽与工具清单同步变化）', () => {
    const view = projectToolView(['mcp__lark__a'], ['mcp__lark__a'])
    expect(computeFullyDisabled(view, mcpRe)).toEqual(new Set())
  })
  it('非本插件造成的隐藏（可见集为空且无 deny 记录）→ 不命中（比宿主继承面口径更保守）', () => {
    const view = projectToolView([], [])
    expect(computeFullyDisabled(view, mcpRe)).toEqual(new Set())
  })
  it('deny 集里的非 mcp 名不参与 server 统计', () => {
    const view = projectToolView(['mcp__lark__a'], ['pwsh', 'grep'])
    expect(computeFullyDisabled(view, mcpRe)).toEqual(new Set())
  })
  it('投影形状与 ToolView 契约一致：visible 的键 = 可见名；knownNames ⊇ visible ∪ deny', () => {
    const view = projectToolView(['a', 'b'], ['b', 'c'])
    expect([...view.visible.keys()]).toEqual(['a', 'b'])
    expect(view.knownNames).toEqual(new Set(['a', 'b', 'c']))
  })
})

// ── 0.8.1（用户 2026-12-14 需求）：groupFailures 告警条按原因聚合 ──────────────
describe('groupFailures（0.8.1 告警条按失败原因聚合）', () => {
  const f = (name: string, kind: 'temporary' | 'permanent', reason: string, fails = 1) => ({ name, kind, reason, fails })
  const larks = Array.from({ length: 20 }, (_, i) => `mcp__lark__t${i}`)

  it('同 kind + 同 reason 归一组；>3 项且同一 MCP server → 「mcp__S__*（N 项）」', () => {
    const g = groupFailures(larks.map((n) => f(n, 'permanent', 'not present')), larks)
    expect(g.length).toBe(1)
    expect(g[0]).toMatchObject({ kind: 'permanent', reason: 'not present', label: 'mcp__lark__*（20 项）', text: '本会话工具集中不存在或不可禁用' })
    expect(g[0].names).toEqual([...larks].sort())
  })

  it('1–3 项逐列名字（顿号分隔），不折叠成前缀', () => {
    expect(groupFailures([f('a', 'temporary', 'conn')], ['a'])[0].label).toBe('a')
    expect(groupFailures([f('b', 'temporary', 'conn'), f('a', 'temporary', 'conn')], ['a', 'b'])[0].label).toBe('a、b')
    expect(groupFailures([f('c', 'temporary', 'conn'), f('a', 'temporary', 'conn'), f('b', 'temporary', 'conn')], ['a', 'b', 'c'])[0].label).toBe('a、b、c')
  })

  it('>3 项但跨 server / 含非 MCP → 前 3 个 + 「等 N 项」', () => {
    const names = ['mcp__a__x', 'mcp__b__y', 'pwsh', 'read']
    const g = groupFailures(names.map((n) => f(n, 'permanent', 'r')), names)
    expect(g[0].label).toBe('mcp__a__x、mcp__b__y、pwsh 等 4 项')
  })

  it('只保留 activeNames 里的名字：不在禁用集的失败记录（含 permanent 残留）一律滤掉', () => {
    const rows = [f('keep', 'temporary', 'conn'), f('ghost_a', 'permanent', 'gone'), f('ghost_b', 'permanent', 'gone')]
    const g = groupFailures(rows, ['keep'])
    expect(g.length).toBe(1)
    expect(g[0].names).toEqual(['keep'])
    expect(groupFailures(rows, [])).toEqual([])
  })

  it('同 kind 不同 reason 分组；temporary 组排在 permanent 前；组内去重', () => {
    const rows = [
      f('z', 'permanent', 'B'),
      f('a', 'permanent', 'A'),
      f('m', 'temporary', 'conn'),
      f('m', 'temporary', 'conn'),
    ]
    const g = groupFailures(rows, ['z', 'a', 'm'])
    expect(g.map((x) => [x.kind, x.reason])).toEqual([['temporary', 'conn'], ['permanent', 'A'], ['permanent', 'B']])
    expect(g[0].names).toEqual(['m'])
  })

  it('空输入 / null / undefined → []', () => {
    expect(groupFailures([], ['x'])).toEqual([])
    expect(groupFailures(null, ['x'])).toEqual([])
    expect(groupFailures(undefined, ['x'])).toEqual([])
  })

  it('未知 kind 按 permanent 处理（文案取 permanent）；缺 reason 归空串组；坏条目跳过', () => {
    const bad = [
      { name: 'u', kind: 'weird', reason: 'x', fails: 1 },
      { name: 'noreason', kind: 'permanent', reason: undefined, fails: 1 },
      { name: '', kind: 'permanent', reason: 'x', fails: 1 },
      null,
    ] as never
    const g = groupFailures(bad, ['u', 'noreason'])
    expect(g.map((x) => [x.kind, x.reason, x.names[0]])).toEqual([['permanent', '', 'noreason'], ['permanent', 'x', 'u']])
    expect(g.every((x) => x.text === '本会话工具集中不存在或不可禁用')).toBe(true)
  })
})

// ── 0.8.3：禁用判定——工具不在会话当前可见集 = 目的已达成（absent-ok），不入失败 ──────────
describe('bucketDeniedTools（0.8.3 禁用名单按会话可见集分桶）', () => {
  const larks = Array.from({ length: 23 }, (_, i) => `mcp__lark__t${i}`)
  const set = (names: string[]) => new Set(names)

  it('N1 现网「专利」回放：23 个 lark 全部不在会话可见集、新宿主无继承面 → 全部 absentOk，enforce/missing 皆空', () => {
    // 新宿主（dsh-tools 0.3.0-rc.1）没有 tools.view → inherited=undefined
    const b = bucketDeniedTools(larks, set(['pwsh', 'read']), undefined)
    expect(b.enforce).toEqual([])
    expect(b.missing).toEqual([])
    expect(b.absentOk).toEqual(larks)
  })

  it('N2 在可见集里 → enforce（正常挂 restrict）；可见集与禁用集部分重叠时各归各桶', () => {
    const b = bucketDeniedTools(['pwsh', 'mcp__lark__t0', 'grep'], set(['pwsh', 'read', 'mcp__lark__t0']))
    expect(b.enforce).toEqual(['pwsh', 'mcp__lark__t0'])
    expect(b.absentOk).toEqual(['grep'])
    expect(b.missing).toEqual([])
  })

  it('N3 旧宿主（有 tools.view 继承面）：名字在继承面但不可见 = 被 restrict 隐藏 → absentOk；继承面里也没有 → missing（保留 permanent）', () => {
    const visible = set(['pwsh'])
    const inherited = set(['pwsh', 'mcp__lark__t0', 'mcp__lark__t1'])
    const b = bucketDeniedTools(['pwsh', 'mcp__lark__t0', 'typo_tool'], visible, inherited)
    expect(b.enforce).toEqual(['pwsh'])
    expect(b.absentOk).toEqual(['mcp__lark__t0'])
    // 0.2.x 取舍：宿主明确否认该名字存在于继承面 → 仍是 permanent（多半是拼写错误 / 已下线）
    expect(b.missing).toEqual(['typo_tool'])
  })

  it('N4 inherited 为 null/空集 的边界：null 视同不提供 → absentOk；空集视同提供且其中没有 → missing', () => {
    expect(bucketDeniedTools(['x'], set([]), null)).toEqual({ enforce: [], absentOk: ['x'], missing: [] })
    expect(bucketDeniedTools(['x'], set([]), set([]))).toEqual({ enforce: [], absentOk: [], missing: ['x'] })
  })

  it('N5 新宿主上「拼写错误」也只能是 absentOk（无继承面可证伪）——这是有意的取舍：宁可少报，不每 2s 刷一条假失败', () => {
    expect(bucketDeniedTools(['mcp__lark__typo'], set(['pwsh']), undefined).missing).toEqual([])
  })

  it('N6 坏条目跳过（空串 / 非字符串），顺序保持输入顺序', () => {
    const b = bucketDeniedTools(['b', '', 'a', 42 as unknown as string], set(['a']))
    expect(b).toEqual({ enforce: ['a'], absentOk: ['b'], missing: [] })
  })

  it('N7 空禁用集 → 三桶皆空', () => {
    expect(bucketDeniedTools([], set(['pwsh']))).toEqual({ enforce: [], absentOk: [], missing: [] })
  })
})

describe('absentReappeared（0.8.3 absent-ok 名字重现检测）', () => {
  it('R1 仍未出现 → 空（sweep 照常短路）；部分出现 → 只返回出现的那些；全部出现 → 全量', () => {
    const absent = ['mcp__lark__t0', 'mcp__lark__t1', 'pwsh']
    expect(absentReappeared(absent, new Set(['read', 'grep']))).toEqual([])
    expect(absentReappeared(absent, new Set(['mcp__lark__t1', 'read']))).toEqual(['mcp__lark__t1'])
    expect(absentReappeared(absent, new Set(absent))).toEqual(absent)
  })

  it('R2 absent 为空 → 恒空（常规会话零开销路径的语义锚点）', () => {
    expect(absentReappeared([], new Set(['x']))).toEqual([])
  })
})
