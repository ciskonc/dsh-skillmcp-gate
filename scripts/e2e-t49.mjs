#!/usr/bin/env node
/**
 * e2e-t49.mjs — S6 冻结语义端到端验证（方案 T49/T50/T51，5.5 回放库「设置页改全局默认导致活会话行为跳变」）
 *
 * T49 活会话冻结：会话内禁 echo 并应用 → 全局默认新增禁 get_answer →
 *   活会话不被 sweep 追平（新回合清单仍含 get_answer、不含 echo）+ 面板出现 stale 提示条
 * T50 同步到当前默认：点「同步到当前默认」→ 新回合清单不含 get_answer（同步生效）
 * T51 新会话继承 + /apply-all：新会话清单不含 get_answer（继承 global）；/apply-all 返回 aligned 计数
 *
 * 用法：node scripts/e2e-t49.mjs [0.6.9旧tgz路径]
 *   传旧 tgz = 缺陷回放模式（旧行为 sweep 追平 → 断言应红：清单不含 get_answer）
 */
import * as H from './e2e-harness.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const legacyTgz = process.argv[2]; // 传 0.6.9 tgz = 红样模式
const isLegacy = !!legacyTgz;

function fail(msg) {
  console.error(`[T49] FAIL（${isLegacy ? '红样模式：期望红' : '当前代码'}）：${msg}`);
  process.exit(1);
}
function ok(msg) {
  console.log(`[T49] ${isLegacy ? 'RED OK（旧行为复现）' : 'PASS'} — ${msg}`);
}

const env = await H.startE2E(legacyTgz ? { tgzPath: legacyTgz } : {});
/** 主对话请求 = tools>0 的最后一条（会话标题生成请求 tools=0，宿主行为，不能当工具清单断言对象——冒烟实证） */
const mainRecord = (recs) => {
  for (let i = recs.length - 1; i >= 0; i--) {
    const r = recs[i];
    if ((r.tools ?? []).length > 0) return r;
  }
  return null;
};
const toolsOf = async (rec) => {
  if (!rec) return null;
  const detail = await H.fakeRequestDetail(env.fake, rec.n);
  return (detail.body?.tools ?? []).map((t) => t?.function?.name).filter(Boolean);
};
try {
  const inst = env.inst;
  const page = await env.browser.newPage(env.pageOpts);
  await page.goto(inst.url, { timeout: 30000, waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2000);
  await H.dismissPreviewNotice(page);

  // ── 步骤 1：会话面板禁 echo 并应用（会话冻结生效点）──
  const panelPage = await H.openGatePanel(env.browser, inst);
  await H.toggleTool(panelPage, 'echo');
  const applyBtn = panelPage.locator('button', { hasText: /应用/ }).first();
  await applyBtn.filter({ hasText: /应用（1）|批量应用/ }).waitFor({ timeout: 5000 }); // 0.6.9=置顶「应用（1）」、0.6.8=横条「批量应用」——红样两代都要能跑
  await applyBtn.click();
  await panelPage.getByText(/✓ 已应用|已应用/).waitFor({ timeout: 8000 });

  // ── 步骤 2：改全局默认（新增禁 mcp__e2e__get_answer）──
  // 页面内同源 fetch 过 Origin 信任门；/set global = 覆盖语义
  const setRes = await panelPage.evaluate(async () => {
    const r = await fetch('/skillmcp-gate/api/set', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'global', deniedTools: ['mcp__e2e__get_answer'] }),
    });
    return { status: r.status, body: await r.json() };
  });
  if (setRes.status !== 200) fail(`/set global HTTP ${setRes.status}: ${JSON.stringify(setRes.body)}`);
  if (!isLegacy) {
    // S6 新语义：global /set 返回 deferred:true（不再追活会话）
    if (setRes.body.deferred !== true) fail(`/set global 未返回 deferred:true（返回 ${JSON.stringify(setRes.body)}）`);
  }

  // ── 步骤 3（T49 断言 a）：面板 stale 提示条（仅当前代码有；旧版无此 UI = 回放也覆盖）──
  if (!isLegacy) {
    try {
      await panelPage.getByText('全局默认有过变更').waitFor({ timeout: 10000 }); // 面板 5s 轮询刷新后出现
    } catch {
      fail('面板未出现 stale 提示条（全局变更后 10s 内）');
    }
    ok('stale 提示条出现（活会话保持打开时的生效集）');
  }

  // ── 步骤 4（T49 断言 b）：活会话新回合的工具清单 —— 冻结 vs sweep 追平的分水岭 ──
  await H.chatRound(panelPage, { message: '你好', expectText: '收到（fake-model）' });
  const records = await H.waitForRecords(env.fake, 3); // 首轮对话 + 标题(tools=0) + 本轮——必须等满 3 才断言（min=2 会在本轮请求到达前返回，读到首轮当新回合，22:17 run 假 FAIL 实证）
  const tools = await toolsOf(mainRecord(records));
  if (tools === null) fail('未找到 tools>0 的主对话请求（假模型记录异常）');
  const hasEcho = tools.includes('mcp__e2e__echo');
  const hasGetAnswer = tools.includes('mcp__e2e__get_answer');

  if (isLegacy) {
    // 0.6.9 缺陷行为：sweep 2s 追平 → 活会话清单被全局新禁项波及（get_answer 也消失）
    if (hasGetAnswer || hasEcho) {
      fail(`旧行为未复现：清单 ${hasEcho ? '含 echo ' : '不含 echo '}${hasGetAnswer ? '含 get_answer' : '不含 get_answer'}（期望 sweep 追平后两者都不含）——若两者都在说明 sweep 没跑，等 3s 重验`);
    }
    ok(`0.6.9 旧行为复现：活会话清单被 sweep 追平（echo 与 get_answer 都不在清单，行为跳变缺陷成立，清单数 ${tools.length}）`);
    console.log('[T49] 红样验证完成——当前代码（978ee95+）应让该流程变绿');
    process.exit(0);
  }

  // 当前代码（冻结语义）：echo 被会话禁用（不在清单），get_answer 只是全局新禁——活会话冻结，仍在清单
  if (hasEcho) fail(`echo 未被会话禁用生效（清单含 mcp__e2e__echo）`);
  if (!hasGetAnswer) fail(`活会话被 sweep 追平：清单不含 get_answer（冻结语义失效——全局新禁项波及了已打开会话）`);
  ok(`活会话冻结成立：清单不含 echo（会话禁用生效）且仍含 get_answer（全局新禁未波及，冻结保护，清单数 ${tools.length}）`);

  // ── 步骤 5（T50）：点「同步到当前默认」→ 冻结集对齐当前默认 → get_answer 从清单消失 ──
  await panelPage.getByText('同步到当前默认').click();
  await panelPage.getByText('✓ 已同步到当前默认').waitFor({ timeout: 8000 });
  await H.chatRound(panelPage, { message: '再发一条', expectText: '收到（fake-model）' });
  const records2 = await H.waitForRecords(env.fake, 4); // 累计：主+标题+主+标题
  const tools2 = await toolsOf(mainRecord(records2));
  if (tools2 === null) fail('T50 未找到 tools>0 的主对话请求');
  if (tools2.includes('mcp__e2e__get_answer')) fail('同步后清单仍含 get_answer（同步到当前默认未生效）');
  if (tools2.includes('mcp__e2e__echo')) fail('同步后清单含 echo（会话禁用被同步破坏）');
  ok('T50 同步生效：清单不含 get_answer（对齐当前默认）且不含 echo（会话禁用保留）');

  // ── 步骤 6（T51）：新会话继承 global + /apply-all 聚合返回 ──
  const page2 = await env.browser.newPage(env.pageOpts);
  await page2.goto(inst.url, { timeout: 30000, waitUntil: 'domcontentloaded' });
  await page2.waitForTimeout(2000);
  await H.dismissPreviewNotice(page2);
  await H.chatRound(page2, { message: '新会话你好', expectText: '收到（fake-model）' });
  const records3 = await H.waitForRecords(env.fake, 6);
  const tools3 = await toolsOf(mainRecord(records3));
  if (tools3 === null) fail('T51 未找到 tools>0 的主对话请求');
  if (tools3.includes('mcp__e2e__get_answer')) fail('新会话清单含 get_answer（新会话未继承 global 默认）');
  if (!tools3.includes('mcp__e2e__echo')) fail('新会话清单不含 echo（echo 只被会话级禁用，新会话应保持可用）');
  ok('T51 新会话继承成立：新会话清单不含 get_answer（继承 global），echo 保持可用（会话级禁用不跨会话）');

  // /apply-all 聚合（页面内同源 fetch；此刻已无未对齐会话 → skipped 或 aligned≥0 都合法，关键是端点可用且形状正确）
  const applyAll = await page2.evaluate(async () => {
    const r = await fetch('/skillmcp-gate/api/apply-all', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
    return { status: r.status, body: await r.json() };
  });
  const agg = applyAll.body?.applied; // 路由包装形状：{ok, applied:{attempted,aligned,skipped,partial,failed}}
  if (applyAll.status !== 200 || typeof agg?.attempted !== 'number') {
    fail(`/apply-all 形状异常：HTTP ${applyAll.status} body=${JSON.stringify(applyAll.body)}`);
  }
  ok(`/apply-all 端点正常：attempted=${agg.attempted} aligned=${agg.aligned} skipped=${agg.skipped}`);

  console.log(`\n[T49] ${isLegacy ? '红样模式' : '当前代码'}全部通过（T49 冻结 / T50 同步 / T51 继承+apply-all）`);
} finally {
  await env.cleanUp();
}
