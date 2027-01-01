<p align="center">
  <img src="docs/brand/banner-en.webp" alt="Codex Replica for DeepSeek Harness" width="100%">
</p>

<div align="center">

# Codex Replica for DeepSeek Harness

**English** · [简体中文](README.md) · [GitHub](https://github.com/240xu/dsh-codex-replica)

<img src="icon.png" width="64" height="64" alt="Codex Replica mascot icon"><br>
**Use the Codex preset and tools in DeepSeek Harness**

Codex Replica uses Codex CLI **v0.179.0** as its reference for model instructions, tools, context, conversation compaction, and hooks in DSH. Connect a ChatGPT subscription or your own Responses-compatible gateway. You don't need to install the Codex CLI for everyday use.

[![npm](https://img.shields.io/npm/v/@240xu/dsh-codex-replica?logo=npm&label=npm)](https://www.npmjs.com/package/@240xu/dsh-codex-replica)
[![GitHub release](https://img.shields.io/github/v/release/240xu/dsh-codex-replica?label=release)](https://github.com/240xu/dsh-codex-replica/releases)
[![npm downloads](https://img.shields.io/npm/dt/@240xu/dsh-codex-replica?logo=npm&label=downloads)](https://www.npmjs.com/package/@240xu/dsh-codex-replica)
[![MIT](https://img.shields.io/badge/license-MIT-111111.svg)](LICENSE)
[![Star](https://img.shields.io/github/stars/240xu/dsh-codex-replica?style=flat&logo=github&label=Star)](https://github.com/240xu/dsh-codex-replica/stargazers)

[Core features](#core-features) · [Install](#install) · [Quick start](#quick-start) · [All features](#all-features) · [FAQ](#faq) · [Agent reference](#agent-reference)

</div>

> [!NOTE]
> **Getting started?** Choose the **Codex Replica** preset in a new session, then select a model route. For a subscription, choose **Codex Replica (ChatGPT Subscription)** rather than the native `openai-codex` route. For an API key, add a binding in **Settings → Codex Replica**. You don't need the subscription plugin for that route.

## What's new · v0.2.22

Latest DSH adaptation + release automation + 0.2.21 residual fixes:

- **DSH 0.4.1-alpha.2 (Cordis 4.3.1-alpha.3) support.** Cordis now constructs only class plugins and validates ordinary function `apply()` return values as effects. The main plugin returned the MCP bridge preload `Promise<object>`, causing `TypeError('Invalid effect')` and a FAILED Codex preset fiber on 0.4.1-alpha.2. The preload now stays alive without being returned (`void hostMcpBridgeReady`), with a real Cordis 4.3.1 loading regression test. `engines.dsh` is now `^0.3.0-rc.3 || ^0.4.0-rc.1 || ^0.4.1-alpha.2`; all 0.4.1 alpha upgrade guides were audited (`ctx.get` visibility, fiber thenable/settle/snapshot, `fiber.setInject`, `FiberError`, bail-on-false, symbol hosts, `agentPresets.select`, web search, truncated MCP instructions, etc.), and the remaining plugin surfaces are compatible.
- **DSH 0.4.0-rc.2 support.** Release and `new-text-file-permissions` guide audited; no breaking changes, verified on the rc.2 host.
- **One-command release automation.** New `scripts/release-github.mjs` (dry-run by default, `--execute` required): preflight, notes, atomic `vX.Y.Z` tag push, GitHub Release + Latest, moving `codex-v0.179.0` alias tag/release, and `docs/RELEASES.md` mapping update (`--npm-sha1`, `--npm-tarball`, `--no-npm`, `--move-alias`, `--push-main` supported). `scripts/release-notes.mjs` is reusable and adds npm tarball/SHA1 metadata.
- **0.2.21 residual fixes.** B-MCP-3: shadow `tool_search_output` now preserves `knownMcpServers`, `__` servers, and MCP instructions; B-SKILLS-2: bridge/stock refreshes retire older visible `codex-skills` catalogs and keep exactly one (tombstones preserve user/assistant messages); B-CTX-2: token-budget reset restores `<persistent_mode>`/deadline budget once without duplicating codex-context; B-CTX-1: catalog-only `token_budget` registers `new_context`/`get_context_remaining` and resolves per-exec provider catalog options.
- **Verification.** DSH 0.3.0-rc.3 / 0.4.0-rc.2 / 0.4.1-alpha.2: **1855/1855 PASS** each (including real Cordis 4.3.1 loading regression and new r13 tests); host matrix 90/90 + 1/1 on all three; mock E2E 3/3 (4 flows); official parity (gpt-5.5) and MCP parity (`mcp-baseline`, `classic-mcp-redaction`) PASS; isolated real DSH profile boot verified.
- **Known limits.** The new DSH 0.4.1-alpha.2 image-search parameters are not exposed by the Codex preset's fallback `web_search`; the plugin still passes legacy `llmProvider` to `web.search()` (ignored by newer hosts, kept for 0.3 compatibility); CUA tools require an explicit `tool-cua` preset row on 0.4.1-alpha.2 (this preset never mounted it); durable sidecar cleanup on permanent session deletion is not wired; the B-CTX-3 stale partial system-prompt residual remains documented.

## What's new · v0.2.21

Round 7 bug-hunt swarm: 16 hunters → 46 candidates → 14 independent R2 verifiers → 12 R3 adversarial cross-verification groups; every fixed bug passed R1/R2/R3 rounds:

- **Fixed 28 confirmed bugs (of 37 deduplicated issues):**
  - Streaming: duplicate `output_item.done` is idempotent (no duplicate blocks/tool execution); `web_search_call` index reuse no longer overwrites message text; completed pass preserves interleaved image/message order; MCP collision ambiguity fails closed (declared-first lookup, no hidden raw-name synthesis).
  - Web/tools/MCP: `<svg/>`/`<math/>` self-closing no longer leaks hidden script/style text; table markers preserve pre-marker hidden formatting (with reconstruction); HTML select guards off-stack formatting end tags; V1 subagents block V2-only collaboration handlers; MCP HMR compat fallback matches real 0.2.20 (role tool messages, loader identity/hash, `inferLoadedFromScope`).
  - Bridge: 409 rebase no longer resurrects locally deleted bindings; Cookie/Authorization/Digest redaction completed; bridge-settings imports new helpers via bridge-compat to fix HMR link failure; compat fallback uses an allowlist equivalent to the real implementation.
  - Model/roles/context: model-switch compaction passes catalogOptions; list_agent_models/shadow use the effective multi-agent version; file-backed catalog replace semantics applied across profile/instructions/assets/compaction/token-budget; role TOML multiline strings and `[[skills.config]]` array tables; catalog token-budget tooling fix.
  - Security/locks/state: apply_patch/policy protect nested repos/gitdirs under `/tmp`/tmpdir and fail closed on large/deep scans; exec-carveout emits lexical+canonical ro-binds; FIFO/symlink-FIFO stale locks in three modules no longer hang synchronously; fork hydration is retryable; active goal time advances after edit/resume; short `expires_in` no longer clamped to 10 minutes sending expired tokens.
  - Hooks/skills: non-Codex preset + custom catalog no longer materializes shadow transcripts; hook plugin versions selected by semver (1.10.0 > 1.2.0, ignores stray entries); role settings restored on `agent/created` after root teardown for same-process cold resume.
- **R1→R2→R3 verification:** 46 candidates → 37 deduplicated issues; 28 fixed with TDD regression tests; 8 confirmed and retained as documented residuals; 1 (Windows trailing-space `.. ` traversal) refuted by R3. Full matrix in [docs/BUG-VERIFICATION-0.2.21.md](docs/BUG-VERIFICATION-0.2.21.md).
- **Verification:** DSH 0.3.0-rc.3 / 0.4.0-rc.1: **1821/1821 PASS** both hosts; mock E2E 3/3 (4 flows); host matrix 90/90+1/1; main official parity (gpt-5.5) PASS; MCP parity (`mcp-baseline`, `classic-mcp-redaction`) PASS.

## What's new · v0.2.20

Sixth round: 24-way low-memory swarm audit and fixes:

- **Execution/patch security.** `exec_command` hardlink scan covers `commondir` for both `.git` directories and gitfiles, fails closed for unreadable/non-regular/empty/oversized/dangling external gitdir/commondir, ro-binds writable file binds pointing at protected metadata, and canonicalizes symlinked workspace roots; `apply_patch`/policy protect `.git` dir/file commondir, nested `.git`, `/tmp` writable roots and gitdir targets, resolve relative gitdir from the worktree `.git` directory, fix BOM first-line matching, `.GIT` Linux false positives and ENAMETOOLONG misclassification; non-Linux fallback adds parent inode revalidation (small residual window).
- **Tool surface / multi-agent / MCP.** V2 children keep recursive `spawn_agent`/`wait_agent`/`list_agent_models` while V1-only `send_input`/`close_agent`/`resume_agent` and non-fork async user tools are blocked; review blocks V1 collab tools; role settings lock handles FIFO/corrupt locks, fixes lock-timeout release crash and refreshes cross-process writes; system-skills locks support numeric PID/oversized live-pid and protect directory data; mirror no longer blocks on FIFO `SKILL.md`; MCP fixes `mcpTools:'off'` loader/catalog leaks, loader activation in classic/RLite/`__`/hashed cases, `__` server parsing/namespace replay, fail-closed collision handling, eager loader suffix misclassification and strict scoped fallback; HMR-safe compat modules avoid hot-reload failures against cached older modules.
- **Web/bridge/model/state/subscription.** Web HTML5 foreign breakout/rawtext/CDATA/table-part/void/active-formatting/noscript/tag-name fixes with search citation preservation; bridge restricts dangerous extraTools and mcpTools-off bypass, filters binding runtime control fields (hook/trust injection), fixes raw `@` URL, plural sensitive keys, redaction shapes, same-shape arrays, path/env validation, 409 rebase merge avoiding data loss, and enum validation; model pre-step/per-binding catalog compaction/token-budget, hooks shadow binding catalog/catalogPath, null options, `tokenBudgetDefaultsFor`, stat cache fast path; sidecar immediate byte pruning/64MiB originals, fork persisted recovery/LRU, goalOwners sync eviction; subscription `expires_in` skew clamp, JSON error sanitization, account-proxy error redaction, refreshTimeoutMs passthrough; streaming shapeless done events no longer close text blocks.
- **Verification.** DSH 0.3.0-rc.3 / 0.4.0-rc.1: **1760/1760 PASS** both hosts; mock E2E 3/3 (4 flows); host matrix 90/90+1/1; main official parity (gpt-5.5) PASS; MCP parity (`mcp-baseline`, `classic-mcp-redaction`) PASS.

## What's new · v0.2.19

Fifth round: 36-way swarm audit and fixes (one host-memory restart, then recovery with bounded concurrency):

- **Execution and security.** `exec_command` protected-hardlink scan now covers linked-worktree `commondir`, external gitdirs followed through symlinks, Landlock extra writable dirs/files, writable file binds, and fixes `gitdir: .` over-protection/DoS; MultiAgentV2 child tool guards fixed (V2 keeps recursive delegation/model list, non-fork children lose async user tools; review also blocks collab tools with consistent handler/tool_search policy); role settings persisted under `DSH_HOME` with cold-resume/restore and no dispose loss; spawn path overwrite/roster/env grant, config-layer role merge, forward-route role restrictions, V1 roster XML escaping and stale-lock `.steal` mutex fixed.
- **Streaming and SSE.** Fixed `output_item.done` reuse branch const-assignment crash and identity-conflict block hijack; SSE rewritten to chunk-array incremental scanning (8 MiB comment line in 4 KiB chunks: 10.3s→67ms, half peak memory), aligned line/event caps, empty-chunk CRLF, bounded 64 KiB non-2xx error body with abort/idle races, and non-blocking reader.cancel.
- **Hooks/state/packaging.** Model-request hooks gate on Codex preset + Pre/PostModelRequest presence before resolving transcripts (zero-hook 300 turns: 938ms→2.9ms, no shadow writes); `configFor` cache includes MCP runtime/env fields; dispose cleans sweep owners and SubagentStart spills; MCP hook env filters non-inheritable vars; compaction hook preset gate; sidecar atomic-write mkdir inside try, per-file/dir byte caps, fork snapshot sharing/8 MiB budget, goal LRU bounds; pack-npm rewrites split `@local` specifiers and fixes installed harness-utils resolution.
- **Web/bridge/skills/images/subscription.** Web HTML5 full named/legacy/numeric-without-semicolon entities, barriers/active-formatting/script double-escape/foreign CDATA, linear comments, search source-overflow keeps citation; bridge restore matches rowId+provider (delete/swap fail-closed), sensitive-key/DSN/multi-URL/empty-value redaction, legacy cleanup, canonical revision, 409 rebase/duplicate adapter messages and validation; system-skills lock recovery for FIFO/corrupt/live-pid/foreign release/stale stages, mirror modes and legacy migration; image attachment wrappers scoped by enabled binding + Codex preset/session, history active surface/sidecar originals, binding catalog/review/Free admission, symlinked/nested codexHome; subscription error redaction/caps, JSON error sanitization, AbortError preservation, expires_in validation, stable Proxy lock, Content-Encoding layer/1xx header caps, trailing-dot SNI, request-id Unicode cleanup; model-request hint zero-hook fast path and HMR-safe fallbacks.
- **Verification.** DSH 0.3.0-rc.3 / 0.4.0-rc.1: **1664/1664 PASS** both hosts; mock E2E 3/3 (4 flows); host matrix 90/90+1/1; main official parity (gpt-5.5) PASS; MCP parity (`mcp-baseline`, `classic-mcp-redaction`) PASS.

## What's new · v0.2.18

Fourth round: 40 parallel expert audits, adversarial verification and fixes (0.2.17 regressions, live bridge hot-reload recovery and performance):

- **Hot-reload fix and live bridge recovery.** Removed the provider chain's static import of the new `mcp-tools.js` export `parseMcpLoaderName` (local fallback instead), fixing 0.2.17 hot-reload failure when the host process has an older cached module (`codex-replica-bridge` inactive, bridge 404, provider missing); 0.2.18 hot-reloads cleanly without restarting dsh-web.
- **Security and isolation.** `exec_command` under workspace-write scans protected-metadata/gitdir hardlink aliases and adds read-only binds for aliases in bwrap (Landlock fallback, fail-closed, normal/pnpm hardlinks stay writable); `apply_patch` validates the physical parent, keeps protected-metadata protection and safe writes on approval retry, falls back from non-traversable macOS `/dev/fd`, and skips whole-workspace protection for a `.git` `gitdir: .` pointer; default `web_fetch` private/loopback policy covers trailing dots, IPv4-translated/NAT64/6to4; centralized handler-level guards enforce review/subagent/role restrictions (direct `create_goal`/`update_goal`/`spawn_agent`/`web_search` calls rejected; `request_user_input` keeps the official error) and `tool_search` no longer returns blocked tools.
- **Streaming and response contract.** Fixed 0.2.17 regressions: completed items losing reasoning `encrypted_content`/tool metadata, added/done identity mismatches duplicating blocks, direct `output_index` overriding known item identity, reused `output_index` mixing blocks, message/web_search completed misalignment; refusal content/deltas preserved; empty/non-string deltas, numeric id/name and null arguments normalized; SSE long lines scanned incrementally (no quadratic rescans) and per-event limits measured per event rather than whole buffer/chunk.
- **Web tools and bridge settings.** HTML tokenizer fixes for non-void `/>`, raw/RCDATA/iframe/template/select/table hidden bypasses, duplicate attributes, entity decoding, `<!-->` comments, surrogate slicing, linear entity scan, search truncation preserving Sources/citation, abort races and readiness provider selection/retry; bridge settings fix cross-binding secret restore after delete+rename, sensitive query/fragment redaction in env/extension URL strings, sensitive-key and legacy cleanup, provider-conflict exemption narrowing, legacy `models:[]` recovery, 413 keep-alive, source-profile providers/header consistency.
- **Skills/MCP/state/hooks/model catalog.** Deterministic skill handles avoid entity-name and qualified-locator collisions, role skill restrictions apply to `skills__list`/`skills__read`, bidi/control chars escaped; MCP scoped instructions strict fallback (legacy seed vs assembly), Code Mode/tool_search scoped injection, `agent/disposed` cleanup, plugin-guidance closing-tag escaping; per-session state cleanup on `agent/disposed`, LRU goal cleared sets, sidecar TTL/caps/atomic writes/temp cleanup, token-budget 4096 two-generation retention, fork memory caps; zero-hook event short-circuits (PostToolUse/Stop/compaction/SessionEnd/SubagentStart), plugin hash/stat caching, incremental preset cache, spill/sidecar cleanup and `/tmp/hook_outputs` TTL/quota sweep; model catalog verbosity/custom compaction/token_budget/listing-helper wiring and visibility-derived picker; compaction carryover residuals remain (see PARITY).
- **Verification.** DSH 0.3.0-rc.3 / 0.4.0-rc.1: **1561/1561 PASS** both hosts; mock E2E 3/3 (4 flows); host matrix 90/90+1/1; main official parity (gpt-5.5) PASS; MCP parity (`mcp-baseline`, `classic-mcp-redaction`) PASS.

## What's new · v0.2.17

Third round: 30 parallel expert audits, adversarial verification, and fixes:

- **Streaming and response-contract regressions.** Fixed 0.2.16 multi-item handling without `output_index` reusing a closed block, completed items duplicating blocks/tool calls by array position, empty-string completed fields overwriting streamed deltas, string reasoning missing from replayState, call_id-only tools missing from replayState, and string `output_index`; `response.failed` now only writes integer 100–599 into `failure.status` so real DSH `LlmError` does not reject string `"failed"`; duplicate persisted system prompts and old model-switch notices are filtered.
- **apply_patch security and portability.** Confined writes/deletes use a validated parent directory fd (Linux `/proc/self/fd`, macOS `/dev/fd`) plus atomic temp-file rename to block parent-symlink races; protected-metadata hardlink scans fail closed, resolve `.git` gitdir pointers, and approval retry no longer bypasses protection; fixed POSIX backslash filename escape, Move-to-self-alias deletion, UTF-8 BOM loss and long temp-name failures.
- **Skills and MCP.** Mixed host/service same-name skills resolve service entries per list semantics and hidden hosts no longer shadow them; skill catalog names/paths use reversible escaping with read-side decoding; pathless catalogs respect boundary filtering; skills TOML parsers reject prototype-polluting keys; MCP on-demand catalogs are delivered in plugin guidance, RLite/Code Mode exposes loaders, successful loader calls activate deferred MCP tools, and scoped MCP instructions reach Code Mode/tool_search; system-skills and skills mirror use locks/atomic publish; stock provider replaces stale catalogs in place and forwards subagent role skill restrictions/cwd service.
- **Hooks, state, subscription, bridge, web tools, model catalog.** Hook preset detection prefers `agent-preset/selected` events and covers SessionEnd/SubagentStart/ModelRequest, while hook-state TOML rejects unsafe keys; subagent-proxy/timezone/subagent-paths locks use owner tokens, fail-closed waits and merge-on-reload, native timezone cache is bound to account/proxy, fork-history gains TTL/negative cache; subscription auth fixes IP certificate identity, body/refresh timeouts, chunked large chunks, imagegen request-id redaction, injected fetchImpl proxy dependency and per-credential refresh locking; bridge settings fix URL/query credential redaction, `*_KEY`/plural token filtering, legacy cleanup, 4 MiB limit, revision conflict handling, empty-models validation and type checks; web tools gain readiness gating, linear HTML tokenizer, strict 200k caps, query validation/sibling abort and default private/loopback URL rejection; custom model catalogs support preset/binding `codexProfile` precedence, verbosity fields, default `web_search_tool_type:'text'`, null catalog/template, content-fingerprint cache; docs/package accuracy updated (README/PARITY/SUBSCRIPTION/NOTES/MONITORING, private docs/captures removed from publish).
- **Verification.** DSH 0.3.0-rc.3 / 0.4.0-rc.1 unit tests: **1478/1478 PASS** both hosts; mock E2E 3/3 (4 flows); host matrix 90/90+1/1; main official parity (gpt-5.5) PASS; MCP parity (`mcp-baseline`, `classic-mcp-redaction`) PASS.

## What's new · v0.2.16

Second residual audit, adversarial verification, and fix round:

- **Responses streaming fixes.** `response.completed.output` is now aligned with streamed blocks by item id/call_id/output_index, finalizing unclosed or never-streamed text/reasoning/tool items; missing `output_index` deltas reuse the active item block; string `content`/`summary` no longer throws; done-only items are handled; delta-only tool calls finish with `tool-calls`; dotted `image_gen.imagegen` normalizes; string `response.failed.status` is preserved; `tools:[null]` no longer crashes request construction.
- **apply_patch hardening.** Each operation re-runs the path policy immediately before its filesystem effect and writes with `O_NOFOLLOW`; workspace-write rejects hard links aliasing protected metadata inodes (e.g. `.git/config`). The recorded TOCTOU and hard-link reproductions are now blocked.
- **Stock provider compatibility.** Skills instructions use the active working directory instead of the initial `header.cwd`; `requirementsLayers`/`requirementsPath` from layer config are passed through; `includeDshSkills:false` excludes only DSH entries while retaining actual `$CODEX_HOME`/project host skills like the bridge route.
- **TOML and hooks security.** Both TOML parsers reject `__proto__`/`constructor`/`prototype` keys, closing config-load prototype pollution; hook child environments scrub all 9 official non-inheritable launch variables in both official and scrubbed modes; hooks now run only in Codex-preset sessions, not standard-preset sessions.
- **MCP, performance and platform.** The filtered tool root admits `mcp__<server>__load_tools` on-demand loaders (still disabled with `mcpTools:'off'`); shadow transcript materialization is skipped for UserPromptSubmit/PreToolUse when no hooks are configured (PostToolUse/Stop keep the shadow semantics asserted by tests); Windows drive-root canonicalization and case-insensitive containment are fixed; legacy single-provider cleanup covers `client_secret`/`access_token`/`refresh_token`/`sourceHeaders`.
- **Verification.** DSH 0.3.0-rc.3 and 0.4.0-rc.1 unit tests: **1380/1380 PASS** both hosts; mock E2E 3/3 (4 flows); host matrix 90/90+1/1; main official parity (gpt-5.5) PASS; MCP parity (`mcp-baseline`, `classic-mcp-redaction`) PASS.

## What's new · v0.2.15

A 0.2.15 fix release based on 50 parallel expert audits and adversarial verification:

- **Plugin guidance on every model route.** Preserves `superpowers:bootstrap`, `websearch:research`, and `timeline:planning` when Responses Lite, custom `instructions_template`, or token-window base prompts replace the assembled prompt; avoids duplicate appends with `complete:false`; trims superpowers/websearch guidance for subagents; restores required Timeline and codex-subscription runtime contexts in bridge requests.
- **MCP and context isolation.** MCP server instructions are now keyed per session so concurrent sessions cannot overwrite or clear each other; on-demand `mcp:<server>:tools` catalogs are ignored; closing tags are escaped in MCP instructions, namespace summaries, and skill paths; forwarding now delivers `<mcp_server_instructions>`.
- **Forwarding fixes.** Skills/permissions/tools context is appended to the leading system message instead of a DSH-stripped `developer` message; review/subagent blocked tools are filtered together with `toolHistory`; auxiliary requests hide internal DSH contexts; forwarding no longer advertises deferred namespaces it cannot provide.
- **Web tool hardening.** `web_fetch`/`web_search` enforce a 30s timeout, 200k output cap, untrusted-content notice, HTML-to-text cleanup for fetch, credential-URL rejection, concurrent search queries, 10-source/800-char caps, `llmProvider` routing, and `publishedAt` output.
- **Tool surface and mirror fixes.** `codex_image_generate` dedupe now checks actual image-tool admission (non-subscription routes keep an image tool); binding `extraTools` are provider-scoped and stale disposers cannot remove newer registrations; skill mirrors refuse symlinked roots, isolate entries by kind plus content/real-directory hash, resolve relative/real paths, and clean temp files; skill catalog paths are tag-escaped.
- **State and compatibility fixes.** Cold compaction carryover only covers events shadowed by the latest checkpoint; native timezone resolution adds session/negative caches invalidated when the proxy changes; custom model catalogs support profile configs, explicit env no longer leaks host `CODEX_HOME`, empty `instructions_template` is honored, and custom catalog skills-guidance defaults match official behavior; RLite nested tools respect subagent restrictions and `shell_tool:false`; bridge settings redact nested env API-key suffixes.
- **Test and release baseline.** MCP parity profiles now disable `webFetch`; explicit `pack-npm` staging directories are cleaned first; explicit `CODEX_TEST_TMPDIR` is no longer rejected by the `.git`-ancestor heuristic; 0.2.15 regression tests added; docs corrected where they contradicted 0.2.14 behavior.
- **Verification.** 0.3.0-rc.3 / 0.4.0-rc.1 unit tests: **1371/1371 PASS** both hosts; mock E2E 3/3 (4 flows); host matrix 90/90+1/1; main official parity PASS; MCP parity (`classic-mcp-redaction`, `mcp-baseline`) PASS.

## What's new · v0.2.14

Plugin prompt guidance and websearch toolchain alignment:

- **Plugin system sections restored.** The `complete: true` Codex persona no longer silently drops key plugin guidance: during `system-prompt/assemble`, `superpowers:bootstrap`, `websearch:research`, and `timeline:planning` are captured, adapted to the Codex tool vocabulary, and appended to `codex_instructions`. Superpowers' DSH tool mapping is replaced with `exec_command`/`apply_patch`/`spawn_agent`/`wait_agent`/`send_input`/`close_agent`/`resume_agent`/`web_search`/`web_fetch`/`timeline_*` and points at the bundled `references/codex-tools.md`; Websearch guidance now loads `websearch-deep-research` from the skills list; Timeline planning guidance is visible again.
- **`web_fetch` available by default.** When the DSH web service has a registered fetch provider, the Codex preset now exposes a `web_fetch` tool backed by `web.fetch` without manual `extraTools` configuration. New preset option `webFetch: true` (set `false` to hide; explicit `extraTools: ["web_fetch"]` still forces it). The description labels fetched content as untrusted data.
- **`web_search` multi-query compatibility.** The compat tool accepts both legacy `query` and `queries: string[]` (1–10 queries merged in order with de-duplicated sources), matching the `websearch-deep-research` skill and research guidance.
- **Test surface updates.** The mock E2E expected tool list now includes `web_fetch`; the RLite `functions.exec` nested description allows and verifies the `web_fetch` section. The official parity profile explicitly sets `webFetch: false` to compare the core official Codex surface.
- **Verification.** **1366/1366** unit tests on both 0.3.0-rc.3 and 0.4.0-rc.1, mock E2E 3/3, host matrix 90/90+1/1, and the official parity scenario PASS.

## What's new · v0.2.13

Compatibility and regression fixes:

- **Skills injection edge cases.** Stock-provider Codex sessions now publish `<skills_instructions>` even when the DSH skill snapshot is empty and only `$CODEX_HOME/skills` host skills exist; host skill additions refresh the catalog. `<mcp_server_instructions>` survives `includeDshSkills:false` and a missing `skills` service. Switching from the bridge provider to a stock provider upgrades the old `<codex_skills_catalog>` to full instructions instead of leaving the old format.
- **Route-aware skill tool names.** Stock providers, forwarding bridges, and non-namespaced Responses routes now reference the actual flat tools `skills__read` / `skills__list`; namespaced routes keep `skills.read` / `skills.list`.
- **Mirror isolation and cleanup.** File-backed mirrored skills are keyed by a hash of their real source directory, preventing same-named skills from different projects from overwriting each other in a shared `CODEX_HOME`; cleanup removes symlinks whose targets lost `SKILL.md`.
- **MCP instruction state.** Each system-prompt assembly atomically replaces captured MCP server instructions, so removed or retired servers no longer leak into later stock sessions or bridge namespace descriptions.
- **Plugin tools and binding config.** Plugin tool admission is now an exact allowlist (no prefix bypass) and no longer admits the native worktree tools by default; overlapping `codex_image_generate` is hidden while Replica's official `image_gen__imagegen` is available; binding-level `extraTools` (e.g. `web_fetch`) now work and merge with preset `extraTools`.
- **Third-party model compatibility.** `officialModelProfiles: false` now preserves `apply_patch` and `tool_search` for unknown model slugs rather than stripping them via the synthetic profile.
- **Verification.** **1361/1361** unit tests on both 0.3.0-rc.3 and 0.4.0-rc.1, mock E2E 3/3, host matrix 90/90+1/1, and the official parity scenario PASS.

## What's new · v0.2.12

DSH Skills/MCP/plugin accessibility and Codex environment alignment in the Codex preset:

- **Skills for every Codex-preset provider.** Removes the bridge-provider gate that stripped `<codex_skills_catalog>` for native/stock providers (`openai-codex`, `zhengnb`, `tokenrouter`, etc.). Every Codex-preset session now receives full Codex-style `<skills_instructions>` (with `## Skills` / `### Available skills` and trigger rules), re-injected after compaction/reset/provider switch; bridge providers continue to merge it into developer instructions. Preset detection now prefers `agent-preset/selected` events over the initial header.
- **Skill paths and mirror.** Stale host-install paths (e.g. `/opt/dsh-0300rc/node_modules/...`) are remapped to the current host installation. Shared-`CODEX_HOME` `.dsh-skills` no longer deletes other sessions' mirrored skills when a snapshot is empty or differs; only dangling links or broken directories are pruned. Mirror failures fall back to package skills instead of exposing dead host paths.
- **MCP instructions and model environment.** Non-bridge Codex-preset providers receive captured MCP server instructions via the skills context (`<mcp_server_instructions>`), while bridge routes keep namespace descriptions; direct-namespace MCP descriptions now include `mcpServerInstructions`; retired MCP servers clear stale instruction state.
- **DSH plugin tools.** The Codex tool root now admits configured DSH plugin model tools (`timeline_*`, `sidebar_open`, `codex_subscription_preferences`, `codex_image_generate`, `codex_sketch`, `chatgpt_connector*`, `message_ops`, `enter_worktree`/`exit_worktree`), fixing Timeline prompts that referenced filtered tools; DSH-native orchestration tools (`subagent`, `plugin_manager`, `team_task_list`, `bash`, etc.) stay isolated. Adds a `web_fetch` compatibility tool backed by the host web seam; it is opt-in via binding `extraTools: ["web_fetch"]` to preserve the official Codex tool surface by default.
- **Verification.** **1353/1353** unit tests on both DSH 0.3.0-rc.3 and 0.4.0-rc.1, mock E2E 3/3, host matrix 90/90+1/1, and the official parity scenario PASS.

## What's new · v0.2.11

Fixes from the third deep subsystem audit:

- **MCP scope isolation.** Fixes permanent hijacking of host MCP transports: the server-request wrapper (ping / roots/list / elicitation / unsupported methods) is installed only for the duration of a scoped Codex Replica call and the original handler is restored afterwards (including on errors), so host-native MCP connections no longer get auto-answered after the first replica call. The legacy initialize handshake alignment remains global for shared host connections (documented architectural limit; see docs/MCP-PARITY.md).
- **Hook credential redaction.** `hook/invoked` handlerId (expanded plugin command), `hook/result` stderrSummary and systemMessage warning are now redacted with `redactSecrets` plus plugin secret env values before persisting to session logs.
- **Tool authorization and argument validation.** `close_agent` rejects `/root` and root-session targets (matching `interrupt_agent`) and clears every subagent-path alias including the reserved child id; failed `spawn_agent` activation rolls back reserved path/settings; `exec_command` strictly validates missing/wrong-typed `cmd`, workdir/shell/numeric/boolean/prefix_rule fields, and invalid `sandbox_permissions`; `request_user_input` validates non-empty question arrays, required fields, and option objects.
- **Image generation hardening.** Referenced images are size-checked via `stat` before reading; generated image directories are verified level-by-level as real directories (rejecting symlinked `generated_images` parents) so writes cannot escape through links.
- **Bounded runtime state.** Token Budget runtime session state map is now a 4096-entry LRU.
- **Verification.** **1345/1345** unit tests on both DSH 0.3.0-rc.3 and 0.4.0-rc.1, mock E2E 3/3, host matrix 90/90+1/1, and the official parity scenario PASS; 0.2.10 was additionally booted from the npm tarball on clean 0.3/0.4 profiles with the bridge route verified.

## What's new · v0.2.10

Second-pass regression and residual fixes:

- **Network and protocol edges.** Rejects invalid `Content-Length` values (non-numeric, negative, duplicate) instead of treating the response as close-delimited; `HEAD` responses expect no body; IP-literal targets (IPv4/IPv6) no longer send invalid TLS SNI; unknown encodings in stacked `Content-Encoding` pass through raw bytes; `URLSearchParams` bodies get the form `Content-Type`; CONNECT `head` bytes are preserved; status lines are restricted to HTTP/1.0/1.1.
- **SSE and diagnostics.** Fixes CR-only SSE events at chunk boundaries waiting for another byte and delaying terminal events into an idle timeout (while CRLF split across chunks still coalesces); adds a 32 MiB per-event cap; tightens the auth-scheme redaction regex so ordinary prose such as `Basic plan`, `Token bucket`, or `Digest algorithm` is not rewritten.
- **Settings, sources, UI.** Adds missing zh/en locale keys for the new field errors; flat source configs are honored only on the pi-ai provider row so unrelated rows cannot shadow sources; rows whose `disabled` getter throws are skipped; source metadata accepts only http(s) baseURL; forwarded sources no longer advertise headers/credentialMode that are not relayed; saving settings removes legacy top-level single-provider fields and stale inline secrets.
- **Concurrency, state, security.** Cross-process file lock plus reload/merge for `subagent-proxies.json` and `proxy-timezones.json`; timezone cache load cap and LRU refresh; bounded session/subagent maps; `children.json` applies only to newly created subagent sessions; legacy credential read errors propagate; account vault read failures fail closed in proxy planning; schemeless proxy URLs normalize like native; direct `runImageGeneration` 401 revocations are marked; allowlist rejections carry `UNKNOWN_MODEL` failure metadata; `captureFile` refuses symlinks and uses `O_NOFOLLOW`; `listModels` applies binding `reasoningEffort` like `resolveModel`; host attribution module-load errors propagate.
- **Verification.** **1339/1339** unit tests on both DSH 0.3.0-rc.3 and 0.4.0-rc.1, mock E2E 3/3, host matrix 90/90+1/1, and the official parity scenario PASS.

## What's new · v0.2.9

Fixes from multiple independent red-team cross-validation passes:

- **Network and proxy robustness.** Adds CONNECT/TLS handshake (15s) and response-header (60s) timeouts so a stalled proxy fails over instead of hanging; raises the response text limit to 64 MiB with proper stream cancellation/cleanup (fixing truncated >4 MiB images/JSON and socket leaks); fixes abort-listener leaks on TLS handshake failure; strictly validates `Content-Length` truncation, chunked framing, 1xx interim responses, and the 128 KiB header limit; supports stacked `Content-Encoding`, zero-length/204 bodies, IPv6 proxy hosts, ArrayBuffer/URLSearchParams bodies, and rejects duplicate case-variant request headers; SSE parsing accepts CR-only line endings and stops after the first terminal event in a chunk; fixes swallowed non-200 body timeouts and empty `Retry-After` treated as zero.
- **Secret redaction.** Centralizes `redactSecrets` for Authorization/Bearer/Basic, `x-api-key`, `api_key`, access/refresh tokens, cookies, URL userinfo, JWTs, and `sk-`/`ghp_`/`npm_` shapes across model/image/OAuth-refresh errors; binding scrubbing now covers deep nesting and common key variants plus URL userinfo; rejects baseURL/endpoint with control characters or embedded userinfo; reserves bridge-controlled source header names; disables API-key fetch redirects; rejects control characters in API keys.
- **Settings and configuration.** Removes API-key-only fields leaked into subscription bindings; forwarded bindings no longer require or use baseURL/apiKeyEnv/credentialMode and hide those fields; sources without an explicit `api` default to forwarding; source provider rows use last-declaration semantics and skip disabled rows; source metadata exposes only relayable non-sensitive header names; account status shares strict vault validation; UI fixes for keyless advanced state, collapsed field errors, new field error mapping, ghost model allowlist summary, stale endpoint/model overrides on source switch, and stale apiKeyEnv; subscription bindings default upstreamProvider to `openai-codex` and provider cycles are rejected.
- **Subscription and Codex alignment.** Fixes Cordis Proxy identity breaking `token_revoked` refresh and refresh locks; matches 3.6.5 revocation rules (`error.code ?? code`, no error.type-only, restrictions first); image generation marks 401 revocations; side/rewind/fork sessions are no longer classified as subagents; subagent state version/shape validation; timezone cache validation and pruning; refreshed JWT account metadata wins; vault label validation.
- **Official Codex 429 behavior.** Subscription `usage_limit_reached` / `usage_not_included` use official fixed copy and are non-retryable without Retry-After; other 429s keep official retry-limit wording/retry; third-party API-key routes retain upstream usage wording.
- **DSH attribution and 0.4.0-rc.1.** Attribution User-Agent resolves via realpath and `DSH_INSTALL_DIR`, including symlinked launches, and explicit `userAgent` no longer suppresses it; the official parity comparator excludes the DSH attribution suffix; `officialModelProfiles: false` also skips official default effort/clamp/RLite tool shape/verbosity and applies binding reasoningEffort; `reviewModel` respects the `models` allowlist.

## What's new · v0.2.8

- **DSH 0.4.0-rc.1 strict compatibility fixes.** Treats `translation` as an auxiliary request purpose (no Codex persona, tools, or context injection); bridge adapters listen to `llm/adapters-updated` and resynchronize `retryPolicy` after upstream registration or policy changes, fixing registration-order policy loss.
- **Third-party API bridge enhancements.** API-key Responses routes relay source provider `headers` and support `credentialMode` (`bearer` / `source-headers` / `none`, including keyless local gateways); explicit `endpoint` is honored without duplicating `/responses`; `officialModelProfiles: false` preserves upstream model capabilities; the `models` allowlist is enforced in `resolveModel` / `stream`; outbound requests append the DSH attribution User-Agent; Responses-family (`*-responses`) detection and headers-only flat provider rows are fixed; settings exposes a credential-mode selector and forces Responses transport for subscription auth.
- **Subscription bridge enhancements and hardening.** Primary/backup proxy failover on transport errors (never after an HTTP response or abort; subagent rotation and fail-closed behavior preserved); 401 `token_revoked` is recorded and forces refresh before the next request; 429 usage/quota errors keep upstream wording; `children.json = inherit` falls back to the parent's last-used account; nested inline secrets are recursively stripped and subscription + non-Responses transport is rejected.

## What's new · v0.2.7

- **Deeper `dsh-codex-subscription` 3.6.5 compatibility.** Honors conversation-pinned inference accounts and the subagent default account (`state/codex-subscription/inference-accounts/` and `children.json`); refreshing a fixed account updates only that account without changing the global active account. Vault validation now matches 3.6.5 (rejecting duplicate account ids and a dangling `legacyAccountId`).
- **Third-party API bridge enhancements.** Settings derive the transport from each source provider's `api` (openai-completions and other protocols forward through the upstream adapter; openai-responses keeps Responses shaping) with a manual selector in Advanced settings; flat `pi-ai` provider rows now derive source metadata; bridge adapters inherit the upstream provider `retryPolicy`.
- **Inline secret scrubbing.** Bridge bindings strip inline `apiKey` and other secret fields; settings reads and saves never echo plaintext keys.

## What's new · v0.2.6

- **New Codex-cloud icons and per-component icons.** The package icon now shows the chibi whale girl hugging the Codex gradient cloud `>_` badge on a pure white background. The `preset-codex` and `codex-replica-bridge` components gain their own icons plus localized titles and descriptions (new `./preset/icon` and `./provider/icon` exports), so every component row in Plugin Manager shows dedicated artwork.
- **Keeps 0.2.5 dual-host compatibility and simplified settings.** Works on DSH 0.3.0 and 0.4.0 (`^0.3.0-rc.3 || ^0.4.0-rc.1`), with the simplified settings page (pick a source provider, check models; everything else is derived under Advanced settings) and strict protocol/Hooks alignment.

## What's new · v0.2.5

- **Works on both DSH 0.3.0 and 0.4.0.** `engines.dsh` is now `^0.3.0-rc.3 || ^0.4.0-rc.1`. On DSH 0.4 this fixes manual `/compact` failing from `maxTokens: NaN` (missing `inputTokens`), checkpoint preamble text leaking into post-compaction context after auto/post-turn/mid-turn compaction, and cross-host skill root mixing on remote execution hosts.
- **Keeps the simplified settings from 0.2.4.** Choose a source provider and check models; route ID, display name, auth, base URL, credential reference, and protocol shaping are derived automatically under **Advanced settings**. Only ChatGPT Subscription defaults to all models connected; other sources start unselected and disabled, enabling on check and disabling on clear.
- **Keeps strict protocol and Hooks alignment.** Protocol UUIDv7, Hooks event order and stdin, shadow transcripts, Code Mode, and parallel-tool fixes remain; see [docs/PARITY.md](docs/PARITY.md) for known residuals and verification records.

**Offline verification:** 1241 offline tests pass in isolated environments. On both DSH **0.3.0-rc.3 and 0.4.0-rc.1**, 90/90 catalog and binding cases across 15 built-in models, the preset-switch regression (1/1), all three deterministic mock E2Es, and the compaction parity scenarios pass with mocked upstream responses. Differential runs against official Codex CLI v0.179.0 on a mock gateway align core model request bodies, Hooks stdin events (including subagent/compaction/token-budget), hook event ordering, and shadow transcript structure; known residuals (API-key fetch transport headers, non-time-ordered deterministic UUIDv7, hook session_id prefix, random nicknames, token estimates/provider naming, runtime dynamic values, plus occasional snapshot-timing races from async official rollout writes) and verification records are documented in [docs/PARITY.md](docs/PARITY.md). Live account testing is separate.

[Detailed verification](docs/PARITY.md) · [Subscription route](docs/SUBSCRIPTION.md)

## Special integration with dsh-codex-subscription

<p align="center">
  <img src="docs/brand/bridge-diagram.webp" alt="Codex Replica bridge architecture" width="85%">
</p>

> The division of labor in one sentence: **the subscription plugin (or an API-key gateway) owns accounts, quota, the model catalog, and proxies; Codex Replica is the protocol and context bridge in the middle**, shaping what the model sees in DSH to match official Codex tools, instructions, compaction, and hooks. Reuse existing capabilities instead of rebuilding login and proxy stacks.

This plugin integrates with `dsh-codex-subscription`. The account-proxy and inference-account formats were checked against **3.6.5** source and offline fixtures:

- **Accounts and login** — reuses the `codex-subscription/accounts` vault written by the subscription plugin into DSH credentials (active account, access / refresh token, and refreshed credentials). Sign-in, device-code login, account switching, and quota UI remain owned by `dsh-codex-subscription`.
- **Model catalog** — upstream supplies availability, names and host update policies. Known models use Codex capabilities and reasoning options, subject to explicit catalog overrides and supported binding defaults. Unknown models retain upstream reasoning options.
- **Dedicated account proxies** — `DSH_CODEX_SUBSCRIPTION_PROXY` takes precedence over account primary/backup entries in `account-proxies.json`, then the default proxy, then the legacy `codex-subscription.proxy` file. The bridge uses HTTP proxies, rotates subagents across candidates, fails over from primary to backup on transport errors, and caches timezones by selected proxy; a 401 `token_revoked` forces refresh before the next request. Invalid configuration or an unsupported selected scheme fails without direct fallback.
- **Request protocol layer** — model requests on the subscription route are shaped by this plugin's own Codex Responses transport instead of the subscription plugin's native chat path, so official Codex prompts, tools, compaction, and hooks apply to subscription quota too.
- **Image generation** — `image_gen__imagegen` uses the same subscription account and proxy for the Images API without requiring an API key.
- **Strict tool-surface isolation** — only accounts, quota, model catalog, and proxies are reused from the subscription plugin; the subscription plugin's request-side contexts and native tools outside the exact allowlist do not enter Codex Replica model requests. The tool root admits the subscription plugin's model-facing tools only through the exact `CONFIGURED_DSH_PLUGIN_TOOLS` allowlist in `src/tool-root.js` (`codex_subscription_preferences`, `codex_image_generate` only while the official `image_gen__imagegen` is not admitted, `codex_sketch`, and `chatgpt_connectors_search/describe/call`); voice (`codex_voice`), Skydive (`codex_skydive`), and DSH-native worktree tools stay hidden unless explicitly enabled via `extraTools`.

If a future `dsh-codex-subscription` upgrade changes its account-vault or proxy-file schema, this plugin may need a matching update; when account status or proxy reads fail, first confirm that the subscription plugin works on its own.

## Core features

| What you want to do | What the plugin provides |
| --- | --- |
| **Work like official Codex** | Choose the **Codex Replica** preset for official v0.179.0 model instructions, tool surface, permission wording, `AGENTS.md` handling, context diffs, and compaction; supports classic `gpt-5.5` and the official Responses Lite (`gpt-6.x` / `gpt-5.6`) models. |
| **Use ChatGPT subscription quota** | Reuses the installed `dsh-codex-subscription` account login / quota / model catalog / account proxies; requests are reshaped into Codex Responses requests by this plugin and selected through **Codex Replica (ChatGPT Subscription)**. |
| **Bring your own API key or gateway** | Add a binding in **Settings → Codex Replica**, choose the source provider, and check the models to expose. The route, auth, base URL, and credential reference are filled automatically (Advanced settings can override transport, credential mode (including using source-provider headers), base URL, credential reference, and shaping switches; `endpoint` and `officialModelProfiles` are config-file-only fields). |
| **Generate and edit images** | On subscription routes with image-capable models, the model can call official `image_gen__imagegen` for generation or reference-image edits; results are saved under `$CODEX_HOME/generated_images`. |
| **Use MCP, skills, and Code Mode** | DSH MCP tools appear as Codex namespaces / deferred tools; DSH skills enter the Codex skills catalog; Responses Lite models use Code Mode `exec` / `wait` cells. |
| **Run Codex hooks** | Loads hooks from `$CODEX_HOME/hooks.json` and trusted project `.codex/hooks.json`, covering tool calls, sessions, compaction, Stop, subagents, and model-request observer events. |
| **Review, planning, and multi-agent** | Supports `/codex-review`, optional `update_plan`, Goals, multi-agent V1/V2 tools, and `request_user_input`. |
| **Manage the bridge** | Edit and save bridge bindings in **Settings → Codex Replica**; subscription login and proxies remain in **Settings → Codex subscription**. |

Your account or gateway determines which models you can call. The Codex catalog defines reasoning options and capabilities for known models. [See all features →](#all-features)

| Compaction that keeps context | Codex tool surface & Code Mode |
| :---: | :---: |
| ![Compaction and context](docs/brand/feat-compaction.webp) | ![Tool search and Code Mode](docs/brand/feat-toolsearch.webp) |
| **Compaction**: Official prompts and triggers, rebuilding AGENTS, environment, and skills | **Tools & Code Mode**: BM25 `tool_search` for deferred tools and `exec` / `wait` for RLite |

| Codex Hooks lifecycle | Multi-agent and subagents |
| :---: | :---: |
| ![Codex Hooks bridge](docs/brand/feat-hooks.webp) | ![Multi-agent and subagents](docs/brand/feat-multiagent.webp) |
| **Hooks bridge**: `hooks.json` command and MCP hooks across tools, sessions, and compaction | **Multi-agent**: V1 / V2 tool surfaces and role instructions, with inherited context & proxies |

## Requirements

Use a compatible [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/releases) release. The supported range is declared in `engines.dsh` in [package.json](package.json) (currently `^0.3.0-rc.3 || ^0.4.0-rc.1 || ^0.4.1-alpha.2`, verified on `0.3.0-rc.3`, `0.4.0-rc.2`, and `0.4.1-alpha.2`); Node.js `>=22` is required (DSH 0.4.0 itself requires `^24.22.3 || >=26.13.1`).

- **ChatGPT subscription route**: also install `dsh-codex-subscription` and complete its sign-in (and dedicated proxy setup if required).
- **API-key route**: no subscription plugin needed; add an API-key binding directly in **Settings → Codex Replica**.
- **Official differential tests only:** point `CODEX_OFFICIAL_BIN` at a Codex 0.179.0 executable. The main matrix also accepts `CODEX_OFFICIAL_ARCHIVE`; the MCP matrix does not read that variable.

<details>
<summary>Recommended setup</summary>

- **Install the plugin, then restart DSH.** The package contains both a Host-side provider bridge and a browser settings page; after installing or updating, restart DSH once so the Host module cache and client page cannot get out of sync.
- **Subscription users**: install `dsh-codex-subscription` and Codex Replica in the same DSH profile, sign in first, then select the Codex Replica route/model.
- **Desktop, Web, and CLI** share the same DSH plugin system; when installing from a terminal, target the profile you actually use.

</details>

## Install

Release notes and source archives for every version are on [GitHub Releases](https://github.com/240xu/dsh-codex-replica/releases); tag and Codex-version rules are in [docs/RELEASES.md](docs/RELEASES.md).

### From the plugin page (recommended)

1. Open DSH **Plugins → Add plugin**.
2. Paste the versioned package name:

   ```text
   @240xu/dsh-codex-replica@0.2.22
   ```

3. Click **Install** and wait; restart DSH when prompted.
4. Open **Settings → Codex Replica** to inspect or configure the bridge; if using the subscription route, sign in under **Settings → Codex subscription**.

<details>
<summary>Why include the version?</summary>

If the plugin page or your mirror doesn't show the new release yet, pin the version and use the official npm registry from the terminal:

```sh
dsh plugin --profile web add @240xu/dsh-codex-replica@0.2.22 --registry=https://registry.npmjs.org
```

</details>

<details>
<summary>Terminal install (when you can run dsh)</summary>

```sh
dsh plugin --profile web add @240xu/dsh-codex-replica@0.2.22 --registry=https://registry.npmjs.org
```

Restart DSH after installation. For the subscription route, also install `dsh-codex-subscription`:

```sh
dsh plugin --profile web add dsh-codex-subscription@3.6.5 --registry=https://registry.npmjs.org
```

The plugin page and terminal both hand installation to DSH.

</details>

## Quick start

1. Install the plugin (and `dsh-codex-subscription` for the subscription route), then **restart DSH**.
2. Create or switch to a session using the **Codex Replica** preset (preset ID: `codex`).
3. Pick a model route:
   - **ChatGPT subscription**: sign in under **Settings → Codex subscription**, then choose the **Codex Replica (ChatGPT Subscription)** route in the model picker.
   - **API key / compatible gateway**: add a binding under **Settings → Codex Replica**. Choose a configured DSH source provider; the route ID, display name, auth mode, upstream base URL, and API-key reference are filled automatically. Check the models to expose (other source providers start with none selected and disabled), save, then select the new route in the model picker rather than the source provider. Open **Advanced settings** only if you need to override a derived value.
4. Pick a model:
   - `gpt-5.5` uses the classic Responses profile;
   - official `use_responses_lite` models (`gpt-6.x`, `gpt-5.6-*`, `gpt-daybreak-*`, `codex-auto-review`) automatically use the Responses Lite envelope and their own prompt/role assets;
   - unknown slugs use the official synthetic fallback instead of borrowing another model's prompt.

## Settings and UI

| Settings page | What it does here |
| --- | --- |
| **Settings → Codex Replica** | Manage provider bridge bindings: add/remove bindings, pick the source provider, and check the models to expose. ChatGPT Subscription defaults to all models selected and enabled; other sources start with no models selected and disabled. The route ID, display name, auth mode, base URL, API-key reference, and shaping switches for custom `apply_patch`, `tool_search`, `web_search`, deferred tools, tools context, and skills instructions are derived automatically and collapsed under **Advanced settings**. Saving reloads the bridge plugin. |
| **Settings → Codex subscription** | Subscription account sign-in/switching, quota and reset times, and per-account primary/backup proxies. Codex Replica only reuses the account vault, model catalog, and proxy selection; it does not duplicate this page. |

The subscription bridge requires a signed-in `dsh-codex-subscription` account and the **Codex Replica (ChatGPT Subscription)** route. Native tools from the subscription plugin enter the Codex tool surface only through the exact allowlist (`codex_subscription_preferences`, `codex_image_generate` while the official image tool is not admitted, `codex_sketch`, `chatgpt_connectors_search/describe/call`); voice, remote control / Skydive, and other tools outside the allowlist stay hidden. Codex Replica does not duplicate the subscription plugin's login, quota, or settings pages.

## All features

<details>
<summary><b>Models, preset, and reasoning efforts</b></summary>

- **Codex Replica preset** — pinned `gpt-5.5` model instructions, per-model GPT-6 instructions and role assets for all 14 official Responses Lite models, and the official synthetic fallback for unknown slugs.
- **Model slug matching** — supports prefix and namespace forms; the model profile determines the system prompt, tool surface, Responses Lite usage, multi-agent version, and reasoning-effort capabilities.
- **Official reasoning efforts** — exposes each model profile's full official effort set, including `ultra` and `persistent`.
  - `ultra` maps to the official wire effort (`xhigh` / `max`) and selects official proactive / multi-agent behavior where applicable.
  - `persistent` uses the time budget and `persistent_mode` instructions, renews its deadline after `refresh_interval_seconds`, and rebuilds the anchor from durable turn timestamps after a DSH cold resume.
- **Multi-agent V1 / V2** — exposes V1 `multi_agent_v1` or V2 `collaboration` according to the model profile, with official role, mode, and `multi_agent_usage_hint` instructions.
- **Review model override** — `reviewModel` / `review_model` overrides the model used for `/codex-review` turns.

</details>

<details>
<summary><b>Tools and Code Mode</b></summary>

- **Execution and file tools** — `exec_command`, `write_stdin`, custom Lark `apply_patch`, `view_image`.
- **Search and discovery** — `tool_search` (deferred namespace activation and official BM25 ranking), hosted `web_search`, `list_agent_models`.
- **Interaction and planning** — `request_user_input`, Goals (`get_goal` / `create_goal` / `update_goal`); `update_plan` requires `enableUpdatePlan: true` (disabled by default).
- **Multi-agent** — `spawn_agent`, `send_input`, `followup_task`, `wait_agent`, `close_agent`, `resume_agent`, `list_agents`, `interrupt_agent`, etc., according to the model version.
- **Image generation** — `image_gen__imagegen` (classic namespace and Code Mode `generatedImage()`): uses the active subscription account/proxy and saves to `$CODEX_HOME/generated_images`; exposed only on subscription routes with image-capable models. Disable with `imageGeneration: false` or `features.image_generation: false`; enable GIF options with `imageGenerationAnimation: true` or `features.image_generation_animation: true`.
- **Code Mode** — Responses Lite models run JavaScript in an isolated child process/VM via `exec` / `wait`, with yielded cells, async/collaboration helpers, timeout, cancellation, and termination. It is not a separate OS sandbox.
- **Approval boundaries** — elevated-terminal `write_stdin` input and `apply_patch` writes outside writable roots request approval through DSH's approval seam using the official PermissionRequest payload; protected metadata paths remain hard-denied.

</details>

<details>
<summary><b>Context, compaction, and review</b></summary>

- **Codex context** — Codex-style `AGENTS.md` discovery (project plus global `$CODEX_HOME/AGENTS.md` / `AGENTS.override.md`), official-field `<environment_context>` (cwd, shell, current date, timezone, permission profile), permission text rendered from the live DSH sandbox/approval policy, and skills catalog.
- **Context diffs** — automatically emits AGENTS.md, environment, model-switch, and mode-change diffs across turns, compaction, model switches, and cold resume.
- **Environment timezone** — with `environmentTimezone: auto`, the subscription bridge uses the selected proxy's exit timezone and API-key routes use host time. Changing the proxy URL triggers a lookup on the next turn. If it fails, the bridge uses cached data for that proxy only, or host time if there's no match. Lookups are cached for six hours, but a session can keep its timezone for the same URL. The model never receives the IP, country, or city returned by the lookup. Set an IANA name such as `Asia/Shanghai` to pin the timezone.
- **Compaction** — official compaction prompt and trigger policy (pre-turn / mid-turn / optional post-turn), model-switch triggers, budget handling, and `/compact`; post-compaction ordering preserves context, carryover user message, summary, and the new user message.
- **Review command** — `/codex-review` accepts `--uncommitted` (default), `--base <branch>`, `--commit <sha>` with optional `--title <title>`, or custom review instructions.
- **Persistence and cold resume** — after a DSH restart or session cold resume, the plugin rebuilds context baselines, compaction state, persistent turn anchors, and hook turn IDs from durable session events.

</details>

<details>
<summary><b>MCP, skills, and hooks</b></summary>

- **MCP** — DSH MCP tools appear as Codex namespace/deferred tools (nested in Code Mode `exec` on RLite), plus MCP resource tools (`list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`).
- **Skills** — reads the live DSH skill registry into the Codex skills instructions; supports project/global `$CODEX_HOME` discovery and optional host skills reads.
- **Codex hooks** — supports `$CODEX_HOME/hooks.json`, trusted project `.codex/hooks.json`, and profile/plugin hook configs across:
  - lifecycle: `SessionStart`, `SessionEnd`, `UserPromptSubmit`, `Stop`, `Interrupt`
  - tools: `PreToolUse`, `PermissionRequest`, `PostToolUse`
  - subagents: `SubagentStart`, `SubagentStop`
  - compaction: `PreCompact`, `PostCompact`
  - observers: `PreModelRequest`, `PostModelRequest`
- **Default-deny hook trust** — the bundled preset sets `hooksBypassTrust: false`, so untrusted hooks do not run; configure `hooksTrustProject`, `hookStates`, or `hooksBypassTrust` explicitly in the preset config.
- **Hook handler types** — supports `command` and `mcp_tool` handlers (matching official 0.179.0; prompt/agent handlers are skipped); auxiliary requests such as `/codex-review` skip model-request hooks.

</details>

<details>
<summary><b>Subscription and API-key bridge details</b></summary>

- **ChatGPT subscription** — reuses `dsh-codex-subscription`'s account vault, login/settings UI, model catalog, and account proxies. Switching the active account makes the next request immediately use the new account and proxy candidates. Model requests do not go through the subscription plugin's native chat path; this plugin reshapes and sends them.
- **Proxies** — subscription routes select proxies fail-closed from the account proxy store / environment; a corrupt or invalid account-proxy file raises an error instead of falling back; subagents rotate through the account's proxy candidates; request failures never silently fall back to direct networking or another paid route. Only on pre-response transport/CONNECT/TLS errors does the bridge fail over through the account's primary/backup proxy candidates in order (no cooldown, no automatic account switching).
- **API-key bindings** — send OpenAI-compatible Responses requests to the configured endpoint with Codex-shaped system/developer context, tools, reasoning, and metadata.
- **Subscription-native tools boundary** — connectors, sketch, subscription preferences, and image generation appear in the Codex Replica tool list only when the subscription plugin registers them under the exact `CONFIGURED_DSH_PLUGIN_TOOLS` allowlist; voice, phone remote control, Skydive, and other native tools outside the allowlist stay hidden. Unrelated subscription-plugin request-side content (such as persistent / ultra prompt contexts not listed as required runtime contexts) does not enter Codex Replica model requests. Use a regular DSH preset with `dsh-codex-subscription` when you need the full native extensions.

> **Why does the preset filter DSH content?** DSH agent presets are scoped plugin overlays on a shared host, not standalone apps started from an empty scope: core services, global plugins, the ToolRegistry, systemPrompt contexts, and runtime-context from profile root layers are inherited by presets. Without modifying DSH itself, Codex Replica enforces fail-closed whitelists at public extension points: `persona` supplies the complete Codex system prompt and suppresses optional DSH runtime context, the tool root exposes official Codex tools / MCP (including on-demand loader tools) / `web_fetch` (when a fetch provider exists) / configured plugin tools from the exact allowlist / explicit `extraTools`, and the pre-step plus Responses transport drop host or plugin-injected messages by source allowlist. DSH still owns sessions, permissions, approvals, MCP, attachments, and tool execution.

</details>

<details>
<summary><b>Common configuration options</b></summary>

On the Codex preset row (`codex-replica`):

| Option | Bundled preset | Purpose |
| --- | --- | --- |
| `enableUpdatePlan` | `false` | Expose `update_plan` and its instruction line |
| `enableExecTool` | `true` | Expose RLite / Code Mode `exec` / `wait` |
| `mcpTools` | `auto` | MCP tool visibility: `auto` / `off` / `direct` |
| `extraTools` | `[]` | Additional opted-in DSH plugin tool names |
| `webFetch` | `true` | Expose `web_fetch` when a DSH fetch provider is configured (`false` hides it; explicit `extraTools` still enables) |
| `includeDshSkills` | `true` | Include DSH skills in the Codex skills catalog |
| `environmentTimezone` | `auto` | `auto` (proxy-derived) or a static IANA zone |
| `reviewModel` | — | Model override for `/codex-review` turns |
| `hooks` / `hooksEnabled` | On | Set either to `false` to disable the preset's hook bridge |
| `hooksBypassTrust` / `hooksTrustProject` | Both `false` | Skip trust checks or load project hooks, respectively. Loading a hook does not authorize it to run. |
| `imageGeneration` | on | Set to `false` to hide `image_gen__imagegen` |
| `imageGenerationAnimation` | `false` | Enables GIF options in `image_gen__imagegen` |
| `tokenBudget` | off | Explicitly enables the experimental Token Budget flow (`new_context` / `get_context_remaining`, etc.) |

Bridge bindings and subscription fields are documented in [docs/SUBSCRIPTION.md](docs/SUBSCRIPTION.md).

</details>

<details>
<summary><b>Known boundaries</b></summary>

- The bundle reproduces official Codex's default model-visible behavior; a few DSH host boundaries remain, such as Code Mode not being a separate OS sandbox, the admitted on-demand MCP loader tool (server-side on-demand loading E2E is not fully verified), review using the same DSH session rather than a separate review session, browser-uploaded images lacking a sidecar original absolute path, and unsupported zsh/fish shell snapshots.
- Upstream default-disabled experimental features (`CurrentTimeReminder`, `RequestPermissionsTool`, `RolloutBudget`, `ContextManagement`, `AsyncCompaction`, `MemoryTool`, etc.) remain off by default; `TokenBudget` requires explicit config.
- See [docs/PARITY.md](docs/PARITY.md) and [docs/NOTES.md](docs/NOTES.md) for the complete residual list and verification methodology.

</details>

## FAQ

<details>
<summary>Do I need the Codex CLI?</summary>

No. Normal chat, tool calls, `/codex-review`, and subscription image generation all run through DSH and the Responses protocol. The official Codex 0.179.0 binary is only needed for the official differential parity tests (`npm run test:parity`).

</details>

<details>
<summary>How does this relate to dsh-codex-subscription?</summary>

They can be installed together and have different jobs:

- `dsh-codex-subscription` provides ChatGPT sign-in, the account vault, quota and model catalog, dedicated account proxies, and its own connectors/voice/sketch extensions;
- Codex Replica provides **Codex model behavior and the Responses provider bridge**. The subscription route reuses the former's account and model catalog, but requests are reshaped by Codex Replica and the tool surface follows official Codex strictly.

Subscription sign-in stays under **Settings → Codex subscription**; the Codex Replica settings page only manages provider bridge bindings.

</details>

<details>
<summary>After updating, the settings page returns HTTP 404 or the bridge says it is not running. What now?</summary>

DSH loads the provider bridge and the browser settings page separately. Check that the plugin is installed in the active profile, restart DSH, then refresh **Settings → Codex Replica**. If `codex-replica-bridge` still isn't running, check the plugin page for loading errors and verify your DSH version is compatible.

</details>

<details>
<summary>The settings page says the ChatGPT subscription account is not signed in.</summary>

If you only use an API key, you don't need to sign in. Under **Settings → Codex Replica**, clear **Enable binding** on the subscription route and save. The account status disappears when no subscription binding is enabled.

For subscriptions, check that the subscription plugin is running, then sign in or renew the session under **Settings → Codex subscription**. If the settings page returns 404, check that the bridge plugin loaded successfully.

</details>

<details>
<summary>Why is image generation missing, or why does it ask for a paid plan?</summary>

`image_gen__imagegen` is a session tool, not a model in the picker. Choose a subscription route and a model that supports image input. Check that neither `imageGeneration: false` nor `features.image_generation: false` disables it.

The plugin checks the account and plan when you use the tool. A free account may see it but cannot generate an image with it.

Generated images are saved under `$CODEX_HOME/generated_images/<session>/`; enabling `imageGenerationAnimation` adds GIF options.

</details>

<details>
<summary>Why does the Codex preset filter DSH host-injected content?</summary>

DSH agent presets are scoped overlays on a shared host, not clean-room sandboxes: global plugins, the tool registry, systemPrompt contexts, and runtime-context from the root layer are visible to a preset. Without modifying DSH, Codex Replica blocks non-official Codex content at those public boundaries with strict allowlists, while DSH keeps owning sessions, permissions, approvals, MCP, attachments, and tool execution.

</details>

<details>
<summary>Why are hooks not firing?</summary>

Check whether `hooks` or `hooksEnabled` is set to `false`. The bundled preset enforces trust checks. Declaring a hook in `$CODEX_HOME/hooks.json` does not authorize it. Review the command, then check that its `trustedHash` in `hookStates` matches the current contents. After editing the command, review it again before renewing trust. See [hook trust rules](docs/PARITY.md).

</details>

<details>
<summary>Which models can I use?</summary>

The bundled catalog covers `gpt-5.5` for classic Responses and 14 Responses Lite models. Your account or gateway must grant access to the model. Unmatched models use generic instructions and keep the upstream provider's reasoning options.

</details>

<details>
<summary>Why does a saved session report an unsupported reasoning effort after a catalog change?</summary>

In `modelCatalogJson`, omitting `supported_reasoning_levels` preserves a known model's built-in options. Setting it to `[]` explicitly removes all selectable efforts. If a saved session still requests `high`, DSH rejects the regular chat request before dispatch. Clear the saved selection or list the efforts the model actually supports. A binding's own catalog takes precedence over the preset catalog, and its default effort must be one of the available options.

</details>

<details>
<summary>Why do I see “No proxy available” after signing in?</summary>

Check `DSH_CODEX_SUBSCRIPTION_PROXY` first. To use account proxies, unset it instead of leaving it empty. Then check every entry in the account proxy file, including inactive accounts. The bridge needs an **HTTP proxy** (for example, `http://127.0.0.1:8080`) to reach HTTPS targets via CONNECT. If the proxy itself only accepts HTTPS, use an HTTP CONNECT proxy rather than just changing the URL prefix. [See proxy order and validation rules](docs/SUBSCRIPTION.md#proxy-resolution-and-fail-closed-rules)

`ChatGPT subscription account changed during request` means the bridge detected an account change after choosing a proxy. Check that the active account and proxy match, then retry the request.

</details>

<details>
<summary>Where are credentials and runtime state stored?</summary>

- No credentials are shipped in the package.
- DSH credentials live in `$DSH_HOME/.credentials.yaml`.
- The subscription account vault and account proxies are managed by `dsh-codex-subscription`.
- Proxy timezone and subagent assignment caches live under `$DSH_HOME/state/codex-replica/`. Compaction fingerprints are stored separately in `$DSH_HOME/state/codex-replica-compaction/fingerprints/`.
- Generated images live under `$CODEX_HOME/generated_images`.

</details>

<details>
<summary>How do I report a problem?</summary>

Open an issue at [GitHub Issues](https://github.com/240xu/dsh-codex-replica/issues) with:

- DSH version and plugin version (`@240xu/dsh-codex-replica`);
- route (subscription / API key) and model;
- reproduction steps;
- relevant logs or settings-page error text (redact credentials first).

</details>

## Update and uninstall

Use the DSH **Plugins** page to update or remove the plugin, then restart DSH as prompted. Uninstalling does not remove `dsh-codex-subscription` or other plugins.

<details>
<summary>Terminal commands</summary>

Install or update to a specific version:

```sh
dsh plugin --profile web add @240xu/dsh-codex-replica@0.2.22 --registry=https://registry.npmjs.org
```

Remove only this plugin:

```sh
dsh plugin --profile web remove @240xu/dsh-codex-replica
```

Restart DSH afterward so the Host bridge and client settings page load together.

</details>

<a id="agent-reference"></a>

## Agent and contributor reference

This repository implements the Codex model-visible contract, subscription / API-key provider bridge, and settings page. Day-to-day sessions, tool approvals, and workspace permissions remain owned by DSH; this plugin owns Codex request shaping, context, tools, compaction, hooks, and the bridge routes.

- Exact parity scope and residuals: [docs/PARITY.md](docs/PARITY.md)
- Subscription route and account proxy details: [docs/SUBSCRIPTION.md](docs/SUBSCRIPTION.md)
- Implementation notes and history: [docs/NOTES.md](docs/NOTES.md)
- Local development and packaging:

```bash
npm test                  # unit tests
npm run test:mock         # 3 deterministic mock-gateway E2E scripts (4 flows)
npm run test:parity       # Codex 0.179.0 main matrix (136 cases; MCP matrix separate)
npm run pack:npm -- /tmp/codex-replica-stage  # build the publishable @240xu package
npm run release:github -- 0.2.22 --move-alias  # release preview (dry-run by default; add --execute to apply; see docs/RELEASES.md)
```

- To rerun the 90 offline cases from a source checkout, substitute the absolute path to the `@deepseek-ai/dsh-llm` entry in your DSH installation. This loads the host runtime but uses mocked subscription responses.

```bash
env -i PATH="$PATH" HOME="$(mktemp -d)" node tests/verify-host-matrix.mjs /path/to/node_modules/@deepseek-ai/dsh-llm/lib/index.js
```

- The source checkout uses a private package name for local profile links. Run `pack:npm` with a fresh staging directory to generate the public `@240xu/dsh-codex-replica` package. Do not publish the source directory directly.
- `tests/`, `deploy/`, and `captures/` are source-repository files and are not included in the npm package; `npm test` in the published package fails explicitly with a source-repository-only message.

## Project and support

> **Mascot credit**: The whale-girl mascot shown in the README and icons is a community fan-art character (based on the "Mingyue" OC by 上善无形 and the maid whale-girl design by ZipZipPipe, CC BY-NC-SA), used here for non-commercial project illustration only. It is not an official DeepSeek mascot.

- **Focused on Codex replication and protocol bridging**: no accounts or credentials are bundled, and the plugin does not take over DSH's login, quota, or model-catalog pages; subscription features reuse `dsh-codex-subscription`.
- **Fail loudly**: subscription proxy/account failures follow the documented fail-closed chain without silently falling back to direct networking or another paid route; upstream API errors are returned as-is.
- **Official Codex comparisons**: assets are extracted from pinned official Codex inputs, backed by differential tests, unit tests, and 3 mock scripts (4 flows). The `test:parity*` scripts together contain 184 distinct commands.
- **Community project**: not affiliated with or endorsed by DeepSeek or OpenAI; ChatGPT backends, DSH, and official Codex behavior may change independently.

For bug reports and focused compatibility fixes, use [GitHub Issues](https://github.com/240xu/dsh-codex-replica/issues).

[MIT](LICENSE)

[![powered by dsh](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
