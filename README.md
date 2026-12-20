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
  summary framing, and a Codex `hooks.json` command-hook bridge;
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

## Limitations and data flow

- The subscription bridge depends on the installed WSL043
  `dsh-codex-subscription` plugin for login/settings UI and the model catalog;
  its dedicated proxy file must be configured (`DSH_CODEX_SUBSCRIPTION_PROXY` or
  `$DSH_HOME/codex-subscription.proxy`, fail-closed).
- Model requests shaped by the Codex Responses transport are sent to the
  configured upstream endpoint (ChatGPT backend for subscription bindings or
  the configured OpenAI-compatible endpoint for API-key bindings). The optional
  `captureFile` transport option writes request bodies locally when configured.
- Known model-visible and host-only residuals are listed in `docs/PARITY.md`
  and `docs/NOTES.md`. Notably, on-demand MCP tool loading is not supported in
  Codex mode (configure MCP servers with eager `toolLoading`), DSH MCP server
  instructions and host prompt sections are suppressed by the complete Codex
  persona, Codex multi-agent `agent_type` roles/service tiers/environment ids
  are not implemented, the full asynchronous user-question/message UI flow
  remains partial, and a hostile-code V8 isolate (the Code Mode runtime is
  isolated from host objects/cancelable but not a separate OS sandbox) remains
  a limitation.

## Verification

```bash
npm test              # unit tests (358 passing)
npm run test:mock     # deterministic mock-gateway E2E (classic + RLite + DSH MCP/skills)
npm run test:parity   # differential CLI parity vs official Codex 0.179.0 (requires official binary)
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
checkout, isolate `CODEX_HOME`, and run without external network access.

`scripts/codex-official-parity.js` is a differential mock-gateway check: it
runs the official Codex 0.179.0 CLI and the DSH Codex Replica against the same
scripted Responses fixture in the same workspace/HOME/`CODEX_HOME`, then
compares the captured request bodies and functional HTTP headers field by
field. Only nondeterministic IDs, timestamps, and timing fields (Chunk ID /
Wall time) are canonicalized; all model-visible instructions, tools, context
blocks, history, metadata, outputs, and Codex functional headers are compared
verbatim. Header IDs are normalized through the same placeholder table as
`client_metadata` and cross-checked against it. Transport framing
(`host`/`content-length`) is verified for consistency, while the known DSH
fetch-layer extras (`accept-language`, `connection`, `sec-fetch-mode`) are
explicitly exempted. Set `CODEX_OFFICIAL_BIN` to an official binary, or provide
the pinned `codex-0.179.0-linux-x64.tgz` tarball; baseline single-turn and
scripted `exec_command`/`apply_patch`/`tool_search` + RLite Code Mode scenarios
are covered. `--scenario review` covers `gpt-5.5` and `gpt-6.3-astra`
`codex exec review --uncommitted` vs `/codex-review` in a dirty git workspace;
`--scenario compaction-auto` drives official `exec` + `exec resume --last`
pre-turn auto compaction (fixture usage + `model_auto_compact_token_limit`)
against the DSH two-turn pressure-compaction path with a small
`compaction-basic` threshold; `--scenario compaction-manual` drives official
app-server `thread/compact/start` against DSH `/compact`. Compaction scenarios
use a non-git workspace because official compaction `workspaces` metadata is
published asynchronously and may be absent, hash-only, or complete; the
official resumed-process `history_initialization: "cold_resume"` value is
normalized against the warm DSH follow-up and called out in PASS output.
Official CLI invocations pass `-c features.plugins=false` so the background
curated-plugin sync stays offline.
