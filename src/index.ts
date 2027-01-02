/**
 * dsh-skillmcp-gate — host 侧（0.6.9）。
 * 按会话管控 skill / MCP 工具暴露集：
 *  - 工具：agent.ctx.tools.restrict({deny})（官方 scoped seam，下一条消息生效）；
 *    枚举源 = agent 作用域视图 tools.getAll(agent)（0.8.1 起；旧宿主回退 tools.schemas；含 preset 层内置工具）
 *  - 技能：SkillProvider 官方 seam——禁用全部在**会话层** shadow provider 产出
 *   （invocation.modelInvocable=false → 模型目录 + skill 工具加载双拒绝；0.6.3 定案）；
 *    旧宿主无 registerProvider 时退回 snapshot patch
 *  - MCP 资源入口（0.6.9）：server 工具全部禁用时，会话层同名 systemPrompt 节遮蔽
 *    宿主的「## MCP resource servers」名单 + tools.guard 拦截三个资源工具
 *  - 持久化：storageDomain 官方域 skillmcp_gate（缺 storage 栈回退 JSON 文件；原子写）
 *  - 重放：agents.get/list 包装懒执行 + 2s sweep（partial 永不短路、30s 退避）
 *  - 禁用判定（0.8.3）：工具不在会话当前可见集 = 禁用目的已达成（absent-ok），不入失败；
 *    记进 applied.absent，重现时下一轮 sweep 立刻 enforce
 *  - API 信任门（0.5.5）：Origin/Referer 同源校验 + 拒绝跨站 sec-fetch-site +
 *    写请求强制 application/json
 *  - 宿主准入（0.8.2，市场安全披露处置）：API 路由先过宿主 connection 服务的连接准入
 *    （0.2.x requestRejection / 0.3.0 已准入 Peer 或 admit()），未准入一律拒绝；
 *    信任门保留为第二层
 *
 * ── 命名三分法（不可改契约，改动前必读）────────────────────────
 *  - 包名 dsh-skillmcp-gate：可改（需同步 package.json/host name/client PKG/tsdown PLUGIN_ID/cordis.patch.yml 五处）
 *  - 短名 skillmcp-gate：永久内部标识，永不随包名改——API 路由、store/trace 文件名、
 *    localStorage key（client）、cordis.patch.yml 的 id
 *  - slot key（client `${PKG}:panel`）：随包名改 = BREAKING（会话持久化旧 tab 失效）
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync, statSync, appendFileSync, unlinkSync, statSync as stat, realpathSync } from 'node:fs'
import { join, dirname, extname } from 'node:path'
import { homedir } from 'node:os'
import { absentReappeared, bucketDeniedTools, bucketDeniedToolsPtc, compareEnforcement, computeEffective, computeFullyDisabled, filterMaskedSection, isBackingOff, isPtcProgramRoot, listVisibleTools, PTC_PROGRAM_ENTRY, projectToolView, readScopeKnownNames, resolveScopeTools, sameDenial } from './derive.js'

type ToolSchema = { name: string; description?: string }
type ScopedTools = ToolsService & { restrict(opts: { allow?: string[]; deny?: string[] }): (() => void) | void }
type ScopedSkills = SkillsService & { register(skill: unknown): (() => void) | void }
type Agent = { ctx: { tools: ScopedTools; skills: ScopedSkills } & Context; scope?: unknown }
type AgentsService = {
  get(id: string): Agent | undefined
  list(): Agent[]
}
type SkillsService = {
  register(skill: unknown): (() => void) | void
  snapshot(options?: { cwd?: string; scope?: unknown }): Promise<{ skills: Array<{ name: string; description?: string }>; complete: boolean }>
}
/** 0.6.9：宿主 tools.view(scope) 的只读投影（dsh-tools 0.2.2-rc.5 公开方法）。
 *  knownNames = 该作用域已注册的工具（**含被 restrict 隐藏的**）；visible = 当前可见 */
type ToolView = { visible: Map<string, unknown>; knownNames: Set<string> }
/** 0.8.1（DSH 0.3.0-rc.1 适配）：dsh-tools 的 getAll(scope?) 返回的根注册表条目投影（只取本插件用到的字段） */
type ToolEntryLike = { name: string; description?: string }
type ToolsService = {
  /** dsh-tools <0.3（0.2.3-alpha.2 起已移除）：schemas(scope?)。仅旧宿主路径使用 */
  schemas?(scope?: unknown): ToolSchema[]
  /** dsh-tools >=0.3：getAll(scope?) = 该作用域当前可见的根注册表条目（经 shadowing 与 restrict 之后） */
  getAll?(scope?: unknown): ToolEntryLike[]
  /**
   * dsh-tools >=0.4：**绕过根注册表**解析一个名字在该作用域的注册（restrict 之后不可见）。
   * PTC 会话里 getAll 只有程序入口 run_code，真实工具只能靠它逐名探测。
   */
  getRegistration?(name: string, scope?: unknown): ToolEntryLike | undefined
  view?(scope?: unknown): ToolView
  /** 执行前拒绝：返回 string / {reason} 即拒，undefined = 放行 */
  guard?(guard: (exec: { name: string; arguments?: any; agent?: unknown }) => string | { reason: string; info?: unknown } | undefined): (() => void) | void
}
type SystemPromptService = {
  getSectionOrder(name: string): number
  section(section: { name: string; order: number; interpolate?: boolean; text: string | ((context: any) => string) }): (() => void) | void
}
type WebServerService = {
  register(route: { kind: 'prefix' | 'exact'; path: string; handler: (req: any, res: any, peer?: unknown) => Promise<void> | void }): () => void
}

type WorkingDirectoryService = {
  get(session?: unknown): string | null | undefined
}
type AppContext = Context & {
  tools: ToolsService
  skills: SkillsService
  agents: AgentsService
  webServer: WebServerService
  workingDirectory?: WorkingDirectoryService
}

type DenialSet = {
  deniedTools: string[]
  deniedSkills: string[]
  /** V2-1：显式解除名单（继承+覆写语义：解除全局默认、只在本会话放行） */
  releasedTools?: string[]
  releasedSkills?: string[]
}
type Store = { global: DenialSet; sessions: Record<string, DenialSet> }

const SHORT = 'skillmcp-gate' // 永久内部标识（见文件头命名三分法），禁止改为包名
const API_PREFIX = '/skillmcp-gate/api'
/** 贪心版：取最后一个 __ 作 server/tool 分隔；兼容含点/非 ASCII 的 server 名（0.5.1 放宽） */
export const MCP_RE = /^mcp__(.+)__(.+)$/
/** 0.6.9：宿主 dsh-mcp-resources 注册的三个资源工具（不带 mcp__ 前缀 → 不受工具禁用影响，须单独管控） */
const MCP_RESOURCE_TOOLS = new Set(['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'])
/** 0.6.9：宿主注入系统提示的节名（## MCP resource servers；名单 = 已注册资源 server，不看工具是否被禁） */
const MCP_SECTION_NAME = 'mcp-resource-servers'
/** 0.6.9：宿主 dsh-mcp-client 给每个 server 单独注册的 instructions 节名前缀（`mcp:<server>`，
 *  正文 `### MCP server: <name>` + server 自述）。只遮名单节不遮它 = 模型仍能读到该 server 的说明。 */
const MCP_SERVER_SECTION_PREFIX = 'mcp:'
/** 0.6.9：资源入口遮蔽注册失败后的重试退避 */
const MASK_RETRY_MS = 30000
/** 0.6.9：/set 等待域落盘的上限——域写卡住不能拖死 API（客户端 fetch 超时 10s，留一半余量） */
const PERSIST_WAIT_MS = 5000
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---/
/** normalizeSet 上限：防超长列表原样落盘并传宿主（0.5.1） */
const DENY_MAX_ITEMS = 1000
const DENY_MAX_NAME_LEN = 256
/** sessionId 形态校验 + Object.prototype 保留键黑名单（0.5.5 修复原型键毒化 store） */
const SID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const SID_MAX_LEN = 64
const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString'])
const isReservedKey = (key: string): boolean => PROTO_KEYS.has(key)
export const validSid = (sid: string): boolean => sid.length <= SID_MAX_LEN && SID_RE.test(sid) && !isReservedKey(sid)
/** trace.log 轮转阈值 */
const TRACE_MAX_BYTES = 512 * 1024
/** old.log 保留上限：超过即删除（最多保留 2 代 ≈ 1MB，0.5.5 修复 old.log 无界增长） */
const TRACE_OLD_MAX_BYTES = TRACE_MAX_BYTES * 2

export const name = 'dsh-skillmcp-gate'
// workingDirectory 不强制声明（0.5.1：可选服务缺失时避免 cordis park 整个插件；
// 代码本就按可选用 ?. 防御），运行时经 ctx 取
export const inject = ['tools', 'skills', 'agents', 'webServer']

export interface Config {
  storeFile: string
}

export const Config = z.object({
  storeFile: z.string().default(''),
})

// ── 存储层（0.5.1：原子写 tmp+rename；读取分级 ENOENT/损坏）────────

export function normalizeSet(list: unknown): string[] {
  if (!Array.isArray(list)) return []
  // 0.5.5 修复 H5：trim 空白变体（大小写不折叠——工具名大小写敏感，折叠会错禁；
  // 变体防「禁不掉」由 /set 入口的同源白名单过滤完成）
  const cleaned = [...new Set((list as unknown[])
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim())
    .filter((v) => v.length > 0 && v.length <= DENY_MAX_NAME_LEN))].sort()
  return cleaned.slice(0, DENY_MAX_ITEMS)
}

export function normalizeSessions(raw: Record<string, DenialSet>): Record<string, DenialSet> {
  // 键统一为裸 uuid（循环剥前缀防 session-session- 双前缀残留），元素过 normalizeSet 清洗
  // 0.5.5 修复 H2：out 用 null 原型对象——`out['constructor']` 不再命中 Object.prototype；
  // 保留键直接跳过；条目值非对象/数组形态畸形时剥为空而不是抛错（旧毒化 store 自愈，
  // 不再整库判 corrupted 隔离）
  const out: Record<string, DenialSet> = Object.create(null)
  for (const [k, v] of Object.entries(raw ?? {})) {
    let key = String(k)
    while (key.startsWith('session-')) key = key.slice('session-'.length)
    if (!key || isReservedKey(key)) continue
    const rec = (v && typeof v === 'object' && !Array.isArray(v) ? v : null) as Partial<DenialSet> | null
    // 0.5.2 修复 W5：空/非法条目不建幽灵键（sessionsIndex 不再显示 0/0 残留）
    const tools = normalizeSet(rec?.deniedTools)
    const skills = normalizeSet(rec?.deniedSkills)
    const relTools = normalizeSet(rec?.releasedTools)
    const relSkills = normalizeSet(rec?.releasedSkills)
    if (tools.length === 0 && skills.length === 0 && relTools.length === 0 && relSkills.length === 0) continue
    const cur = Object.prototype.hasOwnProperty.call(out, key) ? out[key] : { deniedTools: [], deniedSkills: [], releasedTools: [], releasedSkills: [] }
    out[key] = {
      deniedTools: [...new Set([...cur.deniedTools, ...tools])].sort(),
      deniedSkills: [...new Set([...cur.deniedSkills, ...skills])].sort(),
      releasedTools: [...new Set([...(cur.releasedTools ?? []), ...relTools])].sort(),
      releasedSkills: [...new Set([...(cur.releasedSkills ?? []), ...relSkills])].sort(),
    }
  }
  return out
}

function normalizeStore(raw: Partial<Store>): Store {
  return {
    global: {
      deniedTools: normalizeSet(raw.global?.deniedTools),
      deniedSkills: normalizeSet(raw.global?.deniedSkills),
      releasedTools: normalizeSet(raw.global?.releasedTools),
      releasedSkills: normalizeSet(raw.global?.releasedSkills),
    },
    sessions: normalizeSessions(raw.sessions ?? {}),
  }
}

/** 原地过滤：只保留 known 集合中的名字（0.5.5 /set 入口同源白名单共用） */
function patchFilter(list: string[], known: Set<string>): void {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (!known.has(list[i])) list.splice(i, 1)
  }
}

const EMPTY_STORE: Store = { global: { deniedTools: [], deniedSkills: [], releasedTools: [], releasedSkills: [] }, sessions: Object.create(null) }

/**
 * V2-3b：存储后端抽象。
 *  - domain 后端：官方 storageDomain（dsh-storage-domain，base bundle 默认启用 → 零 profile 改动）
 *    → 获得 fsync 级原子写 + 单写链串行化 + schema 校验 + domain/changed 事件。
 *  - file 后端：旧 JSON 文件（~/.dsh/storages/skillmcp-gate.json）——域不可用/打开失败时的回退，
 *    同时保留旧文件供降级读取（域迁移完成后旧文件被 rename 为 .migrated-<stamp>，不删除）。
 */
/** 0.6.9：persist 结果——ok=已落盘；failed=写失败（内存态已生效，重启后丢失）；
 *  timeout=等待落盘超过 PERSIST_WAIT_MS（写任务仍在队列里，通常会稍后完成）；skipped=store 被隔离，本进程不持久化 */
type PersistOutcome = 'ok' | 'failed' | 'timeout' | 'skipped'

type StoreBackend = {
  readonly kind: 'domain' | 'file'
  /** 读当前全局集合 */
  readGlobal: () => DenialSet
  /** 读某会话集合（不存在→空集） */
  readSession: (sessionId: string) => DenialSet | undefined
  /** 写全局集合 */
  writeGlobal: (next: DenialSet) => Promise<void>
  /** 写会话集合（undefined = 删除该键） */
  writeSession: (sessionId: string, next: DenialSet | undefined) => Promise<void>
  /** 列出全部会话键 */
  listSessions: () => Array<[string, DenialSet]>
  /** 是否可持久化（false = 本进程只读） */
  readonly persistent: boolean
  /** 关闭（域需要） */
  close?: () => Promise<void>
}

/**
 * 读 store。返回 corrupted=true 表示「文件存在但损坏/不可读」——
 * 调用方必须隔离现场（改名保留）并告警，禁止用空 store 静默覆盖（0.5.1 修复 H-1）。
 * ENOENT（首次运行）返回 corrupted=false。
 */
function loadStore(file: string): { store: Store; corrupted: boolean } {
  let rawText: string
  try {
    rawText = readFileSync(file, 'utf8')
  } catch (e: any) {
    if (e?.code === 'ENOENT') return { store: EMPTY_STORE, corrupted: false }
    return { store: EMPTY_STORE, corrupted: true } // 存在但不可读（权限/占用）
  }
  try {
    const parsed = JSON.parse(rawText) as unknown
    // 0.5.2 修复 W2：错形 JSON（顶层非对象）与半写损坏同 threat——静默归空会在下次 /set
    // 覆盖原文件且无备份，一律走 corrupted 隔离保留现场
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) || (parsed as Partial<Store>).global === null) {
      return { store: EMPTY_STORE, corrupted: true }
    }
    return { store: normalizeStore(parsed as Partial<Store>), corrupted: false }
  } catch {
    return { store: EMPTY_STORE, corrupted: true } // JSON 损坏（半写等）
  }
}

/** 原子写：先写同目录 tmp，再 rename 替换（0.5.1 修复 H-1 半写损坏） */
function saveStore(file: string, store: Store): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = file + '.tmp'
  writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8')
  renameSync(tmp, file)
}

// ── V2-3b：storageDomain 官方 seam 适配 ────────────────────────────────
// 官方事实（dsh-storage-domain 0.2.2-rc.5）：
//  - 域声明 = defineDomain({name, version, global:{schema,initial}, tables})；record schema 用 **zod**
//  - 域名/表名必须匹配 /^[a-z][a-z0-9_]*$/（**不含连字符**）→ 域文件 skillmcp_gate.json
//  - 打开：ctx.storageDomain.open(spec)；可用 ctx.get('storageDomain') 取（缺失=undefined）。
//    **不可写成 inject: ['storageDomain']** —— 那会让插件在缺 storage 栈的 profile 里整体 park。
//  - 无值迁移 runner：旧文件→域 需自己写一次性转换（用 meta 表做幂等标记）。
//  - 域的 global 槽永远 reject；写入不做 schema 校验 → 现有 normalizeSet 清洗一行都不能删。
//  - domain/changed 仅进程内；跨进程一致性不由域解决（json backend 无跨进程写锁）。

/** 域内记录的 zod 校验（与 normalizeSet 输出一致：字符串数组） */
const denialSetShape = {
  deniedTools: (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === 'string'),
  deniedSkills: (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === 'string'),
  releasedTools: (v: unknown) => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === 'string')),
  releasedSkills: (v: unknown) => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === 'string')),
}
const isDenialSet = (v: unknown): v is DenialSet => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const o = v as Record<string, unknown>
  return denialSetShape.deniedTools(o.deniedTools) && denialSetShape.deniedSkills(o.deniedSkills)
    && denialSetShape.releasedTools(o.releasedTools) && denialSetShape.releasedSkills(o.releasedSkills)
}
const toDenialSet = (v: unknown): DenialSet => {
  const o = (v ?? {}) as Record<string, unknown>
  return {
    deniedTools: normalizeSet(o.deniedTools),
    deniedSkills: normalizeSet(o.deniedSkills),
    releasedTools: normalizeSet(o.releasedTools),
    releasedSkills: normalizeSet(o.releasedSkills),
  }
}

/** 域后端：打开官方域 + 一次性迁移旧文件。返回 undefined 表示不可用（调用方回退文件后端）。 */
/** 进程级域句柄：跨插件 fiber（热重载）复用，防止 already-open 回落 legacy 后端造成 store 分裂 */
let processLevelDomain: any = null

async function openDomainBackend(ctx: AppContext, legacyFile: string, trace: (m: string) => void): Promise<StoreBackend | undefined> {
  const facility = (ctx as any).get?.('storageDomain')
  if (!facility || typeof facility.open !== 'function') return undefined
  let domain: any
  try {
    // 域声明用运行时对象（避免硬依赖 zod：schema 用自校验函数，dsh-storage-domain 要求 ZodType，
    // 故此处走 duck-typing 的最小封装——若宿主要求真正的 zod schema，open 会失败并回退文件后端）
    const spec = {
      name: 'skillmcp_gate',
      version: 1,
      global: { schema: { parse: (v: unknown) => toDenialSet(v) }, initial: { deniedTools: [], deniedSkills: [], releasedTools: [], releasedSkills: [] } },
      tables: {
        sessions: { valueSchema: { parse: (v: unknown) => { if (!isDenialSet(v)) throw new TypeError('invalid denial set'); return toDenialSet(v) } } },
        meta: { valueSchema: { parse: (v: unknown) => (v && typeof v === 'object' ? v : {}) } },
      },
    }
    // 0.6.6 修复（E2E 环境级发现「热重载 store 分裂」）：插件热重载时旧 fiber 的域仍开着
    //   （already-open），旧实现回落 legacy 文件后端 → 两个后端各写各的（split-brain），
    //   重启后域文件里的陈旧状态复活。→ 进程级缓存域句柄：跨 fiber 复用同一域，不再分裂。
    domain = processLevelDomain ?? await facility.open(spec)
    if (!processLevelDomain) processLevelDomain = domain
  } catch (e) {
    trace(`storageDomain open failed — falling back to legacy file: ${e}`)
    ctx.logger?.warn?.(`[${SHORT}] storageDomain open failed — using legacy file store: ${e}`)
    return undefined
  }
  const table = domain.table('sessions')
  const meta = domain.table('meta')
  // 一次性迁移（旧文件 → 域）：幂等标记放 meta 表；旧文件 rename 是最后一步（崩溃可重跑）
  try {
    if (meta.get('migration')?.migrated !== true) {
      let legacy: { global: DenialSet; sessions: Record<string, DenialSet> } | undefined
      try {
        const raw = JSON.parse(readFileSync(legacyFile, 'utf8')) as any
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          legacy = { global: toDenialSet(raw.global), sessions: (raw.sessions ?? {}) as Record<string, DenialSet> }
        }
      } catch { legacy = undefined }
      if (legacy) {
        await domain.global.set(legacy.global)
        for (const [sid, rec] of Object.entries(legacy.sessions)) {
          await table.put(sid, toDenialSet(rec))
        }
        await meta.put('migration', { migrated: true })
        try { renameSync(legacyFile, legacyFile + '.migrated-' + Date.now()) } catch { /* 保留备份失败不致命 */ }
        trace(`legacy store migrated into storageDomain (${Object.keys(legacy.sessions).length} session entries)`)
      } else {
        await meta.put('migration', { migrated: true })
      }
    }
  } catch (e) {
    trace(`legacy migration failed: ${e}`)
    ctx.logger?.warn?.(`[${SHORT}] legacy store migration failed: ${e}`)
  }
  return {
    kind: 'domain',
    readGlobal: () => toDenialSet(domain.global.get()),
    readSession: (sessionId) => {
      const rec = table.get(sessionId)
      return rec === undefined ? undefined : toDenialSet(rec)
    },
    writeGlobal: async (next) => { await domain.global.set(next) },
    writeSession: async (sessionId, next) => {
      if (next === undefined) await table.delete(sessionId)
      else await table.put(sessionId, next)
    },
    listSessions: () => [...table.entries()].map(([k, v]) => [k, toDenialSet(v)] as [string, DenialSet]),
    persistent: true,
    // 不在 fiber 卸载时关域：进程级缓存仍持有句柄，热重载的新 fiber 要复用。
    // 域随宿主 storageDomain facility 卸载时统一回收。
    close: async () => { /* 进程级复用，不在 fiber 级关闭 */ },
  }
}

// ── 技能磁盘扫描兜底（provider 对无 scope 调用可能不扫文件系统根）──

function parseFrontmatterName(text: string, fallback: string): { name: string; description: string } {
  // 0.5.1：剥 UTF-8 BOM（Windows 编辑器常见），否则 ^--- 锚失效 → 文件名兜底 → 假禁用
  const clean0 = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text
  const m = FRONTMATTER_RE.exec(clean0)
  if (m) {
    const nameM = /^name:\s*(.+)$/m.exec(m[1])
    const descM = /^description:\s*(.+)$/m.exec(m[1])
    const clean = (v: string | undefined): string => (v ?? '').trim().replace(/^["']|["']$/g, '')
    return {
      name: clean(nameM?.[1]) || fallback,
      description: clean(descM?.[1]).slice(0, 200),
    }
  }
  return { name: fallback, description: '' }
}

function scanSkillDirs(workspace: string, dshHome: string): Array<{ name: string; description: string; source: string; file: string }> {
  const roots: Array<[string, string]> = [
    [join(workspace, '.dsh', 'skills'), 'project-dsh'],
    [join(workspace, '.agents', 'skills'), 'project-agents'],
    [join(dshHome, 'skills'), 'user-dsh'],
    // 仅真实用户主目录（.agents 不跟随 DSH_HOME——设计取舍：这是跨实例共享的用户级目录）
    [join(homedir(), '.agents', 'skills'), 'user-agents'],
  ]
  const out = new Map<string, { name: string; description: string; source: string; file: string }>()
  for (const [dir, source] of roots) {
    let entries: string[] = []
    try { entries = readdirSync(dir) } catch { continue }
    for (const entry of entries) {
      try {
        const full = join(dir, entry)
        const stat = statSync(full)
        let text = ''
        let file = full
        let name = entry.replace(/\.md$/i, '')
        if (stat.isDirectory()) {
          file = join(full, 'SKILL.md')
          text = readFileSync(file, 'utf8')
        } else if (entry.toLowerCase().endsWith('.md')) {
          text = readFileSync(full, 'utf8')
        } else continue
        const parsed = parseFrontmatterName(text, name)
        if (!out.has(parsed.name)) out.set(parsed.name, { name: parsed.name, description: parsed.description, source, file })
      } catch { /* 单个坏条目不阻断 */ }
    }
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name))
}

// ── 0.8.0：插件工具归属扫描（机械补法）────────────────────────────────
// 宿主事实（2026-12-02 取证，dsh-tools 0.2.2-rc.5）：registry 工具无提供方元数据——
// projectToolSchema 只投影 name/description/parameters，宿主也无「按 provider 归属插件」的服务。
// ⇒ 唯一可行通道 = 扫描已装插件包的产物代码，抽 defineTool/registerTool 调用窗口内的 name 字面量，
//   建「工具名 → 插件包名」映射（client 端据此把插件工具从「内置」组移进「插件」组）。
// fail-open：扫不到 / 包不规范 / 超限 → 该工具无 owner，仍按「内置」显示（与 0.7.x 一致）。

/** defineTool/registerTool 调用起点后向前找 name 字段的窗口大小（源码里 name 紧跟调用首参） */
const TOOL_NAME_WINDOW = 400
/** 单文件扫描上限（字节）；包内文件数上限——防巨型包拖慢首个 /state */
const TOOL_SCAN_FILE_MAX = 1_500_000
const TOOL_SCAN_FILES_MAX = 60

/** 扫一个包目录（产物 js）抽 defineTool/registerTool 的 name 字面量。返回去重后的工具名列表。 */
export function scanDefineToolNames(pkgDir: string): string[] {
  const found = new Set<string>()
  const files: string[] = []
  const walk = (dir: string, depth: number): void => {
    if (depth > 4 || files.length >= TOOL_SCAN_FILES_MAX) return
    let entries: string[] = []
    try { entries = readdirSync(dir) } catch { return }
    for (const entry of entries) {
      if (files.length >= TOOL_SCAN_FILES_MAX) return
      const full = join(dir, entry)
      if (entry === 'node_modules' || entry.startsWith('.')) continue
      let st: ReturnType<typeof statSync>
      try { st = statSync(full) } catch { continue }
      if (st.isDirectory()) { walk(full, depth + 1); continue }
      const ext = extname(entry).toLowerCase()
      if (ext !== '.js' && ext !== '.mjs' && ext !== '.cjs') continue
      if (st.size > TOOL_SCAN_FILE_MAX) continue
      files.push(full)
    }
  }
  walk(pkgDir, 0)
  const RE = /\b(?:defineTool|registerTool)\s*\(\s*\{/g
  const NAME_RE = /\bname\s*:\s*['"]([A-Za-z][\w:.-]*)['"]/
  for (const file of files) {
    let text = ''
    try { text = readFileSync(file, 'utf8') } catch { continue }
    for (let m = RE.exec(text); m !== null; m = RE.exec(text)) {
      const window = text.slice(m.index, m.index + m[0].length + TOOL_NAME_WINDOW)
      const nm = NAME_RE.exec(window)
      // 第一个 name 字段即工具名（defineTool({ name, description, ... }) 的首字段约定）
      if (nm?.[1]) found.add(nm[1])
    }
  }
  return [...found]
}

// ── 宿主准入（0.8.2，市场安全披露处置）───────────────────────────────
// /skillmcp-gate/api/* 是写操作路由（改管控配置），必须经宿主 connection 服务的连接准入
// （Host/Origin 围栏 + 浏览器 cookie / API 凭证），不能只靠插件自管的 requestTrusted
// （它只看浏览器标记头，不验凭证）。宿主两代接口不同（与 fleet 的 streamRequestRejection 同一模式）：
//   0.2.x：webServer.register 不做准入，插件自己调 connection.requestRejection(req)
//          → undefined 放行 / 401|403|503 拒绝
//   0.3.0-rc.1：requestRejection 已移除；webServer 对每条命名路由先准入（auth 默认 required），
//          再把已准入的 Peer 作 handler 第三参传入；同一判定也可经 connection.admit(request)
//          取到（{ peer } | { rejection }）
// 判序：旧版判定 → 已准入 Peer → admit()；三者皆无则 403——没有任何宿主准入能力时路由拒绝服务，
// 而不是裸奔。connection 经 ctx.get 可选取（缺 connection 服务的 profile 不 park 插件，只是 API 恒 403）。
type HostConnection = {
  requestRejection?(req: any): number | undefined
  admit?(request: { headers: any; method?: string; url?: string; socket?: { destroyed: boolean } }): { peer?: unknown; rejection?: number } | null
}
/**
 * 请求来源准入判定（纯函数，三级回退；见上方说明）。
 * @param connection 宿主 connection 服务（可为 undefined）
 * @param req Node HTTP 请求（headers / method / url / socket）
 * @param peer webServer 已准入的 Peer（0.3.0-rc.1 作 handler 第三参；旧宿主为 undefined）
 * @returns 拒绝时的 HTTP 状态码（401 / 403 / 503）；undefined = 放行
 */
export function requestAdmission(connection: unknown, req: any, peer: unknown): number | undefined {
  const conn = connection as HostConnection | undefined | null
  if (typeof conn?.requestRejection === 'function') return conn.requestRejection(req)
  if (peer !== undefined && peer !== null) return undefined
  if (typeof conn?.admit === 'function') {
    const verdict = conn.admit({
      headers: req.headers,
      ...(req.method !== undefined ? { method: req.method } : {}),
      ...(req.url !== undefined ? { url: req.url } : {}),
      ...(req.socket !== undefined && req.socket !== null ? { socket: { destroyed: req.socket.destroyed === true } } : {}),
    })
    if (verdict !== null && typeof verdict === 'object' && 'rejection' in verdict) return verdict.rejection
    return undefined
  }
  return 403
}

// ── apply(ctx, config) ──────────────────────────────────────────────

export async function apply(ctx: AppContext, config: Config): Promise<void> {
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  const storeFile = config.storeFile || join(dshHome, 'storages', SHORT + '.json')

  const traceFile = join(dirname(storeFile), SHORT + '.trace.log')
  const traceOldFile = traceFile.replace(/\.log$/, '.old.log')
  const trace = (msg: string): void => {
    try {
      mkdirSync(dirname(traceFile), { recursive: true })
      try {
        if (stat(traceFile).size > TRACE_MAX_BYTES) {
          // 0.5.5 修复 M8：old.log 超上限先删（历史无轮转版本可能残留超大文件）再轮转
          try { if (stat(traceOldFile).size > TRACE_OLD_MAX_BYTES) unlinkSync(traceOldFile) } catch { /* 不存在 */ }
          renameSync(traceFile, traceOldFile)
        }
      } catch { /* 首次不存在 */ }
      appendFileSync(traceFile, '[' + new Date().toISOString() + '] ' + msg + '\n')
    } catch { /* ignore */ }
  }
  // 0.5.5 修复 M8：启动时清理历史残留的超大 old.log（实测对照实例曾有 106MB）
  try { if (stat(traceOldFile).size > TRACE_OLD_MAX_BYTES) unlinkSync(traceOldFile) } catch { /* 不存在 */ }

  // 读 store（分级）：损坏/不可读 → 隔离现场改名保留 + 告警 + 禁止本进程覆盖写（0.5.1 修复 H-1）
  const loaded = loadStore(storeFile)
  const store = loaded.store
  let storeQuarantined = false
  if (loaded.corrupted) {
    storeQuarantined = true
    try {
      renameSync(storeFile, storeFile + '.corrupted-' + Date.now())
      trace('store file corrupted/unreadable — quarantined as .corrupted-*; persistence DISABLED this process')
    } catch { /* 隔离失败则 readOnly 双保险 */ }
    ctx.logger?.warn?.(`[${SHORT}] store file corrupted — quarantined as .corrupted-*; starting empty, persistence disabled this process. Restore from the quarantined file if needed.`)
  }

  // V2-3b：优先官方 storageDomain（域后端）；不可用/打开失败 → 回退旧文件后端
  const domainBackend = await openDomainBackend(ctx, storeFile, trace)
  const backend: StoreBackend = domainBackend ?? {
    kind: 'file',
    readGlobal: () => store.global,
    readSession: (sessionId) => store.sessions[sessionId],
    writeGlobal: async (next) => { store.global = next },
    writeSession: async (sessionId, next) => {
      if (next === undefined) delete store.sessions[sessionId]
      else store.sessions[sessionId] = next
    },
    listSessions: () => Object.entries(store.sessions).map(([k, v]) => [k, v] as [string, DenialSet]),
    persistent: !storeQuarantined,
  }
  if (domainBackend) {
    // 域后端：把域内数据灌入内存（保持同步读路径），此后内存为准、持久化由域承接
    try {
      store.global = backend.readGlobal()
      const sessions = backend.listSessions()
      for (const [k, v] of sessions) store.sessions[k] = v
      trace(`store backend = storageDomain (skillmcp_gate): loaded global + ${sessions.length} session entries; legacy file = ${storeFile}`)
      ctx.logger?.info?.(`[${SHORT}] store backend = storageDomain (skillmcp_gate) — ${sessions.length} session entries loaded`)
    } catch (e) {
      trace(`domain initial load failed: ${e}`)
    }
  } else {
    trace(`store backend = legacy file (${storeFile})`)
  }

  /** sessionId → 当前挂载（重放前先拆旧）。partial=true 表示上次执行有失败项；
   *  failCount/lastFailAt 用于降频退避（0.5.2 修复 W6：永久失败不再每 2s 风暴重试） */
  const applied = new Map<string, { disposers: Array<() => void>; key: string; partial: boolean; failCount: number; lastFailAt: number; absent: string[] }>()
  /**
   * 0.9.0：每会话的**生效自检**结果（读回宿主实际可见性 vs 插件记录的禁用集）。
   * stillVisible 非空 = 宿主里这些工具**仍然可见** = 禁用没有真正生效 →
   *   面板必须显式提示（告警条 + 状态行），不得显示为「已禁用」。
   * unverified 非空 = 探测失败（宿主抛错）→ **无法核对**（既不算已生效，也不算未生效）→
   *   面板必须显示「无法核对」，不得显示为「已禁用」。
   * 宿主没有 getRegistration（0.3.x 及更早）→ 不产生记录（不谎报「已核对」）。
   */
  const enforceChecks = new Map<string, { at: number; checked: number; stillVisible: string[]; unverified: string[] }>()
  /** registry 键是 session-<uuid>，store 键是裸 uuid——统一规范化（单一函数，0.5.1 收敛） */
  const normSid = (id: string): string => {
    let s = String(id ?? '')
    while (s.startsWith('session-')) s = s.slice('session-'.length)
    return s
  }

  // 0.5.5：skill stub 辅助层整体移除（makeDisabledStub/registerGlobalSkillStubs/globalSkillDisposers）
  // ——0.5.3 实测 agent-loop agent ctx 未注入 skills，stub 注册恒抛错且喂养 partial 重试风暴；
  // skill 禁用唯一生效通道 = skills.snapshot patch（下方）。

  // V2-3b：域写入串行化（Windows 上并发 rename 同一目标会 EPERM——域的原子写用 rename 覆盖，
  //   两个写同时进行时后者 rename 前者正在替换的目标 → EPERM 落盘失败）。
  //   故：所有域写排队到单链上，且**只写本次变更的增量**（不是全量重写）。
  let domainWriteChain: Promise<void> = Promise.resolve()
  /** 排一次域写。返回的 Promise 在**这一次**写入结束后兑现：true=已落盘，false=写失败（已 trace） */
  const enqueueDomainWrite = (task: () => Promise<void>): Promise<boolean> => {
    let ok = false
    const run = domainWriteChain.then(async () => {
      try { await task(); ok = true } catch (e) {
        trace(`domain write failed: ${e}`)
        ctx.logger?.warn?.(`[${SHORT}] domain write failed: ${e}`)
      }
    })
    domainWriteChain = run
    return run.then(() => ok)
  }

  /** 0.6.9：persist 现在要**等到落盘结束**并把结果交给 /set。
   *  此前只排队不等待 → /set 回 200 时域文件可能还是旧值（实测 global 中位 31ms、session 100–340ms
   *  后才落盘，终验审查员偶见 11s）；域写失败时界面照常「✓ 已应用」而磁盘没有 → 重启后丢失且无人知晓。 */
  const persist = async (): Promise<PersistOutcome> => {
    // V2-1：禁用集合变了 → 让 registry 的目录缓存失效，否则模型侧仍看到旧技能目录
    // （内存 store 在调用 persist 之前已更新，所以无论能否落盘都要失效）
    try { invalidateSkillCatalog?.() } catch { /* ignore */ }
    if (storeQuarantined) { trace('persist skipped (store quarantined this process)'); return 'skipped' }
    if (backend.kind === 'domain') {
      // 全量同步（内存 → 域）：内存 store 是真相源；域里多出的行要删、内存有的行要写
      // （rv2-api P0-1 根因：域后端 listSessions() 返回的是域表自身行，用它回写是 no-op）
      const done = enqueueDomainWrite(async () => {
        await backend.writeGlobal(store.global)
        const domainKeys = new Set(backend.listSessions().map(([k]) => k))
        for (const [sid, rec] of Object.entries(store.sessions)) {
          await backend.writeSession(sid, rec)
          domainKeys.delete(sid)
        }
        for (const sid of domainKeys) await backend.writeSession(sid, undefined)
      })
      let timer: ReturnType<typeof setTimeout> | undefined
      const timedOut = new Promise<PersistOutcome>((resolve) => { timer = setTimeout(() => resolve('timeout'), PERSIST_WAIT_MS) })
      try {
        return await Promise.race([done.then((ok) => (ok ? 'ok' : 'failed')), timedOut])
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    }
    try { saveStore(storeFile, store) } catch (e) {
      ctx.logger?.warn?.(`[${SHORT}] store save failed: ${e}`)
      return 'failed'
    }
    return 'ok'
  }

  /** V2-1 继承+覆写语义：global 是默认禁用集，session 的 released* 是「本会话放行」，
   *  session 的 denied* 是「本会话额外禁用」。最终生效 = (global ∪ session.denied) − released。
   *  这让「某会话单独放行一个全局被禁的 skill」成为可能（此前只有全局/会话二选一）。 */
  const effective = (sessionId: string | null): DenialSet => {
    // 阶段 0.5：纯逻辑抽到 derive.ts（参数注入），此处只做 store 视图取值
    return computeEffective(store.global, sessionId ? store.sessions[sessionId] : undefined)
  }

  // ── S6 行为变更（2026-11-30 用户裁决）：活会话的生效集「出生冻结」──────────────
  // 设置页/全局默认改动只影响新会话；已打开的会话保持打开那一刻的生效集，
  // 直到用户显式对齐（会话面板「同步到当前默认」/ 设置页「应用到已打开的会话」）。
  // 冻结基准 = DenialSet（tools+skills+released 全量），纯进程内存，不持久化——
  // 会话重开或宿主重启都视为「新会话」，按当时全局默认重新出生（零 schema 迁移）。
  // 替代 0.5.5 H3 的「全局改动立即追平活会话」语义（sweep 2s + /set global applyAllLive）。
  const frozen = new Map<string, DenialSet>()

  /** enforcement 的目标集：已冻结的会话用冻结基准（全局变化不追），新会话 = 当前 effective */
  const wantFor = (sid: string | null): DenialSet => {
    const frz = sid ? frozen.get(sid) : undefined
    return frz ?? effective(sid)
  }

  // ── 统一 enforcement（0.5.1 修复 M-8 双实现分叉 / M-1 partial 永久短路）──

  /**
   * 会话工作目录（0.6.9 修复，用户实测 3080 暴露）。
   * 0.5.1 起 /state、/set 的 skill 清单按 cwd 解析，但 `workingDirectory.get()` 期望 Session 对象——
   * 传字符串会 throw 后落到 process.cwd()（3080 上 = ~/.dsh），结果面板只能看到 bundled skill，
   * 项目级/用户级 skill（grilling/humanizer/…）既不显示，提交上来还会被 /set 当「幽灵名」剥除。
   * 解析顺序：① 活 agent 的 session.header.cwd（会话创建时的工作区）
   *          ② `ctx.get('sessions').get(id)` 的 header.cwd（已附着但 agent 不活的会话）
   *          ③ 宿主 workingDirectory 投影（随会话内 cd 变化；需要 ② 的 Session 对象）
   *          ④ process.cwd()（设置页等无会话上下文的场合）
   * 全程可选依赖 + fail-open：任一步取不到就退到下一步。
   */
  const sessionCwd = (rawId: string): string => {
    const pick = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined)
    // ① 活 agent
    try {
      const a = rawId ? findAgent(rawId) : undefined
      const c = pick((a as unknown as { session?: { header?: { cwd?: unknown } } } | undefined)?.session?.header?.cwd)
      if (c) return c
    } catch { /* 退到下一步 */ }
    // ② 已附着会话
    let sessionObj: unknown
    try {
      const sessions = ctx.get('sessions') as { get?: (id: string) => unknown } | undefined
      for (const key of rawId ? [String(rawId), normSid(rawId), 'session-' + normSid(rawId)] : []) {
        const s = sessions?.get?.(key)
        if (s) { sessionObj = s; break }
      }
      const c = pick((sessionObj as { header?: { cwd?: unknown } } | undefined)?.header?.cwd)
      if (c) {
        // ③ 有会话对象时优先用宿主 workingDirectory 投影（会话内 cd 后的真实目录），失败再用 header
        try {
          const wd = ctx.get('workingDirectory') as WorkingDirectoryService | undefined
          const w = pick(wd?.get?.(sessionObj))
          if (w) return w
        } catch { /* 投影不可用 → header */ }
        return c
      }
    } catch { /* 退到 process.cwd() */ }
    // ④ 进程目录
    return process.cwd()
  }

  /** 按会话键找 agent：registry 键 = session-<uuid>，裸 uuid / 带前缀原文都兼容（0.5.5 修复 M-3 口径） */
  const findAgent = (rawId: string): Agent | undefined => {
    if (!origGet) return undefined
    const sid = normSid(rawId)
    const candidates = [...new Set([String(rawId ?? ''), sid, 'session-' + sid])].filter((k) => k.length > 0)
    for (const key of candidates) {
      try {
        const a = origGet(key)
        if (a) return a
      } catch { /* 单键形状不可用则试下一个 */ }
    }
    return undefined
  }

  const detach = (sid: string): void => {
    const prev = applied.get(sid)
    if (prev) {
      for (const d of prev.disposers) { try { d() } catch { /* scope 已销毁 */ } }
      applied.delete(sid)
    }
  }

  // ── V2-3：工具枚举视图（agent 作用域视图）────────────────────────
  // 事实（dsh-tools 0.2.2-rc.5 源码）：`ctx.tools.schemas()` 不传 scope = **全局视图**
  //   （view(undefined) 只取 layers.global）；preset scope 层里的工具（pwsh / read / grep /
  //   glob / web_search / todo_write …）因此不可见——它们并非「harness 注入面」，
  //   而是注册在 agent-preset scope 层的 registry 工具。
  //   agent 实例本身即 ScopeKey（assembleContextFor: {agent, scope: agent}），
  //   故 `ctx.tools.schemas(agent)` 即该会话的完整工具集。
  //   restrict() 的可禁集合 = 继承面（global + 祖先 scope 层）→ preset 层工具**可禁**。
  //   ⇒ 内置工具管控不需要新执行通道，只需把枚举源换成 agent 视图。
  // 0.8.1（DSH 0.3.0-rc.1 适配）：`schemas()` 自 dsh-tools 0.2.3-alpha.2 起移除，枚举统一走
  //   listVisibleTools（getAll 优先 / schemas 回退，见 derive.ts）——0.8.0 在新宿主上
  //   `ctx.tools.schemas is not a function` → 已知集恒空 → 全部被禁工具判 permanent → 禁用失效。
  const scopedTools = (scope?: object): ToolSchema[] => listVisibleTools(ctx.tools as any, scope)
  /** 根视图（getAll）= 宿主**根注册表**条目；PTC 根下只有程序入口 run_code（0.9.0 PTC 适配） */
  const rootViewFor = (scope?: object): ToolSchema[] => {
    try { return scopedTools(scope) } catch (e) { trace(`root tool view failed: ${e}`); return [] }
  }
  const toolViewFor = (agent?: Agent): ToolSchema[] => {
    if (agent) {
      try {
        const scoped = scopedTools(agent as unknown as object)
        if (scoped.length > 0) return scoped
      } catch (e) {
        trace(`agent-scoped tools.schemas failed: ${e}`)
      }
    }
    try { return scopedTools() } catch { return [] }
  }

  /**
   * 0.9.0（PTC 根适配）：注册级探测 —— 某个名字在该作用域当前是否可见（restrict 之后）。
   * 公开 API：dsh-tools/src/index.ts:344-358 `getRegistration(name, scope?)` —— **绕过根注册表**
   *   解析作用域自身的注册，且 restricted inherited tool reads as absent（:350）。
   *   ⇒ PTC 会话里它是「真实工具」的唯一公共入口。
   *
   * 0.9.0 补丁：**不再吞掉宿主异常** —— 抛错 = **无法判定**（不是「确定不存在」）。
   *   宿主确实会抛：dsh-tools/src/index.ts:342 `@throws ToolCompositionError when the deciding
   *   scope offers several definitions for the name`。
   *   此前把异常吞成 undefined（与「确定不存在」同形）→ 自检把没核实的名字算成「已核对通过」，
   *   面板还写「已禁用（当前工具集中不可见）」。现在原样抛出，由调用方分别记账：
   *   compareEnforcement → unverified（无法核对）；resolveScopeTools → complete=false（清单不完整）。
   */
  const probeRegistration = (name: string, scope: unknown): ToolSchema | undefined => {
    const fn = ctx.tools.getRegistration
    if (typeof fn !== 'function') throw new Error('host tools.getRegistration unavailable — cannot verify registration')
    const def = fn.call(ctx.tools, name, scope)
    if (!def || typeof def.name !== 'string' || def.name.length === 0) return undefined
    return typeof def.description === 'string' ? { name: def.name, description: def.description } : { name: def.name }
  }

  /**
   * 0.9.0：作用域 restrict **之前**的已知名集（权威口径；PTC 路径与幽灵名过滤共用）。
   *  - dsh-tools 0.4.x：ToolsService.names(scope) 是 **TypeScript private**（dsh-tools/src/index.ts:323），
   *    不在公开 .d.ts 类型面；编译产物是普通原型方法（dsh-tools/lib/index.js:615 `names(scope) {`）
   *    → 运行时可调用，但宿主改名即失效 ⇒ 取不到就返回 undefined（降级，不猜）。
   *  - 旧宿主（0.2.x）：公开的 tools.view(agent).knownNames 同口径（restrict 之前的继承面）。
   * 取到的名字只作**候选名提示源**：事实仍由公开的 getRegistration 复核。
   */
  const scopeKnownNames = (agent: Agent): Set<string> | undefined => {
    const view = ctx.tools.view
    if (typeof view === 'function') {
      try {
        const v = view.call(ctx.tools, agent)
        if (v?.knownNames instanceof Set) return v.knownNames
      } catch { /* 落到 names() 路径 */ }
    }
    const names = (ctx.tools as unknown as { names?: (scope?: unknown) => unknown }).names
    if (typeof names !== 'function') return undefined
    try {
      const known = readScopeKnownNames(names.call(ctx.tools, agent))
      if (known) return known
    } catch (e) {
      trace(`tools.names(scope) unavailable: ${e}`)
    }
    return undefined
  }

  /**
   * 0.9.0（PTC 根适配）：会话作用域的**真实工具视图**。
   *  - native 根：getAll(agent) 就是该会话可见的工具集 → 与 0.8.x 完全一致（普通会话零回归）；
   *  - PTC 根：getAll(agent) 只有程序入口 run_code（dsh-tools/src/index.ts:384-386；
   *    dsh-tool-registry-ptc/src/index.ts:107-109；docs/subsystems/tools.md:303）
   *    → 改用**注册级探测**：候选名取自作用域 restrict 之前的已知名集，逐名用 getRegistration 复核。
   * complete=false = 候选集不权威（宿主拿不到作用域级已知名集）→ 面板须提示「清单可能不完整」。
   */
  const sessionToolView = (agent: Agent): { tools: ToolSchema[]; ptcRoot: boolean; complete: boolean } => {
    const rootView = rootViewFor(agent as unknown as object)
    if (!isPtcProgramRoot(rootView)) {
      return { tools: rootView.length > 0 ? rootView : toolViewFor(agent), ptcRoot: false, complete: true }
    }
    const known = scopeKnownNames(agent)
    const candidates = known ?? new Set(rootViewFor().map((t) => t.name))
    const view = resolveScopeTools(rootView, candidates, (n) => {
      try {
        return probeRegistration(n, agent)
      } catch (e) {
        trace(`getRegistration(${n}) failed: ${e}`)
        throw e // 探测失败 → resolveScopeTools 记 complete=false（清单可能不完整）
      }
    }, known !== undefined)
    return { tools: view.visible, ptcRoot: true, complete: view.complete }
  }

  /** 该会话当前可见的工具名集（restrict 之后的视图；0.8.3 分桶与 absent 重现检查共用） */
  const visibleToolNames = (agent: Agent): Set<string> => new Set(sessionToolView(agent).tools.map((t) => t.name))
  /** 该会话 restrict **之前**的继承面：仅旧宿主（dsh-tools <0.3）的 tools.view(agent).knownNames 提供；
   *  新宿主无 view（names() 为私有）→ undefined，调用方据此把「不可见」一律按 absent-ok 处理。 */
  const inheritedToolNames = (agent: Agent): Set<string> | undefined => {
    const view = ctx.tools.view
    if (typeof view !== 'function') return undefined
    try {
      const v = view.call(ctx.tools, agent)
      return v?.knownNames instanceof Set ? v.knownNames : undefined
    } catch {
      return undefined
    }
  }

  /** 无活会话时的 preset 作用域视图（内置工具全集）——agentPresets.acquireScope 是异步且需 dispose。
   *  失败/不可用时返回 undefined（调用方回落全局视图）。 */
  const presetToolView = async (): Promise<ToolSchema[] | undefined> => {
    // agentPresets 是 TypertRemoteService —— 必须经 ctx.get('agentPresets') 取（属性访问取不到）
    const presets = (ctx as any).get?.('agentPresets')
    if (!presets || typeof presets.acquireScope !== 'function') return undefined
    let lease: any
    try {
      lease = await presets.acquireScope()
      const scoped = scopedTools(lease.key as unknown as object)
      return scoped.length > 0 ? scoped : undefined
    } catch (e) {
      trace(`preset-scoped tools.schemas failed: ${e}`)
      return undefined
    } finally {
      try { await lease?.[Symbol.asyncDispose]?.() } catch { /* ignore */ }
    }
  }

  /** 已知工具名全集（幽灵名过滤用）：全局视图 ∪ 目标会话视图 ∪ 所有活会话视图 ∪ preset 视图。
   *  V2-3 修复 rv2-api P0-2：非活会话/global scope 下内置工具（pwsh/read/grep）不得被当幽灵剥除。 */
  const knownToolNames = async (sessionId?: string | undefined): Promise<Set<string>> => {
    const known = new Set<string>()
    try { for (const t of scopedTools()) known.add(t.name) } catch { /* fail-open */ }
    const target = sessionId ? findAgent(sessionId) : undefined
    try { for (const t of target ? sessionToolView(target).tools : toolViewFor(undefined)) known.add(t.name) } catch { /* fail-open */ }
    // 0.9.0（PTC 根适配）：会话作用域 restrict **之前**的已知名集也要并进来——
    //   PTC 会话里 preset 视图只有程序入口 run_code，被本插件 restrict 掉的工具又会从「可见集」消失；
    //   只并可见集时，/set 入口的幽灵名过滤会把这些**真实工具**当幽灵剥除 → 禁用静默失效。
    try { const k = target ? scopeKnownNames(target) : undefined; if (k) for (const n of k) known.add(n) } catch { /* fail-open */ }
    try {
      for (const a of (origList?.() ?? [])) {
        for (const t of sessionToolView(a).tools) known.add(t.name)
        const k = scopeKnownNames(a)
        if (k) for (const n of k) known.add(n)
      }
    } catch { /* fail-open */ }
    try {
      const presetView = await presetToolView()
      if (presetView) for (const t of presetView) known.add(t.name)
    } catch { /* fail-open */ }
    return known
  }

  /** 技能名全集（设置页清单 + 入口白名单共用）：全局视图 ∪ preset 视图 ∪ 所有活会话视图 ∪ 目标会话视图 ∪ 磁盘扫描。
   *  0.6.9 终验观察 2：无会话上下文的 /state 此前只看进程目录的全局层，看不到只注册在 preset 层的 skill
   *  （dsh-doc 来自 `@deepseek-ai/dsh-agent-preset/skills`，由 preset 层的 dsh-skill-filesystem 提供）→
   *  设置页无法全局禁用它们，且 global /set 会把这些名字当幽灵剥除。
   *  preset 作用域每次 acquire 都是新 scope（snapshot 目录缓存按 scope 键）→ 全集结果带 10s TTL；
   *  目标会话视图与会话无关的缓存分开补，不进缓存。 */
  const SKILL_UNIVERSE_TTL_MS = 10000
  let skillUniverse: { at: number; map: Map<string, string>; providers: Map<string, string> } | null = null
  // 0.8.0：name→真实 provider 登记（knownSkillNames 的多视图扫描顺带填充）。
  //   会话视图里被禁 skill 的胜出候选是本插件会话层 shadow（provider=dsh-skillmcp-gate-session），
  //   原始 provider 被近层覆盖 → /state 投影时从这里回填，避免禁用中的插件 skill 分组漂移。
  const nameProviderUniverse = new Map<string, string>()
  const knownSkillNames = async (target?: Agent | undefined): Promise<Map<string, string>> => {
    const out = new Map<string, string>()
    const prov = new Map<string, string>()
    const add = (list: Array<{ name: string; description?: string; provider?: string }>): void => {
      for (const s of list) {
        if (!out.has(s.name)) out.set(s.name, s.description ?? '')
        const p = (s as any).provider
        if (typeof p === 'string' && p && p !== SKILL_GATE_PROVIDER_SESSION && !prov.has(s.name)) prov.set(s.name, p)
      }
    }
    const snap = async (cwd: string, scope?: object): Promise<void> => {
      try { add((await ctx.skills.snapshot(scope ? { cwd, scope } : { cwd })).skills as any) } catch { /* fail-open：少一层不致命 */ }
    }
    const cached = skillUniverse
    if (cached && Date.now() - cached.at < SKILL_UNIVERSE_TTL_MS) {
      for (const [k, v] of cached.map) out.set(k, v)
      for (const [k, v] of cached.providers) prov.set(k, v)
    } else {
      await snap(process.cwd())
      // preset 视图：agentPresets 是 TypertRemoteService —— 必须 ctx.get；acquireScope 异步且需 dispose
      try {
        const presets = (ctx as any).get?.('agentPresets')
        if (presets && typeof presets.acquireScope === 'function') {
          let lease: any
          try {
            lease = await presets.acquireScope()
            await snap(process.cwd(), lease.key as object)
          } catch { /* preset 视图不可用 → 少一层 */ } finally {
            try { await lease?.[Symbol.asyncDispose]?.() } catch { /* ignore */ }
          }
        }
      } catch { /* ignore */ }
      try { for (const a of (origList?.() ?? [])) await snap(sessionCwd(String((a as any).id ?? '')), a as object) } catch { /* ignore */ }
      try { add(scanSkillDirs(process.cwd(), dshHome).map((d) => ({ ...d, provider: 'filesystem' }))) } catch { /* ignore */ }
      skillUniverse = { at: Date.now(), map: new Map(out), providers: new Map(prov) }
    }
    if (target) {
      const targetId = String((target as any).id ?? '')
      await snap(sessionCwd(targetId), target as object)
      try { add(scanSkillDirs(sessionCwd(targetId), dshHome).map((d) => ({ ...d, provider: 'filesystem' }))) } catch { /* ignore */ }
    }
    for (const [k, v] of prov) nameProviderUniverse.set(k, v)
    return out
  }

  // ── 0.8.0：插件提供方枚举（分组渲染的数据源）────────────────────────
  // 宿主事实（2026-12-02 取证，0.2.2-rc.5）：
  // ① 已装插件包清单 = ctx.get('pluginManager').listBundles()（dsh-plugin-manager，纯读
  //    profile package.json，不依赖 HMR；行含 name/installed/enabled）。缺服务 → 空集。
  // ② skill 归属 = 候选 provider 字段命中已装插件包名（第三方插件注册时 provider 自报包名，
  //    如 dsh-ssh-fleet；宿主 bundled/provider="dsh-office" 等与 filesystem 系 provider="filesystem"
  //    均不会命中包名 → 自动留在常规组）。provider 无包名强制 → 碰撞理论可能，fail-open 可接受。
  // ③ 工具归属 = toolOwnerMap()（defineTool 字面量扫描，见 scanDefineToolNames）。
  // 两个映射进程级缓存常驻：装/卸插件必须重启实例（host 不重启不换代码），包集合同样稳定。
  let installedCache: string[] | null = null
  const installedPluginNames = async (): Promise<string[]> => {
    if (installedCache) return installedCache
    let out: string[] = []
    try {
      const pm: any = (ctx as any).get?.('pluginManager')
      if (pm && typeof pm.listBundles === 'function') {
        const rows: any = await pm.listBundles()
        if (Array.isArray(rows)) {
          out = rows
            .filter((b: any) => b && b.installed === true && typeof b.name === 'string' && b.name.length > 0 && !b.name.startsWith('@deepseek-ai/'))
            .map((b: any) => b.name as string)
        }
      }
    } catch (e) {
      trace(`installedPluginNames failed: ${e}`)
    }
    installedCache = out
    return out
  }

  let toolOwnerCache: Record<string, string> | null = null
  /** registry 工具名 → 提供插件包名。任何失败 → 空 map（全部按内置显示）。 */
  const toolOwnerMap = async (): Promise<Record<string, string>> => {
    if (toolOwnerCache) return toolOwnerCache
    const out: Record<string, string> = {}
    try {
      const installed = await installedPluginNames()
      if (installed.length > 0) {
        const pm: any = (ctx as any).get?.('pluginManager')
        const profileDir: string | undefined = pm?.profile?.dir
        if (profileDir) {
          const nm = join(profileDir, 'node_modules')
          for (const pkg of installed) {
            try {
              const dir = realpathSync(join(nm, pkg))
              for (const toolName of scanDefineToolNames(dir)) if (!out[toolName]) out[toolName] = pkg
            } catch { /* 包目录缺失（卸载残留）→ 跳过 */ }
          }
        }
      }
    } catch (e) {
      trace(`toolOwnerMap failed: ${e}`)
    }
    toolOwnerCache = out
    return out
  }

  // ── V2-2：失败分类（暂时 / 永久）──────────────────────────────────
  // 永久失败 = 该名字在 agent 的已知工具集里不存在（改名/下线/换 preset 后不可恢复）
  //   或连续失败达阈值（不在可禁继承面内，restrict 永远抛错）→ 不再重试，提示用户。
  // 暂时失败 = 工具存在但本次挂载失败（MCP 尚未连接等）→ 按原有退避重试。
  type ToolFailure = { name: string; kind: 'temporary' | 'permanent'; reason: string; fails: number }
  /** 失败记录按会话隔离（V2-2 修复：此前全局单表 + 空集清理 → 任一无禁用的活会话每 2s 清空所有人的失败记录） */
  const toolFailures = new Map<string, Map<string, ToolFailure>>()
  const FAIL_PERMANENT_AFTER = 3
  const classifyFailure = (sid: string, name: string, known: Set<string>, error: unknown): ToolFailure => {
    const perSession = toolFailures.get(sid) ?? new Map<string, ToolFailure>()
    if (!toolFailures.has(sid)) toolFailures.set(sid, perSession)
    const prev = perSession.get(name)
    const fails = (prev?.fails ?? 0) + 1
    const reason = String((error as any)?.message ?? error ?? 'unknown').slice(0, 160)
    // 名字不在该会话已知工具集 → 永久（白名单也会在入口剥掉它）
    const kind: 'temporary' | 'permanent' = (!known.has(name) || fails >= FAIL_PERMANENT_AFTER) ? 'permanent' : 'temporary'
    const failure: ToolFailure = { name, kind, reason, fails }
    perSession.set(name, failure)
    return failure
  }
  /** 清理该会话已不再被禁用的失败记录（只动本会话） */
  const pruneFailures = (sid: string, activeNames: Set<string>): void => {
    const perSession = toolFailures.get(sid)
    if (!perSession) return
    for (const key of [...perSession.keys()]) if (!activeNames.has(key)) perSession.delete(key)
    if (perSession.size === 0) toolFailures.delete(sid)
  }

  /** absentOk（0.8.3）= 不在会话当前可见集、按「禁用目的已达成」记账的工具名（不入 failures） */
  type EnforceResult = { attempted: number; okTools: number; partial: boolean; failures: ToolFailure[]; absentOk: string[] }

  /** 对单个 agent 挂 enforcement：先拆旧再挂新，返回精确成败（调用方决定记录策略）。
   *  Skill 侧已收敛为 snapshot patch 单通道（0.5.5 移除 stub 层）——enforce 只管工具 restrict。 */
  const enforce = (agent: Agent, sid: string, want?: DenialSet): EnforceResult => {
    // 0.5.5 修复 H4：先读旧记录再 detach——旧实现先删后读，failCount 恒 1，退避成死代码
    const prevRecord = applied.get(sid)
    detach(sid)
    // S6 冻结语义：want 可由调用方注入（冻结基准 / 显式对齐的当前值），缺省 = 当前 effective
    const w = want ?? effective(sid)
    if (w.deniedTools.length === 0) {
      pruneFailures(sid, new Set())
      enforceChecks.delete(sid) // 无禁用项 = 没有可自检的对象，旧的核对结果作废
      return { attempted: 0, okTools: 0, partial: false, failures: [], absentOk: [] }
    }
    const result: EnforceResult = { attempted: w.deniedTools.length, okTools: 0, partial: false, failures: [], absentOk: [] }
    const disposers: Array<() => void> = []
    // 0.9.0（PTC 根适配）：PTC 程序入口 run_code 是宿主**保留名** —— tools.restrict() 明确拒绝
    //   （dsh-tools/src/index.ts:281-283「cannot name reserved PTC program entry "run_code";
    //    restrict the tools programs call instead」）。混进 deny 名单会让整批 restrict 抛错、
    //   连带真实工具一起被降级成逐名尝试。⇒ 提前摘出并明确报「不可禁用」，不静默吞掉。
    const reserved = w.deniedTools.filter((n) => n === PTC_PROGRAM_ENTRY)
    const denyable = w.deniedTools.filter((n) => n !== PTC_PROGRAM_ENTRY)
    // 工具 deny：按 **agent 作用域视图** 过滤（V2-3：全局视图看不到 preset 层工具，
    // 会把 pwsh/read/grep 等真实内置工具误当幽灵丢掉）。
    // 未知名在 0.2.2-rc.5 会 throw——先滤掉当前不可见的，其余 batch restrict，
    // batch throw 再逐名降级。剩余失败按 V2-2 分类：永久失败不再重试。
    // 0.8.3（现网「专利」会话假警报）：可见集是 restrict **之后**的视图，MCP 工具又带连接生命周期——
    //   「不在可见集」≠「禁用失败」。对禁用操作而言工具不在会话集 = 模型本来就看不到 = 目的已达成。
    //   分桶（bucketDeniedTools）：可见 → 挂 restrict；不可见 → absent-ok（不入失败、不计数、不告警）；
    //   仅旧宿主（有 tools.view，能给 restrict 之前的继承面）明确否认名字存在时才维持 permanent。
    // 0.9.0（PTC 根适配）：PTC 会话里 getAll(agent) 只有程序入口 run_code —— 上面的 absent-ok
    //   规则会把**真实工具**全判成 absent-ok → deny 名单根本没进 restrict → 禁用静默失效。
    //   ⇒ PTC 根改走 PTC 口径（bucketDeniedToolsPtc）：作用域已知名集里的名字一律 enforce。
    const view = sessionToolView(agent)
    const known = new Set(view.tools.map((t) => t.name))
    const buckets = view.ptcRoot
      ? bucketDeniedToolsPtc(denyable, known, scopeKnownNames(agent))
      : bucketDeniedTools(denyable, known, inheritedToolNames(agent))
    const denyList = buckets.enforce
    result.absentOk = buckets.absentOk
    // 旧宿主：继承面里确实没有的名字 = 永久失败（该会话没有这个工具）
    for (const n of buckets.missing) {
      result.failures.push(classifyFailure(sid, n, known, 'not present in this session tool set'))
    }
    // 0.9.0：保留名（run_code）= 宿主永不支持禁用 → 明确报永久失败，不静默吞掉
    for (const n of reserved) {
      result.failures.push(classifyFailure(sid, n, known, 'reserved PTC program entry "run_code" cannot be restricted; restrict the tools programs call instead'))
    }
    let toolsOk = false
    try {
      // 0.8.1：denyList 为空（被禁名全部不在该会话工具集里）时不挂空 restrict——
      //   挂一个 deny 什么都没有的 restriction 没有意义，且旧宿主对空数组的行为未验证；直接视为本轮无工具可禁。
      if (denyList.length > 0) {
        const d = agent.ctx.tools.restrict({ deny: denyList })
        if (typeof d === 'function') {
          disposers.push(d)
        }
        toolsOk = true
      }
    } catch {
      trace(`restrict batch threw for ${sid}; falling back per-name`)
      for (const n of denyList) {
        try {
          const d = agent.ctx.tools.restrict({ deny: [n] })
          if (typeof d === 'function') disposers.push(d)
          toolsOk = true
        } catch (e) {
          trace(`restrict name ${n} threw for ${sid}: ${e}`)
          // V2-2：分类——名字不在已知集合 = 永久；否则连续失败达阈值 = 永久（不可禁面）
          result.failures.push(classifyFailure(sid, n, known, e))
        }
      }
    }
    result.okTools = toolsOk ? denyList.length : 0
    // 0.9.0：**运行时自检** —— 读回宿主的实际可见性（公开 getRegistration）与插件记录的禁用集比对。
    //   被禁的名字若在宿主里**仍然可见** = 禁用没有真正生效 → 绝不能显示为「已禁用」，
    //   必须经 enforceCheck 显式提示（面板告警条 + 状态行）。
    //   宿主没有 getRegistration（0.3.x 及更早）→ 自检不可用，不记结果（不谎报「已核对」）。
    if (typeof ctx.tools.getRegistration === 'function') {
      const check = compareEnforcement(denyable, (n) => {
        try {
          return probeRegistration(n, agent) !== undefined
        } catch (e) {
          // 0.9.0 补丁：探测失败 → 原样抛出 → compareEnforcement 记入 unverified（不计入 checked）
          trace(`getRegistration(${n}) failed during self-check: ${e}`)
          throw e
        }
      })
      enforceChecks.set(sid, { at: Date.now(), checked: check.checked, stillVisible: check.stillVisible, unverified: check.unverified })
      if (check.stillVisible.length > 0) {
        trace(`enforce(${sid}) self-check mismatch (still visible in host): ${check.stillVisible.join(',')}`)
      }
      if (check.unverified.length > 0) {
        trace(`enforce(${sid}) self-check unverified (host probe failed): ${check.unverified.join(',')}`)
      }
    } else {
      enforceChecks.delete(sid)
    }
    // V2-2：partial 只统计**暂时**失败（永久失败不再重试，不制造风暴）
    const temporary = result.failures.filter((f) => f.kind === 'temporary')
    result.partial = temporary.length > 0
    // 0.8.1（用户 2026-12-14 需求）：失败记录只保留「仍在当前禁用集」的名字——此前只在成功时逐名清除，
    //   用户取消勾选（不再禁用）的 permanent 记录会一直残留，/state 旧口径又把它们全部带上面板告警条
    //   （现网「0/0 内置」却刷 28 行告警，其中 5 行就是这种幽灵记录）。
    pruneFailures(sid, new Set(w.deniedTools))
    // 成功项与 absent-ok 项清除历史失败记录（仅本会话）——工具从「暂时失败」变为不在会话集时，
    //   旧的 temporary 记录不得继续留在告警条上
    const perSessionFailures = toolFailures.get(sid)
    if (perSessionFailures) {
      for (const n of denyList) if (!result.failures.some((f) => f.name === n)) perSessionFailures.delete(n)
      for (const n of result.absentOk) perSessionFailures.delete(n)
    }
    if (disposers.length > 0 || result.partial || result.absentOk.length > 0) {
      // 只在有成功挂载、有失败待重试或有 absent-ok 记账时记录；partial 标记让 sweep 永不短路（但降频，见 ensureApplied）。
      // 0.8.3：absent 记下 absent-ok 的名字——sweep 短路前检查它们是否重新出现在会话集（见 ensureApplied），
      //   一旦重现立刻 enforce，避免 MCP 重连后工具漏给模型而面板仍写「已禁用」。
      const failCount = result.partial ? ((prevRecord?.failCount ?? 0) + 1) : 0
      applied.set(sid, { disposers, key: w.deniedTools.join(','), partial: result.partial, failCount, lastFailAt: result.partial ? Date.now() : 0, absent: result.absentOk })
    } else {
      applied.delete(sid)
    }
    trace(`enforce(${sid}) tools=${result.okTools}/${result.attempted}${result.absentOk.length ? ` absent-ok=${result.absentOk.length}` : ''}${result.partial ? ' PARTIAL(will-retry)' : ''}${result.failures.length ? ` failures=${result.failures.map((f) => `${f.name}:${f.kind}`).join(',')}` : ''}`)
    return result
  }

  // ── 0.6.9：MCP 资源入口随「server 整体禁用」同步隐藏 ──────────────────────────────
  // 缺口（2026-11-29 用户实测）：某 MCP server 的工具被全部禁用后，模型仍知道它存在——
  //   ① 宿主 dsh-mcp-resources 往系统提示注入固定节「## MCP resource servers」，名单 =
  //      已注册资源 server，**不看工具是否被 restrict**；
  //   ② list_mcp_resources / list_mcp_resource_templates / read_mcp_resource 不带 mcp__ 前缀，
  //      不受工具禁用影响 → 模型可据此探测、读取该 server 的资源。
  // 修法（两条都走官方 seam；宿主缺任一能力 = 行为同 0.6.8，fail-open 不拦不藏）：
  //   ① 会话层注册**同名** systemPrompt 节遮蔽全局节（dsh-scope merge：近作用域覆盖远层）：
  //      名单节「mcp-resource-servers」= 原样调用全局节 text 取原文，**只改写末尾名单**；
  //      各 server 的 instructions 节「mcp:<server>」（dsh-mcp-client 注册）= 整体禁用时输出空。
  //   ② tools.guard 按 arguments.server 拒绝对整体禁用 server 的资源访问。
  // 「整体禁用」= 该会话里「已注册的 mcp__S__* 工具数 > 0 且可见数 = 0」，取自 tools.view(agent)
  // 的**实际可见性**（不看 store 期望值）→ 名单与工具清单在同一步变化，系统提示只变一次
  //（缓存：同类变化实测约 300–800 token，仅切换那一步）。
  // 没有任何 server 整体禁用的会话：不注册遮蔽节、不挂 guard（全局节原样透出，零开销）。
  // 遮蔽节与 guard 一经挂载即**常驻到 agent 销毁**（文本/判定每次现算）——不「先卸后挂」，
  // 规避同层同名节在异步 dispose 下的注册冲突；sync 本身幂等（已挂的子项直接跳过）。
  // ⚠ inject() 回调在 cordis 的 microtask 里执行：回调内 throw 不会传回调用方，只会被
  //   cordis 记成 logger.error——所以回调内部必须自己 try/catch 并落 maskFailAt 退避。
  const fullyDisabledServers = (agent: Agent): Set<string> | null => {
    // ① 旧宿主（dsh-tools <0.3）：tools.view(agent) → {visible, knownNames}（knownNames = 继承面，含被 restrict 隐藏的）
    const view = ctx.tools.view
    if (typeof view === 'function') {
      try {
        const v: ToolView = view.call(ctx.tools, agent)
        if (v?.knownNames && v?.visible) return computeFullyDisabled(v, MCP_RE)
      } catch (e) {
        trace(`tools.view threw in fullyDisabledServers: ${e}`)
        return null
      }
    }
    // ② 0.8.1（DSH 0.3.0-rc.1 适配）：tools.view 已移除 → 用 getAll(agent) 的可见集 ∪ 本插件对该会话的
    //   禁用集构造等价投影（projectToolView，见 derive.ts）。取不到 sid / 枚举 throw → null（fail-open）。
    const sid = normSid(String((agent as any).id ?? (agent as any).sessionId ?? ''))
    if (!sid) return null
    let visibleNames: string[]
    try {
      // 0.9.0（PTC 根适配）：用会话真实视图（PTC 根下 = 注册级探测结果），不用只有 run_code 的根视图——
      //   否则 PTC 会话里 MCP 工具「可见数=0」会被误判成「整组已禁用」（禁用没生效也显示成已隐藏）。
      visibleNames = sessionToolView(agent).tools.map((t) => t.name)
    } catch (e) {
      trace(`tools enumeration threw in fullyDisabledServers: ${e}`)
      return null
    }
    return computeFullyDisabled(projectToolView(visibleNames, wantFor(sid).deniedTools), MCP_RE)
  }

  type PromptSection = { text?: string | ((context: any) => string) }
  type PromptLayers = { merge(scope: unknown, pick: (layer: any) => Map<string, PromptSection>): Map<string, PromptSection> }
  /** 全局节定义（宿主 dsh-mcp-resources 注册的原文模板）；取不到 = null */
  const globalMcpSection = (): PromptSection | null => {
    const sp = (ctx as any).get?.('systemPrompt') as { layers?: PromptLayers } | undefined
    const layers = sp?.layers
    if (!layers || typeof layers.merge !== 'function') return null
    try {
      return layers.merge(undefined, (layer: any) => layer.sections).get(MCP_SECTION_NAME) ?? null
    } catch {
      return null
    }
  }

  /** 遮蔽节文本：以全局节原文为底，只把末尾名单里的整体禁用 server 剔除；全部剔除 → 整节消失。
   *  形状不符/解析失败 → 返回原文（宁可不遮蔽，也不往系统提示里写错字）。
   *  解析结果记入 lastMaskParse，供 /state.mcpResourceMask.listParsed 诊断（审查 F5：静默失效要可见）。 */
  const lastMaskParse = { ok: true, at: 0 }
  /** 名单解析是否仍然成功（15s 内有过一次组装才算数；没有记录时按成功处理） */
  const maskListParses = (): boolean => (Date.now() - lastMaskParse.at < 15000 ? lastMaskParse.ok : true)
  const maskSectionText = (fallbackAgent: Agent) => (context: any): string => {
    let raw: string
    try {
      const section = globalMcpSection()
      if (!section) return '' // 全局节不在（热重载瞬间/宿主移除）→ 输出空 = 与「没有这一节」等价
      raw = String(typeof section.text === 'function' ? section.text(context) : section.text ?? '')
    } catch {
      return ''
    }
    let hidden: Set<string> | null
    try { hidden = fullyDisabledServers(context?.scope ?? fallbackAgent) } catch { hidden = null }
    if (!hidden || hidden.size === 0) return raw
    // 阶段 0.5：名单改写半段抽到 derive.ts；诊断口径（lastMaskParse）留在此处——
    //   parsed=false 且 raw 非空 = 名单形状不认识（宿主改了措辞），可能漏剔 → /state 可见
    const { out, parsed } = filterMaskedSection(raw, hidden)
    lastMaskParse.ok = parsed || raw === ''
    lastMaskParse.at = Date.now()
    return out
  }

  type MaskRecord = { agent: Agent; guard?: () => void; section?: () => void; disposeInject?: () => void }
  const sessionMasks = new Map<string, MaskRecord>()
  const maskPending = new Set<string>()
  const maskFailAt = new Map<string, number>()
  const unmountMcpMask = (sid: string): void => {
    const prev = sessionMasks.get(sid)
    sessionMasks.delete(sid)
    maskPending.delete(sid)
    if (!prev) return
    // 先拆 inject fiber（宿主自己的 effect 链会依次跑节的 disposer），再兜底跑本地存的 disposer（幂等）
    try { prev.disposeInject?.() } catch { /* ignore */ }
    for (const d of [prev.guard, prev.section]) { try { d?.() } catch { /* scope 已销毁 */ } }
    trace(`mcp resource mask unmounted for ${sid}`)
  }

  /** 把「该会话应有的资源遮蔽状态」同步到实际挂载。幂等、可每 2s 调用：
   *  快速路径 = 从未挂载且本会话没禁过任何 mcp__ 工具 → 立即返回；
   *  已挂载 → guard / 节各自「有则跳过」（0.6.9 审查 F1：此前无守卫，每 2s 多挂一个 guard
   *  + 一次必 throw 的同名节注册，throw 发生在 cordis 的 microtask 里，本函数的 catch 够不着）。 */
  const syncMcpMask = (agent: Agent, sid: string, want: DenialSet): void => {
    const prev = sessionMasks.get(sid)
    if (!prev && !want.deniedTools.some((n) => n.startsWith('mcp__'))) return
    if (prev && prev.agent !== agent) unmountMcpMask(sid) // 会话重开 / agent 实例更换
    if (maskPending.has(sid)) return // 节注册进行中
    let hidden: Set<string> | null
    try { hidden = fullyDisabledServers(agent) } catch { hidden = null }
    if (!hidden || hidden.size === 0) return // 无整体禁用：常驻节/guard 每次现算名单，无需卸载
    if (Date.now() - (maskFailAt.get(sid) ?? 0) < MASK_RETRY_MS) return // 注册失败退避
    const agentCtx = (agent as any).ctx
    if (!agentCtx || typeof agentCtx.inject !== 'function') return
    const rec = sessionMasks.get(sid) ?? { agent } // 已挂 guard 但节缺失（systemPrompt 服务曾不可用）→ 只补节
    // ① 执行拦截（独立于系统提示：即使节注册不了，工具层仍然挡住）
    if (!rec.guard) {
      const guardFn = (agentCtx.tools as ToolsService | undefined)?.guard
      if (typeof guardFn === 'function') {
        try {
          const d = guardFn.call(agentCtx.tools, (exec: { name: string; arguments?: any; agent?: unknown }) => {
            if (!MCP_RESOURCE_TOOLS.has(exec?.name)) return undefined
            const server = exec?.arguments?.server
            if (typeof server !== 'string' || !server) return undefined
            let nowHidden: Set<string> | null
            try { nowHidden = fullyDisabledServers((exec.agent as Agent) ?? agent) } catch { nowHidden = null }
            if (!nowHidden || !nowHidden.has(server)) return undefined
            // 文案与宿主 dsh-mcp-resources.request() 的「unavailable」口径一致：
            // 不向模型确认「这个 server 存在但被关了」（审查 F6：那等于反向泄底）
            return `MCP resource server "${server}" is unavailable in this agent's scope.`
          })
          rec.guard = typeof d === 'function' ? d : (): void => {}
          if (!rec.section) sessionMasks.set(sid, rec)
        } catch (e) {
          maskFailAt.set(sid, Date.now())
          trace(`mcp resource guard failed for ${sid}: ${e}`)
          return
        }
      }
    }
    // ② 系统提示节遮蔽（名单节 + 各整体禁用 server 的 instructions 节）
    if (rec.section) return
    const sp = (ctx as any).get?.('systemPrompt') as SystemPromptService | undefined
    if (!sp || typeof sp.section !== 'function' || typeof sp.getSectionOrder !== 'function' || !globalMcpSection()) {
      maskFailAt.set(sid, Date.now())
      trace(`mcp resource mask unavailable for ${sid} (no systemPrompt service / no global section) — guard only`)
      sessionMasks.set(sid, rec)
      return
    }
    maskPending.add(sid)
    const isHiddenNow = (context: any): Set<string> | null => {
      try { return fullyDisabledServers(context?.scope ?? agent) } catch { return null }
    }
    const mountSection = (scoped: any, name: string, text: (context: any) => string): (() => void) | undefined => {
      const d = scoped.systemPrompt.section({ name, order: scoped.systemPrompt.getSectionOrder('MCP_SERVERS'), interpolate: false, text }) as unknown
      return typeof d === 'function' ? (d as () => void) : undefined
    }
    try {
      const disposeInject = agentCtx.inject(['systemPrompt'], (scoped: any) => {
        maskPending.delete(sid)
        const disposers: Array<() => void> = []
        try {
          // ②a 名单节：原文剔除整体禁用的 server（全剔 → 整节消失）
          const d1 = mountSection(scoped, MCP_SECTION_NAME, maskSectionText(agent))
          if (d1) disposers.push(d1)
          // ②b instructions 节：宿主 dsh-mcp-client 给每个 server 注册 `mcp:<server>` 节（审查 F3：
          //     只遮名单节时，被禁 server 的 `### MCP server: <name>` + 自述仍逐字进系统提示）。
          //     这里**为当前已存在的 mcp:* 节都注册同名遮蔽**（常驻），文本按当下可见性现算：
          //     整体禁用 → ''（宿主 renderPrompt 会丢弃空节）；否则 → 原文。
          const globalLayers = (sp as any).layers as PromptLayers | undefined
          const serverSections = globalLayers && typeof globalLayers.merge === 'function'
            ? [...globalLayers.merge(undefined, (layer: any) => layer.sections).entries()].filter(([n]) => typeof n === 'string' && n.startsWith(MCP_SERVER_SECTION_PREFIX))
            : []
          for (const [name, section] of serverSections) {
            const rawText = (context: any): string => {
              try { const s = section as PromptSection; return String(typeof s.text === 'function' ? s.text(context) : s.text ?? '') } catch { return '' }
            }
            const server = name.slice(MCP_SERVER_SECTION_PREFIX.length)
            const d2 = mountSection(scoped, name, (context: any): string => {
              const now = isHiddenNow(context)
              return now && now.size > 0 && now.has(server) ? '' : rawText(context)
            })
            if (d2) disposers.push(d2)
          }
          rec.section = (): void => { for (const d of disposers) { try { d() } catch { /* scope 已销毁 */ } } }
          sessionMasks.set(sid, rec)
          maskFailAt.delete(sid)
          trace(`mcp resource mask mounted for ${sid} hidden=[${[...(hidden as Set<string>)].sort().join(',')}] sections=${disposers.length}`)
        } catch (e) {
          // 某个节注册失败（如与热重载残留的旧 fiber 同层同名）：已成功的照常生效，失败的 30s 后重试
          for (const d of disposers) { try { d() } catch { /* ignore */ } }
          maskFailAt.set(sid, Date.now())
          trace(`mcp resource mask section failed for ${sid}: ${e}`)
          sessionMasks.set(sid, rec)
        }
        return (): void => {
          rec.section = undefined
          if (sessionMasks.get(sid) === rec && !rec.guard) sessionMasks.delete(sid)
        }
      }) as unknown as { dispose?: () => Promise<unknown> } | undefined
      // inject() 返回 Object.create(fiber) 对象（非函数）——dispose 是原型上的方法（审查 F2：
      // 此前按 typeof === 'function' 判断，卸载回调是死代码 → 热重载不清理）。
      if (disposeInject && typeof disposeInject.dispose === 'function') {
        const disposeFiber = (): void => { try { void Promise.resolve(disposeInject.dispose!()).catch(() => { /* ignore */ }) } catch { /* ignore */ } }
        rec.disposeInject = disposeFiber
        // 插件卸载/热重载：主动拆掉挂在 agent 层的 fiber（agent 销毁时宿主会自动拆，但热重载时 agent 还活着）
        ctx.effect(() => {
          return (): void => {
            disposeFiber()
            unmountMcpMask(sid)
          }
        }, 'dsh-skillmcp-gate: mcp resource mask')
      }
    } catch (e) {
      maskPending.delete(sid)
      maskFailAt.set(sid, Date.now())
      trace(`mcp resource mask section failed for ${sid}: ${e}`)
      sessionMasks.set(sid, rec)
    }
  }

  /** 幂等懒执行：deny 未变且上次无 partial 才短路。partial 永不短路（0.5.1 修复 M-1），
   *  但连续失败 5 次后进入 30s 降频退避（0.5.2 修复 W6 重试风暴；0.5.5 修复 H4 使其真实可达）。
   *  返回本轮执行结果（null = 短路或执行抛错） */
  const ensureApplied = (agent: Agent, rawSid: string): EnforceResult | null => {
    const sid = normSid(rawSid)
    if (!sid) return null
    // S6 冻结语义：目标集优先取冻结基准——全局默认改动不再被 sweep 追进活会话
    const want = wantFor(sid)
    const wantKey = want.deniedTools.join(',')
    const prev = applied.get(sid)
    let result: EnforceResult | null = null
    // 0.8.3：上次记为 absent-ok 的名字一旦重新出现在会话可见集（MCP 重连 / 宿主补注册）→ 不短路，
    //   本轮立刻 enforce 把它禁掉（否则工具漏给模型，而面板徽标仍是「已禁用」）
    const reappeared = !!prev && prev.absent.length > 0 && absentReappeared(prev.absent, visibleToolNames(agent)).length > 0
    if (reappeared || !(prev && !prev.partial && prev.key === wantKey)) {
      const backingOff = isBackingOff(prev, Date.now()) // 退避窗口（0.5.2 W6；语义抽至 derive.ts 可测）
      if (!backingOff) {
        try {
          result = enforce(agent, sid, want)
          // enforce 正常返回（含 early-return 空集）= 本轮应用的基准；异常路径不写，
          // 下轮 sweep 用同一基准重试（wantFor 无冻结时仍读当前 effective = 出生基准）
          frozen.set(sid, want)
        } catch (e) {
          trace(`ensureApplied(${sid}) failed: ${e}`)
        }
      }
    }
    // 0.6.9：资源入口遮蔽与 restrict 生命周期解耦——每次都过一遍 sync（快速路径极便宜）。
    // enforce 抛错也照常同步：此时旧 restrict 仍在位，可见性就是真实状态。
    try { syncMcpMask(agent, sid, want) } catch (e) { trace(`syncMcpMask(${sid}) failed: ${e}`) }
    return result
  }

  /** /set、/apply 的立即生效入口：agent live 则立即 enforce（保持「下一条消息生效」语义兜底）。
   *  0.5.5 修复 M-4：区分 session-not-found（无规则可应用）与 no-live-agent（有规则但无活会话）。
   *  S6：这是**显式对齐**路径——永远用当前 effective（不吃冻结基准），成功后刷新冻结基准。 */
  const applyToSession = (sessionId: string): { ok: boolean; reason?: string; result?: EnforceResult } => {
    const sid = normSid(sessionId)
    if (!sid) return { ok: false, reason: 'invalid-session-id' }
    const sessionEntryExists = Object.prototype.hasOwnProperty.call(store.sessions, sid)
    // 0.8.0 修复（存量缺陷，0.6.x 起就在）：放行（全清）时 /set 已删 store 条目（空 delta），
    //   effective 亦为空 → 旧判据在此提前返回 session-not-found → **enforce 从不执行 →
    //   detach 永不撤销上一次的 restrict → 被禁工具从该会话永久消失**（模型清单也没有），
    //   且 applied/frozen 残留使 sweep 永久短路，无法自愈。0.6.x 只测过「禁用生效」，
    //   「放行恢复」从未被验证，故一直未暴露。
    //   ⇒ 判据补第三分支：本会话还有 enforcement 在位（applied 有记录）→ 必须跑 enforce
    //   （内部先 detach 撤旧，再按当前（空）期望收敛）。
    const hasApplied = applied.has(sid)
    if (!sessionEntryExists && effective(sid).deniedTools.length === 0 && !hasApplied) return { ok: false, reason: 'session-not-found' }
    const agent = findAgent(sessionId)
    if (!agent) { trace(`applyToSession(${sid}) no-live-agent（将由 sweep/下一条消息接管）`); return { ok: false, reason: 'no-live-agent' } }
    const want = effective(sid)
    const result = enforce(agent, sid, want)
    frozen.set(sid, want) // 显式对齐 = 用户确认以此刻的全局+覆写为准
    // 0.8.4：对齐入口只改冻结基准、不写 store 不走 persist——会话层 shadow provider 的 list
    //   虽按新基准现算，但宿主目录缓存不失效就不重拉 → 模型侧仍看到旧技能目录（实证 S-C：
    //   面板徽标与模型实际清单分裂）。与 persist() 内调用同形；全局句柄幂等，多调无害。
    try { invalidateSkillCatalog?.() } catch { /* ignore */ }
    // 0.6.9：立即生效路径同样同步资源入口遮蔽（不等 2s sweep）
    try { syncMcpMask(agent, sid, want) } catch (e) { trace(`syncMcpMask(${sid}) failed after apply: ${e}`) }
    return { ok: true, result }
  }

  /** S6 显式对齐入口（设置页「应用到已打开的会话」）：把当前全局默认+各会话覆写
   *  应用到所有活会话并刷新其冻结基准。取代旧 applyAllLive（0.5.5 H3 的自动追平语义已废，
   *  全局默认变化不再自动波及活会话）；本函数只由用户显式触发，且冻结基准 ≡ 当前期望的
   *  会话直接跳过（不折腾 restrict，避免无谓的工具目录缓存失效）。 */
  const alignAllLive = (origList: () => Agent[]): { attempted: number; aligned: number; skipped: number; partial: number; failed: number } => {
    const summary = { attempted: 0, aligned: 0, skipped: 0, partial: 0, failed: 0 }
    try {
      for (const agent of origList()) {
        // 0.5.1：Agent 形状只有 id（0.2.2-rc.5 types.ts）
        const sid = normSid(String((agent as any).id ?? (agent as any).sessionId ?? ''))
        // 只处理可能有规则的会话：有 store 条目 / 全局有默认 / 已冻结过
        if (!(sid && (Object.prototype.hasOwnProperty.call(store.sessions, sid) || store.global.deniedTools.length || frozen.has(sid)))) continue
        const want = effective(sid)
        const frz = frozen.get(sid)
        if (frz && sameDenial(frz, want)) { summary.skipped += 1; continue }
        summary.attempted += 1
        try {
          const r = enforce(agent, sid, want)
          frozen.set(sid, want)
          try { syncMcpMask(agent, sid, want) } catch { /* 遮蔽同步失败不影响对齐本身 */ }
          if (r.partial) summary.partial += 1
          else summary.aligned += 1
        } catch {
          summary.failed += 1
        }
      }
    } catch { /* agents 服务不可用时静默 */ }
    // 0.8.4：同 applyToSession——对齐改变了活会话的 skill 生效集，循环结束后失效一次宿主
    //   目录缓存（全局句柄幂等；逐会话调用会放大宿主重扫成本，故只在循环外调一次）。
    try { invalidateSkillCatalog?.() } catch { /* ignore */ }
    return summary
  }

  // ── agents.get/list 包装（0.5.1：守卫防重复包装 + ctx.effect 可还原）────
  let origGet: ((id: string) => Agent | undefined) | null = null
  let origList: (() => Agent[]) | null = null
  try {
    const agentsSvc = ctx.agents as unknown as { get(id: string): Agent | undefined; list(): Agent[] } & Record<string, unknown>
    if ((agentsSvc as any).__gate_wrapped !== true) {
      ;(agentsSvc as any).__gate_wrapped = true
      origGet = agentsSvc.get.bind(agentsSvc)
      origList = agentsSvc.list.bind(agentsSvc)
      agentsSvc.get = (id: string): Agent | undefined => {
        const a = origGet!(id)
        if (a) { ensureSessionSkillProvider(a); ensureApplied(a, id) }
        return a
      }
      agentsSvc.list = (): Agent[] => {
        const all = origList!()
        for (const a of all) {
          const sid = normSid(String((a as any).id ?? ''))
          if (sid) { ensureSessionSkillProvider(a); ensureApplied(a, sid) }
        }
        return all
      }
      ctx.effect(() => {
        trace('agents.get/list wrapped (lazy enforcement active)')
        // 周期 sweep：partial 会话自动重试（0.5.1）
        const t = setInterval(() => { try { agentsSvc.list() } catch { /* ignore */ } }, 2000)
        try { agentsSvc.list() } catch { /* ignore */ }
        return (): void => {
          clearInterval(t)
          // 还原包装（0.5.1：热重载/卸载不再残留双层）
          try { agentsSvc.get = origGet! } catch { /* ignore */ }
          try { agentsSvc.list = origList! } catch { /* ignore */ }
          try { delete (agentsSvc as any).__gate_wrapped } catch { /* ignore */ }
          trace('agents.get/list restored')
        }
      }, 'dsh-skillmcp-gate: agents wrap + sweep')
    } else {
      trace('agents already wrapped by another instance — skip (guard)')
      ctx.logger?.warn?.(`[${SHORT}] agents service already wrapped — another instance active? Skipping wrap.`)
    }
  } catch (e) {
    trace(`agents wrap failed: ${e}`)
  }

  // agent/created 兜底（信封/直读两种形状兼容为一个 handler；宿主在 agent carrier 派发，
  // 根层可达性依赖广播语义——主通道是 get/list 包装，此通道仅锦上添花）
  ;(ctx as any).on('agent/created', (payload: any) => {
    try {
      const agent = payload?.agent ?? payload
      const sid = String(agent?.id ?? agent?.session?.id ?? '')
      if (sid && typeof agent?.ctx === 'object') ensureApplied(agent, sid)
    } catch { /* ignore */ }
  })

  // ── HTTP API（client UI 消费；同源 fetch，无 CORS 需求）──────────

  const json = (res: any, code: number, body: unknown): void => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(body))
  }

  // ── API 信任门（0.5.5 修复 H1：DSH 不给插件路由套认证，route owner 自管）──
  // 浏览器侧：Origin/Referer 必须同 authority + 拒绝跨站 sec-fetch-site + 写请求强制
  // application/json（堵 text/plain simple request 的 CSRF 通道）。
  // 0.8.2 起这是**第二道**门：第一道是宿主连接准入（requestAdmission，验 Host/Origin 围栏 +
  // 浏览器 cookie / API 凭证），无凭证的本机脚本在准入层已被拒。本层保留作纵深防御——
  // 不看凭证，只看浏览器标记头；两道门任一不过即 403。绑定非 loopback 不受支持（DSH 自身也拒绝 0.0.0.0）。
  const sameAuthority = (urlStr: unknown, hostHeader: string): boolean => {
    try { return new URL(String(urlStr)).host === hostHeader } catch { return false }
  }
  // 0.9.1：回环 authority 判定——只认 127.0.0.1 / localhost / [::1]（可带端口）。
  // 其余一律不算回环（192.168.x.x / evil.example / 127.0.0.1.evil.com / 127.0.0.1@evil.com）。
  const isLoopbackAuthority = (hostHeader: string): boolean => {
    try {
      const hostname = new URL(`http://${hostHeader}`).hostname.toLowerCase()
      return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'
    } catch { return false }
  }
  const requestTrusted = (req: any): boolean => {
    const hostHeader = String(req.headers?.host ?? '')
    if (!hostHeader) return false
    const secFetchSite = String(req.headers?.['sec-fetch-site'] ?? '').toLowerCase()
    if (secFetchSite === 'cross-site') return false
    // ── 0.9.1：dsh-remote-mobile 1.12.4 网关转发形态 ──
    // 网关（lib/gateway/server.js）恒定注入 x-original-host = 原始浏览器 Host（L424），
    // 并把发往核心的 Host 改写为内部回环权威源 127.0.0.1:3080（L425 / L462 / L493 / L521）。
    // 无 Origin 的同源 GET（fetch 的常态）**只**改写 Host，Referer 仍保留外部地址（L520-525），
    // 于是「Referer 的 authority == Host」必然不成立 → 旧的信任门把合法远程流量判成异源 403。
    // 放行条件（须同时满足，缺一仍按原口径判定）：
    //   ① Host 是本机回环——请求确实落在本机监听端口上（外部地址不得自封 authority；
    //      因此 x-original-host 存在而 Host 非回环时一律 403）。
    //   ② Sec-Fetch-Site === same-origin——浏览器禁止脚本伪造的请求头；跨站/第三方/缺失照旧拒。
    //   ③ x-original-host 存在且非空——确证是网关转发（网关恒注入该头）。
    // 满足时，Origin（非 'null'）与 Referer 的 authority 允许匹配 Host **或** x-original-host
    // （成对改写与只改写 Host 两种网关形态都覆盖）。其余一切请求判定一字未改。
    const originalHost = String(req.headers?.['x-original-host'] ?? '').trim()
    if (originalHost && !isLoopbackAuthority(hostHeader)) return false
    const gatewayMode = originalHost !== '' && isLoopbackAuthority(hostHeader) && secFetchSite === 'same-origin'
    const trustedAuthority = (urlStr: unknown): boolean =>
      sameAuthority(urlStr, hostHeader) || (gatewayMode && sameAuthority(urlStr, originalHost))
    const origin = req.headers?.origin
    if (origin !== undefined && origin !== 'null' && !trustedAuthority(origin)) return false
    const referer = req.headers?.referer
    if (referer !== undefined && !trustedAuthority(referer)) return false
    return true
  }

  /** 读 body。编码化错误：超限 throw BodyTooLargeError（→413）；非法 JSON throw Error('invalid JSON body')（→400） */
  class BodyTooLargeError extends Error {}
  const readBody = async (req: any): Promise<any> => {
    const chunks: Buffer[] = []
    let total = 0
    const MAX = 2 * 1024 * 1024 // 2MB 上限（0.5.1）
    for await (const c of req) {
      total += (c as Buffer).length
      if (total > MAX) throw new BodyTooLargeError('request body too large')
      chunks.push(c as Buffer)
    }
    try {
      // 0.5.5：剥 UTF-8 BOM 再解析；空 body 视为 {}（由上层 scope 校验给出可读错误）
      const raw = Buffer.concat(chunks).toString('utf8')
      const clean = raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw
      const parsed = JSON.parse(clean || '{}') as unknown
      // 0.5.2 修复 P1：null/数组/原始值等非对象 body 归一为 {}（属性访问不再 throw 500）
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
      return parsed
    } catch (e) {
      if (e instanceof BodyTooLargeError) throw e
      throw new Error('invalid JSON body')
    }
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: API_PREFIX,
    handler: async (req: any, res: any, peer?: unknown) => {
      let route = ''
      try {
        // ── 宿主准入（0.8.2）：第一道门。宿主 connection 服务判定请求来源与凭证；
        //    未准入的请求在此终止，不进任何业务分支（含 /set /apply /apply-all 写路由）。
        const rejection = requestAdmission(ctx.get('connection'), req, peer)
        if (rejection !== undefined) {
          trace(`admission rejected ${req.method} ${req.url}: ${rejection}`)
          return json(res, rejection, { error: rejection === 401 ? 'unauthorized' : rejection === 503 ? 'authentication unavailable' : 'forbidden' })
        }
        // ── 信任门（0.5.5 修复 H1）：跨站/异源请求一律 403 ──
        if (!requestTrusted(req)) return json(res, 403, { error: 'cross-origin request rejected' })
        // 写请求强制 application/json（堵 text/plain simple request CSRF 通道）
        if (req.method === 'POST') {
          const ct = String(req.headers?.['content-type'] ?? '').toLowerCase()
          if (!ct.startsWith('application/json')) return json(res, 415, { error: 'content-type must be application/json' })
        }
        // URL 构造入 try（0.5.1：畸形 url 不再悬挂连接）
        const url = new URL(req.url ?? '/', 'http://local')
        route = url.pathname.slice(API_PREFIX.length)
        if (req.method === 'GET' && (route === '/state' || route === '')) {
          // 与 /set 同键：registry 键带 session- 前缀、store 键是裸 uuid
          const rawSessionId = url.searchParams.get('sessionId') ?? ''
          const sessionId = normSid(rawSessionId)
          // cwd 一律宿主自算（0.5.1：删除 query cwd 参数——无消费方且构成任意目录探测面）
          // 0.6.9：改用 sessionCwd（会话工作区）——此前传字符串给 workingDirectory.get() 恒 throw，
          //   落到 process.cwd()（3080 上 = ~/.dsh），面板只看得到 bundled skill。
          const liveAgent = findAgent(rawSessionId)
          const cwd = sessionCwd(rawSessionId)
          // 0.8.0：插件提供方映射（进程级缓存；旧宿主/缺服务 → 空 → 全部按内置显示）
          const installedPlugins = await installedPluginNames()
          const toolOwners = await toolOwnerMap()
          // 0.9.0（PTC 根适配）：会话工具清单取**会话真实视图**——PTC 根下 getAll(agent) 只有程序入口
          //   run_code，用它列面板会既列不出真实工具、又把 run_code 当成工具列出来。
          const liveView = liveAgent
            ? sessionToolView(liveAgent)
            : { tools: toolViewFor(undefined), ptcRoot: false, complete: true }
          const tools: Array<{ name: string; kind: 'mcp' | 'builtin'; server: string; tool: string; description: string; owner?: string }> = liveView.tools.map((t) => {
            const m = MCP_RE.exec(t.name)
            return m
              ? { name: t.name, kind: 'mcp' as const, server: m[1], tool: m[2], description: t.description ?? '' }
              : { name: t.name, kind: 'builtin' as const, server: '', tool: t.name, description: t.description ?? '', owner: toolOwners[t.name] }
          }).sort((a, b) => (a.server === b.server ? a.name.localeCompare(b.name) : a.server.localeCompare(b.server)))
          // 技能清单：provider snapshot + 磁盘扫描兜底合并（source 沿用兜底标注）
          // 0.8.0：透传候选 provider/source（skill 归属插件判定用；判定规则见 installedPluginNames 注释）
          let skills: Array<{ name: string; description?: string; provider: string; source: string }> = []
          let skillsComplete = true
          const seen = new Set<string>()
          try {
            // 0.8.0：先预热 name→provider 登记（TTL 缓存内零扫描成本）——shadow 回填数据源
            try { await knownSkillNames() } catch { /* 登记不可用 → 回填跳过 */ }
            const snap = await ctx.skills.snapshot(liveAgent ? { cwd, scope: liveAgent as object } : { cwd })
            for (const sk of snap.skills) {
              seen.add(sk.name)
              let provider = String((sk as any).provider ?? 'unknown')
              // 0.8.0 修复：被禁 skill 的胜出候选是本插件会话层 shadow（provider=dsh-skillmcp-gate-session），
              //   原始 provider 被近层覆盖 → 从多视图登记回填，避免禁用中的插件 skill 从「插件」组漂移进 Skill 组
              if (provider === SKILL_GATE_PROVIDER_SESSION) provider = nameProviderUniverse.get(sk.name) ?? provider
              skills.push({ name: sk.name, description: sk.description, provider, source: String((sk as any).source ?? 'unknown') })
            }
            for (const dsk of scanSkillDirs(cwd, dshHome)) {
              if (!seen.has(dsk.name)) { seen.add(dsk.name); skills.push({ name: dsk.name, description: dsk.description, provider: 'filesystem', source: 'disk-scan' }) }
            }
            skillsComplete = snap.complete
          } catch (e) {
            skills = scanSkillDirs(cwd, dshHome).map((d) => ({ name: d.name, description: d.description, provider: 'filesystem', source: 'disk-scan' }))
            for (const dsk of skills) seen.add(dsk.name)
            skillsComplete = false
            ctx.logger?.warn?.(`[${SHORT}] skills snapshot failed (disk fallback): ${e}`)
          }
          // 0.6.9（终验观察 2）：无活会话时（设置页 / 会话暂不活）并入技能名全集——全局层看不到
          //   只注册在 preset 层的 skill（dsh-doc 等），设置页因此无法全局禁用它们。
          if (!liveAgent) {
            try {
              for (const [name, description] of await knownSkillNames()) {
                if (!seen.has(name)) { seen.add(name); skills.push({ name, description, provider: 'filesystem', source: 'known-set' }) }
              }
            } catch { /* 全集不可用 → 保留基础清单 */ }
          }
          skills.sort((a, b) => a.name.localeCompare(b.name))
          const mcpServers = [...new Set(tools.filter((t) => t.kind === 'mcp').map((t) => t.server!))]
          const sidKey = sessionId
          const session = sidKey && Object.prototype.hasOwnProperty.call(store.sessions, sidKey) ? store.sessions[sidKey] : null
          // 0.5.5 修复 L5：applied 只序列化诊断字段（disposers 是函数，JSON 后恒 null 无信息量）
          const ap = sessionId ? (applied.get(sessionId) ?? null) : null
          const appliedSummary = ap ? { key: ap.key, partial: ap.partial, failCount: ap.failCount, lastFailAt: ap.lastFailAt, absentOk: ap.absent.length } : null
          // S6 冻结语义：live.stale = 活会话的冻结基准 ≠ 当前「全局默认+覆写」（面板据此提示可同步）
          const frz = sessionId ? (frozen.get(sessionId) ?? null) : null
          const live = sessionId
            ? { frozen: frz, stale: !!(frz && !sameDenial(frz, effective(sessionId))) }
            : { frozen: null, stale: false }
          // V2-2：失败分类（永久失败 = 该会话工具集里没有 / 不可禁；暂时失败 = 稍后重试）
          const relevantNames = new Set<string>(effective(sessionId).deniedTools)
          const perSessionFailures = sessionId ? (toolFailures.get(sessionId) ?? new Map<string, ToolFailure>()) : new Map<string, ToolFailure>()
          // 0.8.1：只报「当前仍在禁用集」的失败项——已生效/已不再禁用的项绝不进告警条
          const failures = [...perSessionFailures.values()]
            .filter((f) => relevantNames.has(f.name))
            .map((f) => ({ name: f.name, kind: f.kind, reason: f.reason, fails: f.fails }))
          // V2-3 修复（rv2-ui 发现的中危）：被禁工具因 restrict 从清单消失 → 面板看不到 →
          //   下次「批量应用」的全量回写把它静默丢弃（用户无法看到/恢复已禁用项）。
          //   ⇒ /state 补回「已禁用但当前视图不可见」的条目（hidden 标记），UI 照常显示为已禁用。
          const toolNames = new Set(tools.map((t) => t.name))
          const effTools = effective(sessionId)
          // 0.9.0 补丁：本会话的生效自检结果（含 unverified = 探测失败、无法核对的名字）
          const selfCheck = sessionId ? (enforceChecks.get(sessionId) ?? null) : null
          const unverifiable = new Set(selfCheck?.unverified ?? [])
          for (const deniedName of effTools.deniedTools) {
            if (toolNames.has(deniedName)) continue
            // 0.9.0：PTC 程序入口 run_code 是宿主保留名，**永不可禁用** → 不能标成「已禁用」，
            //   必须标成「不可禁用」，否则界面把没生效的禁用显示成了已生效。
            const reserved = deniedName === PTC_PROGRAM_ENTRY
            // 0.9.0 补丁：探测失败（宿主抛错）→ **无法核对**，绝不能写「已禁用（当前工具集中不可见）」——
            //   探测没成功 = 既没证明已生效，也没证明未生效。
            const description = reserved
              ? '不可禁用（PTC 程序入口）'
              : unverifiable.has(deniedName)
                ? '无法核对（宿主探测失败，禁用状态未知）'
                : '已禁用（当前工具集中不可见）'
            tools.push({ name: deniedName, kind: deniedName.startsWith('mcp__') ? 'mcp' : 'builtin', server: deniedName.startsWith('mcp__') ? (MCP_RE.exec(deniedName)?.[1] ?? '') : '', tool: deniedName.startsWith('mcp__') ? (MCP_RE.exec(deniedName)?.[2] ?? deniedName) : deniedName, description, owner: deniedName.startsWith('mcp__') ? undefined : toolOwners[deniedName] })
          }
          tools.sort((a, b) => (a.server === b.server ? a.name.localeCompare(b.name) : a.server.localeCompare(b.server)))
          const mcpServers2 = [...new Set(tools.filter((t) => t.kind === 'mcp').map((t) => t.server!))]
          // 0.6.9：MCP 资源入口遮蔽诊断。mcpHiddenServers = 该会话「工具全部不可见」的 server
          //（null = 宿主无 tools.view，无法判定 → fail-open）；mcpResourceMask = 遮蔽挂载状态
          let mcpHiddenServers: string[] | null = null
          if (liveAgent) { try { const h = fullyDisabledServers(liveAgent); mcpHiddenServers = h ? [...h].sort() : null } catch { mcpHiddenServers = null } }

          const maskRec = sessionId ? (sessionMasks.get(sessionId) ?? null) : null
          const mcpResourceMask = maskRec
            ? {
                guard: !!maskRec.guard,
                section: maskRec.section ? 'mounted' as const : (maskPending.has(sessionId) ? 'pending' as const : 'off' as const),
                // 名单解析是否成功（宿主改了措辞 → 名单节挂了但剔除失败；false = 遮蔽静默失效，取证用）
                listParsed: maskRec.section ? maskListParses() : null,
              }
            : null
          return json(res, 200, {
            sessionId,
            cwd,
            tools,
            skills,
            skillsComplete,
            mcpServers: mcpServers2,
            // 0.8.0：当前 profile 已装插件包名（client 端插件分组判定 + 旧宿主/缺服务 → 空）
            installedPlugins,
            global: store.global,
            session,
            applied: appliedSummary,
            live,
            failures,
            mcpHiddenServers,
            mcpResourceMask,
            // 0.9.0：生效自检结果（读回宿主实际可见性 vs 插件记录的禁用集）
            //   stillVisible 非空 = 禁用没真正生效 → 面板必须显式提示，不得显示为「已禁用」
            //   unverified 非空 = 探测失败 → 无法核对 → 面板显示「无法核对」，不得显示为「已禁用」
            enforceCheck: selfCheck,
            // 0.9.0：该会话的根是否是 PTC 程序根（true = 工具清单走注册级探测口径）
            ptcRoot: liveView.ptcRoot,
            // 0.9.0：工具清单是否完整（false = 宿主拿不到作用域级已知名集 → 面板提示「清单可能不完整」）
            toolListComplete: liveView.complete,
            // 0.5.5 修复 M-3：findAgent 兼容 registry 实际键 session-<uuid>（裸 uuid 不再恒 false）
            agentLive: sessionId ? !!findAgent(rawSessionId) : false,
            sessionsIndex: Object.fromEntries(
              Object.entries(store.sessions).map(([k, v]) => [k, { tools: v.deniedTools.length, skills: v.deniedSkills.length }]),
            ),
          })
        }
        if (req.method === 'POST' && route === '/set') {
          let body: any
          try {
            body = await readBody(req)
          } catch (e: any) {
            if (e instanceof BodyTooLargeError) return json(res, 413, { error: 'request body too large (max 2MB)' })
            // 0.5.5 修复 L1：非法 JSON 不再伪装成 scope 错误
            return json(res, 400, { error: String(e?.message ?? e) })
          }
          // 0.5.2 修复 W4：scope 显式白名单——未知值 400，不再静默降级为 session 写入
          const scope = body.scope === 'global' ? 'global' : body.scope === 'session' ? 'session' : null
          if (!scope) return json(res, 400, { error: `unknown scope: ${JSON.stringify(body.scope ?? null)} (expect "global" | "session")` })
          const sessionId = normSid(String(body.sessionId ?? ''))
          if (scope === 'session') {
            // 0.5.5 修复 L1/H2：缺失/超长/非法字符/保留键分别报因；保留键（constructor 等）直接拒绝
            if (!sessionId) return json(res, 400, { error: 'sessionId required for session scope' })
            if (isReservedKey(sessionId)) return json(res, 400, { error: 'sessionId is a reserved key' })
            if (sessionId.length > SID_MAX_LEN) return json(res, 400, { error: `sessionId too long (max ${SID_MAX_LEN} chars)` })
            if (!SID_RE.test(sessionId)) return json(res, 400, { error: 'invalid sessionId (chars limited to [A-Za-z0-9._-], must not start with -)' })
          }
          // 0.5.5 修复 M1：字段可选语义——缺省 = 保持该字段现值（tools-only 调用方不再抹掉 skills 禁用）
          // V2-1：新增 released* 字段（session scope = 本会话放行；global scope = 全局默认放行）
          const hasT = Array.isArray(body.deniedTools)
          const hasS = Array.isArray(body.deniedSkills)
          const hasRT = Array.isArray(body.releasedTools)
          const hasRS = Array.isArray(body.releasedSkills)
          const current = scope === 'global'
            ? store.global
            : (sessionId && Object.prototype.hasOwnProperty.call(store.sessions, sessionId) ? store.sessions[sessionId] : { deniedTools: [], deniedSkills: [], releasedTools: [], releasedSkills: [] })
          const nextTools = hasT ? normalizeSet(body.deniedTools) : [...current.deniedTools]
          const nextSkills = hasS ? normalizeSet(body.deniedSkills) : [...current.deniedSkills]
          const nextRelTools = hasRT ? normalizeSet(body.releasedTools) : [...(current.releasedTools ?? [])]
          const nextRelSkills = hasRS ? normalizeSet(body.releasedSkills) : [...(current.releasedSkills ?? [])]
          const knownSkills = new Set<string>()
          // 0.6.9：白名单清单按提交会话的工作区解析（与 /state 同源）；无会话上下文时退到进程目录
          const knownCwd = sessionCwd(typeof body.sessionId === 'string' ? body.sessionId : '')
          const knownAgent = typeof body.sessionId === 'string' ? findAgent(body.sessionId) : undefined
          // 0.6.9（终验观察 2）：白名单 = 技能名全集（目标会话视图 + 会话工作区磁盘扫描 + 全局层 ∪ preset 层 ∪ 其他活会话）
          //   ——白名单只会比 /state 展示清单更宽（0.5.3 N1 的教训是更窄会误杀真实名）。
          try { for (const n of (await knownSkillNames(knownAgent)).keys()) knownSkills.add(n) } catch { /* fail-open */ }
          try { for (const s of scanSkillDirs(knownCwd, dshHome)) knownSkills.add(s.name) } catch { /* ignore */ }
          if (hasS && nextSkills.length > 0) {
            // 0.5.3 修复 N1（0.5.2 回归）：白名单必须与 /state 展示清单同源
            // （snapshot + scanSkillDirs 合并）——两清单都为空时 fail-open 不过滤（可用性优先）。
            if (knownSkills.size > 0) {
              for (const n of nextSkills) if (!knownSkills.has(n)) trace(`ghost skill name stripped at entry: ${n}`)
              patchFilter(nextSkills, knownSkills)
            }
          }
          if (hasT && nextTools.length > 0) {
            // 0.5.5 修复 H5/M2：tools 侧同源白名单（与 /state tools 清单一致）——
            // 变体名/幽灵名在入口剥除，「禁不掉却显示已禁用」与 partial 重试风暴不再产生。
            // V2-3：白名单 = 全局视图 ∪ 目标会话 agent 视图 ∪ **所有活会话的 agent 视图**
            //   （否则非活会话/global scope 下 pwsh/read/grep 会被当幽灵剥掉 → 内置工具无法管控；
            //    rv2-api P0-2 根因）。
            const knownTools = await knownToolNames(sessionId)
            if (knownTools.size > 0) {
              for (const n of nextTools) if (!knownTools.has(n)) trace(`ghost tool name stripped at entry: ${n}`)
              patchFilter(nextTools, knownTools)
            }
            // 0.6.4 修复（E2E 四审 C6.5/C6.7）：released* 与 denied* 同一套入口白名单——
            //   此前 released* 不过滤，幽灵名/保留键名原样落盘（与 denied* 的防御不一致）。
            if (knownTools.size > 0) {
              for (const n of nextRelTools) if (!knownTools.has(n)) trace(`ghost tool name stripped from releasedTools: ${n}`)
              patchFilter(nextRelTools, knownTools)
            }
          }
          if (hasRT && nextRelTools.length > 0 && !(hasT && nextTools.length > 0)) {
            // 仅传 releasedTools 而未传 deniedTools 时也要过白名单（上面那段在 hasT 分支里）
            const knownTools = await knownToolNames(sessionId)
            if (knownTools.size > 0) patchFilter(nextRelTools, knownTools)
          }
          if (hasRS && nextRelSkills.length > 0) {
            if (knownSkills.size > 0) {
              for (const n of nextRelSkills) if (!knownSkills.has(n)) trace(`ghost skill name stripped from releasedSkills: ${n}`)
              patchFilter(nextRelSkills, knownSkills)
            }
          }
          // 0.6.8 修复（E2E 六审观察①「服务端陈旧放行记录」）：会话 scope 的放行项若已**不在全局禁用集**
          //   （全局已解禁）则无意义——留着会在全局**再次**禁用时继续覆盖，形成用户不知情的陈旧放行。
          //   清理：放行项 ∉ global.denied* 且 ∉ 本会话 denied* → 剔除（与客户端 rebase 的 H3 行为对齐）。
          if (scope === 'session') {
            const stillDeniedT = new Set([...store.global.deniedTools, ...nextTools])
            const stillDeniedS = new Set([...store.global.deniedSkills, ...nextSkills])
            for (let i = nextRelTools.length - 1; i >= 0; i -= 1) if (!stillDeniedT.has(nextRelTools[i])) nextRelTools.splice(i, 1)
            for (let i = nextRelSkills.length - 1; i >= 0; i -= 1) if (!stillDeniedS.has(nextRelSkills[i])) nextRelSkills.splice(i, 1)
          }
          const written: DenialSet = {
            deniedTools: nextTools,
            deniedSkills: nextSkills,
            releasedTools: nextRelTools,
            releasedSkills: nextRelSkills,
          }
          if (scope === 'global') {
            store.global = written
          } else {
            // 空 delta = 回归继承 → 删除会话条目
            if (nextTools.length === 0 && nextSkills.length === 0 && nextRelTools.length === 0 && nextRelSkills.length === 0) delete store.sessions[sessionId]
            else store.sessions[sessionId] = written
          }
          // 0.6.9：等落盘结束再响应，并把结果带回（persisted: ok|failed|timeout|skipped）——
          //   界面据此提示「已生效但未保存」，不再让写失败静默通过
          const persisted = await persist()
          if (scope === 'session') {
            const r = origGet ? applyToSession(sessionId) : { ok: false as const, reason: 'wrap-unavailable' }
            // 0.5.5 修复 L2：回显归一化后的生效键
            return json(res, 200, { ok: true, scope, sessionId, applied: r, persisted })
          }
          // S6（2026-11-30 用户裁决）：全局默认只影响新会话，活会话保持冻结基准——
          // 不再自动追平（旧 applyAllLive 语义已废）。显式对齐入口：
          //   /apply-all（设置页「应用到已打开的会话」）/ /apply（面板「同步到当前默认」）
          return json(res, 200, { ok: true, scope, persisted, deferred: true })
        }
        if (req.method === 'POST' && route === '/apply') {
          let body: any
          try {
            body = await readBody(req)
          } catch (e: any) {
            if (e instanceof BodyTooLargeError) return json(res, 413, { error: 'request body too large (max 2MB)' })
            return json(res, 400, { error: String(e?.message ?? e) })
          }
          // 0.5.5 修复 M4：/apply 与 /set 同一套形态校验
          const sessionId = normSid(String(body.sessionId ?? ''))
          if (!sessionId) return json(res, 400, { error: 'sessionId required' })
          if (isReservedKey(sessionId)) return json(res, 400, { error: 'sessionId is a reserved key' })
          if (sessionId.length > SID_MAX_LEN) return json(res, 400, { error: `sessionId too long (max ${SID_MAX_LEN} chars)` })
          if (!SID_RE.test(sessionId)) return json(res, 400, { error: 'invalid sessionId (chars limited to [A-Za-z0-9._-], must not start with -)' })
          if (!origGet) return json(res, 503, { error: 'agents wrap unavailable' })
          return json(res, 200, { ok: true, sessionId, applied: applyToSession(sessionId) })
        }
        if (req.method === 'POST' && route === '/apply-all') {
          // S6 显式对齐入口（设置页「应用到已打开的会话」）：把当前全局默认+各会话覆写
          // 同步到所有活会话并刷新冻结基准。与 /set global 的区别：不落盘（store 已由 /set 写过），
          // 只做 enforcement 对齐；冻结基准 ≡ 当前期望的会话直接跳过。body 故意不收任何参数。
          if (!origList) return json(res, 503, { error: 'agents wrap unavailable' })
          const summary = alignAllLive(origList)
          return json(res, 200, { ok: true, applied: summary, partial: summary.partial > 0 })
        }
        return json(res, 404, { error: `unknown route ${req.method} ${route}` })
      } catch (e: any) {
        if (e instanceof BodyTooLargeError) return json(res, 413, { error: 'request body too large (max 2MB)' })
        ctx.logger?.warn?.(`[${SHORT}] api error: ${e?.stack ?? e}`)
        return json(res, 500, { error: String(e?.message ?? e) })
      }
    },
  }), `${SHORT}: api`)

  // ── V2-1：skill 管控迁移官方 SkillProvider seam ────────────────────
  // 官方 seam（dsh-skill 0.2.2-rc.5 已验证）：
  //   ① ctx.skills.registerProvider(create) → provider 落进「调用方 ctx 的 scope 层」
  //      （宿主文档：unscoped ctx → 全局层；带 scope 的 ctx → 该 scope 层）
  //   ② 候选按 name 合并：同层内 rank 小者胜（compareIndexedCandidates），
  //      跨层则「近作用域覆盖远作用域」（collectFresh：merged.set(name, entry)）
  //   ③ 模型侧技能目录 = snapshot.skills.filter(isModelInvocable)（dsh-tool-skill L226-229），
  //      skill 工具加载路径同样拒绝非 model-invocable（dsh-tool-skill L142-150）
  //   → 方案：用 rank=50 的 shadow 候选（同 name、modelInvocable=false）压过所有来源
  //     （project-dsh 100 / project-agents 200 / custom 300 / user-dsh 400 /
  //       user-agents 500 / bundled 600），模型既看不到该 skill，工具也拒绝加载。
  //   → 比 0.5.x 的 snapshot monkey-patch 更强：旧实现只在目录层过滤，
  //     模型若直接点名仍能用 skill 工具加载被禁 skill。
  //   ⚠ 0.6.1 修正（E2E 实测推翻初版假设）：**层内 rank 只在同一层内决胜**；跨层是
  //     「近作用域层按 name 整体覆盖远层」（collectFresh：merged.set(name, entry)），
  //     所以全局层 shadow 压不住作用域链里的真实 skill——禁用必须产出在**会话作用域层**。
  //     全局层 provider 仅对「无作用域的读取」（全局视图 / 无活会话）有意义。
  //   ⚠ candidate.provider 必须等于所属 provider 注册名（validateCandidate），
  //     否则整个技能目录列举 throw → agent 回合失败。
  // 旧宿主（无 registerProvider）退回 0.5.x 的 snapshot patch 兜底。
  const SKILL_GATE_PROVIDER = 'dsh-skillmcp-gate'
  const SKILL_GATE_PROVIDER_SESSION = 'dsh-skillmcp-gate-session'
  const SKILL_GATE_RANK = 50
  /** 宿主 skill 名文法（dsh-skill SKILL_NAME）：非法名不得进入 provider，否则整个 list() 校验失败 */
  const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
  const DISABLED_SKILL_DESC = '[disabled] 该 Skill 已被用户禁用（dsh-skillmcp-gate）'
  const disabledSkillContent = (name: string): string =>
    `# ${name}（disabled）\n\n该 Skill 已被用户禁用（dsh-skillmcp-gate）。不要尝试使用它；如任务需要该能力，请如实告知用户。`

  /** 禁用集合变更后让 registry 的目录缓存失效（否则模型侧仍看到旧目录） */
  let invalidateSkillCatalog: (() => void) | null = null
  /** 已挂载会话作用域 provider 的会话键 */
  const sessionSkillProviders = new Set<string>()

  const shadowCandidate = (name: string, provider: string): Record<string, unknown> => ({
    name,
    description: DISABLED_SKILL_DESC,
    invocation: { modelInvocable: false, userInvocable: false },
    source: 'custom',
    // 0.6.1 修复（E2E 阻断）：candidate.provider 必须等于**所属 provider 的注册名**
    //   （dsh-skill validateCandidate 要求相等，否则 throw 冒泡到 pre-step → 整个回合失败）。
    //   会话 provider 注册名是 dsh-skillmcp-gate-session，此前硬编码成全局名导致回合崩溃。
    provider,
    rank: SKILL_GATE_RANK,
    locator: { name },
  })
  const shadowDefinition = (candidate: any): Record<string, unknown> => ({
    name: candidate.name,
    description: candidate.description ?? DISABLED_SKILL_DESC,
    invocation: candidate.invocation ?? { modelInvocable: false, userInvocable: false },
    source: candidate.source ?? 'custom',
    provider: candidate.provider ?? SKILL_GATE_PROVIDER,
    content: disabledSkillContent(String(candidate.name)),
  })
  /** 依据禁用集合产出 shadow 候选（非法名跳过，保证 provider 永不让整个目录失败） */
  const shadowCandidatesFor = (names: readonly string[], provider: string): Array<Record<string, unknown>> => {
    const out: Array<Record<string, unknown>> = []
    for (const name of new Set(names)) {
      if (!SKILL_NAME_RE.test(name)) continue
      out.push(shadowCandidate(name, provider))
    }
    return out
  }

  const skillsAny = ctx.skills as any
  const providerCapable = typeof skillsAny?.registerProvider === 'function'

  if (providerCapable) {
    // 全局层 provider：**不产出任何 shadow**（0.6.3 修复 E2E 三审阻断）。
    // 演进史：0.6.0 全局层产 shadow → 真实 provider 也在全局层、shadow rank=50 同层胜出；
    //   0.6.1 会话层产 shadow（生效）；但会话放行只是「不产」→ 全局 shadow 仍在 → 放行无效；
    //   0.6.2 会话层对放行名产「还原候选」→ 目录恢复了，但还原候选得自己造 content，
    //   磁盘扫描拿不到 bundled skill（代码注册的 provider，如 dsh-office）→ 加载失败。
    // 正解：全局层**完全不遮挡**——所有禁用由会话层 provider（知道 sid）产出；
    //   放行 = 会话层对该名不产 shadow → 真实 skill 自然透出（无需造 content）。
    // 代价：无活会话的「冷读目录」（无 scope）不受禁用影响——那时也没有模型在用，可接受。
    // 保留本 provider 注册仅为持有 invalidate 句柄（禁用集变更时让目录缓存失效）。
    ctx.effect(() => {
      let control: any = null
      const dispose = skillsAny.registerProvider((c: any) => {
        control = c
        return {
          name: SKILL_GATE_PROVIDER,
          list: async (): Promise<Array<Record<string, unknown>>> => [],
          get: async (): Promise<Record<string, unknown> | undefined> => undefined,
        }
      })
      invalidateSkillCatalog = (): void => {
        try { control?.invalidate?.() } catch { /* ignore */ }
      }
      trace(`skill gate provider registered (official seam; shadows emitted from session layers only)`)
      return (): void => {
        invalidateSkillCatalog = null
        try { dispose() } catch { /* ignore */ }
        trace('skill gate provider unregistered')
      }
    }, 'dsh-skillmcp-gate: skill provider')  } else {
    // ── 兜底：旧宿主无 registerProvider → 保留 0.5.x 的 snapshot monkey-patch ──
    // 实测生效机制（0.2.2-rc.5）：agent-loop 把 agent 实例本身当 scope 传入，且 agent 携带 id
    // 字符串 → options.scope.id 命中。注意：这是未文档化实现巧合（ScopeKey 类型是 object），
    // DSH 升级后须回归验证「skill 禁用是否仍按会话过滤」。守卫防双实例重复包装（0.5.1）。
    trace('skills.registerProvider unavailable — falling back to snapshot patch')
    try {
      if (skillsAny.__gate_snapshot_patched !== true) {
        skillsAny.__gate_snapshot_patched = true
        const origSnapshot = skillsAny.snapshot.bind(skillsAny)
        skillsAny.snapshot = async (options: any) => {
          const result = await origSnapshot(options)
          try {
            const rawSid = String(options?.scope?.id ?? options?.scope?.session?.id ?? '')
            const sid = normSid(rawSid)
            if (!sid) return result
            const denied = wantFor(sid) // S6 冻结语义（0.5.1：包 try——畸形 store 不再打断宿主技能目录组装（fail-open））
            if (denied.deniedSkills.length === 0) return result
            const filtered = {
              ...result,
              skills: result.skills.filter((s: any) => !denied.deniedSkills.includes(s.name)),
            }
            trace(`snapshot filtered for ${sid}: ${result.skills.length} -> ${filtered.skills.length}`)
            return filtered
          } catch (e) {
            trace(`snapshot filter failed (fail-open): ${e}`)
            return result
          }
        }
        ctx.effect(() => {
          trace('skills.snapshot patched for per-session filtering (legacy fallback)')
          return (): void => {
            try { skillsAny.snapshot = origSnapshot } catch { /* ignore */ }
            try { delete skillsAny.__gate_snapshot_patched } catch { /* ignore */ }
            trace('skills.snapshot restored')
          }
        }, 'dsh-skillmcp-gate: snapshot patch')
      } else {
        trace('skills.snapshot already patched by another instance — skip (guard)')
      }
    } catch (e) {
      trace(`skills snapshot patch failed: ${e}`)
    }
  }

  /** 会话作用域 provider：让「会话级 skill 禁用」成为可能（官方 seam 的层覆盖语义）。
   *  agent.ctx 即 agent 的作用域 ctx（宿主：calling through agent.ctx scopes EFFECTS），
   *  在其上注入 skills 服务后注册 provider → 落进该 agent 的 scope 层，
   *  读取时近作用域覆盖全局层 → 仅该会话生效。 */
  const ensureSessionSkillProvider = (agent: Agent): void => {
    if (!providerCapable) return
    const sid = normSid(String((agent as any).id ?? (agent as any).sessionId ?? ''))
    if (!sid || sessionSkillProviders.has(sid)) return
    const agentCtx = (agent as any).ctx
    if (!agentCtx || typeof agentCtx.inject !== 'function') return
    try {
      const disposeInject = agentCtx.inject(['skills'], (scoped: any) => {
        const dispose = scoped.skills.registerProvider((c: any) => {
          return {
            name: SKILL_GATE_PROVIDER_SESSION,
            list: async (): Promise<Array<Record<string, unknown>>> => {
              // 会话层 = 该会话**最终生效**的禁用技能。
              // 0.6.3：禁用全部在会话层产出（全局层不再遮挡）——会话层是合并链最后一层，
              //   shadow（rank=50，同层胜出）覆盖任何来源的真实 skill；
              //   放行 = 本层对该名**不产 shadow** → 真实 skill（含 bundled）自然透出，无需造 content。
              // S6 冻结语义：wantFor = 冻结基准（活会话不追全局变化），新会话 = 当前 effective
              return shadowCandidatesFor(wantFor(sid).deniedSkills, SKILL_GATE_PROVIDER_SESSION)
            },
            get: async (candidate: any): Promise<Record<string, unknown>> => shadowDefinition(candidate),
          }
        })
        sessionSkillProviders.add(sid)
        trace(`session skill provider mounted for ${sid}`)
        return (): void => {
          try { dispose() } catch { /* ignore */ }
          sessionSkillProviders.delete(sid)
          trace(`session skill provider unmounted for ${sid}`)
        }
      })
      if (typeof disposeInject === 'function') {
        ctx.effect(() => {
          return (): void => {
            try { disposeInject() } catch { /* ignore */ }
            sessionSkillProviders.delete(sid)
          }
        }, 'dsh-skillmcp-gate: session skill provider')
      }
    } catch (e) {
      trace(`session skill provider failed for ${sid}: ${e}`)
    }
  }

  // 0.8.1：遮蔽能力判据随 tools.view 的移除更新——新宿主走 getAll + projectToolView，旧宿主走 view
  const maskCapable = typeof ctx.tools.view === 'function' || typeof (ctx.tools as any).getAll === 'function'
  ctx.logger?.info?.(`[${SHORT}] ready — store=${storeFile}${loaded.corrupted ? ' (PREVIOUS FILE QUARANTINED)' : ''}${providerCapable ? ' (skill gate: official provider seam)' : ' (skill gate: legacy snapshot fallback)'}${maskCapable ? ' (mcp resource mask: ready)' : ' (mcp resource mask: unavailable — tools.view/getAll missing)'}`)
}
