<p align="center"><img src="icon.svg" width="128" height="128" alt="Codex Replica icon"></p>

<div align="center">

# Codex Replica for DeepSeek Harness

**English** · [简体中文](README.md)

**Bring official Codex model behavior into DeepSeek Harness**

Use official Codex v0.179.0 prompts, tools, context, compaction, and hooks inside DSH — with ChatGPT subscription quota or your own API-key / compatible gateway. Normal use does not require the Codex CLI.

[![npm](https://img.shields.io/npm/v/@240xu/dsh-codex-replica?logo=npm&label=npm)](https://www.npmjs.com/package/@240xu/dsh-codex-replica)
[![npm downloads](https://img.shields.io/npm/dt/@240xu/dsh-codex-replica?logo=npm&label=downloads)](https://www.npmjs.com/package/@240xu/dsh-codex-replica)
[![MIT](https://img.shields.io/badge/license-MIT-111111.svg)](LICENSE)
[![Star](https://img.shields.io/github/stars/240xu/dsh-codex-replica?style=flat&logo=github&label=Star)](https://github.com/240xu/dsh-codex-replica/stargazers)

[Core features](#core-features) · [Install](#install) · [Quick start](#quick-start) · [All features](#all-features) · [FAQ](#faq) · [Agent reference](#agent-reference)

</div>

> [!NOTE]
> **Architecture** — This plugin owns Codex model behavior and the Responses protocol layer. ChatGPT sign-in, quota display, account switching, and dedicated proxies come from the installed `dsh-codex-subscription` plugin; Codex Replica reuses its account vault, model catalog, and account proxies instead of duplicating the login UI.

## What's new · v0.2.2

- Strict Codex model-visible surface: with `dsh-codex-subscription` loaded, subscription-native tools, persistent / ultra prompt contexts, and request-side preferences do not enter Codex Replica requests; known official models keep official reasoning efforts, order, defaults, and capability metadata.
- Fail-closed subscription proxy reads: a corrupt, structurally invalid, or URL-invalid account-proxy file now raises an error instead of silently falling back to the default or legacy proxy.
- Proxy geography to timezone consistency: the session timezone cache tracks the selected proxy and refreshes `<timezone>` / `<current_date>` with one `<environment_context>` diff when an account or proxy change selects a different proxy; IP/country/city metadata stays internal and never enters model context.
- Unified `delegationDepth` subagent detection across context, shadow transcripts, transport, and image generation.
- Docs now explain the DSH shared-host preset overlay mechanism and whitelist boundaries, plus subscription proxy ordering, fail-closed behavior, and timezone refresh rules.

[Detailed verification](docs/PARITY.md) · [Subscription route](docs/SUBSCRIPTION.md)

## Special integration with dsh-codex-subscription

This plugin is not a generic OpenAI-compatible forwarder. It has dedicated integration with `dsh-codex-subscription`, currently validated against the **3.6.0** account and proxy format:

- **Accounts and login** — reuses the `codex-subscription/accounts` vault written by the subscription plugin into DSH credentials (active account, access / refresh token, and refreshed credentials). Sign-in, device-code login, account switching, and quota UI remain owned by `dsh-codex-subscription`.
- **Model catalog** — subscription-route model availability and display names come from `dsh-codex-subscription` / `openai-codex`; the reasoning efforts, order, defaults, and request-shaped capability metadata shown in the model picker come strictly from the official Codex profile and are not overridden by subscription runtime preferences.
- **Dedicated account proxies** — reads the subscription plugin 3.6.0 `account-proxies.json` (default proxy, per-account primary / backup proxies) and the active-account mapping; subagents rotate through candidate proxies, environment timezone follows the selected proxy's exit location, and legacy `DSH_CODEX_SUBSCRIPTION_PROXY` / `codex-subscription.proxy` fallbacks remain supported. A corrupt or invalid account-proxy file fails closed instead of silently falling back to another proxy.
- **Request protocol layer** — model requests on the subscription route are shaped by this plugin's own Codex Responses transport instead of the subscription plugin's native chat path, so official Codex prompts, tools, compaction, and hooks apply to subscription quota too.
- **Image generation** — `image_gen__imagegen` uses the same subscription account and proxy for the Images API without requiring an API key.
- **Strict tool-surface isolation** — only accounts, quota, model catalog, and proxies are reused from the subscription plugin; connectors, voice, sketch, phone remote control, Skydive, and other native tools never enter the Codex Replica tool surface.

If a future `dsh-codex-subscription` upgrade changes its account-vault or proxy-file schema, this plugin may need a matching update; when account status or proxy reads fail, first confirm that the subscription plugin works on its own.

## Core features

| What you want to do | What the plugin provides |
| --- | --- |
| **Work like official Codex** | Choose the **Codex Replica** preset for official v0.179.0 model instructions, tool surface, permission wording, `AGENTS.md` handling, context diffs, and compaction; supports classic `gpt-5.5` and the official Responses Lite (`gpt-6.x` / `gpt-5.6`) models. |
| **Use ChatGPT subscription quota** | Reuses the installed `dsh-codex-subscription` account login / quota / model catalog / account proxies; requests are reshaped into Codex Responses requests by this plugin and selected through **Codex Replica (ChatGPT Subscription)**. |
| **Bring your own API key or gateway** | Add a binding in **Settings → Codex Replica** with a source provider, bridge route ID, upstream base URL, API-key reference, and Codex shaping switches. |
| **Generate and edit images** | On subscription routes with image-capable models, the model can call official `image_gen__imagegen` for generation or reference-image edits; results are saved under `$CODEX_HOME/generated_images`. |
| **Use MCP, skills, and Code Mode** | DSH MCP tools appear as Codex namespaces / deferred tools; DSH skills enter the Codex skills catalog; Responses Lite models use Code Mode `exec` / `wait` cells. |
| **Run Codex hooks** | Loads hooks from `$CODEX_HOME/hooks.json` and trusted project `.codex/hooks.json`, covering tool calls, sessions, compaction, Stop, subagents, and model-request observer events. |
| **Review, planning, and multi-agent** | Supports `/codex-review`, optional `update_plan`, Goals, multi-agent V1/V2 tools, and `request_user_input`. |
| **Manage the bridge** | Edit and save bridge bindings in **Settings → Codex Replica**; subscription login and proxies remain in **Settings → Codex subscription**. |

Models, available reasoning efforts, and account capabilities depend on what your subscription account or upstream gateway actually returns. [See all features →](#all-features)

## Requirements

Use a compatible [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/releases) release. The supported range is declared in `engines.dsh` in [package.json](package.json) (currently `^0.3.0-rc.3`); Node.js `>=22` is required.

- **ChatGPT subscription route**: also install `dsh-codex-subscription` and complete its sign-in (and dedicated proxy setup if required).
- **API-key route**: no subscription plugin needed; add an API-key binding directly in **Settings → Codex Replica**.
- **Official differential parity tests only**: an official Codex 0.179.0 binary is required (`CODEX_OFFICIAL_BIN` or `CODEX_OFFICIAL_ARCHIVE`).

<details>
<summary>Recommended setup</summary>

- **Install the plugin, then restart DSH.** The package contains both a Host-side provider bridge and a browser settings page; after installing or updating, restart DSH once so the Host module cache and client page cannot get out of sync.
- **Subscription users**: install `dsh-codex-subscription` and Codex Replica in the same DSH profile, sign in first, then select the Codex Replica route/model.
- **Desktop, Web, and CLI** share the same DSH plugin system; when installing from a terminal, target the profile you actually use.

</details>

## Install

### From the plugin page (recommended)

1. Open DSH **Plugins → Add plugin**.
2. Paste the versioned package name:

   ```text
   @240xu/dsh-codex-replica@0.2.2
   ```

3. Click **Install** and wait; restart DSH when prompted.
4. Open **Settings → Codex Replica** to inspect or configure the bridge; if using the subscription route, sign in under **Settings → Codex subscription**.

<details>
<summary>Why include the version?</summary>

The DSH plugin page only offers versions published for at least 24 hours. Without a version, the first day after a release may install an older build; pinning the version selects this exact release. If the plugin page does not offer this version yet, install from the terminal against the official npm registry:

```sh
dsh plugin --profile web add @240xu/dsh-codex-replica@0.2.2 --registry=https://registry.npmjs.org
```

</details>

<details>
<summary>Terminal install (when you can run dsh)</summary>

```sh
dsh plugin --profile web add @240xu/dsh-codex-replica@0.2.2 --registry=https://registry.npmjs.org
```

Restart DSH after installation. For the subscription route, also install `dsh-codex-subscription`:

```sh
dsh plugin --profile web add dsh-codex-subscription@3.6.0 --registry=https://registry.npmjs.org
```

The plugin page and terminal both hand installation to DSH.

</details>

## Quick start

1. Install the plugin (and `dsh-codex-subscription` for the subscription route), then **restart DSH**.
2. Create or switch to a session using the **Codex Replica** preset (preset ID: `codex`).
3. Pick a model route:
   - **ChatGPT subscription**: sign in under **Settings → Codex subscription**, then choose the **Codex Replica (ChatGPT Subscription)** route in the model picker.
   - **API key / compatible gateway**: add a binding under **Settings → Codex Replica** with the source provider, bridge route ID (must not be `openai-codex`), auth mode, upstream base URL, API-key reference, and save.
4. Pick a model:
   - `gpt-5.5` uses the classic Responses profile;
   - official `use_responses_lite` models (`gpt-6.x`, `gpt-5.6-*`, `gpt-daybreak-*`, `codex-auto-review`) automatically use the Responses Lite envelope and their own prompt/role assets;
   - unknown slugs use the official synthetic fallback instead of borrowing another model's prompt.

## Settings and UI

| Settings page | What it does here |
| --- | --- |
| **Settings → Codex Replica** | Manage provider bridge bindings: add/remove bindings, pick the source provider, set the bridge route ID, display name, auth mode (API key / ChatGPT subscription), upstream base URL, API-key reference, and shaping switches for custom `apply_patch`, `tool_search`, `web_search`, deferred tools, tools context, and skills instructions. Saving reloads the bridge plugin. |
| **Settings → Codex subscription** | Subscription account sign-in/switching, quota and reset times, and per-account primary/backup proxies. Codex Replica only reuses the account vault, model catalog, and proxy selection; it does not duplicate this page. |

The subscription bridge requires a signed-in `dsh-codex-subscription` account and the **Codex Replica (ChatGPT Subscription)** route. Native tools from the subscription plugin (connectors, voice, sketch, remote control, Skydive, etc.) are **not** exposed on the strict Codex tool surface; Codex Replica uses only its account, quota, model catalog, and proxies.

## All features

<details>
<summary><b>Models, preset, and reasoning efforts</b></summary>

- **Codex Replica preset** — pinned `gpt-5.5` model instructions, per-model GPT-6 instructions and role assets for all 14 official Responses Lite models, and the official synthetic fallback for unknown slugs.
- **Model slug matching** — supports prefix and namespace forms; the model profile determines the system prompt, tool surface, Responses Lite usage, multi-agent version, and reasoning-effort capabilities.
- **Official reasoning efforts** — exposes each model profile's full official effort set, including `ultra` and `persistent`.
  - `ultra` maps to the official wire effort (`xhigh` / `max`) and selects official proactive / multi-agent behavior where applicable.
  - `persistent` uses the time budget and `persistent_mode` instructions, renews its deadline after `refresh_interval_seconds`, and rebuilds the anchor from durable turn timestamps after a DSH cold resume.
- **Multi-agent V1 / V2** — exposes V1 `multi_agent_v1` or V2 `collaboration` according to the model profile, with official role, mode, and `multi_agent_usage_hint` instructions.
- **Review model override** — `reviewModel` / `review_model` overrides the model used for `/codex-review` turns.

</details>

<details>
<summary><b>Tools and Code Mode</b></summary>

- **Execution and file tools** — `exec_command`, `write_stdin`, custom Lark `apply_patch`, `view_image`.
- **Search and discovery** — `tool_search` (deferred namespace activation and official BM25 ranking), hosted `web_search`, `list_agent_models`.
- **Interaction and planning** — `request_user_input`, Goals (`get_goal` / `create_goal` / `update_goal`); `update_plan` requires `enableUpdatePlan: true` (disabled by default).
- **Multi-agent** — `spawn_agent`, `send_input`, `followup_task`, `wait_agent`, `close_agent`, `resume_agent`, `list_agents`, `interrupt_agent`, etc., according to the model version.
- **Image generation** — `image_gen__imagegen` (classic namespace and Code Mode `generatedImage()`): uses the active subscription account/proxy and saves to `$CODEX_HOME/generated_images`; exposed only on subscription routes with image-capable models. Disable with `imageGeneration: false` or `features.image_generation: false`; enable GIF options with `imageGenerationAnimation: true` or `features.image_generation_animation: true`.
- **Code Mode** — Responses Lite models run JavaScript in an isolated child process/VM via `exec` / `wait`, with yielded cells, async/collaboration helpers, timeout, cancellation, and termination. It is not a separate OS sandbox.
- **Approval boundaries** — elevated-terminal `write_stdin` input and `apply_patch` writes outside writable roots request approval through DSH's approval seam using the official PermissionRequest payload; protected metadata paths remain hard-denied.

</details>

<details>
<summary><b>Context, compaction, and review</b></summary>

- **Codex context** — Codex-style `AGENTS.md` discovery (project plus global `$CODEX_HOME/AGENTS.md` / `AGENTS.override.md`), official-field `<environment_context>` (cwd, shell, current date, timezone, permission profile), permission text rendered from the live DSH sandbox/approval policy, and skills catalog.
- **Context diffs** — automatically emits AGENTS.md, environment, model-switch, and mode-change diffs across turns, compaction, model switches, and cold resume.
- **Environment timezone** — on subscription routes, `<timezone>` and `<current_date>` derive from the selected subscription account proxy's exit location, cached by normalized proxy URL (6-hour TTL); when an account or proxy change alters the selected session proxy, the next step refreshes the session timezone and emits a one-time `<environment_context>` diff. Geographic metadata such as `exitIp`, country, and city stays in the internal cache and never enters model-visible context. A static IANA zone or `auto` overrides it; API-key routes use the host timezone by default.
- **Compaction** — official compaction prompt and trigger policy (pre-turn / mid-turn / optional post-turn), model-switch triggers, budget handling, and `/compact`; post-compaction ordering preserves context, carryover user message, summary, and the new user message.
- **Review command** — `/codex-review` accepts `--uncommitted` (default), `--base <branch>`, `--commit <sha>` with optional `--title <title>`, or custom review instructions.
- **Persistence and cold resume** — after a DSH restart or session cold resume, the plugin rebuilds context baselines, compaction state, persistent turn anchors, and hook turn IDs from durable session events.

</details>

<details>
<summary><b>MCP, skills, and hooks</b></summary>

- **MCP** — DSH MCP tools appear as Codex namespace/deferred tools (nested in Code Mode `exec` on RLite), plus MCP resource tools (`list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`).
- **Skills** — reads the live DSH skill registry into the Codex skills instructions; supports project/global `$CODEX_HOME` discovery and optional host skills reads.
- **Codex hooks** — supports `$CODEX_HOME/hooks.json`, trusted project `.codex/hooks.json`, and profile/plugin hook configs across:
  - lifecycle: `SessionStart`, `SessionEnd`, `UserPromptSubmit`, `Stop`, `Interrupt`
  - tools: `PreToolUse`, `PermissionRequest`, `PostToolUse`
  - subagents: `SubagentStart`, `SubagentStop`
  - compaction: `PreCompact`, `PostCompact`
  - observers: `PreModelRequest`, `PostModelRequest`
- **Default-deny hook trust** — the bundled preset sets `hooksBypassTrust: false`, so untrusted hooks do not run; configure `hooksTrustProject`, `hookStates`, or `hooksBypassTrust` explicitly in the preset config.
- **Hook handler types** — supports `command` and `mcp_tool` handlers (matching official 0.179.0; prompt/agent handlers are skipped); auxiliary requests such as `/codex-review` skip model-request hooks.

</details>

<details>
<summary><b>Subscription and API-key bridge details</b></summary>

- **ChatGPT subscription** — reuses `dsh-codex-subscription`'s account vault, login/settings UI, model catalog, and account proxies. Switching the active account makes the next request immediately use the new account and proxy candidates. Model requests do not go through the subscription plugin's native chat path; this plugin reshapes and sends them.
- **Proxies** — subscription routes select proxies fail-closed from the account proxy store / environment; a corrupt or invalid account-proxy file raises an error instead of falling back; subagents rotate through the account's proxy candidates; request failures never silently fall back to direct networking or another paid route, and there is no automatic cross-candidate failover.
- **API-key bindings** — send OpenAI-compatible Responses requests to the configured endpoint with Codex-shaped system/developer context, tools, reasoning, and metadata.
- **Strict model-visible isolation** — connectors, voice, sketch, phone remote control, Skydive, and the subscription plugin's persistent / ultra prompt contexts and other native request-side content do not enter Codex Replica model requests. Use a regular DSH preset with `dsh-codex-subscription` when you need the subscription plugin's native extensions.

> **Why does the preset filter DSH content?** DSH agent presets are scoped plugin overlays on a shared host, not standalone apps started from an empty scope: core services, global plugins, the ToolRegistry, systemPrompt contexts, and runtime-context from profile root layers are inherited by presets. Without modifying DSH itself, Codex Replica enforces fail-closed whitelists at public extension points: `persona` supplies the complete Codex system prompt and suppresses optional DSH runtime context, the tool root only exposes official Codex tools / MCP / explicit `extraTools`, and the pre-step plus Responses transport drop host or plugin-injected messages by source allowlist. DSH still owns sessions, permissions, approvals, MCP, attachments, and tool execution.

</details>

<details>
<summary><b>Common configuration options</b></summary>

On the Codex preset row (`codex-replica`):

| Option | Default | Purpose |
| --- | --- | --- |
| `enableUpdatePlan` | `false` | Expose `update_plan` and its instruction line |
| `enableExecTool` | `true` | Expose RLite / Code Mode `exec` / `wait` |
| `mcpTools` | `auto` | MCP tool visibility: `auto` / `off` / `direct` |
| `extraTools` | `[]` | Additional opted-in DSH plugin tool names |
| `includeDshSkills` | `true` | Include DSH skills in the Codex skills catalog |
| `environmentTimezone` | `auto` | `auto` (proxy-derived) or a static IANA zone |
| `reviewModel` | — | Model override for `/codex-review` turns |
| `hooksEnabled` / `hooksBypassTrust` / `hooksTrustProject` | `hooksBypassTrust: false` | Hook bridge and trust controls; untrusted hooks denied by default |
| `imageGeneration` | on | Set to `false` to hide `image_gen__imagegen` |
| `imageGenerationAnimation` | `false` | Enables GIF options in `image_gen__imagegen` |
| `tokenBudget` | off | Explicitly enables the experimental Token Budget flow (`new_context` / `get_context_remaining`, etc.) |

Bridge bindings and subscription fields are documented in [docs/SUBSCRIPTION.md](docs/SUBSCRIPTION.md).

</details>

<details>
<summary><b>Known boundaries</b></summary>

- The bundle reproduces official Codex's default model-visible behavior; a few DSH host boundaries remain, such as Code Mode not being a separate OS sandbox, unsupported on-demand MCP loaders, review using the same DSH session rather than a separate review session, browser-uploaded images lacking a sidecar original absolute path, and unsupported zsh/fish shell snapshots.
- Upstream default-disabled experimental features (`CurrentTimeReminder`, `RequestPermissionsTool`, `RolloutBudget`, `ContextManagement`, `AsyncCompaction`, `MemoryTool`, etc.) remain off by default; `TokenBudget` requires explicit config.
- See [docs/PARITY.md](docs/PARITY.md) and [docs/NOTES.md](docs/NOTES.md) for the complete residual list and verification methodology.

</details>

## FAQ

<details>
<summary>Do I need the Codex CLI?</summary>

No. Normal chat, tool calls, `/codex-review`, and subscription image generation all run through DSH and the Responses protocol. The official Codex 0.179.0 binary is only needed for the official differential parity tests (`npm run test:parity`).

</details>

<details>
<summary>How does this relate to dsh-codex-subscription?</summary>

They can be installed together and have different jobs:

- `dsh-codex-subscription` provides ChatGPT sign-in, the account vault, quota and model catalog, dedicated account proxies, and its own connectors/voice/sketch extensions;
- Codex Replica provides **Codex model behavior and the Responses provider bridge**. The subscription route reuses the former's account and model catalog, but requests are reshaped by Codex Replica and the tool surface follows official Codex strictly.

Subscription sign-in stays under **Settings → Codex subscription**; the Codex Replica settings page only manages provider bridge bindings.

</details>

<details>
<summary>After updating, the settings page returns HTTP 404 or the bridge says it is not running. What now?</summary>

DSH is usually still running an older process. The Host-side provider bridge and the browser settings page load separately; after updating the source or installing a new version, restart DSH once to release the old ESM module cache. Then open **Settings → Codex Replica** again. The same applies when `@local/dsh-codex-replica/provider` / `codex-replica-bridge` stays in a “not running” state.

</details>

<details>
<summary>The settings page says the ChatGPT subscription account is not signed in.</summary>

Sign in under **Settings → Codex subscription** (or check that the account has not expired). The Codex Replica page only reads the account state from the subscription plugin; if the bridge API itself returns 404, the page also falls back to a signed-out message, so first confirm the plugin is running.

</details>

<details>
<summary>Why is `image_gen__imagegen` missing from the model picker?</summary>

All of these must hold:

1. the current route is **Codex Replica (ChatGPT Subscription)** (API-key / WorkBuddy routes do not expose the tool);
2. the current model supports image input;
3. `imageGeneration` is not set to `false` (or `features.image_generation: false`);
4. the subscription account is signed in and on a paid plan.

Generated images are saved under `$CODEX_HOME/generated_images/<session>/`; enabling `imageGenerationAnimation` adds GIF options.

</details>

<details>
<summary>Why does the Codex preset filter DSH host-injected content?</summary>

DSH agent presets are scoped overlays on a shared host, not clean-room sandboxes: global plugins, the tool registry, systemPrompt contexts, and runtime-context from the root layer are visible to a preset. Without modifying DSH, Codex Replica blocks non-official Codex content at those public boundaries with strict allowlists, while DSH keeps owning sessions, permissions, approvals, MCP, attachments, and tool execution.

</details>

<details>
<summary>Why are hooks not firing?</summary>

The bundled preset defaults to `hooksBypassTrust: false`, so untrusted hooks are denied. Put hook declarations in `$CODEX_HOME/hooks.json` (or supply trusted `hookStates` / explicitly enable project trust in the preset config). See the Hooks section of [docs/PARITY.md](docs/PARITY.md) for the complete trust rules.

</details>

<details>
<summary>Which models can I use?</summary>

The model list and available reasoning efforts depend on your subscription account's model catalog (or your configured upstream gateway / model list). Built-in assets cover official `gpt-5.5` classic and the 14 official Responses Lite models; unknown slugs use the official synthetic fallback. Capabilities not returned by the account, model catalog, or gateway are not fabricated.

</details>

<details>
<summary>Where are credentials and runtime state stored?</summary>

- No credentials are shipped in the package.
- DSH credentials live in `$DSH_HOME/.credentials.yaml`.
- The subscription account vault and account proxies are managed by `dsh-codex-subscription`.
- Runtime state (such as proxy timezone cache and compaction fingerprints) lives under `$DSH_HOME/state/codex-replica`.
- Generated images live under `$CODEX_HOME/generated_images`.

</details>

<details>
<summary>How do I report a problem?</summary>

Open an issue at [GitHub Issues](https://github.com/240xu/dsh-codex-replica/issues) with:

- DSH version and plugin version (`@240xu/dsh-codex-replica`);
- route (subscription / API key) and model;
- reproduction steps;
- relevant logs or settings-page error text (redact credentials first).

</details>

## Update and uninstall

Use the DSH **Plugins** page to update or remove the plugin, then restart DSH as prompted. Uninstalling does not remove `dsh-codex-subscription` or other plugins.

<details>
<summary>Terminal commands</summary>

Install or update to a specific version:

```sh
dsh plugin --profile web add @240xu/dsh-codex-replica@0.2.2 --registry=https://registry.npmjs.org
```

Remove only this plugin:

```sh
dsh plugin --profile web remove @240xu/dsh-codex-replica
```

Restart DSH afterward so the Host bridge and client settings page load together.

</details>

<a id="agent-reference"></a>

## Agent and contributor reference

This repository implements the Codex model-visible contract, subscription / API-key provider bridge, and settings page. Day-to-day sessions, tool approvals, and workspace permissions remain owned by DSH; this plugin owns Codex request shaping, context, tools, compaction, hooks, and the bridge routes.

- Exact parity scope and residuals: [docs/PARITY.md](docs/PARITY.md)
- Subscription route and account proxy details: [docs/SUBSCRIPTION.md](docs/SUBSCRIPTION.md)
- Implementation notes and history: [docs/NOTES.md](docs/NOTES.md)
- Local development and packaging:

```bash
npm test                  # 824 unit tests
npm run test:mock         # 4 deterministic mock-gateway E2E suites
npm run test:parity       # 184-scenario differential matrix vs official Codex 0.179.0
npm run pack:npm -- /tmp/codex-replica-stage  # build the publishable @240xu package
```

- This checkout uses `@local/dsh-codex-replica` in `package.json` for local profile linking; `scripts/pack-npm.mjs` rewrites the published package to `@240xu/dsh-codex-replica`.

## Project and support

- **Focused on Codex replication and protocol bridging**: no accounts or credentials are bundled, and the plugin does not take over DSH's login, quota, or model-catalog pages; subscription features reuse `dsh-codex-subscription`.
- **Fail loudly**: subscription proxy/account failures follow the documented fail-closed chain without silently falling back to direct networking or another paid route; upstream API errors are returned as-is.
- **Verified against official Codex**: assets are extracted from pinned official Codex inputs, backed by a 184-scenario official differential matrix, 824 unit tests, and 4 mock E2E suites.
- **Community project**: not affiliated with or endorsed by DeepSeek or OpenAI; ChatGPT backends, DSH, and official Codex behavior may change independently.

For bug reports and focused compatibility fixes, use [GitHub Issues](https://github.com/240xu/dsh-codex-replica/issues).

[MIT](LICENSE)

[![powered by dsh](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
