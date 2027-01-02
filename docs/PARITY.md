# Codex Replica — Parity Report

## Baseline

- Upstream: `openai/codex` tag **`rust-v0.179.0`**, commit
  `def35dcf1e9d26e96d542cbe87d9db15d088cb6b`
- **Official Codex CLI 0.179.0 golden captures**: downloaded the
  `@openai/codex@0.179.0-linux-x64` binary and ran `codex exec` against
  `scripts/codex-recorder.js` (a local Responses recorder). The captures are
  archived under `docs/evidence/`; `docs/evidence/README.md` classifies each
  file as **official-cli** or **scripted-fixture** and records request counts
  and sha256 digests. The baseline request is
  `docs/evidence/codex-golden-requests.jsonl`. It revealed:
  - the actual `gpt-5.5` prompt is 21,299 chars (the catalog template with
    Codex's `without_update_plan_instructions` transformation applied); our
    asset is now byte-identical to this capture;
  - Codex sends **two developer messages**: base instructions, then a second
    developer message containing `<skills_instructions>`, `<permissions
    instructions>` and `<tools>Deferred tool namespaces...</tools>`;
  - the golden tool order is `exec_command`, `write_stdin`, custom
    `apply_patch`, `view_image`, `list_agent_models`, `tool_search`,
    `web_search`; `reasoning` is `{"effort":"medium"}` (no summary) and
    `text` is `{"verbosity":"low"}`; the official tool set also includes
    `tool_search` (client-executed) and a hosted `web_search` tool
    (`{"type":"web_search","external_web_access":true,"search_content_types":
    ["text","image"]}`);
  - a multi-agent capture (`docs/evidence/codex-golden-multiagent-requests.jsonl`)
    recorded the V1 `tool_search` → `spawn_agent` → `wait_agent` flow: the
    child thread carries `thread_source: "subagent"`, `subagent_kind:
    "thread_spawn"`, the parent `thread_id`/`turn_id` as
    `parent_thread_id`/`parent_turn_id`, `root_turn_id`, a fresh child
    `thread_id`/`window_id`, the parent `session_id` and `prompt_cache_key`,
    `x-codex-parent-thread-id`, `x-openai-subagent: "collab_spawn"` and
    `parent_turn_id`; the child tool list drops `list_agent_models` and the
    multi-agent tools (`agent_max_depth` default 1) and its deferred-tools
    context omits `multi_agent_v1`; the parent receives a user-role
    `<subagent_notification>` fragment with `{agent_path, status}` (e.g.
    `{"completed":"CHILD-OK"}`) rather than a FINAL_ANSWER assistant message;
  - the second developer message has **three** content blocks:
    `<skills_instructions>` (3,115 chars in the clean CODEX_HOME),
    `<permissions instructions>`, and `<tools>` with deferred namespaces
    (`goals`, `message_user`, `multi_agent_v1`);
  - `max_output_tokens` is absent by default; `client_metadata` is present
    only for the official client identity;
  - a tool-call replay capture (`docs/evidence/codex-golden-toolcall-requests.jsonl`,
    scripted-fixture class) recorded a `function_call` → `function_call_output`
    round trip: both items
    carry an `id`, the `function_call` has `status: "completed"`, and the
    output is plain text with the Codex `Chunk ID / Wall time / Process exited
    with code / Original token count / Output:` header (the DSH capture now
    also emits `id` on both items).
  Our Responses transport now mirrors the prompt text exactly (21,299 chars),
  the two developer messages with `<permissions instructions>` wrapper, user
  context, tool order, reasoning shape (without summary), `text.verbosity`,
  and omits `max_output_tokens` by default. `skillsInstructions: true` and
  `toolsContext: true` and `deferTools: true` are enabled in the bundle default,
  so the initial tool list matches the official golden's seven top-level
  entries (the DSH registry still holds the fixed Codex tools plus any
  registered DSH MCP, resource, skills or opted-in plugin tools; the clean
  baseline still emits the same seven top-level tools, while pathless DSH
  skills add a direct `skills` namespace). `hostedWebSearch: true` encodes
  Codex's hosted `web_search` tool (verified: WorkBuddy executes the search
  and returns the answer); `tool_search` is registered as a function for
  Chat Completions compat (WorkBuddy does not accept the native
  `type:"tool_search"` schema). `toolsContext: true` now appends Codex's
  `<tools>Deferred tool namespaces...</tools>` block to the permissions
  developer message; `skillsInstructions: true` generates the pinned
  `<skills_instructions>` block from `$CODEX_HOME/skills/.system` and merges
  DSH `ctx.skills` entries (project, user, bundled and runtime providers such
  as dsh-doc, office and superpowers) from a durable `codex-skills` catalog
  message. File-backed DSH skills get per-directory roots; pathless skills are
  rendered as `(package: <name>)` and enable the `skills` namespace
  (`list`/`read`) adapter over DSH providers. Skills whose
  `agents/openai.yaml` sets `policy.allow_implicit_invocation: false` are
  hidden from the prompt, matching Codex's `hidden_from_prompt` rule. When no
  DSH skills are present, the generated block is byte-identical to Codex's
  (3,109 chars; `docs/evidence/codex-golden-samehome-requests.jsonl`). DSH also
  replicates Codex 0.179.0's startup installer for the bundled
  `$CODEX_HOME/skills/.system` tree from `assets/codex-system-skills`:
  a matching trimmed `.codex-system-skills.marker` (`1c4a52356a7ca1c0`) skips
  installation, while a missing or stale marker removes and replaces `.system`
  (writing the marker last), preserving user skills outside `.system` and
  failing open without affecting requests. A structured diff script
  (`scripts/diff-requests.py`) compares a Codex CLI golden capture with a
  DSH capture using repo-relative defaults, `(type, name||type)` tool alignment,
  block-prefix matching, and `--json` / `--strict` modes. `client_metadata` is now emitted with the same keys as Codex
  (`originator: codex_exec`, installation/session/thread/turn/window ids and
  `x-codex-turn-metadata`); the installation id can be pinned with
  `installationId` or `CODEX_INSTALLATION_ID`. Default requests use Codex's
  native tool shapes: custom Lark `apply_patch`, namespace-grouped deferred
  tools, native `tool_search` with `tool_search_call`/`tool_search_output`
  history, hosted `web_search`, and `goal_objective` agent output. With
  `deferTools: true`, the initial tool list matches Codex's seven golden
  entries; activated deferred tools are exposed through `tool_search_output`
  history (not added back to the request-level tools list).
- Checkout: `/home/dsh/codex` (sparse partial clone with the model, prompt,
  core tool and context sources checked out)
- Target profile: **`gpt-5.5`** catalog entry from
  `codex-rs/models-manager/models.json`
- Historical test provider: **WorkBuddy `wbcn` / `deepseek-v4.1-flash`** (an
  explicitly configured API-key deployment; not shipped as a public default),
  reached through the `codex-replica` route. The route uses the **Codex-shaped
  Responses transport** (`src/responses-transport.js`) against the configured
  upstream's `/v1/responses` endpoint; the older Chat Completions forwarding
  transport remains available only as an explicit `transport: chat-completions`
  or `forward` (with an explicit `upstreamProvider`); omitting `transport`
  defaults to Responses, and unknown values are rejected.
- Test harness: `scripts/sdk-drive.js` on the `codesdk` SDK preset profile
  (`/home/dsh/.dsh/profiles/codesdk`). This profile runs the same DSH
  `agent-preset-registry` + `preset-codex` composition as the Web profile,
  without needing a browser login.

## Verified end-to-end (WorkBuddy wbcn / deepseek-v4.1-flash)

> These rows are historical WorkBuddy probe observations preserved from earlier captures; they were not all re-run in the latest offline audit. The repeatable checks in this workspace are `npm test`, `python3 scripts/diff-requests.py --strict`, and `python3 scripts/parity-check.py <session> --strict`; unverified rows remain historical evidence rather than fresh claims.

| Case | Result |
| --- | --- |
| Session creation under preset `codex` | `header.agentPreset = "codex"` |
| System prompt | Byte-identical to official Codex CLI golden base prompt (21,299 chars); permissions are rendered separately by the Responses transport from the live policy templates; `parity-check.py --strict` reports prompt exact = true |
| Codex context injection | First user message has `source.kind = "codex-context"`, contains `<environment_context>`; real user message follows |
| AGENTS.md | Tested in `/home/dsh/codex-agents-test`: model answered `CODEX-AGENTS` from injected `AGENTS.md`; override precedence is unit-tested |
| `exec_command` | Model called it; returned `Chunk ID / Wall time / Process exited with code 0 / Output: preset-exec-ok`, matching the Codex response-header shape |
| `write_stdin` | Unit-tested with a running `read` session; subsequent input returns `Process exited with code 0` and captured output |
| `apply_patch` | Model called it through the compat function schema; created `codex-preset-test.txt`; returned `Success. Updated the following files:\nA codex-preset-test.txt` |
| `request_user_input` | Model called it; SDK client answered the question through `user-question/ask`; answer returned as JSON |
| `view_image` | Model called it on a PNG; image reached the model and it described the image |
| Tools exposed | 16 classic DSH-registered tools (`apply_patch`, `close_agent`, `create_goal`, `exec_command`, `get_goal`, `list_agent_models`, `request_user_input`, `resume_agent`, `send_input`, `spawn_agent`, `tool_search`, `update_goal`, `view_image`, `wait_agent`, `web_search`, `write_stdin`); with `enableExecTool: true` the preset additionally registers the 9 RLite/Code Mode tools (`exec`, `wait`, `sleep`, `request_user_input_async`, `send_message_to_user_async`, `followup_task`, `interrupt_agent`, `list_agents`, `send_message`), and classic requests filter those 9 out. A preset-scoped filtered tool root also admits registered DSH MCP tools (`mcp__*`), MCP resource tools, `skills__list`/`skills__read`, configured `extraTools`, `web_fetch` when a fetch provider is configured, and model-facing tools contributed by user-configured DSH plugins (timeline, sidebar, codex subscription preferences/image/sketch/connectors, message ops); classic requests expose 8 top-level tools in the clean baseline with a fetch provider (plus `skills` only when pathless DSH skills exist), defer MCP tools through `tool_search`, and RLite nests MCP tools under Code Mode `exec` |
| Responses transport | Classic gpt-5.5 verified historically against WorkBuddy `/v1/responses` and offline against the official golden: two `developer` items (base prompt; skills/permissions/deferred-tools context), `user` context, seven top-level tools in Codex order, `tool_choice: auto`, `parallel_tool_calls: true`, `store: false`, `include: [reasoning.encrypted_content]`, `text.verbosity: low`, no `max_output_tokens`. Official Responses Lite models (`gpt-6.x`/`gpt-5.6`, per `assets/model-profiles.json`) use GPT-6 instructions, `additional_tools` built from available RLite tools, multi-agent role/mode blocks, no top-level tools, `parallel_tool_calls: false`, `reasoning: {effort, context: "all_turns"}`, and the RLite header (verified offline against the official gpt-6.3-astra golden and mock E2E) |
| Multi-agent (WorkBuddy) | `spawn_agent` → child reply `CHILD-OK`; `wait_agent` returns `{completed:"CHILD-OK"}`; follow-up `send_input` produces `SECOND-OK`; `close_agent` completes |
| Deferred tools (WorkBuddy, historical) | Historical probe (compat mode): initial request exposes 7 top-level tools; `tool_search` query activated `spawn_agent`/`wait_agent` in the next request; current Codex-native default exposes activated tools through `tool_search_output` history |
| DSH prompt/tool leaks (SDK profile) | None in the inspected requests: system prompt is the Codex prompt; tool whitelist hides DSH Host tools |

Evidence sessions live in `~/.dsh/sessions/--home-dsh-codex--/`; run
`python3 scripts/parity-check.py <session-id>` to reproduce the summary.

## Exact matches

- Base instructions text and SHA-256 now byte-identical to the official
  Codex CLI 0.179.0 golden capture (21,299 chars; `without_update_plan_instructions`
  removes the checklist-tool line because Codex 0.179 defaults
  `update_plan` off). Provenance is in `assets/gpt-5.5/provenance.json`.
- The DSH preset system prompt resolves model-specific base instructions through
  a `systemPrompt.variable` provider: classic models use the pinned GPT-5.5
  prompt while Responses Lite models (`gpt-6.x`/`gpt-5.6`) use the pinned
  per-model GPT-6 prompt, so native `openai-codex`/stock provider sessions and
  DSH `system/message` records match the selected model instead of staying on
  GPT-5.5.
- Permissions wording for the active DSH policy (`danger-full-access` +
  approval `never` by default), rendered by `src/policy.js` from Codex's
  `permissions/sandbox_mode/*` and `permissions/approval_policy/*` templates
  so non-default DSH sandbox/approval policies render their own Codex text.
- `environment_context` shape: `<cwd>`, `<shell>`, `<current_date>`,
  `<timezone>`, disabled/unrestricted filesystem block, and full-access
  permission profile. Subscription bindings resolve the timezone and matching
  date automatically from the active `dsh-codex-subscription` account's proxy:
  the proxy plan follows the plugin precedence (env override → account
  primary/backup → plugin default → legacy proxy file). Native `openai-codex`
  follows the account's candidate order (no subagent rotation); the bridge
  subscription transport keeps its per-session/subagent selected candidate.
  On a failed lookup, only a cached zone for that same normalized proxy URL is
  reused; otherwise resolution uses host local time. Cached zones from another
  proxy, session, sibling/parent agent, or provider are not reused, and warm and
  cold processes agree. API-key/stock providers stay on host local time;
  `environmentTimezone` (or `environment_timezone`) may force a static IANA
  zone or `auto`. The internal
  `proxy-timezones.json` cache also keeps exit IP/region/city/source metadata
  for provenance; only `timezone` and derived `current_date` enter model
  context, matching official Codex (no country/city/locale fields).
- AGENTS.md discovery order (project root → cwd, `AGENTS.override.md` preferred
  over `AGENTS.md`, 32 KiB budget, `--- project-doc ---` separator).
- Tool names, descriptions and parameter schemas for the implemented tools are
  transcribed from Codex v0.179.0 sources (`shell_spec.rs`, `plan_spec.rs`,
  `view_image_spec.rs`, `request_user_input_spec.rs`, `apply_patch_spec.rs`).
- `exec_command`/`write_stdin` result header formatting (including
  `Original token count`) and Codex's truncation behavior: a 10,000-token
  model cap, `Warning: truncated output (original token count: N)` +
  `Total output lines: N` header, UTF-8-safe head/tail with an
  `…N tokens truncated…` marker outside the retained budget (verified with
  `seq 1 100000` against WorkBuddy), and `apply_patch` success text.
- `codex-replica` route with `transport: responses` emits Codex-shaped
  Responses requests: two leading developer items (base prompt; skills,
  permissions and deferred-tools context), user context, function tools in
  Codex order, `tool_choice: "auto"`,
  `parallel_tool_calls: true`, `store: false`, `include:
  ["reasoning.encrypted_content"]`, reasoning, and `prompt_cache_key`.
  Captures are written to `captures/codesdk-requests.jsonl` in a source
  checkout (`captures/` is not included in the npm package).
  The Responses transport defaults to Codex's native shapes: custom Lark
  grammar `apply_patch` (`freeformApplyPatch: true`), Codex namespace grouping
  for `message_user`/`multi_agent_v1`/`goals` (`namespaces: true`), native
  client-executed `tool_search` (`toolSearch: true`), native
  `tool_search_call`/`tool_search_output` history (`toolSearchCall: true`,
  `toolSearchOutput: true`), Codex's orphan `goal_objective` agent output
  (`goalObjectiveContext: true`), hosted `web_search` (`hostedWebSearch: true`),
  deferred tools (`deferTools: true`), and skills/permissions/deferred-tools
  developer context (`skillsInstructions`, `toolsContext: true`). Each has a
  `false` opt-out for non-Codex-compatible backends; the Codex-native shape is
  the default.

### HTTP request headers

`src/codex-headers.js` builds the Codex 0.179.0 Responses header contract for
both the API-key and ChatGPT-subscription routes:

- static negotiation headers: `x-codex-beta-features: remote_compaction_v2`,
  `x-codex-exclude: tools,usage.attribution`,
  `x-codex-exclude-stream-fields: delta.sequence_number,reasoning.added.encrypted_content`;
- metadata correlation headers: `originator`, `session-id`, `thread-id`,
  `x-client-request-id` (the thread id), `x-codex-window-id`, and
  `x-codex-turn-metadata` are taken from the request body's `client_metadata`
  so their values and ID relationships match the official client. Review and
  sub-agent requests also carry `x-codex-parent-thread-id` and
  `x-openai-subagent` from the same metadata (verified against an official
  `codex exec review` capture);
- `x-openai-internal-codex-responses-lite: true` is emitted only for RLite
  turns (classic and auxiliary requests omit it), matching the official
  `use_responses_lite` condition;
- `x-codex-installation-id` is emitted only for trusted OpenAI HTTPS
  destinations (`api.openai.com`, `chatgpt.com`, staging/gov hosts), matching
  Codex's `add_responses_installation_id` trust check; local/custom gateways do
  not receive it;
- `User-Agent` follows Codex's shape
  `<originator>/0.179.0 (<os name> <os version>; <arch>) <TERM> (<originator>; 0.179.0)`
  (overridable with `config.userAgent`), and `Accept-Encoding` is `zstd,gzip`
  (`CODEX_ACCEPT_ENCODING`), matching the captured official requests.

Residual transport-layer differences are intentional and explicitly whitelisted
in `scripts/codex-official-parity.js`: the API-key route uses the DSH host's
global `fetch` (Node/undici), which injects `accept-language: *`,
`connection: keep-alive`, and `sec-fetch-mode: cors`; `host` differs by mock
port, and `content-length` is derived from the actual serialized body (checked
for consistency rather than compared across differing opaque ID lengths).
`user-agent` (except for the host-required `deepseek-harness/<ver>` attribution
suffix, which the parity comparator strips from the DSH side) and
`accept-encoding` are bundle-controlled and compared exactly. The subscription route uses the bundle's HTTP/1.1 `proxyFetch`
(`Connection: close`) and now sends the same functional headers and
`Accept-Encoding: zstd,gzip`.

### DSH MCP, skills and plugin-tool integration

The preset installs a dynamic filtered `ToolRegistry` root through DSH's
documented `ctx.tools.setRoot()` API instead of the static
`dsh-tool-registry-native` allow list. The root delegates to DSH's
scope-resolved registrations and admits the fixed Codex tool names plus
`mcp__*` (including on-demand `__load_tools` loader tools while `mcpTools` is
not `off`), the three MCP resource tools,
`skills__list`/`skills__read`, `web_fetch` when a DSH fetch provider exists,
configured plugin tools from the exact `CONFIGURED_DSH_PLUGIN_TOOLS`
allowlist, and `extraTools` configured opt-ins; all other DSH host/plugin
tools remain hidden. DSH `mcp__<server>__<member>` names
map to Codex `mcp__<server>` namespaces and back to flat DSH names for
execution:

- **Classic**: with `mcpTools: auto` and `deferTools`/`toolSearch` enabled,
  MCP tools are deferred out of top-level `tools`, listed in the `<tools>`
  deferred-namespace block, indexed with Codex-style search text by
  `tool_search`, exposed as namespace payloads in `tool_search_output`, and
  replayed as `function_call { namespace: "mcp__<server>", name: "<member>" }`.
  `mcpTools: direct` (or no tool search/deferral) emits top-level namespace
  specs; `mcpTools: off` hides MCP and resource tools. RLite keeps MCP tools
  out of `additional_tools`, adds only their namespace to `<tools>`, and makes
  them callable as nested Code Mode tools (`tools.mcp__server__member`,
  normalized to JS identifiers when hyphens are present). Collaboration tools
  are excluded from Code Mode nested tools, matching the golden role text.
- **MCP resources**: `list_mcp_resources`/`list_mcp_resource_templates`/
  `read_mcp_resource` remain ordinary function tools; on RLite they are
  appended to the `functions` namespace when available.
  Model-visible MCP content-block, pagination, multi-server aggregation, and
  `outputSchema`/`structuredContent` behavior is documented in
  [`MCP-PARITY.md`](MCP-PARITY.md), with differential scenarios runnable via
  `npm run test:parity:mcp`; the bundle's scoped host-MCP bridge bypasses the
  host result-validation/pagination limits for Codex calls, and that document
  records the implementation plus residual edge cases.
- **Skills**: the preset mounts `@deepseek-ai/dsh-skill-filesystem` (default
  roots plus the bundled dsh-agent-preset skills) and `src/context.js`
  snapshots `ctx.skills` on each pre-step. A durable `codex-skills` user-role
  catalog with a digest is published/updated only when the winning skill set
  changes, mirroring `dsh-tool-skill`'s compaction/resume history logic. The
  transport reads the latest catalog, skips the message itself, and merges the
  entries into the Codex `<skills_instructions>` block with file roots. When
  any model-invocable skill is pathless (opaque/URL/runtime provider), the
  preset registers `skills__list`/`skills__read` over `ctx.skills` (host
  authority, pagination, bounded resource reads, path traversal rejection) and
  exposes them as the `skills` namespace. File-backed skills are read via
  `exec_command` like Codex; pathless skills are loaded via `skills.read`.
- **Code Mode ALL_TOOLS**: `exec` exposes the official rust-v0.179.0 nested
  tool metadata. Legacy catalog entries are `{ name, description }` with the
  base description, optional namespace description, and the
  `exec tool declaration` TypeScript signature appended; built-in declarations
  are parsed from `assets/gpt-6.3-astra/additional_tools.json`, goals and
  message_user retain their official declarations, MCP tools include server
  instructions and normalized identifiers, and skills tools use the official
  `ext/skills` host-read schemas/descriptions (`skills__list` authority
  host/cloud/executor and `skills__read` `source` plus object responses; DSH's
  enforced output-schema subset uses `oneOf` nullables that render the exact
  official signatures). The Responses Lite `exec` description is dynamically
  augmented from the available tool metadata with official namespace sections
  (for example `## skills`), indirect namespace prefixes
  (`indirect_description_prefixes`/`indirectDescriptionPrefixes`, including
  `mcp_servers` and `builtin_tool_namespaces`), per-function
  `functions_namespace_functions_description_prefixes`, and custom namespace
  descriptions (`namespaceDescriptions`/`namespace_descriptions` or tool
  `namespaceDescription`; unknown namespaced tools default to `Tools in the
  <namespace> namespace.`). Unknown dynamic tools fall back to their own
  description/schema (`unknown` when absent). Official pathless host skills
  (`--enable pathless_host_skills`) and `host_skills_read` expose identical
  skills tool metadata; DSH mirrors them with the `pathlessHostSkills` /
  `hostSkillsRead` preset switches, including the pathless host catalog
  (`- name` entries with no skill roots) and the CodeModeOnly rule that skills
  are nested in `exec` rather than emitted as an RLite `additional_tools`
  namespace. When host-read mode is on, `skills__list`/`skills__read` fall back
  to the official host roots even when DSH `ctx.skills` does not contain them:
  project `.codex/skills` and `.agents/skills` (Repo), `CODEX_HOME/skills` and
  `HOME/.agents/skills` (User), `CODEX_HOME/skills/.system` (System, omitted
  when `skills.bundled.enabled=false`), and `/etc/codex/skills` (Admin), in
  official list order `(Repo, User, System, Admin; name; canonical path)` and
  prompt CoreCompatible order. Scanned roots and skill files must stay inside
  canonical security boundaries (canonical project/git root for project roots,
  discovered via the nearest valid `.git` marker or canonical cwd outside a
  repo; all cwd→root `.codex/skills` and root→cwd `.agents/skills` ancestor
  layers are served when cwd is a subdirectory; canonical CODEX_HOME for
  user/system roots, canonical current home for `HOME/.agents/skills`,
  canonical admin root); symlink directory escapes and symlink SKILL.md files
  are skipped and reads reject symlink components, traversal,
  absolute/Windows/URL-encoded (`%`) escapes. List entries match
  official host shape (`package` = name or qualified read locator,
  `main_resource` = `SKILL.md`, frontmatter description truncated to 1024
  chars); hidden skills (`policy.allow_implicit_invocation=false`) are unlisted
  but explicitly readable, disabled skills (`CODEX_HOME/config.toml`
  `[[skills.config]]` name/path rules, user layer only, later rules override
  earlier ones) are unlisted and unreadable, and non-Codex `policy.products`
  are filtered out. Duplicate visible host names (and reserved `skill://` /
  alias-like `r0/...` names) use official read locators
  `<name>@blake3(canonical_path)[:8]` (with `host:` prefix for reserved names)
  in prompt rows and list packages; bare duplicate reads return official
  `Ambiguous skill name. Retry skills.read with one of these package values:
  ...` and locator reads resolve the intended skill. Reads return official
  `resource`/`contents`/`skill_root`/`next_cursor` fields and official
  handle/relative/failed-read/unavailable/unavailable-source errors. List and
  read pagination use the official 20-entry / 512 KiB response budgets and
  byte-accurate UTF-8 slicing with Rust DefaultHasher (SipHash-1-3)
  fingerprint cursors: list `{fp16}:{offset}:{budget}` over the authority/
  plugin/canonical-entry hash, read `{fp16}:{byte_offset}` over the route and
  full contents, with official `cursor is stale` vs `cursor is invalid`
  errors; DSH `ctx.skills` service entries use the same official list/read
  fingerprint cursors and budgets in non-host-read and mixed host-read modes
  (file-backed entries hash their canonical `SKILL.md` package path, pathless
  entries use the listed name as a deterministic package identity), and list
  omission of oversized single entries emits the official `Some skills were
  omitted because their metadata is too large.` warning with official
  cursor/warning-budget fallback handling. Service entries are ordered by
  name then path (official environment catalog order); in mixed host-read mode
  they precede host fallback entries (official cloud/executor-then-host list
  ordering). Effective response budgets follow official `ToolCall::
  response_byte_budget`: Code Mode nested calls (DSH Code Mode dispatch or
  `exec.parent`) use the 512 KiB tool limit, while model-direct (classic)
  calls use `min(512 KiB, with_serialization_allowance(model truncation
  policy))` (20% allowance; tokens converted at 4 bytes/token, e.g.
  `gpt-6.3-astra`/`gpt-5.5` tokens=10000 -> 48,000 bytes; unknown models fall
  back to the official synthetic bytes=10000 -> 12,000 bytes); an explicit
  `exec.responseByteBudget` still caps the effective budget, and callers with
  no resolvable model keep the 512 KiB embedding fallback. Classic tool order
  places the `skills` namespace before `tool_search`/`web_search`. Persisted
  project trust records in `CODEX_HOME/config.toml` (`[projects."<path>"]
  trust_level = "trusted"|"untrusted"`, including `[projects]`/inline table
  forms) gate project config layers without needing DSH `hooksTrustProject`;
  lookup tries canonical/original cwd, project-root and validated git-main-root
  keys (symlink spellings canonicalize; linked worktrees validate
  `gitdir`/`commondir`/backlink metadata), explicit untrusted wins over the
  DSH trust flag, and `hooksTrustProject: true` remains compatible as a
  fallback trust grant. Trusted project layers merge `.codex/config.toml` from
  project root down to cwd for `skills.bundled.enabled`, `[plugins]` enablement
  including `[plugins._default].enabled`, and `[marketplaces.<name>]`
  (`source_type`/`source`/`ref`), honoring requirements marketplace policy
  (`[marketplaces] restrict_to_allowed_sources` and `allowed_sources` local,
  git URL/ref, or host_pattern rules from preset `requirementsLayers` or the
  default requirements path), reserved configured marketplace names, curated
  git source validation, strict plugin-key segment validation, and
  auth-aware remote marketplace eligibility (no `auth.json`/ChatGPT tokens acts
  as OpenAI API auth, excluding `openai-curated` and `openai-curated-remote`;
  ChatGPT `auth.json` tokens enable `openai-curated-remote` and exclude
  `openai-api-curated`). Untrusted project config is ignored; `skills.config`
  rules remain user-layer-only, matching official source. Enabled host plugins
  configured in `CODEX_HOME/config.toml` or a trusted project config
  (`[plugins."<plugin>@<marketplace>"] enabled = true`, or `_default`) are
  discovered from `CODEX_HOME/plugins/cache/<marketplace>/<plugin>/<active-version>/`
  inside canonical CODEX_HOME/plugin-root boundaries. Manifest lookup matches
  official priority: root `plugin.json` with an Agent Plugins `$schema` (parsed
  as Agent Plugin with direct-children skill discovery under `./skills` and
  onboarding metadata ignored for skill visibility), otherwise legacy manifests
  at `.codex-plugin/plugin.json`, `.claude-plugin/plugin.json`, or
  `.cursor-plugin/plugin.json` (root unrelated `plugin.json` is skipped;
  symlinked root/parent manifests block fallback), legacy `./`-prefixed skills
  paths (default `./skills`) plus `.codex-plugin/migrated-command-skills`,
  strict semver active-version ordering with `local` preference
  (`DEFAULT_PLUGIN_VERSION = "local"`, invalid versions fall back to byte
  ordering), plugin namespace name prefixing (`<plugin-name>:<skill-name>`),
  `plugin_id` = configured key, and persisted
  `.codex-remote-plugin-install.json` `remote_plugin_id` only for remote
  marketplace scopes with schema-version/16 KiB/1024-byte validation. Official
  `skills.list({plugin})` prefix/identity matching is preserved (unique
  identity selects all of that plugin's skills, ambiguity returns
  `skills.list plugin name is ambiguous`, missing returns empty; plugin
  metadata namespaced skills also participate in prompt/list duplicate
  qualification and `skills.config` name/path disables). Indirect prefix
  handling also matches official: `namespaces.functions`
  applies to ALL_TOOLS entries and adds the `## functions` header (namespace
  order `clock`, `functions`, `skills`), `builtin_tool_namespaces` applies only
  to registered builtin namespaces and annotates headers only, selector
  conflicts report both sources, and per-function prefixes prepend to baseline
  static exec tool sections. Setting `codeModeAllToolsSchema: true` (or
  `features.code_mode_all_tools_schema`) selects the official structured
  catalog (`{ name, description, signature }` with declarations removed from
  descriptions and the two matching `exec` prompt lines switched); it defaults
  to legacy because the upstream feature is under-development with a `null`
  model override. Official `gpt-6.3-astra` `ALL_TOOLS` is identical across
  `low`/`medium`/`high`/`xhigh`/`max` and `gpt-6.1-sol`; classic `gpt-5.5` has
  no Code Mode `exec`. The `--scenario rlite-alltools` differential fixture
  prints full `JSON.stringify(ALL_TOOLS)` for strict body/header/key-order
  comparison; `--scenario rlite-alltools-skills` enables official
  `pathless_host_skills` against DSH `pathlessHostSkills` to compare the
  dynamic exec description, pathless skills catalog and ALL_TOOLS entries
  byte-for-byte; `--scenario rlite-alltools-skills-structured` compares the
  structured catalog with skills; `--scenario rlite-host-skills` compares host
  skill list/read outputs and error paths against official;
  `--scenario rlite-host-skills-roots` compares project/home/user roots,
  hidden/disabled/product visibility, duplicate/reserved read locators and
  prompt rows; `--scenario rlite-host-skills-pagination` compares list and
  read fingerprint cursors, 512 KiB budgets and multibyte boundaries; and
  `--scenario rlite-host-skills-plugin` compares plugin cache metadata,
  namespaced plugin skills, `skills.list({plugin})` filtering and plugin
  resource reads with official plugins enabled; `--scenario
  rlite-host-skills-ancestors` compares subdirectory cwd repository ancestor
  project roots, duplicate locators and prompt rows; `--scenario
  rlite-host-skills-project-config` compares trusted project-layer
  `skills.bundled.enabled` and plugin enablement overrides; `--scenario
  rlite-host-skills-plugin-edges` compares semver active-version selection,
  ambiguous plugin prefix errors and non-plugin colon-name exclusion;
  `--scenario rlite-host-skills-persisted-trust` compares official `--trust`
  persisted project records consumed without DSH `hooksTrustProject`;
  `--scenario rlite-host-skills-plugin-formats` compares `.claude-plugin`/
  `.cursor-plugin` fallback manifests, Agent Plugin `plugin.json` direct
  children, legacy migrated-command roots, `local` version preference, remote
  metadata on `created-by-me-remote`, auth-excluded `openai-curated-remote`,
  reserved configured marketplace filtering, and onboarding metadata outside
  skill roots; and `--scenario rlite-host-skills-classic-direct` compares
  classic direct skills namespace tool ordering and the 20%-allowance direct
  response budget.
  `update_plan` is supported with its official declaration when enabled;
  goals/message_user remain deferred nested tools omitted from the exec prompt
  like official CodeModeOnly. Residual: DSH flat tool names do not carry
  official namespace-spec metadata, so custom namespace descriptions not
  supplied via `namespaceDescriptions`/tool `namespaceDescription` fall back to
  the dynamic-namespace default; persisted project trust is read only from
  `CODEX_HOME/config.toml` (system `/etc/codex/config.toml`/managed trust layers
  and custom `project_root_markers` are not merged), project-layer config
  merge covers `skills.bundled.enabled`, plugin enablement/default and
  marketplace sources (not `skills.include_instructions`, cloud/catalog
  options, or full config validation; malformed project layers are ignored),
  requirements marketplace parity cannot run through official CLI on this host
  without `/etc/codex/requirements.toml` write access (unit tested through
  `requirementsLayers`/path descriptors), plugin discovery is limited to
  installed plugin cache roots in canonical CODEX_HOME and does not load remote
  installed catalogs/network snapshots, managed curated marketplace provenance
  or curated repo sync, `/etc/codex/skills` could not be exercised in parity on
  this host (unit tested with an injected admin root), Agent Plugin extension
  validation is limited to onboarding/interface shape rather than every hook/
  interface field, mixed host-read service entries still report authority
  `host` and are ordered before host fallback entries rather than globally
  interleaved under separate executor/cloud authorities, opaque service entries
  use a synthetic package identity for read cursors, and callers with no
  resolvable model keep a 512 KiB fallback rather than the synthetic 12,000
  byte direct budget; MCP tools stay omitted from the exec prompt while DSH
  defers them through tool search.
- **Plugin tools and guidance**: the filtered tool root admits a fixed set of
  model-facing tools contributed by configured DSH plugins (timeline, sidebar,
  codex subscription preferences/image/sketch/connectors, message ops) plus
  configured `extraTools`; `web_fetch` is exposed by default when a DSH web
  fetch provider is configured (`webFetch:false` hides it). The `system-prompt/assemble`
  waterfall captures `superpowers:bootstrap`, `websearch:research`, and
  `timeline:planning` before the complete persona replaces the presentation,
  adapts their tool vocabulary, and appends them to the Codex instructions
  (required `timeline:state`/`timeline:maintenance` and subscription persistent
  runtime-context snapshots are preserved). MCP server instructions are captured
  into per-session state and injected into bridge namespace descriptions and
  stock `<mcp_server_instructions>` blocks.
- **Subagent V2 fixes**: RLite children omit `maxDepth: 1` and may spawn their
  own children; `fork_turns` accepts `none`/`all` case-insensitively and
  positive legacy turn counts as full history; `list_agent_models` renders the
  official picker-visible model overrides (descriptions, default/supported
  reasoning efforts, service tiers) from `assets/model-profiles.json`; V2
  completion notices render `Message Type: FINAL_ANSWER` with canonical
  `/root/...` paths tracked by `src/subagent-paths.js`; V2 `agent-message`
  payloads use recipient/sender paths; V2 `wait_agent` clamps timeouts to the
  configured minimum (default 10s, max 1h), appends Codex's clamp note, and
  ignores children already completed before the wait began.
- **Residuals**: the on-demand MCP loader tool
  (`mcp__<server>__load_tools`) is admitted by the filtered root while
  `mcpTools` is not `off`, but server-side on-demand loading end-to-end
  behavior is not fully verified; eager MCP servers remain the safe default.
  Server names containing `__` or hashed DSH-normalized names may fall back to
  flat function tools when ambiguous. The official parity profile explicitly disables
  `webFetch` and DSH skills to compare the core official Codex surface; the
  production defaults (`webFetch:true`, DSH skills/plugin guidance) are covered
  by the mock E2E and unit suites.
  Codex `agent_type` roles are now parsed from `$CODEX_HOME/config.toml`
  `[agents.<role>]` declarations plus role config files, including the
  schema-visible `Available roles` description and locked model/effort notes,
  and `spawn_agent` validates unknown/unavailable roles. `service_tier`
  exposure/validation and child request `service_tier` propagation, plus the
  `environment_ids` disabled error and config-driven V1/V2 spawn schemas,
  are implemented and parity-covered. Role `developer_instructions` are
  injected into the child developer context; `root_agent_usage_hint_text`/
  `subagent_usage_hint_text`/`multi_agent_mode_hint_text` replace the wrapped
  role/mode blocks; `subagent_developer_instructions` supplies the child
  developer prompt fallback; wait timeout configuration updates the
  `wait_agent` schema description and runtime clamping; `wait_agent_enabled =
  false` removes the tool; `expose_spawn_agent_model_overrides = false`
  removes `list_agent_models`, model overrides, and the fork/model wording;
  `max_concurrent_threads_per_session` updates role slot counts; role
  `skills.include_instructions = false` suppresses the child skills
  instructions; `disable_direct_message = true` removes `send_message` and
  `followup_task`; `tool_namespace` renames the RLite collaboration namespace
  and custom-namespace tool-call history replays exactly; role
  `skills.config` name-disable entries and `skills.bundled.enabled = false`
  filter child skill catalogs/roots.
  Full-history forks (`fork_turns` omitted/`all`) inherit the parent's complete
  request prefix verbatim (including its original `additional_tools`,
  developer context, role/mode hints, environment context, and user prompt),
  append the interrupted spawn call/output and child preface, then emit role
  `developer_instructions` as a separate developer message before the
  subagent role hint; explicit `spawn_agent.service_tier` overrides are emitted
  at the top-level request position after `stream`. Role
  `features.shell_tool = false` removes `exec_command`/`write_stdin` from child
  top-level tools and the RLite `exec` nested-tool description;
  `usage_hint_text` replaces/appends the V2 spawn description and replaces the
  classic V1 spawn guidance suffix after the initial spawn statement. For
  full-history forks with role restrictions, changed tool declarations are
  emitted after the subagent role hint as the official incremental-tools
  update message plus a delta `additional_tools` item; role
  `skills.include_instructions = false` emits the official Host skills/Skills
  update blocks, and role `skills.config` name/path disables or
  `skills.bundled.enabled = false` emit the full filtered catalog, merged with
  the child mode hint. `preserve_fork_prefix = false` drops the inherited
  parent role/mode blocks, spawn call/output, and child preface while keeping
  context baselines, environment, user prompt, child role instructions, role
  hint, removed-tools notice, and mode hint. Remaining role/environment gaps:
  nickname candidates, execution-environment filtering when
  `environment_ids` is enabled, and a true queue-only cold `send_message`.
  DSH skills with non-local hosts are treated as pathless/package entries.

### Offline mock-gateway verification

`npm run test:mock` starts `scripts/mock-responses-gateway.js` and runs three
isolated SDK-profile DSH E2E flows through `scripts/sdk-drive.js`: the classic
gpt-5.5 flow (`exec_command`, reasoning replay, custom `apply_patch`, native
`tool_search`; 6 captured requests), the gpt-6.3-astra Responses Lite flow
(RLite envelope, GPT-6 prompt/role/mode, custom `exec`, nested
`exec_command`/`apply_patch`, top-level aliases, reasoning replay; 7 captured
requests), and the DSH integration flow (`codex-mock-e2e-dsh.js`) with a real
stdio mock MCP server and project `.dsh/skills` fixture for classic deferred
`tool_search`→namespace call→`skills.read` and RLite nested MCP/skills calls.
All scripts resolve the plugin from the current checkout, isolate `CODEX_HOME`,
and assert full request history. See
`docs/evidence/codex-golden-gpt63-astra-requests.jsonl` for the official CLI
0.179.0 `gpt-6.3-astra` Responses Lite baseline captured through a custom local
provider.

## Known differences and unimplemented items

- **`review_model` synthetic fallback / empty config**: non-empty unmatched
  slugs (including case variants, dotted/multi-segment namespaces, and slugs
  with leading whitespace) use the synthetic fallback profile above; matched
  prefix/namespaced slugs keep the matched catalog profile while preserving the
  full configured slug in `model`/metadata. An empty or whitespace-only
  `review_model` makes official `codex exec review` abort before any HTTP
  request with `Review was interrupted. Please re-run /review and wait for it
  to complete.` (empty model telemetry tag validation). The replica mirrors
  this on both user-facing paths with zero model requests: the `/codex-review`
  command returns that exact text as a successful command result without
  calling `followup`, and the SDK/pre-step fallback returns an empty `enter`
  decision after appending an `assistant/message` carrying that text so the
  turn completes successfully and renders the official interruption message
  (verified through a real DSH SDK session; a following normal turn still
  works). Because the fallback appends a normal `assistant/message` surface
  event, a later turn in that same DSH session includes the interruption message
  in model-visible history even though the interrupted review turn itself
  sends zero model requests; official CLI reports the message in its separate
  review thread. Direct provider calls that bypass command/pre-step still fail
  closed before provider I/O with `reviewModel must not be empty`, and
  non-review turns are unaffected. The legacy Chat Completions/forward
  transport applies the same review model and defaulted/validated effort
  override as the
  Responses route; its Codex profile-specific request shaping remains
  Responses-only.
- **`/codex-review` raw-text parser vs clap**: option parsing now follows
  official clap behavior for the review flags: options may appear before or
  after a positional prompt until `--`; target flags conflict with a prompt
  (with clap's encounter-order wording), `--title` is ignored with non-commit
  targets/prompts, `--` terminates options, option-like values require
  `--flag=value` or a non-hyphen token, and `--` alone reports
  `Specify --uncommitted, --base, --commit, or provide custom review
  instructions` while an explicit empty prompt after `--` reports
  `Review prompt cannot be empty`. Residual: because a slash command receives
  one raw string rather than an argv array, multiple unquoted prompt words are
  joined into one custom prompt instead of producing clap's extra-positional
  error, and quotes inside custom prompt text remain literal as typed.
- **Responses Lite / Code Mode envelope (official RLite profiles)**: all 14
  official `use_responses_lite` models from `models.json` (`gpt-6.x` family plus
  `gpt-5.6-*`, `gpt-daybreak-*`, `codex-auto-review`) are present in
  `assets/model-profiles.json`; per-model instruction templates and v2
  role/subagent bases are extracted from the pinned upstream commit with
  `assets/gpt-6/provenance.json` recording every hash. The RLite request uses
  GPT-6 instructions, `additional_tools` filtered by the actually available
  RLite tools, multi-agent role/mode developer blocks only for v2 non-review
  non-compaction requests (ultra effort selects the proactive mode), no
  top-level tools, `parallel_tool_calls: false`,
  `reasoning: {effort, context: "all_turns"}`, and the
  `x-openai-internal-codex-responses-lite` header. `functions`/`clock`/
  `collaboration`/goals/message_user namespaces replay in history. Verified
  offline against the official gpt-6.3-astra golden and the RLite mock E2E.
- **Runtime parity repair (post-secondary-verification)**: model assets resolve
  by matched slug (prefix/namespace); unknown slugs use the official synthetic
  `models-manager/prompt.md` profile (20,751 chars / 20,903 bytes) with
  `defaultReasoningLevel:null`, `supportVerbosity:false`,
  `applyPatchToolType:null`, `supportsSearchTool:false`. Per-model
  `experimental_supported_tools`, `multi_agent_version` (V1 `multi_agent_v1`
  surface / V2 collaboration / disabled), default V2 roles for models without
  catalog role, `multi_agent_reasoning_effort`, persistent instructions and
  turn budget are extracted from official models.json and applied in transport,
  context, and shadow world-state. Custom `model_catalog_json`/`codexHome`
  options flow through all profile/instruction lookups. `environment_context`
  now includes rootId-scoped V2/V1 `<subagents>`, per-step world-state refresh,
  cold-resume diff, global `$CODEX_HOME/AGENTS(.override).md`, correct
  project-document joining, Codex-preset `<skills_instructions>` injection for all provider routes, and
  persistent mode/deadline fragments. Classic/RLite tool surface honors
  `[agents].enabled`/feature flags, official parallel-safe concurrency flags,
  per-model async/clock/collaboration tools, MCP schema sanitization, service
  tier feature filtering, goal budget persistence/max budget, view_image
  modality/detail, and V1 wait_agent/request_user_input error semantics.
  Subscription transport adds `x-codex-routing-hint`, captures/replays
  same-turn `x-codex-turn-state`, drops HTTP `OpenAI-Beta`, treats
  `incomplete/interrupted` as normal completion, bounds turn metadata to 8096
  bytes and sanitizes SCP/helper git URLs; non-leading system updates are no
  longer dropped. Official parity passes for the 14 RLite models' representative
  cases (gpt-5.6-luna V1, gpt-6-astra, gpt-5.6-sol, namespaced gpt-6-luna),
  unknown-model-xyz synthetic, update-plan, hooks-context, and classic/RLite
  model switches; classic MCP flow parity (11 requests) also passes. A real
  post-restart DSH Web bridge session (`codex-replica-subscription` +
  `gpt-6-luna`) verified GPT-6 system prompt and `America/Los_Angeles`
  environment_context end-to-end.
  All 184 `test:parity*` commands were exercised (2026-12-22): 183/184 were
  stable on the final version; the only intermittent failure was
  `hooks-transcript` inside the `hooks` combination (official async rollout
  write timing; passes on rerun; see verification records below). Fixes in
  that audit included goal budget_limit steering re-injection detection,
  restoring official workspace permission entry ordering, and keeping Code
  Mode TS declarations from injecting empty-object roots into union/unknown
  schemas.
  Known residuals: MCP nested tools inside Code Mode are supported for eager
  MCP servers; the on-demand loader tool is admitted, but server-side
  on-demand loading E2E is not fully verified; Code Mode yielded cells are
  supported (`exec` returns `Script running with cell ID ...` on
  `yield_time_ms` or `yield_control()`, and `wait` resumes, yields new output,
  or terminates the cell); cell IDs are per-session numeric strings like the
  official runtime, and `notify()` emits a separate `custom_tool_call_output`
  item after the main exec output in replay.
  The Code Mode runtime is isolated from host objects, runs in a child process
  with a `DONT_CONTEXTIFY` + `codeGeneration:false` VM, and is killable on
  timeout/abort/terminate, but is not a separate OS/V8 sandbox;
  `request_user_input_async`
  and `send_message_to_user_async` are limited to DSH's available question/user
  message paths rather than Codex's full asynchronous UI flow; and top-level
  async/collaboration return shapes follow the closest DSH contracts where
  noted in `docs/NOTES.md`.
  Strict parity wave (2026-12-22) additionally aligns the default-on gaps:
  `ultra`/`persistent` reasoning levels are exposed from official model
  profiles, persistent deadlines renew after `refresh_interval_seconds` and
  rebuild their turn anchor on cold resume; the official
  `image_gen__imagegen` tool (classic namespace + Code Mode declaration,
  descriptions/schema, GIF/transparent/reference options, subscription Images
  API, `$CODEX_HOME/generated_images` artifacts, high-detail tool result
  replay) is available for subscription-backed image-capable routes;
  `write_stdin` on elevated/changed terminals and `apply_patch` writes outside
  writable roots request approval with the official PermissionRequest payload;
  hook turn ids are time-ordered UUIDv7 values from durable turn/start times;
  the bundled preset defaults `hooksBypassTrust: false`; resumed child agents
  stay tracked across DSH `agent/disposed` and release listeners on close.
  Unit suite now covers 834 tests; the 184-scenario official matrix remains
  green.

  Strict preset boundary and proxy-timezone wave (2026-12-23) adds:
  model-catalog normalization for known official models so subscription runtime
  reasoning/capability overrides cannot leak into the Codex Replica model
  picker; strict-preset isolation tests for subscription-native tools and
  required foreign prompt contexts; fail-closed handling for malformed account
  proxy state; unified `delegationDepth` subagent detection; and session
  timezone caches keyed by selected proxy that refresh both pre-step context
  and hook shadow transcripts when an account/proxy change selects a different
  proxy without ever exposing geo metadata in `<environment_context>`.
  Review follow-up hardens subscription auth/refresh to the same fail-closed
  plan check (selected proxy used for subagent auth), validates the full
  3.6.2 state contract (`version: 1`, all account entries, default proxy), and
  clears stale bridge proxy bindings when native route resolution refreshes a
  session timezone.

  Release-repair follow-up (2026-12-23) keeps those boundaries: catalog
  resolution snapshots the effective catalog per call, collapses duplicate
  reasoning levels, ignores invalid context windows, inherits omitted fields on
  sparse shipped-model overrides, defaults standalone custom entries to
  `supportsImageDetailOriginal: false`, and uses the effective catalog for
  review models and efforts; proxy plans pin the account across credential
  reads and stop before refresh/dispatch on an account change; failed
  timezone resolution reuses only the selected proxy's cached zone or the host
  zone; report evidence is converted to delimited untrusted text; the
  distributed preset ships only the subscription bridge, requires explicit
  API-key upstream/base URL/credential reference, and disables hooks for
  `hooks:false`/`hooksEnabled:false` with bypass trust only for explicit
  `true`.


1. **Transport is now Codex-shaped Responses, but not byte-identical.**
   `codex-replica` with `transport: responses` sends the configured upstream's
   `/v1/responses` (historically WorkBuddy) a request whose visible shape
   matches Codex: developer base prompt,
   developer skills/permissions/deferred-tools context, user environment
   context, tools in Codex order, `tool_choice: "auto"`,
   `parallel_tool_calls: true`, `store: false`,
   `include: ["reasoning.encrypted_content"]`, reasoning effort/summary,
   `text.verbosity: "low"`, `prompt_cache_key`, and `client_metadata`.
   Remaining differences (compatibility opt-outs exist for non-Codex backends;
   defaults now use Codex-native shapes):
   - `view_image` tool results and user image blocks are sent as Codex's
     `input_image` content items with the stored attachment bytes as a
     `data:image/...;base64,...` URL and model-normalized `detail` (omitted for
     Responses Lite; `high` when the effective profile has
     `supportsImageDetailOriginal: false` — unknown/fallback models,
     standalone custom catalog entries omitting the field, or explicit false
     overrides; otherwise `original`), verified against the official captures
     and CLI probes. The effective profile uses the binding `modelCatalogJson`
     when present, otherwise the preset catalog snapshot; sparse overrides of
     shipped models inherit omitted fields unless supplied. Codex wraps
     user-supplied
     local images in `<image name=[Image #N] path="...">` / `</image>` text tags
     in user messages; the replica emits the same tag pair, preferring the
     ref-level `codexClientPath` captured before DSH's display-name
     sanitization, then the sidecar raw path, then the display name, then
     `attachments.imageHostPath(ref)`. Wrapper refs also carry `codexImageKey`
     so same-byte/different-path uploads and distinct originals that normalize
     to the same DSH `attachmentId` stay separate through warm/cold replay.
     `view_image` results stay a
     bare `input_image` item and preserve original bytes/media type within
     Codex's 6000px / 10.24 MP preserve limits. The provider wrapper also
     corrects byte-sniffed MIME mismatches, chunks batches beyond DSH's
     per-message image count, wraps `attachments.admitPromptContent` for mixed
     stored+encoded and 21+ stored prompts, wraps `fileUploads.uploadImageStream`
     for unsupported declared MIME over the HTTP upload route, and turns
     unprocessable images into the official tagged placeholder instead of an
     admission error. Large-image resizing, GIF first-frame PNG encoding, and
     host-only client preflight/base64/schema limits remain documented in
     `docs/USERIMAGE-PARITY.md`;
   - Codex's review sub-agent spawns a separate review thread with its own
     thread id, while the replica keeps the same DSH session id and derives a
     review thread id for metadata; each new non-review user turn clears the
     cached review parent_turn_id so a later review derives a fresh parent id;
   - workspace metadata (git root/remotes/HEAD/has_changes on turns and
     compaction requests) resolves cwd via
     `ctx.workingDirectory.host(session).cwd` / `get(session)` (committed
     workspace-root/change state), falling back to the session header cwd, and
     caches the git queries per resolved cwd for 1 s; a workspace move changes
     the cache key immediately, while `has_changes` may lag up to 1 s if git
     state changes under the same cwd;
   - omitting `transport` now defaults to the Responses route and unknown
     transport values are rejected; the explicit legacy Chat Completions
     forwarding adapter (`src/provider.js`, only `transport: chat-completions`/
     `forward` or direct `createCodexForwardingAdapter`) requires an explicit
     `upstreamProvider` (no implicit `wbcn` fallback) and best-effort prepends a
     developer context message with optional skills, live permissions
     instructions and (when `toolsContext: true`) deferred namespace context
     when a sessionId/session is available, but it is still a Chat Completions
     compatibility path, not byte-identical to the Responses developer item layout;
   The older Chat Completions forwarding transport remains available only when
   `transport` is explicitly set to `chat-completions` or `forward`. Additional known
   differences after the agent-alignment pass:
   - `send_input` with `interrupt: false` delivers through the public DSH Agent
     queue (`agent.followup` / next-turn inbox) for live targets, and
     `interrupt: true` calls the manager interrupt seam then `agent.steer`; a
     cold target still falls back to DSH `sendMessage` because no public
     restore-only send API exists.
   - `tool_search` now ranks deferred tools with a JS BM25 implementation
     modeled on the Rust `bm25` crate 2.3.2 used by upstream
     `tool_search.rs:17-20,178-204`: `EmbedderBuilder::with_fit_to_corpus`
     (k1=1.2, b=0.75, avgdl fitted to corpus tokens), idf
     `ln(1 + (N - df + 0.5)/(df + 0.5))`, term-frequency saturation per corpus
     token, and query-token sum. `search_text` follows upstream
     `default_tool_search_text` for goal/user tools and uses upstream custom
     multi-agent `search_info` strings for spawn/close/resume/send/wait agents.
     The four official golden queries reproduce the golden tool order
     (`spawn_agent`; `goal budget token`; `user question ask`; `agent`).
     The tokenizer uses `Intl.Segmenter` word segmentation (UAX #29
     `isWordLike`, matching Rust `unicode_segmentation::unicode_words` for the
     current ASCII corpus), a vendored JS port of `deunicode` 1.6.2
     (`vendor/deunicode-mapping.txt` + `vendor/deunicode-pointers.bin`, matching
     `deunicode_with_tofu_cow`), the exact stop-words 0.9.0 NLTK English list,
     and a vendored Snowball English stemmer (`vendor/snowball-stemmers.cjs`,
     validated against NLTK Snowball outputs). Residual differences:
     equal-score ordering is stable registry order instead of the crate's
     HashMap iteration order (upstream tie ordering is nondeterministic; the
     four golden queries do not depend on a mismatched tie), and `Intl.Segmenter`
     vs `unicode_words` edge behavior on exotic Unicode punctuation is not
     exhaustively cross-verified. `tool_search_output` history expansion still
     uses the full tool table.
   - User image tag paths use the raw client path captured by the bundle
     sidecar when available, then the sanitized display name, then the host
     attachment path. DSH's durable attachment reference still does not retain
     the original path, so refs without sidecar metadata (including browser
     uploads that only know a basename) remain a host-level difference; see
     `docs/USERIMAGE-PARITY.md` for the precise residual list.
   - `request_user_input` passes `wait: { callId }` so DSH can mark continued
     questions; it rejects non-root/delegated callers and maps cancellation to
     Codex's message, but DSH's UI question projection is the source of truth.
   - Hook limitations: DSH's `subagent/start`/`subagent/end` and compaction
     `session/event` dispatches are observe-only, but the bundle now covers the
     Codex lifecycle hooks through public seams: `SubagentStart` is run before
     `spawn_agent` activation (reserved childId, context/block consumed by the
     child's first pre-step); `SubagentStop` runs on DSH's serial
     `agent/turn-stopping` for local subagents and steers a continuation when
     blocked (external/local=false subagents still fall back to observe-only
     `subagent/end`). `PreCompact`/`PostCompact` run from the bundle's
     `codex-compaction` wrapper around the live `compaction` service in the
     preset's isolated compaction group (wrapping public engine methods only;
     PreCompact stops before the summary transaction, PostCompact runs after
     success; automatic stops reject the pending turn from a later pre-step
     listener because compaction-basic catches automatic errors and continues;
     manual `/compact` hook stops surface as command errors rather than a turn
     abort). SessionStart `continue:false` or `onFailure:block` throws from the
     `agent/created` listener, rejecting `AgentRegistry.register` and preventing
     agent creation (DSH serial creation dispatch, dsh-agent/lib/index.js:758);
     the pre-step start guard remains as a fallback if creation dispatch is
     bypassed. `write_stdin` completion
     attributes PostToolUse to the original `exec_command` call id; running
     `write_stdin` polls skip PostToolUse. Async hook
     additionalContext/systemMessage are delivered on the next pre-step; the
     async concurrency cap of 8 is per-session. DSH compaction emits
     `compaction/start`/`compaction/end` only by synchronous `session.append`
     (dsh-compaction-basic/lib/index.js:474,489) and subagents emit
     `subagent/start`/`subagent/end` through `emitLifecycle`
     (dsh-subagent/lib/index.js:2305,2462); neither exposes a public
     awaitable/blocking hook seam.
   - Multi-agent tool edges: `resume_agent` uses the bundle Plan A restoration
     through public `ctx.agents.resume({resumeSessionId, setup})` plus
     `ctx.sessionQuery.readSession` to validate the continuable descriptor and
     restore the `agentPresets.mount` composition and subagent delegation
     context, without injecting a synthetic `sendMessage([])` wake message.
     The real `SessionLogSnapshot` shape (`{session: SessionHeader, events}`)
     is accepted alongside the historical nested-header fixture. A freshly
     resumed closed thread returns `{"status":"pending_init"}` like official
     Codex, preserves `history_initialization: "cold_resume"` for its next
     request, and synthesizes one parent `subagent-settled` notice
     (`explicitResume: true`) per completed resumed turn; normal DSH internal
     cold restores still map to `"new"` and keep V1's first-notice dedupe.
     The returned `AgentHandle` is tracked in the plugin map: `wait_agent` and
     `send_input` use the live Agent, and `close_agent` recursively disposes
     tracked handles/descendants. Caveats: these handles are not in DSH
     SubagentRuntime's resident/capacity/catalog bookkeeping; when
     `sessionQuery`/`agents.resume` are absent the old `sendMessage([])`
     fallback is used. The public SubagentRuntime surface is listed in
     dsh-subagent/lib/types/index.d.ts:106-324 and contains no restore-only or
     dispose-by-id method (private `restoreTarget` at
     dsh-subagent/lib/index.js:2558; `sendMessage` via `submitAdmitted` at
     :2636). An unregistered live child can only be interrupted via
     `interruptByUser`/`interrupt` (no public close-by-id seam); only
     activations/handles owned by this plugin can be fully disposed.
     `spawn_agent`/`send_input` support `text`, `image` (base64 data URL),
     `local_image`, `audio`, and `local_audio`; `skill`/`mention` are accepted
     and skipped from model content like `ResolvedUserInput::into_message`.
     Because DSH LLM content has no audio block, audio travels through a
     private `[[codex-input-audio:<base64-json>]]` text sentinel that the
     Responses transport converts back to Codex's `{type:"input_audio",
     audio_url}` item (local_audio also emits Codex's `<audio name=[Audio #N]
     path="...">` / `</audio>` tags and reads wav/mp3/m4a/webm/ogg up to 50 MiB;
     unsupported formats/read errors become text like the upstream resolver).
     Reasoning replay uses DSH's first-class assistant `source.replayState`
     envelope: the Responses stream captures reasoning output items (id,
     summary, content, encrypted_content) in the terminal finish chunk, DSH
     persists them on the assistant message, and buildResponsesRequest replays
     them before that assistant's text/tool-call items. Goal token
     accounting aggregates live descendant usage inside active goal intervals
     and reads persisted non-live descendants through `ctx.sessionQuery`
     (`listSessions`/`readSession`, parentSession chain) in pre-step,
     turn-stopping, goal prompt, get_goal and update_goal; the synchronous
     goal/changed steering check uses the live count.
2. **Multi-agent namespace**: Codex exposes the five V1 tools under the
   `multi_agent_v1` namespace. The Responses transport groups them under that
   namespace by default (`namespaces: true`); set `namespaces: false` only for
   backends that do not route nested namespace calls. `spawn_agent`/`send_input`/`wait_agent`/`close_agent` are
   implemented on DSH subagents; a spawned child runs the same `codex` preset
   and the WorkBuddy test verified child reply delivery through `wait_agent`
   and follow-up `send_input`. Multi-agent tool results now use Codex's
   `AgentStatus` JSON shapes: `wait_agent` returns
   `{"status": {<id>: {"completed": "<final text>"}}, "timed_out": false}`
   (or `not_found`/`timed_out: true`), `close_agent` returns
   `{"previous_status": {"completed": "..."}}`, and `resume_agent` returns
   `{"status":"pending_init"}` for a freshly restored closed child (or the
   live status for an active agent).
   `resume_agent` cold-resumes a closed child through the bundle Plan A
   `ctx.agents.resume`/`sessionQuery` path (see item 1), and
   `list_agent_models` renders the official picker-visible model overrides
   from `assets/model-profiles.json` in official priority order (descriptions,
   default/supported reasoning efforts); service tiers are omitted by default
   to match the clean official CLI, and the preset plugin config
   `exposeSpawnAgentServiceTier: true` opts into them. The Responses transport reframes DSH's
   `subagent-settled` notice as Codex's V1 completion-watcher fragment: a
   user-role `<subagent_notification>` with
   `{"agent_path": <sender>, "status": {"completed": "<payload>"}}` (matching
   the official multi-agent golden), and DSH's `agent-message` relay as
   Codex's `Message Type: MESSAGE` assistant item. For MultiAgentV2 models it
   instead emits `Message Type: FINAL_ANSWER` assistant completions with
   canonical `/root/...` task/sender paths, allows recursive V2 spawning,
   clamps low `wait_agent` timeouts (with Codex's clamp note), and ignores
   already-completed children when starting a wait. The V2 model-visible
   protocol is aligned with the official `collaboration` surface (only
   `spawn_agent`, `send_message`, `followup_task`, `wait_agent`,
   `interrupt_agent`, `list_agents`; V2 has no `resume_agent`/`close_agent`):
   - `agent_message` MESSAGE/NEW_TASK/FINAL_ANSWER items use canonical
     `/root/...` paths; tool calls with explicit empty
     `encrypted_function_args: []` render plaintext single-`input_text`
     payloads while default/encrypted calls use the header + `encrypted_content`
     split (including non-fork spawn initial tasks via an internal delivery
     envelope).
   - `send_message` is queue-only: a live target receives a no-wake
     `next-step` message, a settled/disposed target is held in a bundle
     pending queue without waking it, and `followup_task` flushes queued
     MESSAGE deliveries before the trigger NEW_TASK (one DSH
     `subagents.sendMessage` envelope for restored targets, or source-tagged
     live messages).
   - Target resolution follows `AgentPath`: `/root` and canonical
     `/root/...` paths work from children, relative names resolve from the
     caller's path, and `interrupt_agent` reports official root/self errors and
     `previous_status`. Interrupted turns emit no V2 FINAL_ANSWER; aborted tool
     outputs use Codex's `aborted by user after <secs>s` (or `exec_command`'s
     `Wall time ...\naborted by user`) text and the next request carries the
     neutral developer `<turn_aborted>` marker.
   - `list_agents` returns only live agents sorted by canonical path (root
     first), supports relative/absolute `path_prefix`, and keeps
     `interrupted` resident children; non-fork V2 children omit
     `request_user_input_async`/`send_message_to_user_async` from
     `additional_tools` (fork children keep the inherited list plus the
     incremental removal notice). A child's initial
   `agent-message` envelope is unwrapped to the raw task as a `user` item and
   DSH's appended result-delivery guidance is removed (verified in the child
   capture: `<environment_context>` then the raw task `Reply with exactly
   CHILD-OK. Do not call any tools.`). DSH child sessions are now detected
   from the session header `parentSession` and emit Codex's `collab_spawn`
   subagent request shape: `thread_source: "subagent"`, `subagent_kind:
   "thread_spawn"`, parent thread/turn ids, shared parent `session_id` and
   `prompt_cache_key`, `x-codex-parent-thread-id` / `x-openai-subagent:
   "collab_spawn"` / `parent_turn_id` headers, a child tool list without
   `list_agent_models` or the multi-agent tools, and a deferred-tools context
   without `multi_agent_v1` (verified against
   `docs/evidence/codex-golden-multiagent-requests.jsonl` and with WorkBuddy:
   the parent turn id stays stable across the child notification). `spawn_agent`'s
   description is loaded from a generated asset that matches Codex's
   `spawn_agent_tool_description` output exactly (4,056 chars, verified
   byte-identical against the official `tool_search_output` golden in
   `docs/evidence/codex-golden-toolsearch-requests.jsonl`; the earlier 4,120-char
   version had an extra model-override line that Codex's
   `hide_model_catalog_in_context` default removes); `send_input`, `wait_agent`,
   `close_agent`, `resume_agent`, and `request_user_input` descriptions and
   parameter schemas are also byte-identical to the official tool_search golden
   captures. `spawn_agent`/`send_input` now use Codex's full
   `create_collab_input_items_schema` item schema and omit `agent_type` when
   no agent roles are configured, and `request_user_input` uses Codex's
   `This tool is only available in Plan mode.` wording (the default
   `default_mode_request_user_input` feature is off) and rejects calls outside
   Plan mode with Codex's `request_user_input is unavailable in Default mode`
   message (verified with WorkBuddy: Default mode returns the error, Plan mode
   returns `{"answers":{"confirm":{"answers":["Yes (Recommended)"]}}}`).
   The `tool_search` DSH tool returns a text summary of matched names, while
   the Responses transport by default uses Codex's native `tool_search` tool
   shape and replays history as `tool_search_call` + `tool_search_output`
   with `tools` payload expanded into namespaced definitions
   (`message_user`/`multi_agent_v1`/`goals`, each with `defer_loading: true`).
   Non-Codex backends can opt out with `toolSearch: false`,
   `toolSearchCall: false`, or `toolSearchOutput: false`; when
   `toolSearchOutput` is disabled, deferred tools may be activated in the
   request-level `tools` list instead (compat mode).
   The `goals` deferred namespace is now implemented over DSH's `goals`
   service when mounted: `get_goal`, `create_goal`, and `update_goal` use the
   official Codex descriptions/schemas (`assets/gpt-5.5/goals_tools.json`) and
   return Codex's camelCase `GoalToolResponse` (`{goal, remainingTokens,
   completionBudgetReport}`) with `threadId`, `status`, `tokensUsed`,
   `timeUsedSeconds`, `createdAt`, `updatedAt`; `create_goal` validates the
   4,000-char objective limit and positive budget and keeps the optional
   `token_budget` in process-local state and reconstructs it on resume from the
   ordinary `create_goal` `tool/call` + `goal/change` session events (no
   non-ignorable plugin records are appended) (`src/goal-state.js`), so
   `get_goal`/`update_goal` report `tokenBudget`/`remainingTokens` and the
   continuation context renders `token_budget`/`remaining_tokens` like Codex.
   Token usage follows Codex's `goal_token_delta_for_usage`
   (`input - cached_input + output`) summed over DSH `assistant/message` usages
   while the goal is active (paused/blocked/complete intervals are frozen and
   `codex-mode` Plan turns are excluded; live descendant subagent usage is
   aggregated from `ctx.agents`, and persisted non-live descendants are read
   through `ctx.sessionQuery` parentSession chains), and
   `timeUsedSeconds` accumulates active goal wall-clock intervals from
   `goal/change` events (falling back to created/updated timestamps);
   `update_goal` accepts `complete|blocked|paused`, maps DSH's
   `GOAL_ALREADY_EXISTS` to Codex's `cannot create a new goal because this
   thread has an unfinished goal; complete the existing goal first`, and
   returns the completion budget report only when the goal is complete and
   has a budget or elapsed time. When token usage reaches `tokenBudget`, the
   replica mirrors Codex's budget-limited behavior without a DSH phase of its
   own: the goal is marked budget-limited (tool responses report
   `status: "budgetLimited"`), Codex's pinned `goals/budget_limit.md`
   `<codex_internal_context source="goal">` steering fragment is steered into
   the active turn (and replaces any later continuation round), and the goal
   is paused at turn stop to disarm `goal-round-driver`; completing the goal
   clears the marker. Verified with WorkBuddy: `create_goal` with
   `token_budget: 100` emits the 751-char budget_limit fragment in the same
   turn after the budget is crossed, then pauses the goal and ends the turn
   without a goal-round continuation. Tool calls carry `namespace: "goals"` in the
   Responses request (verified with WorkBuddy: `tool_search` activates the
   three tools, `create_goal` with `token_budget: 1000` creates the goal,
   DSH's goal-round-driver queues the next round with `tokensUsed`/budget
   rendered, and `update_goal complete` ends it and reports
   `remainingTokens` and `completionBudgetReport`). DSH's `<goal_round>`
   prompt is reframed as Codex's user-role
   `<codex_internal_context source="goal">` continuation fragment using the
   pinned `goals/continuation.md` template with `without_update_plan_instructions`
   applied and DSH's per-goal token usage substituted for `tokens_used` (6,119
   chars in the official capture; the replica matches apart from the dynamic
   token count). Codex's untrusted `goal_objective` agent output is enabled by
   default (`goalObjectiveContext: true`); non-Codex backends that reject
   orphan `function_call_output` items without a matching call id can set it
   to false.
3. **`web_search`**: the Responses transport encodes it as Codex's hosted
   `{"type":"web_search","external_web_access":true,"search_content_types":
   ["text","image"]}` by default (`hostedWebSearch: true`; set false for
   compatibility). The Chat Completions transport and DSH tool registry still
   carry a local `web_search` compat function backed by DSH's `web` seam
   (`query` plus `queries`, 1–10), registered when the `web` service is mounted
   and reachable by default only when `hostedWebSearch` is false.
4. **Modes and loop features**: Codex collaboration-mode assets
   (`collaboration/default.md`, `collaboration/plan.md`) are bundled and a
   `codex-mode` context message is lifted to a developer item by the Responses
   transport. When `update_plan` is disabled (the gpt-5.5 profile default),
   the bundled Plan/Default instructions are passed through a port of Codex's
   `without_update_plan_instructions`, which removes the
   `## Plan Mode vs update_plan tool` section (the asset matches the pinned
   `collaboration-mode-templates/templates/plan.md` byte-for-byte; the
   stripped output is 8,757 chars vs 9,156 with update_plan enabled). `/codex-plan` and `/codex-default` commands switch the per-agent
   mode for the next step when DSH's `commands` service is composed; DSH's own
   plan mode is intentionally not mounted. A built-in-identity `/plan`
   (`/plan off`) command is also registered so DSH adapters that only dispatch
   first-party command identities (the SDK JSON-RPC server) route it natively;
   `/codex-plan`, `/codex-default` and `/codex-review` also have a pre-step
   fallback for adapters that pass custom lines through as prompts.
   `/codex-review` accepts the official review targets (`--uncommitted`,
   `--base <branch>`, `--commit <sha> [--title <title>]`, or custom
   instructions; omitted arguments default to `--uncommitted`) and renders the
   pinned `review_request.rs` prompts, including the backup prompt for an
   unresolvable base branch, trimmed/omitted commit titles, and the workspace
   `git merge-base` SHA for base reviews. `reviewModel` (or `review_model`)
   on the preset config or bridge binding mirrors Codex's `review_model`
   override for review turns: the request model, classic/Responses Lite
   profile, metadata, headers, tools, and reasoning effort follow the review
   model, including the official defaulted-effort and unsupported-effort
   fallback rules. Review lookup and effort adjustment use the effective
   catalog (binding `modelCatalogJson` over preset, including custom Lite
   entries and sparse overrides; unknown models keep the synthetic fallback);
   the legacy Chat Completions/forward transport applies the
   same model and effort override (profile-specific shaping stays on the
   Responses route). `/codex-review` option parsing follows official clap
   placement/terminator/conflict rules for the review flags (see Known
   differences), including `--` termination, flags after a positional prompt,
   and option-like flag values. Model lookup mirrors official
   `find_model_from_candidates`: a case-sensitive longest-prefix match over the
   effective custom/bundled catalog (custom entries overlay shipped models),
   then a single namespaced-suffix retry (`namespace/slug` with an ASCII
   alphanumeric/`_`/`-` namespace and no additional slash).
   Unmatched slugs resolve to official synthetic fallback metadata (classic
   Responses shape, no `text`/verbosity, `reasoning.summary: "auto"` with no
   default effort, no `apply_patch`/`tool_search`/deferred-tools block,
   `message_user.request_user_input` directly in `tools`, short skills
   instructions without usage guidance, `reasoning_effort` omitted from
   metadata when no effort was requested, and the full configured slug kept in
   `model` and metadata). That turn is a one-shot review turn: the base developer instruction is
   replaced by Codex's pinned review rubric (byte-identical to the official
   review capture), the permissions block switches to Codex's
   approval-policy-never template, and the tool set matches the official
   review request (`exec_command`, `write_stdin`, `apply_patch`, `view_image`,
   `tool_search`; `web_search`, `list_agent_models`, `request_user_input`,
   `request_user_input_async`, `send_message_to_user_async` and multi-agent
   tools are omitted on classic/RLite, and the deferred-tools block lists only
   `message_user`).
   Review metadata also matches the official review sub-agent shape:
   `thread_source: "subagent"`, `subagent_kind: "review"`, distinct
   `thread_id`/`window_id`, `parent_thread_id`/`parent_turn_id`/`root_turn_id`
   and the `x-codex-parent-thread-id` / `x-openai-subagent: review` /
   `parent_turn_id` client_metadata headers; the following turn returns to the
   normal Codex instructions and tools. Verified with WorkBuddy. The
   interactive plan-review flow is not implemented. The
   context plugin fingerprints AGENTS.md + environment context and emits
   Codex's world-state diff updates on the next user turn after a change:
   an AGENTS.md replacement/removal notice and an `<environment_context>`
   world-state diff that renders changed cwd/shell (when the environment
   changed) together with the current `current_date`/`timezone`/`filesystem`,
   matching upstream inline environment rendering. A resumed process
   reconstructs the effective AGENTS/environment snapshot from the durable
   codex-context messages in the session transcript, so cross-process world-state
   changes still emit the diff instead of silently resetting the baseline. The preset
   now mounts DSH's `compaction-basic` + `command-compact` so long sessions
   compact and `/compact` works. The Responses transport rewrites DSH's
   compaction instruction to Codex's pinned `compact/prompt.md` on
   `purpose: "compaction"` calls and reframes a persisted
   `compact-checkpoint` message as Codex's
   `summary_prefix.md + summary`. Auto-compaction triggers now follow Codex
   0.179.0's local policy (`src/compaction-policy.js` + the compaction wrapper):
   pre-turn, mid-turn (tool continuation), and opt-in post-turn (`-c
   model_post_turn_compact_threshold_percent=N` / codex-compaction
   `modelPostTurnCompactThresholdPercent`) context-limit compaction from
   server usage, pre-turn `comp_hash_changed` and `model_downshift` switching
   with the previous model summarizing, Codex's `90%` auto limit and `95%`
   usable context window defaults, and matching `trigger`/`reason`/`phase`
   metadata. The wrapper falls back to DSH's compaction-basic thresholds for
   unknown models. `model_auto_compact_token_limit_scope="body_after_prefix"`
   counts only tokens added after the window prefill baseline (the restored
   history estimate on cold resume, otherwise the window's first server prompt
   size). Non-compacting model switches append Codex's persisted world-state
   developer messages: classic windows emit `<model_switch>` containing the
   new base instructions; Responses Lite windows emit `<model_instructions>`
   plus changed `<multi_agent_role>`/`<multi_agent_mode>` fragments while
   preserving the window's original base/role/mode history items. Compaction
   summarization uses the selected effort, and on model switches the previous
   model's adjusted effort (kept when supported, otherwise the middle supported
   reasoning level). Same-slug `comp_hash` changes across process restarts are
   detected from a per-session fingerprint sidecar under
   `DSH_HOME/state/codex-replica-compaction/fingerprints` because DSH request
   headers omit `comp_hash`. Responses Lite compaction requests keep their
   `additional_tools`/multi-agent context without a top-level `tools` field,
   classic-session -> RLite model switches keep the pinned V1 deferred
   `multi_agent_v1` surface, and non-Astra GPT-6 roles compose Codex's runtime
   multi-agent usage hints. The experimental token-budget feature is
   implemented behind explicit config (`tokenBudget`/`features.token_budget`
   on the codex-replica row plus `modelContextWindow`/`modelAutoCompactTokenLimit`
   on the compaction row) and stays disabled by default. `src/token-budget.js`
   holds the deterministic config/prompt/status helpers and
   `src/token-budget-runtime.js` resolves deterministic window IDs and
   per-window one-shot claims from durable session events and the token meter.
   Classic windows expose `new_context`/`get_context_remaining` in Codex's
   tool order; RLite adds `new_context` to `functions` additional_tools and
   exposes `get_context_remaining` in Code Mode's nested catalog (returning
   the official `{tokens_left}` object). Full contexts inject `<context_window>`
   (developer blocks or `context_window_as_tool_output` `agent.thread_hint`
   FunctionCallOutput) and optional guidance before skills/permissions/tools.
   Reminders and fallback prompts emit one-shot per window before the next
   model step (including combined reminder+fallback ordering).
   `new_context`, buffered auto-limit rollover, cold-resume pre-turn rollover,
   and manual `/compact` install a fresh window without summarization
   (PreCompact/PostCompact hooks, window-number/context_window_id metadata, and
   previous window correlation), and `body_after_prefix` feeds live reminder
   and remaining-token calculations. Model-owned `models.json`
   `model_messages.token_budget` defaults are extracted to
   `assets/token-budget-defaults.json`: activation-only feature config on
   gpt-6.x resolves the official guidance/reminder/fallback strings, while any
   explicit prompt/threshold/buffer setting overrides them; model defaults
   `enabled: true` can auto-enable the feature when no token-budget config is
   present. `use_history_notes_extension` sets
   `history_ingest_requested: true` in turn metadata (and suppresses the
   legacy notes MCP hint bridge, which the bundle does not implement). Direct
   compaction hooks are marked so the automatic session-event listener does
   not run them twice; hook fixture tests cover PreCompact blocking,
   PostCompact stop, and single-run triggers. Goal token-budget automatic
   budget-limit steering is covered by unit tests and a deterministic
   `goal-budget-limit-steering` differential scenario (tool_search ->
   create_goal budget -> token usage -> budget_limit steering). Residual
   differences: async/remote-compaction-v2, native notes/history extension
   tools and the legacy notes MCP `thread_hint` bridge, per-model guidance
   replacement diffs when custom model defaults differ, DSH token-meter
   heuristic deltas near thresholds, and DSH's host compaction lock/error
   semantics. After a
   compaction checkpoint the Codex context plugin re-injects the canonical
   initial context before the next model call after the checkpoint (no new user
   message is required), matching Codex's
   `insert_initial_context_before_last_real_user_or_summary` behavior.
   The replica also emits Codex's `<command_sessions>` developer world-state
   fragment for retained unified exec sessions: it appears only when the
   snapshot changes (`running <ids>`, `exited; poll to collect <ids>`,
   `none`, with `(in use)` markers), matching the golden tty fragment shape.
   The replica retains each emitted fragment with the `call_id` of the tool
   output that triggered the transition and replays fragments immediately after
   that output, matching the interleaving position in
   `codex-golden-tty-requests.jsonl` (fragments with no tool-output anchor
   replay at the end of input).
   Unified exec env now mirrors Codex 0.179.0's v1 shell-snapshot observable
   behavior for Bash and POSIX sh/dash: the snapshot is captured with the
   session shell (resolved from the account passwd entry with bash/sh
   fallbacks, not `$SHELL`), and a per-call `shell` only selects the inner `-c`
   command shell. For `login:true` commands whose workdir matches the
   selection cwd, Bash login capture reads `/etc/profile`, `~/.profile`, and
   (when `BASH_ENV` is unset) `~/.bashrc`; BASH_ENV is read by login Bash
   itself and ENV is ignored. POSIX sh/dash capture reads `/etc/profile`,
   `~/.profile`, and sources `$ENV` via Codex's non-evaluating path-expansion
   helper (supporting `~/`, `$VAR`, `${VAR}`, `${VAR:-default}`, and
   `${PATH%%:*}` forms); dash ignores `BASH_ENV` and non-interactive `sh`
   ignores ENV, so capture handles ENV explicitly. Exported variables overlay
   `UNIFIED_EXEC_ENV` defaults, runtime-owned `CODEX_*` variables are
   re-applied, and the command runs as a non-login `<requested shell> -c`
   (so requested `/bin/sh`, `sh`, and `/bin/dash` run under the session
   snapshot). Other workdirs, unsupported shells, and capture failures keep
   the direct login shell with unified defaults. Snapshot capture runs with
   DSH's scrubbed host environment and filters credential/DSH/non-inheritable
   and runtime names (including Codex's explicit `NON_INHERITABLE_ENV_VARS`
   list), so official credential inheritance and snapshot shell
   functions/aliases (lost across official's inner `exec <shell> -c`) are
   intentional residuals; zsh/fish snapshots are out of scope and unsupported
   shells keep the login fallback. Official's workspace-write network seccomp
   also makes non-login `bash -c` source `~/.bashrc` via `getpeername` `EPERM`
   (and makes a requested `/bin/sh` under Bash-session workspace-write see
   Bash's `~/.bashrc` through the wrapper), which is not replicated.
   The bundle's `codex-compaction` wrapper (src/compaction-entry.js, loaded in
   the preset's isolated compaction group) now aligns automatic compaction
   shape without DSH edits: before calling the engine's public `compactRegion`
   it expands the range to the full non-system surface so the summary input
   covers the complete conversation prefix including the last assistant reply
   (falling back to DSH's range if an expanded edge is unbalanced); it captures
   real user messages newest-first under Codex's 20,000-token carryover budget
   (approx. ceil(UTF-8 bytes / 4), preserving text and dropping non-text
   parts), and the Responses transport replays them after post-compaction
   context re-injection and before the summary item, matching the golden order
   `context -> carryover user -> summary -> new user`. Carryover state is
   rebuilt from durable session events on resume. Manual `/compact` now runs a
   bundle-side transaction through public session APIs (`session.append`,
   `compaction/start`/`summary`/`end`, `user/message` surface replace) using the
   same full-prefix selection and carryover capture; because the bundle cannot
   import DSH's `ManualCompactionError` class without violating the
   no-`@deepseek-ai/*`-import constraint, manual failures carry the same `code`
   field but are generic `Error` instances. Residual differences: carryover
   truncation uses a bundle head/tail marker approximation, and media-only
   carryover is reduced to the text fallback rather than preserving timestamped
   media.
   The replica's own hook bridge implements the Codex `hooks.json` command and
   `mcp_tool` handler subset across `PreToolUse`, `PermissionRequest`,
   `PostToolUse`, `SessionStart`, `SessionEnd`, `UserPromptSubmit`,
   `SubagentStart`, `SubagentStop`, `PreCompact`, `PostCompact`, `Stop`, and
   the observer events `PreModelRequest`, `PostModelRequest`, and `Interrupt`:
   discovery from
   `$CODEX_HOME/hooks.json` and (only after explicit trust via
   `config.hooksTrustProject: true` or `CODEX_REPLICA_TRUST_PROJECT_HOOKS=1`)
   the project `.codex/hooks.json`. Hook trust follows Codex's
   bypass/trusted-hash split, fail-closed at the preset entry: the preset
   bypasses trust only for the literal boolean `hooksBypassTrust: true`
   (omitted, false, or non-boolean values do not bypass). The explicit
   `CODEX_REPLICA_BYPASS_HOOK_TRUST=1` environment opt-in remains available.
   Without bypass, a handler runs only when `hookStates[hook.key]` (key
   `file:<path>:<event_label>:<group>:<handler>`, or matching `config.toml`
   state) carries a matching trusted hash and is not `enabled: false`.
   Preset `hooks: false` or `hooksEnabled: false` disables the hook bridge
   entirely. The bundled preset preserves `enableExecTool: true` and sets
   `hooksBypassTrust: false` (official Codex's default-deny untrusted
   posture); parity fixtures wire the flag explicitly
   (`--dangerously-bypass-hook-trust` maps to `hooksBypassTrust: true`, and
   `hooks-untrusted` sets it false on both sides). Config parsing accepts
   `description` and ignores unknown events;
   prompt/agent handlers are skipped like official discovery (DSH skips them
   silently while official logs a load warning).
   It supports regex/`Bash|apply_patch` matchers plus Codex tool aliases
   (`Write`/`Edit` for `apply_patch`, `Agent` for `spawn_agent`), snake_case
   stdin without trailing newline, `permission_mode` derived from the
   approval policy (`never` -> `bypassPermissions`, otherwise `default`; omitted for
   `PreCompact`/`PostCompact`), `Bash` naming for
   `exec_command`/`write_stdin`, Codex's
   `Command blocked by PreToolUse hook: ...` / `Tool call blocked by ...`
   messages, developer-role hook additional context, `async` hooks that run
   without blocking (concurrency cap 8 per session), `onFailure: "block"` failure
   policy with Codex's failure wording, fail-closed JSON output validation
   (per-event fields, required `hookEventName`, unknown fields/enums and
   non-object `hookSpecificOutput` are rejected; failed/non-zero/timeout hooks
   drop stdout context and `updatedInput`; `systemMessage` parsed), event-aware exit-code 2 handling
   (blocking only for PreToolUse/PostToolUse/UserPromptSubmit/Stop/SubagentStop),
   `includeWorkspaceRoots` workspace roots, and `PreToolUse` `updatedInput`
   argument rewrites validated like Codex's output parser (only with
   `permissionDecision: "allow"`; `exec_command` rewrites `command` to `cmd`,
   `apply_patch` rewrites `command` to `input`, and generic tools accept an
   object `updatedInput` that replaces the arguments; environment selectors
   `environment_id`/`environmentId` must stay unchanged or the call is denied;
   `exec_command`/`apply_patch` missing string `command` deny with an explicit
   message; rewrites are session-keyed `${sessionId}:${callId}`, TTL 5 min,
   capped at 1000, and cleared on deny/post/plumbing paths). `write_stdin`
   skips PreToolUse hooks; completing the original session triggers PostToolUse
   attributed to the original `exec_command` call, while running polls skip
   PostToolUse; failed tools skip PostToolUse.
   UserPromptSubmit runs only for real user messages (no hook/context/source
   messages) and blocks with `{kind:'reject', reason}` in DSH. Stop hooks
   track per-agent `stop_hook_active`, honor `continue:false` (stop), reset
   normally, do not cap repeated blocking continuations (each blocking hook
   contributes one continuation prompt, aggregated into a single steer), and
   steer a user-role `<hook_prompt hook_run_id="...">` fragment via source
   kind `codex-hook-prompt` (XML-escaped; rendered as a user item by the
   transport; `hook_run_id` is `<event-label>:<displayOrder>:<hook-file>`).
   PermissionRequest runs on DSH's `approval/request` waterfall (registered
   with `prepend: true` so it intercepts before the SDK auto-approval
   listener): an `allow` decision returns `allowed-once`, a `deny` returns
   `rejected` and carries the denial message on the request, and no decision
   delegates to `next()`. The payload carries Codex's `tool_name`/`tool_input`
   with no `tool_use_id`: `exec_command` maps to `Bash` with
   `{command, description?, sandbox_permissions?}`, `apply_patch` maps to
   `apply_patch` with `{command: patch}` and matches the `Write`/`Edit`
   aliases, MCP tools keep `mcp__<server>__<tool>` plus raw arguments, and
   `write_stdin` uses raw arguments. Output accepts
   `hookSpecificOutput.decision.behavior` `allow`/`deny` (deny message defaults
   to `PermissionRequest hook denied approval`); exit 2 + stderr denies, exit
   2 without stderr fails; `continue:false`/`stopReason`/`suppressOutput`,
   `updatedInput`/`updatedPermissions`/`interrupt:true` fail closed; any deny
   wins across handlers. For `exec_command` escalation denial DSH formats the
   same model-visible `exec_command failed: CreateProcess { message:
   "Rejected(\"<message>\")" }` error as official. Residuals: only approval
   requests routed through DSH's approval service are covered (DSH's
   `exec_command` escalation, `write_stdin` terminal bypass/drift approval with
   the official PermissionRequest payload, and `apply_patch` approval for
   writes outside writable roots while preserving protected-metadata denial;
   official's managed/guardian checkpoints do not exist in DSH); a denied
   non-`exec_command` approval surfaces DSH's generic tool error rather than
   official's per-tool error text except for the mapped `write_stdin` and
   `apply_patch` paths.
   PreModelRequest/PostModelRequest are dispatched by the Responses transport
   around each sampling and foreground compaction request: Pre runs before
   fetch, Post runs in the stream generator's `finally` (so a sync Post hook
   completes before the next agent step/tool dispatch) and reports
   `completed`/`failed`/`cancelled`, `error`, Codex-shaped `token_usage`
   (`input_tokens`, `cached_input_tokens`, `cache_write_input_tokens`,
   `output_tokens`, `reasoning_output_tokens`, `total_tokens`), and
   `response_id`. The same `request_id` is reused with an incremented
   `attempt_number` when a failed attempt is retried within the same transport
   turn; separate requests get fresh ids; `session_id` is the root session,
   `thread_id` the issuing session, and subagent requests include
   `agent_id`/`agent_type`. These hooks are pure observers: stdout (including
   `continue:false`/`decision:block`/`additionalContext`) is ignored and only
   stderr/exit status affect hook diagnostics. Auxiliary requests
   (`session-title`, `auto-review`, `timeline-report`) skip hooks. Residuals:
   `background_compaction` is never emitted because DSH has no background
   consolidation request; `transcript_path` is DSH's persistence path;
   failed-request `error` text comes from DSH's transport failure chunk and can
   differ from official Codex's error string;
   PostModelRequest MCP `structuredContent.extra_codex_rollout_budget_units`
   has no DSH rollout-budget accounting; the legacy Chat Completions forwarding
   transport is not wired to model request hooks.
   Interrupt is dispatched from DSH's `session/event` `turn/end` listener when
   a root session ends with `reason.kind === 'aborted'` and
   `reason.reason.kind === 'user'`; subagents and non-user aborts skip it, and
   its strict output schema accepts only `systemMessage` (non-JSON/extra fields
   fail). The hook runs after DSH records `turn/end` rather than before
   official's `TurnAborted`, and DSH's compaction-stop path is a command error
   rather than a turn abort, so self-aborted compaction interrupts are not
   emitted; the non-interactive SDK parity harness has no cancel RPC, so
   Interrupt is covered by unit tests and this residual rather than a parity
   scenario.
   `mcp_tool` handlers (`server`, `tool`, `input`, `timeout`, `onFailure`,
   `includeWorkspaceRoots`, `additionalContextLimit`, `statusMessage`; always
   synchronous) are parsed with the same trust/hash gating and executed by
   resolving `mcp__<server>__<tool>` through `ctx.tools` and calling the
   definition's `execute` directly, bypassing DSH's hook pipeline and approval
   flow (matching official's non-recursive MCP hook call). `input` strings
   expand `${path}` placeholders against the hook payload (whole-string
   placeholders preserve JSON types, embedded values serialize non-strings;
   missing paths fail the hook); text content blocks join with `\n` as hook
   stdout, `structuredContent` is preserved on the result, and MCP `isError`
   fails with `MCP tool returned an error: ...`. Residuals: only MCP servers
   registered in DSH are callable (official can start hidden/on-demand-only
   servers); DSH MCP errors may include the host wrapper's RPC text.
   Hook commands run in their own process group with SIGTERM then SIGKILL
   after a 500 ms grace, capture stdout/stderr with `StringDecoder` up to
   1 MiB, write spill files asynchronously with private permissions, clamp
   timeouts to at least 1 s (SessionEnd and Interrupt default to 1 s and cap at
   3 s), and
   are killed when the plugin disposes. `hook/invoked` and `hook/result` events
   are appended with DSH's published payload shape when available. Hook additional
   context is capped at Codex's 2,500-token `DEFAULT_HOOK_OUTPUT_TOKEN_LIMIT`
   (per-hook `additionalContextLimit` overrides it): oversized text is written
   to `<tmp>/hook_outputs/<thread_id>/<uuid>.txt` and replaced with
   `formatted_truncate_text`'s head/tail preview (`Warning: truncated output
   (original token count: N)` + `Total output lines: N` + `…N tokens
   truncated…`) and a `Full hook output saved to: <path>` footer. `SubagentStart`
   runs before `spawn_agent` activation and `SubagentStop` runs on the serial
   `agent/turn-stopping` seam for local subagents; `SessionEnd` runs only for
   root sessions; `PreCompact`/`PostCompact` are driven by the bundle's
   `codex-compaction` wrapper around the compaction service (manual vs auto
   trigger). Codex's own output parser rejects `updatedMCPToolOutput` and
   PreToolUse `permissionDecision: "ask"`, so the replica rejects them too
   (covered by unit tests); prompt/agent hook handlers are unsupported by
   official discovery and skipped.
   Hook payloads now carry Codex-shaped shadow rollout transcripts, per-turn
   UUIDs, session-snapshot environments, and official trust state:
   - `transcript_path` (and `agent_transcript_path` for `SubagentStop`, where
     `transcript_path` is the parent and `agent_transcript_path` the child)
     points at a private shadow JSONL under
     `<hookOutputDir>/<session>/sessions/YYYY/MM/DD/rollout-YYYY-MM-DDTHH-MM-SS-<session>.jsonl`
     (default `<tmp>/hook_outputs`; directories 0700, file 0600, removed on
     `agent/disposed` and plugin dispose). The shadow is rebuilt from DSH's
     live session events (official model `base_instructions` + `{type:'model', model}`
     provenance; `system/message` no longer overrides the model instructions,
     `turn/start` -> `task_started`/`turn_context`/`thread_settings_applied`,
     plus the official initial sequence (developer message with
     `<skills_instructions>` / `<permissions instructions>` / `<tools>`
     deferred namespaces, full `<environment_context>` user message, and a
     `world_state` snapshot whose `collaboration_mode.instructions`,
     `permissions.instructions`, `host_skills.body`, `environments`, `tools`,
     `model_catalog` (`ea1a55de...`), `model_catalog_change` (`1249afa3...`),
     and `agents_md` match official; AGENTS.md discovery follows official's
     initial grouping — the first full `world_state` omits `agents_md` and
     `environments`, and a combined AGENTS.md + `<environment_context>` user
     message plus a `world_state` patch are emitted at the pre-model boundary),
     DSH compaction summary/checkpoint/end events ->
     complete official-shaped `compacted` records (`message`, non-null
     `replacement_history`/`replacement_history_metadata`, `retained_context`,
     `window_number`, `first_window_id`/`previous_window_id`/`window_id`,
     `compaction_response_id`, `latest_token_usage_record`, `resume_metadata`)
     for manual, auto, and token-budget rollover compaction (checkpoint
     messages are not emitted as ordinary user response items; the compaction
     summary response is recorded as an assistant response item; compaction
     marker hooks are deduplicated so direct wrapper hooks do not double-fire),
     `user/message`/`assistant/message`/`tool/result` -> official
     `response_item` message/reasoning/function_call/custom_tool_call and
     function/custom_tool_call_output entries, DSH relay
     `agent-message` user prompts unwrapped to the Codex payload, native
     `tool_search_call`/`tool_search_output` entries (the full official
     namespace/function `tools` payload is rebuilt from the matched deferred
     tool names and session request-header tool definitions via the shared
     `src/tool-search-output.js` builder), `assistant/message` usage ->
     `token_usage_record`/`token_count`, `turn/end` -> `task_complete`) plus
     the just-completed response output at `PostModelRequest` time (because DSH
     appends `assistant/message` only after the stream generator returns).
     Completed response IDs are retained per turn in completion order so later
     `token_usage_record` rows carry the official `response_id`. This
     reproduces official snapshot timing: `UserPromptSubmit` lacks the user
     prompt, `PreModelRequest` includes it, `PostToolUse` lacks the current
     tool output, `Stop` lacks `task_complete`, and `SessionEnd` includes it;
     `hooks-transcript` compares filtered response items, task-complete timing,
     turn-id relationships, rollout path shape, 0600 privacy, and exact initial
     developer/environment/world_state/base_instructions fields across
     exec_command + apply_patch + reasoning + final message; `hooks-transcript-rich`
     adds AGENTS.md world_state grouping and full `tool_search_output.tools`
     equality; `shadow-compaction-{auto,manual,token-budget,post-turn,mid-turn,
     comp-hash-change,model-downshift}` and
     `shadow-token-budget-{auto-reset,tool-output-rollover}` assert canonical
     compacted records (IDs/sequences normalized, structure/relationships and
     all deterministic text/usage/model fields strict), PreCompact/PostCompact
     response items, and `item_completed` event rows (including
     ContextCompaction and CommandExecution); `shadow-token-budget-fallback-
     reminder` asserts the non-compacting token-budget path (no compacted
     record, tool-output `thread_hint` context, `context_window` world_state,
     reminder/fallback developer notices, line-level ordering at initial/final
     snapshots, and item_completed). `shadow-model-switch-rlite` asserts RLite
     initial `additional_tools` response item (digest/namespace/tool list),
     separate initial developer response items for model
     instructions/skills/role/mode, `internal_chat_message_metadata_passthrough`
     kinds/provenance, initial world_state exact 21 keys and all 15
     `top_level_tools` SHA-1 declaration hashes, per-snapshot line sequence,
     resumed SessionStart model-switch developer items (18288/2160/271 with
     `model.instructions`/role/mode kinds), model-switch world_state patch,
     per-turn `turn_context` model/`comp_hash` history, response items, and
     base_instructions provenance across cold resume.
     `shadow-model-switch-classic` points `$CODEX_HOME/config.toml` at the
     official `model_catalog_json` fixture and asserts the 21299-character
     custom template `base_instructions`, catalog change hash `ac203c…`,
     classic world_state/patch, per-snapshot `<model_switch>` developer
     item/metadata, line sequence, and base_instructions provenance across cold
     resume. Model tracking uses DSH `model/selection` events; RLite
     `world_state.model` is the official `{model, instructions}` hash object
     with `multi_agent_mode`/`multi_agent_usage_hint` and model-switch patches;
     `turn_context` carries `comp_hash`. Compaction response IDs are persisted
     atomically to an owner-only `.state/compaction-response-ids/<session>.json`
     sidecar outside the SessionEnd-cleaned session directory so cold-resumed
     processes rebuild historical compacted records; duplicate completion
     events in one stream record at most one ID/window advance. Hooks-transcript
     parity now asserts the complete rollout `line_sequence`, including
     `token_usage_record`/`token_count` placement after pending tool results,
     PreToolUse/PostToolUse item-completion timing, Reasoning and FileChange
     `item_completed` rows; summary-compaction parity asserts the final
     line sequence through ContextCompaction (auto/manual synthetic turns and
     the duplicated start/recompute token_count rows). Residuals: the shadow is
     schema/conversation-equivalent, not byte-identical (token-budget
     rollover/no-summary snapshots still differ in initial developer-message
     placement and early tool-output ordering; token-budget reminder/fallback
     notices are only materialized once
     DSH emits them in the next pre-step, so intermediate cold-resume snapshots
     lack the notices/context that the final rebuilt SessionEnd transcript
     matches; RLite classic→RLite compaction uses the legacy RLite surface
     matching official; official 0.179.0 has no top-level
     `compacted.context_window_id` — window identity is represented by
     `first_window_id`/`previous_window_id`/`window_id` and token-budget
     `context_window` messages; the host-private path prefix differs; official
     rollout files persist while the shadow is cleaned up; the child shadow
     emits the initial context before child events exist but its policy/model
     come from the parent/session defaults at `SubagentStart` time).
   - `turn_id` is a time-ordered UUIDv7 derived from the durable DSH
     `turn/start` timestamp (deterministic random bits per session/turn for
     cross-process resume stability) shared by lifecycle/tool/model-request hooks
     and the transcript's `turn_context`; the Responses transport adopts the
     same UUID when opening or switching a turn (including pre-turn compaction)
     so `PreModelRequest`/`PostModelRequest`, tool hooks, `Stop`, `Interrupt`,
     and transcript `turn_context.turn_id` agree within a turn and remain
     stable across resume. `SubagentStart` uses the child's first-turn UUID
     (matching the child rollout's `turn_context`) and `SubagentStop` the child
     turn UUID; `SessionStart`/`SessionEnd` omit
     `turn_id` on both sides. Standalone manual compaction binds one fresh UUID
     before PreCompact and uses it for PreCompact/PostCompact, the compaction
     model request (`PreModelRequest`/`PostModelRequest` and turn metadata),
     and a synthetic shadow `turn_context`; multiple manual compactions keep
     ordered synthetic contexts; the UUID timestamp prefix is the durable turn
     start time.
   - Hook child environments are captured from a session-start snapshot at
     `registerHooks` (like official `Hooks::new`) and replay official's
     non-inheritable filter (`CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN`). The default
     `hooksEnvMode: "scrubbed"` keeps DSH's security boundary: names matching
     `KEY`/`PASSWORD`/`SECRET`/`TOKEN` and `DSH_*` variables are omitted
     (so `hooks-env` still asserts the documented `MOCK_API_KEY` residual)
     while non-sensitive `CODEX_*`, `PATH`, `HOME`, locale, proxy, and git
     variables match official. `hooksEnvMode: "official"` opts into official
     exact replay (all snapshot credentials and `DSH_*` included, only
     non-inheritable names filtered); `hooks-env-exact` verifies selected
     environment keys including `MOCK_API_KEY`, `DSH_HOME`, locale, proxy, and
     normalized `PATH` against official. Residuals: shell-generated
     `PWD`/`SHLVL`/`_` and official CLI helper entries in `PATH` are host/shell
     artifacts; official may add a few host variables (for example
     `DEBUGINFOD_URLS`, `XDG_DATA_DIRS`) absent from the DSH snapshot.
   - Hook trust keys/hashes now match official Codex: key
     `<absolute hooks.json>:<event_snake>:<group>:<handler>` and hash
     `sha256` of sorted-JSON normalized identity
     `{event_name, matcher?, hooks:[{type,command|server/tool/input,timeout,
     async?,statusMessage?,onFailure?,includeWorkspaceRoots?,
     additionalContextLimit?}]}` with official timeout/limit normalization
     (validated against official `app-server` `hooks/list` current hashes).
     `loadHooksConfig` reads `$CODEX_HOME/config.toml` `[hooks.state."<key>"]`
     (nested table or `[hooks.state]` inline table) `enabled` and
     `trusted_hash`/`trusted_content_hash`; malformed entries are ignored, `enabled:false` disables
     even under bypass trust, and config.toml changes invalidate the
     registerHooks cache. Legacy DSH `file:` keys and the previous DSH JSON
     identity hash are still accepted via `hookStates`/`hook.key`/
     `hook.legacyHash`. `hooks-trust-config` runs both sides with
     `hooksBypassTrust: false` and a trusted `config.toml` entry, verifying the
     trusted hook injects context while an untrusted sibling does not.
     Discovery now models Codex's readable config layers and origins:
     - TOML hook declarations (`[[hooks.<Event>]]` / `[[hooks.<Event>.hooks]]`
       and inline arrays/tables) from the system config (`/etc/codex/config.toml`,
       managed), user `$CODEX_HOME/config.toml`, project `.codex/config.toml`
       (only with `hooksTrustProject`), and legacy
       `/etc/codex/managed_config.toml` (managed), alongside each layer's
       `hooks.json` (JSON hooks processed before TOML hooks within a layer,
       matching official order). Managed hooks from
       `/etc/codex/requirements.toml` (`[hooks] managed_dir` + flattened event
       tables) are prepended, always enabled/trusted even when user state says
       `enabled:false`, and `allow_managed_hooks_only` skips user/project/plugin
       layers while keeping managed system/requirements layers.
     - Enabled Codex plugin hook bundles from `$CODEX_HOME/plugins/cache` +
       `[plugins."<id>"] enabled=true`: file or inline manifest `hooks`,
       official plugin keys `<plugin_id>:<source_relative_path>:<event>:<group>:<handler>`,
       plugin `declaration_hash/content_hash` (`currentHash`), official bundle
       fingerprint (`codex-plugin-bundle-v1`, ignoring `__pycache__`/`.venv`/
       `*.pyc`/`*.egg-info`, verified byte-for-byte against official
       `hooks/list`), `trusted_content_hash`/legacy `.hook-trust` baseline
       migration, and `PLUGIN_ROOT`/`CLAUDE_PLUGIN_ROOT`/`PLUGIN_DATA`/
       `CLAUDE_PLUGIN_DATA` hook env.
     - `discoverHooks()` exposes per-handler origin metadata (`hook.hookSource`,
       `hook.isManaged`, `hook.origin.{layer,source,sourcePath,pluginId}`,
       `hook.layerOrder`, `hook.trustStatus`, `hook.enabled`, `hook.allowed`,
       `hook.displayOrder`, `hook.stateOrigins`, and discovered `layers` with
       `enabled`/`disabledReason` such as `project_not_trusted`,
       `profile_not_selected`, `missing_profile_config`, `managed_dir_conflict`,
       and `disabled_by_allow_managed_hooks_only`). Session-flag TOML hooks
       (`sessionFlagsToml` / `sessionFlags`, key/source path
       `/<session-flags>/config.toml`, hook source `session_flags`) and
       profile-specific user layers (`codexProfile` →
       `$CODEX_HOME/<profile>.config.toml`, including its `[hooks.state]`
       merged above base user config and below session flags) are modeled.
       Requirements layers accept an explicit low-to-high `requirementsLayers`
       stack: hook events append high-priority-first, `allow_managed_hooks_only`
       follows scalar precedence, and conflicting active `managed_dir` values
       fail closed (managed hooks skipped with a warning). `hooks-toml-config` verifies TOML
       declarations + trusted-hash execution without bypass; `hooks-plugin-layer`
       verifies plugin discovery/env/context; `hooks-plugin-mcp` verifies a
       plugin `mcp_tool` hook against a Codex `[mcp_servers.*]` stdio server,
       config env, and bundle-side plugin env injection; `hooks-session-flags`
       and `hooks-profile-config` verify session-flag and profile user layers;
       `hooks-subagent` verifies SubagentStart/SubagentStop parent/child shadow
       transcripts.
     - Shadow rollout initial context matches official Codex: `session_meta`,
       `task_started`, initial developer message (`<skills_instructions>`,
       `<permissions instructions>`, `<tools>` deferred namespaces),
       full `<environment_context>` user message, `world_state` snapshot
       (deterministic `WorldStateHash` fragment hashes, host skills body,
       environments, permissions, tools), `turn_context`, and
       `thread_settings_applied`. DSH `compaction/summary`/`compaction/end`
       checkpoint events map to official `compacted` records (message and
       `latest_token_usage_record`; remaining optional fields null), and
       standalone manual compaction binds one fresh turn UUID used by
       PreCompact/PostCompact, model-request hooks, and a synthetic shadow
       `turn_context`.
     Residuals: only bundle-readable local layers are read (no cloud-managed
     enterprise requirements bundles, MDM/macOS managed preferences, or
     packaged defaults); explicit multi-layer requirements composition is
     exposed via options rather than automatic cloud/MDM readers; the TOML
     reader supports the hook/plugin/MCP-server subset (no multiline/triple-
     quoted strings); plugin
     cache resolution picks the last sorted cached version and does not model
     DSH/Codex installed-marketplace metadata, bundled allowlisted cleanup hooks,
     app-connector hook special cases, or execution-time cancellation-bounded
     content fingerprints; legacy `file:` keys/old DSH hashes remain accepted.
     Plugin MCP hooks get plugin env only when the server is readable from
     Codex `[mcp_servers.*]` (bundle-owned stdio client); plugin MCP hooks
     targeting DSH host-configured MCP servers fall back to the host tool
     connection and cannot inject per-call plugin env (documented residual).
     `world_state.model_catalog` / `model_catalog_change` are null because DSH
     has no official model-catalog asset hash; `compacted` records leave
     `replacement_history`, `replacement_history_metadata`, `retained_context`,
     `window_number`/window IDs, `compaction_response_id`, and `resume_metadata`
     null; shadow `agents_md` remains `{}` (official world-state AGENTS.md
     summary not reconstructed); DSH hook env mode remains scrubbed by default
     vs opt-in official replay.
   - `PreModelRequest`/`PostModelRequest` MCP `structuredContent.
     extra_codex_rollout_budget_units` is validated and summed per official
     rules (billable only for completed or failed-with-usage Post hooks;
     successful hooks only; invalid non-object/non-number/negative/NaN values
     reported; overflow detected) and exposed as `outcome.hookCharge`.
     `Feature::RolloutBudget` is `under development` with default false (official
     `codex features list`; config validation requires `limit_tokens` xor
     `limit_budget` plus `reminder_at_remaining_tokens`), and its host account
     is stateful across root/child threads: it records provider
     `codex_rollout_budget_units` + hook units weighted from provider usage
     (`core/src/agent/control/budget.rs`, `core/src/session/rollout_budget.rs`),
     injects the developer `<rollout_budget>You have N weighted tokens left in
     the shared session token budget.</rollout_budget>` reminder
     (`core/src/context/rollout_budget.rs`), checks before sampling
     (`hook_runtime/sampling.rs`), turn admission (`session/turn_input.rs`),
     tool start (`rollout budget exhausted`) and compaction/guardian accounting.
     DSH has no shared host rollout-budget account, provider
     `codex_rollout_budget_units` usage plumbing, reminder injection, turn
     admission, or tool-dispatch gate; bundle hooks can only validate/surface
     hook charges, so this is documented as host-only (would require host
     runtime support, not a hooks bridge feature). Likewise
     `Feature::AsyncCompaction` is `under development` with default false;
     official background compaction (`SamplingKind::BackgroundCompaction` in
     `compact_remote_v2.rs`/`session/async_compaction.rs`) is not emitted by
     DSH's synchronous compaction pipeline and is retained as a host-only
     residual rather than synthesizing a fake model request.
   History tool-output pruning is aligned with Codex's live-history policy:
   gpt-5.5's `truncation_policy` is 10,000 tokens
   (models-manager/models.json), Codex multiplies it by the 1.2 serialization
   allowance (utils/output-truncation/src/lib.rs:50-52,
   context_manager/history.rs:911-920), and the transport truncates
   function/custom outputs at 12,000 tokens with the same `…N tokens truncated…`
   head/tail marker. The remaining Codex loop features are upstream
   default-disabled experimental features, so their absence is the default
   gpt-5.5 shape: `Feature::TokenBudget` and `Feature::ContextManagement` are
   `UnderDevelopment` with `default_enabled: false`
   (codex-rs/features/src/lib.rs:2576-2581), and token-budget activation
   additionally requires an eligible ChatGPT plan and Codex backend routes
   (codex-rs/core/src/session/token_budget.rs:15-42);
   `Feature::RequestPermissionsTool` is likewise `UnderDevelopment` /
   `default_enabled: false` (codex-rs/features/src/lib.rs:1740-1745) and its
   tool is only registered when enabled (codex-rs/core/src/tools/spec_plan.rs:1704-1710),
   with grants flowing through the Codex app-server `request_permissions`
   protocol. Skills instructions are implemented (`skillsInstructions`);
   Codex apps/plugins world-state sections are only emitted when Codex
   apps/plugins are configured and are absent from the default golden requests
   (`apps_instructions`/`plugins_instructions` occur 0 times in
   `docs/evidence/*.jsonl`), and DSH has no Codex apps/plugins source to
   mirror. The bundle implements the experimental token-budget live flow
   (`new_context`/`get_context_remaining` tools, `<context_window>`/guidance/
   reminder/fallback injection, `new_context`/manual/auto window resets, and
   `body_after_prefix`) behind explicit config so it remains off by default
   like upstream; apps/plugins sections and `request_permissions` remain
   upstream-gated and need the corresponding Codex auth/model-config and client
   grant protocols rather than a default-on bundle change.
   The continued strict pass re-audited these feature gates and kept the same
   ruling: default-off experimental surfaces are not simulated without their
   host state/protocol (current-time clock state, permission grants, shared
   rollout budget, background sampler, memory storage, or notes/history
   extensions); `TokenBudget` stays explicit-config only. Default golden
   requests therefore continue to match the gpt-5.5 default feature set.
   Compaction requests now match Codex's local compaction shape: `tools: []`,
   `parallel_tool_calls: false`, `request_kind: "compaction"` with
   `compaction: {trigger:"manual", reason:"user_requested",
   implementation:"responses", phase:"standalone_turn",
   strategy:"memento"}`, the compaction prompt item omits a response-item id,
   manual standalone compaction omits `turn_trigger` and allocates a fresh
   standalone turn id/root turn id, and the context window advances
   (`window_id` `:0` → `:1`, fresh `context_window_id`) for the next turn.
   Manual `/compact` resolves `tokenMeter`/`sessions` through `ctx.get(...)`
   so the bundle-side transaction runs under DSH 0.3.0-rc.3 without extra
   plugin injects. `client_metadata` now also carries the git `workspaces`
   snapshot (root, sanitized fetch remotes, HEAD commit, `has_changes` on
   turns and compaction requests), keeps `turn_id` stable across tool-call
   follow-ups, and starts a fresh `turn_id`/`root_turn_id` per user turn. The `update_plan` tool
   exists but is off by default to match Codex's `gpt-5.5` profile; enable it
   with `enableUpdatePlan: true` in the preset plugin config.
5. **`request_user_input` response shape** now follows Codex's
   `RequestUserInputResponse`: `{ answers: { <question_id>: { answers:
   ["<selected label>", "user_note: <custom>"] } } }` (verified end-to-end
   with WorkBuddy).
6. **`exec_command` execution semantics**: `tty: true` allocates a real PTY
   through util-linux `script` (interactive `write_stdin` input, echo/CRLF
   output, Ctrl+C exits with code 1 like Codex); `tty: false` uses pipes with
   stdin closed, so `write_stdin` returns Codex's `stdin is closed for this
   session; rerun exec_command with tty=true to keep stdin open`. Unknown
   session ids return `write_stdin failed: Unknown process id N`; session ids
   are checked strictly against the caller's session. Exec sessions are capped
   at 64 active sessions, snapshots include at most 16 ids plus `... and N
   omitted`, pending output is capped at 1 MiB, and chunk ids use 6 hex chars.
   `src/policy.js` resolves the DSH sandbox/approval policy and enforces path
   permissions on `apply_patch`/`view_image`; `exec_command` confines through
   `ctx.sandbox.confine` when mounted and fails closed with
   `SANDBOX_UNAVAILABLE` when it is not, rather than running unconfined. The
   `sandbox_permissions` argument can request an escalation through DSH's
   approval seam.
   Protected metadata paths (`.git`, `.agents`, `.codex`, `.aws`) are
   enforced by the bundle tool layer for `apply_patch` with canonical path
   checks covering add/update/move/delete, symlinks and dangling symlinks,
   relative paths, case variants, and parent-is-file edges; the rendered
   Codex permission profile lists them read-only. For host-local
   `exec_command` under `workspace-write`, the bundle
   post-processes the `ctx.sandbox.confine` argv when it matches DSH's Linux
   bwrap profile (`src/exec-carveout.js`): existing metadata directories and
   non-empty files are remounted with `--ro-bind`, existing empty regular
   metadata files are bound to a temporary mode-600 empty file (matching
   official's 600 display), existing empty directories and absent paths get
   read-only `--perms 555 --tmpfs ... --remount-ro ...` masks, `/tmp`
   metadata gets ephemeral read-only masks, and a `.git` gitfile's existing
   gitdir target is carved out as well. Registry markers record the synthetic
   path and inode, coordinate concurrent runs, and are removed after the last
   concurrent child exits; stale locks, dead-owner markers, synthetic mount
   points, and temporary empty-file sources are reclaimed at the next launch.
   Legacy plain-text markers carry no path/inode; startup retains them as
   hash-keyed tombstones, and a later carveout plan for the matching path
   cleans the leftover empty synthetic directory only when no live marker
   exists. Live/concurrent markers (including unrecognized marker contents)
   and non-empty or repurposed targets are preserved; unmatched legacy
   tombstones remain until that path is reused.
   Symlinked metadata paths and gitfile gitdir symlink chains fail closed
   before spawn with official root-sorted/name-order error paths and tool-result
   shape. Workspace or additional root `/` fails closed with official's
   `bwrap: Can't mkdir /.git: Permission denied` tool output when a root
   metadata path is missing; when all four root metadata paths already exist,
   existing directories/files are carved out with `--ro-bind`, empty root
   metadata directories get the `--perms 555 --tmpfs ...` mask, and `/tmp` is
   protected as a host-backed writable root (root `/` parity covers the
   missing-path official error; a fake-root unit test covers existing entries).
   On Linux, the bwrap adapter parses the full bwrap 0.11.1 option grammar and
   preserves extra known bwrap options and same-path writable root binds, so
   custom hardening such as `--unshare-ipc`, `--ro-bind`, `--setenv`, or an
   extra `--bind` root keeps working and extra roots receive carveouts.
   Unknown bwrap options, remapped/device writable binds, non-`/tmp` tmpfs,
   non-`/dev` dev mounts, unmodeled writable file/overlay/args options, and
   layouts missing `--ro-bind / /`, writable roots, or `--tmpfs /tmp` fail
   closed with an explicit error instead of dropping parameters. When DSH
   returns a Landlock runner, the fallback parses `--ro`/`--rw` grants
   strictly: read-only grants are covered by the read-only root bind, extra
   read-write directory/file grants are preserved via binds and directory
   roots receive carveouts, and missing `/tmp`/policy-root grants, relative or
   symlink grants, or unknown Landlock options fail closed; the rebuilt
   profile is probed with bwrap before use. Non-Linux runners (Seatbelt,
   Windows ACL) and arbitrary non-Landlock/non-bwrap runners still pass
   through unchanged and retain the metadata-write residual; custom runner
   prefixes before a recognized DSH bwrap profile are preserved, while a
   bwrap-like argv with no recognizable profile fails closed.
   The `exec-carveout` differential scenario covers absent/existing metadata,
   existing empty files and existing empty directories, a workdir subdirectory,
   nested and sibling additional writable roots, and `/tmp` metadata;
   `exec-carveout-readonly` covers read-only mode; `exec-carveout-root` covers
   the `/` additional-root boundary; and `exec-carveout-symlink` covers
   multi-root symlink error ordering, all with strict body/headers/key-order
   parity. The login-shell snapshot capture uses the same post-processed
   confinement and cleanup. `resolvePolicy` forwards
   `networkAccess` (`enabled`/`restricted`) when supplied and
   `permissionTextFor` renders the matching Codex template; DSH's current
   sandbox policy exposes no network field and its bwrap profile leaves
   network unconfined, so "Network access is restricted" text is advisory
   until the host enforces network confinement.
   Code Mode cells are keyed by `(sessionKey, cellId)` and registered as
   pending at creation, so `wait`/terminate/dispose/agent disposal isolate
   sessions with equal numeric cell ids and terminate in-flight children
   before they can yield or register. `wait` wakes on calling-signal abort
   with an `AbortError`. A detached grandchild watchdog kills the Code Mode
   child if the DSH parent dies while the script is spinning in a synchronous
   loop; no wall-clock timeout is added (cell lifetime follows Codex's
   explicit wait/terminate/dispose model).
7. **Differential mock-gateway verification**: `scripts/codex-official-parity.js`
   runs the official Codex 0.179.0 CLI and the Codex Replica against identical
   deterministic Responses fixtures in the same isolated workspace/HOME/
   `CODEX_HOME` (including shared `installation_id`; work roots are created
   under a `.git`-free temp base with
   isolated `TMPDIR`/`XDG_*`). The official CLI is invoked with
   `features.plugins=false` so plugin sync cannot access the network, and child
   processes run in their own process group with finally/timeout/SIGINT/SIGTERM
   cleanup. Parity compares parsed request-body values, functional HTTP headers,
   and strict JSON key-order/raw `x-codex-turn-metadata` serialization by default
   (`client_metadata` map order is exempt because official Codex serializes it
   from a Rust HashMap; disable strict key order with `--no-strict-key-order`).
   Header IDs use the same placeholder table as `client_metadata` and are
   validated against it; transport framing (`host`/`content-length`) is
   consistency-checked while the known DSH fetch-layer extras
   (`accept-language`, `connection`, `sec-fetch-mode`) are exempted. Only opaque
   generated item IDs, session/thread/turn/window IDs (shape- and
   derived-window-validated, with placeholders correlated across requests),
   numeric `turn_started_at_unix_ms` timestamps, runtime tool-output `Chunk ID`/
   `Wall time`/`Process running with session ID`/`<command_sessions>` session-ID
   tokens, and multi-agent opaque JSON fields are canonicalized; omitted counts,
   cell IDs, and all other strings/structures are compared verbatim. Multi-agent
   scenarios retain prefix-only opaque item-ID normalization for concurrent
   child/notification requests; unordered request matching uses per-request
   placeholder probes before shared-state canonicalization in the matched
   official order, so scheduler-dependent parent/child arrival order cannot
   shift placeholder numbering. The warm follow-up and auto-compaction scenarios
   explicitly assert official `history_initialization: "cold_resume"` and map it
   to DSH warm `"new"`; the separate `cold-resume` scenario resumes DSH in a new
   process and requires `"cold_resume"` on both sides. Covered scenarios include
   gpt-5.5 and gpt-6.3-astra baselines, scripted classic/RLite tool chains
   (`exec_command`, reasoning replay, custom `apply_patch`, native
   `tool_search`, RLite `exec` nested tools, `list_agent_models`, `sleep`,
   user follow-up turns, cold resume, error paths, view_image/user images,
   custom/repo/system skills, skills discovery/ancestor roots,
   `--scenario system-skills` (recreates a clean `CODEX_HOME` for DSH, keeping
   only `installation_id`, so DSH must install the bundled system skills itself
   before rendering `<skills_instructions>`), Code Mode
   yield_control cells, `notify`, `--scenario rlite-alltools` (full
   `JSON.stringify(ALL_TOOLS)` metadata), `--scenario rlite-alltools-skills`
   (official `pathless_host_skills` vs DSH `pathlessHostSkills`: dynamic exec
   description, pathless host skills catalog and ALL_TOOLS entries),
   `--scenario rlite-alltools-skills-structured` (same with
   `code_mode_all_tools_schema`), `--scenario rlite-host-skills` (CODEX_HOME
   host-only `skills.list`/`skills.read` outputs and error paths),
   `--scenario rlite-host-skills-roots` (official host roots, visibility,
   duplicates/read locators and prompt rows),
   `--scenario rlite-host-skills-pagination` (list/read cursor fingerprints,
   512 KiB budgets and UTF-8 boundaries), `--scenario rlite-host-skills-plugin`
   (plugin cache metadata/namespace/filter/read), `--scenario
   rlite-host-skills-ancestors` (subdirectory ancestor project roots/duplicates),
   `--scenario rlite-host-skills-project-config` (trusted project bundled/plugin
   overrides), `--scenario rlite-host-skills-plugin-edges` (semver version
   selection and ambiguous plugin filters), `--scenario
   rlite-host-skills-persisted-trust` (persisted project trust records without
   DSH trust switch), `--scenario rlite-host-skills-plugin-formats` (plugin
   manifest fallback/Agent Plugin formats, migration roots, `local` version
   preference, remote metadata/auth eligibility), `--scenario
   rlite-host-skills-classic-direct` (classic direct response budget and
   namespace tool order), multi-agent
   lifecycle/notification flows
   (including V2 `list_agents`, queue-only `send_message`/`followup_task`
   MESSAGE/NEW_TASK flows, encrypted vs plaintext `encrypted_function_args`,
   `fork_turns: "none"` child tool pruning, `interrupt_agent` + post-interrupt
   follow-up with aborted-tool/`<turn_aborted>` history, two-child ordering and
   `path_prefix`, and classic `resume_agent` restoration),
   `--scenario review` (`codex exec review --uncommitted/--base main/--commit
   <sha> [--title]/custom` vs the matching `/codex-review` invocation in
   deterministic git workspaces, plus `reviewModel` override scenarios with
   defaulted and adjusted reasoning effort, official synthetic fallback for
   unmatched slugs, namespaced-suffix matching, prefix matching, and
   namespace+prefix/leading/trailing-space combinations, plus special base
   branch (`release/v1.0-rc+1`), special commit title characters, flags after a
   positional prompt, and `--` prompt termination, canonicalizing parent
   thread/turn IDs and headers), `--scenario
   compaction-auto` (official `exec` + `exec
   resume --last` pre-turn auto compaction vs DSH two-turn pressure
   compaction), `--scenario compaction-manual` (official app-server
   `thread/compact/start` vs DSH `/compact`), `--scenario compaction-mid-turn`
   (usage-driven tool-continuation compaction), `--scenario compaction-post-turn`
   (explicit post-turn threshold with cold-resume follow-up),
   `--scenario compaction-comp-hash-change` (classic->RLite comp_hash switch),
   `--scenario compaction-model-downshift` (same comp_hash 500k->272k model
   switch with server usage above the new limit),
   `--scenario model-switch-classic` (gpt-5.5 -> gpt-5.5-alt non-compacting
   classic `<model_switch>`; uses the self-contained
   `scripts/fixtures/models-catalog-gpt-5.5.json` catalog fixture),
   `--scenario model-switch-rlite` (gpt-6.2-sol -> gpt-6.3-astra
   non-compacting `<model_instructions>` + role/mode diff),
   `--scenario compaction-selected-effort` (explicit high effort summarization),
   `--scenario compaction-model-switch-effort` (omitted-effort downshift uses
   the previous model's middle supported effort),
   `--scenario compaction-cross-process-comp-hash` (same-slug catalog
   `comp_hash` mutation across cold resume), `--scenario
   compaction-body-after-prefix` and `--scenario
   compaction-body-after-prefix-below` (`body_after_prefix` prefill baseline
   trigger and no-trigger), `--scenario token-budget-classic` (initial
   `<context_window>`, guidance, and tool surface),
   `--scenario token-budget-get-remaining` (`get_context_remaining` result),
   `--scenario token-budget-reminder` (one-shot reminder across cold resume),
   `--scenario token-budget-fallback` (buffered fallback prompt),
   `--scenario token-budget-pre-turn-reset` (cold-resume pre-turn fresh window),
   `--scenario token-budget-new-context` (`new_context` window reset and
   follow-up tool), `--scenario token-budget-auto-reset` (mid-turn buffered
   limit reset), `--scenario token-budget-body-after-prefix` (live
   body-after-prefix remaining tokens), `--scenario token-budget-rlite` (RLite
   tools, guidance, and context window), `--scenario token-budget-tool-output`
   (`context_window_as_tool_output` FunctionCallOutput), `--scenario
   token-budget-manual-compaction` (manual `/compact` local window reset),
   `--scenario token-budget-model-defaults` (model-owned defaults guidance,
   reminder, and fallback across cold resume), `--scenario
   token-budget-history-notes` (`history_ingest_requested` metadata),
   `--scenario token-budget-rlite-code-mode` (Code Mode
   `get_context_remaining` object result), `--scenario
   token-budget-rlite-new-context` (RLite `new_context` reset), `--scenario
   token-budget-tool-output-rollover` (tool-output context rollover), `--scenario
   token-budget-fallback-reminder` (tool-output context plus reminder+fallback
   ordering), `--scenario goal-budget-limit-steering` (goal token-budget
   automatic budget_limit steering), and a deterministic multi-query
   `tool_search` chain), plus the exec-environment scenarios (`tty`,
   `tty-env`, `tty-parallel`, `tty-shell-env`) covering unified-exec PTY
   sessions, env probes, parallel sessions, and login-shell snapshot env
   restoration under a non-fixed host locale with requested `sh`/`dash`
   command shells and selection-cwd fallback, dynamic session-ID/CODEX env
   placeholder normalization, and `{{match.N}}` fixture matching, plus the
   hooks scenarios
   (`--scenario hooks` or individual `hooks-context`, `hooks-deny`,
   `hooks-rewrite`, `hooks-postblock`, `hooks-stop`, `hooks-untrusted`,
   `hooks-config-compat`, `hooks-rewrite-image`, `hooks-env`,
   `hooks-model-request`, `hooks-permission-allow`,
   `hooks-permission-deny`, `hooks-mcp-tool`, `hooks-transcript`,
   `hooks-env-exact`, `hooks-trust-config`, `hooks-toml-config`,
   `hooks-plugin-layer`, `hooks-plugin-mcp`, `hooks-session-flags`,
   `hooks-profile-config`, `hooks-subagent`) covering
   model-visible hook additional context, deny, `updatedInput` rewrites
   (`exec_command` and `view_image`), post-tool blocking, Stop continuation,
   config compatibility, hook cwd/environment probes, Pre/PostModelRequest
   observer payloads (two model requests, request/turn/response IDs,
   token usage, ignored control output), PermissionRequest approval allow and
   deny (payload, no `tool_use_id`, model-visible tool result), and `mcp_tool`
   hook handlers (placeholder expansion, mock MCP server call log, model-visible
   context and block output), shadow rollout transcript semantics/timing/turn
   IDs/0600 privacy (including strict initial developer message parts, full
   environment context, and `world_state` snapshot/keys/hash parity),
   official-mode hook environment replay, and
   `config.toml` `[hooks.state]` trusted-hash execution, TOML hook
   declarations with trusted-hash execution, Codex plugin hook bundles with
   official hashes/plugin env, plugin MCP hooks (official MCP server call,
   config env, and bundle-side `PLUGIN_ROOT`/`PLUGIN_DATA` injection), `-c`
   session-flag TOML hooks (`/<session-flags>/config.toml`), profile-specific
   user config layers (`--profile work` / `codexProfile: "work"` with profile
   `[hooks.state]` trusted hash), and SubagentStart/SubagentStop parent/child
   shadow transcripts. Hook scenarios pass
   official `--dangerously-bypass-hook-trust` for trusted fixtures and wire the
   replica preset's `hooksBypassTrust`/`hookStates` (setting
   `hooksBypassTrust: false` for `hooks-untrusted`), and also validate captured
   `hook-log.jsonl` event sequences (and `stop-count`) so a scenario cannot
   pass by skipping hooks on both sides; `hooks-env` compares hook cwd/payload/
   environment probes and asserts the documented `MOCK_API_KEY` scrub residual;
   `hooks-env-exact` sets `hooksEnvMode: "official"` and compares selected
   snapshot keys (including `MOCK_API_KEY`, `DSH_HOME`, locale/proxy, and
   normalized `PATH`); `hooks-transcript` compares filtered rollout
   `response_item` sequences, `task_complete` timing, UUID `turn_id`/transcript
   `turn_context` agreement, transcript privacy, and exact initial
   developer-message / environment-context / `world_state` fields (only the
   official model-catalog hashes are excluded); `hooks-trust-config` runs
   without bypass trust and validates `config.toml` `[hooks.state]` trusted
   hash injection and untrusted-sibling skip on both sides;
   `hooks-toml-config` declares hooks in `config.toml` (TOML) and validates
   trusted-hash execution on both sides without bypass; `hooks-plugin-layer`
   enables a Codex plugin cache bundle (`[plugins."sample@test"] enabled=true`)
   and validates `PLUGIN_ROOT`/`CLAUDE_PLUGIN_ROOT`/`PLUGIN_DATA`/
   `CLAUDE_PLUGIN_DATA` env, model-visible context, and plugin log on both
   sides; `hooks-plugin-mcp` declares a plugin `mcp_tool` SessionStart hook
   and validates the configured stdio MCP server call, config env, and that
   the bundle injects plugin env while official Codex does not pass handler
   env into MCP server processes; `hooks-session-flags` passes TOML hooks via
   official `-c` and replica `sessionFlagsToml`; `hooks-profile-config` uses
   `--profile work` / `codexProfile: "work"` and verifies base + profile hooks
   and profile `[hooks.state]` trust without bypass; `hooks-subagent` runs a
   classic multi-agent spawn and validates
   SubagentStart child turn UUID/transcript, SubagentStop parent/child rollout
   paths (`transcript_path` parent, `agent_transcript_path` child), 0600
   shadow privacy, filtered parent/child response items (opaque IDs/nicknames
   normalized), and `CHILD-OK` child transcript parity;
   `hooks-model-request` validates the Pre/Post JSONL payloads, ID relationships,
   token usage, and observer-output isolation; `hooks-permission-*` validate
   the PermissionRequest payload and exact model-visible allow/deny results;
   `hooks-mcp-tool` validates the mock MCP server's expanded arguments log and
   model-visible output. Interrupt has no clean non-interactive parity seam
   (official parity drives one-shot `codex exec`, while DSH drives a separate
   SDK client process whose termination does not expose a deterministic
   turn-interrupt API), so Interrupt remains unit-tested; the remaining
   official-only residuals (host rollout budget, async background compaction)
   are documented above.
   Compaction scenarios intentionally use a non-git
   workspace because official compaction `workspaces` metadata is published
   asynchronously and can be absent, hash-only, or complete; review and
   skills-ancestor scenarios exercise git workspace metadata. `npm run
   test:parity` runs the full matrix (including `--scenario hooks`);
   `npm run test:parity:hooks` runs only the hooks scenarios. The parity preset
   sets
   `includeDshSkills: false` for a clean official comparison; DSH skill
   integration is exercised by `test:mock`. `--dump <prefix>` writes
   `<prefix>.<model>.<side>.<n>.json` (and `.headers.json`) plus captured
   workspace files (for example `hook-log.jsonl`/`stop-count`) so multi-model
   runs do not overwrite each other. The official binary is located via
   `CODEX_OFFICIAL_BIN` (version-checked for Codex 0.179.0),
   `CODEX_OFFICIAL_ARCHIVE`, or `~/codex-docker/downloads/codex-0.179.0-linux-x64.tgz`;
   extraction and version failures are reported explicitly.
8. **Golden reference**: the captures live in `docs/evidence/`
   (`docs/evidence/README.md` records source class, request counts and sha256
   for all 16 files). `scripts/diff-requests.py` defaults to the repo-local
   baseline and DSH capture, aligns tools by `(type, name||type)`, recognizes
   developer blocks by prefix, and supports `--json`/`--strict`. The stored
   repo-local capture predates the Codex-native defaults, so its strict diff
   still reports the historical function-vs-native `tool_search` and
   JSON-vs-custom `apply_patch` differences plus flattened namespaces; fresh
   Codex-native requests use custom `apply_patch`, native `tool_search`, and
   namespaces, leaving only model/provider name and environment-dependent
   skills roots as expected differences.
8. **Web profile state**: the bundle is installed and both
   `include:preset-codex` and `include:codex-replica-bridge` are active
   (`plugin_manager` confirms both active). The Web UI preset picker was
   clicked in an authenticated browser: **Codex Replica** appears in the
   preset menu and the model picker's **Codex Replica (WorkBuddy)** group lists
   `deepseek-v4.1-flash`, `glm-5.3-flash`, and `hy4flash-free` after the
   `listModels` provider re-branding fix (the live `/api/models/catalog`
   response includes the `codex-replica` group with no failures). The preset
   is also exercised end-to-end through the `codesdk` SDK preset profile with
   the same declaration. HMR reloads bundle modules on change; after a failed
   import caused by a newly added cross-module named export, the provider row
   was re-enabled and is `active` again. After the latest tool-schema edits the
   provider was reloaded (toggled off/on through `plugin_manager`) and the
   catalog still lists the `codex-replica` group with all three models.
9. **Context updates** use Codex's replacement/removal notice and environment
   diff format, driven by a per-session snapshot of AGENTS.md + environment
   context, and occur before the next user turn after a change. The snapshot is
   rebuilt from durable `codex-context` transcript messages on resume, so a
   resumed session in a new process still emits the next diff notice.
10. **The `codex-replica` route is the only path with DSH-runtime-context
    filtering and Codex tool ordering.** A session using the stock provider
    route still gets the Codex prompt/context/tools, but DSH Host-injected
    runtime context (for example the Web profile's timeline contexts) can
    remain in the transcript.
11. **Auxiliary request evidence and explicit user actions.** Pre-step and
    forwarding filtering preserve explicit user-action sources
    (`user-question-reply`, `session-reference`, `plugin-reference`,
    `skill-invocation`) and drop DSH `runtime-context` and unrelated host
    injections. Auxiliary requests (`session-title`, `auto-review`,
    `timeline-report`) omit executable request tools and skip hooks. Timeline
    reports additionally drop `runtime-context` messages, strip tool-registry
    tool-add/remove schema blocks (dropping messages left empty), and convert
    host tool-call/tool-result evidence — including
    error, non-text, and mixed assistant blocks — into ordered
    `<tool_evidence untrusted="true">` JSON text blocks in assistant messages:
    call names/arguments and resolved result names/call ids/error flags are
    kept, text is preserved, binary image/file payloads are reduced to
    metadata, and conversion is idempotent. Auto-review keeps its task/schema
    evidence and drops runtime-context messages/fact envelopes; session titles
    are not report-converted.

## How to use in the Web profile

1. After a plugin/bundle update, reload the profile row or restart DSH Web so
   the new bundle code is loaded.
2. Create a new session and select the **Codex Replica** preset.
3. Open **Settings → Codex Replica** to manage provider bindings (source
   provider, bridge route id, auth mode, base URL/API-key reference, Codex
   shaping toggles, and binding enabled state); saving goes through DSH's
   config editor and reloads the bridge plugin. The generated/distributed
   preset ships only the standard subscription binding
   `codex-replica-subscription` (upstream `openai-codex`, auth `subscription`,
   default `https://chatgpt.com/backend-api`). It does not preload a
   WorkBuddy/API-key binding, a proprietary gateway URL, or a
   `WBCN_API_KEY`-style credential reference, and selecting a source provider
   does not auto-fill those proprietary values. API-key bindings require an
   explicit `upstreamProvider`, `baseURL`, and `apiKeyEnv` credential
   reference; existing explicit gateway bindings remain valid. Subscription
   login status applies only to enabled subscription bindings: **Add binding**
   creates a blank API-key binding (empty source, base URL, and credential
   reference), so API-only users can add that binding and disable the
   subscription binding without signing in. The signed-out hint appears only
   while a subscription binding is enabled.
4. Choose a model route in the model picker: the ChatGPT subscription binding
   (`codex-replica-subscription`) after signing in under **Settings → Codex
   subscription**, an explicitly configured API-key binding (for example a
   WorkBuddy `wbcn` route with its configured credential reference), or a
   configured stock provider. Official `gpt-6.x`/`gpt-5.6` models automatically
   use the Responses Lite envelope; `gpt-5.5` uses the classic shape.

## Codex Replica R7 严格对齐更新

本节记录 R7 轮恢复后的严格对齐修复与最终保留残差。官方对照为固定版本
Codex CLI v0.179.0（`def35dcf1e9d26e96d542cbe87d9db15d088cb6b`），全部差分在本地
mock 网关与隔离 `HOME`/`TMPDIR`/`DSH_HOME`/`CODEX_HOME` 下完成，不访问真实外网或
账号凭据；DSH 侧为 0.3.0-rc.3。

### 已修复并对齐

- **Code Mode**：同步/重复 `yield`、嵌套参数校验字符串错误、栈帧过滤、顶层畸形/空参数、
  unified exec result 字段顺序与 `original_token_count` 与官方对齐；`edge-malformed-args`、
  `edge-empty-args`、`rlite-sync-yield`、`rlite-plan-mode-yield` 差分通过。
- **协议 ID**：outbound header、`client_metadata`、`prompt_cache_key`、
  `x-codex-turn-metadata`、`context_window_id` 以及 auxiliary/review/subagent 请求统一映射为
  确定性 UUIDv7；`installation_id` 为确定性 UUIDv4；子代理 `agent_id` 与 manual compaction
  turn id 使用 UUIDv7，保持跨字段一致；shadow transcript 的 session/thread/usage/turn
  attribution id 经 `protocolUuid` 与 wire 请求一致（旧 `codex-<uuidv4>` 可稳定映射），
  内部 DSH session key 保持 raw；goal 工具返回的 `threadId` 与 unified exec 子进程环境变量
  `CODEX_THREAD_ID`/`CODEX_SESSION_ID` 也输出协议 UUIDv7，不在模型可见面泄漏 DSH 内部
  `codex-` session key。
- **Hooks**：子代理 `UserPromptSubmit`、`SubagentStop` parent `permission_mode`、父策略传子
  transcript、`wait_agent` → `multi_agent_v1wait_agent`、`tool_search` 跳过、stdin key 顺序、
  `SubagentStart.turn_id` 全链路一致；压缩与 token-budget reset 路径均为
  `PreCompact → PostCompact → SessionStart(compact) → UserPromptSubmit`；`SessionEnd` hook
  在进程/插件 dispose 前被等待完成；只读 session 不再错误补发
  `active_permission_profile`/`thread_settings_applied`。
- **影子 transcript**：初始/摘要合成消息 UUIDv7（压缩摘要助手消息使用模型响应 item id，
  如 `msg_ok`）；`token_usage_record` 使用裸 root/thread id、response_id 去重、子代理
  `root_turn_id` 一致；`CollabAgentToolCall` 字段、`task_complete` 计时字段、B4 子代理
  metadata、`<subagent_notification>` 告知、父会话 `<subagents>` world_state patch 时机、
  嵌套 subagent 直接父 id、V2 spawn/wait task path → thread id（限定当前 root）、
  压缩后错误路径清理未消费的 SessionStart(compact) 源。
- **并行工具批次**：PostToolUse 快照聚合同批 item_completed；只等待已开始的兄弟调用
  （pre-execute 拒绝、审批拒绝或并发池上限不再空等 30s 超时）；混合 parallel/exclusive
  批次不误抑制已完成兄弟输出；首个快照 15 行、官方 16 行分支的第二个 PostToolUse 快照为
  `item(echo) → item(err) → fco(echo)`（Stop 为 `item → item → fco → fco`）。
- **Node 兼容**：`protocol-ids.js` 改为运行时检测 `crypto.randomUUIDv7`，避免 Node 22
  静态命名导入在链接期失败。

### 验证记录

- 离线全量测试：**1241/1241 PASS**（隔离环境，无 `--import offline-guard`）；宿主矩阵
  **90/90** + 预设切换 **1/1**；line2 probes（MCP namespace / Skills mirror / commands）通过。
- DSH **0.4.0-rc.1** 双宿主兼容验收（`engines.dsh` 为 `^0.3.0-rc.3 || ^0.4.0-rc.1`，
  全部在隔离临时目录与隔离 `DSH_HOME` 运行，未改线上 profile / 服务）：
  - 预检（0.2.4 原代码）在 0.4.0-rc.1 上因 `engines.dsh: ^0.3.0-rc.3` 被加载器跳过
    （`skipping profile bundle` / `no adapter registered`）。按 0.4.0-rc.1 包内
    `docs/upgrade-guide`（`v0.3.0-rc.3` 至 `v0.4.0-alpha.3` 各节）逐项核对后定位并修复三处真实断点：
    1) 手动压缩 `buildSummarizationInput` 缺 `inputTokens`，触发 0.4.0 `summarizeWithLlm`
       的 `fittedOutputCap` 产出 `maxTokens: NaN`，导致 `session.append('compaction/summary')`
       报 `carries non-JSON-serializable data`（现已补齐有限估算并在写入时过滤非有限 `maxTokens`）；
    2) 0.4.0 `CHECKPOINT_PREAMBLE` 正文提及 `<compacted-summary>`，`indexOf` 误配前导散文，
       导致后续请求混入标签残骸与 `<recent-messages>`（现改为行首开标签定位）；
    3) Skill 查找改由 `execHostPolicy.canSwitchHosts` / 旧 `toolExecHosts.allowHostSwitch`
       推导单机锁定，并传 `hostIsOnlyMachine`（`src/skill-host-lookup.js`）。
  - 双宿主结果（DSH `0.3.0-rc.3` 与 DSH `0.4.0-rc.1` 各自独立跑）：`npm test` 均全 PASS
    （评审修复后最终计数 **1241/1241 PASS**，Node 24.22.3）；`npm run test:mock` 均 **3/3 PASS**；离线宿主矩阵均 **90/90 + 1/1 PASS**。
  - 官方差分 parity（0.4.0-rc.1）：`npm run test:parity:compaction` **13/13 PASS**（exit 0），
    另 `tools`、`skills`、`token-budget-classic`、`classic-multiagent`、`rlite-multiagent-fork-none`
    亦在放宽版本后验证通过；0.3.0-rc.3 上 `compaction-manual`、`compaction-auto` 复跑 PASS。
  - 0.4.0-rc.1 真实 Web 浏览器验收（隔离 `DSH_HOME` + 本地 Responses mock，Chrome DevTools）：
    bundle 无跳过加载、启动日志零报错；默认预设为 **Codex Replica** 且可选；以 Codex Replica 预设
    在 Web 会话发消息，经桥接 provider 成功请求 mock 上游并渲染 `WEB-040-BRIDGE-OK`
    （状态 `Completed`，捕获 2 个 `/v1/responses` 请求，主请求带 7 个工具），控制台无 error/warn；
    Settings → Codex Replica 正常渲染、`/api/codex-replica/bridge` 返回 200。
  - `scripts/pack-npm.mjs` staging 校验通过：包含 `src/skill-host-lookup.js`，不含 `docs/superpowers`，
    打包清单 `engines.dsh` 为 `^0.3.0-rc.3 || ^0.4.0-rc.1`。
- `npm run test:mock` 三个确定性 mock E2E（classic / RLite / DSH MCP+skills）通过；
  `node scripts/pack-npm.mjs` staging 校验通过且不包含 `docs/superpowers`。
- 0.2.6 图标与组件图标验收：主图标换为 Q 版鲸鱼娘怀抱 Codex 渐变云朵 `>_` 徽标的纯白底构图
  （`icon.png`），并为 `preset-codex` / `codex-replica-bridge` 增加独立图标、本地化标题与描述
  （`./preset/icon`、`./provider/icon`、`./preset/locale/*.json`、`./provider/locale/*.json`）。
  `preset-codex` 行改由本包 `./preset` 子路径转发宿主 `@deepseek-ai/dsh-agent-preset` 类，保持原有
  预设注册与 `skills` 目录行为；双宿主（0.3.0-rc.3 / 0.4.0-rc.1）`npm test` 均 **1241/1241 PASS**，
  `npm run test:mock` 均 **3/3 PASS**。打包暂存目录经 DSH `readPluginMeta` 实际解析，三组图标
  data URL 解码字节数（75113 / 89983 / 70945）与文件完全一致；线上 0.2.6 插件详情页确认
  `preset-codex`、`codex-replica-bridge`、`codex-replica-ui` 三行均显示专属图标与正确本地化标题/描述。
- 0.2.7 订阅兼容与第三方桥接增强验收：
  - 订阅侧对齐 `dsh-codex-subscription@3.6.5`：新增会话固定推理账号与子任务默认账号解析
    （`src/inference-account.js`，读取 `state/codex-subscription/inference-accounts/` 与
    `children.json`），并接入代理计划、订阅鉴权/刷新、模型传输、图片生成与时区解析；固定账号
    刷新仅更新该账号并保留 vault 全局 `activeId`，凭证读取不再把它误判为 active account 切换。
    账号 vault 校验补充重复账号 id 与悬空 `legacyAccountId` 拒绝规则。
  - 第三方 API 桥接：设置页来源元数据新增 `api` 与推导 `transport`（非 Responses 协议如
    `openai-completions` / `anthropic-messages` 映射为 `chat-completions` 转发上游适配器），
    客户端高级设置新增传输方式选择；`bridge-settings` 支持平铺 `pi-ai` provider 行来源推导；
    两个桥接适配器委托上游 `providerRetryPolicy`；`normalizeBinding` 剥离 `apiKey` 等内联
    敏感字段，设置 GET/POST 不回显明文密钥。
  - 双宿主（0.3.0-rc.3 / 0.4.0-rc.1）全量单测均 **1253/1253 PASS**；新增/更新单测覆盖
    固定账号（含 `src/inference-account.js` 侧车与 children 默认）、固定账号刷新保持
    `activeId`、传输派生与客户端选择器、重试策略透传、密钥脱敏与 vault 校验。
- 0.2.26 DSH 0.4.1-alpha.2 文档合规修复验收（2027-01-02）：
  - 删除 `package.json` `dsh.client.inject` 中不存在的 `@deepseek-ai/dsh-client-runtime`，保留 `@deepseek-ai/dsh-client-locale` 与 `@deepseek-ai/dsh-client-ui-settings`；新增 `tests/r17-client-manifest.test.js` 校验 inject 目标存在与 README 版本说明。
  - README/README.en/README.zh-CN：已验证宿主补上 0.4.0-rc.1；订阅插件参考/安装版本更新为 live 当前 3.7.4；docs/SUBSCRIPTION.md 同步 3.7.4 的 `account-proxies.json` 契约（version:1、64 账号、512 字符 URL）。
  - 依据 dsh-doc 对 0.4.1-alpha.2 的复核：`cordis_inspect Runtime.getVersion=0.4.1-alpha.2`，live Config 中 `preset-codex` schema 正常，`codex-replica-bridge`/`codex-replica-ui` 未声明可选 `Config`；事件 `workspace/session-deleted`/`system-prompt/assemble`/`agent/created`/`llm/adapters-updated` 契约与插件调用一致；`ctx.effect`/`ctx.on` 生命周期、locale、图标（<=256 KiB）、`!!js` 配置用法均合规。
  - **验证**：0.4.1-alpha.2 单测 **1970/1970 PASS**；0.4.0-rc.1/0.4.0-rc.2 均 1969 pass + 1 explicit skip；三宿主矩阵 90/90+1/1；0.4.1-alpha.2 mock E2E 3/3；官方 parity 与 MCP parity PASS。
- 0.2.25 系统性代码审查 Important 修复验收（2027-01-02）：
  - **流式**：added-only tool-call 收尾（function_call/custom_tool_call/tool_search_call，保留流式参数）；关闭索引 identityRelation 语义修正（匿名→带身份正常产出、带身份→匿名幂等）。
  - **Web/安全**：`web_search` 图片 URL 复用 `webUrlRejectionReason` 私网/loopback/元数据/`.internal`/`.local` 门禁；对话图片 handle 匹配 Codex 包装标签（name/codexClientPath/imageHostPath/只读路径）；image-only 标题与 `image:null` 修复；policy 可写根内 symlink 目录的嵌套 git 扫描（环检测/预算）+ temp-root sibling worktree `.git` 指针扫描修复元数据绕过，外部 symlink 有界扫描不锁死整个工作区；PNG 尺寸/像素/IDAT 上限 + `inflateSync` `maxOutputLength`（含 Adam7）。
  - **运行时/清理**：sidecar stale lock `.steal` 守卫 + inode 复核；`clearForkHistoryForSessions` 清理 fork-history 内存缓存；`subagent-proxies.json` 清理上限 4 MiB（保留未知字段）；`await hostMcpBridgeReady` catch；bridge-settings HMR 回退环境键集合对齐。
  - **发布/工具链**：`pack-npm.mjs` symlink/仓库范围拒绝 + staging marker/`--force`；`release-github.mjs` 双 alias 目标回退保护；`codex-official-mcp-parity.js` 使用 `harness-utils` 隔离 profile/work root、进程组/信号清理、支持 `CODEX_OFFICIAL_ARCHIVE`。
  - **验证**：0.3.0-rc.3/0.4.0-rc.1/0.4.0-rc.2 均 1967 pass + 1 explicit skip；0.4.1-alpha.2 1968/1968 PASS；四宿主矩阵 90/90+1/1；四宿主 mock E2E 3/3；官方 parity 与 MCP parity PASS。新增 `tests/r16-*.test.js` 7 个文件与 r13-release 2 项回归。
- 0.2.24 目标模式细节打磨验收（2027-01-01）：
  - **B-IMG-1**：`provider-entry` 通过 sessionController/subagents prompt 的 async-local 会话作用域 + 准入时预设解析修复混合 roster 下 Codex 内联图片准入；工具 initiator 归属；显式 scope 优先；真实宿主 AttachmentStore 探针三宿主通过；新增 11 项测试。
  - **会话永久删除清理**：监听 `workspace/session-deleted`，清理内存与 durable sidecar（context/compaction/goal/code-mode/MCP/subagent paths/spawned settings/fork snapshot+alias/subagent-proxies），别名扩展与存活 root 保护，跨进程 settings 合并删除；`agent/disposed` 清理 image-plan 节流表；不使用不可靠的 `api-session/removed`；新增 6 项测试。0.3 无该事件（可选兼容），hooks/compaction response 等 sidecar 仍依赖 TTL/容量。
  - **DSH alpha2 web_search 图像搜索**：能力门控支持 `type:'image'`、`image.source`（URL/对话图片）、`image.region`，以文搜图/以图搜图、去重合并与图像结果/引用文案；旧宿主保持原 schema 并报 `WEB_IMAGE_SEARCH_UNSUPPORTED`；保留 `llmProvider` 兼容 0.3；新增 6 项测试。
  - **发布健壮性/测试可移植性**：docs 写入/提交失败自动回滚（实际提交落地则保留），help 示例 `X.Y.Z`；测试改用 `CODEX_TEST_TMPDIR`/mkdtemp、围栏/锚点说明提取、GFM 表格管道转义；r13 兼容测试按 Cordis 版本显式跳过旧宿主并轮询 fiber 状态；发布测试 26 项。
  - **清理**：复用共享 `stripTomlComment`，移除 `discoverCodexHomeSkills`/`getAnyResolvedEnvironmentTimezone`/`resolveHostMcpModuleUrl` 零引用导出；新增 5 项清理防回归测试。
  - **暂缓项**：弃用 session API 迁移（13 文件/45 调用/196 测试 mock；替代 API 已梳理，禁止新增调用）；CUA `tool-cua` 预设行（仅 alpha2 有包，加入会破坏 0.3/0.4.0 预设挂载）。
  - **验证**：0.3.0-rc.3/0.4.0-rc.1/0.4.0-rc.2 均 1929 pass + 1 explicit skip；0.4.1-alpha.2 1930/1930 PASS；四宿主矩阵 90/90+1/1；四宿主 mock E2E 3/3；官方 parity 与 MCP parity PASS。
- 0.2.23 精细打磨验收（2027-01-01）：
  - **README/发布归档瘦身**：README/README.en/README.zh-CN 移除 v0.2.5–v0.2.22 共 18 段逐版本更新日志（607→429 行），保留精简使用/贡献指南；更新记录迁入 `docs/NOTES.md` 的 `## 版本更新记录`（`### v0.2.22`…`### v0.2.5` + `### v0.2.23`）。GitHub Release 保持版本说明 + 自动源码归档。
  - **发布自动化**：`release-notes.mjs` 版本说明提取顺序 README 旧版小节 → `docs/NOTES.md`（锚定版本更新记录、fence-aware）→ git log；CLI 默认离线；移除 `--npm-lookup`。`release-github.mjs` 修复 GFM 表格竖线转义、围栏感知提取、`--no-npm` 保留已有 SHA1、拒绝别名回退、dry-run 预检提示。`tests/r13-release.test.js` 25 项。
  - **DSH 适配残余**：`index.js` `apply()` 改 async 等待 MCP bridge 预加载后返回 undefined（Cordis 4.2.1/4.3.1 均 ACTIVE）；`provider-entry` 修复 traceable Proxy 下 attachments/fileUploads 包装恢复与幂等；`apply_patch` 新文件 0644（umask 生效，现有权限保留）。
  - **残余修复**：B-CTX-1 工具动态同步 + 显式禁用优先级 + per-exec disable 返回 null；B-SKILLS-2 边缘（existing 双 catalog、非数组 surface fallback、表面校验/失败回退）；B-CTX-3 partial system-prompt 旧 section 清理；B-IMG-2 id-less imagegen 去重顺序；B-IMG-3 added-only reasoning/imagegen；B-STREAM-2 匿名词条复用；hooks Interrupt 测试稳定性；设置页空模型文案修正。
  - **验证**：四宿主（0.3.0-rc.3 / 0.4.0-rc.1 / 0.4.0-rc.2 / 0.4.1-alpha.2）单测均 **1901/1901 PASS**；矩阵四宿主均 90/90 + 1/1；mock E2E 3/3（4 条流程）；官方 parity gpt-5.5 与 MCP parity PASS；隔离真实 DSH 启动（0.4.0-rc.2/0.4.1-alpha.2）bridge 200、`codex` 预设无 broken。
  - 0.2.23 仍保留：DSH alpha `web_search` 图像搜索参数未暴露、旧 `llmProvider` 兼容字段、`tool-cua` 需显式预设行、永久删除会话 durable sidecar 清理未接入、B-IMG-1 混合 roster、废弃 `session.snapshotEvents()/eventAt()` 未来迁移。
- 0.2.22 DSH 最新版适配 + 发布自动化 + 0.2.21 残余修复验收（2027-01-01）：
  - 新增 DSH 测试运行时：0.4.0-rc.2 与 0.4.1-alpha.2（`/var/tmp/dsh-0402`、`/var/tmp/dsh-0410`）；审查两个版本的 release、upgrade guides（0.4.1-alpha.1 全部 35 项 + alpha.2 `cordis-fiber-inject`、0.4.0-rc.2 `new-text-file-permissions`）与 Cordis 4.3.0→4.3.1-alpha.3 源码 diff。
  - 修复 alpha2 阻断问题：`index.js` 的 `apply()` 返回 MCP bridge 预加载 `Promise<object>`，Cordis 4.3.1+ 将普通函数返回值当作 effect 校验并抛 `TypeError('Invalid effect')`，导致主 fiber FAILED / Codex 预设拒绝挂载；改为 `void hostMcpBridgeReady` 并保留预加载，新增 `tests/r13-dsh-0412-compat.test.js`（真实 Cordis 加载，0.4.1-alpha.2 上 ACTIVE）。`engines.dsh` 更新为 `^0.3.0-rc.3 || ^0.4.0-rc.1 || ^0.4.1-alpha.2`。
  - 发布自动化：新增 `scripts/release-github.mjs`（dry-run 默认、预检、notes、tag、Release/Latest、别名 tag、docs 映射、幂等与锚点校验）；`scripts/release-notes.mjs` 导出复用函数并补 npm tarball/SHA1；`tests/r13-release.test.js` 17 项；`docs/RELEASES.md` 更新。
  - 0.2.21 残余修复：B-MCP-3 shadow `tool_search_output` 保留 knownMcpServers/`__` server/instructions；B-SKILLS-2 bridge/stock 多旧 `codex-skills` catalog 清理为单一可见 catalog（tombstones，保留用户/助手消息）；B-CTX-2 token-budget reset 恢复 persistent_mode/deadline 预算不重复 context；B-CTX-1 catalog-only `token_budget` 注册 new_context/get_context_remaining 并 per-exec catalog 解析；新增 `tests/r13-mcp-shadow.test.js`、`tests/r13-context-bctx1.test.js`、`tests/r13-context-bctx2.test.js`、`tests/r13-context-bskills2.test.js`。
  - 三宿主单测均 **1855/1855 PASS**（0.3.0-rc.3 / 0.4.0-rc.2 / 0.4.1-alpha.2）；宿主矩阵三宿主均 90/90 + 1/1；mock E2E 3/3（4 条流程）；官方 parity gpt-5.5 与 MCP parity PASS；隔离 profile 真实 DSH 启动验证通过。
  - 0.2.22 已知限制/残余：DSH 0.4.1-alpha.2 `web_search` 图像搜索参数未在 Codex 预设 fallback 暴露；仍传 `llmProvider` 以兼容 0.3（新宿主忽略）；CUA 工具需预设显式添加 `tool-cua`；永久删除会话的 durable sidecar 清理钩子未接入；B-CTX-3 旧 partial system-prompt 残留仍为文档化残余；其余前轮残余继续保留（B-IMG-1/2/3 等）。
- 0.2.21 第七轮 bug-hunt 多轮验证 swarm 验收（2027-01-01）：
  - 16 路 hunter 产出 46 个候选 bug；14 路 R2 独立验证从干净 0.2.20 快照复现；12 组 R3 对抗交叉验证（替代输入/代码推理/去假阳/已知残余/分级）确认 37 个去重问题，R3 推翻 1 个（Windows `.. ` 尾随空格穿越，Win32 不裁剪中间组件），8 个确认为文档化残余/未修，其余 28 个已 TDD 修复；逐条矩阵见 `docs/BUG-VERIFICATION-0.2.21.md`。
  - 已修复并验证：B-STREAM-1/2/3（重复 done 幂等、web_search 复用覆盖消息、image/message 顺序）；B-PATCH-1/2/3（lexical+canonical ro-bind、nested git scan 预算 fail-closed、/tmp 嵌套仓库/gitdir 保护）；B-MCP-1/2（碰撞 fail-closed 声明优先、HMR mcp-compat 对齐）；B-BRIDGE-1/2/3（409 删除不复活、HMR 链接/allowlist、Cookie/Authorization/Digest 脱敏）；B-WEB-1/2/3（svg/math 自闭合、table 隐藏 formatting、select off-stack）；B-SKILLS-1（cold resume 恢复 role 设置）；B-HOOKS-1/2（非 Codex shadow gate、hook 插件 semver）；B-MODEL-1/2/3（compaction catalogOptions、有效 multi-agent 版本、file catalog replace 语义）；B-STATE-1/2/3（FIFO 锁、fork hydration 重试、goal active 时间）；B-SUB-1（短 expires_in 不再 clamp 发送过期 token）；B-TOOLS-1（V1 子代理阻断 V2 collab）；B-ROLE-1/2（TOML 多行字符串、[[skills.config]]）；B-PACKAGING-1/3 与 HMR/PROTO 重复组。
  - 双宿主全量单测均 **1821/1821 PASS**；mock E2E 3/3（4 条流程）；宿主矩阵 90/90 + 1/1；主官方 parity（gpt-5.5）PASS；MCP parity `mcp-baseline`、`classic-mcp-redaction` PASS。
  - 0.2.21 仍保留/已知残余：B-MCP-3（hook-rollout shadow 旧 toolSearchOutputPayload/knownServers）；B-SKILLS-2（stock 多旧 catalog 仅替换最新）；B-CTX-1（catalog token_budget 工具注册仅显式/运行时路径，catalog-only 半接线）；B-CTX-2（token-budget reset 丢 `<persistent_mode>`）；B-CTX-3（partial system-prompt 更新残留旧 section body）；B-IMG-1（混合 roster 下 Codex inline image 准入退化，补入残余）；B-IMG-2/3（id-less imagegen 重复/顺序、added-only reasoning/imagegen）；以及前轮残余：RLite 指引与 superpowers 工具名、compaction-entry live carryover/媒体/token reset/旧 full prompt、web DNS/readiness/error.info/GFM、apply_patch mkdir/symlink move/xattr/ACL/非 Linux fallback、桥接未知扩展字段、models tools binding 列表、hooks agent/created/SubagentStart 零 hook 物化、context unregister/token-budget eviction/多代理 sidecar 写放大、订阅 refresh failover、multiagent settlement/close-resume path/shadow role/tz 8s；live OOM 配置、明文 key、stale URL token、message-ops 日志。以上残余不应被解读为已修复。
- 0.2.20 第六轮 swarm 审计与修复验收（2026-12-31）：
  - 24 路低内存并发专家子代理审计/对抗验证 0.2.19（报告 /tmp/crb-r11/reports/），根代理复核并 TDD 修复。
  - 已修复并验证：exec hardlink `.git` 目录/file commondir、fail-closed、writable file bind、canonical root；policy/apply_patch commondir/嵌套 .git/tmp 保护、gitdir 相对基址、BOM 首行、.GIT/ENAMETOOLONG/fallback inode 重验；V2 guard V1-only 工具阻断；role 设置 FIFO/超时 release/跨进程刷新、system lock 纯数字 PID/oversized/目录数据、mirror FIFO；MCP off loader/catalog、loader 激活、`__` 解析/回放、碰撞 fail-closed、eager loader、scoped 严格 fallback；HMR compat 层；web HTML5 foreign/rawtext/CDATA/table-part/formatting/noscript/tag-name；bridge extraTools 危险名/运行时控制字段过滤/raw @/复数 key/脱敏/路径 env/409 rebase/枚举校验；model binding catalog pre-step/compaction/token-budget、hooks shadow catalog、null options、stat cache；sidecar 即时字节 prune/64MiB、fork restore/LRU、goalOwners；subscription expires_in skew/JSON/account-proxy/refreshTimeoutMs；streaming shapeless done。
  - 双宿主全量单测均 **1760/1760 PASS**；mock E2E 3/3（4 条流程）；宿主矩阵 90/90 + 1/1；主官方 parity（gpt-5.5）PASS；MCP parity `mcp-baseline`、`classic-mcp-redaction` PASS。
  - 0.2.20 仍保留的残余：RLite 插件指引仍宣传不存在工具及 superpowers dsh-tools/codex-tools 不匹配；stock 多旧 catalog/compaction-entry live carryover/媒体 carryover/token-budget reset carryover/旧 persisted system prompt 去重不全；MCP 碰撞 fail-closed 后工具不可用、`hook-rollout` shadow 旧 toolSearchOutputPayload、扁平 MCP 回放；web DNS 解析私网/redirect final URL、异步 readiness 首步/force cache、error.info、GFM markdown；apply_patch mkdir 竞态/非 Linux fallback 微窗口/symlink Move/xattr ACL mode；桥接未知扩展字段仍保留、extraTools 白名单可能过严、source-profile runtime headers；模型 tools.js per-binding catalog 与 preset catalogPath 注入、对象 catalog 缓存；hooks agent/created/SubagentStart 零 hook 物化、SessionStart preset 切换、unresolved gate fail-open；state 多代理 sidecar 写放大/context unregister/token-budget eviction；subscription refresh failover 轮转；image unsupported modalities/id-less duplicates/added-only/carrier/pinned plan cache；multiagent settlement/close-resume path/shadow role/tz 8s；live OOM 配置、明文 key 47 路、stale URL token、message-ops 日志；以上残余不应被解读为已修复。
- 0.2.19 第五轮 swarm 审计与修复验收（2026-12-31）：
  - 36 路并发专家子代理审计/对抗验证 0.2.18；宿主在高并发期间因内存压力重启一次（NRestarts=3），按低并发波次恢复关键审计与 9 路 TDD 修复/复核；报告在 /tmp/crb-r10/reports/。
  - 已修复并验证：exec_command 硬链接保护补齐 commondir/外部 symlink gitdir/Landlock 额外根与 writable file bind/gitdir `.` 误保护；MultiAgentV2 子代理 guard 过度封禁与 review collab/V2 async 绕过；role 设置磁盘持久化+冷恢复与 root dispose 内存清理、spawn 路径/roster/env grant/config-layer/forward-role/V1 XML；output_item.done const/identity 回归；SSE chunk-array 线性扫描/line cap/空 chunk CRLF/非 2xx bounded 错误体/cancel；模型请求零 hook 快路径（938ms→2.9ms）+ MCP 配置签名热更新 + sweep owner/spill/env/compaction gate；attachments/fileUploads 按 binding 与 Codex session 作用域、history active surface/sidecar、image 准入与 codexHome；桥接 rowId 恢复/敏感 key/DSN/多 URL/legacy/revision/409/校验；系统技能锁 FIFO/损坏/live-pid 释放/所有权/stage；sidecar 字节上限/原子 mkdir、fork 内存预算、goal LRU；web HTML5 实体/barrier/formatting/script/CDATA/注释线性/搜索 citation；订阅错误脱敏/限长/abort/expires_in/Proxy 锁/Content-Encoding/1xx/SNI/request-id；packaging @local 拆分重写。
  - 双宿主全量单测均 **1664/1664 PASS**；mock E2E 3/3（4 条流程）；宿主矩阵 90/90 + 1/1；主官方 parity（gpt-5.5）PASS；MCP parity `mcp-baseline`、`classic-mcp-redaction` PASS。
  - 0.2.19 仍保留的残余：RLite 插件指引仍宣传不存在工具；stock 多旧 catalog 仅替换最新、compaction-entry live carryover/媒体 carryover/token-budget reset carryover；MCP 名称净化碰撞、server `__`、knownServers、loader 激活/toolSearchOutput 与 mcpTools off loader/catalog；web DNS 解析私网/redirect 最终 URL、异步 readiness 首步、错误 error.info 与 GFM markdown；apply_patch mkdir 竞态、symlink Move、xattr/ACL/mode、非 Linux fallback 竞态、/tmp gitdir 保护缺口；桥接未知扩展字段/extraTools/env 持久化；模型 context per-binding catalog/compaction/token budget 与 tools binding 列表、null options/cache 性能；hooks agent/created/SubagentStart 零 hook 物化；goal/context 部分 unbounded 状态；live OOM 配置、明文网关 key 与备份、stale URL token、message-ops 日志；以上残余不应被解读为已修复。
- 0.2.18 第四轮高并发审计与修复验收（2026-12-31）：
  - 40 路并行专家子代理完成 0.2.17 新改动回归、exec 硬链接、SSE/流式模糊、apply_patch、web/SSE 解析、桥接设置、技能/MCP/loader、状态锁与侧车、hooks 性能/OOM、模型目录、订阅网络、旧会话/compaction、真实宿主 E2E、安全红队、跨平台、live 状态与文档审计，报告在 /tmp/crb-r9/reports/（40 份 + 1 份复核），根代理逐条复核并 TDD 修复。
  - 已修复并验证：provider 热重载静态 import 兼容（本地 parseMcpLoaderName fallback，修复 0.2.17 线上 HMR 失败/provider 失活）；exec_command 受保护元数据硬链接别名扫描 + bwrap 只读绑定（Landlock fallback、普通/pnpm 硬链接可写）；apply_patch 物理父目录校验、approval 重试保护元数据 + 安全写入、macOS /dev/fd 回退、gitdir `.` 修正；默认 web_fetch 私网/loopback 尾点/IPv4-translated/NAT64/6to4；review/subagent/role 集中 handler guard 与 tool_search 过滤；流式 completed 元数据、added/done 身份、output_index 冲突/复用、message/web_search family、refusal、类型归一化、SSE 长行线性扫描与 per-event 上限；web HTML tokenizer 绕过/注释/实体/搜索截断/abort/readiness；桥接位置错配密钥、env/扩展 URL 查询脱敏、key 谓词/legacy、provider 豁免、models:[]、413 keepalive、source profile；技能唯一句柄/碰撞/role list+read/转义；MCP scoped 严格 fallback/dispose/guidance 闭合转义；per-session 状态释放/sidecar TTL/原子写/token-budget 双代保留/fork 上限；hooks 零 hook 短路/缓存/preset 增量/清理/sweep；模型 verbosity/自定义 compaction/token_budget/listing/picker。
  - 双宿主全量单测均 **1561/1561 PASS**；mock E2E 3/3（4 条流程）；宿主矩阵 90/90 + 1/1；主官方 parity（gpt-5.5）PASS；MCP parity `mcp-baseline`、`classic-mcp-redaction` PASS。
  - 0.2.18 仍保留的残余：桥接/stock 历史 system prompt 去重不完整（旧 CLI 完整 prompt 与当前 base 不同时仍保留；stock 不 shadow）；compaction-entry 在线 carryover 仍用原始事件、token-budget reset 后可能复活旧 prompt、带媒体最新消息丢更早 carryover；多旧 catalog 仅替换最新一份；MCP 名称净化碰撞、server 名含 `__`、host-hash loader 名与 knownServers 未全面接线；web HTML 命名实体表不完整、异步 readiness 首次/刷新期间短暂隐藏、DNS 解析到私网的域名仍可绕过字面策略；provider-entry 全局 attachments/fileUploads 包装未按 binding 门控；imagegen 参考图片路径/侧车与未支持模态清理；桥接未知扩展字段/extraTools/env/captureFile 持久化；hooks model request transport 仍会在零 hook 时解析/重写 shadow transcript；apply_patch mkdir 竞态与 symlink move 语义、xattr/ACL/权限元数据；跨平台 Windows junction/UNC/大小写与非 Linux exec；live profile 的 OOM 配置（MemoryMax/High 无限、OOMPolicy=stop）、Chrome MCP 仍启用、cordis.patch.yml 明文 FP_GATEWAY_API_KEY 与备份、/tmp/hook_outputs 历史大文件、stale dsh-web.url token、dsh-message-ops storageDomain 日志刷屏；以上残余不应被解读为已修复。
- 0.2.17 第三轮大规模并行审计与修复验收（2026-12-30）：
  - 30 路并行专家子代理完成流式/响应契约、apply_patch 安全、跨平台、skills/MCP/loader、hooks 性能与作用域、状态锁、订阅鉴权、桥接设置、web 工具、模型目录、旧会话、测试质量、文档发布、真实宿主 E2E、live 状态与安全红队审计，报告在 /tmp/crb-r8/reports/；根代理逐条复核并 TDD 修复。
  - 已修复并验证：0.2.16 流式回归（无 output_index 新块、completed 对齐、空 completed 字段、字符串 reasoning replay、call_id-only replay、数字字符串 index）；`response.failed` 仅保留整数 100–599 status；持久化 system prompt 去重；compaction carryover 保留 checkpoint 遮蔽用户并排除非 checkpoint replacement；`apply_patch` 父目录 fd + 原子 rename、硬链接 fail-closed、gitdir、approval 不绕过、POSIX 反斜杠、Move 别名、BOM、长临时名与跨平台 `/dev/fd`；stock provider 旧 catalog 原位替换、role 技能限制、cwd 服务；混合 host/service 同名技能路由、技能目录可逆转义、pathless 边界、skills TOML 原型污染；系统技能与技能镜像并发锁/原子发布；hooks 事件优先预设判定、SessionEnd/SubagentStart/ModelRequest 门控、hook state TOML 安全；MCP loader catalog 指引、RLite/Code Mode/Catalog 接入、deferred 激活与 scoped instructions；subagent-proxy/timezone/paths 锁与 native 时区缓存账号/代理绑定、fork TTL；订阅 IP 证书/body timeout/chunked/request-id/锁隔离；桥接 URL/query 脱敏、敏感 key 后缀、legacy 清理、4MiB/revision/空 models/类型校验；web 工具 readiness、线性 HTML 清理、200k 上限、查询校验/同批 abort、私网/loopback 默认拒绝；模型目录 preset/binding profile、verbosity 字段、web_search/picker 默认、null catalog/template、内容指纹缓存；文档/发布包准确性、私密 docs/captures 排除。
  - 双宿主全量单测均 **1478/1478 PASS**；mock E2E 3/3（4 条流程）；宿主矩阵 90/90 + 1/1；主官方 parity（gpt-5.5）PASS；MCP parity `mcp-baseline`、`classic-mcp-redaction` PASS。
  - 0.2.17 仍保留的残余：`exec_command` bwrap 路径的硬链接元数据绕过（应用需目录/inode 级或文件系统隔离）；`apply_patch` 父目录 mkdir 竞态与 symlink 指向同一文件时的兼容差异；SSE 长行二次扫描 CPU 停顿与 per-event 大小按整个 buffer 判定；hooks 在 PostToolUse/Stop/ModelRequest 无 hook 时仍物化 shadow transcript 的性能问题与 hook_outputs 无 TTL/清理；MCP 名称净化碰撞、server 名含 `__` 解析与 on-demand 首次请求 instructions 时序；经典/RLite 受限工具（review goal、shell_tool=false 直接 handler）运行时保护仍不完全；技能 role 限制未过滤 list/read；imagegen 参考图片路径策略与 attachments 全局包装；未支持模态媒体清理；字段白名单/未知桥接字段持久化、source profile providers 覆盖；模型目录 verbosity 仅 profile 字段、classic/aux 传输与自定义 compaction/token-budget 未完全接线；进程级 unbounded state maps/sidecars、token-budget 4096 淘汰重置；live OOM 风险与 dsh-message-ops 降级日志。以上残余不应被解读为已修复。
- 0.2.16 第二轮残余审计与修复验收（2026-12-30）：
  - 独立复现并修复：Responses 流式解析 `response.completed.output` 对齐、delta 缺失 output_index、字符串 content/summary、done-only、delta-only tool finish、点号 image_gen、failed 字符串 status、null tools；`apply_patch` 写入前复检 + `O_NOFOLLOW` + 受保护元数据硬链接 inode 拒绝；stock provider 当前 cwd、requirements 透传、`includeDshSkills:false` 宿主技能行为；TOML `__proto__` 原型污染；hook 子进程 9 个不可继承变量过滤与 Codex 预设作用域门控；MCP loader 准入；无 UserPromptSubmit/PreToolUse hooks 时跳过 shadow transcript 物化；Windows 盘符路径 canonical 化与大小写包含；旧单 provider 密钥字段清理。
  - 双宿主全量单测均 **1380/1380 PASS**；mock E2E 3/3（4 条流程）；宿主矩阵 90/90 + 1/1；主官方 parity（gpt-5.5）PASS；MCP parity `mcp-baseline`、`classic-mcp-redaction` PASS。
  - 0.2.16 仍保留的残余：旧 stock 会话历史中遗留 `<codex_skills_catalog>` 不重写（仅新注入为最新目录）；`apply_patch` 父目录符号链接替换的残余竞态（Node 无 openat）；exec bwrap 路径的硬链接绕过未单独收口；MCP 工具名净化碰撞、server 名含 `__` 的解析与 on-demand loader 端到端行为未完全验证；技能服务同名遮蔽与系统技能并发安装；桥接设置未知绑定字段持久化；`web_fetch` readiness/私网 wrapper 策略；hooks shadow transcript/config 全量哈希的高开销优化未完成（仅局部跳过）；RLite Code Mode `exec` 的 review/subagent 工具阻断不完整（goals 工具与 `request_user_input` 可通过嵌套 `exec` / `ALL_TOOLS` 触达）；自定义模型目录忽略 `support_verbosity`，classic/auxiliary 仍固定发送 `text.verbosity:"low"`；状态文件锁（`subagent-proxy` / `proxy-timezone`）等待 2s 小于 5s stale 且释放不校验 owner，`subagent-paths` 无跨进程锁/不重载，`multi-agent-runtime` / `goal-state` 等进程级 Map 无会话释放上限。以上残余不应被解读为已修复。
- 0.2.15 大规模深度审计与对抗修复验收（2026-12-30）：
  - 50 路专家子代理完成 30 模块审计 + 20 专项对抗验证，根代理逐条筛选并 TDD 修复高优先级问题；新增 `tests/r6-regressions.test.js` 回归覆盖。
  - 双宿主全量单测均 **1371/1371 PASS**；mock E2E 3/3（4 条流程）；宿主矩阵 90/90 + 1/1；主官方 parity（gpt-5.5）PASS；MCP parity `mcp-baseline`、`classic-mcp-redaction` PASS（修复 parity profile 未禁用 `webFetch` 的偏差）。
  - 已修复并验证：RLite/custom-template 插件指引保留；必需插件 runtime-context 桥接放行；MCP state 会话隔离、`:tools` 过滤、闭合标签转义；forward 上下文改走 system 消息、review/subagent 工具与 `toolHistory` 过滤、辅助上下文过滤、MCP instructions；`web_fetch`/`web_search` 超时/上限/不可信声明/HTML 清理/并发/`llmProvider`；图像工具准入去重与绑定级 `extraTools` 按 provider 隔离；技能镜像根符号链接安全、内容/真实路径哈希隔离、相对路径与目录转义；compaction carryover 冷恢复范围；原生时区负缓存；自定义模型目录 profile/env/空模板/默认技能指引；RLite 嵌套运行时 subagent 与 `shell_tool:false` 限制；桥接嵌套 env 密钥后缀脱敏；MCP parity/打包 staging/显式测试临时目录等。
  - 0.2.15 明确保留的残余：`apply_patch` 预检与写入间的符号链接 TOCTOU 与硬链接绕过（需目录 fd 级写入）；DSH on-demand MCP loader 工具；Windows 盘符策略/非 Linux exec；桥接设置对未知绑定字段的持久化与旧配置清理；旧 stock 会话遗留 `<codex_skills_catalog>` 不做历史改写；`web_fetch` 未按 `fetchReady` 动态门控且未在 wrapper 层阻断私网；部分 MCP 工具名净化碰撞/Code Mode 声明转义与 shadow world-state 差异；运行中服务的 OOM 风险与 live profile 诊断项。以上残余不应被解读为已修复。
- 0.2.14 插件提示词与 websearch 工具链对齐验收（2026-12-29）：
  - `system-prompt/assemble` waterfall 捕获 `superpowers:bootstrap`、`websearch:research`、`timeline:planning` 并按 Codex 工具词汇适配后追加到 `codex_instructions`；
    覆盖完整 persona 压制的插件系统段，包含 unit + host plugin assembly hook 测试。
  - 配置了 DSH fetch provider 时默认暴露 `web_fetch`（新增 `webFetch` 预设开关，默认 true；`false` 隐藏；显式 `extraTools` 覆盖），
    官方 parity 测试 profile 设置 `webFetch:false` 仅比较官方 Codex 核心工具面。
  - `web_search` 同时支持 `query` 与 `queries: string[]`（1–10 合并去重）。
  - 双宿主全量单测均 **1366/1366 PASS**，mock E2E 3/3（经典场景期望 `web_fetch`，RLite 允许 `web_fetch` 嵌套说明），
    矩阵 90/90+1/1，parity PASS。
- 0.2.13 兼容性红队修复验收（2026-12-29）：
  - Skills/MCP 注入：stock 宿主技能空 DSH 快照注入、宿主技能变更刷新、includeDshSkills:false/缺 skills 服务仍投递 MCP instructions、
    bridge→stock 格式升级（format/instructions digest）、按路由选择 `skills__read/list` 与 `skills.read/list`、MCP 指令按 assembly 原子替换。
  - 镜像：文件型技能按真实源目录哈希隔离同名技能；清理缺失 SKILL.md 的符号链接；共享会话保留有效条目。
  - 工具与第三方模型：插件工具精确名单（移除前缀绕过与原生 worktree 默认放行）、`codex_image_generate` 与 `image_gen__imagegen` 去重、
    绑定级 `extraTools` 合并并生效、`officialModelProfiles:false` 保留 apply_patch/tool_search。
  - 双宿主全量单测均 **1361/1361 PASS**（含 ACL 无关临时目录复验），mock 3/3，矩阵 90/90+1/1，parity PASS。
- 0.2.12 DSH Skills/MCP/插件与 Codex 预设环境对齐验收（2026-12-29）：
  - 技能：Codex 预设所有 provider（bridge/native/stock）均获得完整 `<skills_instructions>` + 触发规则，压缩/provider 切换后重注入；
    preset 判定以 `agent-preset/selected` 事件优先；过期宿主包技能路径重映射；共享 `.dsh-skills` 仅清理损坏条目，
    不再误删其它会话技能；镜像失败回退 package skills。
  - MCP：非 bridge provider 附带 `<mcp_server_instructions>`（捕获自 DSH `mcp:*` 系统段），bridge 使用 namespace 描述；
    direct namespace 描述传入 server instructions；retire 清理旧指令。
  - 插件工具：默认接纳 timeline_*、sidebar_open、codex_subscription_preferences、codex_image_generate、codex_sketch、
    chatgpt_connector*、message_ops、enter/exit_worktree；DSH 原生编排工具保持隔离；`web_fetch` 可选（extraTools）
    以保持官方工具面对齐。
  - 双宿主全量单测均 **1353/1353 PASS**，宿主矩阵 90/90+1/1，mock E2E 3/3，parity PASS。
- 0.2.11 三轮子系统深度审计修复验收（2026-12-29）：
  - MCP：scoped transport onmessage 生命周期隔离并在调用结束/异常后恢复，宿主原生 MCP 连接不再被永久兜底应答；
    legacy initialize 全局对齐仍为共享连接架构的已知限制。
  - Hooks：hook/invoked handlerId、hook/result stderrSummary/warning 脱敏（含秘密 env 值）。
  - 工具：close_agent 拒绝 root 目标并清理全部路径别名（含 reservedChildId）、spawn 失败回滚、exec_command 严格
    参数校验、request_user_input 问题/选项校验。
  - 图片/状态：引用图片先 stat 限流再读、generated_images 父链符号链接拒绝、Token Budget 状态 Map LRU 有界。
  - 双宿主（0.3.0-rc.3 / 0.4.0-rc.1）全量单测均 **1345/1345 PASS**，宿主矩阵 90/90+1/1，mock E2E 3/3，parity PASS；
    0.2.10 在干净 0.3/0.4 profile 从 npm tarball 启动并验证 bridge 路由 200（0.2.11 为纯增量修复）。
- 0.2.10 二轮回归与残留修复验收（2026-12-29）：
  - 网络/协议：非法 Content-Length 拒绝、HEAD 无体、IP 字面量不发 SNI、未知堆叠编码透传、
    URLSearchParams 自动 Content-Type、CONNECT head 保留、HTTP/1.0/1.1 状态行；真实本地 TLS/代理测试覆盖。
  - SSE/脱敏：CR-only 终端事件在 chunk 边界及时 dispatch（CRLF 跨 chunk 正确合并）、单事件 32 MiB 上限、
    认证方案脱敏不再误改普通英文诊断文案。
  - 设置/来源：新增字段错误 zh/en 文案、扁平来源仅匹配 pi-ai provider 行、disabled getter 异常跳过、
    baseURL 仅接受 http(s)、转发来源隐藏未使用 header/credentialMode、保存清理 legacy 顶层字段与残留密钥。
  - 并发/状态/安全：subagent-proxies 与 proxy-timezones 跨进程文件锁+锁内合并/裁剪、LRU、sessionAccounts 上限、
    children.json 历史会话门控、legacy 凭据读取错误传播、vault 读取失败 fail-closed、schemeless proxy 归一、
    图片直调撤销标记、UNKNOWN_MODEL 结构化 failure、captureFile 防符号链接/O_NOFOLLOW、listModels effort 一致、
    宿主归因加载错误传播。
  - 双宿主（0.3.0-rc.3 / 0.4.0-rc.1）全量单测均 **1339/1339 PASS**，宿主矩阵 90/90+1/1，mock E2E 3/3，parity PASS。
- 0.2.9 多项交叉验证修复验收（2026-12-28/29）：
  - 网络/代理：CONNECT/TLS/响应头超时、64 MiB 响应文本与流清理、TLS Abort 泄漏、Content-Length/chunked 严格校验、
    1xx/128 KiB 头限制、多层 Content-Encoding、SSE 终态停止与 CR 换行、空 Retry-After、非 200 错误体超时、
    IPv6 代理、重复大小写请求头；真实本地代理/TLS/分帧/泄漏测试覆盖。
  - 安全/配置：集中化脱敏（模型/图片/OAuth 刷新错误）、深度与变体键名密钥剥离、URL userinfo/控制字符拒绝、
    baseURL/endpoint query 无感拼接、来源 headers 保留控制头与禁止重定向、API Key 控制字符校验、来源行
    last-wins 与 disabled 跳过、来源 header 元数据过滤、vault 严格校验、转发绑定不要求/不展示无效字段、
    绑定循环检测、设置页 keyless 高级态/字段错误/错误映射/幽灵摘要/来源切换清理均为回归测试覆盖。
  - 订阅/对齐：Cordis Proxy 身份下的撤销 token 追踪与全局刷新锁、3.6.5 兼容的 token_revoked 判定（含限制
    文案优先与 type-only 不误判）、图片 401 撤销、side/rewind 非子代理、vault label 校验、刷新 JWT 元数据
    覆盖、时区缓存校验/裁剪、subagent 状态版本校验；订阅 429 `usage_limit_reached`/`usage_not_included`
    使用官方固定文案且不重试，其他 429 保持 retry-limit 行为（第三方 API-key 保留上游用量文案）。
  - DSH 归因/0.4：realpath + DSH_INSTALL_DIR 解析、符号链接启动与显式 userAgent 仍保留归因；parity 比较
    排除 DSH 归因附加段；`officialModelProfiles:false` 不再套用官方 effort/RLite/verbosity 并应用绑定
    reasoningEffort；`reviewModel` 受 allowlist 约束。
  - 双宿主（0.3.0-rc.3 / 0.4.0-rc.1）全量单测均 **1323/1323 PASS**，宿主矩阵 90/90+1/1，mock E2E 3/3。
- 0.2.8 严格兼容与增强验收（2026-12-28/29）：
  - DSH 0.4.0-rc.1：`purpose: 'translation'` 纳入 auxiliary，不再注入 Codex 角色/工具上下文；
    `llm/adapters-updated` 时重新同步上游 `retryPolicy`（覆盖注册顺序晚于上游的情况）；隔离的
    0.4.0-rc.1 profile 可正常 `--dump-config` 并启动 Web，stderr 无错误；双宿主全量单测均
    **1283/1283 PASS**，宿主矩阵均 **90/90 + 1/1 PASS**。
  - 第三方 API 桥接：`credentialMode`（bearer/source-headers/none）、来源 `headers` 透传（不
    回显/不落盘）、显式 `endpoint` 与 `/responses` 去重、`officialModelProfiles: false` 保留上游
    能力、`models` 白名单在 `resolveModel`/`stream` 强制执行、DSH 归因 UA、`*-responses` 协议族与
    平铺 provider 行识别、订阅认证强制 Responses 传输。
  - 订阅桥接：主备代理 transport 错误 failover（HTTP 响应/中止不重试，保留 rotation 与
    fail-closed）；401 `token_revoked` 强制续期；429 用量限制上游文案；`children.json = inherit`
    回退父会话最近使用账号；嵌套内联密钥递归剥离；订阅 vault/代理 fail-closed 与固定账号测试
    全部保持通过。时区 fallback 仍按选中代理缓存，不因主备 failover 污染其他会话。
  - 双宿主 mock E2E 均 **3/3 PASS**；0.4.0-rc.1 隔离启动、宿主矩阵与包打包校验通过。
- 设置页简化验收（0.2.4，Chrome DevTools 移动端 390×844 视口）：ChatGPT Subscription 默认启用并显示「全部模型」、模型列表默认全选；其他来源供应商默认不选模型、不启用，勾选模型自动启用；路由 ID、认证、Base URL、凭证引用与整形开关仅在「高级设置」中展开，保存后回写正确且无水平溢出。
- 浏览器端到端验收（Chrome DevTools，隔离 DSH Web 0.3.0-rc.3 + 本地 mock 网关）：
  Codex Replica 预设创建会话并发送请求，`exec_command` 工具调用与结果回传完成，
  会话标题与最终回复 `WEB-E2E-COMPLETE` 正常渲染；插件详情显示 **v0.2.3**，
  `preset-codex` / `codex-replica-bridge` / `codex-replica-ui` 三个组件均 Running；
  Settings → Codex Replica 绑定表单正常加载，无控制台错误。
- 官方差分矩阵：`test:parity*` 全部 184 条去重命令中 183 条在最终版本上稳定通过
  （含 `review` 全部 21 个变体与 47 条 MCP 场景）；`goal-budget-limit-steering`、
  `tty-env`、`tty-shell-env` 发现的协议 ID 输出问题已修复并复跑 PASS。唯一顺序运行
  偶发失败的是 `hooks` 组合中的 `hooks-transcript`：官方异步 rollout 写盘导致
  PreToolUse 快照里的 `token_usage_record` 时有时无，同场景单独重试可通过；35 个
  hooks 子场景在 `ab0d74d` 并行复跑中 35/35 PASS（最终提交仅修改 goal/exec 环境变量协议
  ID 与发布测试）。
- Hooks 官方差分：最终提交 `ab0d74d` 上 **35/35 PASS**（3 路并行）；候选 `c115f64`
  同样 35/35 PASS。`hooks-transcript` 在 `c115f64` 的额外 5 次稳定性运行中 4 PASS /
  1 FAIL，唯一失败来自官方异步写盘造成的 PreToolUse `token_usage_record` 快照竞态
  （失败后重跑 2/2 PASS，属非结构性波动；`ab0d74d` 初跑 PASS）。
- 核心官方差分：`default`（双模型）、`followup`、`model-switch-classic`、`hooks-subagent`、
  `hooks-transcript`、`compaction-manual`、`shadow-compaction-auto`、
  `shadow-token-budget-fallback-reminder`、`toolsearch`、`classic-multiagent`、
  `rlite-multiagent-messages`、`rlite-multiagent-config-role-fork-all`、`rlite-alltools`、
  `skills`、`repo-skills`、`review --model gpt-5.5` 共 16/16 PASS；MCP baselines/flows/content
  5/5 PASS；自定义边界场景 4/5 PASS（`rlite-nested-tool-errors` 仅余
  `chunk_id`/`wall_time_seconds`/`current_time` 动态值，归一化后完全一致）。
- 独立 deephooks 复核（`ab0d74d`）：stdin 官方 23 / 复刻 21 条，未配对仅官方
  `SessionStart(resume)` 驱动产物，配对差异仅随机 nickname；A1–A6/B9 无回归；A3 顺序与
  `SubagentStart.turn_id` 一致；B1–B9 通过（R2 第二次 PostToolUse 顺序已与官方 16 行分支
  逐项一致）；transcript 字段级对比除约定噪声与官方 15/16 行竞态分支外无新增结构差异。
- Fresh-eyes 终审：P1（并行批次空等、shadow id 未走协议映射）与 P2 全部修复并复探；
  最终结论“可以发布”。

### 保留残差（诚实记录）

- API-key 路由经 Node fetch 仍发送 `accept-language: *`、`connection: keep-alive`、
  `sec-fetch-mode: cors` 三个传输头；订阅 `proxyFetch` 路由不发（undici 拒绝显式
  `connection` 空值）。请求体与功能头不受影响。
- 确定性 UUIDv7 仅满足 UUIDv7 形态与稳定性，不保证时间递增（新生成的子代理/manual
  compaction id 使用时间有序的 `randomUUIDv7`）。
- Hooks stdin 根 `session_id` 与 shadow `transcript_path` 保留 DSH `codex-<uuid>` 与插件
  私有 `hook_outputs` 路径；影子 transcript 内部的 session_meta/thread/usage id 已映射为
  裸 UUIDv7。如此避免破坏 DSH 内部 session 关联与清理路径。
- 随机 agent nickname、动态时间/耗时、`Chunk ID`/`Wall time`/`current_time`、权限路径
  hash、`model_provider` 配置命名、token 估算数值按规范化或噪声排除；MCP `[redacted]`
  是防凭据泄露的有意安全边界，未为 parity 去掉。
- `history_initialization` 为官方会话级常量（New/Cleared/Resumed/Forked →
  new/cleared/cold_resume/supplied_history）；官方 parity 中 followup 显示 `cold_resume`
  来自官方 `codex exec resume` 新进程驱动，DSH 进程内 follow-up 保持 `new` 属语义正确，
  未改成 `cold_resume`。
- 官方 `hooks-transcript` 的 PreToolUse 快照存在官方异步持久化竞态（同场景偶发包含/
  不含 `token_usage_record`），DSH 按常见稳态顺序生成，无法同时匹配两种时序；官方并行
  第二个 PostToolUse 亦有偶发 15/16 行分支，DSH 对齐其 16 行结构。
- 未做真实账号联调；本机运行版/profile/宿主未在本轮改动或部署。

## Key files

Key modules only; see the repository tree (`src/`, `scripts/`, `tests/`) for the complete inventory. Supporting modules not individually listed below include `src/mcp-*.js`, `src/skills-*.js`, `src/image-*.js`, `src/multi-agent-*.js`, `src/subagent-*.js`, `src/tool-*.js`, `src/token-budget*.js`, `src/preset-config.js`, `scripts/pack-npm.mjs`, and `scripts/release-*.mjs`.

- `index.js` — host plugin: context + tools registration
- `src/context.js` — Codex prompt/context injection
- `src/modes.js` — Codex collaboration modes and `/codex-*` commands
- `src/hooks.js` — Codex `hooks.json` command/MCP-tool hook bridge
- `src/hook-config.js` — TOML/JSON hook/plugin/MCP-server config parsing and plugin fingerprints
- `src/hook-rollout.js`, `src/shadow-context.js`, `src/skills-instructions.js` — official-shaped shadow rollout (initial developer/environment/world_state, `compacted` records, turn UUIDs)
- `src/mcp-hook-client.js` — bundle-side stdio MCP client for plugin MCP hooks with plugin env
- `src/tools.js` — Codex tool definitions, Code Mode `exec`, RLite aliases
- `src/code-mode-child.js` — isolated child-process runtime for Code Mode JS
- `src/code-mode-watchdog.js` — parent-death watchdog for Code Mode children
- `src/os-error.js` — shared Linux errno formatter for model-visible tool errors
- `src/exec-sessions.js` — exec_command / write_stdin session manager
- `src/exec-carveout.js` — bwrap workspace-write protected-metadata carveouts,
  bwrap option preservation/fail-closed validation, Landlock fallback grant
  reconciliation, and synthetic-marker lifecycle/legacy migration
- `src/apply-patch.js` — Codex-style patch application
- `src/goal-state.js` — goal token/budget state
- `src/policy.js` — DSH sandbox/approval policy resolution and path enforcement
- `src/model-catalog.js`, `src/model-profiles.js`,
  `assets/model-profiles.json` — official Codex model profiles (including
  composed runtime multi-agent role hints) and custom catalog snapshots;
  `assets/gpt-6/provenance.json` records extracted prompt assets
- `src/compaction-policy.js` — Codex 0.179.0 auto-compaction trigger policy
  (context-window limits, post-turn threshold, comp_hash/downshift decisions)
- `src/token-budget.js`, `src/token-budget-runtime.js` — experimental
  token-budget config/prompts/status and live window/claim runtime helpers
- `assets/token-budget-defaults.json` — pinned model-owned token-budget
  defaults from Codex `models-manager/models.json`
- `src/responses-transport.js` — classical + RLite Responses transport
- `src/codex-headers.js` — Codex functional HTTP request headers, metadata
  correlation, and derived User-Agent
- `src/provider.js`, `src/report-evidence.js`, `src/provider-entry.js` —
  provider routes, auxiliary report evidence conversion, and bridge rows
- `src/subscription-auth.js` — WSL043 vault/OAuth/proxy bridge
- `src/bridge-config.js`, `src/bridge-settings.js`, `client.js` — binding table
  and **Settings → Codex Replica** UI/API
- `scripts/sync-codex-assets.py`, `scripts/extract-gpt6-assets.py` — pinned
  gpt-5.5 and GPT-6 asset extraction
- `scripts/mock-responses-gateway.js`, `scripts/codex-mock-e2e*.js`,
  `scripts/sdk-drive.js` — deterministic mock gateway and isolated DSH E2E
  harnesses
- `scripts/codex-recorder.js`, `scripts/diff-requests.py`,
  `scripts/parity-check.py`, `scripts/codex-monitor.py` — capture/diff/parity
  and live monitoring
- `tests/*.test.js` — unit tests (`npm test`; latest recorded count in `docs/NOTES.md` under "Current verification")
