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
  These `tests/` files exist only in the source repository and are not
  included in the npm package.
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
   Likewise, host `resources/list`, `resources/templates/list`, and
   `resources/read` normally validate results with Zod schemas (yielding
   `INVALID_RESULT` errors and rejecting null `nextCursor`); the bridge wraps
   those methods' codec `validateResult`/`decodeResult` under the resource
   call's ALS store and the replica normalizes/errors from the raw result.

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
  `rlite-mcp-rich-resources` (8 new commands; 33 total MCP commands in
  `test:parity:mcp`). Unit tests cover the same WAV token estimates,
  two-pass truncation, placeholders, per-model image detail, rmcp top-level
  validation, and resource field ordering.

The Round-8 residual scenarios add:

- **Image pipeline probes and approximation**: official `codex-utils-image`
  enables only the `jpeg`, `png`, `gif`, and `webp` image-crate features, so
  BMP/TIFF/other formats fail decoding and become the processing placeholder;
  GIF is always decoded and re-encoded to PNG (never source-preserved), while
  PNG/JPEG/WebP bytes are preserved verbatim when they fit the model budget.
  The default unified image budget uses original-detail limits
  (`max_dimension: 6000`, `max_patches: 10000`); non-unified profiles use
  high-detail limits (`2048`, `2500`). Official probes measured
  `7000x100` → `6000x86` (classic/unified) and `2048x29` (non-unified), and
  `2048x2048` → `1600x1600` (non-unified), with output formats PNG/JPEG/WebP
  preserved (JPEG quality 85, lossless WebP) and GIF→PNG. Re-encoded outputs
  retain RGB ICC profiles and EXIF metadata; small PNG/JPEG/WebP files with
  ICC/EXIF are preserved byte-for-byte. Legacy `decode_data_url` bounds both
  the base64 payload and decoded bytes at 1 GiB; the
  `SafeImageDecoder` sanitizer (79 MiB / 10,240,000 pixels / quality 90 /
  metadata-stripping) is disabled by default.
  DSH's host `@deepseek-ai/dsh-attachment-local` ships `sharp`, which can
  decode PNG/JPEG/WebP/GIF, resize (`linear` kernel), encode PNG/JPEG/WebP,
  and keep metadata, but has no `triangle` kernel and cannot reproduce Rust
  `image` crate encoders byte-for-byte. The bundle uses a bounded synchronous
  sharp helper (resolved from the host install) to approximate official
  resize dimensions/format/metadata; when sharp is unavailable it falls back
  to the original bytes. `classic/rlite-mcp-image-formats` cover exact
  metadata preservation and unsupported/corrupt placeholders; resize/GIF
  approximations are unit-tested for dimensions/format.
- **Compressed audio duration probing**: official `estimate_tool_audio_tokens`
  uses symphonia duration for compressed containers. Probes established
  exact token boundaries: 140 MPEG-2.5 Layer III 8 kbps/8 kHz frames
  (10.08 s) cost 101 tokens (text 47,560 bytes kept; 47,561 bytes omitted);
  an Ogg Opus page with granule 1199 s costs 11,990 tokens (kept), 1200 s
  costs 12,000 (omitted), and Opus pre-skip is not subtracted from the
  granule. Portable parsers now cover MP3 frame headers/Xing-Info, Ogg
  Opus/Vorbis last granule, MP4 `mdhd` declared audio duration, and WebM EBML
  `Info` duration; unparseable inputs keep the data-URL fallback.
  `rlite-mcp-audio-compressed` verifies the MP3/Ogg token boundaries exactly;
  `classic-mcp-audio-compressed` verifies unsupported-modality sanitization.
  Minimal handcrafted MP4/WebM containers fell back in official symphonia
  probes, so the MP4/WebM parsers are portable declared-duration
  approximations rather than verified byte-level matches; fragmented MP4
  sample counting and WebM Opus packet counting are not reproduced.
  `MAX_AUDIO_SECONDS` (20 min) is not applied to inline audio (official
  inline estimates are uncapped); it caps file-audio token estimates and
  drives provider `RecordingTooLong` compaction retries. Admission belongs to
  the Responses API; `FileBackedToolAudio` is disabled by default and needs a
  host attachment/transcription surface that the replica does not expose.
- **Extended rmcp validation and malformed resource errors**: probes of
  annotations (`null`, empty object `{}`, null fields, duplicate audience,
  wrong types), icons (`src` empty/null, theme null/uppercase/empty,
  null sizes/mimeType, non-array), resource links (size 0/u32 accepted,
  float/negative rejected, null URI, missing name, array `_meta`/annotations),
  resources (empty text vs blob precedence, null text/blob fallback, missing
  URI, bad MIME, null resource), content blocks (null entries, missing/null/
  numeric type, missing/numeric text, empty image MIME/data) and top-level
  fields (`isError` number, array `_meta`, null `content`) all match official
  rmcp behavior. Malformed resource results return exact official errors:
  `resources/list failed: resources/list failed for \`mock\`: Unexpected
  response type` (and the template equivalent) and `resources/read failed:
  resources/read failed for \`mock\` (uri): Unexpected response type`; null
  `nextCursor` is omitted while `""` is retained, and valid reads drop
  unknown fields while keeping `_meta` and preferring `text` over `blob`.
  The host bridge now bypasses SDK result validation for
  `resources/list`, `resources/templates/list`, and `resources/read`
  (capturing raw results through the same scoped codec/ALS bridge as
  `tools/call`), so the replica's rmcp normalization/error text is used.
  `classic/rlite-mcp-resource-edge-errors` cover the full malformed set.
- **New differential scenarios**: `classic-mcp-typed-validation-extended`,
  `rlite-mcp-typed-validation-extended`, `classic-mcp-resource-edge-errors`,
  `rlite-mcp-resource-edge-errors`, `classic-mcp-image-formats`,
  `rlite-mcp-image-formats`, `classic-mcp-audio-compressed`, and
  `rlite-mcp-audio-compressed` (8 new commands; 41 total MCP commands in
  `test:parity:mcp`).

The Round-9 residual scenarios add:

- **MCP elicitation (`tool_call_mcp_elicitation` / `AuthElicitation`)**:
  official 0.179 probes showed the legacy `initialize` request advertises
  `protocolVersion: "2025-06-18"`, `clientInfo:
  {"name":"codex-mcp-client","title":"Codex","version":"0.179.0"}`, and
  capabilities `experimental: {"codex/auth-change":{}}`, `extensions:
  {"codex/connection-lease":{}}`, `elicitation: {"form":{},"url":{}}`.
  During a tool call, server-initiated `elicitation/create` requests in
  form (with or without a form schema), empty-schema, and URL modes all
  receive `{"action":"cancel"}` from the noninteractive exec client; no
  extra model-visible item is produced and the tool result is unchanged.
  Malformed requests return the exact rmcp errors: missing `params` →
  -32602 `missing params`; invalid form/URL schema, missing `requestedSchema`
  or non-string `message` → -32602 `data did not match any variant of
  untagged enum ElicitRequestParamsWire`; URL without `url`, non-object
  params, or top-level schema `type:"array"` use the same error, while
  extra fields, `_meta`, missing deprecated `elicitationId`, bad URL string,
  and form schemas with unknown `mode` are accepted (cancel). `ping`
  returns `{}`; `roots/list` returns `{"roots":[]}`; unsupported server
  requests (`openai/form`, `openai/elicitation/create`,
  `sampling/createMessage`, custom methods) return -32601 with the method
  name as `message` (not `Method not found`).
  DSH's host `dsh-mcp-client` initializes with `capabilities:{}` and
  protocol `2025-11-25`, and its SDK answers server requests with -32601
  `Method not found`. The bundle bridge now (a) aligns legacy
  `initialize` params to Codex's protocol/clientInfo/capabilities while
  preserving auto modern negotiation, and (b) wraps transports used by
  scoped Codex tool/resource calls to emulate the official server-request
  responses above. `classic/rlite-mcp-elicitation` cover initialize
  capabilities plus form/URL/empty/malformed/unknown/ping/roots requests
  exactly.
- **WebM Opus packet counting and fragmented AAC MP4s**: official
  `decoded_sample_count` does not use Info `Duration` for a single-track Opus
  WebM; it sums Opus TOC packet samples from `SimpleBlock`/`Block` payloads.
  Probing established 100 config-0 packets (480 samples each) = 10 tokens
  even when Info declares 1200 s (text boundaries keep at remaining 10 and
  omit at 9), and 101 packets = 11 tokens; WebM `Info` must contain
  `MuxingApp` and `WritingApp` or symphonia probe falls back. For AAC MP4,
  non-fragmented files use declared duration, while fragmented files use
  `initial_samples` (`stsz`/`stz2`) + `trun.sample_count`, require
  moof/mdat pairing, `total_samples <= media_bytes`, one audio track, a
  valid `esds` with `SLConfigDescriptor`, and AAC Main/LC/SSR
  AudioSpecificConfig; 1000 fragment samples at 44.1 kHz / 1024 samples per
  frame = 233 tokens (boundary keep at 233, omit at 232), and an initial
  sample that makes total > mdat bytes or a missing mdat falls back to the
  encoded-size estimate. The portable parsers now implement WebM TOC packet
  counting (including Xiph/fixed/EBML lacing and required Info fields) and
  the fragmented MP4 algorithm (including SL descriptor and ASC parsing).
  `rlite-mcp-audio-containers` verifies both boundaries exactly;
  `classic-mcp-audio-containers` verifies unsupported-modality sanitization
  for WebM/MP4 audio.
- **Audio admission / file-backed audio evaluation**: `MAX_AUDIO_SECONDS`
  (20 min) is not applied to inline audio token estimation (a 1201 s WAV
  costs 12010 tokens); context-level fallback estimates cap encoded size at
  12000 tokens, and file-audio token estimates cap at 1200 s. Responses API
  admission rejects recordings over 20 min; official maps
  `AudioInputErrorKind::RecordingTooLong` and compaction retry drops an
  overlong historical clip when applicable. `file_backed_tool_audio` is
  `UnderDevelopment`/default false; when enabled it uploads tool audio to
  the attachment store, sends file references and captures transcripts.
  DSH's attachment store is image-only and exposes no tool-audio upload or
  transcription provider, so the replica keeps inline audio and documents
  provider-side admission/compaction retry as residual.
- **Resource environment_id and deferredServers boundary**: official
  resource tool schemas include `environment_id` only for
  environment-qualified multi-environment catalogs; single-environment
  catalogs ignore `environment_id` arguments (including blank values and
  no-server list calls) and omit `environment_id` from payloads.
  `deferredServers` is populated only for deferred catalog entries in the
  all-server listing. DSH's `McpResourceProvider` exposes only live scoped
  providers keyed by server name (no environment/deferred metadata), so the
  bundle cannot synthesize those fields; single-environment argument and
  unknown-server behavior now matches official exactly via
  `classic/rlite-mcp-resource-env-args`.
  `rmcp` server-request malformed/unknown-method boundaries are covered by
  the elicitation scenarios; other future rmcp tool-schema fields remain
  residual.
- **New differential scenarios**: `classic/rlite-mcp-elicitation`,
  `classic/rlite-mcp-resource-env-args`, and
  `classic/rlite-mcp-audio-containers` (6 new commands; 47 total MCP
  commands in `test:parity:mcp`, covering the original 42 scenario-model
  runs plus 6 new scenarios).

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
- **Image preparation scope**: the replica implements per-model
  `codex/imageDetail` rules, structural PNG/JPEG/GIF/WebP validation (CRC/
  chunk bounds/zlib inflate, JPEG markers, GIF blocks, WebP chunks), official
  format support (BMP/TIFF/unknown → processing placeholder), exact legacy
  1 GiB base64/decoded byte limits, resize target math, GIF→PNG and resize
  approximation through host sharp, and metadata preservation on preserved
  sources. It cannot reproduce Rust `image` crate resize pixels or PNG/JPEG/
  WebP/GIF encoder bytes exactly; sharp's resize kernel (`linear`), JPEG
  encoder, PNG filters/compression, and WebP output differ from official
  bytes, so resized/re-encoded scenarios are unit-tested for dimensions/
  format rather than exact parity. Sharp is optional: when host resolution
  fails, oversized PNG/JPEG/WebP and GIF fall back to raw bytes. Official
  resize notices, `SafeImageDecoder` (79 MiB/10.24 M pixels, quality 90,
  JPEG output, sRGB ICC conversion), CMYK ICC dropping, animated GIF frame
  handling, and full corrupt-payload decode validation (JPEG entropy/WebP
  bitstreams) remain residual.
- **Audio preparation scope**: the replica mirrors
  `prepare_inline_audio`'s data-URL, canonical MIME, base64, empty/size, and
  placeholder behavior, keeps short valid clips in MCP history (no Code Mode
  25 ms helper omission), and reproduces WAV/MP3/Ogg/WebM Opus/fragmented AAC
  MP4 duration token estimation, encoded-size fallback, and two-pass history
  truncation. Non-fragmented MP4 uses `mdhd` timing while official uses the
  demuxer's track timing (normally equivalent for valid files); fragmented
  MP4 requires our lightweight descriptor/ASC/box parser and does not handle
  encrypted/`enca`, `stz2` field sizes, multiple audio tracks, or exotic
  edit lists. WebM uses the single-audio-track Opus TOC path and declared
  duration for non-Opus codecs; some valid Matroska edge cases (unknown-size
  clusters, multiple clusters/tracks, Vorbis/AAC WebM timing, SeekHead/Cues)
  remain approximate. `MAX_AUDIO_SECONDS` provider admission and compaction
  retry, and file-backed audio upload/transcription, remain outside the
  bundle surface because DSH exposes no tool-audio attachment/transcript
  service.
- **Resource/MCP validation edge wording**: malformed resource list/read
  errors now match official `Unexpected response type` wording and the host
  bridge captures raw resource results. Protocol-level `environment_id`
  (only emitted for environment-qualified multi-environment catalogs) and
  all-server `deferredServers` (deferred/on-demand MCP catalog entries) are
  not exposed by the DSH live resource-provider surface, so those fields are
  not produced; single-environment schemas, `environment_id` argument
  normalization, and unknown-server errors match official exactly.
  Future rmcp field/theme/tool-schema additions not covered by the probes
  may still differ.
- **MCP elicitation/approval scope**: the bundle aligns the noninteractive
  exec protocol path (legacy initialize capabilities/clientInfo, server
  elicitation cancel, ping/roots, unsupported-request -32601, malformed
  -32602). `tool_call_mcp_elicitation` also drives interactive app-server
  tool-approval prompts and persistent approval grants (`Allow`, `Allow for
  this session`, `Allow and don't ask me again`), which have no noninteractive
  DSH host equivalent and are not implemented. DSH host SDK modern
  negotiation still performs a `server/discover` probe on a sibling stdio
  process before the legacy handshake; the bridge aligns the legacy
  handshake parameters globally for host legacy connections, not per Codex
  connection, and intercepts server requests only on transports used by
  scoped replica calls.
- **Code Mode raw wrapped values**: protocol translation applies before the
  Code Mode result, including unsupported-modality sanitization; raw `_meta`
  fields remain on content blocks, and the separate `content()` helper still
  rejects encrypted text and omits <25 ms clips exactly as official.
- **Host SDK resolution**: if the host's `@modelcontextprotocol/client`
  cannot be resolved from `process.argv[1]` or `DSH_INSTALL_DIR`, the bridge
  degrades to the original host validation behavior. The official parity
  environment resolves the host module from the installed DSH binary; the
  legacy-handshake and server-request emulation also depend on this bridge.
