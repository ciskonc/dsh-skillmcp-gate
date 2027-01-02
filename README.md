<div align="center">

# dsh-skillmcp-gate

**按会话与全局管控暴露给模型的 skill、MCP 工具与内置工具。**

插件提供右侧栏面板：MCP 工具按 server 分组勾选，宿主内置工具与 skill 各有独立开关。取消勾选一项，它就在下一条消息时从模型的工具与技能目录中移除。

<p align="center">
  <a href="LICENSE"><img alt="GitHub license" src="https://img.shields.io/github/license/ciskonc/dsh-skillmcp-gate"></a>
  <a href="https://github.com/ciskonc/dsh-skillmcp-gate"><img alt="GitHub last commit" src="https://img.shields.io/github/last-commit/ciskonc/dsh-skillmcp-gate"></a>
  <a href="https://github.com/ciskonc/dsh-skillmcp-gate/issues"><img alt="GitHub issues" src="https://img.shields.io/github/issues/ciskonc/dsh-skillmcp-gate"></a>
  <a href="https://github.com/ciskonc/dsh-skillmcp-gate/graphs/contributors"><img alt="GitHub contributors" src="https://img.shields.io/github/contributors/ciskonc/dsh-skillmcp-gate"></a>
</p>

[English](README_EN.md) | 中文

</div>

---

## 简介

dsh-skillmcp-gate 是一个 DeepSeek Harness 插件，按会话或全局管控 skill、MCP 工具与内置工具的暴露集。面板中的开关先积累为草稿，点右上角的「应用」后一组变更一起生效，而不是逐条生效。

默认状态下，每个已连接 MCP server 的全部工具、agent preset 带的内置工具与全部已安装 skill 都直接暴露给模型，会话中途没有手段裁剪这份清单。

接入之后，右侧栏面板成为默认入口。配置持久化在 `~/.dsh/storages/skillmcp_gate.json`；安装后需重启一次实例，此后的目录变更在下一条消息生效。

## 截图

右侧栏面板：右上角是常驻的「应用」按钮，往下依次是状态行、按 server 分组的 MCP 工具，以及内置工具与 skill 两组。

<p align="center"><img src="https://raw.githubusercontent.com/ciskonc/dsh-skillmcp-gate/master/assets/screenshot-panel.png" alt="Skill、MCP 工具与内置工具面板" width="720"></p>

## 安装

<details>
<summary>通过 dsh plugin 安装</summary>

```sh
dsh plugin --profile web add dsh-skillmcp-gate
```

安装后重启 DSH 实例：插件的 client 代码由 host 内存下发，重启后面板才出现。

</details>

<details>
<summary>从源码构建</summary>

```sh
git clone https://github.com/ciskonc/dsh-skillmcp-gate.git
```

构建需要 TypeScript 与 tsdown，分两步：`npm run build:client` 生成 client 产物；`npm run build` 编译 host，脚本 `scripts/build.sh` 需要用环境变量 `DSH_CHECKOUT` 指向一个 DSH 安装目录，它会把 peer 依赖链接进 `node_modules` 再编译。

插件在运行时使用宿主提供的 `tools`、`skills`、`agents`、`webServer` 服务；`@deepseek-ai/dsh-tools` 与 `@deepseek-ai/dsh-llm` 为可选 peer。构建就位后重启实例。

</details>

## 用法

<details>
<summary>会话面板</summary>

右侧栏面板是默认入口，改动只影响当前会话。MCP 工具按所属 server 分组，组头的勾选框一次切换整个 server；宿主内置工具与 skill 各成一组，各有独立开关。

勾选变更先积累为草稿：右上角的「应用」按钮亮起并显示待应用的数量，状态行切到「应用后」预览。点「应用」后变更在下一条消息生效，草稿在刷新后保留。

<p align="center">
  <img src="https://raw.githubusercontent.com/ciskonc/dsh-skillmcp-gate/master/assets/screenshot-draft-apply.png" alt="有待应用的变更" width="420">
  <img src="https://raw.githubusercontent.com/ciskonc/dsh-skillmcp-gate/master/assets/screenshot-groups.png" alt="内置工具与 skill 分组" width="420">
</p>

</details>

<details>
<summary>设置页</summary>

设置页承载全局默认、banner 开关与 debug 折叠卡片。全局默认对新会话生效；会话面板可以在默认值之上再禁用，也可以单独放行某个全局已禁用的项。

<p align="center"><img src="https://raw.githubusercontent.com/ciskonc/dsh-skillmcp-gate/master/assets/screenshot-settings.png" alt="设置页的全局默认" width="560"></p>

</details>

<details>
<summary>持久化与生效时机</summary>

- 工具（MCP 与内置）按会话管控：勾选集通过宿主的 `tools.restrict` 应用到会话。
- skill 是全局默认加会话覆写：禁用通过宿主的 skill provider 接口生效，模型目录与点名加载同时拒绝。
- 一个 MCP server 的工具全部被禁用时，它也不再出现在系统提示的 MCP 资源名单与说明里，它的资源入口同步关闭。
- 配置持久化在 `~/.dsh/storages/skillmcp_gate.json`。旧版本留在 `skillmcp-gate.json` 的配置在首次启动时自动迁移。
- 安装或升级后必须重启实例，插件才生效。

</details>

## 兼容性

| 插件版本 | 实测 DSH 版本 | 说明 |
|---|---|---|
| 0.9.1（2027-01-02） | 0.4.0-rc.2（CI 必需门禁 / 隔离实例实测） | 当前版本。修复：经 `dsh-remote-mobile` 远程入口（3081）访问本机 DSH 时，右侧栏「Skill & MCP」报「加载失败：state 403」——网关转发到内部核心时只改写 `Host`、保留外部 `Referer` 并注入 `x-original-host`，同源 GET（无 `Origin`）因此被信任门误判跨源；信任门现仅对「回环 `Host` + `Sec-Fetch-Site: same-origin` + `x-original-host` 与 `Origin`/`Referer` 一致」放行，跨站/第三方/非回环 `Host` 仍 403，`POST` 仍强制 JSON；`engines.dsh >=0.2.2-rc.5` |
| 0.9.0（2027-01-01） | 0.4.0-rc.2（CI 必需门禁 / 隔离实例实测） | 修复：PTC 根预设会话里的工具管控——面板列出该会话真实可用工具（`run_code` 是宿主程序入口，不可禁用并明确提示），勾选禁用真正对 PTC 程序内调用生效；应用后回读宿主做自检，禁用没生效的显示「未生效」、宿主探测失败无法判定的单列「无法核对」，不再误报「已禁用」；普通会话行为不变；`engines.dsh >=0.2.2-rc.5` |
| 0.8.6（2027-01-01） | 0.4.0-rc.2（CI 必需门禁） | 兼容适配：`dsh-llm` / `dsh-tools` 的 peer 声明追加 0.4.x 分支（声明一致性与包管理器警告卫生项，非运行门禁；`engines.dsh` 仍为加载门禁）；CI 钉版升至 0.4.0-rc.2；运行时代码零改动；`engines.dsh >=0.2.2-rc.5` |
| 0.8.5（2026-12-24） | 0.2.2-rc.5（CI 必需门禁）/ 0.3.0-rc.1 | 修复：组级勾选（MCP 组头 / Skill 全选 / 插件组头）在会话 scope 不写 released*，全局默认禁用的组取消勾选并应用后空 delta 弹回；组级与单行共用 inheritedDenied 判据；`engines.dsh >=0.2.2-rc.5` |
| 0.8.4（2026-12-17） | 0.2.2-rc.5（CI 必需门禁）/ 0.3.0-rc.1 | 修复：两个对齐入口（面板「同步到当前默认」/ 设置页「应用到已打开的会话」）不失效技能目录缓存，对齐后模型侧仍维持旧技能目录；`engines.dsh >=0.2.2-rc.5` |
| 0.8.3（2026-12-16） | 0.2.2-rc.5（CI 必需门禁）/ 0.3.0-rc.1 | 修复：全局禁用的工具不在某会话工具集时反复报「未能禁用」的假警报（改判为「已禁用」）；`engines.dsh >=0.2.2-rc.5` |
| 0.8.2（2026-12-15） | 0.2.2-rc.5（CI 必需门禁）/ 0.3.0-rc.1 | API 路由接入宿主连接准入；`engines.dsh >=0.2.2-rc.5` |
| 0.8.0–0.8.1 | 0.2.2-rc.5（CI）/ 0.3.0-rc.1（dev 实例） | 插件分组；0.8.1 适配 0.3.0-rc.1。API 路由未接宿主准入（0.8.2 已修） |
| 0.6.9（2026-11-29） | 0.2.2-rc.5 | 0.6.x 线末版，完整实测 |
| 0.6.8 | 0.2.2-rc.5 | 0.6.x 线的上一可用版本 |
| 0.6.0–0.6.7 | — | 已被取代，请勿使用：禁用 skill 会导致回合报错或放行无效 |
| 0.5.x | DSH ≥ 0.2.x | 旧架构，skill 只能全局管控 |

## 已知限制

- 已经发生在当前对话里的内容不会回收：此前消息中出现过的工具名、宿主发出的工具移除通知仍在历史里。
- 设置页没有会话上下文，内置工具清单只显示全局层的部分；随 agent preset 提供的内置工具要在会话面板里管控。
- 会话对某个全局禁用项的放行会一直保留，直到在该会话里再次禁用它；全局先解禁再禁用不会撤销这条放行。

## 开发与测试

测试体系（L0 产物自检 / L1+L2 单测与组件测试 / L3 假模型端到端）、本地构建流程与 CI 行为见 [docs/testing.md](docs/testing.md)。CI 的 build 与 e2e 是必需门禁；nightly 定时全量，latest 轨道漂移失败会自动开跟踪单（不阻塞合并）。

## 许可证

许可信息以[仓库](https://github.com/ciskonc/dsh-skillmcp-gate)为准。
