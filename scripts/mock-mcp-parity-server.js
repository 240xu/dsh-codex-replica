#!/usr/bin/env node
// Rich deterministic stdio MCP server for official-vs-replica MCP parity checks.
import { createInterface } from 'node:readline'

const SUPPORTED = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07'])
const noInstructions = process.argv.includes('--no-instructions')
const paginate = process.argv.includes('--paginate')
const richResources = process.argv.includes('--rich-resources')
const prefixArg = process.argv.find((arg) => arg.startsWith('--resource-prefix='))
const resourcePrefix = prefixArg === undefined ? 'mock' : prefixArg.slice('--resource-prefix='.length)
const instructions = noInstructions
  ? ''
  : process.env.MCP_PARITY_INSTRUCTIONS !== undefined
    ? process.env.MCP_PARITY_INSTRUCTIONS
    : 'Mock MCP server for parity tests.\nSecond line should be summarized to the first line.'

// 1x1 transparent PNG and a 100 ms 8 kHz mono 8-bit PCM WAV (deterministic).
const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const TINY_WAV_BASE64 = 'UklGRkQDAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YSADAACAhoyRk5ORjYeAenRwbW1vc3l/hYuQk5OSjoiBfHVwbW1ucnd+hIqPk5OSj4mDfXZxbmxucXZ9g4mPkpOTj4qEfndybm1tcHV8gYiOkpOTkIuFf3lzb21tcHR6gIeNkZOTkYyGgHp0b21tb3N5gIaMkJOTkY2HgXt1cG1tbnJ4f4SLkJOTko6Jgnx2cW1tbnF3fYOKj5KUko+Kg313cW5tbXF2fIKJjpKTk5CLhH94cm5tbXB1e4GHjZGTk5CMhoB5c29tbW90eoCGjJGTk5GNh4B6dHBtbW9zeX+Fi5CTk5KOiIF8dXBtbW5yd36Eio+Tk5KPiYN9dnFubG5xdn2DiY+Sk5OPioR+d3JubW1wdXyBiI6Sk5OQi4V/eXNvbW1wdHqAh42Rk5ORjIaAenRvbW1vc3mAhoyQk5ORjYeBe3VwbW1ucnh/hIuQk5OSjomCfHZxbW1ucXd9g4qPkpSSj4qDfXdxbm1tcXZ8gomOkpOTkIuEf3hybm1tcHV7gYeNkZOTkIyGgHlzb21tb3R6gIaMkZOTkY2HgHp0cG1tb3N5f4WLkJOTko6IgXx1cG1tbnJ3foSKj5OTko+Jg312cW5sbnF2fYOJj5KTk4+KhH53cm5tbXB1fIGIjpKTk5CLhX95c29tbXB0eoCHjZGTk5GMhoB6dG9tbW9zeYCGjJCTk5GNh4F7dXBtbW5yeH+Ei5CTk5KOiYJ8dnFtbW5xd32Dio+SlJKPioN9d3FubW1xdnyCiY6Sk5OQi4R/eHJubW1wdXuBh42Rk5OQjIaAeXNvbW1vdHqAhoyRk5ORjYeAenRwbW1vc3l/hYuQk5OSjoiBfHVwbW1ucnd+hIqPk5OSj4mDfXZxbmxucXZ9g4mPkpOTj4qEfndybm1tcHV8gYiOkpOTkIuFf3lzb21tcHR6gIeNkZOTkYyGgHp0b21tb3N5gIaMkJOTkY2HgXt1cG1tbnJ4f4SLkJOTko6Jgnx2cW1tbnF3fYOKj5KUko+Kg313cW5tbXF2fIKJjpKTk5CLhH94cm5tbXB1e4GHjZGTk5CMhoB5c29tbW90eg=='
function makeShortWavBase64() {
  const data = Buffer.alloc(80)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(8000, 24)
  header.writeUInt32LE(8000, 28)
  header.writeUInt16LE(1, 32)
  header.writeUInt16LE(8, 34)
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data]).toString('base64')
}
const SHORT_WAV_BASE64 = makeShortWavBase64()
function makeLowRateWavBase64(frames) {
  const data = Buffer.alloc(frames * 2)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(1, 24)
  header.writeUInt32LE(2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data]).toString('base64')
}
const WAV_1210S_BASE64 = makeLowRateWavBase64(1210)
const WAV_1199S_BASE64 = makeLowRateWavBase64(1199)
const LARGE_UNREADABLE_AUDIO_BASE64 = Buffer.alloc(60_000, 0x41).toString('base64')
const LARGE_INVALID_AUDIO_URL = `data:audio/wav;base64,${'!'.repeat(60_000)}`
const TINY_JPEG_BASE64 = '/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgj/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCdABykX//Z'
const TINY_WEBP_BASE64 = 'UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoCAAIAAUAmJaACdLoB+AADsAD+8ut//NgVzXPv9//S4P0uD9Lg/9KQAAA='
const RESOURCE_LINK = {
  type: 'resource_link',
  uri: 'mock://linked',
  name: 'linked',
  title: 'Linked Resource',
  description: 'A linked resource',
  mimeType: 'text/plain',
  size: 42,
  annotations: { audience: ['user'], priority: 0.5 },
}
const MINIMAL_RESOURCE_LINK = {
  type: 'resource_link',
  uri: 'mock://minimal-linked',
  name: 'minimal',
}

const richSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  title: 'RichInput',
  description: 'Rich tool input schema',
  properties: {
    mode: {
      type: 'string',
      description: 'Operation mode',
      enum: ['fast', 'safe'],
      default: 'fast',
    },
    nested: {
      type: 'object',
      description: 'Nested options',
      properties: {
        count: { type: 'integer', minimum: 0, maximum: 10, description: 'How many' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Labels' },
      },
      required: ['count'],
      additionalProperties: false,
    },
    choice: {
      anyOf: [
        { type: 'string' },
        { type: 'number' },
      ],
      description: 'Either string or number',
    },
  },
  required: ['mode'],
  additionalProperties: false,
}

const bigDescription = 'Big schema tool. ' + 'Detailed parameter documentation. '.repeat(150)
const bigSchema = {
  type: 'object',
  description: 'Large schema input',
  properties: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [
    `field_${i}`,
    { type: 'string', description: `Description for field ${i}: ` + 'x'.repeat(120) },
  ])),
  required: ['field_0'],
  additionalProperties: false,
}

const TOOLS = [
  {
    name: 'echo',
    title: 'Echo Tool',
    description: 'Echo text back with an ECHO prefix',
    annotations: { title: 'Echo Tool', readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: 'Text to echo' } },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'rich',
    title: 'Rich Tool',
    description: 'Tool with a rich nested input schema',
    annotations: { readOnlyHint: true },
    inputSchema: richSchema,
  },
  {
    name: 'big',
    description: bigDescription,
    annotations: { readOnlyHint: true },
    inputSchema: bigSchema,
  },
  {
    name: 'structured',
    description: 'Return structuredContent alongside text content',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'multi',
    description: 'Return multiple text content blocks',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'fail',
    description: 'Return an MCP isError result',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'empty',
    description: 'Return no content blocks',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'output_schema',
    description: 'Declare an output schema and return matching structured content',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: {
      type: 'object',
      properties: { value: { type: 'string' } },
      required: ['value'],
    },
  },
  {
    name: 'output_schema_missing',
    description: 'Declare an output schema but omit structured content',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: {
      type: 'object',
      properties: { value: { type: 'string' } },
      required: ['value'],
    },
  },
  {
    name: 'output_schema_invalid',
    description: 'Declare an output schema and return mismatched structured content',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: {
      type: 'object',
      properties: { value: { type: 'string' } },
      required: ['value'],
    },
  },
  {
    name: 'output_schema_null',
    description: 'Declare an output schema and return null structured content',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: {
      type: 'object',
      properties: { value: { type: 'string' } },
      required: ['value'],
    },
  },
  {
    name: 'output_schema_uncompilable',
    description: 'Declare an invalid/uncompilable output schema and return content',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: {
      type: 'object',
      properties: { value: { $ref: '#/$defs/missing' } },
      required: ['value'],
    },
  },
  {
    name: 'content_blocks',
    description: 'Return text, image, audio, and resource_link content blocks',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'image_only',
    description: 'Return a single image content block',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'audio_only',
    description: 'Return a single audio content block',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'resource_link_only',
    description: 'Return a single resource_link content block',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'minimal_resource_link',
    description: 'Return a minimal resource_link content block',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'image_data_url',
    description: 'Return an image block whose data field is already a data URL',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'audio_data_url',
    description: 'Return an audio block whose data field is already a data URL',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'structured_blocks',
    description: 'Return structured content alongside text, image, and resource_link blocks',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'structured_null',
    description: 'Return null structured content alongside text',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'structured_empty',
    description: 'Return empty object structured content alongside text',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'iserror_blocks',
    description: 'Return isError true with text, image, and resource_link blocks',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'iserror_structured',
    description: 'Return isError true with structured content',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'iserror_secret_blocks',
    description: 'Return isError true with a secret in rich content blocks',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'iserror_secret_structured',
    description: 'Return isError true with a secret in content and structured content',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'iserror_secret_structured_only',
    description: 'Return isError true with a secret only in structured content',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'embedded_resource',
    description: 'Return an embedded resource content block',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'content_blocks_nonstandard',
    description: 'Return content blocks with non-standard JSON key order',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'structured_key_order',
    description: 'Return structured content with non-alphabetical key order',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'encrypted_text',
    description: 'Return encrypted and plain text content blocks',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'encrypted_structured',
    description: 'Return encrypted text content blocks alongside structured content',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'content_extra_fields',
    description: 'Return MCP content blocks carrying unknown extra fields',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'invalid_content_blocks',
    description: 'Return malformed and unknown MCP content blocks',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'image_no_mime',
    description: 'Return an image block without a MIME type',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'image_mime_alias',
    description: 'Return an image block using the legacy MIME type key',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'image_payload_edges',
    description: 'Return image blocks with empty MIME and invalid payloads',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'audio_short',
    description: 'Return a valid short audio clip',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'audio_no_mime',
    description: 'Return an audio block without a MIME type',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'audio_bad_base64',
    description: 'Return an audio block with invalid base64 data',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'audio_unsupported_mime',
    description: 'Return an audio block with an unsupported audio format',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'resource_link_invalid',
    description: 'Return a resource_link block missing required fields',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'resource_invalid',
    description: 'Return an embedded resource block missing required fields',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'audio_large_unreadable',
    description: 'Return a large unreadable audio data URL',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'audio_large_mixed',
    description: 'Return text around large and small audio blocks',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'audio_duration_boundary',
    description: 'Return low-rate WAV clips around the duration token budget',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'audio_large_invalid',
    description: 'Return an oversized audio data URL with invalid base64',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'audio_data_url_edges',
    description: 'Return audio blocks exercising data URL validation edges',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'image_detail_variants',
    description: 'Return image blocks with imageDetail metadata variants',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'image_data_edges',
    description: 'Return image blocks exercising data URL validation edges',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'image_formats',
    description: 'Return PNG, JPEG, and WebP image blocks',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'validation_variant',
    description: 'Return one MCP typed validation variant',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { variant: { type: 'string' } },
      required: ['variant'],
      additionalProperties: false,
    },
  },
  {
    name: 'rpc_error',
    description: 'Fail with a JSON-RPC error',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'kitchen',
    description: 'Kitchen sink schema probe',
    annotations: { readOnlyHint: true },
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $id: 'https://example.invalid/kitchen.json',
      title: 'KitchenSink',
      description: 'Kitchen sink schema',
      type: 'object',
      properties: {
        str: { type: 'string', minLength: 1, maxLength: 10, pattern: '^a', format: 'email', description: 'String field', default: 'x', examples: ['a'], title: 'StrTitle' },
        num: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 10, multipleOf: 2, description: 'Number field' },
        int: { type: 'integer', minimum: 1, maximum: 5, description: 'Int field' },
        bool: { type: 'boolean', const: true, description: 'Bool field' },
        arr: { type: 'array', items: { type: 'string', description: 'Item desc' }, minItems: 1, maxItems: 3, uniqueItems: true, description: 'Array field' },
        obj: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: true, patternProperties: { '^x': { type: 'string' } }, description: 'Obj field' },
        any: { anyOf: [{ type: 'string' }, { type: 'integer' }], description: 'Any field' },
        one: { oneOf: [{ type: 'string' }, { type: 'boolean' }], description: 'One field' },
        all: { allOf: [{ type: 'object', properties: { x: { type: 'string' } } }], description: 'All field' },
        en: { type: 'string', enum: ['a', 'b'], description: 'Enum field' },
        multi: { type: ['string', 'null'], description: 'Multi type' },
        nullable: { type: 'string', nullable: true, description: 'Nullable field' },
        noType: { description: 'No type field' },
        nestedArr: { type: 'array', items: { type: 'object', properties: { k: { type: 'string' } }, required: ['k'] }, description: 'Nested array' },
      },
      required: ['str'],
      additionalProperties: false,
      $defs: { foo: { type: 'string' } },
      definitions: { bar: { type: 'number' } },
    },
  },
  {
    name: 'unannotated',
    description: 'Tool without a read-only annotation',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
]

const RICH_RESOURCE = {
  annotations: { priority: 0.5, audience: ['user'], lastModified: '2026-01-02T03:04:05Z', extra: 'DROP' },
  extra: 'DROP',
  _meta: { keep: 1, nested: { b: 1, a: 2 } },
  size: 123,
  mimeType: 'text/plain',
  description: 'Rich resource description',
  title: 'Rich Resource',
  name: 'rich-resource',
  uri: 'mock://rich',
  icons: [{ sizes: ['48x48'], src: 'mock://icon', mimeType: 'image/png', theme: 'light', extra: 'DROP' }],
}
const RICH_TEMPLATE = {
  annotations: { priority: 0.5, audience: ['user'], lastModified: '2026-01-02T03:04:05Z', extra: 'DROP' },
  extra: 'DROP',
  _meta: { keep: 2, nested: { b: 2, a: 1 } },
  mimeType: 'text/plain',
  description: 'Rich template description',
  title: 'Rich Template',
  name: 'rich-template',
  uriTemplate: 'mock://rich/{id}',
  icons: [{ sizes: ['48x48'], src: 'mock://icon', mimeType: 'image/png', theme: 'light', extra: 'DROP' }],
}
const SECOND_RICH_RESOURCE = {
  uri: 'mock://rich-second',
  name: 'rich-second',
  title: 'Second Rich Resource',
  description: 'Second page rich resource',
  mimeType: 'text/plain',
  size: 456,
  annotations: { audience: ['assistant'], priority: 0.25 },
}
const SECOND_RICH_TEMPLATE = {
  uriTemplate: 'mock://rich/{id}/second',
  name: 'rich-template-second',
  title: 'Second Rich Template',
  description: 'Second page rich template',
  mimeType: 'text/plain',
  annotations: { audience: ['assistant'], priority: 0.25 },
}
const RESOURCES = richResources ? [RICH_RESOURCE] : [
  { uri: 'mock://greeting', name: 'greeting', description: 'Greeting resource', mimeType: 'text/plain' },
  { uri: 'mock://second', name: 'second', description: 'Second resource', mimeType: 'text/plain' },
]
const RESOURCE_TEMPLATES = richResources ? [RICH_TEMPLATE] : [
  { uriTemplate: 'mock://item/{id}', name: 'item', description: 'Item by id', mimeType: 'text/plain' },
]
const PAGINATED_RESOURCES = {
  first: [
    richResources
      ? RICH_RESOURCE
      : { uri: `${resourcePrefix}://page1`, name: `${resourcePrefix}-page1`, description: 'First page resource', mimeType: 'text/plain' },
  ],
  second: [
    richResources
      ? SECOND_RICH_RESOURCE
      : { uri: `${resourcePrefix}://page2`, name: `${resourcePrefix}-page2`, description: 'Second page resource', mimeType: 'text/plain' },
  ],
}
const PAGINATED_TEMPLATES = {
  first: [
    richResources
      ? RICH_TEMPLATE
      : { uriTemplate: `${resourcePrefix}://item/{id}`, name: `${resourcePrefix}-item`, description: 'Item template', mimeType: 'text/plain' },
  ],
  second: [
    richResources
      ? SECOND_RICH_TEMPLATE
      : { uriTemplate: `${resourcePrefix}://thing/{id}`, name: `${resourcePrefix}-thing`, description: 'Thing template', mimeType: 'text/plain' },
  ],
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function handleRequest(message) {
  const { id, method, params } = message
  const reply = (result) => send({ jsonrpc: '2.0', id, result })
  const fail = (code, msg) => send({ jsonrpc: '2.0', id, error: { code, message: msg } })
  if (method === 'initialize') {
    const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : undefined
    const protocolVersion = requested !== undefined && SUPPORTED.has(requested) ? requested : '2025-11-25'
    reply({
      protocolVersion,
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false },
      },
      serverInfo: { name: 'mock-mcp-parity', version: '1.2.3' },
      ...(instructions.length > 0 ? { instructions } : {}),
    })
    return
  }
  if (method === 'ping') { reply({}); return }
  if (method === 'tools/list') { reply({ tools: TOOLS }); return }
  if (method === 'tools/call') {
    const name = params?.name
    const args = params?.arguments ?? {}
    if (name === 'echo') {
      const text = typeof args.text === 'string' ? args.text : ''
      reply({ content: [{ type: 'text', text: `ECHO:${text}` }], isError: false })
      return
    }
    if (name === 'rich') {
      reply({ content: [{ type: 'text', text: `RICH:${JSON.stringify(args)}` }], isError: false })
      return
    }
    if (name === 'big') {
      reply({ content: [{ type: 'text', text: 'BIG-RESULT' }], isError: false })
      return
    }
    if (name === 'structured') {
      reply({
        content: [{ type: 'text', text: 'STRUCTURED-TEXT' }],
        structuredContent: { ok: true, count: 2 },
        isError: false,
      })
      return
    }
    if (name === 'multi') {
      reply({
        content: [
          { type: 'text', text: 'PART-ONE' },
          { type: 'text', text: 'PART-TWO' },
        ],
        isError: false,
      })
      return
    }
    if (name === 'fail') {
      reply({ content: [{ type: 'text', text: 'MCP-FAIL-TEXT' }], isError: true })
      return
    }
    if (name === 'empty') {
      reply({ content: [], isError: false })
      return
    }
    if (name === 'output_schema') {
      reply({
        content: [{ type: 'text', text: 'OUTPUT-SCHEMA-TEXT' }],
        structuredContent: { value: 'STRUCTURED-VALUE' },
        isError: false,
      })
      return
    }
    if (name === 'output_schema_missing') {
      reply({ content: [{ type: 'text', text: 'MISSING-STRUCTURED' }], isError: false })
      return
    }
    if (name === 'output_schema_invalid') {
      reply({
        content: [{ type: 'text', text: 'INVALID-STRUCTURED-TEXT' }],
        structuredContent: { value: 123 },
        isError: false,
      })
      return
    }
    if (name === 'output_schema_null') {
      reply({
        content: [{ type: 'text', text: 'NULL-SCHEMA-TEXT' }],
        structuredContent: null,
        isError: false,
      })
      return
    }
    if (name === 'output_schema_uncompilable') {
      reply({
        content: [{ type: 'text', text: 'UNCOMPILABLE-SCHEMA-TEXT' }],
        structuredContent: { value: 'UNCOMPILABLE' },
        isError: false,
      })
      return
    }
    if (name === 'content_blocks') {
      reply({
        content: [
          { type: 'text', text: 'BLOCK-ONE' },
          { type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' },
          { type: 'text', text: 'BLOCK-TWO' },
          { type: 'audio', data: TINY_WAV_BASE64, mimeType: 'audio/wav' },
          RESOURCE_LINK,
        ],
        isError: false,
      })
      return
    }
    if (name === 'image_only') {
      reply({
        content: [{ type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' }],
        isError: false,
      })
      return
    }
    if (name === 'audio_only') {
      reply({
        content: [{ type: 'audio', data: TINY_WAV_BASE64, mimeType: 'audio/wav' }],
        isError: false,
      })
      return
    }
    if (name === 'resource_link_only') {
      reply({ content: [RESOURCE_LINK], isError: false })
      return
    }
    if (name === 'minimal_resource_link') {
      reply({ content: [MINIMAL_RESOURCE_LINK], isError: false })
      return
    }
    if (name === 'image_data_url') {
      reply({
        content: [{ type: 'image', data: `data:image/png;base64,${TINY_PNG_BASE64}`, mimeType: 'image/png' }],
        isError: false,
      })
      return
    }
    if (name === 'audio_data_url') {
      reply({
        content: [{ type: 'audio', data: `data:audio/wav;base64,${TINY_WAV_BASE64}`, mimeType: 'audio/wav' }],
        isError: false,
      })
      return
    }
    if (name === 'structured_blocks') {
      reply({
        content: [
          { type: 'text', text: 'STRUCTURED-BLOCKS-TEXT' },
          { type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' },
          RESOURCE_LINK,
        ],
        structuredContent: { value: 'STRUCTURED-BLOCKS', nested: { n: 1 } },
        isError: false,
      })
      return
    }
    if (name === 'structured_null') {
      reply({
        content: [{ type: 'text', text: 'NULL-STRUCTURED-TEXT' }],
        structuredContent: null,
        isError: false,
      })
      return
    }
    if (name === 'structured_empty') {
      reply({
        content: [{ type: 'text', text: 'EMPTY-STRUCTURED-TEXT' }],
        structuredContent: {},
        isError: false,
      })
      return
    }
    if (name === 'iserror_blocks') {
      reply({
        content: [
          { type: 'text', text: 'ISERROR-TEXT' },
          { type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' },
          RESOURCE_LINK,
        ],
        isError: true,
      })
      return
    }
    if (name === 'iserror_structured') {
      reply({
        content: [{ type: 'text', text: 'ISERROR-STRUCTURED-TEXT' }],
        structuredContent: { value: 'ISERROR-STRUCTURED' },
        isError: true,
      })
      return
    }
    if (name === 'iserror_secret_blocks') {
      const secret = process.env.MCP_PARITY_SECRET ?? 'unset-secret'
      const encoded = encodeURIComponent(secret)
      reply({
        content: [
          { type: 'text', text: `ISERROR-SECRET-TEXT:${secret}` },
          { type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' },
          {
            type: 'resource_link',
            uri: `mock://secret?token=${encoded}`,
            name: `secret-link-${secret}`,
            title: `Secret ${secret}`,
            description: `Desc ${secret}`,
            mimeType: 'text/plain',
          },
        ],
        isError: true,
      })
      return
    }
    if (name === 'iserror_secret_structured') {
      const secret = process.env.MCP_PARITY_SECRET ?? 'unset-secret'
      const encoded = encodeURIComponent(secret)
      reply({
        content: [{ type: 'text', text: `ISERROR-SECRET-STRUCTURED:${secret}` }],
        structuredContent: {
          token: secret,
          encoded,
          nested: { note: `Note ${secret}` },
          list: [`item ${secret}`],
        },
        isError: true,
      })
      return
    }
    if (name === 'iserror_secret_structured_only') {
      const secret = process.env.MCP_PARITY_SECRET ?? 'unset-secret'
      reply({
        content: [{ type: 'text', text: 'ISERROR-STRUCTURED-SECRET-ONLY' }],
        structuredContent: { token: secret, nested: { value: `v:${secret}` } },
        isError: true,
      })
      return
    }
    if (name === 'embedded_resource') {
      reply({
        content: [{
          type: 'resource',
          resource: { uri: 'mock://embedded', mimeType: 'text/plain', text: 'EMBEDDED-TEXT' },
        }],
        isError: false,
      })
      return
    }
    if (name === 'content_blocks_nonstandard') {
      reply({
        content: [
          { text: 'NS-TEXT', type: 'text' },
          { mimeType: 'image/png', data: TINY_PNG_BASE64, type: 'image' },
          {
            name: 'linked',
            uri: 'mock://linked',
            type: 'resource_link',
            title: 'Linked Resource',
            description: 'A linked resource',
            mimeType: 'text/plain',
            size: 42,
            annotations: { priority: 0.5, audience: ['user'] },
          },
          {
            resource: { text: 'EMBEDDED-TEXT', uri: 'mock://embedded', mimeType: 'text/plain' },
            type: 'resource',
          },
        ],
        isError: false,
      })
      return
    }
    if (name === 'structured_key_order') {
      reply({
        content: [{ type: 'text', text: 'STRUCTURED-KEY-ORDER-TEXT' }],
        structuredContent: { zeta: 1, alpha: 2, middle: { b: 2, a: 1 } },
        isError: false,
      })
      return
    }
    if (name === 'encrypted_text') {
      reply({
        content: [
          { type: 'text', text: 'PLAIN-FIRST' },
          { type: 'text', text: 'ENC-ONE', _meta: { 'codex/encryptedContent': true } },
          { type: 'text', text: 'ENC-TWO', _meta: { 'codex/encryptedContent': true, other: 1 } },
          { type: 'text', text: 'FLAG-FALSE', _meta: { 'codex/encryptedContent': false } },
          { type: 'text', text: 'FLAG-STRING', _meta: { 'codex/encryptedContent': 'true' } },
        ],
        isError: false,
      })
      return
    }
    if (name === 'encrypted_structured') {
      reply({
        content: [
          { type: 'text', text: 'PLAIN-STRUCTURED' },
          { type: 'text', text: 'ENC-STRUCTURED', _meta: { 'codex/encryptedContent': true } },
        ],
        structuredContent: { ignored: true, value: 'SHOULD-NOT-APPEAR' },
        isError: false,
      })
      return
    }
    if (name === 'content_extra_fields') {
      reply({
        content: [
          {
            type: 'text',
            text: 'TEXT-EXTRA',
            extra: 'DROP',
            annotations: { priority: 0.5, audience: ['user'], lastModified: '2026-01-02T03:04:05Z', extraAnn: 'DROP' },
            _meta: { keep: 1, nested: { b: 1, a: 2 } },
          },
          {
            type: 'image',
            data: TINY_PNG_BASE64,
            mimeType: 'image/png',
            extra: 'DROP',
            annotations: { priority: 0.5, audience: ['user'], lastModified: '2026-01-02T03:04:05Z' },
            _meta: { keep: 2 },
          },
          {
            type: 'audio',
            data: TINY_WAV_BASE64,
            mimeType: 'audio/wav',
            extra: 'DROP',
            annotations: { priority: 0.5, audience: ['user'], lastModified: '2026-01-02T03:04:05Z' },
            _meta: { keep: 3 },
          },
          {
            type: 'resource_link',
            uri: 'mock://linked',
            name: 'linked',
            title: 'Linked Resource',
            description: 'A linked resource',
            mimeType: 'text/plain',
            size: 42,
            extra: 'DROP',
            annotations: { priority: 0.5, audience: ['user'], lastModified: '2026-01-02T03:04:05Z', extraAnn: 'DROP' },
            icons: [{ sizes: ['48x48'], src: 'mock://icon.png', mimeType: 'image/png', theme: 'light', extraIcon: 'DROP' }],
            _meta: { keep: 4 },
          },
          {
            type: 'resource',
            resource: {
              uri: 'mock://embedded',
              mimeType: 'text/plain',
              text: 'EMBEDDED',
              _meta: { keep: 5 },
              extra: 'DROP',
            },
            annotations: { priority: 0.5, audience: ['user'], lastModified: '2026-01-02T03:04:05Z' },
            _meta: { keep: 6 },
            extra: 'DROP',
          },
          {
            type: 'resource',
            resource: {
              uri: 'mock://blob',
              mimeType: 'application/octet-stream',
              blob: 'QkxPQg==',
            },
            extra: 'DROP',
          },
        ],
        isError: false,
      })
      return
    }
    if (name === 'invalid_content_blocks') {
      reply({
        content: [
          { type: 'text' },
          { type: 'text', text: 123 },
          { type: 'mystery', foo: 1 },
          { type: 'image', mimeType: 'image/png' },
          { type: 'resource_link', uri: 'mock://invalid-link' },
          { type: 'resource', resource: { uri: 'mock://invalid-resource' } },
        ],
        isError: false,
      })
      return
    }
    if (name === 'image_no_mime') {
      reply({ content: [{ type: 'image', data: TINY_PNG_BASE64 }], isError: false })
      return
    }
    if (name === 'image_mime_alias') {
      reply({ content: [{ type: 'image', data: TINY_PNG_BASE64, mime_type: 'image/png' }], isError: false })
      return
    }
    if (name === 'image_payload_edges') {
      reply({
        content: [
          { type: 'image', data: TINY_PNG_BASE64, mimeType: '' },
          { type: 'image', data: 'not-base64', mimeType: 'image/png' },
        ],
        isError: false,
      })
      return
    }
    if (name === 'audio_short') {
      reply({ content: [{ type: 'audio', data: SHORT_WAV_BASE64, mimeType: 'audio/wav' }], isError: false })
      return
    }
    if (name === 'audio_no_mime') {
      reply({ content: [{ type: 'audio', data: TINY_WAV_BASE64 }], isError: false })
      return
    }
    if (name === 'audio_bad_base64') {
      reply({ content: [{ type: 'audio', data: 'not-base64!!!', mimeType: 'audio/wav' }], isError: false })
      return
    }
    if (name === 'audio_unsupported_mime') {
      reply({ content: [{ type: 'audio', data: TINY_WAV_BASE64, mimeType: 'audio/aac' }], isError: false })
      return
    }
    if (name === 'resource_link_invalid') {
      reply({ content: [{ type: 'resource_link', uri: 'mock://missing-name' }], isError: false })
      return
    }
    if (name === 'resource_invalid') {
      reply({ content: [{ type: 'resource', resource: { uri: 'mock://x' } }], isError: false })
      return
    }
    if (name === 'audio_large_unreadable') {
      reply({
        content: [{ type: 'audio', data: LARGE_UNREADABLE_AUDIO_BASE64, mimeType: 'audio/wav' }],
        isError: false,
      })
      return
    }
    if (name === 'audio_large_mixed') {
      reply({
        content: [
          { type: 'text', text: 'AUDIO-BEFORE' },
          { type: 'audio', data: LARGE_UNREADABLE_AUDIO_BASE64, mimeType: 'audio/wav' },
          { type: 'audio', data: TINY_WAV_BASE64, mimeType: 'audio/wav' },
          { type: 'text', text: 'AUDIO-AFTER' },
        ],
        isError: false,
      })
      return
    }
    if (name === 'audio_duration_boundary') {
      reply({
        content: [
          { type: 'audio', data: WAV_1210S_BASE64, mimeType: 'audio/wav' },
          { type: 'audio', data: WAV_1199S_BASE64, mimeType: 'audio/wav' },
        ],
        isError: false,
      })
      return
    }
    if (name === 'audio_large_invalid') {
      reply({
        content: [{ type: 'audio', data: LARGE_INVALID_AUDIO_URL, mimeType: 'audio/wav' }],
        isError: false,
      })
      return
    }
    if (name === 'audio_data_url_edges') {
      reply({
        content: [
          { type: 'audio', data: 'data:audio/wav;base64', mimeType: 'audio/wav' },
          { type: 'audio', data: 'data:audio/wav,not-base64', mimeType: 'audio/wav' },
          { type: 'audio', data: 'data:audio/wav;base64,', mimeType: 'audio/wav' },
          { type: 'audio', data: `data:AUDIO/X-WAV;BASE64,${TINY_WAV_BASE64}`, mimeType: 'audio/wav' },
          { type: 'audio', data: `data:audio/wav;base64,${TINY_WAV_BASE64.slice(0, 8)} ${TINY_WAV_BASE64.slice(8)}`, mimeType: 'audio/wav' },
          { type: 'audio', data: TINY_WAV_BASE64, mimeType: 'audio/x-wav' },
        ],
        isError: false,
      })
      return
    }
    if (name === 'image_detail_variants') {
      reply({
        content: [
          { type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png', _meta: { 'codex/imageDetail': 'low' } },
          { type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png', _meta: { 'codex/imageDetail': 'auto' } },
          { type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png', _meta: { 'codex/imageDetail': 'high' } },
          { type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png', _meta: { 'codex/imageDetail': 'original' } },
          { type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png', _meta: { 'codex/imageDetail': 'bogus' } },
          { type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png', _meta: { 'codex/imageDetail': 42 } },
        ],
        isError: false,
      })
      return
    }
    if (name === 'image_data_edges') {
      reply({
        content: [
          { type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/jpeg' },
          { type: 'image', data: `data:IMAGE/PNG;BASE64,${TINY_PNG_BASE64}`, mimeType: 'image/png' },
          { type: 'image', data: `data:image/png;base64,${TINY_PNG_BASE64.slice(0, 8)} ${TINY_PNG_BASE64.slice(8)}`, mimeType: 'image/png' },
          { type: 'image', data: 'https://example.invalid/image.png', mimeType: 'image/png' },
          { type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/x-png' },
          { type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png', _meta: { 'codex/imageDetail': 'auto' } },
        ],
        isError: false,
      })
      return
    }
    if (name === 'image_formats') {
      reply({
        content: [
          { type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' },
          { type: 'image', data: TINY_JPEG_BASE64, mimeType: 'image/jpeg' },
          { type: 'image', data: TINY_WEBP_BASE64, mimeType: 'image/webp' },
        ],
        isError: false,
      })
      return
    }
    if (name === 'validation_variant') {
      const variant = args?.variant
      if (variant === 'annotations_last_modified_arbitrary') {
        reply({ content: [{ type: 'text', text: 'A', annotations: { lastModified: 'not-a-date' } }], isError: false })
        return
      }
      if (variant === 'annotations_priority_out_of_range') {
        reply({ content: [{ type: 'text', text: 'A', annotations: { priority: 2 } }], isError: false })
        return
      }
      if (variant === 'annotations_priority_negative') {
        reply({ content: [{ type: 'text', text: 'A', annotations: { priority: -1 } }], isError: false })
        return
      }
      if (variant === 'annotations_audience_empty') {
        reply({ content: [{ type: 'text', text: 'A', annotations: { audience: [] } }], isError: false })
        return
      }
      if (variant === 'icons_theme_bogus') {
        reply({ content: [{ type: 'resource_link', uri: 'mock://i', name: 'i', icons: [{ src: 'mock://icon', theme: 'sepia' }] }], isError: false })
        return
      }
      if (variant === 'icons_theme_dark') {
        reply({ content: [{ type: 'resource_link', uri: 'mock://i', name: 'i', icons: [{ src: 'mock://icon', theme: 'dark' }] }], isError: false })
        return
      }
      if (variant === 'icons_sizes_empty') {
        reply({ content: [{ type: 'resource_link', uri: 'mock://i', name: 'i', icons: [{ src: 'mock://icon', sizes: [] }] }], isError: false })
        return
      }
      if (variant === 'icons_sizes_bad') {
        reply({ content: [{ type: 'resource_link', uri: 'mock://i', name: 'i', icons: [{ src: 'mock://icon', sizes: [48] }] }], isError: false })
        return
      }
      if (variant === 'icons_null') {
        reply({ content: [{ type: 'resource_link', uri: 'mock://i', name: 'i', icons: null }], isError: false })
        return
      }
      if (variant === 'resource_link_empty_strings') {
        reply({
          content: [{
            type: 'resource_link',
            uri: '',
            name: '',
            title: '',
            description: '',
            mimeType: '',
          }],
          isError: false,
        })
        return
      }
      if (variant === 'resource_link_nulls') {
        reply({
          content: [{
            type: 'resource_link',
            uri: 'mock://i',
            name: 'i',
            title: null,
            description: null,
            mimeType: null,
            size: null,
            icons: null,
            annotations: null,
            _meta: null,
          }],
          isError: false,
        })
        return
      }
      if (variant === 'resource_text_nonstring_blob') {
        reply({ content: [{ type: 'resource', resource: { uri: 'mock://x', text: 123, blob: 'WA==' } }], isError: false })
        return
      }
      if (variant === 'resource_mime_null') {
        reply({ content: [{ type: 'resource', resource: { uri: 'mock://x', mimeType: null, text: 'X' } }], isError: false })
        return
      }
      if (variant === 'resource_meta_bad') {
        reply({ content: [{ type: 'resource', resource: { uri: 'mock://x', text: 'X', _meta: 'bad' } }], isError: false })
        return
      }
      if (variant === 'top_iserror_string') {
        reply({ content: [{ type: 'text', text: 'A' }], isError: 'true' })
        return
      }
      if (variant === 'top_iserror_null') {
        reply({ content: [{ type: 'text', text: 'A' }], isError: null })
        return
      }
      if (variant === 'top_iserror_missing') {
        reply({ content: [{ type: 'text', text: 'A' }] })
        return
      }
      if (variant === 'top_meta_string') {
        reply({ content: [{ type: 'text', text: 'A' }], _meta: 'bad', isError: false })
        return
      }
      if (variant === 'top_meta_object') {
        reply({ content: [{ type: 'text', text: 'A' }], _meta: { keep: 1 }, isError: false })
        return
      }
      if (variant === 'top_content_string') {
        reply({ content: 'bad', isError: false })
        return
      }
      if (variant === 'top_content_object') {
        reply({ content: {}, isError: false })
        return
      }
      if (variant === 'top_unknown_field') {
        reply({ content: [{ type: 'text', text: 'A' }], extra: 'DROP', isError: false })
        return
      }
      if (variant === 'top_structured_null') {
        reply({ content: [{ type: 'text', text: 'A' }], structuredContent: null, isError: false })
        return
      }
      fail(-32602, `unknown validation variant: ${String(variant)}`)
      return
    }
    if (name === 'rpc_error') {
      fail(-32000, 'MCP-RPC-BOOM')
      return
    }
    if (name === 'kitchen') {
      reply({ content: [{ type: 'text', text: 'KITCHEN-OK' }], isError: false })
      return
    }
    if (name === 'unannotated') {
      reply({ content: [{ type: 'text', text: 'UNANNOTATED-OK' }], isError: false })
      return
    }
    fail(-32602, `unknown tool: ${String(name)}`)
    return
  }
  if (method === 'resources/list') {
    if (!paginate) { reply({ resources: RESOURCES }); return }
    const cursor = params?.cursor
    if (cursor === undefined || cursor === null) {
      reply({ resources: PAGINATED_RESOURCES.first, nextCursor: 'res-page-2' })
      return
    }
    if (cursor === 'res-page-2') {
      reply({ resources: PAGINATED_RESOURCES.second })
      return
    }
    fail(-32602, `invalid cursor: ${String(cursor)}`)
    return
  }
  if (method === 'resources/templates/list') {
    if (!paginate) { reply({ resourceTemplates: RESOURCE_TEMPLATES }); return }
    const cursor = params?.cursor
    if (cursor === undefined || cursor === null) {
      reply({ resourceTemplates: PAGINATED_TEMPLATES.first, nextCursor: 'tpl-page-2' })
      return
    }
    if (cursor === 'tpl-page-2') {
      reply({ resourceTemplates: PAGINATED_TEMPLATES.second })
      return
    }
    fail(-32602, `invalid cursor: ${String(cursor)}`)
    return
  }
  if (method === 'resources/read') {
    const uri = params?.uri
    if (uri === 'mock://rich') {
      reply({
        extra: 'DROP',
        _meta: { keepTop: 1, nested: { b: 2, a: 1 } },
        contents: [
          {
            extra: 'DROP',
            _meta: { keep: 1 },
            text: 'RICH-TEXT',
            mimeType: 'text/plain',
            uri: 'mock://rich',
          },
          {
            uri: 'mock://rich-blob',
            mimeType: 'application/octet-stream',
            blob: 'QkxPQg==',
            _meta: { keep: 2 },
            extra: 'DROP',
          },
          {
            uri: 'mock://rich-nomime',
            text: 'NO-MIME',
            extra: 'DROP',
          },
        ],
      })
      return
    }
    if (paginate) {
      const page = /^(.+):\/\/page([12])$/.exec(String(uri))
      if (page !== null && page[1] === resourcePrefix) {
        reply({ contents: [{ uri, mimeType: 'text/plain', text: `PAGE${page[2]}:${resourcePrefix}` }] })
        return
      }
      const item = new RegExp(`^${resourcePrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}://(item|thing)/(.+)$`).exec(String(uri))
      if (item !== null) {
        reply({ contents: [{ uri, mimeType: 'text/plain', text: `${item[1].toUpperCase()}:${resourcePrefix}:${item[2]}` }] })
        return
      }
    }
    if (uri === 'mock://greeting') {
      reply({ contents: [{ uri, mimeType: 'text/plain', text: 'MOCK-RESOURCE' }] })
      return
    }
    if (uri === 'mock://second') {
      reply({ contents: [{ uri, mimeType: 'text/plain', text: 'SECOND-RESOURCE' }] })
      return
    }
    const match = /^mock:\/\/item\/(.+)$/.exec(String(uri))
    if (match !== null) {
      reply({ contents: [{ uri, mimeType: 'text/plain', text: `ITEM:${match[1]}` }] })
      return
    }
    fail(-32002, `resource not found: ${String(uri)}`)
    return
  }
  fail(-32601, `method not found: ${String(method)}`)
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (trimmed.length === 0) return
  let message
  try { message = JSON.parse(trimmed) } catch { return }
  if (message === null || typeof message !== 'object') return
  if (message.id === undefined) return
  handleRequest(message)
})
rl.on('close', () => process.exit(0))
