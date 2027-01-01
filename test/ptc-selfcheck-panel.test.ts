// @vitest-environment jsdom
/**
 * 0.9.0 生效自检的面板呈现 —— 「禁用没真正生效」必须显式可见，
 * 绝不能把没生效的显示成「已禁用」（面板告警条 + 行内徽标 + 状态行计数）。
 * 配套：test/ptc-session.test.ts（host 侧读回宿主实际状态）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { render, screen, cleanup, act } from '@testing-library/react'
import { GatePanel, type State } from '../src/client/index.ts'

const TOOL_A = { name: 'mcp__lark__send', kind: 'mcp' as const, server: 'lark', tool: 'send' }
const BUILTIN = { name: 'pwsh', kind: 'builtin' as const, server: '', tool: 'pwsh' }

function mkState(over: Partial<State> = {}): State {
  return {
    sessionId: 'session-abc123',
    tools: [TOOL_A, BUILTIN],
    skills: [],
    mcpServers: ['lark'],
    global: { deniedTools: [], deniedSkills: [] },
    session: { deniedTools: ['pwsh'], deniedSkills: [] },
    applied: { deniedTools: 1 },
    agentLive: true,
    ...over,
  } as State
}

let stateQueue: State[]
const okJson = (data: any) => ({ ok: true, status: 200, json: async () => data }) as Response
const fetchMock = vi.fn(async (url: any): Promise<Response> => {
  const u = String(url).split('?')[0]
  if (u.endsWith('/state')) {
    const next = stateQueue.length > 1 ? stateQueue.shift()! : stateQueue[0]
    return okJson(next)
  }
  return okJson({ ok: true })
})
const flush = async (): Promise<void> => { await act(async () => { await Promise.resolve() }) }

beforeEach(() => {
  vi.useFakeTimers()
  stateQueue = [mkState()]
  window.sessionStorage.clear()
  window.localStorage.clear()
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockClear()
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('0.9.0 生效自检的可见性', () => {
  it('C1 自检未通过：出现告警条（点名仍可见的工具）+ 行内徽标「未生效」+ 状态行计数', async () => {
    stateQueue = [mkState({ enforceCheck: { checked: 2, stillVisible: ['pwsh'] } })]
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    // 告警条：data-gate-selfcheck 锚点 + 明说「仍然可见，禁用没有真正生效」
    const bar = document.querySelector('[data-gate-selfcheck]')
    expect(bar).toBeTruthy()
    expect(bar!.textContent).toContain('生效自检未通过')
    expect(bar!.textContent).toContain('pwsh')
    expect(bar!.textContent).toContain('仍然可见')
    // 行内徽标：不能是「已禁用」，必须是「未生效」
    const row = screen.getByText('pwsh').closest('label') as HTMLElement
    expect(row.textContent).toContain('未生效')
    expect(row.textContent).not.toContain('已禁用')
    // 状态行计数
    expect(screen.getByText(/自检未生效 1/)).toBeTruthy()
  })

  it('C2 自检通过（stillVisible 为空）：不出现告警条，徽标照旧是「已禁用」', async () => {
    stateQueue = [mkState({ enforceCheck: { checked: 2, stillVisible: [] } })]
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    expect(document.querySelector('[data-gate-selfcheck]')).toBeNull()
    const row = screen.getByText('pwsh').closest('label') as HTMLElement
    expect(row.textContent).toContain('已禁用')
    expect(screen.queryByText(/自检未生效/)).toBeNull()
  })

  it('C3 工具清单不完整（宿主拿不到作用域级已知名集）→ 面板明确提示，不让用户以为清单就是全部', async () => {
    stateQueue = [mkState({ toolListComplete: false })]
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    const notice = document.querySelector('[data-gate-incomplete]')
    expect(notice).toBeTruthy()
    expect(notice!.textContent).toContain('工具清单可能不完整')
  })

  it('C4 清单完整时不出现不完整提示（普通 native 会话零回归）', async () => {
    stateQueue = [mkState({ toolListComplete: true })]
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    expect(document.querySelector('[data-gate-incomplete]')).toBeNull()
  })

  it('C5 探测失败（unverified）：告警条 + 行内徽标「无法核对」+ 状态行「自检未核实 1」；不得显示为「已禁用」', async () => {
    stateQueue = [mkState({ enforceCheck: { checked: 0, stillVisible: [], unverified: ['pwsh'] } })]
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    // 告警条：独立锚点 + 明说「无法核对」（既不是已生效，也不是未生效）
    const bar = document.querySelector('[data-gate-unverified]')
    expect(bar).toBeTruthy()
    expect(bar!.textContent).toContain('无法核对')
    expect(bar!.textContent).toContain('pwsh')
    // 行内徽标：不能是「已禁用」，必须是「无法核对」
    const row = screen.getByText('pwsh').closest('label') as HTMLElement
    expect(row.textContent).toContain('无法核对')
    expect(row.textContent).not.toContain('已禁用')
    // 状态行计数（与「自检未生效」分开说）
    expect(screen.getByText(/自检未核实 1/)).toBeTruthy()
    expect(screen.queryByText(/自检未生效/)).toBeNull()
  })

  it('C6 未核实/未生效名单只对**已应用**集显示（草稿期或已放行的项不进告警条）', async () => {
    stateQueue = [mkState({
      session: { deniedTools: [], deniedSkills: [] },
      enforceCheck: { checked: 1, stillVisible: ['gone'], unverified: ['pwsh'] },
    })]
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    // 'pwsh'/'gone' 都不在已应用禁用集里 → 不进告警条，也不进状态行
    expect(document.querySelector('[data-gate-unverified]')).toBeNull()
    expect(document.querySelector('[data-gate-selfcheck]')).toBeNull()
    expect(screen.queryByText(/自检未核实/)).toBeNull()
    expect(screen.queryByText(/自检未生效/)).toBeNull()
    const row = screen.getByText('pwsh').closest('label') as HTMLElement
    expect(row.textContent).not.toContain('无法核对')
  })
})
