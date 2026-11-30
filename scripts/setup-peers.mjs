#!/usr/bin/env node
/**
 * 把宿主 peer 类型包 junction 进 node_modules/@deepseek-ai/，供 tsc / vitest 解析。
 * 私有 peer 包（@deepseek-ai/cordis、schemastery、dsh-llm、dsh-tools 等）不在公共 registry，
 * pnpm 无法安装；类型由宿主 checkout 或全局安装的 dsh 提供。
 * 优先级：DSH_CHECKOUT 环境变量 → `npm root -g` 全局 dsh 的嵌套 node_modules → 全局 @deepseek-ai 目录。
 * （CI build job 走第二条路径，对应 v0.2 §6.2 的 DSH_CHECKOUT 修法。）
 * 幂等：已是正确 junction 则跳过。
 */
import { existsSync, readdirSync, mkdirSync, rmSync, symlinkSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { execSync } from 'node:child_process'

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const WANT = ['cordis', 'schemastery', 'dsh-llm', 'dsh-tools', 'dsh-type-meta']
const destBase = join(ROOT, 'node_modules', '@deepseek-ai')

function candidates() {
  const list = []
  if (process.env.DSH_CHECKOUT) {
    list.push(join(process.env.DSH_CHECKOUT, 'node_modules', '@deepseek-ai'))
    list.push(process.env.DSH_CHECKOUT) // checkout 仓库根若自带 node_modules 布局
  }
  try {
    const globalRoot = execSync('npm root -g', { encoding: 'utf8' }).trim()
    list.push(join(globalRoot, '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai'))
    list.push(join(globalRoot, '@deepseek-ai'))
  } catch { /* npm 不可用时跳过 */ }
  return list
}

let srcBase = null
for (const c of candidates()) {
  if (c && existsSync(join(c, 'cordis'))) { srcBase = c; break }
}
if (!srcBase) {
  console.error('::error::setup-peers: 找不到 @deepseek-ai peer 包来源（DSH_CHECKOUT 或全局 dsh 安装）。先 `npm i -g @deepseek-ai/dsh` 或设 DSH_CHECKOUT。')
  process.exit(1)
}
console.log(`setup-peers: source = ${srcBase}`)

mkdirSync(destBase, { recursive: true })
let linked = 0
for (const name of WANT) {
  const src = join(srcBase, name)
  const dest = join(destBase, name)
  if (!existsSync(src)) { console.log(`setup-peers: skip ${name}（来源没有）`); continue }
  if (existsSync(dest)) {
    try {
      const real = readFileSync(join(dest, 'package.json'), 'utf8')
      if (readFileSync(join(src, 'package.json'), 'utf8') === real) { linked++; continue }
    } catch { /* 无法比对则重建 */ }
    rmSync(dest, { recursive: true, force: true })
  }
  symlinkSync(src, dest, 'junction')
  linked++
  console.log(`setup-peers: linked ${name}`)
}
console.log(`setup-peers: ${linked}/${WANT.length} ok`)
