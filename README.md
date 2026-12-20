# dsh-codex-replica

DSH bundle with the `codex` agent preset: a model-visible replica of
`openai/codex` tag `rust-v0.179.0` using the `gpt-5.5` catalog profile.

It supplies:

- the pinned Codex `gpt-5.5` instructions plus Codex's permission templates
  rendered from the live DSH sandbox/approval policy;
- Codex-style `AGENTS.md` / `<environment_context>` context injection;
- the Codex tool surface: `exec_command`, `write_stdin`, `apply_patch`,
  `view_image`, `list_agent_models`, `tool_search`, hosted `web_search`,
  `request_user_input`, goals (`get_goal`/`create_goal`/`update_goal`),
  multi-agent V1 tools, and opt-in `update_plan`, with Codex deferred-tool
  activation;
- Codex Plan/Default/Review collaboration modes, Codex compaction prompt and
  summary framing, and a Codex `hooks.json` command-hook bridge;
- a `codex-replica` provider route with a Codex-shaped **Responses** transport
  (default for the bundle) and the older Chat Completions forwarding transport
  to the configured upstream provider endpoint (the repo default is WorkBuddy `wbcn`; swap the provider config for a real GPT account). The Responses route
  emits developer prompt/skills/permissions/tools context, environment context,
  Codex tool order, reasoning/verbosity, `client_metadata`, and filters
  DSH-only transcript context. Capture and golden-diff scripts live in
  `scripts/` (`sync-codex-assets.py`, `sdk-drive.js`, `codex-recorder.js`,
  `diff-requests.py`, `parity-check.py`).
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
  Subscription)** in the model picker.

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
  and `docs/NOTES.md`.

## Verification

```bash
npm test              # unit tests (221 passing)
npm run test:mock     # deterministic mock-gateway E2E (classic + RLite)
```

The mock gateway (`scripts/mock-responses-gateway.js`) records requests and
streams scripted Responses events; `scripts/codex-mock-e2e.js` verifies
`exec_command`, reasoning replay, custom `apply_patch`, and native
`tool_search` through a real isolated DSH SDK-profile session without
external network access.

RLite top-level tool aliases (`list_agent_models`, `sleep`, collaboration/async tools) are covered by the RLite mock E2E and unit tests.
