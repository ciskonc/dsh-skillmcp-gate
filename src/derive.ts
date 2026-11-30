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
