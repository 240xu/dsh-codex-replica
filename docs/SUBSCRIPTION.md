# ChatGPT subscription bridge (`codex-replica-subscription`)

The bundle registers a second provider route, **Codex Replica (ChatGPT
Subscription)**, with provider id `codex-replica-subscription`. It preserves the
ChatGPT subscription account and login flow while forcing model requests through
our Codex Responses transport instead of WSL043's pi-ai serialization.

## Reused from WSL043 (MIT, v3.5.0) — non-protocol parts

The installed `dsh-codex-subscription@3.5.0` plugin remains installed and
unmodified. Our bridge shares its:

- DSH credential vault record `codex-subscription/accounts` (same active account
  selection and refresh rotation);
- device-code login, settings, quota/status, and model catalog UI (`openai-codex`
  provider adapter);
- dedicated proxy contract: `DSH_CODEX_SUBSCRIPTION_PROXY` or
  `DSH_CODEX_SUBSCRIPTION_PROXY_FILE`, defaulting to
  `$DSH_HOME/codex-subscription.proxy`. Missing/empty/invalid proxy fails closed
  with `No proxy available: ...`.

`src/subscription-auth.js` adapts the vault read, OAuth refresh persistence, and
proxy file handling from WSL043 (attribution retained in the source header). It
does **not** import or copy the pi-ai `openai-codex-responses` request/stream
serialization.

## Ours — the protocol layer

`src/responses-transport.js` still owns:

- `buildResponsesRequest` (two developer items, golden tool order, custom Lark
  `apply_patch`, hosted `web_search`, native `tool_search`, deferred namespace
  declarations, reasoning/verbosity, context filtering);
- the official Responses Lite branch for `assets/model-profiles.json` models
  with `useResponsesLite:true` (GPT-6 instructions, `additional_tools` built
  from the actually available RLite tools, multi-agent role/mode blocks,
  `parallel_tool_calls:false`, `reasoning:{effort, context:"all_turns"}`,
  `reasoning` replay, and the `x-openai-internal-codex-responses-lite: true`
  header; `session-title`/auxiliary requests skip Codex shaping and that header);
- SSE parsing into DSH chunks and reasoning replay envelopes (including
  `response.completed.response.output` fallback);
- subscription authentication headers (`Authorization`, `chatgpt-account-id`,
  the Codex functional headers (`x-codex-routing-hint`, captured/replayed
  `x-codex-turn-state`) plus
  (`originator`, `session-id`, `thread-id`, `x-client-request-id`,
  `x-codex-beta-features`, `x-codex-exclude`, `x-codex-exclude-stream-fields`,
  `x-codex-turn-metadata`, `x-codex-window-id`, the RLite header for RLite
  models, the derived `User-Agent`, and `Accept-Encoding: zstd,gzip`; the
  trusted-OpenAI `x-codex-installation-id` rule applies) and the ChatGPT
  backend endpoint `https://chatgpt.com/backend-api/codex/responses`.

The subscription routes HTTP through a small HTTPS CONNECT/TLS/HTTP1.1 client in
`src/subscription-auth.js` (`proxyFetch`), with chunked transfer encoding and
zstd/gzip/br/deflate decoding, so no external proxy-agent dependency is required.

## Usage

1. Keep `dsh-codex-subscription` installed and signed in via **Settings → Codex
   subscription** (the same login UI used by the WSL043 plugin).
2. Open **Settings → Codex Replica** to manage the provider binding table:
   source provider (a native select populated from registered DSH providers,
   excluding the bridge's own provider ids; choosing `openai-codex` or `wbcn`
   fills sensible auth/endpoint defaults), bridge route id,
   display name, auth mode (`subscription` or `api-key`), base URL / API-key
   credential reference, and Codex shaping toggles. Saving writes the bridge
   row's config through DSH's `configEditor` and reloads the bridge plugin.
3. In a `codex` preset session, switch the model selector from **ChatGPT
   subscription / `openai-codex`** to **Codex Replica (ChatGPT Subscription)**
   (`codex-replica-subscription`). The model list is mirrored from the
   subscription model catalog (for example `gpt-6.3-astra`, which is an
   official Responses Lite model with `useResponsesLite:true`; `gpt-5.5` uses
   the classic shape).
4. The Codex tool set continues to come from the preset; requests now pass
   through our transport and headers.

Changing the provider is enough — the session keeps using the same `codex`
agent preset. The settings API is `GET/POST /api/codex-replica/bridge`; it
rejects provider id `openai-codex` as a bridge target (that id belongs to the
installed WSL043 adapter), and the UI reports read-only profiles without a
writable config editor.

## Binding table

The bundle patch now mounts one `codex-replica-bridge` host row with a
`bindings` array. Each enabled binding registers one DSH LLM adapter with its
own provider id; disabled bindings stay in config without registering an
adapter. A legacy single-provider config (`provider`/`upstreamProvider`) still
normalizes to a one-binding table. The settings section is served by the
host-level `codex-replica-ui` carrier row (same package manifest, `uiOnly`),
which exposes the package's `./client` bundle to DSH's client module graph
without registering preset tools at host scope.

## Verification

- `tests/subscription-auth.test.js`: vault read, refresh persistence and
  rotation, legacy reference fallback, account-id extraction, fail-closed proxy,
  and Codex functional header generation (including metadata correlation and
  trusted-URL installation-id rules).
- `tests/subscription-transport.test.js`: subscription headers/endpoint
  (including RLite header), classic and RLite body shaping through
  `streamResponses`, `response.done` SSE completion, and model mirroring under
  the new provider id.
- `docs/evidence/codex-golden-gpt63-astra-requests.jsonl`: official Codex CLI
  0.179.0 Responses Lite baseline for `gpt-6.3-astra`; `npm run test:mock` runs
  the RLite mock E2E against an isolated DSH session.
- Historical live probe (manual, real account, before the RLite envelope was
  implemented): a `gpt-6.3-astra` turn with the classic seven-tool shape
  returned `OK` through our transport and proxy. The RLite envelope has been
  verified offline against the official golden and the mock gateway; it has
  not yet been re-probed against the live ChatGPT backend in this round.

## Current boundary

The bridge currently depends on the installed WSL043 plugin for account
login/settings UI and the model catalog. If that plugin is removed, copying its
non-protocol UI/model-catalog pieces is the next step needed for a standalone
bundle.
