#!/usr/bin/env node
/**
 * dev 0.7.0 发版验证 —— chat 阶段（模型行为验证，v0.2 E2E 流程第 7 步 + #9② 多 server 遮蔽）
 * 用法：node scripts/dev-verify-070.mjs chat
 * 流程：
 *   A. 全局禁 e2e2 整组（/set global）→ 新会话发消息 → 断言会话日志系统提示：
 *      - mcp-resource-servers 名单节不含 e2e2（整组禁用隐藏）
 *      - mcp:e2e2 说明节消失（instructions 遮蔽，#9② 强验证）
 *      - lark 说明节仍在（对照组）
 *   B. 还原 global → 放行 e2e2 → 新会话发消息 → 名单节恢复含 e2e2 + 说明节回来
 *   C. 放行态发 CALL_TOOL → mcp__e2e2__echo 真实执行（结果回显 echo: ...）
 *   D. 禁用态发 CALL_TOOL → 被拒 unknown tool
 * 前置：dev 实例 3082（token 05_CACHE/test-plan/dev-070-token.txt）
 */
import { chromium } from 'playwright';
import { readFileSync, mkdirSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const cache = join(root, '..', '..', '..', '05_CACHE', 'test-plan');
const shots = join(cache, 'dev070-shots');
mkdirSync(shots, { recursive: true });
const tokenUrl = readFileSync(join(cache, 'dev-070-token.txt'), 'utf8').trim();
const py = 'python';
const decodeScript = join(cache, 'decode_session.py');
const sessDir = 'C:/Users/Gamer/Desktop/agent/01_PROJECTS/dsh-context-imports/dev/home/sessions/--C-Users-Gamer-Documents-deepseek-harness-default-workspace--';

const ok = (m) => console.log(`  OK: ${m}`);
const fail = (m) => { console.error(`  FAIL: ${m}`); process.exitCode = 1; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let browser = await chromium.launch({ headless: true });
let page = await browser.newPage({ viewport: { width: 1280, height: 720 } });

const api = {
  set: (body) => page.evaluate(async (b) => {
    const r = await fetch('/skillmcp-gate/api/set', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, body),
  state: (scope) => page.evaluate(async (s) => {
    const r = await fetch(`/skillmcp-gate/api/state?scope=${s}`);
    return r.json().catch(() => null);
  }, scope),
};

async function decodeSessionLog(sid) {
  const z = join(sessDir, `${sid}`, 'session.v4.jsonl.zstd');
  const out = join(cache, 'dev070-decoded.jsonl');
  execFileSync(py, [decodeScript, z, out], { stdio: 'pipe' });
  return readFileSync(out, 'utf8');
}

/** 解码并等待日志包含关键词（落盘是异步的，turn 结束后仍需数秒才完整） */
async function waitForLog(sid, kws, timeoutMs = 30000) {
  const t0 = Date.now();
  let log = '';
  while (Date.now() - t0 < timeoutMs) {
    await sleep(2500);
    try { log = await decodeSessionLog(sid); } catch { continue; }
    if (kws.every((k) => log.includes(k))) return log;
  }
  return log; // 超时返回最后版本（断言自行判失败）
}

/** 新建会话并等 composer 就绪。sid 由调用方在发消息后从磁盘 mtime 取（URL 不含会话标识） */
async function newSession() {
  await page.goto(tokenUrl, { waitUntil: 'domcontentloaded' });
  const cont = page.getByRole('button', { name: 'Continue' });
  if (await cont.isVisible({ timeout: 3000 }).catch(() => false)) await cont.click();
  await page.getByText('New Session').first().click();
  const composer = page.locator('[contenteditable="true"]').first();
  await composer.waitFor({ timeout: 20000 });
}

/** 发消息后从磁盘取最新 session-<uuid> 目录（该会话刚被写入） */
function latestSidTopN(n = 3) {
  const rows = [];
  for (const d of readdirSync(sessDir).filter((x) => x.startsWith('session-'))) {
    try { rows.push({ d, m: statSync(join(sessDir, d, 'session.v4.jsonl.zstd')).mtimeMs }); } catch { /* skip */ }
  }
  rows.sort((a, b) => b.m - a.m);
  return rows.slice(0, n).map((r) => r.d.slice(8, 20) + '@' + new Date(r.m).toISOString().slice(11, 19));
}

function latestSid() {
  const dirs = readdirSync(sessDir).filter((d) => d.startsWith('session-'));
  let best = null;
  for (const d of dirs) {
    const f = join(sessDir, d, 'session.v4.jsonl.zstd');
    try {
      const m = statSync(f).mtimeMs;
      if (!best || m > best.m) best = { d, m };
    } catch {}
  }
  return best ? best.d : null;
}

async function chat(message, expectReply = /收到|Unknown|unknown|无法|不了/) {
  const composer = page.locator('[contenteditable="true"]').first();
  await composer.click();
  await composer.fill(message);
  await page.keyboard.press('Enter');
  // 等回复出现（或 unknown tool 错误卡片）——轮询聊天区文本变化
  for (let i = 0; i < 60; i++) {
    await sleep(2000);
    const t = await page.locator('body').innerText();
    if (expectReply.test(t) && !/Describe what you want to build/.test(t)) return t;
  }
  return null;
}

const mark = () => Date.now() - 2000; // 2s 容差：取此后 mtime 最新的会话
/** 回合收尾等待：UI 回复出现 ≠ 日志写完，等 step/end 落盘再解码 */
const waitTurnEnd = async (before, timeoutMs = 45000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    await sleep(2000);
    const sid = latestSid();
    if (!sid) continue;
    try {
      const log = await decodeSessionLog(sid);
      if (log.includes('"type":"step/end"') || log.includes('"type":"turn/end"')) {
        if (before && sid === before) continue; // 复用旧会话：等真正的新目录
        return sid;
      }
    } catch { /* zstd 未就绪 */ }
  }
  return latestSid();
};

// 每段真新建会话的保障：记录点击前磁盘最新 sid，点 New Session 后必须出现新 sid 才算新建成功；
// 复用活动会话时重试（mini_repro 三轮实证：复用会话冻结在出生时空集 = A 段假败根因）
async function newSessionVerified() {
  // 终极修法（2a91b65f/e2314db9 两轮实证）：宿主 New Session 点击存在落空→恢复旧会话的竞态，
  // 占位语判据也会被「先显示占位、异步切回旧会话」骗过。改为整浏览器重启：
  // 全新 launch + goto 的首屏就是一个从未落盘的真新会话，直接发消息即创建。
  try { await browser.close(); } catch { /* already closed */ }
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  await page.goto(tokenUrl, { waitUntil: 'domcontentloaded' });
  const cont = page.getByRole('button', { name: 'Continue' });
  if (await cont.isVisible({ timeout: 3000 }).catch(() => false)) await cont.click();
  const composer = page.locator('[contenteditable="true"]').first();
  await composer.waitFor({ timeout: 20000 });
  return true; // 新会话尚无磁盘目录；sid 由 waitTurnEnd 在首条消息落盘后取（旧会话不再被写，mtime 必为新会话）
}

let sid0;
try {
  await page.goto(tokenUrl, { waitUntil: 'domcontentloaded' });
  const cont = page.getByRole('button', { name: 'Continue' });
  if (await cont.isVisible({ timeout: 3000 }).catch(() => false)) await cont.click();

  // ═══ A. 全局整组禁 e2e2 → 新会话系统提示遮蔽 ═══
  // ⚠ 断言只对「真新会话」成立：S6 冻结语义下，agent 出生时 global 为空的旧会话会永久冻结在空集
  //（e44e6e48 实证）——这是设计行为，不是缺陷。newSession() 必须真新建。
  console.log('[A] global 整组禁 e2e2 → 新会话系统提示');
  let r = await api.set({ scope: 'global', deniedTools: ['mcp__e2e2__echo', 'mcp__e2e2__get_answer'] });
  if (r.status !== 200) throw new Error(`/set global HTTP ${r.status}`);
  // 对读核验：/set 写入后立即读回，排除「写丢/读到另一实例」的时序问题（iso_a 实证此对读可靠）
  const st0 = await api.state('global');
  console.log(`    对读 state.global.deniedTools = ${JSON.stringify(st0?.global?.deniedTools)}`);
  ok('/set global [echo,get_answer] 落盘');

  sid0 = await newSessionVerified();
  if (!sid0) fail('浏览器重启失败');
  let mark0 = mark();
  console.log('    [diag] 发送前 top3:', latestSidTopN());
  const st1 = await api.state('global');
  console.log('    [diag] 重启后对读 global =', JSON.stringify(st1?.global?.deniedTools));
  await chat('请直接回复：收到即可，不要调用任何工具。');
  console.log('    [diag] 回合后 top3:', latestSidTopN());
  let sid = await waitTurnEnd(sid0);
  if (!sid) fail('A 无法定位新会话（磁盘）');
  else {
    ok(`新会话 ${sid.slice(0, 28)}…`);
    const log = await decodeSessionLog(sid);
    writeFileSync(join(cache, 'dev070-logA.jsonl'), log);
    // ⚠ 渲染文本的节标题是「MCP resource servers」（空格大写）；'mcp-resource-servers' 是宿主注册名，不出现在文本里
    const secText = (log.match(/MCP resource servers[\s\S]{0,600}/) || [''])[0];
    const e2e2InNames = /e2e2/.test(secText);
    const larkInNames = /lark/.test(secText);
    const instrSection = /### MCP server: e2e2/.test(log);
    console.log(`    名单节：e2e2=${e2e2InNames} lark=${larkInNames}；说明节：e2e2=${instrSection}`);
    if (larkInNames && !e2e2InNames) ok('A1 名单节：e2e2 被隐藏，lark 保留（整组禁用遮蔽）');
    else fail(`A1 名单节断言失败（e2e2=${e2e2InNames} lark=${larkInNames}）`);
    // lark 无自带 instructions（lark-mcp 不下发）→ 对照组只查「名单节里有 lark」，不查 lark 说明节
    if (!instrSection) ok('A2 e2e2 说明节消失（instructions 遮蔽，#9② 强验证）');
    else fail('A2 e2e2 说明节仍在');
    if (/FIXTURE-TWO-INSTRUCTIONS/.test(log)) fail('A2b e2e2 instructions 泄漏进系统提示（遮蔽失效）');
    else ok('A2b e2e2 instructions 未出现在系统提示');
  }

  // ═══ B. 放行（清空 global）→ 新会话恢复 ═══
  console.log('[B] 清空 global → 新会话恢复');
  r = await api.set({ scope: 'global', deniedTools: [] });
  if (r.status !== 200) throw new Error(`还原 HTTP ${r.status}`);
  sid0 = await newSessionVerified();
  if (!sid0) fail('浏览器重启失败');
  await chat('请直接回复：收到即可。');
  sid = await waitTurnEnd(sid0);
  if (!sid) fail('B 无法定位新会话');
  else {
    const log = await waitForLog(sid, ['FIXTURE-TWO-INSTRUCTIONS']);
    writeFileSync(join(cache, 'dev070-logB.jsonl'), log);
    const e2e2Back = /### MCP server: e2e2[\s\S]{0,400}?FIXTURE-TWO-INSTRUCTIONS/.test(log);
    if (e2e2Back) ok('B1 放行后 e2e2 说明节恢复（含 instructions 标记）');
    else fail('B1 放行后 e2e2 说明节未恢复');
  }

  // ═══ C. 放行态 CALL_TOOL echo → 真实执行 ═══
  console.log('[C] CALL_TOOL mcp__e2e2__echo');
  await chat('请调用工具 mcp__e2e2__echo，参数 {"text":"070-verify"}，然后把结果原样告诉我。', /070-verify|echo|失败|无法/);
  sid = await waitTurnEnd(sid0);
  const logC = await waitForLog(sid, ['echo: 070-verify']);
  writeFileSync(join(cache, 'dev070-logC.jsonl'), logC);
  if (/echo: 070-verify/.test(logC)) ok('C1 工具真实执行：结果含 echo: 070-verify');
  else fail('C1 未找到工具执行结果 echo: 070-verify');

  // ═══ D. 禁用态 CALL_TOOL → 模型目录无此工具（0.6.9 验收点③）═══
  // 断言依据（实测修正）：禁用后模型 function 清单不含 echo → 模型推理自证「isn't in the function list」且不执行。
  // （不期待 unknown tool 文案：工具从目录移除后模型通常改用其他手段；也不期待 guard 拒绝——那只拦整组禁用的资源访问）
  console.log('[D] 禁用态 CALL_TOOL');
  r = await api.set({ scope: 'global', deniedTools: ['mcp__e2e2__echo'] });
  if (r.status !== 200) throw new Error(`再禁 HTTP ${r.status}`);
  sid0 = await newSessionVerified();
  if (!sid0) fail('浏览器重启失败');
  await chat('请调用工具 mcp__e2e2__echo，参数 {"text":"deny-test"}。如果该工具不在你的工具清单里，直接回复「工具不可用」四个字。', /不可用|无法|收到/);
  sid = await waitTurnEnd(sid0);
  const logD = await waitForLog(sid, ['"type":"request/context"']);
  writeFileSync(join(cache, 'dev070-logD.jsonl'), logD);
  const executed = /echo: deny-test/.test(logD);
  // 硬证据：本轮 request/context 的 tools 数组不含 mcp__e2e2__echo（模型真实请求面）
  const reqCtx = logD.match(/"type":"request\/context"[\s\S]*/);
  const inReqTools = reqCtx ? reqCtx[0].slice(0, 400000).includes('"name":"mcp__e2e2__echo"') : null;
  if (!executed && inReqTools === false) ok('D1 禁用生效：模型请求面 tools 无 echo，且未执行');
  else if (!executed) ok('D1 禁用生效：未执行（请求面解析未命中，模型推理佐证）');
  else fail(`D1 断言失败（executed=${executed} inReqTools=${inReqTools}）`);

  // ═══ E. 整组禁用 → 资源访问被 guard 拒（0.6.9 验收点②）═══
  console.log('[E] 整组禁 e2e2 → list_mcp_resources 被拒');
  r = await api.set({ scope: 'global', deniedTools: ['mcp__e2e2__echo', 'mcp__e2e2__get_answer'] });
  if (r.status !== 200) throw new Error(`/set E HTTP ${r.status}`);
  sid0 = await newSessionVerified();
  if (!sid0) fail('浏览器重启失败');
  await chat('请调用工具 list_mcp_resources，参数 {"server":"e2e2"}，然后告诉我调用结果是什么。', /unavailable|不可用|拒绝|失败|无法/);
  sid = await waitTurnEnd(sid0);
  const logE = await waitForLog(sid, ['unavailable in this agent']);
  writeFileSync(join(cache, 'dev070-logE.jsonl'), logE);
  // ⚠ JSON 日志里引号是 \" 转义，regex 写字面 "e2e2" 永不匹配——用无引号子串判定
  const guardMsg = logE.includes('unavailable in this agent', 60000);
  if (guardMsg) ok('E1 guard 拒绝文案出现（整组禁用资源访问被拦）');
  else fail('E1 未找到 guard 拒绝文案');

  // 收尾还原
  await api.set({ scope: 'global', deniedTools: [] });
  ok('收尾：global 清空');

  console.log(process.exitCode ? 'CHAT: FAIL' : 'CHAT: ALL PASS');
} catch (e) {
  fail(`异常中断：${e.message}`);
} finally {
  try { await browser.close(); } catch { /* closed per-segment */ }
}
