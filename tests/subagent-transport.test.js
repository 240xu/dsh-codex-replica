import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildResponsesRequest } from '../src/responses-transport.js'
import { rememberSubagentPath, resetSubagentPaths } from '../src/subagent-paths.js'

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
  const message = body.input.find((item) => item.role === 'assistant')
  assert.ok(message)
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
  const rootMessage = rootBody.input.find((item) => item.role === 'assistant' && String(item.content?.[0]?.text).startsWith('Message Type:'))
  assert.equal(rootMessage.content[0].text, 'Message Type: MESSAGE\nTask name: /root\nSender: /root/worker\nPayload:\nREPORT-ROOT')

  const toChild = {
    role: 'user',
    source: { kind: 'agent-message', senderSessionId: 'root-session' },
    content: [{ type: 'text', text: 'Agent lead sent a message: ' }, { type: 'text', text: 'REPORT-CHILD' }],
  }
  const childBody = request('gpt-6.3-astra', [toChild], 'child-session')
  const childMessage = childBody.input.find((item) => item.role === 'assistant' && String(item.content?.[0]?.text).startsWith('Message Type:'))
  assert.equal(childMessage.content[0].text, 'Message Type: MESSAGE\nTask name: /root/worker\nSender: /root\nPayload:\nREPORT-CHILD')
})

test('V2 completion notice without a known sender path falls back to the session id', () => {
  resetSubagentPaths()
  const body = request('gpt-6.3-astra', [settled('unknown-child')], 'root-session')
  const message = body.input.find((item) => item.role === 'assistant')
  assert.equal(message.content[0].text, 'Message Type: FINAL_ANSWER\nTask name: /root\nSender: unknown-child\nPayload:\nCHILD-OK')
})
