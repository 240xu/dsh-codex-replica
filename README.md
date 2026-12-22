# dsh-codex-replica

DSH bundle with the `codex` agent preset: a model-visible replica of
`openai/codex` tag `rust-v0.179.0` for the `gpt-5.5` classic Responses profile
and the official `gpt-6.x` / `gpt-5.6` Responses Lite (Code Mode) profiles.

It supplies:

- the pinned Codex `gpt-5.5` instructions (and per-model GPT-6 instructions
  from `assets/model-profiles.json` / `assets/gpt-6/`) plus Codex's permission
  templates rendered from the live DSH sandbox/approval policy;
- Codex-style `AGENTS.md` / `<environment_context>` context injection;
- the Codex tool surface: `exec_command`, `write_stdin`, `apply_patch`,
  `view_image`, `list_agent_models`, `tool_search`, hosted `web_search`,
  `request_user_input`, goals (`get_goal`/`create_goal`/`update_goal`),
  multi-agent V1 tools, and opt-in `update_plan`, with Codex deferred-tool
  activation. Official Responses Lite models additionally expose the `exec`
  Code Mode tool (including `yield_time_ms`/`yield_control()` cells and `wait`
  resumption/termination) and the RLite top-level async/collaboration aliases;
- DSH integration through a dynamic preset tool root (replacing the static
  allow-list): DSH MCP tools (`mcp__<server>__<tool>`, deferred through
  `tool_search` and sent as namespaces in classic mode, nested under Code
  Mode `exec` on RLite), MCP resource tools, DSH skills read from the
  `ctx.skills` registry (project/user/file skills merged into Codex's
  `<skills_instructions>` catalog with roots; pathless skills exposed as
  `skills.list`/`skills.read`), and explicitly opted-in plugin tools via
  `extraTools`. DSH approval/guard hooks apply to every MCP call;
- Codex Plan/Default/Review collaboration modes, Codex compaction prompt and
  summary framing, and a Codex `hooks.json` bridge across
  `SessionStart`/`SessionEnd`, `UserPromptSubmit`,
  `PreToolUse`/`PermissionRequest`/`PostToolUse`, `Stop`,
  `SubagentStart`/`SubagentStop`, `PreCompact`/`PostCompact`,
  `PreModelRequest`/`PostModelRequest`, and `Interrupt`, supporting command and
  `mcp_tool` handlers, official-shaped shadow rollout JSONL transcripts
  (`transcript_path`/`agent_transcript_path`), per-turn UUID `turn_id` shared
  with model requests, session-snapshot hook environments (scrubbed by default,
  `hooksEnvMode: "official"` for exact replay), TOML hook declarations and
  config-layer discovery (system/user/project/legacy-managed config plus
  `/etc/codex/requirements.toml` managed hooks and `allow_managed_hooks_only`),
  session-flag TOML hooks (`sessionFlagsToml`, official
  `/<session-flags>/config.toml` key/source), profile-specific user config
  layers (`codexProfile` → `$CODEX_HOME/<profile>.config.toml` with its
  `[hooks.state]`), origin/disabled-reason layer tracking, and requirements
  layer composition (high-priority-first hook append, `managed_dir` conflict
  fail-closed),
  enabled Codex plugin hook bundles (official declaration/content hashes,
  `.hook-trust` baseline migration, `trusted_content_hash`, and
  `PLUGIN_ROOT`/`PLUGIN_DATA` env; plugin MCP hooks spawn the configured
  Codex `[mcp_servers.*]` stdio server with plugin env overlaid), official
  shadow rollout initial context (developer skills/permissions/deferred-tools
  message, full `<environment_context>`, AGENTS.md-aware `world_state`
  grouping/patch, official model `base_instructions` + provenance, deterministic
  model catalog/world-state fragment hashes, full `tool_search_output.tools`
  namespace payloads, and complete official-shaped `compacted` records for
  manual/auto/token-budget rollover compaction), plus RLite model-switch
  `world_state`/`turn_context` history tracking,
  standalone manual-compaction turn UUID agreement across
  PreCompact/PostCompact/model-request hooks and the shadow transcript, and
  official trust key/hash &
  `$CODEX_HOME/config.toml` `[hooks.state]` reading (plus
  `hooksBypassTrust`/`hookStates`, with project hooks behind
  `hooksTrustProject`);
- official model profiles (`assets/model-profiles.json`) and Responses Lite
  request shaping (`additional_tools`, GPT-6 multi-agent role/mode, RLite
  header, `parallel_tool_calls:false`, `reasoning.context:"all_turns"`), with
  provenance in `assets/gpt-6/provenance.json`;
- a `codex-replica` provider route with a Codex-shaped **Responses** transport
  (default for the bundle) and the older Chat Completions forwarding transport
  to the configured upstream provider endpoint (the repo default is WorkBuddy `wbcn`; swap the provider config for a real GPT account). The Responses route
  emits developer prompt/skills/permissions/tools context, environment context,
  Codex tool order, reasoning/verbosity, `client_metadata`, and filters
  DSH-only transcript context. Capture, golden-diff, mock-gateway and E2E
  scripts live in `scripts/` (`sync-codex-assets.py`, `extract-gpt6-assets.py`,
  `mock-responses-gateway.js`, `codex-mock-e2e*.js`, `sdk-drive.js`,
  `codex-recorder.js`, `diff-requests.py`, `parity-check.py`).
- a second `codex-replica-subscription` provider route ("Codex Replica (ChatGPT
  Subscription)") that reuses the installed WSL043 subscription account vault,
  login/settings UI, and model catalog, while sending the same Codex-shaped
  Responses body through our transport. A **Codex Replica** settings section
  manages the generic provider binding table (source provider, auth mode,
  endpoint, shaping toggles) through the DSH config editor. See
  `docs/SUBSCRIPTION.md`.

See `docs/PARITY.md` for what is exact and what is protocol-mapped.

## Usage

- Open a new session and choose the **Codex Replica** agent preset (`codex`).
- Manage provider bridge bindings in **Settings → Codex Replica** (source
  provider, bridge route id, auth mode, upstream URL, Codex shaping toggles).
  Saving uses DSH's config editor and reloads the bridge plugin.
- For the ChatGPT subscription route, sign in under **Settings → Codex
  subscription** first (the installed `dsh-codex-subscription` bundle owns the
  account vault and login UI), then select **Codex Replica (ChatGPT
  Subscription)** in the model picker. Models in `assets/model-profiles.json`
  with `useResponsesLite: true` (for example `gpt-6.3-astra`) automatically use
  the Responses Lite envelope and GPT-6 prompt assets; `gpt-5.5` uses the
  classic Responses shape.
- `/codex-review` accepts the official `codex exec review` targets:
  `--uncommitted` (the default), `--base <branch>` (resolved with
  `git merge-base` in the session working directory), `--commit <sha>`
  with optional `--title <title>`, or custom review instructions. Set
  `reviewModel` (or `review_model`) on the `codex-replica` preset config or a
  bridge binding to mirror Codex's `review_model` override: review turns use
  that model's profile, default/validated reasoning effort, metadata, and
  headers while normal turns keep the selected model (Responses transport);
  the legacy Chat Completions/forward transport applies the same model and
  reasoning-effort override. Options may appear before or after a positional
  prompt until a `--` terminator, following official clap semantics: target
  flags conflict with a prompt (`--title` with a non-commit target or prompt is
  ignored), option-like flag values require `--flag=value` (or a non-hyphen
  token), and `--` makes all following text prompt instructions. A
  whitespace-only `reviewModel` interrupts the review with official
  `Review was interrupted. Please re-run /review and wait for it to complete.`
  and sends zero model requests on both command and pre-step fallback paths.
  Model lookup matches official Codex (case-sensitive longest prefix, then a
  single `namespace/slug` suffix retry); unmatched slugs use Codex's synthetic
  fallback profile (classic Responses without `text`/verbosity, `summary:
  "auto"` reasoning, no default effort, no `apply_patch`/`tool_search`, direct
  `message_user` tool, short skills instructions, full configured slug in
  `model`/metadata).

## Limitations and data flow

- The subscription bridge depends on the installed WSL043
  `dsh-codex-subscription` plugin for login/settings UI and the model catalog;
  its native account-proxy isolation (or the legacy
  `DSH_CODEX_SUBSCRIPTION_PROXY` / `$DSH_HOME/codex-subscription.proxy`
  override) must be configured, fail-closed.
- For subscription bindings, `<environment_context>` resolves its timezone
  automatically from the active account proxy's exit location (cached per
  proxy URL in memory and a hashed disk cache under
  `$DSH_HOME/state/codex-replica/proxy-timezones.json`), and the matching
  `current_date` follows that zone. Each subagent session is assigned its own
  proxy from the account's primary/backup/default candidate rotation, and its
  context timezone follows that assigned proxy. The native `openai-codex`
  provider from `dsh-codex-subscription` is treated as `auto` too, so choosing
  it directly without a bridge binding still follows the account proxy. Set
  `environmentTimezone` (or `environment_timezone`) to a static IANA zone to
  override, or `auto` to request proxy lookup explicitly; API-key bindings
  default to the host local timezone.
- Model requests shaped by the Codex Responses transport are sent to the
  configured upstream endpoint (ChatGPT backend for subscription bindings or
  the configured OpenAI-compatible endpoint for API-key bindings). The optional
  `captureFile` transport option writes request bodies locally when configured.
- `reviewModel` overrides apply to both the Responses transport (the bundle
  default and the route used for official comparison) and the legacy Chat
  Completions/forward transport (model and reasoning-effort override; Codex
  profile-specific request shaping remains Responses-only). Empty/whitespace
  `reviewModel` is handled in the command and pre-step fallback paths; direct
  provider calls without those paths still fail closed with
  `reviewModel must not be empty`.
- Known model-visible and host-only residuals are listed in `docs/PARITY.md`
  and `docs/NOTES.md`. Notably, on-demand MCP tool loading is not supported in
  Codex mode (configure MCP servers with eager `toolLoading`), DSH MCP server
  instructions and host prompt sections are suppressed by the complete Codex
  persona, Codex multi-agent `agent_type` roles/service tiers/environment ids
  are implemented for config-driven schema/validation, role model/effort/
  service-tier/developer-instruction/`features.shell_tool`/`skills.include_instructions`
  overrides, custom usage/mode hints, wait timeouts, wait-tool/override exposure,
  `disable_direct_message`, `tool_namespace`, and role skill name/path
  disable and bundled lists (execution-environment filtering remains partial;
  `preserve_fork_prefix=false` follows official truncated fork history;
  full-history forks inherit the parent request prefix verbatim and
  place role developer instructions after the child preface, with role
  feature/skill restrictions emitted as incremental tool declarations and
  skills-update notices; classic V1 `usage_hint_text` replaces the spawn
  guidance suffix), the full asynchronous
  user-question/message UI flow remains partial, and a hostile-code V8 isolate (the Code Mode runtime is
  isolated from host objects/cancelable but not a separate OS sandbox) remains
  a limitation. Hook-bridge host-only residuals (DSH transcript paths and
  numeric turn IDs, scrubbed hook child environment, and the DSH trust-state
  key/hash format) are documented in `docs/PARITY.md`.

## Verification

```bash
npm test              # unit tests
npm run test:mock     # deterministic mock-gateway E2E (classic + RLite + DSH MCP/skills)
npm run test:parity   # differential CLI parity vs official Codex 0.179.0 (requires official binary)
npm run test:parity:hooks  # differential hooks scenarios only
```

The mock gateway (`scripts/mock-responses-gateway.js`) records requests and
streams scripted Responses events; `scripts/codex-mock-e2e.js` verifies the
classic profile (`exec_command`, reasoning replay, custom `apply_patch`, native
`tool_search`), `scripts/codex-mock-e2e-rlite.js` verifies the RLite profile
(`additional_tools`, GPT-6 prompt/role/mode, custom `exec`, nested tools,
top-level aliases, reasoning replay), and `scripts/codex-mock-e2e-dsh.js`
exercises a real stdio MCP server (`tools/mock-mcp-server.js`) plus a project
`.dsh/skills` fixture across classic `tool_search`/namespace calls and RLite
nested Code Mode calls. All three scripts resolve the plugin from the current
checkout, isolate `CODEX_HOME`, `HOME`, `TMPDIR`, and `XDG_*`, and create work
roots under a `.git`-free temporary base so host `/tmp` pollution cannot change
project-root discovery; they run without external network access. Profiles are
generated from a minimal manifest unless `CODEX_MOCK_PROFILE` explicitly points
to an existing profile (missing or malformed explicit profiles fail fast).

`scripts/codex-official-parity.js` is a differential mock-gateway check: it
runs the official Codex 0.179.0 CLI (with `features.plugins=false`, so no plugin
network sync) and the DSH Codex Replica against the same scripted Responses
fixture in the same isolated workspace/HOME/`CODEX_HOME`, then compares the
captured request bodies and functional HTTP headers field by field. Header IDs
are normalized through the same placeholder table as `client_metadata` and
cross-checked against it. Transport framing (`host`/`content-length`) is
verified for consistency, while the known DSH fetch-layer extras
(`accept-language`, `connection`, `sec-fetch-mode`) are explicitly exempted.
Strict JSON object key order and raw `x-codex-turn-metadata` serialization are
checked by default (`client_metadata` map order excepted; disable with
`--no-strict-key-order`). Only opaque generated item IDs, session/thread/turn/
window IDs (shape/derived-window validated and correlated across requests),
numeric `turn_started_at_unix_ms` timestamps, runtime tool-output `Chunk ID`/
`Wall time`/`Process running with session ID`/`<command_sessions>` session-ID
tokens, and multi-agent opaque JSON fields are canonicalized; omitted counts,
cell IDs, and all other strings/structures are compared verbatim. The warm
follow-up and auto-compaction scenarios explicitly map official `cold_resume`
to DSH warm `new`; the separate `cold-resume` scenario resumes DSH in a new
process and requires `cold_resume` on both sides. The parity preset disables
DSH-extra skill providers (`includeDshSkills: false`) for a clean official
comparison; DSH skill integration is covered by `test:mock`. `CODEX_OFFICIAL_BIN`
must point to a Codex 0.179.0 binary (version-checked); alternatively
`CODEX_OFFICIAL_ARCHIVE` or `~/codex-docker/downloads/codex-0.179.0-linux-x64.tgz`
is extracted and verified. Scenarios cover gpt-5.5/gpt-6.3-astra baselines,
classic/RLite tool chains, review, follow-up and cold-resume turns, error paths,
view_image/user images, custom/repo/system skills plus skills discovery and
ancestor roots (including `--scenario system-skills`, which resets `CODEX_HOME`
to a clean state for DSH so it must install the official bundled system skills
itself), Code Mode yield/notify, classic `list_agent_models`,
multi-agent flows (V1 lifecycle/resume; V2 list, queue-only send_message +
followup_task MESSAGE/NEW_TASK, plaintext vs encrypted agent_message,
fork_turns none, interrupt/follow-up, and two-child ordering/path_prefix),
auto/manual compaction, and a deterministic multi-query `tool_search` chain. The exec-environment scenarios (`tty`, `tty-env`,
`tty-parallel`, `tty-shell-env`) cover unified-exec PTY sessions, environment
probes, parallel sessions, and login-shell snapshot environment restoration
with a non-fixed host locale (including requested `sh`/`dash` command shells
and `ENV` handling), plus dynamic numeric session-ID/placeholder
normalization and `{{match.N}}` fixture matching. The hooks scenarios
(`hooks`, or individually `hooks-context`, `hooks-deny`, `hooks-rewrite`,
`hooks-postblock`, `hooks-stop`, `hooks-untrusted`, `hooks-config-compat`,
`hooks-rewrite-image`, `hooks-env`, `hooks-model-request`,
`hooks-permission-allow`, `hooks-permission-deny`, `hooks-mcp-tool`,
`hooks-transcript`, `hooks-transcript-rich`, `shadow-compaction-auto`,
`shadow-compaction-manual`, `shadow-compaction-token-budget`,
`shadow-compaction-post-turn`, `shadow-compaction-mid-turn`,
`shadow-token-budget-auto-reset`, `shadow-token-budget-tool-output-rollover`,
`shadow-compaction-comp-hash-change`, `shadow-compaction-model-downshift`,
`shadow-token-budget-fallback-reminder`,
`shadow-model-switch-rlite`, `shadow-model-switch-classic`, `hooks-env-exact`, `hooks-trust-config`,
`hooks-toml-config`, `hooks-plugin-layer`, `hooks-plugin-mcp`,
`hooks-session-flags`, `hooks-profile-config`, `hooks-subagent`) cover hook
additional context, deny, `updatedInput` rewrites, post-tool blocking, Stop
continuations, config compatibility, image rewrites, hook cwd/environment
probes, model request observer payloads, PermissionRequest approval
allow/deny, `mcp_tool` execution with placeholder expansion, shadow rollout
transcript semantics/timing/turn IDs, official-mode hook environments, and
`config.toml` `[hooks.state]` trust, TOML hook declarations with trusted-hash
execution, Codex plugin hook bundles with plugin env, plugin MCP hook
execution with plugin/config env injection, `-c` session-flag TOML hooks,
profile-specific user config layers with profile state trust, strict shadow
initial developer/environment/world_state parity, and parent/child
SubagentStart/SubagentStop shadow rollout transcripts; the Round 7–9
additions assert AGENTS.md/base_instructions/model_catalog/agents_md/
tool_search_output parity, strict compacted records (replacement history/
metadata, retained_context, window IDs/number, compaction response ID, latest
token usage, resume metadata) for manual/auto/post-turn/mid-turn/token-budget
variants and RLite classic→RLite / RLite→RLite model-switch compaction, RLite
initial and resumed model-switch developer items and
`world_state.top_level_tools` declaration hashes, custom `model_catalog_json`
classic model-switch history, official `item_completed` event rows
(UserMessage/AgentMessage/CommandExecution/ContextCompaction), token-budget
tool-output context and reminder/fallback notices, and cold-resume compaction
response-ID persistence. Compaction response IDs persist atomically in a
private `.state/compaction-response-ids` sidecar so cold-resumed transcripts
keep historical `compaction_response_id` values. They pair the
official `--dangerously-bypass-hook-trust` flag with the replica preset's
`hooksBypassTrust` (and `hookStates`), so `hooks-untrusted` verifies that both
sides skip untrusted hooks; captured hook logs are validated and written by
`--dump`. Review
and skills-ancestor scenarios exercise git workspace metadata; compaction
scenarios intentionally use a non-git workspace because official compaction
`workspaces` metadata is published asynchronously and can be absent, hash-only,
or complete.
`--dump <prefix>` writes
`<prefix>.<model>.<side>.<n>.json` (and `.headers.json`) so multi-model runs do
not overwrite each other.
