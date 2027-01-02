# Changelog

本文件记录每个发布版本的变更、依据与验证口径。版本的实测宿主以 `package.json` 的 `engines.dsh` 为准（`scripts/check-dist.mjs` 用宿主自己的兼容性判定守护）。

## 0.9.1 - 2027-01-02

**修复**：经 `dsh-remote-mobile` 1.12.4 的远程入口（`http://<本机局域网地址>:3081/`）访问本机 DSH 时，右侧栏「Skill & MCP」报「加载失败：state 403」——`GET /skillmcp-gate/api/state` 被插件自己的信任门判成跨源。

- **根因**（`src/src/index.ts` / `requestTrusted`）：信任门要求 `Origin` 与 `Referer` 的 authority 都等于 `req.headers.host`。`dsh-remote-mobile` 1.12.4 的接入网关（`lib/gateway/server.js`）把外部流量转发到内部核心 `127.0.0.1:3080` 时**恒定注入** `x-original-host` = 原始浏览器 Host（如 `192.168.92.99:3081`，L424）并把 `Host` 改写为内部回环权威源（L425 / L462 / L493 / L521）；但**同源 GET fetch 不带 `Origin`**，此时网关只改写 `Host`、**保留外部 `Referer`**（L520-525）→ 内部看到的是 `Host=127.0.0.1:3080` + `Referer=http://192.168.92.99:3081/…` → authority 不相等 → 判异源 → 403 `cross-origin request rejected`。本机 `http://127.0.0.1:3080/` 同源，不受影响。
- **修法**（`src/src/index.ts`）：信任门新增「网关转发形态」判定，三条**同时**满足才启用额外受信 authority——① `Host` 是本机回环（`127.0.0.1` / `localhost` / `[::1]`，可带端口：请求确实落在本机监听端口上）；② `Sec-Fetch-Site` 严格等于 `same-origin`（浏览器禁止脚本伪造的请求头）；③ `x-original-host` 存在且非空（网关恒注入该头）。满足时，`Origin`（非 `'null'`）与 `Referer` 的 authority 允许匹配 `Host` **或** `x-original-host`（成对改写与只改写 `Host` 两种网关形态都覆盖）。其余判定一字未改，`requestAdmission` 第一道门未动。
- **仍拒绝**：第三方 `Origin`/`Referer`；`Sec-Fetch-Site` 为 `cross-site` / `same-site` / `none` / 缺失；无 `x-original-host` 而 `Referer` 异源；非回环 `Host`（外部地址不得自封 authority，出现 `x-original-host` 而 `Host` 非回环一律 403）；`x-original-host` 与 `Referer` authority 不完全一致（不做前缀/包含匹配）。`POST` 仍强制 `application/json`（网关形态下 `text/plain` 仍 415）。
- **测试**：`test/admission.test.ts` 新增 C1–C5（T1 网关转发 GET → 200 且进入业务；T2 变体：外部 `Origin`、混合改写、回环变体、POST 落盘；T3 防误放行 14 组反例；T4 第三方 `Origin` 的 POST → 403 且不落盘；T5 旧口径零回归）。全量 **9 files / 180 passed**（0.9.0 基线 175）。变异验证：撤掉本版信任门改动 → C1 / C2 / C3 转红（C4 / C5 仍绿），恢复后全绿。
- **验证**：本地 typecheck / build:client / build（host tsc）/ check-dist（`DSH_PINNED=0.4.0-rc.2`：过 0.4.0-rc.2、过 0.3.0-rc.1、拒 0.2.0）/ check-test-discipline 全绿；请求头级实测：运行中的 3080 实例上用网关形态请求头复现 403 `cross-origin request rejected`（同源对照 200），修复后的构建产物在隔离脚手架上以同样请求头复测 → 网关形态 200、上述反例全部 403、POST 仍 415。**真实配对设备经 3081 的端到端未在发布前实测**（由用户升级后确认）。
- **发布**：commit 链 `616bb6a`（fix：信任门放行 remote-mobile 网关转发形态）+ `9b2c80a`（docs：版本升 0.9.1 + CHANGELOG + 双语兼容性表）；tag `v0.9.1`（带注释，对象 sha `56dc3cb77ef6d1a2c3c00eadad7311d05f143830` → `9b2c80a3b3c40f268dfd88eca95c153a7c5ddb58`）；push CI run [53277466668](https://github.com/ciskonc/dsh-skillmcp-gate/actions/runs/53277466668) 全绿（build 43s / e2e 1m37s，drift 按 push 事件跳过）；release run [53277763629](https://github.com/ciskonc/dsh-skillmcp-gate/actions/runs/53277763629) **attempt 1 全绿**（guard-tag-version / ci build / ci e2e / publish 均 success，drift 按 tag 事件跳过），publish 日志 `+ dsh-skillmcp-gate@0.9.1`，registry 回读**第 6 次尝试命中**（约 150 s 传播延迟，0.8.1/0.8.3/0.8.6/0.9.0 已知教训重演，未超出 6×30 s 窗口，无需 rerun）；**npm latest = 0.9.1**（shasum `77b88e41879cf81ca121ce6449f32b285b653a46`，integrity `sha512-agefuRWBZSpCNsJnWTMExsPQ6WgvQr9rrUxRbdnaLi6e97GmIucVHcQZvWh0Nbiki7FB2j07oHR5q6VOc1ZABQ==`，20 files / unpacked 818467 B，publish 时间 2027-01-02T09:27:09.331Z，registry `gitHead` = `9b2c80a3b3c40f268dfd88eca95c153a7c5ddb58`）；**gh release v0.9.1**（非 draft / 非 prerelease，附 `dsh-skillmcp-gate-0.9.1.tgz` 359572 B，digest `sha256:07934a937f59aaf9555333192db989371a81aa019d72f2098ca5a89bb8d17e18`，published 2027-01-02T09:27:38Z）；npm 侧 tgz 与 Release 附件**逐字节一致**（同 size 359572 B + 同 sha256）。3080 按用户指示不动、不重启、不装新包。

## 0.9.0 - 2027-01-01

**修复**：PTC 根预设会话里的工具管控整体失效——面板列不出该会话真实可用的工具，勾选禁用不生效，却仍显示「已禁用」。

- **根因**（`src/src/index.ts` / `src/src/derive.ts`）：`ctx.tools.getAll(agent)` 解析的是宿主**根注册表**（dsh-tools `src/index.ts:384-386`），而 PTC 根只提供程序入口 `run_code`（dsh-tool-registry-ptc `src/index.ts:107-109`）→ PTC 会话里 `getAll` 只见 `run_code`，面板拿不到真实工具清单。0.8.x 的 absent-ok 规则（不在会话工具集 = 禁用目的已达成）据此把每个真实工具都判成「已缺席」→ 禁用名单从未进 `tools.restrict()` → 勾选禁用静默失效，面板却按 absent-ok 继续显示「已禁用」。
- **修法**（PTC 根适配）：
  - `derive.ts` 新增 `resolveScopeTools` / `isPtcProgramRoot`（根视图不是 PTC 根 → 原样返回，**普通会话零回归**；是 PTC 根 → 改走**注册级探测**：候选名逐名用公开的 `ctx.tools.getRegistration(name, scope)` 复核，它绕过根注册表且反映 restrict）、`bucketDeniedToolsPtc`（PTC 口径分桶：可见 → enforce；在作用域 restrict 之前的已知名集里 → enforce（作用域确有此工具，只是当前被隐藏）；已知名集不可得 → 保守 enforce）、`compareEnforcement`（生效自检：读回宿主实际可见性，与插件记录的禁用集逐名比对）；移除未经核实的 `tools.names()` 声明。
  - `index.ts`：PTC 根时改用注册级解析拿到会话真实工具集并在该处 enforce；`run_code` 是宿主**保留名**（`tools.restrict()` 明确拒绝），排除在 restrict 之外并在面板标为「不可禁用（PTC 程序入口）」；幽灵名过滤保留作用域 restrict **之前**的已知名集，`/set` 不再剥除真实 PTC 工具；`/state` 暴露 `enforceCheck` / `ptcRoot` / `toolListComplete`。
  - 客户端：自检结果上屏——独立告警条 + 行内「未生效」徽标 + 状态行计数；工具清单不完整时另给提示。**没生效的禁用绝不显示成「已禁用」。**
- **自检口径补丁**（commit `e3a618d`）：探测契约改为**三态**（可见 / 确定不存在 / 抛错）。宿主 `getRegistration` 在「决定作用域对同名给出多个定义」时会抛 `ToolCompositionError`（dsh-tools `src/index.ts:342`）——旧实现吞掉异常当成「确定不存在」，于是探测失败的名字被计成「已核对」「不再可见」并渲染成「已禁用（当前工具集中不可见）」，正是本特性要防的「没核对却显示已生效」。现改为：探测失败 → 该名不计入 `checked`、进 `unverified` → 面板单列**「无法核对」**（橙色告警条 + 行内徽标 + 状态行计数），既不报「已禁用」也不报「已生效」；`toolListComplete` 在探测失败或已知名集不可得时为 false。
- **测试**：新增 `test/ptc-session.test.ts`（PTC 宿主夹具）+ `test/ptc-selfcheck-panel.test.ts`（自检上屏）；在旧逻辑上做过变异验证（撤 PTC 分支 / 撤幽灵名并集 / 撤三态探测均转红）。普通会话路径的回归用例同批覆盖。
- **验证**：本地 typecheck / build:client / build（host tsc）/ check-dist（含 engines.dsh 宿主判定组）/ check-test-discipline 全绿；vitest 9 files / 175 passed；实测宿主 DSH 0.4.0-rc.2（隔离实例 + 真实浏览器），CI 必需门禁钉版同为 0.4.0-rc.2。宿主自身的系统提示缓存仍可能声明已被禁用的工具，属宿主行为，插件不改写宿主提示。
- **发布**：commit 链 `32d8c3f`（fix：PTC 根适配与生效自检）+ `e3a618d`（fix：探测失败不再算已核对）+ `a428fce`（docs：版本升 0.9.0 + CHANGELOG + 双语兼容性表）；tag `v0.9.0`（带注释，对象 sha `9f0534b30fadc5589c31cd80b10334b0900490a8` → `a428fcef19b4e9176c3c4fa0567534be69255a6f`）；push CI run [53150390046](https://github.com/ciskonc/dsh-skillmcp-gate/actions/runs/53150390046) 全绿（build 53s / e2e 1m44s，drift 按 push 事件跳过）；release run [53150766796](https://github.com/ciskonc/dsh-skillmcp-gate/actions/runs/53150766796) **attempt 1 全绿**（guard-tag-version / ci build / ci e2e / publish 均 success，drift 按 tag 事件跳过），publish 日志 `+ dsh-skillmcp-gate@0.9.0`，registry 回读**第 5 次尝试命中**（约 120 s 传播延迟，0.8.1/0.8.3/0.8.6 已知教训重演，但未超出 6×30 s 窗口，无需 rerun）；**npm latest = 0.9.0**（shasum `65175046e32387a6ca8e92b66c3fd3837a7508a4`，20 files / unpacked 813997 B，publish 时间 2027-01-01T14:23:44Z，registry `gitHead` = `a428fcef19b4e9176c3c4fa0567534be69255a6f`）；**gh release v0.9.0**（非 draft / 非 prerelease，附 `dsh-skillmcp-gate-0.9.0.tgz` 357996 B，published 2027-01-01T14:24:14Z）。3080 按用户指示不动、不重启、不装新包。

## 0.8.6 - 2027-01-01

**兼容适配版**（面向 DSH 0.4.x 世代，运行时代码零改动）：

- **peer 声明扩宽**（`package.json`）：`@deepseek-ai/dsh-llm` 与 `@deepseek-ai/dsh-tools` 的 peerDependencies 各追加 ` || >=0.4.0-rc <0.5.0-0` 分支（原区间原样保留）。semver 断言 44 条核对全对：新区间覆盖 0.4.0-rc.1 / 0.4.0-rc.2 / 0.4.0 / 0.4.x（含 0.4.1-alpha.1 预发布）、拒绝 0.5.0 世代、旧世代判定不变。口径说明：`engines.dsh` 存在时宿主的加载/安装兼容判定忽略 peerDeps，故本项是**声明一致性与包管理器警告卫生项，不是运行门禁**。
- **CI 钉版升级**（`.github/workflows/ci.yml` / `release.yml`）：`DSH_PINNED` 0.2.2-rc.5 → 0.4.0-rc.2——0.4.x 线首次跑必需门禁（build + e2e）；`nightly.yml`、`probe-guard-cci.yml` 未动。
- **验证**：本地 typecheck / build:client / build（host tsc）/ check-dist（含 engines.dsh 宿主判定组，DSH_PINNED=0.4.0-rc.2）/ check-test-discipline 全绿；vitest 7 files / 151 passed；真实 GitHub Actions 必需门禁在 0.4.0-rc.2 上通过（见下「发布」）。
- **发布**：commit 链 `ebfae3f`（compat：peer 扩宽 + CI 钉版）+ `e791513`（docs：版本升 0.8.6 + CHANGELOG + 兼容性表）；tag `v0.8.6`（带注释，对象 sha `fa22743bfcdbd8cade247570e8b8d390085c6086` → `e7915139a174be1e49499b40bf08f41c18bb6ad7`）；push CI run [53115952670](https://github.com/ciskonc/dsh-skillmcp-gate/actions/runs/53115952670) 全绿（build + e2e，0.4.x 线首次必需门禁）；release run [53116267350](https://github.com/ciskonc/dsh-skillmcp-gate/actions/runs/53116267350)——attempt 1 在「registry 回读」步骤失败（publish 本身已成功，回读 6×30s 窗口内未见新版本的传播延迟，0.8.1/0.8.3 已知教训），按 re-run safety `gh run rerun --failed` attempt 2 全绿（skip-if-published 跳过重复发布，GitHub Release 正常创建）；**npm latest = 0.8.6**（shasum `4c894181611ae00d4405efa2fbdeca5311a02207`，20 files / unpacked 751113 B，publish 时间 2027-01-01T09:05:03Z）；**gh release v0.8.6**（非 draft / 非 prerelease，附 `dsh-skillmcp-gate-0.8.6.tgz` 340729 B，published 2027-01-01T09:06:42Z）。3080 按用户指示不动、不重启、不装新包。

## 0.8.5 - 2026-12-24

**修复**：组级勾选在会话 scope 不回写放行。现网（3080，0.8.4）反馈：Skill & MCP 面板勾选飞书 lark 组头点「应用」后面板弹回旧态、勾选消失、管控未生效。

- **根因**（`src/src/client/index.ts`）：`setServer`（MCP 组头）、`setAllSkills`（Skill 组全选）、`setPkg`（插件组头）三个组级入口只改禁用集 `t/s`，不写放行集 `rt/rs`；lark 23 工具被**全局默认**禁用，会话 scope 取消勾选必须记放行 → 客户端提交的会话 delta 为空 → 服务端按「空 delta = 回归继承」删会话条目 → `/set` 回 ok 但 enforce 不变、面板重载弹回（存储写入时刻与 trace enforce 23/23 互证，无幽灵名剥除记录）。单行 `toggleItem` 判据一直正确，组级入口未共用。
- **修法**：抽出 `inheritedDenied(kind, name)`（全局默认禁用且不在 global.released*），组级三入口与单行共用：组级放行对继承项写 released*、组级禁用清 released*；global scope 行为不变（无放行概念）。
- **测试**：新增 `test/panel.test.ts` T43（全局默认禁用组 → 组头取消勾选并应用 → POST /set 带 releasedTools、deniedTools 空）；全量 151/151。变异：撤 setServer 放行写入 → T43 红；恢复 → 绿。
- **dev 实测**（3082，DSH 0.3.0-rc.1，remove 0.8.4 → add 0.8.5 tgz → 重启）：全局默认禁 lark 23 + 会话表空 → 面板组头勾选 → 「应用（46）」→ 组头 `MCP · lark（23/23 可用）`、隐藏提示消失、状态行 `MCP 可用 23/23（本会话）`、会话日志 `Tools updated · 23 added`、存储会话条目 `releasedTools` = 23 项。截图与脚本 `05_CACHE/skillmcp-085-verify/`。
- **发布**：commit `140ec7b`；tag `v0.8.5`；release run [51533681642](https://github.com/ciskonc/dsh-skillmcp-gate/actions/runs/51533681642) 全绿（guard-tag-version / ci build / ci e2e / publish success，drift 按 tag 事件跳过）；**npm latest = 0.8.5**（shasum `a3444289ab50c002d0254d4d4bcccecc63b4fa28`，20 files / unpacked 749679 B）；**gh release v0.8.5**（非 draft，附 `dsh-skillmcp-gate-0.8.5.tgz` 340154 B）。3080 按用户裁决暂不回注（仍 0.8.4）。

## 0.8.4 - 2026-12-17

**修复**：S6 的两个显式对齐入口——面板「同步到当前默认」（`/apply` → `applyToSession`）与设置页「应用到已打开的会话」（`/apply-all` → `alignAllLive`）——不失效宿主技能目录缓存，对齐后模型侧仍维持旧技能目录（实证：UI 报「生效 1」、插件 state 已刷新，但模型目录 skill 仍可见，面板徽标与模型实际清单分裂）。工具侧不受影响（restrict 链路独立）。

- **根因**（`src/src/index.ts`）：两对齐入口只做 `enforce` + `frozen.set`，不写 store、不走 `persist()`；而让 registry 目录缓存失效的 `invalidateSkillCatalog`（否则模型侧仍看到旧技能目录）只在 `persist()` 内被调。会话层 shadow provider 的 `list` 回调虽按新冻结基准现算，宿主目录缓存不失效就不重拉 → 模型维持旧目录。`/set` 路径走 `persist()` 故不受影响——这正是「面板路径生效、对齐入口不生效」的分界。
- **修法**：`applyToSession` 的 `frozen.set` 后、`alignAllLive` 循环结束后，各加一次 `try { invalidateSkillCatalog?.() } catch {}`（与 `persist()` 内既有调用同形；全局句柄幂等，多调无害；**不逐会话调用**，避免放大宿主重扫成本）。
- **0.2.x 旧宿主取舍**：不需要——对齐入口本就是新宿主 S6（0.7.0）特性，0.2.x 不存在；本版修复同样只在有 `registerProvider` / 目录失效句柄的宿主生效，旧宿主经可选链 fail-open。
- **测试**：新增 `test/align-invalidate.test.ts` 4 用例，全量 150。K1 `/apply-all` 带 skill 侧 deny → 目录失效被调用一次（mock 断言）且模型可见集更新（会话层 shadow 按 name 压过同名真实 skill、模型目录按 modelInvocable 过滤）；K2 `/apply` 同样；K3 既有面板路径 `/set` → `persist` → 失效不受影响（防回归）；K4 工具侧 enforce 回归（对齐入口仍照常挂 restrict）。
- **变异验证**（提交 `0601929` 后变异、`git checkout --` 恢复）：撤 `alignAllLive` 尾部新调用 → K1 红（K2/K3/K4 绿）；撤 `applyToSession` 的 `frozen.set` 后新调用 → K2 红（K1/K3/K4 绿）。恢复后全量 150/150 绿。
- **dev 实测**（DSH 0.3.0-rc.1，3082，`dsh plugin --profile web` remove 0.8.3 → add 0.8.4 tgz → 重启；profile 内 `lib/index.js` 含 `invalidateSkillCatalog?.()` 指纹 ×3）：复现实证 S-C 场景（设置页全局禁用 `e2e-probe-b` → 已打开会话 A → 「应用到已打开的会话」）：
  - 0.8.3 基线：apply-all 报「✓ 已应用到已打开的会话（生效 1 · 无需变更 0）」，但会话 A 下一 turn **无新目录注入事件**，模型沿用含 e2e-probe-b 的 13 项目录（缺陷复现）。
  - 0.8.4 修复后：同场景对齐后会话 A 下一 turn 出现新目录注入事件（seq 87），**12 项、不含 e2e-probe-b**；面板「已禁用」徽标与模型目录一致。
  - 截图 `out/083-before-applyall.png` / `out/083-after-applyall.png`（基线）/ `out/084-after-align-panel.png`（修复后面板）；解码日志 `out/log-083-round2.jsonl` / `out/log-084-after-align.jsonl`。
- **顺带发现（未修，不在本版范围）**：`applyToSession` 的 session-not-found 判据只看 `deniedTools`（0.8.0 遗留）——「纯 skill 全局禁用 + 会话无 store 条目」场景下 `/apply` 会 `session-not-found` 早退（frozen/invalidate 不执行）；`/apply-all` 不受影响（其判据含 `frozen.has(sid)`）。记为遗留观察 L-1，待排期。
- **发布**：commit 链 `0601929`（fix）+ `1387bd7`（CHANGELOG + README 兼容性表）；tag `v0.8.4`（带注释，对象 sha `e8e92e1a942780759e56d5d9c0ebb518bcc08e66` → `1387bd76ead41e53ac0de854d14dce0c67a93ec4`）；release run [49963964407](https://github.com/ciskonc/dsh-skillmcp-gate/actions/runs/49963964407) 全绿（guard-tag-version 5s / ci build 1m0s / ci e2e 2m6s 必需门禁 / publish 3m11s 一次成功无需 rerun，drift 按 tag 事件跳过），publish 日志 `+ dsh-skillmcp-gate@0.8.4`；registry 回读首次即命中（无传播窗口误判）；**npm latest = 0.8.4**（shasum `e076839c306780a090611635eb966421165b9770`，20 files / unpacked 743661 B）；**gh release v0.8.4**（Latest，非 draft，附 `dsh-skillmcp-gate-0.8.4.tgz` 339158 B，release id 485774021）。

## 0.8.3 - 2026-12-16

**修复**：现网（DSH 0.3.0-rc.1 + 0.8.1）在设置页全局禁用 lark 的 23 个工具后，「专利」会话的面板显示「未能在本会话禁用：not present in this session tool set（连续 1292 次）」，而工具实际已不可用（模型看不到）——假警报。本版把「禁用的工具不在该会话当前工具集」改判为**禁用目的已达成**（absent-ok），不再入失败。

- **根因**（`src/src/index.ts` enforce / `src/src/derive.ts`）：enforce 拿禁用名单对照 `tools.getAll(agent)`，不在其中的名字一律记 permanent 失败。但 `getAll(agent)` 是 **restrict 之后**的视图，且 MCP 工具带连接生命周期（dsh-mcp-client 按 generation 注册/重注册）——某个会话的作用域里本来就没有这些工具时（宿主未给该 agent 注册 / 尚未连上），模型本来就看不到它们；旧判定却让 sweep 每 2s 重判一次并累加计数。死循环成立的条件是**全部**禁用名都不在集内：`denyList` 为空 → 不挂 restrict → `applied` 不记录 → 下一轮 sweep 再来（现网 trace：`tools=0/23 failures=…:permanent` 三会话连刷 384 行；同进程另有 5 个会话 `tools=23/23` 一次成功后短路）。0.8.2 的 prune 只清「不在当前禁用集」的记录，这批名字在禁用集里，清不到。面板打开时 `/state` 经 `agents.get` 包装还会额外触发 enforce，计数涨得更快。
- **宿主事实核对**（dsh-tools 0.3.0-rc.1 `lib/index.js` restrict）：`restrict({deny})` 的 **deny 接受任意名**（「a scope can deny a tool before anything offers it」），只有 `allow` 里的未知名才 throw；restrict 之前的名字集 `names(scope).restrictable` 是**私有方法**，插件拿不到 → 新宿主上无法区分「被隐藏」与「不存在」。「not present in this session tool set」是本插件自己的文案，不是宿主抛的错。
- **新语义**（纯函数 `bucketDeniedTools(denied, visible, inherited?)` → `enforce | absentOk | missing`，`absentReappeared(absent, visible)`）：
  - 名字在会话当前可见集 → 照旧挂 restrict（`deny=23/23` 的正常路径一字未动）。
  - 不在可见集 → **absent-ok**：不进 `failures`、不计 fails、不进告警条、不重试；行内徽标仍为「已禁用」（勾选态来自全局默认继承，条目由 `/state` 的「已禁用（当前工具集中不可见）」补回，与 0.8.1 同）。
  - **自愈**：absent-ok 的名字记进 `applied.absent` → sweep 照常短路（不再每 2s 空转刷 trace），但短路前检查这些名字是否**重新出现**在会话可见集（MCP 重连 / 宿主补注册）→ 一出现立刻 enforce。此前的 permanent 设计在「部分成功 + 部分 permanent」的会话上会永久短路，工具重现后不会再禁——本版把这个泄漏口一并关掉。
  - `/state.applied` 新增诊断字段 `absentOk`（数量）；`EnforceResult` 新增 `absentOk: string[]`（`/set`、`/apply` 回复带回）。client 运行时逻辑无变化（徽标/告警条只看 `failures`），仅 `State` 类型补声明。
- **0.2.x 旧宿主取舍**：dsh-tools <0.3 有 `tools.view(agent)`，其 `knownNames` 是 restrict **之前**的继承面 → 名字在继承面但不可见 = 被 restrict 隐藏 → absent-ok；名字**不在继承面** → 宿主明确否认它存在（多半是拼写错误 / 已下线，且 0.2.x 的 `restrict` 对未知名会 throw）→ **维持 permanent 告警**。即 0.2.x 行为零变化；新宿主（无 `view`）上「拼写错误」也只能是 absent-ok——有意取舍：宁可少一条提示，不每 2s 刷一条假失败。
- **子 agent 覆盖面实证**（0.8.2 遗留）：宿主 dsh-subagent 的子/孙 agent 经 `ctx.agents.create()` 创建（`manager.js`），必然进入 `agents.list()` → 本插件的 `list` 包装与 2s sweep 对每个 agent 各自 `ensureApplied`（新增 `test/enforce-absent.test.ts` D7：root/child/grandchild 各挂各的 restrict；sweep 运行期新派出的 agent 下一轮即被覆盖）。
- **测试**：新增 17 个，全量 146。`derive.test.ts` +9（分桶三桶 / 0.2.x 继承面 / null 与空集边界 / 新宿主拼写错误取舍 / 坏条目 / 空集；重现检测）；`enforce-absent.test.ts` +7（真跑 `apply()`，替身 `tools.getAll(agent)` 返回 restrict **之后**的视图）：D1 现网「专利」回放（23 个全不在集内 → 无 restrict、failures 恒空、absentOk=23、10 轮 sweep 不变、`/apply` 回复无失败）、D2 lark 在集内的正常路径 + 强制 `/apply` 重跑不把「被自己禁掉」误判、D3 absent 名字重现 → 下一轮 enforce、D4 混合、D5 全部放行后 applied 随 detach 清掉、D6 0.2.x 继承面取舍、D7 子 agent 探针；`panel.test.ts` +1（T45：hidden 补回的 23 项徽标「已禁用」、勾选态=禁用、无告警条）。
- **变异验证**（提交 `717452b` 后变异、`git checkout --` 恢复，六处全红）：M1 撤核心判定（absent 重新推进 failures）→ D1/D4 红；M1b 再撤 absent 的历史失败清除（= 完整恢复 0.8.1 记账）→ D1/D4/D6 红；M2 撤 absent 记账（`applied.set` 条件回到 0.8.2）→ D1/D3/D5/D6 红；M3 撤重现检测 → D3 红；M4 撤 0.2.x 继承面判定 → N3/N4/D6 红；M5 把 absent 名字也塞进 denyList → D1/D3/D4/D6 红。
- **dev 实测**（DSH 0.3.0-rc.1，3082，`dsh plugin --profile web` remove 0.8.2 → add 0.8.3 tgz → 重启；profile 内 `lib/index.js` 含 `bucketDeniedTools` / `absent-ok=` 指纹）：
  - 修复前基线（0.8.2）：① lark 在集内的新会话 `tools=23/23`、无告警（正常路径）；② 会话集里没有的名字 → 告警条「mcp__lark__ghost_probe：本会话工具集中不存在或不可禁用」+ 行内「未能禁用」；②b **全部**禁用名都不在集内 → 徽标 title「…（连续 16 次）」，trace 两分钟刷 132 行 `tools=0/1 failures=…:permanent`（完整复现现网节律）。
  - 修复后（0.8.3）：V1 全局默认禁用 lark 23 + **新会话** → 面板无告警条、「已禁用」×23、lark 行全部未勾选、trace `tools=23/23`；显式 `POST /apply`（= 保存后 sweep）→ `{attempted:23, okTools:23, partial:false, failures:[], absentOk:[]}`，面板仍无告警条。V2 ghost-only（= 现网缺陷场景）→ 无告警条、ghost 行「已禁用」、trace 两会话各一行 `tools=0/1 absent-ok=1` 后静默。V3 混合 lark 23 + ghost → 无告警条、「已禁用」×24、trace `tools=23/24 absent-ok=1`。
  - 发消息冒烟三会话均正常（模型回复「收到」）；**模型请求头工具定义铁证**（解码 `session.v4.jsonl.zstd`）：V1/V3 两会话各 36 个工具、`mcp__lark__*` 0 个、内置 pwsh/read/grep/glob/web_search/todo_write 都在。
- **顺带发现（未修，不在本版范围）**：`apply()` 内 agents wrap 的 effect 回调同步跑首轮 `agents.list()` 时，`ensureSessionSkillProvider` 读的 `providerCapable` 尚未初始化（声明在 wrap 之后，TDZ）→ ReferenceError 被 `catch {}` 吞掉 → 宿主重启时已活着的会话首轮 enforce 延后到 2s 后的首次 interval tick（0.5.1 起既有，影响仅延迟 ≤2s）。集成测试以显式「首个 sweep tick」覆盖该路径。
- **发布**：commit 链 `717452b`（fix）+ `fc508e7`（CHANGELOG）+ `a0dd156`（README 兼容性表）；tag `v0.8.3`（带注释，对象 sha `4e6448194a36e4a512b7208371574784c09ea0d6` → `a0dd156b78e7d8d8d088b7248399642cb2e17539`）；release run [49736531272](https://github.com/ciskonc/dsh-skillmcp-gate/actions/runs/49736531272) 全绿（guard / ci build / ci e2e / publish 均 success），publish 日志 `+ dsh-skillmcp-gate@0.8.3`，registry 回读第 3 次尝试（约 60s）命中、无需 rerun；**npm latest = 0.8.3**（shasum `12f58566e3cb9372d68ba2ca630529fddba1dc09`，20 files / unpacked 742019 B）；**gh release v0.8.3**（Latest，非 draft，附 `dsh-skillmcp-gate-0.8.3.tgz` 338715 B，sha256 `523c22916dd1a76d4a41196faa819b0058f5936ea363f56085f448bfb108e72f`）。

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
