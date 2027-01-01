# 0.2.22 DSH Latest Adaptation & Residual Verification

Round 13 (2027-01-01) covered three tracks; every item has direct code-level or runtime evidence.

## 1. DSH latest compatibility

- Runtimes: DSH **0.4.0-rc.2** (`/var/tmp/dsh-0402`) and **0.4.1-alpha.2** (`/var/tmp/dsh-0410`, Cordis 4.3.1-alpha.3).
- Audited: release notes, all 35 `v0.4.1-alpha.1` upgrade guides + `v0.4.1-alpha.2/cordis-fiber-inject` + `v0.4.0-rc.2/new-text-file-permissions`, Cordis 4.3.0→4.3.1-alpha.3 diff, and plugin-facing host APIs (tools, web, MCP, session, attachments, skills, subagents, goals, compaction, webServer, preset registry).
- **B-DSH-ALPHA-1 (P0, fixed)** — main `apply()` returned `Promise<object>` (MCP bridge preload). Cordis 4.3.1+ validates ordinary function return values as effects → `TypeError('Invalid effect')`, main fiber FAILED, Codex preset mount rejected. Fixed with `void hostMcpBridgeReady` + preload rejection guard; regression test `tests/r13-dsh-0412-compat.test.js` loads the real plugin through Cordis 4.3.1 and asserts ACTIVE.
- **Confirmed compatible**: `engines.dsh` now declares `^0.3.0-rc.3 || ^0.4.0-rc.1 || ^0.4.1-alpha.2`; no two-argument `ctx.get`; no fiber.inject writes; no `await ctx.use/inject`, `FiberError`, `isBailed`, `isConstructor`, `ctx.reflect/registry`, `agentPresets.recompose`, `ctx.fs.writeText/writeBytes`, host shell provider imports, `deepseekAccount` removed methods, removed pi-ai model IDs, or workspace/session-client APIs used.
- **Documented low-risk/feature gaps**: `web_search` still sends legacy `llmProvider` (kept for 0.3 compatibility, ignored by 0.4.1-alpha.2) and does not expose alpha image-search parameters; CUA tools need an explicit `tool-cua` preset row on alpha; durable sidecar cleanup on permanent session deletion is not wired.

## 2. Release automation

- `scripts/release-github.mjs` (dry-run default, `--execute`, `--move-alias`, `--npm-sha1/--npm-tarball/--no-npm`, `--push-main`, idempotent re-runs, alias anchor safety); `scripts/release-notes.mjs` reusable with offline CLI and optional npm tarball/SHA1.
- `tests/r13-release.test.js` (real git + local bare origin + fake gh; includes preserving recorded npm SHA1 on `--no-npm` reruns and rejecting backwards alias moves; Round 13 had 17 tests, expanded in Round 14 for the README legacy → docs/NOTES.md `### v<version>` → git log extraction convention and offline release-notes CLI) plus real dry-run verification; documented in `docs/RELEASES.md`.

## 3. 0.2.21 residual fixes (confirmed by R12/R13 evidence)

- **B-MCP-3** (P3, fixed): `toolSearchOutputPayload` honors `knownMcpServers`/`knownServers`/`mcpServerInstructions`, parses `mcp__my__server__lookup`, excludes colliding definitions; shadow rollout passes real session/config MCP instructions and known servers instead of `{}`. Tests: `tests/r13-mcp-shadow.test.js` (5).
- **B-SKILLS-2** (P3 known residual, fixed): visible `codex-skills` catalog history tracked; bridge/stock refreshes replace in place and retire older duplicates with validated `codex-skills-retired` tombstones; exactly one visible catalog remains, user/assistant nodes preserved. Tests: `tests/r13-context-bskills2.test.js` (4).
- **B-CTX-2** (P3, fixed): token-budget reset marks a persistent-refresh step; next pre-step forces world-state refresh so `<persistent_mode>`/deadline budget return once without duplicating fresh `codex-context`. Tests: `tests/r13-context-bctx2.test.js` (3).
- **B-CTX-1** (P3 known-residual family, fixed for catalog-only paths): registration uses catalog-aware token-budget resolver and per-exec catalog options; explicit `tokenBudget:false` still wins. Tests: `tests/r13-context-bctx1.test.js` (3).
- **B-CTX-3** remains documented residual (partial system-prompt supersession lives in `responses-transport.js`).

## 4. Verification summary

- Unit tests: DSH 0.3.0-rc.3 **1855/1855**, 0.4.0-rc.2 **1855/1855**, 0.4.1-alpha.2 **1855/1855**.
- Host matrix: 90/90 + preset-switch 1/1 on all three hosts.
- Mock E2E: 3/3 scripts (4 flows); official parity gpt-5.5 PASS; MCP parity `mcp-baseline` / `classic-mcp-redaction` PASS.
- Isolated real DSH profile boot verified on both new hosts.
