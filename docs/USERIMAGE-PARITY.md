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
  `admitEncodedImages` before `saveImages`.
* `session/query` validates content blocks first (`queryContent` in
  `dsh-sdk-jsonrpc-server/src/query-content.ts`): only
  png/jpeg/webp/gif declared MIME types and canonical non-empty base64 (later)
  are accepted; `session/prompt` does not run that block schema pre-validation.
* Web UI `encodeImage` sends `mediaType` from browser `file.type` (not byte
  sniffing) and only allows png/jpeg/webp/gif; the browser exposes only the
  basename (`File.name`), never an absolute path. It serializes attachments
  before the text block, matching Codex's order.
* `LocalAttachmentStore` normalizes every admitted image
  (`dsh-attachment-local/lib/index.js:213,256,329`): bytes pass through only
  when the image is not GIF/animated, carries no retained metadata, is 8-bit
  sRGB, and fits `maxBytes` 4 MiB, `maxPixels` 4,194,304, `maxDimension` 8192.
  Otherwise it re-encodes (alpha -> WebP quality 85/75/60; opaque -> JPEG
  quality 85/75/60) and downscales to those limits.
* Attachment refs store `attachmentId`, normalized `mediaType/width/height/bytes`,
  `originalDimensions` when downscaled, and a sanitized display `name` (directory
  components and control characters are stripped by `displayName`). The original
  client path is not stored. `imageHostPath(ref)` returns
  `<DSH_HOME>/attachments/v1/objects/<2>/<sha256>` (no extension).
* Host admission limits (defaults): 20 images/message, 50 MiB/image, 200 MiB
  aggregate message bytes, 64 MP decoded pixels, 65535 px per side.

## Fixes in this patch

1. **Model profiles and `detail`** (`src/model-profiles.js`,
   `src/responses-transport.js`, `assets/model-profiles.json`,
   `scripts/extract-gpt6-assets.py`)
   * Extracted `supportsImageDetailOriginal` from official `models.json` into
     every bundled profile (all true); `CLASSIC_MODEL_PROFILE` (unknown/fallback
     models) sets it false.
   * `getModelProfile`/`profileFor` now mirror official longest-prefix lookup
     plus one leading namespace segment (`gpt-5.5-2026`, `custom/gpt-5.5`,
     `custom/gpt-6.3-astra`; multi-segment and case-mismatched names stay
     fallback).
   * `input_image.detail` is omitted for RLite, `"high"` when the effective
     profile has `supportsImageDetailOriginal: false`, otherwise `"original"`,
     applied uniformly to user images and tool-result images.
2. **Image originals sidecar and path metadata** (`src/image-originals.js`,
   `src/provider-entry.js`, `src/responses-transport.js`, `src/tools.js`)
   * The sidecar keeps original bytes/media type (when Codex would preserve
     them: non-GIF, long edge <= 6000, pixels <= 10,240,000), a raw `name`
     map keyed by the DSH sanitized display name (so identical bytes with
     different basenames keep distinct raw paths), `unprocessable` markers,
     and name-only metadata for GIF/large images. Files remain mode 0600 under
     `DSH_HOME/cache/codex-replica-image-originals`.
   * `buildResponsesRequest` accepts a label resolver; the adapter prefers the
     sidecar raw path, then the attachment display name, then
     `attachments.imageHostPath(ref)`. Sidecar `unprocessable` records resolve
     as unresolved so the official tag + placeholder shape and numbering are
     emitted. Name/path metadata survives warm and cold history replay.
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
     * captures raw client path/name for all admitted and placeholder images.
4. **Parity harness and tests** (`scripts/codex-official-parity.js`,
   `scripts/sdk-drive.js`, `tests/*`)
   * Scenario image entries support explicit `arg`/`name`/`mimeType`, follow-up
     images, cold-resume blocks, and `session/prompt` mode.
   * Added scenarios: `userimage-paths` (raw `./`, `sub/../`, absolute,
     special-character paths), `userimage-mime` (mislabeled PNG/JPEG/
     extensionless), `userimage-invalid` (text/truncated/BMP placeholders and
     numbering), `userimage-unsupported-mime` (BMP/text declared unsupported
     via `session/prompt`), `userimage-many` (21 images), `userimage-history`
     (path + invalid + follow-up image replay), `userimage-cold-resume`.
   * Added unit tests for model lookup/detail downgrade, sidecar metadata and
     per-name paths, wrapper chunking/MIME correction/placeholder fallback/
     disposal, and `view_image` original gating.

## Remaining host-level limitations (not fully fixable in the bundle)

| Area | Remaining difference | Why / possible next step |
| --- | --- | --- |
| Original path storage | The bundle recovers the raw `name` passed into admission via its sidecar for uploads after the provider plugin is active. DSH's durable ref still has only sanitized `name`; browser uploads only expose a basename; refs created before the plugin/sidecar or by paths not through `saveImages`/`saveImage` fall back to display name then host cache path. Identical bytes with the same sanitized basename but different raw paths (`/a/red.png` and `/b/red.png`) collide on the ref identity and last sidecar name wins. | Host attachment ref has no original path field; a DSH host change should retain `clientPath` per upload occurrence. |
| Normalization beyond official preserve limits | Above 6000 px / 10.24 MP (and for GIF) the replica sends DSH-normalized JPEG/WebP (4.19 MP / 8192 px cap), or a synthetic placeholder if the source exceeds DSH admission limits (64 MP / 65535 px / 50 MiB). Official sends downscaled/re-encoded PNG/JPEG/WebP (e.g., 3200x3200 RGBA PNG) or a first-frame PNG for GIF; DSH's sharp encoder cannot reproduce Rust `image`/`png` bytes. | Bundle would need a Rust-compatible image decoder/resizer/encoder and a way to bypass or adjust host normalization policy safely. Sidecar gate intentionally avoids sending unresized originals or GIF bytes that official would not send. |
| Adapter path/schema admission errors | Invalid bytes/mislabeled/unsupported MIME declared through `session/prompt` or direct attachment admission now become official placeholder items. `session/query`'s `queryContent` rejects unsupported declared MIME before the bundle; Web UI rejects unsupported `file.type` client-side; empty/non-canonical base64 is rejected by `admitEncodedImages` (`decodeBase64`) before `saveImages`. Missing/unreadable/directory user-image paths have no SDK/Web UI representation (their `view_image` tool errors already match official). | Host protocol schema/client validation and base64 decoding occur before the bundle is invoked. |
| Image count / aggregate bytes | 21+ encoded images pass through the SDK/direct `saveImages` path by chunking against `imageLimits`. Host `admitPromptContent` still pre-checks a message that mixes already-stored draft refs with new encoded images against `maxImagesPerMessage`/`maxMessageImageBytes`; Web UI may also enforce its displayed count limit before upload. | Host admission precheck/config; could be raised via attachment provider configuration or a host change. |
| Sidecar implementation risk | The bundle monkey-patches host `attachments` service methods; no public pre-normalization hook exists. Original bytes are keyed by normalized `attachmentId`, so two distinct originals that normalize to identical bytes overwrite each other; synthetic invalid refs are deterministic hashes and are not real stored objects. Sidecar is synchronous disk I/O on admission. | Replace with a first-class DSH original-bytes/path field or admission hook when available. |
| Other models' detail support | Bundled catalog profiles mirror official `supports_image_detail_original: true`; unknown/fallback and remote-catalog models default to false (`high`). The replica does not ingest a remote/custom official model catalog, so per-model overrides beyond these rules are not configurable. | Add model profile/catalog overrides if remote catalog parity is needed. |
