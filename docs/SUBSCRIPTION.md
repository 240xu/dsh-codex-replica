# ChatGPT subscription bridge (`codex-replica-subscription`)

The bundle registers a second provider route, **Codex Replica (ChatGPT
Subscription)**, with provider id `codex-replica-subscription`. It preserves the
ChatGPT subscription account and login flow while forcing model requests through
our Codex Responses transport instead of the subscription plugin's native chat
serialization.

## Reused from the installed subscription plugin — non-protocol parts

The reference for the account-proxy and inference-account formats is
`dsh-codex-subscription@3.7.4` (the live version; its account-proxy parser keeps the 3.6.5 contract limits: `version: 1`, up to 64 accounts, URLs up to 512 characters).
This is a source and offline fixture comparison, not a live sign-in test. The
bridge neither modifies nor imports that plugin. It reuses:

- DSH credential vault record `codex-subscription/accounts` (active account
  selection, access/refresh tokens and refresh rotation);
- conversation-pinned inference accounts (`state/codex-subscription/inference-accounts/<sha256([sessionId, header.createdAt])>.json`)
  and the subagent default `children.json` choice; a pinned account overrides
  the vault's global `activeId`, and refreshing that fixed account updates its
  own grant while preserving `activeId` and the other accounts;
- sign-in, quota/status, settings, and model-catalog UI owned by the
  subscription plugin;
- subscription model catalog availability and display names through the
  upstream `openai-codex` provider route; the Codex Replica adapter normalizes
  reasoning efforts, order, defaults, and request-shaped capability metadata for
  known official models from the effective Codex profile (see below);
- `state/codex-subscription/account-proxies.json` under the supplied profile
  directory or `profileContext.dir`. Without a profile directory, Replica
  checks `$DSH_HOME/profiles/web` and then `$DSH_HOME` as compatibility roots.

### Proxy resolution and fail-closed rules

Candidate order:

1. explicit `DSH_CODEX_SUBSCRIPTION_PROXY` environment override;
2. active account's `primary` / `backup` entries in `account-proxies.json`;
3. state `defaultProxy`;
4. legacy dedicated proxy file: `DSH_CODEX_SUBSCRIPTION_PROXY_FILE` or
   `$DSH_HOME/codex-subscription.proxy` (only when the native state file is
   absent, or valid but configures no account/default proxy).

These are Replica's rules, not a claim about native egress; `dsh-codex-subscription@3.7.4`
reads its account-proxy state and host fallback directly, while Replica keeps
the environment override and legacy file fallback for bridge compatibility.
An environment
override takes precedence over the store; an empty or invalid override fails.
Double-underscore transport fields are internal and are stripped from persisted
bridge bindings. The store follows the 3.7.4 parser contract (same as 3.6.5): a JSON
object with `version: 1`, valid `defaultProxy` when present, and valid
primary/backup URLs for every account entry. If the native state file exists
but is unreadable, invalid JSON, has a wrong root shape/version, contains an
invalid `defaultProxy`, or contains an invalid URL or empty account entry, the
plan fails closed with `No proxy available: ...` and does not fall back to
`defaultProxy`, legacy proxy, or direct networking. A missing state file still
allows the legacy fallback for older deployments. The subscription auth/refresh
stage checks the same plan error before any refresh request and uses the
session-selected proxy (`plan.proxy`), including subagent rotation.

The store accepts up to 64 accounts. A backup alone becomes primary; a
duplicate backup is removed. Trimmed URLs must be at most 512 characters,
with no internal whitespace or control characters, invalid percent-encoded
userinfo, non-root path, or query/fragment marker (including empty `?`/`#`).
Bare hosts default to HTTP.
The native format accepts HTTP and HTTPS proxies, but Replica's CONNECT
client supports only **HTTP proxies to HTTPS targets**. Selecting an HTTPS
proxy fails before bridge dispatch; unused valid HTTPS entries do not
invalidate the store. The bridge never falls back to a direct connection.

Each proxy plan also pins the selected account. Credential and refresh reads
check the account against `plan.accountId` (an explicit absence is represented
by `null`); if the active vault account changes after planning, resolution
fails before any refresh request or dispatch with an `account changed` error
that omits proxy URLs and tokens. An explicitly chosen account does not fall
back to another active account's proxy entries, and invalid persisted subagent
proxy indices are ignored rather than used.

Bridge proxy plumbing enforces a 15 s CONNECT/TLS handshake deadline and a
60 s response-header deadline so a stalled proxy produces a transport error and
the primary→backup failover can proceed. A stalled proxy never hangs an OAuth
refresh, image request, or model stream indefinitely.

For bridge model/auth/image requests, the selected proxy (or rotated subagent
proxy) is attempted first and the remaining HTTP candidates are attempted only
when a transport/CONNECT/TLS error occurs before any HTTP response. An HTTP
4xx/5xx response, an abort, or a malformed plan never fails over or falls back
to direct egress. A `401` response whose body reports `error.code ?? code === "token_revoked"`
records a global token hash (Cordis service proxies do not share object
identity) and forces an OAuth refresh on the next credential resolution even
when the token has not reached its expiry skew; known account-restriction
messages and `error.type`-only bodies are not treated as revocations. Image
generation applies the same revocation tracking, including direct
`runImageGeneration` calls. Legacy credential `resolve` errors propagate
instead of falling through, and a failed active-account vault read fails proxy
planning closed rather than selecting the default exit. Schemeless proxy URLs
are normalized with `http://` consistently across the subscription helper and
proxy planning, matching native 3.7.4 (unchanged from 3.6.5).

Subscription 429 handling matches official Codex 0.179 for the two ChatGPT plan
limits: `usage_limit_reached` and `usage_not_included` return fixed official
copy as a non-retryable failure without Retry-After; other 429 responses keep
the official retry-limit copy and retry metadata. Third-party API-key routes
keep upstream usage-limit wording.

When the current session has an entry in `inference-accounts/` (matched by
`sha256(JSON.stringify([sessionId, header.createdAt]))`), or a subagent has no
per-session entry and `children.json` names a direct account or `inherit`, that
account is selected before the vault `activeId`. Its credential, proxy plan,
timezone lookup and image-generation call all use the same fixed account id; a
missing or removed fixed account fails as `account changed` instead of silently
falling back to another account. A malformed inference-account sidecar fails
closed rather than using the wrong account. `children.json: "inherit"` prefers
the parent session's pinned account, then the parent's last resolved account in
this process, before the vault's global active account. Sidecar hashing uses
the same `JSON.stringify([sessionId, header.createdAt])` key even when
`createdAt` is absent.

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
  come from the effective profile where defined. Other host metadata, including
  tool and system-prompt update policies, may be inherited. Unknown/synthetic
  models keep their upstream reasoning options.

An explicit binding `modelCatalogJson` takes precedence over the preset catalog.
The effective catalog (object, file, `$CODEX_HOME/config.toml` reference, or
absent) is snapshotted before a call is admitted and used for model listing,
resolution, request building, review and hook context; later disk or preset
changes affect only subsequent calls. A sparse override of a shipped model
inherits omitted capabilities and nested role/mode/hint fields; invalid
nonpositive or fractional context windows are ignored, duplicate reasoning
levels collapse to one, and standalone custom entries default
`supportsImageDetailOriginal` to false unless explicitly set. An explicit
effort list replaces both the selectable list **and** its default; a default
that is not selectable yields no effective default. A supported binding
`reasoningEffort` may override the profile default. Without a turn choice or
default, no `effort` is invented; Lite still sends `context: "all_turns"`.
With an empty list DSH rejects explicit or previously saved efforts before
dispatch, even when the CLI would accept an initial explicit setting. Clear
the saved effort or choose a catalog with supported levels. Review model
lookup and effort adjustment use the same effective catalog, including custom
Lite entries, while unknown review models keep the synthetic fallback.
Auxiliary requests (`session-title`, `auto-review`, `timeline-report`) use the
official known-model effort wire mapping and omit `effort` when neither the
caller nor the effective catalog supplies one; unknown models keep their
requested effort. Compaction drops a stale session/header effort unsupported
by the effective catalog and falls back only to a valid catalog default (or
omits effort when none is valid).

The subscription routes HTTP through a small HTTPS CONNECT/TLS/HTTP1.1 client in
`src/subscription-auth.js` (`proxyFetch`), with chunked transfer encoding and
zstd/gzip/br/deflate decoding, so no external proxy-agent dependency is required.
The installed subscription plugin does not expose its internal proxy network
service as a public DSH API; the Replica therefore owns HTTP egress while reusing
the subscription plugin's proxy state. Replica's own request path performs
proxy-candidate failover only on pre-response transport/CONNECT/TLS errors (as
described above). Proxy cooldown and automatic account switching belong to the
subscription plugin's native request layer and are not implemented or inherited
here.

### Strict preset isolation

DSH agent presets are scoped overlays on a shared host: root-layer services,
global plugins, the ToolRegistry, systemPrompt contexts, and runtime-context are
inherited by a preset and cannot be unloaded from it. Without changing the DSH
host, this bundle enforces the official Codex model-visible surface through
public extension points:

- preset `persona` supplies the complete Codex system prompt with
  `includeRuntimeContext: false`;
- `src/tool-root.js` allowlists official Codex tools, MCP (including on-demand
  `mcp__<server>__load_tools` loader tools while `mcpTools` is not `off`),
  `web_fetch`, and explicit `extraTools`, plus model-facing tools from
  configured DSH plugins (`timeline_*`, `sidebar_open`, `message_ops`, and the
  subscription plugin's `codex_subscription_preferences`,
  `codex_image_generate` when the official image tool is not admitted for the
  scope, connectors, sketch); voice, Skydive, and worktree tools remain hidden
  unless explicitly opted in;
- `src/context.js` filters pre-step messages by source allowlist, preserving
  required plugin runtime contexts (`timeline:state`, `timeline:maintenance`,
  `dsh-codex-subscription:persistent`) while dropping unrelated DSH host
  injections; explicit user-action sources `user-question-reply`, `session-reference`,
  `plugin-reference`, and `skill-invocation`;
- normal bridge turns and legacy forwarding repeat source filtering before
  dispatch (forwarding requires an explicit `upstreamProvider`; there is no
  implicit `wbcn` provider fallback). Session titles and automatic reviews keep
  their task-specific instructions and evidence and are not report-converted;
  auto-review drops `runtime-context` messages and their structured fact
  envelopes. Timeline reports drop `runtime-context` messages, strip
  tool-registry tool-add/remove schema blocks (dropping messages left empty),
  omit executable request tools, and convert host tool-call/tool-result evidence (including
  error, non-text and mixed assistant blocks) into ordered, clearly delimited
  untrusted text blocks (`<tool_evidence untrusted="true">` JSON): tool name
  and arguments are kept, text is preserved, binary image/file payloads are
  reduced to metadata, and tool names/call ids link results to calls.
  Conversion is idempotent. User text is not keyword-filtered.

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
  another lookup. The six-hour TTL applies to proxy lookups, not to every
  session step: a changed exit behind an unchanged URL may not be detected.
  If an active-account or proxy change alters the selected
  proxy, the next step resolves the new proxy's timezone (or falls back to the
  host zone when that proxy cannot be resolved) and emits one
  `<environment_context>` diff for that session.
- On the native `openai-codex` provider route, Replica does not control the
  subscription plugin's egress; timezone lookup keeps the subscription plugin's
  candidate order (active account primary/backup, no Replica subagent rotation)
  as a best-effort match. Native resolution rewrites the session timezone
  without a bridge proxy binding, so switching back to the bridge route cannot
  reuse a stale bridge proxy/timezone pairing.
- A known non-subscription route uses its explicit zone or the host zone,
  not the previous subscription exit. If resolution for the selected
  subscription proxy fails, only a cached timezone stored for that same
  normalized proxy URL may be reused; otherwise resolution falls back to the
  host zone. A cached zone from another proxy, session, sibling or parent
  agent, or provider is never reused, so warm and cold processes agree.
  Unknown/absent-provider cache recovery is unchanged. A lookup failure never
  enables a host-network fallback for the proxy lookup.

## Usage

1. For the subscription route, keep `dsh-codex-subscription` installed and
   signed in via **Settings → Codex subscription** (the same login UI used by
   the subscription plugin). The generated and distributed presets ship only
   the standard subscription binding `codex-replica-subscription` (upstream
   `openai-codex`, auth `subscription`, default backend
   `https://chatgpt.com/backend-api`); no WorkBuddy/API-key binding,
   proprietary gateway URL, or implicit credential-reference name is bundled.
2. Open **Settings → Codex Replica** to manage the provider binding table:
   source provider (a native select populated from registered DSH providers,
   excluding the bridge's own provider ids; the placeholder requires an
   explicit choice), bridge route id, display name, auth mode (`subscription`
   or `api-key`), base URL / API-key credential reference, Codex shaping
   toggles, and binding enabled state. Choosing `openai-codex` sets subscription
   auth and the ChatGPT backend default; other sources do not fill a gateway
   URL or key name. **Add binding** creates a blank API-key binding: API-key
   bindings require an explicit `upstreamProvider`, `baseURL`, and `apiKeyEnv`
   credential reference, and existing explicit gateway bindings remain valid.
   Saving writes the bridge row's config through DSH's `configEditor` and
   reloads the bridge plugin.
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
writable config editor. The settings UI shows subscription account status only
while an enabled subscription binding exists ("Required only for the
subscription route"); API-only users can add a blank API-key binding and
disable the subscription binding (uncheck **Enable binding**) without signing
in.

## Binding table

The bundle patch mounts one `codex-replica-bridge` host row with a `bindings`
array. Each enabled binding registers one DSH LLM adapter with its own provider
id; disabled bindings stay in config without registering an adapter. A legacy
single-provider config (`provider`/`upstreamProvider`) still normalizes to a
one-binding table. The settings section is served by the host-level
`codex-replica-ui` carrier row (same package manifest, `uiOnly`), which exposes
the package's `./client` bundle to DSH's client module graph without registering
preset tools at host scope. Persisted bindings drop internal `__`-prefixed
transport fields while retaining public extensions such as `captureFile`.
API mode requires explicit endpoint, key reference, and upstream provider; the
subscription route keeps the plugin's account and backend defaults. A binding
inherits preset `env` and `codexHome` only when it leaves them unset. Hook
switches bypass trust only for explicit `hooksBypassTrust: true`; `hooks:false`
or `hooksEnabled:false` disables hooks, and the distributed preset keeps
`enableExecTool:true` and `hooksBypassTrust:false`.

Binding fields that are accepted by `normalizeBinding` but are not rendered in
the settings UI (edit the bridge row config directly):

- `extraTools`: string array of additional DSH plugin tool names; merged with
  preset `extraTools` and scoped to the binding's provider (the UI does not
  expose it);
- `endpoint`: explicit Responses endpoint (ignored for forwarded bindings);
- `officialModelProfiles`: boolean; `false` disables official model-profile
  overrides for this binding;
- `sendMaxOutputTokens`: boolean shaping switch;
- `credentialMode`: `bearer` / `source-headers` / `none`; `source-headers`
  relays the source provider's configured headers (no separate `sourceHeaders`
  input is accepted from the UI). The settings UI renders a credential-mode
  select for API-key bindings.

Unknown binding fields are currently retained in persisted bindings, so keep
bridge configs to documented fields.

## Verification

The `tests/` files listed below exist only in the source repository and are not
included in the npm package (the published package's `npm test` exits with a
source-repository-only message).

- `tests/subscription-auth.test.js`: vault read, refresh persistence and
  rotation, legacy reference fallback, account-id extraction, fail-closed proxy,
  and Codex functional header generation.
- `tests/account-egress.test.js`: proxy URL validation (including empty
  query/fragment markers), invalid persisted subagent assignments, explicit
  account selection without fallback, plan/account mismatch rejection before
  refresh or dispatch (auth and image generation), and header-based subagent
  detection.
- `tests/catalog-integrity.test.js`: duplicate effort deduplication, defaults
  not in the selectable list, invalid context windows, sparse overrides and
  nested role/mode/hint fields, custom model detail default, review model
  resolution through custom catalogs, and catalog snapshots.
- `tests/subscription-transport.test.js`: subscription headers/endpoint
  (including RLite header), classic and RLite body shaping through
  `streamResponses`, `response.done` SSE completion, and model mirroring under
  the new provider id.
- `tests/strict-preset-isolation.test.js`: native subscription tools hidden,
  required foreign prompt contexts/runtime-context dropped, known official model
  reasoning/capabilities normalized strictly from the official profile, and
  explicit user-action sources preserved.
- `tests/auxiliary-evidence.test.js`: explicit user actions survive forwarding;
  timeline-report converts tool calls/results into delimited untrusted text
  evidence without executable tools or binary payloads; auto-review and title
  requests are not report-converted.
- `tests/proxy-timezone.test.js`: candidate order, malformed/invalid proxy state
  fail-closed, subagent rotation, unified `delegationDepth` subagent detection,
  proxied timezone caching/fallback, metadata storage.
- `tests/timezone-fallback.test.js`: same-proxy stale reuse, host fallback when
  a changed proxy cannot resolve, child/root isolation, warm/cold agreement,
  and explicit user-action source filtering.
- `tests/native-subscription-timezone.test.js`: hook shadow / pre-step timezone
  resolution, native route candidate order, session-shadow timezone refresh on
  proxy change, and no geo metadata in model-visible context.
- `tests/request-lifetime.test.js`: explicit API endpoint/key/upstream
  requirements, per-call catalog snapshots (prepared calls and hook shadow
  binding), auxiliary effort mapping, stale compaction effort dropping, and
  subscription plan-account forwarding (including explicit null absence) and
  preset `codexHome`/`env` inheritance.
- `tests/public-defaults.test.js`: shipped/generated preset defaults, explicit
  API binding requirements, client source without implicit gateway/key values,
  npm staging exclusions, and hook switch/trust behavior.
- `docs/evidence/codex-golden-gpt63-astra-requests.jsonl`: official Codex CLI
  0.179.0 Responses Lite baseline for `gpt-6.3-astra`; `npm run test:mock` runs
  the RLite mock E2E against an isolated DSH session.

## Current boundary

The bridge depends on the installed subscription plugin for account
login/settings UI, account vault, model catalog availability, and proxy state.
It does not import its internals or reimplement its settings/quota pages;
model-facing tools from the subscription plugin are exposed only through the
exact `CONFIGURED_DSH_PLUGIN_TOOLS` allowlist (see "Strict preset isolation"),
and required prompt contexts (`persistent`) are preserved while unrelated host
injections are dropped. If that plugin is removed, copying its
non-protocol login/model-catalog pieces into a standalone bundle is the next
step. A public proxy-network service from the subscription plugin would be the
clean way to delegate HTTP egress later; it is not required for the current
strict Codex behavior. The public package does not depend on a local or
proprietary gateway endpoint: API-key bindings must supply their own endpoint
and credential reference. npm staging (`scripts/pack-npm.mjs`) excludes
`docs/superpowers/` and `.superpowers/` internal planning state, and
`captures/` is not included in published packages.
