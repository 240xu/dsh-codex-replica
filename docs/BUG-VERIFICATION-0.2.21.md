# 0.2.20 Bug-Hunting Verification Report (0.2.21)

Round 7 ran a bug-hunting swarm with three verification rounds per candidate bug:

- **R1 — Hunters (16 parallel agents)**: independently explore 16 areas of 0.2.20 (`HEAD 4e23858`), find candidates and provide a minimal reproduction/source proof.
- **R2 — Independent verifiers (14 agents)**: re-reproduce each candidate from the clean snapshot (`/tmp/crb-r12/repo-0220`, `git archive 4e23858`), not trusting the hunter; output CONFIRMED / PARTIAL / REFUTED / NOT-REPRODUCIBLE and corrected severity.
- **R3 — Adversarial cross-verifiers (12 groups)**: test alternative inputs/environments/code traces, attempt refutation/over-scope/duplicate/known-residual checks, and assign final severity.
- **Fix + post-fix verification**: root triages R2/R3 results, fixes confirmed actionable bugs with TDD regression tests, and re-runs both host suites (DSH 0.3.0-rc.3 and 0.4.0-rc.1).

Raw reports: `/tmp/crb-r12/reports/`, `/tmp/crb-r12/verify/`; candidate manifest: `/tmp/crb-r12/candidates.json`.
46 candidates were grouped into 37 canonical issues (9 duplicate IDs merged; e.g. HMR link group B-HMR-1/B-PACKAGING-1/B-BRIDGE-2a; MCP compat group B-MCP-2/B-HMR-2/B-PACKAGING-2/B-CROSSSEC-3/B-PROTO-1/B-PROTO-2; web B-WEB-1/B-CROSSSEC-1).

| Canonical bug | R1 | R2 independent | R3 adversarial | Final | Fix in 0.2.21 |
| --- | --- | --- | --- | --- | --- |
| B-STREAM-1 duplicate `output_item.done` emits duplicate blocks/tool calls | P2 | CONFIRMED P2 | CONFIRMED P2 | P2 | Fixed (idempotent closed-block done) |
| B-STREAM-2 `web_search_call` overwrites message text on reused index | P2 | CONFIRMED P2 | CONFIRMED P2 | P2 | Fixed (family provenance checks) |
| B-STREAM-3 completed pass clobbers output order of blockless images | P3 | CONFIRMED P3 | CONFIRMED P3 | P3 | Fixed (reuse recorded order) |
| B-PATCH-1 canonical bind roots vs lexical bwrap mounts (custom profiles) | P2 | CONFIRMED P2→P3 | CONFIRMED P3 | P3 | Fixed (emit lexical+canonical carveouts) |
| B-PATCH-2 nested `.git` scan budget fails open on large/deep trees | P3 | CONFIRMED P3 | CONFIRMED P3 | P3 | Fixed (directory-only budget + fail-closed truncation) |
| B-PATCH-3 nested repo under `/tmp` writable by apply_patch | P2 | CONFIRMED P2 | CONFIRMED P2 | P2 | Fixed (temp roots in nested metadata protection) |
| B-MCP-1 collision fail-closed bypassed by synthesized raw MCP names | P1 | CONFIRMED P2 | CONFIRMED P2 | P2 | Fixed (declared-first lookup, fail-closed ambiguity) |
| B-MCP-2/MCP HMR compat fallback diverges from real helpers | P2 | CONFIRMED P2 | CONFIRMED P2 | P2 | Fixed (mcp-compat fallback parity) |
| B-MCP-3 `tool-search-output` ignores known servers (`__` server) | P3 | CONFIRMED P3 | CONFIRMED P3 (known residual) | P3 | Not fixed (documented residual) |
| B-BRIDGE-1 409 rebase resurrects locally deleted bindings | P2 | CONFIRMED P2 | CONFIRMED P2 | P2 | Fixed (baseline row tracking/fail closed) |
| B-BRIDGE-2/HMR-1/PACKAGING-1 bridge-settings HMR link crash + fallback allowlist | P2 | CONFIRMED P2 | CONFIRMED P2 | P2 | Fixed (imports via bridge-compat; allowlist fallback) |
| B-BRIDGE-3 Cookie/Authorization/Digest redaction leaks | P2 | CONFIRMED P2 | CONFIRMED P2 | P2 | Fixed (whole-header/leading-delimiter masking) |
| B-WEB-1/CROSSSEC-1 self-closing `<svg/>`/`<math/>` hidden-script leak | P2 | CONFIRMED P2 | CONFIRMED P2 | P2 | Fixed (elementForeign self-closing) |
| B-WEB-2 table markers wipe pre-marker hidden formatting | P2 | CONFIRMED P2 | CONFIRMED P2 | P2 | Fixed (marker stack + reconstruction) |
| B-WEB-3 off-stack formatting end tag clears suppression in `<select>` | P3 | CONFIRMED P3 | CONFIRMED P3 | P3 | Fixed (HTML select guard) |
| B-SKILLS-1 role settings lost on same-process cold resume | P2 | CONFIRMED P2 | CONFIRMED P2 | P2 | Fixed (restore on `agent/created` resume/child) |
| B-SKILLS-2 stock catalog replacement leaves stale bridge catalogs | P2 | CONFIRMED P2 | DOWNGRADED known residual P3 | P3 | Not fixed (documented residual) |
| B-HOOKS-1 non-Codex custom catalog materializes shadow transcript | P2 | CONFIRMED P2 | CONFIRMED P2 | P2 | Fixed (Codex preset gate) |
| B-HOOKS-2 plugin hook version selection lexicographic (1.2.0 > 1.10.0) | P2 | CONFIRMED P2 | CONFIRMED P2 | P2 | Fixed (semver active version) |
| B-MODEL-1 model-switch compaction drops catalog options | P2 | CONFIRMED P2 | DOWNGRADED P3 (wire effort clamped by transport) | P3 | Fixed (pass catalogOptions) |
| B-MODEL-2 list_agent_models/shadow ignore effective V2/V3 version | P3 | CONFIRMED P3 | CONFIRMED P3 | P3 | Fixed |
| B-MODEL-3 file-backed catalog lookup falls back to bundled profiles | P2 | CONFIRMED P2 | CONFIRMED P2 | P2 | Fixed (replace-mode lookup) |
| B-STATE-1 stale FIFO/symlink-FIFO locks hang paths/proxy/timezone | P2 | CONFIRMED P2 | CONFIRMED P2 | P2 | Fixed (bounded non-blocking locks) |
| B-STATE-2 fork hydration flag blocks later retry | P3 | CONFIRMED P3 | CONFIRMED P3 | P3 | Fixed (retryable hydration) |
| B-STATE-3 active goal time frozen after edit/resume | P3 | CONFIRMED P3 | CONFIRMED P3 | P3 | Fixed (active interval end) |
| B-SUB-1 short `expires_in` clamped to 10 min, sends expired bearer | P2 | CONFIRMED P2 | DOWNGRADED P3 (conditional) | P3 | Fixed (real expiry + per-credential skew) |
| B-PACKAGING-3/PROTO-3 bridge compat runtime fallback denylist bypass | P3 | CONFIRMED P3 | CONFIRMED P3 | P3 | Fixed (allowlist fallback) |
| B-TOOLS-1 V1 subagent retains V2 collab handlers | P2 | CONFIRMED P2 | CONFIRMED P2 | P2 | Fixed (block RLITE_BLOCKED_TOOLS for V1) |
| B-ROLE-1 TOML multiline strings corrupt role instructions | P2 | CONFIRMED P2 | CONFIRMED P2 | P2 | Fixed (TOML multiline scanner) |
| B-ROLE-2 TOML `[[skills.config]]` dropped in role config | P3 | CONFIRMED P3 | CONFIRMED P3 | P3 | Fixed (array-of-tables parsing) |
| B-CTX-1 catalog token_budget tools not registered (catalog-only) | P2 | CONFIRMED P2 | DOWNGRADED P3 known-residual family | P3 | Not fixed (known `tools.js` catalog wiring residual) |
| B-CTX-2 token-budget reset drops `<persistent_mode>` | P2 | CONFIRMED P2→P3 | CONFIRMED P3 (new) | P3 | Not fixed (documented residual) |
| B-CTX-3 partial system-prompt updates leak stale section bodies | P2 | CONFIRMED P2→P3 | CONFIRMED P3 known residual | P3 | Not fixed (documented residual) |
| B-CROSSSEC-2 Windows `.. ` trailing-space traversal claim | P2 | CONFIRMED P2 | **REFUTED** (Win32 does not trim intermediate components) | none | Not a bug; optional P4 path hardening |
| B-IMG-1 mixed Codex/standard roster disables Codex image admission enrichment | P2 | CONFIRMED P2→P3 | CONFIRMED P3 (prior finding omitted from residual list) | P3 | Not fixed (added to residual list) |
| B-IMG-2 id-less imagegen duplicates/order inversion | P2 | CONFIRMED P2→P3 | CONFIRMED P3 known residual | P3 | Not fixed (documented residual) |
| B-IMG-3 added-only reasoning/imagegen untracked | P2 | CONFIRMED P2→P3 | CONFIRMED P3 known residual | P3 | Not fixed (documented residual) |

Summary: 46 candidates → 37 canonical issues; **28 fixed** in 0.2.21, **8 confirmed but retained** (documented residuals/known wiring gaps), **1 refuted** by R3. All 28 fixes have TDD regression tests; both DSH host suites pass **1821/1821**.
