#!/usr/bin/env node
/**
 * e2e-t40-failbar.mjs — 0.8.1 告警条聚合 + 行内状态徽标（用户 2026-12-14 需求）
 *
 * 混合态构造：
 *  - 成功侧（真实）：面板取消勾选 mcp__e2e__echo → 应用 → 宿主 restrict 真实生效
 *    （下一轮假模型请求的工具清单不含 echo、仍含 get_answer）→ echo 行内徽标「已禁用」。
 *  - 失败侧（受控注入）：Playwright 路由拦截 GET /skillmcp-gate/api/state，在真实响应上追加
 *    failures 与对应的 session.deniedTools（failures 是宿主内存态、不持久化，无法从外部写入；
 *    渲染逻辑的正确性由 vitest T40–T44 锁定，这里只在真实宿主 UI 上确认视觉与聚合结果）：
 *      · 20 项 mcp__lark__* 同一 permanent 原因  → 期望 1 行「mcp__lark__*（20 项）：…」
 *      · 3 项 permanent 另一原因                  → 期望 1 行「p1、p2、p3：…」
 *      · 2 项 temporary                           → 期望 1 行「mcp__slow__x、mcp__slow__y：暂时失败…」
 *      · 2 项「有失败记录但不在禁用集」的幽灵     → 期望不出现
 *  - 卸载拦截后下一轮询告警条消失（可逆、无残留）。
 *
 * 前置：dist/ 下有本次构建的 tgz；全局 dsh CLI；playwright chromium。
 * 运行：node scripts/e2e-t40-failbar.mjs   （证据落在 FAKE_E2E_TMP）
 */
import path from 'node:path';
import { startE2E, openGatePanel, toggleTool, chatRound, attachConsoleCapture, fakeRecords, waitForRecordAfter } from './e2e-harness.mjs';

const OUT = process.env.FAKE_E2E_TMP || '.';
const shot = (name) => path.join(OUT, name);

const LARKS = Array.from({ length: 20 }, (_, i) => `mcp__lark__t${i}`);
const INJECTED = {
  denied: [...LARKS, 'p1', 'p2', 'p3', 'mcp__slow__x', 'mcp__slow__y'],
  failures: [
    ...LARKS.map((name) => ({ name, kind: 'permanent', reason: 'not present in this session tool set', fails: 1 })),
    { name: 'p1', kind: 'permanent', reason: 'restrict threw', fails: 3 },
    { name: 'p2', kind: 'permanent', reason: 'restrict threw', fails: 3 },
    { name: 'p3', kind: 'permanent', reason: 'restrict threw', fails: 3 },
    { name: 'mcp__slow__x', kind: 'temporary', reason: 'conn', fails: 1 },
    { name: 'mcp__slow__y', kind: 'temporary', reason: 'conn', fails: 2 },
    // 幽灵：有失败记录、不在禁用集 —— 不得出现
    { name: 'old_tool_a', kind: 'permanent', reason: 'not present', fails: 3 },
    { name: 'old_tool_b', kind: 'permanent', reason: 'not present', fails: 3 },
  ],
};

async function runT40() {
  const sc = await startE2E({});
  try {
    const page = await openGatePanel(sc.browser, sc.inst);
    const { errors } = attachConsoleCapture(page);
    await page.screenshot({ path: shot('t40_1_panel.png') });

    // ── 成功侧：真实禁用 echo ───────────────────────────────────────────
    await toggleTool(page, 'echo');
    const applyBtn = page.locator('button', { hasText: '应用' }).first();
    await applyBtn.filter({ hasText: '应用（1）' }).waitFor({ state: 'visible', timeout: 5000 });
    await applyBtn.click({ timeout: 8000 });
    await page.getByText('✓ 已应用', { exact: false }).first().waitFor({ state: 'visible', timeout: 8000 });
    console.log('[T40] 勾掉 echo → 应用 →「✓ 已应用」OK');

    // 行内徽标：echo「已禁用」出现；get_answer 行内没有任何状态徽标
    const echoBadge = page.locator('label', { hasText: 'echo' }).filter({ hasText: '已禁用' }).first();
    await echoBadge.waitFor({ state: 'visible', timeout: 15000 });
    const badgeCount = await page.getByText('已禁用', { exact: true }).count();
    if (badgeCount !== 1) throw new Error(`「已禁用」徽标数=${badgeCount}，期望 1（只有 echo）`);
    const getAnswerRow = page.locator('label', { hasText: 'get_answer' }).first();
    const getAnswerText = (await getAnswerRow.textContent()) ?? '';
    if (/已禁用|待应用|重试中|未能禁用/.test(getAnswerText)) throw new Error(`get_answer 行不应有状态徽标：${getAnswerText}`);
    console.log('[T40] 行内徽标：echo=「已禁用」，get_answer 无徽标 OK');
    await page.screenshot({ path: shot('t40_2_applied_badge.png') });

    // 真实生效证据：点击应用之后到达的第一条 tools>0 请求里，echo 不在清单、get_answer 在
    const n0 = (await fakeRecords(sc.fake)).length;
    await chatRound(page, { message: '请待命', expectText: '收到（fake-model）' });
    const last = (await waitForRecordAfter(sc.fake, n0, (r) => (r.tools?.length ?? 0) > 0)).row;
    const hasGetAnswer = last.tools.includes('mcp__e2e__get_answer');
    if (!hasGetAnswer) throw new Error('get_answer 不在工具清单——基线异常');
    if (last.tools.includes('mcp__e2e__echo')) throw new Error('echo 仍在模型工具清单——禁用未真实生效');
    console.log('[T40] 真实生效：echo 不在模型清单、get_answer 保留 OK');

    // ── 失败侧：路由拦截注入混合失败态 ──────────────────────────────────
    const STATE_PATTERN = '**/skillmcp-gate/api/state*';
    let injectedServed = 0;
    await page.route(STATE_PATTERN, async (route) => {
      const res = await route.fetch();
      const json = await res.json();
      json.session = { ...(json.session ?? { deniedSkills: [] }), deniedSkills: json.session?.deniedSkills ?? [], deniedTools: [...(json.session?.deniedTools ?? []), ...INJECTED.denied] };
      json.failures = INJECTED.failures;
      injectedServed += 1;
      await route.fulfill({ response: res, json });
    });
    const bar = page.locator('[data-gate-failures]').first();
    await bar.waitFor({ state: 'visible', timeout: 20000 }); // 面板 5s 轮询
    const failCount = await bar.getAttribute('data-gate-failures');
    const groupCount = await bar.getAttribute('data-gate-failure-groups');
    if (failCount !== '25') throw new Error(`data-gate-failures=${failCount}，期望 25（20+3+2；2 个幽灵须被滤掉）`);
    if (groupCount !== '3') throw new Error(`data-gate-failure-groups=${groupCount}，期望 3`);
    const rows = await bar.locator('div').evaluateAll((els) => els.map((e) => e.textContent ?? '').filter((t) => t.includes('：')));
    if (rows.length !== 3) throw new Error(`告警条行数=${rows.length}，期望 3：\n${rows.join('\n')}`);
    await page.getByText('mcp__lark__*（20 项）：本会话工具集中不存在或不可禁用').first().waitFor({ state: 'visible', timeout: 5000 });
    await page.getByText('p1、p2、p3：本会话工具集中不存在或不可禁用').first().waitFor({ state: 'visible', timeout: 5000 });
    await page.getByText('mcp__slow__x、mcp__slow__y：暂时失败，将自动重试').first().waitFor({ state: 'visible', timeout: 5000 });
    // 可自愈的 temporary 组排最前
    if (!rows[0].includes('暂时失败，将自动重试')) throw new Error(`temporary 组应排最前，实际首行：${rows[0]}`);
    // 幽灵不出现；已生效的 echo 不进告警条（告警条里没有 echo 行）
    const ghostHits = await page.getByText(/old_tool_[ab]/).count();
    if (ghostHits !== 0) throw new Error(`残留幽灵记录出现在面板（${ghostHits} 处）`);
    const echoInBar = rows.filter((t) => /(^|[^a-z_])echo：/.test(t)).length;
    if (echoInBar > 0) throw new Error('已生效的 echo 出现在告警条');
    // echo 的「已禁用」徽标在失败态下仍在（它没失败）
    await page.locator('label', { hasText: 'echo' }).filter({ hasText: '已禁用' }).first().waitFor({ state: 'visible', timeout: 5000 });
    console.log(`[T40] 聚合：${failCount} 项 → ${groupCount} 行（lark 前缀折叠 / 异因独立 / temporary 置顶）；幽灵 0 处；echo 不进告警条 OK（拦截命中 ${injectedServed} 次）`);
    await page.screenshot({ path: shot('t40_3_failbar_aggregated.png') });

    // ── 可逆：卸载拦截 → 下一轮询告警条消失 ─────────────────────────────
    await page.unroute(STATE_PATTERN);
    await bar.waitFor({ state: 'detached', timeout: 20000 });
    await page.locator('label', { hasText: 'echo' }).filter({ hasText: '已禁用' }).first().waitFor({ state: 'visible', timeout: 5000 });
    console.log('[T40] 卸载拦截后告警条消失、echo「已禁用」徽标保留 OK');
    await page.screenshot({ path: shot('t40_4_restored.png') });

    const realErrors = errors.filter((e) => !/favicon|ResizeObserver|Download the React DevTools/i.test(e));
    if (realErrors.length > 0) throw new Error(`console/pageerror 非空：\n${realErrors.join('\n')}`);
    console.log('[T40] console 干净 OK');
  } finally {
    await sc.cleanUp();
  }
  console.log('[T40] PASS');
}

runT40().catch((err) => {
  console.error('[T40] FAIL:', err?.message ?? err);
  process.exit(1);
});
