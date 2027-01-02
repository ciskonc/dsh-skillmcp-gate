<div align="center">

# dsh-skillmcp-gate

**Per-session and global gating for the skills, MCP tools, and built-in tools exposed to your model.**

The plugin ships a side panel where MCP tools are grouped by server and host built-in tools and skills each carry their own switches. Uncheck an entry and it leaves the model's tool and skill catalogs on the next message.

<p align="center">
  <a href="LICENSE"><img alt="GitHub license" src="https://img.shields.io/github/license/ciskonc/dsh-skillmcp-gate"></a>
  <a href="https://github.com/ciskonc/dsh-skillmcp-gate"><img alt="GitHub last commit" src="https://img.shields.io/github/last-commit/ciskonc/dsh-skillmcp-gate"></a>
  <a href="https://github.com/ciskonc/dsh-skillmcp-gate/issues"><img alt="GitHub issues" src="https://img.shields.io/github/issues/ciskonc/dsh-skillmcp-gate"></a>
  <a href="https://github.com/ciskonc/dsh-skillmcp-gate/graphs/contributors"><img alt="GitHub contributors" src="https://img.shields.io/github/contributors/ciskonc/dsh-skillmcp-gate"></a>
</p>

English | [中文](README.md)

</div>

---

## Introduction

dsh-skillmcp-gate is a DeepSeek Harness plugin that manages the exposure set of skills, MCP tools, and built-in tools, per session or globally. Toggles in the panel accumulate as drafts, and one click on **Apply** in the upper-right corner lands the whole set of changes together instead of entry by entry.

By default, every tool of every connected MCP server, the built-in tools shipped with the agent preset, and every installed skill are exposed to the model, and there is no handle to trim that set mid-conversation.

Once the plugin is added, the side panel becomes the default entry point. Configuration persists in `~/.dsh/storages/skillmcp_gate.json`; the instance needs one restart after install, and catalog changes after that take effect on the next message.

## Screenshots

The side panel: a persistent **Apply** button sits in the upper-right corner, followed by the status line, MCP tools grouped by server, and one group each for built-in tools and skills.

<p align="center"><img src="https://raw.githubusercontent.com/ciskonc/dsh-skillmcp-gate/master/assets/screenshot-panel.png" alt="Panel for skills, MCP tools, and built-in tools" width="720"></p>

## Installation

<details>
<summary>Install with dsh plugin</summary>

```sh
dsh plugin --profile web add dsh-skillmcp-gate
```

Restart the DSH instance afterwards: the plugin's client code is served from host memory, so the panel appears only after the restart.

</details>

<details>
<summary>Build from source</summary>

```sh
git clone https://github.com/ciskonc/dsh-skillmcp-gate.git
```

The build needs TypeScript and tsdown, in two steps: `npm run build:client` produces the client bundle; `npm run build` compiles the host, and its script `scripts/build.sh` expects the environment variable `DSH_CHECKOUT` to point at a DSH installation, where it links the peer dependencies into `node_modules` before compiling.

At runtime the plugin uses the host services `tools`, `skills`, `agents`, and `webServer`; `@deepseek-ai/dsh-tools` and `@deepseek-ai/dsh-llm` are optional peers. Restart the instance once the build is in place.

</details>

## Usage

<details>
<summary>Session panel</summary>

The side panel is the default entry point, and its changes affect the current session only. MCP tools are grouped by their server, and the checkbox in the group header toggles the whole server; host built-in tools and skills form one group each with individual switches.

Changes accumulate as a draft: the **Apply** button in the upper-right corner lights up with the number of pending changes, and the status line switches to an after-apply preview. After **Apply**, the changes take effect on the next message, and the draft survives a reload.

<p align="center">
  <img src="https://raw.githubusercontent.com/ciskonc/dsh-skillmcp-gate/master/assets/screenshot-draft-apply.png" alt="Pending changes waiting to be applied" width="420">
  <img src="https://raw.githubusercontent.com/ciskonc/dsh-skillmcp-gate/master/assets/screenshot-groups.png" alt="Built-in tools and skills groups" width="420">
</p>

</details>

<details>
<summary>Settings page</summary>

The settings page holds the global defaults, the banner switch, and a collapsed debug card. Global defaults apply to new sessions; the session panel can disable more on top of them, or release an item that is disabled globally.

<p align="center"><img src="https://raw.githubusercontent.com/ciskonc/dsh-skillmcp-gate/master/assets/screenshot-settings.png" alt="Global defaults on the settings page" width="560"></p>

</details>

<details>
<summary>Persistence and when changes take effect</summary>

- Tools (MCP and built-in) are gated per session: the checked set is applied to the session through the host's `tools.restrict`.
- Skills are global defaults plus per-session overrides: a disabled skill is rejected through the host's skill provider interface, both from the model catalog and on explicit loading.
- When every tool of an MCP server is disabled, the server also disappears from the MCP resource list and its notes in the system prompt, and its resource entry points close with it.
- Configuration persists in `~/.dsh/storages/skillmcp_gate.json`. Configuration left in `skillmcp-gate.json` by an earlier version migrates automatically on first start.
- Installing or upgrading always needs an instance restart before the plugin takes effect.

</details>

## Compatibility

| Plugin version | DSH version tested | Notes |
|---|---|---|
| 0.9.1 (2027-01-02) | 0.4.0-rc.2 (required CI gate / isolated instance) | Current version. Fix: when this machine's DSH is reached through the `dsh-remote-mobile` remote entry (port 3081), the "Skill & MCP" sidebar panel reported "failed to load: state 403" — the gateway forwards to the internal core by rewriting only `Host` while keeping the external `Referer` and injecting `x-original-host`, so a same-origin GET (no `Origin`) was misjudged as cross-origin; the trust gate now only accepts the combination "loopback `Host` + `Sec-Fetch-Site: same-origin` + `x-original-host` matching `Origin`/`Referer`", while cross-site / third-party / non-loopback `Host` still get 403 and `POST` still requires JSON; `engines.dsh >=0.2.2-rc.5` |
| 0.9.0 (2027-01-01) | 0.4.0-rc.2 (required CI gate / isolated instance) | Fix: tool gating in PTC-root preset sessions — the panel now lists the tools actually available in that session (`run_code` is the host program entry, cannot be disabled and is labelled as such), and disabling a tool really takes effect for calls inside the PTC program; after applying, the plugin reads the host back for a self-check, showing "not effective" for disables that did not take effect and a separate "unverifiable" list for host probe failures instead of wrongly reporting "disabled"; ordinary sessions behave unchanged; `engines.dsh >=0.2.2-rc.5` |
| 0.8.6 (2027-01-01) | 0.4.0-rc.2 (required CI gate) | Compatibility: added the 0.4.x branch to the `dsh-llm` / `dsh-tools` peer declarations (declaration consistency and package-manager warning hygiene, not a runtime gate; `engines.dsh` remains the load gate); CI pin raised to 0.4.0-rc.2; no runtime code changes; `engines.dsh >=0.2.2-rc.5` |
| 0.8.5 (2026-12-24) | 0.2.2-rc.5 (required CI gate) / 0.3.0-rc.1 | Fix: group-level toggles (MCP group header / Skill select-all / plugin group header) did not record released* in session scope, so un-checking a globally-denied group and applying produced an empty delta and the panel reverted; group toggles now share the inheritedDenied criterion with per-row toggles; `engines.dsh >=0.2.2-rc.5` |
| 0.8.4 (2026-12-17) | 0.2.2-rc.5 (required CI gate) / 0.3.0-rc.1 | Fix: the two align entries (panel "sync to current default" / settings "apply to open sessions") did not invalidate the skill-catalog cache, so the model kept the stale skill list after aligning; `engines.dsh >=0.2.2-rc.5` |
| 0.8.3 (2026-12-16) | 0.2.2-rc.5 (required CI gate) / 0.3.0-rc.1 | Fix: globally disabled tools absent from a session's tool set no longer raise a false "failed to disable" banner (counted as already disabled); `engines.dsh >=0.2.2-rc.5` |
| 0.8.2 (2026-12-15) | 0.2.2-rc.5 (required CI gate) / 0.3.0-rc.1 | API routes go through DSH connection admission; `engines.dsh >=0.2.2-rc.5` |
| 0.8.0–0.8.1 | 0.2.2-rc.5 (CI) / 0.3.0-rc.1 (dev instance) | Plugin grouping; 0.8.1 adapts to 0.3.0-rc.1. API routes lack DSH admission (fixed in 0.8.2) |
| 0.6.9 (2026-11-29) | 0.2.2-rc.5 | Last 0.6.x release, fully tested |
| 0.6.8 | 0.2.2-rc.5 | Previous usable release on the 0.6.x line |
| 0.6.0–0.6.7 | — | Superseded, do not use: disabling a skill breaks the turn or has no effect |
| 0.5.x | DSH ≥ 0.2.x | Old architecture, skills can only be gated globally |

## Known limitations

- What already happened in the current conversation is not retracted: tool names that appeared in earlier messages and the tool-removal notices sent by the host stay in the history.
- The settings page has no session context, so its built-in tool list only shows the global layer; built-in tools that come with an agent preset are managed in the session panel.
- A session's release of a globally disabled item stays in place until the item is disabled again in that session; disabling it globally after a global release does not cancel the release.

## Development & Testing

The test setup (L0 artifact checks / L1+L2 unit & component tests / L3 fake-model end-to-end), local build flow, and CI behavior are documented in [docs/testing.md](docs/testing.md). CI runs build and e2e as required gates; a nightly schedule runs the full suite, and failures on the dsh@latest drift track automatically open a tracking issue (advisory, non-blocking).

## License

See the [repository](https://github.com/ciskonc/dsh-skillmcp-gate) for license information.
