// @vitest-environment jsdom
/**
 * L2 组件测试（测试流程方案 v0.2 阶段 2）——渲染真实 GatePanel，
 * mock fetch（/state /set）、fake timers 驱动轮询/反馈条/超时。
 * 约定（v0.2 3.4〔F9〕）：apiFetch 相对 URL → vi.stubGlobal('fetch')；
 * 定时器全走 fake timers；sessionStorage 用 jsdom 原生。
 * 回归锚点：T1–T16、T18、T20–T22、T26–T30、T34–T35、T39 + 5.5 组件层回放。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, cleanup, act, within } from '@testing-library/react'
import { GatePanel, draftStorageKey, loadDraft, saveDraft, appliedBaseline, type State } from '../src/client/index.ts'

// ── 测试数据 ────────────────────────────────────────────────────────
const TOOL_A = { name: 'mcp__lark__send', kind: 'mcp' as const, server: 'lark', tool: 'send' }
const TOOL_B = { name: 'mcp__lark__read', kind: 'mcp' as const, server: 'lark', tool: 'read' }
const BUILTIN = { name: 'pwsh', kind: 'builtin' as const, server: '', tool: 'pwsh' }
const SKILL = { name: 'office', description: 'Office tasks' }
const SKILL2 = { name: 'humanizer', description: '去 AI 味' }

function mkState(over: Partial<State> = {}): State {
  return {
    sessionId: 'session-abc123',
    tools: [TOOL_A, TOOL_B, BUILTIN],
    skills: [SKILL, SKILL2],
    mcpServers: ['lark'],
    global: { deniedTools: [], deniedSkills: [] },
    session: null,
    applied: null,
    agentLive: true,
    ...over,
  } as State
}

// ── fetch 桩 ────────────────────────────────────────────────────────
let stateQueue: State[]
let postResponse: any
let postError: Error | null
let hangPost: boolean
let stateError: Error | null
const postBodies: any[][] = []

const okJson = (data: any) => ({ ok: true, status: 200, json: async () => data }) as Response

const fetchMock = vi.fn(async (url: any, init?: any): Promise<Response> => {
  const u = String(url).split('?')[0] // state 请求带 query，先剥掉再比对路径
  if (u.endsWith('/state')) {
    if (stateError) throw stateError
    // 队列耗尽后固定返回最后一个状态（轮询取的就是最新态）
    const next = stateQueue.length > 1 ? stateQueue.shift()! : stateQueue[0]
    return okJson(next)
  }
  if (init?.method === 'POST') {
    postBodies.push(JSON.parse(init.body))
    if (hangPost) {
      // 永挂，但响应 abort：宿主 10s 超时靠 AbortController 收尾，桩必须跟着 reject
      return new Promise<Response>((_, rej) => {
        init?.signal?.addEventListener('abort', () => rej(new Error('This operation was aborted')))
      })
    }
    if (postError) throw postError
    return okJson(postResponse)
  }
  throw new Error(`unexpected fetch ${u}`)
})

// ── 辅助 ────────────────────────────────────────────────────────────
/** 微任务冲刷：让 load()/applyDraft() 的 promise 链在 act 内完成 */
const flush = async (): Promise<void> => { await act(async () => { await Promise.resolve() }) }
const advance = async (ms: number): Promise<void> => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }

const rowCheckbox = (label: string | RegExp): HTMLInputElement => {
  const el = screen.getByText(label).closest('label')
  if (!el) throw new Error(`no row for ${String(label)}`)
  return el.querySelector('input[type=checkbox]') as HTMLInputElement
}
const rowIsStruck = (label: string): boolean => {
  const span = screen.getByText(label) as HTMLElement
  return (span.style.textDecoration || '').includes('line-through')
}
const postCount = (): number => fetchMock.mock.calls.filter(([u]: any[]) => String(u).endsWith('/set')).length

beforeEach(() => {
  vi.useFakeTimers()
  stateQueue = [mkState()]
  postResponse = { ok: true }
  postError = null
  hangPost = false
  stateError = null
  postBodies.length = 0
  window.sessionStorage.clear()
  window.localStorage.clear()
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset() // 恢复 vi.fn 原始实现：T4 的 mockImplementation 不能泄漏到后续测试
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

// ── T1/T2：勾选即时反馈 + 草稿不提交 ───────────────────────────────
describe('T1/T2 勾选即时反馈', () => {
  it('T1 取消勾选一行：按钮亮「应用（1）」、删除线、状态行切「应用后：」、草稿入 storage、零 POST', async () => {
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    expect(screen.getByText(/下条消息生效：/)).toBeTruthy()
    fireEvent.click(rowCheckbox('send'))
    expect(rowCheckbox('send').checked).toBe(false)
    expect(rowIsStruck('send')).toBe(true)
    expect(screen.getByRole('button', { name: '应用（1）' })).toBeTruthy()
    expect(screen.getByText(/应用后：/)).toBeTruthy()
    const key = draftStorageKey('session-abc123', false)
    expect(loadDraft(key)?.t.has('mcp__lark__send')).toBe(true)
    expect(postCount()).toBe(0)
  })

  it('T2 再勾回：按钮回灰「应用」、删除线消失（零 POST 保持）', async () => {
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    fireEvent.click(rowCheckbox('send'))
    fireEvent.click(rowCheckbox('send'))
    expect(rowCheckbox('send').checked).toBe(true)
    expect(rowIsStruck('send')).toBe(false)
    const btn = screen.getByRole('button', { name: '应用' }) as HTMLButtonElement
    expect(btn.disabled).toBe(true)
    expect(postCount()).toBe(0)
  })
})

// ── T3–T7：应用主链路 ──────────────────────────────────────────────
describe('应用链路', () => {
  it('T3 点应用：恰好一次 POST、胶囊「✓ 已应用」3 秒消失、按钮回灰、行保持删除线、storage 清空', async () => {
    const afterApply = mkState({ session: { deniedTools: ['mcp__lark__send'], deniedSkills: [] } })
    stateQueue = [mkState(), afterApply]
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    fireEvent.click(rowCheckbox('send'))
    fireEvent.click(screen.getByRole('button', { name: '应用（1）' }))
    await flush()
    // 恰好一次 POST，且只含用户 delta（出生基准为空 → 全部为用户新禁用）
    expect(postCount()).toBe(1)
    expect(postBodies[0]).toMatchObject({ scope: 'session', sessionId: 'session-abc123', deniedTools: ['mcp__lark__send'] })
    // 胶囊 + 按钮回灰 + storage 清空
    expect(screen.getByText('✓ 已应用')).toBeTruthy()
    const btn = screen.getByRole('button', { name: '应用' }) as HTMLButtonElement
    expect(btn.disabled).toBe(true)
    expect(loadDraft(draftStorageKey('session-abc123', false))).toBeNull()
    // 行保持删除线（来自 reload 后的真实状态）
    expect(rowIsStruck('send')).toBe(true)
    // 3 秒后胶囊消失
    await advance(3100)
    expect(screen.queryByText('✓ 已应用')).toBeNull()
  })

  it('T4 应用进行中的新勾选不被吞（完成后只余增量「应用（1）」）', async () => {
    const afterApply = mkState({ session: { deniedTools: ['mcp__lark__send'], deniedSkills: [] } })
    stateQueue = [mkState(), afterApply]
    let resolvePost: (v: Response) => void = () => {}
    const baseImpl = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (url: any, init?: any) => {
      if (init?.method === 'POST') {
        return new Promise<Response>((resolve) => { resolvePost = resolve })
      }
      return baseImpl(url, init)
    })
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    fireEvent.click(rowCheckbox('send'))
    fireEvent.click(screen.getByRole('button', { name: '应用（1）' }))
    await flush()
    expect(screen.getByText('应用中…')).toBeTruthy()
    // 应用期间再取消另一行
    fireEvent.click(rowCheckbox('pwsh'))
    // POST 完成（reload 会读到 send 已进会话禁用 → send 归入基准）
    await act(async () => { resolvePost(okJson({ ok: true })); await Promise.resolve() })
    await flush()
    expect(screen.getByRole('button', { name: '应用（1）' })).toBeTruthy()
    expect(rowCheckbox('pwsh').checked).toBe(false)
    expect(rowCheckbox('send').checked).toBe(false)
  })

  it('T5 应用中按钮禁用：挂起期间连点不发第二次请求', async () => {
    hangPost = true
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    fireEvent.click(rowCheckbox('send'))
    fireEvent.click(screen.getByRole('button', { name: '应用（1）' }))
    await flush()
    const btn = screen.getByRole('button', { name: '应用中…' }) as HTMLButtonElement
    expect(btn.disabled).toBe(true)
    fireEvent.click(btn) // disabled 按钮不派发 click
    await advance(10000) // 超时收尾
    await flush()
    expect(postCount()).toBe(1)
  })

  it('T6 /set 500：胶囊「⚠ 应用失败」、草稿保留、按钮仍亮', async () => {
    postError = new Error('set 500: boom')
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    fireEvent.click(rowCheckbox('send'))
    fireEvent.click(screen.getByRole('button', { name: '应用（1）' }))
    await flush()
    expect(screen.getByText('⚠ 应用失败：set 500: boom')).toBeTruthy()
    expect(loadDraft(draftStorageKey('session-abc123', false))?.t.has('mcp__lark__send')).toBe(true)
    expect(screen.getByRole('button', { name: '应用（1）' })).toBeTruthy()
  })

  it('T7 POST 挂起 10 秒：fetch 超时 → 胶囊「⚠ 应用失败」、草稿保留（S2：测行为不测措辞）', async () => {
    hangPost = true
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    fireEvent.click(rowCheckbox('send'))
    fireEvent.click(screen.getByRole('button', { name: '应用（1）' }))
    await flush()
    await advance(10000) // FETCH_TIMEOUT_MS
    await flush()
    expect(screen.getByText(/⚠ 应用失败/)).toBeTruthy()
    expect(loadDraft(draftStorageKey('session-abc123', false))?.t.has('mcp__lark__send')).toBe(true)
  })
})

// ── T8/T9/T10：persisted 与 partial 反馈 ───────────────────────────
describe('落盘与部分生效反馈', () => {
  it('T8 persisted=failed：橙色「已生效，但未能写入磁盘」，停 10 秒后消失', async () => {
    postResponse = { ok: true, persisted: 'failed' }
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    fireEvent.click(rowCheckbox('send'))
    fireEvent.click(screen.getByRole('button', { name: '应用（1）' }))
    await flush()
    expect(screen.getByText('⚠ 已生效，但未能写入磁盘（重启后会丢失）')).toBeTruthy()
    await advance(9500)
    expect(screen.getByText(/未能写入磁盘/)).toBeTruthy()
    await advance(1000)
    expect(screen.queryByText(/未能写入磁盘/)).toBeNull()
  })

  it('T9 persisted=timeout：提示确认超时（S4：persisted 枚举全覆盖，未知值落成功分支可接受）', async () => {
    postResponse = { ok: true, persisted: 'timeout' }
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    fireEvent.click(rowCheckbox('send'))
    fireEvent.click(screen.getByRole('button', { name: '应用（1）' }))
    await flush()
    expect(screen.getByText('⚠ 已生效；写入磁盘的确认超时（通常会稍后完成）')).toBeTruthy()
  })

  it('T10 partial=true：提示自动重试 + 失败告警条列出 permanent 条目（0.8.1：单项直列名字，标题带项数）', async () => {
    postResponse = { ok: true, partial: true }
    stateQueue = [
      mkState(),
      // 0.8.1：失败项必须同时在已应用的禁用集里（host 只会对 store 里的名字产生失败记录）
      mkState({
        session: { deniedTools: ['mcp__lark__send', 'mcp__ghost__x'], deniedSkills: [] },
        failures: [{ name: 'mcp__ghost__x', kind: 'permanent', reason: 'not-found', fails: 3 }],
      }),
    ]
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    fireEvent.click(rowCheckbox('send'))
    fireEvent.click(screen.getByRole('button', { name: '应用（1）' }))
    await flush()
    expect(screen.getByText('⚠ 已应用：部分工具暂未生效（将自动重试）')).toBeTruthy()
    expect(screen.getByText('⚠ 部分项目未能生效（1 项）')).toBeTruthy()
    expect(screen.getByText('mcp__ghost__x：本会话工具集中不存在或不可禁用')).toBeTruthy()
    // 已生效的 send 不进告警条；它在行内以徽标表达状态
    expect(screen.queryByText(/send：/)).toBeNull()
    expect(screen.getByText('已禁用')).toBeTruthy()
  })
})

// ── T13/T44：会话切换与草稿隔离（S1 回归锚点）─────────────────────
describe('T13 会话切换草稿隔离', () => {
  it('切到 B：B 无 A 勾选、B 键不落 A 草稿；切回 A：草稿恢复（回放：瞬态串写 S1）', async () => {
    const keyA = draftStorageKey('session-aaa', false)
    const keyB = draftStorageKey('session-bbb', false)
    const { rerender } = render(React.createElement(GatePanel, { sessionId: 'session-aaa' }))
    await flush()
    fireEvent.click(rowCheckbox('send'))
    expect(loadDraft(keyA)?.t.has('mcp__lark__send')).toBe(true)
    // 切到会话 B（同组件实例 rerender，模拟右侧栏切换会话）
    rerender(React.createElement(GatePanel, { sessionId: 'session-bbb' }))
    await flush()
    // B：按钮灰、无 A 的勾选、B 键未被 A 草稿污染、A 键原样保留
    const btnB = screen.getByRole('button', { name: '应用' }) as HTMLButtonElement
    expect(btnB.disabled).toBe(true)
    expect(loadDraft(keyB)).toBeNull()
    expect(loadDraft(keyA)?.t.has('mcp__lark__send')).toBe(true)
    expect(rowCheckbox('send').checked).toBe(true) // B 无草稿 → 回到真实状态
    // 切回 A：草稿从 storage 恢复（旧实现此处回不来，刷新才恢复）
    rerender(React.createElement(GatePanel, { sessionId: 'session-aaa' }))
    await flush()
    expect(screen.getByRole('button', { name: '应用（1）' })).toBeTruthy()
    expect(rowCheckbox('send').checked).toBe(false)
    expect(rowIsStruck('send')).toBe(true)
  })
})

// ── T14/T15/T16：轮询 rebase（草稿出生基准）───────────────────────
describe('轮询 rebase', () => {
  it('T14 草稿期间全局解禁 office：继承项从草稿剔除、行恢复可用、计数只含用户改动（E5.3 回放）', async () => {
    stateQueue = [
      mkState({ global: { deniedTools: [], deniedSkills: ['office'] } }),
      mkState(), // 轮询发现全局解禁
    ]
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    expect(rowCheckbox('office').checked).toBe(false) // 全局禁用态
    fireEvent.click(rowCheckbox('pwsh')) // 用户只动了 pwsh（office 是继承项）
    await advance(5000)
    await flush()
    expect(rowCheckbox('office').checked).toBe(true) // 回到可用
    expect(rowCheckbox('pwsh').checked).toBe(false)
    expect(screen.getByRole('button', { name: '应用（1）' })).toBeTruthy() // 只有 pwsh
  })

  it('T15 草稿期间全局新增禁用：行显示禁用且不计数（base 已推进）', async () => {
    stateQueue = [
      mkState(),
      mkState({ global: { deniedTools: [], deniedSkills: ['office'] } }),
    ]
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    fireEvent.click(rowCheckbox('pwsh'))
    await advance(5000)
    await flush()
    expect(rowCheckbox('office').checked).toBe(false)
    expect(rowIsStruck('office')).toBe(true)
    expect(screen.getByRole('button', { name: '应用（1）' })).toBeTruthy() // 不多计 office
  })

  it('T16 应用时全局禁用不泄漏进会话 POST（回放：覆盖→合并语义 0.5.5）', async () => {
    const withDenials = mkState({
      global: { deniedTools: [], deniedSkills: ['office'] },
      session: { deniedSkills: ['humanizer'], deniedTools: [] },
    })
    stateQueue = [withDenials, withDenials]
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    fireEvent.click(rowCheckbox('pwsh'))
    fireEvent.click(screen.getByRole('button', { name: '应用（1）' }))
    await flush()
    expect(postCount()).toBe(1)
    expect((postBodies[0] as any).deniedSkills).toEqual(['humanizer']) // 只回写会话自身禁用，全局 office 不进
  })
})

// ── T18/T20/T35：组级操作与「部分」态 ─────────────────────────────
describe('组级勾选与组头状态', () => {
  it('T18 取消 server 整组：组头 ⚠ 全部禁用、行全删除线、出现「应用后…隐藏」提示', async () => {
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    fireEvent.click(rowCheckbox('MCP · lark（2/2 可用）'))
    expect(rowCheckbox('send').checked).toBe(false)
    expect(rowCheckbox('read').checked).toBe(false)
    expect(screen.getByText(/⚠ 全部禁用/)).toBeTruthy()
    expect(screen.getByText('应用后此 server 将从本会话隐藏：系统提示不再列出它，资源入口同步关闭。')).toBeTruthy()
    expect(screen.getByRole('button', { name: '应用（2）' })).toBeTruthy()
  })

  it('T35 部分禁用：组头显示「· 部分禁用」且复选框 indeterminate（S5 修复回归）', async () => {
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    fireEvent.click(rowCheckbox('send')) // 只禁组内一行
    const header = rowCheckbox(/MCP · lark（1\/2 可用）/)
    expect(header.indeterminate).toBe(true)
    expect(header.checked).toBe(true)
    expect(screen.getByText(/· 部分禁用/)).toBeTruthy()
  })

  it('T35b Skill 组部分禁用同样呈现「部分禁用」+ indeterminate', async () => {
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    fireEvent.click(rowCheckbox('office'))
    const header = rowCheckbox(/Skill（1\/2 可用）/)
    expect(header.indeterminate).toBe(true)
    expect(screen.getByText(/· 部分禁用/)).toBeTruthy()
  })

  it('T20 取消 Skill 整组：全部删除线 + ⚠ 全部禁用（0.5.5 M7 回放）', async () => {
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    fireEvent.click(rowCheckbox('Skill（2/2 可用）'))
    expect(rowCheckbox('office').checked).toBe(false)
    expect(rowCheckbox('humanizer').checked).toBe(false)
    expect(screen.getByText(/⚠ 全部禁用/)).toBeTruthy()
    expect(screen.getByRole('button', { name: '应用（2）' })).toBeTruthy()
  })

  it('T43 全局默认禁用的组：组头取消勾选并应用 → POST /set 带 releasedTools（0.8.5 回放：组级不写放行 → 空 delta 弹回）', async () => {
    stateQueue = [mkState({ global: { deniedTools: [TOOL_A.name, TOOL_B.name], deniedSkills: [] } })]
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    const header = rowCheckbox(/MCP · lark（0\/2 可用）/)
    expect(header.checked).toBe(false)
    fireEvent.click(header)
    fireEvent.click(screen.getByRole('button', { name: /应用（/ }))
    await flush()
    const body = postBodies[postBodies.length - 1]
    expect(body.scope).toBe('session')
    expect(body.deniedTools).toEqual([])
    expect([...body.releasedTools].sort()).toEqual([TOOL_A.name, TOOL_B.name].sort())
  })
})

// ── T21/T22：搜索 ──────────────────────────────────────────────────
describe('搜索过滤', () => {
  it('T21 搜索只过滤行显示，状态行计数保持全量口径', async () => {
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    fireEvent.change(screen.getByPlaceholderText('搜索工具 / 技能…'), { target: { value: 'send' } })
    expect(screen.getByText('send')).toBeTruthy()
    expect(screen.queryByText('pwsh')).toBeNull()
    expect(screen.queryByText('office')).toBeNull()
    expect(screen.getByText(/MCP 可用 2\/2/)).toBeTruthy() // 全量分母不变（MCP 共 2 项；0.8.1 起显式「可用」）
  })

  it('T22 无匹配：「无匹配结果」空态，无空壳组头（T22 修复回归）', async () => {
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    fireEvent.change(screen.getByPlaceholderText('搜索工具 / 技能…'), { target: { value: 'zzzz' } })
    expect(screen.getByText('无匹配结果')).toBeTruthy()
    expect(screen.queryByText(/内置工具（/)).toBeNull()
    // 组头文案带可用计数（如「Skill（2/2 可用）」）；状态行是「… Skill（本会话）」不冲突
    expect(screen.queryByText(/Skill（\d\/\d 可用）/)).toBeNull()
    expect(screen.queryByText(/MCP · lark/)).toBeNull()
  })
})

// ── T26/T27/T28/T29/T30/T34/T39：加载与状态呈现 ───────────────────
describe('加载失败与状态呈现', () => {
  it('T26 首次加载失败：错误页 + 重试可用（0.5.1 M 回放）', async () => {
    stateError = new Error('state 503')
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    expect(screen.getByText('加载失败：state 503')).toBeTruthy()
    stateError = null
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await flush()
    expect(screen.getByText(/下条消息生效：/)).toBeTruthy()
  })

  it('T27 刷新失败但已有数据：内联条降级，行与应用仍可用（0.5.5 bug③ 回放）', async () => {
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    stateError = new Error('state 500')
    fireEvent.click(rowCheckbox('send'))
    await advance(5000) // 轮询失败
    await flush()
    expect(screen.getByText('刷新失败：state 500')).toBeTruthy()
    expect(screen.getByText('send')).toBeTruthy()
    expect(screen.getByRole('button', { name: '应用（1）' })).toBeTruthy()
  })

  it('T28 无 sessionId：⚠ 未绑定提示，按钮灰（0.5.5 B2 回放）', async () => {
    render(React.createElement(GatePanel, {}))
    await flush()
    expect(screen.getByText(/⚠ 未绑定具体会话/)).toBeTruthy()
    const btn = screen.getByRole('button', { name: '应用' }) as HTMLButtonElement
    expect(btn.disabled).toBe(true)
  })

  it('T29 agentLive=false：状态行带「下条消息唤醒时生效」', async () => {
    stateQueue = [mkState({ agentLive: false })]
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    expect(screen.getByText(/下条消息唤醒时生效/)).toBeTruthy()
  })

  it('T30 temporary 失败条目文案为「将自动重试」（单项直列名字）', async () => {
    stateQueue = [mkState({
      session: { deniedTools: ['mcp__slow__y'], deniedSkills: [] },
      failures: [{ name: 'mcp__slow__y', kind: 'temporary', reason: 'conn', fails: 1 }],
    })]
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    expect(screen.getByText('⚠ 部分项目未能生效（1 项）')).toBeTruthy()
    expect(screen.getByText('mcp__slow__y：暂时失败，将自动重试')).toBeTruthy()
  })

  it('T34 已禁用项在轮询后仍列出且呈删除线', async () => {
    const denied = mkState({ session: { deniedTools: ['mcp__lark__send'], deniedSkills: [] } })
    stateQueue = [mkState(), denied]
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    await advance(5000)
    await flush()
    expect(screen.getByText('send')).toBeTruthy()
    expect(rowCheckbox('send').checked).toBe(false)
    expect(rowIsStruck('send')).toBe(true)
  })

  it('T39 首次响应前显示「加载中…」不闪旧数据', async () => {
    let resolveState: (v: Response) => void = () => {}
    const gate = new Promise<Response>((r) => { resolveState = r })
    fetchMock.mockImplementationOnce(() => gate)
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    expect(screen.getByText('加载中…')).toBeTruthy()
    await act(async () => { resolveState(okJson(mkState())); await Promise.resolve() })
    await flush()
    expect(screen.getByText(/下条消息生效：/)).toBeTruthy()
  })
})

// ── client 纯函数（v0.2 3.3 第二批）────────────────────────────────
describe('client 纯函数', () => {
  it('draftStorageKey 三分：global / sessionId / nosession', () => {
    expect(draftStorageKey('session-x', false)).toBe('skillmcp-gate:draft:session-x')
    expect(draftStorageKey(undefined, false)).toBe('skillmcp-gate:draft:nosession')
    expect(draftStorageKey('session-x', true)).toBe('skillmcp-gate:draft:global')
  })

  it('saveDraft/loadDraft 往返含 base；损坏 JSON → null；无 base 旧格式 → 空基准（M6 回放）', () => {
    saveDraft('k1', { t: new Set(['a', 'b']), s: new Set(['s1']), rt: new Set(['r1']), rs: new Set(), base: { t: ['a'], s: [] } })
    const d = loadDraft('k1')
    expect([...(d?.t ?? [])].sort()).toEqual(['a', 'b'])
    expect(d?.base).toEqual({ t: ['a'], s: [] })
    saveDraft('k1', null)
    expect(loadDraft('k1')).toBeNull()
    window.sessionStorage.setItem('k2', '{broken')
    expect(loadDraft('k2')).toBeNull()
    window.sessionStorage.setItem('k3', JSON.stringify({ t: ['x'] })) // 0.6.4 旧格式
    const old = loadDraft('k3')
    expect([...(old?.t ?? [])]).toEqual(['x'])
    expect(old?.base).toEqual({ t: [], s: [] })
  })

  it('appliedBaseline：global ∪ session.denied − released（V2-1 回放）', () => {
    const st = mkState({
      global: { deniedTools: ['t1', 't2'], deniedSkills: ['s1'], releasedSkills: ['s9'] },
      session: { deniedTools: ['t3'], deniedSkills: [], releasedTools: ['t1'], releasedSkills: [] },
    })
    const b = appliedBaseline(st, false)
    expect([...b.appliedT].sort()).toEqual(['t2', 't3']) // t1 被会话放行
    expect([...b.appliedS].sort()).toEqual(['s1'])
    expect([...b.relT]).toEqual(['t1'])
    expect([...b.relS]).toEqual(['s9'])
    const g = appliedBaseline(st, true) // 全局视图不含 session
    expect([...g.appliedT].sort()).toEqual(['t1', 't2'])
  })
})

// ── S6（2026-11-30 冻结语义）：stale 提示条 + 显式同步入口 ─────────
describe('S6 冻结语义 UI', () => {
  const applyCount = (): number => fetchMock.mock.calls.filter(([u]: any[]) => String(u).endsWith('/apply')).length
  const applyAllCount = (): number => fetchMock.mock.calls.filter(([u]: any[]) => String(u).endsWith('/apply-all')).length

  it('S6-1 stale=true：渲染提示条与「同步到当前默认」按钮', async () => {
    stateQueue = [mkState({ live: { frozen: null, stale: true } })]
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    expect(screen.getByText(/全局默认有过变更；本会话仍保持打开时的生效集/)).toBeTruthy()
    expect(screen.getByRole('button', { name: '同步到当前默认' })).toBeTruthy()
  })

  it('S6-2 点同步：恰好一次 POST /apply（带 sessionId）、胶囊「✓ 已同步到当前默认」', async () => {
    stateQueue = [mkState({ live: { frozen: null, stale: true } })]
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: '同步到当前默认' }))
    await flush()
    expect(applyCount()).toBe(1)
    expect(postBodies[0]).toEqual({ sessionId: 'session-abc123' })
    expect(screen.getByText('✓ 已同步到当前默认')).toBeTruthy()
  })

  it('S6-3 stale=false 或旧版 host（无 live 字段）：不渲染提示条', async () => {
    stateQueue = [mkState({ live: { frozen: null, stale: false } })]
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    expect(screen.queryByText(/全局默认有过变更/)).toBeNull()
    cleanup()
    stateQueue = [mkState()] // 旧版 host：无 live 字段
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    expect(screen.queryByText(/全局默认有过变更/)).toBeNull()
    expect(applyCount()).toBe(0)
  })

  it('S6-4 设置页（globalMode）：「应用到已打开的会话」POST /apply-all，胶囊带对齐计数', async () => {
    stateQueue = [mkState()]
    postResponse = { ok: true, applied: { attempted: 3, aligned: 2, skipped: 1, partial: 0, failed: 0 } }
    render(React.createElement(GatePanel, { sessionId: undefined, globalMode: true }))
    await flush()
    const btn = screen.getByRole('button', { name: '应用到已打开的会话' }) as HTMLButtonElement
    expect(btn).toBeTruthy()
    fireEvent.click(btn)
    await flush()
    expect(applyAllCount()).toBe(1)
    expect(screen.getByText(/已应用到已打开的会话（生效 2 · 无需变更 1）/)).toBeTruthy()
  })

  it('S6-5 设置页保存成功文案 =「将应用于新会话（已打开的会话不受影响）」', async () => {
    stateQueue = [mkState()]
    render(React.createElement(GatePanel, { sessionId: undefined, globalMode: true }))
    await flush()
    fireEvent.click(rowCheckbox('send'))
    fireEvent.click(screen.getByRole('button', { name: '应用（1）' }))
    await flush()
    expect(postCount()).toBe(1)
   expect(postBodies[0]).toMatchObject({ scope: 'global', deniedTools: ['mcp__lark__send'] })
   expect(screen.getByText('✓ 已保存 · 将应用于新会话（已打开的会话不受影响）')).toBeTruthy()
 })
})

// ── 0.8.1（用户 2026-12-14 需求）：告警条按原因聚合 + 行内状态徽标 ──────────────
// 现网回放：面板把 mcp__lark__* 的同一句「本会话工具集中不存在或不可禁用」逐行刷了 28 行，
// 其中还混着已不再禁用的残留记录；用户要求同因合并、已生效项只看行内状态。
describe('0.8.1 告警条聚合与行内状态徽标', () => {
  const larks = Array.from({ length: 20 }, (_, i) => `mcp__lark__t${i}`)
  const failBar = (): HTMLElement => screen.getByText(/^⚠ 部分项目未能生效/).closest('[data-gate-failures]') as HTMLElement

  it('T40 同一原因 20 项合并成一行「mcp__lark__*（20 项）」；不同原因各占一行；可自愈的 temporary 排最前', async () => {
    const denied = [...larks, 'mcp__slow__x', 'mcp__slow__y', 'pwsh']
    stateQueue = [mkState({
      session: { deniedTools: denied, deniedSkills: [] },
      failures: [
        ...larks.map((name) => ({ name, kind: 'permanent' as const, reason: 'not present in this session tool set', fails: 1 })),
        { name: 'pwsh', kind: 'permanent', reason: 'restrict threw', fails: 3 },
        { name: 'mcp__slow__x', kind: 'temporary', reason: 'conn', fails: 1 },
        { name: 'mcp__slow__y', kind: 'temporary', reason: 'conn', fails: 2 },
      ],
    })]
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    expect(screen.getByText('⚠ 部分项目未能生效（23 项）')).toBeTruthy()
    expect(screen.getByText('mcp__lark__*（20 项）：本会话工具集中不存在或不可禁用')).toBeTruthy()
    // 同 kind 不同 reason → 各自一行（单项直列名字）
    expect(screen.getByText('pwsh：本会话工具集中不存在或不可禁用')).toBeTruthy()
    expect(screen.getByText('mcp__slow__x、mcp__slow__y：暂时失败，将自动重试')).toBeTruthy()
    const bar = failBar()
    expect(bar.getAttribute('data-gate-failures')).toBe('23')
    expect(bar.getAttribute('data-gate-failure-groups')).toBe('3')
    const rows = [...bar.querySelectorAll('div')].map((d) => d.textContent ?? '').filter((t) => t.includes('：'))
    expect(rows.length).toBe(3)
    expect(rows[0]).toContain('暂时失败，将自动重试')
    // 逐项名字不再单独成行（聚合后的行里只出现前缀）
    expect(screen.queryByText(/^mcp__lark__t0：/)).toBeNull()
  })

  it('T41 已不再禁用的残留失败记录不进告警条（幽灵项过滤：fails 记录有、禁用集没有）', async () => {
    stateQueue = [mkState({
      session: { deniedTools: ['mcp__lark__send'], deniedSkills: [] },
      failures: [
        { name: 'mcp__lark__send', kind: 'temporary', reason: 'conn', fails: 1 },
        { name: 'old_tool_a', kind: 'permanent', reason: 'not present', fails: 3 },
        { name: 'old_tool_b', kind: 'permanent', reason: 'not present', fails: 3 },
      ],
    })]
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    expect(screen.getByText('⚠ 部分项目未能生效（1 项）')).toBeTruthy()
    expect(screen.getByText('mcp__lark__send：暂时失败，将自动重试')).toBeTruthy()
    expect(screen.queryByText(/old_tool_a/)).toBeNull()
    expect(screen.queryByText(/old_tool_b/)).toBeNull()
    expect(failBar().getAttribute('data-gate-failures')).toBe('1')
  })

  it('T42 行内徽标：已应用且无失败 →「已禁用」；正常项无徽标；草稿新勾选 →「待应用」（已禁用项不变）', async () => {
    stateQueue = [mkState({ session: { deniedTools: ['mcp__lark__send'], deniedSkills: ['office'] } })]
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    expect(screen.getAllByText('已禁用').length).toBe(2) // send + office
    expect(screen.queryByText('待应用')).toBeNull()
    // 位置（用户拍板）：徽标夹在勾选框与名称之间——DOM 顺序 checkbox → badge → name
    const sendRow = rowCheckbox('send').closest('label') as HTMLElement
    const badge = within(sendRow).getByText('已禁用')
    expect(badge.compareDocumentPosition(screen.getByText('send')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(rowCheckbox('send').compareDocumentPosition(badge) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // 徽标不收缩不换行；名称列负责截断
    expect((badge as HTMLElement).style.whiteSpace).toBe('nowrap')
    expect((badge as HTMLElement).style.flexShrink).toBe('0')
    expect((screen.getByText('send') as HTMLElement).style.textOverflow).toBe('ellipsis')
    const readRow = rowCheckbox('read').closest('label') as HTMLElement
    expect((readRow.textContent ?? '')).not.toMatch(/已禁用|待应用/)
    // 草稿：取消勾选 read（未应用）→ read「待应用」；send/office 仍是「已禁用」
    fireEvent.click(rowCheckbox('read'))
    expect(screen.getByText('待应用')).toBeTruthy()
    expect(screen.getAllByText('已禁用').length).toBe(2)
    // 已生效项绝不进告警条（本场景无 failures → 无告警条）
    expect(screen.queryByText(/^⚠ 部分项目未能生效/)).toBeNull()
  })

  it('T43 失败项行内徽标：permanent →「未能禁用」、temporary →「重试中」，且不显示「已禁用」', async () => {
    stateQueue = [mkState({
      session: { deniedTools: ['pwsh', 'mcp__lark__read'], deniedSkills: [] },
      failures: [
        { name: 'pwsh', kind: 'permanent', reason: 'not present', fails: 1 },
        { name: 'mcp__lark__read', kind: 'temporary', reason: 'conn', fails: 1 },
      ],
    })]
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    expect(screen.getByText('未能禁用')).toBeTruthy()
    expect(screen.getByText('重试中')).toBeTruthy()
    expect(screen.queryByText('已禁用')).toBeNull()
    expect(screen.queryByText('待应用')).toBeNull()
  })

  it('T44 设置页（globalMode）：全局默认已禁用项的徽标文案为「默认禁用」', async () => {
    stateQueue = [mkState({ global: { deniedTools: ['mcp__lark__send'], deniedSkills: [] } })]
    render(React.createElement(GatePanel, { sessionId: undefined, globalMode: true }))
    await flush()
    expect(screen.getByText('默认禁用')).toBeTruthy()
    expect(screen.queryByText('已禁用')).toBeNull()
  })

  // 0.8.3（现网「专利」会话）：全局默认禁用 23 个 lark，但该会话当前工具集里没有它们。host 把这些项按
  // absent-ok 记账（不入 failures）并以「已禁用（当前工具集中不可见）」补回 /state.tools → 面板徽标必须是「已禁用」而非「未能禁用」。
  it('T45（0.8.3）不在会话工具集的已禁用项：徽标「已禁用」×23、勾选态=禁用、无告警条、无「未能禁用/重试中」', async () => {
    const larks = Array.from({ length: 23 }, (_, i) => `mcp__lark__t${i}`)
    const hiddenRows = larks.map((name) => ({ name, kind: 'mcp' as const, server: 'lark', tool: name.slice('mcp__lark__'.length), description: '已禁用（当前工具集中不可见）' }))
    stateQueue = [mkState({
      tools: hiddenRows,
      global: { deniedTools: larks, deniedSkills: [] },
      session: null,
      applied: { absentOk: 23 } as State['applied'],
      failures: [],
    })]
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    expect(screen.getAllByText('已禁用').length).toBe(23)
    expect(screen.queryByText(/^⚠ 部分项目未能生效/)).toBeNull()
    expect(screen.queryByText('未能禁用')).toBeNull()
    expect(screen.queryByText('重试中')).toBeNull()
    expect(screen.queryByText('待应用')).toBeNull()
    for (const name of larks) expect(rowCheckbox(name.slice('mcp__lark__'.length)).checked).toBe(false)
  })
})
