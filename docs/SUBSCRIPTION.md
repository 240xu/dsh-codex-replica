# ChatGPT subscription bridge (`codex-replica-subscription`)

The bundle registers a second provider route, **Codex Replica (ChatGPT
Subscription)**, with provider id `codex-replica-subscription`. It preserves the
ChatGPT subscription account and login flow while forcing model requests through
our Codex Responses transport instead of the subscription plugin's native chat
serialization.

## Reused from the installed subscription plugin — non-protocol parts

Validated against `dsh-codex-subscription@3.6.0` (the plugin remains installed
and is neither modified nor imported by this bundle). Our bridge reuses only its
account and infrastructure state:

- DSH credential vault record `codex-subscription/accounts` (active account
  selection, access/refresh tokens and refresh rotation);
- sign-in, quota/status, settings, and model-catalog UI owned by the
  subscription plugin;
- subscription model catalog availability and display names through the
  upstream `openai-codex` provider route; the Codex Replica adapter normalizes
  reasoning efforts, order, defaults, and request-shaped capability metadata for
  known official models strictly from the official Codex profile;
- account proxy state from the 3.6.0 native store:
  `$DSH_HOME/profiles/web/state/codex-subscription/account-proxies.json`
  (resolved through `profileContext.dir` first, with `$DSH_HOME/state/...`
  fallback).

### Proxy resolution and fail-closed rules

Candidate order:

1. explicit `DSH_CODEX_SUBSCRIPTION_PROXY` environment override;
2. active account's `primary` / `backup` entries in `account-proxies.json`;
3. state `defaultProxy`;
4. legacy dedicated proxy file: `DSH_CODEX_SUBSCRIPTION_PROXY_FILE` or
   `$DSH_HOME/codex-subscription.proxy` (only when the native state file is
   absent, or valid but configures no account/default proxy).

The state must match the subscription plugin's 3.6.0 parser contract: a JSON
object with `version: 1`, valid `defaultProxy` when present, and valid
primary/backup URLs for every account entry. If the native state file exists
but is unreadable, invalid JSON, has a wrong root shape/version, contains an
invalid `defaultProxy`, or contains an invalid URL or empty account entry, the
plan fails closed with `No proxy available: ...` and does not fall back to
`defaultProxy`, legacy proxy, or direct networking. A missing state file still
allows the legacy fallback for older deployments. The subscription auth/refresh
stage checks the same plan error before any refresh request and uses the
session-selected proxy (`plan.proxy`), including subagent rotation.

`src/subscription-auth.js` adapts the vault read, OAuth refresh persistence, and
proxy file handling from WSL043 (attribution retained in the source header). It
does **not** import or copy the pi-ai `openai-codex-responses` request/stream
serialization.

## Ours — the protocol layer

`src/responses-transport.js` owns:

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
  backend endpoint `https://chatgpt.com/backend-api/codex/responses`;
- the `codex-replica-subscription` model adapter. `listModels()` and
  `resolveModel()` share one normalization helper: for known official models
  the reasoning efforts (order, descriptions, default) and capabilities
  (`defaultReasoningSummary`, `supportsReasoningSummaryParameter`,
  `inputModalities`, `supportsImageDetailOriginal`, `contextWindow`,
  `maxContextWindow`, `effectiveContextWindowPercent`, service tiers, verbosity)
  come from the official profile; the upstream only supplies account
  availability and display names. Unknown/synthetic models keep their upstream
  selectable reasoning levels as the documented fallback.

The subscription routes HTTP through a small HTTPS CONNECT/TLS/HTTP1.1 client in
`src/subscription-auth.js` (`proxyFetch`), with chunked transfer encoding and
zstd/gzip/br/deflate decoding, so no external proxy-agent dependency is required.
The installed subscription plugin does not expose its internal proxy network
service as a public DSH API; the Replica therefore owns HTTP egress while reusing
the subscription plugin's proxy state. Proxy candidate failover/cooldown and
automatic account switching belong to the subscription plugin's native request
layer and are not implemented or inherited here.

### Strict preset isolation

DSH agent presets are scoped overlays on a shared host: root-layer services,
global plugins, the ToolRegistry, systemPrompt contexts, and runtime-context are
inherited by a preset and cannot be unloaded from it. Without changing the DSH
host, this bundle enforces the official Codex model-visible surface through
public extension points:

- preset `persona` supplies the complete Codex system prompt with
  `includeRuntimeContext: false`;
- `src/tool-root.js` allowlists official Codex tools, MCP, and explicit
  `extraTools`, hiding subscription-native tools such as
  `codex_image_generate`, `codex_subscription_preferences`, connectors, voice,
  sketch, and Skydive;
- `src/context.js` filters pre-step messages by source allowlist, dropping DSH
  `runtime-context` (including required prompt contexts registered by the
  subscription plugin) and unrelated host injections;
- `src/provider.js` / `src/responses-transport.js` apply the same source
  allowlist again before building the request.

## Environment timezone and proxy geography

- `environmentTimezone: auto` is the default for the subscription bridge. The
  context uses the selected proxy candidate for the session to resolve an IANA
  timezone through `ipwho.is` (fallback `api.ip.sb/geoip`), writes only the
  official `<timezone>` and derived `<current_date>` into
  `<environment_context>`, and caches results per normalized proxy URL (memory
  plus `$DSH_HOME/state/codex-replica/proxy-timezones.json`, 6-hour TTL).
- The cache stores `exitIp`, `countryCode`, `region`, `city`, and `source` as
  internal metadata only. None of those fields enter model-visible context.
- Bridge proxy selection: root sessions use candidate 0; subagent sessions
  rotate through candidates with the persistent assignment in
  `$DSH_HOME/state/codex-replica/subagent-proxies.json`. Context, shadow
  transcript/hooks, transport, and image generation share the same
  `isSubagentHeader` / `selectProxyForSession` selection logic for
  proxy/timezone decisions. Model-facing request classification keeps its
  stricter `origin === "subagent"` / `delegationDepth` rule because
  `parentSession` alone can also appear on user side/rewind forks.
- Session timezone cache records `{ timezone, proxy }`. While the selected proxy
  is unchanged, pre-step and shadow resolution reuse the cached timezone without
  another lookup. If an active-account or proxy change alters the selected
  proxy, the next step resolves the new proxy's timezone and emits one
  `<environment_context>` diff for that session.
- On the native `openai-codex` provider route, Replica does not control the
  subscription plugin's egress; timezone lookup keeps the subscription plugin's
  candidate order (active account primary/backup, no Replica subagent rotation)
  as a best-effort match. Native resolution rewrites the session timezone
  without a bridge proxy binding, so switching back to the bridge route cannot
  reuse a stale bridge proxy/timezone pairing.
- Fallback chain on lookup failure: fresh lookup for the selected proxy → stale
  cache for that proxy → previous session timezone → host timezone.

## Usage

1. Keep `dsh-codex-subscription` installed and signed in via **Settings → Codex
   subscription** (the same login UI used by the subscription plugin).
2. Open **Settings → Codex Replica** to manage the provider binding table:
   source provider (a native select populated from registered DSH providers,
   excluding the bridge's own provider ids; choosing `openai-codex` or `wbcn`
   fills sensible auth/endpoint defaults), bridge route id,
   display name, auth mode (`subscription` or `api-key`), base URL / API-key
   credential reference, and Codex shaping toggles. Saving writes the bridge
   row's config through DSH's `configEditor` and reloads the bridge plugin.
3. In a `codex` preset session, switch the model selector to **Codex Replica
   (ChatGPT Subscription)** (`codex-replica-subscription`). The model list is
   mirrored from the subscription account's catalog availability (for example
   `gpt-6.3-astra`, an official Responses Lite model with
   `useResponsesLite:true`; `gpt-5.5` uses the classic shape).
4. The Codex tool set continues to come from the preset; requests now pass
   through our transport and headers. Do not select the subscription plugin's
   native `openai-codex` route when you need Codex Replica request shaping.

Changing the provider is enough — the session keeps using the same `codex`
agent preset. The settings API is `GET/POST /api/codex-replica/bridge`; it
rejects provider id `openai-codex` as a bridge target (that id belongs to the
installed subscription adapter), and the UI reports read-only profiles without a
writable config editor.

## Binding table

The bundle patch mounts one `codex-replica-bridge` host row with a `bindings`
array. Each enabled binding registers one DSH LLM adapter with its own provider
id; disabled bindings stay in config without registering an adapter. A legacy
single-provider config (`provider`/`upstreamProvider`) still normalizes to a
one-binding table. The settings section is served by the host-level
`codex-replica-ui` carrier row (same package manifest, `uiOnly`), which exposes
the package's `./client` bundle to DSH's client module graph without registering
preset tools at host scope.

## Verification

- `tests/subscription-auth.test.js`: vault read, refresh persistence and
  rotation, legacy reference fallback, account-id extraction, fail-closed proxy,
  and Codex functional header generation.
- `tests/subscription-transport.test.js`: subscription headers/endpoint
  (including RLite header), classic and RLite body shaping through
  `streamResponses`, `response.done` SSE completion, and model mirroring under
  the new provider id.
- `tests/strict-preset-isolation.test.js`: native subscription tools hidden,
  required foreign prompt contexts/runtime-context dropped, known official model
  reasoning/capabilities normalized strictly from the official profile.
- `tests/proxy-timezone.test.js`: candidate order, malformed/invalid proxy state
  fail-closed, subagent rotation, unified `delegationDepth` subagent detection,
  proxied timezone caching/fallback, metadata storage.
- `tests/native-subscription-timezone.test.js`: hook shadow / pre-step timezone
  resolution, native route candidate order, session-shadow timezone refresh on
  proxy change, and no geo metadata in model-visible context.
- `docs/evidence/codex-golden-gpt63-astra-requests.jsonl`: official Codex CLI
  0.179.0 Responses Lite baseline for `gpt-6.3-astra`; `npm run test:mock` runs
  the RLite mock E2E against an isolated DSH session.

## Current boundary

The bridge depends on the installed subscription plugin for account
login/settings UI, account vault, model catalog availability, and proxy state.
It does not import its internals, expose its native tools/prompt contexts, or
reimplement its settings/quota pages. If that plugin is removed, copying its
non-protocol login/model-catalog pieces into a standalone bundle is the next
step. A public proxy-network service from the subscription plugin would be the
clean way to delegate HTTP egress later; it is not required for the current
strict Codex behavior.
