# Codex Replica

This bundle adds the **Codex** (`codex`) agent preset and the
`codex-replica` model route to the current DSH profile.

The preset is derived from `openai/codex` `rust-v0.179.0` (`gpt-5.5` catalog
profile) and reproduces Codex's model-facing instructions, environment /
`AGENTS.md` context, and core tool contracts. See `docs/PARITY.md` for the
current parity status and transport projections.

## Implementation layout

- `index.js` registers the context injection, Codex tools, goal state and hooks.
- `src/context.js` / `src/modes.js` / `src/policy.js` / `src/env.js` implement
  prompt/context, collaboration modes, sandbox/approval policy resolution and
  child-environment scrubbing.
- `src/tools.js`, `src/exec-sessions.js`, `src/apply-patch.js` implement the
  Codex tool contracts; `src/responses-transport.js` projects requests onto the
  Responses route (configured upstream provider) (with `src/tool-search.js` shared by tool_search and
  deferred-tool activation), while `src/provider.js` is the legacy
  Chat Completions forwarding adapter.
- `src/hooks.js` bridges `hooks.json` command hooks onto DSH interception seams.
- `src/subscription-auth.js` resolves the shared WSL043 subscription account
  vault and proxy; `src/provider-entry.js` + `src/bridge-config.js` +
  `src/bridge-settings.js` implement the provider binding table and its
  settings API; `client.js` renders the **Codex Replica** settings section.
- Evidence captures and provenance live in `docs/evidence/` and
  `assets/gpt-5.5/provenance.json`; `scripts/` holds sync, recorder, diff and
  parity-check utilities.
