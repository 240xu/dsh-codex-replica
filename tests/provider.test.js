import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCodexForwardingAdapter, filterCodexMessages, registerCodexProvider, CODEX_TOOL_ORDER } from '../src/provider.js'
import { resetPresetTransportConfig, setPresetTransportConfig } from '../src/preset-config.js'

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

test('forwarding adapter filters its model catalog through the optional binding allowlist', async () => {
  const ctx = {
    llm: {
      async listModels(provider) {
        return [
          { id: 'gpt-5.5', provider, name: 'GPT-5.5' },
          { id: 'other-model', provider, name: 'Other' },
        ]
      },
    },
  }
  const adapter = createCodexForwardingAdapter(ctx, {
    provider: 'codex-replica',
    upstreamProvider: 'wbcn',
    models: ['gpt-5.5'],
  })
  const models = await adapter.listModels('codex-replica')
  assert.deepEqual(models.map((model) => model.id), ['gpt-5.5'])
  const empty = createCodexForwardingAdapter(ctx, {
    provider: 'codex-replica-empty',
    upstreamProvider: 'wbcn',
    models: [],
  })
  assert.deepEqual(await empty.listModels('codex-replica-empty'), [])
})

test('forwarding adapter requires an explicit upstream provider', () => {
  const ctx = { llm: { registerAdapter() { return () => {} } } }
  assert.throws(() => createCodexForwardingAdapter(ctx, { provider: 'codex-replica' }), /upstreamProvider is required/)
  assert.throws(() => createCodexForwardingAdapter(ctx, { provider: 'codex-replica', upstreamProvider: '' }), /upstreamProvider is required/)
  assert.throws(() => registerCodexProvider(ctx, { provider: 'codex-replica' }), /upstreamProvider is required/)
  assert.equal(typeof createCodexForwardingAdapter(ctx, {
    provider: 'codex-replica',
    upstreamProvider: 'wbcn',
  }).stream, 'function')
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

test('bridge adapters delegate the upstream provider retry policy', async () => {
  const policy = Object.freeze({ mode: 'always', maxRetries: 10 })
  const ctx = {
    llm: {
      providerRetryPolicy(provider) {
        assert.equal(provider, 'wbcn')
        return policy
      },
    },
  }
  const forward = createCodexForwardingAdapter(ctx, { provider: 'codex-replica', upstreamProvider: 'wbcn' })
  assert.equal(forward.providerRetryPolicy('codex-replica'), policy)
  const { createCodexResponsesAdapter } = await import('../src/responses-transport.js')
  const responses = createCodexResponsesAdapter(ctx, { provider: 'codex-replica', upstreamProvider: 'wbcn' })
  assert.equal(responses.providerRetryPolicy('codex-replica'), policy)
  const missing = createCodexForwardingAdapter({ llm: {} }, { provider: 'codex-replica', upstreamProvider: 'wbcn' })
  assert.equal(missing.providerRetryPolicy('codex-replica'), undefined)
  const throwing = createCodexForwardingAdapter({
    llm: { providerRetryPolicy() { throw new Error('not registered') } },
  }, { provider: 'codex-replica', upstreamProvider: 'wbcn' })
  assert.equal(throwing.providerRetryPolicy('codex-replica'), undefined)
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
  assert.equal(first.role, 'system')
  const text = first.content.map((part) => part.text).join('\n')
  assert.match(text, /<skills_instructions>legacy<\/skills_instructions>/)
  assert.match(text, /<permissions instructions>/)
  assert.match(text, /sandbox_mode/ )
  assert.equal(text.includes('<tools>'), false)
  assert.equal(seen[0].messages.some((message) => message.role === 'developer'), false)
  assert.equal(seen[0].messages[1].role, 'user')
})

test('forwarded auxiliary requests keep task messages but exclude runtime snapshots without a session', async () => {
  const seen = []
  const ctx = {
    get(name) { throw new Error(`unexpected service lookup: ${name}`) },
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
    skillsInstructions: '<skills_instructions>must not be injected</skills_instructions>',
    toolsContext: true,
  })
  const messages = [
    { role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'Title prompt' }] },
    { role: 'user', source: { kind: 'dsh-session-title-llm' }, content: [{ type: 'text', text: 'Summarize the session' }] },
    { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'host note' }] },
  ]
  for await (const _chunk of adapter.stream({
    provider: 'codex-replica',
    model: 'deepseek-v4.1-flash',
    purpose: 'session-title',
    messages,
  })) { /* drain */ }
  assert.equal(seen.length, 1)
  assert.deepEqual(seen[0].messages, messages.slice(0, 2))
  assert.equal(seen[0].messages.some((message) => message.source?.kind === 'codex-context'), false)
})

test('forwarded auxiliary requests skip Codex context injection even when a session id is present', async () => {
  const seen = []
  let sessionReads = 0
  const ctx = {
    get(name) {
      if (name === 'sessions') {
        sessionReads += 1
        return { get: (id) => ({ id, header: { cwd: '/tmp/legacy' } }) }
      }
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
    skillsInstructions: '<skills_instructions>must not be injected</skills_instructions>',
    toolsContext: true,
  })
  const messages = [
    { role: 'user', source: { kind: 'dsh-session-title-llm' }, content: [{ type: 'text', text: 'Make a title' }] },
  ]
  for await (const _chunk of adapter.stream({
    provider: 'codex-replica',
    model: 'deepseek-v4.1-flash',
    sessionId: 'session-title-1',
    purpose: 'session-title',
    messages,
  })) { /* drain */ }
  assert.equal(seen.length, 1)
  assert.equal(sessionReads, 0)
  assert.deepEqual(seen[0].messages, messages)
})

test('forwarding strips Responses Lite-only tools from classic requests before upstream', async () => {
  const seen = []
  const ctx = {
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
  })
  const names = [
    'exec_command',
    'exec',
    'wait',
    'sleep',
    'request_user_input_async',
    'send_message_to_user_async',
    'followup_task',
    'interrupt_agent',
    'list_agents',
    'send_message',
    'web_search',
  ]
  const tools = names.map((name) => ({ name }))
  for await (const _chunk of adapter.stream({
    provider: 'codex-replica',
    model: 'gpt-5.5',
    tools,
  })) { /* drain */ }
  assert.equal(seen.length, 1)
  assert.deepEqual(seen[0].tools.map((tool) => tool.name), ['exec_command', 'web_search'])
})

test('forward capture chmods an existing capture file to 0600', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-forward-capture-'))
  try {
    const captureFile = join(dir, 'capture.jsonl')
    await writeFile(captureFile, '', 'utf8')
    await chmod(captureFile, 0o644)
    const ctx = {
      llm: {
        async resolveModelInfo(provider, model) { return { provider, id: model, name: model } },
        async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } },
      },
    }
    const adapter = createCodexForwardingAdapter(ctx, {
      provider: 'codex-replica',
      upstreamProvider: 'wbcn',
      captureFile,
    })
    for await (const _chunk of adapter.stream({
      provider: 'codex-replica',
      model: 'gpt-5.5',
      system: 'sys',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
      tools: [],
    })) { /* drain */ }
    assert.equal((await stat(captureFile)).mode & 0o777, 0o600)
    const records = (await readFile(captureFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(records.length, 1)
    assert.equal(records[0].transport, 'chat-completions-forwarded')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('forward capture refuses to follow a symlinked captureFile', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-forward-capture-link-'))
  try {
    const victim = join(dir, 'victim.txt')
    await writeFile(victim, 'untouched', 'utf8')
    const captureFile = join(dir, 'capture.jsonl')
    await symlink(victim, captureFile)
    const ctx = {
      llm: {
        async resolveModelInfo(provider, model) { return { provider, id: model, name: model } },
        async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } },
      },
    }
    const adapter = createCodexForwardingAdapter(ctx, { provider: 'codex-replica', upstreamProvider: 'wbcn', captureFile })
    for await (const _chunk of adapter.stream({
      provider: 'codex-replica',
      model: 'gpt-5.5',
      system: 'sys',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
      tools: [],
    })) { /* drain */ }
    assert.equal(await readFile(victim, 'utf8'), 'untouched')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('forwarding adapter applies reviewModel and official review effort rules to review turns', async () => {
  const seen = []
  let effortDefaulted = true
  const session = {
    requestHeader: () => (effortDefaulted ? { adapterDefaults: { reasoningEffort: true } } : undefined),
  }
  const ctx = {
    get(name) {
      if (name === 'sessions') return { get: (id) => (id === 's1' ? session : undefined) }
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
  })
  const reviewMessages = [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'change' }] },
    { role: 'user', source: { kind: 'codex-review' }, content: [{ type: 'text', text: 'review' }] },
  ]
  const run = async (streamAdapter, model, reasoningEffort, extra = {}) => {
    for await (const _chunk of streamAdapter.stream({
      provider: 'codex-replica',
      model,
      sessionId: 's1',
      messages: reviewMessages,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      ...extra,
    })) { /* drain */ }
    return seen.at(-1)
  }
  try {
    effortDefaulted = true
    setPresetTransportConfig({ reviewModel: 'nonexistent-model' })
    const syntheticDefault = await run(adapter, 'gpt-5.5', 'medium')
    assert.equal(syntheticDefault.model, 'nonexistent-model')
    assert.equal(Object.hasOwn(syntheticDefault, 'reasoningEffort'), false)

    effortDefaulted = false
    const syntheticExplicit = await run(adapter, 'gpt-5.5', 'high')
    assert.equal(syntheticExplicit.model, 'nonexistent-model')
    assert.equal(syntheticExplicit.reasoningEffort, 'high')

    effortDefaulted = true
    setPresetTransportConfig({ reviewModel: 'openai/gpt-6.3-astra' })
    const namespacedDefault = await run(adapter, 'gpt-5.5', 'medium')
    assert.equal(namespacedDefault.model, 'openai/gpt-6.3-astra')
    assert.equal(namespacedDefault.reasoningEffort, 'low')

    effortDefaulted = false
    setPresetTransportConfig({ reviewModel: 'gpt-5.5-extra' })
    const prefixAdjusted = await run(adapter, 'gpt-6.3-astra', 'max')
    assert.equal(prefixAdjusted.model, 'gpt-5.5-extra')
    assert.equal(prefixAdjusted.reasoningEffort, 'medium')

    setPresetTransportConfig({ reviewModel: 'openai/gpt-6.3-astra' })
    const astraExplicit = await run(adapter, 'gpt-5.5', 'max')
    assert.equal(astraExplicit.reasoningEffort, 'max')

    const nonReview = await run(adapter, 'gpt-5.5', 'medium', {
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }],
    })
    assert.equal(nonReview.model, 'gpt-5.5')
    assert.equal(nonReview.reasoningEffort, 'medium')

    // Binding-level reviewModel is used when the preset does not override it.
    resetPresetTransportConfig()
    const bindingAdapter = createCodexForwardingAdapter(ctx, {
      provider: 'codex-replica',
      upstreamProvider: 'wbcn',
      reviewModel: 'gpt-6.3-astra',
    })
    effortDefaulted = true
    const bindingDefault = await run(bindingAdapter, 'gpt-5.5', 'medium')
    assert.equal(bindingDefault.model, 'gpt-6.3-astra')
    assert.equal(bindingDefault.reasoningEffort, 'low')

    // Empty/whitespace reviewModel fails closed before calling upstream.
    const before = seen.length
    setPresetTransportConfig({ reviewModel: '   ' })
    await assert.rejects(
      () => run(adapter, 'gpt-5.5', 'medium'),
      /reviewModel must not be empty/,
    )
    assert.equal(seen.length, before)
  } finally {
    resetPresetTransportConfig()
  }
})

test('forwarding adapter resolves review model profiles from the effective catalog', async () => {
  const seen = []
  let effortDefaulted = true
  const session = {
    requestHeader: () => (effortDefaulted ? { adapterDefaults: { reasoningEffort: true } } : undefined),
  }
  const ctx = {
    get(name) {
      if (name === 'sessions') return { get: (id) => (id === 's1' ? session : undefined) }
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
  const reviewMessages = [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'change' }] },
    { role: 'user', source: { kind: 'codex-review' }, content: [{ type: 'text', text: 'review' }] },
  ]
  const run = async (streamAdapter, reasoningEffort) => {
    for await (const _chunk of streamAdapter.stream({
      provider: 'codex-replica',
      model: 'gpt-5.5',
      sessionId: 's1',
      messages: reviewMessages,
      reasoningEffort,
    })) { /* drain */ }
    return seen.at(-1)
  }
  const catalog = {
    models: [{
      slug: 'custom-reviewer',
      use_responses_lite: true,
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }],
      default_reasoning_level: 'low',
    }],
  }
  try {
    setPresetTransportConfig({ reviewModel: 'custom-reviewer', modelCatalogJson: catalog })
    const presetAdapter = createCodexForwardingAdapter(ctx, {
      provider: 'codex-replica',
      upstreamProvider: 'wbcn',
    })
    effortDefaulted = true
    const presetDefault = await run(presetAdapter, 'medium')
    assert.equal(presetDefault.model, 'custom-reviewer')
    assert.equal(presetDefault.reasoningEffort, 'low')

    effortDefaulted = false
    const presetAdjusted = await run(presetAdapter, 'max')
    assert.equal(presetAdjusted.model, 'custom-reviewer')
    assert.equal(presetAdjusted.reasoningEffort, 'medium')

    resetPresetTransportConfig()
    const bindingAdapter = createCodexForwardingAdapter(ctx, {
      provider: 'codex-replica',
      upstreamProvider: 'wbcn',
      reviewModel: 'custom-reviewer',
      modelCatalogJson: catalog,
    })
    effortDefaulted = true
    const bindingDefault = await run(bindingAdapter, 'medium')
    assert.equal(bindingDefault.model, 'custom-reviewer')
    assert.equal(bindingDefault.reasoningEffort, 'low')
  } finally {
    resetPresetTransportConfig()
  }
})

test('forwarding adapter omits review effort when the effective catalog profile has no default', async () => {
  const seen = []
  let effortDefaulted = true
  const session = {
    requestHeader: () => (effortDefaulted ? { adapterDefaults: { reasoningEffort: true } } : undefined),
  }
  const ctx = {
    get(name) {
      if (name === 'sessions') return { get: (id) => (id === 's1' ? session : undefined) }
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
  })
  const reviewMessages = [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'change' }] },
    { role: 'user', source: { kind: 'codex-review' }, content: [{ type: 'text', text: 'review' }] },
  ]
  try {
    // The partial override replaces the supported levels, so the inherited low
    // default no longer applies and the adapter must not invent medium.
    setPresetTransportConfig({
      reviewModel: 'gpt-6.3-astra',
      modelCatalogJson: {
        models: [{
          slug: 'gpt-6.3-astra',
          supported_reasoning_levels: [{ effort: 'high' }],
          default_reasoning_level: 'low',
        }],
      },
    })
    effortDefaulted = true
    for await (const _chunk of adapter.stream({
      provider: 'codex-replica',
      model: 'gpt-5.5',
      sessionId: 's1',
      messages: reviewMessages,
      reasoningEffort: 'medium',
    })) { /* drain */ }
    const defaulted = seen.at(-1)
    assert.equal(defaulted.model, 'gpt-6.3-astra')
    assert.equal(defaulted.reasoningEffort, undefined)
    assert.equal(Object.hasOwn(defaulted, 'reasoningEffort'), false)

    effortDefaulted = false
    for await (const _chunk of adapter.stream({
      provider: 'codex-replica',
      model: 'gpt-5.5',
      sessionId: 's1',
      messages: reviewMessages,
      reasoningEffort: 'high',
    })) { /* drain */ }
    const explicit = seen.at(-1)
    assert.equal(explicit.reasoningEffort, 'high')
  } finally {
    resetPresetTransportConfig()
  }
})

test('legacy forwarding merges DSH skills from the codex-skills catalog without replaying it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-provider-skills-'))
  try {
    const codexHome = join(dir, 'codex-home')
    const cwd = join(dir, 'project')
    await mkdir(join(codexHome, 'skills', '.system', 'sys'), { recursive: true })
    await writeFile(join(codexHome, 'skills', '.system', 'sys', 'SKILL.md'), '---\nname: sys\ndescription: Sys\n---\n', 'utf8')
    await mkdir(cwd, { recursive: true })
    const catalog = {
      role: 'user',
      source: {
        kind: 'codex-skills',
        entries: [
          { name: 'demo', description: 'Demo', filePath: join(cwd, '.dsh', 'skills', 'demo', 'SKILL.md') },
          { name: 'runtime', description: 'Runtime' },
        ],
      },
      id: 'skills-1',
      content: [{ type: 'text', text: 'CATALOG-MARKER' }],
    }
    const user = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }
    const seen = []
    const ctx = {
      get(name) {
        if (name === 'sessions') return { get: (id) => ({ id, header: { cwd } }) }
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
      skillsInstructions: true,
      codexHome,
    })
    for await (const _chunk of adapter.stream({
      provider: 'codex-replica',
      model: 'm',
      sessionId: 's-legacy-skills',
      messages: [catalog, user],
    })) { /* drain */ }
    assert.equal(seen.length, 1)
    const messages = seen[0].messages
    assert.equal(messages[0].role, 'system')
    const text = messages[0].content.map((part) => part.text).join('\n')
    assert.match(text, /- sys: \(file: r0\/sys\/SKILL\.md\)/)
    assert.match(text, /- demo: \(file: r1\/SKILL\.md\)/)
    assert.match(text, /- runtime: \(package: runtime\)/)
    assert.equal(JSON.stringify(messages).includes('CATALOG-MARKER'), false)
    assert.equal(messages.some((message) => message.source?.kind === 'codex-skills'), false)
    assert.equal(messages[1].role, 'user')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('forwarded translation requests are auxiliary and skip Codex context injection', async () => {
  const seen = []
  let sessionReads = 0
  const ctx = {
    get(name) {
      if (name === 'sessions') {
        sessionReads += 1
        return { get: (id) => ({ id, header: { cwd: '/tmp' } }) }
      }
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
    skillsInstructions: '<skills_instructions>must not be injected</skills_instructions>',
    toolsContext: true,
  })
  const messages = [
    { role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'Translate to Chinese.' }] },
    { role: 'user', source: { kind: 'dsh-translation-llm' }, content: [{ type: 'text', text: 'Hello' }] },
  ]
  for await (const _chunk of adapter.stream({
    provider: 'codex-replica',
    model: 'deepseek-v4.1-flash',
    sessionId: 'session-translation-1',
    purpose: 'translation',
    messages,
    tools: [{ name: 'exec', description: 'exec', parameters: { type: 'object', properties: {} } }],
  })) { /* drain */ }
  assert.equal(seen.length, 1)
  assert.equal(sessionReads, 0)
  assert.deepEqual(seen[0].messages, messages)
  assert.equal('tools' in seen[0], false)
})

test('forwarding adapter enforces the binding allowlist in resolveModel and stream', async () => {
  const ctx = {
    llm: {
      async listModels() { return [{ id: 'allowed' }, { id: 'blocked' }] },
      async resolveModelInfo(provider, model) { return { provider, id: model, name: model } },
      async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } },
    },
  }
  const adapter = createCodexForwardingAdapter(ctx, {
    provider: 'codex-replica',
    upstreamProvider: 'wbcn',
    models: ['allowed'],
  })
  assert.deepEqual((await adapter.listModels('codex-replica')).map((model) => model.id), ['allowed'])
  await assert.rejects(adapter.resolveModel('codex-replica', 'blocked'), /not allowed|allowlist/i)
  await assert.rejects(async () => {
    for await (const _chunk of adapter.stream({
      provider: 'codex-replica',
      model: 'blocked',
      messages: [],
    })) { /* drain */ }
  }, /not allowed|allowlist/i)
})

test('bridge adapter retry policy follows upstream registration updates', async () => {
  const { watchUpstreamRetryPolicy } = await import('../src/provider-entry.js')
  const listeners = new Map()
  const replaced = []
  const handle = Object.assign(() => {}, { replace(routes) { replaced.push(routes) } })
  let policy
  const adapter = {
    providerRetryPolicy(route) {
      assert.equal(route, 'codex-replica')
      return policy
    },
  }
  const ctx = {
    on(event, handler) {
      listeners.set(event, handler)
      return () => listeners.delete(event)
    },
  }
  const dispose = watchUpstreamRetryPolicy(ctx, handle, ['codex-replica'], adapter)
  assert.equal(replaced.length, 0)
  // Upstream is not registered yet; an unrelated adapter update changes nothing.
  listeners.get('llm/adapters-updated')()
  assert.equal(replaced.length, 0)
  policy = Object.freeze({ mode: 'always', maxRetries: 10 })
  listeners.get('llm/adapters-updated')()
  assert.deepEqual(replaced, [['codex-replica']])
  // The replace emits another update; a stable policy must not re-register.
  listeners.get('llm/adapters-updated')()
  assert.equal(replaced.length, 1)
  // Later policy changes propagate.
  policy = Object.freeze({ mode: 'normal', maxRetries: 2 })
  listeners.get('llm/adapters-updated')()
  assert.equal(replaced.length, 2)
  dispose()
  assert.equal(listeners.has('llm/adapters-updated'), false)
})

test('forwarding adapter rejects a reviewModel outside the binding allowlist', async () => {
  let streamed = 0
  const ctx = {
    llm: {
      async resolveModelInfo(provider, model) { return { provider, id: model, name: model } },
      async *stream(options) { streamed += 1; yield { type: 'finish', reason: { kind: 'stop' } } },
    },
  }
  const adapter = createCodexForwardingAdapter(ctx, {
    provider: 'codex-replica',
    upstreamProvider: 'wbcn',
    models: ['allowed'],
    reviewModel: 'blocked-review-model',
  })
  await assert.rejects(async () => {
    for await (const _chunk of adapter.stream({
      provider: 'codex-replica',
      model: 'allowed',
      messages: [{ role: 'user', source: { kind: 'codex-review' }, content: [{ type: 'text', text: 'review' }] }],
    })) { /* drain */ }
  }, /not allowed|allowlist|review/i)
  assert.equal(streamed, 0)
})

test('allowlist rejections carry UNKNOWN_MODEL failure metadata', async () => {
  const ctx = {
    llm: {
      async resolveModelInfo(provider, model) { return { provider, id: model, name: model } },
      async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } },
    },
  }
  const adapter = createCodexForwardingAdapter(ctx, { provider: 'codex-replica', upstreamProvider: 'wbcn', models: ['allowed'] })
  await assert.rejects(adapter.resolveModel('codex-replica', 'blocked'), (error) => {
    assert.equal(error.code, 'UNKNOWN_MODEL')
    assert.equal(error.failure?.code, 'UNKNOWN_MODEL')
    return true
  })
})
