/**
 * dsh-skillmcp-gate — client 侧（0.5.1 对抗审查修复版）。
 * 0.5.1 变更：
 *  - 横条改 diff 计数 + 零差异隐藏（修复「N 项变更待应用」含存量 deny 的语义错位）
 *  - 可用数改为对真实清单过滤计数（修复幽灵条目低报与负数）
 *  - applyDraft 加 in-flight 锁：应用中禁点，完成后保留应用期间的新勾选
 *  - 错误页加重试按钮；load 成功清空草稿（防过期草稿覆盖提交）
 *  - fetch 加 10s 超时（AbortController）
 *  - banner 开关切换前检查未应用草稿
 *  - console 前缀统一用 PKG
 * 命名三分法见 host 文件头：BANNER_KEY 用短名（永久内部标识，永不随包名改）。
 * 不用 JSX：全部 React.createElement（classic runtime），与宿主 ModuleLoader require 映射兼容。
 */
import type { Context } from '@deepseek-ai/cordis'
import React, { useState, useEffect, useCallback, useRef } from 'react'
// 0.8.1：告警条按失败原因聚合的纯函数（与 host 共用同一份 derive.ts，vitest 直接锁定语义）
import { groupFailures } from '../derive.js'

type SlotsService = {
  inject: (name: string, factory: (...args: any[]) => unknown, key?: string) => (() => void) | void
  register: (spec: Record<string, unknown>, component?: unknown) => (() => void) | void
}

type SidebarTabsService = {
  register(definition: {
    id: string
    kind: string
    multiple?: boolean
    keepMounted?: boolean
    patterns?: readonly string[]
    priority?: 'extension' | 'builtin' | 'fallback'
    canOpen?: (address: string) => boolean
    title: (address: string) => string
    guide?: readonly { id: string; order: number; title: () => string; description?: () => string }[]
  }): (() => void) | void
}
type ClientContext = Context & {
  slots?: SlotsService
  sidebarRightTabs?: SidebarTabsService
}

export const inject = ['slots', 'sidebarRight', 'sidebarRightTabs']

const PKG = 'dsh-skillmcp-gate'
const API = '/skillmcp-gate/api'
const TITLE = 'Skill & MCP'
/** 短名 = 永久内部标识（见 host 文件头命名三分法），禁止改为包名 */
const BANNER_KEY = 'skillmcp-gate:banner-visible'
const FETCH_TIMEOUT_MS = 10000
const h = React.createElement

type ToolRow = { name: string; kind: 'mcp' | 'builtin'; server: string; tool: string; description?: string; owner?: string }
type SkillRow = { name: string; description?: string; provider?: string; source?: string }
type ToolFailure = { name: string; kind: 'temporary' | 'permanent'; reason: string; fails: number }
export type State = {
  sessionId: string
  cwd?: string
  tools: ToolRow[]
  skills: SkillRow[]
  mcpServers: string[]
  global: { deniedTools: string[]; deniedSkills: string[]; releasedTools?: string[]; releasedSkills?: string[] }
  session: { deniedTools: string[]; deniedSkills: string[]; releasedTools?: string[]; releasedSkills?: string[] } | null
  applied: { deniedTools?: number; deniedSkills?: number; absentOk?: number } | null
  /** applied.absentOk（0.8.3）：不在会话当前工具集、按「禁用目的已达成」记账的工具数——这些项不在 failures 里，徽标走「已禁用」 */
  agentLive: boolean
  sessionsIndex?: Record<string, { tools: number; skills: number }>
  /** V2-2：失败分类（permanent = 该会话工具集里没有 / 不可禁，不再重试） */
  failures?: ToolFailure[]
  /** 0.6.9：该会话「工具全部不可见」的 MCP server（已从系统提示名单与资源入口隐藏）；null = 宿主无法判定 */
  mcpHiddenServers?: string[] | null
  /** 0.6.9：资源入口遮蔽的挂载状态（null = 未挂载；section: mounted=节已挂 / pending=注册中 / off=仅 guard） */
  mcpResourceMask?: { guard: boolean; section: 'mounted' | 'pending' | 'off'; listParsed?: boolean | null } | null
  /** S6 冻结语义（2026-11-30）：本会话生效集已冻结，且 ≠ 当前「全局默认+覆写」→ stale=true（面板提示可同步）；旧版 host 无此字段 */
  live?: { frozen?: unknown; stale?: boolean } | null
  /** 0.8.0：当前 profile 已装插件包名（插件分组判定；旧版 host 无此字段 → 空数组 → 全部按常规组渲染） */
  installedPlugins?: string[]
  /**
   * 0.9.0：**生效自检**结果（host 读回宿主的实际可见性与插件记录的禁用集比对）。
   * stillVisible 非空 = 这些工具在宿主里**仍然可见** = 禁用没有真正生效 →
   *   面板必须显式告警，绝不能显示为「已禁用」。旧版 host 无此字段 → 不渲染。
   * unverified 非空 = 探测失败（宿主 getRegistration 抛错）→ **无法核对**：
   *   既不能确认已生效，也不能确认未生效 → 面板显示「无法核对」，同样绝不显示为「已禁用」。
   */
  enforceCheck?: { at?: number; checked?: number; stillVisible?: string[]; unverified?: string[] } | null
  /** 0.9.0：该会话的根是否是 PTC 程序根（true = 工具清单走注册级探测口径，run_code 不是工具） */
  ptcRoot?: boolean
  /** 0.9.0：工具清单是否完整（false = 宿主拿不到作用域级已知名集 → 清单可能漏项，须提示） */
  toolListComplete?: boolean
}

async function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  // 0.5.1：超时防护（host 挂起时不再永久「加载中」）
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS)
  try {
    return await fetch(path, { ...init, signal: ctrl.signal })
  } finally {
    clearTimeout(timer)
  }
}

async function apiGet(query: string): Promise<State> {
  const res = await apiFetch(`${API}/state${query}`)
  if (!res.ok) throw new Error(`state ${res.status}`)
  return res.json()
}

async function apiSet(body: any): Promise<{ ok?: boolean; partial?: boolean; applied?: any; persisted?: string; error?: string }> {
  const res = await apiFetch(`${API}/set`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}) as any)
  if (!res.ok) throw new Error(`set ${res.status}${data?.error ? `: ${data.error}` : ''}`)
  return data
}

/** S6 显式对齐：把某会话同步到当前「全局默认+覆写」（POST /apply） */
async function apiApply(sessionId: string): Promise<{ ok?: boolean; error?: string }> {
  const res = await apiFetch(`${API}/apply`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId }),
  })
  const data = await res.json().catch(() => ({}) as any)
  if (!res.ok) throw new Error(`apply ${res.status}${data?.error ? `: ${data.error}` : ''}`)
  return data
}

/** S6 显式对齐：设置页入口——把当前全局默认应用到所有已打开的会话（POST /apply-all） */
async function apiApplyAll(): Promise<{ ok?: boolean; applied?: { attempted?: number; aligned?: number; skipped?: number; partial?: number; failed?: number }; error?: string }> {
  const res = await apiFetch(`${API}/apply-all`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  const data = await res.json().catch(() => ({}) as any)
  if (!res.ok) throw new Error(`apply-all ${res.status}${data?.error ? `: ${data.error}` : ''}`)
  return data
}

// ── 草稿持久化（0.5.5 修复 M6：整页刷新不再丢草稿）────────────────
// sessionStorage = tab 作用域：刷新/前进后退保留，关 tab 即弃——符合草稿的临时意图语义。

export function draftStorageKey(sessionId: string | undefined, globalMode: boolean): string {
  return `skillmcp-gate:draft:${globalMode ? 'global' : (sessionId || 'nosession')}`
}

/** 草稿模型：t/s = 禁用集合；rt/rs = 放行集合（V2-1 继承+覆写）；
 *  base = 草稿**创建时**的生效基准快照（0.6.5 修复 E5.3/E5.4：diff 必须相对草稿出生基准算，
 *  不能相对"当前 applied"——全局变化/轮询刷新会让 applied 漂移，把用户没动的项误判成新禁用） */
type DraftModel = {
  t: Set<string>; s: Set<string>; rt: Set<string>; rs: Set<string>
  /** 必填：漏传会让 diff 退化成全量回写（0.6.5 实测 G1——编译器不再放过） */
  base: { t: string[]; s: string[] }
}

export function loadDraft(key: string): DraftModel | null {
  try {
    const raw = window.sessionStorage.getItem(key)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { t?: unknown; s?: unknown; rt?: unknown; rs?: unknown; base?: unknown }
    if (!parsed || typeof parsed !== 'object') return null
    const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
    const b = parsed.base as { t?: unknown; s?: unknown } | undefined
    return {
      t: new Set(strs(parsed.t)),
      s: new Set(strs(parsed.s)),
      rt: new Set(strs(parsed.rt)),
      rs: new Set(strs(parsed.rs)),
      // 旧格式草稿（0.6.4 及以前）无 base：兜底为空基准 = 把草稿全部视为"用户新加"，与旧行为一致
      base: b && typeof b === 'object' ? { t: strs(b.t), s: strs(b.s) } : { t: [], s: [] },
    }
  } catch { return null }
}

export function saveDraft(key: string, draft: DraftModel | null): void {
  try {
    if (draft) {
      window.sessionStorage.setItem(key, JSON.stringify({
        t: [...draft.t], s: [...draft.s], rt: [...draft.rt], rs: [...draft.rs],
        ...(draft.base ? { base: draft.base } : {}),
      }))
    } else window.sessionStorage.removeItem(key)
  } catch { /* 存储不可用（隐私模式）时草稿仅内存态 */ }
}

function bannerEnabled(): boolean {
  try { return window.localStorage.getItem(BANNER_KEY) === '1' } catch { return false }
}

/** 集合等价（0.5.1：in-flight 完成后判断 draft 是否等于提交快照） */
function setEquals(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false
  for (const v of a) if (!b.has(v)) return false
  return true
}

/** 已生效基准（global ∪ session.denied − released）。纯函数：渲染与 applyDraft 共用同一口径，
 *  applyDraft 按 stRef.current 现算，避免闭包捕获过期基准（0.6.4 修复「陈旧面板全量回写」）。 */
export function appliedBaseline(st: State, globalMode: boolean): { appliedT: Set<string>; appliedS: Set<string>; relT: Set<string>; relS: Set<string> } {
  const appliedT = new Set(st.global.deniedTools)
  const appliedS = new Set(st.global.deniedSkills)
  const relT = new Set(st.global.releasedTools ?? [])
  const relS = new Set(st.global.releasedSkills ?? [])
  if (!globalMode && st.session) {
    for (const x of st.session.deniedTools) appliedT.add(x)
    for (const x of st.session.deniedSkills) appliedS.add(x)
    for (const x of st.session.releasedTools ?? []) relT.add(x)
    for (const x of st.session.releasedSkills ?? []) relS.add(x)
  }
  for (const x of relT) appliedT.delete(x)
  for (const x of relS) appliedS.delete(x)
  return { appliedT, appliedS, relT, relS }
}

// ── React 面板 ──────────────────────────────────────────────────────

/** L2 组件测试入口（阶段 2）：面板组件本体导出，渲染路径与生产一致 */
export function GatePanel(props: { sessionId?: string; globalMode?: boolean }): React.ReactElement {
  const { sessionId, globalMode = false } = props
  const [st, setSt] = useState<State | null>(null)
  /** 稳定引用：applyDraft 的闭包里需要读最新 state（st 在闭包内可能为 null） */
  const stRef = useRef<State | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [applying, setApplying] = useState(false)
  const [appliedMsg, setAppliedMsg] = useState<string | null>(null)
  // 0.5.5（r2a 建议 #8）：列表搜索过滤
  const [filter, setFilter] = useState('')
  const appliedTimerRef = useRef<number | null>(null)
  const flashAppliedMsg = (msg: string, ms = 3000): void => {
    setAppliedMsg(msg)
    if (appliedTimerRef.current !== null) window.clearTimeout(appliedTimerRef.current)
    appliedTimerRef.current = window.setTimeout(() => setAppliedMsg(null), ms)
  }
  /** 草稿：勾选只改本地，点"应用"才批量提交（减少缓存失效次数）；sessionStorage 持久化（0.5.5 修复 M6） */
  const draftKey = draftStorageKey(sessionId, globalMode)
  const [draft, setDraft] = useState<DraftModel | null>(() => loadDraft(draftKey))
  /** S1 修复配套：会话切换的渲染期清空**不得**触发落盘——否则新键被写 null、恢复流程被覆盖 */
  const skipSaveRef = useRef(false)
  useEffect(() => {
    if (skipSaveRef.current) {
      skipSaveRef.current = false
    } else {
      saveDraft(draftKey, draft)
      // 0.5.5（r2a 建议 #5）：同 tab 多实例（侧栏 + banner）共享同一把 session 草稿键——
      // 自定义事件同步（sessionStorage 无 storage 事件）；值相同时不回设，避免环
      try { window.dispatchEvent(new CustomEvent('skillmcp-gate:draft-changed', { detail: { key: draftKey } })) } catch { /* ignore */ }
    }
  }, [draftKey, draft])
  // T13（S1 修复配套）：切换会话/全局模式时从 sessionStorage 恢复对应键的草稿——
  //   此前切换后 draft 停留在 null，切回原会话时已存草稿不回显（刷新才恢复）。
  //   挂载时读到的值与初值相同 → no-op，不产生额外渲染循环。
  useEffect(() => {
    const next = loadDraft(draftKey)
    setDraft((cur) => {
      if (cur === null && next === null) return cur
      if (cur !== null && next !== null && setEquals(cur.t, next.t) && setEquals(cur.s, next.s)
          && setEquals(cur.rt, next.rt) && setEquals(cur.rs, next.rs)
          && JSON.stringify(cur.base) === JSON.stringify(next.base)) return cur
      return next
    })
  }, [draftKey])
  useEffect(() => {
    const handler = (e: any): void => {
      if (e?.detail?.key !== draftKey) return
      const next = loadDraft(draftKey)
      setDraft((cur) => {
        const same = (cur === null && next === null)
          || (cur !== null && next !== null && setEquals(cur.t, next.t) && setEquals(cur.s, next.s)
              && setEquals(cur.rt, next.rt) && setEquals(cur.rs, next.rs))
        return same ? cur : next
      })
    }
    window.addEventListener('skillmcp-gate:draft-changed', handler as EventListener)
    return () => window.removeEventListener('skillmcp-gate:draft-changed', handler as EventListener)
  }, [draftKey])
  const reloadRef = useRef<() => void>(() => {})

  const load = useCallback(async (): Promise<void> => {
    try {
      setErr(null)
      const next = await apiGet(`?sessionId=${encodeURIComponent(sessionId ?? '')}`)
      setSt(next)
      stRef.current = next
      // 0.5.2 修复（UI 回归用例 2 阻断项）：load 不再无条件清 draft——
      // 0.5.1 的「load 成功清草稿」会把 applyDraft 完成后保留的增量勾选一并吞掉。
      // 草稿保留后横条 diff 基于“新 applied vs draft”计算，语义仍自洽；
      // 跨会话的草稿清理移至 sessionId 变化的 useEffect（见下）。
      // 0.6.6 修复（E2E 五审 E5.3/E5.4 真根因）：**rebase 草稿到新基准**——
      //   此前只刷新 st、不校正草稿：草稿里"用户没动过、但基准已变"的项（如全局已解禁的 office）
      //   仍以旧态留在草稿里 → 面板显示删除线、横条多计、提交时被当成用户禁用而固化。
      //   现语义：草稿只保留"相对出生基准的增量"；基准变了的项从草稿里剔除，并把出生基准推进到最新。
      setDraft((cur) => {
        if (!cur) return cur
        const { appliedT: nT, appliedS: nS, relT: nR, relS: nRS } = appliedBaseline(next, globalMode)
        const bT = new Set(cur.base?.t ?? [])
        const bS = new Set(cur.base?.s ?? [])
        const keep = (draftSet: Set<string>, birth: Set<string>, now: Set<string>): Set<string> => {
          const out = new Set<string>()
          for (const n of draftSet) {
            // 草稿项 = "用户想要的最终禁用集"。按来源分三类：
            // ① 用户在出生基准上**新加**的（基准无、草稿有）→ 永远保留（用户意图）
            // ② 从出生基准**继承**的（基准有、草稿有 = 用户没动）→ 只在基准仍含它时保留；
            //    基准已不含（如全局解禁）→ 丢弃，让面板回到真实状态（E5.3 根因）
            // ③ 基准无、但现在有（别人刚禁的）→ 草稿里若也有，视作用户新加 → 保留
            if (!birth.has(n)) out.add(n)
            else if (now.has(n)) out.add(n)
          }
          return out
        }
        // 对"出生基准里有、用户取消勾选（放行）"的项：基准若已不含它 → 用户意图已由全局满足，从放行集剔除
        // rebase 后的草稿 = 用户意图 ∪ 当前基准（0.6.7 修复 E2E 新缺陷②「rebase 后面板不反映基准新增禁用」）：
        //   此前只剔除「基准已不含」的项，不补「基准新增」的项 → 全局刚禁的 apple-design 不在草稿里，
        //   而草稿存在时面板只渲染 draft → 该项 18s 内仍显示勾选，与真实状态不符。
        //   现语义：先剔除"继承自已消失基准"的项（keep），再把当前基准整体并入，
        //   最后扣除用户显式放行的项（rt/rs），才不会把放行又变回禁用。
        const tKeep = keep(cur.t, bT, nT)
        const sKeep = keep(cur.s, bS, nS)
        // 放行集 rebase（0.6.7 修复 E2E H1「会话自身放行被丢弃」）：
        //   放行记录必须保留，否则下次 load 该项回到被禁。只剔除「global 已不再禁用」的放行
        //   （全局解禁 = 意图已由全局满足）。不能用"当前生效禁用集 nS"判——会话放行后 nS 已不含该项，
        //   会把放行记录误删（H1 根因）。
        const gDeniedT = new Set(next.global.deniedTools)
        const gDeniedS = new Set(next.global.deniedSkills)
        const rt = new Set([...cur.rt].filter((n) => gDeniedT.has(n)))
        const rs = new Set([...cur.rs].filter((n) => gDeniedS.has(n)))
        const t = new Set([...tKeep, ...nT])
        const s = new Set([...sKeep, ...nS])
        for (const n of rt) t.delete(n)
        for (const n of rs) s.delete(n)
        // 用户显式"移除"的项（出生基准有、草稿里被取消勾选）不得被并入的基准加回——
        //   否则解除会话级禁用后，下一次轮询又把它显示成禁用（用户意图丢失）。
        //   removed = 出生基准有 ∧ 草稿无（= 用户取消了它）∧ 当前基准仍有（= 需要显式表达移除）
        for (const n of bT) if (!cur.t.has(n) && !tKeep.has(n)) t.delete(n)
        for (const n of bS) if (!cur.s.has(n) && !sKeep.has(n)) s.delete(n)
        return { t, s, rt, rs, base: { t: [...nT].sort(), s: [...nS].sort() } }
      })
    } catch (e: any) {
      setErr(String(e?.message ?? e))
    }
  }, [sessionId, globalMode])

  // S1 修复（20261130 对抗审查 T13/T44 回归锚点）：草稿键变化（切会话/切全局模式）时，
  //   草稿必须在**渲染期**同步清空并跳过落盘。旧实现放在 effect 里：draftKey 已指向新键而
  //   draft 仍是旧对象，持久化 effect 先跑 → A 的草稿瞬态写进 B 的键（终态一致但存在脏写窗口）。
  //   React 认可的 render 期 state 调整：同一渲染内 draft 已为 null，且 skipSaveRef 保证本次提交不落盘。
  const [prevKey, setPrevKey] = useState(draftKey)
  if (prevKey !== draftKey) {
    setPrevKey(draftKey)
    setDraft(null)
    skipSaveRef.current = true
  }
  useEffect(() => {
    // 挂载时不清草稿：刚从 sessionStorage 恢复的草稿要保留（跨键清理已上移到渲染期）
    void load()
  }, [load, sessionId])
  reloadRef.current = () => { void load() }
  // 0.6.4 修复（E2E 四审 E1/E4/E5/D1.6「面板陈旧」）：面板打开期间全局/会话状态可能被
  //   设置页或 API 改动——面板不刷新会显示过期状态，且在其上「批量应用」会把过期状态写回
  //   （实测：把已解禁的 skill 写成会话禁用）。定期拉新服务端状态：无草稿时直接刷新；
  //   有草稿时保留用户勾选，只刷新 applied 基准（diff/计数据此重算）。
  useEffect(() => {
    const timer = window.setInterval(() => { void load() }, 5000)
    return () => { window.clearInterval(timer) }
  }, [load])

  const applyDraft = useCallback(async (): Promise<void> => {
    if (!draft || applying) return // 0.5.1：in-flight 锁
    const snapshot = { t: new Set(draft.t), s: new Set(draft.s), rt: new Set(draft.rt), rs: new Set(draft.rs) } // 锁定提交快照
    setApplying(true)
    try {
      setErr(null)
      let data: { ok?: boolean; partial?: boolean; applied?: any; persisted?: string }
      if (globalMode) {
        data = await apiSet({
          scope: 'global',
          deniedTools: [...snapshot.t],
          deniedSkills: [...snapshot.s],
          releasedTools: [],
          releasedSkills: [],
        })
      } else {
        // V2-1：会话 scope = 继承 + 覆写——denied* 是本会话禁用，released* 是本会话放行
        // （放行一个全局默认禁用的 skill）。服务端 effective() 计算 (global ∪ session.denied) − released。
        // 0.6.4 修复（E2E 四审缺陷①「全量回写固化」）：会话 delta 只提交**相对基准的 diff**。
        // 0.6.5 修复（E2E 五审 E5.3/E5.4）：diff 基准改用 **draft.base（草稿出生时的快照）**——
        //   此前用"当前 applied"：草稿存在期间全局解禁了 office，轮询刷新了 applied，
        //   但草稿里 office 仍是未勾选 → 被误判成"用户新禁用"→ 固化成会话禁用（E5.3）；
        //   轮询与点击竞态时同样误判（E5.4 ~10% 复现）。
        //   现语义：用户改动 = draft 相对**出生基准**的增量；出生基准里没有、draft 里也没勾的项 = 不是用户改的。
        const currentSession = stRef.current?.session
        const visibleNames = new Set((stRef.current?.tools ?? []).map((t) => t.name))
        const visibleSkillNames = new Set((stRef.current?.skills ?? []).map((s) => s.name))
        const birthT = new Set(draft.base?.t ?? [])
        const birthS = new Set(draft.base?.s ?? [])
        const sessDeniedTools = new Set(currentSession?.deniedTools ?? [])
        const sessDeniedSkills = new Set(currentSession?.deniedSkills ?? [])
        const keepTools: string[] = []
        const keepSkills: string[] = []
        // 用户明确禁用的（draft 有、出生基准无）
        for (const n of snapshot.t) if (!birthT.has(n)) keepTools.push(n)
        for (const n of snapshot.s) if (!birthS.has(n)) keepSkills.push(n)
        // 出生基准里已禁用、且用户没动过的 → 保留会话既有的显式禁用（不丢也不越权解禁）
        for (const n of sessDeniedTools) if (snapshot.t.has(n) && birthT.has(n) && !keepTools.includes(n)) keepTools.push(n)
        for (const n of sessDeniedSkills) if (snapshot.s.has(n) && birthS.has(n) && !keepSkills.includes(n)) keepSkills.push(n)
        // 服务端既有但清单不可见的 → 原样保留（被禁工具因 restrict 不在清单里，用户无从操作）
        for (const n of sessDeniedTools) if (!visibleNames.has(n) && !keepTools.includes(n)) keepTools.push(n)
        for (const n of sessDeniedSkills) if (!visibleSkillNames.has(n) && !keepSkills.includes(n)) keepSkills.push(n)
        data = await apiSet({
          scope: 'session',
          sessionId,
          deniedTools: keepTools,
          deniedSkills: keepSkills,
          releasedTools: [...snapshot.rt],
          releasedSkills: [...snapshot.rs],
        })
      }
      await load()
      // 0.6.1 修复（E2E 中）：restrict 的 disposer 生效有延迟（服务端实测 ~3s 才恢复工具视图）——
      //   解除禁用后立即 load 仍读到旧视图，面板停在「行消失 + 计数不回」。
      //   故延迟再刷一次，让面板与服务端最终状态对齐。
      window.setTimeout(() => { void load() }, 3500)
      // 0.5.5 修复 L3：应用结果显式反馈（消费 host 0.5.5 的真实聚合——partial 提示后台重试）
      const isPartial = data?.partial === true || data?.applied?.result?.partial === true
      // 0.6.9：host 的 /set 现在等落盘结束再响应并回报结果（旧版 host 无此字段 → 走原提示）。
      //   内存态已生效，只是磁盘没写/没等到确认——必须说出来，否则重启后悄悄回滚。
      const persisted = data?.persisted
      if (persisted === 'failed' || persisted === 'skipped') flashAppliedMsg('⚠ 已生效，但未能写入磁盘（重启后会丢失）', 10000)
      else if (persisted === 'timeout') flashAppliedMsg('⚠ 已生效；写入磁盘的确认超时（通常会稍后完成）', 10000)
      // S6（2026-11-30 用户裁决）：全局默认只影响新会话——保存成功≠活会话变化，必须说清楚
      else if (globalMode) flashAppliedMsg('✓ 已保存 · 将应用于新会话（已打开的会话不受影响）')
      else flashAppliedMsg(isPartial ? '⚠ 已应用：部分工具暂未生效（将自动重试）' : '✓ 已应用')
      // 0.5.1：应用期间的新勾选不吞——仅当 draft 仍等于提交快照时清空，否则保留增量
      setDraft((prev) => {
        if (!prev) return null
        if (setEquals(prev.t, snapshot.t) && setEquals(prev.s, snapshot.s)
            && setEquals(prev.rt, snapshot.rt) && setEquals(prev.rs, snapshot.rs)) return null
        return prev
      })
      // 0.6.9：应用失败不再混进「刷新失败」内联条（那一条在面板中部，滚到底部看不到）——
      //   统一走置顶应用坞的反馈位，红色、停留 10s。
    } catch (e: any) {
      const msg = String(e?.message ?? e)
      setErr(null)
      flashAppliedMsg(`⚠ 应用失败：${msg}`, 10000)
    } finally {
      setApplying(false)
    }
  }, [draft, applying, globalMode, sessionId, load])

  /** S6 显式对齐（2026-11-30 用户裁决）：本会话生效集已被冻结（全局默认改动不自动波及），
   *  用户在面板看到 stale 提示后点「同步到当前默认」→ POST /apply 用当前配置重刷本会话。
   *  仅会话 scope（globalMode 面板 = 设置页，同步入口在下方「应用到已打开的会话」）。 */
  const syncToCurrent = useCallback(async (): Promise<void> => {
    if (applying || globalMode || !sessionId) return
    setApplying(true)
    try {
      setErr(null)
      await apiApply(sessionId)
      await load()
      flashAppliedMsg('✓ 已同步到当前默认')
    } catch (e: any) {
      setErr(null)
      flashAppliedMsg(`⚠ 同步失败：${String(e?.message ?? e)}`, 10000)
    } finally {
      setApplying(false)
    }
  }, [applying, globalMode, sessionId, load])

  /** S6 设置页入口（globalMode 面板）：把当前全局默认应用到所有已打开的会话（POST /apply-all）。
   *  与会话同步的区别：作用域是全部活会话；各会话冻结基准 ≡ 当前期望的会被服务端跳过。 */
  const applyAllLiveSessions = useCallback(async (): Promise<void> => {
    if (applying || !globalMode) return
    setApplying(true)
    try {
      setErr(null)
      const r = await apiApplyAll()
      const s = r?.applied
      await load()
      flashAppliedMsg(`✓ 已应用到已打开的会话（生效 ${s?.aligned ?? 0} · 无需变更 ${s?.skipped ?? 0}${s?.partial ? ` · 部分生效 ${s.partial}（自动重试）` : ''}${s?.failed ? ` · 失败 ${s.failed}` : ''}）`, 6000)
    } catch (e: any) {
      setErr(null)
      flashAppliedMsg(`⚠ 应用失败：${String(e?.message ?? e)}`, 10000)
    } finally {
      setApplying(false)
    }
  }, [applying, globalMode, load])
  // 0.6.1：组件卸载时清理延迟刷新（防对已卸载组件 setState）
  useEffect(() => () => { /* 延迟 load 自带 try/catch，卸载后 setSt 为 no-op */ }, [])

  if (err !== null && st === null) {
    // 0.5.1：错误页加重试入口（不再卡死到组件重挂）。
    // 0.5.5 修复 bug③：已有数据时（st 非 null）不再整块替换为错误页——降级为内联错误条。
    return h('div', { style: { padding: 10 } },
      h('div', { style: { color: '#f66', marginBottom: 8 } }, `加载失败：${err}`),
      h('button', {
        onClick: () => void reloadRef.current(),
        style: { padding: '4px 12px', borderRadius: 4, border: '1px solid rgba(127,127,127,.4)', cursor: 'pointer', background: 'transparent', color: 'inherit', fontSize: 12 },
      }, '重试'),
    )
  }
  if (st === null) {
    return h('div', { style: { padding: 10, opacity: 0.6 } }, '加载中…')
  }

  // 已生效集合（global + session 合并；V2-1：含 released 抵消）
  const { appliedT, appliedS, relT, relS } = appliedBaseline(st, globalMode)
  // 渲染视图：有 draft 时勾选框/删除线/计数立即反映用户选择（生效仍等「批量应用」）——0.4.4
  const deniedT = draft !== null ? draft.t : appliedT
  const deniedS = draft !== null ? draft.s : appliedS

  // 0.8.1（用户 2026-12-14 需求）：失败告警只看「已应用的禁用集」（appliedT，不含草稿），且按原因聚合。
  //   已生效的项不在 failures 里 → 永不进告警条（行内徽标表达状态）；已不再禁用的残留记录一并滤掉。
  const activeFailures = (st.failures ?? []).filter((f) => f && typeof f.name === 'string' && appliedT.has(f.name))
  const failureByName = new Map<string, ToolFailure>(activeFailures.map((f) => [f.name, f]))
  const failureGroups = groupFailures(activeFailures, appliedT)
  /**
   * 0.9.0：**生效自检未通过**的工具名 —— host 读回宿主实际可见性后发现它们**仍然可见**，
   *   即禁用没有真正生效。这批项绝不能显示成「已禁用」，必须显示成「未生效」并走告警条。
   * 0.9.0 补丁：只看**已应用**的禁用集（与失败告警同口径）——草稿里尚未应用 / 已放行的项不刷「未生效」。
   */
  const unverifiedNames = new Set<string>((st.enforceCheck?.stillVisible ?? []).filter((n) => appliedT.has(n)))
  /**
   * 0.9.0 补丁：**探测失败**（宿主 getRegistration 抛错）的工具名 —— 无法核对：
   *   既不能确认禁用已生效，也不能确认未生效 → 显示「无法核对」，绝不显示「已禁用」。
   */
  const unverifiableNames = new Set<string>((st.enforceCheck?.unverified ?? []).filter((n) => appliedT.has(n)))
  /** 条目行内状态徽标：失败（未能禁用/重试中）> 已禁用（已应用且无失败）> 待应用（仅草稿里勾选）。
   *  位置（用户 2026-12-14 拍板）：勾选框与名称之间——徽标不收缩、不换行，空间不够时截断的是名称列（title 带全名）。 */
  const badgeStyle = (bg: string, color: string): React.CSSProperties => ({
    fontSize: 10, lineHeight: '14px', padding: '0 4px', borderRadius: 4, marginRight: 6, background: bg, color,
    whiteSpace: 'nowrap', flexShrink: 0, display: 'inline-block', verticalAlign: 'middle',
  })
  /** 名称列：单行、可被徽标挤压时截断（省略号），保证徽标完整可见 */
  const nameStyle = (struck: boolean): React.CSSProperties => ({
    textDecoration: struck ? 'line-through' : 'none',
    opacity: struck ? 0.55 : 1,
    minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
  })
  const stateBadge = (name: string, appliedDenied: Set<string>, deniedView: Set<string>): React.ReactElement | null => {
    const f = failureByName.get(name)
    if (f) {
      const permanent = f.kind === 'permanent'
      return h('span', {
        style: badgeStyle(permanent ? 'rgba(200,60,60,.16)' : 'rgba(255,120,0,.18)', permanent ? '#c0392b' : '#b35c00'),
        title: `未能在本会话禁用：${f.reason}${f.fails > 1 ? `（连续 ${f.fails} 次）` : ''}`,
      }, permanent ? '未能禁用' : '重试中')
    }
    // 0.9.0：生效自检未通过 —— 宿主里该工具**仍然可见** = 禁用没有真正生效。
    //   必须显示为「未生效」而不是「已禁用」（绝不能把没生效的显示成已生效）。
    if (unverifiedNames.has(name)) {
      return h('span', {
        style: badgeStyle('rgba(200,60,60,.16)', '#c0392b'),
        title: '生效自检未通过：宿主里该工具仍然可见，禁用没有真正生效',
      }, '未生效')
    }
    // 0.9.0 补丁：探测失败 → 无法核对（既不是「已禁用」，也不是「已生效」）。
    if (unverifiableNames.has(name)) {
      return h('span', {
        style: badgeStyle('rgba(255,120,0,.18)', '#b35c00'),
        title: '生效自检无法核对：宿主探测失败（getRegistration 抛错），既不能确认禁用已生效，也不能确认未生效',
      }, '无法核对')
    }
    if (appliedDenied.has(name)) {
      return h('span', { style: badgeStyle('rgba(60,160,90,.16)', '#2e7d4f') }, globalMode ? '默认禁用' : '已禁用')
    }
    if (deniedView.has(name)) return h('span', { style: badgeStyle('rgba(127,127,127,.16)', 'inherit') }, '待应用')
    return null
  }

  // V2-1：会话 scope 支持「本会话放行」——勾选一个「全局默认已禁用」的项 = 本会话放行
  // （写 released*）；全局 scope 下无放行概念（勾选=可用即取消禁用）。
  const baseModel = (): DraftModel => draft ?? {
    t: new Set(appliedT),
    s: new Set(appliedS),
    rt: new Set(relT),
    rs: new Set(relS),
    // 草稿出生基准：此后 applied 可能因全局变化/轮询漂移，diff 一律相对此快照
    base: { t: [...appliedT].sort(), s: [...appliedS].sort() },
  }
  /** 某项是否被全局默认禁用（会话 scope 取消勾选 = 本会话放行，必须写 released*）。
   *  单行与组级开关共用同一判据：组级只改 denied 集不写 released 时，继承项的会话 delta 为空，
   *  服务端按「空 delta = 回归继承」删会话条目，应用成 no-op、面板弹回旧态（0.8.5 修复）。 */
  const inheritedDenied = (kind: 't' | 's', name: string): boolean =>
    kind === 't'
      ? st.global.deniedTools.includes(name) && !(st.global.releasedTools ?? []).includes(name)
      : st.global.deniedSkills.includes(name) && !(st.global.releasedSkills ?? []).includes(name)
  /** 切换某项的禁用/放行状态（会话 scope 支持放行；全局 scope 只切换禁用） */
  const toggleItem = (kind: 't' | 's', name: string, denied: boolean): void => {
    const base = baseModel()
    const nextD = new Set(kind === 't' ? base.t : base.s)
    const nextR = new Set(kind === 't' ? base.rt : base.rs)
    if (denied) {
      nextD.add(name)
      nextR.delete(name)
    } else {
      nextD.delete(name)
      // 会话 scope：全局默认禁用的项，本会话取消勾选 = 放行（released）
      if (!globalMode && inheritedDenied(kind, name)) nextR.add(name)
      else nextR.delete(name)
    }
    setDraft(kind === 't'
      ? { t: nextD, s: new Set(base.s), rt: nextR, rs: new Set(base.rs), base: base.base }
      : { t: new Set(base.t), s: nextD, rt: new Set(base.rt), rs: nextR, base: base.base })
  }

  const setTool = (name: string, denied: boolean): void => toggleItem('t', name, denied)
  const setSkill = (name: string, denied: boolean): void => toggleItem('s', name, denied)
  const setServer = (server: string, denyAll: boolean): void => {
    const base = baseModel()
    const next = new Set(base.t)
    const nextR = new Set(base.rt)
    for (const t of st.tools.filter((x) => x.kind === 'mcp' && x.server === server)) {
      if (denyAll) { next.add(t.name); nextR.delete(t.name) }
      else {
        next.delete(t.name)
        // 组级放行：全局默认禁用的项必须同步写 released*，否则会话 delta 为空、应用 no-op
        if (!globalMode && inheritedDenied('t', t.name)) nextR.add(t.name)
        else nextR.delete(t.name)
      }
    }
    setDraft({ t: next, s: new Set(base.s), rt: nextR, rs: new Set(base.rs), base: base.base })
  }
  // 0.8.0：插件归属判定（host /state 的 installedPlugins + tools[].owner / skills[].provider）。
  // 规则 = provider/owner 命中当前 profile 已装插件包名 → 归「插件」组（唯一归属，不重复出现）；
  // 否则归常规组。旧版 host 无 installedPlugins → 空数组 → 全部常规组（渲染同 0.7.x）。
  const installedPlugins = st.installedPlugins ?? []
  const ownerOfSkill = (sk: SkillRow): string | null =>
    sk.provider && installedPlugins.includes(sk.provider) ? sk.provider : null
  const ownerOfTool = (t: ToolRow): string | null =>
    t.kind !== 'mcp' && t.owner && installedPlugins.includes(t.owner) ? t.owner : null
  const pluginSkills = st.skills.filter((sk: SkillRow) => ownerOfSkill(sk) !== null)
  const plainSkills = st.skills.filter((sk: SkillRow) => ownerOfSkill(sk) === null)
  const pluginTools = st.tools.filter((t: ToolRow) => ownerOfTool(t) !== null)
  const plainBuiltinAll = st.tools.filter((t: ToolRow) => t.kind !== 'mcp' && ownerOfTool(t) === null)

  // 0.5.5 修复 M7：Skill 组与 MCP server 组同款整组勾选（语义一致，恢复不再反向操作）
  // 0.8.0：Skill 组整组勾选只作用于**非插件** skill——插件提供的 skill 在「插件」组按包整组勾选
  const setAllSkills = (denyAll: boolean): void => {
    const base = baseModel()
    const next = new Set(base.s)
    const nextR = new Set(base.rs)
    for (const s of plainSkills) {
      if (denyAll) { next.add(s.name); nextR.delete(s.name) }
      else {
        next.delete(s.name)
        // 组级放行：全局默认禁用的 skill 必须同步写 released*（同 setServer 的 0.8.5 修复）
        if (!globalMode && inheritedDenied('s', s.name)) nextR.add(s.name)
        else nextR.delete(s.name)
      }
    }
    setDraft({ t: new Set(base.t), s: next, rt: new Set(base.rt), rs: nextR, base: base.base })
  }

  // 0.5.5（r2b 建议 #8）：列表搜索过滤（仅过滤行显示；计数仍为全量口径）
  const fq = filter.trim().toLowerCase()
  const rowMatch = (name: string, desc?: string): boolean =>
    fq === '' || name.toLowerCase().includes(fq) || (desc ?? '').toLowerCase().includes(fq)

  const mcpRows = st.tools.filter((t) => t.kind === 'mcp' && rowMatch(t.name, t.description))
  // 0.5.5 修复（rv-ui P1）：状态行计数恒为全量口径（搜索只过滤行显示，不缩水分母/分子）
  const mcpTotal = st.tools.filter((t) => t.kind === 'mcp').length
  const mcpAvailable = st.tools.filter((t) => t.kind === 'mcp' && !deniedT.has(t.name)).length
  const skillAvailable = plainSkills.filter((s) => !deniedS.has(s.name)).length
  const rowStyle = { display: 'flex', alignItems: 'center', gap: 6, padding: '2px 0', cursor: 'pointer' }
  const groupStyle = { margin: '8px 0', border: '1px solid rgba(127,127,127,.25)', borderRadius: 6, padding: '6px 8px' }

  const serverGroups = st.mcpServers.map((server: string) => {
    const serverTools = mcpRows.filter((t) => t.server === server)
    if (fq !== '' && serverTools.length === 0) return null // 搜索时隐藏无匹配组
    const serverAll = st.tools.filter((x) => x.kind === 'mcp' && x.server === server)
    const serverAvailable = serverAll.filter((t) => !deniedT.has(t.name)).length
    const allDenied = serverAvailable === 0 && serverAll.length > 0
    // 0.6.9：整组禁用生效后，本插件把该 server 从系统提示的 MCP 资源名单与说明节里剔除，并关闭资源入口。
    // 「已生效」必须同时满足：宿主判定它整体不可见（mcpHiddenServers）且遮蔽节确实挂上了
    //（mcpResourceMask.section === 'mounted'）——只看前者会在 guard-only/退避期/热重载残留时对用户撒谎。
    const hiddenNow = Array.isArray(st.mcpHiddenServers) && st.mcpHiddenServers.includes(server)
    const maskMounted = st.mcpResourceMask?.section === 'mounted'
    const hiddenLive = hiddenNow && maskMounted
    const toolRows = serverTools.map((t: ToolRow) =>
      h('label', { key: t.name, style: rowStyle, title: `${t.name}${t.description ? ' — ' + t.description.slice(0, 140) : ''}` },
        h('input', {
          type: 'checkbox',
          checked: !deniedT.has(t.name),
          onChange: (e: any) => setTool(t.name, !e.target.checked),
        }),
        // 0.8.1：行内状态徽标（已禁用 / 待应用 / 未能禁用 / 重试中）——勾选框与名称之间
        stateBadge(t.name, appliedT, deniedT),
        h('span', {
          style: nameStyle(deniedT.has(t.name)),
        }, t.tool),
      ),
    )
    return h('div', { key: server, style: groupStyle },
      h('label', { style: { ...rowStyle, fontWeight: 600 }, title: '勾选=整组可用；取消=整组禁用' },
        h('input', {
          type: 'checkbox',
          checked: !allDenied,
          // S5 修复（T35）：部分禁用时组头复选框呈 indeterminate（半选）态，不再误显示为全选
          ref: (el: HTMLInputElement | null) => {
            if (el) el.indeterminate = !allDenied && serverAvailable > 0 && serverAvailable < serverAll.length
          },
          onChange: (e: any) => setServer(server, !e.target.checked),
        }),
        // 0.5.5（r2b 建议 #3）：全禁状态醒目提示；S5（T35）：部分禁用文字标注
        h('span', null, `MCP · ${server}（${serverAvailable}/${serverAll.length} 可用）${allDenied ? ' ⚠ 全部禁用' : !allDenied && serverAvailable > 0 && serverAvailable < serverAll.length ? ' · 部分禁用' : ''}`),
      ),
      allDenied
        ? h('div', {
            key: 'hint',
            style: { margin: '2px 0 4px 22px', fontSize: 12, opacity: 0.85 },
            title: '宿主默认会在系统提示里列出所有 MCP 资源 server 及其说明，即使它的工具已全部禁用；本插件在整组禁用时把它们一并隐藏。',
          }, hiddenLive
            ? '此 server 已从本会话隐藏：系统提示不再列出它，资源入口同步关闭。'
            : hiddenNow
              ? '此 server 的资源入口已关闭；系统提示的隐藏尚未生效（可能正在重试）。'
              : globalMode
              ? '工具全部全局禁用的 server，各会话将不再列出它，资源入口同步关闭。'
              : '应用后此 server 将从本会话隐藏：系统提示不再列出它，资源入口同步关闭。')
        : null,
      h('div', { style: { margin: '2px 0 0 18px' } }, toolRows),
    )
  })

  // 0.8.0：行渲染抽出（内置组 / 插件组共用同一套行样式与勾选行为）
  const toolLine = (t: ToolRow) =>
    h('label', { key: t.name, style: rowStyle, title: `${t.name}${t.description ? ' — ' + t.description.slice(0, 140) : ''}` },
      h('input', {
        type: 'checkbox',
        checked: !deniedT.has(t.name),
        onChange: (e: any) => setTool(t.name, !e.target.checked),
      }),
      stateBadge(t.name, appliedT, deniedT),
      h('span', { style: nameStyle(deniedT.has(t.name)) }, t.tool),
    )
  const skillLine = (sk: SkillRow) =>
    h('label', { key: sk.name, style: rowStyle, title: `${sk.name}${sk.description ? ' — ' + sk.description.slice(0, 140) : ''}` },
      h('input', {
        type: 'checkbox',
        checked: !deniedS.has(sk.name),
        onChange: (e: any) => setSkill(sk.name, !e.target.checked),
      }),
      stateBadge(sk.name, appliedS, deniedS),
      h('span', {
        style: nameStyle(deniedS.has(sk.name)),
      }, sk.name),
    )

  // V2-3：内置工具组（agent 作用域视图里的非 MCP 工具——pwsh/read/grep/web_search 等）
  // 0.8.0：不含插件提供的工具（owner 命中已装插件包 → 归「插件」组）
  const builtinAll = plainBuiltinAll
  const builtinRows = builtinAll.filter((t) => rowMatch(t.name, t.description)).map((t: ToolRow) => toolLine(t))
  const builtinAvailable = builtinAll.filter((t) => !deniedT.has(t.name)).length

  // 0.8.0：Skill 组只列**非插件** skill（插件提供的 skill 归「插件」组——唯一归属，不重复出现）
  const skillRows = plainSkills.filter((sk: SkillRow) => rowMatch(sk.name, sk.description)).map((sk: SkillRow) => skillLine(sk))

  // 0.8.0：插件组（置顶）——插件提供的工具与 skill 按包名分组；组头「插件」、小节头 = 纯包名
  const pluginPkgs = [...new Set([
    ...pluginTools.map((t: ToolRow) => ownerOfTool(t) as string),
    ...pluginSkills.map((sk: SkillRow) => ownerOfSkill(sk) as string),
  ])].sort()
  const pluginTotal = pluginTools.length + pluginSkills.length
  const pluginAvailable = [...pluginTools, ...pluginSkills].filter((x) => !deniedT.has(x.name) && !deniedS.has(x.name)).length
  const setPkg = (pkg: string, allowAll: boolean): void => {
    const base = baseModel()
    const nT = new Set(base.t)
    const nS = new Set(base.s)
    const nRT = new Set(base.rt)
    const nRS = new Set(base.rs)
    for (const t of pluginTools.filter((x: ToolRow) => ownerOfTool(x) === pkg)) {
      if (allowAll) {
        nT.delete(t.name)
        if (!globalMode && inheritedDenied('t', t.name)) nRT.add(t.name)
        else nRT.delete(t.name)
      } else { nT.add(t.name); nRT.delete(t.name) }
    }
    for (const s of pluginSkills.filter((x: SkillRow) => ownerOfSkill(x) === pkg)) {
      if (allowAll) {
        nS.delete(s.name)
        if (!globalMode && inheritedDenied('s', s.name)) nRS.add(s.name)
        else nRS.delete(s.name)
      } else { nS.add(s.name); nRS.delete(s.name) }
    }
    setDraft({ t: nT, s: nS, rt: nRT, rs: nRS, base: base.base })
  }
  const pluginSectionEls = pluginPkgs.map((pkg) => {
    const pkgToolsAll = pluginTools.filter((t: ToolRow) => ownerOfTool(t) === pkg)
    const pkgSkillsAll = pluginSkills.filter((s: SkillRow) => ownerOfSkill(s) === pkg)
    const pkgTools = pkgToolsAll.filter((t) => rowMatch(t.name, t.description))
    const pkgSkills = pkgSkillsAll.filter((s) => rowMatch(s.name, s.description))
    if (fq !== '' && pkgTools.length === 0 && pkgSkills.length === 0) return null
    const all = [...pkgToolsAll, ...pkgSkillsAll]
    const avail = all.filter((x) => !deniedT.has(x.name) && !deniedS.has(x.name)).length
    const allDenied = avail === 0 && all.length > 0
    return h('div', { key: pkg, style: { margin: '6px 0 0 0', border: '1px dashed rgba(127,127,127,.3)', borderRadius: 6, padding: '4px 8px' } },
      h('label', { style: { ...rowStyle, fontWeight: 600 }, title: '勾选=整组可用；取消=整组禁用' },
        h('input', {
          type: 'checkbox',
          checked: !allDenied,
          ref: (el: HTMLInputElement | null) => {
            if (el) el.indeterminate = !allDenied && avail > 0 && avail < all.length
          },
          onChange: (e: any) => setPkg(pkg, e.target.checked),
        }),
        h('span', null, `${pkg}（${avail}/${all.length} 可用）${allDenied ? ' ⚠ 全部禁用' : avail > 0 && avail < all.length ? ' · 部分禁用' : ''}`),
      ),
      pkgTools.length > 0 && h('div', { style: { margin: '2px 0 0 10px', fontSize: 11, opacity: 0.6 } }, '工具'),
      h('div', { style: { margin: '0 0 0 18px' } }, pkgTools.map((t: ToolRow) => toolLine(t))),
      pkgSkills.length > 0 && h('div', { style: { margin: '2px 0 0 10px', fontSize: 11, opacity: 0.6 } }, 'Skill'),
      h('div', { style: { margin: '0 0 0 18px' } }, pkgSkills.map((s: SkillRow) => skillLine(s))),
    )
  })
  const pluginMatched = pluginSectionEls.filter((x) => x !== null).length
  // T22 修复（20261130 对抗审查 S 疑点）：搜索无任何匹配时给出「无匹配结果」空态——
  //   此前 MCP 组逐组隐藏，但内置组/Skill 组仍渲染空壳组头，用户不知是「无匹配」还是「加载空」。
  // 0.8.0：插件组的匹配行也参与「无匹配」空态判定
  const noMatch = fq !== '' && mcpRows.length === 0 && builtinRows.length === 0 && skillRows.length === 0 && pluginMatched === 0

  // 0.5.1 修复 M-4：状态行语义正确（「应用后」预览用目标集计算）。
  // 0.5.5（r2 双报告建议 #1/高危文案矛盾）：按项分别标注作用域——MCP=本会话、Skill=全局，
  // 草稿态不再把 Skill 误标成「本会话」。
  // 0.8.0：插件段只在有插件条目时出现（旧宿主/无插件 → 不显示，避免「0/0 插件」噪音）
  // 0.8.1（用户 2026-12-14 反馈口径混乱）：X/Y 一律是「可用/总数」，但放在「下条消息生效」标题下
  //   极易读成「已生效数」（现网「0/23 MCP」= 23 个全部禁用，却被读成 0 个生效）——每段显式写「可用」。
  const pluginSeg = pluginTotal > 0 ? ` · 插件 可用 ${pluginAvailable}/${pluginTotal}` : ''
  // 0.9.0：生效自检未通过 → 状态行必须写出来（禁用没生效 ≠ 已禁用）
  const checkSeg = (unverifiedNames.size > 0 ? ` · 自检未生效 ${unverifiedNames.size}` : '')
    + (unverifiableNames.size > 0 ? ` · 自检未核实 ${unverifiableNames.size}` : '')
  const statusLine = (draft !== null
    ? globalMode
      ? `应用后（全局默认）：MCP 可用 ${mcpAvailable}/${mcpTotal}${pluginSeg} · 内置 可用 ${builtinAvailable}/${builtinAll.length} · Skill 可用 ${skillAvailable}/${plainSkills.length}（新会话继承）`
      : `应用后：MCP 可用 ${mcpAvailable}/${mcpTotal}（本会话）${pluginSeg} · 内置 可用 ${builtinAvailable}/${builtinAll.length}（本会话） · Skill 可用 ${skillAvailable}/${plainSkills.length}（本会话）${st.agentLive ? '' : ' · 下条消息唤醒时生效'}`
    : globalMode
      ? `全局默认：MCP 可用 ${mcpAvailable}/${mcpTotal}${pluginSeg} · 内置 可用 ${builtinAvailable}/${builtinAll.length} · Skill 可用 ${skillAvailable}/${plainSkills.length}（新会话继承）`
      : `下条消息生效：MCP 可用 ${mcpAvailable}/${mcpTotal}（本会话）${pluginSeg} · 内置 可用 ${builtinAvailable}/${builtinAll.length}（本会话） · Skill 可用 ${skillAvailable}/${plainSkills.length}（本会话）${st.agentLive ? '' : ' · 下条消息唤醒时生效'}`) + checkSeg

  // 0.5.1 修复 M-4：横条 = 双向 diff 计数，零差异隐藏（存量 deny 不再计入）
  // V2-1：加入放行集合（rt/rs）的 diff
  // 0.6.6：diff 相对 **draft.base（出生基准）** 计——与提交逻辑同口径。此前相对当前 applied：
  //   全局变化/轮询刷新后 applied 漂移，用户没动的项被多计（实测「改 1 项显示 2 项」）。
  let diffCount = 0
  if (draft !== null) {
    const bT = new Set(draft.base?.t ?? [])
    const bS = new Set(draft.base?.s ?? [])
    for (const n of draft.t) if (!bT.has(n)) diffCount += 1
    for (const n of bT) if (!draft.t.has(n)) diffCount += 1
    for (const n of draft.s) if (!bS.has(n)) diffCount += 1
    for (const n of bS) if (!draft.s.has(n)) diffCount += 1
    for (const n of draft.rt) if (!relT.has(n)) diffCount += 1
    for (const n of relT) if (!draft.rt.has(n)) diffCount += 1
    for (const n of draft.rs) if (!relS.has(n)) diffCount += 1
    for (const n of relS) if (!draft.rs.has(n)) diffCount += 1
  }

  return h('div', {
    style: {
      height: '100%',
      overflowY: 'auto',
      padding: 10,
      fontFamily: 'system-ui, sans-serif',
      fontSize: 12,
    },
  },
    h('div', { style: { fontWeight: 700, fontSize: 14, marginBottom: 8, display: 'flex', alignItems: 'center', gap: 6 } },
      h('span', { style: { fontSize: 16 } }, '⚡'),
      h('span', null, TITLE),
    ),
    // 0.6.9（用户实测 3080）：「应用」入口置顶右上角并吸顶——此前只有列表末尾一条吸底横条，
    //   列表一长就被 DSH 底部的任务状态条压住/滚出视口，用户不知道改动需要应用、也点不到。
    //   现语义：应用坞常驻（高度固定，避免出现/消失时布局跳动）；有变更 = 蓝色实心 + 计数，
    //   无变更 = 灰色禁用态；应用结果/失败反馈也放在这里，滚到任何位置都看得见。
    h('div', {
      style: {
        position: 'sticky', top: 0, zIndex: 20, minHeight: 26, marginBottom: 6,
        display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8,
      },
    },
      appliedMsg !== null && h('span', {
        style: {
          padding: '3px 8px', borderRadius: 999, fontSize: 11,
          background: appliedMsg.startsWith('⚠ 应用失败') ? 'rgba(255,80,80,.22)' : appliedMsg.startsWith('⚠') ? 'rgba(255,180,0,.22)' : 'rgba(80,200,120,.2)',
          boxShadow: '0 1px 6px rgba(0,0,0,.35)',
        },
      }, appliedMsg),
      h('button', {
        onClick: () => void applyDraft(),
        disabled: applying || diffCount === 0,
        title: diffCount > 0
          ? `有 ${diffCount} 项变更尚未生效，点击后生效`
          : (applying ? '应用中…' : '没有待应用的改动（勾选/取消勾选后这里会亮起）'),
        style: {
          padding: '3px 12px', borderRadius: 999, fontSize: 11, fontWeight: 600,
          border: diffCount > 0 ? 'none' : '1px solid rgba(127,127,127,.45)',
          cursor: applying ? 'wait' : diffCount > 0 ? 'pointer' : 'default',
          background: applying ? 'rgba(74,158,255,.5)' : diffCount > 0 ? '#4a9eff' : 'rgba(24,24,27,.85)',
          color: diffCount > 0 || applying ? '#fff' : 'rgba(255,255,255,.55)',
          boxShadow: diffCount > 0 ? '0 1px 8px rgba(74,158,255,.45)' : '0 1px 6px rgba(0,0,0,.35)',
        },
      }, applying ? '应用中…' : diffCount > 0 ? `应用（${diffCount}）` : '应用'),
    ),
    h('div', { style: { fontSize: 11, opacity: 0.5, marginBottom: 4 } },
      globalMode
        ? '全局默认（新会话继承）· 保存后只影响新会话，已打开的会话保持不变'
        : `本会话面板${sessionId ? ` · 绑定 …${sessionId.slice(-6)}` : ''} · MCP 勾选只影响当前会话`),
    // 0.5.5 修复 M7：常驻语义图例（勾选=可用，取消=禁用——恢复操作不再反向）
    h('div', { style: { fontSize: 11, opacity: 0.65, marginBottom: 6 } },
      '勾选 = 可用 · 取消勾选 = 禁用 · 改动需点右上角「应用」后才生效'),
    // 0.5.5（r2b bug③）：加载失败但已有数据时降级为内联错误条（不再整块替换面板）
    err !== null && st !== null && h('div', {
      style: { display: 'flex', alignItems: 'center', gap: 8, padding: '4px 8px', marginBottom: 8, borderRadius: 6, background: 'rgba(255,80,80,.12)', fontSize: 11 },
    },
      h('span', { style: { color: '#f66', flex: 1 } }, `刷新失败：${err}`),
      h('button', {
        onClick: () => void reloadRef.current(),
        style: { padding: '2px 8px', borderRadius: 4, border: '1px solid rgba(127,127,127,.4)', cursor: 'pointer', background: 'transparent', color: 'inherit', fontSize: 11 },
      }, '重试'),
    ),
    // 0.5.5（r2a bug B2 缓解）：空会话提示
    !globalMode && !sessionId && h('div', {
      style: { padding: '4px 8px', marginBottom: 8, borderRadius: 6, background: 'rgba(255,180,0,.15)', fontSize: 11 },
    }, '⚠ 未绑定具体会话——请先在左侧选择或新建一个会话，再回到本面板操作'),
    // S6 冻结语义：本会话生效集 ≠ 当前「全局默认+覆写」（全局默认在会话打开后被改过）→
    //   提示可显式同步。旧版 host 无 live 字段 → 不渲染（升级期安全）。
    !globalMode && st.live?.stale === true && h('div', {
      style: { display: 'flex', alignItems: 'center', gap: 8, padding: '4px 8px', marginBottom: 8, borderRadius: 6, background: 'rgba(74,158,255,.14)', fontSize: 11 },
    },
      h('span', { style: { flex: 1 } }, 'ℹ 全局默认有过变更；本会话仍保持打开时的生效集'),
      h('button', {
        onClick: () => void syncToCurrent(),
        disabled: applying,
        title: '把当前「全局默认 + 本会话覆写」重新应用到本会话',
        style: { padding: '2px 8px', borderRadius: 4, border: '1px solid rgba(74,158,255,.55)', cursor: applying ? 'wait' : 'pointer', background: 'transparent', color: 'inherit', fontSize: 11, flexShrink: 0 },
      }, applying ? '同步中…' : '同步到当前默认'),
    ),
    // 0.5.5（r2a 建议 #8）：搜索框
    h('input', {
      value: filter,
      onChange: (e: any) => setFilter(String(e.target.value ?? '')),
      placeholder: '搜索工具 / 技能…',
      style: {
        width: '100%', padding: '4px 8px', marginBottom: 8, borderRadius: 4,
        border: '1px solid rgba(127,127,127,.35)', background: 'transparent', color: 'inherit', fontSize: 12,
        boxSizing: 'border-box',
      },
    }),
    // 0.9.0：**生效自检告警** —— host 读回宿主实际可见性后发现这些工具**仍然可见**，
    //   即禁用没有真正生效。绝不能静默显示成「已禁用」→ 独立告警条 + 行内「未生效」徽标 + 状态行计数。
    unverifiedNames.size > 0 && h('div', {
      style: { padding: '6px 8px', marginBottom: 8, borderRadius: 6, fontSize: 11, background: 'rgba(255,80,80,.15)' },
      'data-gate-selfcheck': String(unverifiedNames.size),
    },
      h('div', { style: { fontWeight: 600, marginBottom: 2 } }, `⚠ 生效自检未通过（${unverifiedNames.size} 项未生效）`),
      h('div', { style: { opacity: 0.85 } }, `以下工具在宿主中仍然可见，禁用没有真正生效：${[...unverifiedNames].sort().join('、')}`),
    ),
    // 0.9.0 补丁：**探测失败**（宿主抛错）→ 无法核对。既不是「已生效」，也不是「未生效」——
    //   独立告警条（橙色，区别于「未生效」的红色），行内徽标「无法核对」，状态行计数。
    unverifiableNames.size > 0 && h('div', {
      style: { padding: '6px 8px', marginBottom: 8, borderRadius: 6, fontSize: 11, background: 'rgba(255,120,0,.15)' },
      'data-gate-unverified': String(unverifiableNames.size),
    },
      h('div', { style: { fontWeight: 600, marginBottom: 2 } }, `⚠ 生效自检无法核对（${unverifiableNames.size} 项）`),
      h('div', { style: { opacity: 0.85 } }, `以下工具的禁用状态无法核对（宿主探测失败，既不能确认已生效，也不能确认未生效）：${[...unverifiableNames].sort().join('、')}`),
    ),
    // 0.9.0：工具清单可能不完整（宿主拿不到作用域级已知名集）→ 明确告知，
    //   不让用户以为面板列出的就是该会话的全部工具。
    st.toolListComplete === false && h('div', {
      style: { padding: '4px 8px', marginBottom: 8, borderRadius: 6, fontSize: 11, background: 'rgba(255,180,0,.15)' },
      'data-gate-incomplete': '1',
    }, '⚠ 本会话工具清单可能不完整（宿主未提供作用域级工具枚举，或部分工具探测失败）——部分工具无法在此管控'),
    // V2-2：失败分类告警（permanent = 不可禁/不存在，不再重试）
    // 0.8.1（用户 2026-12-14 需求）：按失败原因聚合成行（同因多项合并）、只含仍在已应用禁用集里的项；
    //   data-gate-failures / data-gate-failure-groups = 条目数 / 行数（e2e 断言锚点，不依赖文案）
    failureGroups.length > 0 && h('div', {
      style: { padding: '6px 8px', marginBottom: 8, borderRadius: 6, fontSize: 11, background: 'rgba(255,120,0,.15)' },
      'data-gate-failures': String(activeFailures.length),
      'data-gate-failure-groups': String(failureGroups.length),
    },
      h('div', { style: { fontWeight: 600, marginBottom: 2 } }, `⚠ 部分项目未能生效（${activeFailures.length} 项）`),
      ...failureGroups.map((g) =>
        h('div', {
          key: `${g.kind}:${g.reason}`,
          style: { opacity: 0.85 },
          title: `原因：${g.reason || '（无）'}\n涉及：${g.names.join('、')}`,
        }, `${g.label}：${g.text}`)),
    ),
    h('div', { style: { padding: '6px 8px', marginBottom: 8, borderRadius: 6, background: 'rgba(127,127,127,.15)' } },
      statusLine),
    // （应用结果反馈条已移至置顶应用坞，见上）
    noMatch && h('div', { style: { padding: '14px 0', textAlign: 'center', opacity: 0.6 } }, '无匹配结果'),
    // 0.8.0：插件组置顶——插件提供的工具与 skill 按包名分组（唯一归属：这些条目不再出现在内置/Skill 组）
    pluginMatched > 0 && h('div', { style: groupStyle },
      h('div', { style: { fontWeight: 600, margin: '2px 0' } },
        `插件（${pluginAvailable}/${pluginTotal} 可用）`),
      ...pluginSectionEls,
    ),
    ...serverGroups,
    // V2-3：内置工具组（随 agent preset 变化）；T22：搜索无匹配时不渲染空壳组
    builtinRows.length > 0 && h('div', { style: groupStyle },
      h('div', { style: { fontWeight: 600, margin: '2px 0' } },
        `内置工具（${builtinAvailable}/${builtinAll.length} 可用）`),
      ...builtinRows,
      h('div', {
        style: { marginTop: 6, padding: '4px 6px', borderRadius: 4, background: 'rgba(127,127,127,.12)', fontSize: 11 },
      }, '内置工具清单随当前 agent preset 变化；不同会话可能不同。仅管控当前会话。插件提供的工具在上方「插件」组'),
    ),
    // T22：搜索无匹配时不渲染空壳组头
    (fq === '' || skillRows.length > 0) && h('div', { style: groupStyle },
      h('label', {
        style: { ...rowStyle, fontWeight: 600 },
        // 0.5.5（r2a bug B6 缓解）：目录口径说明
        title: '勾选=整组可用；取消=整组禁用。清单为全局技能目录，各会话按预设加载，实际目录可能与此略有差异',
      },
        h('input', {
          type: 'checkbox',
          checked: skillAvailable > 0 || plainSkills.length === 0,
          // S5 修复（T35）：部分禁用时组头复选框呈 indeterminate（半选）态
          ref: (el: HTMLInputElement | null) => {
            const allDeniedS = skillAvailable === 0 && plainSkills.length > 0
            if (el) el.indeterminate = !allDeniedS && skillAvailable > 0 && skillAvailable < plainSkills.length
          },
          onChange: (e: any) => setAllSkills(!e.target.checked),
        }),
        h('span', null, `Skill（${skillAvailable}/${plainSkills.length} 可用）${skillAvailable === 0 && plainSkills.length > 0 ? ' ⚠ 全部禁用' : skillAvailable > 0 && skillAvailable < plainSkills.length ? ' · 部分禁用' : ''}`),
      ),
      ...skillRows,
      h('div', {
        style: {
          marginTop: 6, padding: '4px 6px', borderRadius: 4,
          background: 'rgba(255,180,0,.15)', fontSize: 11,
        },
      }, 'Skill 开关在本会话生效；设置页的「全局默认」对所有新会话生效，本面板可单独放行全局已禁用的 Skill。插件提供的 Skill 在上方「插件」组'),
    ),
    // （列表末尾的吸底「批量应用」横条已移除——入口统一为置顶应用坞，见上）
    globalMode && h('div', { style: { margin: '8px 0' } },
      // S6 设置页显式同步入口：全局默认保存后只影响新会话；要把当前默认推到已打开的会话，点这里
      h('button', {
        onClick: () => void applyAllLiveSessions(),
        disabled: applying,
        title: '把当前全局默认应用到所有已打开的会话（各自有会话覆写的以覆写合并后的结果为准）',
        style: {
          width: '100%', padding: '5px 12px', borderRadius: 4, fontSize: 11, fontWeight: 600,
          border: '1px solid rgba(74,158,255,.55)', cursor: applying ? 'wait' : 'pointer',
          background: 'transparent', color: 'inherit', marginBottom: 8,
        },
      }, applying ? '应用中…' : '应用到已打开的会话'),
      h('label', { style: rowStyle, title: '开启后会在会话顶部显示 Skill & MCP 入口；右侧栏始终可用' },
        h('input', {
          type: 'checkbox',
          checked: bannerEnabled(),
          onChange: (e: any) => {
            // 0.5.1：切换刷新前检查未应用草稿（reload 会丢弃 draft）
            if (draft !== null && diffCount > 0 && !window.confirm('有未应用的变更，刷新后将丢弃。继续切换？')) {
              e.target.checked = !e.target.checked
              return
            }
            try { window.localStorage.setItem(BANNER_KEY, e.target.checked ? '1' : '0') } catch { /* ignore */ }
            window.location.reload()
          },
        }),
        h('span', null, '在会话顶部显示入口（切换后自动刷新）'),
      ),
      h('details', { style: { marginTop: 8, opacity: 0.7 } },
        h('summary', { style: { cursor: 'pointer', fontSize: 11 } }, 'debug（store 概要）'),
        h('pre', { style: { fontSize: 10, whiteSpace: 'pre-wrap', margin: '4px 0 0' } },
          JSON.stringify({ global: st.global, sessionsIndex: st.sessionsIndex ?? {} }, null, 2)),
      ),
    ),
  )
}

/** conversation.view / settings.section 共用的组件适配：从 props 尽力取 sessionId */
function GatePanelAdapter(props: any): React.ReactElement {
  const sessionId = String(
    props?.sessionId ?? props?.scope?.sessionId ?? props?.session?.id ?? '',
  )
  return h(GatePanel, { sessionId, globalMode: props?.globalMode === true })
}

// ── apply ───────────────────────────────────────────────────────────

export function apply(ctx: ClientContext): void {
  const slots = (ctx as any).slots as SlotsService | undefined
  if (!slots) return // 无渲染器组合（headless）下跳过

  const regs: Array<[string, () => void]> = [
    ['conversation.view', () => {
      if (!bannerEnabled()) return // 默认不挂 banner；设置页开关打开后才注册
      slots.inject('conversation.view', () =>
        slots.register({
          name: 'conversation.view',
          id: `${PKG}:panel-view`,
          order: 10,
          label: () => TITLE,
          inject: (sessionId: any): any => ({ sessionId: String(sessionId ?? '') }),
        }, function GateView(props: any): any {
          return h(GatePanel, {
            sessionId: String(props?.sessionId ?? ''),
            globalMode: false,
          })
        }))
    }],
    ['settings.section', () => {
      slots.inject('settings.section', () =>
        slots.register({
          name: 'settings.section',
          id: `${PKG}:settings`,
          label: () => `${TITLE} 管控`,
          inject: (): any => ({ globalMode: true }),
        }, function GateSettings(props: any): any {
          return h(GatePanel, { globalMode: props?.globalMode === true })
        }))
    }],
  ]
  for (const [label, fn] of regs) {
    try {
      ;(ctx.effect as any)(fn, `${PKG}: ${label}`)
    } catch (e) {
      console.error(`[${PKG}] slot ${label} registration failed:`, e)
    }
  }
  // 右侧栏 pane tab：类型注册 + body + title 三个 effect，key 都 = 类型 id。
  // title seat 必须注册 React 组件（照官方 FilesTitle 形状）——只有 spec 无组件时
  // seat 命中 entry 但渲染为空 → chip 无标题（0.4.3 修复）。
  // title 组件直接渲染常量、不读 tab.title——那是 tab 打开时捕获并随会话持久化的值，
  // 旧版本打开过的会话会永远带旧名（0.4.5 修复）。
  try {
    const tabsSvc = (ctx as any).sidebarRightTabs as SidebarTabsService | undefined
    if (tabsSvc) {
      ;(ctx.effect as any)(() => tabsSvc.register({
        id: `${PKG}:panel`,
        kind: `${PKG}-panel`,
        priority: 'extension',
        title: () => TITLE,
        guide: [{
          id: 'gate',
          order: 60,
          title: () => TITLE,
          description: () => '管控 skill 与 MCP 工具的可用性（全局默认 + 会话级覆写）',
        }],
      }), `${PKG}: sidebar tab type`)
      ;(ctx.effect as any)(() => {
        slots.inject('sidebar.right.pane.tab', () =>
          slots.register({
            name: 'sidebar.right.pane.tab',
            key: `${PKG}:panel`,
          }, function GateSideBody(props: any): any {
            // props.sessionId 由 seat 渲染系统注入（官方 FilesBody 同款）；useTabInfo 兜底。
            // useTabInfo 是 hook：存在则始终调用一次，保持调用顺序稳定。
            let info: any = null
            if (typeof props?.useTabInfo === 'function') {
              try { info = props.useTabInfo() } catch { info = null }
            }
            const sessionId = String(props?.sessionId ?? info?.tab?.sessionId ?? info?.sessionId ?? '')
            return h(GatePanel, { sessionId, globalMode: false })
          }))
      }, `${PKG}: sidebar pane body`)
      ;(ctx.effect as any)(() => {
        slots.inject('sidebar.right.pane.tab.title', () =>
          slots.register({
            name: 'sidebar.right.pane.tab.title',
            key: `${PKG}:panel`,
          }, function GateSideTitle(): any {
            return h('span', null, TITLE)
          }))
      }, `${PKG}: sidebar pane title`)
    }
  } catch (e) {
    console.warn(`[${PKG}] sidebar registration failed (non-fatal):`, e)
  }

  console.info(`[${PKG}] client applied OK (classic react)`)
}
