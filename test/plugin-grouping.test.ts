// @vitest-environment jsdom
// 0.8.0 插件分组台架：host 的 defineTool 字面量扫描 + 面板「插件」组渲染（置顶/唯一归属/整组勾选/搜索/旧宿主降级）
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scanDefineToolNames } from '../src/index.ts'
import { GatePanel, draftStorageKey, type State } from '../src/client/index.ts'

// ── scanDefineToolNames（host 纯函数）────────────────────────────────
describe('scanDefineToolNames（0.8.0 工具归属扫描）', () => {
  const makePkg = (files: Record<string, string>): string => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-scan-'))
    for (const [rel, content] of Object.entries(files)) {
      const full = join(dir, rel)
      mkdirSync(join(full, '..'), { recursive: true })
      writeFileSync(full, content)
    }
    return dir
  }

  it('命中 defineTool / registerTool 调用窗口内的 name 字面量（多工具、多文件）', () => {
    const dir = makePkg({
      'lib/tools.js': [
        'defineTool({',
        '  name: "ssh_connect",',
        '  description: "open ssh",',
        '})',
        'defineTool({ name: "sftp_read", description: "x" })',
        "registerTool({ name: 'db_query', description: 'y' })",
        'const notATool = { name: "just_an_object" }',
      ].join('\n'),
      'lib/nested/more.js': 'defineTool({\n  name: "tunnel_list",\n})',
    })
    try {
      const names = scanDefineToolNames(dir)
      expect(names.sort()).toEqual(['db_query', 'sftp_read', 'ssh_connect', 'tunnel_list'])
    } finally { try { rmSync(dir, { recursive: true }) } catch { /* already gone */ } }
  })

  it('跳过 node_modules 子目录与点前缀目录；窗口外的 name 不误收', () => {
    const dir = makePkg({
      'lib/index.js': 'defineTool({\n  name: "real_tool",\n  description: "ok",\n})',
      // defineTool 调用后 400 字符内没有 name → 不收；后面的无关对象 name 也不收
      'lib/far.js': 'defineTool({\n  description: "no name in window"\n})\n' + 'x'.repeat(500) + '\nconst o = { name: "far_object" }',
      'node_modules/dep/index.js': 'defineTool({ name: "dep_tool" })',
      '.hidden/hidden.js': 'defineTool({ name: "hidden_tool" })',
    })
    try {
      const names = scanDefineToolNames(dir)
      expect(names).toContain('real_tool')
      expect(names).not.toContain('far_object')
      expect(names).not.toContain('dep_tool')
      expect(names).not.toContain('hidden_tool')
    } finally { try { rmSync(dir, { recursive: true }) } catch { /* already gone */ } }
  })
})

// ── 面板「插件」组渲染 ───────────────────────────────────────────────
const FLEET_T1 = { name: 'ssh_connect', kind: 'builtin' as const, server: '', tool: 'ssh_connect', description: 'SSH 连接', owner: 'dsh-ssh-fleet' }
const FLEET_T2 = { name: 'sftp_read', kind: 'builtin' as const, server: '', tool: 'sftp_read', description: 'SFTP 读取', owner: 'dsh-ssh-fleet' }
const BUILTIN = { name: 'pwsh', kind: 'builtin' as const, server: '', tool: 'pwsh', description: 'PowerShell' }
const MCP_T = { name: 'mcp__lark__send', kind: 'mcp' as const, server: 'lark', tool: 'send', description: '发送' }
const FLEET_SKILL = { name: 'fleet-ops', description: 'Fleet 高级工具族', provider: 'dsh-ssh-fleet', source: 'custom' }
const PLAIN_SKILL = { name: 'office', description: 'Office tasks', provider: 'dsh-office', source: 'bundled' }

function mkState(over: Partial<State> = {}): State {
  return {
    sessionId: 'session-abc123',
    tools: [MCP_T, BUILTIN, FLEET_T1, FLEET_T2],
    skills: [PLAIN_SKILL, FLEET_SKILL],
    mcpServers: ['lark'],
    global: { deniedTools: [], deniedSkills: [] },
    session: null,
    applied: null,
    agentLive: true,
    installedPlugins: ['dsh-ssh-fleet'],
    ...over,
  } as State
}

let stateQueue: State[]
const okJson = (data: any) => ({ ok: true, status: 200, json: async () => data }) as Response
const postBodies: any[] = []
const fetchMock = vi.fn(async (url: any, init?: any): Promise<Response> => {
  const u = String(url).split('?')[0]
  if (u.endsWith('/state')) {
    const next = stateQueue.length > 1 ? stateQueue.shift()! : stateQueue[0]
    return okJson(next)
  }
  if (init?.method === 'POST') { postBodies.push(JSON.parse(init.body)); return okJson({ ok: true }) }
  throw new Error(`unexpected fetch ${u}`)
})

const flush = async (): Promise<void> => { await act(async () => { await Promise.resolve() }) }
const rowCheckbox = (label: string): HTMLInputElement => {
  const el = screen.getByText(label).closest('label')
  if (!el) throw new Error(`no row for ${label}`)
  return el.querySelector('input[type=checkbox]') as HTMLInputElement
}
const rowIsStruck = (label: string): boolean => {
  const span = screen.getByText(label) as HTMLElement
  return (span.style.textDecoration || '').includes('line-through')
}

beforeEach(() => {
  vi.useFakeTimers()
  stateQueue = [mkState()]
  postBodies.length = 0
  window.sessionStorage.clear()
  window.localStorage.clear()
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('0.8.0 面板插件分组', () => {
  it('G1 插件组置顶：包名小节、工具/Skill 区标签；插件工具不在内置组、插件 skill 不在 Skill 组（唯一归属）', async () => {
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    expect(screen.getByText('插件（3/3 可用）')).toBeTruthy()
    expect(screen.getByText('dsh-ssh-fleet（3/3 可用）')).toBeTruthy()
    expect(screen.getByText('工具')).toBeTruthy()
    // 插件工具与 skill 的行都在
    expect(screen.getByText('ssh_connect')).toBeTruthy()
    expect(screen.getByText('sftp_read')).toBeTruthy()
    expect(screen.getByText('fleet-ops')).toBeTruthy()
    // 唯一归属：内置组不含 ssh_connect（getByText 唯一性即证明——若内置组也渲染会重复报错）
    expect(screen.getByText('pwsh')).toBeTruthy()
    expect(screen.getByText('office')).toBeTruthy()
    // 状态行带插件段；Skill/内置计数用常规口径（非 globalMode 非 draft → 「下条消息生效」前缀）
    // 0.8.1：状态行每段显式写「可用 X/Y」（口径未变，只是不再让「0/23」被读成「已生效 0 个」）
    expect(screen.getByText(/下条消息生效：MCP 可用 1\/1（本会话） · 插件 可用 3\/3 · 内置 可用 1\/1（本会话） · Skill 可用 1\/1（本会话）/)).toBeTruthy()
  })

  it('G2 旧宿主（无 installedPlugins）：无插件组，全部按 0.7.x 常规组渲染', async () => {
    stateQueue = [mkState({ installedPlugins: undefined })]
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    expect(screen.queryByText(/^插件（/)).toBeNull()
    expect(screen.queryByText('工具')).toBeNull()
    // owner/provider 有值但 installedPlugins 缺失 → 仍按常规组（内置组 = pwsh + 两 fleet 工具 = 3 项）
    expect(screen.getByText('内置工具（3/3 可用）')).toBeTruthy()
    expect(screen.getByText('Skill（2/2 可用）')).toBeTruthy()
    expect(screen.getByText(/下条消息生效：MCP 可用 1\/1（本会话） · 内置 可用 3\/3（本会话） · Skill 可用 2\/2（本会话）/)).toBeTruthy()
  })

  it('G3 插件包整组勾选：取消 → 该包工具与 skill 同步禁用（划线 + 草稿含全部名字）', async () => {
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    fireEvent.click(rowCheckbox('dsh-ssh-fleet（3/3 可用）'))
    expect(rowIsStruck('ssh_connect')).toBe(true)
    expect(rowIsStruck('sftp_read')).toBe(true)
    expect(rowIsStruck('fleet-ops')).toBe(true)
    expect(rowIsStruck('pwsh')).toBe(false)
    expect(rowIsStruck('office')).toBe(false)
    expect(screen.getByText('dsh-ssh-fleet（0/3 可用） ⚠ 全部禁用')).toBeTruthy()
    expect(screen.getByRole('button', { name: '应用（3）' })).toBeTruthy()
    // draft：3 个名字（2 工具 + 1 skill）都在（key 用导出的 draftStorageKey，勿硬编码）
    const key = draftStorageKey('session-abc123', false)
    const raw = window.sessionStorage.getItem(key)
    expect(raw).toBeTruthy()
    const draft = JSON.parse(raw!)
    expect(draft.t.sort()).toEqual(['sftp_read', 'ssh_connect'])
    expect(draft.s).toEqual(['fleet-ops'])
    expect(postBodies.length).toBe(0)
  })

  it('G4 Skill 组整组勾选不含插件 skill（setAllSkills plain 口径）', async () => {
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    fireEvent.click(rowCheckbox('Skill（1/1 可用）'))
    expect(rowIsStruck('office')).toBe(true)
    expect(rowIsStruck('fleet-ops')).toBe(false)
    expect(screen.getByRole('button', { name: '应用（1）' })).toBeTruthy()
  })

  it('G5 搜索：插件包内无匹配行 → 该小节隐藏；有匹配 → 显示', async () => {
    render(React.createElement(GatePanel, { sessionId: 'session-abc123' }))
    await flush()
    const input = screen.getByPlaceholderText('搜索工具 / 技能…') as HTMLInputElement
    await act(async () => { fireEvent.change(input, { target: { value: 'sftp' } }) })
    expect(screen.getByText('dsh-ssh-fleet（3/3 可用）')).toBeTruthy()
    expect(screen.getByText('sftp_read')).toBeTruthy()
    expect(screen.queryByText('ssh_connect')).toBeNull()
    expect(screen.queryByText('fleet-ops')).toBeNull()
    await act(async () => { fireEvent.change(input, { target: { value: 'zzz_no_match' } }) })
    expect(screen.getByText('无匹配结果')).toBeTruthy()
    expect(screen.queryByText(/dsh-ssh-fleet（/)).toBeNull()
  })
})
