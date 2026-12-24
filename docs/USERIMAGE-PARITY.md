# User-Attached Image Parity (Official Codex 0.179.0 vs DSH Replica)

This note records the model-visible request differences and fixes for
user-attached images and `view_image` results between the official Codex CLI
0.179.0 (`codex exec -i <file>`) and the DSH Codex Replica driven through the
SDK (`session/query` or `session/prompt`). All observations were made against
the local mock Responses gateway in isolated temporary homes/workspaces.

## Reproduce

```bash
# Clean images (PNG/JPEG/WebP, including metadata/16-bit variants): exact parity.
node scripts/codex-official-parity.js --scenario userimage
node scripts/codex-official-parity.js --scenario userimage --model gpt-6.3-astra

# Edge scenarios added with this fix.
node scripts/codex-official-parity.js --scenario userimage-paths
node scripts/codex-official-parity.js --scenario userimage-mime
node scripts/codex-official-parity.js --scenario userimage-invalid
node scripts/codex-official-parity.js --scenario userimage-unsupported-mime
node scripts/codex-official-parity.js --scenario userimage-many
node scripts/codex-official-parity.js --scenario userimage-history
node scripts/codex-official-parity.js --scenario userimage-cold-resume
node scripts/codex-official-parity.js --scenario userimage-ref-collision
node scripts/codex-official-parity.js --scenario userimage-ref-collision-cold
node scripts/codex-official-parity.js --scenario image

# All of the above plus the existing view_image scenario.
npm run test:parity:userimage
```

`scripts/sdk-drive.js` accepts ordered `CODEX_SDK_CONTENT_BLOCKS_FILE` /
`CODEX_SDK_CONTENT_BLOCKS` blocks, `CODEX_SDK_FOLLOWUP_CONTENT_BLOCKS_FILE` for
warm follow-ups, `CODEX_SDK_RESUME_CONTENT_BLOCKS_FILE` for cold resumes, and
`CODEX_SDK_USE_PROMPT=1` to use `session/prompt` instead of `session/query`.

## Official source evidence (rust-v0.179.0)

* Detail normalization (`codex-rs/core/src/client_common.rs:89-135`):
  `normalize_image_details` walks every user message and function/custom tool
  output image. `normalize_image_detail`:
  * omits `detail` entirely when `model_info.use_responses_lite` is true;
  * otherwise rewrites `detail: "original"` to `DEFAULT_IMAGE_DETAIL` (`high`)
    when `!model_info.supports_image_detail_original`;
  * leaves all other values unchanged (`protocol/src/models.rs:1048-1055`).
* Bundled model catalog (`codex-rs/models-manager/models.json`): all 15 shipped
  models have `supports_image_detail_original: true`; `use_responses_lite` is
  true on the 14 GPT-6/Daybreak/auto-review models and false on `gpt-5.5`.
  Unknown/fallback models use `supports_image_detail_original: false`
  (`models-manager/src/model_info.rs:132`).
* Model lookup (`models-manager/src/manager.rs:1316-1359`): candidates match by
  longest catalog-slug prefix; if that misses, one leading provider namespace
  is stripped (`namespace/slug`, namespace `[A-Za-z0-9_-]+`, suffix without
  `/`) and the suffix is retried by longest prefix.
* `view_image` (`core/src/tools/handlers/view_image.rs:196-210`): returns
  `detail: "original"` when unified image budget is active (default for
  shipped models) or when the model supports original detail and the call
  requests it; otherwise `high`; history preparation then applies the same
  normalization above.
* Local image tags/errors (`protocol/src/models.rs:1930-2118`):
  `<image name=[Image #N] path="...">` wraps the image item; paths are inserted
  raw without escaping. Earlier CLI handling reads files and produces a tagged
  `image content omitted because it could not be processed` placeholder for
  readable-but-unprocessable bytes; session history preparation replaces
  invalid image items with `image content omitted because it could not be
  processed` (`core/src/session/tests.rs:2970-3100`).

## Official CLI behavior (observed)

For each `-i`/`--image` argument, in command-line order, Codex appends content to
the initial user message before the prompt text:

```text
<image name=[Image #1] path="red.png">
{ "type": "input_image", "image_url": "data:image/png;base64,...", "detail": "original" }
</image>
<image name=[Image #2] path="photo.jpg">
{ "type": "input_image", "image_url": "data:image/jpeg;base64,...", "detail": "original" }
</image>
Describe these images.
```

* **Label path is the exact argument string**: `-i red.png` emits `path="red.png"`,
  `-i ./red.png` emits `./red.png`, `-i /abs/file.png` emits the absolute path.
  A path containing `..` is opened literally (`sub/../alpha.png` works when
  `sub/` exists and is labelled verbatim). The path is inserted raw with no
  escaping (`a&"<b>.webp` is preserved).
* **MIME is sniffed from bytes, not from the filename**: PNG bytes named
  `png_as.jpg` become `data:image/png;base64,...`; JPEG bytes named
  `jpg_as.png` become `data:image/jpeg;base64,...`; extensionless files work.
* **Original bytes are preserved** for PNG, JPEG, and WebP within the observed
  preserve limits: 8-bit/16-bit, alpha, EXIF/comment/ICC metadata, and 4.8 MP
  images all arrived byte-identical (including metadata). Detailed preservation
  limits observed:
  * longest side <= 6000 px;
  * width * height <= 10,240,000 px (3200x3200 preserved, 3201x3200 downscaled);
  * images above either limit are downscaled and re-encoded in the same format
    family: PNG becomes RGBA PNG, JPEG stays RGB JPEG, WebP becomes RGBA WebP.
    Observed examples from generated fixtures: `6001x1 -> 6000x1`,
    `4000x4000 -> 3200x3200`, `4000x3000 -> 3669x2752`,
    `3201x3200 -> 3168x3168` (RGBA PNG), `10000x10000 -> 3200x3200` PNG,
    `30000x1`/`65536x1 -> 6000x1` PNG. Official accepts these huge inputs and
    downscales them rather than rejecting.
* **GIF is converted to a single-frame RGBA PNG** (first frame), even for
  `detail: "original"`; animated and static GIFs both took this path. The PNG
  bytes come from Rust's `image`/`png` encoders (for small images stored-deflate
  filter 0; larger images use adaptive filters/Paeth) and are not byte-identical
  to sharp/libvips output.
* **`detail` depends on the model** (probed with the official CLI):
  * `gpt-5.5`: `"detail": "original"` (user, tool output and `view_image`);
  * `gpt-6.3-astra` (Responses Lite): omits `detail` entirely;
  * unknown model `m`, unknown uppercase `GPT-5.5`, or multi-segment namespace
    `foo/bar/gpt-5.5`: `supports_image_detail_original=false`, so `original`
    is downgraded to `"high"` (for user images and `view_image` outputs);
  * `gpt-5.5-2026` and single-namespace `custom/gpt-5.5` match the `gpt-5.5`
    profile (longest prefix); `custom/gpt-6.3-astra` matches RLite and omits
    `detail`.
* **Image numbering counts every `-i` argument**, including failed ones:
  `-i red.png -i missing.png -i alpha.png` emits `[Image #1]`, a missing-path
  error text, then `[Image #3]`. Readable-but-invalid images (text, corrupt or
  truncated PNG, real BMP/TIFF/ICO/SVG) emit a tag pair around
  `image content omitted because it could not be processed` and also advance
  the index. Empty/unsupported files behave the same at the CLI.
* **Error paths**:
  * unreadable/missing path (including a directory): no tag; a bare input text
    `Codex could not read the local image at \`<path>\`: <os error>` (observed
    `No such file or directory (os error 2)` and `Is a directory (os error 21)`);
  * the label index still advances for both kinds of failure.
* **No observed image-count cap at 21 images** (21 repeated `-i red.png` produced
  21 tagged images); the prompt is preserved verbatim after the image blocks.
* **History replay**: a resumed turn replays earlier image tags/data URLs and
  appends new `[Image #1]...` tags for new `-i` arguments; numbering restarts
  per turn. Cold resume (`codex exec resume --last`) preserves the same replay.
* `codex exec -i <image> -` with stdin `Describe this image.\n` reproduces the
  archived `codex-golden-userimage-requests.jsonl`: because `--image <FILE>...`
  is variadic, `-` is consumed as a second image path (producing the missing
  path error for `-`) and the prompt is read from stdin, retaining its trailing
  newline.

## DSH Replica: host seams and differences

DSH attachment admission happens before the bundle sees the message:

* SDK server `durablePromptContent` -> `admitEncodedImages` ->
  `LocalAttachmentStore.saveImages` (`dsh-attachment/lib/index.js:98`,
  `dsh-attachment-local/lib/index.js:1065`). `decodeBase64` runs inside
  `admitEncodedImages` before `saveImages`. This path does not call
  `attachments.admitPromptContent`.
* HTTP/API prompt admission (`dsh-api-session-controller/src/commands.ts:366-388`)
  resolves staged file/image receipts and calls
  `ctx.attachments.admitPromptContent(content)`. Host `admitPromptContent`
  checks the combined stored+encoded image count and aggregate bytes against
  `maxImagesPerMessage`/`maxMessageImageBytes` whenever any stored image part is
  present, before calling `admitEncodedImages` for encoded parts.
* Browser image uploads use `FileUploads.uploadImageStream`
  (`dsh-client-file-upload/src/index.ts:154`), which rejects declared
  `mediaType` values not in `limits.mediaTypes` before reading bytes or calling
  `attachments.saveImages`; generic files use `uploadStream` and become file
  receipts. The HTTP route is `POST /api/session/uploadFileBinary` with query
  `sessionId`, optional `mediaType` (image staging when present) and `name`.
* `session/query` validates content blocks first (`queryContent` in
  `dsh-sdk-jsonrpc-server/src/query-content.ts`): only
  png/jpeg/webp/gif declared MIME types and canonical non-empty base64 (later)
  are accepted; `session/prompt` does not run that block schema pre-validation.
* Web UI `encodeImage` sends `mediaType` from browser `file.type` (not byte
  sniffing) and only allows png/jpeg/webp/gif; the browser exposes only the
  basename (`File.name`), never an absolute path. It serializes attachments
  before the text block, matching Codex's order. InputBar intake pre-checks
  only png/jpeg/webp/gif as images (`IMAGE_MEDIA_TYPES`), the file picker
  `accept` lists those four, and a subagent continuation refuses any other
  `file.type` with `image.unsupportedType`. An ordinary (non-continuable)
  Web UI session does not reject an unsupported image type outright: it treats
  it as a generic file draft (`uploadStream`), so prompt admission carries a
  file receipt, not an image block.
* `LocalAttachmentStore` normalizes every admitted image
  (`dsh-attachment-local/lib/index.js:213,256,329`): bytes pass through only
  when the image is not GIF/animated, carries no retained metadata, is 8-bit
  sRGB, and fits `maxBytes` 4 MiB, `maxPixels` 4,194,304, `maxDimension` 8192.
  Otherwise it re-encodes (alpha -> WebP quality 85/75/60; opaque -> JPEG
  quality 85/75/60) and downscales to those limits.
* Attachment refs store `attachmentId` (sha256 of normalized bytes only — no
  original name/path information), normalized `mediaType/width/height/bytes`,
  `originalDimensions` when downscaled, and a sanitized display `name`
  (directory components and control characters are stripped by `displayName`).
  The original client path is not stored by the host. `imageHostPath(ref)`
  returns `<DSH_HOME>/attachments/v1/objects/<2>/<sha256>` (no extension).
  Extra enumerable fields on a ref are ignored by host `readImage`/UI/host
  request-image variants and survive message/session JSON persistence (used by
  the bundle fields below).
* Host admission limits (defaults): 20 images/message, 50 MiB/image, 200 MiB
  aggregate message bytes, 64 MP decoded pixels, 65535 px per side.

## Fixes in this patch

1. **Model profiles and `detail`** (`src/model-profiles.js`,
   `src/responses-transport.js`, `assets/model-profiles.json`,
   `scripts/extract-gpt6-assets.py`)
   * Extracted `supportsImageDetailOriginal` from official `models.json` into
     every bundled profile (all true); `CLASSIC_MODEL_PROFILE` (unknown/fallback
     models) sets it false, and standalone custom model-catalog entries that
     omit the field also default to false (official serde default). A sparse
     override of a bundled model inherits the bundled value unless it sets the
     field explicitly.
   * `getModelProfile`/`profileFor` now mirror official longest-prefix lookup
     plus one leading namespace segment (`gpt-5.5-2026`, `custom/gpt-5.5`,
     `custom/gpt-6.3-astra`; multi-segment and case-mismatched names stay
     fallback).
   * The effective catalog is the binding's `modelCatalogJson` when present,
     otherwise the preset catalog (including `model_catalog_json` from a file
     or `$CODEX_HOME/config.toml`). It is snapshotted before a call is admitted,
     so later disk or preset changes affect only subsequent calls.
   * `input_image.detail` is omitted for RLite, `"high"` when the effective
     profile has `supportsImageDetailOriginal: false`, otherwise `"original"`,
     applied uniformly to user images and tool-result images.
2. **Image originals sidecar, ref identity, and path metadata**
   (`src/image-originals.js`, `src/provider-entry.js`,
   `src/responses-transport.js`, `src/tools.js`)
   * Wrapper-returned refs carry two stable bundle metadata fields:
     `codexClientPath` (raw client `name`/path before DSH sanitization) and
     `codexImageKey` (sha256 over original media type + raw path + original
     bytes). They distinguish identical bytes with different raw paths even
     when DSH `attachmentId` and sanitized `name` are equal, and distinguish
     two distinct originals that DSH normalizes to the same `attachmentId`.
   * The sidecar is keyed by `codexImageKey` (falling back to `attachmentId`
     for legacy/no-field refs) and keeps original bytes/media type when Codex
     would preserve them (non-GIF, long edge <= 6000, pixels <= 10,240,000),
     `unprocessable` markers, and name-only metadata for GIF/large images.
     Files remain mode 0600 under
     `DSH_HOME/cache/codex-replica-image-originals`.
   * `buildResponsesRequest` accepts a label resolver; the adapter prefers the
     ref `codexClientPath`, then the sidecar raw path, then the attachment
     display name, then `attachments.imageHostPath(ref)`. Image bytes and
     labels are cached by ref identity (`codexImageKey` when present), not
     solely by `attachmentId`. Sidecar `unprocessable` records resolve as
     unresolved so the official tag + placeholder shape and numbering are
     emitted. Ref fields and sidecar entries survive warm and cold history
     replay (`userimage-ref-collision`/`-cold`).
   * `view_image` now remembers original bytes only within the same official
     preserve limits as user uploads; GIF/large view_image results use DSH's
     normalized projection instead of sending an original GIF or oversized
     original.
3. **Bundle-side admission handling** (`src/provider-entry.js`)
   * Wraps `attachments.saveImages` / `saveImage` (restored on disposal) before
     DSH normalization:
     * sniffs PNG/JPEG/WebP/GIF bytes and corrects mismatched/unsupported
       declared MIME types before admission (matches Codex byte sniffing);
     * chunks ordered batches to the deployment's `maxImagesPerMessage` and
       `maxMessageImageBytes`, allowing 21+ encoded images instead of a batch
       rejection;
     * catches per-image content-admission failures (`INVALID_IMAGE`,
       `IMAGE_TYPE_MISMATCH`, `UNSUPPORTED_IMAGE_TYPE`, size/count failure
       codes) and emits a deterministic synthetic placeholder ref with a
       sidecar `unprocessable` marker, preserving order and letting valid
       siblings through;
     * captures raw client path/name and `codexImageKey` on returned refs for
       all admitted and placeholder images.
   * Wraps `attachments.admitPromptContent` (restored on disposal). When a
     prompt contains stored draft refs, encoded image parts are admitted
     through the original method (encoded-only, so the host stored+encoded
     pre-check is skipped while canonical base64/media validation and
     `AttachmentError` semantics are preserved; `saveImages` chunking still
     applies), then reassembled in original order with stored refs and
     text/file parts unchanged. This admits 21+ stored refs and mixed
     stored+encoded prompts beyond the host pre-check without changing
     official numbering/order.
   * Wraps `fileUploads.uploadImageStream` (restored on disposal) for HTTP
     image-upload entries whose declared `mediaType` is outside
     `limits.mediaTypes`: peeks at the stream prefix, sniffs bytes like Codex,
     replays the full stream under a supported declaration (sniffed type or
     `image/png` for unsupported bytes), so valid images are corrected and
     unsupported/placeholder bytes stage an image receipt instead of a host
     `UNSUPPORTED_IMAGE_TYPE` refusal. Supported declared MIME streams delegate
     unchanged.
4. **Parity harness and tests** (`scripts/codex-official-parity.js`,
   `scripts/sdk-drive.js`, `tests/*`)
   * Scenario image entries support explicit `arg`/`name`/`mimeType`, follow-up
     images, cold-resume blocks, and `session/prompt` mode.
   * Added scenarios: `userimage-paths` (raw `./`, `sub/../`, absolute,
     special-character paths), `userimage-mime` (mislabeled PNG/JPEG/
     extensionless), `userimage-invalid` (text/truncated/BMP placeholders and
     numbering), `userimage-unsupported-mime` (BMP/text declared unsupported
     via `session/prompt`), `userimage-many` (21 images), `userimage-history`
     (path + invalid + follow-up image replay), `userimage-cold-resume`,
     `userimage-ref-collision` and `userimage-ref-collision-cold` (same-byte
     different raw paths with identical sanitized display names plus two
     metadata-distinct PNGs that DSH normalizes to the same `attachmentId`;
     warm follow-up and cold resume).
   * Added unit tests for model lookup/detail downgrade, sidecar metadata and
     per-name paths, ref path/original identity fields, wrapper chunking/MIME
     correction/placeholder fallback/disposal, `admitPromptContent` mixed and
     21-stored admission/error preservation, `uploadImageStream` unsupported
     MIME stream sniffing, and `view_image` original gating.

## Large-image/GIF byte parity re-evaluation

Official Codex 0.179.0 embeds Rust `image-0.25.9`, `png-0.18.1`,
`fdeflate-0.3.7`, `image-webp-0.2.4`, `zune-jpeg-0.5.12` and
`image-0.25.9/src/imageops/sample.rs` (visible as embedded crate source paths
in the official binary). Its PNG outputs use zlib header `78 01` with
Paeth/adaptive filters and fdeflate streams, e.g. a 4x4 GIF becomes a 136-byte
PNG (filter 0 stored block) while sharp/libvips emits 150 bytes; 3200x3200 and
4000x3000 resized PNG outputs are ~29.9 MB/28.1 MB RGBA PNGs, JPEG stays RGB
JPEG, WebP becomes RGBA WebP, and GIF is first-frame RGBA PNG. The bundle has
no runtime dependencies and cannot resolve sharp from its own/profile
`node_modules` (`require.resolve('sharp')` fails from the bundle); even where
DSH's private sharp is reachable, its encoders and resize results differ from
official bytes. Reproducing official bytes in pure JS would require porting the
Rust resize/sample filter plus png/fdeflate, JPEG and WebP encoders; none are
vendored or available as dependencies. Large-image/GIF byte parity therefore
remains a documented residual.

## Web UI / HTTP client entry points for unsupported MIME

Standard Web UI remains client-limited: its `<input accept>` lists only the
four accepted MIME types, InputBar classifies only those four as image drafts,
and a subagent continuation rejects other `file.type` values with
`image.unsupportedType` before any bundle code runs. Ordinary Sessions route an
unsupported MIME file (for example BMP dropped on the composer) as a generic
file draft (`uploadStream`), not as an image. There is no safe bundle-only hook
before `InputBar.intakeFiles`/`ConversationController.createDrafts`: the
`conversation.input.attachments` slot is a single slot owned by the built-in
attachment UI plugin, and editing the browser preflight would require a new
client UI plugin plus browser verification. The bundle therefore documents
this residual instead of monkey-patching the conversation client.

Bundle-level entries that do reach the image pipeline:

* SDK `session/prompt` (and direct `attachments.saveImages`/
  `admitPromptContent`) with any declared `mimeType`; the wrapper sniffs bytes
  and admits valid images or stages the official tagged placeholder.
* HTTP raw upload `POST /api/session/uploadFileBinary?sessionId=<id>&mediaType=<declared>&name=<name>`
  with `content-type: application/octet-stream`. The wrapped
  `fileUploads.uploadImageStream` peeks at the stream prefix and delegates
  under a supported declaration; the returned `{receiptId, image}` can be cited
  by a subsequent Session prompt as `{type: 'file', receiptId}` (host resolves
  the staged image receipt back to an image block).
* Direct `FileUploads.uploadImageStream` callers using an unsupported declared
  `mediaType` now get the same sniff/placeholder behavior instead of
  `UNSUPPORTED_IMAGE_TYPE`.

## Remaining host-level limitations (not fully fixable in the bundle)

| Area | Remaining difference | Why / possible next step |
| --- | --- | --- |
| Original path storage | The bundle now attaches `codexClientPath`/`codexImageKey` fields to wrapper-returned refs and keys the sidecar by `codexImageKey`, so same-bytes/same-display-name refs with different raw paths and distinct originals normalizing to the same `attachmentId` remain distinct through warm/cold replay. DSH's host ref schema still has no original-path field; browser uploads only expose a basename; refs created before the plugin or through paths not returning a wrapper ref (and refs whose extra fields are stripped by an external ref sanitizer) fall back to legacy sidecar/display-name/host-path behavior. Generic Web UI file attachments are not reinterpreted as images. | Host attachment ref should retain `clientPath` as a first-class field; bundle extension fields are ignored by DSH and survive its session JSON, but are not part of the host type contract. |
| Normalization beyond official preserve limits | Above 6000 px / 10.24 MP (and for GIF) the replica sends DSH-normalized JPEG/WebP (4.19 MP / 8192 px cap), or a synthetic placeholder if the source exceeds DSH admission limits (64 MP / 65535 px / 50 MiB). Official sends Rust `image`/`png`/`fdeflate`/`image-webp`/`zune-jpeg` downscaled/re-encoded PNG/JPEG/WebP (e.g., 3200x3200 RGBA PNG) or a first-frame PNG for GIF; see the re-evaluation section above. | Bundle would need Rust-compatible image decode/resize/encode (or acceptable vendored codec) and a way to bypass or adjust host normalization policy safely. Sidecar gate intentionally avoids sending unresized originals or GIF bytes that official would not send. |
| Adapter path/schema admission errors | Invalid bytes/mislabeled/unsupported MIME declared through `session/prompt`, direct attachment admission, or the HTTP upload route (`uploadImageStream` with any declared `mediaType`) now reach the bundle wrapper and become official placeholder items. Remaining pre-bundle refusals: SDK `session/query`'s `queryContent` is a module function rejecting unsupported declared MIME (not a service seam; `session/prompt` bypasses it); standard Web UI's browser-side `ImageMediaType` switch only recognizes four types and routes other MIME as generic file drafts, while subagent continuation rejects non-image `file.type` in InputBar before the bundle; empty/non-canonical base64 is rejected by `admitEncodedImages` (`decodeBase64`) before `saveImages`. Missing/unreadable/directory user-image paths have no SDK/Web UI representation (their `view_image` tool errors already match official). | Host protocol schema/client validation and base64 decoding occur before the bundle is invoked; Web UI preflight is owned by InputBar/`ConversationController` (the `conversation.input.attachments` slot is a single slot owned by the built-in attachment plugin), so no safe bundle-only preflight hook exists. CLI/API clients can use HTTP `POST /api/session/uploadFileBinary?...&mediaType=<declared>` with the bundle wrapper as the unsupported-MIME entry; Web UI docs/behavior remain as above. |
| Image count / aggregate bytes | 21+ encoded images pass through the SDK/direct `saveImages` path and 21+ stored or mixed stored+encoded prompts pass through the wrapped `admitPromptContent` path (bypassing the host stored+encoded count/aggregate-byte pre-check; `userimage-many` and unit admission tests). Web UI still enforces its own `imageLimits.maxImagesPerMessage` pre-check in InputBar before submit/upload; direct HTTP upload is per-image while prompt admission wrapper handles message-level count. | Host/UI client pre-check/config; could be raised via attachment provider configuration or a host/client change. |
| Sidecar implementation risk | The bundle monkey-patches host `attachments` (`saveImages`, `saveImage`, `admitPromptContent`) and `fileUploads.uploadImageStream` methods; no public pre-normalization/admission hook exists. Ref metadata fields are bundle extensions ignored by DSH's type contract/UI; synthetic invalid refs are deterministic hashes and are not real stored objects; sidecar writes are synchronous disk I/O on admission. | Replace with first-class DSH original-bytes/path/admission hooks when available. |
| Other models' detail support | Bundled catalog profiles mirror official `supports_image_detail_original: true`; unknown/fallback models, standalone custom catalog entries omitting the field, and explicit `false` overrides use `high`. Sparse overrides of bundled models inherit omitted capabilities (including the bundled `true`) unless they set the field explicitly. The replica applies local custom `model_catalog_json` entries (binding overrides preset; snapshotted per call) but does not fetch or ingest a remote model catalog automatically. | Supply local catalog entries through `model_catalog_json`; remote catalog ingestion remains out of scope. |
