# 测试与 CI（dsh-skillmcp-gate）

本文件是仓库内权威的测试流程说明，与仓库里的自动化设施一一对应。完整方案文档（七层测试、用例矩阵 T/H、缺陷回放库、审查结论）在仓库外维护，此处只保留可执行的部分。

## 四层自动化

| 层 | 内容 | 本地命令 | CI |
|---|------|---------|----|
| L0 | 产物自检：lib 布局、manifest 静态检查、泄漏扫描、peer 口径、`engines.dsh` 宿主兼容性（调用宿主 `evaluatePluginCompatibility`） | `node scripts/check-dist.mjs` | build job |
| L0 | 测试纪律静态检查（禁 force click / 固定等待 / class 选择器 / 无前置的缺席断言） | `node scripts/check-test-discipline.mjs` | build job |
| L1 | 纯函数单测（vitest：normalize / derive / sameDenial / requestAdmission 三级回退） | `pnpm test` | build job |
| L1 | API 路由准入接线（真跑 `apply()` 拿注册的 handler 发请求：替身宿主放行 / 未准入 403 且 store 未落盘 / 旧宿主形态回归 / 两道门独立） | `pnpm test` | build job |
| L2 | 面板组件测试（jsdom + RTL，30 条） | `pnpm test` | build job |
| L3 | 端到端：假模型 + 真 DSH 实例 + 真 UI | `node scripts/e2e-harness.mjs` / `... t24` | e2e job（必需门禁） |

## 本地开发流程（替代手工八步）

```bash
# 1) 类型与单测
npx -y pnpm@<版本> typecheck        # 主配置 + tsconfig.test.json 双绿
pnpm test                           # L1+L2 全绿

# 2) 构建（client bundle 必须单独跑，漏跑会静默用旧 bundle）
DSH_CHECKOUT=<dsh 安装目录> bash scripts/build.sh   # host（tsc）
pnpm run build:client               # tsdown → lib/client.js（宿主下发前端消费的产物）

# 3) 产物自检 + 打包
node scripts/check-dist.mjs
npm pack --pack-destination dist

# 4) 端到端（自动装配全新 DSH_HOME + 假模型 + Playwright）
node scripts/e2e-harness.mjs        # 冒烟：环境 + 认证围栏 + 面板 + 一轮对话
node scripts/e2e-harness.mjs t24    # 基线：最坏布局 + 假遮挡条 + 点击命中 + 生效验证
node scripts/e2e-harness.mjs t24-red <旧版 tgz 路径>   # 回放模式：预期红（点击被拦截）
```

UI 验证的通过标准：不是「脚本证明按钮能点」，而是用户找得到、点得中、看得懂结果，并且界面说的与实际生效的一致。

## CI 行为（.github/workflows/ci.yml）

- **build**（必需）：pnpm frozen install → 全局装钉版 DSH（`DSH_PINNED`）→ setup-peers → typecheck → 双构建 → L0 → L1/L2 → pack → artifact。
- **e2e**（必需门禁）：复用 build 的 tgz，Linux（ubuntu-latest）跑冒烟 + T24。证据（截图 / dsh trace / 假模型请求记录）在 `FAKE_E2E_TMP` 下，`E2E_KEEP=1` 保留环境目录，`if: always()` 上传 artifact。
- **nightly**：`schedule: 20 1 * * *`（北京 09:20）。concurrency 里 schedule 独立分组，不被普通推送取消。
- **drift**（阶段 5）：随 nightly / 手动触发，装 `dsh@latest` 跑同一套 e2e。失败不阻塞（advisory），job 输出 `outcome` 与宿主实际版本。
- **nightly-issue**：钉版 e2e 或 drift 在 schedule 上失败时，自动开/续「nightly: e2e 失败」跟踪单（按固定前缀去重滚动，评论带版本与运行链接）。

## 端到端设施

- `scripts/fake-model.mjs` — 零依赖 OpenAI 兼容 SSE 假模型：按用户消息指令行事（`CALL_TOOL <名> [JSON]` / `SLOW <ms>` / `STATUS <code>`），全量记录每条请求（含模型收到的工具清单），支持 `FAKE_SC6_DROP` 注入漏记。
- `scripts/e2e-harness.mjs` — 一次性 profile 环境（`dsh plugin add` → patch 叠加 → `--dump-config` 预检 → 启动解 token）+ Playwright 操作面板。关键等待原语 `waitForRecordAfter(fake, since, predicate)`：只认「指定时刻之后」且满足谓词的请求——宿主的会话标题生成请求（tools=0）会插队，裸 `last` 与按条数等待都会误断。
- `scripts/e2e-sc.mjs` — 断言自检（SC1–SC6）：给每类断言注入受控缺陷，证明它真的会红（遮挡拦截 / 视口 / 反馈胶囊时长 / 哨兵规则 / console 捕获 / 记录计数）。基础设施错误（INFRA）不计入「红」。
- `scripts/e2e-t49.mjs` — S6 冻结语义回放：旧版包先红（活会话被 sweep 追平），当前构建绿（冻结 + stale 提示条 + 同步入口 + /apply-all）。
- `scripts/mcp-fixture.mjs` — 零依赖 stdio MCP server 夹具（echo / get_answer / ping）。

## 已知环境差异与教训

- **Linux 默认工作区**：无 `xdg-user-dir DOCUMENTS` 的宿主必须配 `workspace-controller` 的 `documentsDirectory`，否则 composer 停在禁用态（`contenteditable=false`）。harness 的 patch 已带此配置。
- **Playwright 遮挡**：`opacity:0` 的浮层会被命中检查豁免；构造遮挡用 `opacity:0.05` + 足够面积。
- **测试纪律**：每次改动必须按上文四层顺序执行，缺一步不装实例；新增的关键断言要演示过「缺陷存在时它会失败」（先红后绿），并提交进缺陷回放。

## 发版前检查清单

1. 所有自动化层是绿的，或失败项有书面说明；
2. 新修的缺陷已加进回放，并在旧构建上演示过会红；
3. 独立 agent 对抗审查完成，发现已处理；
4. 真实模型抽检的关键路径通过；
5. 装入生产实例后，真人按验收清单走一遍（含基线最坏配置与至少一个对角线场景）；
6. README 的兼容性表、截图与实际一致。
