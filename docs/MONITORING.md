# Live Codex environment monitoring

`scripts/codex-monitor.py` audits the actual DSH workflow against the pinned
Codex environment. It is read-only for DSH and never stores user or model
prompt text: reports contain hashes, lengths, tool names, counts, and
findings only.

By default it logs into the local DSH web gateway with the current local token
(discovered from the local `dsh-web` log/url or `DSH_WEB_TOKEN`), reads
`session/list` to select only current `codex`-preset sessions, and streams each
session log in one pass. A per-session mtime/size/analyzer-version cache avoids
re-reading unchanged sessions every cycle; pass `--no-api` to fall back to
log-scan selection.

## What it checks

- **Preset health**: optionally queries local DSH `agentPresets/list` and
  reports whether the `codex` preset is registered and not broken.
- **System prompt**: compares the session's `system/message` with
  `assets/gpt-5.5/instructions.md` for classic models, or the model's
  `assets/gpt-6/<model>/instructions.md` for official Responses Lite models
  (trailing newline normalized). A stored gpt-5.5 preset prompt is also accepted
  for RLite sessions because the transport rewrites it on the outbound request.
- **Context**: verifies the `codex-context` `<environment_context>` message is
  present.
- **Message sources**: rejects DSH host injections (`runtime-context`,
  repeat-tool reminders, timeline/subagent-identity context) leaking into user
  messages. `codex-skills` (the durable DSH skills catalog consumed by the
  transport) is an allowed source. When the selected provider is a
  `codex-replica` transport route, session-log host sources are a warn because
  `filterCodexMessages` removes them before dispatch; exact confirmation still
  needs a transport capture.
- **Codex tool catalog/layout (current script scope)**: checks the 16-tool
  classic catalog names, or the 25-tool catalog (classic + `exec`/RLite-only
  aliases) for official Responses Lite models. On `codex-replica` routes,
  dynamic tools registered by DSH integration (`mcp__*`, `list_mcp_resources`,
  `list_mcp_resource_templates`, `read_mcp_resource`, `skills__list`,
  `skills__read`) are reported separately as `tools.dynamicCatalog` instead of
  failing the catalog check; when the provider is not a `codex-replica` route,
  the monitor also checks the top-level golden 7-tool layout in order, deferred
  namespace tools not exposed upfront, `apply_patch` custom freeform grammar,
  native `tool_search`, and hosted `web_search`. Current 0.2.14+ defaults are
  not yet in the script's allowlists; see Known boundaries.
- **Provider route**: marks `openai-codex` (pi-ai serialization) as not using
  the bundle's exact Codex Responses transport; for `codex-replica` and
  `codex-replica-subscription` sessions it records that exact outgoing layout
  needs a transport capture audit.
- **Developer context**: checks for permissions/skills/tools developer blocks.
- **Reasoning replay**: reports prior assistant messages carrying
  `source.replayState`.
- **Model profile**: accepts `gpt-5.5` and every model in
  `assets/model-profiles.json`; official Responses Lite models are reported as
  info (not warning), while unknown models get a `model-profile` warning.

## Usage

Audit one session:

```bash
python3 scripts/codex-monitor.py --session <session-id-or-path> --json --strict
```

Audit recent Codex sessions and preset health once:

```bash
python3 scripts/codex-monitor.py --since-minutes 180 --check-presets
```

Useful flags: `--no-api` (log-scan fallback), `--limit N`, `--all`,
`--cache PATH`, `--api-url URL`, `--token TOKEN`.

Run a watcher and keep an atomic latest report plus JSONL history:

```bash
python3 scripts/codex-monitor.py --watch --interval 30 \
  --check-presets \
  --report "$DSH_HOME/state/codex-replica/monitor-report.json" \
  --log "$DSH_HOME/state/codex-replica/monitor-history.jsonl"
```

`--strict` exits 1 when a session has a fail finding, an audit error occurs, or
the `codex` preset is missing/broken. The read-only report keeps session IDs,
CWD, hashes, tool names, findings, and preset health; no prompt bodies.

## Installed timer

`deploy/codex-replica-monitor.service` and
`deploy/codex-replica-monitor.timer` (source-repository files; `deploy/` is not
included in the npm package) run the audit every 30 seconds as `dsh` when
installed into `/etc/systemd/system/`. The units hardcode the
`/home/dsh/dsh-codex-replica` checkout path; adjust `WorkingDirectory`,
`ExecStart`, and the environment to your checkout before installing:

```bash
sudo install -m 644 deploy/codex-replica-monitor.service /etc/systemd/system/
sudo install -m 644 deploy/codex-replica-monitor.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now codex-replica-monitor.timer
```

Inspect readiness and findings:

```bash
systemctl status codex-replica-monitor.timer
systemctl status codex-replica-monitor.service
journalctl -u codex-replica-monitor.service -n 20 --no-pager
cat ~/.dsh/state/codex-replica/monitor-report.json
```

## Known boundaries

- When the model provider is `openai-codex`, DSH's canonical session request is
  visible to the audit, but the exact pi-ai-serialized wire body is constructed
  inside the subscription provider; the audit therefore reports the observable
  provider/layout gaps rather than claiming byte-level request equality.
- When the provider is `codex-replica` or `codex-replica-subscription`, the
  session log carries the DSH canonical request; exact outgoing body conformance
  requires a transport capture (the audit marks this as `transport-capture`
  warning). The session header still shows the 16 classic or 25 total DSH
  tools plus any registered dynamic MCP/skills/opted-in tools; the RLite
  outbound body replaces them with `additional_tools` and Code Mode nested
  tools (MCP namespace declarations remain deferred and are not listed in
  `additional_tools`).
- The tool-catalog and system-prompt checks lag 0.2.14+ behavior. Since 0.2.14
  the default Codex preset exposes `web_fetch` when a DSH fetch provider exists
  (8 top-level tools instead of the golden 7) and admits configured plugin
  tools (`timeline_*`, `sidebar_open`, `codex_subscription_preferences`,
  `codex_image_generate`, `codex_sketch`, `chatgpt_connectors_*`,
  `message_ops`); `is_dynamic_codex_tool` does not yet classify them, so the
  monitor reports them as `tools-catalog` surprises. Since 0.2.14 the
  `system-prompt/assemble` hook may append plugin guidance
  (`superpowers:bootstrap`, `websearch:research`, `timeline:planning`) to the
  Codex instructions, which the exact-equality prompt check does not strip.
  Run the monitor against a profile with `webFetch:false` and no configured
  plugin tools, or treat those findings as known false positives until the
  script is updated.
- `tests/` and `deploy/` are source-repository files and are not published in
  the npm package; in the published package `npm test` fails with a
  source-repository-only message.
