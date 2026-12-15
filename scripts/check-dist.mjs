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
 *   E. engines.dsh 宿主兼容性（0.8.2 安全披露处置的回归锚：用宿主自己的判定函数）
 */
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'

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

// ── E. engines.dsh 宿主兼容性（0.8.2）────────────────────────────
// 背景：市场条目曾披露「engines.dsh 未限定」。宿主（dsh-app-boot，0.2.2-rc.5 与 0.3.0-rc.1 同）
// 的规则：engines.dsh 存在即单独决定安装/激活（dsh 系列 peer 不再参与），semver 用
// includePrerelease:true。本组直接调用宿主导出的 evaluatePluginCompatibility——不自写 semver，
// 判定与真实安装门禁逐字一致。
//   必须通过：CI 钉住的 DSH_PINNED（e2e 必需门禁实测）与 0.3.0-rc.1（现网 + dev 实例）
//   必须拒绝：0.2.0（从未实测；下限真的生效，而不是写了等于没写）
const engines = pkg.engines ?? {}
if (typeof engines.dsh === 'string' && engines.dsh.trim() !== '') ok(`engines.dsh = ${engines.dsh}`)
else bad(`package.json 缺 engines.dsh（0.8.2 安全披露处置：必须限定宿主下限）`)
const DSH_CHECKOUT = process.env.DSH_CHECKOUT ?? ''
if (!DSH_CHECKOUT) {
  bad('DSH_CHECKOUT 未设置——无法用宿主 evaluatePluginCompatibility 判定 engines.dsh（与 build.sh 同一环境变量）')
} else {
  let evaluate
  try {
    ;({ evaluatePluginCompatibility: evaluate } = await import(pathToFileURL(join(DSH_CHECKOUT, 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'lib', 'index.js')).href))
  } catch (e) {
    bad(`无法加载宿主 dsh-app-boot（${DSH_CHECKOUT}）: ${e?.message ?? e}`)
  }
  if (typeof evaluate === 'function') {
    const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
    const mustPass = [...new Set([process.env.DSH_PINNED, '0.3.0-rc.1'].filter((v) => typeof v === 'string' && v !== ''))]
    for (const runtime of mustPass) {
      const issue = evaluate(manifest, {}, runtime)
      if (issue === undefined) ok(`engines.dsh 通过宿主判定：dsh ${runtime}`)
      else bad(`engines.dsh 在 dsh ${runtime} 上被宿主拒绝：${JSON.stringify(issue.requirements)}（该宿主是实测支撑版本，必须通过）`)
    }
    const below = evaluate(manifest, {}, '0.2.0')
    if (below !== undefined) ok(`engines.dsh 拒绝从未实测的 dsh 0.2.0（下限生效）`)
    else bad('engines.dsh 让从未实测的 dsh 0.2.0 通过——下限写松了（当前插件的 schemas/getAll 回退未在该版本验证）')
  }
}

process.exit(fail)
