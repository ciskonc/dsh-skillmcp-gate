import { chromium } from 'playwright';
import * as H from './e2e-harness.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
const CACHE = 'C:/Users/Gamer/Desktop/agent/05_CACHE/test-plan';
const recDir = path.join(CACHE, 'dev-fake-records');
fs.rmSync(recDir, { recursive: true, force: true });
const fake = await H.startFakeModel(recDir);
// patch yaml（复用 writePatch）
const patchPath = path.join(os.tmpdir(), `dev-fake-patch-${Date.now()}.yaml`);
H.writePatch ? null : null;
// writePatch 导出签名 (确认过 harness 有 export function writePatch)
const { writePatch } = H;
H.writePatch({ fakePort: fake.port, file: patchPath });
console.log('patch:', patchPath);
// 用 dev 自带 dsh 起第二实例（同一完整 profile）
const devHome = 'C:/Users/Gamer/Desktop/agent/01_PROJECTS/dsh-context-imports/dev/home';
const devDsh = 'C:/Users/Gamer/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/lib/bin.js';
const outLog = path.join(CACHE, 'dev-fake-dsh.log');
const out = fs.openSync(outLog, 'w');
const child = spawn(process.execPath, [devDsh, '--profile', 'web', '--patch', patchPath, '--port', '3083', '--no-open'], { env: { ...process.env, DSH_HOME: devHome, FAKE_KEY: 'fake-e2e-key' }, stdio: ['ignore', out, out], detached: true });
let url = '';
console.log('yaml 写后存在:', fs.existsSync(patchPath));
const t0 = Date.now();
while (Date.now() - t0 < 90000) {
  await new Promise((r) => setTimeout(r, 1000));
  const txt = fs.readFileSync(outLog, 'utf8');
  const m = txt.match(/dsh web: (https?:\/\/127\.0\.0\.1:(\d+)\/\?token=([^\s]+))/);
  if (m) { url = m[1]; break; }
  if (child.exitCode !== null) throw new Error('dsh 提前退出 ' + child.exitCode);
}
console.log('spawn 后 yaml 存在:', fs.existsSync(patchPath));
if (!url) throw new Error('启动超时');
console.log('url:', url);
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
try {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(4000);
  // Preview Notice 兼容
  try { await page.getByRole('button', { name: 'Continue' }).click({ timeout: 3000 }); } catch {}
  await page.keyboard.press('Control+Alt+n');
  await page.waitForTimeout(1500);
  // 第一轮：基线（larkFirst 在清单里？）
  const input = page.locator('[contenteditable="true"]').first();
  await input.click(); await input.type('请回复收到即可'); await input.press('Enter');
  await H.waitForRecords(fake, 1, 30000);
  const base = await H.fakeRecords(fake);
  const baseTools = base.filter((r) => r.toolCount > 0).pop()?.tools ?? [];
  const lark = baseTools.filter((t) => /^mcp__lark__/.test(t));
  console.log('基线: 总工具', baseTools.length, '· lark', lark.length, '· 首:', lark[0] ?? '(无)');
  if (!lark[0]) throw new Error('基线无 lark 工具');
  // 面板禁 lark[0]
  await page.mouse.click(1280 - 27, 29);
  await page.waitForTimeout(1200);
  await page.getByText('Skill & MCP', { exact: false }).first().click();
  await page.getByPlaceholder('搜索工具 / 技能').waitFor({ timeout: 15000 });
  const short = lark[0].replace(/^mcp__lark__/, '');
  // 大列表懒渲染：先搜索过滤让目标行真实挂载（dev 完整 profile 60+ 项实测）
  await page.getByPlaceholder('搜索工具 / 技能').fill(short);
  await page.waitForTimeout(800);
  // ancestor 轴必须相对文本元素（page.locator 从根出发 ancestor 恒空，实测 30s 超时）
  await page.getByText(short, { exact: true }).first().locator('xpath=ancestor::label[1]').click();
  const btn = page.locator('button', { hasText: /应用/ }).first();
  await btn.filter({ hasText: /应用（1）/ }).waitFor({ timeout: 5000 });
  await btn.click();
  await page.getByText('✓ 已应用').waitFor({ timeout: 8000 });
  console.log('已禁用:', lark[0]);
  await page.waitForTimeout(2500);
  // 第二轮：验证
  const input2 = page.locator('[contenteditable="true"]').first();
  await input2.click(); await input2.type('请再回复收到'); await input2.press('Enter');
  await page.waitForTimeout(15000);
  const recs = await H.fakeRecords(fake);
  const after = recs.filter((r) => r.toolCount > 0).pop()?.tools ?? [];
  const larkAfter = after.filter((t) => /^mcp__lark__/.test(t));
  console.log('第二轮: 总工具', after.length, '· lark', larkAfter.length);
  console.log(larkAfter.includes(lark[0]) ? '❌ lark[0] 仍在清单（restrict 未过滤回合）' : '✓ lark[0] 已从回合清单移除');
  await page.screenshot({ path: path.join(CACHE, 'dev-fake_final.png') });
} finally {
  try { await browser.close(); } catch {}
  H.stopDsh({ child });
  H.stopFake(fake);
  console.log("yaml 保留:", patchPath);
}











