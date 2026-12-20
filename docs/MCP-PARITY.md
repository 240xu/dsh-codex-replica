# MCP Model-Visible Protocol Parity

This note records the official Codex 0.179.0 MCP behavior measured with the
isolated differential harness (`scripts/codex-official-mcp-parity.js` against
`scripts/mock-mcp-parity-server.js` and the pinned official binary), the DSH
Codex Replica alignment implemented in this bundle, and the host-bridge
workaround that bypasses DSH's MCP result validation for model-visible parity.

## Official probe commands

```bash
node scripts/codex-official-mcp-parity.js --scenario classic-mcp-content --official-only --dump /tmp/mcp-probe/classic-content
node scripts/codex-official-mcp-parity.js --scenario rlite-mcp-content --official-only --dump /tmp/mcp-probe/rlite-content
node scripts/codex-official-mcp-parity.js --scenario classic-mcp-resource-pagination --official-only --dump /tmp/mcp-probe/classic-resources
node scripts/codex-official-mcp-parity.js --scenario rlite-mcp-multi-resources --official-only --dump /tmp/mcp-probe/rlite-multi
node scripts/codex-official-mcp-parity.js --scenario classic-mcp-host-limits --official-only --dump /tmp/mcp-probe/classic-limits
node scripts/codex-official-mcp-parity.js --scenario rlite-mcp-host-limits --official-only --dump /tmp/mcp-probe/rlite-limits
node scripts/codex-official-mcp-parity.js --scenario classic-mcp-residual --official-only --dump /tmp/mcp-probe/classic-residual
node scripts/codex-official-mcp-parity.js --scenario rlite-mcp-residual --official-only --dump /tmp/mcp-probe/rlite-residual
node scripts/codex-official-mcp-parity.js --scenario classic-mcp-redaction --official-only --dump /tmp/mcp-probe/classic-redaction
node scripts/codex-official-mcp-parity.js --scenario rlite-mcp-redaction --official-only --dump /tmp/mcp-probe/rlite-redaction
```

The mock server exposes deterministic content tools (`content_blocks`,
`image_only`, `audio_only`, `resource_link_only`, `minimal_resource_link`,
`image_data_url`, `audio_data_url`, `structured_blocks`, `structured_null`,
`structured_empty`, `embedded_resource`, `iserror_blocks`,
`iserror_structured`, output-schema variants) and `--paginate` /
`--resource-prefix=` for paginated, multi-server resource tests.

## Official model-visible shapes

### Classic (`gpt-5.5`)

- Non-structured MCP results become a `function_call_output` item whose
  `output` is an array of content items. The first item is the wall-time
  header `input_text` (`Wall time: <seconds> seconds\nOutput:`); MCP content
  blocks follow in server order:
  - `text` → `input_text`;
  - `image` → `input_image` with a `data:<mime>;base64,...` URL (an existing
    `data:` URL is preserved), plus `detail: "original"` for classic models;
  - `audio` → `input_audio` when the model declares audio input; for
    `gpt-5.5` (text/image only) the item is normalized to
    `input_text` `<audio content omitted because you do not support audio input>`;
  - `resource_link` and `resource` (embedded) blocks → `input_text` whose text
    is the JSON serialization of the raw MCP block (server field order); in
    the probe this is
    `{"type":"resource_link","uri":"mock://linked","name":"linked",...}`.
- A non-null `structuredContent` takes precedence over `content`: the output
  is a single string `Wall time: ...\nOutput:\n<compact JSON>`; `structuredContent: null`
  is treated as absent.
- `isError: true` results are still rendered from their content/structured
  content in history (the success flag is not serialized in the Responses
  item).
- An advertised `outputSchema` is not compiled or enforced by official Codex:
  an invalid/uncompilable schema still returns the server's
  `content`/`structuredContent` unchanged.
- Known MCP content blocks are normalized to the MCP typed-struct field order
  (for example `resource_link`: `type,uri,name,title,description,mimeType,size,
  annotations`; `annotations`: `audience,priority,lastModified`; embedded
  `resource`: `uri,mimeType,text`). Arbitrary non-standard server JSON key
  order is therefore canonicalized, not preserved. `structuredContent` object
  key order is preserved verbatim in both classic and Code Mode output.

### Responses Lite / Code Mode (`gpt-6.3-astra`)

- MCP nested tool results are JS objects serialized in the order
  `content`, optional `structuredContent` (including `null`), `isError`.
  Content blocks are raw MCP blocks; Code Mode sees `isError` and typed
  content/structured content without host attachment metadata.
- `image(block)` emits an `input_image` item in the Code Mode
  `custom_tool_call_output` with the image data URL and **no** `detail` field
  (Responses Lite normalizes image detail away).
- `audio(block)` emits an `input_audio` item with the audio data URL. The
  official runtime rejects clips shorter than 25 ms with a text notice
  (`Audio output omitted because the clip is shorter than 25 ms; use a longer clip.`).
- `text(...)` after `JSON.stringify(result)` preserves resource links and
  embedded resources inline.

### Resource tools

- `list_mcp_resources({server})` / `list_mcp_resource_templates({server})`
  pass through the server's page payload including `nextCursor`; a
  continuation call with `cursor` returns the next page. The response is a
  JSON string (in both classic history and Code Mode).
- `cursor` without a `server` fails with exactly
  `cursor can only be used when a server is specified`.
- Aggregate `list_mcp_resources({})` / `list_mcp_resource_templates({})` call
  every configured server, follow all of each server's pages, sort servers by
  name, and emit no `nextCursor` field.
- Resource item order is `{server, uri, name, title, description, mimeType,
  size, annotations, _meta}` (templates use `uriTemplate`), matching the
  field order observed from the official CLI.
- Server JSON-RPC errors are wrapped as
  `<method> failed: <method> failed for \`<server>\`: Mcp error: <code>: <message>`
  and unknown-server/read errors keep the official text.

## DSH implementation notes

- `src/mcp-host-bridge.js` locates the host's already-loaded
  `@modelcontextprotocol/client` module at runtime (via `createRequire` from
  the real `process.argv[1]` or `DSH_INSTALL_DIR`, with no static
  `@deepseek-ai/*` import) and wraps two `Client.prototype` methods, scoped
  with `AsyncLocalStorage`:
  - `_resolveOutboundCodec` returns a per-call codec proxy for `tools/call`
    while the Codex wrapper is executing, capturing the raw MCP result before
    DSH's host validation rejects it; outside the wrapper the original codec
    and validation are untouched.
  - `listResources` / `listResourceTemplates` issue a single-page
    `this.request` when the Codex resource override is active and no cursor
    was supplied; outside that scope the SDK's auto-aggregating behavior is
    unchanged.
  - It also patches the host's `@modelcontextprotocol/client/validators/ajv`
    `AjvJsonSchemaValidator.prototype.getValidator`: when DSH's sync-time
    `compileOutputCheck` encounters an uncompilable advertised schema, the
    validator falls back to an always-valid validator instead of throwing
    before the server call. The plugin starts bridge installation at module
    load and returns that promise from `apply`, so later MCP client rows sync
    after the fallback is installed.
  - Its `Client.prototype.listTools` wrapper caches each raw tool's advertised
    `outputSchema` (keyed by raw name, description, and input schema) for the
    replica's Code Mode declarations. This preserves the official
    `CallToolResult<...>` signature even when DSH's host drops a schema that
    its own validator considers unsupported.
- `src/mcp-runtime.js` wraps MCP tool definitions to:
  - consume the captured raw MCP result when available (including
    `outputSchema` missing/mismatched/null results, `structuredContent: null`,
    image/audio `data:` URLs, and rich `isError` results), falling back to the
    host error path for redacted/credential-template error text and RPC
    errors;
  - strip DSH's host-only image `attachment` field and canonicalize content
    block key order (including nested `annotations` and `icons`) before
    exposing results to classic history and Code Mode;
  - render the `Wall time: ... Output:` header, text/image/audio/resource
    blocks, prefer non-null `structuredContent`, and keep `isError` handling
    and official RPC error text;
  - override the three resource tools with Codex schemas, field ordering,
    cursor validation, single-server page/`nextCursor` pass-through, aggregate
    all-page traversal with `nextCursor` omission, and official error wording.
- `src/responses-transport.js` converts MCP/Code Mode tool content blocks into
  ordered Responses content items (`input_image` with classic
  `detail: "original"` or RLite no detail, `input_audio` for audio-capable
  models, and the official unsupported-audio placeholder otherwise). Model
  audio capability comes from `assets/model-profiles.json` `inputModalities`
  (extracted by `scripts/extract-gpt6-assets.py` from the pinned
  `models.json`).
- `src/code-mode-child.js` + `src/tools.js` carry `image()` / `audio()` as
  typed media output chunks so Code Mode history preserves their position and
  type instead of flattening them to text.
- `tests/mcp-runtime.test.js`, `tests/responses-transport.test.js`, and
  `tests/tools.test.js` cover block normalization, rendering, resource
  pagination/aggregation, transport replay, and Code Mode media output;
  `tests/mcp-host-bridge.test.js` covers the scoped codec/listResources
  patches, Ajv compile fallback, redaction helper, and reload idempotence.
  `package.json` exposes all MCP differential scenarios as
  `npm run test:parity:mcp`.

## Bypassed DSH host limitations

The host source in `/opt/dsh-0300rc/node_modules/@deepseek-ai/dsh-mcp-client`
originally enforced all of the following before the bundle could observe the
raw result:

1. **`outputSchema` missing/mismatched/null**: host `createExecutor` validates
   `specTypeSchemas.CallToolResult`, then `outputCheck.check(structuredContent)`
   throws `MCP_INVALID_RESULT` instead of passing the server's content/value
   through.
2. **`structuredContent: null`**: the host MCP SDK's legacy wire
   `CallToolResultWireSchema` rejects null `structuredContent` as
   `expected record, received null`.
3. **image/audio `data:` URLs**: the same wire schema validates block `data`
   as base64 (`Invalid Base64 string`), rejecting existing `data:` URLs.
4. **rich `isError` results**: host `createExecutor` throws `McpToolError`
   with `extractText`/`projectContent` flattened text, dropping image,
   resource_link, audio, embedded resource, and `structuredContent`.
5. **single-server first-page `nextCursor`**: host
   `McpResourceProvider.request` calls SDK `listResources(undefined, options)`
   which runs `_listAllPages`, hiding the first page's `nextCursor`; DSH's
   provider surface only exposes `{ request }`, `ctx.mcpManager` exposes no raw
   connection, and the tool definition closure exposes no client.

The bundle bridge resolves all five for the Codex replica's own calls. The
formerly `*-host-limits` and pagination scenarios now compare with **no**
allowed differences; `scripts/codex-official-mcp-parity.js` has no
host-limitation allowlist.

The Round-4 residual scenarios add:

- **Uncompilable `outputSchema`**: official passes through; DSH host's
  `compileOutputCheck` is bypassed through the scoped Ajv fallback and the raw
  result is captured.
- **Non-standard content key order**: official canonicalizes typed MCP blocks;
  the replica matches including nested annotations/icons order while keeping
  `structuredContent` order.
- **`isError` credential redaction**: DSH's template/OAuth redaction is
  resolved from the server configuration (`ctx.get('loader')` mcp-client or
  manager-server rows, plus `mcpManager` config) and the `credentials`
  service. All resolved secret values and their URL-encoded forms are
  recursively replaced with `[redacted]` across text, resource_link fields,
  nested structuredContent, and object keys, preserving the full official
  block/structured shape. The candidate's host projection is checked against
  the host's redacted error text; on any mismatch or unavailable credential
  resolution the wrapper falls back to the host's flattened redacted error.
  The parity scenario canonicalizes official secret values to `[redacted]`
  and verifies the replica emits no raw or URL-encoded secret.

## Residual edge cases

- **Rotated/historical credential values**: redaction resolves current
  configuration templates and the current OAuth grant access token. Values
  that the host connection remembered from an earlier credential rotation and
  that no longer appear in current config/record cannot be recovered; if such
  a value appears in the text projection, validation against the host's
  redacted error fails and the wrapper falls back to the flattened redacted
  error. A rotated value appearing only outside the text projection remains a
  documented edge of the structural-preserving path.
- **Validation-error redaction**: for non-`isError` host validation errors
  whose message contains `[redacted]`, the wrapper still falls back to the
  host error path rather than guessing; `isError` results use the resolved
  secret-set redaction above.
- **Ajv patch scope/timing**: the compile fallback is installed on the host
  Ajv validator class for the process (needed because `compileOutputCheck`
  runs at MCP sync time, before a Codex session exists). It only changes
  behavior for schemas that previously failed to compile; valid schemas keep
  their validator. Servers whose tool sync completes before the bundle's
  bridge preload finishes would retain the host compile error.
- **Non-standard content-block key order**: the replica restores the standard
  MCP field order observed from official Codex; arbitrary non-standard field
  order chosen by a server is canonicalized rather than preserved (matching
  official typed-block normalization).
- **Host SDK resolution**: if the host's `@modelcontextprotocol/client`
  cannot be resolved from `process.argv[1]` or `DSH_INSTALL_DIR`, the bridge
  degrades to the original host validation behavior. The official parity
  environment resolves the host module from the installed DSH binary.
