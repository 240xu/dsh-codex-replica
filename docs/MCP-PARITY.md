# MCP Model-Visible Protocol Parity

This note records the official Codex 0.179.0 MCP behavior measured with the
isolated differential harness (`scripts/codex-official-mcp-parity.js` against
`scripts/mock-mcp-parity-server.js` and the pinned official binary), the DSH
Codex Replica alignment implemented in this bundle, and the remaining DSH host
limitations that cannot be fixed from a plugin.

## Official probe commands

```bash
node scripts/codex-official-mcp-parity.js --scenario classic-mcp-content --official-only --dump /tmp/mcp-probe/classic-content
node scripts/codex-official-mcp-parity.js --scenario rlite-mcp-content --official-only --dump /tmp/mcp-probe/rlite-content
node scripts/codex-official-mcp-parity.js --scenario classic-mcp-resource-pagination --official-only --dump /tmp/mcp-probe/classic-resources
node scripts/codex-official-mcp-parity.js --scenario rlite-mcp-multi-resources --official-only --dump /tmp/mcp-probe/rlite-multi
node scripts/codex-official-mcp-parity.js --scenario classic-mcp-host-limits --official-only --dump /tmp/mcp-probe/classic-limits
node scripts/codex-official-mcp-parity.js --scenario rlite-mcp-host-limits --official-only --dump /tmp/mcp-probe/rlite-limits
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

- `src/mcp-runtime.js` wraps MCP tool definitions to:
  - strip DSH's host-only image `attachment` field and canonicalize content
    block key order before exposing results to classic history and Code Mode;
  - render the `Wall time: ... Output:` header, text/image/audio/resource
    blocks, prefer non-null `structuredContent`, and keep `isError` handling
    and official RPC error text;
  - override the three resource tools with Codex schemas, field ordering,
    cursor validation, aggregate all-page traversal, `nextCursor` omission on
    aggregate results, and official error wording.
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
  pagination/aggregation, transport replay, and Code Mode media output.
  `package.json` exposes all MCP differential scenarios as
  `npm run test:parity:mcp`.

## Residual DSH host limitations (documented and asserted in parity)

These are enforced inside DSH's `@deepseek-ai/dsh-mcp-client` / MCP SDK
before this plugin can observe the raw MCP result, so a plugin-level workaround
is not possible without changing the DSH host:

1. **Single-server first-page `nextCursor`**: DSH's MCP SDK
   `Client.listResources()` / `listResourceTemplates()` auto-aggregates all
   pages when called without `cursor`, and DSH's bridge passes `undefined`
   when the tool has no cursor. The official single-server first page (items
   plus `nextCursor`) is therefore returned already aggregated with no
   `nextCursor`. Continuation calls with an explicit `cursor` still return a
   single server page, and aggregate all-server listing matches official
   because it also wants all pages.
2. **`data:` URLs in MCP image/audio `data` fields**: the host SDK validates
   block `data` as base64 before the plugin sees it and rejects `data:...`
   values with `Invalid Base64 string`; official accepts and preserves data
   URLs. Normal base64 blocks work and are emitted as data URLs by the
   replica.
3. **`structuredContent: null`**: DSH's MCP result schema rejects null
   `structuredContent` as `expected record, received null`; official treats
   null as absent in classic history and preserves it in Code Mode result
   JSON.
4. **Advertised `outputSchema` enforcement**: DSH validates successful
   `structuredContent` against `outputSchema` and throws for missing,
   mismatched, or null values (`output_schema_missing`,
   `output_schema_invalid`, `output_schema_null`), while official passes the
   raw result/content through. Valid structured content matches exactly.
5. **MCP `isError` rich results**: DSH throws `McpToolError` for `isError:
   true`, flattening the result to diagnostic text. Non-text content blocks
   (image/resource_link) and `structuredContent` are lost; official keeps the
   full content array and structured content and exposes `isError: true` in
   Code Mode.
6. **Content-block key order**: DSH's host schema reconstructs
   `resource_link` / embedded-resource objects in its own field order; the
   replica restores the standard MCP order observed from official Codex, but
   arbitrary non-standard key order chosen by a server is not preserved
   through the DSH host.

All other differences in the MCP differential scenarios are expected to be
zero; the parity script accepts these limitations only through explicit
predicates that also validate the exact alternate DSH shape (see
`hostLimitations` in `scripts/codex-official-mcp-parity.js`).
