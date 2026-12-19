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
