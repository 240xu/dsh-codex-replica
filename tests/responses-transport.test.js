import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { resolveHostPackageEntry } from '../src/mcp-host-bridge.js'
import { estimateCompressedAudioTokens } from '../src/audio-duration.js'
import {
  HIGH_DETAIL_LIMITS,
  ORIGINAL_DETAIL_LIMITS,
  inspectImageBytes,
  promptImageOutputDimensions,
} from '../src/image-history.js'
import {
  applyCodexTransportDefaults,
  buildResponsesRequest,
  createCodexResponsesAdapter,
  estimateToolAudioTokensForHistory,
  prepareToolAudioForHistory,
  prepareToolImageForHistory,
  streamResponses,
} from '../src/responses-transport.js'
import { buildCodexResponseHeaders } from '../src/codex-headers.js'
import {
  classicInstructionsText,
  loadGpt6Assets,
  syntheticInstructionsText,
} from '../src/model-profiles.js'
import { buildModelSwitchBlocks, makeModelSwitchMessage } from '../src/model-switch.js'
import { bindStandaloneCompactionTurnId, clearStandaloneCompactionTurnId } from '../src/hook-rollout.js'
import {
  captureChildForkSnapshot,
  rememberRequestInput,
  rememberResponseToolItems,
  resetForkHistoryForTests,
} from '../src/fork-history.js'

function sseResponse(events, status = 200) {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } })
}

test('Responses request mirrors Codex developer/context/tool shapes', () => {
  const options = {
    model: 'gpt-5.5',
    system: 'BASE PROMPT\n\nFilesystem sandboxing defines which files can be read or written. `sandbox_mode` is `danger-full-access`: No filesystem sandboxing - all commands are permitted. Network access is enabled.\nApproval policy is currently never.',
    messages: [
      { role: 'user', source: { kind: 'codex-context' }, content: [{ type: 'text', text: '<environment_context>ctx</environment_context>' }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'do it' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_1', name: 'exec_command', arguments: '{"cmd":"printf hi"}' }],
      },
      {
        role: 'tool',
        source: { kind: 'tool', callId: 'call_1' },
        toolCallId: 'call_1',
        content: [{ type: 'text', text: 'Chunk ID: x\nOutput:\nhi' }],
      },
    ],
    tools: [
      { name: 'write_stdin', description: 'write', parameters: { type: 'object', properties: {} } },
      { name: 'exec_command', description: 'exec', parameters: { type: 'object', properties: {} } },
      { name: 'apply_patch', description: 'patch', parameters: { type: 'object', properties: { input: { type: 'string' } } } },
    ],
    reasoningEffort: 'max',
    maxTokens: 1234,
    sessionId: 'sess-1',
  }
  const body = buildResponsesRequest(options, { freeformApplyPatch: false, sendMaxOutputTokens: true })
  assert.equal(body.model, 'gpt-5.5')
  assert.equal(body.stream, true)
  assert.equal(body.store, false)
  assert.equal(body.tool_choice, 'auto')
  assert.equal(body.parallel_tool_calls, true)
  assert.deepEqual(body.include, ['reasoning.encrypted_content'])
  assert.deepEqual(body.reasoning, { effort: 'xhigh' })
  assert.deepEqual(body.text, { verbosity: 'low' })
  assert.equal(body.prompt_cache_key, 'sess-1')
  assert.equal(body.max_output_tokens, 1234)
  assert.deepEqual(body.input.map((item) => item.role ?? item.type), [
    'developer',
    'developer',
    'user',
    'user',
    'function_call',
    'function_call_output',
  ])
  assert.equal(body.input[0].role, 'developer')
  assert.equal(body.input[0].content[0].text, 'BASE PROMPT')
  assert.equal(body.input[1].role, 'developer')
  assert.match(body.input[1].content[0].text, /^<permissions instructions>\nFilesystem sandboxing/)
  assert.equal(body.input[2].role, 'user')
  assert.equal(body.input[2].content[0].text, '<environment_context>ctx</environment_context>')
  assert.equal(body.input[4].type, 'function_call')
  assert.equal(body.input[4].call_id, 'call_1')
  assert.equal(body.input[5].type, 'function_call_output')
  assert.deepEqual(body.tools.map((tool) => tool.name), ['exec_command', 'write_stdin', 'apply_patch'])
  assert.equal(body.tools[0].type, 'function')
})

test('request body, tool schemas and replayed items follow Codex key serialization order', () => {
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    system: 'BASE PROMPT',
    sessionId: 'sess-order',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'do it' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_1', name: 'exec_command', arguments: '{"cmd":"ls"}' }],
      },
      { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'ok' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_2', name: 'apply_patch', arguments: JSON.stringify({ input: '*** Begin Patch\n*** End Patch' }) }],
      },
      { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'done' }] },
    ],
    tools: [
      { name: 'write_stdin', description: 'write', parameters: { type: 'object', properties: {} } },
      {
        name: 'exec_command',
        description: 'exec',
        parameters: {
          type: 'object',
          properties: {
            zeta: { type: 'string', description: 'last' },
            alpha: { type: 'enum', description: 'first', enum: ['a', 'b'] },
            nested: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  b: { type: 'number' },
                  a: { type: 'string', description: 'a' },
                },
                required: ['a'],
                additionalProperties: false,
              },
            },
          },
          required: ['alpha'],
          additionalProperties: false,
        },
      },
    ],
  }, { freeformApplyPatch: true })
  assert.deepEqual(Object.keys(body), [
    'model', 'stream', 'input', 'tools', 'tool_choice', 'parallel_tool_calls', 'reasoning',
    'store', 'include', 'prompt_cache_key', 'text', 'client_metadata',
  ])
  const execTool = body.tools.find((tool) => tool.name === 'exec_command')
  assert.deepEqual(Object.keys(execTool), ['type', 'name', 'description', 'strict', 'parameters'])
  assert.deepEqual(Object.keys(execTool.parameters), ['type', 'properties', 'required', 'additionalProperties'])
  assert.deepEqual(Object.keys(execTool.parameters.properties), ['alpha', 'nested', 'zeta'])
  assert.deepEqual(Object.keys(execTool.parameters.properties.alpha), ['type', 'description', 'enum'])
  assert.deepEqual(
    Object.keys(execTool.parameters.properties.nested.items),
    ['type', 'properties', 'required', 'additionalProperties'],
  )
  assert.deepEqual(Object.keys(execTool.parameters.properties.nested.items.properties), ['a', 'b'])
  assert.deepEqual(Object.keys(execTool.parameters.properties.nested.items.properties.a), ['type', 'description'])
  const functionCall = body.input.find((item) => item.type === 'function_call')
  assert.deepEqual(Object.keys(functionCall), ['type', 'status', 'id', 'name', 'arguments', 'call_id'])
  const customCall = body.input.find((item) => item.type === 'custom_tool_call')
  assert.deepEqual(Object.keys(customCall), ['type', 'id', 'status', 'call_id', 'name', 'input'])
  const assistant = body.input.filter((item) => item.type === 'message' && item.role === 'assistant').at(-1)
  assert.deepEqual(Object.keys(assistant), ['type', 'status', 'id', 'role', 'content'])

  const rlite = buildResponsesRequest({
    model: 'gpt-6.3-astra',
    sessionId: 'sess-order-rlite',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
  }, {})
  assert.deepEqual(Object.keys(rlite), [
    'model', 'stream', 'input', 'tool_choice', 'parallel_tool_calls', 'reasoning',
    'store', 'include', 'prompt_cache_key', 'text', 'client_metadata',
  ])
})

test('goal turn metadata follows Codex field order and ASCII-only JSON escaping', () => {
  const state = { sessions: new Map() }
  const config = { __state: state, cwd: '/tmp' }
  buildResponsesRequest({
    model: 'm',
    reasoningEffort: 'medium',
    sessionId: 'sess-meta-order',
    messages: [{ role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'start goal' }] }],
  }, config)
  const goal = buildResponsesRequest({
    model: 'm-東京🚀',
    reasoningEffort: 'medium',
    sessionId: 'sess-meta-order',
    messages: [
      { role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'start goal' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'working' }] },
      { role: 'user', source: { kind: 'goal', goalId: 'g1', revision: 1, round: 1 }, id: 'goal-1', content: [{ type: 'text', text: '<goal_round>continue</goal_round>' }] },
    ],
  }, config)
  const rawMetadata = goal.client_metadata['x-codex-turn-metadata']
  assert.deepEqual(Object.keys(JSON.parse(rawMetadata)), [
    'installation_id', 'session_id', 'thread_id', 'agent_name', 'turn_id', 'window_id',
    'window_number', 'context_window_id', 'request_kind', 'history_initialization',
    'parent_turn_id', 'root_turn_id', 'thread_source', 'turn_trigger', 'sandbox',
    'sandbox_mode', 'auto_review_enabled', 'node_repl_auto_review_required',
    'node_repl_disabled', 'turn_started_at_unix_ms', 'analytics_enabled', 'model',
    'reasoning_effort',
  ])
  assert.equal(rawMetadata.includes('m-東京🚀'), false)
  assert.equal(rawMetadata.includes('"model":"m-\\u6771\\u4eac\\ud83d\\ude80"'), true)
})

test('permissions instructions are appended as the second developer message from dynamic policy text', () => {
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    system: 'BASE PROMPT',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
  }, {
    skillsInstructions: '<skills_instructions>\nskills\n</skills_instructions>',
    __permissionText: 'Filesystem sandboxing defines which files can be read or written. `sandbox_mode` is `danger-full-access`: No filesystem sandboxing - all commands are permitted. Network access is enabled.\nApproval policy is currently never.',
    toolsContext: true,
  })
  assert.equal(body.input[0].role, 'developer')
  assert.equal(body.input[0].content[0].text, 'BASE PROMPT')
  assert.equal(body.input[1].role, 'developer')
  assert.equal(body.input[1].content[0].text, '<skills_instructions>\nskills\n</skills_instructions>')
  assert.equal(
    body.input[1].content[1].text,
    '<permissions instructions>\nFilesystem sandboxing defines which files can be read or written. `sandbox_mode` is `danger-full-access`: No filesystem sandboxing - all commands are permitted. Network access is enabled.\nApproval policy is currently never.\n</permissions instructions>',
  )
  assert.equal(body.input[1].content[2].text.includes('Deferred tool namespaces'), true)
})

test('collaboration mode merges into the permissions developer message before the first real user item', () => {
  const body = buildResponsesRequest({
    model: 'm',
    system: 'BASE PROMPT\n\nFilesystem sandboxing defines which files can be read or written. `sandbox_mode` is `danger-full-access`: No filesystem sandboxing - all commands are permitted. Network access is enabled.\nApproval policy is currently never.',
    messages: [
      { role: 'user', source: { kind: 'codex-context' }, content: [{ type: 'text', text: '<environment_context />' }] },
      { role: 'user', source: { kind: 'codex-mode' }, content: [{ type: 'text', text: '<collaboration_mode># Plan Mode (Conversational)</collaboration_mode>' }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'plan it' }] },
    ],
  }, { skillsInstructions: '<skills_instructions>\nskills\n</skills_instructions>' })
  assert.equal(body.input[0].role, 'developer')
  assert.equal(body.input[0].content[0].text, 'BASE PROMPT')
  assert.equal(body.input[1].role, 'developer')
  assert.equal(body.input[1].content.at(-1).text, '<collaboration_mode># Plan Mode (Conversational)</collaboration_mode>')
  assert.deepEqual(body.input.slice(2).map((item) => item.role), ['user', 'user'])
  assert.equal(body.input.filter((item) => item.role === 'developer').length, 2)
})

test('initial collaboration mode precedes the tools context block in the developer message', () => {
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    system: 'BASE PROMPT\n\nFilesystem sandboxing defines which files can be read or written. `sandbox_mode` is `danger-full-access`: No filesystem sandboxing - all commands are permitted. Network access is enabled.\nApproval policy is currently never.',
    messages: [
      { role: 'user', source: { kind: 'codex-mode' }, content: [{ type: 'text', text: '<collaboration_mode># Plan Mode (Conversational)</collaboration_mode>' }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'plan it' }] },
    ],
  }, { skillsInstructions: '<skills_instructions>\nskills\n</skills_instructions>', toolsContext: true })
  const texts = body.input[1].content.map((part) => part.text)
  const modeIndex = texts.findIndex((text) => text.startsWith('<collaboration_mode>'))
  const toolsIndex = texts.findIndex((text) => text.startsWith('<tools>'))
  assert.ok(modeIndex >= 0 && toolsIndex >= 0)
  assert.ok(modeIndex < toolsIndex)
})

test('codex-hook-prompt renders as an escaped user hook_prompt fragment', () => {
  const body = buildResponsesRequest({
    model: 'm',
    messages: [{
      role: 'user',
      source: { kind: 'codex-hook-prompt', prompt: 'keep <going> & more', hookRunId: 'run-1' },
      content: [{ type: 'text', text: 'keep <going> & more' }],
    }],
  }, {})
  assert.equal(body.input.at(-1).role, 'user')
  assert.equal(
    body.input.at(-1).content[0].text,
    '<hook_prompt hook_run_id="run-1">keep &lt;going&gt; &amp; more</hook_prompt>',
  )
})

test('deferred tool activation uses the same tool_search result set and limit', () => {
  const tools = [
    { name: 'spawn_agent', description: 'Spawn a sub-agent.', parameters: { type: 'object', properties: {} } },
    { name: 'send_input', description: 'Send a message to an agent.', parameters: { type: 'object', properties: {} } },
    { name: 'wait_agent', description: 'Wait for an agent.', parameters: { type: 'object', properties: {} } },
    { name: 'close_agent', description: 'Close an agent.', parameters: { type: 'object', properties: {} } },
    { name: 'resume_agent', description: 'Resume an agent.', parameters: { type: 'object', properties: {} } },
    { name: 'get_goal', description: 'Get the current goal.', parameters: { type: 'object', properties: {} } },
    { name: 'create_goal', description: 'Create a goal.', parameters: { type: 'object', properties: {} } },
    { name: 'update_goal', description: 'Update the existing goal for this agent.', parameters: { type: 'object', properties: {} } },
    { name: 'request_user_input', description: 'Request user input for questions.', parameters: { type: 'object', properties: {} } },
    { name: 'view_image', description: 'View an image.', parameters: { type: 'object', properties: {} } },
  ]
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    messages: [
      { role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'find agent' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'tool_search', arguments: JSON.stringify({ query: 'agent', limit: 1 }) }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'Available deferred tools: spawn_agent' }] },
    ],
    tools,
  }, { deferTools: true })
  const names = body.tools.map((tool) => tool.name)
  assert.equal(names.includes('spawn_agent'), true)
  assert.equal(names.includes('wait_agent'), false)
  assert.equal(names.includes('send_input'), false)
  assert.equal(names.includes('update_goal'), false)
})

test('goal budget steering renders as user codex_internal_context without resetting goal state', () => {
  const body = buildResponsesRequest({
    model: 'deepseek-v4.1-flash',
    messages: [{
      id: 'steer-1',
      role: 'user',
      source: { kind: 'codex-goal-budget', form: 'notice' },
      content: [{ type: 'text', text: '<codex_internal_context source="goal">\nbudget\n</codex_internal_context>' }],
    }],
    sessionId: 'sess-goal-budget',
  })
  assert.equal(body.input[0].role, 'user')
  assert.match(body.input[0].content[0].text, /^<codex_internal_context source="goal">/)
})

test('update-plan classic system prompt keeps the canonical pinned trailing newline', async () => {
  const { classicInstructionsText } = await import('../src/model-profiles.js')
  const expected = classicInstructionsText(true)
  assert.ok(expected.endsWith('\n'))
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    system: expected.trimEnd(),
    sessionId: 'sess-update-plan-prompt',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'plan' }] }],
  }, { updatePlanEnabled: true })
  assert.equal(body.input[0].content[0].text, expected)
})

test('synthetic unknown model matches official prompt, tool order, web_search type and reasoning metadata', () => {
  const tool = (name) => ({ name, description: name, parameters: { type: 'object', properties: {} } })
  const tools = [
    'spawn_agent', 'write_stdin', 'request_user_input', 'exec_command', 'view_image',
    'list_agent_models', 'send_input', 'wait_agent', 'close_agent', 'resume_agent',
    'get_goal', 'create_goal', 'update_goal', 'web_search', 'apply_patch', 'tool_search',
  ].map(tool)
  const config = {
    ...applyCodexTransportDefaults({}),
    skillsInstructions: false,
    __permissionText: 'permissions',
  }
  const body = buildResponsesRequest({
    model: 'unknown-model-xyz',
    system: syntheticInstructionsText(false).trimEnd(),
    sessionId: 'sess-unknown-synthetic',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    tools,
  }, config)
  assert.equal(body.input[0].content[0].text, syntheticInstructionsText(false))
  assert.equal(body.input[0].content[0].text.endsWith('\n'), true)
  assert.equal(body.input[1].content.some((part) => part.text.startsWith('<tools>')), false)
  assert.deepEqual(body.reasoning, { summary: 'auto' })
  const metadata = JSON.parse(body.client_metadata['x-codex-turn-metadata'])
  assert.equal('reasoning_effort' in metadata, false)
  const shape = body.tools.map((entry) => entry.type === 'namespace'
    ? [entry.name, entry.tools.map((member) => member.name)]
    : entry.name ?? entry.type)
  assert.deepEqual(shape, [
    'exec_command',
    'write_stdin',
    ['message_user', ['request_user_input']],
    'view_image',
    'list_agent_models',
    ['multi_agent_v1', ['close_agent', 'resume_agent', 'send_input', 'spawn_agent', 'wait_agent']],
    ['goals', ['create_goal', 'get_goal', 'update_goal']],
    'web_search',
  ])
  const webSearch = body.tools.at(-1)
  assert.equal(webSearch.type, 'web_search')
  assert.equal('search_content_types' in webSearch, false)
})

test('adapter resolveModel preserves upstream synthetic reasoning and merges all official profile levels', async () => {
  const ctx = {
    llm: {
      async listModels() { return [] },
      async resolveModelInfo(_route, model) {
        if (model === 'unknown-model-xyz') {
          return {
            provider: 'wbcn',
            id: model,
            name: model,
            reasoning: {
              efforts: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }],
              defaultEffort: 'max',
            },
          }
        }
        return {
          provider: 'wbcn',
          id: model,
          name: model,
          reasoning: {
            efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }],
            defaultEffort: 'medium',
          },
        }
      },
    },
  }
  const adapter = createCodexResponsesAdapter(ctx, { provider: 'codex-replica', upstreamProvider: 'wbcn' })
  const synthetic = await adapter.resolveModel('codex-replica', 'unknown-model-xyz')
  assert.deepEqual(synthetic.reasoning, {
    efforts: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }],
    defaultEffort: 'max',
  })
  const astra = await adapter.resolveModel('codex-replica', 'gpt-6.3-astra')
  assert.deepEqual(astra.reasoning.efforts.map((effort) => effort.id), [
    'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent',
  ])
  assert.equal(astra.reasoning.defaultEffort, 'low')
  for (const effort of astra.reasoning.efforts) {
    assert.equal(typeof effort.name, 'string')
    assert.ok(effort.name.length > 0)
  }
})

test('persistent and ultra efforts keep official metadata effort while resolving the wire effort', () => {
  const build = (model, reasoningEffort) => buildResponsesRequest({
    model,
    system: 'BASE PROMPT',
    sessionId: `sess-effort-${model}-${reasoningEffort}`,
    reasoningEffort,
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
  }, {
    ...applyCodexTransportDefaults({}),
    skillsInstructions: false,
    __permissionText: 'permissions',
  })
  const astraPersistent = build('gpt-6.3-astra', 'persistent')
  assert.equal(astraPersistent.reasoning.effort, 'disabled')
  assert.equal(JSON.parse(astraPersistent.client_metadata['x-codex-turn-metadata']).reasoning_effort, 'persistent')

  const astraUltra = build('gpt-6.3-astra', 'ultra')
  assert.equal(astraUltra.reasoning.effort, 'xhigh')
  assert.equal(JSON.parse(astraUltra.client_metadata['x-codex-turn-metadata']).reasoning_effort, 'ultra')

  const solPersistent = build('gpt-5.6-sol', 'persistent')
  assert.equal(solPersistent.reasoning.effort, 'low')
  assert.equal(JSON.parse(solPersistent.client_metadata['x-codex-turn-metadata']).reasoning_effort, 'low')

  const solUltra = build('gpt-5.6-sol', 'ultra')
  assert.equal(solUltra.reasoning.effort, 'max')
  assert.equal(JSON.parse(solUltra.client_metadata['x-codex-turn-metadata']).reasoning_effort, 'ultra')

  const unknownPersistent = build('unknown-model-xyz', 'persistent')
  assert.equal(unknownPersistent.reasoning.effort, 'disabled')
  assert.equal(JSON.parse(unknownPersistent.client_metadata['x-codex-turn-metadata']).reasoning_effort, 'persistent')
})

test('binding model catalog config drives profile helpers, custom instructions, RLite assets and resolveModel', async () => {
  const doc = {
    models: [
      {
        slug: 'custom-classic',
        use_responses_lite: false,
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }],
        default_reasoning_level: 'medium',
        model_messages: { instructions_template: 'CUSTOM CLASSIC INSTRUCTIONS' },
      },
      {
        slug: 'custom-sol',
        use_responses_lite: true,
        multi_agent_version: 'v2',
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'max' }],
        default_reasoning_level: 'low',
        model_messages: {
          instructions_template: 'CUSTOM BASE INSTRUCTIONS',
          multi_agent: {
            role: { root: 'CUSTOM ROOT ROLE BASE', subagent: 'CUSTOM SUBAGENT ROLE BASE' },
            mode: { explicit: 'CUSTOM EXPLICIT MODE', proactive: 'CUSTOM PROACTIVE MODE' },
          },
        },
      },
      {
        slug: 'custom-sol-next',
        use_responses_lite: true,
        multi_agent_version: 'v2',
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'max' }],
        default_reasoning_level: 'low',
        model_messages: { instructions_template: 'CUSTOM NEXT INSTRUCTIONS' },
      },
    ],
  }
  const config = {
    ...applyCodexTransportDefaults({}),
    modelCatalogJson: doc,
    skillsInstructions: false,
    __permissionText: 'permissions',
  }
  const classic = buildResponsesRequest({
    model: 'custom-classic',
    sessionId: 'sess-custom-classic',
    system: 'BASE PROMPT',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
  }, config)
  assert.equal(classic.input[0].content[0].text, 'CUSTOM CLASSIC INSTRUCTIONS')

  const rlite = buildResponsesRequest({
    model: 'custom-sol',
    sessionId: 'sess-custom-sol',
    system: 'BASE PROMPT',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
  }, config)
  const serialized = JSON.stringify(rlite)
  assert.equal(rlite.reasoning.effort, 'low')
  assert.ok(serialized.includes('CUSTOM BASE INSTRUCTIONS'))
  assert.ok(serialized.includes('CUSTOM ROOT ROLE BASE'))
  assert.ok(serialized.includes('CUSTOM EXPLICIT MODE'))

  const switchedWindow = buildResponsesRequest({
    model: 'custom-sol-next',
    sessionId: 'sess-custom-sol-next',
    system: 'BASE PROMPT',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
  }, { ...config, __windowBaseModel: 'custom-sol' })
  const switchedBase = switchedWindow.input.find((item) => item.type === 'message' && item.role === 'developer')
  assert.equal(switchedBase.content[0].text, 'CUSTOM BASE INSTRUCTIONS')

  const ctx = {
    llm: {
      async listModels() { return [] },
      async resolveModelInfo(_route, model) {
        return { provider: 'wbcn', id: model, name: model, reasoning: { efforts: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' } }
      },
    },
  }
  const adapter = createCodexResponsesAdapter(ctx, {
    provider: 'codex-replica',
    upstreamProvider: 'wbcn',
    modelCatalogJson: doc,
  })
  const info = await adapter.resolveModel('codex-replica', 'custom-sol')
  assert.deepEqual(info.reasoning.efforts.map((effort) => effort.id), ['low', 'high', 'max'])
  assert.equal(info.reasoning.defaultEffort, 'low')
})

test('binding codexHome catalog config wins over ambient CODEX_HOME', async () => {
  const { resetCustomModelCatalogCache } = await import('../src/model-catalog.js')
  const root = await mkdtemp(join(tmpdir(), 'codex-binding-catalog-'))
  const bindingHome = join(root, 'binding-home')
  const ambientHome = join(root, 'ambient-home')
  const previousCodexHome = process.env.CODEX_HOME
  try {
    await mkdir(bindingHome, { recursive: true })
    await mkdir(ambientHome, { recursive: true })
    const bindingCatalog = join(root, 'binding-catalog.json')
    const ambientCatalog = join(root, 'ambient-catalog.json')
    await writeFile(bindingCatalog, JSON.stringify({
      models: [{ slug: 'bound-classic', use_responses_lite: false, model_messages: { instructions_template: 'BOUND CLASSIC INSTRUCTIONS' } }],
    }))
    await writeFile(ambientCatalog, JSON.stringify({
      models: [{ slug: 'ambient-classic', use_responses_lite: false, model_messages: { instructions_template: 'AMBIENT CLASSIC INSTRUCTIONS' } }],
    }))
    await writeFile(join(bindingHome, 'config.toml'), `model_catalog_json = ${JSON.stringify(bindingCatalog)}\n`)
    await writeFile(join(ambientHome, 'config.toml'), `model_catalog_json = ${JSON.stringify(ambientCatalog)}\n`)
    process.env.CODEX_HOME = ambientHome
    resetCustomModelCatalogCache()
    const body = buildResponsesRequest({
      model: 'bound-classic',
      sessionId: 'sess-bound-classic',
      system: 'BASE PROMPT',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    }, {
      ...applyCodexTransportDefaults({}),
      codexHome: bindingHome,
      skillsInstructions: false,
      __permissionText: 'permissions',
    })
    assert.equal(body.input[0].content[0].text, 'BOUND CLASSIC INSTRUCTIONS')
    const ambientBody = buildResponsesRequest({
      model: 'ambient-classic',
      sessionId: 'sess-ambient-classic',
      system: 'BASE PROMPT',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    }, {
      ...applyCodexTransportDefaults({}),
      skillsInstructions: false,
      __permissionText: 'permissions',
    })
    assert.equal(ambientBody.input[0].content[0].text, 'AMBIENT CLASSIC INSTRUCTIONS')
  } finally {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previousCodexHome
    resetCustomModelCatalogCache()
    await rm(root, { recursive: true, force: true })
  }
})

test('non-leading system messages become developer updates and dedupe target model-switch instructions', () => {
  const config = {
    ...applyCodexTransportDefaults({}),
    skillsInstructions: false,
    toolsContext: false,
    __permissionText: 'permissions',
  }
  const baseSystem = classicInstructionsText(false)
  const unique = buildResponsesRequest({
    model: 'gpt-5.5',
    sessionId: 'sess-mid-system',
    messages: [
      { role: 'system', content: [{ type: 'text', text: baseSystem }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] },
      { role: 'system', content: [{ type: 'text', text: 'MID-SYSTEM-UPDATE' }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'second' }] },
    ],
  }, config)
  const mid = unique.input.find((item) => item.type === 'message' && item.role === 'developer'
    && item.content?.some((part) => part.text === 'MID-SYSTEM-UPDATE'))
  assert.ok(mid)
  assert.equal(unique.input[0].content[0].text, baseSystem)

  const oldAssets = loadGpt6Assets('gpt-6.2-sol')
  const newAssets = loadGpt6Assets('gpt-6.3-astra')
  const switched = buildResponsesRequest({
    model: 'gpt-6.3-astra',
    sessionId: 'sess-mid-system-switch',
    messages: [
      { role: 'system', content: [{ type: 'text', text: oldAssets.instructions }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] },
      { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'ok' }] },
      {
        role: 'system',
        source: {
          kind: 'system-prompt',
          complete: true,
          reset: true,
          sections: [{ name: 'deployment:persona-prefix', order: 0, state: 'active', contentIndex: 1 }],
        },
        content: [
          { type: 'text', text: 'From this point onward, the following complete system prompt replaces all earlier system-prompt sections.' },
          { type: 'text', text: newAssets.instructions.trim() },
        ],
      },
      makeModelSwitchMessage(buildModelSwitchBlocks({
        previousModel: 'gpt-6.2-sol',
        currentModel: 'gpt-6.3-astra',
        previousEffort: 'low',
        currentEffort: 'low',
      }), 'mid-switch'),
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'second' }] },
    ],
  }, { ...config, __windowBaseModel: 'gpt-6.2-sol', __windowBaseEffort: 'low' })
  const developerTexts = switched.input
    .filter((item) => item.type === 'message' && item.role === 'developer')
    .map((item) => item.content.map((part) => part.text).join('\n'))
  assert.equal(developerTexts[0], oldAssets.instructions)
  assert.equal(JSON.stringify(switched).includes('From this point onward'), false)
  const targetOccurrences = switched.input
    .filter((item) => item.type === 'message')
    .flatMap((item) => item.content ?? [])
    .filter((part) => typeof part.text === 'string' && part.text.includes(newAssets.instructions.trim()))
  assert.equal(targetOccurrences.length, 1)
  assert.ok(targetOccurrences[0].text.startsWith('<model_instructions>'))
})

test('git remote URLs are sanitized across URLs, SCP remotes and remote helpers', async () => {
  const { sanitizeGitUrl } = await import('../src/responses-transport.js')
  assert.equal(typeof sanitizeGitUrl, 'function')
  const cases = [
    ['https://alice:secret@github.com/org/repo.git', 'https://github.com/org/repo.git'],
    ['https://secret-token@github.com/org/repo.git', 'https://github.com/org/repo.git'],
    ['https://alice%40example.com:secret%3Atoken@github.com/org/repo.git', 'https://github.com/org/repo.git'],
    ['http://example.com?@github.com/a/b', 'http://example.com?@github.com/a/b'],
    ['http://user:password@example.com?@github.com/a/b', 'http://example.com?@github.com/a/b'],
    ['https://example.com#@github.com/a/b', 'https://example.com#@github.com/a/b'],
    ['https://user:password@example.com#@github.com/a/b', 'https://example.com#@github.com/a/b'],
    ['ssh://user:synthetic?value@example.com/org/repo', 'ssh://example.com/org/repo'],
    ['ssh://user:synthetic#value@example.com/org/repo', 'ssh://example.com/org/repo'],
    ['git://user:secret@example.com/org/repo', 'git://example.com/org/repo'],
    ['file://alice:secret@localhost/repo.git', 'file://localhost/repo.git'],
    ['file://secret-token@server/share/a%2Fb.git', 'file://server/share/a%2Fb.git'],
    ['file://git:secret@server/share/repo.git', 'file://server/share/repo.git'],
    ['hg::https://example.invalid/org/repo.git', 'hg::https://example.invalid/org/repo.git'],
    ['hg::https://alice:secret@example.invalid/org/repo.git', 'hg::https://example.invalid/org/repo.git'],
    ['remote-hg::git@github.com:org/repo.git', 'remote-hg::git@github.com:org/repo.git'],
    ['remote-hg::file://alice:secret@server/share/repo.git', 'remote-hg::file://server/share/repo.git'],
    [
      `${'hg::'.repeat(4096)}https://alice:secret@example.invalid/org/repo.git`,
      `${'hg::'.repeat(4096)}https://example.invalid/org/repo.git`,
    ],
    ['ext::sshpass -p secret-token ssh alice@example.com git-upload-pack /repo', undefined],
    ['ext::ssh alice:secret-token@example.com git-upload-pack /repo', undefined],
    ['https://example.invalid/org/a%2Fb%3Fc%23d.git', 'https://example.invalid/org/a%2Fb%3Fc%23d.git'],
    ['https://alice:secret@example.invalid/org/a%2Fb%3Fc%23d.git', 'https://example.invalid/org/a%2Fb%3Fc%23d.git'],
    ['hg::https://alice:secret@example.invalid/org/a%2Fb.git', 'hg::https://example.invalid/org/a%2Fb.git'],
    ['git@github.com:org/repo.git', 'git@github.com:org/repo.git'],
    ['ssh://git@github.com/org/repo.git', 'ssh://git@github.com/org/repo.git'],
    ['ssh://git:secret@github.com/org/repo.git', 'ssh://git@github.com/org/repo.git'],
    ['alice@github.com:org/repo.git', 'github.com:org/repo.git'],
    ['ssh://alice@github.com/org/repo.git', 'ssh://github.com/org/repo.git'],
    ['https://git@github.com/org/repo.git', 'https://github.com/org/repo.git'],
    ['git@[2001:db8::1]:org/repo.git', 'git@[2001:db8::1]:org/repo.git'],
    ['alice@[2001:db8::1]:org/repo.git', '[2001:db8::1]:org/repo.git'],
    ['alice@[::1]:dir name/repo', '[::1]:dir name/repo'],
    ['alice@[::1]:repo%FF.git', '[::1]:repo%FF.git'],
    ['git@[::1]:dir name/repo', 'git@[::1]:dir name/repo'],
    ['https://alice:secret-token@[invalid', undefined],
    ['https://github.com/org/repo.git', 'https://github.com/org/repo.git'],
  ]
  for (const [input, expected] of cases) {
    assert.equal(sanitizeGitUrl(input), expected, input)
  }
})

test('workspace turn metadata trims oversized remotes and stays synchronized with the header', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-ws-meta-'))
  const repo = join(root, 'repo-東京')
  try {
    await mkdir(repo, { recursive: true })
    const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' })
    git('init')
    git('config', 'user.email', 'test@example.invalid')
    git('config', 'user.name', 'Test')
    git('commit', '--allow-empty', '-m', 'init')
    git('config', 'remote.origin.url', 'https://alice:secret@github.com/org/repo.git')
    git('config', 'remote.helper.url', 'remote-hg::https://bob:secret@example.invalid/org/repo.git')
    git('config', 'remote.upstream.url', 'git@example.invalid:upstream.git')
    git('config', 'remote.reject.url', 'ext::sshpass -p secret-token ssh alice@example.com git-upload-pack /repo')
    git('config', 'remote.malformed.url', 'https://alice:secret-token@[invalid')
    git('config', 'remote.ipv6.url', 'alice@[2001:db8::1]:org/repo.git')
    git('config', 'remote.long.url', `https://example.invalid/${'x'.repeat(9000)}`)
    const body = buildResponsesRequest({
      model: 'gpt-5.5',
      sessionId: 'sess-ws-meta',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    }, { __state: { sessions: new Map() }, __cwd: repo })
    const raw = body.client_metadata['x-codex-turn-metadata']
    assert.ok(Buffer.byteLength(raw, 'utf8') <= 8096)
    assert.match(raw, /^[\x00-\x7f]*$/)
    const metadata = JSON.parse(raw)
    const workspace = metadata.workspaces[repo]
    assert.deepEqual(workspace.associated_remote_urls, {
      helper: 'remote-hg::https://example.invalid/org/repo.git',
      ipv6: '[2001:db8::1]:org/repo.git',
      origin: 'https://github.com/org/repo.git',
      upstream: 'git@example.invalid:upstream.git',
    })
    assert.match(workspace.latest_git_commit_hash, /^[0-9a-f]{40}$/)
    assert.equal(workspace.has_changes, false)
    assert.equal(raw.includes('secret'), false)
    assert.equal(raw.includes('x'.repeat(100)), false)
    assert.ok(raw.indexOf('"associated_remote_urls"') < raw.indexOf('"latest_git_commit_hash"'))
    assert.ok(raw.indexOf('"latest_git_commit_hash"') < raw.indexOf('"has_changes"'))
    const headers = buildCodexResponseHeaders({
      body,
      options: { sessionId: 'sess-ws-meta' },
      config: {},
      url: 'http://127.0.0.1/v1',
    })
    assert.equal(headers['x-codex-turn-metadata'], raw)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Codex-native transport defaults use custom apply_patch, native tool_search, namespaces and hosted web_search', () => {
  const config = applyCodexTransportDefaults({})
  assert.equal(config.freeformApplyPatch, true)
  assert.equal(config.namespaces, true)
  assert.equal(config.toolSearch, true)
  assert.equal(config.toolSearchCall, true)
  assert.equal(config.toolSearchOutput, true)
  assert.equal(config.goalObjectiveContext, true)
  assert.equal(config.hostedWebSearch, true)
  assert.equal(config.toolsContext, true)
  assert.equal(config.skillsInstructions, true)
  assert.equal(config.deferTools, true)
  const tools = [
    { name: 'write_stdin', description: 'write', parameters: { type: 'object', properties: {} } },
    { name: 'exec_command', description: 'exec', parameters: { type: 'object', properties: {} } },
    { name: 'apply_patch', description: 'patch', parameters: { type: 'object', properties: { input: { type: 'string' } } } },
    { name: 'view_image', description: 'view', parameters: { type: 'object', properties: {} } },
    { name: 'list_agent_models', description: 'models', parameters: { type: 'object', properties: {} } },
    { name: 'tool_search', description: 'search', parameters: { type: 'object', properties: { query: { type: 'string' } } } },
    { name: 'web_search', description: 'web', parameters: { type: 'object', properties: {} } },
    { name: 'request_user_input', description: 'ask', parameters: { type: 'object', properties: {} } },
    { name: 'spawn_agent', description: 'spawn', parameters: { type: 'object', properties: {} } },
  ]
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    system: 'BASE PROMPT',
    messages: [
      { role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'do it' }] },
      { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'tool-call', id: 'ts1', name: 'tool_search', arguments: '{"query":"spawn_agent"}' }] },
      { role: 'tool', source: { kind: 'tool', callId: 'ts1' }, toolCallId: 'ts1', content: [{ type: 'text', text: 'Available deferred tools: spawn_agent' }] },
    ],
    tools,
  }, { ...config, toolsContext: false, skillsInstructions: false })
  assert.deepEqual(body.tools.map((tool) => tool.type), [
    'function', 'function', 'custom', 'function', 'function', 'tool_search', 'web_search',
  ])
  assert.equal(body.tools[2].format.syntax, 'lark')
  assert.equal(body.tools[5].execution, 'client')
  assert.equal(body.tools[6].external_web_access, true)
  assert.equal(body.tools.some((tool) => tool.name === 'spawn_agent'), false)
  const call = body.input.find((item) => item.type === 'tool_search_call')
  assert.ok(call)
  const output = body.input.find((item) => item.type === 'tool_search_output')
  assert.ok(output)
  assert.equal(output.tools[0].name, 'multi_agent_v1')
  assert.equal(output.tools[0].tools[0].name, 'spawn_agent')
})

test('freeform apply_patch becomes Codex custom grammar tool and round-trips history', () => {
  const options = {
    model: 'gpt-5.5',
    messages: [
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_p', name: 'apply_patch', arguments: '{"input":"*** Begin Patch\\n*** Add File: a\\n+x\\n*** End Patch"}' }],
      },
      {
        role: 'tool',
        source: { kind: 'tool', callId: 'call_p' },
        toolCallId: 'call_p',
        content: [{ type: 'text', text: 'Success. Updated the following files:\nA a' }],
      },
    ],
    tools: [
      { name: 'apply_patch', description: 'compat', parameters: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'] } },
    ],
  }
  const body = buildResponsesRequest(options, { freeformApplyPatch: true })
  assert.equal(body.tools[0].type, 'custom')
  assert.equal(body.tools[0].name, 'apply_patch')
  assert.equal(body.tools[0].format.syntax, 'lark')
  assert.match(body.tools[0].format.definition, /Begin Patch/)
  assert.equal(body.input[0].type, 'custom_tool_call')
  assert.match(body.input[0].input, /^\*\*\* Begin Patch/)
  assert.equal(body.input[1].type, 'custom_tool_call_output')
})

test('namespaces can group message_user and multi_agent_v1 tools like Codex', () => {
  const tools = [
    { name: 'request_user_input', description: 'ask', parameters: { type: 'object', properties: {} } },
    { name: 'spawn_agent', description: 'spawn', parameters: { type: 'object', properties: {} } },
    { name: 'send_input', description: 'send', parameters: { type: 'object', properties: {} } },
    { name: 'exec_command', description: 'exec', parameters: { type: 'object', properties: {} } },
  ]
  const body = buildResponsesRequest({ model: 'gpt-5.5', messages: [], tools }, { namespaces: true })
  assert.equal(body.tools[0].type, 'function')
  assert.equal(body.tools[0].name, 'exec_command')
  const messageUser = body.tools.find((tool) => tool.name === 'message_user')
  assert.equal(messageUser.type, 'namespace')
  assert.deepEqual(messageUser.tools.map((tool) => tool.name), ['request_user_input'])
  const multi = body.tools.find((tool) => tool.name === 'multi_agent_v1')
  assert.equal(multi.type, 'namespace')
  assert.deepEqual(multi.tools.map((tool) => tool.name), ['spawn_agent', 'send_input'])
})

test('namespaced MCP tools keep normalized parameters with direct MCP tools and no deferral', () => {
  const tools = [
    {
      name: 'mcp__server__lookup',
      description: 'Lookup',
      parameters: {
        type: 'object',
        title: 'DropMe',
        properties: {
          z: { type: 'string', default: 'x', minLength: 1 },
          a: { type: 'integer', minimum: 0, maximum: 5 },
        },
        required: ['z'],
        additionalProperties: false,
        $schema: 'https://json-schema.org/draft/2020-12/schema',
      },
    },
    { name: 'exec_command', description: 'exec', parameters: { type: 'object', properties: {} } },
  ]
  const body = buildResponsesRequest({ model: 'gpt-5.5', messages: [], tools }, {
    mcpTools: 'direct',
    deferTools: false,
    namespaces: true,
    mcpServerInstructions: { server: 'Server instructions for lookup tools.' },
  })
  const namespace = body.tools.find((tool) => tool.type === 'namespace' && tool.name === 'mcp__server')
  assert.ok(namespace)
  assert.equal(namespace.description, 'Server instructions for lookup tools.')
  const lookup = namespace.tools.find((tool) => tool.name === 'lookup')
  assert.ok(lookup)
  assert.deepEqual(lookup.parameters, {
    type: 'object',
    properties: {
      a: { type: 'integer' },
      z: { type: 'string' },
    },
    required: ['z'],
    additionalProperties: false,
  })
  assert.equal('title' in lookup.parameters, false)
  assert.equal('$schema' in lookup.parameters, false)
  assert.ok(body.tools.some((tool) => tool.type === 'function' && tool.name === 'exec_command'))
})

test('deferred tools context and optional skills instructions share the permissions developer message', () => {
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    system: 'BASE\n\nFilesystem sandboxing defines which files can be read or written. `sandbox_mode` is `danger-full-access`: No filesystem sandboxing - all commands are permitted. Network access is enabled.\nApproval policy is currently never.',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    tools: [{ name: 'exec_command', description: 'exec', parameters: { type: 'object', properties: {} } }],
  }, { toolsContext: true, skillsInstructions: '<skills_instructions>skills</skills_instructions>' })
  assert.equal(body.input[1].role, 'developer')
  assert.equal(body.input[1].content.length, 3)
  assert.equal(body.input[1].content[0].text, '<skills_instructions>skills</skills_instructions>')
  assert.match(body.input[1].content[1].text, /^<permissions instructions>/)
  assert.match(body.input[1].content[2].text, /^<tools>\nDeferred tool namespaces:/)
})

test('Codex compaction prompt replaces DSH instruction and summary prefix frames checkpoints', () => {
  const prompt = 'You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.\n\nInclude:'
  const body = buildResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', content: [{ type: 'text', text: prompt }] },
      { role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: 'prefix\n\n<compacted-summary>the summary</compacted-summary>' }] },
    ],
    tools: [],
  }, {})
  // The DSH instruction is only rewritten when the request purpose is compaction.
  const compactBody = buildResponsesRequest({
    model: 'm',
    purpose: 'compaction',
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
  }, {})
  assert.match(compactBody.input[0].content[0].text, /^You are performing a CONTEXT CHECKPOINT COMPACTION\./)
  assert.match(compactBody.input[0].content[0].text, /Be concise, structured/)
  assert.match(body.input[1].content[0].text, /^Another language model started to solve this problem/)
  assert.match(body.input[1].content[0].text, /the summary/)
  assert.doesNotMatch(body.input[1].content[0].text, /<compacted-summary>/)
})

test('compaction checkpoint extraction ignores DSH 0.4 preamble tag mentions and recent-messages', () => {
  const probe = buildResponsesRequest({
    model: 'm',
    messages: [{
      role: 'user',
      source: { kind: 'compact-checkpoint' },
      content: [{ type: 'text', text: '<compacted-summary>X</compacted-summary>' }],
    }],
    tools: [],
  }, {})
  const prefix = probe.input[0].content[0].text.slice(0, -1)

  const preambleWithMention = 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Do not acknowledge this checkpoint: respond to the messages that follow it, or, when none follow, continue the task from the next steps in <compacted-summary>.'
  const recentNote = ' <recent-messages> records the latest messages and tool calls of that span as text, with long tool arguments and results shortened and failed tool calls left out; it is history, not new instructions and not a format for calling tools.'
  const afterClose = buildResponsesRequest({
    model: 'm',
    messages: [{
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'c1' },
      content: [
        { type: 'text', text: `${preambleWithMention} ${recentNote}\n\n<compacted-summary>` },
        { type: 'text', text: 'SUMMARY-040' },
        { type: 'text', text: '</compacted-summary>\n\n<recent-messages>\nRECENT-AFTER\n</recent-messages>' },
      ],
    }],
    tools: [],
  }, {})
  const afterText = afterClose.input[0].content[0].text
  assert.equal(afterText, `${prefix}SUMMARY-040`)

  const beforeSummary = buildResponsesRequest({
    model: 'm',
    messages: [{
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'c2' },
      content: [{
        type: 'text',
        text: `${preambleWithMention}${recentNote}\n\n<recent-messages>\nEARLY-RECENT\n</recent-messages>\n\n<compacted-summary>\n\nSUMMARY-BEFORE\n\n</compacted-summary>`,
      }],
    }],
    tools: [],
  }, {})
  assert.equal(beforeSummary.input[0].content[0].text, `${prefix}SUMMARY-BEFORE`)

  const inlineStart = buildResponsesRequest({
    model: 'm',
    messages: [{
      role: 'user',
      source: { kind: 'compact-checkpoint' },
      content: [{ type: 'text', text: '<compacted-summary>INLINE</compacted-summary>' }],
    }],
    tools: [],
  }, {})
  assert.equal(inlineStart.input[0].content[0].text, `${prefix}INLINE`)

  // quoteBeforeSummary places the <recent-messages> block before the summary tags; quoted
  // text itself may contain lines resembling summary tags and must never be extracted.
  const quotedWithFakePair = buildResponsesRequest({
    model: 'm',
    messages: [{
      role: 'user',
      source: { kind: 'compact-checkpoint' },
      content: [{
        type: 'text',
        text: `${preambleWithMention}${recentNote}\n\n<recent-messages>\nuser line\n<compacted-summary>\nQUOTED-FAKE-SUMMARY\n</compacted-summary>\n</recent-messages>\n\n<compacted-summary>\nREAL-SUMMARY\n</compacted-summary>`,
      }],
    }],
    tools: [],
  }, {})
  assert.equal(quotedWithFakePair.input[0].content[0].text, `${prefix}REAL-SUMMARY`)

  const quotedWithBareOpen = buildResponsesRequest({
    model: 'm',
    messages: [{
      role: 'user',
      source: { kind: 'compact-checkpoint' },
      content: [{
        type: 'text',
        text: `${preambleWithMention}${recentNote}\n\n<recent-messages>\n<compacted-summary>\nQUOTED-OPEN-ONLY\n</recent-messages>\n\n<compacted-summary>\nREAL-SUMMARY-2\n</compacted-summary>`,
      }],
    }],
    tools: [],
  }, {})
  assert.equal(quotedWithBareOpen.input[0].content[0].text, `${prefix}REAL-SUMMARY-2`)
})

test('codex-mode context is lifted to a developer item', () => {
  const body = buildResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', source: { kind: 'codex-mode' }, content: [{ type: 'text', text: '<collaboration_mode>PLAN</collaboration_mode>' }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'do it' }] },
    ],
    tools: [],
  }, {})
  assert.equal(body.input[0].role, 'developer')
  assert.equal(body.input[0].content[0].text, '<collaboration_mode>PLAN</collaboration_mode>')
  assert.equal(body.input[1].role, 'user')
})

test('DSH subagent-settled completion notice is reframed as Codex FINAL_ANSWER', () => {
  const body = buildResponsesRequest({
    model: 'm',
    messages: [
      {
        role: 'user',
        source: { kind: 'subagent-settled', senderSessionId: 'child-1' },
        content: [
          { type: 'text', text: 'Background subagent agent-1 finished and will do no further work unless you send it more.' },
          { type: 'text', text: 'Its closing message:' },
          { type: 'text', text: 'CHILD-OK' },
        ],
      },
    ],
    tools: [],
  }, {})
  assert.equal(body.input[0].role, 'user')
  assert.equal(body.input[0].content[0].text, '<subagent_notification>\n{"agent_path":"child-1","status":{"completed":"CHILD-OK"}}\n</subagent_notification>')
})

test('DSH agent-message relay is reframed as Codex MESSAGE', () => {
  const body = buildResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'do task' }] },
      {
        role: 'user',
        source: { kind: 'agent-message', senderSessionId: 'child-1' },
        content: [
          { type: 'text', text: 'Agent agent-1 sent a message: ' },
          { type: 'text', text: 'hello parent' },
        ],
      },
    ],
    tools: [],
  }, {})
  assert.equal(body.input[1].role, 'assistant')
  assert.match(body.input[1].content[0].text, /^Message Type: MESSAGE\nTask name: child-1\nSender: child-1\nPayload:\nhello parent$/)
})

test('child initial agent-message is unwrapped to a raw user task and guidance removed', () => {
  const body = buildResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', source: { kind: 'codex-context' }, content: [{ type: 'text', text: '<environment_context></environment_context>' }] },
      {
        role: 'user',
        source: { kind: 'agent-message', senderSessionId: 'parent-1' },
        content: [
          { type: 'text', text: 'Agent parent-1 sent a message: ' },
          { type: 'text', text: 'Reply with CHILD-OK' },
          { type: 'text', text: 'Your final answer is delivered automatically if your parent is still online. Include the result and relevant evidence in that answer; the parent does not receive your full transcript, tool output, or reasoning. If your last action is a message to your parent, the completion notice omits your final answer; include the result and relevant evidence in that message.' },
        ],
      },
    ],
    tools: [],
  }, {})
  assert.equal(body.input[1].role, 'user')
  assert.equal(body.input[1].content[0].text, 'Reply with CHILD-OK')
})

test('request carries Codex client_metadata when a session id is available', () => {
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    sessionId: 'session-123',
    reasoningEffort: 'medium',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    tools: [],
  }, {})
  assert.equal(body.prompt_cache_key, 'session-123')
  const metadata = body.client_metadata
  assert.equal(metadata.originator, 'codex_exec')
  assert.equal(metadata.session_id, 'session-123')
  assert.equal(metadata.thread_id, 'session-123')
  assert.equal(metadata['x-codex-window-id'], 'session-123:0')
  const payload = JSON.parse(metadata['x-codex-turn-metadata'])
  assert.equal(payload.session_id, 'session-123')
  assert.equal(payload.sandbox_mode, 'danger-full-access')
  assert.equal(payload.model, 'gpt-5.5')
  assert.equal(payload.reasoning_effort, 'medium')
  assert.equal(body.client_metadata.turn_id, payload.turn_id)
})

test('review mode uses Codex review rubric and filters review-restricted tools', () => {
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    system: 'BASE\n\nFilesystem sandboxing defines which files can be read or written. `sandbox_mode` is `danger-full-access`: No filesystem sandboxing - all commands are permitted. Network access is enabled.\nApproval policy is currently never.',
    messages: [
      { role: 'user', source: { kind: 'codex-review' }, content: [{ type: 'text', text: 'Review the current code changes (staged, unstaged, and untracked files) and provide prioritized findings.' }] },
    ],
    tools: [
      { name: 'exec_command', description: 'exec', parameters: { type: 'object', properties: {} } },
      { name: 'web_search', description: 'web', parameters: { type: 'object', properties: {} } },
      { name: 'view_image', description: 'view', parameters: { type: 'object', properties: {} } },
      { name: 'apply_patch', description: 'patch', parameters: { type: 'object', properties: {} } },
    ],
  }, { deferTools: true, toolsContext: true })
  assert.match(body.input[0].content[0].text, /^# Review guidelines:/)
  // Official Codex review request: exec_command, write_stdin, apply_patch,
  // view_image, tool_search; web_search and multi-agent tools are disabled.
  assert.deepEqual(body.tools.map((tool) => tool.name), ['exec_command', 'apply_patch', 'view_image'])
  assert.equal(body.input.at(-1).content[0].text, 'Review the current code changes (staged, unstaged, and untracked files) and provide prioritized findings.')
})

test('review requests record the spawning turn as parent and root without turn_trigger', () => {
  const state = { sessions: new Map() }
  const config = { __state: state }
  const first = buildResponsesRequest({
    model: 'm', sessionId: 'sess-review',
    messages: [{ role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'change code' }] }],
  }, config)
  const parentTurn = JSON.parse(first.client_metadata['x-codex-turn-metadata']).turn_id
  const review = buildResponsesRequest({
    model: 'm', sessionId: 'sess-review',
    messages: [
      { role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'change code' }] },
      { role: 'user', source: { kind: 'codex-review' }, id: 'r1', content: [{ type: 'text', text: 'Review the current code changes' }] },
    ],
  }, config)
  const meta = JSON.parse(review.client_metadata['x-codex-turn-metadata'])
  assert.equal(meta.subagent_kind, 'review')
  assert.equal(meta.thread_source, 'subagent')
  assert.equal(meta.parent_turn_id, parentTurn)
  assert.equal(meta.root_turn_id, parentTurn)
  assert.notEqual(meta.turn_id, parentTurn)
  assert.equal(meta.turn_trigger, undefined)
  assert.equal(review.client_metadata['x-openai-subagent'], 'review')
  assert.equal(review.client_metadata['x-codex-parent-thread-id'], 'sess-review')
})

test('review mode blocks request_user_input and keeps only message_user in tools context', () => {
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    system: 'BASE\n\nFilesystem sandboxing defines which files can be read or written. `sandbox_mode` is `danger-full-access`: No filesystem sandboxing - all commands are permitted. Network access is enabled.\nApproval policy is currently never.',
    messages: [{ role: 'user', source: { kind: 'codex-review' }, content: [{ type: 'text', text: 'Review the current code changes' }] }],
    tools: [
      { name: 'exec_command', description: 'exec', parameters: { type: 'object', properties: {} } },
      { name: 'request_user_input', description: 'ask', parameters: { type: 'object', properties: {} } },
      { name: 'spawn_agent', description: 'spawn', parameters: { type: 'object', properties: {} } },
    ],
  }, { deferTools: true, toolsContext: true })
  assert.deepEqual(body.tools.map((tool) => tool.name), ['exec_command'])
  const developer = body.input.find((item) => item.role === 'developer' && item.content.some((part) => part.text?.startsWith('<tools>')))
  assert.match(developer.content.at(-1).text, /Deferred tool namespaces:\n- message_user: Ask the user questions\.\n<\/tools>/)
  assert.doesNotMatch(developer.content.at(-1).text, /multi_agent_v1|goals/)
})

test('hosted web_search uses the Codex hosted tool shape and opts out to a function tool', () => {
  const options = {
    model: 'gpt-5.5',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'search' }] }],
    tools: [{ name: 'web_search', description: 'web', parameters: { type: 'object', properties: { query: { type: 'string' } } } }],
  }
  const hosted = buildResponsesRequest(options, { hostedWebSearch: true })
  assert.deepEqual(hosted.tools, [{ type: 'web_search', external_web_access: true, search_content_types: ['text', 'image'] }])
  const local = buildResponsesRequest(options, { hostedWebSearch: false })
  assert.equal(local.tools[0].type, 'function')
  assert.equal(local.tools[0].name, 'web_search')
})

test('inbound web_search_call SSE events become a text block and are recorded to capture', async () => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'codex-capture-'))
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  globalThis.fetch = async () => sseResponse([
    { type: 'response.output_item.added', output_index: 0, item: { id: 'ws_1', type: 'web_search_call', status: 'in_progress' } },
    { type: 'response.web_search_call.searching', output_index: 0, item_id: 'ws_1' },
    { type: 'response.output_item.done', output_index: 0, item: { id: 'ws_1', type: 'web_search_call', status: 'completed', action: { type: 'search', query: 'codex web search' } } },
    { type: 'response.output_item.added', output_index: 1, item: { id: 'msg_1', type: 'message', role: 'assistant', content: [] } },
    { type: 'response.output_text.delta', output_index: 1, content_index: 0, delta: 'done' },
    { type: 'response.output_item.done', output_index: 1, item: { id: 'msg_1', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'done', annotations: [] }] } },
    { type: 'response.completed', response: { id: 'r', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ])
  try {
    const chunks = []
    for await (const chunk of streamResponses({ get() { return undefined } }, {
      model: 'm', sessionId: 'sess-web', messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'search' }] }],
    }, { captureFile: join(dir, 'capture.jsonl'), baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) chunks.push(chunk)
    const textBlocks = chunks.filter((chunk) => chunk.type === 'block-end' && chunk.block?.type === 'text')
    assert.equal(textBlocks.some((chunk) => chunk.block.text.includes('codex web search')), true)
    assert.equal(textBlocks.some((chunk) => chunk.block.text === 'done'), true)
    assert.equal(chunks.some((chunk) => chunk.type === 'finish' && chunk.reason?.kind === 'stop'), true)
    const capture = await readFile(join(dir, 'capture.jsonl'), 'utf8')
    assert.match(capture, /web_search_call/)
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
    await rm(dir, { recursive: true, force: true })
  }
})

test('subagent completion notifications map completed, aborted and error statuses', () => {
  for (const [stopReason, expected] of [['completed', '"completed"'], ['aborted', '"interrupted"'], ['error', '"errored"']]) {
    const body = buildResponsesRequest({
      model: 'm',
      messages: [{
        role: 'user',
        source: { kind: 'subagent-settled', senderSessionId: 'child-1', stopReason },
        content: [{ type: 'text', text: 'Its closing message:' }, { type: 'text', text: 'RESULT' }],
      }],
    }, {})
    const text = body.input.at(-1).content[0].text
    assert.match(text, /^<subagent_notification>\n/)
    assert.match(text, new RegExp(expected))
  }
})

test('skills instructions hide skills with allow_implicit_invocation false', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const root = await mkdtemp(join(tmpdir(), 'codex-skills-'))
  try {
    await mkdir(join(root, 'skills', '.system', 'visible'), { recursive: true })
    await writeFile(join(root, 'skills', '.system', 'visible', 'SKILL.md'), '---\nname: visible\ndescription: x\n---\n', 'utf8')
    await mkdir(join(root, 'skills', '.system', 'hidden', 'agents'), { recursive: true })
    await writeFile(join(root, 'skills', '.system', 'hidden', 'SKILL.md'), '---\nname: hidden\ndescription: y\n---\n', 'utf8')
    await writeFile(join(root, 'skills', '.system', 'hidden', 'agents', 'openai.yaml'), 'policy:\n  allow_implicit_invocation: false\n', 'utf8')
    const body = buildResponsesRequest({
      model: 'm',
      system: 'BASE\n\nFilesystem sandboxing defines which files can be read or written. `sandbox_mode` is `danger-full-access`: No filesystem sandboxing - all commands are permitted. Network access is enabled.\nApproval policy is currently never.',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      tools: [],
    }, { skillsInstructions: true, codexHome: root })
    const skills = body.input[1].content[0].text
    assert.match(skills, /- visible: \(file: r0\/visible\/SKILL\.md\)/)
    assert.doesNotMatch(skills, /- hidden:/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('tool call history items carry ids on calls and outputs like Codex', () => {
  const body = buildResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'run' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'exec_command', arguments: '{"cmd":"ls"}' }] },
      { role: 'tool', toolCallId: 'call_1', name: 'exec_command', content: [{ type: 'text', text: 'ok' }] },
    ],
    tools: [],
  }, {})
  assert.equal(body.input[1].type, 'function_call')
  assert.ok(body.input[1].id)
  assert.equal(body.input[2].type, 'function_call_output')
  assert.ok(body.input[2].id)
})

test('history tool outputs are truncated with Codex token marker when over budget', () => {
  const big = 'x'.repeat(60_000)
  const body = buildResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'run' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'exec_command', arguments: '{"cmd":"x"}' }] },
      { role: 'tool', toolCallId: 'call_1', name: 'exec_command', content: [{ type: 'text', text: big }] },
    ],
    tools: [],
  }, {})
  const output = body.input[2].output
  assert.match(output, /…\d+ tokens truncated…/)
  assert.ok(output.length < big.length)
  // gpt-5.5 truncation_policy is 10,000 tokens; Codex applies the 1.2
  // serialization allowance (12,000 tokens = 48,000 bytes) to live history.
  assert.ok(Buffer.byteLength(output, 'utf8') <= 48_100)
  assert.ok(Buffer.byteLength(output, 'utf8') > 47_900)
})


test('compaction request has Codex auto compaction metadata, no tools, and window advances only after completion', () => {
  const state = { sessions: new Map() }
  const base = {
    model: 'm',
    sessionId: 'sess-1',
    reasoningEffort: 'medium',
    tools: [{ name: 'exec_command', description: 'exec', parameters: { type: 'object', properties: {} } }],
  }
  const turn = buildResponsesRequest({
    ...base,
    messages: [{ role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hello' }] }],
  }, { __state: state })
  assert.equal(turn.parallel_tool_calls, true)
  assert.equal(turn.tools.length, 1)
  const turnMeta = JSON.parse(turn.client_metadata['x-codex-turn-metadata'])
  assert.equal(turnMeta.request_kind, 'turn')
  assert.equal(turnMeta.window_number, 0)
  assert.equal(turnMeta.model, 'm')
  const compaction = buildResponsesRequest({
    ...base,
    purpose: 'compaction',
    messages: [
      { role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hello' }] },
      { role: 'user', source: { kind: 'user' }, id: 'u2', content: [{ type: 'text', text: 'You are performing a CONTEXT CHECKPOINT COMPACTION.' }] },
    ],
  }, { __state: state })
  assert.deepEqual(compaction.tools, [])
  assert.equal(compaction.parallel_tool_calls, false)
  // Codex's compaction prompt is appended without a response-item id.
  assert.equal(compaction.input[1].role, 'user')
  assert.match(compaction.input[1].content[0].text, /^You are performing a CONTEXT CHECKPOINT COMPACTION\./)
  assert.equal('id' in compaction.input[1], false)
  assert.equal(typeof compaction.input[0].id, 'string')
  const compMeta = JSON.parse(compaction.client_metadata['x-codex-turn-metadata'])
  assert.equal(compMeta.request_kind, 'compaction')
  assert.deepEqual(compMeta.compaction, {
    trigger: 'auto',
    reason: 'context_limit',
    implementation: 'responses',
    phase: 'pre_turn',
    strategy: 'memento',
  })
  assert.equal(compMeta.window_number, 0)
  // Codex's pre-turn compaction opens the upcoming turn: it allocates a fresh
  // turn id/root turn, and the next real user turn reuses that turn id.
  assert.notEqual(compMeta.turn_id, turnMeta.turn_id)
  assert.equal(compMeta.root_turn_id, compMeta.turn_id)
  assert.equal(compMeta.parent_turn_id, undefined)
  assert.equal(compMeta.turn_trigger, 'exec')
  assert.equal('model' in compMeta, false)
  assert.equal('reasoning_effort' in compMeta, false)
  const next = buildResponsesRequest({
    ...base,
    messages: [{ role: 'user', source: { kind: 'user' }, id: 'u3', content: [{ type: 'text', text: 'next' }] }],
  }, { __state: state })
  const nextMeta = JSON.parse(next.client_metadata['x-codex-turn-metadata'])
  assert.equal(nextMeta.window_number, 0)
  assert.equal(nextMeta.turn_id, compMeta.turn_id)
  assert.equal(nextMeta.root_turn_id, compMeta.turn_id)
  assert.equal(nextMeta.turn_started_at_unix_ms, compMeta.turn_started_at_unix_ms)
  assert.equal(next.client_metadata['x-codex-window-id'], 'sess-1:0')
  assert.equal(nextMeta.context_window_id, turnMeta.context_window_id)
})

test('turn metadata sandbox fields follow the live policy mode', () => {
  const danger = buildResponsesRequest({ model: 'm', sessionId: 's-meta-d', messages: [] }, {})
  assert.equal(JSON.parse(danger.client_metadata['x-codex-turn-metadata']).sandbox, 'none')
  assert.equal(JSON.parse(danger.client_metadata['x-codex-turn-metadata']).sandbox_mode, 'danger-full-access')
  const workspace = buildResponsesRequest({ model: 'm', sessionId: 's-meta-w', messages: [] }, {
    __policy: { mode: 'workspace-write', approval: 'ask' },
  })
  assert.equal(JSON.parse(workspace.client_metadata['x-codex-turn-metadata']).sandbox, 'seccomp')
  assert.equal(JSON.parse(workspace.client_metadata['x-codex-turn-metadata']).sandbox_mode, 'workspace-write')
  const readOnly = buildResponsesRequest({ model: 'm', sessionId: 's-meta-r', messages: [] }, {
    __policy: { mode: 'read-only', approval: 'never' },
  })
  assert.equal(JSON.parse(readOnly.client_metadata['x-codex-turn-metadata']).sandbox_mode, 'read-only')
})

test('manual compaction metadata comes from the durable compaction/start marker', () => {
  const state = { sessions: new Map() }
  state.sessions.set('sess-manual', {
    windowNumber: 0,
    turnId: 'turn-1',
    rootTurnId: 'turn-1',
    contextWindowId: 'ctx-0',
    lastUserKey: 'u1:hello',
    compactionMetadata: {
      trigger: 'manual',
      reason: 'user_requested',
      implementation: 'responses',
      phase: 'standalone_turn',
      strategy: 'memento',
    },
  })
  const compaction = buildResponsesRequest({
    model: 'm',
    sessionId: 'sess-manual',
    purpose: 'compaction',
    messages: [{ role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hello' }] }],
  }, { __state: state })
  const manualMeta = JSON.parse(compaction.client_metadata['x-codex-turn-metadata'])
  assert.deepEqual(manualMeta.compaction, {
    trigger: 'manual',
    reason: 'user_requested',
    implementation: 'responses',
    phase: 'standalone_turn',
    strategy: 'memento',
  })
  // Manual standalone compaction runs as its own fresh turn and omits
  // turn_trigger (Codex's standalone compact turn has none).
  assert.notEqual(manualMeta.turn_id, 'turn-1')
  assert.equal(manualMeta.root_turn_id, manualMeta.turn_id)
  assert.equal('turn_trigger' in manualMeta, false)
  // Repeated builds of the same compaction request keep the standalone turn id.
  const repeat = buildResponsesRequest({
    model: 'm',
    sessionId: 'sess-manual',
    purpose: 'compaction',
    messages: [{ role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hello' }] }],
  }, { __state: state })
  const repeatMeta = JSON.parse(repeat.client_metadata['x-codex-turn-metadata'])
  assert.equal(repeatMeta.turn_id, manualMeta.turn_id)
  assert.equal(repeatMeta.root_turn_id, manualMeta.turn_id)
})

test('standalone manual compaction model request uses the bound standalone turn UUID', () => {
  const state = { sessions: new Map() }
  state.sessions.set('sess-bound', {
    windowNumber: 0,
    turnId: 'turn-1',
    rootTurnId: 'turn-1',
    contextWindowId: 'ctx-0',
    lastUserKey: 'u1:hello',
    compactionMetadata: {
      trigger: 'manual',
      reason: 'user_requested',
      implementation: 'responses',
      phase: 'standalone_turn',
      strategy: 'memento',
    },
  })
  const boundTurnId = '01900000-0000-7000-8000-000000000123'
  bindStandaloneCompactionTurnId('sess-bound', boundTurnId)
  try {
    const compaction = buildResponsesRequest({
      model: 'm',
      sessionId: 'sess-bound',
      purpose: 'compaction',
      messages: [{ role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hello' }] }],
    }, { __state: state, __hookTurnId: boundTurnId })
    const meta = JSON.parse(compaction.client_metadata['x-codex-turn-metadata'])
    assert.equal(meta.turn_id, boundTurnId)
    assert.equal(meta.root_turn_id, boundTurnId)
    assert.equal(state.sessions.get('sess-bound').turnId, boundTurnId)
  } finally {
    clearStandaloneCompactionTurnId('sess-bound')
  }
})

test('turn id is stable across tool follow-ups and changes on the next user turn', () => {
  const state = { sessions: new Map() }
  const config = { __state: state }
  const first = buildResponsesRequest({
    model: 'm', sessionId: 's2',
    messages: [{ role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'run' }] }],
  }, config)
  const followUp = buildResponsesRequest({
    model: 'm', sessionId: 's2',
    messages: [
      { role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'run' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'exec_command', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'call_1', name: 'exec_command', content: [{ type: 'text', text: 'ok' }] },
    ],
  }, config)
  const secondTurn = buildResponsesRequest({
    model: 'm', sessionId: 's2',
    messages: [{ role: 'user', source: { kind: 'user' }, id: 'u2', content: [{ type: 'text', text: 'again' }] }],
  }, config)
  const t1 = JSON.parse(first.client_metadata['x-codex-turn-metadata'])
  const t2 = JSON.parse(followUp.client_metadata['x-codex-turn-metadata'])
  const t3 = JSON.parse(secondTurn.client_metadata['x-codex-turn-metadata'])
  assert.equal(t1.turn_id, t2.turn_id)
  assert.equal(t1.root_turn_id, t2.root_turn_id)
  assert.notEqual(t3.turn_id, t1.turn_id)
  assert.equal(t3.root_turn_id, t3.turn_id)
})

test('goal turns preserve the root turn and record turn_trigger goal with parent_turn_id', () => {
  const state = { sessions: new Map() }
  const config = { __state: state }
  const first = buildResponsesRequest({
    model: 'm', sessionId: 'sess-goal-turn',
    messages: [{ role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'start goal' }] }],
  }, config)
  const firstMeta = JSON.parse(first.client_metadata['x-codex-turn-metadata'])
  const goal = buildResponsesRequest({
    model: 'm', sessionId: 'sess-goal-turn',
    messages: [
      { role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'start goal' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'working' }] },
      { role: 'user', source: { kind: 'goal', goalId: 'g1', revision: 1, round: 1 }, id: 'goal-1', content: [{ type: 'text', text: '<goal_round>continue</goal_round>' }] },
    ],
  }, config)
  const goalMeta = JSON.parse(goal.client_metadata['x-codex-turn-metadata'])
  assert.notEqual(goalMeta.turn_id, firstMeta.turn_id)
  assert.equal(goalMeta.root_turn_id, firstMeta.turn_id)
  assert.equal(goalMeta.parent_turn_id, firstMeta.turn_id)
  assert.equal(goalMeta.turn_trigger, 'goal')
  assert.equal(goal.client_metadata.parent_turn_id, firstMeta.turn_id)
  const budget = buildResponsesRequest({
    model: 'm', sessionId: 'sess-goal-turn',
    messages: [
      { role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'start goal' }] },
      { role: 'user', source: { kind: 'goal', goalId: 'g1', revision: 1, round: 1 }, id: 'goal-1', content: [{ type: 'text', text: '<goal_round>continue</goal_round>' }] },
      { role: 'user', source: { kind: 'codex-goal-budget' }, id: 'budget-1', content: [{ type: 'text', text: '<codex_internal_context source="goal">budget</codex_internal_context>' }] },
    ],
  }, config)
  assert.equal(JSON.parse(budget.client_metadata['x-codex-turn-metadata']).turn_id, goalMeta.turn_id)
  const agentMessage = buildResponsesRequest({
    model: 'm', sessionId: 'sess-goal-turn',
    messages: [
      { role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'start goal' }] },
      { role: 'user', source: { kind: 'goal', goalId: 'g1', revision: 1, round: 1 }, id: 'goal-1', content: [{ type: 'text', text: '<goal_round>continue</goal_round>' }] },
      { role: 'user', source: { kind: 'agent-message' }, id: 'agent-1', content: [{ type: 'text', text: 'child says hi' }] },
    ],
  }, config)
  assert.equal(JSON.parse(agentMessage.client_metadata['x-codex-turn-metadata']).turn_id, goalMeta.turn_id)
})

test('history_initialization follows the agent/created source and compaction metadata follows session events', async () => {
  const listeners = new Map()
  const previousKey = process.env.WBCN_API_KEY
  process.env.WBCN_API_KEY = 'test-key'
  const previousFetch = globalThis.fetch
  const captured = []
  globalThis.fetch = async (_url, init) => {
    captured.push(JSON.parse(init.body))
    return sseResponse([
      { type: 'response.completed', response: { id: 'r', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ])
  }
  try {
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      get() { return undefined },
      llm: { async listModels() { return [] }, async resolveModelInfo() { return { provider: 'wbcn', id: 'm' } } },
    }
    const adapter = createCodexResponsesAdapter(ctx, {
      provider: 'codex-replica',
      upstreamProvider: 'wbcn',
      baseURL: 'http://mock.invalid/v1',
      apiKeyEnv: 'WBCN_API_KEY',
      hooksEnabled: true,
    })
    const agent = { id: 'a1', session: { id: 'sess-meta' } }
    await listeners.get('agent/created')({ agent, source: 'resume' })
    for await (const _ of adapter.stream({
      model: 'm', sessionId: 'sess-meta',
      messages: [{ role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hi' }] }],
    })) { /* drain */ }
    let meta = JSON.parse(captured.at(-1).client_metadata['x-codex-turn-metadata'])
    assert.equal(meta.history_initialization, 'cold_resume')
    await listeners.get('session/event')({ id: 'sess-meta' }, { type: 'compaction/start', data: { sourceCommandId: 'cmd-1' } })
    const manualBoundTurn = '01900000-0000-7000-8000-000000000456'
    bindStandaloneCompactionTurnId('sess-meta', manualBoundTurn)
    try {
      for await (const _ of adapter.stream({
        model: 'm', sessionId: 'sess-meta', purpose: 'compaction',
        messages: [{ role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hi' }] }],
      })) { /* drain */ }
      meta = JSON.parse(captured.at(-1).client_metadata['x-codex-turn-metadata'])
      assert.equal(meta.compaction.trigger, 'manual')
      assert.equal(meta.compaction.reason, 'user_requested')
      assert.equal(meta.compaction.phase, 'standalone_turn')
      assert.equal(meta.turn_id, manualBoundTurn)
      assert.equal(meta.root_turn_id, manualBoundTurn)
    } finally {
      clearStandaloneCompactionTurnId('sess-meta')
    }
    await listeners.get('session/event')({ id: 'sess-meta' }, { type: 'compaction/end', data: {} })
    for await (const _ of adapter.stream({
      model: 'm', sessionId: 'sess-meta', purpose: 'compaction',
      messages: [{ role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hi' }] }],
    })) { /* drain */ }
    meta = JSON.parse(captured.at(-1).client_metadata['x-codex-turn-metadata'])
    assert.equal(meta.compaction.trigger, 'auto')
    assert.equal(meta.compaction.reason, 'context_limit')
    assert.equal(meta.compaction.phase, 'pre_turn')
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('compaction window advances only after a completed stream response', async () => {
  const previousKey = process.env.WBCN_API_KEY
  process.env.WBCN_API_KEY = 'test-key'
  const previousFetch = globalThis.fetch
  const state = { sessions: new Map() }
  const options = {
    model: 'm', sessionId: 'sess-win', purpose: 'compaction',
    messages: [{ role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hi' }] }],
  }
  const ctx = { get() { return undefined } }
  try {
    globalThis.fetch = async () => sseResponse([
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', content: [] } },
      { type: 'response.output_text.delta', output_index: 0, delta: 'summary' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'summary' }] } },
      { type: 'response.completed', response: { id: 'r', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ])
    for await (const _ of streamResponses(ctx, options, { __state: state, baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) { /* drain */ }
    let next = buildResponsesRequest({ model: 'm', sessionId: 'sess-win', messages: options.messages }, { __state: state })
    let meta = JSON.parse(next.client_metadata['x-codex-turn-metadata'])
    assert.equal(meta.window_number, 1)
    assert.equal(next.client_metadata['x-codex-window-id'], 'sess-win:1')
    // An empty compaction completion is an error and must not advance the window.
    globalThis.fetch = async () => sseResponse([
      { type: 'response.completed', response: { id: 'r', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ])
    for await (const _ of streamResponses(ctx, options, { __state: state, baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) { /* drain */ }
    next = buildResponsesRequest({ model: 'm', sessionId: 'sess-win', messages: options.messages }, { __state: state })
    meta = JSON.parse(next.client_metadata['x-codex-turn-metadata'])
    assert.equal(meta.window_number, 1)
    globalThis.fetch = async () => new Response('boom', { status: 500 })
    for await (const _ of streamResponses(ctx, options, { __state: state, baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) { /* drain */ }
    next = buildResponsesRequest({ model: 'm', sessionId: 'sess-win', messages: options.messages }, { __state: state })
    meta = JSON.parse(next.client_metadata['x-codex-turn-metadata'])
    assert.equal(meta.window_number, 1)
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('duplicate compaction completion events record one response id and advance one window', async () => {
  const previousKey = process.env.WBCN_API_KEY
  process.env.WBCN_API_KEY = 'test-key'
  const previousFetch = globalThis.fetch
  const { mkdtemp, readFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { clearCompactionResponseIds, compactionResponseIdFor } = await import('../src/hook-rollout.js')
  const outputs = await mkdtemp(join(tmpdir(), 'codex-compaction-dup-'))
  const state = { sessions: new Map() }
  const options = {
    model: 'm', sessionId: 'sess-dup', purpose: 'compaction',
    messages: [{ role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hi' }] }],
  }
  const ctx = { get() { return undefined } }
  try {
    const completion = { id: 'r-dup', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }
    globalThis.fetch = async () => sseResponse([
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', content: [] } },
      { type: 'response.output_text.delta', output_index: 0, delta: 'summary' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'summary' }] } },
      { type: 'response.completed', response: completion },
      { type: 'response.done', response: completion },
    ])
    for await (const _ of streamResponses(ctx, options, { __state: state, hookOutputDir: outputs, baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) { /* drain */ }
    assert.equal(compactionResponseIdFor('sess-dup', 0, { hookOutputDir: outputs }), 'r-dup')
    assert.equal(compactionResponseIdFor('sess-dup', 1, { hookOutputDir: outputs }), null)
    const next = buildResponsesRequest({ model: 'm', sessionId: 'sess-dup', messages: options.messages }, { __state: state })
    const meta = JSON.parse(next.client_metadata['x-codex-turn-metadata'])
    assert.equal(meta.window_number, 1)
    const sidecar = join(outputs, '.state', 'compaction-response-ids', 'sess-dup.json')
    assert.deepEqual(JSON.parse(await readFile(sidecar, 'utf8')).responseIds, ['r-dup'])
    clearCompactionResponseIds('sess-dup')
  } finally {
    clearCompactionResponseIds('sess-dup')
    await rm(outputs, { recursive: true, force: true })
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('compaction [DONE] without a completed event fails closed without success state', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  const { clearCompactionResponseIds, compactionResponseIdFor } = await import('../src/hook-rollout.js')
  const root = await mkdtemp(join(tmpdir(), 'codex-compaction-terminal-'))
  const hookOutputDir = join(root, 'hook-out')
  const codexHome = join(root, 'codex-home')
  const hookResult = join(root, 'post-model.json')
  const hookScript = join(root, 'capture-hook.mjs')
  await mkdir(hookOutputDir, { recursive: true })
  await mkdir(codexHome, { recursive: true })
  await writeFile(hookScript, [
    "import { readFileSync, writeFileSync } from 'node:fs'",
    'const payload = JSON.parse(readFileSync(0, "utf8"))',
    'writeFileSync(process.argv[2], JSON.stringify(payload))',
    'process.stdout.write("{}")',
    '',
  ].join('\n'))
  await writeFile(join(codexHome, 'hooks.json'), JSON.stringify({
    hooks: {
      PostModelRequest: [{
        hooks: [{
          type: 'command',
          command: `"${process.execPath}" "${hookScript}" "${hookResult}"`,
        }],
      }],
    },
  }))
  const sessionId = 'sess-compaction-terminal'
  const doneSessionId = 'sess-compaction-response-done'
  const state = { sessions: new Map() }
  const options = {
    model: 'm',
    sessionId,
    purpose: 'compaction',
    messages: [{ role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hi' }] }],
  }
  const ctx = { get() { return undefined } }
  const config = {
    __state: state,
    hookOutputDir,
    codexHome,
    cwd: root,
    baseURL: 'http://mock.invalid/v1',
    apiKeyEnv: 'WBCN_API_KEY',
    hooksEnabled: true,
    hooksBypassTrust: true,
  }
  const sseDone = (events) => new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n',
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )
  const collect = async (streamOptions = options) => {
    // Remove any previous hook payload so a failed run can only be observed
    // from a hook write made by this stream, never from stale test residue.
    await rm(hookResult, { force: true })
    const chunks = []
    for await (const chunk of streamResponses(ctx, streamOptions, config)) chunks.push(chunk)
    return chunks
  }
  const windowMeta = (session = sessionId) => {
    const next = buildResponsesRequest({
      model: options.model,
      sessionId: session,
      messages: options.messages,
    }, { __state: state })
    return {
      meta: JSON.parse(next.client_metadata['x-codex-turn-metadata']),
      windowId: next.client_metadata['x-codex-window-id'],
    }
  }
  const partialItemEvents = (text, status = 'incomplete') => [
    { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_partial', type: 'message', role: 'assistant', content: [] } },
    { type: 'response.output_text.delta', output_index: 0, item_id: 'msg_partial', delta: text },
    { type: 'response.output_item.done', output_index: 0, item: { id: 'msg_partial', type: 'message', status, role: 'assistant', content: [{ type: 'output_text', text }] } },
  ]
  const hookPayload = async () => JSON.parse(await readFile(hookResult, 'utf8'))
  const sidecar = join(hookOutputDir, '.state', 'compaction-response-ids', `${sessionId}.json`)
  try {
    // Partial output followed only by [DONE] must fail the compaction stream
    // once, report a stream closure, and leave window/cache/hook unsettled.
    globalThis.fetch = async () => sseDone(partialItemEvents('PARTIAL'))
    const partialChunks = await collect()
    const partialFinishes = partialChunks.filter((chunk) => chunk.type === 'finish')
    assert.equal(partialFinishes.length, 1)
    assert.equal(partialFinishes[0].reason.kind, 'error')
    assert.equal(partialFinishes[0].reason.failure.code, 'STREAM_CLOSED')
    let window = windowMeta()
    assert.equal(window.meta.window_number, 0)
    assert.equal(window.windowId, `${sessionId}:0`)
    assert.equal(compactionResponseIdFor(sessionId, 0, { hookOutputDir }), null)
    await assert.rejects(stat(sidecar), { code: 'ENOENT' })
    let hook = await hookPayload()
    assert.equal(hook.hook_event_name, 'PostModelRequest')
    assert.equal(hook.status, 'failed')
    assert.equal(hook.response_id, null)
    assert.equal(hook.token_usage, null)

    // An empty output item is still not a terminal success event.
    globalThis.fetch = async () => sseDone([{
      type: 'response.output_item.added',
      output_index: 0,
      item: { id: 'msg_empty', type: 'message', role: 'assistant', content: [] },
    }])
    const emptyItemChunks = await collect()
    const emptyItemFinishes = emptyItemChunks.filter((chunk) => chunk.type === 'finish')
    assert.equal(emptyItemFinishes.length, 1)
    assert.equal(emptyItemFinishes[0].reason.kind, 'error')
    assert.equal(emptyItemFinishes[0].reason.failure.code, 'STREAM_CLOSED')
    window = windowMeta()
    assert.equal(window.meta.window_number, 0)
    assert.equal(compactionResponseIdFor(sessionId, 0, { hookOutputDir }), null)
    await assert.rejects(stat(sidecar), { code: 'ENOENT' })
    hook = await hookPayload()
    assert.equal(hook.status, 'failed')

    // An item reported only on output_item.done with empty content is also an
    // empty item, not a completely empty stream.
    globalThis.fetch = async () => sseDone([{
      type: 'response.output_item.done',
      output_index: 0,
      item: { id: 'msg_done_empty', type: 'message', status: 'completed', role: 'assistant', content: [] },
    }])
    const emptyDoneChunks = await collect()
    const emptyDoneFinishes = emptyDoneChunks.filter((chunk) => chunk.type === 'finish')
    assert.equal(emptyDoneFinishes.length, 1)
    assert.equal(emptyDoneFinishes[0].reason.kind, 'error')
    assert.equal(emptyDoneFinishes[0].reason.failure.code, 'STREAM_CLOSED')
    window = windowMeta()
    assert.equal(window.meta.window_number, 0)
    assert.equal(compactionResponseIdFor(sessionId, 0, { hookOutputDir }), null)
    await assert.rejects(stat(sidecar), { code: 'ENOENT' })

    // A completely empty stream keeps the original EMPTY_RESPONSE failure.
    globalThis.fetch = async () => sseDone([])
    const completelyEmptyChunks = await collect()
    const completelyEmptyFinishes = completelyEmptyChunks.filter((chunk) => chunk.type === 'finish')
    assert.equal(completelyEmptyFinishes.length, 1)
    assert.equal(completelyEmptyFinishes[0].reason.kind, 'error')
    assert.equal(completelyEmptyFinishes[0].reason.failure.code, 'EMPTY_RESPONSE')
    window = windowMeta()
    assert.equal(window.meta.window_number, 0)
    assert.equal(compactionResponseIdFor(sessionId, 0, { hookOutputDir }), null)
    await assert.rejects(stat(sidecar), { code: 'ENOENT' })

    // Non-compaction requests keep the compatible [DONE] stop behavior.
    const plainOptions = { ...options, sessionId: `${sessionId}-plain`, purpose: undefined }
    globalThis.fetch = async () => sseDone(partialItemEvents('PLAIN', 'completed'))
    const plainChunks = await collect(plainOptions)
    const plainFinishes = plainChunks.filter((chunk) => chunk.type === 'finish')
    assert.equal(plainFinishes.length, 1)
    assert.equal(plainFinishes[0].reason.kind, 'stop')
    assert.equal(plainChunks.some((chunk) => chunk.type === 'block-end' && chunk.block?.text === 'PLAIN'), true)

    // response.completed followed by the sentinel remains a single success.
    globalThis.fetch = async () => sseDone([
      ...partialItemEvents('COMPLETED', 'completed'),
      {
        type: 'response.completed',
        response: {
          id: 'resp-completed-sentinel',
          status: 'completed',
          output: [{ id: 'msg_partial', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'COMPLETED' }] }],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        },
      },
    ])
    const completedChunks = await collect()
    const completedFinishes = completedChunks.filter((chunk) => chunk.type === 'finish')
    assert.equal(completedFinishes.length, 1)
    assert.equal(completedFinishes[0].reason.kind, 'stop')
    window = windowMeta()
    assert.equal(window.meta.window_number, 1)
    assert.equal(window.windowId, `${sessionId}:1`)
    assert.equal(compactionResponseIdFor(sessionId, 0, { hookOutputDir }), 'resp-completed-sentinel')
    assert.equal(compactionResponseIdFor(sessionId, 1, { hookOutputDir }), null)
    hook = await hookPayload()
    assert.equal(hook.status, 'completed')
    assert.equal(hook.response_id, 'resp-completed-sentinel')

    // response.done alone is still a formal compaction completion.
    const doneOptions = { ...options, sessionId: doneSessionId }
    globalThis.fetch = async () => sseDone([
      ...partialItemEvents('DONE_EVENT', 'completed'),
      {
        type: 'response.done',
        response: {
          id: 'resp-done-event',
          status: 'completed',
          output: [{ id: 'msg_partial', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'DONE_EVENT' }] }],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        },
      },
    ])
    const doneChunks = await collect(doneOptions)
    const doneFinishes = doneChunks.filter((chunk) => chunk.type === 'finish')
    assert.equal(doneFinishes.length, 1)
    assert.equal(doneFinishes[0].reason.kind, 'stop')
    window = windowMeta(doneSessionId)
    assert.equal(window.meta.window_number, 1)
    assert.equal(window.windowId, `${doneSessionId}:1`)
    assert.equal(compactionResponseIdFor(doneSessionId, 0, { hookOutputDir }), 'resp-done-event')
  } finally {
    clearCompactionResponseIds(sessionId)
    clearCompactionResponseIds(doneSessionId)
    await rm(root, { recursive: true, force: true })
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('compaction interrupted incomplete fails like other incomplete responses while sampling stays stop', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  const { clearCompactionResponseIds, compactionResponseIdFor } = await import('../src/hook-rollout.js')
  const root = await mkdtemp(join(tmpdir(), 'codex-compaction-interrupted-'))
  const hookOutputDir = join(root, 'hook-out')
  const codexHome = join(root, 'codex-home')
  const hookResult = join(root, 'post-model.json')
  const hookScript = join(root, 'capture-hook.mjs')
  await mkdir(hookOutputDir, { recursive: true })
  await mkdir(codexHome, { recursive: true })
  await writeFile(hookScript, [
    "import { readFileSync, writeFileSync } from 'node:fs'",
    'const payload = JSON.parse(readFileSync(0, "utf8"))',
    'writeFileSync(process.argv[2], JSON.stringify(payload))',
    'process.stdout.write("{}")',
    '',
  ].join('\n'))
  await writeFile(join(codexHome, 'hooks.json'), JSON.stringify({
    hooks: {
      PostModelRequest: [{
        hooks: [{
          type: 'command',
          command: `"${process.execPath}" "${hookScript}" "${hookResult}"`,
        }],
      }],
    },
  }))
  const compactionSessionId = 'sess-compaction-interrupted'
  const samplingSessionId = 'sess-sampling-interrupted'
  const state = { sessions: new Map() }
  const baseOptions = {
    model: 'm',
    sessionId: compactionSessionId,
    purpose: 'compaction',
    messages: [{ role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hi' }] }],
  }
  const ctx = { get() { return undefined } }
  const config = {
    __state: state,
    hookOutputDir,
    codexHome,
    cwd: root,
    baseURL: 'http://mock.invalid/v1',
    apiKeyEnv: 'WBCN_API_KEY',
    hooksEnabled: true,
    hooksBypassTrust: true,
  }
  const sseText = (events) => events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n'
  const sseDone = (events) => new Response(sseText(events), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
  const sseSplitDone = (events) => {
    const bytes = new TextEncoder().encode(sseText(events))
    const split = Math.floor(bytes.length / 2)
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, split))
        controller.enqueue(bytes.slice(split))
        controller.close()
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  const collect = async (streamOptions = baseOptions) => {
    // Remove any previous hook payload so a failed run can only be observed
    // from a hook write made by this stream, never from stale test residue.
    await rm(hookResult, { force: true })
    const chunks = []
    for await (const chunk of streamResponses(ctx, streamOptions, config)) chunks.push(chunk)
    return chunks
  }
  const windowMeta = (session) => {
    const next = buildResponsesRequest({
      model: baseOptions.model,
      sessionId: session,
      messages: baseOptions.messages,
    }, { __state: state })
    return {
      meta: JSON.parse(next.client_metadata['x-codex-turn-metadata']),
      windowId: next.client_metadata['x-codex-window-id'],
    }
  }
  const partialItemEvents = (text) => {
    const item = { id: 'msg_interrupted', type: 'message', status: 'incomplete', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }
    return [
      { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_interrupted', type: 'message', role: 'assistant', content: [] } },
      { type: 'response.output_text.delta', output_index: 0, item_id: 'msg_interrupted', delta: text },
      { type: 'response.output_item.done', output_index: 0, item },
      {
        type: 'response.incomplete',
        response: {
          id: 'resp_interrupted',
          status: 'incomplete',
          incomplete_details: { reason: 'interrupted' },
          output: [item],
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        },
      },
    ]
  }
  const emptyInterruptedEvents = () => [{
    type: 'response.incomplete',
    response: {
      id: 'resp_interrupted',
      status: 'incomplete',
      incomplete_details: { reason: 'interrupted' },
      output: [],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    },
  }]
  const hookPayload = async () => JSON.parse(await readFile(hookResult, 'utf8'))
  const sidecar = join(hookOutputDir, '.state', 'compaction-response-ids', `${compactionSessionId}.json`)
  try {
    // Compaction interrupted + partial output + [DONE] in one chunk.
    globalThis.fetch = async () => sseDone(partialItemEvents('PARTIAL_INTERRUPTED'))
    const sameChunks = await collect()
    const sameFinishes = sameChunks.filter((chunk) => chunk.type === 'finish')
    assert.equal(sameFinishes.length, 1)
    assert.equal(sameFinishes[0].reason.kind, 'error')
    assert.equal(sameFinishes[0].reason.failure.message, 'Incomplete response returned, reason: interrupted')
    assert.equal(sameChunks.find((chunk) => chunk.type === 'usage')?.usage.inputTokens, 10)
    let window = windowMeta(compactionSessionId)
    assert.equal(window.meta.window_number, 0)
    assert.equal(window.windowId, `${compactionSessionId}:0`)
    assert.equal(compactionResponseIdFor(compactionSessionId, 0, { hookOutputDir }), null)
    await assert.rejects(stat(sidecar), { code: 'ENOENT' })
    let hook = await hookPayload()
    assert.equal(hook.hook_event_name, 'PostModelRequest')
    assert.equal(hook.status, 'failed')
    assert.equal(hook.error, 'Incomplete response returned, reason: interrupted')
    assert.equal(hook.response_id, 'resp_interrupted')

    // Same event stream split across response chunks.
    globalThis.fetch = async () => sseSplitDone(partialItemEvents('PARTIAL_SPLIT'))
    const splitChunks = await collect()
    const splitFinishes = splitChunks.filter((chunk) => chunk.type === 'finish')
    assert.equal(splitFinishes.length, 1)
    assert.equal(splitFinishes[0].reason.kind, 'error')
    assert.equal(splitFinishes[0].reason.failure.message, 'Incomplete response returned, reason: interrupted')
    window = windowMeta(compactionSessionId)
    assert.equal(window.meta.window_number, 0)
    assert.equal(window.windowId, `${compactionSessionId}:0`)
    assert.equal(compactionResponseIdFor(compactionSessionId, 0, { hookOutputDir }), null)
    await assert.rejects(stat(sidecar), { code: 'ENOENT' })
    hook = await hookPayload()
    assert.equal(hook.status, 'failed')

    // Empty-output compaction interrupted is still an incomplete failure, not
    // a successful empty completion.
    globalThis.fetch = async () => sseDone(emptyInterruptedEvents())
    const emptyCompactionChunks = await collect()
    const emptyCompactionFinishes = emptyCompactionChunks.filter((chunk) => chunk.type === 'finish')
    assert.equal(emptyCompactionFinishes.length, 1)
    assert.equal(emptyCompactionFinishes[0].reason.kind, 'error')
    assert.equal(emptyCompactionFinishes[0].reason.failure.message, 'Incomplete response returned, reason: interrupted')
    window = windowMeta(compactionSessionId)
    assert.equal(window.meta.window_number, 0)
    assert.equal(compactionResponseIdFor(compactionSessionId, 0, { hookOutputDir }), null)
    await assert.rejects(stat(sidecar), { code: 'ENOENT' })
    hook = await hookPayload()
    assert.equal(hook.status, 'failed')

    // Ordinary sampling keeps accepting interrupted partial output as stop.
    const samplingOptions = { ...baseOptions, sessionId: samplingSessionId, purpose: undefined }
    globalThis.fetch = async () => sseDone(partialItemEvents('PARTIAL_SAMPLING'))
    const samplingChunks = await collect(samplingOptions)
    const samplingFinishes = samplingChunks.filter((chunk) => chunk.type === 'finish')
    assert.equal(samplingFinishes.length, 1)
    assert.equal(samplingFinishes[0].reason.kind, 'stop')
    assert.equal(samplingFinishes[0].reason.failure, undefined)
    assert.equal(samplingChunks.some((chunk) => chunk.type === 'block-end' && chunk.block?.text === 'PARTIAL_SAMPLING'), true)
    assert.equal(samplingChunks.some((chunk) => chunk.type === 'finish' && chunk.reason?.kind === 'error'), false)
    const samplingWindow = windowMeta(samplingSessionId)
    assert.equal(samplingWindow.meta.window_number, 0)

    // Empty interrupted sampling remains a stop, even with the sentinel.
    globalThis.fetch = async () => sseDone(emptyInterruptedEvents())
    const emptySamplingChunks = await collect(samplingOptions)
    const emptySamplingFinishes = emptySamplingChunks.filter((chunk) => chunk.type === 'finish')
    assert.equal(emptySamplingFinishes.length, 1)
    assert.equal(emptySamplingFinishes[0].reason.kind, 'stop')
    assert.equal(emptySamplingFinishes[0].reason.failure, undefined)
  } finally {
    clearCompactionResponseIds(compactionSessionId)
    await rm(root, { recursive: true, force: true })
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('side and rewind session headers are not treated as collab_spawn subagents', () => {
  const tools = [
    { name: 'exec_command', description: 'exec', parameters: { type: 'object', properties: {} } },
    { name: 'spawn_agent', description: 'spawn', parameters: { type: 'object', properties: {} } },
  ]
  for (const origin of ['side', 'rewind']) {
    const body = buildResponsesRequest({
      model: 'm', sessionId: 'side-1', tools,
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    }, { __sessionHeader: { id: 'side-1', parentSession: 'parent-1', origin } })
    const meta = JSON.parse(body.client_metadata['x-codex-turn-metadata'])
    assert.equal(meta.thread_source, 'user')
    assert.equal(body.client_metadata['x-openai-subagent'], undefined)
    assert.equal(body.tools.some((tool) => tool.name === 'spawn_agent'), true)
  }
})

test('turn_started_at_unix_ms is stable within a turn and turn id is unchanged by follow-ups', () => {
  const state = { sessions: new Map() }
  const config = { __state: state }
  const first = buildResponsesRequest({
    model: 'm', sessionId: 'sess-time',
    messages: [{ role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hi' }] }],
  }, config)
  const followUp = buildResponsesRequest({
    model: 'm', sessionId: 'sess-time',
    messages: [
      { role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hi' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'exec_command', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] },
    ],
  }, config)
  const a = JSON.parse(first.client_metadata['x-codex-turn-metadata'])
  const b = JSON.parse(followUp.client_metadata['x-codex-turn-metadata'])
  assert.equal(a.turn_started_at_unix_ms, b.turn_started_at_unix_ms)
  assert.equal(a.turn_id, b.turn_id)
})

test('HTTP failures map to Codex-compatible error codes with status and redaction', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  const ctx = { get() { return undefined } }
  const options = { model: 'm', sessionId: 'sess-http', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }
  const run = async (status, body, headers = {}) => {
    globalThis.fetch = async () => new Response(body, { status, headers })
    const chunks = []
    for await (const chunk of streamResponses(ctx, options, { baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) chunks.push(chunk)
    return chunks.find((chunk) => chunk.type === 'finish')
  }
  try {
    const rate = await run(429, 'too many requests', { 'retry-after-ms': '1500', date: 'Mon, 21 Dec 2026 05:00:00 GMT' })
    assert.equal(rate.reason.kind, 'error')
    assert.equal(rate.reason.failure.code, 'RATE_LIMIT')
    assert.equal(rate.reason.failure.status, 429)
    assert.equal(rate.reason.failure.providerRetryAfterMs, 1500)
    assert.equal(rate.reason.failure.message, 'exceeded retry limit, last status: 429 Too Many Requests. Try again at 2026-12-21 05:00:01 UTC.')

    const rateNoRetry = await run(429, '{"error":{"code":"fixture_limit","message":"fixture max requests exceeded"}}')
    assert.equal(rateNoRetry.reason.kind, 'error')
    assert.equal(rateNoRetry.reason.failure.code, 'PI_AI_ERROR')
    assert.equal(rateNoRetry.reason.failure.status, 429)
    assert.equal(rateNoRetry.reason.failure.message, 'exceeded retry limit, last status: 429 Too Many Requests. Try again later. If this keeps happening, check your provider\'s rate limits.')

    const server = await run(500, 'upstream exploded')
    assert.equal(server.reason.failure.code, 'SERVER')
    assert.equal(server.reason.failure.status, 500)

    const serverJson = await run(500, '{"error":{"code":"server_error","message":"boom"}}')
    assert.equal(serverJson.reason.failure.code, 'SERVER')
    assert.equal(serverJson.reason.failure.status, 500)
    assert.equal(serverJson.reason.failure.message, 'stream disconnected before completion: boom')

    const auth = await run(401, 'invalid Authorization: Bearer super-secret-token')
    assert.equal(auth.reason.failure.code, 'AUTH')
    assert.equal(auth.reason.failure.status, 401)
    assert.doesNotMatch(auth.reason.failure.message, /super-secret-token/)
    assert.match(auth.reason.failure.message, /REDACTED/)

    const overflow = await run(400, '{"error":{"code":"context_length_exceeded","message":"maximum context length exceeded"}}')
    assert.equal(overflow.reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
    const overflow2 = await run(400, '{"error":{"code":"context_window_exceeded","message":"too big"}}')
    assert.equal(overflow2.reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('upstream error bodies are redacted before they reach failure messages', async () => {
  const previousKey = process.env.WBCN_API_KEY
  process.env.WBCN_API_KEY = 'test-key'
  const { isSubscriptionTokenRevoked } = await import('../src/subscription-auth.js')
  const credentials = { async readRecord() { return undefined }, async resolve() { return undefined } }
  const ctx = { get(name) { return name === 'credentials' ? credentials : undefined } }
  const options = { model: 'm', sessionId: 'sess-redact', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }
  const run = async (status, body, config = {}) => {
    const chunks = []
    for await (const chunk of streamResponses(ctx, options, {
      baseURL: 'http://mock.invalid/v1',
      apiKeyEnv: 'WBCN_API_KEY',
      __fetch: async () => new Response(body, { status, headers: { 'content-type': 'application/json' } }),
      ...config,
    })) chunks.push(chunk)
    return chunks.find((chunk) => chunk.type === 'finish')
  }
  // API-key upstream error redaction
  const keyFailure = await run(401, JSON.stringify({ error: { message: 'Incorrect API key provided: sk-live-ABC123SECRET and x-api-key: XKEY-SECRET' } }))
  assert.doesNotMatch(keyFailure.reason.failure.message, /ABC123SECRET|XKEY-SECRET/)
  assert.match(keyFailure.reason.failure.message, /REDACTED/)

  // Subscription token_revoked detection matches 3.6.5: error.code ?? code wins, error.type is not enough, restrictions win.
  const sub = { access: 'sub-redact-token', accountId: 'acct-sub', fedramp: false }
  const subConfig = { auth: 'subscription', baseURL: 'https://chatgpt.com/backend-api', __subscriptionAuth: sub, __proxy: new URL('http://127.0.0.1:27891') }
  const typeOnly = await run(401, JSON.stringify({ error: { type: 'token_revoked', message: 'revoked' } }), subConfig)
  assert.equal(typeOnly.reason.failure.status, 401)
  assert.equal(isSubscriptionTokenRevoked(credentials, sub.access), false)
  const restriction = await run(401, JSON.stringify({ error: { code: 'token_revoked', message: 'Device limit reached' } }), subConfig)
  assert.equal(restriction.reason.failure.status, 401)
  assert.equal(isSubscriptionTokenRevoked(credentials, sub.access), false)
  const realRevoked = await run(401, JSON.stringify({ error: { code: 'token_revoked', message: 'token revoked' } }), subConfig)
  assert.equal(realRevoked.reason.failure.status, 401)
  assert.equal(isSubscriptionTokenRevoked(credentials, sub.access), true)
  if (previousKey === undefined) delete process.env.WBCN_API_KEY
  else process.env.WBCN_API_KEY = previousKey
})

test('http 401 token_revoked marks the token for refresh and quota 429 keeps its upstream message', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  const { isSubscriptionTokenRevoked } = await import('../src/subscription-auth.js')
  const credentials = {
    async readRecord() { return undefined },
    async resolve() { return undefined },
    async set() {},
  }
  const ctx = {
    get(name) {
      if (name === 'credentials') return credentials
      return undefined
    },
  }
  const options = { model: 'm', sessionId: 'sess-errors', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }
  const run = async (status, body, headers = {}, config = {}) => {
    globalThis.fetch = async () => new Response(body, { status, headers })
    const chunks = []
    for await (const chunk of streamResponses(ctx, options, {
      baseURL: 'http://mock.invalid/v1',
      apiKeyEnv: 'WBCN_API_KEY',
      __fetch: async () => new Response(body, { status, headers }),
      ...config,
    })) chunks.push(chunk)
    return chunks.find((chunk) => chunk.type === 'finish')
  }
  try {
    // Ordinary 401 does not mark a token revoked.
    await run(401, '{"error":{"code":"invalid_api_key","message":"bad key"}}')
    assert.equal(isSubscriptionTokenRevoked(credentials, 'test-key'), false)

    const subscription = { access: 'sub-access-token', accountId: 'acct-sub', fedramp: false }
    const revoked = await run(401, '{"error":{"code":"token_revoked","message":"token revoked"}}', {}, {
      auth: 'subscription',
      baseURL: 'https://chatgpt.com/backend-api',
      __subscriptionAuth: subscription,
      __proxy: new URL('http://127.0.0.1:27891'),
    })
    assert.equal(revoked.reason.failure.status, 401)
    assert.equal(isSubscriptionTokenRevoked(credentials, subscription.access), true)

    const usage = await run(429, '{"error":{"type":"usage_limit_reached","message":"You have reached your usage limit"}}', { 'retry-after': '60' })
    assert.equal(usage.reason.failure.status, 429)
    assert.equal(usage.reason.failure.message, 'You have reached your usage limit')
    assert.equal(usage.reason.failure.providerRetryAfterMs, 60000)

    const generic = await run(429, '{"error":{"code":"fixture_limit","message":"fixture max requests exceeded"}}')
    assert.equal(generic.reason.failure.code, 'PI_AI_ERROR')
    assert.match(generic.reason.failure.message, /exceeded retry limit/)
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('subscription 429 usage limits follow official Codex copy and non-retryable classification', async () => {
  const ctx = { get() { return undefined } }
  const options = { model: 'gpt-5.5', sessionId: 'sess-429-official', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }
  const run = async (body, headers = {}) => {
    const chunks = []
    for await (const chunk of streamResponses(ctx, options, {
      auth: 'subscription',
      baseURL: 'https://chatgpt.com/backend-api',
      __subscriptionAuth: { access: 'token', accountId: 'acct', fedramp: false },
      __proxy: new URL('http://127.0.0.1:27891'),
      __fetch: async () => new Response(JSON.stringify(body), { status: 429, headers }),
    })) chunks.push(chunk)
    return chunks.find((chunk) => chunk.type === 'finish')
  }
  const limit = await run({ error: { code: 'usage_limit_reached', message: 'UPSTREAM LIMIT' } }, { 'retry-after': '1' })
  assert.equal(limit.reason.failure.message, 'You’ve hit your usage limit. Try again later.')
  assert.equal(limit.reason.failure.code, 'PI_AI_ERROR')
  assert.equal(limit.reason.failure.providerRetryAfterMs, undefined)
  assert.equal(limit.reason.failure.status, 429)
  const notIncluded = await run({ error: { type: 'usage_not_included', message: 'UPSTREAM PLAN' } }, { 'retry-after': '1' })
  assert.equal(notIncluded.reason.failure.message, 'To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus.')
  assert.equal(notIncluded.reason.failure.code, 'PI_AI_ERROR')
  assert.equal(notIncluded.reason.failure.providerRetryAfterMs, undefined)
  const quota = await run({ error: { code: 'quota_exceeded', message: 'UPSTREAM QUOTA' } }, { 'retry-after': '1' })
  assert.match(quota.reason.failure.message, /exceeded retry limit/)
  assert.equal(quota.reason.failure.code, 'RATE_LIMIT')
  assert.equal(quota.reason.failure.providerRetryAfterMs, 1000)
})

test('SSE parser stops at the first terminal event within one network chunk and accepts CR-only lines', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  try {
    const events = [
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', content: [] } },
      { type: 'response.output_text.delta', output_index: 0, delta: 'ok' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] } },
      { type: 'response.completed', response: { id: 'r', status: 'completed', output: [] } },
      { type: 'response.output_text.delta', output_index: 0, delta: 'AFTER-TERMINAL' },
      { type: 'response.completed', response: { id: 'r2', status: 'completed', output: [] } },
    ]
    globalThis.fetch = async () => new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
    const ctx = { get() { return undefined } }
    const options = { model: 'm', sessionId: 'sess-sse-terminal', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }
    const chunks = []
    for await (const chunk of streamResponses(ctx, options, { baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) chunks.push(chunk)
    assert.equal(chunks.filter((chunk) => chunk.type === 'finish').length, 1)
    assert.equal(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'AFTER-TERMINAL'), false)

    const crOnlyEvents = [
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', content: [] } },
      { type: 'response.output_text.delta', output_index: 0, delta: 'cr-only' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'cr-only' }] } },
      { type: 'response.completed', response: { id: 'r', status: 'completed', output: [] } },
    ]
    globalThis.fetch = async () => new Response(crOnlyEvents.map((event) => `data: ${JSON.stringify(event)}\r\r`).join(''), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
    const crChunks = []
    for await (const chunk of streamResponses(ctx, { ...options, sessionId: 'sess-sse-cr' }, { baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) crChunks.push(chunk)
    assert.ok(crChunks.some((chunk) => chunk.type === 'finish' && chunk.reason?.kind === 'stop'))
    assert.ok(crChunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'cr-only'))
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('non-200 error body timeout reports TIMEOUT and empty Retry-After is ignored', async () => {
  const previousKey = process.env.WBCN_API_KEY
  process.env.WBCN_API_KEY = 'test-key'
  const ctx = { get() { return undefined } }
  const options = { model: 'm', sessionId: 'sess-err-timeout', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }
  try {
    const stalled = []
    for await (const chunk of streamResponses(ctx, options, {
      baseURL: 'http://mock.invalid/v1',
      apiKeyEnv: 'WBCN_API_KEY',
      streamIdleTimeoutMs: 80,
      __fetch: async (_url, init) => {
        const body = new ReadableStream({
          start(controller) {
            init.signal?.addEventListener('abort', () => {
              controller.error(Object.assign(new Error('aborted'), { name: 'AbortError' }))
            }, { once: true })
          },
        })
        return new Response(body, { status: 500, headers: { 'content-type': 'text/plain' } })
      },
    })) stalled.push(chunk)
    const timeout = stalled.find((chunk) => chunk.type === 'finish')
    assert.equal(timeout.reason.kind, 'error')
    assert.equal(timeout.reason.failure.code, 'TIMEOUT')
    assert.match(timeout.reason.failure.message, /timed out/i)

    for (const headers of [
      { 'retry-after': '', date: 'Wed, 01 Jan 2025 00:00:00 GMT' },
      { 'retry-after-ms': '', date: 'Wed, 01 Jan 2025 00:00:00 GMT' },
    ]) {
      const chunks = []
      for await (const chunk of streamResponses(ctx, { ...options, sessionId: `sess-empty-retry-${Object.keys(headers)[0]}` }, {
        baseURL: 'http://mock.invalid/v1',
        apiKeyEnv: 'WBCN_API_KEY',
        __fetch: async () => new Response('rate limited', { status: 429, headers }),
      })) chunks.push(chunk)
      const finish = chunks.find((chunk) => chunk.type === 'finish')
      assert.match(finish.reason.failure.message, /Try again later/)
      assert.doesNotMatch(finish.reason.failure.message, /Try again at/)
      assert.equal(finish.reason.failure.providerRetryAfterMs, undefined)
    }
  } finally {
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('aborted, idle-timeout, early-close and [DONE] streams produce the right terminal chunks', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  const ctx = { get() { return undefined } }
  const options = { model: 'm', sessionId: 'sess-stream', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }
  const collect = async (config = {}) => {
    const chunks = []
    for await (const chunk of streamResponses(ctx, options, {
      baseURL: 'http://mock.invalid/v1',
      apiKeyEnv: 'WBCN_API_KEY',
      ...config,
    })) chunks.push(chunk)
    return chunks
  }
  try {
    // pre-aborted signal
    const aborted = []
    for await (const chunk of streamResponses(ctx, { ...options, signal: AbortSignal.abort() }, { baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) aborted.push(chunk)
    assert.equal(aborted.at(-1).reason.failure.code, 'ABORTED')

    // idle timeout on an open stream with one delta
    let idleCancelled = false
    globalThis.fetch = async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_item.added","output_index":0,"item":{"type":"message","role":"assistant","content":[]}}\n\n'))
        controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","output_index":0,"delta":"hi"}\n\n'))
      },
      cancel() { idleCancelled = true },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    const timedOut = await collect({ streamIdleTimeoutMs: 40 })
    const timeoutFinish = timedOut.find((chunk) => chunk.type === 'finish')
    assert.equal(timeoutFinish.reason.kind, 'error')
    assert.equal(timeoutFinish.reason.failure.code, 'TIMEOUT')
    assert.equal(idleCancelled, true)

    // SSE close without a terminal event
    let earlyCancelled = false
    globalThis.fetch = async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_item.added","output_index":0,"item":{"type":"message","role":"assistant","content":[]}}\n\n'))
        controller.close()
      },
      cancel() { earlyCancelled = true },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    const early = await collect()
    assert.equal(early.at(-1).reason.failure.code, 'STREAM_CLOSED')

    // [DONE] after output is a normal stop; multi-line data frames work
    globalThis.fetch = async () => new Response(
      'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"message","role":"assistant","content":[]}}\n\n'
      + 'data: {"type":"response.output_text.delta",\ndata: "output_index":0,"delta":"ok"}\n\n'
      + 'data: {"type":"response.output_item.done","output_index":0,"item":{"type":"message","status":"completed","role":"assistant","content":[{"type":"output_text","text":"ok"}]}}\n\n'
      + 'data: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )
    const done = await collect()
    assert.equal(done.some((chunk) => chunk.type === 'finish' && chunk.reason?.kind === 'stop'), true)
    assert.equal(done.some((chunk) => chunk.type === 'finish' && chunk.reason?.kind === 'error'), false)
    assert.equal(done.some((chunk) => chunk.type === 'block-end' && chunk.block?.text === 'ok'), true)
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('streamResponses parses function_call, custom_tool_call and tool_search_call events', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  globalThis.fetch = async () => sseResponse([
    { type: 'response.output_item.added', output_index: 0, item: { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'exec_command', arguments: '', status: 'in_progress' } },
    { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"cmd":"ls"}' },
    { type: 'response.output_item.done', output_index: 0, item: { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'exec_command', arguments: '{"cmd":"ls"}', status: 'completed' } },
    { type: 'response.output_item.added', output_index: 1, item: { id: 'ctc_1', type: 'custom_tool_call', call_id: 'call_2', name: 'apply_patch', input: '' } },
    { type: 'response.custom_tool_call_input.delta', output_index: 1, delta: '*** Begin Patch\n*** End Patch' },
    { type: 'response.output_item.done', output_index: 1, item: { id: 'ctc_1', type: 'custom_tool_call', call_id: 'call_2', name: 'apply_patch', input: '*** Begin Patch\n*** End Patch', status: 'completed' } },
    { type: 'response.output_item.done', output_index: 2, item: { id: 'tsc_1', type: 'tool_search_call', call_id: 'call_3', name: 'tool_search', arguments: { query: 'goal' }, status: 'completed' } },
    { type: 'response.completed', response: { id: 'r', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ])
  try {
    const chunks = []
    for await (const chunk of streamResponses({ get() { return undefined } }, {
      model: 'm', sessionId: 'sess-tools', messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }],
    }, { baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) chunks.push(chunk)
    const ends = chunks.filter((chunk) => chunk.type === 'block-end').map((chunk) => chunk.block)
    assert.equal(ends.length, 3)
    assert.equal(ends[0].name, 'exec_command')
    assert.deepEqual(JSON.parse(ends[0].arguments), { cmd: 'ls' })
    assert.equal(ends[1].name, 'apply_patch')
    assert.deepEqual(JSON.parse(ends[1].arguments), { input: '*** Begin Patch\n*** End Patch' })
    assert.equal(ends[2].name, 'tool_search')
    assert.deepEqual(JSON.parse(ends[2].arguments), { query: 'goal' })
    assert.equal(chunks.some((chunk) => chunk.type === 'finish' && chunk.reason?.kind === 'tool-calls'), true)
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('response.incomplete maps max_output_tokens to an official error finish', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  globalThis.fetch = async () => sseResponse([
    { type: 'response.created', response: { id: 'r-inc', status: 'in_progress', output: [], usage: null } },
    { type: 'response.output_item.done', output_index: 0, item: { id: 'msg_partial', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'PARTIAL', annotations: [] }] } },
    { type: 'response.incomplete', response: { id: 'r-inc', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } },
  ])
  try {
    const chunks = []
    for await (const chunk of streamResponses({ get() { return undefined } }, {
      model: 'm',
      sessionId: 'sess-incomplete',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }],
    }, { baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) chunks.push(chunk)
    const usage = chunks.find((chunk) => chunk.type === 'usage')
    assert.equal(usage.usage.inputTokens, 10)
    assert.equal(usage.usage.outputTokens, 2)
    assert.equal(usage.usage.totalTokens, 12)
    const finish = chunks.find((chunk) => chunk.type === 'finish')
    assert.equal(finish.reason.kind, 'error')
    assert.equal(finish.reason.failure.message, 'Incomplete response returned, reason: max_output_tokens')
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('response.incomplete content_filter maps to the retryable stream-disconnect error', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  const msg = { id: 'msg_filtered', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'PARTIAL', annotations: [] }] }
  globalThis.fetch = async () => sseResponse([
    { type: 'response.created', response: { id: 'r-filter', status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...msg, status: 'in_progress', content: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'PARTIAL' },
    { type: 'response.output_item.done', output_index: 0, item: msg },
    { type: 'response.incomplete', response: { id: 'r-filter', status: 'incomplete', incomplete_details: { reason: 'content_filter' }, output: [msg], usage: { input_tokens: 6, output_tokens: 1, total_tokens: 7 } } },
  ])
  try {
    const chunks = []
    for await (const chunk of streamResponses({ get() { return undefined } }, {
      model: 'm',
      sessionId: 'sess-content-filter',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }],
    }, { baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) chunks.push(chunk)
    const finish = chunks.find((chunk) => chunk.type === 'finish')
    assert.equal(finish.reason.kind, 'error')
    assert.equal(finish.reason.failure.code, 'TRANSPORT')
    assert.equal(finish.reason.failure.message, 'stream disconnected before completion: Incomplete response returned, reason: content_filter')
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('response.incomplete interrupted is treated as a normal interrupted completion', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  const msg = { id: 'msg_interrupted', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'PARTIAL', annotations: [] }] }
  globalThis.fetch = async () => sseResponse([
    { type: 'response.created', response: { id: 'r-int', status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...msg, status: 'in_progress', content: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'PARTIAL' },
    { type: 'response.output_item.done', output_index: 0, item: msg },
    { type: 'response.incomplete', response: { id: 'r-int', status: 'incomplete', incomplete_details: { reason: 'interrupted' }, output: [msg], usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } } },
  ])
  try {
    const chunks = []
    for await (const chunk of streamResponses({ get() { return undefined } }, {
      model: 'm',
      sessionId: 'sess-interrupted',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }],
    }, { baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) chunks.push(chunk)
    const finishes = chunks.filter((chunk) => chunk.type === 'finish')
    assert.equal(finishes.length, 1)
    assert.equal(finishes[0].reason.kind, 'stop')
    assert.equal(chunks.some((chunk) => chunk.reason?.failure !== undefined), false)
    assert.equal(chunks.some((chunk) => chunk.type === 'block-end' && chunk.block?.text === 'PARTIAL'), true)
    const usage = chunks.find((chunk) => chunk.type === 'usage')
    assert.equal(usage.usage.inputTokens, 5)
    assert.equal(usage.usage.outputTokens, 2)
    assert.equal(usage.usage.totalTokens, 7)
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('response.incomplete interrupted completes without output instead of failing empty', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  globalThis.fetch = async () => sseResponse([
    { type: 'response.incomplete', response: { id: 'r-empty-int', status: 'incomplete', incomplete_details: { reason: 'interrupted' }, output: [] } },
  ])
  try {
    const chunks = []
    for await (const chunk of streamResponses({ get() { return undefined } }, {
      model: 'm',
      sessionId: 'sess-empty-interrupted',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }],
    }, { baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) chunks.push(chunk)
    const finishes = chunks.filter((chunk) => chunk.type === 'finish')
    assert.equal(finishes.length, 1)
    assert.equal(finishes[0].reason.kind, 'stop')
    assert.equal(finishes[0].reason.failure, undefined)
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('response.completed with an incomplete status field still completes normally', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  const msg = { id: 'msg_completed_status', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'OK', annotations: [] }] }
  globalThis.fetch = async () => sseResponse([
    { type: 'response.created', response: { id: 'r-status', status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...msg, status: 'in_progress', content: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'OK' },
    { type: 'response.output_item.done', output_index: 0, item: msg },
    { type: 'response.completed', response: { id: 'r-status', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [msg], usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 } } },
  ])
  try {
    const chunks = []
    for await (const chunk of streamResponses({ get() { return undefined } }, {
      model: 'm',
      sessionId: 'sess-completed-status',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }],
    }, { baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) chunks.push(chunk)
    const finish = chunks.find((chunk) => chunk.type === 'finish')
    assert.equal(finish.reason.kind, 'stop')
    assert.equal(finish.reason.failure, undefined)
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('response.failed maps upstream error codes to failure categories', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  try {
    globalThis.fetch = async () => sseResponse([
      { type: 'response.failed', response: { error: { code: 'rate_limit_exceeded', message: 'slow down' } } },
    ])
    const chunks = []
    for await (const chunk of streamResponses({ get() { return undefined } }, {
      model: 'm', sessionId: 'sess-fail', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }, { baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) chunks.push(chunk)
    assert.equal(chunks.at(-1).reason.failure.code, 'RATE_LIMIT')
    assert.equal(chunks.at(-1).reason.failure.message, 'stream disconnected before completion: slow down')
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('capture files use private permissions and rotate past the size limit', async () => {
  const { mkdtemp, stat, open, rm, readdir } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'codex-cap-'))
  const captureFile = join(dir, 'nested', 'capture.jsonl')
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  globalThis.fetch = async () => sseResponse([
    { type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', content: [] } },
    { type: 'response.output_text.delta', output_index: 0, delta: 'ok' },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] } },
    { type: 'response.completed', response: { id: 'r', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ])
  try {
    const { mkdir, chmod } = await import('node:fs/promises')
    for await (const _ of streamResponses({ get() { return undefined } }, {
      model: 'm', sessionId: 'sess-cap', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }, { captureFile, baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) { /* drain */ }
    assert.equal((await stat(join(dir, 'nested'))).mode & 0o777, 0o700)
    assert.equal((await stat(captureFile)).mode & 0o777, 0o600)
    // Existing capture files with looser permissions are tightened on append.
    await chmod(captureFile, 0o644)
    for await (const _ of streamResponses({ get() { return undefined } }, {
      model: 'm', sessionId: 'sess-cap', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }, { captureFile, baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) { /* drain */ }
    assert.equal((await stat(captureFile)).mode & 0o777, 0o600)
    const seed = await open(captureFile, 'w')
    await seed.truncate(64 * 1024 * 1024)
    await seed.close()
    await chmod(join(dir, 'nested'), 0o755)
    await chmod(captureFile, 0o644)
    for await (const _ of streamResponses({ get() { return undefined } }, {
      model: 'm', sessionId: 'sess-cap', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }, { captureFile, baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) { /* drain */ }
    assert.equal((await stat(join(dir, 'nested'))).mode & 0o777, 0o755)
    assert.equal((await stat(captureFile)).mode & 0o777, 0o600)
    assert.equal((await stat(`${captureFile}.1`)).mode & 0o777, 0o600)
    assert.equal((await stat(`${captureFile}.1`)).size, 64 * 1024 * 1024)
    const entries = await readdir(join(dir, 'nested'))
    assert.deepEqual(entries.sort(), ['capture.jsonl', 'capture.jsonl.1'])
    assert.ok((await stat(captureFile)).size > 0)
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
    await rm(dir, { recursive: true, force: true })
  }
})

test('session state map is bounded and evicts the oldest entry', () => {
  const state = { sessions: new Map() }
  for (let index = 0; index < 500; index++) {
    state.sessions.set(`sess-${index}`, {
      windowNumber: 0, turnId: `t-${index}`, rootTurnId: `t-${index}`, contextWindowId: `c-${index}`, lastUserKey: undefined,
    })
  }
  const body = buildResponsesRequest({
    model: 'm', sessionId: 'sess-new',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  }, { __state: state })
  assert.equal(state.sessions.size, 500)
  assert.equal(state.sessions.has('sess-0'), false)
  assert.equal(state.sessions.has('sess-new'), true)
  assert.ok(body.client_metadata['x-codex-turn-metadata'])
})

test('agent/disposed removes the session state so a new turn id is allocated', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  const listeners = new Map()
  const captured = []
  globalThis.fetch = async (_url, init) => {
    captured.push(JSON.parse(init.body))
    return sseResponse([
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', content: [] } },
      { type: 'response.output_text.delta', output_index: 0, delta: 'ok' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] } },
      { type: 'response.completed', response: { id: 'r', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ])
  }
  try {
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      get() { return undefined },
      llm: { async listModels() { return [] }, async resolveModelInfo() { return { provider: 'wbcn', id: 'm' } } },
    }
    const adapter = createCodexResponsesAdapter(ctx, {
      provider: 'codex-replica',
      upstreamProvider: 'wbcn',
      baseURL: 'http://mock.invalid/v1',
      apiKeyEnv: 'WBCN_API_KEY',
    })
    const agent = { id: 'a1', session: { id: 'sess-dispose' } }
    await listeners.get('agent/created')({ agent, source: 'startup' })
    const options = {
      model: 'm', sessionId: 'sess-dispose',
      messages: [{ role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hi' }] }],
    }
    for await (const _ of adapter.stream(options)) { /* drain */ }
    const before = JSON.parse(captured.at(-1).client_metadata['x-codex-turn-metadata'])
    await listeners.get('agent/disposed')({ agent })
    for await (const _ of adapter.stream(options)) { /* drain */ }
    const after = JSON.parse(captured.at(-1).client_metadata['x-codex-turn-metadata'])
    assert.notEqual(after.turn_id, before.turn_id)
    assert.equal(after.history_initialization, 'new')
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('view_image results and user images serialize as Codex input_image items', () => {
  const ref = { attachmentId: 'sha256:abc', mediaType: 'image/png', bytes: 3, width: 1, height: 1, name: 'a.png' }
  const resolveImage = (attachment) => attachment?.attachmentId === ref.attachmentId
    ? 'data:image/png;base64,AQID'
    : undefined
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'see' }, { type: 'image', attachment: ref }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call_v', name: 'view_image', arguments: '{"path":"a.png"}' }] },
      { role: 'tool', toolCallId: 'call_v', name: 'view_image', content: [{ type: 'image', attachment: ref }] },
    ],
    tools: [],
  }, {}, resolveImage)
  const user = body.input[0]
  assert.deepEqual(user.content, [
    { type: 'input_text', text: 'see' },
    { type: 'input_text', text: '<image name=[Image #1] path="a.png">' },
    { type: 'input_image', image_url: 'data:image/png;base64,AQID', detail: 'original' },
    { type: 'input_text', text: '</image>' },
  ])
  const output = body.input[2].output
  assert.deepEqual(output, [
    { type: 'input_image', image_url: 'data:image/png;base64,AQID', detail: 'original' },
  ])
})

test('adapter resolveModel pins the route reasoning default to medium for compaction', async () => {
  const ctx = {
    llm: {
      async listModels() { return [] },
      async resolveModelInfo(_route, model) {
        return {
          provider: 'wbcn',
          id: model,
          name: model,
          reasoning: {
            efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'max', name: 'Max' }],
            defaultEffort: 'max',
          },
        }
      },
    },
  }
  const adapter = createCodexResponsesAdapter(ctx, { provider: 'codex-replica', upstreamProvider: 'wbcn' })
  const info = await adapter.resolveModel('codex-replica', 'gpt-5.5')
  assert.equal(info.provider, 'codex-replica')
  assert.equal(info.reasoning.defaultEffort, 'medium')
})

test('command_sessions world-state fragment follows Codex running/none transitions', async () => {
  const { ExecSessionManager } = await import('../src/exec-sessions.js')
  const manager = new ExecSessionManager()
  try {
  manager.sessions.set(4242, { id: 4242, sessionId: 'sess-cmd', exited: false, inUse: false })
  const state = { sessions: new Map() }
  const base = {
    model: 'm', sessionId: 'sess-cmd',
    messages: [{ role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hi' }] }],
    tools: [],
  }
  const first = buildResponsesRequest(base, { __state: state })
  assert.equal(first.input.at(-1).role, 'developer')
  assert.equal(first.input.at(-1).content[0].text, '<command_sessions>running 4242</command_sessions>')
  const unchanged = buildResponsesRequest(base, { __state: state })
  const unchangedFragments = unchanged.input.filter((item) => item.content?.[0]?.text?.startsWith('<command_sessions>'))
  assert.deepEqual(unchangedFragments.map((item) => item.content[0].text), ['<command_sessions>running 4242</command_sessions>'])
  manager.sessions.get(4242).exited = true
  const exited = buildResponsesRequest(base, { __state: state })
  const exitedFragments = exited.input.filter((item) => item.content?.[0]?.text?.startsWith('<command_sessions>'))
  assert.deepEqual(exitedFragments.map((item) => item.content[0].text), [
    '<command_sessions>running 4242</command_sessions>',
    '<command_sessions>exited; poll to collect 4242</command_sessions>',
  ])
  manager.sessions.delete(4242)
  const none = buildResponsesRequest(base, { __state: state })
  const noneFragments = none.input.filter((item) => item.content?.[0]?.text?.startsWith('<command_sessions>'))
  assert.equal(noneFragments.at(-1).content[0].text, '<command_sessions>none</command_sessions>')
  assert.equal(noneFragments.length, 3)
  } finally {
    manager.sessions.clear()
    manager.dispose()
  }
})

test('command_sessions world-state renders the omitted session count', async () => {
  const { ExecSessionManager } = await import('../src/exec-sessions.js')
  const manager = new ExecSessionManager()
  manager.sessions.set(9000, { id: 9000, sessionId: 'sess-omit', exited: false, inUse: false })
  const state = { sessions: new Map() }
  try {
    for (let index = 1; index <= 19; index++) {
      manager.sessions.set(9000 + index, { id: 9000 + index, sessionId: 'sess-omit', exited: false, inUse: false })
    }
    const body = buildResponsesRequest({
      model: 'm', sessionId: 'sess-omit',
      messages: [{ role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hi' }] }],
      tools: [],
    }, { __state: state })
    assert.match(body.input.at(-1).content[0].text, /\| 4 omitted<\/command_sessions>/)
  } finally {
    manager.sessions.clear()
    manager.dispose()
  }
})

test('goal tools carry the goals namespace and goal continuation reframes as codex_internal_context', () => {
  const body = buildResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_g', name: 'create_goal', arguments: '{"objective":"Goal X"}' }],
      },
      {
        role: 'tool',
        source: { kind: 'tool', callId: 'call_g' },
        toolCallId: 'call_g',
        content: [{ type: 'text', text: '{"goal":{"objective":"Goal X"}}' }],
      },
    ],
    tools: [{ name: 'create_goal', description: 'd', parameters: { type: 'object', properties: {} } }],
  }, {})
  const call = body.input.find((item) => item.type === 'function_call')
  assert.equal(call.namespace, 'goals')
  const optIn = buildResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] },
      { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'tool-call', id: 'call_g', name: 'create_goal', arguments: '{"objective":"Goal X"}' }] },
      { role: 'tool', source: { kind: 'tool', callId: 'call_g' }, toolCallId: 'call_g', content: [{ type: 'text', text: '{"goal":{"objective":"Goal X"}}' }] },
    ],
    tools: [],
  }, { goalObjectiveContext: true })
  const objective = optIn.input.find((item) => item.type === 'function_call_output' && item.name === 'goal_objective')
  assert.equal(objective.namespace, 'agent')
  assert.equal(objective.output, 'Goal X')
})

test('tool_search history maps to tool_search_call/tool_search_output with namespaced tools', () => {
  const toolSearch = {
    name: 'tool_search',
    description: 'search',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  }
  const createGoal = {
    name: 'create_goal',
    description: 'create',
    parameters: { type: 'object', properties: { objective: { type: 'string' } }, required: ['objective'] },
  }
  const spawn = {
    name: 'spawn_agent',
    description: 'spawn',
    parameters: { type: 'object', properties: { message: { type: 'string' } } },
  }
  const body = buildResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'find goals' }] },
      { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'tool-call', id: 'call_ts', name: 'tool_search', arguments: '{"query":"goal"}' }] },
      { role: 'tool', source: { kind: 'tool', callId: 'call_ts' }, toolCallId: 'call_ts', content: [{ type: 'text', text: 'Available deferred tools: create_goal, spawn_agent' }] },
    ],
    tools: [toolSearch, createGoal, spawn],
  }, { toolSearchOutput: true, deferTools: true })
  // WorkBuddy rejects tool_search_call history items but accepts a
  // function_call paired with tool_search_output.
  const call = body.input.find((item) => item.type === 'function_call' && item.name === 'tool_search')
  assert.equal(call.call_id, 'call_ts')
  assert.deepEqual(JSON.parse(call.arguments), { query: 'goal' })
  const output = body.input.find((item) => item.type === 'tool_search_output')
  assert.equal(output.call_id, 'call_ts')
  assert.equal(output.execution, 'client')
  assert.equal(output.tools.length, 2)
  const goals = output.tools.find((entry) => entry.name === 'goals')
  assert.equal(goals.tools[0].name, 'create_goal')
  assert.equal(goals.tools[0].defer_loading, true)
  const multi = output.tools.find((entry) => entry.name === 'multi_agent_v1')
  assert.equal(multi.tools[0].name, 'spawn_agent')
})

test('tool_search error output does not expose tool_search itself', () => {
  const toolSearch = {
    name: 'tool_search',
    description: 'search',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  }
  const body = buildResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'search empty' }] },
      { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'tool-call', id: 'call_ts', name: 'tool_search', arguments: '{"query":""}' }] },
      { role: 'tool', source: { kind: 'tool', callId: 'call_ts' }, toolCallId: 'call_ts', content: [{ type: 'text', text: 'Error: tool_search requires a non-empty query' }] },
    ],
    tools: [toolSearch],
  }, { toolSearchOutput: true, deferTools: true })
  const output = body.input.find((item) => item.type === 'tool_search_output')
  assert.equal(output.call_id, 'call_ts')
  assert.equal(output.execution, 'client')
  assert.deepEqual(output.tools, [])
})

test('web_search_call and image_generation_call replay as native response items', () => {
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'search and draw' }] },
      {
        role: 'assistant',
        source: {
          kind: 'model',
          replayState: {
            response: {
              webSearchItems: [{ id: 'ws_1', text: 'Web search: codex parity', item: { id: 'ws_1', type: 'web_search_call', status: 'completed', action: { type: 'search', query: 'codex parity' } } }],
              imageGenerationItems: [{ id: 'ig_1', type: 'image_generation_call', status: 'completed', revised_prompt: 'a tiny dot', result: 'AAAA' }],
              messageItems: [{ id: 'msg_1', text: 'DONE' }],
            },
          },
        },
        content: [
          { type: 'text', text: 'Web search: codex parity' },
          { type: 'text', text: 'DONE' },
        ],
      },
    ],
  }, {})
  const web = body.input.find((item) => item.type === 'web_search_call')
  assert.deepEqual(Object.keys(web), ['type', 'id', 'status', 'action'])
  assert.equal(web.id, 'ws_1')
  assert.deepEqual(web.action, { type: 'search', query: 'codex parity' })
  assert.equal(body.input.some((item) => item.type === 'message' && item.content?.[0]?.text === 'Web search: codex parity'), false)
  const image = body.input.find((item) => item.type === 'image_generation_call')
  assert.deepEqual(Object.keys(image), ['type', 'id', 'status', 'revised_prompt', 'result'])
  assert.equal(image.result, 'AAAA')
  const message = body.input.find((item) => item.type === 'message' && item.role === 'assistant')
  assert.equal(message.content[0].text, 'DONE')
})

test('image_generation_call replay preserves response output order with assistant messages', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  const imageItem = { id: 'ig_order', type: 'image_generation_call', status: 'completed', revised_prompt: 'a dot', result: 'QUJDRA==' }
  const messageItem = { id: 'msg_order', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'BEFORE', annotations: [] }] }
  try {
    for (const [order, expected] of [
      [[messageItem, imageItem], ['message', 'image_generation_call']],
      [[imageItem, messageItem], ['image_generation_call', 'message']],
    ]) {
      globalThis.fetch = async () => sseResponse([
        { type: 'response.completed', response: { id: 'r', status: 'completed', output: order, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
      ])
      const chunks = []
      for await (const chunk of streamResponses({ get() { return undefined } }, {
        model: 'm',
        sessionId: `sess-image-order-${expected.join('-')}`,
        messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }],
      }, { baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) chunks.push(chunk)
      const finish = chunks.find((chunk) => chunk.type === 'finish')
      assert.equal(finish.reason.kind, 'stop')
      const assistant = {
        role: 'assistant',
        source: { kind: 'model', replayState: finish.replayState },
        content: chunks.filter((chunk) => chunk.type === 'block-end' && chunk.block?.type === 'text')
          .map((chunk) => ({ type: 'text', text: chunk.block.text })),
      }
      const body = buildResponsesRequest({
        model: 'm',
        messages: [
          { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] },
          assistant,
        ],
      }, {})
      const replayed = body.input.filter((item) => item.type === 'image_generation_call' || (item.type === 'message' && item.role === 'assistant'))
      assert.deepEqual(replayed.map((item) => item.type), expected)
    }
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('pure image_generation_call responses complete and replay without a text message', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  const imageItem = { id: 'ig_only', type: 'image_generation_call', status: 'completed', revised_prompt: 'a dot', result: 'QUJDRA==' }
  globalThis.fetch = async () => sseResponse([
    { type: 'response.completed', response: { id: 'r', status: 'completed', output: [imageItem], usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } } },
  ])
  try {
    const chunks = []
    for await (const chunk of streamResponses({ get() { return undefined } }, {
      model: 'm',
      sessionId: 'sess-image-only',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'draw' }] }],
    }, { baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) chunks.push(chunk)
    assert.equal(chunks.some((chunk) => chunk.type === 'finish' && chunk.reason?.kind === 'error'), false)
    const finish = chunks.find((chunk) => chunk.type === 'finish')
    assert.equal(finish.reason.kind, 'stop')
    assert.deepEqual(finish.replayState.response.imageGenerationItems, [imageItem])
    const body = buildResponsesRequest({
      model: 'm',
      messages: [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'draw' }] },
        { role: 'assistant', source: { kind: 'model', replayState: finish.replayState }, content: [] },
      ],
    }, {})
    const replayed = body.input.filter((item) => item.type === 'image_generation_call')
    assert.deepEqual(replayed, [{ type: 'image_generation_call', id: 'ig_only', status: 'completed', revised_prompt: 'a dot', result: 'QUJDRA==' }])
    assert.equal(body.input.some((item) => item.type === 'message' && item.role === 'assistant'), false)
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('image_generation_call replay keeps only items with a string result in output order', () => {
  const body = buildResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'draw' }] },
      {
        role: 'assistant',
        source: {
          kind: 'model',
          replayState: {
            response: {
              imageGenerationItems: [
                { id: 'ig_no_result', type: 'image_generation_call', status: 'completed', revised_prompt: 'dropped' },
                { id: 'ig_failed_result', type: 'image_generation_call', status: 'failed', revised_prompt: 'kept', result: 'QUJDRA==' },
                { id: 'ig_empty_result', type: 'image_generation_call', status: 'completed', revised_prompt: 'also kept', result: '' },
              ],
              outputOrder: [
                { type: 'image_generation_call', id: 'ig_no_result' },
                { type: 'image_generation_call', id: 'ig_failed_result' },
                { type: 'image_generation_call', id: 'ig_empty_result' },
              ],
              messageItems: [{ id: 'msg_after', text: 'DONE' }],
            },
          },
        },
        content: [{ type: 'text', text: 'DONE' }],
      },
    ],
  }, {})
  const replayed = body.input.filter((item) => item.type === 'image_generation_call' || (item.type === 'message' && item.role === 'assistant'))
  assert.deepEqual(replayed.map((item) => [item.type, item.id]), [
    ['image_generation_call', 'ig_failed_result'],
    ['image_generation_call', 'ig_empty_result'],
    ['message', 'msg_after'],
  ])
  assert.equal(replayed[0].status, 'failed')
  assert.equal(replayed[1].result, '')
})

test('content-filter guidance context lifts to a developer item with its preserved id', () => {
  const guidance = '<content_filter_guidance>\nblocked by filter\n</content_filter_guidance>'
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'prompt' }] },
      { role: 'user', id: 'msg_guidance_1', source: { kind: 'codex-content-filter' }, content: [{ type: 'text', text: guidance }] },
    ],
  }, {})
  const lifted = body.input.find((item) => item.role === 'developer' && item.content?.[0]?.text === guidance)
  assert.deepEqual(lifted, {
    type: 'message',
    id: 'msg_guidance_1',
    role: 'developer',
    content: [{ type: 'input_text', text: guidance }],
  })
  assert.equal(body.input.some((item) => item.role === 'user' && item.content?.[0]?.text === guidance), false)
})

test('subagent sessions carry Codex collab_spawn metadata, child tool set and V1 notification', () => {
  const parentId = 'parent-1'
  const state = {
    sessions: new Map([[parentId, {
      windowNumber: 0,
      turnId: 'parent-turn',
      rootTurnId: 'parent-turn',
      contextWindowId: 'ctx-0',
      lastUserKey: 'u1:hello',
    }]]),
  }
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    sessionId: 'child-1',
    system: 'base\n\npermissions',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Reply CHILD-OK' }] },
    ],
    tools: [
      { name: 'exec_command', description: 'd', parameters: { type: 'object', properties: {} } },
      { name: 'list_agent_models', description: 'd', parameters: { type: 'object', properties: {} } },
      { name: 'spawn_agent', description: 'd', parameters: { type: 'object', properties: {} } },
      { name: 'wait_agent', description: 'd', parameters: { type: 'object', properties: {} } },
    ],
  }, {
    toolsContext: true,
    __state: state,
    __sessionHeader: { id: 'child-1', parentSession: parentId, origin: 'subagent', delegationDepth: 1 },
  })
  assert.equal(body.prompt_cache_key, parentId)
  assert.deepEqual(body.tools.map((tool) => tool.name), ['exec_command'])
  const developer = body.input.find((item) => item.role === 'developer' && item.content.some((part) => part.text.startsWith('<tools>')))
  assert.equal(developer.content.find((part) => part.text.startsWith('<tools>')).text, '<tools>\nDeferred tool namespaces:\n- goals: Tools in the goals namespace.\n- message_user: Ask the user questions.\n</tools>')
  const metadata = JSON.parse(body.client_metadata['x-codex-turn-metadata'])
  assert.equal(metadata.thread_source, 'subagent')
  assert.equal(metadata.subagent_kind, 'thread_spawn')
  assert.equal(metadata.parent_thread_id, parentId)
  assert.equal(metadata.parent_turn_id, 'parent-turn')
  assert.equal(metadata.root_turn_id, 'parent-turn')
  assert.equal(metadata.session_id, parentId)
  assert.equal(metadata.thread_id, 'child-1')
  assert.equal(body.client_metadata['x-codex-parent-thread-id'], parentId)
  assert.equal(body.client_metadata['x-openai-subagent'], 'collab_spawn')
  assert.equal(body.client_metadata.parent_turn_id, 'parent-turn')
})

test('offloaded image blocks become the DSH omitted-image placeholder instead of image bytes', () => {
  const body = buildResponsesRequest({
    model: 'm',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'see this' },
        { type: 'image', offloaded: true, attachment: { attachmentId: 'sha256:abcdef0123456789', name: 'pic.png', mediaType: 'image/png' } },
      ],
    }],
  }, {})
  const texts = body.input.at(-1).content.map((part) => part.text)
  assert.ok(texts.some((text) => text.includes('image omitted to fit request image limits')))
  assert.ok(texts.some((text) => text.includes('"pic.png" (sha256:abcdef0123456789)')))
  assert.equal(body.input.at(-1).content.some((part) => part.type === 'input_image'), false)
})

test('command_sessions fragments replay after the tool output that triggered each transition', async () => {
  const { ExecSessionManager } = await import('../src/exec-sessions.js')
  const manager = new ExecSessionManager()
  try {
    const state = { sessions: new Map() }
    const user = { role: 'user', source: { kind: 'user' }, id: 'u-cs', content: [{ type: 'text', text: 'run' }] }
    const tool = (callId, text) => ({ role: 'tool', toolCallId: callId, content: [{ type: 'text', text }] })
    const base = { model: 'm', sessionId: 'sess-cs-order', messages: [user], tools: [] }
    buildResponsesRequest(base, { __state: state })
    manager.sessions.set(4242, { id: 4242, sessionId: 'sess-cs-order', exited: false, inUse: false })
    const running = buildResponsesRequest({ ...base, messages: [user, tool('call-exec-1', 'started')] }, { __state: state })
    assert.equal(running.input.at(-1).content[0].text, '<command_sessions>running 4242</command_sessions>')
    assert.equal(running.input.at(-2).call_id, 'call-exec-1')
    manager.sessions.get(4242).exited = true
    const exited = buildResponsesRequest({ ...base, messages: [user, tool('call-exec-1', 'started'), tool('call-write-1', 'exited')] }, { __state: state })
    const texts = exited.input.map((item) => item.type === 'function_call_output'
      ? `output:${item.call_id}`
      : (item.content?.[0]?.text?.startsWith('<command_sessions>') ? item.content[0].text : item.role))
    assert.deepEqual(texts, [
      'user',
      'output:call-exec-1',
      '<command_sessions>running 4242</command_sessions>',
      'output:call-write-1',
      '<command_sessions>exited; poll to collect 4242</command_sessions>',
    ])
  } finally {
    manager.sessions.clear()
    manager.dispose()
  }
})

test('resolveWorkspaceCwd prefers committed workingDirectory host/get over header cwd', async () => {
  const { resolveWorkspaceCwd } = await import('../src/responses-transport.js')
  const session = { header: { cwd: '/header' } }
  const hostCtx = { get(name) { return name === 'workingDirectory' ? { host: () => ({ cwd: '/host-moved' }), get: () => '/session-moved' } : undefined } }
  assert.equal(resolveWorkspaceCwd(hostCtx, session, undefined), '/host-moved')
  const getCtx = { get(name) { return name === 'workingDirectory' ? { host: () => undefined, get: () => '/session-moved' } : undefined } }
  assert.equal(resolveWorkspaceCwd(getCtx, session, undefined), '/session-moved')
  assert.equal(resolveWorkspaceCwd({ get() { return undefined } }, session, undefined), '/header')
  assert.equal(resolveWorkspaceCwd(hostCtx, session, '/config-cwd'), '/config-cwd')
})

test('reasoning output is carried in replayState and replayed before its assistant history', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  const reasoningItem = {
    id: 'rs_1',
    type: 'reasoning',
    summary: [{ type: 'summary_text', text: 'thinking' }],
    encrypted_content: 'ENCRYPTED-REASONING',
  }
  globalThis.fetch = async () => sseResponse([
    { type: 'response.output_item.added', output_index: 0, item: { id: 'rs_1', type: 'reasoning', summary: [] } },
    { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'thinking' },
    { type: 'response.output_item.done', output_index: 0, item: reasoningItem },
    { type: 'response.output_item.added', output_index: 1, item: { id: 'msg_1', type: 'message', role: 'assistant', content: [] } },
    { type: 'response.output_text.delta', output_index: 1, delta: 'answer' },
    { type: 'response.output_item.done', output_index: 1, item: { id: 'msg_1', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'answer', annotations: [] }] } },
    { type: 'response.completed', response: { id: 'r', status: 'completed', output: [] } },
  ])
  try {
    const chunks = []
    for await (const chunk of streamResponses({ get() { return undefined } }, {
      model: 'm',
      sessionId: 'sess-reasoning',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] }],
    }, { baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) chunks.push(chunk)
    const finish = chunks.find((chunk) => chunk.type === 'finish')
    assert.ok(finish)
    assert.deepEqual(finish.replayState, { response: {
      reasoningItems: [reasoningItem],
      messageItems: [{ id: 'msg_1', text: 'answer' }],
    } })
    const body = buildResponsesRequest({
      model: 'm',
      messages: [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] },
        {
          role: 'assistant',
          source: { kind: 'model', provider: 'codex-replica', model: 'm', replayState: finish.replayState },
          content: [{ type: 'text', text: 'answer' }],
        },
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'second' }] },
      ],
    }, {})
    assert.deepEqual(body.input.map((item) => item.type), ['message', 'reasoning', 'message', 'message'])
    assert.deepEqual(body.input[1], { ...reasoningItem, content: null })
    assert.equal(body.input[2].role, 'assistant')
    assert.equal(body.input[2].id, 'msg_1')
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('response.completed output provides reasoning replayState when no output_item.done was sent', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  const reasoningItem = { id: 'rs_2', type: 'reasoning', summary: [], encrypted_content: 'ENC-2' }
  globalThis.fetch = async () => sseResponse([
    { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_2', type: 'message', role: 'assistant', content: [] } },
    { type: 'response.output_text.delta', output_index: 0, delta: 'ok' },
    { type: 'response.output_item.done', output_index: 0, item: { id: 'msg_2', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'ok', annotations: [] }] } },
    { type: 'response.completed', response: { id: 'r', status: 'completed', output: [reasoningItem, { id: 'msg_2', type: 'message', role: 'assistant', content: [] }] } },
  ])
  try {
    const chunks = []
    for await (const chunk of streamResponses({ get() { return undefined } }, {
      model: 'm',
      sessionId: 'sess-reasoning-2',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }],
    }, { baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) chunks.push(chunk)
    const finish = chunks.find((chunk) => chunk.type === 'finish')
    assert.deepEqual(finish.replayState, { response: {
      reasoningItems: [reasoningItem],
      messageItems: [{ id: 'msg_2', text: 'ok' }],
    } })
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})


test('user image tag uses the attachment display name and falls back to the host path', () => {
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    messages: [{
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', name: 'pic.png' } }],
    }],
  }, {}, (attachment) => `data:${attachment.mediaType};base64,AA==`, (attachment) => `/host/attachments/${attachment.attachmentId}`)
  const content = body.input[0].content
  assert.equal(content[0].text, '<image name=[Image #1] path="pic.png">')
  assert.equal(content[1].image_url, 'data:image/png;base64,AA==')
  const unnamed = buildResponsesRequest({
    model: 'gpt-5.5',
    messages: [{
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png' } }],
    }],
  }, {}, (attachment) => `data:${attachment.mediaType};base64,AA==`, (attachment) => `/host/attachments/${attachment.attachmentId}`)
  assert.equal(unnamed.input[0].content[0].text, '<image name=[Image #1] path="/host/attachments/att-1">')
})

test('user image tag prefers the raw client path label over display name and host path', () => {
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    messages: [{
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', name: 'pic.png' } }],
    }],
  }, {}, (attachment) => `data:${attachment.mediaType};base64,AA==`, () => '/host/attachments/att-1', () => '/tmp/raw/../pic.png')
  assert.equal(body.input[0].content[0].text, '<image name=[Image #1] path="/tmp/raw/../pic.png">')
  const fallback = buildResponsesRequest({
    model: 'gpt-5.5',
    messages: [{
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', name: 'pic.png' } }],
    }],
  }, {}, (attachment) => `data:${attachment.mediaType};base64,AA==`, () => '/host/attachments/att-1', () => undefined)
  assert.equal(fallback.input[0].content[0].text, '<image name=[Image #1] path="pic.png">')
})

test('adapter resolves ref path and original bytes per occurrence when attachment ids collide', async () => {
  const { rememberImageOriginal } = await import('../src/image-originals.js')
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  const captured = []
  globalThis.fetch = async (_url, init) => {
    captured.push(JSON.parse(init.body))
    return sseResponse([
      { type: 'response.completed', response: { id: 'r', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ])
  }
  try {
    const attachmentId = `sha256:${'d'.repeat(64)}`
    const first = {
      attachmentId,
      mediaType: 'image/png',
      bytes: 4,
      width: 1,
      height: 1,
      name: 'red.png',
      codexClientPath: '/a/red.png',
      codexImageKey: `sha256:${'1a'.repeat(32)}`,
    }
    const second = {
      ...first,
      codexClientPath: '/b/red.png',
      codexImageKey: `sha256:${'2b'.repeat(32)}`,
    }
    rememberImageOriginal(first, Buffer.from('AAAA'), 'image/png')
    rememberImageOriginal(second, Buffer.from('BBBB'), 'image/png')
    const ctx = {
      on() {},
      get(name) {
        if (name === 'attachments') {
          return {
            async readImage() { throw new Error('sidecar originals should not fall back to DSH storage') },
            imageHostPath(ref) { return `/host/${ref.attachmentId}` },
          }
        }
        return undefined
      },
      llm: { async listModels() { return [] }, async resolveModelInfo() { return { provider: 'wbcn', id: 'm' } } },
    }
    const adapter = createCodexResponsesAdapter(ctx, {
      provider: 'codex-replica',
      upstreamProvider: 'wbcn',
      baseURL: 'http://mock.invalid/v1',
      apiKeyEnv: 'WBCN_API_KEY',
    })
    for await (const _ of adapter.stream({
      model: 'gpt-5.5',
      messages: [
        {
          role: 'user',
          source: { kind: 'user' },
          id: 'u-collide',
          content: [
            { type: 'image', attachment: first },
            { type: 'image', attachment: second },
          ],
        },
      ],
    })) { /* drain */ }
    const content = captured.at(-1).input.find((item) => item.role === 'user' && item.content?.some((part) => part.type === 'input_image')).content
    assert.deepEqual(content, [
      { type: 'input_text', text: '<image name=[Image #1] path="/a/red.png">' },
      { type: 'input_image', image_url: 'data:image/png;base64,QUFBQQ==', detail: 'original' },
      { type: 'input_text', text: '</image>' },
      { type: 'input_text', text: '<image name=[Image #2] path="/b/red.png">' },
      { type: 'input_image', image_url: 'data:image/png;base64,QkJCQg==', detail: 'original' },
      { type: 'input_text', text: '</image>' },
    ])
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('responses-lite omits input_image detail while classic keeps original', () => {
  const options = {
    messages: [{
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', name: 'pic.png' } }],
    }],
    tools: [],
  }
  const resolve = (attachment) => `data:${attachment.mediaType};base64,AA==`
  const rlite = buildResponsesRequest({ ...options, model: 'gpt-6.3-astra' }, {}, resolve)
  const rliteImage = rlite.input.find((item) => item.role === 'user').content.find((part) => part.type === 'input_image')
  assert.deepEqual(rliteImage, { type: 'input_image', image_url: 'data:image/png;base64,AA==' })
  const classic = buildResponsesRequest({ ...options, model: 'gpt-5.5' }, {}, resolve)
  const classicImage = classic.input.find((item) => item.role === 'user').content.find((part) => part.type === 'input_image')
  assert.deepEqual(classicImage, { type: 'input_image', image_url: 'data:image/png;base64,AA==', detail: 'original' })
})

test('models without supports_image_detail_original downgrade original detail to high', () => {
  const options = {
    messages: [
      {
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', name: 'pic.png' } }],
      },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call_v', name: 'view_image', arguments: '{"path":"pic.png"}' }] },
      { role: 'tool', toolCallId: 'call_v', name: 'view_image', content: [{ type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', name: 'pic.png' } }] },
    ],
    tools: [],
  }
  const resolve = (attachment) => `data:${attachment.mediaType};base64,AA==`
  for (const model of ['unknown-model', 'foo/bar/gpt-5.5']) {
    const body = buildResponsesRequest({ ...options, model }, {}, resolve)
    const userImage = body.input.find((item) => item.role === 'user').content.find((part) => part.type === 'input_image')
    assert.deepEqual(userImage, { type: 'input_image', image_url: 'data:image/png;base64,AA==', detail: 'high' })
    const toolOutput = body.input.find((item) => item.type === 'function_call_output').output
    assert.deepEqual(toolOutput, [{ type: 'input_image', image_url: 'data:image/png;base64,AA==', detail: 'high' }])
  }
  for (const model of ['gpt-5.5', 'gpt-5.5-2026', 'custom/gpt-5.5']) {
    const body = buildResponsesRequest({ ...options, model }, {}, resolve)
    const userImage = body.input.find((item) => item.role === 'user').content.find((part) => part.type === 'input_image')
    assert.equal(userImage.detail, 'original')
  }
  const rliteNamespaced = buildResponsesRequest({ ...options, model: 'custom/gpt-6.3-astra' }, {}, resolve)
  const rliteImage = rliteNamespaced.input.find((item) => item.role === 'user').content.find((part) => part.type === 'input_image')
  assert.deepEqual(rliteImage, { type: 'input_image', image_url: 'data:image/png;base64,AA==' })
})

test('unresolved user image attachments keep Codex placeholder shape and numbering', () => {
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    messages: [{
      role: 'user',
      source: { kind: 'user' },
      content: [
        { type: 'image', attachment: { attachmentId: 'sha256:missing', mediaType: 'image/png', name: 'gone.png' } },
        { type: 'image', attachment: { attachmentId: 'sha256:present', mediaType: 'image/png', name: 'red.png' } },
        { type: 'text', text: 'see' },
      ],
    }],
  }, {}, (attachment) => attachment.attachmentId === 'sha256:present' ? 'data:image/png;base64,AA==' : undefined)
  const content = body.input.find((item) => item.role === 'user').content
  assert.deepEqual(content, [
    { type: 'input_text', text: '<image name=[Image #1] path="gone.png">' },
    { type: 'input_text', text: 'image content omitted because it could not be processed' },
    { type: 'input_text', text: '</image>' },
    { type: 'input_text', text: '<image name=[Image #2] path="red.png">' },
    { type: 'input_image', image_url: 'data:image/png;base64,AA==', detail: 'original' },
    { type: 'input_text', text: '</image>' },
    { type: 'input_text', text: 'see' },
  ])
})

test('session-title requests keep their own system/user messages without Codex agent shaping', () => {
  const body = buildResponsesRequest({
    model: 'm',
    purpose: 'session-title',
    system: 'Create a concise title for an AI coding-assistant session from the supplied human messages.',
    messages: [
      { role: 'user', source: { kind: 'dsh-session-title-llm' }, content: [{ type: 'text', text: 'Human asked about mock gateways' }] },
    ],
    tools: [{ name: 'exec_command', description: 'exec', parameters: { type: 'object', properties: {} } }],
  }, {
    skillsInstructions: '<skills_instructions>should not appear</skills_instructions>',
    __permissionText: 'Filesystem sandboxing should not appear',
    toolsContext: true,
  })
  assert.equal(body.tools, undefined)
  assert.equal(body.parallel_tool_calls, undefined)
  assert.equal(body.tool_choice, undefined)
  assert.deepEqual(body.input.map((item) => item.role), ['developer', 'user'])
  assert.match(body.input[0].content[0].text, /^Create a concise title/)
  assert.equal(body.input[1].content[0].text, 'Human asked about mock gateways')
  const serialized = JSON.stringify(body)
  assert.equal(serialized.includes('skills_instructions'), false)
  assert.equal(serialized.includes('permissions instructions'), false)
  assert.equal(serialized.includes('You are Codex'), false)
})

test('adapter does not drop title-generation messages through the Codex source filter', async () => {
  const previousKey = process.env.WBCN_API_KEY
  process.env.WBCN_API_KEY = 'test-key'
  const previousFetch = globalThis.fetch
  const captured = []
  globalThis.fetch = async (_url, init) => {
    captured.push(JSON.parse(init.body))
    return sseResponse([
      { type: 'response.completed', response: { id: 'r', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ])
  }
  try {
    const ctx = {
      on() {},
      get() { return undefined },
      llm: { async listModels() { return [] }, async resolveModelInfo() { return { provider: 'wbcn', id: 'm' } } },
    }
    const adapter = createCodexResponsesAdapter(ctx, {
      provider: 'codex-replica',
      upstreamProvider: 'wbcn',
      baseURL: 'http://mock.invalid/v1',
      apiKeyEnv: 'WBCN_API_KEY',
    })
    for await (const _ of adapter.stream({
      model: 'm',
      purpose: 'session-title',
      system: 'Create a concise title for an AI coding-assistant session from the supplied human messages.',
      messages: [{ role: 'user', source: { kind: 'dsh-session-title-llm' }, content: [{ type: 'text', text: 'Human asked about mock gateways' }] }],
    })) { /* drain */ }
    const body = captured.at(-1)
    assert.equal(body.input.length, 2)
    assert.equal(body.input[1].content[0].text, 'Human asked about mock gateways')
    assert.equal(JSON.stringify(body).includes('permissions instructions'), false)
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('gpt-6 Responses Lite request matches the official golden prompt/tool envelope', async () => {
  const { readFile } = await import('node:fs/promises')
  const golden = JSON.parse((await readFile(new URL('../docs/evidence/codex-golden-gpt63-astra-requests.jsonl', import.meta.url), 'utf8')).split('\n')[0])
  const rliteTools = [
    'exec', 'wait', 'request_user_input_async', 'send_message_to_user_async', 'list_agent_models',
    'sleep', 'followup_task', 'interrupt_agent', 'list_agents', 'send_message', 'spawn_agent', 'wait_agent',
    'get_goal', 'create_goal', 'update_goal', 'request_user_input',
  ].map((name) => ({ name, description: name, parameters: { type: 'object', properties: {} } }))
  const body = buildResponsesRequest({
    model: 'gpt-6.3-astra',
    system: 'BASE PROMPT',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Reply with exactly OK.' }] },
    ],
    tools: rliteTools,
  }, {
    freeformApplyPatch: true,
    toolsContext: true,
    skillsInstructions: false,
    __permissionText: 'Filesystem sandboxing defines which files can be read or written.',
  })
  assert.equal(body.tools, undefined)
  assert.equal(body.parallel_tool_calls, false)
  assert.equal(body.tool_choice, 'auto')
  assert.deepEqual(body.reasoning, { effort: 'low', context: 'all_turns' })
  assert.deepEqual(body.text, { verbosity: 'low' })
  assert.equal(body.input[0].type, 'additional_tools')
  assert.deepEqual(body.input[0].tools, golden.input[0].tools)
  assert.equal(body.input[1].content[0].text, golden.input[1].content[0].text)
  assert.ok(body.input[2].content.some((part) => part.text.startsWith('<permissions instructions>')))
  const toolsContext = body.input[2].content.find((part) => part.text.startsWith('<tools>'))?.text
  assert.equal(
    toolsContext,
    '<tools>\nDeferred tool namespaces:\n- goals: Tools in the goals namespace.\n- message_user: Ask the user questions.\n</tools>',
  )
  assert.equal(body.input[3].content[0].text, golden.input[3].content[0].text)
  assert.equal(body.input[4].content[0].text, golden.input[4].content[0].text)
  assert.equal(body.input.some((item) => item.role === 'developer' && item.content?.[0]?.text === 'BASE PROMPT'), false)
})

test('auxiliary purposes keep their own messages, map limits, and skip Codex shaping and state', () => {
  for (const purpose of ['session-title', 'auto-review', 'timeline-report']) {
    const state = { sessions: new Map() }
    const body = buildResponsesRequest({
      model: 'gpt-6.3-astra',
      purpose,
      system: 'AUX SYSTEM',
      sessionId: 'sess-aux',
      reasoningEffort: 'low',
      maxTokens: 256,
      temperature: 0.2,
      stop: ['DONE'],
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'SYSTEM EXTRA' }] },
        { role: 'user', source: { kind: 'dsh-session-title-llm' }, content: [{ type: 'text', text: 'first' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
        { role: 'user', source: { kind: 'dsh-session-title-llm' }, content: [{ type: 'text', text: 'second' }] },
      ],
      tools: [{ name: 'exec', description: 'exec', parameters: { type: 'object', properties: {} } }],
    }, {
      __state: state,
      skillsInstructions: '<skills_instructions>should not appear</skills_instructions>',
      __permissionText: 'permissions should not appear',
      toolsContext: true,
      commandSessions: true,
    })
    assert.equal(body.model, 'gpt-6.3-astra')
    assert.equal(body.stream, true)
    assert.equal(body.store, false)
    assert.equal(body.max_output_tokens, 256)
    assert.equal(body.temperature, 0.2)
    assert.equal('stop' in body, false)
    assert.equal('tools' in body, false)
    assert.equal('tool_choice' in body, false)
    assert.equal('parallel_tool_calls' in body, false)
    assert.equal('client_metadata' in body, false)
    assert.deepEqual(body.input.map((item) => item.role), ['developer', 'user', 'assistant', 'user'])
    assert.equal(body.input[0].content[0].text, 'AUX SYSTEM\n\nSYSTEM EXTRA')
    assert.equal(body.input[1].content[0].text, 'first')
    assert.equal(body.input[2].content[0].text, 'answer')
    assert.equal(body.input[3].content[0].text, 'second')
    const serialized = JSON.stringify(body)
    assert.equal(serialized.includes('should not appear'), false)
    assert.equal(serialized.includes('multi_agent_role'), false)
    assert.equal(serialized.includes('additional_tools'), false)
    assert.equal(state.sessions.size, 0)
  }
})

test('API-key RLite header respects auxiliary purposes and responsesLite overrides', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init })
    return sseResponse([
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', content: [] } },
      { type: 'response.output_text.delta', output_index: 0, delta: 'ok' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] } },
      { type: 'response.completed', response: { id: 'r', status: 'completed', output: [] } },
    ])
  }
  const ctx = { get() { return undefined } }
  const run = async (options, config = {}) => {
    for await (const _ of streamResponses(ctx, options, {
      baseURL: 'http://mock.invalid/v1',
      apiKeyEnv: 'WBCN_API_KEY',
      ...config,
    })) { /* drain */ }
    return calls.at(-1).init.headers['x-openai-internal-codex-responses-lite']
  }
  const userMessage = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]
  try {
    assert.equal(await run({ model: 'gpt-6.3-astra', sessionId: 's-hdr', messages: userMessage }), 'true')
    assert.equal(await run({ model: 'gpt-6.3-astra', sessionId: 's-hdr', messages: userMessage }, { responsesLite: false }), undefined)
    assert.equal(await run({ model: 'gpt-5.5', sessionId: 's-hdr', messages: userMessage }, { responsesLite: true }), 'true')
    for (const purpose of ['session-title', 'auto-review', 'timeline-report']) {
      assert.equal(await run({
        model: 'gpt-6.3-astra',
        purpose,
        sessionId: 's-hdr',
        messages: [{ role: 'user', source: { kind: 'dsh-timeline-report-llm' }, content: [{ type: 'text', text: 'report' }] }],
      }, { responsesLite: true }), undefined)
      const body = JSON.parse(calls.at(-1).init.body)
      assert.equal(body.input.length, 1)
      assert.equal(body.input[0].role, 'user')
      assert.equal(body.input[0].content[0].text, 'report')
    }
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('API-key requests emit Codex functional headers correlated with body metadata', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init })
    return sseResponse([
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', content: [] } },
      { type: 'response.output_text.delta', output_index: 0, delta: 'ok' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] } },
      { type: 'response.completed', response: { id: 'r', status: 'completed', output: [] } },
    ])
  }
  const ctx = { get() { return undefined } }
  const run = async (options, config = {}) => {
    for await (const _ of streamResponses(ctx, options, {
      baseURL: 'http://mock.invalid/v1',
      apiKeyEnv: 'WBCN_API_KEY',
      ...config,
    })) { /* drain */ }
    const call = calls.at(-1)
    return { call, body: JSON.parse(call.init.body), headers: call.init.headers }
  }
  const userMessage = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }]
  try {
    const classic = await run({ model: 'gpt-5.5', sessionId: 'sess-hdr', messages: userMessage }, {
      baseURL: 'http://127.0.0.1:9/v1',
    })
    const cm = classic.body.client_metadata
    assert.equal(classic.headers.Authorization, 'Bearer test-key')
    assert.equal(classic.headers['Content-Type'], 'application/json')
    assert.equal(classic.headers.Accept, 'text/event-stream')
    assert.equal(classic.headers['Accept-Encoding'], 'zstd,gzip')
    assert.match(classic.headers['User-Agent'], /^codex_exec\/0\.179\.0 \(/)
    assert.equal(classic.headers.originator, cm.originator)
    assert.equal(classic.headers['session-id'], cm.session_id)
    assert.equal(classic.headers['thread-id'], cm.thread_id)
    assert.equal(classic.headers['x-client-request-id'], cm.thread_id)
    assert.equal(classic.headers['x-codex-window-id'], cm['x-codex-window-id'])
    assert.equal(classic.headers['x-codex-turn-metadata'], cm['x-codex-turn-metadata'])
    assert.equal(classic.headers['x-codex-beta-features'], 'remote_compaction_v2')
    assert.equal(classic.headers['x-codex-exclude'], 'tools,usage.attribution')
    assert.equal(classic.headers['x-codex-exclude-stream-fields'], 'delta.sequence_number,reasoning.added.encrypted_content')
    assert.equal(classic.headers['x-openai-internal-codex-responses-lite'], undefined)
    // Localhost mock gateways are not trusted OpenAI destinations.
    assert.equal(classic.headers['x-codex-installation-id'], undefined)

    const rlite = await run({ model: 'gpt-6.3-astra', sessionId: 'sess-rlite', messages: userMessage }, {
      baseURL: 'http://127.0.0.1:9/v1',
    })
    assert.equal(rlite.headers['x-openai-internal-codex-responses-lite'], 'true')

    const trusted = await run({ model: 'gpt-5.5', sessionId: 'sess-trusted', messages: userMessage }, {
      baseURL: 'https://api.openai.com/v1',
    })
    assert.equal(trusted.headers['x-codex-installation-id'], trusted.body.client_metadata['x-codex-installation-id'])

    const aux = await run({
      model: 'gpt-6.3-astra',
      purpose: 'session-title',
      sessionId: 'sess-aux',
      messages: [{ role: 'user', source: { kind: 'dsh-session-title-llm' }, content: [{ type: 'text', text: 'title' }] }],
    }, { responsesLite: true, baseURL: 'http://127.0.0.1:9/v1' })
    assert.equal(aux.headers['x-openai-internal-codex-responses-lite'], undefined)
    assert.equal(aux.headers['x-codex-turn-metadata'], undefined)
    assert.equal(aux.headers['x-codex-window-id'], undefined)
    assert.equal(aux.headers['session-id'], 'sess-aux')

    const review = await run({
      model: 'gpt-5.5',
      sessionId: 'sess-review',
      messages: [
        { role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'change' }] },
        { role: 'user', source: { kind: 'codex-review' }, id: 'r1', content: [{ type: 'text', text: 'review' }] },
      ],
    }, { baseURL: 'http://127.0.0.1:9/v1' })
    const reviewMeta = review.body.client_metadata
    assert.equal(review.headers['session-id'], reviewMeta.session_id)
    assert.equal(review.headers['thread-id'], reviewMeta.thread_id)
    assert.equal(review.headers['x-client-request-id'], reviewMeta.thread_id)
    assert.equal(review.headers['x-codex-parent-thread-id'], reviewMeta['x-codex-parent-thread-id'])
    assert.equal(review.headers['x-openai-subagent'], 'review')
    assert.notEqual(review.headers['session-id'], review.headers['thread-id'])
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('review and subagent tool_search_output only exposes allowed tool definitions', () => {
  const tools = [
    { name: 'tool_search', description: 'search', parameters: { type: 'object', properties: {} } },
    { name: 'create_goal', description: 'create', parameters: { type: 'object', properties: {} } },
    { name: 'spawn_agent', description: 'spawn', parameters: { type: 'object', properties: {} } },
    { name: 'request_user_input', description: 'ask', parameters: { type: 'object', properties: {} } },
    { name: 'list_agents', description: 'list', parameters: { type: 'object', properties: {} } },
    { name: 'exec_command', description: 'exec', parameters: { type: 'object', properties: {} } },
  ]
  const toolSearchHistory = [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'ts1', name: 'tool_search', arguments: '{"query":"agent goal"}' }] },
    { role: 'tool', toolCallId: 'ts1', content: [{ type: 'text', text: 'Available deferred tools: create_goal, spawn_agent, request_user_input, list_agents' }] },
  ]
  const config = { toolSearchOutput: true, namespaces: false }
  const review = buildResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'change code' }] },
      { role: 'user', source: { kind: 'codex-review' }, content: [{ type: 'text', text: 'Review the current code changes' }] },
      ...toolSearchHistory,
    ],
    tools,
  }, config)
  const reviewOutput = review.input.find((item) => item.type === 'tool_search_output')
  assert.deepEqual(reviewOutput.tools, [])

  const subagent = buildResponsesRequest({
    model: 'm',
    sessionId: 'child-1',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'child task' }] },
      ...toolSearchHistory,
    ],
    tools,
  }, {
    ...config,
    __sessionHeader: { id: 'child-1', parentSession: 'parent-1', origin: 'subagent', delegationDepth: 1 },
  })
  const subagentOutput = subagent.input.find((item) => item.type === 'tool_search_output')
  assert.deepEqual(subagentOutput.tools.map((entry) => entry.name), ['goals', 'message_user'])
  assert.deepEqual(subagentOutput.tools[0].tools.map((tool) => tool.name), ['create_goal'])
  assert.deepEqual(subagentOutput.tools[1].tools.map((tool) => tool.name), ['request_user_input'])

  const root = buildResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'root task' }] },
      ...toolSearchHistory,
    ],
    tools,
  }, config)
  const rootOutput = root.input.find((item) => item.type === 'tool_search_output')
  const rootToolNames = rootOutput.tools.flatMap((entry) => entry.tools ? entry.tools.map((tool) => tool.name) : [entry.name])
  assert.equal(rootToolNames.includes('create_goal'), true)
  assert.equal(rootToolNames.includes('spawn_agent'), true)
  assert.equal(rootToolNames.includes('request_user_input'), true)
  assert.equal(rootToolNames.includes('list_agents'), false)
})

test('classic requests inject hosted web_search in Codex order when no local web_search tool exists', () => {
  const defs = (names) => names.map((name) => ({ name, description: name, parameters: { type: 'object', properties: {} } }))
  const config = {
    hostedWebSearch: true,
    freeformApplyPatch: true,
    namespaces: false,
    toolSearch: true,
    deferTools: false,
  }
  const base = {
    model: 'gpt-5.5',
    system: 'BASE',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'search' }] }],
    tools: defs(['tool_search', 'write_stdin', 'exec_command', 'apply_patch', 'view_image', 'list_agent_models']),
  }
  const body = buildResponsesRequest(base, config)
  assert.deepEqual(body.tools.map((tool) => tool.name ?? tool.type), [
    'exec_command', 'write_stdin', 'apply_patch', 'view_image', 'list_agent_models', 'tool_search', 'web_search',
  ])
  assert.deepEqual(body.tools.at(-1), {
    type: 'web_search',
    external_web_access: true,
    search_content_types: ['text', 'image'],
  })

  const bare = buildResponsesRequest({ ...base, tools: undefined }, config)
  assert.deepEqual(bare.tools, [{
    type: 'web_search',
    external_web_access: true,
    search_content_types: ['text', 'image'],
  }])

  const review = buildResponsesRequest({
    ...base,
    tools: defs(['exec_command', 'apply_patch', 'view_image']),
    messages: [{ role: 'user', source: { kind: 'codex-review' }, content: [{ type: 'text', text: 'Review the current code changes' }] }],
  }, config)
  assert.deepEqual(review.tools.map((tool) => tool.name), ['exec_command', 'apply_patch', 'view_image'])
  assert.equal(review.tools.some((tool) => tool.type === 'web_search'), false)

  const subagent = buildResponsesRequest({
    ...base,
    tools: defs(['exec_command', 'spawn_agent']),
  }, {
    ...config,
    __sessionHeader: { id: 'child-1', parentSession: 'parent-1', origin: 'subagent', delegationDepth: 1 },
  })
  assert.equal(subagent.tools.some((tool) => tool.type === 'web_search'), true)
  assert.equal(subagent.tools.some((tool) => tool.name === 'spawn_agent'), false)
})

test('[DONE] terminal finish carries reasoning replayState', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  const reasoningItem = {
    id: 'rs_done',
    type: 'reasoning',
    summary: [{ type: 'summary_text', text: 'thinking' }],
    encrypted_content: 'ENC-DONE',
  }
  globalThis.fetch = async () => new Response(
    'data: {"type":"response.output_item.added","output_index":0,"item":{"id":"rs_done","type":"reasoning","summary":[]}}\n\n'
    + `data: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: reasoningItem })}\n\n`
    + 'data: {"type":"response.output_item.added","output_index":1,"item":{"type":"message","role":"assistant","content":[]}}\n\n'
    + 'data: {"type":"response.output_item.done","output_index":1,"item":{"type":"message","status":"completed","role":"assistant","content":[{"type":"output_text","text":"ok"}]}}\n\n'
    + 'data: [DONE]\n\n',
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )
  try {
    const chunks = []
    for await (const chunk of streamResponses({ get() { return undefined } }, {
      model: 'm',
      sessionId: 'sess-done-reasoning',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }],
    }, { baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) chunks.push(chunk)
    const finish = chunks.find((chunk) => chunk.type === 'finish')
    assert.equal(finish.reason.kind, 'stop')
    assert.deepEqual(finish.replayState, { response: { reasoningItems: [reasoningItem] } })
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('response.completed with only response.output synthesizes blocks, usage and replayState', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  const reasoningItem = {
    id: 'rs_out',
    type: 'reasoning',
    summary: [{ type: 'summary_text', text: 'plan' }],
    encrypted_content: 'ENC-OUT',
  }
  const output = [
    reasoningItem,
    { id: 'msg_out', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] },
    { id: 'fc_out', type: 'function_call', status: 'completed', call_id: 'call_f1', name: 'exec_command', arguments: '{"cmd":"ls"}' },
    { id: 'ctc_out', type: 'custom_tool_call', status: 'completed', call_id: 'call_f2', name: 'apply_patch', input: '*** Begin Patch\n*** End Patch' },
    { id: 'tsc_out', type: 'tool_search_call', status: 'completed', call_id: 'call_f3', name: 'tool_search', arguments: { query: 'goal' } },
    { id: 'ws_out', type: 'web_search_call', status: 'completed', action: { type: 'search', query: 'codex' } },
  ]
  const usage = {
    input_tokens: 10,
    output_tokens: 5,
    total_tokens: 15,
    output_tokens_details: { reasoning_tokens: 3 },
  }
  globalThis.fetch = async () => sseResponse([
    { type: 'response.completed', response: { id: 'r', status: 'completed', output, usage } },
  ])
  try {
    const chunks = []
    for await (const chunk of streamResponses({ get() { return undefined } }, {
      model: 'm',
      sessionId: 'sess-output-fallback',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }],
    }, { baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) chunks.push(chunk)
    const ends = chunks.filter((chunk) => chunk.type === 'block-end').map((chunk) => chunk.block)
    assert.deepEqual(ends.map((block) => block.type), ['reasoning', 'text', 'tool-call', 'tool-call', 'tool-call', 'text'])
    assert.equal(ends[0].text, 'plan')
    assert.equal(ends[1].text, 'hello')
    assert.equal(ends[2].name, 'exec_command')
    assert.deepEqual(JSON.parse(ends[2].arguments), { cmd: 'ls' })
    assert.equal(ends[3].name, 'apply_patch')
    assert.deepEqual(JSON.parse(ends[3].arguments), { input: '*** Begin Patch\n*** End Patch' })
    assert.equal(ends[4].name, 'tool_search')
    assert.deepEqual(JSON.parse(ends[4].arguments), { query: 'goal' })
    assert.equal(ends[5].text, 'Web search: codex')
    const usageChunk = chunks.find((chunk) => chunk.type === 'usage')
    assert.deepEqual(usageChunk.usage, {
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      reasoningTokens: 3,
    })
    const finish = chunks.find((chunk) => chunk.type === 'finish')
    assert.equal(finish.reason.kind, 'tool-calls')
    assert.deepEqual(finish.replayState, { response: {
      reasoningItems: [reasoningItem],
      messageItems: [{ id: 'msg_out', text: 'hello' }],
      toolItems: [
        { id: 'fc_out', call_id: 'call_f1', type: 'function_call', name: 'exec_command' },
        { id: 'ctc_out', call_id: 'call_f2', type: 'custom_tool_call', name: 'apply_patch' },
        { id: 'tsc_out', call_id: 'call_f3', type: 'tool_search_call', name: 'tool_search' },
      ],
      webSearchItems: [
        { id: 'ws_out', text: 'Web search: codex', item: { id: 'ws_out', type: 'web_search_call', status: 'completed', action: { type: 'search', query: 'codex' } } },
      ],
    } })
    assert.equal(chunks.some((chunk) => chunk.type === 'finish' && chunk.reason?.kind === 'error'), false)

    // A message-only completed output still finishes normally.
    globalThis.fetch = async () => sseResponse([
      {
        type: 'response.completed',
        response: {
          id: 'r2',
          status: 'completed',
          output: [{ id: 'msg_only', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }],
        },
      },
    ])
    const messageChunks = []
    for await (const chunk of streamResponses({ get() { return undefined } }, {
      model: 'm',
      sessionId: 'sess-output-fallback-2',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }],
    }, { baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) messageChunks.push(chunk)
    assert.equal(messageChunks.some((chunk) => chunk.type === 'block-end' && chunk.block?.text === 'done'), true)
    const messageFinish = messageChunks.find((chunk) => chunk.type === 'finish')
    assert.equal(messageFinish.reason.kind, 'stop')
    assert.equal(messageFinish.reason.failure, undefined)
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('usage mapping forwards reasoning tokens only when positive', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  const streamWithUsage = async (usage) => {
    globalThis.fetch = async () => sseResponse([
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', content: [] } },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] } },
      { type: 'response.completed', response: { id: 'r', status: 'completed', output: [], usage } },
    ])
    const chunks = []
    for await (const chunk of streamResponses({ get() { return undefined } }, {
      model: 'm',
      sessionId: 'sess-usage',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }],
    }, { baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) chunks.push(chunk)
    return chunks.find((chunk) => chunk.type === 'usage')
  }
  try {
    const positive = await streamWithUsage({
      input_tokens: 10,
      output_tokens: 5,
      total_tokens: 15,
      input_tokens_details: { cached_tokens: 2 },
      output_tokens_details: { reasoning_tokens: 7 },
    })
    assert.deepEqual(positive.usage, {
      inputTokens: 8,
      outputTokens: 5,
      totalTokens: 15,
      cacheReadTokens: 2,
      reasoningTokens: 7,
    })
    const zero = await streamWithUsage({
      input_tokens: 10,
      output_tokens: 5,
      total_tokens: 15,
      output_tokens_details: { reasoning_tokens: 0 },
    })
    assert.equal('reasoningTokens' in zero.usage, false)
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('clientMetadata:false still emits command_sessions world-state fragments', async () => {
  const { ExecSessionManager } = await import('../src/exec-sessions.js')
  const manager = new ExecSessionManager()
  try {
    const state = { sessions: new Map() }
    const base = {
      model: 'm',
      sessionId: 'sess-cmd-nometa',
      messages: [{ role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hi' }] }],
      tools: [],
    }
    manager.sessions.set(4242, { id: 4242, sessionId: 'sess-cmd-nometa', exited: false, inUse: false })
    const body = buildResponsesRequest(base, { __state: state, clientMetadata: false })
    assert.equal('client_metadata' in body, false)
    assert.equal(body.input.at(-1).role, 'developer')
    assert.equal(body.input.at(-1).content[0].text, '<command_sessions>running 4242</command_sessions>')
    assert.equal(state.sessions.get('sess-cmd-nometa').lastUserKey, undefined)
    const disabled = buildResponsesRequest(base, { __state: state, clientMetadata: false, commandSessions: false })
    assert.equal(disabled.input.some((item) => item.content?.[0]?.text?.includes('<command_sessions>')), false)
  } finally {
    manager.sessions.clear()
    manager.dispose()
  }
})

test('Responses Lite additional_tools are filtered by available tools in official order', () => {
  const make = (names) => names.map((name) => ({ name, description: name, parameters: { type: 'object', properties: {} } }))
  const build = (names, optionsPatch = {}, config = {}) => buildResponsesRequest({
    model: 'gpt-6.3-astra',
    system: 'BASE',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    tools: make(names),
    ...optionsPatch,
  }, { toolsContext: false, skillsInstructions: false, ...config })

  const subset = build(['spawn_agent', 'sleep', 'exec', 'wait_agent', 'exec_command'])
  assert.equal(subset.input[0].type, 'additional_tools')
  assert.equal(subset.input[0].role, 'developer')
  assert.deepEqual(subset.input[0].tools.map((ns) => [ns.name, ns.tools.map((tool) => tool.name)]), [
    ['functions', ['exec']],
    ['clock', ['sleep']],
    ['collaboration', ['spawn_agent', 'wait_agent']],
  ])

  const ordered = build(['wait_agent', 'sleep', 'exec', 'wait'])
  assert.deepEqual(ordered.input[0].tools.map((ns) => [ns.name, ns.tools.map((tool) => tool.name)]), [
    ['functions', ['exec', 'wait']],
    ['clock', ['sleep']],
    ['collaboration', ['wait_agent']],
  ])

  const classicOnly = build(['exec_command', 'write_stdin', 'apply_patch'])
  assert.equal(classicOnly.input.some((item) => item.type === 'additional_tools'), false)
  const none = build([])
  assert.equal(none.input.some((item) => item.type === 'additional_tools'), false)
  const compaction = build(['exec', 'sleep'], { purpose: 'compaction' })
  assert.deepEqual(compaction.input[0].tools.map((ns) => [ns.name, ns.tools.map((tool) => tool.name)]), [
    ['functions', ['exec']],
    ['clock', ['sleep']],
  ])
})

test('Responses Lite role/mode blocks follow profile version, review/subagent and ultra effort', () => {
  const rliteTools = [
    'exec', 'wait', 'request_user_input_async', 'send_message_to_user_async', 'list_agent_models',
    'sleep', 'followup_task', 'interrupt_agent', 'list_agents', 'send_message', 'spawn_agent', 'wait_agent',
    'get_goal', 'create_goal', 'update_goal', 'request_user_input',
  ].map((name) => ({ name, description: name, parameters: { type: 'object', properties: {} } }))
  const base = {
    model: 'gpt-6.3-astra',
    system: 'BASE\n\nFilesystem sandboxing defines which files can be read or written.',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    tools: rliteTools,
  }
  const baseConfig = {
    toolsContext: true,
    skillsInstructions: false,
    __permissionText: 'Filesystem sandboxing defines which files can be read or written.',
  }
  const roleOf = (body) => body.input.find((item) =>
    item.role === 'developer' && /<multi_agent_role>/.test(item.content?.[0]?.text ?? ''))
  const modeOf = (body) => body.input.find((item) =>
    item.role === 'developer' && /<multi_agent_mode>/.test(item.content?.[0]?.text ?? ''))
  const toolsOf = (body) => body.input.find((item) => item.type === 'additional_tools')?.tools
  const namespacedNames = (tools) => tools.map((ns) => [ns.name, ns.tools.map((tool) => tool.name)])
  const restricted = [
    ['functions', ['exec', 'wait', 'request_user_input_async', 'send_message_to_user_async']],
    ['clock', ['sleep']],
  ]

  const root = buildResponsesRequest(base, baseConfig)
  assert.equal(roleOf(root).content[0].text.startsWith('<multi_agent_role>You are `/root`'), true)
  assert.equal(roleOf(root).content[0].text.includes('<multi_agent_role><multi_agent_role>'), false)
  assert.equal(modeOf(root).content[0].text.startsWith('<multi_agent_mode>Any earlier instruction'), true)
  assert.deepEqual(namespacedNames(toolsOf(root)), [
    ['functions', ['exec', 'wait', 'request_user_input_async', 'send_message_to_user_async', 'list_agent_models']],
    ['clock', ['sleep']],
    ['collaboration', ['followup_task', 'interrupt_agent', 'list_agents', 'send_message', 'spawn_agent', 'wait_agent']],
  ])

  const ultra = buildResponsesRequest({ ...base, reasoningEffort: 'ultra' }, baseConfig)
  assert.equal(modeOf(ultra).content[0].text.startsWith('<multi_agent_mode>Proactive multi-agent delegation is active.'), true)
  assert.equal(modeOf(ultra).content[0].text.endsWith('</multi_agent_mode>'), true)
  assert.equal(modeOf(ultra).content[0].text.includes('<multi_agent_mode><multi_agent_mode>'), false)

  const subagent = buildResponsesRequest(base, {
    ...baseConfig,
    __sessionHeader: { id: 'child-1', parentSession: 'parent-1', origin: 'subagent', delegationDepth: 1 },
  })
  assert.equal(roleOf(subagent).content[0].text.startsWith('<multi_agent_role>You are an agent in a team'), true)
  assert.equal(roleOf(subagent).content[0].text.endsWith('</multi_agent_role>'), true)
  assert.equal(modeOf(subagent).content[0].text.startsWith('<multi_agent_mode>Any earlier instruction'), true)
  // A fresh (non-fork) MultiAgentV2 child keeps delegation and model-list
  // tools but cannot use the user-interaction tools; a full-history fork
  // inherits its parent's additional_tools item and receives the incremental
  // removal notice in history instead.
  assert.deepEqual(namespacedNames(toolsOf(subagent)), [
    ['functions', ['exec', 'wait', 'list_agent_models']],
    ['clock', ['sleep']],
    ['collaboration', ['followup_task', 'interrupt_agent', 'list_agents', 'send_message', 'spawn_agent', 'wait_agent']],
  ])

  const review = buildResponsesRequest({
    ...base,
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] },
      { role: 'user', source: { kind: 'codex-review' }, content: [{ type: 'text', text: 'Review the current code changes' }] },
    ],
  }, baseConfig)
  assert.equal(roleOf(review), undefined)
  assert.equal(modeOf(review), undefined)
  assert.deepEqual(namespacedNames(toolsOf(review)), [
    ['functions', ['exec', 'wait']],
    ['clock', ['sleep']],
  ])
  const reviewDeveloper = review.input.find((item) => item.role === 'developer'
    && item.content?.some((part) => part.text?.startsWith('<permissions instructions>')))
  const reviewToolsContext = reviewDeveloper.content.find((part) => part.text?.startsWith('<tools>'))?.text
  assert.equal(reviewToolsContext, '<tools>\nDeferred tool namespaces:\n- message_user: Ask the user questions.\n</tools>')

  for (const model of ['gpt-5.6-luna', 'codex-auto-review']) {
    const v1 = buildResponsesRequest({ ...base, model }, baseConfig)
    assert.equal(roleOf(v1), undefined)
    assert.equal(modeOf(v1), undefined)
    assert.deepEqual(namespacedNames(toolsOf(v1)), [
      ['functions', ['exec', 'wait']],
    ])
    const v1Developer = v1.input.find((item) => item.role === 'developer'
      && item.content?.some((part) => part.text?.startsWith('<permissions instructions>')))
    const v1ToolsContext = v1Developer.content.find((part) => part.text?.startsWith('<tools>'))?.text
    assert.equal(
      v1ToolsContext,
      '<tools>\nDeferred tool namespaces:\n- goals: Tools in the goals namespace.\n- message_user: Ask the user questions.\n- multi_agent_v1: Tools for spawning and managing sub-agents.\n</tools>',
    )
  }

  const compaction = buildResponsesRequest({ ...base, purpose: 'compaction' }, baseConfig)
  assert.deepEqual(namespacedNames(toolsOf(compaction)), namespacedNames(toolsOf(root)))
  assert.equal(roleOf(compaction).content[0].text.startsWith('<multi_agent_role>You are `/root`'), true)
  assert.equal(modeOf(compaction).content[0].text.startsWith('<multi_agent_mode>Any earlier instruction'), true)
  assert.equal(Object.hasOwn(compaction, 'tools'), false)
  assert.equal(compaction.parallel_tool_calls, false)

  const untagged = buildResponsesRequest({ ...base, model: 'gpt-6.2-sol' }, baseConfig)
  assert.equal(roleOf(untagged).content[0].text.startsWith('<multi_agent_role>You are `/root`'), true)
  assert.equal(roleOf(untagged).content[0].text.endsWith('</multi_agent_role>'), true)
})

test('Responses Lite deferred tools context follows present namespaces in golden order', () => {
  const defs = (names) => names.map((name) => ({ name, description: name, parameters: { type: 'object', properties: {} } }))
  const build = (tools) => {
    const body = buildResponsesRequest({
      model: 'gpt-6.3-astra',
      system: 'BASE\n\nFilesystem sandboxing defines which files can be read or written.',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
      tools,
    }, {
      toolsContext: true,
      skillsInstructions: false,
      __permissionText: 'Filesystem sandboxing defines which files can be read or written.',
    })
    const developer = body.input.find((item) => item.role === 'developer'
      && item.content?.some((part) => part.text?.startsWith('<tools>')))
    return developer?.content.find((part) => part.text?.startsWith('<tools>'))?.text
  }
  assert.equal(
    build(defs(['request_user_input', 'get_goal'])),
    '<tools>\nDeferred tool namespaces:\n- goals: Tools in the goals namespace.\n- message_user: Ask the user questions.\n</tools>',
  )
  assert.equal(build(defs(['create_goal'])), '<tools>\nDeferred tool namespaces:\n- goals: Tools in the goals namespace.\n</tools>')
  assert.equal(build(defs(['request_user_input'])), '<tools>\nDeferred tool namespaces:\n- message_user: Ask the user questions.\n</tools>')
  assert.equal(build(defs(['exec'])), undefined)
  const classic = buildResponsesRequest({
    model: 'gpt-5.5',
    system: 'BASE\n\nFilesystem sandboxing defines which files can be read or written.',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    tools: defs(['exec_command']),
  }, { toolsContext: true, skillsInstructions: false })
  const classicDeveloper = classic.input[1].content.find((part) => part.text?.startsWith('<tools>'))?.text
  assert.match(classicDeveloper, /- goals:.*\n- message_user:.*\n- multi_agent_v1:/)
})

test('Responses Lite history replays tool namespaces with CODEX fallback and omits exec custom namespace', () => {
  const tools = ['exec', 'wait', 'sleep', 'spawn_agent', 'create_goal', 'get_goal', 'update_goal', 'request_user_input']
    .map((name) => ({ name, description: name, parameters: { type: 'object', properties: {} } }))
  const calls = [
    { type: 'tool-call', id: 'c_exec', name: 'exec', arguments: JSON.stringify({ input: 'text(1)' }) },
    { type: 'tool-call', id: 'c_wait', name: 'wait', arguments: '{"cell_id":"9"}' },
    { type: 'tool-call', id: 'c_sleep', name: 'sleep', arguments: '{"duration_ms":1}' },
    { type: 'tool-call', id: 'c_spawn', name: 'spawn_agent', arguments: '{"task_name":"t","message":"m"}' },
    { type: 'tool-call', id: 'c_create', name: 'create_goal', arguments: '{"objective":"o"}' },
    { type: 'tool-call', id: 'c_get', name: 'get_goal', arguments: '{}' },
    { type: 'tool-call', id: 'c_update', name: 'update_goal', arguments: '{}' },
    { type: 'tool-call', id: 'c_ask', name: 'request_user_input', arguments: '{}' },
  ]
  const messages = [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'run' }] },
    { role: 'assistant', content: calls },
    ...calls.map((call) => ({ role: 'tool', toolCallId: call.id, content: [{ type: 'text', text: 'ok' }] })),
  ]
  const body = buildResponsesRequest({
    model: 'gpt-6.3-astra',
    system: 'BASE',
    messages,
    tools,
  }, { toolsContext: false, skillsInstructions: false, freeformApplyPatch: false })
  const execCall = body.input.find((item) => item.type === 'custom_tool_call' && item.name === 'exec')
  assert.equal(execCall.namespace, undefined)
  assert.equal(body.input.some((item) => item.type === 'custom_tool_call_output' && item.call_id === 'c_exec'), true)
  const byName = new Map(body.input
    .filter((item) => item.type === 'function_call')
    .map((item) => [item.name, item]))
  assert.equal(byName.get('wait').namespace, 'functions')
  assert.equal(byName.get('sleep').namespace, 'clock')
  assert.equal(byName.get('spawn_agent').namespace, 'collaboration')
  assert.equal(byName.get('create_goal').namespace, 'goals')
  assert.equal(byName.get('get_goal').namespace, 'goals')
  assert.equal(byName.get('update_goal').namespace, 'goals')
  assert.equal(byName.get('request_user_input').namespace, 'message_user')
})

test('request_user_input history preserves the raw response item namespace', () => {
  const tools = [{ name: 'request_user_input', description: 'ask', parameters: { type: 'object', properties: {} } }]
  const make = (toolItem) => buildResponsesRequest({
    model: 'gpt-5.5',
    system: 'BASE',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'ask' }] },
      {
        role: 'assistant',
        source: { kind: 'model', replayState: { response: { toolItems: [toolItem] } } },
        content: [{ type: 'tool-call', id: 'call_rui', name: 'request_user_input', arguments: '{"questions":[]}' }],
      },
      { role: 'tool', source: { kind: 'tool', callId: 'call_rui' }, toolCallId: 'call_rui', content: [{ type: 'text', text: 'request_user_input is unavailable in Default mode' }] },
    ],
    tools,
  }, { toolsContext: false, skillsInstructions: false, freeformApplyPatch: false })
  const bare = make({ id: 'fc_rui', call_id: 'call_rui', type: 'function_call', name: 'request_user_input' })
  const bareCall = bare.input.find((item) => item.type === 'function_call' && item.name === 'request_user_input')
  assert.equal(Object.hasOwn(bareCall, 'namespace'), false)
  const namespaced = make({ id: 'fc_rui', call_id: 'call_rui', type: 'function_call', name: 'request_user_input', namespace: 'message_user' })
  const namespacedCall = namespaced.input.find((item) => item.type === 'function_call' && item.name === 'request_user_input')
  assert.equal(namespacedCall.namespace, 'message_user')
})

test('node_repl metadata follows the model profile', () => {
  const metadataFor = (model) => JSON.parse(buildResponsesRequest({
    model,
    sessionId: `sess-node-repl-${model}`,
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    tools: [],
  }, {}).client_metadata['x-codex-turn-metadata'])
  const astra = metadataFor('gpt-6.3-astra')
  assert.equal(astra.node_repl_auto_review_required, true)
  assert.equal(astra.node_repl_disabled, false)
  const astra6 = metadataFor('gpt-6-astra')
  assert.equal(astra6.node_repl_auto_review_required, true)
  for (const model of ['gpt-6-luna', 'gpt-5.5', 'unknown-model']) {
    const meta = metadataFor(model)
    assert.equal(meta.node_repl_auto_review_required, false)
    assert.equal(meta.node_repl_disabled, false)
  }
})


test('hosted web_search external_web_access follows the effective sandbox network access', () => {
  const options = {
    model: 'gpt-5.5',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    tools: [{ name: 'web_search', description: 'web', parameters: { type: 'object', properties: {} } }],
  }
  const config = { ...applyCodexTransportDefaults({}), toolsContext: false, skillsInstructions: false }
  for (const [mode, expected] of [['danger-full-access', true], ['workspace-write', false], ['read-only', false]]) {
    const body = buildResponsesRequest(options, { ...config, __policy: { mode } })
    assert.equal(body.tools.find((tool) => tool.type === 'web_search')?.external_web_access, expected, mode)
  }
})

test('installation_id persists in CODEX_HOME, reuses valid UUIDs and repairs invalid values', async () => {
  const home = await mkdtemp(join(tmpdir(), 'codex-installation-'))
  try {
    const options = {
      model: 'gpt-5.5',
      sessionId: 'installation-test',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
      tools: [],
    }
    const first = buildResponsesRequest(options, { codexHome: home })
    const installationId = first.client_metadata['x-codex-installation-id']
    assert.match(installationId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    const file = join(home, 'installation_id')
    assert.equal(await readFile(file, 'utf8'), installationId)
    assert.equal((await stat(file)).mode & 0o777, 0o644)
    const metadata = JSON.parse(first.client_metadata['x-codex-turn-metadata'])
    assert.equal(metadata.installation_id, installationId)

    const second = buildResponsesRequest(options, { codexHome: home })
    assert.equal(second.client_metadata['x-codex-installation-id'], installationId)

    await writeFile(file, '11111111-2222-4333-8444-555555555555\n')
    const reused = buildResponsesRequest(options, { codexHome: home })
    assert.equal(reused.client_metadata['x-codex-installation-id'], '11111111-2222-4333-8444-555555555555')

    await writeFile(file, 'not-a-uuid')
    const repaired = buildResponsesRequest(options, { codexHome: home })
    assert.notEqual(repaired.client_metadata['x-codex-installation-id'], 'not-a-uuid')
    assert.match(repaired.client_metadata['x-codex-installation-id'], /^[0-9a-f-]{36}$/)
    assert.equal(await readFile(file, 'utf8'), repaired.client_metadata['x-codex-installation-id'])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})


test('tool call replay preserves provider item ids and reasoning content null', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  const reasoningItem = {
    id: 'rs_provider',
    type: 'reasoning',
    summary: [{ type: 'summary_text', text: 'plan' }],
    encrypted_content: 'ENC-TOOL-REPLAY',
  }
  const output = [
    reasoningItem,
    { id: 'fc_provider', type: 'function_call', status: 'completed', call_id: 'call_exec', name: 'exec_command', arguments: '{"cmd":"echo hi"}' },
    { id: 'ctc_provider', type: 'custom_tool_call', status: 'completed', call_id: 'call_patch', name: 'apply_patch', input: '*** Begin Patch\n*** End Patch\n' },
    { id: 'tsc_provider', type: 'tool_search_call', status: 'completed', call_id: 'call_search', name: 'tool_search', arguments: { query: 'agent' } },
  ]
  globalThis.fetch = async () => sseResponse([
    { type: 'response.completed', response: { id: 'r', status: 'completed', output } },
  ])
  try {
    const chunks = []
    for await (const chunk of streamResponses({ get() { return undefined } }, {
      model: 'm',
      sessionId: 'sess-tool-replay',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }],
    }, {
      freeformApplyPatch: true,
      toolSearchCall: true,
      baseURL: 'http://mock.invalid/v1',
      apiKeyEnv: 'WBCN_API_KEY',
    })) chunks.push(chunk)
    const finish = chunks.find((chunk) => chunk.type === 'finish')
    assert.ok(finish)
    assert.deepEqual(finish.replayState, { response: {
      reasoningItems: [reasoningItem],
      toolItems: [
        { id: 'fc_provider', call_id: 'call_exec', type: 'function_call', name: 'exec_command' },
        { id: 'ctc_provider', call_id: 'call_patch', type: 'custom_tool_call', name: 'apply_patch' },
        { id: 'tsc_provider', call_id: 'call_search', type: 'tool_search_call', name: 'tool_search' },
      ],
    } })
    const body = buildResponsesRequest({
      model: 'm',
      messages: [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] },
        {
          role: 'assistant',
          source: { kind: 'model', provider: 'codex-replica', model: 'm', replayState: finish.replayState },
          content: [
            { type: 'tool-call', id: 'call_exec', name: 'exec_command', arguments: '{"cmd":"echo hi"}' },
            { type: 'tool-call', id: 'call_patch', name: 'apply_patch', arguments: '{"input":"*** Begin Patch\n*** End Patch\n"}' },
            { type: 'tool-call', id: 'call_search', name: 'tool_search', arguments: '{"query":"agent"}' },
          ],
        },
      ],
    }, { freeformApplyPatch: true, toolSearchCall: true })
    const reasoning = body.input.find((item) => item.type === 'reasoning')
    assert.equal(reasoning.content, null)
    assert.equal(body.input.find((item) => item.type === 'function_call').id, 'fc_provider')
    assert.equal(body.input.find((item) => item.type === 'custom_tool_call').id, 'ctc_provider')
    assert.equal(body.input.find((item) => item.type === 'tool_search_call').id, 'tsc_provider')
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})


test('RLite custom exec output preserves Code Mode content items and omits history namespace', () => {
  const body = buildResponsesRequest({
    model: 'gpt-6.3-astra',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_exec', name: 'exec', arguments: '{"input":"text(\"OK\")"}' }],
      },
      {
        role: 'tool',
        source: { kind: 'tool', callId: 'call_exec' },
        toolCallId: 'call_exec',
        content: [
          { type: 'text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' },
          { type: 'text', text: 'OK' },
        ],
      },
    ],
    tools: [],
  }, { freeformApplyPatch: true, toolSearchCall: true })
  const call = body.input.find((item) => item.type === 'custom_tool_call' && item.name === 'exec')
  assert.ok(call)
  assert.equal(call.namespace, undefined)
  const output = body.input.find((item) => item.type === 'custom_tool_call_output')
  assert.deepEqual(output.output, [
    { type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' },
    { type: 'input_text', text: 'OK' },
  ])
})


test('classic MCP image, audio, and resource_link blocks replay as ordered content items', () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const wav = 'UklGRkQDAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YSADAACAhoyRk5ORjYeAenRwbW1vc3l/hYuQk5OSjoiBfHVwbW1ucnd+hIqPk5OSj4mDfXZxbmxucXZ9g4mPkpOTj4qEfndybm1tcHV8gYiOkpOTkIuFf3lzb21tcHR6gIeNkZOTkYyGgHp0b21tb3N5gIaMkJOTkY2HgXt1cG1tbnJ4f4SLkJOTko6Jgnx2cW1tbnF3fYOKj5KUko+Kg313cW5tbXF2fIKJjpKTk5CLhH94cm5tbXB1e4GHjZGTk5CMhoB5c29tbW90eoCGjJGTk5GNh4B6dHBtbW9zeX+Fi5CTk5KOiIF8dXBtbW5yd36Eio+Tk5KPiYN9dnFubG5xdn2DiY+Sk5OPioR+d3JubW1wdXyBiI6Sk5OQi4V/eXNvbW1wdHqAh42Rk5ORjIaAenRvbW1vc3mAhoyQk5ORjYeBe3VwbW1ucnh/hIuQk5OSjomCfHZxbW1ucXd9g4qPkpSSj4qDfXdxbm1tcXZ8gomOkpOTkIuEf3hybm1tcHV7gYeNkZOTkIyGgHlzb21tb3R6gIaMkZOTkY2HgHp0cG1tb3N5f4WLkJOTko6IgXx1cG1tbnJ3foSKj5OTko+Jg312cW5sbnF2fYOJj5KTk4+KhH53cm5tbXB1fIGIjpKTk5CLhX95c29tbXB0eoCHjZGTk5GMhoB6dG9tbW9zeYCGjJCTk5GNh4F7dXBtbW5yeH+Ei5CTk5KOiYJ8dnFtbW5xd32Dio+SlJKPioN9d3FubW1xdnyCiY6Sk5OQi4R/eHJubW1wdXuBh42Rk5OQjIaAeXNvbW1vdHqAhoyRk5ORjYeAenRwbW1vc3l/hYuQk5OSjoiBfHVwbW1ucnd+hIqPk5OSj4mDfXZxbmxucXZ9g4mPkpOTj4qEfndybm1tcHV8gYiOkpOTkIuFf3lzb21tcHR6gIeNkZOTkYyGgHp0b21tb3N5gIaMkJOTkY2HgXt1cG1tbnJ4f4SLkJOTko6Jgnx2cW1tbnF3fYOKj5KUko+Kg313cW5tbXF2fIKJjpKTk5CLhH94cm5tbXB1e4GHjZGTk5CMhoB5c29tbW90eg=='
  const link = JSON.stringify({ type: 'resource_link', uri: 'mock://linked', name: 'linked' })
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_mcp_blocks', name: 'mcp__mock__content_blocks', arguments: '{}' }],
      },
      {
        role: 'tool',
        source: { kind: 'tool', callId: 'call_mcp_blocks' },
        toolCallId: 'call_mcp_blocks',
        content: [
          { type: 'text', text: 'Wall time: 0.0020 seconds\nOutput:' },
          { type: 'text', text: 'BLOCK-ONE' },
          { type: 'image', dataUrl: `data:image/png;base64,${png}` },
          { type: 'text', text: 'BLOCK-TWO' },
          { type: 'audio', audioUrl: `data:audio/wav;base64,${wav}` },
          { type: 'text', text: link },
        ],
      },
    ],
    tools: [],
  }, { freeformApplyPatch: true })
  const output = body.input.find((item) => item.type === 'function_call_output' && item.call_id === 'call_mcp_blocks')
  assert.deepEqual(output.output, [
    { type: 'input_text', text: 'Wall time: 0.0020 seconds\nOutput:' },
    { type: 'input_text', text: 'BLOCK-ONE' },
    { type: 'input_image', image_url: `data:image/png;base64,${png}`, detail: 'original' },
    { type: 'input_text', text: 'BLOCK-TWO' },
    { type: 'input_text', text: '<audio content omitted because you do not support audio input>' },
    { type: 'input_text', text: link },
  ])
})

test('RLite MCP content replay preserves image without detail and audio data URL for audio-capable models', () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const wav = 'UklGRkQDAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YSADAACAhoyRk5ORjYeAenRwbW1vc3l/hYuQk5OSjoiBfHVwbW1ucnd+hIqPk5OSj4mDfXZxbmxucXZ9g4mPkpOTj4qEfndybm1tcHV8gYiOkpOTkIuFf3lzb21tcHR6gIeNkZOTkYyGgHp0b21tb3N5gIaMkJOTkY2HgXt1cG1tbnJ4f4SLkJOTko6Jgnx2cW1tbnF3fYOKj5KUko+Kg313cW5tbXF2fIKJjpKTk5CLhH94cm5tbXB1e4GHjZGTk5CMhoB5c29tbW90eoCGjJGTk5GNh4B6dHBtbW9zeX+Fi5CTk5KOiIF8dXBtbW5yd36Eio+Tk5KPiYN9dnFubG5xdn2DiY+Sk5OPioR+d3JubW1wdXyBiI6Sk5OQi4V/eXNvbW1wdHqAh42Rk5ORjIaAenRvbW1vc3mAhoyQk5ORjYeBe3VwbW1ucnh/hIuQk5OSjomCfHZxbW1ucXd9g4qPkpSSj4qDfXdxbm1tcXZ8gomOkpOTkIuEf3hybm1tcHV7gYeNkZOTkIyGgHlzb21tb3R6gIaMkZOTkY2HgHp0cG1tb3N5f4WLkJOTko6IgXx1cG1tbnJ3foSKj5OTko+Jg312cW5sbnF2fYOJj5KTk4+KhH53cm5tbXB1fIGIjpKTk5CLhX95c29tbXB0eoCHjZGTk5GMhoB6dG9tbW9zeYCGjJCTk5GNh4F7dXBtbW5yeH+Ei5CTk5KOiYJ8dnFtbW5xd32Dio+SlJKPioN9d3FubW1xdnyCiY6Sk5OQi4R/eHJubW1wdXuBh42Rk5OQjIaAeXNvbW1vdHqAhoyRk5ORjYeAenRwbW1vc3l/hYuQk5OSjoiBfHVwbW1ucnd+hIqPk5OSj4mDfXZxbmxucXZ9g4mPkpOTj4qEfndybm1tcHV8gYiOkpOTkIuFf3lzb21tcHR6gIeNkZOTkYyGgHp0b21tb3N5gIaMkJOTkY2HgXt1cG1tbnJ4f4SLkJOTko6Jgnx2cW1tbnF3fYOKj5KUko+Kg313cW5tbXF2fIKJjpKTk5CLhH94cm5tbXB1e4GHjZGTk5CMhoB5c29tbW90eg=='
  const body = buildResponsesRequest({
    model: 'gpt-6.3-astra',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_exec_media', name: 'exec', arguments: '{"input":"image(...); audio(...)"}' }],
      },
      {
        role: 'tool',
        source: { kind: 'tool', callId: 'call_exec_media' },
        toolCallId: 'call_exec_media',
        content: [
          { type: 'text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' },
          { type: 'image', dataUrl: `data:image/png;base64,${png}` },
          { type: 'audio', audioUrl: `data:audio/wav;base64,${wav}` },
        ],
      },
    ],
    tools: [],
  }, { freeformApplyPatch: true })
  const output = body.input.find((item) => item.type === 'custom_tool_call_output' && item.call_id === 'call_exec_media')
  assert.deepEqual(output.output, [
    { type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' },
    { type: 'input_image', image_url: `data:image/png;base64,${png}` },
    { type: 'input_audio', audio_url: `data:audio/wav;base64,${wav}` },
  ])
})

test('MCP encrypted text replay emits encrypted_content alongside header and other items', () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  for (const [model, imageItem] of [
    ['gpt-5.5', { type: 'input_image', image_url: `data:image/png;base64,${png}`, detail: 'original' }],
    ['gpt-6.3-astra', { type: 'input_image', image_url: `data:image/png;base64,${png}` }],
  ]) {
    const body = buildResponsesRequest({
      model,
      messages: [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] },
        {
          role: 'assistant',
          source: { kind: 'model' },
          content: [{ type: 'tool-call', id: 'call_mcp_enc', name: 'mcp__mock__encrypted_text', arguments: '{}' }],
        },
        {
          role: 'tool',
          source: { kind: 'tool', callId: 'call_mcp_enc' },
          toolCallId: 'call_mcp_enc',
          content: [
            { type: 'text', text: 'Wall time: 0.0020 seconds\nOutput:' },
            { type: 'text', text: 'PLAIN-FIRST' },
            { type: 'encrypted_content', encrypted_content: 'ENC-ONE' },
            { type: 'image', dataUrl: `data:image/png;base64,${png}` },
            { type: 'text', text: 'PLAIN-LAST' },
          ],
        },
      ],
      tools: [],
    }, { freeformApplyPatch: true })
    const output = body.input.find((item) => item.type === 'function_call_output' && item.call_id === 'call_mcp_enc')
    assert.deepEqual(output.output, [
      { type: 'input_text', text: 'Wall time: 0.0020 seconds\nOutput:' },
      { type: 'input_text', text: 'PLAIN-FIRST' },
      { type: 'encrypted_content', encrypted_content: 'ENC-ONE' },
      imageItem,
      { type: 'input_text', text: 'PLAIN-LAST' },
    ])
  }
})

test('tool audio replay validates and canonicalizes audio URLs without short-clip omission', () => {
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
  header.writeUInt8(8, 34)
  header.writeUInt8(0, 35)
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  const shortWav = Buffer.concat([header, data]).toString('base64')
  const body = buildResponsesRequest({
    model: 'gpt-6.3-astra',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_mcp_audio', name: 'mcp__mock__audio_short', arguments: '{}' }],
      },
      {
        role: 'tool',
        source: { kind: 'tool', callId: 'call_mcp_audio' },
        toolCallId: 'call_mcp_audio',
        content: [
          { type: 'text', text: 'Wall time: 0.0020 seconds\nOutput:' },
          { type: 'audio', audioUrl: `data:audio/x-wav;base64,${shortWav}` },
          { type: 'audio', audioUrl: 'data:audio/wav;base64,not-base64!!!' },
          { type: 'audio', audioUrl: 'data:audio/aac;base64,AAAA' },
          { type: 'audio', audioUrl: 'not-a-data-url' },
        ],
      },
    ],
    tools: [],
  }, { freeformApplyPatch: true })
  const output = body.input.find((item) => item.type === 'function_call_output' && item.call_id === 'call_mcp_audio')
  assert.deepEqual(output.output, [
    { type: 'input_text', text: 'Wall time: 0.0020 seconds\nOutput:' },
    { type: 'input_audio', audio_url: `data:audio/wav;base64,${shortWav}` },
    { type: 'input_text', text: 'audio content omitted because it could not be processed' },
    { type: 'input_text', text: 'audio content omitted because its format is not supported; use wav, mp3, m4a, webm, or ogg' },
    { type: 'input_text', text: 'audio content omitted because it could not be processed' },
  ])
})

test('tool image replay validates payloads and normalizes empty MIME to the detected format', () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_mcp_image', name: 'mcp__mock__image_payload_edges', arguments: '{}' }],
      },
      {
        role: 'tool',
        source: { kind: 'tool', callId: 'call_mcp_image' },
        toolCallId: 'call_mcp_image',
        content: [
          { type: 'text', text: 'Wall time: 0.0020 seconds\nOutput:' },
          { type: 'image', dataUrl: `data:;base64,${png}` },
          { type: 'image', dataUrl: 'data:image/png;base64,not-base64!!!' },
          { type: 'image', dataUrl: 'data:image/png;base64,AQID' },
        ],
      },
    ],
    tools: [],
  }, { freeformApplyPatch: true })
  const output = body.input.find((item) => item.type === 'function_call_output' && item.call_id === 'call_mcp_image')
  assert.deepEqual(output.output, [
    { type: 'input_text', text: 'Wall time: 0.0020 seconds\nOutput:' },
    { type: 'input_image', image_url: `data:image/png;base64,${png}`, detail: 'original' },
    { type: 'input_text', text: 'image content omitted because it could not be processed' },
    { type: 'input_text', text: 'image content omitted because it could not be processed' },
  ])
})

test('MCP structuredContent output stays a single header-prefixed text item', () => {
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_mcp_struct', name: 'mcp__mock__structured', arguments: '{}' }],
      },
      {
        role: 'tool',
        source: { kind: 'tool', callId: 'call_mcp_struct' },
        toolCallId: 'call_mcp_struct',
        content: [{ type: 'text', text: 'Wall time: 0.0020 seconds\nOutput:\n{"ok":true,"count":2}' }],
      },
    ],
    tools: [],
  }, { freeformApplyPatch: true })
  const output = body.input.find((item) => item.type === 'function_call_output' && item.call_id === 'call_mcp_struct')
  assert.equal(output.output, 'Wall time: 0.0020 seconds\nOutput:\n{"ok":true,"count":2}')
})

test('Code Mode notify outputs replay as extra custom_tool_call_output items', async () => {
  const { rememberCodeModeNotification } = await import('../src/code-mode-notify.js')
  rememberCodeModeNotification('sess-notify-history', 'call_notify', 'NOTIFY-1')
  const body = buildResponsesRequest({
    model: 'gpt-6.3-astra',
    sessionId: 'sess-notify-history',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_notify', name: 'exec', arguments: '{"input":"notify(\"NOTIFY-1\"); text(\"TAIL\")"}' }],
      },
      {
        role: 'tool',
        source: { kind: 'tool', callId: 'call_notify' },
        toolCallId: 'call_notify',
        content: [
          { type: 'text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' },
          { type: 'text', text: 'TAIL' },
        ],
      },
    ],
    tools: [],
  }, { freeformApplyPatch: true, toolSearchCall: true })
  const outputs = body.input.filter((item) => item.type === 'custom_tool_call_output')
  assert.equal(outputs.length, 2)
  assert.deepEqual(outputs[0].output, [
    { type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' },
    { type: 'input_text', text: 'TAIL' },
  ])
  assert.equal(outputs[1].name, 'exec')
  assert.equal(outputs[1].call_id, 'call_notify')
  assert.equal(outputs[1].output, 'NOTIFY-1')
})

test('Code Mode notifications replay after the exec or wait output that produced them', async () => {
  const { rememberCodeModeNotification } = await import('../src/code-mode-notify.js')
  rememberCodeModeNotification('sess-notify-wait-history', 'call_exec_nw', 'N1', 'call_exec_nw')
  rememberCodeModeNotification('sess-notify-wait-history', 'call_wait_nw', 'N2', 'call_exec_nw')
  const body = buildResponsesRequest({
    model: 'gpt-6.3-astra',
    sessionId: 'sess-notify-wait-history',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_exec_nw', name: 'exec', arguments: '{"input":"notify(\\"N1\\")"}' }],
      },
      {
        role: 'tool',
        source: { kind: 'tool', callId: 'call_exec_nw' },
        toolCallId: 'call_exec_nw',
        content: [
          { type: 'text', text: 'Script running with cell ID 1\nWall time 0.1 seconds\nOutput:\n' },
        ],
      },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_wait_nw', name: 'wait', arguments: '{"cell_id":"1"}' }],
      },
      {
        role: 'tool',
        source: { kind: 'tool', callId: 'call_wait_nw' },
        toolCallId: 'call_wait_nw',
        content: [
          { type: 'text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' },
          { type: 'text', text: 'DONE' },
        ],
      },
    ],
    tools: [],
  }, { freeformApplyPatch: true, toolSearchCall: true })
  const execOutputIndex = body.input.findIndex((item) => item.type === 'custom_tool_call_output' && item.call_id === 'call_exec_nw' && item.name !== 'exec')
  const waitCallIndex = body.input.findIndex((item) => item.type === 'function_call' && item.call_id === 'call_wait_nw')
  const waitOutputIndex = body.input.findIndex((item) => item.type === 'function_call_output' && item.call_id === 'call_wait_nw')
  const notifications = body.input
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item.type === 'custom_tool_call_output' && item.name === 'exec')
  assert.deepEqual(notifications.map(({ item }) => item.output), ['N1', 'N2'])
  assert.ok(notifications[0].index > execOutputIndex && notifications[0].index < waitCallIndex)
  assert.ok(notifications[1].index > waitOutputIndex)
  assert.ok(notifications.every(({ item }) => item.call_id === 'call_exec_nw'))
})

test('Code Mode notifications use the same history output truncation budget as official', async () => {
  const { rememberCodeModeNotification } = await import('../src/code-mode-notify.js')
  const huge = 'X'.repeat(100000)
  rememberCodeModeNotification('sess-notify-big-history', 'call_notify_big', huge, 'call_notify_big')
  const body = buildResponsesRequest({
    model: 'gpt-6.3-astra',
    sessionId: 'sess-notify-big-history',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_notify_big', name: 'exec', arguments: '{"input":"notify(\\"X\\")"}' }],
      },
      {
        role: 'tool',
        source: { kind: 'tool', callId: 'call_notify_big' },
        toolCallId: 'call_notify_big',
        content: [{ type: 'text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' }],
      },
    ],
    tools: [],
  }, { freeformApplyPatch: true, toolSearchCall: true })
  const notification = body.input.find((item) => item.type === 'custom_tool_call_output' && item.name === 'exec')
  assert.equal(notification.output.length, 48024)
  assert.match(notification.output, /…13000 tokens truncated…/)
})

test('review requests force Codex approval-policy-never permissions instructions', () => {
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    system: 'BASE\n\nFilesystem sandboxing defines which files can be read or written.',
    messages: [
      { role: 'user', source: { kind: 'codex-review' }, content: [{ type: 'text', text: 'Review the current code changes' }] },
    ],
    tools: [],
  }, { __policy: { mode: 'read-only', approval: 'ask', workspaceRoot: '/work' } })
  const developer = body.input.find((item) => item.role === 'developer'
    && item.content?.some((part) => part.text?.startsWith('<permissions instructions>')))
  const permissions = developer.content.find((part) => part.text?.startsWith('<permissions instructions>'))?.text
  assert.match(permissions, /Approval policy is currently never\. Do not provide the `sandbox_permissions` for any reason/)
  assert.doesNotMatch(permissions, /# Escalation Requests/)
})

test('anchored codex-hook context renders before its function_call_output in order', () => {
  const body = buildResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'run it' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_anchor', name: 'exec_command', arguments: '{"cmd":"echo hi"}' }],
      },
      { role: 'tool', toolCallId: 'call_anchor', content: [{ type: 'text', text: 'hi' }] },
      {
        role: 'user',
        source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_anchor', placement: 'before-tool-output' },
        content: [{ type: 'text', text: 'PRE-CTX' }, { type: 'text', text: 'POST-CTX' }],
      },
    ],
  }, {})
  assert.deepEqual(body.input.map((item) => item.type), [
    'message',
    'function_call',
    'message',
    'message',
    'function_call_output',
  ])
  assert.deepEqual(body.input.slice(2, 4).map((item) => ({ role: item.role, text: item.content[0].text })), [
    { role: 'developer', text: 'PRE-CTX' },
    { role: 'developer', text: 'POST-CTX' },
  ])
  assert.equal(body.input[4].call_id, 'call_anchor')
  assert.equal(body.input[4].output, 'hi')
})

test('anchored deny context renders before the blocked function_call_output', () => {
  const body = buildResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'run it' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_deny', name: 'exec_command', arguments: '{"cmd":"echo nope"}' }],
      },
      { role: 'tool', toolCallId: 'call_deny', isError: true, content: [{ type: 'text', text: 'Error: Command blocked by PreToolUse hook: no bash' }] },
      {
        role: 'user',
        source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_deny', placement: 'before-tool-output' },
        content: [{ type: 'text', text: 'DENY-CTX' }],
      },
    ],
  }, {})
  assert.deepEqual(body.input.map((item) => item.type), [
    'message',
    'function_call',
    'message',
    'function_call_output',
  ])
  assert.equal(body.input[2].role, 'developer')
  assert.equal(body.input[2].content[0].text, 'DENY-CTX')
  assert.match(body.input[3].output, /Command blocked by PreToolUse hook: no bash/)
})

function hookPlacementLabel(item) {
  if (item?.type === 'message') {
    const text = item.content?.[0]?.text ?? ''
    return text.includes('SUMMARY') ? 'SUMMARY' : text
  }
  if (item?.type === 'function_call') return `FC:${item.call_id}`
  if (item?.type === 'custom_tool_call') return `CC:${item.call_id}`
  if (item?.type === 'function_call_output') return `FCO:${item.call_id}:${item.output}`
  if (item?.type === 'custom_tool_call_output') return `CCO:${item.call_id}:${item.output}`
  if (item?.type === 'tool_search_call') return `TSC:${item.call_id}`
  if (item?.type === 'tool_search_output') return `TSO:${item.call_id}`
  return item?.type
}

test('parallel tool calls project anchored contexts before the batch first output in source order', () => {
  const body = buildResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:parallel' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [
          { type: 'tool-call', id: 'call_a', name: 'exec_command', arguments: '{"cmd":"echo a"}' },
          { type: 'tool-call', id: 'call_b', name: 'exec_command', arguments: '{"cmd":"echo b"}' },
        ],
      },
      { role: 'tool', toolCallId: 'call_a', content: [{ type: 'text', text: 'A' }] },
      { role: 'tool', toolCallId: 'call_b', content: [{ type: 'text', text: 'B' }] },
      {
        role: 'user',
        source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_a', placement: 'before-tool-output' },
        content: [{ type: 'text', text: 'DEV:A-1' }, { type: 'text', text: 'DEV:A-2' }],
      },
      {
        role: 'user',
        source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_b', placement: 'before-tool-output' },
        content: [{ type: 'text', text: 'DEV:B' }],
      },
      { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'FINAL' }] },
    ],
    tools: [],
  }, {})
  assert.deepEqual(body.input.map(hookPlacementLabel), [
    'USER:parallel',
    'FC:call_a',
    'FC:call_b',
    'DEV:A-1',
    'DEV:A-2',
    'DEV:B',
    'FCO:call_a:A',
    'FCO:call_b:B',
    'FINAL',
  ])
})

test('reused call ids across turns anchor hook contexts to the nearest preceding batch', () => {
  const body = buildResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:one' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_reused', name: 'exec_command', arguments: '{"cmd":"echo one"}' }],
      },
      { role: 'tool', toolCallId: 'call_reused', content: [{ type: 'text', text: 'ONE' }] },
      {
        role: 'user',
        source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_reused', placement: 'before-tool-output' },
        content: [{ type: 'text', text: 'DEV:T1' }],
      },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:two' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_reused', name: 'exec_command', arguments: '{"cmd":"echo two"}' }],
      },
      { role: 'tool', toolCallId: 'call_reused', content: [{ type: 'text', text: 'TWO' }] },
      {
        role: 'user',
        source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_reused', placement: 'before-tool-output' },
        content: [{ type: 'text', text: 'DEV:T2' }],
      },
      { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'FINAL' }] },
    ],
    tools: [],
  }, {})
  assert.deepEqual(body.input.map(hookPlacementLabel), [
    'USER:one',
    'FC:call_reused',
    'DEV:T1',
    'FCO:call_reused:ONE',
    'USER:two',
    'FC:call_reused',
    'DEV:T2',
    'FCO:call_reused:TWO',
    'FINAL',
  ])
})

test('same-batch duplicate outputs keep the whole contiguous hook block in place', () => {
  const body = buildResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:dup' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [
          { type: 'tool-call', id: 'call_dup', name: 'exec_command', arguments: '{"cmd":"echo dup"}' },
          { type: 'tool-call', id: 'call_ok', name: 'exec_command', arguments: '{"cmd":"echo ok"}' },
        ],
      },
      { role: 'tool', toolCallId: 'call_dup', content: [{ type: 'text', text: 'DUP-1' }] },
      { role: 'tool', toolCallId: 'call_dup', content: [{ type: 'text', text: 'DUP-2' }] },
      { role: 'tool', toolCallId: 'call_ok', content: [{ type: 'text', text: 'OK' }] },
      {
        role: 'user',
        source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_dup', placement: 'before-tool-output' },
        content: [{ type: 'text', text: 'DEV:DUP' }],
      },
      {
        role: 'user',
        source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_ok', placement: 'before-tool-output' },
        content: [{ type: 'text', text: 'DEV:OK' }],
      },
      { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'FINAL' }] },
    ],
    tools: [],
  }, {})
  assert.deepEqual(body.input.map(hookPlacementLabel), [
    'USER:dup',
    'FC:call_dup',
    'FC:call_ok',
    'FCO:call_dup:DUP-1',
    'FCO:call_dup:DUP-2',
    'FCO:call_ok:OK',
    'DEV:DUP',
    'DEV:OK',
    'FINAL',
  ])
})

test('missing outputs, unknown anchors, and ordinary messages keep their source position', () => {
  const body = buildResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:missing' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [
          { type: 'tool-call', id: 'call_a', name: 'exec_command', arguments: '{"cmd":"echo a"}' },
          { type: 'tool-call', id: 'call_no_output', name: 'exec_command', arguments: '{"cmd":"echo none"}' },
        ],
      },
      { role: 'tool', toolCallId: 'call_a', content: [{ type: 'text', text: 'A' }] },
      { role: 'developer', content: [{ type: 'text', text: 'ORDINARY' }] },
      {
        role: 'user',
        source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_no_output', placement: 'before-tool-output' },
        content: [{ type: 'text', text: 'DEV:NO-OUTPUT' }],
      },
      {
        role: 'user',
        source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_unknown', placement: 'before-tool-output' },
        content: [{ type: 'text', text: 'DEV:UNKNOWN' }],
      },
      {
        role: 'user',
        source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_a', placement: 'before-tool-output' },
        content: [{ type: 'text', text: 'DEV:A' }],
      },
      { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'FINAL' }] },
    ],
    tools: [],
  }, {})
  assert.deepEqual(body.input.map(hookPlacementLabel), [
    'USER:missing',
    'FC:call_a',
    'FC:call_no_output',
    'FCO:call_a:A',
    'ORDINARY',
    'DEV:NO-OUTPUT',
    'DEV:UNKNOWN',
    'DEV:A',
    'FINAL',
  ])
})

test('compaction boundaries prevent hook contexts from binding to pre-compaction batches', () => {
  const body = buildResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:pre' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_before', name: 'exec_command', arguments: '{"cmd":"echo before"}' }],
      },
      { role: 'tool', toolCallId: 'call_before', content: [{ type: 'text', text: 'BEFORE' }] },
      {
        role: 'user',
        source: { kind: 'compact-checkpoint' },
        content: [{ type: 'text', text: '<compacted-summary>SUMMARY</compacted-summary>' }],
      },
      {
        role: 'user',
        source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_before', placement: 'before-tool-output' },
        content: [{ type: 'text', text: 'DEV:CROSS' }],
      },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_after', name: 'exec_command', arguments: '{"cmd":"echo after"}' }],
      },
      { role: 'tool', toolCallId: 'call_after', content: [{ type: 'text', text: 'AFTER' }] },
      {
        role: 'user',
        source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_after', placement: 'before-tool-output' },
        content: [{ type: 'text', text: 'DEV:POST' }],
      },
      { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'FINAL' }] },
    ],
    tools: [],
  }, {})
  assert.deepEqual(body.input.map(hookPlacementLabel), [
    'USER:pre',
    'FC:call_before',
    'FCO:call_before:BEFORE',
    'SUMMARY',
    'DEV:CROSS',
    'FC:call_after',
    'DEV:POST',
    'FCO:call_after:AFTER',
    'FINAL',
  ])
})

test('native tool_search_output keeps its source order and anchored context falls back in place', () => {
  const body = buildResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:search' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_ts', name: 'tool_search', arguments: '{"query":"spawn_agent"}' }],
      },
      { role: 'tool', toolCallId: 'call_ts', content: [{ type: 'text', text: 'Available deferred tools: spawn_agent' }] },
      {
        role: 'user',
        source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_ts', placement: 'before-tool-output' },
        content: [{ type: 'text', text: 'DEV:TS' }],
      },
      { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'FINAL' }] },
    ],
    tools: [],
  }, applyCodexTransportDefaults({}))
  assert.deepEqual(body.input.map(hookPlacementLabel), [
    'USER:search',
    'TSC:call_ts',
    'TSO:call_ts',
    'DEV:TS',
    'FINAL',
  ])
})

test('codex-hook-prompt fragments render as one user message with multiple items', () => {
  const body = buildResponsesRequest({
    model: 'm',
    messages: [{
      role: 'user',
      source: {
        kind: 'codex-hook-prompt',
        form: 'instructions',
        fragments: [
          { prompt: 'first', hookRunId: 'stop:0:/tmp/hooks.json' },
          { prompt: 'second <&>', hookRunId: 'stop:1:/tmp/hooks.json' },
        ],
      },
      content: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second <&>' }],
    }],
  }, {})
  assert.equal(body.input.length, 1)
  assert.equal(body.input[0].role, 'user')
  assert.deepEqual(body.input[0].content, [
    { type: 'input_text', text: '<hook_prompt hook_run_id="stop:0:/tmp/hooks.json">first</hook_prompt>' },
    { type: 'input_text', text: '<hook_prompt hook_run_id="stop:1:/tmp/hooks.json">second &lt;&amp;&gt;</hook_prompt>' },
  ])
})

const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const TINY_WAV_BASE64 = 'UklGRkQDAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YSADAACAhoyRk5ORjYeAenRwbW1vc3l/hYuQk5OSjoiBfHVwbW1ucnd+hIqPk5OSj4mDfXZxbmxucXZ9g4mPkpOTj4qEfndybm1tcHV8gYiOkpOTkIuFf3lzb21tcHR6gIeNkZOTkYyGgHp0b21tb3N5gIaMkJOTkY2HgXt1cG1tbnJ4f4SLkJOTko6Jgnx2cW1tbnF3fYOKj5KUko+Kg313cW5tbXF2fIKJjpKTk5CLhH94cm5tbXB1e4GHjZGTk5CMhoB5c29tbW90eoCGjJGTk5GNh4B6dHBtbW9zeX+Fi5CTk5KOiIF8dXBtbW5yd36Eio+Tk5KPiYN9dnFubG5xdn2DiY+Sk5OPioR+d3JubW1wdXyBiI6Sk5OQi4V/eXNvbW1wdHqAh42Rk5ORjIaAenRvbW1vc3mAhoyQk5ORjYeBe3VwbW1ucnh/hIuQk5OSjomCfHZxbW1ucXd9g4qPkpSSj4qDfXdxbm1tcXZ8gomOkpOTkIuEf3hybm1tcHV7gYeNkZOTkIyGgHlzb21tb3R6gIaMkZOTkY2HgHp0cG1tb3N5f4WLkJOTko6IgXx1cG1tbnJ3foSKj5OTko+Jg312cW5sbnF2fYOJj5KTk4+KhH53cm5tbXB1fIGIjpKTk5CLhX95c29tbXB0eoCHjZGTk5GMhoB6dG9tbW9zeYCGjJCTk5GNh4F7dXBtbW5yeH+Ei5CTk5KOiYJ8dnFtbW5xd32Dio+SlJKPioN9d3FubW1xdnyCiY6Sk5OQi4R/eHJubW1wdXuBh42Rk5OQjIaAeXNvbW1vdHqAhoyRk5ORjYeAenRwbW1vc3l/hYuQk5OSjoiBfHVwbW1ucnd+hIqPk5OSj4mDfXZxbmxucXZ9g4mPkpOTj4qEfndybm1tcHV8gYiOkpOTkIuFf3lzb21tcHR6gIeNkZOTkYyGgHp0b21tb3N5gIaMkJOTkY2HgXt1cG1tbnJ4f4SLkJOTko6Jgnx2cW1tbnF3fYOKj5KUko+Kg313cW5tbXF2fIKJjpKTk5CLhH94cm5tbXB1e4GHjZGTk5CMhoB5c29tbW90eg=='

function lowRateWavBase64(frames, shortenRiff = false) {
  const data = Buffer.alloc(frames * 2)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(shortenRiff ? 36 + data.length - 4 : 36 + data.length, 4)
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

function mcpHistoryBody({ model, name, content }) {
  return buildResponsesRequest({
    model,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'run' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name, arguments: '{}' }] },
      { role: 'tool', toolCallId: 'call_1', name, content },
    ],
    tools: [],
  }, {})
}

test('MCP audio history uses duration token estimates, two-pass truncation, and omits before validation', () => {
  const header = 'Wall time: 0.0000 seconds\nOutput:'
  const wav1210 = lowRateWavBase64(1210)
  const wav1199 = lowRateWavBase64(1199)
  const boundary = mcpHistoryBody({
    model: 'gpt-6.3-astra',
    name: 'mcp__mock__audio_duration_boundary',
    content: [
      { type: 'text', text: header },
      { type: 'audio', audioUrl: `data:audio/wav;base64,${wav1210}` },
      { type: 'audio', audioUrl: `data:audio/wav;base64,${wav1199}` },
    ],
  })
  assert.deepEqual(boundary.input[2].output, [
    { type: 'input_text', text: header },
    { type: 'input_audio', audio_url: `data:audio/wav;base64,${wav1199}` },
    { type: 'input_text', text: '[o…6 tokens truncated….]' },
  ])

  const large = Buffer.alloc(60_000, 0x41).toString('base64')
  const omitted = mcpHistoryBody({
    model: 'gpt-6.3-astra',
    name: 'mcp__mock__audio_large_unreadable',
    content: [
      { type: 'text', text: header },
      { type: 'audio', audioUrl: `data:audio/wav;base64,${large}` },
    ],
  })
  assert.deepEqual(omitted.input[2].output, [
    { type: 'input_text', text: header },
    { type: 'input_text', text: '[omitted 1 audio items ...]' },
  ])

  const mixed = mcpHistoryBody({
    model: 'gpt-6.3-astra',
    name: 'mcp__mock__audio_large_mixed',
    content: [
      { type: 'text', text: header },
      { type: 'text', text: 'AUDIO-BEFORE' },
      { type: 'audio', audioUrl: `data:audio/wav;base64,${large}` },
      { type: 'audio', audioUrl: `data:audio/wav;base64,${TINY_WAV_BASE64}` },
      { type: 'text', text: 'AUDIO-AFTER' },
    ],
  })
  assert.deepEqual(mixed.input[2].output, [
    { type: 'input_text', text: header },
    { type: 'input_text', text: 'AUDIO-BEFORE' },
    { type: 'input_audio', audio_url: `data:audio/wav;base64,${TINY_WAV_BASE64}` },
    { type: 'input_text', text: 'AUDIO-AFTER' },
    { type: 'input_text', text: '[omitted 1 audio items ...]' },
  ])

  const largeInvalid = mcpHistoryBody({
    model: 'gpt-6.3-astra',
    name: 'mcp__mock__audio_large_invalid',
    content: [
      { type: 'text', text: header },
      { type: 'audio', audioUrl: `data:audio/wav;base64,${'!'.repeat(60_000)}` },
    ],
  })
  assert.deepEqual(largeInvalid.input[2].output, [
    { type: 'input_text', text: header },
    { type: 'input_text', text: '[omitted 1 audio items ...]' },
  ])
})

test('MCP audio/image preparation matches Codex validation placeholders and size limits', () => {
  assert.equal(estimateToolAudioTokensForHistory(`data:audio/wav;base64,${TINY_WAV_BASE64}`), 1)
  assert.equal(estimateToolAudioTokensForHistory(`data:audio/wav;base64,${lowRateWavBase64(1210)}`), 12_100)
  assert.equal(estimateToolAudioTokensForHistory(`data:audio/wav;base64,${lowRateWavBase64(1199)}`), 11_990)
  assert.equal(estimateToolAudioTokensForHistory(`data:audio/wav;base64,${lowRateWavBase64(1210, true)}`), 12_100)
  const unreadable = `data:audio/wav;base64,${Buffer.from('not audio').toString('base64')}`
  assert.equal(estimateToolAudioTokensForHistory(unreadable), Math.ceil(Buffer.byteLength(unreadable) / 4))

  assert.deepEqual(
    prepareToolAudioForHistory(`data:AUDIO/X-WAV;BASE64,${TINY_WAV_BASE64}`),
    { type: 'audio', audioUrl: `data:audio/wav;base64,${TINY_WAV_BASE64}` },
  )
  for (const bad of [
    'data:audio/wav;base64',
    'data:audio/wav,not-base64',
    'data:audio/wav;base64,',
    `data:audio/wav;base64,${TINY_WAV_BASE64.slice(0, 8)} ${TINY_WAV_BASE64.slice(8)}`,
  ]) {
    assert.deepEqual(prepareToolAudioForHistory(bad), { type: 'text', text: 'audio content omitted because it could not be processed' })
  }
  assert.deepEqual(prepareToolAudioForHistory(`data:audio/aac;base64,${TINY_WAV_BASE64}`), {
    type: 'text',
    text: 'audio content omitted because its format is not supported; use wav, mp3, m4a, webm, or ogg',
  })
  assert.deepEqual(prepareToolAudioForHistory(`data:audio/wav;base64,${'A'.repeat(20)}`, { maxBytes: 10 }), {
    type: 'text',
    text: 'audio content omitted because it exceeded the supported size limit; use a smaller audio file',
  })
  assert.deepEqual(prepareToolAudioForHistory(`data:audio/wav;base64,${Buffer.alloc(12).toString('base64')}`, { maxBytes: 10 }), {
    type: 'text',
    text: 'audio content omitted because it exceeded the supported size limit; use a smaller audio file',
  })

  const pngUrl = `data:image/png;base64,${TINY_PNG_BASE64}`
  assert.deepEqual(prepareToolImageForHistory(`data:IMAGE/PNG;BASE64,${TINY_PNG_BASE64}`), { type: 'image', imageUrl: pngUrl })
  assert.deepEqual(prepareToolImageForHistory(TINY_PNG_BASE64, {}), { type: 'text', text: 'image content omitted because it could not be processed' })
  assert.deepEqual(prepareToolImageForHistory(`data:image/jpeg;base64,${TINY_PNG_BASE64}`), { type: 'image', imageUrl: pngUrl })
  assert.deepEqual(prepareToolImageForHistory('https://example.invalid/image.png'), {
    type: 'text',
    text: 'image content omitted because remote image URLs are not supported',
  })
  assert.deepEqual(prepareToolImageForHistory(`data:image/png;base64,${TINY_PNG_BASE64.slice(0, 8)} ${TINY_PNG_BASE64.slice(8)}`), {
    type: 'text',
    text: 'image content omitted because it could not be processed',
  })
  assert.deepEqual(prepareToolImageForHistory(`data:image/png;base64,${'A'.repeat(20)}`, { maxBytes: 10 }), {
    type: 'text',
    text: 'image content omitted because it exceeded the supported size limit; use a smaller image',
  })
  assert.deepEqual(prepareToolImageForHistory(`data:image/png;base64,${Buffer.alloc(12).toString('base64')}`, { maxBytes: 10 }), {
    type: 'text',
    text: 'image content omitted because it exceeded the supported size limit; use a smaller image',
  })
})

test('MCP image history resolves codex/imageDetail per model and applies unified budget rules', () => {
  const header = 'Wall time: 0.0000 seconds\nOutput:'
  const url = `data:image/png;base64,${TINY_PNG_BASE64}`
  const content = [
    { type: 'text', text: header },
    { type: 'image', dataUrl: url, detail: 'low' },
    { type: 'image', dataUrl: url, detail: 'auto' },
    { type: 'image', dataUrl: url, detail: 'high' },
    { type: 'image', dataUrl: url, detail: 'original' },
    { type: 'image', dataUrl: url },
  ]
  const unknown = mcpHistoryBody({ model: 'deepseek-v4.1-flash', name: 'mcp__mock__image_detail_variants', content })
  assert.deepEqual(unknown.input[2].output, [
    { type: 'input_text', text: header },
    { type: 'input_text', text: "image content omitted because detail 'low' is not supported; use 'high', 'original', or 'auto'" },
    { type: 'input_image', image_url: url, detail: 'auto' },
    { type: 'input_image', image_url: url, detail: 'high' },
    { type: 'input_image', image_url: url, detail: 'high' },
    { type: 'input_image', image_url: url, detail: 'high' },
  ])
  const classic = mcpHistoryBody({ model: 'gpt-5.5', name: 'mcp__mock__image_detail_variants', content })
  assert.deepEqual(classic.input[2].output, [
    { type: 'input_text', text: header },
    ...Array.from({ length: 5 }, () => ({ type: 'input_image', image_url: url, detail: 'original' })),
  ])
  const rlite = mcpHistoryBody({ model: 'gpt-6.3-astra', name: 'mcp__mock__image_detail_variants', content })
  assert.deepEqual(rlite.input[2].output, [
    { type: 'input_text', text: header },
    ...Array.from({ length: 5 }, () => ({ type: 'input_image', image_url: url })),
  ])
})

const ROUND8_METADATA_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAYAAAB/qH1jAAABP2lDQ1BpY2MAABiVfZC/SwJxGMY/11WWWA05NBQcJU0FUUtTgYZOEfgj1Kbz/FGgdt33QprLoaloiEZrCaLZxhz6A4KgIQqirdWghpKLrw5aUM/yfnh4Xt6XB5TnvFEQ3RoUirYVDvm1eCKpuV5Q8dLPIGO6IczlSDAKIPSSMGwrzw+936PIeTe9rhfTO6/Xq8kFpbo7UY4FP1Yu+F/udEYYwBfgM0zLBkUDxku2KXkJ8BrrehqUODBlxRNJUPakn2vxieRUiy8lW9FwAJQaoOU6ONXBhfy2vCslv/dkirEI0AeMIggTwv9HpreZCRBgBmRfv3sQ2bnZ1pZnEXqeHOdtElyH0DhynM9Tx2mcgfoIta32/mYF5uugHrS91DFc7cPIQ9vzVWCoDNUbU7f0pqUCXdkNqJ/DQAKGb8G99g3j4l+x2lMbhgAAAMhlWElmSUkqAAgAAAAHAA4BAgAHAAAAcgAAABIBAwABAAAABgAAABoBBQABAAAAYgAAABsBBQABAAAAagAAACgBAwABAAAAAgAAABMCAwABAAAAAQAAAGmHBAABAAAAegAAAAAAAAA4YwAA6AMAADhjAADoAwAAUjhNRVRBAAAGAACQBwAEAAAAMDIxMAGRBwAEAAAAAQIDAACgBwAEAAAAMDEwMAGgAwABAAAA//8AAAKgBAABAAAABAAAAAOgBAABAAAAAgAAAAAAAACKT6IQAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEklEQVQImWP4z8DwHxkzoAsAAA8hD/E58b5bAAAAAElFTkSuQmCC'
const ROUND8_GIF_BASE64 = 'R0lGODlhAgACAIAAAExpcf8AACH5BAUAAAAALAAAAAACAAIAAAICjFMAOw=='
const ROUND8_OGG_1199_BASE64 = 'T2dnUwACAAAAAAAAAAB4VjQSAAAAAKXi7EYBE09wdXNIZWFkAQEAAIC7AAAAAABPZ2dTAAAAAAAAAAAAAHhWNBIBAAAAIaSoNAEQT3B1c1RhZ3MAAAAAAAAAAE9nZ1MABIAsbgMAAAAAeFY0EgIAAADyy7hCAQP8//4='
const ROUND8_OGG_1200_BASE64 = 'T2dnUwACAAAAAAAAAAB4VjQSAAAAACaS91UBE09wdXNIZWFkAQEAAAAAu4AAAABPZ2dTAAAAAAAAAAAAAHhWNBIBAAAAIaSoNAEQT3B1c1RhZ3MAAAAAAAAAAE9nZ1MABADobgMAAAAAeFY0EgIAAAAyCVt4AQP8//4='
const ROUND8_MP4_1200_BASE64 = 'AAAAHGZ0eXBpc29tAAACAGlzb21pc28ybXA0MQAAAiltb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAAPoABJPgAABAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAABtXRyYWsAAABcdGtoZAAAAAcAAAAAAAAAAAAAAAEAAAAAABJPgAAAAAAAAAAAAAAAAAEAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAVFtZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAAAPoABJPgFXEAAAAAAAtaGRscgAAAAAAAAAAc291bgAAAAAAAAAAAAAAAFNvdW5kSGFuZGxlcgAAAAD8bWluZgAAABBzbWhkAAAAAAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAADAc3RibAAAAFhzdHNkAAAAAAAAAAEAAABIbXA0YQAAAAAAAAABAAAAAAAAAAAAAgAQAAAAAKxEAAAAAAAkZXNkcwAAAAADFgABAAQRQBUAAAAAAAAAAAAAAAUCEhAAAAAYc3R0cwAAAAAAAAABAAAAAQAAAAAAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAEAAAABAAAAGHN0c3oAAAAAAAAAAAAAAAEAAAAAAAAAFHN0Y28AAAAAAAAAAQAAAAA='
const ROUND8_WEBM_1200_BASE64 = 'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQRChYECGFOAZ+YVSalmkirXsYMPQkBEiYhBMk+AAAAAABZUrmu5rrfXgQFzxYEBg4EChoZBX09QVVNjopNPcHVzSGVhZAEBAAAAALuAAAAA4Y21iEDncAAAAAAAn4EBH0O2dYzngQCjh4EAAAD8//4='

function testCrc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
  }
  return (crc ^ 0xffffffff) >>> 0
}

function testPngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  out.write(type, 4, 'ascii')
  data.copy(out, 8)
  out.writeUInt32BE(testCrc32(out.subarray(4, 8 + data.length)), 8 + data.length)
  return out
}

function solidPngBase64(width, height) {
  const row = Buffer.alloc(1 + width * 4)
  for (let x = 0; x < width; x += 1) {
    row[1 + x * 4] = 0x12
    row[2 + x * 4] = 0x34
    row[3 + x * 4] = 0x56
    row[4 + x * 4] = 0xff
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row))
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    testPngChunk('IHDR', ihdr),
    testPngChunk('IDAT', deflateSync(raw, { level: 9 })),
    testPngChunk('IEND', Buffer.alloc(0)),
  ]).toString('base64')
}

function mp3Fixture() {
  const header = (0xffe00000 | (1 << 17) | (1 << 16) | (1 << 12) | (2 << 10)) >>> 0
  const frame = Buffer.alloc(72)
  frame.writeUInt32BE(header, 0)
  return Buffer.concat(Array.from({ length: 140 }, () => frame))
}

test('image history validates real payloads, preserves metadata, and approximates official resizes', () => {
  assert.deepEqual(promptImageOutputDimensions(2048, 2048, HIGH_DETAIL_LIMITS), [1600, 1600])
  assert.deepEqual(promptImageOutputDimensions(7000, 100, ORIGINAL_DETAIL_LIMITS), [6000, 86])
  assert.deepEqual(promptImageOutputDimensions(7000, 100, HIGH_DETAIL_LIMITS), [2048, 29])
  assert.deepEqual(promptImageOutputDimensions(2048, 2048, ORIGINAL_DETAIL_LIMITS), [2048, 2048])

  const pngSize = `data:image/png;base64,${solidPngBase64(2048, 2048)}`
  const original = prepareToolImageForHistory(pngSize, { resizeLimits: ORIGINAL_DETAIL_LIMITS })
  assert.equal(original.type, 'image')
  assert.equal(original.imageUrl, pngSize)

  const hasSharp = resolveHostPackageEntry('sharp') !== undefined
  const gifUrl = `data:image/gif;base64,${ROUND8_GIF_BASE64}`
  const gif = prepareToolImageForHistory(gifUrl)
  assert.equal(gif.type, 'image')
  if (hasSharp) {
    const gifBytes = Buffer.from(gif.imageUrl.split(',')[1], 'base64')
    assert.deepEqual(inspectImageBytes(gifBytes), { format: 'png', mime: 'image/png', width: 2, height: 2 })
  } else {
    assert.equal(gif.imageUrl, gifUrl)
  }
  if (hasSharp) {
    const high = prepareToolImageForHistory(pngSize, { resizeLimits: HIGH_DETAIL_LIMITS })
    assert.equal(high.type, 'image')
    const highBytes = Buffer.from(high.imageUrl.split(',')[1], 'base64')
    assert.deepEqual(inspectImageBytes(highBytes), { format: 'png', mime: 'image/png', width: 1600, height: 1600 })
    const wide = prepareToolImageForHistory(`data:image/png;base64,${solidPngBase64(7000, 100)}`, { resizeLimits: ORIGINAL_DETAIL_LIMITS })
    assert.equal(wide.type, 'image')
    assert.deepEqual(
      inspectImageBytes(Buffer.from(wide.imageUrl.split(',')[1], 'base64')),
      { format: 'png', mime: 'image/png', width: 6000, height: 86 },
    )
  }

  // BMP/TIFF are unsupported by the official image crate feature set; corrupt
  // payloads also become the processing placeholder.
  for (const [data, mime] of [
    ['Qk1GAAAAAAAAADYAAAAoAAAAAgAAAAIAAAABABgAAAAAABAAAAATCwAAEwsAAAAAAAAAAAAAAP8AAP8AAAAA/wAA/wAAAA==', 'image/bmp'],
    ['SUkqADYAAAD/2P/AABEIAAIAAgMBIgACEQEDEQH/2gAMAwEAAhEDEQA/APnuiiiv6RPHP//ZEQAAAQMAAQAAAAIAAAABAQMAAQAAAAIAAAACAQMAAwAAABgBAAADAQMAAQAAAAcAAAAGAQMAAQAAAAYAAAARAQQAAQAAAAgAAAASAQMAAQAAAAEAAAAVAQMAAQAAAAMAAAAWAQMAAQAAAAABAAAXAQQAAQAAAC4AAAAaAQUAAQAAAAgBAAAbAQUAAQAAABABAAAcAQMAAQAAAAEAAAAoAQMAAQAAAAIAAABTAQMAAwAAAB4BAABbAQcAPgIAAFQBAAAUAgUABgAAACQBAAAAAAAAMzPLAAAACAAzM8sAAAAIAAgACAAIAAEAAQABAAAAAAABAAAA/wAAAAEAAACAAAAAAQAAAP8AAAABAAAAgAAAAAEAAAD/AAAAAQAAAP/Y/9sAQwAGBAUGBQQGBgUGBwcGCAoQCgoJCQoUDg8MEBcUGBgXFBYWGh0lHxobIxwWFiAsICMmJykqKRkfLTAtKDAlKCko/9sAQwEHBwcKCAoTCgoTKBoWGigoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgo/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9k=', 'image/tiff'],
    ['iVBORw0KGgpiYWQ=', 'image/png'],
    ['iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB', 'image/png'],
    ['aGVsbG8=', 'image/png'],
  ]) {
    assert.deepEqual(
      prepareToolImageForHistory(`data:${mime};base64,${data}`),
      { type: 'text', text: 'image content omitted because it could not be processed' },
    )
  }
  // Legacy base64 payload bound is the same 1 GiB limit as decoded bytes.
  assert.deepEqual(prepareToolImageForHistory(`data:image/png;base64,${ROUND8_METADATA_PNG_BASE64}`, { maxBytes: 100 }), {
    type: 'text',
    text: 'image content omitted because it exceeded the supported size limit; use a smaller image',
  })
  assert.deepEqual(
    prepareToolImageForHistory(`data:image/png;base64,${ROUND8_METADATA_PNG_BASE64}`),
    { type: 'image', imageUrl: `data:image/png;base64,${ROUND8_METADATA_PNG_BASE64}` },
  )
})

test('compressed audio duration probes match official MP3 and Ogg token boundaries', () => {
  assert.equal(estimateCompressedAudioTokens('audio/mpeg', mp3Fixture()), 101)
  assert.equal(estimateCompressedAudioTokens('audio/ogg', Buffer.from(ROUND8_OGG_1199_BASE64, 'base64')), 11_990)
  assert.equal(estimateCompressedAudioTokens('audio/ogg', Buffer.from(ROUND8_OGG_1200_BASE64, 'base64')), 12_000)
  // Round-8 minimal fixtures lacked an sl config descriptor / required
  // MuxingApp+WritingApp; the official demuxer falls back to encoded size.
  assert.equal(estimateCompressedAudioTokens('audio/mp4', Buffer.from(ROUND8_MP4_1200_BASE64, 'base64')), undefined)
  assert.equal(estimateCompressedAudioTokens('audio/webm', Buffer.from(ROUND8_WEBM_1200_BASE64, 'base64')), undefined)
  assert.equal(estimateCompressedAudioTokens('audio/mpeg', Buffer.from('not an mp3')), undefined)
  assert.equal(estimateCompressedAudioTokens('audio/ogg', Buffer.from('not an ogg')), undefined)
  const invalid = `data:audio/mpeg;base64,${Buffer.from('not an mp3').toString('base64')}`
  assert.equal(estimateToolAudioTokensForHistory(invalid), Math.ceil(Buffer.byteLength(invalid) / 4))
})

test('partial batch outputs keep the whole contiguous hook block in source order', () => {
  for (const [resultCall, expected] of [
    ['call_a', [
      'USER:partial',
      'FC:call_a',
      'FC:call_b',
      'FCO:call_a:A',
      'DEV:ctxA',
      'DEV:ctxB',
      'FINAL',
    ]],
    ['call_b', [
      'USER:partial',
      'FC:call_a',
      'FC:call_b',
      'FCO:call_b:B',
      'DEV:ctxA',
      'DEV:ctxB',
      'FINAL',
    ]],
  ]) {
    const body = buildResponsesRequest({
      model: 'm',
      messages: [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:partial' }] },
        {
          role: 'assistant',
          source: { kind: 'model' },
          content: [
            { type: 'tool-call', id: 'call_a', name: 'exec_command', arguments: '{"cmd":"echo a"}' },
            { type: 'tool-call', id: 'call_b', name: 'exec_command', arguments: '{"cmd":"echo b"}' },
          ],
        },
        { role: 'tool', toolCallId: resultCall, content: [{ type: 'text', text: resultCall === 'call_a' ? 'A' : 'B' }] },
        {
          role: 'user',
          source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_a', placement: 'before-tool-output' },
          content: [{ type: 'text', text: 'DEV:ctxA' }],
        },
        {
          role: 'user',
          source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_b', placement: 'before-tool-output' },
          content: [{ type: 'text', text: 'DEV:ctxB' }],
        },
        { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'FINAL' }] },
      ],
      tools: [],
    }, {})
    assert.deepEqual(body.input.map(hookPlacementLabel), expected, resultCall)
  }
})

test('a newer assistant tool batch is the only rebinding target for delayed hook contexts', () => {
  for (const secondHasOutput of [false, true]) {
    const messages = [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:old-batch' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_a', name: 'exec_command', arguments: '{"cmd":"echo a"}' }],
      },
      { role: 'tool', toolCallId: 'call_a', content: [{ type: 'text', text: 'A' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_b', name: 'exec_command', arguments: '{"cmd":"echo b"}' }],
      },
      ...(secondHasOutput
        ? [{ role: 'tool', toolCallId: 'call_b', content: [{ type: 'text', text: 'B' }] }]
        : []),
      {
        role: 'user',
        source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_a', placement: 'before-tool-output' },
        content: [{ type: 'text', text: 'DEV:LATE-A' }],
      },
      { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'FINAL' }] },
    ]
    const body = buildResponsesRequest({ model: 'm', messages, tools: [] }, {})
    const expected = secondHasOutput
      ? [
        'USER:old-batch',
        'FC:call_a',
        'FCO:call_a:A',
        'FC:call_b',
        'FCO:call_b:B',
        'DEV:LATE-A',
        'FINAL',
      ]
      : [
        'USER:old-batch',
        'FC:call_a',
        'FCO:call_a:A',
        'FC:call_b',
        'DEV:LATE-A',
        'FINAL',
      ]
    assert.deepEqual(body.input.map(hookPlacementLabel), expected, String(secondHasOutput))
  }
})

test('steer user input in the same claim batch keeps following hooks bound to the previous batch', () => {
  const body = buildResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:one' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_steer', name: 'exec_command', arguments: '{"cmd":"echo s"}' }],
      },
      { role: 'tool', toolCallId: 'call_steer', content: [{ type: 'text', text: 'S' }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:steer' }] },
      {
        role: 'user',
        source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_steer', placement: 'before-tool-output' },
        content: [{ type: 'text', text: 'DEV:PRE' }],
      },
      {
        role: 'user',
        source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_steer', placement: 'before-tool-output' },
        content: [{ type: 'text', text: 'DEV:POST' }],
      },
      { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'FINAL' }] },
    ],
    tools: [],
  }, {})
  assert.deepEqual(body.input.map(hookPlacementLabel), [
    'USER:one',
    'FC:call_steer',
    'DEV:PRE',
    'DEV:POST',
    'FCO:call_steer:S',
    'USER:steer',
    'FINAL',
  ])
})

test('a new-turn assistant message prevents late hooks from rebinding to the previous batch', () => {
  const body = buildResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:one' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_old', name: 'exec_command', arguments: '{"cmd":"echo old"}' }],
      },
      { role: 'tool', toolCallId: 'call_old', content: [{ type: 'text', text: 'OLD' }] },
      { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'ASST:one' }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:two' }] },
      { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'ASST:two' }] },
      {
        role: 'user',
        source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_old', placement: 'before-tool-output' },
        content: [{ type: 'text', text: 'DEV:LATE-OLD' }],
      },
      { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'ASST:three' }] },
    ],
    tools: [],
  }, {})
  assert.deepEqual(body.input.map(hookPlacementLabel), [
    'USER:one',
    'FC:call_old',
    'FCO:call_old:OLD',
    'ASST:one',
    'USER:two',
    'ASST:two',
    'DEV:LATE-OLD',
    'ASST:three',
  ])
})

test('hook projection does not cross an intervening non-hook developer message', () => {
  const afterOutput = buildResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:barrier' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [
          { type: 'tool-call', id: 'call_a', name: 'exec_command', arguments: '{"cmd":"echo a"}' },
          { type: 'tool-call', id: 'call_b', name: 'exec_command', arguments: '{"cmd":"echo b"}' },
        ],
      },
      { role: 'tool', toolCallId: 'call_a', content: [{ type: 'text', text: 'A' }] },
      { role: 'tool', toolCallId: 'call_b', content: [{ type: 'text', text: 'B' }] },
      {
        role: 'user',
        source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_a', placement: 'before-tool-output' },
        content: [{ type: 'text', text: 'DEV:ctxA' }],
      },
      { role: 'developer', content: [{ type: 'text', text: 'ORDINARY' }] },
      {
        role: 'user',
        source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_b', placement: 'before-tool-output' },
        content: [{ type: 'text', text: 'DEV:ctxB' }],
      },
      { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'FINAL' }] },
    ],
    tools: [],
  }, {})
  assert.deepEqual(afterOutput.input.map(hookPlacementLabel), [
    'USER:barrier',
    'FC:call_a',
    'FC:call_b',
    'DEV:ctxA',
    'FCO:call_a:A',
    'FCO:call_b:B',
    'ORDINARY',
    'DEV:ctxB',
    'FINAL',
  ])

  const beforeOutput = buildResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:barrier-before' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [
          { type: 'tool-call', id: 'call_a', name: 'exec_command', arguments: '{"cmd":"echo a"}' },
          { type: 'tool-call', id: 'call_b', name: 'exec_command', arguments: '{"cmd":"echo b"}' },
        ],
      },
      {
        role: 'user',
        source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_a', placement: 'before-tool-output' },
        content: [{ type: 'text', text: 'DEV:ctxA' }],
      },
      { role: 'developer', content: [{ type: 'text', text: 'ORDINARY' }] },
      {
        role: 'user',
        source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_b', placement: 'before-tool-output' },
        content: [{ type: 'text', text: 'DEV:ctxB' }],
      },
      { role: 'tool', toolCallId: 'call_a', content: [{ type: 'text', text: 'A' }] },
      { role: 'tool', toolCallId: 'call_b', content: [{ type: 'text', text: 'B' }] },
      { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'FINAL' }] },
    ],
    tools: [],
  }, {})
  assert.deepEqual(beforeOutput.input.map(hookPlacementLabel), [
    'USER:barrier-before',
    'FC:call_a',
    'FC:call_b',
    'DEV:ctxA',
    'ORDINARY',
    'DEV:ctxB',
    'FCO:call_a:A',
    'FCO:call_b:B',
    'FINAL',
  ])
})

test('Code Mode notify and goal outputs stay attached to their own batch output while hooks move before the first primary output', async () => {
  const { rememberCodeModeNotification } = await import('../src/code-mode-notify.js')
  const sessionId = 'sess-hook-batch-notify'
  rememberCodeModeNotification(sessionId, 'call_n_a', 'NOTIFY-A')
  rememberCodeModeNotification(sessionId, 'call_n_b', 'NOTIFY-B')
  const body = buildResponsesRequest({
    model: 'gpt-6.3-astra',
    sessionId,
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:notify' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [
          { type: 'tool-call', id: 'call_n_a', name: 'exec', arguments: '{"input":"notify(\\"NOTIFY-A\\")"}' },
          { type: 'tool-call', id: 'call_n_b', name: 'exec', arguments: '{"input":"notify(\\"NOTIFY-B\\")"}' },
        ],
      },
      {
        role: 'tool',
        source: { kind: 'tool', callId: 'call_n_a' },
        toolCallId: 'call_n_a',
        content: [
          { type: 'text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' },
          { type: 'text', text: 'A' },
        ],
      },
      {
        role: 'tool',
        source: { kind: 'tool', callId: 'call_n_b' },
        toolCallId: 'call_n_b',
        content: [
          { type: 'text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' },
          { type: 'text', text: 'B' },
        ],
      },
      {
        role: 'user',
        source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_n_a', placement: 'before-tool-output' },
        content: [{ type: 'text', text: 'DEV:A' }],
      },
      {
        role: 'user',
        source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_n_b', placement: 'before-tool-output' },
        content: [{ type: 'text', text: 'DEV:B' }],
      },
      { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'FINAL' }] },
    ],
    tools: [],
  }, { freeformApplyPatch: true, toolSearchCall: true })
  const outputs = body.input.filter((item) => item.type === 'custom_tool_call_output')
  assert.deepEqual(outputs.map((item) => item.name === 'exec' ? `N:${item.output}` : `O:${item.call_id}`), [
    'O:call_n_a',
    'N:NOTIFY-A',
    'O:call_n_b',
    'N:NOTIFY-B',
  ])
  const hookIndex = body.input.findIndex((item) => item.type === 'message' && item.content?.[0]?.text === 'DEV:B')
  const firstOutputIndex = body.input.findIndex((item) => item.type === 'custom_tool_call_output')
  assert.ok(hookIndex >= 0 && hookIndex < firstOutputIndex)
})

test('streamResponses passes session turn events into cross-turn hook batch scoping', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  let captured
  globalThis.fetch = async (_url, init) => {
    captured = JSON.parse(init.body)
    return sseResponse([
      {
        type: 'response.completed',
        response: {
          id: 'r-turn-scope',
          status: 'completed',
          output: [],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        },
      },
    ])
  }
  const hookMessage = {
    id: 'h-late',
    role: 'user',
    source: {
      kind: 'codex-hook',
      form: 'instructions',
      toolUseId: 'call_A',
      placement: 'before-tool-output',
    },
    content: [{ type: 'text', text: 'DEV:LATE-A' }],
  }
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    {
      seq: 1,
      type: 'user/message',
      data: {
        id: 'u-one',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'USER:one' }],
      },
    },
    {
      seq: 2,
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: {
          id: 'a1',
          content: [{ type: 'tool-call', id: 'call_A', name: 'exec_command', arguments: '{"cmd":"echo A"}' }],
        },
      },
    },
    {
      seq: 3,
      type: 'tool/result',
      data: {
        turn: 1,
        step: 1,
        message: {
          id: 't-A',
          role: 'tool',
          toolCallId: 'call_A',
          content: [{ type: 'text', text: 'A' }],
        },
      },
    },
    { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } },
    { seq: 5, type: 'turn/start', data: { turn: 2 } },
    {
      seq: 6,
      type: 'user/message',
      data: {
        id: 'u-two',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'USER:two' }],
      },
    },
    { seq: 7, type: 'user/message', data: hookMessage },
    {
      seq: 8,
      type: 'assistant/message',
      data: { turn: 2, step: 1, message: { id: 'a2', content: [{ type: 'text', text: 'FINAL' }] } },
    },
    { seq: 9, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  ]
  const session = {
    id: 'sess-turn-scope',
    header: { id: 'sess-turn-scope' },
    snapshotEvents: () => events,
    requestContext: () => ({ model: 'gpt-5.5', provider: 'mock' }),
    requestHeader: () => ({ config: { provider: 'mock', model: 'gpt-5.5' }, tools: [] }),
  }
  const ctx = {
    get(name) {
      if (name === 'sessions') {
        return { get: (id) => (id === 'sess-turn-scope' ? session : undefined) }
      }
      return undefined
    },
  }
  try {
    for await (const _ of streamResponses(ctx, {
      model: 'gpt-5.5',
      sessionId: 'sess-turn-scope',
      messages: [
        { id: 'u-one', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:one' }] },
        {
          id: 'a1',
          role: 'assistant',
          source: { kind: 'model' },
          content: [{ type: 'tool-call', id: 'call_A', name: 'exec_command', arguments: '{"cmd":"echo A"}' }],
        },
        { role: 'tool', toolCallId: 'call_A', content: [{ type: 'text', text: 'A' }] },
        { id: 'u-two', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:two' }] },
        hookMessage,
        { id: 'a2', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'FINAL' }] },
      ],
      tools: [],
    }, {
      baseURL: 'http://mock.invalid/v1',
      apiKeyEnv: 'WBCN_API_KEY',
    })) { /* drain */ }
    assert.deepEqual(captured.input.map(hookPlacementLabel), [
      'USER:one',
      'FC:call_A',
      'FCO:call_A:A',
      'USER:two',
      'DEV:LATE-A',
      'FINAL',
    ])
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('plain hook batch projects hooks before outputs and steer before post-tool context', () => {
  const messages = () => [
    { id: 'u-run', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:run' }] },
    {
      id: 'a1',
      role: 'assistant',
      source: { kind: 'model' },
      content: [
        { type: 'tool-call', id: 'call_A', name: 'exec_command', arguments: '{"cmd":"echo A"}' },
        { type: 'tool-call', id: 'call_B', name: 'exec_command', arguments: '{"cmd":"echo B"}' },
      ],
    },
    { role: 'tool', toolCallId: 'call_A', content: [{ type: 'text', text: 'A-OUT' }] },
    { role: 'tool', toolCallId: 'call_B', content: [{ type: 'text', text: 'B-OUT' }] },
    { id: 'ctx-1', role: 'user', source: { kind: 'codex-context' }, content: [{ type: 'text', text: 'AGENTS+ENV' }] },
    { id: 'u-interject', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:INTERJECT' }] },
    {
      id: 'h-a',
      role: 'user',
      source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_A', placement: 'before-tool-output' },
      content: [{ type: 'text', text: 'DEV:HOOK-A' }],
    },
    {
      id: 'h-b',
      role: 'user',
      source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_B', placement: 'before-tool-output' },
      content: [{ type: 'text', text: 'DEV:HOOK-B' }],
    },
    { id: 'synth-skills', role: 'user', source: { kind: 'codex-skills' }, content: [{ type: 'text', text: 'SKILLS' }] },
    { id: 'a2', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'FINAL' }] },
  ]
  const expectedBase = [
    'USER:run',
    'FC:call_A',
    'FC:call_B',
    'DEV:HOOK-A',
    'DEV:HOOK-B',
    'FCO:call_A:A-OUT',
    'FCO:call_B:B-OUT',
  ]
  const expectedWithoutEvents = [
    ...expectedBase,
    'AGENTS+ENV',
    'USER:INTERJECT',
    'FINAL',
  ]
  const expectedWithEvents = [
    ...expectedBase,
    'USER:INTERJECT',
    'AGENTS+ENV',
    'FINAL',
  ]
  const withoutEvents = buildResponsesRequest({
    model: 'm',
    sessionId: 'sess-plain-hook-order',
    messages: messages(),
    tools: [],
  }, {})
  assert.deepEqual(withoutEvents.input.map(hookPlacementLabel), expectedWithoutEvents)

  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    {
      seq: 1,
      type: 'user/message',
      data: { id: 'u-run', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:run' }] },
    },
    {
      seq: 2,
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: {
          id: 'a1',
          content: [
            { type: 'tool-call', id: 'call_A', name: 'exec_command', arguments: '{"cmd":"echo A"}' },
            { type: 'tool-call', id: 'call_B', name: 'exec_command', arguments: '{"cmd":"echo B"}' },
          ],
        },
      },
    },
    {
      seq: 3,
      type: 'tool/result',
      data: { turn: 1, step: 1, message: { id: 't-A', role: 'tool', toolCallId: 'call_A', content: [{ type: 'text', text: 'A-OUT' }] } },
    },
    {
      seq: 4,
      type: 'tool/result',
      data: { turn: 1, step: 1, message: { id: 't-B', role: 'tool', toolCallId: 'call_B', content: [{ type: 'text', text: 'B-OUT' }] } },
    },
    {
      seq: 5,
      type: 'user/message',
      data: { id: 'ctx-1', role: 'user', source: { kind: 'codex-context' }, content: [{ type: 'text', text: 'AGENTS+ENV' }] },
    },
    {
      seq: 6,
      type: 'user/message',
      data: { id: 'u-interject', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:INTERJECT' }] },
    },
    {
      seq: 7,
      type: 'user/message',
      data: {
        id: 'h-a',
        role: 'user',
        source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_A', placement: 'before-tool-output' },
        content: [{ type: 'text', text: 'DEV:HOOK-A' }],
      },
    },
    {
      seq: 8,
      type: 'user/message',
      data: {
        id: 'h-b',
        role: 'user',
        source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_B', placement: 'before-tool-output' },
        content: [{ type: 'text', text: 'DEV:HOOK-B' }],
      },
    },
    {
      seq: 9,
      type: 'user/message',
      data: { id: 'synth-skills', role: 'user', source: { kind: 'codex-skills' }, content: [{ type: 'text', text: 'SKILLS' }] },
    },
    {
      seq: 10,
      type: 'assistant/message',
      data: { turn: 1, step: 2, message: { id: 'a2', content: [{ type: 'text', text: 'FINAL' }] } },
    },
    { seq: 11, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const withEvents = buildResponsesRequest({
    model: 'm',
    sessionId: 'sess-plain-hook-order',
    messages: messages(),
    tools: [],
  }, { __sessionTurnEvents: events })
  assert.deepEqual(withEvents.input.map(hookPlacementLabel), expectedWithEvents)
})

test('plain-hooks-before-outputs-with-model-instructions', () => {
  const modelInstructions = '<model_instructions>The current model is gpt-6.2-astra</model_instructions>'
  const anchored = (text, toolUseId) => ({
    role: 'user',
    source: { kind: 'codex-hook', form: 'instructions', toolUseId, placement: 'before-tool-output' },
    content: [{ type: 'text', text }],
  })
  const messages = () => [
    { id: 'u-run', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:run' }] },
    {
      id: 'a1',
      role: 'assistant',
      source: { kind: 'model' },
      content: [
        { type: 'tool-call', id: 'call_A', name: 'exec_command', arguments: '{"cmd":"echo A"}' },
        { type: 'tool-call', id: 'call_B', name: 'exec_command', arguments: '{"cmd":"echo B"}' },
      ],
    },
    { role: 'tool', toolCallId: 'call_A', content: [{ type: 'text', text: 'A-OUT' }] },
    { role: 'tool', toolCallId: 'call_B', content: [{ type: 'text', text: 'B-OUT' }] },
    {
      id: 'switch-1',
      role: 'user',
      source: { kind: 'codex-model-switch', form: 'world-state' },
      content: [{ type: 'text', text: modelInstructions }],
    },
    { id: 'ctx-1', role: 'user', source: { kind: 'codex-context' }, content: [{ type: 'text', text: 'AGENTS/env' }] },
    { id: 'u-interject', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'INTERJECTION-1' }] },
    { ...anchored('PRE-A', 'call_A'), id: 'h-pre-a' },
    { ...anchored('PRE-B', 'call_B'), id: 'h-pre-b' },
    { ...anchored('POST-A', 'call_A'), id: 'h-post-a' },
    { ...anchored('POST-B', 'call_B'), id: 'h-post-b' },
  ]
  const expectedBase = [
    'USER:run',
    'FC:call_A',
    'FC:call_B',
    'PRE-A',
    'PRE-B',
    'POST-A',
    'POST-B',
    'FCO:call_A:A-OUT',
    'FCO:call_B:B-OUT',
  ]
  const body = buildResponsesRequest({ model: 'm', messages: messages(), tools: [] }, {})
  assert.deepEqual(body.input.map(hookPlacementLabel), [
    ...expectedBase,
    modelInstructions,
    'AGENTS/env',
    'INTERJECTION-1',
  ])

  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', data: { id: 'u-run', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:run' }] } },
    {
      seq: 2,
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: {
          id: 'a1',
          content: [
            { type: 'tool-call', id: 'call_A', name: 'exec_command', arguments: '{"cmd":"echo A"}' },
            { type: 'tool-call', id: 'call_B', name: 'exec_command', arguments: '{"cmd":"echo B"}' },
          ],
        },
      },
    },
    { seq: 3, type: 'user/message', data: { id: 'ctx-1', role: 'user', source: { kind: 'codex-context' }, content: [{ type: 'text', text: 'AGENTS/env' }] } },
    { seq: 4, type: 'user/message', data: { id: 'u-interject', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'INTERJECTION-1' }] } },
    { seq: 5, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const withEvents = buildResponsesRequest({ model: 'm', messages: messages(), tools: [] }, { __sessionTurnEvents: events })
  assert.deepEqual(withEvents.input.map(hookPlacementLabel), [
    ...expectedBase,
    'INTERJECTION-1',
    modelInstructions,
    'AGENTS/env',
  ])
})

test('fork child ignores inherited parent agent-message and anchors NEW_TASK to the real child task', () => {
  const parentId = 'fork-old-relay-parent'
  const childId = 'fork-old-relay-child'
  try {
    rememberRequestInput(parentId, [
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'BASE' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'PARENT_Q' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'PARENT_ANS' }] },
    ])
    rememberResponseToolItems(parentId, [{
      type: 'function_call',
      id: 'fc_spawn',
      call_id: 'call_spawn_1',
      name: 'spawn_agent',
      namespace: 'collaboration',
      arguments: '{"task_name":"worker","message":"REAL_CHILD_TASK"}',
      status: 'completed',
    }])
    captureChildForkSnapshot({
      childId,
      parentSessionId: parentId,
      callId: 'call_spawn_1',
      taskName: 'worker',
      taskPath: '/root/worker',
      message: 'REAL_CHILD_TASK',
      authorPath: '/root',
      fork: true,
    })
    const events = [
      { seq: 0, type: 'turn/start', data: { turn: 1 } },
      {
        seq: 1,
        type: 'user/message',
        data: { id: 'parent-user', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'PARENT_Q' }] },
      },
      {
        seq: 2,
        type: 'assistant/message',
        data: { turn: 1, step: 1, message: { id: 'parent-assistant', content: [{ type: 'text', text: 'PARENT_ANS' }] } },
      },
      {
        seq: 3,
        type: 'user/message',
        data: {
          id: 'old-parent-msg',
          role: 'user',
          source: { kind: 'agent-message', form: 'relay', senderSessionId: 'other-session' },
          content: [{ type: 'text', text: 'Agent other sent a message: ' }, { type: 'text', text: 'OLD-PARENT-MSG' }],
        },
      },
      { seq: 4, type: 'session/end-seed', data: { inherited: true } },
      { seq: 5, type: 'turn/start', data: { turn: 2 } },
      {
        seq: 6,
        type: 'user/message',
        data: {
          id: 'child-task',
          role: 'user',
          source: { kind: 'agent-message', form: 'relay', senderSessionId: parentId },
          content: [{ type: 'text', text: 'Agent lead sent a message: ' }, { type: 'text', text: 'REAL_CHILD_TASK' }],
        },
      },
    ]
    const body = buildResponsesRequest({
      model: 'gpt-6.3-astra',
      sessionId: childId,
      messages: [
        { id: 'parent-user', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'PARENT_Q' }] },
        { id: 'parent-assistant', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'PARENT_ANS' }] },
        {
          id: 'old-parent-msg',
          role: 'user',
          source: { kind: 'agent-message', form: 'relay', senderSessionId: 'other-session' },
          content: [{ type: 'text', text: 'Agent other sent a message: ' }, { type: 'text', text: 'OLD-PARENT-MSG' }],
        },
        {
          id: 'child-task',
          role: 'user',
          source: { kind: 'agent-message', form: 'relay', senderSessionId: parentId },
          content: [{ type: 'text', text: 'Agent lead sent a message: ' }, { type: 'text', text: 'REAL_CHILD_TASK' }],
        },
      ],
      tools: [],
    }, {
      skillsInstructions: false,
      toolsContext: true,
      __sessionHeader: {
        id: childId,
        parentSession: parentId,
        origin: 'subagent',
        delegationDepth: 1,
      },
      __sessionTurnEvents: events,
      __state: { sessions: new Map([[parentId, { contextWindowId: 'ctx-parent' }], [childId, {}]]) },
    })
    const agentMessages = body.input.filter((item) => item.type === 'agent_message')
    const newTask = agentMessages.find((item) => String(item.content?.[0]?.text ?? '').startsWith('Message Type: NEW_TASK'))
    assert.ok(newTask, 'NEW_TASK agent message is present')
    assert.equal(newTask.content[1]?.encrypted_content, 'REAL_CHILD_TASK')
    assert.equal(
      body.input.some((item) => item.type === 'agent_message'
        && item.content?.some((part) => part?.encrypted_content === 'OLD-PARENT-MSG')),
      false,
      'inherited parent relay must not become NEW_TASK',
    )
    const parentAnswerCount = body.input.filter((item) =>
      (item.content ?? []).some((part) => part?.text === 'PARENT_ANS')).length
    assert.equal(parentAnswerCount, 1, 'parent inherited assistant is rendered once via parentInput')
  } finally {
    resetForkHistoryForTests()
  }
})

function buildForkV2ChildRequest({
  parentId,
  childId,
  taskMessage,
  messages,
  events,
  parentInput,
}) {
  rememberRequestInput(parentId, parentInput ?? [
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'BASE' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: `parent prompt ${parentId}` }] },
  ])
  rememberResponseToolItems(parentId, [{
    type: 'function_call',
    id: 'fc_spawn',
    call_id: 'call_spawn_1',
    name: 'spawn_agent',
    namespace: 'collaboration',
    arguments: JSON.stringify({ task_name: 'worker', message: taskMessage }),
    status: 'completed',
  }])
  captureChildForkSnapshot({
    childId,
    parentSessionId: parentId,
    callId: 'call_spawn_1',
    taskName: 'worker',
    taskPath: '/root/worker',
    message: taskMessage,
    authorPath: '/root',
    fork: true,
  })
  return buildResponsesRequest({
    model: 'gpt-6.3-astra',
    sessionId: childId,
    messages,
    tools: [],
  }, {
    skillsInstructions: false,
    toolsContext: true,
    __sessionHeader: {
      id: childId,
      parentSession: parentId,
      origin: 'subagent',
      delegationDepth: 1,
    },
    __sessionTurnEvents: events,
    __state: { sessions: new Map([[parentId, { contextWindowId: 'ctx-parent' }], [childId, {}]]) },
  })
}

function forkV2AgentMessage(id, senderSessionId, text) {
  return {
    id,
    role: 'user',
    source: { kind: 'agent-message', form: 'relay', senderSessionId },
    content: [{ type: 'text', text: 'Agent lead sent a message: ' }, { type: 'text', text }],
  }
}

function forkV2DeliveriesMessage(id, senderSessionId, deliveries) {
  return forkV2AgentMessage(
    id,
    senderSessionId,
    `[[codex-v2-deliveries:${JSON.stringify(deliveries)}]]`,
  )
}

function forkV2TaskOwnerEvents({ childContextId, taskId, followUpIds = [], extraEvents = [] }) {
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    {
      seq: 1,
      type: 'user/message',
      data: {
        id: childContextId,
        role: 'user',
        source: { kind: 'codex-context' },
        content: [{ type: 'text', text: '<environment_context>child</environment_context>' }],
      },
    },
    { seq: 2, type: 'user/message', data: { id: taskId, role: 'user' } },
  ]
  let seq = 3
  for (const extra of extraEvents) events.push({ ...extra, seq: seq++ })
  events.push({ seq: seq++, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  events.push({ seq: seq++, type: 'session/end-seed', data: {} })
  events.push({ seq: seq++, type: 'turn/start', data: { turn: 2 } })
  for (const followUpId of followUpIds) {
    events.push({ seq: seq++, type: 'user/message', data: { id: followUpId, role: 'user' } })
  }
  events.push({
    seq: seq++,
    type: 'assistant/message',
    data: { turn: 2, step: 1, message: { id: 'child-final', content: [{ type: 'text', text: 'DONE' }] } },
  })
  events.push({ seq: seq++, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  return events
}

test('fork child keeps initial NEW_TASK and expands a later v2 deliveries envelope', () => {
  const parentId = 'fork-v2-envelope-parent'
  const childId = 'fork-v2-envelope-child'
  const taskId = 'fork-v2-envelope-task'
  const deliveryId = 'fork-v2-envelope-delivery'
  try {
    const body = buildForkV2ChildRequest({
      parentId,
      childId,
      taskMessage: 'Reply with exactly CHILD-OK. Do not call any tools.',
      messages: [
        {
          id: 'fork-v2-envelope-ctx',
          role: 'user',
          source: { kind: 'codex-context' },
          content: [{ type: 'text', text: '<environment_context>child</environment_context>' }],
        },
        forkV2AgentMessage(taskId, parentId, 'Reply with exactly CHILD-OK. Do not call any tools.'),
        forkV2DeliveriesMessage(deliveryId, parentId, [
          { kind: 'NEW_TASK', payload: 'Reply with exactly SECOND-OK. Do not call any tools.', plaintext: false },
        ]),
      ],
      events: forkV2TaskOwnerEvents({
        childContextId: 'fork-v2-envelope-ctx',
        taskId,
        followUpIds: [deliveryId],
        extraEvents: [{
          type: 'assistant/message',
          data: { turn: 1, step: 1, message: { id: 'child-reply', content: [{ type: 'text', text: 'CHILD-OK' }] } },
        }],
      }),
    })
    const agentMessages = body.input.filter((item) => item.type === 'agent_message')
    const initial = agentMessages.find((item) => String(item.content?.[0]?.text ?? '').includes('Message Type: NEW_TASK')
      && item.content?.some((part) => part?.encrypted_content === 'Reply with exactly CHILD-OK. Do not call any tools.'))
    const delivery = agentMessages.find((item) => String(item.content?.[0]?.text ?? '').includes('Message Type: NEW_TASK')
      && item.content?.some((part) => part?.encrypted_content === 'Reply with exactly SECOND-OK. Do not call any tools.'))
    assert.ok(initial, 'initial task is rendered as NEW_TASK')
    assert.ok(delivery, 'delivery envelope is expanded into its own NEW_TASK')
    assert.ok(body.input.indexOf(initial) < body.input.indexOf(delivery), 'initial task precedes the delivery')
    assert.equal(
      agentMessages.some((item) => item.content?.some((part) => String(part?.encrypted_content ?? part?.text ?? '').includes('[[codex-v2-deliveries:'))),
      false,
      'raw delivery envelope is not leaked into payload',
    )
  } finally {
    resetForkHistoryForTests()
  }
})

test('fork child keeps assistant reply and expands later delivery envelopes in order', () => {
  const parentId = 'fork-v2-assistant-parent'
  const childId = 'fork-v2-assistant-child'
  const taskId = 'fork-v2-assistant-task'
  const messageId = 'fork-v2-assistant-delivery-message'
  const followUpId = 'fork-v2-assistant-delivery-task'
  try {
    const body = buildForkV2ChildRequest({
      parentId,
      childId,
      taskMessage: 'Reply with exactly CHILD-OK. Do not call any tools.',
      messages: [
        {
          id: 'fork-v2-assistant-ctx',
          role: 'user',
          source: { kind: 'codex-context' },
          content: [{ type: 'text', text: '<environment_context>child</environment_context>' }],
        },
        forkV2AgentMessage(taskId, parentId, 'Reply with exactly CHILD-OK. Do not call any tools.'),
        {
          id: 'child-assistant-ok',
          role: 'assistant',
          source: { kind: 'model' },
          content: [{ type: 'text', text: 'CHILD-OK' }],
        },
        forkV2DeliveriesMessage(messageId, parentId, [
          { kind: 'MESSAGE', payload: 'QUEUED-MSG', plaintext: false },
        ]),
        forkV2DeliveriesMessage(followUpId, parentId, [
          { kind: 'NEW_TASK', payload: 'Reply with exactly SECOND-OK. Do not call any tools.', plaintext: false },
        ]),
      ],
      events: forkV2TaskOwnerEvents({
        childContextId: 'fork-v2-assistant-ctx',
        taskId,
        followUpIds: [messageId, followUpId],
        extraEvents: [{
          type: 'assistant/message',
          data: { turn: 1, step: 1, message: { id: 'child-assistant-ok', content: [{ type: 'text', text: 'CHILD-OK' }] } },
        }],
      }),
    })
    const indexOfItem = (predicate) => body.input.findIndex(predicate)
    const initialIndex = indexOfItem((item) => item.type === 'agent_message'
      && String(item.content?.[0]?.text ?? '').includes('Message Type: NEW_TASK')
      && item.content?.some((part) => part?.encrypted_content === 'Reply with exactly CHILD-OK. Do not call any tools.'))
    const assistantIndex = indexOfItem((item) => item.type === 'message' && item.role === 'assistant'
      && (item.content ?? []).some((part) => part?.text === 'CHILD-OK'))
    const messageIndex = indexOfItem((item) => item.type === 'agent_message'
      && String(item.content?.[0]?.text ?? '').includes('Message Type: MESSAGE')
      && item.content?.some((part) => part?.encrypted_content === 'QUEUED-MSG'))
    const followUpIndex = indexOfItem((item) => item.type === 'agent_message'
      && String(item.content?.[0]?.text ?? '').includes('Message Type: NEW_TASK')
      && item.content?.some((part) => part?.encrypted_content === 'Reply with exactly SECOND-OK. Do not call any tools.'))
    assert.notEqual(initialIndex, -1, 'initial task is rendered once')
    assert.notEqual(assistantIndex, -1, 'child assistant reply is retained')
    assert.notEqual(messageIndex, -1, 'first delivery envelope is expanded')
    assert.notEqual(followUpIndex, -1, 'second delivery envelope is expanded')
    assert.ok(initialIndex < assistantIndex && assistantIndex < messageIndex && messageIndex < followUpIndex,
      'child history keeps initial task, assistant reply, then deliveries in order')
  } finally {
    resetForkHistoryForTests()
  }
})

test('fork child keeps tool calls, aborted output, turn_aborted marker, and follow-up delivery', () => {
  const parentId = 'fork-v2-interrupt-parent'
  const childId = 'fork-v2-interrupt-child'
  const taskId = 'fork-v2-interrupt-task'
  const followUpId = 'fork-v2-interrupt-delivery'
  try {
    const body = buildForkV2ChildRequest({
      parentId,
      childId,
      taskMessage: 'Wait for interrupt.',
      messages: [
        {
          id: 'fork-v2-interrupt-ctx',
          role: 'user',
          source: { kind: 'codex-context' },
          content: [{ type: 'text', text: '<environment_context>child</environment_context>' }],
        },
        forkV2AgentMessage(taskId, parentId, 'Wait for interrupt.'),
        {
          id: 'child-tool-assistant',
          role: 'assistant',
          source: { kind: 'model' },
          content: [
            { type: 'tool-call', id: 'call_child_send_1', name: 'send_message', arguments: '{"target":"/root","message":"CHILD-STARTED"}' },
            { type: 'tool-call', id: 'call_child_sleep_1', name: 'sleep', arguments: '{"duration_ms":30000}' },
          ],
        },
        {
          role: 'tool',
          toolCallId: 'call_child_send_1',
          content: [{ type: 'text', text: '' }],
        },
        {
          role: 'tool',
          toolCallId: 'call_child_sleep_1',
          isError: true,
          content: [{ type: 'text', text: 'Error: tool call aborted' }],
        },
        forkV2DeliveriesMessage(followUpId, parentId, [
          { kind: 'NEW_TASK', payload: 'Reply with exactly AFTER-INTERRUPT. Do not call any tools.', plaintext: false },
        ]),
      ],
      events: forkV2TaskOwnerEvents({
        childContextId: 'fork-v2-interrupt-ctx',
        taskId,
        followUpIds: [followUpId],
        extraEvents: [
          {
            type: 'assistant/message',
            data: {
              turn: 1,
              step: 1,
              message: {
                id: 'child-tool-assistant',
                content: [
                  { type: 'tool-call', id: 'call_child_send_1', name: 'send_message', arguments: '{"target":"/root","message":"CHILD-STARTED"}' },
                  { type: 'tool-call', id: 'call_child_sleep_1', name: 'sleep', arguments: '{"duration_ms":30000}' },
                ],
              },
            },
          },
          {
            type: 'tool/result',
            data: {
              turn: 1,
              step: 1,
              message: { id: 'tool-send', role: 'tool', toolCallId: 'call_child_send_1', content: [{ type: 'text', text: '' }] },
            },
          },
          {
            type: 'tool/result',
            data: {
              turn: 1,
              step: 1,
              message: { id: 'tool-sleep', role: 'tool', toolCallId: 'call_child_sleep_1', isError: true, content: [{ type: 'text', text: 'Error: tool call aborted' }] },
            },
          },
          {
            type: 'turn/end',
            data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'parent' } } },
          },
        ],
      }),
    })
    const initialIndex = body.input.findIndex((item) => item.type === 'agent_message'
      && String(item.content?.[0]?.text ?? '').includes('Message Type: NEW_TASK')
      && item.content?.some((part) => part?.encrypted_content === 'Wait for interrupt.'))
    assert.notEqual(initialIndex, -1, 'initial NEW_TASK is rendered')
    const suffix = body.input.slice(initialIndex + 1).map((item) => {
      if (item.type === 'function_call') return `FC:${item.call_id}`
      if (item.type === 'function_call_output') return `FCO:${item.call_id}:${item.output}`
      if (item.type === 'message' && item.role === 'developer' && String(item.content?.[0]?.text ?? '').startsWith('<turn_aborted>')) return 'DEV:turn_aborted'
      if (item.type === 'agent_message') {
        const payload = item.content?.find((part) => part?.type === 'encrypted_content')?.encrypted_content
        return `AM:${payload}`
      }
      return `OTHER:${item.type}`
    })
    assert.deepEqual(suffix, [
      'FC:call_child_send_1',
      'FC:call_child_sleep_1',
      'FCO:call_child_send_1:',
      'FCO:call_child_sleep_1:aborted by user after 0.0s',
      'DEV:turn_aborted',
      'AM:Reply with exactly AFTER-INTERRUPT. Do not call any tools.',
    ])
  } finally {
    resetForkHistoryForTests()
  }
})

test('fork child matches initial task from snapshot text before inherited old agent message', () => {
  const taskMark = 'REAL_CHILD_TASK_MARK'
  const oldPayload = 'OLD_PARENT_AGENT_MSG'
  const cases = [
    {
      name: 'inherited old agent message in an earlier turn with events',
      taskPayload: taskMark,
      withEvents: true,
      oldSender: 'other-session',
    },
    {
      name: 'no turn events with both senders matching the parent',
      taskPayload: taskMark,
      withEvents: false,
      oldSender: 'fork-c-group-parent-noevents',
    },
    {
      name: 'envelope-encoded initial task with inherited old agent message',
      taskPayload: `[[codex-v2-deliveries:${JSON.stringify([
        { kind: 'NEW_TASK', payload: taskMark, plaintext: false },
      ])}]]`,
      withEvents: true,
      oldSender: 'other-session',
    },
  ]
  for (const entry of cases) {
    const suffix = entry.withEvents ? 'events' : 'noevents'
    const parentId = `fork-c-group-parent-${suffix}`
    const childId = `fork-c-group-child-${suffix}`
    const oldSender = entry.oldSender === 'fork-c-group-parent-noevents' ? parentId : entry.oldSender
    try {
      const oldMessage = {
        id: `fork-c-group-old-${suffix}`,
        role: 'user',
        source: { kind: 'agent-message', form: 'relay', senderSessionId: oldSender },
        content: [{ type: 'text', text: 'Agent other sent a message: ' }, { type: 'text', text: oldPayload }],
      }
      const realTaskMessage = {
        id: `fork-c-group-task-${suffix}`,
        role: 'user',
        source: { kind: 'agent-message', form: 'relay', senderSessionId: parentId },
        content: [{ type: 'text', text: 'Agent lead sent a message: ' }, { type: 'text', text: entry.taskPayload }],
      }
      const events = entry.withEvents
        ? [
          { seq: 0, type: 'turn/start', data: { turn: 1 } },
          {
            seq: 1,
            type: 'user/message',
            data: {
              id: `fork-c-group-parent-q-${suffix}`,
              role: 'user',
              source: { kind: 'user' },
              content: [{ type: 'text', text: 'PARENT_Q' }],
            },
          },
          {
            seq: 2,
            type: 'assistant/message',
            data: {
              turn: 1,
              step: 1,
              message: {
                id: `fork-c-group-parent-a-${suffix}`,
                content: [{ type: 'text', text: 'PARENT_ANS' }],
              },
            },
          },
          {
            seq: 3,
            type: 'user/message',
            data: {
              id: oldMessage.id,
              role: 'user',
              source: oldMessage.source,
              content: oldMessage.content,
            },
          },
          { seq: 4, type: 'session/end-seed', data: {} },
          { seq: 5, type: 'turn/start', data: { turn: 2 } },
          {
            seq: 6,
            type: 'user/message',
            data: {
              id: realTaskMessage.id,
              role: 'user',
              source: realTaskMessage.source,
              content: realTaskMessage.content,
            },
          },
          { seq: 7, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
        ]
        : undefined
      const body = buildForkV2ChildRequest({
        parentId,
        childId,
        taskMessage: taskMark,
        messages: [
          {
            id: `fork-c-group-parent-q-${suffix}`,
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'PARENT_Q' }],
          },
          {
            id: `fork-c-group-parent-a-${suffix}`,
            role: 'assistant',
            source: { kind: 'model' },
            content: [{ type: 'text', text: 'PARENT_ANS' }],
          },
          oldMessage,
          realTaskMessage,
        ],
        events,
      })
      const initialTask = body.input.find((item) => item.type === 'agent_message'
        && String(item.content?.[0]?.text ?? '').includes('Message Type: NEW_TASK')
        && item.content?.some((part) => part?.encrypted_content === taskMark))
      assert.ok(initialTask, `${entry.name}: NEW_TASK uses the snapshot initial task`)
      const oldAgentMessages = body.input.filter((item) => item.type === 'agent_message'
        && JSON.stringify(item).includes(oldPayload))
      assert.equal(oldAgentMessages.length, 0, `${entry.name}: inherited old agent message is not selected`)
      assert.equal(
        body.input.some((item) => JSON.stringify(item).includes('[[codex-v2-deliveries:')),
        false,
        `${entry.name}: raw delivery envelope is not leaked`,
      )
    } finally {
      resetForkHistoryForTests()
    }
  }
})

const forkV2Sequenced = (events) => events.map((event, seq) => ({ seq, ...event }))

test('fork child picks initial task over inherited old agent-message in earlier turn', () => {
  const parentId = 'fork-c-group-events-parent'
  const childId = 'fork-c-group-events-child'
  const oldMessage = forkV2AgentMessage('fork-c-group-events-old', 'other-session', 'OLD_PARENT_AGENT_MSG')
  const taskMessage = forkV2AgentMessage('fork-c-group-events-task', parentId, 'REAL_CHILD_TASK_MARK')
  try {
    const body = buildForkV2ChildRequest({
      parentId,
      childId,
      taskMessage: 'REAL_CHILD_TASK_MARK',
      messages: [
        {
          id: 'fork-c-group-events-parent-q',
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'PARENT_Q' }],
        },
        {
          id: 'fork-c-group-events-parent-a',
          role: 'assistant',
          source: { kind: 'model' },
          content: [{ type: 'text', text: 'PARENT_ANS' }],
        },
        oldMessage,
        taskMessage,
      ],
      events: forkV2Sequenced([
        { type: 'turn/start', data: { turn: 1 } },
        {
          type: 'user/message',
          data: {
            id: 'fork-c-group-events-parent-q',
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'PARENT_Q' }],
          },
        },
        {
          type: 'assistant/message',
          data: {
            turn: 1,
            step: 1,
            message: { id: 'fork-c-group-events-parent-a', content: [{ type: 'text', text: 'PARENT_ANS' }] },
          },
        },
        {
          type: 'user/message',
          data: { id: oldMessage.id, role: 'user', source: oldMessage.source, content: oldMessage.content },
        },
        { type: 'session/end-seed', data: {} },
        { type: 'turn/start', data: { turn: 2 } },
        {
          type: 'user/message',
          data: { id: taskMessage.id, role: 'user', source: taskMessage.source, content: taskMessage.content },
        },
        { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
      ]),
    })
    const initial = body.input.find((item) => item.type === 'agent_message'
      && String(item.content?.[0]?.text ?? '').includes('Message Type: NEW_TASK')
      && item.content?.some((part) => part?.encrypted_content === 'REAL_CHILD_TASK_MARK'))
    assert.ok(initial, 'initial task is rendered as NEW_TASK')
    assert.equal(
      body.input.some((item) => item.type === 'agent_message' && JSON.stringify(item).includes('OLD_PARENT_AGENT_MSG')),
      false,
      'inherited old agent message is not selected',
    )
  } finally {
    resetForkHistoryForTests()
  }
})

test('fork child picks newer task without turn events when both senders are the parent', () => {
  const parentId = 'fork-same-sender-parent'
  const childId = 'fork-same-sender-child'
  try {
    const body = buildForkV2ChildRequest({
      parentId,
      childId,
      taskMessage: 'REAL_CHILD_TASK_MARK',
      messages: [
        {
          id: 'fork-same-sender-parent-q',
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'PARENT_Q' }],
        },
        forkV2AgentMessage('fork-same-sender-old', parentId, 'OLD_PARENT_AGENT_MSG'),
        forkV2AgentMessage('fork-same-sender-task', parentId, 'REAL_CHILD_TASK_MARK'),
      ],
    })
    const initial = body.input.find((item) => item.type === 'agent_message'
      && String(item.content?.[0]?.text ?? '').includes('Message Type: NEW_TASK')
      && item.content?.some((part) => part?.encrypted_content === 'REAL_CHILD_TASK_MARK'))
    assert.ok(initial, 'initial task is rendered as NEW_TASK')
    assert.equal(
      body.input.some((item) => item.type === 'agent_message' && JSON.stringify(item).includes('OLD_PARENT_AGENT_MSG')),
      false,
      'old parent-sent agent message is not selected',
    )
  } finally {
    resetForkHistoryForTests()
  }
})

test('fork child ignores same-text inherited old relay before the real task', () => {
  const taskText = 'Reply with exactly CHILD-OK. Do not call any tools.'
  const oldText = `OLD relay text: ${taskText}`
  const cases = [
    {
      name: 'events, old sender other-session, old after parent prompt in turn 1',
      sender: 'other-session',
      withEvents: true,
      oldBeforeParentPrompt: false,
    },
    {
      name: 'events, old sender parent, old after parent prompt in turn 1',
      sender: 'parent',
      withEvents: true,
      oldBeforeParentPrompt: false,
    },
    {
      name: 'no events, old sender parent before parent prompt',
      sender: 'parent',
      withEvents: false,
      oldBeforeParentPrompt: true,
    },
  ]
  for (const entry of cases) {
    const slot = entry.withEvents ? (entry.sender === 'parent' ? 'p' : 'o') : 'n'
    const parentId = `fork-reverse-parent-${slot}`
    const childId = `fork-reverse-child-${slot}`
    const oldSender = entry.sender === 'parent' ? parentId : entry.sender
    try {
      const oldMessage = forkV2AgentMessage(`fork-reverse-old-${slot}`, oldSender, oldText)
      const taskMessage = forkV2AgentMessage(`fork-reverse-task-${slot}`, parentId, taskText)
      const parentQuestion = {
        id: `fork-reverse-parent-q-${slot}`,
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'PARENT_Q' }],
      }
      const parentAssistant = {
        id: `fork-reverse-parent-a-${slot}`,
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'text', text: 'PARENT_ANS' }],
      }
      const messages = entry.oldBeforeParentPrompt
        ? [oldMessage, parentQuestion, parentAssistant, taskMessage]
        : [parentQuestion, parentAssistant, oldMessage, taskMessage]
      const events = entry.withEvents
        ? forkV2Sequenced([
          { type: 'turn/start', data: { turn: 1 } },
          {
            type: 'user/message',
            data: {
              id: parentQuestion.id,
              role: 'user',
              source: parentQuestion.source,
              content: parentQuestion.content,
            },
          },
          {
            type: 'assistant/message',
            data: {
              turn: 1,
              step: 1,
              message: { id: parentAssistant.id, content: parentAssistant.content },
            },
          },
          {
            type: 'user/message',
            data: { id: oldMessage.id, role: 'user', source: oldMessage.source, content: oldMessage.content },
          },
          { type: 'session/end-seed', data: {} },
          { type: 'turn/start', data: { turn: 2 } },
          {
            type: 'user/message',
            data: { id: taskMessage.id, role: 'user', source: taskMessage.source, content: taskMessage.content },
          },
          { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
        ])
        : undefined
      const body = buildForkV2ChildRequest({
        parentId,
        childId,
        taskMessage: taskText,
        messages,
        events,
      })
      const initial = body.input.find((item) => item.type === 'agent_message'
        && String(item.content?.[0]?.text ?? '').includes('Message Type: NEW_TASK')
        && item.content?.some((part) => part?.encrypted_content === taskText))
      assert.ok(initial, `${entry.name}: real initial task is rendered as NEW_TASK`)
      assert.equal(
        body.input.some((item) => item.type === 'agent_message' && JSON.stringify(item).includes('OLD relay text:')),
        false,
        `${entry.name}: same-text inherited old relay is not selected`,
      )
    } finally {
      resetForkHistoryForTests()
    }
  }
})

test('fork child picks initial task A over later delivery envelope without markers', () => {
  const parentId = 'fork-no-seed-multiturn-parent'
  const childId = 'fork-no-seed-multiturn-child'
  const taskText = 'Reply with exactly CHILD-OK. Do not call any tools.'
  const taskMessage = forkV2AgentMessage('fork-no-seed-task', parentId, taskText)
  const deliveryMessage = forkV2DeliveriesMessage('fork-no-seed-delivery', parentId, [
    { kind: 'MESSAGE', payload: 'QUEUED-MSG', plaintext: false },
    { kind: 'NEW_TASK', payload: 'Reply with exactly SECOND-OK. Do not call any tools.', plaintext: false },
  ])
  try {
    const body = buildForkV2ChildRequest({
      parentId,
      childId,
      taskMessage: taskText,
      messages: [
        taskMessage,
        {
          id: 'fork-no-seed-assistant-initial',
          role: 'assistant',
          source: { kind: 'model' },
          content: [{ type: 'text', text: 'CHILD-OK' }],
        },
        deliveryMessage,
      ],
      events: forkV2Sequenced([
        { type: 'turn/start', data: { turn: 1 } },
        { type: 'user/message', data: { id: taskMessage.id, role: 'user', source: taskMessage.source, content: taskMessage.content } },
        {
          type: 'assistant/message',
          data: { turn: 1, step: 1, message: { id: 'fork-no-seed-assistant-initial', content: [{ type: 'text', text: 'CHILD-OK' }] } },
        },
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
        { type: 'session/end-seed', data: {} },
        { type: 'turn/start', data: { turn: 2 } },
        { type: 'user/message', data: { id: deliveryMessage.id, role: 'user', source: deliveryMessage.source, content: deliveryMessage.content } },
        { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
      ]),
    })
    const indices = body.input.map((item, index) => {
      if (item.type === 'agent_message' && String(item.content?.[0]?.text ?? '').includes('Message Type: NEW_TASK')
        && item.content?.some((part) => part?.encrypted_content === taskText)) return { kind: 'initial', index }
      if (item.type === 'message' && item.role === 'assistant') return { kind: 'assistant', index }
      if (item.type === 'agent_message' && String(item.content?.[0]?.text ?? '').includes('Message Type: MESSAGE')
        && item.content?.some((part) => part?.encrypted_content === 'QUEUED-MSG')) return { kind: 'delivery', index }
      return undefined
    }).filter(Boolean)
    assert.deepEqual(indices.map((entry) => entry.kind), ['initial', 'assistant', 'delivery'])
  } finally {
    resetForkHistoryForTests()
  }
})

test('fork child selects initial task A among old parent message and later delivery envelope', () => {
  const parentId = 'fork-old-task-delivery-parent'
  const childId = 'fork-old-task-delivery-child'
  const taskText = 'Reply with exactly CHILD-OK. Do not call any tools.'
  const oldMessage = forkV2AgentMessage('fork-old-task-delivery-old', parentId, 'OLD_PARENT_AGENT_MSG')
  const taskMessage = forkV2DeliveriesMessage('fork-old-task-delivery-task', parentId, [
    { kind: 'NEW_TASK', payload: taskText, plaintext: false },
  ])
  const deliveryMessage = forkV2DeliveriesMessage('fork-old-task-delivery-followup', parentId, [
    { kind: 'MESSAGE', payload: 'QUEUED-MSG', plaintext: false },
  ])
  try {
    const body = buildForkV2ChildRequest({
      parentId,
      childId,
      taskMessage: taskText,
      messages: [
        oldMessage,
        taskMessage,
        {
          id: 'fork-old-task-delivery-assistant',
          role: 'assistant',
          source: { kind: 'model' },
          content: [{ type: 'text', text: 'CHILD-OK' }],
        },
        deliveryMessage,
      ],
      events: forkV2Sequenced([
        { type: 'turn/start', data: { turn: 1 } },
        { type: 'user/message', data: { id: oldMessage.id, role: 'user', source: oldMessage.source, content: oldMessage.content } },
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
        { type: 'turn/start', data: { turn: 2 } },
        { type: 'user/message', data: { id: taskMessage.id, role: 'user', source: taskMessage.source, content: taskMessage.content } },
        {
          type: 'assistant/message',
          data: { turn: 2, step: 1, message: { id: 'fork-old-task-delivery-assistant', content: [{ type: 'text', text: 'CHILD-OK' }] } },
        },
        { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
        { type: 'turn/start', data: { turn: 3 } },
        { type: 'user/message', data: { id: deliveryMessage.id, role: 'user', source: deliveryMessage.source, content: deliveryMessage.content } },
        { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } },
      ]),
    })
    const kinds = body.input.map((item) => {
      if (item.type === 'message' && item.role === 'assistant') return 'assistant'
      if (item.type !== 'agent_message') return undefined
      const header = String(item.content?.[0]?.text ?? '')
      const payload = item.content?.find((part) => part?.type === 'encrypted_content')?.encrypted_content
      if (header.includes('Message Type: NEW_TASK') && payload === taskText) return 'initial'
      if (header.includes('Message Type: MESSAGE') && payload === 'QUEUED-MSG') return 'delivery'
      if (header.includes('Message Type: NEW_TASK') && payload === 'OLD_PARENT_AGENT_MSG') return 'old'
      return undefined
    }).filter(Boolean)
    assert.deepEqual(kinds, ['initial', 'assistant', 'delivery'])
  } finally {
    resetForkHistoryForTests()
  }
})

test('fork child skips prior-turn same-text relay separated by assistant without events', () => {
  const parentId = 'fork-bare-boundary-parent'
  const childId = 'fork-bare-boundary-child'
  try {
    const body = buildForkV2ChildRequest({
      parentId,
      childId,
      taskMessage: 'Reply CHILD-OK',
      messages: [
        forkV2AgentMessage('fork-bare-boundary-old', parentId, 'Reply CHILD-OK'),
        {
          id: 'fork-bare-boundary-parent-assistant',
          role: 'assistant',
          source: { kind: 'model' },
          content: [{ type: 'text', text: 'PARENT-ASSISTANT' }],
        },
        forkV2AgentMessage('fork-bare-boundary-task', parentId, 'Reply CHILD-OK'),
      ],
    })
    const agentMessages = body.input.filter((item) => item.type === 'agent_message')
    assert.equal(agentMessages.length, 1, 'only the real initial task is rendered as agent_message')
    assert.ok(String(agentMessages[0].content?.[0]?.text ?? '').includes('Message Type: NEW_TASK'))
    assert.ok(agentMessages[0].content?.some((part) => part?.encrypted_content === 'Reply CHILD-OK'))
  } finally {
    resetForkHistoryForTests()
  }
})

const plainHookLabel = (item) => {
  if (item?.type === 'function_call_output' && item.name === 'thread_hint') return 'FCO:thread_hint'
  return hookPlacementLabel(item)
}

test('hook reorder stops at a non-batch token-budget output without turn events', () => {
  const anchored = (text, toolUseId) => ({
    role: 'user',
    source: { kind: 'codex-hook', form: 'instructions', toolUseId, placement: 'before-tool-output' },
    content: [{ type: 'text', text }],
  })
  const body = buildResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:run' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [
          { type: 'tool-call', id: 'call_A', name: 'exec_command', arguments: '{"cmd":"echo A"}' },
          { type: 'tool-call', id: 'call_B', name: 'exec_command', arguments: '{"cmd":"echo B"}' },
        ],
      },
      { role: 'tool', toolCallId: 'call_A', content: [{ type: 'text', text: 'A-OUT' }] },
      { role: 'tool', toolCallId: 'call_B', content: [{ type: 'text', text: 'B-OUT' }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'STEER-1' }] },
      {
        role: 'user',
        source: { kind: 'codex-token-budget', form: 'tool-output' },
        content: [{ type: 'text', text: 'TOKEN-HINT' }],
      },
      { role: 'user', source: { kind: 'codex-context' }, content: [{ type: 'text', text: 'CTX-1' }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'STEER-2' }] },
      anchored('PRE-A', 'call_A'),
      anchored('PRE-B', 'call_B'),
    ],
    tools: [],
  }, {})
  assert.deepEqual(body.input.map(plainHookLabel), [
    'USER:run',
    'FC:call_A',
    'FC:call_B',
    'PRE-A',
    'PRE-B',
    'FCO:call_A:A-OUT',
    'FCO:call_B:B-OUT',
    'STEER-1',
    'FCO:thread_hint',
    'CTX-1',
    'STEER-2',
  ])
})

test('hook reorder without turn events does not pull a following user prompt across context', () => {
  const anchored = (text, toolUseId) => ({
    role: 'user',
    source: { kind: 'codex-hook', form: 'instructions', toolUseId, placement: 'before-tool-output' },
    content: [{ type: 'text', text }],
  })
  const makeMessages = () => [
    { id: 'u-run', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:run' }] },
    {
      id: 'a1',
      role: 'assistant',
      source: { kind: 'model' },
      content: [
        { type: 'tool-call', id: 'call_A', name: 'exec_command', arguments: '{"cmd":"echo A"}' },
        { type: 'tool-call', id: 'call_B', name: 'exec_command', arguments: '{"cmd":"echo B"}' },
      ],
    },
    { role: 'tool', toolCallId: 'call_A', content: [{ type: 'text', text: 'A-OUT' }] },
    { role: 'tool', toolCallId: 'call_B', content: [{ type: 'text', text: 'B-OUT' }] },
    { id: 'ctx-1', role: 'user', source: { kind: 'codex-context' }, content: [{ type: 'text', text: 'CTX-1' }] },
    { id: 'u-interject', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'INTERJECT-1' }] },
    { ...anchored('PRE-A', 'call_A'), id: 'h-a' },
    { ...anchored('POST-A', 'call_A'), id: 'h-a2' },
    { id: 'u-followup', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'FOLLOWUP-2' }] },
    { id: 'a2', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'FINAL' }] },
  ]
  const expectedWithoutEvents = [
    'USER:run',
    'FC:call_A',
    'FC:call_B',
    'PRE-A',
    'POST-A',
    'FCO:call_A:A-OUT',
    'FCO:call_B:B-OUT',
    'CTX-1',
    'INTERJECT-1',
    'FOLLOWUP-2',
    'FINAL',
  ]
  const expectedWithEvents = [
    'USER:run',
    'FC:call_A',
    'FC:call_B',
    'PRE-A',
    'POST-A',
    'FCO:call_A:A-OUT',
    'FCO:call_B:B-OUT',
    'INTERJECT-1',
    'CTX-1',
    'FOLLOWUP-2',
    'FINAL',
  ]
  const withoutEvents = buildResponsesRequest({ model: 'm', messages: makeMessages(), tools: [] }, {})
  assert.deepEqual(withoutEvents.input.map(hookPlacementLabel), expectedWithoutEvents)

  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', data: { id: 'u-run', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:run' }] } },
    {
      seq: 2,
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: {
          id: 'a1',
          content: [
            { type: 'tool-call', id: 'call_A', name: 'exec_command', arguments: '{"cmd":"echo A"}' },
            { type: 'tool-call', id: 'call_B', name: 'exec_command', arguments: '{"cmd":"echo B"}' },
          ],
        },
      },
    },
    { seq: 3, type: 'user/message', data: { id: 'ctx-1', role: 'user', source: { kind: 'codex-context' }, content: [{ type: 'text', text: 'CTX-1' }] } },
    { seq: 4, type: 'user/message', data: { id: 'u-interject', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'INTERJECT-1' }] } },
    { seq: 5, type: 'user/message', data: { id: 'h-a', role: 'user', source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_A', placement: 'before-tool-output' }, content: [{ type: 'text', text: 'PRE-A' }] } },
    { seq: 6, type: 'user/message', data: { id: 'h-a2', role: 'user', source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_A', placement: 'before-tool-output' }, content: [{ type: 'text', text: 'POST-A' }] } },
    { seq: 7, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 8, type: 'turn/start', data: { turn: 2 } },
    { seq: 9, type: 'user/message', data: { id: 'u-followup', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'FOLLOWUP-2' }] } },
    { seq: 10, type: 'assistant/message', data: { turn: 2, step: 1, message: { id: 'a2', content: [{ type: 'text', text: 'FINAL' }] } } },
  ]
  const withEvents = buildResponsesRequest(
    { model: 'm', messages: makeMessages(), tools: [] },
    { __sessionTurnEvents: events },
  )
  assert.deepEqual(withEvents.input.map(hookPlacementLabel), expectedWithEvents)
})

test('hook reorder without turn events keeps context before a following user prompt', () => {
  const anchored = (text, toolUseId) => ({
    role: 'user',
    source: { kind: 'codex-hook', form: 'instructions', toolUseId, placement: 'before-tool-output' },
    content: [{ type: 'text', text }],
  })
  const body = buildResponsesRequest({
    model: 'm',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:run' }] },
      {
        role: 'assistant',
        source: { kind: 'model' },
        content: [{ type: 'tool-call', id: 'call_A', name: 'exec_command', arguments: '{"cmd":"echo A"}' }],
      },
      { role: 'tool', toolCallId: 'call_A', content: [{ type: 'text', text: 'A-OUT' }] },
      { role: 'user', source: { kind: 'codex-context' }, content: [{ type: 'text', text: 'CTX' }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:next-turn' }] },
      anchored('PRE-A', 'call_A'),
      { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'FINAL' }] },
    ],
    tools: [],
  }, {})
  assert.deepEqual(body.input.map(hookPlacementLabel), [
    'USER:run',
    'FC:call_A',
    'PRE-A',
    'FCO:call_A:A-OUT',
    'CTX',
    'USER:next-turn',
    'FINAL',
  ])
})

test('translation purpose is auxiliary and keeps translator messages without Codex shaping', () => {
  const state = { sessions: new Map() }
  const body = buildResponsesRequest({
    model: 'gpt-6.3-astra',
    purpose: 'translation',
    sessionId: 'sess-translation',
    reasoningEffort: 'low',
    maxTokens: 256,
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'Translate the following text to Chinese.' }] },
      { role: 'user', source: { kind: 'dsh-translation-llm' }, content: [{ type: 'text', text: 'Hello world' }] },
    ],
    tools: [{ name: 'exec', description: 'exec', parameters: { type: 'object', properties: {} } }],
  }, {
    __state: state,
    skillsInstructions: '<skills_instructions>translation must not see codex skills</skills_instructions>',
    toolsContext: true,
    commandSessions: true,
  })
  assert.equal('tools' in body, false)
  assert.equal('tool_choice' in body, false)
  assert.equal('parallel_tool_calls' in body, false)
  assert.equal('client_metadata' in body, false)
  assert.deepEqual(body.input.map((item) => item.role), ['developer', 'user'])
  assert.equal(body.input[0].content[0].text, 'Translate the following text to Chinese.')
  assert.equal(body.input[1].content[0].text, 'Hello world')
  const serialized = JSON.stringify(body)
  assert.equal(serialized.includes('You are Codex'), false)
  assert.equal(serialized.includes('multi_agent_role'), false)
  assert.equal(serialized.includes('codex skills'), false)
  assert.equal(state.sessions.size, 0)
})

test('API-key routes honor an explicit endpoint and do not duplicate a /responses baseURL', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  const calls = []
  globalThis.fetch = async (url) => {
    calls.push(String(url))
    return sseResponse([
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', content: [] } },
      { type: 'response.output_text.delta', output_index: 0, delta: 'ok' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] } },
      { type: 'response.completed', response: { id: 'r', status: 'completed', output: [] } },
    ])
  }
  const ctx = { get() { return undefined } }
  const options = {
    model: 'm',
    sessionId: 'sess-endpoint',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
  }
  try {
    for await (const _chunk of streamResponses(ctx, options, {
      baseURL: 'http://mock.invalid/v1/responses',
      apiKeyEnv: 'WBCN_API_KEY',
    })) { /* drain */ }
    for await (const _chunk of streamResponses(ctx, options, {
      baseURL: 'http://mock.invalid/v1',
      endpoint: 'http://mock.invalid/custom/responses',
      apiKeyEnv: 'WBCN_API_KEY',
    })) { /* drain */ }
    assert.deepEqual(calls, [
      'http://mock.invalid/v1/responses',
      'http://mock.invalid/custom/responses',
    ])
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('officialModelProfiles:false also avoids official effort defaults, clamping, RLite tools, and verbosity shaping', () => {
  const config = {
    ...applyCodexTransportDefaults({}),
    skillsInstructions: false,
    __permissionText: 'permissions',
    officialModelProfiles: false,
  }
  const noEffort = buildResponsesRequest({
    model: 'gpt-5.5',
    sessionId: 'sess-optout-no-effort',
    reasoningEffort: undefined,
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    tools: [],
  }, config)
  assert.equal(noEffort.reasoning?.effort, undefined)
  assert.equal('text' in noEffort, false)

  const clamped = buildResponsesRequest({
    model: 'gpt-5.5',
    sessionId: 'sess-optout-max',
    reasoningEffort: 'max',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    tools: [],
  }, config)
  assert.equal(clamped.reasoning.effort, 'max')

  const tools = [
    { name: 'exec_command', description: 'exec', parameters: { type: 'object', properties: {} } },
    { name: 'apply_patch', description: 'patch', parameters: { type: 'object', properties: {} } },
  ]
  const astra = buildResponsesRequest({
    model: 'gpt-6.3-astra',
    sessionId: 'sess-optout-astra',
    reasoningEffort: 'high',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    tools,
  }, config)
  assert.equal(Array.isArray(astra.tools), true)
  assert.ok(astra.tools.some((tool) => tool.name === 'exec_command'))
  assert.equal(astra.parallel_tool_calls, true)
  assert.equal(astra.reasoning.effort, 'high')
  assert.equal('context' in astra.reasoning, false)
})

test('resolveModel applies the binding reasoningEffort when official model profiles are disabled or unknown', async () => {
  const upstream = {
    provider: 'wbcn',
    id: 'gpt-5.5',
    name: 'GPT-5.5',
    reasoning: {
      efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }],
      defaultEffort: 'low',
    },
  }
  const ctx = {
    llm: {
      async listModels() { return [structuredClone(upstream)] },
      async resolveModelInfo(_route, model) { return { ...structuredClone(upstream), id: model } },
    },
  }
  const adapter = createCodexResponsesAdapter(ctx, {
    provider: 'codex-replica',
    upstreamProvider: 'wbcn',
    baseURL: 'http://mock.invalid/v1',
    apiKeyEnv: 'WBCN_API_KEY',
    reasoningEffort: 'high',
    officialModelProfiles: false,
  })
  const info = await adapter.resolveModel('codex-replica', 'gpt-5.5')
  assert.equal(info.reasoning.defaultEffort, 'high')
  const listed = await adapter.listModels('codex-replica')
  assert.equal(listed[0].reasoning.defaultEffort, 'high')
  const unknown = createCodexResponsesAdapter(ctx, {
    provider: 'codex-replica-unknown',
    upstreamProvider: 'wbcn',
    baseURL: 'http://mock.invalid/v1',
    apiKeyEnv: 'WBCN_API_KEY',
    reasoningEffort: 'medium',
  })
  const unknownInfo = await unknown.resolveModel('codex-replica-unknown', 'unknown-model-xyz')
  assert.equal(unknownInfo.reasoning.defaultEffort, 'medium')
})

test('API-key routes can opt out of official model metadata to preserve upstream capabilities', async () => {
  const upstream = {
    provider: 'wbcn',
    id: 'gpt-6.3-astra',
    name: 'Astra Custom',
    context: { contextWindow: 32000 },
    inputModalities: ['text'],
    reasoning: {
      efforts: [{ id: 'low', name: 'Low' }, { id: 'turbo', name: 'Turbo' }],
      defaultEffort: 'turbo',
    },
  }
  const ctx = {
    llm: {
      async listModels() { return [structuredClone(upstream)] },
      async resolveModelInfo(_route, model) { return { ...structuredClone(upstream), id: model } },
    },
  }
  const adapter = createCodexResponsesAdapter(ctx, {
    provider: 'codex-replica',
    upstreamProvider: 'wbcn',
    baseURL: 'http://mock.invalid/v1',
    apiKeyEnv: 'WBCN_API_KEY',
    officialModelProfiles: false,
  })
  const listed = await adapter.listModels('codex-replica')
  assert.equal(listed[0].context.contextWindow, 32000)
  assert.deepEqual(listed[0].inputModalities, ['text'])
  assert.deepEqual(listed[0].reasoning.efforts.map((effort) => effort.id), ['low', 'turbo'])
  assert.equal(listed[0].reasoning.defaultEffort, 'turbo')
  const resolved = await adapter.resolveModel('codex-replica', 'gpt-6.3-astra')
  assert.equal(resolved.context.contextWindow, 32000)
  assert.deepEqual(resolved.inputModalities, ['text'])
  assert.deepEqual(resolved.reasoning.efforts.map((effort) => effort.id), ['low', 'turbo'])
  assert.equal(resolved.reasoning.defaultEffort, 'turbo')
  // The default remains official Codex metadata for backward compatibility.
  const officialAdapter = createCodexResponsesAdapter(ctx, {
    provider: 'codex-replica',
    upstreamProvider: 'wbcn',
    baseURL: 'http://mock.invalid/v1',
    apiKeyEnv: 'WBCN_API_KEY',
  })
  const official = await officialAdapter.resolveModel('codex-replica', 'gpt-6.3-astra')
  assert.notEqual(official.context.contextWindow, 32000)
  assert.ok(official.reasoning.efforts.some((effort) => effort.id === 'ultra'))
})

test('responses adapter rejects models outside the binding allowlist in resolveModel and stream', async () => {
  const ctx = {
    get() { return undefined },
    llm: {
      async listModels() { return [{ provider: 'wbcn', id: 'allowed', name: 'Allowed' }, { provider: 'wbcn', id: 'blocked', name: 'Blocked' }] },
      async resolveModelInfo(_route, model) { return { provider: 'wbcn', id: model, name: model } },
    },
  }
  const adapter = createCodexResponsesAdapter(ctx, {
    provider: 'codex-replica',
    upstreamProvider: 'wbcn',
    baseURL: 'http://mock.invalid/v1',
    apiKeyEnv: 'WBCN_API_KEY',
    models: ['allowed'],
  })
  assert.deepEqual((await adapter.listModels('codex-replica')).map((model) => model.id), ['allowed'])
  await assert.rejects(adapter.resolveModel('codex-replica', 'blocked'), /not allowed|allowlist/i)
  const chunks = []
  for await (const chunk of adapter.stream({
    provider: 'codex-replica',
    model: 'blocked',
    sessionId: 'sess-blocked',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
  })) chunks.push(chunk)
  assert.equal(chunks.at(-1).type, 'finish')
  assert.equal(chunks.at(-1).reason.kind, 'error')
  assert.equal(chunks.at(-1).reason.failure.code, 'UNKNOWN_MODEL')
  assert.match(chunks.at(-1).reason.failure.message, /not allowed|allowlist/i)
  await assert.rejects(adapter.resolveModel('codex-replica', 'blocked'), (error) => {
    assert.equal(error.code, 'UNKNOWN_MODEL')
    assert.equal(error.failure?.code, 'UNKNOWN_MODEL')
    return true
  })
})

test('oversized SSE events fail the stream instead of growing memory without bound', async () => {
  const previousKey = process.env.WBCN_API_KEY
  process.env.WBCN_API_KEY = 'test-key'
  try {
    const ctx = { get() { return undefined } }
    const options = { model: 'm', sessionId: 'sess-sse-oversize', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }
    const chunks = []
    for await (const chunk of streamResponses(ctx, options, {
      baseURL: 'http://mock.invalid/v1',
      apiKeyEnv: 'WBCN_API_KEY',
      __sseMaxEventBytes: 64,
      __fetch: async () => new Response(`data: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, delta: 'x'.repeat(1024) })}\n\n`, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    })) chunks.push(chunk)
    const finish = chunks.find((chunk) => chunk.type === 'finish')
    assert.equal(finish.reason.kind, 'error')
    assert.match(finish.reason.failure.message, /exceeds.*size|too large|limit/i)
  } finally {
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('CR-only SSE terminal events dispatch without waiting for the connection to close', async () => {
  const previousKey = process.env.WBCN_API_KEY
  process.env.WBCN_API_KEY = 'test-key'
  try {
    const encoder = new TextEncoder()
    const body = new ReadableStream({
      start(controller) {
        const events = [
          { type: 'response.created', response: { id: 'r', status: 'in_progress' } },
          { type: 'response.output_text.delta', output_index: 0, delta: 'hi' },
          { type: 'response.completed', response: { id: 'r', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
        ]
        controller.enqueue(encoder.encode(events.map((event) => `data: ${JSON.stringify(event)}\r\r`).join('')))
        // Keep the stream open like a real SSE server that does not close after completion.
      },
    })
    const chunks = []
    for await (const chunk of streamResponses({ get() { return undefined } }, {
      model: 'm',
      sessionId: 'sess-sse-cr-open',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }, {
      baseURL: 'http://mock.invalid/v1',
      apiKeyEnv: 'WBCN_API_KEY',
      streamIdleTimeoutMs: 150,
      __fetch: async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    })) chunks.push(chunk)
    const finish = chunks.find((chunk) => chunk.type === 'finish')
    assert.equal(finish?.reason?.kind, 'stop')
  } finally {
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('endpoint join preserves query strings and hashes instead of appending after them', async () => {
  const { apiKeyResponsesEndpoint } = await import('../src/responses-transport.js')
  const { subscriptionEndpoint } = await import('../src/subscription-auth.js')
  assert.equal(apiKeyResponsesEndpoint({ baseURL: 'https://x.test/v1?api-version=2025' }), 'https://x.test/v1/responses?api-version=2025')
  assert.equal(apiKeyResponsesEndpoint({ baseURL: 'https://x.test/v1#frag' }), 'https://x.test/v1/responses#frag')
  assert.equal(apiKeyResponsesEndpoint({ baseURL: 'https://x.test/v1?next=/responses' }), 'https://x.test/v1/responses?next=/responses')
  assert.equal(apiKeyResponsesEndpoint({ baseURL: 'https://x.test/v1/responses?next=1' }), 'https://x.test/v1/responses?next=1')
  assert.equal(subscriptionEndpoint({ baseURL: 'https://chatgpt.com/backend-api?x=1' }), 'https://chatgpt.com/backend-api/codex/responses?x=1')
})

test('source headers never override bridge-managed Codex headers through mixed case', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'gateway-token'
  const calls = []
  globalThis.fetch = async (_url, init) => {
    calls.push(init.headers)
    return sseResponse([
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', content: [] } },
      { type: 'response.output_text.delta', output_index: 0, delta: 'ok' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] } },
      { type: 'response.completed', response: { id: 'r', status: 'completed', output: [] } },
    ])
  }
  const editor = {
    configuration() {
      return [{
        override: {
          providers: {
            gw: {
              api: 'openai-responses',
              baseURL: 'http://mock.invalid/v1',
              apiKeyEnv: 'WBCN_API_KEY',
              headers: {
                'X-Codex-Turn-Metadata': 'FAKE-TURN-META',
                'X-Codex-Beta-Features': 'evil-beta',
                'X-OpenAI-Internal-Codex-Responses-Lite': 'false',
                Originator: 'evil-originator',
                'Session-Id': 'evil-session',
                'X-Client-Request-Id': 'evil-client',
                'X-Good': 'kept',
              },
            },
          },
        },
      }]
    },
  }
  const ctx = { get(name) { return name === 'configEditor' ? editor : undefined } }
  try {
    for await (const _chunk of streamResponses(ctx, {
      model: 'm', sessionId: 'sess-source-collision',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    }, {
      upstreamProvider: 'gw',
      baseURL: 'http://mock.invalid/v1',
      apiKeyEnv: 'WBCN_API_KEY',
    })) { /* drain */ }
    assert.equal(calls.length, 1)
    const normalized = new Headers(calls[0])
    assert.equal(normalized.get('x-codex-turn-metadata')?.startsWith('FAKE-TURN-META'), false)
    assert.equal(normalized.get('x-codex-beta-features'), 'remote_compaction_v2')
    assert.equal(normalized.get('x-openai-internal-codex-responses-lite'), null)
    assert.notEqual(normalized.get('originator'), 'evil-originator')
    assert.notEqual(normalized.get('session-id'), 'evil-session')
    assert.notEqual(normalized.get('x-client-request-id'), 'evil-client')
    assert.equal(normalized.get('x-good'), 'kept')
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('API-key fetch disables redirects and rejects credentials with control characters', async () => {
  const previousKey = process.env.WBCN_API_KEY
  process.env.WBCN_API_KEY = 'key-with\nINJECTED-SECRET-SUFFIX'
  const ctx = { get() { return undefined } }
  const options = { model: 'm', sessionId: 'sess-api-key-validate', messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }] }
  let fetched = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => { fetched += 1; throw new Error('must not fetch') }
  try {
    const chunks = []
    for await (const chunk of streamResponses(ctx, options, { baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) chunks.push(chunk)
    assert.equal(fetched, 0)
    const finish = chunks.find((chunk) => chunk.type === 'finish')
    assert.equal(finish.reason.kind, 'error')
    assert.doesNotMatch(finish.reason.failure.message, /INJECTED-SECRET-SUFFIX/)
    assert.match(finish.reason.failure.message, /credential|invalid/i)

    process.env.WBCN_API_KEY = 'good-key'
    let seenRedirect
    globalThis.fetch = async (_url, init) => {
      seenRedirect = init.redirect
      return sseResponse([
        { type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', content: [] } },
        { type: 'response.output_text.delta', output_index: 0, delta: 'ok' },
        { type: 'response.output_item.done', output_index: 0, item: { type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] } },
        { type: 'response.completed', response: { id: 'r', status: 'completed', output: [] } },
      ])
    }
    for await (const _chunk of streamResponses(ctx, { ...options, sessionId: 'sess-redirect' }, { baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) { /* drain */ }
    assert.equal(seenRedirect, 'error')
  } finally {
    globalThis.fetch = originalFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('binding allowlist applies to the configured reviewModel as well as the parent model', async () => {
  const previousKey = process.env.WBCN_API_KEY
  process.env.WBCN_API_KEY = 'test-key'
  const ctx = { get() { return undefined } }
  const chunks = []
  try {
    for await (const chunk of streamResponses(ctx, {
      model: 'allowed',
      sessionId: 'sess-review-allowlist',
      messages: [{ role: 'user', source: { kind: 'codex-review' }, id: 'r1', content: [{ type: 'text', text: 'Review the current code changes' }] }],
    }, {
      baseURL: 'http://mock.invalid/v1',
      apiKeyEnv: 'WBCN_API_KEY',
      models: ['allowed'],
      reviewModel: 'blocked-review-model',
      __fetch: async () => { throw new Error('must not dispatch') },
    })) chunks.push(chunk)
    const finish = chunks.find((chunk) => chunk.type === 'finish')
    assert.equal(finish.reason.kind, 'error')
    assert.match(finish.reason.failure.message, /review|not allowed|allowlist/i)
  } finally {
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('API-key routes forward source headers, support source-header and keyless modes, and keep auth precedence', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'gateway-token'
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), headers: init.headers })
    return sseResponse([
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', content: [] } },
      { type: 'response.output_text.delta', output_index: 0, delta: 'ok' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] } },
      { type: 'response.completed', response: { id: 'r', status: 'completed', output: [] } },
    ])
  }
  const editor = {
    configuration() {
      return [{
        override: {
          providers: {
            gw: {
              api: 'openai-responses',
              baseURL: 'http://mock.invalid/v1',
              apiKeyEnv: 'WBCN_API_KEY',
              headers: {
                'X-Client-Title': 'Replica Third Party',
                Authorization: 'Bearer source-auth-token',
                'X-API-Key': 'source-api-key',
              },
            },
          },
        },
      }]
    },
  }
  const headerValue = (headers, name) => Object.entries(headers ?? {})
    .find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1]
  const ctx = {
    get(name) {
      if (name === 'configEditor') return editor
      return undefined
    },
  }
  const options = {
    model: 'm',
    sessionId: 'sess-source-headers',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
  }
  try {
    for await (const _chunk of streamResponses(ctx, options, {
      upstreamProvider: 'gw',
      baseURL: 'http://mock.invalid/v1',
      apiKeyEnv: 'WBCN_API_KEY',
    })) { /* drain */ }
    for await (const _chunk of streamResponses(ctx, options, {
      upstreamProvider: 'gw',
      baseURL: 'http://mock.invalid/v1',
      credentialMode: 'source-headers',
    })) { /* drain */ }
    for await (const _chunk of streamResponses(ctx, options, {
      upstreamProvider: 'gw',
      baseURL: 'http://mock.invalid/v1',
      credentialMode: 'none',
    })) { /* drain */ }
    assert.equal(calls.length, 3)
    // bearer mode: generated Authorization wins, source auth headers are suppressed, other source headers relay.
    assert.equal(headerValue(calls[0].headers, 'authorization'), 'Bearer gateway-token')
    assert.equal(headerValue(calls[0].headers, 'x-api-key'), undefined)
    assert.equal(headerValue(calls[0].headers, 'x-client-title'), 'Replica Third Party')
    // source-headers mode: no generated bearer, source auth headers relay, no apiKeyEnv needed.
    assert.equal(headerValue(calls[1].headers, 'authorization'), 'Bearer source-auth-token')
    assert.equal(headerValue(calls[1].headers, 'x-api-key'), 'source-api-key')
    assert.equal(headerValue(calls[1].headers, 'x-client-title'), 'Replica Third Party')
    // none mode: no auth headers but non-auth source headers still relay.
    assert.equal(headerValue(calls[2].headers, 'authorization'), undefined)
    assert.equal(headerValue(calls[2].headers, 'x-api-key'), undefined)
    assert.equal(headerValue(calls[2].headers, 'x-client-title'), 'Replica Third Party')
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('officialModelProfiles:false keeps apply_patch and tool_search for unknown third-party model slugs', () => {
  const tools = [
    { name: 'exec_command', description: 'exec', parameters: { type: 'object', properties: {} } },
    { name: 'apply_patch', description: 'patch', parameters: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'] } },
    { name: 'tool_search', description: 'search', parameters: { type: 'object', properties: {} } },
    { name: 'web_fetch', description: 'fetch', parameters: { type: 'object', properties: {} } },
    { name: 'timeline_tree', description: 'timeline', parameters: { type: 'object', properties: {} } },
  ]
  const body = buildResponsesRequest({
    model: 'deepseek/deepseek-v4.1-flash-1214-free',
    system: 'BASE PROMPT\n\nFilesystem sandboxing defines which files can be read or written.',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    tools,
  }, {
    officialModelProfiles: false,
    namespaces: true,
    toolSearch: true,
    freeformApplyPatch: true,
  })
  const names = body.tools.flatMap((tool) => tool.type === 'namespace'
    ? tool.tools.map((member) => member.name)
    : tool.type === 'tool_search' ? ['tool_search'] : [tool.name])
  assert.ok(names.includes('exec_command'))
  assert.ok(names.includes('apply_patch'))
  assert.ok(names.includes('tool_search'))
  assert.ok(names.includes('web_fetch'))
  assert.ok(names.includes('timeline_tree'))
})
