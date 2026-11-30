#!/usr/bin/env node
// ---------------------------------------------------------------------------
// SC1–SC6 断言自检（v0.2 5.6 / 4.4-2）：每项注入一处受控缺陷，对应用例必须红。
// 「红」= 被注入缺陷的用例抛错；「NOT-RED」= 用例照常通过 = 该用例没有检出力。
// 全部 RED OK → exit 0；任何 NOT-RED → exit 1。
// 直接运行：node scripts/e2e-sc.mjs
// ---------------------------------------------------------------------------
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const H = await import('file://' + path.join(__dirname, 'e2e-harness.mjs').replace(/\\/g, '/'));

const results = [];

// 基础设施错误标志：环境起不来不是「用例红」，必须按 INFRA-FAIL 处理
// （2026-11-30 教训：SC1/2/5/6 首跑因 startE2E 漏传 tgz 全部假判 RED OK）
const INFRA_RE = /command failed|启动超时|提前退出|ECONNREFUSED|Preparation failed|no such file|ENOENT/;

async function sc(id, name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ id, name, verdict: 'NOT-RED', detail: '用例未变红——检出力缺失', ms: Date.now() - t0 });
  } catch (e) {
    const raw = String(e?.message ?? e);
    const msg = raw.split('\n')[0];
    if (INFRA_RE.test(raw)) {
      results.push({ id, name, verdict: 'INFRA-FAIL', detail: `基础设施错误被误判为红：${msg.slice(0, 90)}`, ms: Date.now() - t0 });
      console.error(`[SC] ${id} INFRA-FULL:\n${raw.slice(0, 3000)}`);
    } else {
      results.push({ id, name, verdict: 'RED OK', detail: msg.slice(0, 100), ms: Date.now() - t0 });
    }
  }
  const last = results[results.length - 1];
  console.log(`[SC] ${id} ${last.verdict} (${last.ms}ms) — ${last.detail}`);
}

await sc('SC1', '透明遮挡 → T24 点击命中红', async () => {
  const env = await H.startE2E({});
  try {
    const page = await H.openGatePanel(env.browser, env.inst);
    await H.toggleTool(page, 'echo');
    const btn = page.locator('button', { hasText: '应用' }).first();
    await btn.filter({ hasText: '应用（1）' }).waitFor({ timeout: 5000 });
    // 注入：盖住整个右栏的近透明浮层（opacity:0.05，肉眼难察觉但 Playwright 判其
    // visible → elementFromPoint 命中浮层 → hit-target check 拦截）。
    // ⚠ 必须大面积（整栏）而非仅盖按钮：面板 5s 轮询的布局微移会让按钮中心逃出
    // 小浮层边缘 → Playwright 重试穿透（2026-11-30 exp2–exp6 实证，小浮层不稳定）。
    // 纯 opacity:0 也不行——Playwright 对全透明元素豁免拦截判定（exp1 实证）。
    await page.evaluate(() => {
      const b = document.createElement('div');
      b.dataset.sc1 = '1';
      b.style.cssText = 'position:fixed;right:0;top:0;width:440px;height:760px;opacity:0.05;z-index:2147483647;';
      document.body.appendChild(b);
    });
    // T24 断言：点击必须命中按钮本体 → 被遮挡拦截 → 抛错 = 红
    await btn.click({ timeout: 5000 });
  } finally {
    await env.cleanUp();
  }
});

await sc('SC2', '按钮移出视口 → T23 视口断言红', async () => {
  const env = await H.startE2E({});
  try {
    const page = await env.browser.newPage(env.pageOpts);
    await page.goto(env.inst.url, { timeout: 30000, waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(3000);
    await H.dismissPreviewNotice(page);
    await H.chatRound(page, { message: '你好', expectText: '收到（fake-model）' });
    await page.mouse.click(1253, 29);
    await page.waitForTimeout(1200);
    await page.getByText('Skill & MCP', { exact: false }).first().click();
    const btn = page.locator('button', { hasText: '应用' }).first();
    await btn.waitFor({ state: 'visible', timeout: 10000 });
    // 注入：把按钮移出视口（模拟滚动失效/布局回归）
    await btn.evaluate((el) => {
      el.style.position = 'fixed';
      el.style.top = '-9999px';
      el.style.left = '-9999px';
    });
    // T23 视口断言（中心点口径，与 e2e-harness runT24 相同）
    const box = await btn.boundingBox();
    const vp = page.viewportSize();
    const inVp = !!box
      && box.y + box.height / 2 >= 0 && box.y + box.height / 2 <= vp.height
      && box.x + box.width / 2 >= 0 && box.x + box.width / 2 <= vp.width;
    if (inVp) return; // 断言没检出移位 → NOT-RED
    throw new Error('视口断言判红（期望行为）：按钮中心在视口外');
  } finally {
    await env.cleanUp();
  }
});

await sc('SC3', '胶囊 3s→300ms → T3 采样断言红', async () => {
  // 1) 制作补丁 tgz：lib/client.js 胶囊时长 3e3 → 3e2（模拟「提示一闪而过」回归）
  const src = H.findTgz();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sc3-patch-'));
  execFileSync('tar', ['-xzf', src, '-C', work]);
  const clientJs = path.join(work, 'package', 'lib', 'client.js');
  let code = fs.readFileSync(clientJs, 'utf8');
  const anchor = 'flashAppliedMsg = (msg, ms = 3e3)';
  if (!code.includes(anchor)) throw new Error(`SC3 前置失败：client.js 无锚串（构建产物变了？）`);
  fs.writeFileSync(clientJs, code.replace(anchor, 'flashAppliedMsg = (msg, ms = 3e2)'));
  const patched = path.join(work, 'sc3-patched.tgz');
  execFileSync('tar', ['-czf', patched, '-C', work, 'package']);
  // 2) 补丁包起环境 → 勾选 → 应用 → T3 连续采样胶囊可见窗口
  const env = await H.startE2E({ tgzPath: patched });
  try {
    const page = await H.openGatePanel(env.browser, env.inst);
    await H.toggleTool(page, 'echo');
    const btn = page.locator('button', { hasText: '应用' }).first();
    await btn.filter({ hasText: '应用（1）' }).waitFor({ timeout: 5000 });
    const pill = page.getByText('✓ 已应用', { exact: false }).first();
    await btn.click();
    let visibleMs = 0;
    const t0 = Date.now();
    for (;;) {
      const vis = await pill.isVisible().catch(() => false);
      if (vis) visibleMs = Date.now() - t0 + 60;
      if (Date.now() - t0 > 8000) break;
      if (!vis && visibleMs > 0) break; // 可见窗口结束
      await new Promise((r) => setTimeout(r, 60));
    }
    // T3 断言：胶囊可见 ≥ 1000ms（正常构建 3000ms）→ 300ms 补丁下必须红
    if (visibleMs >= 1000) return;
    throw new Error(`T3 采样判红（期望行为）：胶囊仅可见 ~${visibleMs}ms（<1000ms 阈值）`);
  } finally {
    await env.cleanUp();
    fs.rmSync(work, { recursive: true, force: true });
  }
});

await sc('SC4', '缺席断言无前置 → discipline 哨兵红', async () => {
  // 造一个只有「缺席断言」没有「前置含断言」的坏样本 → check-test-discipline R7 必须抓到
  const bad = path.join(__dirname, 'e2e-sc4-bad-sample.mjs');
  fs.writeFileSync(bad, '// SC4 红样：断言 echo 已从模型工具清单移除，但没有前置「清单非空」检查\n');
  try {
    let out = '';
    let code = 0;
    try {
      out = execFileSync(process.execPath, [path.join(__dirname, 'check-test-discipline.mjs')], { encoding: 'utf8', timeout: 30000 });
    } catch (e) {
      out = `${e.stdout ?? ''}${e.stderr ?? ''}`;
      code = e.status ?? 1;
    }
    if (/e2e-sc4-bad-sample/.test(out) && code !== 0) {
      throw new Error('哨兵判红（期望行为）：抓到无前置的缺席断言样本');
    }
  } finally {
    fs.rmSync(bad, { force: true });
  }
});

await sc('SC5', '注入 console.error → console 捕获断言红', async () => {
  const env = await H.startE2E({});
  try {
    const page = await env.browser.newPage(env.pageOpts);
    const cap = H.attachConsoleCapture(page);
    await page.goto(env.inst.url, { timeout: 30000, waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2000);
    // 注入：页面内 console.error 一次（模拟被测代码报错）
    await page.evaluate(() => console.error('SC5-INJECTED-ERROR'));
    if (cap.errors.length === 0) return; // 捕获没工作 → NOT-RED
    throw new Error(`console 捕获判红（期望行为）：${cap.errors[0]}`);
  } finally {
    await env.cleanUp();
  }
});

await sc('SC6', '记录器漏记一轮 → 请求计数断言红', async () => {
  // 注入：fake-model 漏记 req-2（FAKE_SC6_DROP 变体）→「一轮对话=2 条记录」计数断言必须超时红
  const env = await H.startE2E({ fakeEnv: { FAKE_SC6_DROP: '2' } });
  try {
    const page = await env.browser.newPage(env.pageOpts);
    await page.goto(env.inst.url, { timeout: 30000, waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(3000);
    await H.dismissPreviewNotice(page);
    await H.chatRound(page, { message: '你好', expectText: '收到（fake-model）' });
    await H.waitForRecords(env.fake, 2, 8000); // 漏记后只有 1 条 → 必须超时抛错
  } finally {
    await env.cleanUp();
  }
});

const bad = results.filter((r) => r.verdict !== 'RED OK');
console.log('\n[SC] 汇总：');
for (const r of results) console.log(`  ${r.id}  ${r.verdict.padEnd(8)}  ${r.name}`);
if (bad.length > 0) {
  console.error(`\n[SC] FAIL：${bad.length} 项未变红（检出力缺失）：${bad.map((b) => b.id).join(', ')}`);
  process.exit(1);
}
console.log('\n[SC] PASS：SC1–SC6 全部 RED OK（每条断言都有检出力）');
