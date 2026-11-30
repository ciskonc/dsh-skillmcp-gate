#!/usr/bin/env node
/**
 * L0 产物自检（测试流程方案 v0.2 §3.2 / 阶段 1）。构建后、npm pack 前运行：
 *   node scripts/check-dist.mjs
 * 全部为机械判断（脚本规则，不靠 agent 能力）。任何一条失败 exit 1 并输出 ::error。
 * 检查组：
 *   A. lib 布局完整性（漏包拦截——本脚本存在的第一理由）
 *   B. manifest 静态检查（借鉴 bowenliang123/dsh-plugin-checker 一级检查）
 *   C. 密钥/本机路径泄漏扫描
 *   D. peer 依赖口径（contributing.md 警告项的回归锚）
 */
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const ROOT = join(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
let fail = 0
const bad = (msg) => { console.error(`::error::check-dist: ${msg}`); fail = 1 }
const ok = (msg) => console.log(`check-dist: ok — ${msg}`)

// ── A. lib 布局 ─────────────────────────────────────────────
const MUST_EXIST = [
  'lib/index.js', 'lib/client.js', 'lib/derive.js',
  'lib/types/index.d.ts', 'lib/types/derive.d.ts',
  'cordis.patch.yml', 'screenshots.json',
  'README.md', 'README_EN.md',
  'assets/screenshot-panel.png', 'assets/screenshot-groups.png',
  'assets/screenshot-draft-apply.png', 'assets/screenshot-settings.png',
]
for (const rel of MUST_EXIST) {
  if (existsSync(join(ROOT, rel))) ok(`exists ${rel}`)
  else bad(`missing ${rel}`)
}

// ── B. manifest 静态检查 ─────────────────────────────────────
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
if (pkg.name === 'dsh-skillmcp-gate') ok('package.name')
else bad(`package.name = ${JSON.stringify(pkg.name)}，期望 dsh-skillmcp-gate`)
if (typeof pkg.version === 'string' && /^\d+\.\d+\.\d+/.test(pkg.version)) ok(`version ${pkg.version}`)
else bad(`package.version 非 semver: ${pkg.version}`)
const dshMeta = pkg.dsh ?? {}
const patchField = dshMeta.bundle?.patch
if (typeof patchField === 'string') {
  if (existsSync(join(ROOT, patchField))) ok(`dsh.bundle.patch -> ${patchField}`)
  else bad(`dsh.bundle.patch 指向的文件不存在: ${patchField}`)
} else bad(`package.json 缺 dsh.bundle.patch 声明（got ${JSON.stringify(patchField)}）`)
if (dshMeta.client?.platform === 'web') ok('dsh.client.platform = web')
else bad(`package.json 缺 dsh.client.platform = web（got ${JSON.stringify(dshMeta.client?.platform)}）`)
for (const f of ['repository', 'license']) {
  if (pkg[f]) ok(`package.${f} present`)
  else bad(`package.json 缺 ${f} 字段`)
}

// ── C. 泄漏扫描（lib/ 全文）─────────────────────────────────
const LEAK_PATTERNS = [
  [/ah-[0-9a-f]{32,}/, '疑似 LLM API key（ah-…）'],
  [/C:\\\\?Users\\\\?[A-Za-z]/i, '本机 Windows 用户路径'],
  [/Desktop\\?agent/i, '本机工作区路径'],
  [/ghp_[A-Za-z0-9]{20,}/, '疑似 GitHub token'],
]
const files = []
;(function collect(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) collect(p)
    else if (/\.(js|json|yml)$/.test(e.name)) files.push(p)
  }
})(join(ROOT, 'lib'))
for (const p of files) {
  const text = readFileSync(p, 'utf8')
  for (const [re, label] of LEAK_PATTERNS) {
    if (re.test(text)) bad(`泄漏嫌疑（${label}）: ${relative(ROOT, p)}`)
  }
}
ok(`leak scan over ${files.length} files`)

// ── D. peer 依赖口径（contributing.md 警告项的回归锚）───────
// 本插件的 peer 是宿主子包（cordis/dsh-llm/dsh-tools/schemastery），不含 @deepseek-ai/dsh 本体；
// 0.5.4 的教训：>=0.0.1-rc <2 这类范围会静默排除 0.2.x-rc —— 每个 @deepseek-ai/* peer 范围必须显式覆盖 prerelease
const peers = pkg.peerDependencies ?? {}
// schemastery 是公开发布的常规包（^3.18.2 即可）；宿主子包（cordis/dsh-llm/dsh-tools）只发 prerelease，
// 0.5.4 的教训：>=0.0.1-rc <2 这类范围会静默排除 0.2.x-rc —— 必须显式覆盖 prerelease
const PRERELEASE_PKGS = new Set(['@deepseek-ai/cordis', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-tools'])
for (const [n, range] of Object.entries(peers)) {
  if (PRERELEASE_PKGS.has(n)) {
    if (/-rc|-alpha|-beta|-0(\s|$|\)|\|)/.test(String(range))) ok(`peer ${n} = ${range}（覆盖 prerelease）`)
    else bad(`peer ${n} = ${range} 不覆盖 prerelease（会静默排除 0.2.x-rc）`)
  }
}
for (const must of ['@deepseek-ai/cordis', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-tools', '@deepseek-ai/schemastery']) {
  if (must in peers) ok(`peer ${must} present`)
  else bad(`peerDependencies 缺 ${must}`)
}
if ('dsh-client-ui-slots' in peers) bad('幽灵 peer dsh-client-ui-slots 又出现了（web 前端内置模块非 npm 包，0.5.4 已移除）')
else ok('no ghost peer dsh-client-ui-slots')

process.exit(fail)
