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
  /**
   * dsh-tools >=0.4：**绕过根注册表**解析一个名字在该作用域的注册（restrict 之后不可见）。
   * 与 getAll 的关键差异：getAll 走**根注册表**（PTC 根下只有程序入口 run_code），
   *   getRegistration 走作用域自身的注册 → PTC 会话里它才是「真实工具」的唯一公共入口。
   */
  getRegistration?(name: string, scope?: unknown): unknown
}

/**
 * PTC 程序入口名（宿主保留名）。
 * 依据：dsh-tools/src/entries.ts:55-57 —— 普通注册用此名会被 assertToolDefinition 拒绝
 *   （「tool name "run_code" is reserved for the PTC program entry」）；
 *   dsh-tool-registry-ptc/src/index.ts:236 —— PTC 根的入口名就是 RUN_CODE_NAME。
 * ⇒ 工具清单里出现 run_code = 该作用域选中的根是 PTC 程序根。
 */
export const PTC_PROGRAM_ENTRY = 'run_code'

/** 根视图里含 PTC 程序入口 = 该作用域选中的根是 PTC 根（根视图不是工具集） */
export function isPtcProgramRoot(view: readonly { name: string }[]): boolean {
  return view.some((t) => t?.name === PTC_PROGRAM_ENTRY)
}

/** 一次作用域工具解析的结果 */
export type ScopeToolsView = {
  /** 该作用域当前可见（restrict 之后）的工具条目 */
  visible: { name: string; description?: string }[]
  /** 该作用域选中的根是否为 PTC 程序根 */
  ptcRoot: boolean
  /** 名全集是否权威（false = 只拿到兜底候选集，或有探测失败 → 可见集可能漏项 → 面板须提示） */
  complete: boolean
}

/**
 * 0.9.0（PTC 根适配）：作用域工具解析。
 * 背景（dsh-tools 0.4.0-rc.1 源码）：
 *   - `ctx.tools.getAll(scope)` 走**根注册表**（dsh-tools/src/index.ts:384-386）：
 *     native 根 = 该作用域可见条目；**PTC 根 = 只有程序入口 run_code**
 *     （dsh-tool-registry-ptc/src/index.ts:107-109；docs/subsystems/tools.md:303）
 *     → PTC 会话里 getAll 只见 run_code，面板列不出真实工具。
 *   - `ctx.tools.getRegistration(name, scope)` **绕过根注册表**解析作用域自身的注册，
 *     且反映 restrict（dsh-tools/src/index.ts:344-358，:350「restricted inherited tool reads as absent」）。
 * 规则：
 *   - 根视图不是 PTC 根 → 根视图就是工具集，**原样返回**（普通 native 会话零回归）；
 *   - 根视图是 PTC 根 → 根视图不是工具集，改按**注册级探测**（candidates 逐名 probe）。
 *
 * 0.9.0 补丁（探测失败不得被当成「确定不存在」）：
 *   probe 的契约是**三态**——返回定义 = 可见；返回 undefined = **确定不存在**（禁用目的已达成）；
 *   **抛错 = 探测失败 / 无法判定**（宿主 getRegistration @throws ToolCompositionError，
 *   dsh-tools/src/index.ts:342「the deciding scope offers several definitions for the name」）。
 *   探测失败的名字既不进可见集，也不能被当成「已禁用」→ 清单标记 complete=false（面板须提示
 *   「清单可能不完整」），宁可保守提示，也不谎报清单权威。
 */
export function resolveScopeTools(
  rootView: readonly { name: string; description?: string }[],
  candidates: Iterable<string>,
  probe: (name: string) => { name: string; description?: string } | undefined,
  complete: boolean,
): ScopeToolsView {
  if (!isPtcProgramRoot(rootView)) {
    return { visible: rootView.map((t) => ({ ...t })), ptcRoot: false, complete: true }
  }
  const seen = new Set<string>()
  const visible: { name: string; description?: string }[] = []
  let probeFailed = false
  for (const name of candidates) {
    if (typeof name !== 'string' || name.length === 0) continue
    if (name === PTC_PROGRAM_ENTRY) continue // 程序入口不是工具
    if (seen.has(name)) continue
    let hit: { name: string; description?: string } | undefined
    try {
      hit = probe(name)
    } catch {
      // 0.9.0 补丁：探测失败 → **无法判定**。该名不进可见集（不能证明它可见），
      //   也不能算「确定不存在」→ 清单降级为不完整，面板须提示清单可能漏项。
      probeFailed = true
      continue
    }
    if (hit === undefined || typeof hit.name !== 'string' || hit.name.length === 0) continue
    seen.add(hit.name)
    visible.push(typeof hit.description === 'string' ? { name: hit.name, description: hit.description } : { name: hit.name })
  }
  return { visible, ptcRoot: true, complete: complete && !probeFailed }
}

/**
 * 读取宿主私有 `ToolsService.names(scope)` 的返回值里的已知名集（形状不对 → undefined）。
 * ⚠ `names` 在宿主里是 **TypeScript private**（dsh-tools/src/index.ts:323），不在公开 .d.ts 类型面；
 *   编译产物是普通原型方法（dsh-tools/lib/index.js:615 `names(scope) {`）→ 运行时可调用，
 *   但宿主改名/改可见性即失效。⇒ 本插件只把它当**候选名提示源**，
 *   拿到的每个名字都要用公开的 getRegistration 复核（见 resolveScopeTools 的 probe）。
 */
export function readScopeKnownNames(raw: unknown): Set<string> | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const known = (raw as { known?: unknown }).known
  if (!(known instanceof Set)) return undefined
  const out = new Set<string>()
  for (const n of known) if (typeof n === 'string' && n.length > 0) out.add(n)
  return out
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
 * 0.9.0（PTC 根适配）：PTC 作用域的禁用分桶。
 * 背景：0.8.3 的 absent-ok 规则把「不在会话当前可见集」一律按「禁用目的已达成」处理。
 *   在 PTC 会话里这个前提不成立——根视图只有程序入口 run_code，于是**真实工具全部落进
 *   absent-ok** → deny 名单根本没进 restrict → 禁用**静默失效**（面板还写「已禁用」）。
 * 规则（PTC 路径）：
 *   - 在可见集 → enforce；
 *   - 不在可见集但**在权威已知名集**里 → enforce（作用域确有此工具，只是当前被隐藏；
 *     可见性可能来自宿主/其它插件的限制，禁用仍要挂上去）；
 *   - 不在可见集也不在已知名集 → absentOk（该会话没有这个工具：MCP 未连接 / 已下线等；
 *     沿用 0.8.3 口径——不入失败、不告警）；
 *   - 已知名集不可得（known 缺省）→ 一律 enforce（**保守**：宁可多禁，不静默放过）。
 */
export function bucketDeniedToolsPtc(
  denied: Iterable<string>,
  visible: ReadonlySet<string>,
  known?: ReadonlySet<string> | null,
): DeniedBuckets {
  const out: DeniedBuckets = { enforce: [], absentOk: [], missing: [] }
  for (const name of denied) {
    if (typeof name !== 'string' || name.length === 0) continue
    if (visible.has(name)) { out.enforce.push(name); continue }
    if (known === undefined || known === null) { out.enforce.push(name); continue }
    if (known.has(name)) { out.enforce.push(name); continue }
    out.absentOk.push(name)
  }
  return out
}

/** 生效自检结果：插件记录与宿主实际可见性的比对 */
export type EnforceCheck = {
  /** 成功探测的禁用项数 */
  checked: number
  /** 宿主里**仍然可见** = 禁用没有真正生效的名字（必须显式告知用户） */
  stillVisible: string[]
  /**
   * 0.9.0 补丁：**探测失败**（宿主抛错）→ 无法核对的名字。
   * 既不能算「已生效」（探测没成功），也不能算「未生效」（没证明它可见）——
   * 必须单独列出，界面显示为「无法核对」，绝不能显示成「已禁用」。
   */
  unverified: string[]
}

/**
 * 0.9.0：运行时自检 —— 读回宿主实际可见性，与插件记录的禁用集逐名比对。
 * 期望：被禁的名字在该作用域**不可见**（getRegistration 解析不出定义）。
 * 仍可见 = 禁用没有真正生效 → 绝不能显示为「已禁用」，必须走告警/状态行显式提示。
 * 探测抛错（宿主形状异常）→ 该名不计入 checked，进 unverified
 *   （无法判定 ≠ 未生效，也不谎报成功）。
 */
export function compareEnforcement(
  denied: Iterable<string>,
  isVisible: (name: string) => boolean,
): EnforceCheck {
  const out: EnforceCheck = { checked: 0, stillVisible: [], unverified: [] }
  for (const name of denied) {
    if (typeof name !== 'string' || name.length === 0) continue
    let visible: boolean
    try { visible = isVisible(name) === true } catch { out.unverified.push(name); continue }
    out.checked += 1
    if (visible) out.stillVisible.push(name)
  }
  out.stillVisible.sort()
  out.unverified.sort()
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
