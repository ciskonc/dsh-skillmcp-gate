/**
 * dsh-skillmcp-gate — 纯逻辑抽取（阶段 0.5，测试流程方案 v0.2 第七节）。
 * 从 src/index.ts 的 apply() 闭包中抽出三段纯计算，改为参数注入，使其可被
 * vitest 特征测试直接锁定（原闭包保留为薄委托，行为不变）：
 *  - computeEffective        ← index.ts effective(:543)
 *  - computeFullyDisabled    ← index.ts fullyDisabledServers(:841) 的计算半段
 *  - filterMaskedSection     ← index.ts maskSectionText(:885) 的名单改写半段
 * 本文件禁止 import cordis / node 内建以外的运行时依赖——保证测试零宿主环境。
 */

export type DenialSet = {
  deniedTools: string[]
  deniedSkills: string[]
  releasedTools?: string[]
  releasedSkills?: string[]
}

/**
 * 冻结基准与当前期望集是否一致（S6 行为变更，2026-11-30 用户裁决）。
 * 两个 DenialSet 均由 computeEffective 产出（denied* 已排序）→ join 后逐位比较即可。
 * 任一侧为 null/undefined 视为不一致（null = 从未冻结过，需要对齐）。
 */
export function sameDenial(a: DenialSet | null | undefined, b: DenialSet | null | undefined): boolean {
  if (!a || !b) return false
  return a.deniedTools.join('\n') === b.deniedTools.join('\n') && a.deniedSkills.join('\n') === b.deniedSkills.join('\n')
}

/** 0.6.9 宿主 tools.view(scope) 的只读投影（与 index.ts 的 ToolView 同形） */
export type ToolView = { visible: Map<string, unknown>; knownNames: Set<string> }

/**
 * V2-1 继承+覆写语义：global 是默认禁用集，session 的 released* 是「本会话放行」，
 * session 的 denied* 是「本会话额外禁用」。最终生效 = (global ∪ session.denied) − released。
 * 读取侧不过滤陈旧放行——`denySet − released` ≡ `denySet − (released ∩ denySet)`（0.6.8 定案）。
 */
export function computeEffective(global: DenialSet, session?: DenialSet | null): DenialSet {
  const denyT = new Set([...(global.deniedTools ?? []), ...(session?.deniedTools ?? [])])
  const denyS = new Set([...(global.deniedSkills ?? []), ...(session?.deniedSkills ?? [])])
  for (const n of session?.releasedTools ?? []) denyT.delete(n)
  for (const n of session?.releasedSkills ?? []) denyS.delete(n)
  for (const n of global.releasedTools ?? []) denyT.delete(n)
  for (const n of global.releasedSkills ?? []) denyS.delete(n)
  return {
    deniedTools: [...denyT].sort(),
    deniedSkills: [...denyS].sort(),
    releasedTools: [...(session?.releasedTools ?? [])].sort(),
    releasedSkills: [...(session?.releasedSkills ?? [])].sort(),
  }
}

/**
 * 「server 整体禁用」判定：该作用域里 mcp__S__* 已注册数 > 0 且可见数 = 0。
 * 输入 = tools.view(agent) 的投影（可为 null/undefined，如宿主无 view 方法或调用 throw
 * ——这两种情形由调用方在注入前处理并返回 null，本函数只在 view 形状合法时被调）。
 */
export function computeFullyDisabled(view: ToolView | null | undefined, mcpRe?: RegExp): Set<string> | null {
  if (!view?.knownNames || !view?.visible) return null
  const re = mcpRe ?? /^mcp__(.+)__(.+)$/
  const registered = new Map<string, number>()
  const visibleCount = new Map<string, number>()
  const bump = (counter: Map<string, number>, name: string): void => {
    const m = re.exec(name)
    if (m) counter.set(m[1], (counter.get(m[1]) ?? 0) + 1)
  }
  for (const name of view.knownNames) bump(registered, name)
  for (const name of view.visible.keys()) bump(visibleCount, name)
  const out = new Set<string>()
  for (const [server, total] of registered) if (total > 0 && (visibleCount.get(server) ?? 0) === 0) out.add(server)
  return out
}

/** 宿主工具枚举服务的最小形状（dsh-tools 的版本差异在此吸收） */
export type ToolsEnumerationSource = {
  /** dsh-tools >=0.3（0.2.3-alpha.2 起）：getAll(scope?) = 该作用域当前可见的根注册表条目 */
  getAll?(scope?: unknown): unknown
  /** dsh-tools <0.3：schemas(scope?)（已移除，仅旧宿主路径） */
  schemas?(scope?: unknown): unknown
}

/**
 * 0.8.1（DSH 0.3.0-rc.1 适配）：宿主工具枚举的版本适配投影。
 * 背景：dsh-tools 自 0.2.3-alpha.2 起移除 `schemas()`（升级指南 tool-registry-roots），
 *   0.8.0 在 0.3.0-rc.1 上表现为 `ctx.tools.schemas is not a function` → 已知工具集恒空 →
 *   全部被禁工具被判 permanent 失败 → 工具禁用整体失效（现网 trace 实证 tools=0/23）。
 * 规则：getAll 优先（新宿主），schemas 回退（旧宿主）；条目只投影 name/description。
 * 宿主方法 throw 原样抛出（由调用方 trace + fail-open，不在这里吞掉——空数组会掩盖故障）。
 */
export function listVisibleTools(
  tools: ToolsEnumerationSource,
  scope?: unknown,
): { name: string; description?: string }[] {
  const project = (list: unknown): { name: string; description?: string }[] => {
    if (!Array.isArray(list)) return []
    const out: { name: string; description?: string }[] = []
    for (const raw of list) {
      const name = (raw as { name?: unknown } | null)?.name
      if (typeof name !== 'string' || name.length === 0) continue
      const description = (raw as { description?: unknown } | null)?.description
      out.push(typeof description === 'string' ? { name, description } : { name })
    }
    return out
  }
  if (typeof tools.getAll === 'function') return project(tools.getAll(scope))
  if (typeof tools.schemas === 'function') return project(tools.schemas(scope))
  return []
}

/**
 * 0.8.1（DSH 0.3.0-rc.1 适配）：`tools.view()` 已移除后的等价投影，供 computeFullyDisabled 消费。
 *   visible = 该作用域当前可见的工具名；
 *   knownNames = visible ∪ 本插件对该会话已禁用的工具名（= 被 restrict 隐藏的那部分）。
 * 原宿主口径的 knownNames 是「继承面（含被 restrict 隐藏的）」；新口径把「隐藏」限定为本插件 deny
 *   所致——判据从「server 已注册数>0 且可见数=0」变为「server 有（可见 ∪ 被本插件 deny）的工具且可见数=0」，
 *   非本插件造成的隐藏不再触发遮蔽（更保守，且与 guard/节遮蔽的目的——配合本插件禁用——一致）。
 */
export function projectToolView(visibleNames: Iterable<string>, deniedNames: Iterable<string>): ToolView {
  const visible = new Map<string, unknown>()
  for (const n of visibleNames) visible.set(n, true)
  const knownNames = new Set<string>(visible.keys())
  for (const n of deniedNames) knownNames.add(n)
  return { visible, knownNames }
}

/** 一条 enforcement 失败记录（与 host /state.failures 元素同形） */
export type FailureRecord = { name: string; kind: 'temporary' | 'permanent'; reason: string; fails: number }
/** 按失败原因聚合后的一行 */
export type FailureGroup = {
  kind: 'temporary' | 'permanent'
  /** host 侧原始原因（取证用；面板放 title） */
  reason: string
  /** 组内全部工具名（已排序；去重） */
  names: string[]
  /** 合并后的展示名：1–3 个逐列；更多时同一 MCP server 用 `mcp__S__*（N 项）`，否则前 3 个 + `等 N 项` */
  label: string
  /** 原因文案 */
  text: string
}

/** 失败类别 → 面板文案（与 0.6.x 起的逐行文案保持一致，只是不再逐项重复） */
export const FAILURE_REASON_TEXT: Record<FailureRecord['kind'], string> = {
  permanent: '本会话工具集中不存在或不可禁用',
  temporary: '暂时失败，将自动重试',
}

function summarizeFailureNames(names: string[], mcpRe: RegExp): string {
  if (names.length <= 3) return names.join('、')
  const servers = new Set<string>()
  for (const n of names) {
    const m = mcpRe.exec(n)
    if (m) servers.add(m[1])
  }
  if (servers.size === 1) return `mcp__${[...servers][0]}__*（${names.length} 项）`
  return `${names.slice(0, 3).join('、')} 等 ${names.length} 项`
}

/** 禁用名单按「该会话当前工具集」分桶的结果（0.8.3） */
export type DeniedBuckets = {
  /** 在会话当前可见集里 → 正常挂 restrict */
  enforce: string[]
  /** 不在会话当前可见集里，且没有证据表明它「不存在」→ 禁用目的已达成（模型本来就看不到），不入失败 */
  absentOk: string[]
  /** 宿主给出了 restrict 之前的继承面、其中没有该名字 → 该会话确实没有这个工具（仅旧宿主可达） */
  missing: string[]
}

/**
 * 0.8.3（现网「专利」会话假警报）：禁用名单按该会话**当前可见集**（restrict 之后的视图）分桶。
 * 背景：enforce 此前把「不在 `tools.getAll(agent)` 里」一律判为 permanent 失败。但 getAll 是 restrict
 *   **之后**的视图，且 MCP 工具带连接生命周期——某个会话的作用域里本来就没有这些工具时（宿主未给该
 *   agent 注册 / 尚未连上），模型本来就看不到它们，禁用目的其实已经达成；旧判定却每 2s 记一次失败并
 *   刷上面板告警条（现网 trace：`tools=0/23 failures=…:permanent` 连刷数百轮）。
 * 规则（对「禁用」操作而言，工具不在会话集 = 目的已达成）：
 *  - visible 里有 → enforce；
 *  - 宿主能给出 restrict **之前**的继承面 `inherited`（dsh-tools <0.3 的 `tools.view(agent).knownNames`）
 *    且其中没有该名字 → missing（宿主明确否认该名字存在，多半是拼写错误 / 已下线 → 维持 permanent 告警）；
 *  - 其余（新宿主无 `view`，无法区分「被隐藏」与「不存在」）→ absentOk，绝不入失败。
 * @param denied - 期望禁用的工具名
 * @param visible - 该会话当前可见的工具名（restrict 之后）
 * @param inherited - 该会话 restrict 之前的继承面；undefined = 宿主不提供（dsh-tools >=0.3）
 */
export function bucketDeniedTools(
  denied: Iterable<string>,
  visible: ReadonlySet<string>,
  inherited?: ReadonlySet<string> | null,
): DeniedBuckets {
  const out: DeniedBuckets = { enforce: [], absentOk: [], missing: [] }
  for (const name of denied) {
    if (typeof name !== 'string' || name.length === 0) continue
    if (visible.has(name)) out.enforce.push(name)
    else if (inherited && !inherited.has(name)) out.missing.push(name)
    else out.absentOk.push(name)
  }
  return out
}

/**
 * 0.8.3：已按 absent-ok 记账的名字里，哪些重新出现在了会话当前可见集。
 * 非空 = 该会话现在能看到这些工具（MCP 重连 / 宿主补注册）→ 调用方必须立刻重新 enforce，
 * 否则它们会漏给模型，而面板徽标仍写着「已禁用」。
 * @param absent - 上次 enforce 记为 absent-ok 的名字
 * @param visible - 该会话当前可见的工具名
 */
export function absentReappeared(absent: readonly string[], visible: ReadonlySet<string>): string[] {
  return absent.filter((name) => visible.has(name))
}

/**
 * 0.8.1（用户 2026-12-14 需求）：告警条按「失败原因」聚合，且只含仍在当前生效禁用集里的失败项。
 * 背景：现网面板把 23 个 mcp__lark__* 的同一句「本会话工具集中不存在或不可禁用」逐行刷了 28 行，
 *   其中还有已不再禁用的残留记录（host /state 旧口径 `|| kind==='permanent'` 把它们带了出来）。
 * 规则：
 *  - 只保留 activeNames（已应用的禁用集，不含草稿）里的名字——已生效/已不再禁用的项绝不进告警条；
 *  - 同 kind + 同 reason 归一组，一组一行；组内名字去重排序；
 *  - 组排序：可自愈的 temporary 在前，再按 reason 字典序（确定性）。
 */
export function groupFailures(
  failures: Iterable<FailureRecord> | null | undefined,
  activeNames: Iterable<string>,
  mcpRe: RegExp = /^mcp__(.+)__(.+)$/,
): FailureGroup[] {
  const active = activeNames instanceof Set ? activeNames : new Set(activeNames)
  const byKey = new Map<string, FailureGroup>()
  for (const f of failures ?? []) {
    if (!f || typeof f.name !== 'string' || f.name.length === 0 || !active.has(f.name)) continue
    const kind: FailureRecord['kind'] = f.kind === 'temporary' ? 'temporary' : 'permanent'
    const reason = typeof f.reason === 'string' ? f.reason : ''
    const key = `${kind}\u0000${reason}`
    let g = byKey.get(key)
    if (!g) {
      g = { kind, reason, names: [], label: '', text: FAILURE_REASON_TEXT[kind] }
      byKey.set(key, g)
    }
    if (!g.names.includes(f.name)) g.names.push(f.name)
  }
  const groups = [...byKey.values()]
  for (const g of groups) {
    g.names.sort()
    g.label = summarizeFailureNames(g.names, mcpRe)
  }
  groups.sort((a, b) => (a.kind === b.kind
    ? (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0)
    : a.kind === 'temporary' ? -1 : 1))
  return groups
}

/**
 * 遮蔽节文本改写：以宿主名单节原文为底，剔除整体禁用 server；全部剔除 → 整节消失。
 * 形状不符/解析失败 → 原文照发且 parsed=false（宁可不遮蔽，也不写错字）。
 * hidden 为 null/空集时调用方根本不会走到这里（原实现提前 return raw），本函数同样直通。
 */
export function filterMaskedSection(
  raw: string,
  hidden: Set<string> | null,
): { out: string; parsed: boolean } {
  if (!hidden || hidden.size === 0) return { out: raw, parsed: false }
  const m = /^([\s\S]*: )(\[[\s\S]*\])\.$/.exec(raw)
  if (!m) return { out: raw, parsed: false }
  let names: unknown
  try { names = JSON.parse(m[2]) } catch { names = null }
  if (!Array.isArray(names) || !names.every((n) => typeof n === 'string')) return { out: raw, parsed: false }
  const kept = names.filter((n) => !hidden.has(n))
  return { out: kept.length === 0 ? '' : m[1] + JSON.stringify(kept) + '.', parsed: true }
}

/**
 * enforcement 退避判定（0.5.2 W6 / 0.5.5 H4 语义，阶段 2 抽出测试）：
 * partial 且连续失败 ≥ BACKOFF_MIN_FAILS 次、且距上次失败不足 BACKOFF_WINDOW_MS → 暂停重试。
 * prev 为 null（首次执行）永不退避。now 由调用方注入（Date.now()），保证可测。
 */
export const BACKOFF_MIN_FAILS = 5
export const BACKOFF_WINDOW_MS = 30000

export function isBackingOff(
  prev: { partial: boolean; failCount: number; lastFailAt: number } | null | undefined,
  now: number,
): boolean {
  return !!prev && prev.partial === true && prev.failCount >= BACKOFF_MIN_FAILS
    && now - prev.lastFailAt < BACKOFF_WINDOW_MS
}
