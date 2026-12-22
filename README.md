# Codex Replica for DeepSeek Harness

[English](README.md) · [简体中文](README.zh-CN.md)

`@240xu/dsh-codex-replica` is a [DeepSeek Harness](https://github.com/deepseek-ai/dsh) bundle that adds a **Codex Replica** agent preset and a **Codex-shaped Responses provider bridge**. The preset reproduces the model-visible behavior of `openai/codex` `rust-v0.179.0` for the classic `gpt-5.5` profile and the official Responses Lite (`gpt-6.x` / `gpt-5.6`) profiles; the bridge routes DSH model requests through a Codex-compatible Responses request shape.

## Highlights

- **Model-aware Codex preset** — pinned `gpt-5.5` instructions, per-model GPT-6 instructions for all 14 official Responses Lite models, official synthetic fallback for unknown model slugs, and matched prefix/namespace slug resolution.
- **Official reasoning levels** — the full official model effort sets are exposed, including `ultra` and time-budgeted `persistent` mode with deadline renewal and durable turn-anchor restoration.
- **Codex context** — Codex `AGENTS.md` discovery (project + global `$CODEX_HOME/AGENTS(.override).md`), `<environment_context>` with official fields, permission templates rendered from the live DSH sandbox/approval policy, skills catalog, and context diffs across turns, compaction, model switches, and cold resume.
- **Codex tool surface** — `exec_command`, `write_stdin`, custom Lark `apply_patch`, `view_image`, `list_agent_models`, `tool_search` with deferred namespace activation, hosted `web_search`, `request_user_input`, goals (`get_goal`/`create_goal`/`update_goal`), multi-agent V1/V2 tools, opt-in `update_plan`, and Responses Lite Code Mode (`exec`, `wait`, yielded cells, async/collaboration helpers).
- **Official image generation** — `image_gen__imagegen` (classic namespace and Code Mode `generatedImage()`), with official schema/descriptions, Images API requests through the ChatGPT subscription proxy, GIF/transparent/reference options, Codex `$CODEX_HOME/generated_images` artifacts, and paired image + output-hint replay.
- **Responses Lite parity** — model-specific `additional_tools`, multi-agent role/mode instructions, V1 `multi_agent_v1` and V2 `collaboration` surfaces, `reasoning.context: "all_turns"`, RLite headers, and per-model reasoning-effort capabilities including persistent/ultra wire normalization.
- **MCP, skills and hooks** — DSH MCP tools as Codex namespaces/deferred tools (nested under Code Mode on RLite), MCP resource tools, DSH skills read from the live skill registry, and a Codex `hooks.json` bridge covering SessionStart/SessionEnd, UserPromptSubmit, PreToolUse/PermissionRequest/PostToolUse, Stop, SubagentStart/SubagentStop, PreCompact/PostCompact, PreModelRequest/PostModelRequest, and Interrupt.
- **Provider bridge** — a Responses transport with Codex request shaping and two usage paths:
  - **API-key binding** (`codex-replica`): routes to a configured OpenAI-compatible endpoint;
  - **ChatGPT subscription binding** (`codex-replica-subscription`): reuses the installed `dsh-codex-subscription` plugin's account vault, login/settings UI, model catalog, and dedicated account proxy.
- **Settings UI** — manage bridge bindings in **Settings → Codex Replica**; subscription route login and proxy management remain in **Settings → Codex subscription**.

For the exact parity scope and known residuals, see [docs/PARITY.md](docs/PARITY.md). Subscription details are in [docs/SUBSCRIPTION.md](docs/SUBSCRIPTION.md).

## Requirements

- DSH `^0.3.0-rc.3` (`engines.dsh`)
- Node.js `>=22`
- For the subscription bridge: the separately installed `dsh-codex-subscription` plugin and its account proxy configuration (fail-closed by default)
- For official parity tests only: an official Codex 0.179.0 binary (`CODEX_OFFICIAL_BIN` or `CODEX_OFFICIAL_ARCHIVE`)

## Install

Install through DSH's plugin manager — from the official npm registry so a lagging mirror cannot install an older release:

```bash
# confirm the version exists first
npm view @240xu/dsh-codex-replica version --registry=https://registry.npmjs.org

dsh plugin --profile web add @240xu/dsh-codex-replica@0.2.1 --registry=https://registry.npmjs.org
```

Then restart the DSH process so both the Host plugin and client bundle are loaded.

The bundle patch registers the Codex Replica preset and bridge rows. If your profile already has a `codex-replica-bridge` row, its bindings are managed through the settings UI / profile patch.

## Quick start

1. Open a new session and choose the **Codex Replica** preset (`codex`).
2. Choose your route in the model picker or provider settings:
   - For the **API-key** bridge, add a binding under **Settings → Codex Replica** with a source provider, upstream URL, auth mode, and shaping toggles.
   - For **ChatGPT subscription**, sign in under **Settings → Codex subscription**, then choose **Codex Replica (ChatGPT Subscription)** in the model picker.
3. Select a model. `gpt-5.5` uses the classic Responses profile; the official `use_responses_lite` models (`gpt-6.x`, `gpt-5.6-*`, `gpt-daybreak-*`, `codex-auto-review`) automatically use the Responses Lite envelope and their own prompt/role assets. Unknown slugs fall back to Codex's synthetic profile.

## Configuration

Preset options live on the `codex-replica` row in the profile patch / settings:

| Option | Default | Purpose |
| --- | --- | --- |
| `enableUpdatePlan` | `false` | Expose `update_plan` and its instruction line |
| `enableExecTool` | `true` | Expose RLite/Code Mode `exec`/`wait` tools |
| `mcpTools` | `auto` | `auto` / `off` / `direct` MCP tool visibility |
| `extraTools` | `[]` | Additional opted-in DSH plugin tool names |
| `includeDshSkills` | `true` | Include DSH skills in the Codex skills catalog |
| `environmentTimezone` | `auto` | `auto` (proxy-derived) or a static IANA zone |
| `reviewModel` | — | Model override for `/codex-review` turns |
| `hooksEnabled` / `hooksBypassTrust` / `hooksTrustProject` | `hooksBypassTrust: false` | Codex hook bridge controls; untrusted hooks are denied by default |

Bridge bindings and subscription-specific fields are documented in [docs/SUBSCRIPTION.md](docs/SUBSCRIPTION.md).

### Environment timezone

For subscription-backed routes, `<environment_context>` derives `<timezone>` and `<current_date>` from the active `dsh-codex-subscription` account's network proxy exit location. The result is cached by normalized proxy URL in memory and `$DSH_HOME/state/codex-replica/proxy-timezones.json` (6-hour TTL, with exit IP/region metadata for provenance). Bridge subagents rotate through the account's proxy candidates and use the timezone of their assigned proxy. API-key/stock provider routes use the host timezone by default. Set `environmentTimezone` to a static IANA zone (or `auto`) to override; the default preset value is `auto`. The model-visible `<environment_context>` itself remains the official Codex shape — only `<timezone>` and the derived `<current_date>` are exposed.

### Review command

`/codex-review` accepts the official `codex exec review` targets: `--uncommitted` (default), `--base <branch>`, `--commit <sha>` with optional `--title <title>`, or custom review instructions. `reviewModel` (or `review_model`) mirrors Codex's review-model override for both the Responses bridge and the legacy forward adapter.

## Verification

```bash
npm test                 # 824 unit tests
npm run test:mock         # 4 deterministic mock-gateway E2E suites (classic, RLite, DSH MCP/skills)
npm run test:parity       # full 184-scenario differential matrix vs official Codex 0.179.0
npm run test:parity:hooks # hooks scenarios only
npm run test:parity:mcp   # MCP parity scenarios only
```

The full parity matrix requires the official binary; see [docs/PARITY.md](docs/PARITY.md) for scenario coverage, canonicalization rules, and `--dump` usage. Unit and mock tests need no external network access.

## Limitations and data flow

- The subscription bridge depends on the separately installed `dsh-codex-subscription` plugin and its account proxy store; proxy and timezone failures are fail-closed or fall back only along the documented chains.
- The Responses transport sends model requests to the configured upstream endpoint (ChatGPT backend for subscription bindings or the configured OpenAI-compatible endpoint for API-key bindings); optional capture files are opt-in.
- Code Mode runs in an isolated child process/VM with timeout/abort/terminate controls, but is not a separate OS sandbox. On-demand MCP tool loading is not supported in Codex mode (use eager MCP servers). Some asynchronous user-question UI flows and host-side hook/transcript projections are approximations; see [docs/PARITY.md](docs/PARITY.md) and [docs/NOTES.md](docs/NOTES.md) for the complete residual list.
- `ultra` and `persistent` are exposed for models whose official profile supports them; the transport maps them to their official wire efforts (`ultra` → `xhigh`/`max`, `persistent` → `disabled`) and injects the official persistent fragments. DSH's model picker shows the levels returned by the route.
- `image_gen__imagegen` uses the active ChatGPT subscription credential/proxy and `$CODEX_HOME/generated_images`; API-key/WorkBuddy bindings do not expose it.
- `write_stdin` input to elevated terminals and `apply_patch` writes outside writable roots request approval through DSH's approval seam using the official PermissionRequest payload; untrusted Codex hooks are denied by default in the bundled preset.
- Credentials never ship in the package. DSH credentials live in `$DSH_HOME/.credentials.yaml`; runtime state lives under `$DSH_HOME/state/codex-replica`.

## Development

This checkout uses `@local/dsh-codex-replica` in `package.json` so a live DSH profile can link it directly. `npm run pack:npm` stages the publishable package with the public name `@240xu/dsh-codex-replica` and rewrites the bundle specifiers in the staged copy; the published tarball is self-consistent and installable with `dsh plugin add`. Use `node scripts/pack-npm.mjs <dir>` to build a staging directory without publishing.

```bash
npm run sync          # regenerate assets from pinned Codex inputs when available
npm test
npm run test:mock
npm run test:parity
```

## License

MIT — see [LICENSE](LICENSE).
