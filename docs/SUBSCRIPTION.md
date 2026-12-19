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
- SSE parsing into DSH chunks and reasoning replay envelopes;
- subscription authentication headers (`Authorization`, `chatgpt-account-id`,
  `OpenAI-Beta: responses=experimental`, `session-id`, `x-client-request-id`)
  and the ChatGPT backend endpoint `https://chatgpt.com/backend-api/codex/responses`.

The subscription routes HTTP through a small HTTPS CONNECT/TLS/HTTP1.1 client in
`src/subscription-auth.js` (`proxyFetch`), with chunked/chunked-encoding and
zstd/gzip/br/deflate decoding, so no external proxy-agent dependency is required.

## Usage

1. Keep `dsh-codex-subscription` installed and signed in via **Settings → Codex
   subscription** (the same login UI used by the WSL043 plugin).
2. In a `codex` preset session, switch the model selector from **ChatGPT
   subscription / `openai-codex`** to **Codex Replica (ChatGPT Subscription)**
   (`codex-replica-subscription`). The model list is mirrored from the
   subscription model catalog (for example `gpt-6.3-astra`).
3. The Codex tool set continues to come from the preset; requests now pass
   through our transport and headers.

Changing the provider is enough — the session keeps using the same `codex`
agent preset.

## Verification

- `tests/subscription-auth.test.js`: vault read, refresh persistence and
  rotation, legacy reference fallback, account-id extraction, fail-closed proxy.
- `tests/subscription-transport.test.js`: subscription headers/endpoint, body
  shaping through `streamResponses`, `response.done` SSE completion, model
  mirroring under the new provider id.
- Live probe (manual, real account): a `gpt-6.3-astra` turn with the Codex
  seven-tool shape returned `OK` through our transport and proxy.

## Current boundary

The bridge currently depends on the installed WSL043 plugin for account
login/settings UI and the model catalog. If that plugin is removed, copying its
non-protocol UI/model-catalog pieces is the next step needed for a standalone
bundle.
