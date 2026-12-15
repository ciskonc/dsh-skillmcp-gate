# Changelog

本文件记录每个发布版本的变更、依据与验证口径。版本的实测宿主以 `package.json` 的 `engines.dsh` 为准（`scripts/check-dist.mjs` 用宿主自己的兼容性判定守护）。

## 0.8.2 - 2026-12-15

**安全修复**：插件市场（awesome-dsh-plugin）维护者在合并 PR #19888 时为条目补了一条披露——「HTTP 路由未调用 DSH `connection.requestRejection` / `connection.admit`，且 `engines.dsh` 未限定」。本版处置两项，接入宿主连接准入并限定宿主下限。

- **API 路由接入宿主连接准入**（`src/src/index.ts`）：`/skillmcp-gate/api/state|set|apply|apply-all` 此前只过插件自管的信任门（0.5.5：Origin/Referer 同源 + 拒绝跨站 `sec-fetch-site` + 写请求强制 `application/json`），该门只看浏览器标记头、不验凭证。现在 handler 第一行先过宿主 `connection` 服务的连接准入（Host/Origin 围栏 + 浏览器 cookie / API 凭证），未准入的请求在此终止，不进任何业务分支——含改管控配置的三条写路由。宿主两代接口不同，判序照 dsh-ssh-fleet 的 `streamRequestRejection`（PR #16）同一模式：
  - DSH 0.2.x：`webServer.register` 不做准入，插件自己调 `connection.requestRejection(req)` → `undefined` 放行 / `401`/`403`/`503` 拒绝。**这是行为变化**：0.2.x 上此前无凭证的本机脚本可直接调用 API（信任门对其放行），现在被准入层拒绝（`401 unauthorized`）；DSH web 界面自带的浏览器 cookie 照常通过。
  - DSH 0.3.0-rc.1：`requestRejection` 已移除；webServer 对每条命名路由先准入（`auth` 默认 `required`），再把已准入的 Peer 作 handler 第三参传入。插件现在接收该参数并据此放行；同一判定也可经 `connection.admit(request)` 取到（`{ peer }` | `{ rejection }`）。**无行为变化**——宿主层本已准入，插件只是不再忽略其结果。
  - 没有任何宿主准入能力（connection 服务缺失、两代方法皆无）→ `403 forbidden`，路由拒绝服务而不是裸奔。
  - `connection` 经 `ctx.get` 可选取（与 `storageDomain` / `agentPresets` 同法），不进 `inject`——必填会让插件在缺 connection 服务的 profile 里整体待装；缺失时只是 API 恒 403。
  - 既有信任门保留为第二层（纵深防御），两道门任一不过即拒绝；拒绝时写一行 trace（`admission rejected <method> <url>: <status>`）便于取证。
  - 新增导出纯函数 `requestAdmission(connection, req, peer)`；`WebServerService.register` 的 handler 类型加第三参 `peer`。
- **`engines.dsh: ">=0.2.2-rc.5"`**（`package.json`）：此前无该字段，宿主按 `@deepseek-ai/dsh-*` peer 范围判定。取 `0.2.2-rc.5` 的依据：它是 CI 必需门禁（`ci.yml` 的 `DSH_PINNED`，真宿主 + Playwright e2e）实际钉住并跑通的最低版本，也是 0.6.9 起历次实测的宿主；`0.3.0-rc.1`（现网与 dev 实例）同样满足。宿主判定（`dsh-app-boot` 的 `evaluatePluginCompatibility`，0.2.2-rc.5 与 0.3.0-rc.1 同）用 `semver.satisfies(..., { includePrerelease: true })`，所以中间的 0.2.3-alpha/rc、0.3.0-alpha/beta 都在范围内，不会把任何 ≥0.2.2-rc.5 的用户拒之门外。未取维护者提及的 `>=0.2.3`：那会让 CI 钉住的 0.2.2-rc.5 e2e 在安装阶段就被宿主拒绝，而 0.8.x 在 0.2.2-rc.5 上确有自动化证据。维护者原文的解除条件是「接入宿主准入校验**或**限定 `engines.dsh: ">=0.2.3"`」，本版以准入接线满足；`engines.dsh` 同时把从未实测的 0.2.0–0.2.2-rc.4 显式排除。
- **守护**（`scripts/check-dist.mjs` 新增 E 组）：要求 `engines.dsh` 存在，并直接调用宿主导出的 `evaluatePluginCompatibility`（从 `DSH_CHECKOUT` 加载，不自写 semver）判定——`DSH_PINNED`（CI）与 `0.3.0-rc.1` 必须通过，`0.2.0` 必须被拒（下限真的生效，而不是写了等于没写）。
- **发版说明模板**（`.github/workflows/release.yml`）：版本行从硬编码的「实测 DSH 版本：0.2.0+」改为读 `package.json` 的 `engines.dsh`，并指向本文件。
- **测试**：新增 `test/admission.test.ts` 10 个用例。A 段 4 个测纯函数三级回退（0.2.x `requestRejection` 优先且已准入 Peer 不能绕过；0.3.0 已准入 Peer 放行且 `admit()` 不被咨询、无 Peer 时 `admit()` 的 401/403/503 与放行；`admit()` 收到的请求事实与宿主围栏读取的字段一致；无任何准入能力恒 403）。B 段 6 个**真跑 `apply()`** 拿到注册的 handler 发请求：替身宿主放行时 `GET /state` 200 且进入业务；`admit → 403` 时 GET 与 `POST /set` 均 403 且 store 未落盘；旧宿主 `requestRejection` 放行时 GET/POST 照常（store 落盘）、401/503 原样透出；宿主无 connection 时即使 host 合法也 403；新宿主透传 Peer 放行且 `admit()` 不被咨询；准入放行后跨站 `sec-fetch-site` 仍被信任门 403。全量 129 个。
- **变异验证**（先提交后变异，`git checkout --` 恢复）：M1 把 handler 内的准入调用换成 `undefined`（撤掉接线）→ **B1/B2/B3/B4 红**（未准入请求得 200、`admit` 与 `requestRejection` 均未被咨询；B5/B6 绿属预期——B5 测「有 Peer 不调 admit」、B6 测信任门，接线缺失由 B2/B4 检出），恢复后 10/10 绿；M2 删掉 `engines.dsh` → `check-dist` exit 1（「缺 engines.dsh」+「让从未实测的 0.2.0 通过」）；M3 把 `engines.dsh` 写松为 `>=0.2.0` → exit 1（「下限写松了」）；两者恢复后 exit 0。
- **兼容性**：`README.md` / `README_EN.md` 的兼容性表补 0.8.x 行。
- **验证**：`tsc --noEmit` 0 错；`build:client` + `build`（host）通过，`lib/index.js` 含 `requestAdmission` 与 handler 接线；`npm pack` 的 tgz 内 `package.json` 带 `engines.dsh`；`check-dist` 全绿（含 E 组：0.2.2-rc.5 与 0.3.0-rc.1 通过宿主判定、0.2.0 被拒）；`check-test-discipline` 0 违规；vitest 129/129。**dev 实例**（DSH 0.3.0-rc.1，端口 3082，`dsh plugin --profile web` remove 0.8.1 → add 0.8.2 tgz → 重启）：无凭证 `curl` 直打 `GET /state` 与 `POST /set` 均 **401 `unauthorized`**（宿主 webServer 文案——请求在 handler 之前就被拒）；带宿主 cookie 的 `GET /state` **200**；Playwright 打开面板渲染正常（「MCP 可用 23/23 · 内置 可用 36/36 · Skill 可用 11/11」，右上角「应用」常驻）；取消勾选 `apply_patch` → 「应用（1）」→ `POST /skillmcp-gate/api/set` **200** → 内置 35/36、该行「已禁用」徽标；发消息冒烟，模型回复「冒烟完成」（Completed in 2s），面板全程正常；恢复勾选 → 36/36。截图在工作区 `out/panel-082-*.png`、`out/smoke-reply.png`。

## 0.8.1 - 2026-12-14

适配 DSH 0.3.0-rc.1（`tools.getAll(agent)` 优先、`schemas` 回退）；失败告警条按原因聚合；行内状态徽标；状态行「可用 X/Y」。详见 GitHub Release v0.8.1。

## 0.8.0 - 2026-12-02

面板与设置页的「插件」分组：已装插件提供的工具与 skill 按包置顶分组，可整包禁用。详见 GitHub Release v0.8.0。
