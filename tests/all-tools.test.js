import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  OFFICIAL_NESTED_TOOL_METADATA,
  applyStructuredExecDescription,
  codeModeToolEntry,
  composeCodeModeDescription,
  normalizeCodeModeIdentifier,
  parseOfficialExecDescription,
  renderCodeModeSignature,
  renderJsonSchemaToTypeScript,
} from '../src/all-tools.js'

const additionalTools = JSON.parse(readFileSync(
  new URL('../assets/gpt-6.3-astra/additional_tools.json', import.meta.url),
  'utf8',
))
const execDescription = additionalTools
  .flatMap((namespace) => namespace.tools ?? [])
  .find((tool) => tool.name === 'exec').description

test('Code Mode identifiers follow official normalization rules', () => {
  assert.equal(normalizeCodeModeIdentifier('apply_patch'), 'apply_patch')
  assert.equal(normalizeCodeModeIdentifier('mcp__open-design__get_file'), 'mcp__open_design__get_file')
  assert.equal(normalizeCodeModeIdentifier('123tool'), '_23tool')
  assert.equal(normalizeCodeModeIdentifier('-foo'), '_foo')
  assert.equal(normalizeCodeModeIdentifier('工具'), '__')
  assert.equal(normalizeCodeModeIdentifier('🦄x'), '_x')
  assert.equal(normalizeCodeModeIdentifier(''), '_')
})

test('official exec description sections parse into ALL_TOOLS metadata', () => {
  const parsed = parseOfficialExecDescription(execDescription)
  assert.deepEqual(Object.keys(parsed), [
    'apply_patch',
    'exec_command',
    'list_mcp_resource_templates',
    'list_mcp_resources',
    'read_mcp_resource',
    'view_image',
    'write_stdin',
    'clock__curr_time',
  ])
  assert.equal(parsed.apply_patch.description,
    'The `apply_patch` tool can be used to edit files. This is a FREEFORM tool, so do not wrap the patch in JSON.')
  assert.equal(parsed.apply_patch.signature, 'apply_patch(input: string): Promise<unknown>;')
  assert.equal(parsed.clock__curr_time.description, 'Return the current time in UTC.')
  assert.equal(parsed.clock__curr_time.namespaceDescription, 'Tools for reading and waiting on time.')
  assert.match(parsed.clock__curr_time.signature, /^clock__curr_time\(args: \{\}\): Promise<\{/)
  assert.equal(OFFICIAL_NESTED_TOOL_METADATA.update_plan.namespaceDescription, '')
  assert.match(OFFICIAL_NESTED_TOOL_METADATA.update_plan.signature, /^update_plan\(args: \{/)
})

test('Code Mode JSON schema renderer matches official TypeScript declaration formatting', () => {
  const planSchema = {
    type: 'object',
    properties: {
      explanation: { type: 'string', description: 'Optional explanation for this plan update.' },
      plan: {
        type: 'array',
        description: 'The list of steps',
        items: {
          type: 'object',
          properties: {
            step: { type: 'string', description: 'Task step text.' },
            status: { type: 'string', enum: ['pending', 'in_progress', 'completed'], description: 'Step status.' },
          },
          required: ['step', 'status'],
          additionalProperties: false,
        },
      },
    },
    required: ['plan'],
    additionalProperties: false,
  }
  assert.equal(renderCodeModeSignature('update_plan', { inputSchema: planSchema }),
    OFFICIAL_NESTED_TOOL_METADATA.update_plan.signature)
  assert.equal(renderJsonSchemaToTypeScript(planSchema, { maxBytes: 10 }), 'unknown')
  assert.equal(renderJsonSchemaToTypeScript({
    type: 'object',
    properties: {
      'x-value': { anyOf: [{ type: 'string' }, { type: 'integer' }] },
    },
    additionalProperties: true,
  }), '{ "x-value"?: string | number; [key: string]: unknown; }')
  assert.equal(renderJsonSchemaToTypeScript({
    type: 'object',
    properties: {},
  }), '{ [key: string]: unknown; }')
  assert.equal(renderCodeModeSignature('plugin_tool_no_schema'), 'plugin_tool_no_schema(args: unknown): Promise<unknown>;')
})

test('Code Mode catalog composition handles declarations, structured signatures, and namespace text', () => {
  const metadata = {
    description: 'Base description.',
    namespaceDescription: 'Tools in the demo namespace.',
    signature: 'demo__tool(args: {}): Promise<unknown>;',
  }
  assert.equal(composeCodeModeDescription(metadata, 'legacy'),
    'Base description.\n\nTools in the demo namespace.\n\n'
    + 'exec tool declaration:\n```ts\ndeclare const tools: { demo__tool(args: {}): Promise<unknown>; };\n```')
  assert.deepEqual(codeModeToolEntry({
    name: 'demo__tool',
    metadata,
    catalogFormat: 'structured',
  }), {
    name: 'demo__tool',
    description: 'Base description.\n\nTools in the demo namespace.',
    signature: 'demo__tool(args: {}): Promise<unknown>;',
  })
  assert.equal(composeCodeModeDescription({
    description: '',
    namespaceDescription: 'Namespace only.',
    signature: 'x(args: unknown): Promise<unknown>;',
  }, 'legacy'), '\n\nNamespace only.\n\nexec tool declaration:\n```ts\ndeclare const tools: { x(args: unknown): Promise<unknown>; };\n```')
})

test('structured catalog exec description replaces only the official catalog lines', () => {
  const structured = applyStructuredExecDescription(execDescription)
  assert.match(structured, /- Nested tools take a string or an object\. Each tool’s signature shows its argument and return types\./)
  assert.match(structured, /- `ALL_TOOLS`: metadata for the enabled nested tools as `\{ name, description, signature \}` entries\./)
  assert.equal(structured.includes('- Nested tool methods take either a string or an object'), false)
  assert.equal(structured.includes('`{ name, description }` entries'), false)
  assert.equal(structured.includes('exec tool declaration:'), true)
  assert.equal(structured.length, execDescription.length - 46)
})

test('preset config propagates the structured catalog opt-in', async () => {
  const { presetConfigOverrides, resetPresetTransportConfig, setPresetTransportConfig } = await import('../src/preset-config.js')
  try {
    setPresetTransportConfig({ codeModeAllToolsSchema: true })
    assert.equal(presetConfigOverrides({}).codeModeAllToolsSchema, true)
    setPresetTransportConfig({ codeModeAllToolsSchema: false })
    assert.equal(presetConfigOverrides({}).codeModeAllToolsSchema, false)
  } finally {
    resetPresetTransportConfig()
  }
})

test('preset config propagates host skills and Code Mode description prefix options', async () => {
  const { presetConfigOverrides, resetPresetTransportConfig, setPresetTransportConfig } = await import('../src/preset-config.js')
  try {
    setPresetTransportConfig({
      features: { pathless_host_skills: true, host_skills_read: false },
      indirect_description_prefixes: { namespaces: { skills: 'Skills guidance.' } },
      functions_namespace_functions_description_prefixes: { plugin_tool: 'Plugin guidance.' },
      namespace_descriptions: { editor: 'Editor tools.' },
    })
    const overrides = presetConfigOverrides({})
    assert.equal(overrides.pathlessHostSkills, true)
    assert.equal(overrides.hostSkillsRead, false)
    assert.deepEqual(overrides.indirectDescriptionPrefixes, { namespaces: { skills: 'Skills guidance.' } })
    assert.deepEqual(overrides.functionsNamespaceFunctionPrefixes, { plugin_tool: 'Plugin guidance.' })
    assert.deepEqual(overrides.namespaceDescriptions, { editor: 'Editor tools.' })
  } finally {
    resetPresetTransportConfig()
  }
})
