import test from 'node:test'
import assert from 'node:assert/strict'
import { createCodexForwardingAdapter, filterCodexMessages, CODEX_TOOL_ORDER } from '../src/provider.js'

test('Codex tool order is applied before forwarding upstream', async () => {
  const seen = []
  const ctx = {
    llm: {
      async resolveModelInfo(provider, model) {
        return { provider, id: model, name: model }
      },
      async *stream(options) {
        seen.push(options)
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  const adapter = createCodexForwardingAdapter(ctx, {
    provider: 'codex-replica',
    upstreamProvider: 'wbcn',
  })
  const tools = ['write_stdin', 'web_search', 'exec_command', 'view_image'].map((name) => ({ name }))
  const chunks = []
  for await (const chunk of adapter.stream({
    provider: 'codex-replica',
    model: 'deepseek-v4.1-flash',
    messages: [],
    tools,
  })) chunks.push(chunk)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].provider, 'wbcn')
  assert.deepEqual(seen[0].tools.map((tool) => tool.name), [
    'exec_command',
    'write_stdin',
    'view_image',
    'web_search',
  ])
  assert.equal(chunks[0].type, 'finish')
  assert.ok(CODEX_TOOL_ORDER.includes('apply_patch'))
})

test('forwarding adapter refuses recursion', () => {
  const ctx = { llm: {} }
  assert.throws(
    () => createCodexForwardingAdapter(ctx, {
      provider: 'codex-replica',
      upstreamProvider: 'codex-replica',
    }),
    /must differ/,
  )
})

test('DSH host context injection is filtered out of the forwarded transcript', () => {
  const messages = [
    { role: 'system', source: { kind: 'system-prompt' }, content: [] },
    { role: 'user', source: { kind: 'codex-context' }, content: [] },
    { role: 'user', source: { kind: 'user' }, content: [] },
    { role: 'user', source: { kind: 'runtime-context' }, content: [] },
    { role: 'user', source: { kind: 'repeat-tool-reminder' }, content: [] },
    { role: 'assistant', source: { kind: 'model', provider: 'wbcn', model: 'x' }, content: [] },
    { role: 'tool', source: { kind: 'tool', callId: 'c1' }, content: [] },
    { role: 'user', source: { kind: 'agent-message' }, content: [] },
    { role: 'user', source: { kind: 'subagent-settled' }, content: [] },
  ]
  const kept = filterCodexMessages(messages)
  assert.deepEqual(kept.map((message) => message.source.kind), [
    'system-prompt',
    'codex-context',
    'user',
    'model',
    'tool',
    'agent-message',
    'subagent-settled',
  ])
})

test('provider entry resolves omitted transport to responses and rejects unknown transports', async () => {
  const { resolveTransport } = await import('../src/provider-entry.js')
  assert.equal(resolveTransport({}), 'responses')
  assert.equal(resolveTransport({ transport: 'responses' }), 'responses')
  assert.equal(resolveTransport({ transport: 'chat-completions' }), 'chat-completions')
  assert.equal(resolveTransport({ transport: 'forward' }), 'chat-completions')
  assert.throws(() => resolveTransport({ transport: 'bogus' }), /unsupported transport "bogus"/)
})

test('explicit legacy forwarding prepends permissions/skills/tools developer context when session is available', async () => {
  const seen = []
  const ctx = {
    get(name) {
      if (name === 'sessions') return { get: (id) => ({ id, header: { cwd: '/tmp/legacy' } }) }
      return undefined
    },
    llm: {
      async resolveModelInfo(provider, model) { return { provider, id: model, name: model } },
      async *stream(options) {
        seen.push(options)
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  const adapter = createCodexForwardingAdapter(ctx, {
    provider: 'codex-replica',
    upstreamProvider: 'wbcn',
    skillsInstructions: '<skills_instructions>legacy</skills_instructions>',
    toolsContext: true,
  })
  for await (const _chunk of adapter.stream({
    provider: 'codex-replica',
    model: 'm',
    sessionId: 's-legacy',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [] }],
  })) { /* drain */ }
  const first = seen[0].messages[0]
  assert.equal(first.role, 'developer')
  const text = first.content.map((part) => part.text).join('\n')
  assert.match(text, /<skills_instructions>legacy<\/skills_instructions>/)
  assert.match(text, /<permissions instructions>/)
  assert.match(text, /sandbox_mode/ )
  assert.match(text, /<tools>/)
  assert.equal(seen[0].messages[1].role, 'user')
})
