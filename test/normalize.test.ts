import { describe, it, expect } from 'vitest'
import { MCP_RE, validSid, normalizeSet, normalizeSessions } from '../src/index.ts'

describe('validSid（0.5.5 形态校验 + 保留键黑名单）', () => {
  it('裸 uuid 通过', () => {
    expect(validSid('a1b2c3d4-e5f6-7890-abcd-ef0123456789')).toBe(true)
  })
  it('registry 键形态 session-<uuid> 通过', () => {
    expect(validSid('session-a1b2c3d4-e5f6-7890-abcd-ef0123456789')).toBe(true)
  })
  it('超过 64 字符拒绝', () => {
    expect(validSid('a'.repeat(65))).toBe(false)
    expect(validSid('a'.repeat(64))).toBe(true)
  })
  it('非法首字符 / 空格 / 空 / 非 [A-Za-z0-9._-] 拒绝', () => {
    expect(validSid('-abc')).toBe(false)
    expect(validSid('a b')).toBe(false)
    expect(validSid('')).toBe(false)
    expect(validSid('a/b')).toBe(false)
    expect(validSid('中文')).toBe(false)
  })
  it('原型保留键拒绝（Object.prototype 毒化防线）', () => {
    for (const k of ['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']) {
      expect(validSid(k), k).toBe(false)
    }
  })
})

describe('normalizeSet（0.5.1 上限 + 0.5.5 H5 trim）', () => {
  it('非数组返回空', () => {
    expect(normalizeSet(null)).toEqual([])
    expect(normalizeSet('x')).toEqual([])
    expect(normalizeSet({ a: 1 })).toEqual([])
  })
  it('剥非字符串、trim 空白、去空、去重、排序', () => {
    expect(normalizeSet([' b', 'a', 'a ', 1, null, '', '  '])).toEqual(['a', 'b'])
  })
  it('大小写不折叠（工具名大小写敏感）', () => {
    expect(normalizeSet(['Grep', 'grep'])).toEqual(['Grep', 'grep'])
  })
  it('单项超 256 字符剥除（含边界）；总量截到 1000（0.5.1 上限）', () => {
    expect(normalizeSet(['x'.repeat(257)])).toEqual([])
    expect(normalizeSet(['x'.repeat(256)])).toEqual(['x'.repeat(256)])
    const many = Array.from({ length: 1200 }, (_, i) => `t${String(i).padStart(4, '0')}`)
    const out = normalizeSet(many)
    expect(out.length).toBe(1000)
    expect(out[0]).toBe('t0000')
  })
})

describe('normalizeSessions（0.5.2 W5 / 0.5.5 H2）', () => {
  it('registry 键剥 session- 前缀（含双前缀）', () => {
    const out = normalizeSessions({
      'session-abc': { deniedTools: ['grep'] },
      'session-session-def': { deniedTools: ['read'] },
    } as never)
    expect(Object.keys(out).sort()).toEqual(['abc', 'def'])
  })
  it('全空条目不建幽灵键（W5）', () => {
    const out = normalizeSessions({ 'session-abc': { deniedTools: [], deniedSkills: [] } } as never)
    expect(Object.keys(out)).toEqual([])
  })
  it('畸形条目剥为空不抛错；保留键跳过（H2）', () => {
    const out = normalizeSessions({
      'session-a': null,
      'session-b': [1, 2],
      __proto__: { deniedTools: ['grep'] },
      constructor: { deniedTools: ['grep'] },
    } as never)
    expect(out.__proto__).toBeUndefined()
    expect(Object.keys(out).sort()).toEqual([])
    // 原型对象自身无键
    expect(Object.getPrototypeOf(out)).toBeNull()
  })
  it('字段清洗 + 排序', () => {
    const out = normalizeSessions({
      'session-x': { deniedTools: ['grep', 'read '], releasedTools: ['grep'], releasedSkills: ['skill-a'] },
    } as never)
    expect(out['x']).toEqual({
      deniedTools: ['grep', 'read'],
      deniedSkills: [],
      releasedTools: ['grep'],
      releasedSkills: ['skill-a'],
    })
  })
  it('null/undefined 整体安全', () => {
    expect(normalizeSessions(undefined as never)).toEqual({})
  })
})

describe('MCP_RE（贪心，0.5.1 放宽）', () => {
  it('标准三段命中', () => {
    const m = 'mcp__lark__im_send'.match(MCP_RE)!
    expect(m[1]).toBe('lark')
    expect(m[2]).toBe('im_send')
  })
  it('含点的 server 名命中', () => {
    const m = 'mcp__my.server__tool'.match(MCP_RE)!
    expect(m[1]).toBe('my.server')
  })
  it('非 mcp__ 前缀不命中（内置工具）', () => {
    expect(MCP_RE.test('grep')).toBe(false)
    expect(MCP_RE.test('mcp_lark_x')).toBe(false)
  })
})
