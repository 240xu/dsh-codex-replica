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
node scripts/codex-official-mcp-parity.js --scenario classic-mcp-encrypted-content --official-only --dump /tmp/mcp-probe/classic-encrypted
node scripts/codex-official-mcp-parity.js --scenario rlite-mcp-encrypted-content --official-only --dump /tmp/mcp-probe/rlite-encrypted
node scripts/codex-official-mcp-parity.js --scenario classic-mcp-content-edges --official-only --dump /tmp/mcp-probe/classic-content-edges
node scripts/codex-official-mcp-parity.js --scenario rlite-mcp-content-edges --official-only --dump /tmp/mcp-probe/rlite-content-edges
node scripts/codex-official-mcp-parity.js --scenario rlite-mcp-audio-unsupported --official-only --dump /tmp/mcp-probe/rlite-audio-unsupported
```

The mock server exposes deterministic content tools (`content_blocks`,
`image_only`, `audio_only`, `resource_link_only`, `minimal_resource_link`,
`image_data_url`, `audio_data_url`, `structured_blocks`, `structured_null`,
`structured_empty`, `embedded_resource`, `iserror_blocks`,
`iserror_structured`, output-schema variants, encrypted-text variants,
malformed/extra-field block variants, audio/image payload edge variants,
`--paginate` /
`--resource-prefix=` for paginated, multi-server resource tests.

## Official model-visible shapes

### Classic (`gpt-5.5`)

- Non-structured MCP results become a `function_call_output` item whose
  `output` is an array of content items. The first item is the wall-time
  header `input_text` (`Wall time: <seconds> seconds\nOutput:`); MCP content
  blocks follow in server order:
  - `text` → `input_text`, except a text block whose `_meta` object has the
    boolean `"codex/encryptedContent": true`, which becomes
    `{"type":"encrypted_content","encrypted_content":"<text>"}`;
  - `image` → `input_image` with a `data:<mime>;base64,...` URL (an existing
    `data:` URL is preserved), plus `detail: "original"` for classic models.
    History image preparation normalizes the URL MIME to the decoded image
    format and replaces unreadable payloads with
    `image content omitted because it could not be processed`;
  - `audio` → `input_audio` when the model declares audio input; for
    `gpt-5.5` (text/image only) the item is normalized to
    `input_text` `<audio content omitted because you do not support audio input>`;
    audio-capable models keep **short** valid clips as `input_audio` (MCP
    tool results do **not** use the Code Mode `output_audio_item` 25 ms
    short-clip omission), while history preparation replaces invalid data
    URLs/base64 with `audio content omitted because it could not be processed`
    and unsupported MIME types with
    `audio content omitted because its format is not supported; use wav, mp3, m4a, webm, or ogg`;
  - `resource_link` and `resource` (embedded) blocks → `input_text` whose text
    is the JSON serialization of the normalized MCP block; for example
    `{"type":"resource_link","uri":"mock://linked","name":"linked",...}`.
- A non-null `structuredContent` takes precedence over `content` **unless**
  the converted content contains an `encrypted_content` item: any encrypted
  text forces the content-items array (even when `structuredContent` is
  present). Otherwise `structuredContent` renders as a single string
  `Wall time: ...\nOutput:\n<compact JSON>`; `structuredContent: null`
  is treated as absent.
- `isError: true` results are still rendered from their content/structured
  content in history (the success flag is not serialized in the Responses
  item).
- An advertised `outputSchema` is not compiled or enforced by official Codex:
  an invalid/uncompilable schema still returns the server's
  `content`/`structuredContent` unchanged.
- Official Codex deserializes MCP results through rmcp's typed content
  structs. Unknown fields are dropped, known fields use the serde order
  (`text`: `type,text,_meta,annotations`; image/audio:
  `type,data,mimeType,_meta,annotations`; `resource_link`:
  `type,uri,name,title,description,mimeType,size,icons,_meta,annotations`;
  `resource`: `type,resource,_meta,annotations` with nested
  `uri,mimeType,text|blob,_meta`; `annotations`: `audience,priority,lastModified`;
  `icons`: `src,mimeType,sizes,theme`). Arbitrary non-standard server JSON key
  order is therefore canonicalized, not preserved. `structuredContent` object
  key order is preserved verbatim in both classic and Code Mode output.
- Malformed typed blocks (unknown `type`, missing/non-string required fields,
  invalid optional field types, or `mime_type` instead of required `mimeType`)
  fail the whole MCP call instead of producing the fallback JSON conversion:
  the model sees
  ``tool call error: tool call failed for `<server>/<tool>`\n\nCaused by:\n    Unexpected response type``.
  Missing or null `content` deserializes as `content: []`.

### Responses Lite / Code Mode (`gpt-6.3-astra`)

- MCP nested tool results are JS objects serialized in the order
  `content`, optional `structuredContent` (including `null`), `isError`.
  Content blocks are the same typed, field-normalized MCP blocks (unknown
  fields dropped, `_meta` preserved); Code Mode sees `isError` and typed
  content/structured content without host attachment metadata. An MCP result
  with `_meta.codex/encryptedContent: true` keeps that raw text block in Code
  Mode; only classic/RLite `function_call_output` history converts it to an
  `encrypted_content` item.
- `sanitize_mcp_tool_result_for_model` runs before both history rendering and
  the Code Mode result: content blocks of unsupported modalities are replaced
  with `<image content omitted because you do not support image input>` /
  `<audio content omitted because you do not support audio input>`. For
  example `gpt-6.2-sol` (text/image) sees the audio text placeholder in its
  Code Mode raw result, while `gpt-6.3-astra` (text/image/audio) keeps the
  audio block.
- `image(block)` emits an `input_image` item in the Code Mode
  `custom_tool_call_output` with the image data URL and **no** `detail` field
  (Responses Lite normalizes image detail away).
- `audio(block)` emits an `input_audio` item with the audio data URL. The
  official runtime rejects clips shorter than 25 ms with a text notice
  (`Audio output omitted because the clip is shorter than 25 ms; use a longer clip.`).
  This short-clip omission belongs to the Code Mode `audio()`/`content()`
  output helper, not to MCP tool result history: a direct MCP call returning a
  short valid WAV stays `input_audio` for audio-capable models.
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
  - validate and normalize raw content blocks like rmcp's typed structs:
    missing/null `content` becomes `[]`, unknown fields (including DSH's
    host-only image `attachment`) are dropped, fields are rebuilt in rmcp
    order (`_meta` before `annotations`, icons before `_meta`), and malformed
    blocks return the official `Unexpected response type` tool-call error;
  - apply official `sanitize_mcp_tool_result_for_model` modality handling
    before canonical Code Mode values and history rendering, using the
    execution agent's model profile from `assets/model-profiles.json`;
  - render the `Wall time: ... Output:` header with official
    `from_mcp_content_block` conversion: text `_meta.codex/encryptedContent`
    becomes `encrypted_content`, image/audio use data URLs, resource_link and
    resource blocks become JSON text, encrypted content forces content items
    even when `structuredContent` is present, and malformed blocks fall back
    to JSON text (`"<content>"` on serialization failure);
  - override the three resource tools with Codex schemas, field ordering,
    cursor validation, single-server page/`nextCursor` pass-through, aggregate
    all-page traversal with `nextCursor` omission, and official error wording.
- `src/responses-transport.js` converts MCP/Code Mode tool content blocks into
  ordered Responses content items: `input_text`, `input_image` (classic
  `detail: "original"` or RLite no detail), `input_audio` for audio-capable
  models, `encrypted_content`, and the official unsupported-audio placeholder
  otherwise. Tool audio is validated and canonicalized like
  `prepare_response_items` (MIME aliases, canonical base64, unsupported
  format/processing placeholders) without applying the Code Mode short-clip
  omission. MCP image data URLs are checked for canonical base64 and
  PNG/JPEG/GIF/WebP magic bytes; empty MIME is normalized to the detected
  format and invalid payloads become the official processing placeholder.
- `src/code-mode-child.js` + `src/tools.js` carry `image()` / `audio()` as
  typed media output chunks so Code Mode history preserves their position and
  type instead of flattening them to text.
- `tests/mcp-runtime.test.js`, `tests/responses-transport.test.js`, and
  `tests/tools.test.js` cover block normalization, rendering, resource
  pagination/aggregation, encrypted/audio/image edge conversion, transport
  replay, and Code Mode media output;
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
6. **malformed top-level result shapes**: the host MCP SDK's stdio transport
   validates each inbound JSON-RPC message with `JSONRPCMessageSchema.parse`
   before dispatch; a result with a non-object `_meta` (or other malformed
   top-level field) fails that parse, so the SDK treats the response as
   unknown and leaves the pending call to time out. The bundle resolves the
   host's `@modelcontextprotocol/core/internal` module and patches
   `JSONRPCMessageSchema.parse` (plus a transport `onmessage` fallback) to
   dispatch a schema-safe copy mapped back to the original raw result; the
   Codex wrapper then emits the official `Unexpected response type` error.

The bundle bridge resolves all six for the Codex replica's own calls. The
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

The Round-6 content scenarios add:

- **Encrypted content**: `_meta.codex/encryptedContent: true` text blocks
  become `encrypted_content` items in classic and RLite direct history,
  forcing the content-items array even with non-null `structuredContent`.
  Flag values other than boolean `true` stay `input_text`; Code Mode raw
  `CallToolResult` JSON keeps the original `_meta` text block and
  `structuredContent`.
- **Content edge conversion and validation**: extra fields are dropped,
  rmcp field order including `_meta`/icons/annotations is restored,
  resource_link/resource blocks render as normalized JSON text, malformed
  blocks return the official `Unexpected response type` tool-call error,
  missing/null `content` becomes `[]`, and image/audio history preparation
  matches official placeholders and MIME normalization. `rlite-mcp-audio-unsupported`
  runs the edge set on `gpt-6.2-sol` to verify unsupported-modality audio
  sanitization reaches the Code Mode raw result as well as history.

The Round-7 residual scenarios add:

- **Audio duration token budgeting and history preparation order**: official
  `McpToolOutput::response_payload` truncates content items with the
  serialization-allowance policy (`tokens: 10000` → 12,000 tokens) and
  `estimate_tool_audio_tokens`: inline audio costs 10 tokens/second
  (`ceil(24 kHz samples / 2400)`), derived from the WAV container duration
  (including streamed and short-RIFF recovery), or falls back to
  `approx_token_count(data_url)` when the container cannot be probed. History
  recording applies the same budget a second time (unless file-backed audio
  metadata marks it applied), so boundary notices can themselves be truncated
  (`[o…6 tokens truncated….]`) and omitted items append
  `[omitted N text items ...]` / `[omitted N audio items ...]`.
  `prepare_inline_audio` validation/canonicalization runs during history media
  preparation *after* truncation: a large unreadable or invalid-base64 data
  URL is omitted by the token budget before it can become a processing
  placeholder, while small invalid audio gets the official placeholder. Under
  the 12,000-token history budget a >50 MiB audio data URL is likewise omitted
  before `prepare_inline_audio` can emit its too-large placeholder; the helper
  still enforces the official 50 MiB acceptance/base64 bounds and too-large
  placeholder for direct/other contexts.
  The 20-minute `MAX_AUDIO_SECONDS` limit is not a local inline duration
  placeholder; inline duration drives the token budget and omission notice.
  Code Mode raw `CallToolResult` JSON is not truncated or placeholder-rewritten.
- **Image detail and size edges**: `_meta.codex/imageDetail` is propagated from
  `from_mcp_content_block`. With the default unified image budget, known
  classic profiles always emit `detail: "original"` regardless of low/auto/
  original metadata; Responses Lite omits `detail`. For non-unified profiles
  (synthetic/unknown classic profile fallback), `auto` is preserved, `high`
  stays `high`, `original` is downgraded to `high`, and `low` produces the
  official `detail 'low' is not supported` placeholder. MCP image history
  preparation runs after truncation and validates canonical base64, normalized
  data-URL MIME casing, PNG/JPEG/WebP/GIF magic bytes, empty MIME
  normalization, remote-URL and unreadable placeholders, and the official
  legacy `MAX_PROMPT_IMAGE_INPUT_BYTES` (1 GiB) size placeholder.
- **rmcp typed validation completion**: `icons[].theme` is restricted to
  `light`/`dark`; top-level `_meta` must be an object (or null/absent);
  top-level `isError` must be boolean (or null/absent); null/absent `isError`
  is omitted from Code Mode raw results while `structuredContent: null` is
  retained; unknown top-level/content fields are dropped. The host MCP SDK's
  transport schema and `CallToolResult` guard otherwise drop malformed result
  messages (causing request timeouts); the bundle's host bridge installs a
  schema-safe copy at `JSONRPCMessageSchema.parse`/transport dispatch mapped
  back to the raw result, so the wrapper can emit the official
  `Unexpected response type` error.
- **Resource tool audit**: single-server and aggregate resource/template items
  use rmcp field order `server, uri/uriTemplate, name, title, description,
  mimeType, [size], icons, _meta, annotations`, normalize icons/annotations,
  and drop unknown fields. `read_mcp_resource` normalizes `server, uri,
  contents, _meta` and nested `uri, mimeType, text|blob, _meta`, drops unknown
  fields, rejects blank server/URI with `server must be provided` / `uri must
  be provided`, and includes ` (uri)` in translated JSON-RPC read errors.
  `classic-mcp-rich-resources` and `rlite-mcp-rich-resources` cover paginated
  rich items, templates, multi-content/blob reads, missing-resource errors,
  and blank-argument errors.
- **New differential scenarios**: `classic-mcp-audio-budget`,
  `rlite-mcp-audio-budget`, `classic-mcp-image-edges`,
  `rlite-mcp-image-edges`, `classic-mcp-typed-validation`,
  `rlite-mcp-typed-validation`, `classic-mcp-rich-resources`, and
  `rlite-mcp-rich-resources` (8 new commands; 34 total MCP commands in
  `test:parity:mcp`). Unit tests cover the same WAV token estimates,
  two-pass truncation, placeholders, per-model image detail, rmcp top-level
  validation, and resource field ordering.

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
- **Image preparation scope**: the replica now applies per-model
  `codex/imageDetail` rules, canonical base64/MIME/format detection, empty MIME
  normalization, remote/processing/too-large placeholders, and the legacy
  1 GiB byte limit. It still does not reproduce the official image pipeline's
  resize/re-encode behavior (2048/6000 max dimensions, patch budgets,
  image-resize notices, preserving PNG/JPEG/WebP bytes while re-encoding
  GIF/BMP/TIFF and other formats to PNG/JPEG, metadata/ICC/EXIF handling,
  `SafeImageDecoder`'s 79 MiB sanitizer/pixel limits, or the full pixel
  budget). A valid GIF is preserved as `image/gif` rather than re-encoded to
  the official PNG bytes; parity scenarios cover PNG/JPEG/WebP only.
- **Audio preparation scope**: the replica mirrors
  `prepare_inline_audio`'s data-URL, canonical MIME, base64, empty/size, and
  placeholder behavior, keeps short valid clips in MCP history (no Code Mode
  25 ms helper omission), and now reproduces WAV duration token estimation,
  encoded-size fallback, and two-pass history truncation. Duration probing for
  compressed formats (MP3/MP4/WebM/OGG) is not implemented, so those formats
  use the data-URL encoded-size fallback; `MAX_AUDIO_SECONDS` admission and
  file-backed audio/transcripts remain outside the bundle surface.
- **Resource/MCP validation edge wording**: malformed resource list/read
  results use the replica's `Unexpected response type` wrapper error; rmcp's
  exact host/transport error text for malformed resource payloads and
  protocol-level `environment_id`/deferred-server fields are not exposed by
  the DSH resource surface. Future rmcp field/theme additions not covered by
  the probes may still differ.
- **Code Mode raw wrapped values**: protocol translation applies before the
  Code Mode result, including unsupported-modality sanitization; raw `_meta`
  fields remain on content blocks, and the separate `content()` helper still
  rejects encrypted text and omits <25 ms clips exactly as official.
- **Host SDK resolution**: if the host's `@modelcontextprotocol/client`
  cannot be resolved from `process.argv[1]` or `DSH_INSTALL_DIR`, the bridge
  degrades to the original host validation behavior. The official parity
  environment resolves the host module from the installed DSH binary.
