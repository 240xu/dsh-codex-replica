import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildResponsesRequest } from '../src/responses-transport.js'
import { rememberExplicitResume, rememberSubagentPath, resetSubagentPaths } from '../src/subagent-paths.js'
import { captureChildForkSnapshot, rememberRequestInput, rememberResponseToolItems, resetForkHistoryForTests } from '../src/fork-history.js'
import { encodeV2Deliveries, parseV2Deliveries } from '../src/multiagent-v2-messages.js'

function request(model, messages, sessionId = 'root-session') {
  return buildResponsesRequest({
    model,
    system: 'BASE PROMPT',
    sessionId,
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] },
      ...messages,
    ],
    tools: [{ name: 'exec_command', description: 'exec', parameters: { type: 'object', properties: {} } }],
  }, { skillsInstructions: false, toolsContext: false })
}

function settled(senderSessionId, text = 'CHILD-OK') {
  return {
    role: 'user',
    source: { kind: 'subagent-settled', senderSessionId, stopReason: 'completed' },
    content: [
      { type: 'text', text: 'Background subagent worker finished.' },
      { type: 'text', text: 'Its closing message:' },
      { type: 'text', text },
    ],
  }
}

test('V2 completion notices render FINAL_ANSWER with canonical task and sender paths', () => {
  resetSubagentPaths()
  rememberSubagentPath('manager-session', { taskPath: '/root/manager', rootId: 'root-session', name: 'manager' })
  rememberSubagentPath('child-session', { taskPath: '/root/manager/worker', parentPath: '/root/manager', rootId: 'root-session', name: 'worker' })
  const body = request('gpt-6.3-astra', [settled('child-session')], 'manager-session')
  const message = body.input.find((item) => item.type === 'agent_message')
  assert.ok(message)
  assert.equal(message.author, '/root/manager/worker')
  assert.equal(message.recipient, '/root/manager')
  assert.equal(message.content[0].type, 'input_text')
  assert.equal(message.content[0].text, 'Message Type: FINAL_ANSWER\nTask name: /root/manager\nSender: /root/manager/worker\nPayload:\nCHILD-OK')
  assert.equal(body.input.some((item) => item.role === 'user' && String(item.content?.[0]?.text).includes('<subagent_notification>')), false)
})

test('V1 completion notices keep subagent_notification shapes', () => {
  resetSubagentPaths()
  const body = request('gpt-5.5', [settled('child-session')])
  const notification = body.input.find((item) => item.role === 'user' && String(item.content?.[0]?.text).startsWith('<subagent_notification>'))
  assert.ok(notification)
  assert.equal(notification.content[0].text, '<subagent_notification>\n{"agent_path":"child-session","status":{"completed":"CHILD-OK"}}\n</subagent_notification>')
})

test('V2 inter-agent messages use recipient and sender task paths in both directions', () => {
  resetSubagentPaths()
  rememberSubagentPath('root-session', { taskPath: '/root', rootId: 'root-session', name: 'root' })
  rememberSubagentPath('child-session', { taskPath: '/root/worker', parentPath: '/root', rootId: 'root-session', name: 'worker' })
  const toRoot = {
    role: 'user',
    source: { kind: 'agent-message', senderSessionId: 'child-session' },
    content: [{ type: 'text', text: 'Agent worker sent a message: ' }, { type: 'text', text: 'REPORT-ROOT' }],
  }
  const rootBody = request('gpt-6.3-astra', [toRoot], 'root-session')
  const rootMessage = rootBody.input.find((item) => item.type === 'agent_message')
  assert.equal(rootMessage.author, '/root/worker')
  assert.equal(rootMessage.recipient, '/root')
  assert.equal(rootMessage.content[0].text, 'Message Type: MESSAGE\nTask name: /root\nSender: /root/worker\nPayload:\nREPORT-ROOT')

  const toChild = {
    role: 'user',
    source: { kind: 'agent-message', senderSessionId: 'root-session' },
    content: [{ type: 'text', text: 'Agent lead sent a message: ' }, { type: 'text', text: 'REPORT-CHILD' }],
  }
  const childBody = request('gpt-6.3-astra', [toChild], 'child-session')
  const childMessage = childBody.input.find((item) => item.type === 'agent_message')
  assert.equal(childMessage.author, '/root')
  assert.equal(childMessage.recipient, '/root/worker')
  assert.equal(childMessage.content[0].text, 'Message Type: MESSAGE\nTask name: /root/worker\nSender: /root\nPayload:\nREPORT-CHILD')
})

test('V2 completion notice without a known sender path falls back to the session id', () => {
  resetSubagentPaths()
  const body = request('gpt-6.3-astra', [settled('unknown-child')], 'root-session')
  const message = body.input.find((item) => item.type === 'agent_message')
  assert.equal(message.author, 'unknown-child')
  assert.equal(message.recipient, '/root')
  assert.equal(message.content[0].text, 'Message Type: FINAL_ANSWER\nTask name: /root\nSender: unknown-child\nPayload:\nCHILD-OK')
})

test('V1 agent-message deliveries stay raw user messages after the initial task', () => {
  resetSubagentPaths()
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    system: 'BASE PROMPT',
    sessionId: 'child-session',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'CHILD-OK task' }] },
      { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'CHILD-OK' }] },
      {
        role: 'user',
        source: { kind: 'agent-message', senderSessionId: 'root-session' },
        content: [{ type: 'text', text: 'Agent lead sent a message: ' }, { type: 'text', text: 'SECOND-OK' }],
      },
    ],
    tools: [{ name: 'exec_command', description: 'exec', parameters: { type: 'object', properties: {} } }],
  }, {
    skillsInstructions: false,
    toolsContext: false,
    __sessionHeader: { id: 'child-session', parentSession: 'root-session', origin: 'subagent', delegationDepth: 1 },
  })
  const users = body.input.filter((item) => item.role === 'user')
  assert.equal(users.at(-1).content[0].text, 'SECOND-OK')
  assert.equal(body.input.some((item) => item.type === 'agent_message'), false)
})

test('V2 fork children synthesize parent history, NEW_TASK agent_message, and warm_fork metadata', () => {
  resetSubagentPaths()
  resetForkHistoryForTests()
  rememberRequestInput('parent-1', [
    {
      type: 'additional_tools',
      role: 'developer',
      tools: [{
        name: 'functions',
        tools: [{ name: 'exec' }, { name: 'request_user_input_async' }, { name: 'send_message_to_user_async' }],
      }],
    },
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'BASE' }] },
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'PERMS' }] },
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<multi_agent_role>root</multi_agent_role>' }] },
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<multi_agent_mode>mode</multi_agent_mode>' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n  <cwd>/w</cwd>\n</environment_context>' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'spawn child' }] },
  ])
  rememberResponseToolItems('parent-1', [{
    type: 'function_call', id: 'fc_spawn_1', call_id: 'call_spawn_1', name: 'spawn_agent',
    namespace: 'collaboration', arguments: '{"task_name":"worker","message":"Reply CHILD"}', status: 'completed',
  }])
  captureChildForkSnapshot({
    childId: 'child-1', parentSessionId: 'parent-1', callId: 'call_spawn_1',
    taskName: 'worker', taskPath: '/root/worker', message: 'Reply CHILD', authorPath: '/root', fork: true,
  })
  rememberSubagentPath('child-1', { taskPath: '/root/worker', rootId: 'parent-1', name: 'worker' })
  const rliteTools = [
    'exec', 'wait', 'request_user_input_async', 'send_message_to_user_async', 'list_agent_models',
    'sleep', 'followup_task', 'interrupt_agent', 'list_agents', 'send_message', 'spawn_agent', 'wait_agent',
  ].map((name) => ({ name, description: name, parameters: { type: 'object', properties: {} } }))
  const parentState = { contextWindowId: 'ctx-parent' }
  const body = buildResponsesRequest({
    model: 'gpt-6.3-astra',
    sessionId: 'child-1',
    system: 'BASE\n\nFilesystem sandboxing defines which files can be read or written.',
    messages: [
      { role: 'user', source: { kind: 'codex-context' }, content: [{ type: 'text', text: '<environment_context>child</environment_context>' }] },
      {
        role: 'user',
        source: { kind: 'agent-message', senderSessionId: 'parent-1' },
        content: [{ type: 'text', text: 'Agent lead sent a message: ' }, { type: 'text', text: 'Reply CHILD' }],
      },
    ],
    tools: rliteTools,
  }, {
    skillsInstructions: false,
    toolsContext: true,
    __permissionText: 'Filesystem sandboxing defines which files can be read or written.',
    __sessionHeader: { id: 'child-1', parentSession: 'parent-1', origin: 'subagent', delegationDepth: 1 },
    __state: { sessions: new Map([['parent-1', parentState]]) },
  })
  const texts = body.input.map((item) => item?.content?.[0]?.text ?? item?.type ?? item?.role)
  assert.ok(texts.includes('<environment_context>\n  <cwd>/w</cwd>\n</environment_context>'))
  assert.ok(texts.includes('spawn child'))
  assert.ok(texts.includes('Reply CHILD') === false)
  const spawnCall = body.input.find((item) => item.type === 'function_call' && item.call_id === 'call_spawn_1')
  assert.equal(spawnCall.id, 'fc_spawn_1')
  const aborted = body.input.find((item) => item.type === 'function_call_output' && item.call_id === 'call_spawn_1')
  assert.equal(aborted.output, 'aborted')
  const newTask = body.input.find((item) => item.type === 'agent_message')
  assert.equal(newTask.author, '/root')
  assert.equal(newTask.recipient, '/root/worker')
  assert.equal(newTask.content[1].type, 'encrypted_content')
  assert.equal(newTask.content[1].encrypted_content, 'Reply CHILD')
  const removed = body.input.find((item) => item.role === 'developer' && String(item.content?.[0]?.text).startsWith('The following tools are no longer available'))
  assert.match(removed.content[0].text, /functions\.request_user_input_async/)
  const meta = JSON.parse(body.client_metadata['x-codex-turn-metadata'])
  assert.equal(meta.agent_name, '/root/worker')
  assert.equal(meta.history_initialization, 'warm_fork')
  assert.equal(meta.context_window_id, 'ctx-parent')
  resetForkHistoryForTests()
})

test('V2 plaintext tool calls render NEW_TASK and MESSAGE payloads as single input_text content', () => {
  resetSubagentPaths()
  resetForkHistoryForTests()
  rememberRequestInput('parent-1', [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n  <cwd>/w</cwd>\n</environment_context>' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'spawn child' }] },
  ])
  rememberResponseToolItems('parent-1', [{
    type: 'function_call', id: 'fc_spawn_pt', call_id: 'call_spawn_pt', name: 'spawn_agent',
    namespace: 'collaboration', arguments: '{"task_name":"worker","message":"Reply CHILD"}',
    encrypted_function_args: [], status: 'completed',
  }])
  captureChildForkSnapshot({
    childId: 'child-pt', parentSessionId: 'parent-1', callId: 'call_spawn_pt',
    taskName: 'worker', taskPath: '/root/worker', message: 'Reply CHILD', authorPath: '/root', fork: true,
  })
  rememberSubagentPath('child-pt', { taskPath: '/root/worker', rootId: 'parent-1', name: 'worker' })
  rememberSubagentPath('parent-1', { taskPath: '/root', rootId: 'parent-1', name: 'root' })
  const rliteTools = [
    'exec', 'wait', 'request_user_input_async', 'send_message_to_user_async', 'list_agent_models',
    'sleep', 'followup_task', 'interrupt_agent', 'list_agents', 'send_message', 'spawn_agent', 'wait_agent',
  ].map((name) => ({ name, description: name, parameters: { type: 'object', properties: {} } }))
  const body = buildResponsesRequest({
    model: 'gpt-6.3-astra',
    sessionId: 'child-pt',
    messages: [
      { role: 'user', source: { kind: 'codex-context' }, content: [{ type: 'text', text: '<environment_context>child</environment_context>' }] },
      {
        role: 'user',
        source: { kind: 'agent-message', senderSessionId: 'parent-1', form: 'relay' },
        content: [{ type: 'text', text: 'Agent lead sent a message: ' }, { type: 'text', text: 'Reply CHILD' }],
      },
    ],
    tools: rliteTools,
  }, {
    skillsInstructions: false,
    toolsContext: true,
    __sessionHeader: { id: 'child-pt', parentSession: 'parent-1', origin: 'subagent', delegationDepth: 1 },
  })
  const newTask = body.input.find((item) => item.type === 'agent_message')
  assert.equal(newTask.content.length, 1)
  assert.equal(
    newTask.content[0].text,
    'Message Type: NEW_TASK\nTask name: /root/worker\nSender: /root\nPayload:\nReply CHILD',
  )
  resetForkHistoryForTests()
})

test('V2 envelope deliveries expand to MESSAGE and NEW_TASK agent_message items with formats', () => {
  resetSubagentPaths()
  rememberSubagentPath('root-session', { taskPath: '/root', rootId: 'root-session', name: 'root' })
  rememberSubagentPath('child-session', { taskPath: '/root/worker', rootId: 'root-session', name: 'worker' })
  const envelope = encodeV2Deliveries([
    { kind: 'MESSAGE', payload: 'QUEUED-MSG', plaintext: true },
    { kind: 'NEW_TASK', payload: 'FOLLOW-UP', plaintext: false },
  ])
  assert.deepEqual(parseV2Deliveries(envelope), [
    { kind: 'MESSAGE', payload: 'QUEUED-MSG', plaintext: true },
    { kind: 'NEW_TASK', payload: 'FOLLOW-UP', plaintext: false },
  ])
  assert.equal(parseV2Deliveries('not-an-envelope'), undefined)
  const body = request('gpt-6.3-astra', [{
    role: 'user',
    source: { kind: 'agent-message', senderSessionId: 'root-session', form: 'relay' },
    content: [{ type: 'text', text: 'Agent lead sent a message: ' }, { type: 'text', text: envelope }],
  }], 'child-session')
  const messages = body.input.filter((item) => item.type === 'agent_message')
  assert.equal(messages.length, 2)
  assert.equal(messages[0].author, '/root')
  assert.equal(messages[0].recipient, '/root/worker')
  assert.equal(
    messages[0].content[0].text,
    'Message Type: MESSAGE\nTask name: /root/worker\nSender: /root\nPayload:\nQUEUED-MSG',
  )
  assert.equal(messages[1].content[0].text, 'Message Type: NEW_TASK\nTask name: /root/worker\nSender: /root\nPayload:\n')
  assert.equal(messages[1].content[1].type, 'encrypted_content')
  assert.equal(messages[1].content[1].encrypted_content, 'FOLLOW-UP')
})

test('V2 tool-aborted outputs, turn_aborted marker, and aborted settlement notices', () => {
  resetSubagentPaths()
  rememberSubagentPath('root-session', { taskPath: '/root', rootId: 'root-session', name: 'root' })
  rememberSubagentPath('child-session', { taskPath: '/root/worker', rootId: 'root-session', name: 'worker' })
  const body = request('gpt-6.3-astra', [
    {
      role: 'assistant',
      content: [{ type: 'tool-call', id: 'call_sleep', name: 'sleep', arguments: '{"duration_ms":30000}' }],
    },
    {
      role: 'tool',
      toolCallId: 'call_sleep',
      isError: true,
      content: [{ type: 'text', text: 'Error: tool call aborted' }],
    },
    {
      role: 'user',
      source: { kind: 'agent-message', senderSessionId: 'root-session', form: 'relay', v2MessageFormat: 'encrypted', v2MessageType: 'NEW_TASK' },
      content: [{ type: 'text', text: 'Agent lead sent a message: ' }, { type: 'text', text: 'AFTER' }],
    },
    {
      role: 'user',
      source: { kind: 'subagent-settled', senderSessionId: 'child-session', stopReason: 'aborted' },
      content: [
        { type: 'text', text: 'Background subagent worker was stopped before it finished.' },
        { type: 'text', text: 'Its closing message:' },
        { type: 'text', text: 'ABORTED' },
      ],
    },
  ], 'child-session')
  const abortedOutput = body.input.find((item) => item.type === 'function_call_output' && item.call_id === 'call_sleep')
  assert.equal(abortedOutput.output, 'aborted by user after 0.0s')
  const markerIndex = body.input.findIndex((item) =>
    item.role === 'developer' && String(item.content?.[0]?.text).startsWith('<turn_aborted>'))
  assert.ok(markerIndex > 0)
  assert.equal(
    body.input[markerIndex].content[0].text,
    '<turn_aborted>\nThe previous turn was interrupted on purpose. Any running unified exec processes may still be running in the background. If any tools/commands were aborted, they may have partially executed.\n</turn_aborted>',
  )
  const followup = body.input.find((item) => item.type === 'agent_message')
  assert.ok(markerIndex < body.input.indexOf(followup))
  assert.equal(followup.content[1].encrypted_content, 'AFTER')
  assert.equal(body.input.some((item) => item.type === 'agent_message' && String(item.content?.[0]?.text).includes('FINAL_ANSWER')), false)
})

test('V2 explicit resume keeps cold_resume history initialization', () => {
  resetSubagentPaths()
  rememberExplicitResume('child-resume')
  const state = { sessions: new Map([['child-resume', { historyInitialization: 'cold_resume' }]]) }
  const body = buildResponsesRequest({
    model: 'gpt-6.3-astra',
    sessionId: 'child-resume',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    tools: [],
  }, {
    __state: state,
    __sessionHeader: { id: 'child-resume', parentSession: 'root-session', origin: 'subagent', delegationDepth: 1 },
  })
  const meta = JSON.parse(body.client_metadata['x-codex-turn-metadata'])
  assert.equal(meta.history_initialization, 'cold_resume')
  resetSubagentPaths()
})
