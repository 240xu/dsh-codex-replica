# User-Attached Image Parity (Official Codex 0.179.0 vs DSH Replica)

This note records the model-visible request differences for user-attached images
between the official Codex CLI 0.179.0 (`codex exec -i <file>`) and the DSH
Codex Replica driven through the SDK `SdkEncodedImageBlock` protocol (DSH
0.3.0-rc.3). All observations were made against the local mock Responses
gateway in isolated temporary homes/workspaces.

## Reproduce

```bash
# Clean images (PNG/JPEG/WebP, including metadata/16-bit variants): exact parity.
node scripts/codex-official-parity.js --scenario userimage
node scripts/codex-official-parity.js --scenario userimage --model gpt-6.3-astra

# Existing view_image parity remains intact.
node scripts/codex-official-parity.js --scenario image
```

`scripts/sdk-drive.js` now accepts either `CODEX_SDK_CONTENT_BLOCKS` (JSON) or
`CODEX_SDK_CONTENT_BLOCKS_FILE` (path to JSON) containing an ordered block array,
so a parity scenario can send real `SdkEncodedImageBlock` values:

```json
[
  { "type": "image", "data": "<canonical base64>", "mimeType": "image/png", "name": "red.png" },
  { "type": "text", "text": "Describe these images." }
]
```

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
  `-i ./red.png` emits `./red.png`, `-i sub/../red.png` emits `sub/../red.png`,
  `-i /abs/file.png` emits the absolute path. The path is inserted raw with no
  escaping (the upstream test even asserts `/tmp/a&"<b>.png` is preserved).
* **MIME is sniffed from bytes, not from the filename**: PNG bytes named
  `png_as.jpg` become `data:image/png;base64,...`; JPEG bytes named `jpg_as.png`
  become `data:image/jpeg;base64,...`; extensionless files work.
* **Original bytes are preserved** for PNG, JPEG, and WebP within the observed
  preserve limits: 8-bit/16-bit, alpha, EXIF/comment/ICC metadata, and 4.8 MP
  images all arrived byte-identical (including metadata). Detailed preservation
  limits observed:
  * longest side <= 6000 px;
  * width * height <= 10,240,000 px (3200x3200 preserved, 3201x3200 downscaled);
  * images above either limit are downscaled and re-encoded in the same format
    family (PNG became RGBA PNG; JPEG stayed RGB JPEG; WebP became RGBA WebP),
    e.g. 6001x1 -> 6000x1, 4000x4000 -> 3200x3200, 4000x3000 -> 3669x2752.
* **GIF is converted to a single-frame RGBA PNG** (first frame), even for
  `detail: "original"`; animated and static GIFs both took this path.
* **`detail` depends on the model**: `gpt-5.5` sends `"detail": "original"`;
  `gpt-6.3-astra` (Responses Lite) omits the `detail` key entirely while still
  sending the original data URL bytes.
* **Image numbering counts every `-i` argument**, including failed ones:
  `-i red.png -i missing.png -i alpha.png` emits `[Image #1]`, a missing-path
  error text, then `[Image #3]`.
* **Error paths**:
  * unreadable/missing path (including a directory): no tag; a bare input text
    `Codex could not read the local image at \`<path>\`: <os error>` (observed
    `No such file or directory (os error 2)` and `Is a directory (os error 21)`);
  * readable but invalid/unsupported bytes (text, empty, corrupt/truncated PNG,
    real BMP/TIFF/ICO/SVG): a tag pair around
    `image content omitted because it could not be processed`;
  * the label index still advances for both kinds of failure.
* **No observed image-count cap at 21 images** (21 repeated `-i red.png` produced
  21 tagged images); the prompt is preserved verbatim after the image blocks.
* `codex exec -i <image> -` with stdin `Describe this image.\n` reproduces the
  archived `codex-golden-userimage-requests.jsonl`: because `--image <FILE>...`
  is variadic, `-` is consumed as a second image path (producing the missing
  path error for `-`) and the prompt is read from stdin, retaining its trailing
  newline. The successful first-image tag/data URL/detail in that fixture are
  representative; the trailing error is an invocation artifact, not part of a
  normal image request.

## DSH Replica: host seams and differences

DSH attachment admission happens before the bundle sees the message:

* SDK server `durablePromptContent` -> `admitEncodedImages` ->
  `LocalAttachmentStore.saveImages` (`dsh-attachment/lib/index.js:98`,
  `dsh-attachment-local/lib/index.js:1065`).
* Web UI `encodeImage` sends `mediaType` from browser `file.type` (not byte
  sniffing) and only allows png/jpeg/webp/gif
  (`dsh-client-ui-conversation/lib/client.js`, `ConversationController.encodeImage`).
  It serializes attachments before the text block, matching Codex's order.
* DSH validates the declared `mimeType` against decoded bytes and throws
  `IMAGE_TYPE_MISMATCH` (`dsh-attachment-local/lib/index.js:307`); invalid
  images throw `INVALID_IMAGE`; non-canonical base64 is rejected; batches over
  the configurable 20-image limit are rejected. The prompt RPC fails with
  `-32603` and no model request is sent.
* `LocalAttachmentStore` normalizes every admitted image
  (`dsh-attachment-local/lib/index.js:213,256,329`): bytes pass through only
  when the image is not GIF/animated, carries no retained metadata, is 8-bit
  sRGB, and fits `maxBytes` 4 MiB, `maxPixels` 4,194,304, `maxDimension` 8192.
  Otherwise it re-encodes (alpha -> WebP quality 85/75/60; opaque -> JPEG
  quality 85/75/60) and downscales to those limits.
* Attachment refs store `attachmentId`, normalized `mediaType/width/height/bytes`,
  `originalDimensions` when downscaled, and a sanitized display `name` (directory
  components and control characters are stripped by `displayName`,
  `dsh-attachment-local/lib/index.js:281`). The original client path is not
  stored. `imageHostPath(ref)` returns
  `<DSH_HOME>/attachments/v1/objects/<2>/<sha256>` (no extension).

### Observed before the replica fix

| Input | Official | DSH Replica before fix |
| --- | --- | --- |
| clean `red.png` / `alpha.png` / `photo.jpg` / `pic.webp` | original bytes/MIME, `path="red.png"` etc. | same bytes/MIME, but `path="/.../dsh-home/attachments/v1/objects/.../<sha>` |
| `alpha_meta.png` (PNG text chunk) | original 116-byte PNG | re-encoded 202-byte WebP (`attachmentId`/bytes changed) |
| `gray16.png` (16-bit PNG) | original 93-byte PNG | re-encoded 277-byte JPEG |
| `photo_exif.jpg` (EXIF + orientation) | original 691-byte JPEG | re-encoded 270-byte JPEG (metadata stripped) |
| `big.png` 2400x2000 (4.8 MP) | original 18496-byte PNG | 2243x1869 25013-byte JPEG |
| `wide9000.png` 9000x1 | 6000x1 RGBA PNG (239 bytes) | 8192x1 JPEG (1036 bytes) |
| `sq4000.png` 4000x4000 | 3200x3200 RGBA PNG | 2048x2048 JPEG |
| `anim2.gif` / `static.gif` | first frame RGBA PNG | WebP (alpha) / JPEG (opaque) |
| PNG bytes named `png_as.jpg` with declared `image/jpeg` | accepted, sniffed as PNG | RPC `-32603: Declared image type does not match its bytes.` |
| `text.png` / empty / BMP / invalid | model request with inline placeholder | RPC `-32603` admission error, no request |
| 21 images | accepted | `-32603: Image batch exceeds the configured image-count limit.` |
| `gpt-6.3-astra` user/tool image | `input_image` omits `detail` | always `"detail": "original"` |
| unresolved/fake image attachment ref | n/a | `[image attachment]` placeholder and `[Image #N]` skipped that slot |

## Fixes in this patch

1. **`src/responses-transport.js`**
   * User image `path` label now prefers the attachment's retained display
     `name` (the client filename relative form) and falls back to
     `attachments.imageHostPath(ref)` only when no name exists. DSH still cannot
     recover a client absolute directory path (see residuals).
   * `input_image.detail` is omitted when Responses Lite is active
     (`gpt-6.3-astra`), matching `normalize_image_detail` in official Codex; it
     stays `"original"` for classic models (user images and tool-result images).
   * Image numbering counts each non-offloaded image block. An unresolved
     durable image attachment now emits the official tag/placeholder shape
     (`<image ...>` + `image content omitted because it could not be processed`
     + `</image>`) and still consumes its `[Image #N]` slot.
2. **`src/provider-entry.js`** (bundle-side capture; works around host
   normalization without a DSH host change)
   * Wraps the live `ctx.attachments.saveImages` / `saveImage` methods (restored
     on plugin disposal) to remember the pre-normalization original bytes and
     sniffed media type via the existing `image-originals.js` sidecar
     (`DSH_HOME/cache/codex-replica-image-originals`, 0600).
   * Only remembers originals that official Codex would preserve (non-GIF,
     longest side <= 6000, pixels <= 10,240,000). Larger images stay on DSH's
     normalized projection rather than sending an unresized original that
     official would have downscaled.
   * Corrects a mismatched declared `mimeType` from magic bytes before calling
     DSH admission, so mislabeled-but-valid png/jpeg/webp/gif uploads match
     Codex's byte-based sniffing (e.g. PNG bytes declared `image/jpeg`).
   * Existing `view_image` sidecar behavior is unchanged; the wrapper also
     covers user uploads from both the SDK server and Web UI admission.
3. **`scripts/sdk-drive.js`** accepts ordered `CODEX_SDK_CONTENT_BLOCKS` /
   `CODEX_SDK_CONTENT_BLOCKS_FILE`, and **`scripts/codex-official-parity.js`**
   adds `--scenario userimage` (7 images: clean PNG/JPEG/WebP, alpha PNG,
   metadata PNG, 16-bit PNG, EXIF JPEG). Exact request parity passes for
   `gpt-5.5` and `gpt-6.3-astra`.
4. **Tests** updated/added in `tests/responses-transport.test.js` for label
   precedence/fallback, Responses Lite detail omission, and unresolved-image
   placeholder/numbering.

## Remaining host-level limitations (not fully fixable in the bundle)

| Area | Remaining difference | Why / possible next step |
| --- | --- | --- |
| Original absolute path | DSH only keeps a sanitized basename `name`; client directories are stripped by `displayName`. With no `name`, the bundle falls back to the host cache object path. | Host attachment ref has no original path field. A DSH host change would need to retain `clientPath` metadata. |
| Normalization beyond official preserve limits | Above 6000 px / 10.24 MP the replica sends DSH-normalized JPEG/WebP (8192/2048 caps) instead of official downscaled PNG/JPEG/WebP (e.g. 6000x1 PNG, 3200x3200 PNG). PNG input becomes JPEG if opaque and >4 MP. | Bundle would have to replicate Codex's resize/encode pipeline and encoder output; sidecar gate intentionally avoids sending unresized originals. |
| GIF | Official converts first frame to RGBA PNG; DSH normalizes to WebP/JPEG (or would send original GIF if sidecar were applied). Byte-exact match requires Rust image-crate PNG encoding. | Left on DSH normalized projection; no GIF sidecar restore. |
| Invalid/missing/unsupported user images | Official sends a prompt with inline error/placeholder text; DSH rejects at admission (`-32603`) before the bundle runs. SDK schema also rejects non-png/jpeg/webp/gif declared types; Web UI rejects empty/unsupported `file.type` before upload. | Host admission policy + SDK protocol schema/client validation change required. |
| MIME mismatch with unsupported/empty declared type | The bundle can correct a declared type among the four allowed; types outside the SDK schema or browser `file.type` empty are rejected before admission. | Host schema/client change required. |
| Image count/limits | Official accepted 21 images; DSH defaults cap at 20 per message (and 50 MB/source, 200 MB aggregate, 64 MP admission). | `dsh-attachment-local` configuration defaults; can be raised via host/profile config or host admission change. |
| Non-canonical base64 | DSH rejects non-canonical/empty base64 before admission. | Host admission; UI/SDK clients always emit canonical base64. |
| Sidecar implementation risk | Bundle monkey-patches host `attachments` service methods; no public pre-normalization hook exists. Sidecar is keyed by normalized `attachmentId`, so two distinct originals that normalize to identical bytes would collide; large originals add synchronous sidecar writes on admission. | Replace with a first-class DSH original-bytes/path field or admission hook when available. |
| Other models' detail support | Bundle only distinguishes Responses Lite (omit detail) vs classic (original). Models whose catalog sets `supports_image_detail_original=false` would normalize `original` to `high` in Codex. | Model profile lacks that capability flag in the replica assets. |
