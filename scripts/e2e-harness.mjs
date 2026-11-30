#!/usr/bin/env node
/**
 * e2e-harness.mjs — L3 端到端测试骨架（方案 6.1–6.4）
 *
 * 职责：一次性搭好「假模型 + 全新 DSH profile + patch 叠加 + 运行实例 + Playwright」
 * 的完整环境，供各用例（T24 / T49–T51 / H1 / SC* / 回放）复用。
 *
 * 直接运行 = 冒烟用例（A4/A8 探针）：一轮假模型对话 + 断言工具清单到达 + 认证围栏。
 *
 * 前置（与 CI 一致）：
 *  - dist/ 下有本次构建的 dsh-skillmcp-gate-<version>.tgz（npm pack 产物）
 *  - 全局或 PATH 可用的 dsh CLI（CI: npm i -g @deepseek-ai/dsh@<钉版>）
 *  - playwright chromium 已安装（npx playwright install chromium）
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = path.resolve(__dirname, '..');
const TCS = process.env.FAKE_E2E_TMP || fs.mkdtempSync(path.join(os.tmpdir(), 'gate-e2e-'));

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { shell: process.platform === 'win32', encoding: 'utf8', ...opts });
  if (r.status !== 0) {
    throw new Error(`command failed (${r.status}): ${cmd} ${args.join(' ')}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
  }
  return r;
}

/** 找 dist 里最新的 dsh-skillmcp-gate-*.tgz */
export function findTgz(versionPref = null) {
  const distDir = path.join(SRC_ROOT, 'dist');
  const files = fs.readdirSync(distDir).filter((f) => /^dsh-skillmcp-gate-\d+\.\d+\.\d+\.tgz$/.test(f));
  if (files.length === 0) throw new Error('dist/ 下没有 npm pack 产物（先 npm pack）');
  if (versionPref) {
    const hit = files.find((f) => f === `dsh-skillmcp-gate-${versionPref}.tgz`);
    if (hit) return path.join(distDir, hit);
  }
  return path.join(distDir, files.sort().at(-1));
}

/** 起假模型服务，返回 { port, child, records }；extraEnv 传给子进程（SC 变体用） */
export async function startFakeModel(recordDir = path.join(TCS, 'fake-records'), extraEnv = {}) {
  const child = spawn(process.execPath, [path.join(__dirname, 'fake-model.mjs'), '--port', '0', '--record-dir', recordDir], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...extraEnv },
  });
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('fake-model 启动超时')), 15000);
    child.stdout.on('data', (d) => {
      const m = String(d).match(/FAKE_MODEL_PORT=(\d+)/);
      if (m) { clearTimeout(timer); resolve(Number(m[1])); }
    });
    child.on('exit', (code) => reject(new Error(`fake-model 提前退出 code=${code}`)));
  });
  return { port, child, recordDir, base: `http://127.0.0.1:${port}` };
}

/** GET /records —— 读取假模型已收到的请求摘要 */
export async function fakeRecords(fake) {
  const res = await fetch(`${fake.base}/records`);
  return res.json();
}

/** GET /records/<n> —— 读取第 n 个请求的全 body（验工具结果内容用） */
export async function fakeRequestDetail(fake, n) {
  const res = await fetch(`${fake.base}/records/${n}`);
  if (!res.ok) throw new Error(`fake-model 无请求记录 req-${n}（HTTP ${res.status}）`);
  return res.json();
}

/** 轮询等待假模型收到至少 n 个请求（回合多请求异步到达，工具卡片出现 ≠ 结果已回传） */
export async function waitForRecords(fake, min, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = await fakeRecords(fake);
    if (rows.length >= min) return rows;
    if (Date.now() > deadline) throw new Error(`等待假模型收到 ${min} 个请求超时（当前 ${rows.length}）`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

/**
 * 轮询等待「下标 ≥ since 且满足谓词」的假模型记录——断言只看指定时刻之后的
 * 请求。宿主会话标题生成请求（tools=0）与对话请求的到达顺序在慢 runner 上
 * 不稳定（CI run 46455112827：第 3 条恰为标题请求 → 裸 last 误断「tools=无」；
 * 按条数等又在首轮旧记录上误断），只有「时刻 + 谓词」语义是稳的。
 */
export async function waitForRecordAfter(fake, since, predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = await fakeRecords(fake);
    const hit = rows.slice(since).find(predicate);
    if (hit !== undefined) return { row: hit, total: rows.length };
    if (Date.now() > deadline) {
      throw new Error(`等待假模型新请求超时（自 #${since} 起无匹配，当前共 ${rows.length} 条）`);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

export async function fakeReset(fake) {
  await fetch(`${fake.base}/reset`, { method: 'POST' });
}

/** 在全新 home 装入插件 tgz；返回 home 路径。 */
export function prepareProfile({ homeDir = path.join(TCS, 'dsh-home'), tgzPath } = {}) {
  fs.mkdirSync(homeDir, { recursive: true });
  sh('dsh', ['plugin', '--profile', 'web', 'add', tgzPath], {
    env: { ...process.env, DSH_HOME: homeDir },
    timeout: 120000,
  });
  return homeDir;
}

/** 写 patch.yaml（〔F5〕顶层 YAML 数组 + id） */
export function writePatch({ fakePort, docsDir = path.join(TCS, 'docs'), file = path.join(TCS, 'patch.yaml') } = {}) {
  const mcpFixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp-fixture.mjs');
  const yaml = `# e2e patch —— 模型指向本地假模型服务
# 覆盖 dsh-base 默认模型路由（dsh-base/cordis.patch.yml L90-94 原值
# provider: deepseek-official / model: deepseek-flash；不覆盖则新会话回合
# Failed: MISSING_CREDENTIAL deepseek-official。patch 替换该行整块 config）。
- id: agent-default-model
  config:
    provider: fake
    model: fake-model
- id: llm-pi-ai
  config:
    providers:
      fake:
        # api 是 provider（route）级字段（profile schema L1061）；models 条目
        # 无 api/type 字段（会被剥掉）——route 不带 api 则报 INVALID_CONFIG
        # "needs an api"（实测 2026-11-30）
        api: openai-completions
        baseURL: http://127.0.0.1:${fakePort}/v1
        apiKeyEnv: FAKE_KEY
        models:
          - { id: fake-model, name: fake-model }
# 一个测试 MCP server（stdio fixture，2 个工具）——全新 profile 没有任何
# MCP server，gate 的 MCP 管控与工具清单断言都需要它（实测 2026-11-30）
- id: mcp-manager
  config:
    servers:
      e2e:
        transport: stdio
        command: node
        args: ['${mcpFixture.replaceAll(String.fromCharCode(92), '/')}']
# 默认工作区目录显式指定——Linux CI 的 ubuntu runner 没有 xdg-user-dir，
# 宿主解析 Documents 失败 → 默认工作区创建不了 → composer 呈「无工作区」
# 虚线卡片、contenteditable=false，输入框 selector 永远等不到
# （dsh-api-workspace-controller README：无 xdg-user-dir 的 Host 必须配置
# documentsDirectory；schema z.string() 可选，显式值优先于平台探测）
- id: workspace-controller
  config:
    documentsDirectory: '${docsDir.replaceAll(String.fromCharCode(92), '/')}'
`;
  fs.writeFileSync(file, yaml);
  return file;
}

/** --dump-config 零成本预检：假 provider 必须出现在合成树里 */
export function dumpConfigCheck({ homeDir, patchFile }) {
  const r = sh('dsh', ['--profile', 'web', '--patch', patchFile, '--dump-config'], {
    env: { ...process.env, DSH_HOME: homeDir },
    timeout: 60000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const out = r.stdout;
  const checks = [
    ['fake provider 存在', /fake/.test(out)],
    ['baseURL 注入', out.includes('/v1')],
    ['fake-model 注册', out.includes('fake-model')],
    ['默认模型路由覆盖', /provider:\s*fake/.test(out) && /model:\s*fake-model/.test(out)],
    ['MCP fixture server 注册', /e2e/.test(out) && out.includes('mcp-fixture')],
    ['openai-completions 类型', out.includes('openai-completions')],
  ];
  const bad = checks.filter(([, ok]) => !ok);
  if (bad.length > 0) {
    throw new Error(`dump-config 预检失败: ${bad.map(([n]) => n).join(', ')}`);
  }
  return true;
}

/** 起运行实例；返回 { port, token, url, child }。 */
export async function startDsh({ homeDir, patchFile, timeoutMs = 90000 }) {
  const child = spawn('dsh', ['--profile', 'web', '--patch', patchFile, '--port', '0', '--no-open'], {
    env: { ...process.env, DSH_HOME: homeDir, FAKE_KEY: 'fake-e2e-key' },
    shell: process.platform === 'win32',
    // unix 下独立进程组：stopDsh 用 process.kill(-pid) 杀整树（Windows 走 taskkill /T，无需 detached）
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const result = await new Promise((resolve, reject) => {
    let buf = '';
    const log = []; // 实例 stdout/stderr 环形缓冲（enforce/trace 诊断用）
    const timer = setTimeout(() => reject(new Error(`dsh web 启动超时；stdout 至今:\n${buf}`)), timeoutMs);
    const onData = (d) => {
      buf += String(d);
      for (const line of String(d).split('\n')) {
        if (line.trim()) log.push(line.trim());
      }
      if (log.length > 800) log.splice(0, log.length - 800);
      const m = buf.match(/dsh web: (https?:\/\/127\.0\.0\.1:(\d+)\/\?token=([^\s]+))/);
      if (m) {
        clearTimeout(timer);
        resolve({ url: m[1], port: Number(m[2]), token: m[3], log });
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`dsh 提前退出 code=${code}\n${buf}`)); });
  });
  return { ...result, child };
}

/** 杀掉实例进程树（Windows taskkill /T；unix 进程组）。 */
export function stopDsh(handle) {
  if (!handle?.child?.pid) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(handle.child.pid), '/T', '/F'], { shell: true });
    } else {
      try { process.kill(-handle.child.pid, 'SIGKILL'); } catch { handle.child.kill('SIGKILL'); }
    }
  } catch { /* 已退出 */ }
}

export function stopFake(fake) {
  try { fake?.child?.kill(); } catch { /* 已退出 */ }
}

/**
 * A8 最小可达性探针：无 token 必须 401（认证围栏），带 token 的页面必须可达。
 * 返回 { authWallOk, pageOk }。
 */
export async function probeReachable({ url, token, port }) {
  const noToken = await fetch(`http://127.0.0.1:${port}/`);
  const authWallOk = noToken.status === 401;
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const consoleMsgs = [];
    page.on('console', (m) => consoleMsgs.push(`${m.type()}: ${m.text()}`));
    page.on('pageerror', (e) => consoleMsgs.push(`pageerror: ${e?.message ?? e}`));
    await page.goto(`${url}`, { timeout: 30000, waitUntil: 'domcontentloaded' });
    // Preview Notice 弹窗先关掉再找输入框：Linux CI 实证弹窗开着时 Lexical 编辑器
    // contenteditable="false"（chatRound 因自带 dismiss 从不受影响；probe 原先没关——
    // Windows 时序侥幸通过，Linux 30s 超时）。见 20261130_restrict失效根因排查.md 附录
    await dismissPreviewNotice(page);
    try {
      await page.waitForSelector('textarea, [contenteditable="true"]', { timeout: 30000 });
    } catch (e) {
      // 失败取证（Linux 首跑）：截屏 + 控制台消息 + body 实际内容与选择器计数
      const shot = path.join(TCS, 'probe_fail.png');
      await page.screenshot({ path: shot }).catch(() => {});
      const counts = await page.evaluate(() => ({
        total: document.querySelectorAll('*').length,
        contenteditableAny: document.querySelectorAll('[contenteditable]').length,
        contenteditableTrue: document.querySelectorAll('[contenteditable="true"]').length,
        textarea: document.querySelectorAll('textarea').length,
        input: document.querySelectorAll('input').length,
        buttons: document.querySelectorAll('button').length,
        ceTags: [...document.querySelectorAll('[contenteditable]')].map((el) =>
          `${el.tagName.toLowerCase()} ce=${el.getAttribute('contenteditable')} cls=${String(el.className).slice(0, 40)}`
        ),
      })).catch(() => null);
      const bodyHtml = await page.evaluate(() =>
        document.body ? document.body.innerHTML.slice(0, 3000) : '<no body>'
      ).catch(() => '<eval failed>');
      const diag = [
        `waitForSelector 失败: ${e?.message ?? e}`,
        `DOM 计数: ${counts ? JSON.stringify(counts, null, 1) : '<eval failed>'}`,
        `console/pageerror（${consoleMsgs.length} 条，前 30）:`,
        ...consoleMsgs.slice(0, 30),
        'body.innerHTML 前 3000 字:',
        bodyHtml,
      ].join('\n');
      fs.writeFileSync(path.join(TCS, 'probe_fail_diag.txt'), diag);
      console.log(`[probe] 诊断已写入 ${TCS}/probe_fail_diag.txt；截图 ${shot}`);
      console.log(diag.slice(0, 1800));
      throw e;
    }
    return { authWallOk, pageOk: true };
  } finally {
    await browser.close();
  }
}

/** 全新 profile 首次打开会有 Preview Notice 弹窗（实测 2026-11-30），点 Continue 关掉。 */
export async function dismissPreviewNotice(page) {
  const btn = page.getByRole('button', { name: 'Continue' });
  try {
    await btn.click({ timeout: 5000 });
    await btn.waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
    return true;
  } catch {
    return false; // 没有弹窗（已有 profile 或已关过）
  }
}

/**
 * 一轮对话：输入消息 → 等回复文本出现。
 * （选择器纪律：role/文本锚点，不用类名〔F8〕；主输入框是 contenteditable div——
 * 全新 profile 实测，textarea 不存在，getByRole('textbox') 会先匹配侧栏搜索框）
 */
export async function chatRound(page, { message, expectText, timeoutMs = 60000 }) {
  await dismissPreviewNotice(page);
  const input = page.locator('[contenteditable="true"]').first();
  await input.click();
  await input.fill(message);
  await input.press('Enter');
  await page.getByText(expectText, { exact: false }).first().waitFor({ state: 'visible', timeout: timeoutMs });
  return true;
}

/** 在页面注入同几何特征的假任务条（〔F3〕A6 兜底主方案：fixed 底部全宽 + data-team-command） */
export async function injectTaskbar(page) {
  await page.evaluate(() => {
    const bar = document.createElement('div');
    bar.setAttribute('data-team-command', '');
    bar.textContent = '2 已完成 · 1 进行中 · 3 待处理';
    const s = bar.style;
    s.position = 'fixed';
    s.left = '0'; s.right = '0'; s.bottom = '0'; s.height = '36px';
    s.background = '#202124'; s.color = '#fff'; s.zIndex = '2147483647';
    s.display = 'flex'; s.alignItems = 'center'; s.justifyContent = 'center';
    s.font = '13px sans-serif';
    document.body.appendChild(bar);
  });
}

/** 建立「会话 + 右栏 + gate 面板已打开」的基线状态，返回 page */
export async function openGatePanel(browser, inst, { width = 1280, height = 720 } = {}) {
  const page = await browser.newPage({ viewport: { width, height } });
  await page.goto(inst.url, { timeout: 30000, waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);
  await dismissPreviewNotice(page);
  await chatRound(page, { message: '你好', expectText: '收到（fake-model）' });
  await page.mouse.click(width - 27, 29); // 右栏开关（右上角图标，非 button 元素）
  await page.waitForTimeout(1200);
  await page.getByText('Skill & MCP', { exact: false }).first().click();
  // 等 gate 面板打开。不能用「应用」按钮作标志——0.6.8 的按钮是吸底横条，
  // 无草稿时不渲染；面板搜索框（0.5.5+）两版都有
  await page.getByPlaceholder('搜索工具 / 技能', { exact: false }).first().waitFor({ state: 'visible', timeout: 10000 });
  return page;
}

/** 勾/取消勾单个工具行（按可见文本定位行容器里的 checkbox） */
export async function toggleTool(page, name) {
  const txt = page.getByText(name, { exact: true }).first();
  const row = txt.locator('xpath=ancestor::*[descendant::input[@type="checkbox"]][1]');
  await row.locator('input[type="checkbox"]').first().click();
}

/** 组合环境：假模型 + 全新 profile + patch + dsh 实例 + 浏览器。sc.cleanUp() 收尾全部 */
export async function startE2E({ tgzPath, fakeEnv = {}, viewport } = {}) {
  // 每个环境独立 home/recordDir：共享 home 时前一轮补丁 tgz 会留在 profiles/web 的
  // package.json/lockfile 里，该 tgz 被清理后下一轮 pnpm add 直接 ENOENT
  // （2026-11-30 SC5/SC6 稳定失败实证：SC3 的 sc3-patched.tgz 残留）；
  // 共享 recordDir 时 index.ndjson 跨环境累积，SC6 的请求计数断言被历史记录灌满（NOT-RED 实证）
  const uid = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const homeDir = path.join(TCS, `dsh-home-${uid}`);
  const fake = await startFakeModel(path.join(TCS, `fake-records-${uid}`), fakeEnv);
  const home = prepareProfile({ tgzPath: tgzPath ?? findTgz(), homeDir });
  const patchFile = writePatch({ fakePort: fake.port });
  const inst = await startDsh({ homeDir: home, patchFile });
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  let pageOpts = {};
  if (viewport) pageOpts = { viewport };
  return {
    fake, inst, browser, pageOpts, homeDir,
    async cleanUp() {
      await browser.close().catch(() => {});
      stopDsh(inst);
      stopFake(fake);
      // CI 留证：E2E_KEEP=1 时保留 homeDir（含 trace）与假模型记录目录，
      // 配合 FAKE_E2E_TMP 固定证据根目录供 upload-artifact 抓取
      if (process.env.E2E_KEEP === '1') {
        console.log(`[e2e] E2E_KEEP=1 保留证据：home=${homeDir} records=${fake.recordDir} tmp=${TCS}`);
        return;
      }
      fs.rmSync(homeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 });
      fs.rmSync(fake.recordDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 });
    },
  };
}

/** 挂 console/pageerror 捕获（SC5 与用例「console 干净」断言用），返回 { errors } */
export function attachConsoleCapture(page) {
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e?.message ?? e}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console.error: ${m.text()}`);
  });
  return { errors };
}

/**
 * T23+T24：最坏配置下面板「应用」按钮可见且点得中。
 * expectRed=true：在 0.6.8（按钮为列表末尾吸底横条）上运行——注入假任务条后
 * 点击应被拦截（Playwright hit-check），不拦截即用例失效（缺陷未复现）。
 */
export async function runT24({ tgzPath, expectRed = false } = {}) {
  const tgz = tgzPath ?? findTgz();
  const fake = await startFakeModel();
  const home = prepareProfile({ tgzPath: tgz });
  const patchFile = writePatch({ fakePort: fake.port });
  const inst = await startDsh({ homeDir: home, patchFile });
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  try {
    const page = await openGatePanel(browser, inst);
    await page.screenshot({ path: path.join(TCS, 't24_1_panel.png') });

    // 1) 勾掉 mcp__e2e__echo → 草稿产生 → 按钮亮起
    await toggleTool(page, 'echo');
    const applyBtn = page.locator('button', { hasText: '应用' }).first();
    // 0.6.9+：右上角常驻「应用（N）」；0.6.8：吸底横条「批量应用」（无计数）
    await applyBtn.filter({ hasText: expectRed ? '批量应用' : '应用（1）' }).waitFor({ state: 'visible', timeout: 5000 });
    console.log(expectRed ? '[T24] 勾选 echo →「批量应用」横条出现 OK' : '[T24] 勾选 echo → 按钮亮「应用（1）」OK');

    // 2) T23：面板列表滚到最底 → 按钮 sticky 仍在视口内
    const listArea = page.getByText('内置工具', { exact: false }).first();
    await listArea.hover();
    await page.mouse.wheel(0, 4000);
    await page.waitForTimeout(400);
    const inVp = await (async () => {
      // 按钮中心点落在视口内即可（不用 @playwright/test 的 expect 断言，省依赖）
      const box = await applyBtn.boundingBox();
      if (!box) return false;
      const vp = page.viewportSize();
      const cy = box.y + box.height / 2;
      const cx = box.x + box.width / 2;
      return cy >= 0 && cy <= vp.height && cx >= 0 && cx <= vp.width;
    })();
    if (!inVp) throw new Error('T23 失败：滚到底后「应用」按钮不在视口内');
    console.log('[T23] 列表滚到底 → 按钮仍在视口 OK');

    // 3) A6：注入假任务条（底部 36px 全宽）
    await injectTaskbar(page);
    await page.screenshot({ path: path.join(TCS, 't24_2_taskbar.png') });

    // 4) T24：按钮必须仍点得中（Playwright click 自带命中检查）
    let clickErr = null;
    try {
      await applyBtn.click({ timeout: 8000 });
    } catch (e) {
      clickErr = e;
    }
    if (expectRed) {
      if (!clickErr) throw new Error('回放失效：0.6.8 上「应用」未被假任务条拦截——用例没有检出力');
      console.log('[T24] RED OK（0.6.8 复现）：点击被任务条拦截 →', String(clickErr.message).split('\n')[0]);
      return;
    }
    if (clickErr) throw new Error(`T24 失败：「应用」按钮点不中（被遮挡？）：${String(clickErr.message).split('\n')[0]}`);

    // 5) 应用结果：胶囊「✓ 已应用」可见
    await page.getByText('✓ 已应用', { exact: false }).first().waitFor({ state: 'visible', timeout: 8000 });
    await page.screenshot({ path: path.join(TCS, 't24_3_applied.png') });
    console.log('[T24] 点击命中 →「✓ 已应用」胶囊可见 OK');

    // 6) 生效验证：下一轮对话的模型工具清单不含 echo（其余不受影响）
    // 断言对象 = 点击「应用」之后到达的第一条 tools>0 请求（waitForRecordAfter）
    const n0 = (await fakeRecords(fake)).length;
    await chatRound(page, { message: '请待命', expectText: '收到（fake-model）' });
    const last = (await waitForRecordAfter(fake, n0, (r) => (r.tools?.length ?? 0) > 0)).row;
    const hasEcho = last.tools.includes('mcp__e2e__echo');
    const hasGetAnswer = last.tools.includes('mcp__e2e__get_answer');
    if (hasEcho || !hasGetAnswer) throw new Error(`禁用未生效：echo ${hasEcho ? '仍在' : ''}清单 / get_answer ${hasGetAnswer ? '丢失' : '在'}（tools=${last.tools.filter((t) => t.startsWith('mcp__')).join(',') || '无'}）`);
    console.log('[T24] 生效验证 OK：echo 已从模型工具清单移除，get_answer 保留');
  } finally {
    await browser.close();
    stopDsh(inst);
    stopFake(fake);
  }
  console.log(expectRed ? '[T24] RED RUN DONE（预期红，复现成功）' : '[T24] PASS');
}

// ---------------------------------------------------------------------------
// 直接运行 = 冒烟用例（阶段 3 验收第一格）
// ---------------------------------------------------------------------------
async function smoke() {
  console.log('[e2e] tmp dir:', TCS);
  const tgz = findTgz();
  console.log('[e2e] tgz:', tgz);

  const fake = await startFakeModel();
  console.log('[e2e] fake-model port:', fake.port);

  const home = prepareProfile({ tgzPath: tgz });
  console.log('[e2e] profile home:', home);

  const patchFile = writePatch({ fakePort: fake.port });
  dumpConfigCheck({ homeDir: home, patchFile });
  console.log('[e2e] dump-config 预检 OK');

  const inst = await startDsh({ homeDir: home, patchFile });
  console.log('[e2e] dsh url:', inst.url);

  const probe = await probeReachable(inst);
  if (!probe.authWallOk) throw new Error('认证围栏失效：无 token 未返回 401');
  if (!probe.pageOk) throw new Error('页面不可达');
  console.log('[e2e] 认证围栏 + 页面可达 OK');

  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  let ok = false;
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(inst.url, { timeout: 30000, waitUntil: 'domcontentloaded' });
    await chatRound(page, { message: '你好', expectText: '收到（fake-model）' });
    console.log('[e2e] 一轮对话 OK（回复含「收到（fake-model）」）');

    // 第二轮：CALL_TOOL 指令 → 假模型回 tool_calls → 宿主真实执行 fixture 工具。
    // UI 断言用工具名（工具结果文本折叠在卡片内，getByText 不可见——实测 2026-11-30）；
    // 执行结果的实质证据从假模型 req-4 的 tool 消息验（见下）。
    await chatRound(page, {
      message: 'CALL_TOOL mcp__e2e__echo {"text":"ping-e2e"}',
      expectText: 'mcp__e2e__echo',
    });
    console.log('[e2e] 工具调用轮 OK（界面出现 mcp__e2e__echo 工具卡片）');
    // 工具卡片出现 ≠ 结果已回传：宿主把 tool 结果发回模型是后一步，须等待
    const records = await waitForRecords(fake, 4);
    // 期望 4 个请求：主对话(36工具) / 标题(0工具) / CALL_TOOL轮 / 工具结果回传轮
    if (records.length !== 4) throw new Error(`假模型请求数=${records.length}，期望 4（主对话/标题/指令轮/结果轮）`);
    const [mainReq, , , resultReq] = records;
    if (mainReq.toolCount <= 0) throw new Error('主对话请求未带工具清单');
    // 工具执行实质证据：结果轮的 messages 里要有 role=tool 且内容含 echo 结果
    const detail = await fakeRequestDetail(fake, resultReq.n);
    const toolMsgs = (detail.body?.messages ?? []).filter((m) => m.role === 'tool');
    const echoed = toolMsgs.some((m) => JSON.stringify(m.content ?? '').includes('echo: ping-e2e'));
    if (!echoed) throw new Error(`宿主未把工具执行结果回传给模型（role=tool 消息缺 echo 结果；tool 消息数 ${toolMsgs.length}）`);
    // MCP fixture 的两个工具必须在清单里（gate 是管控插件，自身不往清单加工具；
    // 基线 = mcp__e2e__* 全暴露 + 内置工具在列）
    const missing = ['mcp__e2e__echo', 'mcp__e2e__get_answer'].filter((t) => !mainReq.tools.includes(t));
    if (missing.length > 0) throw new Error(`工具清单缺少 MCP fixture 工具: ${missing.join(', ')}；清单: ${mainReq.tools.join(', ')}`);
    console.log(`[e2e] 假模型记录 OK：4 请求（主对话 ${mainReq.toolCount} 工具/标题/指令轮/结果轮），工具真实执行且结果回传`);
    ok = true;
  } finally {
    await browser.close();
    stopDsh(inst);
    stopFake(fake);
  }
  console.log('[e2e] SMOKE PASS');
  if (!ok) process.exit(1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain && process.argv[2] === 'recon-panel') {
  // 侦察模式 2：打开 gate 面板，dump 右栏 tab 与面板结构（T24 用例选择器依据）
  const { chromium } = await import('playwright');
  const fake = await startFakeModel();
  const home = prepareProfile({ tgzPath: findTgz() });
  const patchFile = writePatch({ fakePort: fake.port });
  const inst = await startDsh({ homeDir: home, patchFile });
  console.log('[recon-panel] url:', inst.url);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await page.goto(inst.url, { timeout: 30000, waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(3000);
    await dismissPreviewNotice(page);
    await chatRound(page, { message: '你好', expectText: '收到（fake-model）' });
    console.log('[recon-panel] 会话已建立');
    // 2) 开右栏：右上角切换图标（非 button 元素，按坐标点）
    await page.mouse.click(1253, 29);
    await page.waitForTimeout(1200);
    await page.screenshot({ path: path.join(TCS, 'recon_panel.png') });
    console.log('[recon-panel] screenshot:', path.join(TCS, 'recon_panel.png'));
    const chipCount = await page.getByText('Skill & MCP', { exact: false }).count();
    console.log('[recon-panel] "Skill & MCP" 出现次数:', chipCount);
    // 3) 点入口卡片 → 打开 gate 面板
    await page.getByText('Skill & MCP', { exact: false }).first().click();
    await page.waitForTimeout(1500);
    await page.screenshot({ path: path.join(TCS, 'recon_panel_open.png') });
    console.log('[recon-panel] screenshot:', path.join(TCS, 'recon_panel_open.png'));
    // 4) dump 面板按钮与 checkbox
    const btns = await page.locator('button').all();
    const lines = [];
    for (const b of btns) {
      const t = (await b.innerText().catch(() => '')).trim().replace(/\s+/g, ' ').slice(0, 40);
      const box = await b.boundingBox().catch(() => null);
      if (t && box) lines.push(`BTN [${Math.round(box.x)},${Math.round(box.y)} ${Math.round(box.width)}x${Math.round(box.height)}] ${t}`);
    }
    console.log(lines.join('\n'));
    const cbs = await page.locator('input[type="checkbox"]').count();
    console.log('[recon-panel] checkbox 数:', cbs);
  } finally {
    await browser.close();
    stopDsh(inst);
    stopFake(fake);
  }
} else if (isMain && process.argv[2] === 't24') {
  // T23+T24 绿模式（当前构建）
  runT24({}).catch((err) => {
    console.error('[T24] FAIL:', err?.message ?? err);
    process.exit(1);
  });
} else if (isMain && process.argv[2] === 't24-red') {
  // T24 先红模式：0.6.8 tgz（缺陷：应用按钮被任务条压住）
  const tgzPath = process.argv[3];
  if (!tgzPath || !fs.existsSync(tgzPath)) throw new Error(`需要 0.6.8 tgz 路径参数：node scripts/e2e-harness.mjs t24-red <path-to-0.6.8.tgz>`);
  runT24({ tgzPath, expectRed: true }).catch((err) => {
    console.error('[T24-RED] FAIL:', err?.message ?? err);
    process.exit(1);
  });
} else if (isMain) {
  smoke().catch((err) => {
    console.error('[e2e] SMOKE FAIL:', err?.message ?? err);
    process.exit(1);
  });
}
