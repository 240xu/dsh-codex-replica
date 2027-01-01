# Implementation notes and roadmap

This file records the current parity status, design decisions, and the ordered
plan for the remaining bundle-only work. It is updated as implementation lands.

## Scope and invariants

- Goal: make the codex preset's agent-loop environment match `openai/codex`
  `rust-v0.179.0` (`gpt-5.5` profile). Codex functional HTTP request headers
  are aligned (see `docs/PARITY.md`); auth/OAuth/subscription account
  integration remains intentionally untouched.
- The default model route is the Codex-shaped Responses transport. Legacy Chat
  Completions forwarding remains only as an explicit opt-in.
- Do not modify `/opt/dsh-0300rc` or the user profile. Remaining host-only
  limitations are documented in `docs/PARITY.md`.
- No runtime `@deepseek-ai/*` imports in this bundle; vendored JS/tables live in
  `vendor/`.

## Current verification

- `npm test` — 1855 unit tests (the suite includes timing-sensitive async tests; run on an unloaded host for stable results).
- `npm run test:parity:token-budget` — 17 deterministic differential scenarios
  covering classic/RLite token-budget context/tools/guidance, model-owned
  defaults, history-ingest metadata, `get_context_remaining` (including Code
  Mode `{tokens_left}`), reminder/fallback ordering, pre-turn/new_context/
  auto/manual window resets, `body_after_prefix`, `context_window_as_tool_output`
  rollover, and RLite resets; `npm run test:parity:goal-budget` covers goal
  budget_limit steering (both also appended to `test:parity`).
- `npm run test:mock` — deterministic local mock-gateway E2E for both profiles plus DSH integration: classic gpt-5.5 (`exec_command`, reasoning replay, custom `apply_patch`, native `tool_search`, 6 requests), gpt-6 Responses Lite (`additional_tools`, GPT-6 prompt, `exec` code mode with nested `exec_command`/`apply_patch`, top-level `list_agent_models`/`sleep` aliases with namespace replay, reasoning replay, 7 requests), and `codex-mock-e2e-dsh.js` with a real stdio MCP server + project `.dsh/skills` fixture (classic deferred `tool_search` → MCP namespace call → `skills.read`, RLite nested MCP call + skills catalog/`skills.list`, 4 + 2 requests). Work roots use a `.git`-free temp base with isolated `TMPDIR`/`XDG_*`; profiles are minimal unless `CODEX_MOCK_PROFILE` explicitly supplies one.
- `npm run test:parity` — differential mock-gateway verification against the
  official Codex 0.179.0 CLI (`scripts/codex-official-parity.js`) with
  `features.plugins=false` (offline) and process-group cleanup. It compares
  parsed body values, functional HTTP headers (transport framing verified,
  DSH fetch-layer extras exempted), and strict JSON key-order/raw
  `x-codex-turn-metadata` serialization (`client_metadata` map order excepted;
  disable with `--no-strict-key-order`). Generated item IDs, session/thread/
  turn/window IDs (shape/derived-window validated and correlated across
  requests), numeric `turn_started_at_unix_ms`, runtime tool-output Chunk
  ID/Wall time/`Process running with session ID`/`<command_sessions>`
  session-ID tokens, and multi-agent opaque JSON fields are canonicalized;
  omitted counts, cell IDs, and everything else are compared verbatim. The
  warm follow-up and auto-compaction scenarios explicitly map official
  `cold_resume` to DSH warm `new`; the separate cold-resume scenario resumes
  DSH in a new process and requires `cold_resume` on both sides. Scenarios cover
  baselines, classic/RLite tool chains, review, follow-up/cold-resume turns,
  error paths, view_image/user images, skills roots/discovery/ancestors, Code
  Mode yield/notify, classic `list_agent_models`, multi-agent flows,
  auto/manual compaction, a deterministic multi-query `tool_search` chain, and
  exec-environment PTY scenarios (`tty`, `tty-env`, `tty-parallel`,
  `tty-shell-env`; dynamic session IDs and `{{match.N}}` fixture matching;
  `tty-shell-env` exercises non-fixed locale login-shell snapshot env
  restoration, requested `sh`/`dash` command shells (`sh -c` inner execution and
  POSIX ENV handling), and selection-cwd fallback), plus the hooks scenarios
  (`--scenario hooks`, or individually `hooks-context`, `hooks-deny`,
  `hooks-rewrite`, `hooks-postblock`, `hooks-stop`, `hooks-untrusted`,
  `hooks-config-compat`, `hooks-rewrite-image`, `hooks-env`,
  `hooks-model-request`, `hooks-permission-allow`, `hooks-permission-deny`,
  `hooks-mcp-tool`, `hooks-transcript`, `hooks-env-exact`,
  `hooks-trust-config`, `hooks-toml-config`, `hooks-plugin-layer`,
  `hooks-plugin-mcp`, `hooks-session-flags`, `hooks-profile-config`,
  `hooks-subagent`) covering
  model-visible hook context/deny/`updatedInput`/post-block/Stop-continuation
  behavior, config compatibility, hook cwd/environment logs, Pre/PostModelRequest
  observer payloads, PermissionRequest allow/deny, `mcp_tool` handlers with
  placeholder expansion, shadow rollout transcript semantics/timing/turn IDs,
  official-mode hook environment replay, and `config.toml` `[hooks.state]`
  trusted-hash execution, TOML hook declarations, Codex plugin hook bundles
  with plugin env, plugin MCP hooks with plugin/config env, session-flag TOML
  hooks, profile-specific user config layers, strict shadow initial
  developer/environment/world_state context, and SubagentStart/SubagentStop
  parent/child shadow transcripts. Hook scenarios
  pass official `--dangerously-bypass-hook-trust` for trusted fixtures and wire
  the replica preset's `hooksBypassTrust`/`hookStates`; `hooks-untrusted` sets
  `hooksBypassTrust: false` so both sides skip untrusted hooks. Captured
  `hook-log.jsonl` event sequences and `stop-count` are validated on every run,
  and `--dump` writes request/header dumps plus captured hook files; the
  remaining hook residuals (model-catalog world-state hashes, optional
  compacted fields, host-configured MCP server plugin env, default env
  scrubbing vs opt-in official mode, rollout-budget host accounting, and
  `background_compaction`) are documented in `docs/PARITY.md`. `--dump` names include the
  model so multi-model runs do not overwrite each other. The official binary
  must be Codex 0.179.0 (verified via `--version`);
  profiles are hermetic by default.
- `scripts/codex-official-parity.js` also preserves original user/view_image
  bytes, raw upload paths, unprocessable-image markers, and Code Mode notify
  outputs via `DSH_HOME/cache` sidecars for replay. User-image scenarios cover
  paths, MIME sniffing, invalid placeholders, unsupported declared MIME,
  21-image batches, warm history replay, cold resume, and ref-identity
  collisions (same bytes/path collisions plus distinct originals normalizing to
  one attachment id; `npm run test:parity:userimage`; see
  `docs/USERIMAGE-PARITY.md`).
- `python3 scripts/diff-requests.py --strict` — exit 0 (historical baseline
  capture and documented differences only).
- `python3 scripts/parity-check.py codex-6beeedbf-d30f-4868-83a9-d5e9b0ad2a14 --strict` — exit 0.
- `assets/gpt-5.5/provenance.json` — 20/20 sha256 entries verified.
- `assets/gpt-6/provenance.json` — 59/59 asset sha256 entries verified (15 official model profiles, per-model GPT-6 instructions/roles, pinned gpt-6.3-astra tools/role/mode).

## Settled design decisions

1. **Codex-native defaults** (`src/responses-transport.js`,
   `CODEX_TRANSPORT_DEFAULTS`): custom Lark `apply_patch`, namespaces, native
   `tool_search` plus `tool_search_call`/`tool_search_output`, hosted
   `web_search`, `goal_objective` agent output, deferred tools, skills/tools
   context. `false` flags are compatibility opt-outs only.
2. **Deferred tools**: in native tool_search mode, activated deferred tools are
   exposed only through `tool_search_output` history, never added back to the
   request-level tool list.
3. **tool_search**: JS BM25 modeled on Rust `bm25` 2.3.2, upstream
   `default_tool_search_text` plus custom multi-agent `search_info` strings,
   exact `stop-words` 0.9.0 NLTK list, vendored Snowball stemmer, and an exact
   JS port of `deunicode` 1.6.2 tables. All four official golden queries match.
4. **Subagents**: `resume_agent` uses Plan A through public
   `ctx.agents.resume` + `ctx.sessionQuery.readSession`, restoring the preset
   and delegation context without injecting a synthetic wake message; handles
   are tracked by the plugin for wait/send/close. `send_input` uses the public
   Agent queue/steer APIs for live targets and falls back to DSH `sendMessage`
   only for cold targets when restore-only services are absent.
5. **No host changes**: host-only residuals are documented in
   `docs/PARITY.md`; model-visible gaps are implemented in the bundle.
6. **DSH MCP / skills / plugin integration**: the preset uses a bundle-local
   filtered `ToolRegistry` root via `ctx.tools.setRoot()` (replacing the static
   `dsh-tool-registry-native` allow list). It admits the fixed Codex tools,
   `mcp__*` tools and on-demand `mcp__<server>__load_tools` loader tools
   (unless `mcpTools:'off'`), MCP resource tools,
   `skills__list`/`skills__read`, `web_fetch` when a DSH fetch provider is
   available (`webFetch:false` hides it), configured plugin tools from the
   exact `CONFIGURED_DSH_PLUGIN_TOOLS` allowlist, and explicit `extraTools`
   opt-ins. `dsh-skill-filesystem` is mounted in the preset; `ctx.skills`
   snapshots are published as a durable digest-tracked `codex-skills` catalog
   and merged into `<skills_instructions>`. Eager MCP tools are deferred
   through `tool_search` on classic and nested under Code Mode `exec` on RLite,
   with bidirectional namespace/member mapping. The `complete: true` persona
   suppresses generic host prompt sections, but plugin guidance sections
   (`superpowers:bootstrap`, `websearch:research`, `timeline:planning`) are
   captured and appended to `codex_instructions` on `system-prompt/assemble`,
   and MCP server instructions are captured per session and injected into
   bridge namespace descriptions / stock `<mcp_server_instructions>` blocks.
   On-demand loader tools are admitted, but server-side on-demand loading E2E
   behavior is not fully verified.

## Ordered implementation plan (bundle-only)

1. [x] **SubagentStart/SubagentStop hooks** — implemented bundle-only:
   - `spawn_agent` reserves a `childId`, runs `SubagentStart` before activation,
     and queues hook context / stop decision for the child's first pre-step;
   - local `SubagentStop` runs on serial `agent/turn-stopping` and steers a
     `<hook_prompt>` continuation when blocked (external subagents still use
     observe-only `subagent/end`);
   - regression tests added for both paths; hooks suite initially 38/38
     passing (current suite 56/56; see item 18).
2. [x] **PreCompact/PostCompact + compaction selection/carryover**:
   - [x] PreCompact/PostCompact hooks via a bundle plugin loaded inside the
     preset's isolated `compaction` group (`src/compaction-entry.js`): wraps the
     live engine's public `compactIfNeeded`/`compactRegion`/`compactNow`
     methods, runs hooks before/after, and turns automatic hook stops into a
     pending-turn rejection through a later `agent/pre-step` listener. Manual
     hook stops raise command errors.
   - [x] Automatic compaction selection expands to the full non-system
     surface so the summary input includes the complete prefix (fallback to the
     DSH range when the expanded edge is unbalanced); the wrapper records the
     newest real user messages under Codex's 20k-token budget (ceil UTF-8
     bytes/4, text parts only, head/tail truncation notice) and the transport
     replays them after post-compaction context and before the summary.
   - [x] Manual `/compact` runs a bundle-side full-prefix transaction via
     public session APIs (`compaction/start`/`summary`/`end` + `user/message`
     surface replace) with carryover capture; it resolves `tokenMeter` and
     `sessions` through `ctx.get` so it works under DSH 0.3.0-rc.3 without
     requiring additional plugin injection, and allocates the fresh standalone
     compaction turn id/root turn id Codex uses. Residual: manual errors are
     generic `Error` with a `code` field (cannot construct DSH's
     `ManualCompactionError` without importing `@deepseek-ai/*`), and
     media-only carryover is reduced to the text fallback.
2b. [x] **Official auto-compaction trigger policy (bundle-only)**:
   - [x] `src/compaction-policy.js` ports Codex 0.179.0's local trigger math
     (`model_auto_compact_token_limit` = min(config, 90% context window),
     usable context window = 95%, `model_post_turn_compact_threshold_percent`
     default 0, `comp_hash_changed` only when both hashes exist and differ,
     `model_downshift` only when the new model is smaller and active tokens
     exceed its new limit/window). Config accepts Codex snake_case and
     camelCase keys, plus optional per-model profile overrides.
   - [x] `src/compaction-entry.js` intercepts the host engine's
     `compactIfNeeded('pressure')` (pre-turn/mid-turn via tokenMeter usage and
     turn phase), `compactPressure` (model-switch path, previous model
     summarizes), and `agent/turn-stopping` (post-turn compaction when the
     explicit percent is non-zero). Trigger metadata is shared through
     `compaction-state.js` into the transport so `reason`/`phase`/turn-id
     allocation match official (only `pre_turn` opens a fresh turn; `mid_turn`
     and `post_turn` stay in the current turn; model-switch metadata node_repl
     flags use the incoming turn model).
   - [x] Deterministic parity scenarios added: `compaction-mid-turn`,
     `compaction-post-turn`, `compaction-comp-hash-change`,
     `compaction-model-downshift`, `compaction-selected-effort`,
     `compaction-model-switch-effort`, `compaction-cross-process-comp-hash`,
     `compaction-body-after-prefix`, `compaction-body-after-prefix-below`,
     `model-switch-classic`, and `model-switch-rlite` (cold-resume model switch
     via `CODEX_SDK_MODEL`; `compaction-auto` now passes the official limit
     config to the bundle). RLite compaction requests keep `additional_tools`
     and role/mode context without a top-level `tools` field; classic -> RLite
     model switches emulate the session-pinned V1 `multi_agent_v1` surface and
     non-Astra GPT-6 role assets compose Codex's runtime usage hints.
   - [x] Non-compacting model switches (`src/model-switch.js` +
     `src/context.js` + `src/responses-transport.js`): persisted
     `codex-model-switch` world-state messages render the classic
     `<model_switch>` developer fragment or the RLite `<model_instructions>`
     + changed `<multi_agent_role>`/`<multi_agent_mode>` fragments; the
     transport preserves the window's original base instructions/role/mode and
     converts the persisted messages into developer items.
   - [x] Compaction summarization effort: `compaction-state.js` carries the
     selected effort into the transport; model-switch compaction computes
     Codex's `turn_context.with_model(previous_model)` adjustment (keep a
     supported selected effort, otherwise the previous model's middle
     supported level).
   - [x] Cross-process same-slug `comp_hash`: per-session fingerprint sidecar
     under `DSH_HOME/state/codex-replica-compaction/fingerprints` (written by
     the pre-step fingerprint recorder and loaded lazily by
     `rememberedProfile`), so a restarted process compares the previous
     catalog hash against the new catalog and emits `comp_hash_changed`.
   - [x] `body_after_prefix` compaction scope: counts tokens after the window
     prefill baseline (restored-history estimate on cold resume, otherwise the
     window's first server prompt size) and applies the same full-context
     hard cap/post-turn percent rules.
   - [x] Live experimental token-budget flow (explicit config only, off by
     default like upstream): preset `tokenBudget`/`features.token_budget`
     config drives `src/token-budget.js` (config/prompt/status math) and
     `src/token-budget-runtime.js` (deterministic window IDs, per-window
     one-shot claims, `body_after_prefix` scope, last-usage + unreported-item
     active tokens). Classic tool order exposes `new_context` and
     `get_context_remaining`; RLite injects `new_context` into `functions`
     additional_tools and `get_context_remaining` into the Code Mode nested
     catalog. Full contexts inject `<context_window>` (developer blocks or
     `context_window_as_tool_output` `agent.thread_hint` FunctionCallOutput)
     plus optional guidance; reminders and fallback prompts emit one-shot
     before the next model step; `new_context`, buffered auto-limit rollover,
     cold-resume pre-turn rollover, and manual `/compact` install a fresh
     window without summarization with PreCompact/PostCompact hooks (direct
     hook runs are marked so the automatic session-event listener does not
     duplicate them; hook fixtures cover PreCompact stop and PostCompact stop)
     and correlated `window_number`/`context_window_id` metadata.
     Model-owned `models.json` defaults are extracted to
     `assets/token-budget-defaults.json`: activation-only feature config on
     gpt-6.x inherits the official guidance/reminder/fallback strings and
     threshold/buffer, explicit settings override them, and invalid defaults
     fall back to configured settings; `use_history_notes_extension` emits
     `history_ingest_requested: true` in turn metadata. Goal token-budget
     automatic budget-limit steering is covered by unit tests and the
     deterministic `goal-budget-limit-steering` differential scenario; 17
     token-budget scenarios pass strict body/header/key-order diffing.
   - [x] Residuals kept documented rather than faked: async/remote
     `remote_compaction_v2` (requires a backend supporting remote compaction;
     local mock/official path stays synchronous), native notes/history
     extension tools and the legacy notes MCP `thread_hint` bridge (the
     official 0.179 CLI parity environment exposes no notes/history tools with
     plugins disabled; the bundle emits the metadata and has no notes bridge),
     per-model guidance replacement diffs when custom model defaults differ,
     DSH tokenMeter heuristic deltas near exact thresholds, and host compaction
     lock/error semantics (post-turn failures log and preserve the completed
     turn). Context-window token-budget automatic rollover is implemented; the
     remaining goal residual is only DSH's host durable `budget_limited`
     phase/UI enum (bundle simulates the status).
     `compaction-basic`'s automatic listener still drives pre-step cadence, so
     the model-switch path relies on the current host's `compactPressure`
     method; if a future host removes it, unknown/unsupported policy cases fall
     back to host behavior.
3. [x] **Reasoning replay** — capture reasoning output items (id, summary,
   content, encrypted_content) from the SSE stream into DSH's first-class
   assistant `source.replayState` finish envelope; DSH persists them durably, and
   `buildResponsesRequest` replays them before the matching assistant message.
4. [x] **Collab audio** — `audio`/`local_audio` accepted; local files are read
   with Codex's format/size rules and tags; a private text sentinel is mapped by
   the Responses transport to `{type:"input_audio", audio_url}`.
5. [x] **Goal/context persistence caches**:
   - [x] synchronous `goal/changed` uses `goalTokensUsedCached`, a per-goal cache
     of the last persisted descendant token contribution computed by async
     `goalTokensUsedIncludingPersisted` reads;
   - [x] world-state snapshots rebuild on resume from the durable transcript's
     codex-context messages (no sidecar needed), so AGENTS/environment changes
     across process restarts still produce Codex diffs.
6. [x] **Image path/detail/admission parity** — `buildResponsesRequest` accepts
   label/path resolvers; the Responses adapter prefers the sidecar raw upload
   path, then display name, then `attachments.imageHostPath(ref)`. Model
   profiles carry official `supportsImageDetailOriginal` and longest-prefix /
   single-namespace matching; RLite omits `detail`, false profiles downgrade
   `original` to `high`. The provider wrapper chunks >20 image batches, corrects
   sniffed MIME, captures raw paths, and turns unprocessable images into the
   official tagged placeholder. Wrapper refs carry bundle `codexClientPath` /
   `codexImageKey` metadata (sidecar keyed by `codexImageKey`) so colliding
   attachment ids keep distinct paths/originals through warm/cold replay;
   `admitPromptContent` is wrapped for mixed stored+encoded and 21+ stored
   prompts, and `fileUploads.uploadImageStream` is wrapped for unsupported
   declared MIME over the HTTP upload route. DSH refs still lack a first-class
   original-path field, and large-image/GIF re-encoding plus pre-wrapper
   client/base64/schema limits remain documented residuals in
   `docs/USERIMAGE-PARITY.md`.
7. [x] **Remaining Codex loop features** — verified against upstream defaults:
   - [x] tool-output pruning: gpt-5.5 `truncation_policy` = 10,000 tokens;
     live history applies the 1.2 serialization allowance = 12,000 tokens
     (48,000 bytes). The transport already truncates function/custom tool
     outputs at 12,000 tokens with Codex's head/tail marker; the test asserts
     the 48 KB bound.
   - [x] skills/apps/plugins world-state: skills instructions are implemented;
     Codex apps/plugins sections are conditional on Codex apps/plugins config
     and absent from all default golden requests (0 occurrences in
     `docs/evidence/*.jsonl`); DSH exposes no Codex apps/plugins data.
   - [x] token-budget helpers / request_permissions: upstream experimental
     features are default-disabled (`codex-rs/features/src/lib.rs:2576-2581`,
     `1740-1745`; token budget additionally requires an eligible ChatGPT plan +
     Codex backend routes in `session/token_budget.rs:15-42`;
     request_permissions is only registered under its feature in
     `codex-rs/core/src/tools/spec_plan.rs:1704-1710` and depends on the Codex
     app-server grant protocol), so emitting them by default would break
     default gpt-5.5 parity. The live token-budget flow (tools,
     context/guidance/reminder/fallback injection, model-owned defaults and
     history-ingest metadata, `new_context`/auto/manual fresh window resets,
     and `body_after_prefix`) is implemented and tested while remaining off by
     default; apps/plugins sections, native notes/history extension tools, and
     `request_permissions` remain upstream-gated / host-protocol work rather
     than default-on bundle behavior.
8. [x] **Final verification and documentation** — full tests and strict
   diff/parity (exit 0), provenance (20/20), and docs truth pass completed;
   current test count is recorded under "Current verification".
9. [x] **ChatGPT subscription bridge** — `src/subscription-auth.js` and the
   `codex-replica-subscription` provider route keep the WSL043 plugin's account
   vault/login/settings/model catalog and dedicated proxy, but send requests
   through our Codex Responses transport (`buildResponsesRequest` + our SSE
   parser), never through pi-ai's openai-codex request serialization. Verified
   with unit tests and a real ChatGPT backend turn (`OK`, tools accepted).
   See `docs/SUBSCRIPTION.md`.
10. [x] **Live monitoring** — `scripts/codex-monitor.py` audits real DSH Codex
   sessions (system prompt, context, message sources, tool layout, provider
   boundaries, developer context, reasoning replay, preset health) and writes
   privacy-preserving JSON reports/history; see `docs/MONITORING.md` and
   `deploy/codex-replica-monitor.{service,timer}`. The installed timer runs every
   30 seconds as `dsh`.
11. [x] **Settings-managed bridge bindings** — the single `codex-replica-bridge`
    host row accepts a `bindings` table; each binding registers a Codex
    Responses adapter under its own provider id (legacy single-provider configs
    still normalize). A `codex-replica` settings section (client bundle +
    host-level `codex-replica-ui` carrier row + `/api/codex-replica/bridge`
    GET/POST using `configEditor`) manages source provider, auth, endpoint and
    shaping toggles; tests cover normalization, rollback, read-only and write
    validation. See `docs/SUBSCRIPTION.md`.


12. [x] **Bundle metadata compliance** — localized `meta.description` now covers
    bridge/settings usage and limitations, `meta.detail` was removed for the
    README fallback (the old multi-section `docs/DETAIL.md` was deleted), the
    icon was redrawn as a self-contained 36x36 mark, and `engines.dsh` now
    matches the running `0.3.0-rc.3` prerelease (`^0.3.0-rc.3`). Tests cover the
    manifest/icon/locale rules.

13. [x] **Mock gateway, auxiliary request shaping, and optional-service registration** —
    added `scripts/mock-responses-gateway.js` (fixture/predicate/sequential
    responses, detailed capture, tool/reasoning SSE) and `scripts/codex-mock-e2e.js`
    (`npm run test:mock`) which boots an isolated SDK-profile DSH home and verifies
    `exec_command`, reasoning replay with `encrypted_content`, custom `apply_patch`,
    and native `tool_search` request history without external network access.
    Fixed `session-title` auxiliary requests (they now keep their own system/user
    messages and skip Codex developer/tool shaping instead of being filtered by
    `filterCodexMessages`), and made subagent/goal/web tools register reactively
    through `ctx.inject` when their optional services activate later.

14. [x] **Model profiles and Responses Lite/Code Mode** — completed and
    hardened after the 2026-12-20 expert audit:
    - `assets/model-profiles.json` covers all 15 official models (14
      `use_responses_lite: true` + classic `gpt-5.5`), with per-model GPT-6
      instructions and v2 role/subagent bases extracted by
      `scripts/extract-gpt6-assets.py`; `assets/gpt-6/provenance.json` records
      hashes (59 entries). `loadGpt6Assets(model)` exposes identity assets.
    - The transport builds RLite `additional_tools` dynamically from the
      actually available RLite tool names (review/subagent/compaction/empty
      sets prune namespaces), only injects multi-agent role/mode for v2
      non-review non-compaction requests (subagent role / ultra proactive mode
      included), generates the deferred `<tools>` context from present
      namespaces, replays `functions`/`clock`/`collaboration`/goals/message_user
      namespaces (including `exec` custom-tool namespace), and emits profile
      `node_repl_auto_review_required` metadata.
    - `exec` Code Mode runs in an isolated child process
      (`src/code-mode-child.js`) with a `DONT_CONTEXTIFY` VM, disabled code
      generation, JSON-only bridge wrappers, per-session `store/load`, hard
      timeout/abort killing, output-budget truncation, and nested tools routed
      through `ctx.tools.execute` (PreToolUse/rewrite/guards/approval/restrict).
    - Multi-agent target resolution checks the caller root tree and rejects
      cross-session access; `multiAgents`/Code Mode state is cleaned on agent
      disposal. RLite aliases implement `wait_agent({})`/timeout V2 shape,
      `send_message` queue-only vs `followup_task` trigger-turn, `spawn_agent`
      `task_name`/`fork_turns` validation and canonical mapping, root-tree
      `list_agents`, `sleep` official text/early interrupt, and fail-closed
      async user-question/message delivery via DSH `userQuestions.askTimed`.
    - Auxiliary purposes `session-title`/`auto-review`/`timeline-report` keep
      their own system/messages and skip Codex shaping/RLite header/turn state.
      Classic transport fixes include `tool_search_output` scope filtering,
      hosted `web_search` injection when the local web tool is absent,
      `[DONE]` replayState, `response.completed.response.output` fallback,
      pre-turn compaction turn reuse, `command_sessions` outside
      `clientMetadata`, and `reasoningTokens` usage.
    - Known residuals: eager MCP nested tools inside Code Mode are supported
      (the on-demand loader tool is admitted, but server-side on-demand loading
      E2E is not fully verified); Code Mode custom tool outputs carry the
      official content-item array shape (header + output, all indexed by the
      provider item id in replay); Code Mode yielded cells are supported
      (`yield_time_ms` / `yield_control()` return `Script running with cell
      ID ...`, and `wait` returns new output, completion, or termination),
      `notify()` emits a separate `custom_tool_call_output` item and cell IDs
      use the official numeric per-session format; `send_message_to_user_async`
      uses `userQuestions.askTimed` as the available UI channel; async tool
      result shapes may differ from official V2 in edge cases; Codex
      `agent_type` roles, `service_tier`, and `environment_ids` are not
      implemented; the Code Mode child is not a separate OS sandbox; and
      `enableExecTool: true` is required (production preset sets it) for
      RLite `exec`/async tools to exist.

15. [x] **DSH MCP / skills / plugin tools and V2 subagent parity** —
    implemented bundle-only with unit tests and the dedicated DSH mock E2E:
    - preset filtered tool root (`src/tool-root.js`) + MCP namespace mapping
      (`src/mcp-tools.js`), classic deferred `tool_search` / namespace replay,
      RLite nested MCP tools and JS identifier normalization;
    - durable `codex-skills` catalog injection in `src/context.js`,
      transport merge into Codex skills instructions, and `skills__list`/
      `skills__read` adapter (`src/skills-tools.js`) for pathless skills;
    - V2 recursive spawn (`maxDepth` omitted), numeric/case-insensitive
      `fork_turns`, official `list_agent_models` output, canonical V2
      `FINAL_ANSWER`/`MESSAGE`/`NEW_TASK` path formatting
      (`src/subagent-paths.js`), and V2 `wait_agent` timeout clamp/wake fixes;
    - V2 multi-agent model-visible protocol parity: plaintext vs encrypted
      `agent_message` payloads (`encrypted_function_args: []`), queue-only
      `send_message` pending delivery and combined `followup_task`
      MESSAGE+NEW_TASK envelopes, `/root` + relative target resolution,
      `interrupt_agent` root/self errors and interrupted-turn suppression,
      aborted tool output + developer `<turn_aborted>` marker, sorted live
      `list_agents`/`path_prefix`, non-fork child tool pruning, explicit
      classic `resume_agent` `pending_init`/cold-resume/completion-notice
      behavior, and order-independent unordered parity matching.

16. [x] **Round 3 hook event/handler parity** — implemented bundle-only with
    unit tests and deterministic parity scenarios:
    - `PreModelRequest`/`PostModelRequest` observers dispatched by the
      Responses transport around sampling/foreground-compaction requests
      (request/attempt/response/usage/status payloads, failed-retry
      `request_id` reuse, observer stdout ignored, auxiliary requests skipped);
    - `PermissionRequest` via a prepended `approval/request` listener with
      Codex payload mapping, allow/deny/multi-handler semantics, exit-2 and
      unsupported-output fail-closed parsing, and exact `exec_command`
      escalation-denial error text;
    - `Interrupt` observer on root user `turn/end` aborts with strict
      `systemMessage` output and 1 s/3 s timeout limits;
    - `mcp_tool` handlers with `${path}` placeholder expansion, direct
      `ctx.tools` MCP execution (no recursive hooks/approval), preserved
      `structuredContent`, and MCP error/tool-unavailable failure handling;
    - `updatedMCPToolOutput` and `permissionDecision:"ask"` remain rejected by
      both official Codex and the replica, with regression tests;
    - new parity scenarios `hooks-model-request`, `hooks-permission-allow`,
      `hooks-permission-deny`, and `hooks-mcp-tool` plus `hooks-config-compat`
      now expecting the executed PreModelRequest observer; hooks unit suite is
      was 47/47 passing at that step (current suite 56/56; see item 18). Residuals (Interrupt timing/cancel harness,
      background_compaction, rollout budget pricing, hidden MCP servers,
      non-exec approval error text, legacy forwarding transport) are documented
      in `docs/PARITY.md`.

17. [x] **Round 4 hook residual convergence** — implemented bundle-only with
    unit tests and deterministic parity scenarios:
    - official-shaped shadow rollout JSONL transcripts (`src/hook-rollout.js`)
      for `transcript_path`/`agent_transcript_path`, rebuilt from DSH session
      events plus pending PostModelRequest response items, stored privately
      under the hook output root (`sessions/YYYY/MM/DD/rollout-...jsonl`,
      mode 0600), and cleaned on agent disposal/plugin dispose;
    - deterministic per-(session, turn) UUID `turn_id` shared between
      lifecycle/tool/model-request hooks, the transcript `turn_context`, and
      the Responses transport's turn metadata (including pre-turn compaction);
    - session-snapshot hook environments with default DSH scrubbing plus
      `hooksEnvMode: "official"` for exact official replay (official
      non-inheritable filtering applied);
    - official trust `key`/`hash` compatibility (`<path>:<event>:<group>:<handler>`
      and sorted-JSON/Toml-version SHA-256 identity validated against official
      `app-server` `hooks/list`), `$CODEX_HOME/config.toml` `[hooks.state]`
      `enabled`/`trusted_hash` reading (nested and inline tables), while
      retaining legacy `file:` keys and previous hashes;
    - PostModelRequest MCP `structuredContent.extra_codex_rollout_budget_units`
      validation/summing (`modelRequestHookCharge`) mirroring Codex's billable/
      invalid/overflow rules; host rollout-budget accounting remains a DSH
      residual, as does `background_compaction`;
    - new parity scenarios `hooks-transcript`, `hooks-env-exact`, and
      `hooks-trust-config`; hooks unit suite was 51/51 passing at that step. Existing 13
      hooks scenarios remain covered and strict headers/key-order/body checks
      are unchanged.

18. [x] **Round 5 hook layer/transcript residual convergence** — implemented
    bundle-only with official CLI/source probes, unit tests, and parity:
    - TOML hook declarations and readable config-layer discovery: system
      `/etc/codex/config.toml` (managed), user `$CODEX_HOME/config.toml`,
      project `.codex/config.toml` (under `hooksTrustProject`), legacy
      `/etc/codex/managed_config.toml` (managed), managed
      `/etc/codex/requirements.toml` `[hooks] managed_dir` + events with
      `allow_managed_hooks_only`, JSON hooks processed before TOML hooks per
      layer, official display order/key source, and per-handler origin metadata
      (`discoverHooks`: `hookSource`, `isManaged`, `origin`, `trustStatus`,
      `enabled`, `allowed`);
    - enabled Codex plugin hook bundles from `$CODEX_HOME/plugins/cache`
      (`[plugins."<id>"] enabled=true`, file/inline manifest hooks), official
      plugin key/declaration hash/content fingerprint (verified byte-for-byte
      against official `app-server hooks/list`: deterministic fixture
      `sha256:f841fe...`/`sha256:dfd3f9...` and probe fixtures), legacy
      `.hook-trust` baseline migration, `trusted_content_hash`, plugin
      `PLUGIN_ROOT`/`CLAUDE_PLUGIN_ROOT`/`PLUGIN_DATA`/`CLAUDE_PLUGIN_DATA`
      env and `${PLUGIN_ROOT}` command expansion;
    - shadow transcript alignment: DSH relay `agent-message` prompts unwrapped
      to Codex payload, native `tool_search_call`/`tool_search_output` items
      mapped (tools array simplified to `[]`), completed response IDs retained
      per turn for `token_usage_record.response_id`, and `SubagentStart`
      `turn_id` fixed to the child's first-turn UUID matching its transcript
      `turn_context`;
    - new parity scenarios `hooks-toml-config`, `hooks-plugin-layer`, and
      `hooks-subagent` (SubagentStart/Stop parent/child shadow transcript
      parity with 0600 privacy, turn-id/transcript agreement, filtered
      response items, and `CHILD-OK`); hooks unit suite now 56/56, full unit
      suite 591/591 passing; the existing 16 hooks scenarios remain covered
      (19 total in `--scenario hooks`);
    - investigated host-only residuals: `Feature::RolloutBudget` and
      `Feature::AsyncCompaction` are both `under development`/default false;
      rollout budget requires shared host accounting of provider
      `codex_rollout_budget_units` + weighted hook units, developer
      `<rollout_budget>` reminders, turn admission, tool-start denial, and
      compaction/guardian gating (not expressible as a hooks bridge feature),
      and DSH's synchronous compaction pipeline does not emit background
      consolidation requests; both documented in `docs/PARITY.md`.

19. [x] **Round 6 shadow rollout initial context, plugin MCP env, config
    layers, and standalone compaction turn IDs** — implemented bundle-only
    from official source/probes, with unit tests and strict hooks parity:
    - Shadow rollout initial context now matches official Codex: `session_meta`,
      `task_started`, initial developer message with the exact
      `<skills_instructions>` / `<permissions instructions>` / `<tools>`
      deferred namespace parts, full `<environment_context>` user message,
      `world_state` snapshot (deterministic `WorldStateHash` fragment hashes
      verified against official probe values such as
      `collaboration_mode.instructions = dfd53114...`, permissions hash from
      `<permissions instructions>`, `host_skills.body`, environments, tools),
      `turn_context`, and `thread_settings_applied`. `hooks-transcript` now
      asserts exact equality of these initial fields/keys/order between official
      and DSH (only official model-catalog hashes are excluded).
    - DSH compaction checkpoint/summary events map to official `compacted`
      records (`message` from checkpoint/summary, `latest_token_usage_record`,
      official key set with optional fields null); compact-checkpoint user
      messages are no longer emitted as ordinary response items.
    - Plugin MCP hooks: `src/mcp-hook-client.js` spawns the readable Codex
      `[mcp_servers.*]` stdio server with config env plus
      `PLUGIN_ROOT`/`CLAUDE_PLUGIN_ROOT`/`PLUGIN_DATA`/`CLAUDE_PLUGIN_DATA`
      overlaid; host MCP tool execution remains the fallback. New parity
      scenario `hooks-plugin-mcp` verifies official's server call/config env,
      the identical model-visible hook context, and DSH's plugin env injection
      (official probe confirmed official Codex does not pass plugin handler env
      into MCP server processes and rejects `${PLUGIN_ROOT}` in MCP argument
      templates).
    - Config/trust layers: `sessionFlagsToml` / `sessionFlags` TOML hooks use
      official synthetic key/source `/<session-flags>/config.toml` and source
      `session_flags` (hash verified against official `hooks/list`
      `sha256:3d5c2b...`); `codexProfile` loads
      `$CODEX_HOME/<profile>.config.toml` as a user-profile layer with its
      `[hooks.state]` merged above base user state; `discoverHooks` now exposes
      `layers` with `enabled`/`disabledReason`/order, `hook.layerOrder`, and
      `hook.stateOrigins`; explicit `requirementsLayers` stacks compose hooks
      high-priority-first, apply scalar `allow_managed_hooks_only` precedence,
      and fail closed on conflicting active `managed_dir` (with warning).
      New parity scenarios `hooks-session-flags` (`-c hooks...` vs
      `sessionFlagsToml`) and `hooks-profile-config` (`--profile work` vs
      `codexProfile: "work"`, profile trusted hash without bypass) pass.
    - Standalone manual compaction now allocates one fresh UUID bound before
      PreCompact, passed to PreCompact/PostCompact hooks, used by the compaction
      model request (turn metadata + Pre/PostModelRequest hooks), and reflected
      as a synthetic shadow `turn_context`; multiple manual compactions retain
      ordered synthetic turn contexts. Added unit tests in
      `tests/compaction.test.js` and `tests/responses-transport.test.js`.
    - Test results: hooks unit suite 60/60, full unit suite 591/591 passing;
      hooks parity now has 22 scenarios (added `hooks-plugin-mcp`,
      `hooks-session-flags`, `hooks-profile-config`) with all prior scenarios
      kept strict.
    - Residuals documented in `docs/PARITY.md`: official
      `world_state.model_catalog`/`model_catalog_change` hashes are null in DSH
      shadow snapshots; optional `compacted` fields
      (`replacement_history`/metadata, `retained_context`, window IDs/number,
      `compaction_response_id`, `resume_metadata`) are null; shadow
      `agents_md` stays `{}`; cloud/enterprise/MDM requirements sources remain
      unreadable so multi-layer composition is options-driven; plugin MCP hooks
      whose servers are only configured in DSH host MCP rows fall back to the
      host tool connection without per-call plugin env; Interrupt remains
      unit-tested (no clean one-shot parity seam).

20. [x] **Round 7 shadow transcript completion (base instructions, world_state
    hashes/AGENTS.md, tool_search payload, compacted records, model switch,
    subagent shadow assertions)** — implemented from official source/probes:
    - `session_meta.base_instructions` now uses the official model instruction
      text (`classicInstructionsText(true)` / RLite model assets) with
      `provenance: {type:"model", model}` instead of an empty value or a DSH
      `system/message` override; official gpt-5.5 length 21459 verified.
    - `world_state.model_catalog` / `model_catalog_change` now match official
      default hashes (`ea1a55de2973a50e2e404222c5499c24df5591ed` /
      `1249afa31bb6ca3f3209d8debe2bd75f03e223a0`, rebuilt from
      `assets/model-profiles.json` without service tiers); `agents_md` follows
      official AGENTS.md discovery (`{directory,text}` or `{}`), with official
      initial grouping (first full snapshot excludes `agents_md`/`environments`;
      combined AGENTS.md+environment user message and `world_state` patch at
      the pre-model boundary). `hooks-transcript` and new
      `hooks-transcript-rich` (AGENTS.md + tool_search) pass strict initial
      fields/keys/order and full `tool_search_output.tools` namespace payload
      equality (shared `src/tool-search-output.js` builder).
    - DSH `compaction/{start,summary,end}` now emit complete official 11-field
      `compacted` records for manual, auto, and token-budget rollover:
      `replacement_history` + aligned metadata (retained_source/revision/order
      links), `retained_context`, `window_number`, deterministic window IDs,
      `compaction_response_id`, full `latest_token_usage_record`, and
      `resume_metadata`; summary compaction records the compaction summary
      assistant response item and token usage record, and compaction marker
      hooks are deduplicated (direct wrapper hooks no longer double-fire with
      the automatic marker listener). New parity scenarios
      `shadow-compaction-auto`, `shadow-compaction-manual`, and
      `shadow-compaction-token-budget` pass strict canonical compacted-record
      and PreCompact/PostCompact response-item assertions.
    - Model-switch shadow tracking uses DSH `model/selection` events: initial
      model/base instructions/world_state stay anchored to the initial turn
      across cold resume; per-turn `turn_context` carries `model` and
      `comp_hash`; RLite `world_state` uses the official `{model,instructions}`
      hash object plus `multi_agent_mode`/`multi_agent_usage_hint`, and model
      switches emit the official world_state patch. New parity scenario
      `shadow-model-switch-rlite` passes strict initial/patch world_state,
      final `turn_context` history, response items, and base-instruction
      provenance assertions across cold resume.
    - `hooks-subagent` shadow assertions were strengthened to compare
      parent/child base-instruction provenance/initial world_state
      model/catalog/agents_md alongside response items and turn IDs.
    - Residuals: RLite `world_state.top_level_tools` declaration hash map and
      RLite separate initial developer response items (model instructions/
      multi_agent_role/multi_agent_mode) are not materialized in shadow; custom
      official `model_catalog_json` instructions templates are not reflected;
      compaction response IDs are tracked in-process and can be absent after
      cold resume; official 0.179.0 has no top-level
      `compacted.context_window_id` (window identity is in
      `first/previous/window_id` and token-budget context messages); shadow
      remains schema/conversation-equivalent, not byte-identical.

21. [x] **Round 8 RLite initial items/top_level_tools, custom model_catalog_json,
    compaction response sidecar, token metadata, and additional compacted variants**
    — implemented from official 0.179.0 probes/source:
    - RLite initial transcript now materializes the official response items in
      order: `additional_tools` (digest `e1258cfb…`, functions/clock/
      collaboration namespaces), `model.base_instructions`, developer
      skills/permissions/tools (skills usage instructions gated by the model
      profile; gpt-6.2-sol 595-char body), `multi_agent_role` (2400),
      `multi_agent_mode` (271), environment context — with
      `internal_chat_message_metadata_passthrough` kinds/provenance; initial
      `world_state` includes `top_level_tools` with the exact 15 SHA-1
      declaration hashes (21 total keys). Shared `src/rlite-tools.js` now backs
      both transport request shaping and shadow materialization.
    - `src/model-catalog.js` reads official `model_catalog_json` from
      `$CODEX_HOME/config.toml` (relative/absolute, cached by mtime) or preset
      options, normalizes entries (instructions_template, comp_hash,
      multi_agent_version, skills flag, context window, picker metadata), and
      feeds `profileFor`, shadow `base_instructions`, catalog change hash, and
      transport base instructions. New strict scenario
      `shadow-model-switch-classic` passes (21299 template, catalog change
      `ac203c90…`, classic world_state/patch, model_switch item/metadata).
    - `compaction_response_id` (and `latest_token_usage_record.response_id`) is
      persisted atomically (0600 file, 0700 dir) under
      `hook_outputs/.state/compaction-response-ids/<session>.json`, outside the
      SessionEnd-cleaned session directory, and hydrated by cold-resumed
      processes. New strict scenario `shadow-compaction-post-turn` passes
      cold-resume response IDs and verifies post-turn compaction omits the
      summary assistant response item (unlike auto/manual/mid-turn).
    - Added message/item metadata passthrough for user/assistant/developer/
      model-switch/compaction summary/token-budget items; `token_count` now
      emits official `rate_limits` shape and `model_context_window`
      (profile contextWindow × 0.95); token-budget tool-output rollover emits
      `function_call_output` (`thread_hint`/namespace `agent`) with `turn_id`
      metadata in rollout and replacement history; token-budget notices are
      excluded from shadow response items. New strict scenarios
      `shadow-compaction-mid-turn`, `shadow-token-budget-auto-reset`, and
      `shadow-token-budget-tool-output-rollover` pass; hook unit suite now
      63 tests.
    - Residuals: official post-turn/mid-turn line-level `item_completed` events
      are not emitted by shadow; RLite cold-resume compaction
      `replacement_history` after classic→RLite / RLite→RLite model switches
      still uses the classic developer replacement shape; token-budget
      reminder/fallback notice scenarios have no official compacted record and
      remain covered by request-body parity rather than shadow compacted
      assertions; official 0.179.0 still has no top-level
      `compacted.context_window_id`.

22. [x] **Round 9 shadow residual convergence (resumed model-switch items,
    RLite compaction replacement history, item_completed rows, token-budget
    notices/context, compaction response-ID retries)** — implemented from
    official 0.179.0 cold-resume probes:
    - RLite resumed model switches now materialize the official SessionStart
      sequence (`thread_settings_applied`, `task_started`, separate developer
      items `model.instructions` 18288 / `multi_agent.role_instructions` 2160 /
      `multi_agent.mode_instructions` 271, `world_state` patch, `turn_context`);
      classic resumed `<model_switch>` also appears at SessionStart. The
      pending pre-model `codex-model-switch` message is suppressed when the
      synthetic items were already emitted, and classic/RLite model-switch
      strict scenarios compare per-snapshot line sequences, developer
      items/metadata, item_completed, and response items.
    - RLite cold-resume compaction (`shadow-compaction-comp-hash-change`
      classic→RLite and `shadow-compaction-model-downshift` RLite→RLite) builds
      the official developer replacement shape: legacy vs full RLite
      `additional_tools`, `model.base_instructions`, skills/permissions/tools
      using the session tools map, role/mode only for v2 sessions,
      environment, retained user and summary, with official history-sequence
      base and RLite post-compaction `world_state` (including
      `top_level_tools` and legacy `multi_agent_mode: {}`), and
      `latest_token_usage_record.model` following the active compaction model.
      Both scenarios pass strict compacted-record comparison.
    - Shadow now emits official line-level `item_completed` rows: UserMessage
      after user messages, AgentMessage before assistant text items,
      CommandExecution parsed from exec tool output (command/cwd/parsed_cmd/
      exit_code/aggregated_output/source/duration), and ContextCompaction after
      compaction context (including token-budget rollovers); item
      payloads/order are compared in strict scenarios, including post-turn and
      mid-turn transcripts.
    - Token-budget context/notice alignment: `world_state.context_window`
      (`/root`), initial `function_call_output` (`thread_hint`/agent) synthesis
      for `context_window_as_tool_output`, repeated environment_context
      suppression after compaction, reminder/fallback developer notices with
      `token_budget.reminder`/`compaction.auto_fallback_prompt` kinds relocated
      to the prior turn end in final transcripts, and `shadow-token-budget-
      fallback-reminder` strict verifier (no compacted record; initial/final
      line-for-line, intermediate stable fields; notice timing remains a
      documented cold-resume residual).
    - Compaction response IDs: transport records at most one ID/window advance
      per stream even when both `response.completed` and `response.done`/`[DONE]`
      arrive; sidecar writes use temp+rename atomic replacement, retain index
      alignment across multiple cold resumes, and recover from malformed files.
      Added unit tests for multi-compaction/corruption sidecar behavior,
      token-budget initial context, and duplicate completion events (unit suite
      667 tests). Hook parity suite now 35 strict scenarios including the three
      new Round 9 scenarios.
    - Residuals: token_count row placement during compaction/tool-result
      streams still differs; token-budget reminder/fallback notices appear only
      after DSH's next pre-step, so intermediate cold-resume snapshots lack
      notices that final rebuilt transcripts match; manual warm-followup final
      hook snapshot event differs (official SessionStart vs DSH SessionEnd) while
      compacted records/PostCompact items match; official 0.179.0 still has no
      top-level `compacted.context_window_id`.
23. [x] **Account-proxy timezone injection and per-subagent proxy assignment**
    — subscription bindings now resolve the `<environment_context>` timezone
    (and matching `current_date`, plus hook shadow context) from the active
    account proxy's exit location instead of a hardcoded zone. Proxy
    candidates follow the native account-proxy store order (env override →
    account primary/backup → plugin default → legacy dedicated file). Each
    subagent spawned by `spawn_agent` receives its own proxy assignment from
    that candidate rotation (main sessions use candidate 0; children use
    successive candidates, persisted under
    `$DSH_HOME/state/codex-replica/subagent-proxies.json` and matched across
    aliases/restarts), and its model requests and environment timezone use the
    assigned proxy. Proxy timezones are looked up through the proxy itself
    (`ipwho.is` with `api.ip.sb` fallback), cached per proxy URL in memory and
    a hashed disk cache under `$DSH_HOME/state/codex-replica/proxy-timezones.json`,
    with stale-cache/host fallback. `environmentTimezone` accepts a static
    override or `auto`; API-key bindings keep host timezone. Added unit tests
    for candidate precedence, subagent rotation/aliases, cached lookup/stale
    fallback, and per-subagent proxy timezone selection (unit suite 683 tests).
24. [x] **Round 10 multi-agent config surface (spawn schema, roles, service
    tier)** — Codex Replica now reads the config.toml subset that shapes
    multi-agent spawn: `[features.multi_agent_v2]` (`hide_spawn_agent_metadata`,
    `expose_spawn_agent_model_overrides`, `expose_spawn_agent_service_tier`,
    `expose_spawn_agent_environment_ids`) and `[agents.<role>]`
    (`description`, `config_file`, `nickname_candidates`), plus role config
    files (`model`, `model_reasoning_effort`, `service_tier`,
    `developer_instructions` parsed). The RLite V2 `spawn_agent` function tool
    and classic V1 spawn tool schema now dynamically mirror official
    `create_spawn_agent_tool_v2`/`v1` (agent_type description with user +
    built-in `default`/`explorer`/`worker` roles and locked model/effort notes,
    environment_ids, service_tier, model-override removal, V1 metadata hiding).
    `spawn_agent` validates `environment_ids is disabled`, `unknown
    agent_type`, unavailable role config files, V1 full-history fork role
    overrides, and exposed service-tier availability; role model/effort and
    service tier overrides propagate to the child (including the child request
    `service_tier` field in official key order and hidden/visible nickname
    results). Added 4 parity scenarios (`classic-multiagent-config-schema`,
    `rlite-multiagent-config-schema`, `rlite-multiagent-config-role`,
    `rlite-multiagent-config-errors`) and unit tests (suite 689). Residuals:
    role `developer_instructions`, feature/skills restrictions, nickname
    candidates, enabled `environment_ids` execution filtering, and other
    `[features.multi_agent_v2]` values beyond the documented flags.
25. [x] **Round 11 multi-agent role instructions and V2 config flags** —
    Role config `developer_instructions` now enter the child's combined
    skills/permissions developer message ahead of the skills block, and
    `subagent_developer_instructions` provide the fallback when a role has no
    developer instructions. Configured `root_agent_usage_hint_text`,
    `subagent_usage_hint_text`, and `multi_agent_mode_hint_text` replace the
    wrapped role/mode developer blocks in requests and shadow context.
    `[features.multi_agent_v2]` wait timeout values now drive the V2
    `wait_agent` schema parameter description and runtime default/min/max
    clamping; `wait_agent_enabled = false` removes `wait_agent`;
    `expose_spawn_agent_model_overrides = false` removes `list_agent_models`
    plus the model-override fork wording; `max_concurrent_threads_per_session`
    updates the role text concurrency slot count. Added parity scenarios
    `rlite-multiagent-config-hints`,
    `rlite-multiagent-config-wait-timeout`, and
    `rlite-multiagent-config-wait-disabled` (the last also covering slot count,
    model-override removal, and wait-disabled role text); extended
    `rlite-multiagent-config-role` with role developer instructions (unit suite
    691 tests).
26. [x] **Round 12 role feature restrictions and spawn usage hint** — Role
    config `features.shell_tool = false` now filters `exec_command` and
    `write_stdin` from child requests (classic top-level tools and the RLite
    Code Mode nested-tool catalog/sections), with role feature flags stored
    per spawned child session. `[features.multi_agent_v2] usage_hint_text`
    appends the configured hint to the V2 `spawn_agent` description using the
    official leading-whitespace/newline format. Extended
    `rlite-multiagent-config-role` with role shell-tool restriction and
    `rlite-multiagent-config-hints` with `usage_hint_text`; verified classic
    V1 wait timeout schema keeps its fixed defaults even when V2 wait timeout
    config is present. Added unit tests for role feature propagation and
    Code Mode section stripping (unit suite 693 tests).
27. [x] **Round 13 role skills instructions, direct-message hiding, and tool
    namespace** — Role config `skills.include_instructions = false` now
    suppresses the child `<skills_instructions>` block while keeping role
    developer instructions and permissions; role skill config entries and
    bundled flags are parsed into spawned child settings. Multi-agent V2
    `disable_direct_message = true` removes `send_message`/`followup_task`
    from the RLite collaboration tool list. `tool_namespace` renames the RLite
    collaboration namespace in `additional_tools` (role text matches official
    under the custom namespace in the new parity scenario). Extended
    `rlite-multiagent-config-role` with skills.include_instructions and
    `rlite-multiagent-config-wait-disabled` with disable_direct_message; added
    `rlite-multiagent-config-namespace` parity scenario and unit tests (suite
    694 tests). Remaining: execution-environment
    filtering when environment_ids is enabled.
28. [x] **Round 14 custom namespace replay and role skill catalog filtering** —
    Custom `tool_namespace` tool calls now have a parity scenario
    (`rlite-multiagent-config-namespace-call`) proving the request/response
    history replays under the configured namespace. Role `skills.config`
    disable-by-name entries and `skills.bundled.enabled = false` now filter
    host/DSH skill catalog rows and system skill roots in child requests; the
    new `rlite-multiagent-config-role-skills` scenario covers both while the
    root keeps the full catalog. Added a skills-instructions unit test (suite
    695 tests). Remaining: role skill path selectors, execution-environment
    filtering when environment_ids is enabled.
29. [x] **Round 15 explicit service tier emission and full-history fork role
    instructions** — Fixed a Round 10 regression where `spawn_agent`'s
    `service_tier` was computed into `requestFields` but dropped when the
    final response body was assembled; explicit tiers now appear after
    `stream` in the official key position, and role config `service_tier`
    no longer leaks into requests without an explicit spawn argument (matching
    official). Full-history forks now inherit the parent request prefix
    verbatim (including the parent's original `additional_tools` item) instead
    of rebuilding child initial context, and role `developer_instructions` are
    emitted as a separate developer message after the child preface and before
    the subagent role hint. Extended `rlite-multiagent-config-role` with an
    explicit `service_tier` argument and added
    `rlite-multiagent-config-role-fork-all`; added a top-level service tier
    body unit test (suite 696 tests). Remaining: role feature/skill
    restrictions with full-history forks (incremental tools/skills update
    messages), role skill path selectors, environment filtering.
30. [x] **Round 16 full-history fork role restrictions** — Full-history forks
    with role feature/skill restrictions now match official incremental
    updates: changed tool declarations emit the official incremental-tools
    update developer message followed by a delta `additional_tools` item
    containing only changed namespace/tool entries; the removed-tools message
    then follows; role `skills.include_instructions = false` emits the two
    official Host skills/Skills update blocks, while role `skills.config`
    name-disables and `skills.bundled.enabled = false` emit the full filtered
    skills catalog; both skills forms are merged into the child mode-hint
    developer message before the NEW_TASK agent message. Added parity
    scenarios `rlite-multiagent-config-role-fork-all-restricted` and
    `rlite-multiagent-config-role-fork-all-skills`; fork-all role and existing
    fork-none/multiagent scenarios remain green (unit suite 696 tests).
    Remaining: role skill path selectors, nickname candidates, environment
    filtering with environment_ids, queue-only cold send_message.
31. [x] **Round 18 classic V1 usage hint, preserve_fork_prefix, and role skill
    path selectors** — Classic V1 `spawn_agent` descriptions now apply
    `[features.multi_agent_v2] usage_hint_text` by replacing the long guidance
    suffix with the configured hint (official whitespace preserved). Full-history
    forks honor `preserve_fork_prefix = false`: inherited parent
    role/mode blocks, the interrupted spawn call/output, and the child preface
    are omitted while context baselines, environment, user prompt, child role
    instructions, subagent role hint, removed-tools notice, and mode hint remain
    (verified with and without role restrictions via new parity scenarios
    `rlite-multiagent-config-role-fork-all-no-preserve` and
    `rlite-multiagent-config-role-fork-all-restricted-no-preserve`). Role
    `skills.config` path selectors (`{ path = "...", enabled = false }`) now
    filter catalog rows by canonical skill path and are covered by the skills
    instructions unit test. Extended `classic-multiagent-config-schema` with
    `usage_hint_text` (unit suite 696 tests). Parity harnesses now derive the
    pinned `TZ` from `/etc/localtime` (fallback env/Intl) so official Codex and
    DSH stay aligned after host timezone changes. Remaining: nickname candidates,
    environment filtering with environment_ids, queue-only cold send_message.
32. [x] **Round 19 native `openai-codex` subscription timezone default** —
    Selecting the native `openai-codex` provider from `dsh-codex-subscription`
    directly (instead of the `codex-replica-subscription` bridge binding) left
    `getConfiguredEnvironmentTimezone` undefined, so `<environment_context>`
    fell back to the host timezone cached by the long-running dsh-web process
    (e.g. `Asia/Shanghai`) instead of the account proxy's geography. The native
    provider now defaults to `auto` in `getConfiguredEnvironmentTimezone`, so
    both direct and bridged subscription sessions resolve the proxy timezone
    (with explicit IANA overrides still winning and API-key bindings keeping
    host timezone). Added `tests/native-subscription-timezone.test.js`
    reproducing the cached host-timezone fallback (unit suite 697 tests).
    Remaining: environment filtering with environment_ids, queue-only cold
    send_message.
33. [x] **Round 20 role nickname candidates and official AGENT_NAMES pool** —
    `spawn_agent` now reserves model-visible nicknames like official Codex
    0.179: role `[agents.<name>] nickname_candidates` override the bundled
    101-name `assets/agent/agent_names.txt` pool, used names are retried
    without replacement until exhaustion, and pool resets apply the official
    `"Name the Nth"` ordinal suffix (`src/agent-nicknames.js`). The
    `rlite-multiagent-config-role` scenario now sets a single role candidate
    (`nickname_candidates = ["Atlas"]`) and the parity canonicalizer preserves
    nicknames only for `preserveNickname` scenarios, so the spawn result is
    compared strictly (`Atlas`) instead of masked. Added nickname helper and
    spawn unit tests (unit suite 701 tests); role, classic/rlite multi-agent,
    resume, and config-error parity scenarios pass. Remaining: environment
    filtering with environment_ids, queue-only cold send_message.
34. [x] **Round 21 environment_context `<subagents>` block and multi-agent
    follow-up parity** — The shared subagent path registry now carries each
    child's nickname/reference, and environment context renders direct
    children like official Codex: V2 uses sorted/deduped
    `<agent name="/root/..." />` lines (8-agent/1024-byte budget) while V1
    uses legacy `- <reference>: <nickname>` lines. The block is attached to
    initial, full, and diff environment contexts when emitted, but subagent-only
    changes do not trigger an environment diff and are excluded from the
    fingerprint, matching official `turn_context_values_changed`. Added
    `tests/subagent-environment.test.js` covering V2/V1 rendering and diff
    trigger behavior (unit suite 704 tests). Added the
    `rlite-multiagent-followup` parity scenario (with `followupRequestFrom`
    history normalization and probe-time history mapping) verifying a
    multi-turn parent/child flow. Remaining: environment filtering with
    environment_ids, queue-only cold send_message.
35. [x] **Round 22 MultiAgentV2 environment_ids filtering** — `spawn_agent`
    now validates explicit `environment_ids` against the ready local
    environment (`local`), returning the official
    `unknown turn environment id \`<id>\`` error for unknown IDs and rejecting
    non-array values. Empty grants propagate through spawned settings and the
    shared subagent path registry to descendants. Children with an empty grant
    render official no-environment contexts: full-history fork children append
    a no-root permissions developer message plus the
    `<environments><environment id="local" status="unavailable" /></environments>`
    context before role/mode/task blocks; non-fork children render only
    current_date/timezone and use the no-workspace-root permission text in their
    base developer block. Added unit tests (suite 706 tests) and parity
    scenarios `rlite-multiagent-environment-ids` (invalid grant),
    `rlite-multiagent-environment-ids-empty` (full-history fork), and
    `rlite-multiagent-environment-ids-none-fork`; all pass along with role and
    followup scenarios. Remaining: queue-only cold send_message.
36. [x] **Round 23 queue-only cold send_message and durable subagent paths** —
    V2 `send_message` now cold-loads an unloaded target through public
    `agents.resume` semantics (with the persisted canonical task path) and
    queues the message with `next-step`/no-turn delivery, leaving the target
    listed as `pending_init` like official Codex; `followup_task` clears that
    state when it wakes the target. The shared subagent path registry now
    persists to `$DSH_HOME/state/codex-replica/subagent-paths.json` and keeps
    root entries across cold resume, so replayed V2 `FINAL_ANSWER` sender paths
    and post-resume target resolution use `/root/...` names instead of raw
    session ids. Added the `rlite-multiagent-cold-send` parity scenario
    (spawn/wait in one process, cold-resume root, queue-only send_message,
    list_agents) and a cold-load unit test (suite 707 tests); mock E2E remains
    green. Remaining: full parity rerun for final strict-diff evidence.
37. [x] **Round 24 V1 child self-subagent regression fix and full parity
    verification** — The new `<subagents>` environment block incorrectly
    listed a V1 child (or its siblings) under the root path because V1 has no
    task paths; V1 child agents now render no legacy subagent list (matching
    `agent_max_depth=1`) and self/sibling aliases are excluded. Full parity
    rerun completed: 136/136 scenarios pass (135 in the parallel run, and the
    `hooks` scenario passed on sequential rerun; its parallel failure was a
    shared transcript-log JSON race, not a protocol diff). Unit suite 707
    tests pass, mock E2E 4/4 pass. All known model-visible parity residuals are
    closed; only the documented host-change-only residuals remain.
38. [x] **UI verification and settings-page polish** — Tested the plugin UI in
    an isolated DSH Web 0.3.0-rc.3 instance (separate `DSH_HOME`, mock gateway)
    in Chinese and English, light and dark themes, at 1280 px and 390 px:
    Settings → Codex Replica and the Plugins-page configuration entry both
    render; load/edit/add/remove, source auto-fill, validation errors,
    Discard, Save (configEditor persistence plus reload), and a post-save
    model request all work with no console errors. The settings section now
    uses host-aligned typography/borderless module cards, a sticky footer with
    Discard before Save, hover/focus-visible/disabled control states, labelled
    field/card/group semantics, binding-specific Remove names, and localized
    per-field validation errors (focus moves to the invalid field). English
    shaping labels follow sentence case, zh discard reads 放弃修改, and the
    provider-id hint no longer says “新”. Unit suite 708 tests pass; mock E2E
    4/4 pass.
39. [x] **Live Host HMR stale-namespace recovery** — A long-lived `dsh-web`
    process started before `multi-agent-config.js` gained
    `applyRoleTextConfig` kept the older cached namespace. After HMR
    re-imported `responses-transport.js`, the bridge row failed to link
    (`does not provide an export named 'applyRoleTextConfig'`), showed 未运行,
    and made `/api/codex-replica/bridge` return 404 in the live UI.
    `responses-transport.js` and `shadow-context.js` now use HMR-safe namespace
    imports with an identity fallback for older cached namespaces (matching
    the existing `exec-sessions` pattern); recomposing the live profile
    restored the bridge row to `active` and the live settings API/UI to 200
    without restarting `dsh-web`. Unit suite 708 tests pass; mock E2E 4/4
    pass.
40. [x] **Model-specific DSH system prompt via prompt variable** — The Codex
    preset's complete persona prefix now resolves `{{codex_instructions}}`
    through DSH's `systemPrompt.variable` API, driven by the step's
    `AssembleContext.modelSelection`. Classic `gpt-5.5` gets the pinned GPT-5.5
    base prompt, while GPT-6/Responses Lite models (for example `gpt-6-luna`)
    get the pinned per-model GPT-6 prompt; custom model-catalog instruction
    templates still take precedence. This fixes the DSH session
    `system/message` for native `openai-codex`/stock provider routes, which
    previously always carried the GPT-5.5 prompt even when a GPT-6 model was
    selected. Verified in an isolated SDK run (`gpt-6-luna` system prompt starts
    `You are Codex, an agent based on GPT-6.`, `gpt-5.5` stays GPT-5.5);
    unit suite 709 tests pass, mock E2E 4/4 pass, and
    `model-switch-rlite`/`model-switch-classic`/`rlite-yield` parity scenarios
    pass.
41. [x] **Real live-instance verification and dedicated prompt row** — After
    HMR applied the new persona template, the long-running live `dsh-web`
    process still had the old cached main preset module and failed assembly
    with `unknown prompt variable "{{codex_instructions}}"`.
    Variable registration now lives in a dedicated preset row module,
    `@local/dsh-codex-replica/prompt-instructions`
    (`src/prompt-instructions-entry.js`, export `./prompt-instructions`), so a
    recomposition can load it as a fresh module specifier without evicting the
    main bundle. Live recomposition was triggered and a real DSH Web session
    (`preset=codex`, native `openai-codex/gpt-6-luna`, cwd `/home/dsh/codex`)
    was created and sent "hi"; its durable `system/message` starts
    `You are Codex, an agent based on GPT-6.` and the model replied normally.
    The temporary live session was deleted afterward. Unit suite 710 tests
    pass; mock E2E 4/4 pass.
42. [x] **Preset default proxy timezone and live timezone verification** —
    The preset's `codex-replica` row now defaults
    `environmentTimezone: auto`, so `<timezone>`/`<current_date>` resolve from
    the subscription account proxy (including on a long-lived Host still
    holding older cached context modules). Verified in the real live
    `dsh-web` instance by creating a Codex Replica + native
    `openai-codex/gpt-6-luna` session: its durable
    `<environment_context>` carried `<current_date>2026-12-21</current_date>`
    and `<timezone>America/Los_Angeles</timezone>` (US05 proxy), matching the
    prior GPT-6 system prompt fix. The temporary live session was deleted
    afterward. Unit suite 711 tests pass; mock E2E 4/4 pass.
43. [x] **Align proxy geography with the active subscription account proxy** —
    Auto environment timezone now resolves only for subscription routes:
    native `openai-codex` follows the active `codex-subscription/accounts`
    vault account and its candidate order (primary → backup, no subagent proxy
    rotation), bridge subscription transport keeps the actual selected
    session/subagent proxy, and API-key/stock providers stay on host time.
    Removed cross-provider resolved-timezone fallback. The internal
    `proxy-timezones.json` cache now records exit IP/countryCode/region/city/
    source alongside timezone/checkedAt (old `{timezone, checkedAt}` entries
    remain readable); model-visible `environment_context` still contains only
    `<timezone>` and derived `<current_date>`. Unit suite 714 tests pass, mock
    E2E 4/4 pass, and live-instance verification was repeated afterward.
44. [x] **Runtime parity repair wave (secondary-verification net P1/P2)** —
    Implemented the approved repair plan across model profiles, context, tools,
    and transport:
    - model assets resolve by matched slug (prefix/namespace); official
      synthetic profile/prompt for unknown slugs; per-model
      `experimental_supported_tools` / `multi_agent_version` / default V2 roles /
      `multi_agent_reasoning_effort` / persistent instructions+budget extracted
      into assets and consumed by RLite and classic paths; V1 RLite
      `multi_agent_v1` surface; persistent/ultra wire mapping
      (`persistent→disabled`, `ultra→xhigh/max`) and `<persistent_mode>` /
      deadline world-state; custom model catalog options delivered through
      transport/context/shadow/prompt row.
    - context runtime: real DSH `AgentModel` model extraction so V2
      `<subagents>` renders; rootId-scoped subagent paths; shadow `<subagents>`
      and unavailable/no-env environment; AGENTS project separation + global
      `$CODEX_HOME/AGENTS(.override).md`; per-step world-state refresh and
      cold-resume diff; manual token-budget reset proxy timezone; hook shadow
      async timezone; effort-only `<multi_agent_mode>` update; SessionStart
      source queue (`compact`/`fork`/`clear`) and role `agent_type` in hooks;
      official additional-writable-root metadata ordering; bridge-only
      `<codex_skills_catalog>` catalog injection.
    - tools/loop: official MCP JSON-schema sanitize (const→enum, empty
      properties, $defs, compression, namespace duplicate-key fix);
      `[agents].enabled`/`features.multi_agent`/`multi_agent_v2` and
      `default_subagent_model`/effort; official parallel-safe tool set; goal
      `budgetLimited` cold recovery + `[goals].max_goal_token_budget`; V1
      wait_agent UUID validation; request_user_input error ordering; view_image
      modality/detail; expose_spawn_agent_service_tier/service_tier_enabled.
    - protocol: subscription `x-codex-routing-hint` and same-turn
      `x-codex-turn-state` replay, HTTP `OpenAI-Beta` removed; interrupted
      incomplete as normal completion; 8096-byte turn metadata bounding and
      SanitizedGitUrl SCP/helper handling; mid-conversation system updates no
      longer dropped; parity harness profile-driven effort and single-source
      update-plan config.
    Verification: unit suite 789 pass; mock E2E 4/4 pass; official parity
    passes for gpt-5.5, gpt-6.3-astra, gpt-6-astra, gpt-5.6-sol, gpt-5.6-luna,
    openai-codex/gpt-6-luna, unknown-model-xyz, update-plan, hooks-context,
    model-switch-classic/rlite. Live `dsh-web` restarted at 04:13 PST with
    current working tree; a real post-restart bridge session
    (`provider=codex-replica-subscription`, `gpt-6-luna`) verified the GPT-6
    system prompt (17,792 chars), `America/Los_Angeles` environment_context,
    and a normal assistant reply. The temporary session was cleaned afterward.
45. [x] **Full official parity audit and residual fixes** — Ran all 184
    commands from the `test:parity*` script matrix against official Codex
    0.179.0 (137 main parity + 47 MCP parity). Three real mismatches were found
    and fixed: (a) goal budget steering now tracks the durable
    `codex-goal-budget` notice per goal instead of using the reconstructed
    budgetLimited marker as the injection guard (cold-reconstructed goals still
    emit the `<codex_internal_context source="goal">` budget_limit steering
    fragment once); (b) restored official workspace permission ordering — all
    workspace-root write grants (primary + additional roots), then
    `:slash_tmp`/`:tmpdir`, then protected metadata reads in name-major order
    across workspace roots; (c) Code Mode
    TS declarations no longer apply MCP root `properties:{}` insertion to
    recursive schema nodes, preserving `anyOf` unions and `unknown` fields.
    Review/hooks long scenarios were rerun with an extended timeout and pass;
    `hooks-subagent` also passed repeatedly in isolation. Final verification:
    unit suite 790 pass, mock E2E 4/4, full parity matrix 184/184 (including
    review and hooks).
46. [x] **Strict Codex 0.179 parity wave** — Implemented remaining
    default-on model-visible/enforcement gaps while keeping subscription quota
    auth/vault/proxy/model-catalog reuse:
    - `resolveModel` now preserves the complete official reasoning effort list
      including `ultra` and `persistent`; persistent turns renew their deadline
      after `refresh_interval_seconds` and reconstruct the durable turn/start
      anchor on cold resume.
    - Added the official `image_gen__imagegen` tool (classic namespace and
      Code Mode `generatedImage()`), with exact official descriptions/schema
      (including GIF when `image_generation_animation` is enabled), ChatGPT
      Images generation/edit requests through the subscription proxy,
      `$CODEX_HOME/generated_images` artifacts, 32 MiB limits, and high-detail
      image + output-hint replay. Tool-root admission limits it to
      subscription-backed image-capable routes.
    - `write_stdin` now requests approval for elevated terminals or changed
      terminal policies using official bypass/drift reasons and the official
      PermissionRequest payload; `apply_patch` requests approval for writes
      outside writable roots while preserving protected-metadata denial.
    - Hook turn ids are time-ordered UUIDv7 values derived from durable
      `turn/start` timestamps (stable across resume), and the bundled preset
      defaults `hooksBypassTrust: false` (official default-deny).
    - Resumed child agents stay tracked across DSH `agent/disposed` and release
      their session-event listener on close/plugin dispose.
    - Review/known residuals retained: DSH host-only background compaction,
      Guardian checkpoints, network confinement, token-budget rollover
      no-summary snapshot ordering/notice timing, and upstream default-off
      experimental features.
    Verification: unit suite 824 pass, mock E2E 4/4; full parity matrix
    unchanged at 184/184 plus new strict unit/integration coverage.
47. [x] **Experimental feature feasibility ruling (continued strict wave)** —
    Re-audited every upstream default-disabled feature against the bundle
    boundary. The bundle keeps the default-off gpt-5.5 shape unchanged:
    - `TokenBudget` remains implemented behind explicit config (already covered
      by token-budget unit/parity tests); no default change.
    - `CurrentTimeReminder` (under development), `RequestPermissionsTool`
      (client permission-grant protocol), `RolloutBudget` (shared host account),
      `ContextManagement`, `AsyncCompaction` (host background sampler),
      `MemoryTool`, notes/history extensions, and `SuppressModelChangeAnnouncements`
      are not faked in the bundle: they require host clocks/config, stateful
      app-server/client grant protocols, shared budget accounting, background
      sampling, or host storage that DSH does not expose. Implementing only the
      model-visible fragment without those state machines would diverge from
      official behavior once enabled, so they remain documented host-gated
      residuals.
    - `Apps`/plugins remain default-on but emit nothing unless configured; DSH
      has no Codex apps/plugins source to mirror, and default golden requests
      carry no apps/plugins sections.
    - Added default-off assertions through the existing baseline parity and
      request-permission/tool gating tests; no new fake experimental tool was
      registered.
48. [x] **Subscription active-account switch hardening (continued strict
    wave)** — `resolveSubscriptionProxyPlan` now resolves the current active
    vault account before a session's remembered account id, so switching the
    active account in `dsh-codex-subscription` immediately routes the next
    auth refresh/proxy selection and model/imagegen request through the new
    account's proxy candidates. Added regression coverage for active-vault
    credential switching, stale session-cache proxy precedence, end-to-end
    `streamResponses` header/token switching, and per-call imagegen auth/proxy
    resolution. The transport now carries the vault account id separately
    from the OpenAI JWT `chatgpt-account-id` (`auth.vaultAccountId`) when
    selecting account proxies and populating the session cache, and an
    explicit/proxy-id namespace miss falls back to the active vault account
    entry instead of silently using the default proxy.

## Strict preset boundary and proxy-timezone consistency (2026-12-23)

- Codex Replica preset runs as a DSH scoped overlay on the shared host; the
  bundle does not modify DSH or the profile, so strict model-visible isolation
  is enforced at public extension points: tool-root allowlist, persona complete
  prompt with runtime-context suppression, pre-step source allowlist, and a
  second source filter in the Responses transport. Subscription-native
  model-facing tools are limited to the exact `CONFIGURED_DSH_PLUGIN_TOOLS`
  allowlist (`codex_subscription_preferences`, `codex_image_generate` while the
  official image tool is not admitted, connectors, sketch); voice, Skydive, and
  worktree tools remain hidden unless explicitly opted in. Required plugin
  runtime context (`dsh-codex-subscription:persistent`, `timeline:state` /
  `timeline:maintenance`) is preserved; unrelated host/plugin request-side
  context is dropped.
  Pre-step filtering drops DSH `runtime-context` and unrelated host injections
  while preserving explicit user actions (`user-question-reply`,
  `session-reference`, `plugin-reference`, `skill-invocation`); normal bridge
  turns and explicit legacy forwarding repeat source filtering (forwarding
  requires an explicit `upstreamProvider`; there is no implicit `wbcn` fallback).
  Auxiliary requests omit executable tools and keep their task messages:
  auto-review drops runtime-context messages and fact envelopes;
  timeline-report drops runtime-context messages, strips tool-registry
  tool-add/remove schema blocks (dropping messages left empty), and converts
  host tool-call/tool-result evidence (including error, non-text and mixed
  assistant blocks) into ordered, clearly delimited
  `<tool_evidence untrusted="true">` JSON text. Tool names/arguments, linked
  result names/call ids/error flags and text are preserved, binary image/file
  payloads are reduced to metadata, and conversion is idempotent; session-title
  and auto-review are not report-converted.
- `resolveModel` / `listModels` share model-catalog normalization: known
  official models take reasoning efforts/order/defaults and request capability
  fields where defined from the effective profile, while upstream
  `openai-codex` supplies availability, display names, and host update
  policies. Synthetic/unknown models keep upstream selectable levels as
  documented. Sparse custom overrides of shipped models inherit omitted fields
  (including nested multi-agent role/mode/hint and capabilities); invalid
  nonpositive or fractional context windows are ignored; standalone custom
  entries default `supportsImageDetailOriginal` to false unless explicitly set;
  duplicate reasoning levels collapse to the first entry. An explicit effort
  list replaces both the selectable levels and its default, and a default absent
  from the selectable levels yields no effective default; an omitted list
  inherits. Empty lists expose no levels/default and DSH rejects explicit or
  previously saved efforts before dispatch. Wire requests omit `effort` when
  neither a turn choice nor catalog default exists (Lite still sends
  `context: "all_turns"`), and a supported binding `reasoningEffort` may
  override the profile default. Auxiliary requests use the official known-model
  effort wire mapping without inventing defaults; compaction drops a stale
  session/header effort unsupported by the effective catalog and falls back
  only to a valid catalog default; unknown models keep requested efforts.
  Review model lookup and effort adjustment use the effective catalog
  (including custom Lite entries and sparse overrides) while unmatched review
  models stay synthetic. The effective catalog is snapshotted before admission
  and shared across prepared calls/hook shadow, so later disk or preset changes
  affect only subsequent calls; a binding `modelCatalogJson` overrides the
  preset catalog.
- A corrupted or structurally invalid `account-proxies.json` fails closed with
  `No proxy available: ...`; validation mirrors the 3.6.2 parser (`version: 1`,
  every account entry, `defaultProxy`), and a missing state file still permits
  legacy proxy fallback. The auth/refresh stage checks the same plan error
  before any refresh request and uses the selected `plan.proxy` for subagents.
  Proxy plans pin the selected account across credential and refresh reads
  (`plan.accountId` checked as the expected vault account; `null` means an
  explicitly absent account). If the active vault account changes after
  planning, resolution fails before any refresh request or dispatch with an
  account-changed error that contains no proxy URLs or tokens. An explicitly
  chosen account never falls back to another active account's proxy entries,
  and invalid persisted subagent proxy indices are ignored.
  `isSubagentHeader` unifies origin/parentSession/delegationDepth checks for
  proxy selection across context, shadow transcript, transport, and image
  generation; model-facing subagent classification deliberately keeps its
  stricter origin/delegationDepth rule so user side/rewind forks with
  `parentSession` are not misclassified.
- Bridge session timezone cache tracks `{ timezone, proxy }`; when the selected
  proxy changes after account/proxy updates, the next pre-step and shadow
  resolution refresh the zone (or fall back to the host zone when the new proxy
  cannot be resolved) and emit one `<environment_context>` diff. On failed
  resolution for a selected subscription proxy, only cached data stored for
  that same normalized proxy URL is reused; otherwise resolution uses the host
  zone. A cached zone from another proxy, session, sibling/parent agent, or
  provider is never reused, so warm and cold processes agree. Known
  non-subscription routes use their static override or host time; existing
  unknown-provider recovery is unchanged. The
  internal proxy cache keeps `exitIp`/country/region/city metadata but only
  official `<timezone>` / `<current_date>` fields are model-visible. Native
  `openai-codex` route keeps non-rotating candidate order as best-effort because
  Replica does not own that route's egress, and native resolution clears any
  stale bridge proxy binding from the session cache. Request-level proxy
  candidate failover is implemented for pre-response transport/CONNECT/TLS
  errors only; proxy cooldown and automatic account switching remain out of
  scope.
- Public package defaults: the generated and distributed patch ship only the
  standard subscription binding `codex-replica-subscription` (upstream
  `openai-codex`, auth `subscription`, ChatGPT backend default). No preloaded
  WorkBuddy/API-key binding, proprietary gateway URL, or implicit key-reference
  name is bundled, and `client.js` carries no implicit gateway/key values.
  API-key bindings and dispatch require an explicit upstream provider, base URL,
  and `apiKeyEnv` credential reference; existing explicit gateway bindings
  remain valid. The settings UI shows subscription account status only while
  an enabled subscription binding exists; API-only users can add a blank
  API-key binding (`Add binding`) and disable the subscription binding without
  signing in.
  Preset `hooks: false` or `hooksEnabled: false` disables the hook bridge;
  entry-level trust bypass happens only for literal `hooksBypassTrust: true`
  (the explicit `CODEX_REPLICA_BYPASS_HOOK_TRUST=1` environment opt-in remains),
  otherwise matching trusted-hash state is required. The distributed preset
  keeps `enableExecTool: true` and `hooksBypassTrust: false`. Persisted bindings
  drop internal `__`-prefixed transport fields, and npm staging excludes
  `docs/superpowers` and `.superpowers`.

Focused suites added in this wave: `tests/catalog-integrity.test.js`,
`tests/account-egress.test.js`, `tests/timezone-fallback.test.js`,
`tests/auxiliary-evidence.test.js`, `tests/public-defaults.test.js`, and
`tests/request-lifetime.test.js`.

## Host-change-only residuals (not required for model-perceived correctness)

- Goal durable `budget_limited` phase/UI enum (model-facing responses are
  simulated in bundle).
- Original absolute path in user image `<image path="...">` when no sidecar
  metadata exists (DSH attachment ref stores only display metadata; the bundle
  sidecar recovers raw names passed through its admission wrapper, but browser
  uploads expose only basenames and pre-existing refs/other admission paths
  cannot recover paths).
- `close_agent` dispose-by-id after plugin reload / for unregistered live
  children (plugin-tracked handles are disposed recursively).
- DSH `request_user_input` UI projection (protocol/response shape aligned).
- Filtering DSH runtime context when using a stock provider route instead of
  `codex-replica`.
