import './helpers/isolated-env.js'
import test from 'node:test'
import { recallCodeModeNotifications } from '../src/code-mode-notify.js'
import assert from 'node:assert/strict'
import { registerTools } from '../src/tools.js'
import { rememberResponseToolItems, resetForkHistoryForTests } from '../src/fork-history.js'
import { parseV2Deliveries } from '../src/multiagent-v2-messages.js'
import { protocolUuid } from '../src/protocol-ids.js'

function makeContext({ web = true, subagents = true } = {}) {
  const tools = []
  const services = {
    web: web ? { search: async () => ({ sources: [] }) } : undefined,
    subagents: subagents ? {} : undefined,
  }
  return {
    tools: {
      register(definition) {
        tools.push(definition)
        return () => {}
      },
      getAll() {
        return tools
      },
    },
    get(name) {
      return services[name]
    },
    workingDirectory: {
      async ensure() {
        return process.cwd()
      },
    },
  }
}

function makeExecHarness(options = {}) {
  const tools = new Map()
  const listeners = new Map()
  const services = {
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) },
    workingDirectory: { async ensure() { return options.cwd ?? process.cwd() } },
    ...(options.services ?? {}),
  }
  const ctx = {
    tools: {
      register(definition) { tools.set(definition.name, definition); return () => {} },
      getAll() { return [...tools.values()] },
    },
    get(name) { return services[name] },
    workingDirectory: { async ensure() { return options.cwd ?? process.cwd() } },
    on(event, listener) {
      const set = listeners.get(event) ?? new Set()
      set.add(listener)
      listeners.set(event, set)
      return () => set.delete(listener)
    },
    ...(options.ctx ?? {}),
  }
  const dispose = registerTools(ctx, { enableExecTool: true, ...(options.config ?? {}) })
  const emit = (event, payload) => {
    for (const listener of listeners.get(event) ?? []) listener(payload)
  }
  return { ctx, tools, dispose, emit, listeners }
}

function makeMultiAgentHarness(options = {}) {
  const tools = new Map()
  const activations = new Map()
  const managerCalls = []
  const liveAgents = new Map(options.liveAgents ?? [])
  const headers = new Map(options.headers ?? [])
  const listeners = new Map()
  let counter = 0
  const manager = {
    async startActivation(spec) {
      counter += 1
      const childId = options.childIdFor?.(counter) ?? `child-${counter}`
      let resolveResult
      const result = new Promise((resolve) => { resolveResult = resolve })
      const activation = {
        childId,
        name: spec.name ?? `agent-${counter}`,
        result,
        async dispose() { managerCalls.push(['dispose', childId]) },
      }
      activations.set(childId, { activation, spec, resolve: resolveResult })
      managerCalls.push(['startActivation', spec])
      return activation
    },
    async resolveName(_agent, name) { managerCalls.push(['resolveName', name]); return String(name) },
    interrupt(target, authority) { managerCalls.push(['interrupt', target, authority]) },
    async sendMessage(sender, target, content) { managerCalls.push(['sendMessage', target, content]); return 'msg-sent' },
    ...(options.manager ?? {}),
  }
  const services = {
    subagents: manager,
    sessions: { get: (id) => (headers.has(id) ? { header: headers.get(id) } : undefined) },
    agents: {
      get: (id) => liveAgents.get(id),
      list: () => { throw new Error('agents.list must not be used for scoped multi-agent operations') },
    },
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) },
    workingDirectory: { async ensure() { return options.cwd ?? process.cwd() } },
    ...(options.services ?? {}),
  }
  const ctx = {
    tools: {
      register(definition) { tools.set(definition.name, definition); return () => {} },
      getAll() { return [...tools.values()] },
    },
    get(name) { return services[name] },
    workingDirectory: { async ensure() { return options.cwd ?? process.cwd() } },
    on(event, listener) {
      const set = listeners.get(event) ?? new Set()
      set.add(listener)
      listeners.set(event, set)
      return () => set.delete(listener)
    },
  }
  const dispose = registerTools(ctx, { ...(options.config ?? {}) })
  return {
    ctx,
    tools,
    manager,
    managerCalls,
    activations,
    liveAgents,
    headers,
    listeners,
    dispose,
    emit(event, payload) {
      for (const listener of listeners.get(event) ?? []) listener(payload)
    },
  }
}

test('registers the 14-tool compat Codex surface', () => {
  const ctx = makeContext()
  registerTools(ctx, { enableUpdatePlan: false })
  assert.deepEqual(ctx.tools.getAll().map((tool) => tool.name).sort(), [
    'apply_patch',
    'close_agent',
    'exec_command',
    'image_gen__imagegen',
    'list_agent_models',
    'request_user_input',
    'resume_agent',
    'send_input',
    'spawn_agent',
    'tool_search',
    'view_image',
    'wait_agent',
    'web_search',
    'write_stdin',
  ])
  const exec = ctx.tools.getAll().find((tool) => tool.name === 'exec_command')
  assert.deepEqual(exec.parameters.required, ['cmd'])
  assert.equal(exec.parameters.properties.cmd.type, 'string')
})

test('exec_command require_escalated asks approval and otherwise stays denied', async () => {
  const tools = new Map()
  const approvalCalls = []
  let outcome = 'allowed-once'
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) {
      if (name === 'approval') {
        return {
          effectivePolicy: () => 'ask',
          async request(request) { approvalCalls.push(request); return outcome },
        }
      }
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'workspace-write', workspaceRoot: process.cwd() }) }
      return undefined
    },
    workingDirectory: { async ensure() { return process.cwd() } },
  }
  registerTools(ctx, {})
  const execTool = tools.get('exec_command')
  const agent = { id: 'agent-1', session: { id: 'sess-1' } }
  const allowed = await execTool.execute(
    { cmd: 'printf ok', sandbox_permissions: 'require_escalated', justification: 'run outside workspace' },
    { agent, callId: 'call-esc', signal: undefined },
  )
  assert.match(allowed, /Output:\nok/)
  assert.equal(approvalCalls.length, 1)
  assert.equal(approvalCalls[0].toolName, 'exec_command')
  assert.equal(approvalCalls[0].callId, 'call-esc')
  assert.match(approvalCalls[0].reason, /danger-full-access.*run outside workspace/)
  outcome = 'rejected'
  await assert.rejects(
    () => execTool.execute(
      { cmd: 'printf no', sandbox_permissions: 'require_escalated', justification: 'needs access' },
      { agent, callId: 'call-esc-2', signal: undefined },
    ),
    /sandbox_permissions require_escalated was not approved/,
  )
  await assert.rejects(
    () => execTool.execute(
      { cmd: 'printf no', sandbox_permissions: 'require_escalated' },
      { agent, callId: 'call-esc-3', signal: undefined },
    ),
    /requires a non-empty justification/,
  )
})

test('exec_command in workspace-write uses the sandbox service and fails closed when absent', async () => {
  const tools = new Map()
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) {
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'workspace-write', workspaceRoot: process.cwd() }) }
      if (name === 'sandbox') {
        return {
          async confine(argv) {
            return { argv: ['/bin/bash', '-c', `printf 'confined:'; ${argv[2]}`], enforcement: 'full', denialSignatures: [], runnerFailureRules: [] }
          },
        }
      }
      return undefined
    },
    workingDirectory: { async ensure() { return process.cwd() } },
  }
  registerTools(ctx, {})
  const result = await tools.get('exec_command').execute({ cmd: 'printf hi', login: false }, { agent: { id: 'a', session: { id: 's' } } })
  assert.match(result, /Output:\nconfined:hi/)
  const noSandbox = new Map()
  const ctx2 = {
    tools: { register(def) { noSandbox.set(def.name, def); return () => {} }, getAll() { return [...noSandbox.values()] } },
    get(name) {
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'workspace-write', workspaceRoot: process.cwd() }) }
      return undefined
    },
    workingDirectory: { async ensure() { return process.cwd() } },
  }
  registerTools(ctx2, {})
  await assert.rejects(
    () => noSandbox.get('exec_command').execute({ cmd: 'printf hi' }, { agent: { id: 'a', session: { id: 's' } } }),
    /SANDBOX_UNAVAILABLE/,
  )
})

test('update_plan is opt-in to match Codex gpt-5.5 defaults', () => {
  const off = makeContext()
  registerTools(off, {})
  assert.equal(off.tools.getAll().some((tool) => tool.name === 'update_plan'), false)

  const on = makeContext()
  registerTools(on, { enableUpdatePlan: true })
  assert.equal(on.tools.getAll().some((tool) => tool.name === 'update_plan'), true)
})

test('optional capabilities disappear when their services are absent', () => {
  const ctx = makeContext({ web: false, subagents: false })
  registerTools(ctx, {})
  const names = ctx.tools.getAll().map((tool) => tool.name)
  assert.equal(names.includes('web_search'), false)
  assert.equal(names.includes('spawn_agent'), false)
  assert.equal(names.includes('list_agent_models'), true)
})

test('request_user_input serializes Codex RequestUserInputResponse shape', async () => {
  const { registerTools } = await import('../src/tools.js')
  const tools = new Map()
  const userQuestions = {
    async ask() {
      return { answers: [{ id: 'q1', selected: ['Yes (Recommended)'], custom: 'more detail' }] }
    },
  }
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) { return name === 'userQuestions' ? userQuestions : undefined },
    effect() {},
  }
  registerTools(ctx, { modeOf: () => 'plan' })
  const result = await tools.get('request_user_input').execute(
    { questions: [{ id: 'q1', header: 'H', question: 'Q?', options: [{ label: 'Yes (Recommended)', description: 'd' }] }] },
    { signal: undefined },
  )
  assert.deepEqual(JSON.parse(result), {
    answers: { q1: { answers: ['Yes (Recommended)', 'user_note: more detail'] } },
  })
})

test('request_user_input uses the mode restored from the session log', async () => {
  const { resolveMode } = await import('../src/modes.js')
  const tools = new Map()
  let asked = 0
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) { return name === 'userQuestions' ? { async ask() { asked += 1; return { answers: [] } } } : undefined },
    effect() {},
  }
  const state = { modes: new Map() }
  registerTools(ctx, { modeOf: (agent) => resolveMode(agent, state) })
  const agent = {
    id: 'agent-plan',
    session: {
      id: 'sess-plan',
      snapshotEvents: () => [
        { type: 'user/message', data: { source: { kind: 'codex-mode' }, content: [{ type: 'text', text: '<collaboration_mode># Plan Mode (Conversational)\n</collaboration_mode>' }] } },
      ],
    },
  }
  await tools.get('request_user_input').execute(
    { questions: [{ id: 'q1', header: 'H', question: 'Q?', options: [{ label: 'A', description: 'd' }] }] },
    { agent, signal: undefined },
  )
  assert.equal(asked, 1)
})

test('request_user_input rejects calls outside Plan mode like Codex', async () => {
  const tools = new Map()
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) { return name === 'userQuestions' ? { async ask() { return { answers: [] } } } : undefined },
    effect() {},
  }
  registerTools(ctx, {})
  await assert.rejects(
    () => tools.get('request_user_input').execute(
      { questions: [{ id: 'q1', header: 'H', question: 'Q?', options: [{ label: 'A', description: 'd' }] }] },
      { signal: undefined, agent: { id: 'agent-1' } },
    ),
    /request_user_input is unavailable in Default mode/,
  )
  const tool = tools.get('request_user_input')
  assert.equal(
    tool.description,
    'Request user input for one to three short questions and wait for the response. This tool is only available in Plan mode.',
  )
})

test('request_user_input reports the root-thread error in review turns', async () => {
  const tools = new Map()
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) { return name === 'userQuestions' ? { async ask() { return { answers: [] } } } : undefined },
    effect() {},
  }
  registerTools(ctx, {})
  const agent = {
    id: 'review-agent',
    session: {
      id: 'review-session',
      header: {},
      snapshotEvents: () => [
        { type: 'user/message', data: { role: 'user', source: { kind: 'codex-review' }, content: [{ type: 'text', text: 'review prompt' }] } },
      ],
    },
  }
  await assert.rejects(
    () => tools.get('request_user_input').execute(
      { questions: [{ id: 'q1', header: 'H', question: 'Q?', options: [{ label: 'A', description: 'd' }] }] },
      { agent, callId: 'call-rui-review', signal: undefined },
    ),
    /request_user_input can only be used by the root thread/,
  )
})

test('spawn_agent passes Codex multi-agent options and supports image items', async () => {
  const tools = new Map()
  const specs = []
  const saved = []
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) {
      if (name === 'subagents') {
        return {
          async startActivation(spec) {
            specs.push(spec)
            return {
              childId: `child-${specs.length}`,
              name: `agent-${specs.length}`,
              result: new Promise(() => {}),
              async dispose() {},
            }
          },
        }
      }
      if (name === 'attachments') {
        return { async saveImage(input) { saved.push(input); return { attachmentId: 'sha256:img', mediaType: input.mediaType, bytes: input.data.length, name: input.name } } }
      }
      return undefined
    },
    effect() {},
  }
  registerTools(ctx, {})
  const spawn = tools.get('spawn_agent')
  const agent = { id: 'parent', session: { id: 'ps' } }
  const spawnResult = await spawn.execute({
    message: 'do it', model: 'gpt-6-astra', reasoning_effort: 'high',
    fork_context: false,
  }, { agent, signal: undefined })
  const spawned = JSON.parse(spawnResult)
  assert.equal(spawned.agent_id, 'child-1')
  assert.equal(typeof spawned.nickname, 'string')
  assert.ok(spawned.nickname.length > 0)
  assert.equal(specs[0].provider, 'spawn')
  assert.equal(specs[0].maxDepth, 1)
  assert.equal(specs[0].agentPreset, 'codex')
  assert.deepEqual(specs[0].agentOptions, { model: 'gpt-6-astra', reasoningEffort: 'high' })
  await spawn.execute({ message: 'forked', fork_context: true }, { agent, signal: undefined })
  assert.equal(specs[1].provider, 'fork')
  assert.equal(specs[1].agentPreset, undefined)
  assert.equal('agentOptions' in specs[1], false)
  await spawn.execute({
    items: [{ type: 'text', text: 'look' }, { type: 'image', image_url: 'data:image/png;base64,AQID' }],
  }, { agent, signal: undefined })
  assert.equal(saved.length, 1)
  assert.equal(saved[0].mediaType, 'image/png')
  assert.deepEqual(specs[2].prompt, [
    { type: 'text', text: 'look' },
    { type: 'image', attachment: { attachmentId: 'sha256:img', mediaType: 'image/png', bytes: 3, name: 'image-1' } },
  ])
  await spawn.execute({ items: [{ type: 'audio', audio_url: 'data:audio/wav;base64,AA' }] }, { agent, signal: undefined })
  assert.equal(specs[3].prompt.length, 1)
  assert.match(specs[3].prompt[0].text, /^\[\[codex-input-audio:/)
})

test('spawn_agent reserves nicknames from role nickname_candidates and resets with ordinal suffixes', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const codexHome = await mkdtemp(join(tmpdir(), 'codex-role-nicknames-'))
  try {
    await writeFile(join(codexHome, 'config.toml'), [
      '[agents.researcher]',
      'description = "Research-focused role."',
      'nickname_candidates = ["Atlas"]',
      '',
    ].join('\n'))
    const tools = new Map()
    let activations = 0
    const ctx = {
      tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
      get(name) {
        if (name === 'subagents') {
          return {
            async startActivation() {
              activations += 1
              return {
                childId: `child-${activations}`,
                name: `agent-${activations}`,
                result: new Promise(() => {}),
                async dispose() {},
              }
            },
          }
        }
        return undefined
      },
      effect() {},
    }
    registerTools(ctx, { codexHome })
    const spawn = tools.get('spawn_agent')
    const agent = { id: 'parent-role-nick', session: { id: 'ps-role-nick' } }
    const first = await spawn.execute({
      message: 'first task',
      agent_type: 'researcher',
      fork_context: false,
    }, { agent, signal: undefined })
    assert.deepEqual(JSON.parse(first), { agent_id: 'child-1', nickname: 'Atlas' })
    const second = await spawn.execute({
      message: 'second task',
      agent_type: 'researcher',
      fork_context: false,
    }, { agent, signal: undefined })
    assert.deepEqual(JSON.parse(second), { agent_id: 'child-2', nickname: 'Atlas the 2nd' })
  } finally {
    await rm(codexHome, { recursive: true, force: true })
  }
})

test('spawn_agent supports local_image items by reading a validated image file', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'codex-local-image-'))
  try {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
    await writeFile(join(dir, 'pic.png'), png)
    const tools = new Map()
    const specs = []
    const saved = []
    const ctx = {
      tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
      get(name) {
        if (name === 'subagents') {
          return {
            async startActivation(spec) {
              specs.push(spec)
              return { childId: 'child-li', name: 'agent-li', result: new Promise(() => {}), async dispose() {} }
            },
          }
        }
        if (name === 'attachments') {
          return { async saveImage(input) { saved.push(input); return { attachmentId: 'sha256:li', mediaType: input.mediaType, bytes: input.data.length, name: input.name } } }
        }
        if (name === 'workingDirectory') return { async ensure() { return dir } }
        return undefined
      },
      workingDirectory: { async ensure() { return dir } },
      effect() {},
    }
    registerTools(ctx, {})
    await tools.get('spawn_agent').execute({ items: [{ type: 'local_image', path: 'pic.png' }] }, { agent: { id: 'p', session: { id: 's' } }, signal: undefined })
    assert.equal(saved[0].mediaType, 'image/png')
    assert.equal(saved[0].name, 'pic.png')
    assert.deepEqual(specs[0].prompt, [{ type: 'image', attachment: { attachmentId: 'sha256:li', mediaType: 'image/png', bytes: 12, name: 'pic.png' } }])
    await assert.rejects(
      () => tools.get('spawn_agent').execute({ items: [{ type: 'local_image', path: 'missing.png' }] }, { agent: { id: 'p', session: { id: 's' } }, signal: undefined }),
      /unable to read local_image at `missing\.png`/,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('spawn_agent image items require the attachments service', async () => {
  const tools = new Map()
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) {
      if (name === 'subagents') return { async startActivation() { return { childId: 'c', name: 'n', result: new Promise(() => {}), async dispose() {} } } }
      return undefined
    },
    effect() {},
  }
  registerTools(ctx, {})
  await assert.rejects(
    () => tools.get('spawn_agent').execute({ items: [{ type: 'image', image_url: 'data:image/png;base64,AQID' }] }, { agent: { id: 'p' }, signal: undefined }),
    /require the attachments service/,
  )
})

test('send_input interrupts before sending and wait_agent maps stopReason statuses', async () => {
  const tools = new Map()
  const calls = []
  let counter = 0
  const childIds = [
    '11111111-1111-4111-8111-111111111111',
    '22222222-2222-4222-8222-222222222222',
    '33333333-3333-4333-8333-333333333333',
  ]
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) {
      if (name === 'subagents') {
        return {
          async startActivation(spec) {
            counter += 1
            const results = {
              1: { stopReason: 'completed', output: [{ type: 'text', text: 'CHILD-OK' }] },
              2: { stopReason: 'aborted', output: [] },
              3: { stopReason: 'error', output: [{ type: 'text', text: 'boom' }], diagnostic: 'failure' },
            }
            return { childId: childIds[counter - 1], name: `agent-${counter}`, result: Promise.resolve(results[counter]), async dispose() { calls.push('dispose') } }
          },
          async resolveName(_agent, target) { return String(target) },
          interrupt(target) { calls.push(`interrupt:${target}`) },
          async sendMessage(sender, target, content) { calls.push(`send:${target}`); return 'msg-1' },
        }
      }
      if (name === 'agents') return { get: () => undefined }
      return undefined
    },
    effect() {},
  }
  registerTools(ctx, {})
  const agent = { id: 'parent', session: { id: 'ps' } }
  await tools.get('spawn_agent').execute({ message: 'one' }, { agent, signal: undefined })
  await tools.get('spawn_agent').execute({ message: 'two' }, { agent, signal: undefined })
  await tools.get('spawn_agent').execute({ message: 'three' }, { agent, signal: undefined })
  await new Promise((resolve) => setImmediate(resolve))
  const waited = JSON.parse(await tools.get('wait_agent').execute({ targets: [childIds[0], childIds[2]], timeout_ms: 1000 }, { agent, signal: undefined }))
  assert.deepEqual(waited, {
    status: {
      [childIds[0]]: { completed: 'CHILD-OK' },
      [childIds[2]]: { errored: 'boom' },
    },
    timed_out: false,
  })
  const closedInterrupted = JSON.parse(await tools.get('close_agent').execute({ target: childIds[1] }, { agent, signal: undefined }))
  assert.deepEqual(closedInterrupted, { previous_status: 'interrupted' })
  await assert.rejects(
    () => tools.get('wait_agent').execute({ targets: [childIds[0]], timeout_ms: 0 }, { agent, signal: undefined }),
    /timeout_ms must be greater than zero/,
  )
  const sent = await tools.get('send_input').execute({ target: childIds[0], message: 'more', interrupt: true }, { agent, signal: undefined })
  assert.equal(JSON.parse(sent).submission_id, 'msg-1')
  assert.deepEqual(calls.slice(-2), [`interrupt:${childIds[0]}`, `send:${childIds[0]}`])
  await tools.get('send_input').execute({ target: childIds[0], message: 'queued', interrupt: false }, { agent, signal: undefined })
  assert.deepEqual(calls.slice(-1), [`send:${childIds[0]}`])
  const closed = JSON.parse(await tools.get('close_agent').execute({ target: childIds[0] }, { agent, signal: undefined }))
  assert.deepEqual(closed, { previous_status: { completed: 'CHILD-OK' } })
  assert.equal(calls.includes('dispose'), true)
})

test('wait_agent returns immediately when the tool signal is aborted and resume_agent rethrows aborts', async () => {
  const tools = new Map()
  let liveAgent = true
  const childId = '44444444-4444-4444-8444-444444444444'
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) {
      if (name === 'subagents') {
        return {
          async resolveName() { return childId },
          async sendMessage() { throw new Error('cancelled by user') },
        }
      }
      if (name === 'sessions') {
        return {
          get(id) {
            return id === childId
              ? { header: { id: childId, parentSession: 'parent' } }
              : undefined
          },
        }
      }
      if (name === 'agents') {
        return {
          get: () => (liveAgent ? { id: childId, status: 'running', session: { snapshotEvents: () => [] } } : undefined),
        }
      }
      return undefined
    },
    effect() {},
  }
  registerTools(ctx, {})
  const agent = { id: 'parent' }
  const started = Date.now()
  const waited = JSON.parse(await tools.get('wait_agent').execute({ targets: [childId], timeout_ms: 60000 }, { agent, signal: AbortSignal.abort() }))
  assert.ok(Date.now() - started < 1000)
  assert.equal(waited.timed_out, true)
  liveAgent = false
  await assert.rejects(
    () => tools.get('resume_agent').execute({ id: childId }, { agent, signal: AbortSignal.abort() }),
    /cancelled by user/,
  )
})

test('wait_agent and close_agent use Codex AgentStatus result shapes', async () => {
  const tools = new Map()
  const childId = '55555555-5555-4555-8555-555555555555'
  const missingId = '66666666-6666-4666-8666-666666666666'
  const finalMessage = {
    type: 'assistant/message',
    data: { message: { role: 'assistant', content: [{ type: 'text', text: 'CHILD-OK' }] } },
  }
  const child = { id: childId, status: 'idle', session: { snapshotEvents: () => [finalMessage] } }
  const subagents = {
    async resolveName() { return childId },
    interrupt() {},
  }
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) {
      if (name === 'subagents') return subagents
      if (name === 'agents') return { get: (id) => (id === childId ? child : undefined) }
      if (name === 'sessions') {
        return {
          get(id) {
            if (id === 'parent-session') return { header: { id: 'parent-session' } }
            if (id === childId) return { header: { id: childId, parentSession: 'parent-session' } }
            return undefined
          },
        }
      }
      return undefined
    },
    effect() {},
  }
  registerTools(ctx, {})
  const parent = { id: 'parent', session: { id: 'parent-session', header: { id: 'parent-session' } } }
  const wait = await tools.get('wait_agent').execute({ targets: [childId], timeout_ms: 1000 }, { agent: parent })
  assert.deepEqual(JSON.parse(wait), { status: { [childId]: { completed: 'CHILD-OK' } }, timed_out: false })
  const missing = await tools.get('wait_agent').execute({ targets: [missingId], timeout_ms: 1000 }, { agent: parent })
  assert.deepEqual(JSON.parse(missing), { status: { [missingId]: 'not_found' }, timed_out: false })
  const closed = await tools.get('close_agent').execute({ target: childId }, { agent: parent })
  assert.deepEqual(JSON.parse(closed), { previous_status: { completed: 'CHILD-OK' } })
})

test('multi-agent and request_user_input schemas match the official tool_search golden', async () => {
  const { readFileSync } = await import('node:fs')
  const tools = []
  const ctx = {
    tools: { register(def) { tools.push(def); return () => {} }, getAll() { return tools } },
    get(name) {
      if (name === 'subagents') return {}
      if (name === 'web') return { search: async () => ({ sources: [] }) }
      return undefined
    },
    workingDirectory: { async ensure() { return process.cwd() } },
  }
  registerTools(ctx, {})
  const ours = new Map(tools.map((tool) => [tool.name, tool]))
  const golden = new Map()
  for (const file of [
    'docs/evidence/codex-golden-toolsearch-requests.jsonl',
    'docs/evidence/codex-golden-toolsearch-all-requests.jsonl',
    'docs/evidence/codex-golden-toolsearch-user-requests.jsonl',
  ]) {
    const lines = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').trim().split('\n')
    const body = JSON.parse(lines[lines.length - 1])
    const output = body.input.find((item) => item.type === 'tool_search_output')
    for (const namespace of output.tools) {
      for (const tool of namespace.tools) golden.set(tool.name, tool)
    }
  }
  const canonical = (value) => {
    if (Array.isArray(value)) return value.map(canonical)
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]))
    }
    return value
  }
  for (const name of ['spawn_agent', 'send_input', 'wait_agent', 'close_agent', 'resume_agent', 'request_user_input']) {
    const goldenTool = golden.get(name)
    const ourTool = ours.get(name)
    assert.equal(ourTool.description, goldenTool.description, `${name} description`)
    const params = { ...ourTool.parameters }
    if (Array.isArray(params.required) && params.required.length === 0) delete params.required
    assert.deepEqual(canonical(params), canonical(goldenTool.parameters), `${name} parameters`)
  }
  assert.equal(ours.get('spawn_agent').parameters.properties.agent_type, undefined)
})

test('request_user_input passes wait callId, validates options, and maps root/cancel errors', async () => {
  const tools = new Map()
  const requests = []
  let failure
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) {
      if (name === 'userQuestions') {
        return {
          async ask(request) {
            requests.push(request)
            if (failure !== undefined) throw failure
            return { answers: [] }
          },
        }
      }
      return undefined
    },
    effect() {},
  }
  registerTools(ctx, { modeOf: () => 'plan' })
  const question = { id: 'q1', header: 'H', question: 'Q?', options: [{ label: 'A', description: 'd' }] }
  await tools.get('request_user_input').execute(
    { questions: [question] },
    { agent: { id: 'a', session: { id: 's', header: {} } }, callId: 'call-q', signal: undefined },
  )
  assert.deepEqual(requests[0].wait, { callId: 'call-q' })
  await assert.rejects(
    () => tools.get('request_user_input').execute(
      { questions: [{ ...question, options: [] }] },
      { agent: { id: 'a', session: { id: 's', header: {} } }, callId: 'call-q2', signal: undefined },
    ),
    /request_user_input requires non-empty options for every question/,
  )
  await assert.rejects(
    () => tools.get('request_user_input').execute(
      { questions: [question] },
      { agent: { id: 'a', session: { id: 's', header: { origin: 'subagent', delegationDepth: 1 } } }, callId: 'call-q3', signal: undefined },
    ),
    /request_user_input can only be used by the root thread/,
  )
  failure = Object.assign(new Error('aborted'), { code: 'ASK_ABORTED' })
  await assert.rejects(
    () => tools.get('request_user_input').execute(
      { questions: [question] },
      { agent: { id: 'a', session: { id: 's', header: {} } }, callId: 'call-q4', signal: undefined },
    ),
    /request_user_input was cancelled before receiving a response/,
  )
  failure = Object.assign(new Error('delegated'), { code: 'DELEGATED_CALLER' })
  await assert.rejects(
    () => tools.get('request_user_input').execute(
      { questions: [question] },
      { agent: { id: 'a', session: { id: 's', header: {} } }, callId: 'call-q5', signal: undefined },
    ),
    /request_user_input can only be used by the root thread/,
  )
})

test('view_image validates file type, size and reports Codex errors', async () => {
  const tools = new Map()
  const { mkdtemp, writeFile, mkdir, rm, chmod } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'codex-view-image-'))
  const secret = join(dir, 'secret.png')
  const saved = []
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) {
      if (name === 'attachments') return { async saveImage(input) { saved.push(input); return { attachmentId: 'sha256:v', mediaType: input.mediaType } } }
      if (name === 'workingDirectory') return { async ensure() { return dir } }
      return undefined
    },
    workingDirectory: { async ensure() { return dir } },
    effect() {},
  }
  registerTools(ctx, {})
  const view = tools.get('view_image')
  try {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
    await writeFile(join(dir, 'image.bin'), png)
    await writeFile(join(dir, 'not-image.txt'), 'hello')
    await writeFile(join(dir, 'fake.png'), 'this is not a png')
    await mkdir(join(dir, 'folder'))
    await writeFile(secret, png)
    await chmod(secret, 0)
    const result = await view.execute({ path: 'image.bin' }, { agent: { id: 'a' }, signal: undefined })
    assert.equal(result.attachmentId, 'sha256:v')
    assert.equal(saved[0].mediaType, 'image/png')
    const missing = join(dir, 'missing.png')
    const folderPath = join(dir, 'folder')
    await assert.rejects(
      () => view.execute({ path: 'missing.png' }, { agent: { id: 'a' } }),
      { message: `unable to locate image at \`${missing}\`: No such file or directory (os error 2)` },
    )
    await assert.rejects(
      () => view.execute({ path: 'folder' }, { agent: { id: 'a' } }),
      { message: `image path \`${folderPath}\` is not a file` },
    )
    await assert.rejects(
      () => view.execute({ path: 'not-image.txt' }, { agent: { id: 'a' } }),
      { message: 'unable to process image: invalid or unsupported image data' },
    )
    await assert.rejects(
      () => view.execute({ path: 'fake.png' }, { agent: { id: 'a' } }),
      { message: 'unable to process image: invalid or unsupported image data' },
    )
    const parentFileChild = join(dir, 'image.bin', 'child.png')
    await assert.rejects(
      () => view.execute({ path: 'image.bin/child.png' }, { agent: { id: 'a' } }),
      { message: `unable to locate image at \`${parentFileChild}\`: Not a directory (os error 20)` },
    )
    if (process.getuid?.() !== 0) {
      await assert.rejects(
        () => view.execute({ path: 'secret.png' }, { agent: { id: 'a' } }),
        { message: `unable to read image at \`${secret}\`: Permission denied (os error 13)` },
      )
    }
  } finally {
    await chmod(secret, 0o600).catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})

test('view_image only remembers original bytes when Codex would preserve them', async () => {
  const tools = new Map()
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { recallImageOriginal } = await import('../src/image-originals.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-view-image-original-'))
  const refsByName = {
    'tiny.png': { width: 1, height: 1 },
    'wide.png': { width: 6001, height: 1 },
    'anim.gif': { width: 4, height: 4 },
  }
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) {
      if (name === 'attachments') {
        return {
          async saveImage(input) {
            const dims = refsByName[input.name] ?? { width: 1, height: 1 }
            return {
              attachmentId: `sha256:${Buffer.from(input.name).toString('hex').padEnd(64, '0').slice(0, 64)}`,
              mediaType: input.mediaType,
              bytes: input.data.length,
              ...dims,
              name: input.name,
            }
          },
        }
      }
      if (name === 'workingDirectory') return { async ensure() { return dir } }
      return undefined
    },
    workingDirectory: { async ensure() { return dir } },
    effect() {},
  }
  registerTools(ctx, {})
  const view = tools.get('view_image')
  try {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
    const gif = Buffer.from('GIF89a\x04\x00\x04\x00\x00\x00\x00;', 'latin1')
    await writeFile(join(dir, 'tiny.png'), png)
    await writeFile(join(dir, 'wide.png'), png)
    await writeFile(join(dir, 'anim.gif'), gif)
    const tiny = await view.execute({ path: 'tiny.png' }, { agent: { id: 'a' }, signal: undefined })
    const wide = await view.execute({ path: 'wide.png' }, { agent: { id: 'a' }, signal: undefined })
    const anim = await view.execute({ path: 'anim.gif' }, { agent: { id: 'a' }, signal: undefined })
    assert.equal(recallImageOriginal(tiny).data.compare(png), 0)
    assert.equal(recallImageOriginal(wide), undefined)
    assert.equal(recallImageOriginal(anim), undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('tool_search returns deterministic golden matches for Codex queries', async () => {
  const tools = new Map()
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll(scope) { return scope === undefined ? [] : [...tools.values()] } },
    get(name) {
      if (name === 'subagents') return {}
      if (name === 'goals') return { get() { return undefined } }
      if (name === 'web') return { search: async () => ({ sources: [] }) }
      return undefined
    },
    effect() {},
  }
  registerTools(ctx, {})
  const search = tools.get('tool_search')
  const agent = { id: 'agent-search' }
  const names = async (args) => {
    const result = await search.execute(args, { agent })
    return result.replace(/^Available deferred tools:\s*/, '').split(', ').filter(Boolean)
  }
  assert.deepEqual(await names({ query: 'spawn_agent' }), ['spawn_agent'])
  assert.deepEqual(await names({ query: 'goal budget token', limit: 8 }), ['get_goal', 'create_goal', 'update_goal'])
  assert.deepEqual(await names({ query: 'user question ask', limit: 8 }), ['request_user_input', 'update_goal', 'create_goal'])
  assert.deepEqual(await names({ query: 'agent', limit: 8 }), ['spawn_agent', 'resume_agent', 'close_agent', 'wait_agent', 'send_input', 'update_goal'])
  // Official golden codex-golden-goals-requests.jsonl (query `goal`) ranks
  // create_goal, get_goal, update_goal; namespace prefix text is part of
  // Codex's default_tool_search_text for namespaced tools.
  assert.deepEqual(await names({ query: 'goal', limit: 2 }), ['create_goal', 'get_goal'])
})

test('tool_search validates query and positive limit', async () => {
  const tools = new Map()
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) {
      if (name === 'subagents') return {}
      if (name === 'goals') return { get() { return undefined } }
      if (name === 'web') return { search: async () => ({ sources: [] }) }
      return undefined
    },
    effect() {},
  }
  registerTools(ctx, {})
  const search = tools.get('tool_search')
  await assert.rejects(() => search.execute({ query: 'goal', limit: 0 }, { agent: { id: 'a' } }), /limit must be greater than zero/)
  await assert.rejects(() => search.execute({ query: 'goal', limit: -2 }, { agent: { id: 'a' } }), /limit must be greater than zero/)
})

test('goal tools expose Codex schemas and GoalToolResponse shape when goals service is mounted', async () => {
  const { readFileSync } = await import('node:fs')
  const tools = new Map()
  let stored
  const goals = {
    get() { return stored },
    create(_agent, request) {
      stored = { id: 'goal-1', revision: 1, objective: request.objective, phase: 'active', roundsStarted: 0, maxGoalRounds: 256, createdAt: 1700000000000, updatedAt: 1700000000000, activation: 'armed' }
      return stored
    },
    complete(_agent, ref) {
      stored = { ...stored, revision: ref.revision + 1, phase: 'complete', updatedAt: 1700000005000 }
      return stored
    },
    pause(_agent, ref) { stored = { ...stored, revision: ref.revision + 1, phase: 'paused' }; return stored },
    block(_agent, ref, reason) { stored = { ...stored, revision: ref.revision + 1, phase: 'blocked', blockedReason: reason }; return stored },
  }
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) { return name === 'goals' ? goals : undefined },
    effect() {},
  }
  registerTools(ctx, {})
  const golden = JSON.parse(readFileSync(new URL('../assets/gpt-5.5/goals_tools.json', import.meta.url), 'utf8'))
  for (const name of ['get_goal', 'create_goal', 'update_goal']) {
    assert.equal(tools.get(name).description, golden[name].description)
    assert.deepEqual(tools.get(name).parameters, golden[name].parameters)
  }
  const exec = { agent: { id: 'agent-1', session: { id: 'thread-1' } } }
  assert.deepEqual(JSON.parse(await tools.get('get_goal').execute({}, exec)), {
    goal: null, remainingTokens: null, completionBudgetReport: null,
  })
  const created = JSON.parse(await tools.get('create_goal').execute({ objective: 'Do it' }, exec))
  assert.equal(created.goal.threadId, 'thread-1')
  const legacySessionId = 'codex-c83bcae1-419d-4e99-a477-eb4aa7a1823d'
  const mapped = JSON.parse(await tools.get('get_goal').execute({}, {
    agent: { id: 'agent-2', session: { id: legacySessionId } },
  }))
  assert.equal(mapped.goal.threadId, protocolUuid(legacySessionId))
  assert.equal(created.goal.objective, 'Do it')
  assert.equal(created.goal.status, 'active')
  assert.equal(created.remainingTokens, null)
  const done = JSON.parse(await tools.get('update_goal').execute({ status: 'complete' }, exec))
  assert.equal(done.goal.status, 'complete')
  assert.match(done.completionBudgetReport, /^Goal achieved\./)
  await assert.rejects(() => tools.get('create_goal').execute({ objective: '   ' }, exec), /goal objective must not be empty/)
})

test('goal tools track token_budget, token usage and Codex goal errors', async () => {
  const { goalTokensUsed, goalTimeUsedSeconds } = await import('../src/goal-state.js')
  const tools = new Map()
  let stored
  let sequence = 0
  const goals = {
    get() { return stored },
    create(_agent, request) {
      if (stored !== undefined && stored.phase !== 'complete') {
        const error = new Error('goal exists')
        error.code = 'GOAL_ALREADY_EXISTS'
        throw error
      }
      stored = { id: `goal-${++sequence}`, revision: 1, objective: request.objective, phase: 'active', roundsStarted: 0, maxGoalRounds: 256, createdAt: 1700000000000, updatedAt: 1700000000000, activation: 'armed' }
      return stored
    },
    complete(_agent, ref) { stored = { ...stored, revision: ref.revision + 1, phase: 'complete', updatedAt: 1700000010000 }; events.push({ seq: events.length + 1, time: 1700000010000, type: 'goal/change', data: { operation: 'complete', goal: { id: stored.id, phase: 'complete' } } }); return stored },
    pause(_agent, ref) { stored = { ...stored, revision: ref.revision + 1, phase: 'paused', updatedAt: 1700000002000 }; return stored },
    resume(_agent, ref) { stored = { ...stored, revision: ref.revision + 1, phase: 'active', updatedAt: 1700000003000 }; return stored },
    block(_agent, ref, reason) { stored = { ...stored, revision: ref.revision + 1, phase: 'blocked', blockedReason: reason, updatedAt: 1700000004000 }; return stored },
  }
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) { return name === 'goals' ? goals : undefined },
    effect() {},
  }
  registerTools(ctx, {})
  const events = [
    { seq: 1, type: 'goal/change', data: { operation: 'create' } },
    { seq: 2, type: 'assistant/message', data: { usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 50 } } },
    { seq: 3, type: 'assistant/message', data: { usage: { inputTokens: 10, outputTokens: 5 } } },
  ]
  const exec = {
    agent: {
      id: 'a', session: {
        id: 'thread-2',
        snapshotEvents() { return events },
      },
    },
  }
  const created = JSON.parse(await tools.get('create_goal').execute({ objective: 'Track it', token_budget: 500 }, exec))
  assert.equal(created.goal.tokenBudget, 500)
  assert.equal(created.goal.tokensUsed, 0)
  assert.equal(created.remainingTokens, 500)
  assert.equal(created.completionBudgetReport, null)
  assert.equal(goalTokensUsed(exec.agent), 135)
  assert.ok(Number.isInteger(goalTimeUsedSeconds(stored)) && goalTimeUsedSeconds(stored) >= 0)
  const got = JSON.parse(await tools.get('get_goal').execute({}, exec))
  assert.equal(got.goal.tokensUsed, 120)
  assert.equal(got.remainingTokens, 380)
  await assert.rejects(
    () => tools.get('create_goal').execute({ objective: 'Second' }, exec),
    /cannot create a new goal because this thread has an unfinished goal; complete the existing goal first/,
  )
  const paused = JSON.parse(await tools.get('update_goal').execute({ status: 'paused' }, exec))
  assert.equal(paused.goal.status, 'paused')
  assert.equal(paused.completionBudgetReport, null)
  const blocked = JSON.parse(await tools.get('update_goal').execute({ status: 'blocked' }, exec))
  assert.equal(blocked.goal.status, 'blocked')
  const resumedPause = JSON.parse(await tools.get('update_goal').execute({ status: 'paused' }, exec))
  assert.equal(resumedPause.goal.status, 'paused')
  const done = JSON.parse(await tools.get('update_goal').execute({ status: 'complete' }, exec))
  assert.equal(done.goal.status, 'complete')
  assert.equal(done.goal.tokensUsed, 135)
  assert.equal(done.goal.timeUsedSeconds, 10)
  assert.match(done.completionBudgetReport, /^Goal achieved\./)
  const afterComplete = JSON.parse(await tools.get('get_goal').execute({}, exec))
  assert.equal(afterComplete.goal.status, 'complete')
  assert.equal(afterComplete.goal.tokenBudget, 500)
  assert.equal(afterComplete.goal.tokensUsed, 135)
  assert.equal(afterComplete.remainingTokens, 365)
  const again = JSON.parse(await tools.get('update_goal').execute({ status: 'complete' }, exec))
  assert.equal(again.goal.status, 'complete')
  assert.equal(again.goal.tokenBudget, 500)
  assert.match(again.completionBudgetReport, /^Goal achieved\./)
  stored = undefined
  await assert.rejects(
    () => tools.get('update_goal').execute({ status: 'complete' }, exec),
    /cannot update goal because this thread has no goal/,
  )
})

test('tool_search uses the calling agent scope so preset-registered deferred tools are found', async () => {
  const tools = new Map()
  const ctx = {
    tools: {
      register(def) { tools.set(def.name, def); return () => {} },
      getAll(scope) {
        if (scope === undefined) return []
        return [...tools.values()]
      },
    },
    get(name) {
      if (name === 'subagents') return {}
      if (name === 'goals') return { get() { return undefined } }
      return undefined
    },
    effect() {},
  }
  registerTools(ctx, {})
  const output = await tools.get('tool_search').execute(
    { query: 'goal tools create_goal update_goal' },
    { agent: { id: 'agent-1' } },
  )
  assert.equal(output, 'Available deferred tools: create_goal, update_goal, get_goal, request_user_input')
})

test('goal tools report budgetLimited once token usage reaches token_budget', async () => {
  const { markGoalBudgetLimited } = await import('../src/goal-state.js')
  const tools = new Map()
  let stored
  const goals = {
    get() { return stored },
    create(_agent, request) {
      stored = { id: 'goal-budget-1', revision: 1, objective: request.objective, phase: 'active', roundsStarted: 0, maxGoalRounds: 256, createdAt: 1700000000000, updatedAt: 1700000000000, activation: 'armed' }
      return stored
    },
    complete(_agent, ref) { stored = { ...stored, revision: ref.revision + 1, phase: 'complete' }; return stored },
  }
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) { return name === 'goals' ? goals : undefined },
    effect() {},
  }
  registerTools(ctx, {})
  const exec = {
    agent: {
      id: 'a', session: {
        id: 'thread-b',
        snapshotEvents() {
          return [
            { seq: 1, type: 'goal/change', data: { operation: 'create' } },
            { seq: 2, type: 'assistant/message', data: { usage: { inputTokens: 80, outputTokens: 30 } } },
            { seq: 3, type: 'assistant/message', data: { usage: { inputTokens: 0, outputTokens: 0 } } },
          ]
        },
      },
    },
  }
  await tools.get('create_goal').execute({ objective: 'Budget', token_budget: 100 }, exec)
  markGoalBudgetLimited('goal-budget-1')
  const got = JSON.parse(await tools.get('get_goal').execute({}, exec))
  assert.equal(got.goal.status, 'budgetLimited')
  assert.equal(got.goal.tokensUsed, 110)
  assert.equal(got.remainingTokens, 0)
  const done = JSON.parse(await tools.get('update_goal').execute({ status: 'complete' }, exec))
  assert.equal(done.goal.status, 'complete')
  assert.match(done.completionBudgetReport, /^Goal achieved\./)
})

test('spawn_agent validates message/items like Codex parse_collab_input and skips skill/mention content', async () => {
  const tools = new Map()
  const prompts = []
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) {
      if (name === 'subagents') {
        return {
          async startActivation(spec) {
            prompts.push(spec.prompt)
            return { childId: 'child-parse', name: 'agent-parse', result: new Promise(() => {}), async dispose() {} }
          },
        }
      }
      return undefined
    },
    effect() {},
  }
  registerTools(ctx, {})
  const exec = { agent: { id: 'p', session: { id: 's' } }, signal: undefined }
  await assert.rejects(() => tools.get('spawn_agent').execute({ message: 'hi', items: [{ type: 'text', text: 'x' }] }, exec), /Provide either message or items, but not both/)
  await assert.rejects(() => tools.get('spawn_agent').execute({}, exec), /Provide one of: message or items/)
  await assert.rejects(() => tools.get('spawn_agent').execute({ message: '   ' }, exec), /Empty message can't be sent to an agent/)
  await assert.rejects(() => tools.get('spawn_agent').execute({ items: [] }, exec), /Items can't be empty/)
  await tools.get('spawn_agent').execute({ items: [{ type: 'mention', name: 'drive', path: 'app://drive' }, { type: 'text', text: 'read it' }] }, exec)
  assert.deepEqual(prompts[0], [{ type: 'text', text: 'read it' }])
})

test('toolSearchText mirrors upstream default_tool_search_text parts and ordering', async () => {
  const { toolSearchText } = await import('../src/tool-search.js')
  const text = toolSearchText({
    name: 'spawn_agent',
    description: 'Spawn a sub-agent.',
    parameters: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Initial task.' },
        items: {
          type: 'array',
          items: {
            type: 'object',
            anyOf: [{ type: 'string', description: 'variant' }],
            properties: { path: { type: 'string', description: 'Local path.' } },
          },
        },
      },
    },
  })
  assert.equal(text, [
    'spawn_agent',
    'spawn agent',
    'Spawn a sub-agent.',
    'message',
    'Initial task.',
    'items',
    'path',
    'Local path.',
    'variant',
  ].join(' '))
  assert.equal(toolSearchText({ name: 'x', description: '   ' }), 'x x')
})

test('BM25 search semantics cover empty, stopword-only, multi-term, stable ties and custom search_text', async () => {
  const { bm25SearchTexts, tokenizeSearchText, searchDeferredTools } = await import('../src/tool-search.js')
  assert.deepEqual(bm25SearchTexts(['alpha beta', 'alpha'], ''), [])
  assert.deepEqual(bm25SearchTexts(['alpha beta', 'alpha'], 'the and of'), [])
  assert.deepEqual(tokenizeSearchText(''), [])
  const scored = bm25SearchTexts(['goal budget token', 'goal only', 'budget only'], 'goal budget token')
  assert.equal(scored[0].index, 0)
  const ties = bm25SearchTexts(['widget text', 'widget text'], 'widget')
  assert.deepEqual(ties.map((entry) => entry.index), [0, 1])
  const tools = [
    { name: 'spawn_agent', description: 'Delegate tasks to a subagent.' },
    { name: 'close_agent', description: 'Close an agent.' },
  ]
  assert.deepEqual(searchDeferredTools(tools, 'explorer', 8), ['spawn_agent'])
  assert.deepEqual(searchDeferredTools(tools, 'explorer', 1), ['spawn_agent'])
})

test('tool_search tokenizer applies Snowball English stemming and exact stopword removal', async () => {
  const { tokenizeSearchText } = await import('../src/tool-search.js')
  assert.deepEqual(
    tokenizeSearchText('The goals created by agents are closing tokens and asking questions.'),
    ['goal', 'creat', 'agent', 'close', 'token', 'ask', 'question'],
  )
  assert.deepEqual(tokenizeSearchText("don't repeat spawn_agent sub-agents"), ['repeat', 'spawn_ag', 'sub', 'agent'])
})

test('tool_search normalization mirrors upstream deunicode 1.6.2 transliteration', async () => {
  const { tokenizeSearchText } = await import('../src/tool-search.js')
  assert.deepEqual(tokenizeSearchText('Æneid étude 北亰 🦄☣'), ['aeneid', 'etud', 'bei', 'jing', 'unicorn', 'biohazard'])
  assert.deepEqual(tokenizeSearchText('…'), [])
})

test('resume_agent plan A restores through public agents.resume without synthetic message and handles queue/close', async () => {
  const tools = new Map()
  const mounted = []
  const contexts = []
  const followups = []
  const steers = []
  const interrupts = []
  let disposed = 0
  let resumedLive = false
  let resumedEventHandler
  const parentSteers = []
  const childId = '77777777-7777-4777-8777-777777777777'
  const childHeader = { id: childId, parentSession: 'parent-session', agentPreset: 'codex', origin: 'subagent', delegationDepth: 1 }
  const snapshot = {
    session: childHeader,
    events: [{ type: 'subagent/descriptor', data: { version: 3, mode: 'continuable', provider: 'spawn', label: 'task' } }],
  }
  const resumedAgent = {
    id: childId,
    status: 'idle',
    followup(message) { followups.push(message) },
    steer(message) { steers.push(message) },
    session: {
      id: childId,
      header: childHeader,
      snapshotEvents: () => [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'RESTORED' }] } } }],
    },
    ctx: {
      on(event, handler) {
        if (event === 'session/event') resumedEventHandler = handler
        return () => {}
      },
    },
  }
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) {
      if (name === 'subagents') {
        return {
          async resolveName(_agent, target) { return String(target) },
          interrupt(target, authority) { interrupts.push([target, authority.kind]) },
          async sendMessage() { throw new Error('plan A should not call sendMessage') },
          async startActivation() { throw new Error('not used') },
        }
      }
      if (name === 'agents') {
        return {
          get(id) { return resumedLive && id === childId ? resumedAgent : undefined },
          async resume(options) {
            assert.equal(options.resumeSessionId, childId)
            const childCtx = {
              get(service) {
                if (service === 'agentPresets') return { mount: async (_ctx, preset) => { mounted.push(preset) } }
                return undefined
              },
              systemPrompt: {
                getContextOrder() { return 10 },
                context(entry) { contexts.push(entry) },
              },
              tools: { restrict() {} },
            }
            await options.setup(childCtx)
            resumedLive = true
            return { agent: resumedAgent, async dispose() { disposed += 1 } }
          },
        }
      }
      if (name === 'sessionQuery') {
        return { async readSession(id) { assert.equal(id, childId); return snapshot } }
      }
      if (name === 'sessions') return { get: () => undefined }
      return undefined
    },
    effect() {},
  }
  registerTools(ctx, {})
  const parent = {
    id: 'parent',
    status: 'running',
    session: { id: 'parent-session', header: { id: 'parent-session' } },
    steer(message) { parentSteers.push(message) },
  }
  const resumed = JSON.parse(await tools.get('resume_agent').execute({ id: childId }, { agent: parent, signal: undefined }))
  assert.deepEqual(resumed, { status: 'pending_init' })
  assert.deepEqual(mounted, ['codex'])
  assert.equal(contexts[0].name, 'subagent:delegation')
  assert.match(contexts[0].text, /delegated subagent/)
  assert.equal(followups.length, 0)
  const queued = JSON.parse(await tools.get('send_input').execute({ target: childId, message: 'queued', interrupt: false }, { agent: parent, signal: undefined }))
  assert.equal(typeof queued.submission_id, 'string')
  assert.equal(followups.length, 1)
  assert.equal(followups[0].source.kind, 'agent-message')
  assert.match(followups[0].content[0].text, /^Agent lead sent a message: /)
  assert.equal(followups[0].content[1].text, 'queued')
  await tools.get('send_input').execute({ target: childId, message: 'now', interrupt: true }, { agent: parent, signal: undefined })
  assert.equal(steers.length, 1)
  assert.deepEqual(interrupts, [[childId, 'ancestor']])
  assert.equal(typeof resumedEventHandler, 'function')
  resumedEventHandler({ id: childId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  assert.equal(parentSteers.length, 1)
  assert.equal(parentSteers[0].source.kind, 'subagent-settled')
  assert.equal(parentSteers[0].source.explicitResume, true)
  assert.equal(parentSteers[0].source.senderSessionId, childId)
  assert.ok(parentSteers[0].content.some((block) => block.text === 'RESTORED'))
  const waited = JSON.parse(await tools.get('wait_agent').execute({ targets: [childId], timeout_ms: 1000 }, { agent: parent, signal: undefined }))
  assert.deepEqual(waited, { status: { [childId]: { completed: 'RESTORED' } }, timed_out: false })
  const closed = JSON.parse(await tools.get('close_agent').execute({ target: childId }, { agent: parent, signal: undefined }))
  assert.deepEqual(closed, { previous_status: { completed: 'RESTORED' } })
  assert.equal(disposed, 1)
})

test('local_audio reads a data URL and transport converts audio sentinels to input_audio', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { buildResponsesRequest } = await import('../src/responses-transport.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-local-audio-'))
  try {
    await writeFile(join(dir, 'clip.wav'), Buffer.from('RIFFdata'))
    const tools = new Map()
    const prompts = []
    const ctx = {
      tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
      get(name) {
        if (name === 'subagents') {
          return {
            async startActivation(spec) {
              prompts.push(spec.prompt)
              return { childId: spec.childId, name: 'agent-1', result: new Promise(() => {}), async dispose() {} }
            },
          }
        }
        if (name === 'agents') return { get() {} }
        return undefined
      },
      effect() {},
    }
    registerTools(ctx, {})
    const parent = { id: 'parent', session: { id: 'ps' } }
    await tools.get('spawn_agent').execute({
      items: [
        { type: 'local_audio', path: join(dir, 'clip.wav') },
        { type: 'audio', audio_url: 'data:audio/ogg;base64,AA==' },
      ],
    }, { agent: parent, signal: undefined, cwd: dir })
    const blocks = prompts[0]
    assert.equal(blocks[0].text, `<audio name=[Audio #1] path="${join(dir, 'clip.wav')}">`)
    assert.equal(blocks[2].text, '</audio>')
    const body = buildResponsesRequest({
      model: 'gpt-5.5',
      messages: [{ role: 'user', source: { kind: 'user' }, content: blocks }],
    }, {})
    const content = body.input[0].content
    assert.equal(content[0].type, 'input_text')
    assert.match(content[0].text, /^<audio name=\[Audio #1\] path=/)
    assert.equal(content[1].type, 'input_audio')
    assert.equal(content[1].audio_url, 'data:audio/wav;base64,UklGRmRhdGE=')
    assert.equal(content[2].type, 'input_text')
    assert.equal(content[2].text, '</audio>')
    assert.equal(content[3].type, 'input_audio')
    assert.equal(content[3].audio_url, 'data:audio/ogg;base64,AA==')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('optional subagent, goal, and web tools register when their services arrive later', () => {
  const tools = []
  const injected = new Map()
  const ctx = {
    tools: {
      register(definition) { tools.push(definition); return () => {} },
      getAll() { return tools },
    },
    get() { return undefined },
    workingDirectory: { async ensure() { return process.cwd() } },
    inject(deps, callback) { injected.set(deps.join(','), callback) },
  }
  registerTools(ctx, { enableUpdatePlan: false })
  const initial = tools.map((tool) => tool.name)
  assert.equal(initial.includes('spawn_agent'), false)
  assert.equal(initial.includes('get_goal'), false)
  assert.equal(initial.includes('web_search'), false)
  const childFor = (overrides) => ({
    ...ctx,
    get(name) {
      return overrides[name]
    },
  })
  injected.get('subagents')(childFor({ subagents: {} }))
  injected.get('goals')(childFor({ goals: {} }))
  injected.get('web')(childFor({ web: { search: async () => ({ sources: [] }) } }))
  const names = tools.map((tool) => tool.name)
  for (const expected of ['spawn_agent', 'wait_agent', 'send_input', 'get_goal', 'create_goal', 'update_goal', 'web_search']) {
    assert.ok(names.includes(expected), `${expected} should register after its service activates`)
  }
})

test('exec code-mode tool runs JavaScript and exposes nested tools', async () => {
  const tools = new Map()
  const ctx = {
    tools: {
      register(definition) { tools.set(definition.name, definition); return () => {} },
      getAll() { return [...tools.values()] },
    },
    get(name) {
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'danger-full-access' }) }
      return undefined
    },
    workingDirectory: { async ensure() { return process.cwd() } },
  }
  registerTools(ctx, { enableExecTool: true })
  const execTool = tools.get('exec')
  assert.ok(execTool, 'exec tool is registered when enableExecTool is true')
  const result = await execTool.execute({
    input: 'text((await tools.exec_command({ cmd: "printf EXEC-CODE-OK" })).output)',
  }, { agent: { id: 'agent-exec', session: { id: 'sess-exec' } }, callId: 'call-exec', signal: undefined })
  assert.match(result, /Script completed/)
  assert.match(result, /EXEC-CODE-OK/)
})

test('RLite top-level aliases register with official schemas and wait cell controls', async () => {
  const tools = new Map()
  const ctx = {
    tools: {
      register(definition) { tools.set(definition.name, definition); return () => {} },
      getAll() { return [...tools.values()] },
    },
    get(name) {
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'danger-full-access' }) }
      if (name === 'subagents') {
        return {
          async resolveName(_agent, name) { return name },
          interrupt() {},
          async sendMessage() { return 'msg-1' },
        }
      }
      return undefined
    },
    workingDirectory: { async ensure() { return process.cwd() } },
  }
  registerTools(ctx, { enableExecTool: true })
  for (const name of ['wait', 'sleep', 'request_user_input_async', 'send_message_to_user_async', 'followup_task', 'interrupt_agent', 'list_agents', 'send_message']) {
    assert.ok(tools.has(name), `${name} alias should be registered`)
  }
  assert.ok(tools.get('sleep').parameters.properties.duration_ms)
  assert.equal(tools.get('sleep').parameters.required[0], 'duration_ms')
  assert.ok(tools.get('request_user_input_async').parameters.properties.questions)
  assert.ok(tools.get('wait').parameters.properties.cell_id)
  assert.ok(tools.get('wait').parameters.properties.yield_time_ms)
  assert.ok(tools.get('wait').parameters.properties.max_tokens)
  assert.ok(tools.get('wait').parameters.properties.terminate)
  assert.equal(tools.get('list_agents').parameters.additionalProperties, false)
  assert.match(tools.get('wait').description, /Waits on a yielded `exec` cell and returns new output or completion\./)
  assert.doesNotMatch(tools.get('wait').description, /Limitation|does not yield running cells/)
  await assert.rejects(() => tools.get('wait').execute({ cell_id: 'cell-9' }, { agent: { id: 'unknown-cell', session: { id: 'unknown-cell-session' } }, signal: undefined }), /unknown exec cell/)
  await assert.rejects(() => tools.get('wait').execute({}, {}), /wait requires a cell_id/)
})

test('exec code mode isolates scripts in a fresh context without host objects or escape hatches', async () => {
  const { tools, dispose } = makeExecHarness()
  const result = await tools.get('exec').execute({
    input: `
text('process=' + typeof process)
text('require=' + typeof require)
text('fetch=' + typeof fetch)
text('Buffer=' + typeof Buffer)
text('module=' + typeof module)
text('console=' + typeof console)
text('atomics=' + typeof Atomics)
text('shared=' + typeof SharedArrayBuffer)
text('wasm=' + typeof WebAssembly)
let escaped = 'no'
try { escaped = this.constructor.constructor('return process')() } catch (error) { escaped = error.name }
text('escape1=' + escaped)
let escaped2 = 'no'
try { escaped2 = tools.exec_command.constructor('return process')() } catch (error) { escaped2 = error.name }
text('escape2=' + escaped2)
let escaped3 = 'no'
try { await import('node:fs'); escaped3 = 'imported' } catch (error) { escaped3 = error.name }
text('import=' + escaped3)
let escaped4 = 'no'
try { escaped4 = process.env.HOME } catch (error) { escaped4 = error.name }
text('env=' + escaped4)
`,
  }, { agent: { id: 'exec-escape', session: { id: 'sess-escape' } }, callId: 'call-escape', signal: undefined })
  assert.match(result, /Script completed/)
  assert.match(result, /process=undefined/)
  assert.match(result, /require=undefined/)
  assert.match(result, /fetch=undefined/)
  assert.match(result, /Buffer=undefined/)
  assert.match(result, /module=undefined/)
  assert.match(result, /console=undefined/)
  assert.match(result, /atomics=undefined/)
  assert.match(result, /shared=undefined/)
  assert.match(result, /wasm=undefined/)
  assert.match(result, /escape1=EvalError/)
  assert.match(result, /escape2=EvalError/)
  assert.match(result, /import=(TypeError|Error)/)
  assert.match(result, /env=ReferenceError/)
  await dispose()
})

test('exec code mode scopes store per session, validates JSON/size, buffers notify, and cleans timers', async () => {
  const { tools, dispose } = makeExecHarness()
  const execTool = tools.get('exec')
  const agentA = { id: 'store-a', session: { id: 'store-sess-a' } }
  const agentB = { id: 'store-b', session: { id: 'store-sess-b' } }
  const run = (agent, input, callId = 'call-store') => execTool.execute({ input }, { agent, callId, signal: undefined })

  const started = Date.now()
  const first = await run(agentA, `
notify('FIRST')
text(JSON.stringify(ALL_TOOLS.map((tool) => tool.name)))
store('answer', { value: 42 })
text(JSON.stringify(load('answer')))
setTimeout(() => text('LATE'), 50)
text('LAST')
`)
  assert.match(first, /Script completed/)
  assert.ok(Date.now() - started < 1000, 'pending timeouts must not keep exec alive')
  assert.doesNotMatch(first, /FIRST/)
  assert.deepEqual(recallCodeModeNotifications('store-sess-a', 'call-store'), ['FIRST'])
  assert.match(first, /\{"value":42\}/)
  assert.doesNotMatch(first, /LATE/)
  assert.match(first, /clock__curr_time/)
  assert.match(first, /exec_command/)

  const again = await run(agentA, `text(JSON.stringify(load('answer')))`, 'call-store-2')
  assert.match(again, /\{"value":42\}/)
  const otherSession = await run(agentB, `text(String(load('answer')))`, 'call-store-3')
  assert.match(otherSession, /Script completed/)
  assert.match(otherSession, /Output:\nundefined/)

  const invalid = await run(agentA, `store('bad', () => {})`, 'call-store-4')
  assert.match(invalid, /Script failed/)
  assert.match(invalid, /Script error:\nfailed to serialize JavaScript value: expected value at line 1 column 1/)
  const oversized = await run(agentA, `store('big', 'x'.repeat(70000))`, 'call-store-5')
  assert.match(oversized, /Script completed/)
  const coerced = await run(agentA, `store(123, 'v'); text(String(load(123))); text(String(load('123'))); text(String(load('absent')))`, 'call-store-coerce')
  assert.match(coerced, /Script completed/)
  assert.match(coerced, /Output:\nv\0v\0undefined/)

  const ordered = await run(agentA, `
notify('NOTIFY-1')
await tools.clock__curr_time()
notify('NOTIFY-2')
text('TAIL')
`, 'call-store-6')
  assert.match(ordered, /Script completed/)
  assert.doesNotMatch(ordered, /NOTIFY-1|NOTIFY-2/)
  assert.match(ordered, /Output:\nTAIL/)
  assert.deepEqual(recallCodeModeNotifications('store-sess-a', 'call-store-6'), ['NOTIFY-1', 'NOTIFY-2'])
  const allTools = await run(agentA, `text(String(ALL_TOOLS.some((tool) => tool.name === 'exec_command' && tool.description.includes('Runs a command'))))`, 'call-store-7')
  assert.match(allTools, /Output:\ntrue/)
  await dispose()
})

test('exec code mode enforces timeout, abort, failures, pragmas, and output budget', async () => {
  const { tools, dispose } = makeExecHarness()
  const execTool = tools.get('exec')
  const agent = { id: 'timeout-agent', session: { id: 'timeout-sess' } }
  const yielded = await execTool.execute({
    // Leave generous room for child startup under load while still proving the
    // yield timer fires before the script completes and emits LATE.
    input: '// @exec: {"yield_time_ms": 2000}\ntext("BEFORE"); await new Promise((resolve) => setTimeout(resolve, 4000)); text("LATE")',
  }, { agent, callId: 'c-timeout', signal: undefined })
  assert.match(yielded, /Script running with cell ID (\S+)/)
  assert.match(yielded, /Output:\nBEFORE/)
  assert.doesNotMatch(yielded, /LATE/)
  const cellId = /Script running with cell ID (\S+)/.exec(yielded)[1]
  const resumed = await tools.get('wait').execute({
    cell_id: cellId,
    yield_time_ms: 15_000,
  }, { agent, callId: 'c-wait', signal: undefined })
  assert.match(resumed, /Script completed/)
  assert.match(resumed, /LATE/)
  assert.doesNotMatch(resumed, /BEFORE/)

  const failed = await execTool.execute({ input: 'throw new Error("boom-err")' }, { agent, callId: 'c-fail', signal: undefined })
  assert.match(failed, /Script failed/)
  assert.match(failed, /Script error:\nError: boom-err/)
  assert.match(failed, /at exec_main\.mjs:1:7/)

  const exited = await execTool.execute({ input: 'text("BEFORE"); exit(); text("AFTER")' }, { agent, callId: 'c-exit', signal: undefined })
  assert.match(exited, /Script completed/)
  assert.match(exited, /BEFORE/)
  assert.doesNotMatch(exited, /AFTER/)

  const truncated = await execTool.execute({
    input: '// @exec: {"max_output_tokens": 5}\ntext("0123456789012345678901234567890123456789")',
  }, { agent, callId: 'c-trunc', signal: undefined })
  assert.match(truncated, /Script completed/)
  assert.match(truncated, /Warning: truncated output \(original token count: 10\)/)
  assert.match(truncated, /tokens truncated/)

  const controller = new AbortController()
  const abortedStarted = Date.now()
  const abortedPromise = execTool.execute({
    input: '// @exec: {"yield_time_ms": 5000}\nawait new Promise(() => {})',
  }, { agent, callId: 'c-abort', signal: controller.signal })
  setTimeout(() => controller.abort(new Error('cancelled-by-test')), 50)
  await assert.rejects(() => abortedPromise, /cancelled-by-test/)
  assert.ok(Date.now() - abortedStarted < 1500)

  await assert.rejects(
    () => execTool.execute({ input: '// @exec: {not json}\ntext("x")' }, { agent, callId: 'c-pragma', signal: undefined }),
    /invalid @exec pragma/,
  )
  await dispose()
})

test('exec code mode routes nested tools through ctx.tools.execute with agent and callId', async () => {
  const pipelineCalls = []
  const { ctx, tools, dispose } = makeExecHarness()
  ctx.tools.execute = async ({ calls, signal, agent }) => {
    const call = calls[0]
    const args = JSON.parse(call.arguments)
    pipelineCalls.push({ call, args, signal, agent })
    if (call.name === 'exec_command') {
      return {
        results: [{
          callId: call.id,
          result: {
            isError: false,
            value: `Chunk ID: c1\nWall time: 0.1000 seconds\nProcess exited with code 0\nOutput:\nPIPE:${args.cmd}`,
            content: [{ type: 'text', text: 'PIPE' }],
          },
        }],
        additionalContexts: [],
        concluded: false,
      }
    }
    if (call.name === 'apply_patch') {
      return {
        results: [{ callId: call.id, result: { isError: false, value: `PATCHED:${args.input.length}`, content: [{ type: 'text', text: 'PATCHED' }] } }],
        additionalContexts: [],
        concluded: false,
      }
    }
    return {
      results: [{
        callId: call.id,
        result: { isError: true, error: { message: 'denied by test guard' }, content: [{ type: 'text', text: 'denied by test guard' }] },
      }],
      additionalContexts: [],
      concluded: false,
    }
  }
  const agent = { id: 'pipe-agent', session: { id: 'pipe-sess' } }
  const result = await tools.get('exec').execute({
    input: `
const r = await tools.exec_command({ cmd: 'echo hi' })
text('OUT=' + r.output.trim())
text('PATCH=' + await tools.apply_patch('*** Begin Patch'))
try { await tools.view_image('x.png') } catch (error) { text('IMGERR=' + error.message) }
text('ALL=' + ALL_TOOLS.some((tool) => tool.name === 'exec_command' && tool.description.length > 0))
`,
  }, { agent, callId: 'outer-call', signal: undefined })
  assert.match(result, /Script completed/)
  assert.match(result, /OUT=PIPE:echo hi/)
  assert.match(result, /PATCH=PATCHED:15/)
  assert.match(result, /IMGERR=denied by test guard/)
  assert.match(result, /ALL=true/)
  assert.equal(pipelineCalls.length, 3)
  assert.deepEqual(pipelineCalls.map((entry) => entry.call.name), ['exec_command', 'apply_patch', 'view_image'])
  assert.ok(pipelineCalls.every((entry) => entry.agent === agent))
  assert.equal(pipelineCalls[0].call.type, 'tool-call')
  assert.match(pipelineCalls[0].call.id, /^outer-call:exec:1$/)
  assert.match(pipelineCalls[1].call.id, /^outer-call:exec:2$/)
  assert.match(pipelineCalls[2].call.id, /^outer-call:exec:3$/)
  assert.deepEqual(pipelineCalls[0].args, { cmd: 'echo hi' })
  assert.deepEqual(pipelineCalls[1].args, { input: '*** Begin Patch' })
  assert.deepEqual(pipelineCalls[2].args, { path: 'x.png' })
  assert.ok(pipelineCalls[0].signal instanceof AbortSignal)
  await dispose()
})

test('exec nested view_image enforces size, type, and policy limits in fallback mode', async () => {
  const { mkdtemp, writeFile, truncate, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'codex-exec-image-'))
  try {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
    await writeFile(join(dir, 'tiny.png'), png)
    await writeFile(join(dir, 'note.txt'), 'not an image')
    const huge = join(dir, 'huge.png')
    await writeFile(huge, Buffer.alloc(0))
    await truncate(huge, 79 * 1024 * 1024 + 1)
    const { tools, dispose } = makeExecHarness({ cwd: dir })
    const agent = { id: 'img-agent', session: { id: 'img-sess' } }
    const result = await tools.get('exec').execute({
      input: `
const small = await tools.view_image('tiny.png')
text('SMALL=' + small.image_url.slice(0, 22))
try { await tools.view_image('note.txt') } catch (error) { text('TYPE=' + error.message) }
try { await tools.view_image('huge.png') } catch (error) { text('SIZE=' + error.message) }
`,
    }, { agent, callId: 'c-img', signal: undefined })
    assert.match(result, /Script completed/)
    assert.match(result, /SMALL=data:image\/png;base64/)
    assert.match(result, /TYPE=unable to process image: invalid or unsupported image data/)
    assert.match(result, /SIZE=unable to process image: invalid or unsupported image data/)
    await dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('wait_agent RLite accepts {} and waits for child completion or times out cleanly', async () => {
  const h = makeMultiAgentHarness()
  const parent = { id: 'root', session: { id: 'root-session', header: { id: 'root-session' } } }
  h.headers.set('root-session', { id: 'root-session' })
  const spawned = JSON.parse(await h.tools.get('spawn_agent').execute({ message: 'work' }, { agent: parent, signal: undefined }))
  assert.equal(spawned.agent_id, 'child-1')
  const waiting = h.tools.get('wait_agent').execute({}, { agent: parent, signal: undefined })
  await new Promise((resolve) => setTimeout(resolve, 15))
  h.activations.get('child-1').resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'DONE' }] })
  const waited = JSON.parse(await waiting)
  assert.deepEqual(waited, { message: 'Wait completed.', timed_out: false })

  const h2 = makeMultiAgentHarness({ config: { minWaitTimeoutMs: 10 } })
  h2.headers.set('root-session', { id: 'root-session' })
  const timedStarted = Date.now()
  const timed = JSON.parse(await h2.tools.get('wait_agent').execute({ timeout_ms: 30 }, { agent: parent, signal: undefined }))
  assert.deepEqual(timed, { message: 'Wait timed out.', timed_out: true })
  assert.ok(Date.now() - timedStarted < 1000)

  const aborted = JSON.parse(await h2.tools.get('wait_agent').execute({}, { agent: parent, signal: AbortSignal.abort() }))
  assert.deepEqual(aborted, { message: 'Wait interrupted by new input.', timed_out: false })

  const eventWait = h2.tools.get('wait_agent').execute({ timeout_ms: 1000 }, { agent: parent, signal: undefined })
  setTimeout(() => h2.emit('agent/inbox/inserted', { agent: parent, message: { id: 'm1' } }), 15)
  assert.deepEqual(JSON.parse(await eventWait), { message: 'Wait completed.', timed_out: false })
  await h.dispose()
  await h2.dispose()
})

test('multi-agent operations reject foreign sessions without reading their final text', async () => {
  let externalReads = 0
  let externalResumeReads = 0
  const foreignId = '88888888-8888-4888-8888-888888888888'
  const external = {
    id: foreignId,
    status: 'idle',
    session: {
      id: foreignId,
      header: { id: foreignId, parentSession: 'foreign-root' },
      snapshotEvents: () => {
        externalReads += 1
        return [{ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'FOREIGN-SECRET' }] } } }]
      },
    },
  }
  const h = makeMultiAgentHarness({
    liveAgents: [[foreignId, external]],
    headers: [
      ['root-session', { id: 'root-session' }],
      [foreignId, { id: foreignId, parentSession: 'foreign-root' }],
      ['foreign-root', { id: 'foreign-root' }],
    ],
    services: {
      sessionQuery: {
        async observeSession(id) {
          const header = id === foreignId ? { id: foreignId, parentSession: 'foreign-root' } : undefined
          if (header === undefined) throw new Error('missing')
          return { header, [Symbol.dispose]() {} }
        },
        async readSession(id) {
          if (id === foreignId) externalResumeReads += 1
          return { session: { header: { id: foreignId, parentSession: 'foreign-root' } }, events: [] }
        },
      },
    },
    config: { enableExecTool: true },
  })
  const parent = { id: 'root-agent', session: { id: 'root-session', header: { id: 'root-session' } } }
  const waited = JSON.parse(await h.tools.get('wait_agent').execute({ targets: [foreignId], timeout_ms: 1000 }, { agent: parent, signal: undefined }))
  assert.deepEqual(waited, { status: { [foreignId]: 'not_found' }, timed_out: false })
  await assert.rejects(() => h.tools.get('close_agent').execute({ target: foreignId }, { agent: parent, signal: undefined }), /not a member/)
  await assert.rejects(() => h.tools.get('interrupt_agent').execute({ target: foreignId }, { agent: parent, signal: undefined }), /not a member/)
  await assert.rejects(() => h.tools.get('send_message').execute({ target: foreignId, message: 'hi' }, { agent: parent, signal: undefined }), /not a member/)
  await assert.rejects(() => h.tools.get('followup_task').execute({ target: foreignId, message: 'hi' }, { agent: parent, signal: undefined }), /not a member/)
  await assert.rejects(() => h.tools.get('resume_agent').execute({ id: foreignId }, { agent: parent, signal: undefined }), /not a member/)
  await assert.rejects(() => h.tools.get('send_message').execute({ target: 'root-session', message: 'hi' }, { agent: parent, signal: undefined }), /another agent|itself/)
  assert.equal(externalReads, 0)
  assert.equal(externalResumeReads, 0)
  await h.dispose()
})

test('spawn_agent RLite validates task_name/fork_turns, maps DSH names, and returns task_name', async () => {
  const h = makeMultiAgentHarness({ config: { enableExecTool: true } })
  const parent = { id: 'p', session: { id: 'root-session', header: { id: 'root-session' } } }
  h.headers.set('root-session', { id: 'root-session' })
  const spawn = h.tools.get('spawn_agent')
  const result = JSON.parse(await spawn.execute({ message: 'work', task_name: 'my_task' }, { agent: parent, signal: undefined }))
  assert.deepEqual(result, { task_name: '/root/my_task' })
  const firstSpec = h.managerCalls.find(([name]) => name === 'startActivation')[1]
  assert.equal(firstSpec.provider, 'fork')
  assert.equal(firstSpec.name, 'my-task')
  const second = JSON.parse(await spawn.execute({ message: 'work2', task_name: '1_bad_start', fork_turns: 'none' }, { agent: parent, signal: undefined }))
  assert.equal(second.task_name, '/root/1_bad_start')
  const secondSpec = h.managerCalls.filter(([name]) => name === 'startActivation')[1][1]
  assert.equal(secondSpec.provider, 'spawn')
  assert.match(secondSpec.name, /^[a-z][a-z0-9-]{0,31}$/)
  await assert.rejects(() => spawn.execute({ message: 'x', fork_turns: 'all' }, { agent: parent, signal: undefined }), /missing field `task_name`/)
  await assert.rejects(() => spawn.execute({ message: 'x', task_name: 'BadName' }, { agent: parent, signal: undefined }), /agent_name must use only lowercase letters, digits, and underscores/)
  const numericTurns = JSON.parse(await spawn.execute({ message: 'x', task_name: 'legacy_count', fork_turns: '2' }, { agent: parent, signal: undefined }))
  assert.equal(numericTurns.task_name, '/root/legacy_count')
  assert.equal(h.managerCalls.filter(([name]) => name === 'startActivation').at(-1)[1].provider, 'fork')
  await assert.rejects(() => spawn.execute({ message: 'x', task_name: 'worker', fork_turns: 'abc' }, { agent: parent, signal: undefined }), /fork_turns must be/)
  await assert.rejects(() => spawn.execute({ message: 'x', task_name: 'worker', fork_context: true }, { agent: parent, signal: undefined }), /fork_context is not supported/)
  await assert.rejects(() => spawn.execute({ message: 'x', task_name: 'my_task' }, { agent: parent, signal: undefined }), /already used/)
  await assert.rejects(() => spawn.execute({ items: [{ type: 'text', text: 'x' }], task_name: 'worker' }, { agent: parent, signal: undefined }), /unknown field `items`/)
  await assert.rejects(() => spawn.execute({ message: 'x', task_name: 'root' }, { agent: parent, signal: undefined }), /agent_name `root` is reserved/)
  await assert.rejects(() => spawn.execute({ message: 'x', task_name: '' }, { agent: parent, signal: undefined }), /agent_name must not be empty/)
  await assert.rejects(() => spawn.execute({ message: 'x', task_name: 'worker', extra: true }, { agent: parent, signal: undefined }), /unknown field `extra`/)
  const emptyFork = JSON.parse(await spawn.execute({ message: 'x', task_name: 'empty_fork', fork_turns: '   ' }, { agent: parent, signal: undefined }))
  assert.equal(emptyFork.task_name, '/root/empty_fork')
  assert.equal(h.managerCalls.filter(([name]) => name === 'startActivation').at(-1)[1].provider, 'fork')
  const leadingZeroTurns = JSON.parse(await spawn.execute({ message: 'x', task_name: 'leading_zero', fork_turns: '01' }, { agent: parent, signal: undefined }))
  assert.equal(leadingZeroTurns.task_name, '/root/leading_zero')
  assert.equal(h.managerCalls.filter(([name]) => name === 'startActivation').at(-1)[1].provider, 'fork')
  await h.dispose()
})

test('send_message is queue-only while followup_task triggers a new turn, with RLite task targets', async () => {
  const h = makeMultiAgentHarness({ config: { enableExecTool: true } })
  const parent = { id: 'p', session: { id: 'root-session', header: { id: 'root-session' } } }
  h.headers.set('root-session', { id: 'root-session' })
  const liveCalls = []
  const liveChild = {
    id: 'child-1',
    status: 'running',
    send(...args) { liveCalls.push(['send', ...args]) },
    followup(message) { liveCalls.push(['followup', message]) },
    steer(message) { liveCalls.push(['steer', message]) },
  }
  h.liveAgents.set('child-1', liveChild)
  await h.tools.get('spawn_agent').execute({ message: 'work', task_name: 'worker_one' }, { agent: parent, signal: undefined })
  const sent = await h.tools.get('send_message').execute({ target: 'worker_one', message: 'ping' }, { agent: parent, callId: 'c-send', signal: undefined })
  assert.equal(sent, '')
  assert.equal(liveCalls.length, 1)
  assert.equal(liveCalls[0][0], 'send')
  assert.equal(liveCalls[0][2], 'next-step')
  assert.equal(liveCalls[0][3], false)
  assert.equal(liveCalls[0][1].content[1].text, 'ping')
  const followed = await h.tools.get('followup_task').execute({ target: '/root/worker_one', message: 'next' }, { agent: parent, callId: 'c-follow', signal: undefined })
  assert.equal(followed, '')
  assert.equal(liveCalls[1][0], 'followup')
  assert.equal(liveCalls[1][1].content[1].text, 'next')
  assert.equal(liveCalls.some(([kind]) => kind === 'steer'), false)
  assert.equal(h.managerCalls.some(([name]) => name === 'sendMessage'), false)
  await assert.rejects(() => h.tools.get('send_message').execute({ target: 'worker_one', message: 'x', items: [{ type: 'text', text: 'y' }] }, { agent: parent, signal: undefined }), /unknown field `items`/)
  await assert.rejects(() => h.tools.get('followup_task').execute({ target: 'worker_one', message: 'x', interrupt: true }, { agent: parent, signal: undefined }), /unknown field `interrupt`/)

  const childAgent = { id: 'child-1', session: { id: 'child-1', header: { id: 'child-1', parentSession: 'root-session' } } }
  h.headers.set('child-1', { id: 'child-1', parentSession: 'root-session' })
  h.manager.resolveName = async (_agent, name) => (name === '/root' ? 'root-session' : String(name))
  await assert.rejects(
    () => h.tools.get('followup_task').execute({ target: '/root', message: 'x' }, { agent: childAgent, signal: undefined }),
    /Follow-up tasks can't target the root agent/,
  )
  await h.dispose()
})

test('list_agents lists only the caller root tree in RLite shape and filters path_prefix', async () => {
  const h = makeMultiAgentHarness({ config: { enableExecTool: true } })
  const parentA = { id: 'root-a', status: 'running', session: { id: 'root-session-a', header: { id: 'root-session-a' } } }
  const parentB = { id: 'root-b', status: 'running', session: { id: 'root-session-b', header: { id: 'root-session-b' } } }
  h.headers.set('root-session-a', { id: 'root-session-a' })
  h.headers.set('root-session-b', { id: 'root-session-b' })
  h.liveAgents.set('root-a', parentA)
  h.liveAgents.set('root-b', parentB)
  h.liveAgents.set('foreign', { id: 'foreign', status: 'running' })
  await h.tools.get('spawn_agent').execute({ message: 'a1', task_name: 'worker_one' }, { agent: parentA, signal: undefined })
  await h.tools.get('spawn_agent').execute({ message: 'a2', task_name: 'researcher' }, { agent: parentA, signal: undefined })
  await h.tools.get('spawn_agent').execute({ message: 'b1', task_name: 'worker_two' }, { agent: parentB, signal: undefined })
  const listed = JSON.parse(await h.tools.get('list_agents').execute({}, { agent: parentA, signal: undefined }))
  assert.deepEqual(listed.agents.map((agent) => agent.agent_name), ['/root', '/root/researcher', '/root/worker_one'])
  for (const agent of listed.agents) {
    assert.equal(typeof agent.agent_name, 'string')
    assert.ok(Object.hasOwn(agent, 'agent_status'))
  }
  assert.equal(listed.agents.find((agent) => agent.agent_name === '/root').agent_status, 'running')
  const filtered = JSON.parse(await h.tools.get('list_agents').execute({ path_prefix: 'worker_one' }, { agent: parentA, signal: undefined }))
  assert.deepEqual(filtered.agents.map((agent) => agent.agent_name), ['/root/worker_one'])
  const rootPrefix = JSON.parse(await h.tools.get('list_agents').execute({ path_prefix: '/root' }, { agent: parentA, signal: undefined }))
  assert.deepEqual(rootPrefix.agents.map((agent) => agent.agent_name), ['/root', '/root/researcher', '/root/worker_one'])
  const absolute = JSON.parse(await h.tools.get('list_agents').execute({ path_prefix: '/root/researcher' }, { agent: parentA, signal: undefined }))
  assert.deepEqual(absolute.agents.map((agent) => agent.agent_name), ['/root/researcher'])

  const childResearcher = { id: 'child-2', session: { id: 'child-2', header: { id: 'child-2', parentSession: 'root-session-a' } } }
  h.headers.set('child-2', { id: 'child-2', parentSession: 'root-session-a' })
  await h.tools.get('spawn_agent').execute({ message: 'nested', task_name: 'worker' }, { agent: childResearcher, signal: undefined })
  const nestedFiltered = JSON.parse(await h.tools.get('list_agents').execute({ path_prefix: 'worker' }, { agent: childResearcher, signal: undefined }))
  assert.deepEqual(nestedFiltered.agents.map((agent) => agent.agent_name), ['/root/researcher/worker'])
  await h.dispose()
})

test('V2 send_message queues for settled targets and followup_task flushes MESSAGE and NEW_TASK', async () => {
  const h = makeMultiAgentHarness({ config: { enableExecTool: true } })
  const parent = { id: 'p', session: { id: 'root-session', header: { id: 'root-session' } } }
  h.headers.set('root-session', { id: 'root-session' })
  await h.tools.get('spawn_agent').execute({ message: 'work', task_name: 'worker' }, { agent: parent, signal: undefined })
  h.activations.get('child-1').resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'CHILD-OK' }] })
  h.emit('subagent/end', { id: 'child-1', parentSessionId: 'root-session', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'CHILD-OK' }] })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(await h.tools.get('send_message').execute({ target: 'worker', message: 'QUEUED-MSG' }, { agent: parent, callId: 'c-send', signal: undefined }), '')
  assert.equal(h.managerCalls.some(([name]) => name === 'sendMessage'), false, 'queue-only send must not wake a settled target')
  assert.equal(await h.tools.get('followup_task').execute({ target: '/root/worker', message: 'FOLLOW-UP' }, { agent: parent, callId: 'c-follow', signal: undefined }), '')
  const sendCall = h.managerCalls.find(([name]) => name === 'sendMessage')
  assert.ok(sendCall)
  assert.equal(sendCall[1], 'child-1')
  const deliveries = parseV2Deliveries(sendCall[2][0].text)
  assert.deepEqual(deliveries, [
    { kind: 'MESSAGE', payload: 'QUEUED-MSG', plaintext: false },
    { kind: 'NEW_TASK', payload: 'FOLLOW-UP', plaintext: false },
  ])
  await h.dispose()
})

test('V2 send_message cold-loads an unloaded target and lists it as pending_init', async () => {
  const sends = []
  const coldAgent = {
    id: 'cold-child',
    status: 'idle',
    send(...args) { sends.push(args) },
    followup() {},
    steer() {},
    session: { id: 'cold-child', header: { id: 'cold-child', parentSession: 'root-session', origin: 'subagent' } },
  }
  let resumed = false
  const h = makeMultiAgentHarness({
    config: { enableExecTool: true },
    services: {
      agents: {
        get(id) { return id === 'cold-child' && resumed ? coldAgent : undefined },
        list() { throw new Error('not used') },
        async resume(options) {
          assert.equal(options.resumeSessionId, 'cold-child')
          const childCtx = {
            get() { return undefined },
            systemPrompt: { getContextOrder() { return 10 }, context() {} },
            tools: { restrict() {} },
          }
          await options.setup(childCtx)
          resumed = true
          return { agent: coldAgent, async dispose() {} }
        },
      },
      sessionQuery: {
        async readSession(id) {
          assert.equal(id, 'cold-child')
          return {
            session: { id: 'cold-child', parentSession: 'root-session', origin: 'subagent' },
            events: [{ type: 'subagent/descriptor', data: { version: 3, mode: 'continuable', provider: 'spawn', label: 'worker' } }],
          }
        },
      },
    },
    manager: {
      async resolveName(_agent, name) {
        assert.equal(name, 'worker')
        return 'cold-child'
      },
    },
  })
  const parent = { id: 'p', status: 'running', session: { id: 'root-session', header: { id: 'root-session' } } }
  h.headers.set('root-session', { id: 'root-session' })
  h.headers.set('cold-child', { id: 'cold-child', parentSession: 'root-session', origin: 'subagent' })
  const { rememberSubagentPath, resetSubagentPaths } = await import('../src/subagent-paths.js')
  rememberSubagentPath('cold-child', {
    taskPath: '/root/worker',
    parentPath: '/root',
    rootId: 'root-session',
    name: 'worker',
    nickname: 'Atlas',
    reference: 'cold-child',
  })
  try {
    const sent = await h.tools.get('send_message').execute(
      { target: '/root/worker', message: 'QUEUED-COLD' },
      { agent: parent, callId: 'c-cold-send', signal: undefined },
    )
    assert.equal(sent, '')
    assert.equal(resumed, true)
    assert.equal(sends.length, 1)
    assert.equal(sends[0][1], 'next-step')
    assert.equal(sends[0][2], false)
    const listed = JSON.parse(await h.tools.get('list_agents').execute({}, { agent: parent, signal: undefined }))
    const worker = listed.agents.find((agent) => agent.agent_name === '/root/worker')
    assert.equal(worker?.agent_status, 'pending_init')
  } finally {
    resetSubagentPaths()
    await h.dispose()
  }
})

test('V2 message tools resolve root and relative task targets with official formats', async () => {
  resetForkHistoryForTests()
  const h = makeMultiAgentHarness({ config: { enableExecTool: true } })
  const parent = { id: 'root-agent', status: 'running', session: { id: 'root-session', header: { id: 'root-session' } } }
  h.headers.set('root-session', { id: 'root-session' })
  h.liveAgents.set('root-session', parent)
  await h.tools.get('spawn_agent').execute({ message: 'work', task_name: 'worker' }, { agent: parent, signal: undefined })
  const child = { id: 'child-1', session: { id: 'child-1', header: { id: 'child-1', parentSession: 'root-session' } } }
  h.headers.set('child-1', { id: 'child-1', parentSession: 'root-session' })
  const sentToRoot = []
  parent.send = (...args) => sentToRoot.push(args)
  rememberResponseToolItems('child-1', [{
    type: 'function_call', id: 'fc_child_send', call_id: 'call-child-send', name: 'send_message',
    namespace: 'collaboration', arguments: '{"target":"/root","message":"REPORT"}', encrypted_function_args: [],
  }])
  assert.equal(await h.tools.get('send_message').execute(
    { target: '/root', message: 'REPORT' },
    { agent: child, callId: 'call-child-send', signal: undefined },
  ), '')
  assert.equal(sentToRoot.length, 1)
  assert.equal(sentToRoot[0][1], 'next-step')
  assert.equal(sentToRoot[0][2], false)
  assert.equal(sentToRoot[0][0].source.v2MessageType, 'MESSAGE')
  assert.equal(sentToRoot[0][0].source.v2MessageFormat, 'plaintext')
  assert.equal(sentToRoot[0][0].content[1].text, 'REPORT')
  await assert.rejects(
    () => h.tools.get('send_message').execute(
      { target: 'worker', message: 'relative-from-child' },
      { agent: child, signal: undefined },
    ),
    /was not found|not a member/,
  )
  resetForkHistoryForTests()
  await h.dispose()
})

test('V2 interrupt_agent rejects root and self targets with official messages', async () => {
  const h = makeMultiAgentHarness({ config: { enableExecTool: true } })
  const parent = { id: 'root-agent', session: { id: 'root-session', header: { id: 'root-session' } } }
  h.headers.set('root-session', { id: 'root-session' })
  await h.tools.get('spawn_agent').execute({ message: 'work', task_name: 'worker' }, { agent: parent, signal: undefined })
  await assert.rejects(
    () => h.tools.get('interrupt_agent').execute({ target: '/root' }, { agent: parent, signal: undefined }),
    /root is not a spawned agent/,
  )
  const child = { id: 'child-1', session: { id: 'child-1', header: { id: 'child-1', parentSession: 'root-session' } } }
  h.headers.set('child-1', { id: 'child-1', parentSession: 'root-session' })
  await assert.rejects(
    () => h.tools.get('interrupt_agent').execute({ target: 'child-1' }, { agent: child, signal: undefined }),
    /an agent cannot interrupt itself; return your result and let the parent interrupt you if needed/,
  )
  await h.dispose()
})

test('V2 list_agents sorts by canonical path and omits inactive catalog rows', async () => {
  const h = makeMultiAgentHarness({
    config: { enableExecTool: true },
    manager: {
      async listDescendants() {
        return [
          { kind: 'child', id: 'inactive-child', mode: 'continuable', path: 'inactive', activity: 'inactive' },
        ]
      },
    },
  })
  const parent = { id: 'root-agent', status: 'running', session: { id: 'root-session', header: { id: 'root-session' } } }
  h.headers.set('root-session', { id: 'root-session' })
  h.liveAgents.set('root-session', parent)
  await h.tools.get('spawn_agent').execute({ message: 'z', task_name: 'zeta' }, { agent: parent, signal: undefined })
  await h.tools.get('spawn_agent').execute({ message: 'a', task_name: 'alpha' }, { agent: parent, signal: undefined })
  const listed = JSON.parse(await h.tools.get('list_agents').execute({}, { agent: parent, signal: undefined }))
  assert.deepEqual(listed.agents.map((agent) => agent.agent_name), ['/root', '/root/alpha', '/root/zeta'])
  await h.dispose()
})

test('sleep returns official wall-time text and ends early on new input or abort', async () => {
  const h = makeMultiAgentHarness({ config: { enableExecTool: true } })
  const agent = { id: 'sleep-agent', session: { id: 'sleep-session' }, inbox: { nextStep: [], nextTurn: [] } }
  const ok = await h.tools.get('sleep').execute({ duration_ms: 5 }, { agent, signal: undefined })
  assert.match(ok, /^Wall time: \d+\.\d{4} seconds\nSleep completed\.$/)

  const waiting = h.tools.get('sleep').execute({ duration_ms: 5000 }, { agent, signal: undefined })
  const started = Date.now()
  setTimeout(() => h.emit('agent/inbox/inserted', { agent, message: { id: 'm1' } }), 20)
  const interrupted = await waiting
  assert.match(interrupted, /^Wall time: \d+\.\d{4} seconds\nSleep interrupted by new input\.$/)
  assert.ok(Date.now() - started < 1000)

  const pendingAgent = { id: 'sleep-agent-2', session: { id: 'sleep-session-2' }, inbox: { nextStep: [{ id: 'already' }], nextTurn: [] } }
  const immediately = await h.tools.get('sleep').execute({ duration_ms: 5000 }, { agent: pendingAgent, signal: undefined })
  assert.match(immediately, /Sleep interrupted by new input\./)

  await assert.rejects(() => h.tools.get('sleep').execute({ duration_ms: 0 }, { agent, signal: undefined }), /duration_ms must be between 1 and 43200000/)
  const controller = new AbortController()
  const aborted = h.tools.get('sleep').execute({ duration_ms: 5000 }, { agent, signal: controller.signal })
  setTimeout(() => controller.abort(), 20)
  assert.match(await aborted, /^Wall time: \d+\.\d{4} seconds\nSleep interrupted by new input\.$/)
  await h.dispose()
})

test('request_user_input_async validates schema, returns accepted, and delivers via userQuestions', async () => {
  const asks = []
  const pending = makeMultiAgentHarness({
    config: { enableExecTool: true },
    services: {
      userQuestions: {
        askTimed(request, callId, timeoutMs) {
          asks.push({ request, callId, timeoutMs })
          return new Promise(() => {})
        },
      },
    },
  })
  const agent = { id: 'user-agent', session: { id: 'user-session' } }
  const started = Date.now()
  const accepted = await pending.tools.get('request_user_input_async').execute({
    questions: [{ title: 'Pick one?', options: ['A', 'B'] }, { title: 'Free text?' }],
  }, { agent, callId: 'call-ask', signal: undefined })
  assert.equal(accepted, '{"accepted":true}')
  assert.ok(Date.now() - started < 500)
  assert.equal(asks.length, 1)
  assert.equal(asks[0].request.agent, agent)
  assert.deepEqual(asks[0].request.questions.map((question) => ({ id: question.id, question: question.question, options: question.options })), [
    { id: 'question_1', question: 'Pick one?', options: [{ label: 'A' }, { label: 'B' }] },
    { id: 'question_2', question: 'Free text?', options: undefined },
  ])
  assert.equal(JSON.stringify(asks[0].request.questions).includes('Continue'), false)
  assert.ok(asks[0].request.signal instanceof AbortSignal)
  await pending.dispose()
  await assert.rejects(() => pending.tools.get('request_user_input_async').execute({ questions: [] }, { agent }), /questions must not be empty/)
  await assert.rejects(() => pending.tools.get('request_user_input_async').execute({ questions: [{ title: '   ' }] }, { agent }), /question titles must not be empty/)
  await assert.rejects(() => pending.tools.get('request_user_input_async').execute({ questions: [{ title: 'Q', options: [] }] }, { agent }), /options must contain at least one non-empty answer/)

  const failing = makeMultiAgentHarness({
    config: { enableExecTool: true },
    services: {
      userQuestions: {
        async askTimed() {
          throw Object.assign(new Error('no answerer'), { code: 'NO_PROVIDER' })
        },
      },
    },
  })
  await assert.rejects(() => failing.tools.get('request_user_input_async').execute({ questions: [{ title: 'Q' }] }, { agent }), /could not be delivered/)
  await failing.dispose()

  const missing = makeMultiAgentHarness({ config: { enableExecTool: true } })
  await assert.rejects(() => missing.tools.get('request_user_input_async').execute({ questions: [{ title: 'Q' }] }, { agent }), /requires the userQuestions service/)
  await missing.dispose()

  const replies = []
  const answered = makeMultiAgentHarness({
    config: { enableExecTool: true },
    services: {
      userQuestions: {
        askTimed() {
          return Promise.resolve({ answers: [{ id: 'question_1', selected: ['A'] }] })
        },
      },
    },
  })
  const idleAgent = { id: 'user-agent-2', session: { id: 'user-session-2' }, status: 'idle', followup(message) { replies.push(message) } }
  assert.equal(await answered.tools.get('request_user_input_async').execute({ questions: [{ title: 'Pick?', options: ['A'] }] }, { agent: idleAgent, callId: 'call-ask-2', signal: undefined }), '{"accepted":true}')
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(replies.length, 1)
  assert.equal(
    replies[0].content[0].text,
    '<send_user_message_question_reply>\n[{"answer":"A","question":"Pick?","questionItemId":"[\\"request_user_input_async\\",\\"call-ask-2\\",0]"}]\n</send_user_message_question_reply>',
  )
  await answered.dispose()
})

test('request_user_input_async delivers one official reply message per answered question', async () => {
  const replies = []
  const answered = makeMultiAgentHarness({
    config: { enableExecTool: true },
    services: {
      userQuestions: {
        askTimed() {
          return Promise.resolve({ answers: [
            { id: 'question_1', selected: ['A'] },
            { id: 'question_2', selected: [], custom: 'typed answer' },
          ] })
        },
      },
    },
  })
  const idleAgent = { id: 'user-agent-multi', session: { id: 'user-session-multi' }, status: 'idle', followup(message) { replies.push(message) } }
  assert.equal(await answered.tools.get('request_user_input_async').execute({
    questions: [{ title: 'First?', options: ['A', 'B'] }, { title: 'Second?', options: ['X', 'Y'] }],
  }, { agent: idleAgent, callId: 'call-multi', signal: undefined }), '{"accepted":true}')
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(replies.length, 2)
  assert.equal(replies[0].content[0].text, '<send_user_message_question_reply>\n[{"answer":"A","question":"First?","questionItemId":"[\\"request_user_input_async\\",\\"call-multi\\",0]"}]\n</send_user_message_question_reply>')
  assert.equal(replies[1].content[0].text, '<send_user_message_question_reply>\n[{"answer":"typed answer","question":"Second?","questionItemId":"[\\"request_user_input_async\\",\\"call-multi\\",1]"}]\n</send_user_message_question_reply>')
  await answered.dispose()
})

test('send_message_to_user_async forwards a human reply as a raw user message', async () => {
  const replies = []
  const answered = makeMultiAgentHarness({
    config: { enableExecTool: true },
    services: {
      userQuestions: {
        askTimed() {
          return Promise.resolve({ answers: [{ id: 'message_1', selected: ['Yes, please look'] }] })
        },
      },
    },
  })
  const idleAgent = { id: 'user-agent-msg', session: { id: 'user-session-msg' }, status: 'idle', followup(message) { replies.push(message) } }
  assert.equal(await answered.tools.get('send_message_to_user_async').execute({ message: 'Need attention?' }, { agent: idleAgent, callId: 'call-msg-1', signal: undefined }), '{"accepted":true}')
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(replies.length, 1)
  assert.equal(replies[0].content[0].text, 'Yes, please look')
  await answered.dispose()
})

test('send_message_to_user_async validates message and delivers via userQuestions', async () => {
  const asks = []
  const h = makeMultiAgentHarness({
    config: { enableExecTool: true },
    services: {
      userQuestions: {
        askTimed(request, callId, timeoutMs) {
          asks.push({ request, callId, timeoutMs })
          return Promise.resolve({ pending: true, callId })
        },
      },
    },
  })
  const agent = { id: 'msg-agent', session: { id: 'msg-session' } }
  const accepted = await h.tools.get('send_message_to_user_async').execute({ message: '  hello  ' }, { agent, callId: 'call-msg', signal: undefined })
  assert.equal(accepted, '{"accepted":true}')
  assert.equal(asks.length, 1)
  assert.deepEqual(asks[0].request.questions, [{ id: 'message_1', question: 'hello' }])
  await assert.rejects(() => h.tools.get('send_message_to_user_async').execute({ message: '  ' }, { agent }), /message must not be empty/)
  await h.dispose()

  const missing = makeMultiAgentHarness({ config: { enableExecTool: true } })
  await assert.rejects(() => missing.tools.get('send_message_to_user_async').execute({ message: 'hi' }, { agent }), /requires the userQuestions service/)
  await missing.dispose()
})

test('enableExecTool false hides exec and RLite aliases while shared classic tools remain', async () => {
  const off = makeMultiAgentHarness({ config: { enableExecTool: false } })
  const offNames = off.ctx.tools.getAll().map((tool) => tool.name)
  for (const name of ['exec', 'wait', 'sleep', 'request_user_input_async', 'send_message_to_user_async', 'followup_task', 'interrupt_agent', 'list_agents', 'send_message']) {
    assert.equal(offNames.includes(name), false, `${name} must not be registered when enableExecTool is false`)
  }
  assert.ok(offNames.includes('spawn_agent'))
  assert.ok(offNames.includes('wait_agent'))
  await off.dispose()
  const on = makeMultiAgentHarness({ config: { enableExecTool: true } })
  for (const name of ['exec', 'wait', 'sleep', 'request_user_input_async', 'send_message_to_user_async', 'followup_task', 'interrupt_agent', 'list_agents', 'send_message']) {
    assert.ok(on.tools.has(name), `${name} should register when enableExecTool is true`)
  }
  await on.dispose()
})

test('web_search registration tolerates ctx.tools.getAll throwing in scoped compositions', async () => {
  const tools = new Map()
  const ctx = {
    tools: {
      register(definition) { tools.set(definition.name, definition); return () => {} },
      getAll() { throw new Error('scoped composition unavailable') },
      get() { throw new Error('scoped composition unavailable') },
    },
    get(name) {
      if (name === 'web') {
        return {
          async search({ query }) {
            return { content: `results for ${query}`, sources: [] }
          },
        }
      }
      return undefined
    },
  }
  registerTools(ctx, {})
  assert.ok(tools.has('web_search'))
  const output = await tools.get('web_search').execute({ query: 'dsh' }, { agent: { id: 'w' }, signal: undefined })
  assert.match(output, /results for dsh/)
})

test('completed children stay tracked until their root is disposed while Code Mode state is cleaned', async () => {
  const childId = '99999999-9999-4999-8999-999999999999'
  const h = makeMultiAgentHarness({
    config: { enableExecTool: true },
    childIdFor: () => childId,
  })
  const parent = { id: 'root-agent', session: { id: 'root-session', header: { id: 'root-session' } } }
  h.headers.set('root-session', { id: 'root-session' })
  await h.tools.get('spawn_agent').execute({ message: 'work', task_name: 'worker' }, { agent: parent, signal: undefined })
  let listed = JSON.parse(await h.tools.get('list_agents').execute({}, { agent: parent, signal: undefined }))
  assert.ok(listed.agents.some((agent) => agent.agent_name === '/root/worker'))
  const childAgent = { id: childId, session: { id: childId } }
  const stored = await h.tools.get('exec').execute({ input: 'store("k", 1)' }, { agent: childAgent, callId: 'cs', signal: undefined })
  assert.match(stored, /Script completed/)
  h.activations.get(childId).resolve({ output: [{ type: 'text', text: 'DONE' }], stopReason: 'completed' })
  await Promise.resolve()
  h.emit('agent/disposed', { agent: { id: childId, session: { id: childId } } })
  listed = JSON.parse(await h.tools.get('list_agents').execute({}, { agent: parent, signal: undefined }))
  assert.equal(listed.agents.some((agent) => agent.agent_name === '/root/worker'), true)
  const waited = JSON.parse(await h.tools.get('wait_agent').execute({ targets: [childId], timeout_ms: 1000 }, { agent: parent, signal: undefined }))
  assert.deepEqual(waited, { status: { [childId]: { completed: 'DONE' } }, timed_out: false })
  const after = await h.tools.get('exec').execute({ input: 'text(String(load("k")))' }, { agent: childAgent, callId: 'cs2', signal: undefined })
  assert.match(after, /Script completed/)
  assert.match(after, /Output:\nundefined/)
  h.emit('agent/disposed', { agent: parent })
  listed = JSON.parse(await h.tools.get('list_agents').execute({}, { agent: parent, signal: undefined }))
  assert.equal(listed.agents.some((agent) => agent.agent_name === '/root/worker'), false)
  await h.dispose()
})

test('exec nested tools include MCP tools and exclude collaboration namespace tools', async () => {
  const calls = []
  const { ctx, tools, dispose } = makeExecHarness()
  tools.set('mcp__open-design__get_file', { name: 'mcp__open-design__get_file', description: 'Read a design file', parameters: { type: 'object', properties: {} }, execute: async () => 'x' })
  tools.set('list_mcp_resources', { name: 'list_mcp_resources', description: 'List MCP resources', parameters: { type: 'object', properties: {} }, execute: async () => 'x' })
  tools.set('spawn_agent', { name: 'spawn_agent', description: 'spawn', parameters: { type: 'object', properties: {} }, execute: async () => 'x' })
  tools.set('send_message', { name: 'send_message', description: 'message', parameters: { type: 'object', properties: {} }, execute: async () => 'x' })
  tools.set('followup_task', { name: 'followup_task', description: 'followup', parameters: { type: 'object', properties: {} }, execute: async () => 'x' })
  ctx.tools.execute = async ({ calls: batch, signal, agent }) => {
    const call = batch[0]
    calls.push({ call, signal, agent })
    return {
      results: [{
        callId: call.id,
        result: { isError: false, value: { content: [{ type: 'text', text: 'DESIGN' }] }, content: [{ type: 'text', text: 'DESIGN' }] },
      }],
      additionalContexts: [],
      concluded: false,
    }
  }
  const agent = { id: 'mcp-exec', session: { id: 'mcp-exec-sess' } }
  const result = await tools.get('exec').execute({
    input: `
text('HAS_MCP=' + ALL_TOOLS.some((tool) => tool.name === 'mcp__open_design__get_file'))
text('HAS_RESOURCE=' + ALL_TOOLS.some((tool) => tool.name === 'list_mcp_resources'))
text('HAS_COLLAB=' + ALL_TOOLS.some((tool) => ['spawn_agent', 'send_message', 'followup_task'].includes(tool.name)))
text('COLLAB_TYPE=' + typeof tools.spawn_agent)
const r = await tools.mcp__open_design__get_file({ file_id: 'f1' })
text('CALL=' + JSON.stringify(r))
`,
  }, { agent, callId: 'outer-mcp', signal: undefined })
  assert.match(result, /Script completed/)
  assert.match(result, /HAS_MCP=true/)
  assert.match(result, /HAS_RESOURCE=true/)
  assert.match(result, /HAS_COLLAB=false/)
  assert.match(result, /COLLAB_TYPE=undefined/)
  assert.match(result, /CALL=.*DESIGN/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].call.name, 'mcp__open-design__get_file')
  await dispose()
})

test('list_agent_models returns official picker-visible model overrides for the parent backend', async () => {
  const { tools, dispose } = makeMultiAgentHarness()
  const listModels = tools.get('list_agent_models')
  const result = await listModels.execute({}, {
    agent: { id: 'models-a', session: { id: 'models-s', header: { config: { model: 'gpt-5.5' } } } },
  })
  const lines = result.split('\n')
  assert.equal(lines[0], 'Available model overrides (optional; inherited parent model is preferred):')
  assert.equal(lines.length, 13)
  assert.deepEqual(lines.slice(1).map((line) => /^- `([^`]+)`/.exec(line)?.[1]), [
    'gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6.1-sol',
    'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra',
    'gpt-5.6-luna', 'gpt-5.5',
  ])
  assert.ok(result.includes('- `gpt-6.3-astra`: Our most capable and intuitive model. Reasoning efforts: low (default), medium, high, xhigh, max, ultra, persistent.'))
  assert.ok(result.includes('- `gpt-5.6-luna`: Legacy fast model for simpler tasks. Reasoning efforts: low, medium (default), high, xhigh, max.'))
  assert.equal(result.includes('Service tiers:'), false)
  assert.equal(result.includes('gpt-daybreak-blue-latest'), false)
  assert.equal(result.includes('codex-auto-review'), false)
  const v2 = await listModels.execute({}, {
    agent: { id: 'models-b', session: { id: 'models-s2', header: { config: { model: 'gpt-6.3-astra' } } } },
  })
  assert.equal(v2.split('\n').length, 13)
  assert.ok(v2.includes('- `gpt-6.3-astra`:'))
  assert.equal(v2.includes('Service tiers:'), false)
  await dispose()
  const tiered = makeMultiAgentHarness({ config: { exposeSpawnAgentServiceTier: true } })
  const tieredResult = await tiered.tools.get('list_agent_models').execute({}, {
    agent: { id: 'models-c', session: { id: 'models-s3', header: { config: { model: 'gpt-6.3-astra' } } } },
  })
  assert.ok(tieredResult.includes('- `gpt-6.3-astra`: Our most capable and intuitive model. Reasoning efforts: low (default), medium, high, xhigh, max, ultra, persistent. Service tiers: priority.'))
  await tiered.dispose()
})

test('spawn_agent allows recursive V2 children and accepts numeric/case-insensitive fork_turns', async () => {
  const { tools, managerCalls, activations, dispose } = makeMultiAgentHarness()
  const rootAgent = { id: 'v2-root', session: { id: 'v2-root-sess', header: { id: 'v2-root-sess' } } }
  const spawn = tools.get('spawn_agent')
  const result = JSON.parse(await spawn.execute(
    { task_name: 'worker', message: 'do work', fork_turns: '3' },
    { agent: rootAgent, callId: 'spawn-v2', signal: undefined },
  ))
  assert.deepEqual(result, { task_name: '/root/worker' })
  const spec = managerCalls.find((entry) => entry[0] === 'startActivation')[1]
  assert.equal(spec.maxDepth, undefined)
  assert.equal(spec.provider, 'fork')
  assert.equal(spec.name, 'worker')
  const { lookupSubagentPath } = await import('../src/subagent-paths.js')
  assert.equal(lookupSubagentPath('child-1')?.taskPath, '/root/worker')
  assert.equal(lookupSubagentPath('v2-root-sess')?.taskPath, '/root')

  const none = JSON.parse(await spawn.execute(
    { task_name: 'other', message: 'second', fork_turns: 'NONE' },
    { agent: rootAgent, callId: 'spawn-v2-2', signal: undefined },
  ))
  assert.equal(none.task_name, '/root/other')
  const specNone = managerCalls.filter((entry) => entry[0] === 'startActivation')[1][1]
  assert.equal(specNone.provider, 'spawn')
  assert.equal(specNone.maxDepth, undefined)
  await assert.rejects(
    () => spawn.execute({ task_name: 'bad', message: 'x', fork_turns: 'abc' }, { agent: rootAgent, callId: 'spawn-bad', signal: undefined }),
    /fork_turns must be `none` or `all`/,
  )

  const classic = makeMultiAgentHarness()
  await classic.tools.get('spawn_agent').execute(
    { message: 'classic child' },
    { agent: { id: 'v1-root', session: { id: 'v1-root-sess', header: { id: 'v1-root-sess' } } }, callId: 'spawn-v1', signal: undefined },
  )
  const classicSpec = classic.managerCalls.find((entry) => entry[0] === 'startActivation')[1]
  assert.equal(classicSpec.maxDepth, 1)
  await classic.dispose()
  await dispose()
  activations.clear()
})

test('V2 wait_agent clamps low timeouts, reports clamp note, and ignores already-completed children', async () => {
  const { tools, activations, dispose } = makeMultiAgentHarness()
  const rootAgent = { id: 'wait-root', session: { id: 'wait-root-sess', header: { id: 'wait-root-sess' } }, inbox: { nextStep: ['pending'] } }
  const wait = tools.get('wait_agent')
  const clamped = JSON.parse(await wait.execute({ timeout_ms: 100 }, { agent: rootAgent, callId: 'wait-clamp', signal: undefined }))
  assert.equal(clamped.timed_out, false)
  assert.equal(clamped.message, 'Wait completed.\n\nRequested timeout of 100ms was clamped to the minimum of 10000ms.')
  await assert.rejects(
    () => wait.execute({ timeout_ms: 3_600_001 }, { agent: rootAgent, callId: 'wait-max', signal: undefined }),
    /timeout_ms must be at most 3600000/,
  )

  const cleanRoot = { id: 'wait-root-2', session: { id: 'wait-root-sess-2', header: { id: 'wait-root-sess-2' } }, inbox: { nextStep: [], nextTurn: [] } }
  await tools.get('spawn_agent').execute(
    { task_name: 'child', message: 'work' },
    { agent: cleanRoot, callId: 'spawn-wait', signal: undefined },
  )
  const firstWait = wait.execute({ timeout_ms: 10_000 }, { agent: cleanRoot, callId: 'wait-1', signal: undefined })
  await new Promise((resolve) => setTimeout(resolve, 30))
  activations.get('child-1').resolve({ output: [{ type: 'text', text: 'DONE' }], stopReason: 'completed' })
  const first = JSON.parse(await firstWait)
  assert.equal(first.timed_out, false)
  assert.equal(first.message, 'Wait completed.')

  const controller = new AbortController()
  const started = Date.now()
  const secondWait = wait.execute({ timeout_ms: 10_000 }, { agent: cleanRoot, callId: 'wait-2', signal: controller.signal })
  setTimeout(() => controller.abort(), 40)
  const second = JSON.parse(await secondWait)
  assert.ok(Date.now() - started < 1000, 'second wait must not return immediately for an already-completed child')
  assert.equal(second.timed_out, false)
  assert.equal(second.message, 'Wait interrupted by new input.')
  await dispose()
})


test('exec yields on yield_control and wait can collect, terminate, and isolate cells', async () => {
  const { tools, dispose } = makeExecHarness()
  const execTool = tools.get('exec')
  const waitTool = tools.get('wait')
  const agentA = { id: 'cell-agent-a', session: { id: 'cell-session-a' } }
  const agentB = { id: 'cell-agent-b', session: { id: 'cell-session-b' } }
  const started = Date.now()
  const first = await execTool.execute({
    input: 'text("BEFORE"); yield_control(); await new Promise((resolve) => setTimeout(resolve, 120)); text("AFTER"); await new Promise((resolve) => setTimeout(resolve, 40)); text("DONE")',
  }, { agent: agentA, callId: 'cell-exec-1', signal: undefined })
  assert.ok(Date.now() - started < 500, 'yield_control must return to the model immediately')
  assert.match(first, /Script running with cell ID (\S+)/)
  assert.match(first, /Output:\nBEFORE/)
  const cellId = /Script running with cell ID (\S+)/.exec(first)[1]

  await assert.rejects(
    () => waitTool.execute({ cell_id: cellId, yield_time_ms: 100 }, { agent: agentB, signal: undefined }),
    /unknown exec cell/,
  )

  let collected = ''
  let finalResult
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const result = await waitTool.execute({ cell_id: cellId, yield_time_ms: 500 }, { agent: agentA, signal: undefined })
    const output = /Output:\n([\s\S]*)$/.exec(result)?.[1] ?? ''
    collected += output
    if (result.startsWith('Script completed')) {
      finalResult = result
      break
    }
    assert.match(result, /Script running with cell ID/)
  }
  assert.ok(finalResult, `cell did not complete; collected=${collected}`)
  assert.match(collected, /AFTER/)
  assert.match(collected, /DONE/)
  assert.doesNotMatch(collected, /BEFORE/)
  await assert.rejects(
    () => waitTool.execute({ cell_id: cellId, yield_time_ms: 100 }, { agent: agentA, signal: undefined }),
    /unknown exec cell/,
  )

  const second = await execTool.execute({
    input: '// @exec: {"yield_time_ms": 50}\nawait new Promise((resolve) => setTimeout(resolve, 5000)); text("NEVER")',
  }, { agent: agentA, callId: 'cell-exec-2', signal: undefined })
  const secondId = /Script running with cell ID (\S+)/.exec(second)?.[1]
  assert.ok(secondId)
  const terminated = await waitTool.execute({ cell_id: secondId, terminate: true, yield_time_ms: 500 }, { agent: agentA, signal: undefined })
  assert.match(terminated, /Script terminated/)
  await assert.rejects(
    () => waitTool.execute({ cell_id: secondId, yield_time_ms: 100 }, { agent: agentA, signal: undefined }),
    /unknown exec cell/,
  )
  await dispose()
})


test('Code Mode ALL_TOOLS matches the official clean RLite nested tool catalog', async () => {
  const { ctx, tools, dispose } = makeExecHarness({ config: { imageGeneration: false } })
  for (const name of ['create_goal', 'get_goal', 'update_goal', 'request_user_input']) {
    tools.set(name, { name, description: name, parameters: { type: 'object', properties: {} }, execute: async () => '{}' })
  }
  const result = await tools.get('exec').execute({
    input: 'text(JSON.stringify(ALL_TOOLS.map((tool) => tool.name)))',
  }, { agent: { id: 'nested-catalog', session: { id: 'nested-catalog-session' } }, callId: 'call-nested-catalog', signal: undefined })
  assert.match(result, /Script completed/)
  const names = JSON.parse(/Output:\n(\[.*\])/.exec(result)[1])
  assert.deepEqual(names, [
    'apply_patch',
    'clock__curr_time',
    'exec_command',
    'goals__create_goal',
    'goals__get_goal',
    'goals__update_goal',
    'list_mcp_resource_templates',
    'list_mcp_resources',
    'message_user__request_user_input',
    'read_mcp_resource',
    'view_image',
    'write_stdin',
  ])
  await dispose()
})

test('Code Mode ALL_TOOLS matches official GPT-6.3 descriptions and exec declarations', async () => {
  const { readFileSync } = await import('node:fs')
  const expected = JSON.parse(readFileSync(
    new URL('./fixtures/official-gpt-6.3-all-tools.json', import.meta.url),
    'utf8',
  ))
  const { tools, dispose } = makeExecHarness({ services: { goals: {} }, config: { imageGeneration: false } })
  try {
    const result = await tools.get('exec').execute({
      input: 'text(JSON.stringify(ALL_TOOLS))',
    }, {
      agent: { id: 'alltools-official', session: { id: 'alltools-official-session' } },
      callId: 'call-alltools-official',
      signal: undefined,
    })
    assert.match(result, /Script completed/)
    const parsed = JSON.parse(/Output:\n(\[.*\])/.exec(result)[1])
    assert.deepEqual(parsed, expected)
  } finally {
    await dispose()
  }
})

test('Code Mode ALL_TOOLS structured catalog exposes signatures without inline declarations', async () => {
  const { readFileSync } = await import('node:fs')
  const expected = JSON.parse(readFileSync(
    new URL('./fixtures/official-gpt-6.3-all-tools-structured.json', import.meta.url),
    'utf8',
  ))
  const { tools, dispose } = makeExecHarness({
    services: { goals: {} },
    config: { codeModeAllToolsSchema: true, imageGeneration: false },
  })
  try {
    const result = await tools.get('exec').execute({
      input: 'text(JSON.stringify(ALL_TOOLS))',
    }, {
      agent: { id: 'alltools-structured', session: { id: 'alltools-structured-session' } },
      callId: 'call-alltools-structured',
      signal: undefined,
    })
    assert.match(result, /Script completed/)
    const parsed = JSON.parse(/Output:\n(\[.*\])/.exec(result)[1])
    assert.deepEqual(parsed, expected)
    assert.deepEqual(Object.keys(parsed[0]), ['name', 'description', 'signature'])
    assert.equal(parsed.some((entry) => entry.description.includes('exec tool declaration')), false)
  } finally {
    await dispose()
  }
})

test('Code Mode ALL_TOOLS generates MCP, skills, and unknown tool declarations', async () => {
  const { setMcpServerInstructions, resetMcpServerInstructions } = await import('../src/mcp-state.js')
  setMcpServerInstructions('open-design', 'Design server instructions.')
  const { tools, dispose } = makeExecHarness({ services: { skills: {} }, config: { hostSkillsRead: true } })
  try {
    tools.set('mcp__open-design__get_file', {
      name: 'mcp__open-design__get_file',
      description: 'Read a design file',
      parameters: {
        type: 'object',
        properties: { file_id: { type: 'string', description: 'The file id.' } },
        required: ['file_id'],
        additionalProperties: false,
      },
      execute: async () => 'x',
    })
    tools.set('plugin_tool', {
      name: 'plugin_tool',
      description: 'Plugin fallback.',
      parameters: {
        type: 'object',
        properties: {
          b: { type: 'string', description: 'B field.' },
          a: { type: 'number' },
        },
        required: ['a'],
        additionalProperties: false,
      },
      execute: async () => 'x',
    })
    tools.set('plugin_tool_no_schema', {
      name: 'plugin_tool_no_schema',
      description: 'No schema fallback.',
      execute: async () => 'x',
    })
    const result = await tools.get('exec').execute({
      input: 'text(JSON.stringify(ALL_TOOLS))',
    }, {
      agent: { id: 'alltools-generated', session: { id: 'alltools-generated-session' } },
      callId: 'call-alltools-generated',
      signal: undefined,
    })
    assert.match(result, /Script completed/)
    const entries = new Map(JSON.parse(/Output:\n(\[.*\])/.exec(result)[1]).map((entry) => [entry.name, entry.description]))

    assert.equal(entries.get('mcp__open_design__get_file'),
      'Read a design file\n\nDesign server instructions.\n\n'
      + 'exec tool declaration:\n```ts\ndeclare const tools: { mcp__open_design__get_file(args: {\n'
      + '  // The file id.\n  file_id: string;\n}): Promise<CallToolResult>; };\n```')

    assert.equal(entries.get('skills__list'),
      'List skills, optionally filtered by plugin name or authority. Returns each skill\'s authority, package, and main_resource. Pass the package to skills.read, and pass next_cursor back as cursor to continue.\n\n'
      + 'Tools in the skills namespace.\n\n'
      + 'exec tool declaration:\n```ts\ndeclare const tools: { skills__list(args: { authority?: { kind: "host"; } | { kind: "cloud"; } | { kind: "executor"; }; cursor?: string; plugin?: string; }): Promise<{ next_cursor?: string | null; skills: Array<{ authority: { kind: "host"; } | { kind: "cloud"; } | { id: string; kind: "executor"; }; description: string; main_resource: string; name: string; package: string; }>; warnings: Array<string>; }>; };\n```')
    assert.equal(entries.get('skills__read'),
      'Read a skill\'s instructions by passing its name as `package`. Cloud and executor skills also accept package IDs and aliases. To read a supporting file, also pass its relative path as `resource`.\n\n'
      + 'Tools in the skills namespace.\n\n'
      + 'exec tool declaration:\n```ts\ndeclare const tools: { skills__read(args: { cursor?: string; package: string; resource?: string; source?: { kind: "cloud"; } | { environment_id: string; kind: "executor"; }; }): Promise<{ contents: string; installations?: Array<{ package: string; resource: string; } | { environment_id: string; skill_root: string; }>; installations_truncated?: boolean; next_cursor?: string | null; resource: string; skill_root?: string | null; }>; };\n```')

    assert.equal(entries.get('plugin_tool'),
      'Plugin fallback.\n\n'
      + 'exec tool declaration:\n```ts\ndeclare const tools: { plugin_tool(args: {\n  a: number;\n  // B field.\n  b?: string;\n}): Promise<unknown>; };\n```')
    assert.equal(entries.get('plugin_tool_no_schema'),
      'No schema fallback.\n\n'
      + 'exec tool declaration:\n```ts\ndeclare const tools: { plugin_tool_no_schema(args: unknown): Promise<unknown>; };\n```')
  } finally {
    await dispose()
    resetMcpServerInstructions()
  }
})

test('Code Mode ALL_TOOLS exposes official update_plan metadata when enabled', async () => {
  const { tools, dispose } = makeExecHarness({ config: { enableUpdatePlan: true } })
  try {
    const result = await tools.get('exec').execute({
      input: 'text(JSON.stringify(ALL_TOOLS))',
    }, {
      agent: { id: 'alltools-update-plan', session: { id: 'alltools-update-plan-session' } },
      callId: 'call-alltools-update-plan',
      signal: undefined,
    })
    const entries = new Map(JSON.parse(/Output:\n(\[.*\])/.exec(result)[1]).map((entry) => [entry.name, entry.description]))
    assert.equal(entries.get('update_plan'),
      'Updates the task plan.\n'
      + 'Provide an optional explanation and a list of plan items, each with a step and status.\n'
      + 'At most one step can be in_progress at a time.\n'
      + '\n\nexec tool declaration:\n```ts\ndeclare const tools: { update_plan(args: {\n'
      + '  // Optional explanation for this plan update.\n'
      + '  explanation?: string;\n'
      + '  // The list of steps\n'
      + '  plan: Array<{\n'
      + '  // Step status.\n'
      + '  status: "pending" | "in_progress" | "completed";\n'
      + '  // Task step text.\n'
      + '  step: string;\n'
      + '}>;\n'
      + '}): Promise<unknown>; };\n```')
  } finally {
    await dispose()
  }
})

test('Code Mode ALL_TOOLS applies indirect description prefixes and custom namespace descriptions', async () => {
  const { setMcpServerInstructions, resetMcpServerInstructions } = await import('../src/mcp-state.js')
  setMcpServerInstructions('open-design', 'Design server instructions.')
  const { tools, dispose } = makeExecHarness({
    services: { skills: {} },
    config: {
      hostSkillsRead: true,
      indirectDescriptionPrefixes: {
        namespaces: {
          skills: 'Skill namespace guidance.',
          editor: 'Editor namespace prefix.',
          functions: 'Functions namespace prefix.',
        },
        mcp_servers: { 'open-design': 'Design server prefix.' },
        builtin_tool_namespaces: { clock: 'Clock header only.' },
      },
      functionsNamespaceFunctionPrefixes: { plugin_tool: 'Plugin function guidance.' },
      namespaceDescriptions: { editor: 'Configured editor tools.' },
    },
  })
  try {
    tools.set('mcp__open-design__get_file', {
      name: 'mcp__open-design__get_file',
      description: 'Read a design file',
      parameters: { type: 'object', properties: { file_id: { type: 'string' } }, required: ['file_id'], additionalProperties: false },
      execute: async () => 'x',
    })
    tools.set('editor__apply_patch', {
      name: 'editor__apply_patch',
      description: 'Apply an editor patch.',
      parameters: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'], additionalProperties: false },
      execute: async () => 'x',
    })
    tools.set('plugin_tool', {
      name: 'plugin_tool',
      description: 'Plugin fallback.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => 'x',
    })
    const result = await tools.get('exec').execute({
      input: 'text(JSON.stringify(ALL_TOOLS))',
    }, {
      agent: { id: 'alltools-prefixes', session: { id: 'alltools-prefixes-session' } },
      callId: 'call-alltools-prefixes',
      signal: undefined,
    })
    const entries = new Map(JSON.parse(/Output:\n(\[.*\])/.exec(result)[1]).map((entry) => [entry.name, entry.description]))
    assert.match(entries.get('skills__list'), /^Skill namespace guidance\.\n\nList skills,/)
    assert.match(entries.get('skills__read'), /^Skill namespace guidance\.\n\nRead a skill's instructions/)
    assert.match(entries.get('mcp__open_design__get_file'),
      /^Design server prefix\.\n\nRead a design file\n\nDesign server instructions\.\n\nexec tool declaration:/)
    assert.equal(entries.get('editor__apply_patch'),
      'Editor namespace prefix.\n\nApply an editor patch.\n\nConfigured editor tools.\n\n'
      + 'exec tool declaration:\n```ts\ndeclare const tools: { editor__apply_patch(args: { input: string; }): Promise<unknown>; };\n```')
    assert.equal(entries.get('plugin_tool'),
      'Functions namespace prefix.\n\nPlugin function guidance.\n\nPlugin fallback.\n\n'
      + 'exec tool declaration:\n```ts\ndeclare const tools: { plugin_tool(args: {}): Promise<unknown>; };\n```')
    // builtin_tool_namespaces annotates namespace headers only, not flat ALL_TOOLS entries.
    assert.equal(entries.get('clock__curr_time').startsWith('Clock header only.'), false)
    assert.equal(entries.get('clock__curr_time').startsWith('Functions namespace prefix.'), false)
  } finally {
    await dispose()
    resetMcpServerInstructions()
  }
})

test('Code Mode ALL_TOOLS defaults custom namespaces and rejects conflicting indirect prefixes', async () => {
  const { tools, dispose } = makeExecHarness({
    config: {
      indirectDescriptionPrefixes: {
        namespaces: { demo: 'Demo guidance.' },
        builtin_tool_namespaces: { demo: 'Different guidance.' },
      },
    },
  })
  try {
    tools.set('demo__tool', {
      name: 'demo__tool',
      description: 'Demo tool.',
      parameters: { type: 'object', properties: {} },
      execute: async () => 'x',
    })
    await assert.rejects(
      () => tools.get('exec').execute({
        input: 'text(JSON.stringify(ALL_TOOLS))',
      }, {
        agent: { id: 'alltools-conflict', session: { id: 'alltools-conflict-session' } },
        callId: 'call-alltools-conflict',
        signal: undefined,
      }),
      /Conflicting indirect description prefixes for namespace `demo`: `namespaces\.demo` and `builtin_tool_namespaces\.demo`/,
    )
  } finally {
    await dispose()
  }
})

test('Code Mode ignores unregistered builtin_tool_namespaces selectors', async () => {
  const { tools, dispose } = makeExecHarness({
    config: {
      indirectDescriptionPrefixes: {
        namespaces: { demo: 'Demo guidance.', ghost: 'Ghost namespace guidance.' },
        builtin_tool_namespaces: { ghost: 'Ignored builtin guidance.' },
      },
    },
  })
  try {
    tools.set('demo__tool', {
      name: 'demo__tool',
      description: 'Demo tool.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => 'x',
    })
    const result = await tools.get('exec').execute({
      input: 'text(JSON.stringify(ALL_TOOLS))',
    }, {
      agent: { id: 'alltools-unregistered-builtin', session: { id: 'alltools-unregistered-builtin-session' } },
      callId: 'call-alltools-unregistered-builtin',
      signal: undefined,
    })
    const entries = new Map(JSON.parse(/Output:\n(\[.*\])/.exec(result)[1]).map((entry) => [entry.name, entry.description]))
    assert.match(entries.get('demo__tool'), /^Demo guidance\.\n\nDemo tool\./)
  } finally {
    await dispose()
  }
})

test('Code Mode ALL_TOOLS gives unknown custom namespaces the official default namespace description', async () => {
  const { tools, dispose } = makeExecHarness()
  try {
    tools.set('demo__tool', {
      name: 'demo__tool',
      description: 'Demo tool.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => 'x',
    })
    const result = await tools.get('exec').execute({
      input: 'text(JSON.stringify(ALL_TOOLS))',
    }, {
      agent: { id: 'alltools-custom-ns', session: { id: 'alltools-custom-ns-session' } },
      callId: 'call-alltools-custom-ns',
      signal: undefined,
    })
    const entries = new Map(JSON.parse(/Output:\n(\[.*\])/.exec(result)[1]).map((entry) => [entry.name, entry.description]))
    assert.equal(entries.get('demo__tool'),
      'Demo tool.\n\nTools in the demo namespace.\n\n'
      + 'exec tool declaration:\n```ts\ndeclare const tools: { demo__tool(args: {}): Promise<unknown>; };\n```')
  } finally {
    await dispose()
  }
})

test('Code Mode nested namespace calls map to DSH tool names and MCP resources fall back to empty lists', async () => {
  const { ctx, tools, dispose } = makeExecHarness()
  const called = []
  ctx.tools.execute = async ({ calls }) => {
    called.push(calls[0].name)
    return { results: [{ callId: calls[0].id, result: { isError: false, value: 'GoalResult', content: [{ type: 'text', text: 'GoalResult' }] } }], additionalContexts: [], concluded: false }
  }
  tools.set('create_goal', { name: 'create_goal', description: 'create goal', parameters: { type: 'object', properties: {} }, execute: async () => '{}' })
  tools.set('request_user_input', { name: 'request_user_input', description: 'ask', parameters: { type: 'object', properties: {} }, execute: async () => '{}' })
  const result = await tools.get('exec').execute({
    input: `
const g = await tools.goals__create_goal({ objective: 'X' })
text('G=' + JSON.stringify(g))
text('R=' + await tools.list_mcp_resources({}))
text('T=' + await tools.list_mcp_resource_templates({}))
`,
  }, { agent: { id: 'nested-ns', session: { id: 'nested-ns-session' } }, callId: 'call-nested-ns', signal: undefined })
  assert.match(result, /Script completed/)
  assert.deepEqual(called, ['create_goal'])
  assert.match(result, /G="GoalResult"/)
  assert.match(result, /R=\{"resources":\[\]\}/)
  assert.match(result, /T=\{"resourceTemplates":\[\]\}/)
  await dispose()
})


test('Code Mode output preserves one rendered block per text() call', async () => {
  const { tools, dispose } = makeExecHarness()
  const result = await tools.get('exec').execute({
    input: 'text("A")\ntext("B")\ntext("C")',
  }, { agent: { id: 'blocks-agent', session: { id: 'blocks-sess' } }, callId: 'c-blocks', signal: undefined })
  assert.match(result, /Script completed/)
  const rendered = tools.get('exec').output.render({}, result)
  assert.equal(rendered.length, 4)
  assert.match(rendered[0].text, /^Script completed\nWall time [\d.]+ seconds\nOutput:\n$/)
  assert.deepEqual(rendered.slice(1).map((block) => block.text), ['A', 'B', 'C'])
  await dispose()
})

test('Code Mode notify validates non-empty text and stringifies undefined/null like official', async () => {
  const { tools, dispose } = makeExecHarness()
  const execTool = tools.get('exec')
  const agent = { id: 'notify-semantics-agent', session: { id: 'notify-semantics-session' } }
  const empty = await execTool.execute({ input: 'notify("   "); text("AFTER")' }, { agent, callId: 'c-notify-empty', signal: undefined })
  assert.match(empty, /Script failed/)
  assert.match(empty, /Script error:\nnotify expects non-empty text/)
  assert.doesNotMatch(empty, /AFTER/)
  const omitted = await execTool.execute({ input: 'notify(); notify(null); notify(0); notify(false); notify(NaN); notify(Infinity); notify(1n); text("TAIL")' }, { agent, callId: 'c-notify-values', signal: undefined })
  assert.match(omitted, /Script completed/)
  assert.deepEqual(recallCodeModeNotifications('notify-semantics-session', 'c-notify-values'), ['undefined', 'null', '0', 'false', 'NaN', 'Infinity', '1'])
  await dispose()
})

test('Code Mode replaces a leading digit in nested tool identifiers like official', async () => {
  const { tools, dispose } = makeExecHarness()
  tools.set('123tool', {
    name: '123tool',
    description: 'Digit-prefixed tool',
    execute: async () => 'ok',
  })
  const result = await tools.get('exec').execute({
    input: 'text(typeof tools._23tool); text(typeof tools._123tool); text(ALL_TOOLS.some((tool) => tool.name === "_23tool"))',
  }, {
    agent: { id: 'ident-agent', session: { id: 'ident-session' } },
    callId: 'c-ident',
    signal: undefined,
  })
  assert.match(result, /Script completed/)
  assert.match(result, /Output:\nfunction\0undefined\0true/)
  await dispose()
})

test('Code Mode ALL_TOOLS entries and tools globals are mutable like official', async () => {
  const { tools, dispose } = makeExecHarness()
  const result = await tools.get('exec').execute({
    input: [
      'const entry = ALL_TOOLS[0]',
      'entry.name = "changed"',
      'ALL_TOOLS.push({ name: "extra", description: "x" })',
      'text(entry.name)',
      'text(String(ALL_TOOLS.length))',
      'tools.apply_patch = null',
      'text(String(typeof tools.apply_patch))',
      'const originalText = text',
      'originalText(String(Object.getPrototypeOf(tools) === Object.prototype))',
      'text = null',
      'originalText(String(text))',
    ].join('; '),
  }, {
    agent: { id: 'mutable-agent', session: { id: 'mutable-session' } },
    callId: 'c-mutable',
    signal: undefined,
  })
  assert.match(result, /Script completed/)
  assert.match(result, /Output:\nchanged\0\d+\0object\0true\0null/)
  await dispose()
})

test('Code Mode content helper emits MCP text, media, resource, and iterable blocks', async () => {
  const { tools, dispose } = makeExecHarness()
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const result = await tools.get('exec').execute({
    input: [
      'content({ type: "text", text: "T1" })',
      'content([{ type: "text", text: "T2" }, { type: "text", text: "T3" }])',
      `content({ type: "image", data: "${png}", mimeType: "image/png" })`,
      'content({ type: "resource_link", uri: "file:///x", name: "x" })',
      'text("END")',
    ].join('; '),
  }, {
    agent: { id: 'content-agent', session: { id: 'content-session' } },
    callId: 'c-content',
    signal: undefined,
  })
  assert.match(result, /Script completed/)
  const rendered = tools.get('exec').output.render({}, result)
  assert.deepEqual(rendered.slice(1), [
    { type: 'text', text: 'T1' },
    { type: 'text', text: 'T2' },
    { type: 'text', text: 'T3' },
    { type: 'image', dataUrl: `data:image/png;base64,${png}` },
    { type: 'text', text: '{"type":"resource_link","uri":"file:///x","name":"x"}' },
    { type: 'text', text: 'END' },
  ])
  const invalid = await tools.get('exec').execute({
    input: 'content("bad"); text("AFTER")',
  }, {
    agent: { id: 'content-agent', session: { id: 'content-session' } },
    callId: 'c-content-bad',
    signal: undefined,
  })
  assert.match(invalid, /Script failed/)
  assert.match(invalid, /Script error:\ncontent expects one MCP ContentBlock/)
  await dispose()
})

test('Code Mode content helper matches official encrypted, iterator, and short-audio behavior', async () => {
  const { tools, dispose } = makeExecHarness()
  const run = (input, callId) => tools.get('exec').execute({ input }, {
    agent: { id: 'content-extra', session: { id: 'content-extra-session' } },
    callId,
    signal: undefined,
  })
  const makeWav = (samples) => {
    const data = Buffer.alloc(samples * 2)
    const header = Buffer.alloc(44)
    header.write('RIFF', 0)
    header.writeUInt32LE(36 + data.length, 4)
    header.write('WAVE', 8)
    header.write('fmt ', 12)
    header.writeUInt32LE(16, 16)
    header.writeUInt16LE(1, 20)
    header.writeUInt16LE(1, 22)
    header.writeUInt32LE(8000, 24)
    header.writeUInt32LE(16000, 28)
    header.writeUInt16LE(2, 32)
    header.writeUInt16LE(16, 34)
    header.write('data', 36)
    header.writeUInt32LE(data.length, 40)
    return `data:audio/wav;base64,${Buffer.concat([header, data]).toString('base64')}`
  }
  const shortWav = makeWav(80)
  const longWav = makeWav(240)
  const result = await run([
    `audio(${JSON.stringify(shortWav)})`,
    `content({ type: "audio", data: ${JSON.stringify(shortWav.split(',')[1])}, mimeType: "audio/wav" })`,
    `audio(${JSON.stringify(longWav)})`,
    'let calls = 0; const it = { get [Symbol.iterator]() { calls += 1; return function* () { yield { type: "text", text: "I1" }; yield { type: "text", text: "I2" }; }; } }; content(it); text("CALLS=" + calls)',
  ].join('\n'), 'c-content-extra')
  assert.match(result, /Script completed/)
  const rendered = tools.get('exec').output.render({}, result)
  assert.deepEqual(rendered.slice(1), [
    { type: 'text', text: 'Audio output omitted because the clip is shorter than 25 ms; use a longer clip.' },
    { type: 'text', text: 'Audio output omitted because the clip is shorter than 25 ms; use a longer clip.' },
    { type: 'audio', audioUrl: longWav },
    { type: 'text', text: 'I1' },
    { type: 'text', text: 'I2' },
    { type: 'text', text: 'CALLS=1' },
  ])
  const encrypted = await run('content({ type: "text", text: "SECRET", _meta: { "codex/encryptedContent": true } })', 'c-content-enc')
  assert.match(encrypted, /Script failed/)
  assert.match(encrypted, /Script error:\ncontent cannot emit encrypted MCP text/)
  const badResource = await run('content({ type: "resource", resource: { uri: "file:///x" } })', 'c-content-res')
  assert.match(badResource, /Script failed/)
  assert.match(badResource, /Script error:\ncontent expects one MCP ContentBlock/)
  const badMime = await run('content({ type: "image", data: "AAAA", mimeType: 123 })', 'c-content-mime')
  assert.match(badMime, /Script failed/)
  assert.match(badMime, /Script error:\ncontent expects one MCP ContentBlock/)
  const fnBlock = await run('content(() => {})', 'c-content-fn')
  assert.match(fnBlock, /Script failed/)
  assert.match(fnBlock, /Script error:\nfailed to serialize JavaScript value: expected value at line 1 column 1/)
  await dispose()
})

test('Code Mode text helper reports JSON serialization failures like official', async () => {
  const { tools, dispose } = makeExecHarness()
  const result = await tools.get('exec').execute({
    input: 'const value = {}; value.self = value; text(value); text("AFTER")',
  }, {
    agent: { id: 'text-error', session: { id: 'text-error-session' } },
    callId: 'c-text-error',
    signal: undefined,
  })
  assert.match(result, /Script failed/)
  assert.match(result, /Converting circular structure to JSON/)
  assert.doesNotMatch(result, /AFTER/)
  await dispose()
})

test('Code Mode store helper matches official JSON serialization errors', async () => {
  const { tools, dispose } = makeExecHarness()
  const run = (input, callId) => tools.get('exec').execute({ input }, {
    agent: { id: 'store-error', session: { id: 'store-error-session' } },
    callId,
    signal: undefined,
  })
  const fn = await run('store("k", () => {}); text("AFTER")', 'c-store-fn')
  assert.match(fn, /Script failed/)
  assert.match(fn, /Script error:\nfailed to serialize JavaScript value: expected value at line 1 column 1/)
  const reserved = await run('store("k", { "$serde_json::private::RawValue": "x" }); text("AFTER")', 'c-store-reserved')
  assert.match(reserved, /Script failed/)
  assert.match(reserved, /Script error:\nfailed to serialize JavaScript value: reserved JSON object key/)
  await dispose()
})

test('Code Mode exit finishes successfully and suppresses later output like official', async () => {
  const { tools, dispose } = makeExecHarness()
  const result = await tools.get('exec').execute({
    input: 'text("BEFORE"); try { exit() } catch { text("CAUGHT") } finally { text("FINALLY") } text("AFTER")',
  }, {
    agent: { id: 'exit-agent', session: { id: 'exit-session' } },
    callId: 'c-exit',
    signal: undefined,
  })
  assert.match(result, /Script completed/)
  assert.match(result, /Output:\nBEFORE$/)
  assert.doesNotMatch(result, /CAUGHT|FINALLY|AFTER/)
  await dispose()
})

test('Code Mode exposes official as_settled and stream_settled helpers', async () => {
  const { tools, dispose } = makeExecHarness()
  const result = await tools.get('exec').execute({
    input: [
      'for await (const result of as_settled([Promise.resolve("ready")])) text(result)',
      'await stream_settled(new Map([["failed", Promise.reject("unavailable")], ["completed", "done"]]), text)',
    ].join('; '),
  }, {
    agent: { id: 'settled-agent', session: { id: 'settled-session' } },
    callId: 'c-settled',
    signal: undefined,
  })
  assert.match(result, /Script completed/)
  assert.match(result, /"index":0,"status":"fulfilled","value":"ready"/)
  assert.match(result, /"index":"failed","status":"rejected","reason":"unavailable"/)
  assert.match(result, /"index":"completed","status":"fulfilled","value":"done"/)
  const invalid = await tools.get('exec').execute({
    input: 'await stream_settled([1], 2); text("AFTER")',
  }, {
    agent: { id: 'settled-agent', session: { id: 'settled-session' } },
    callId: 'c-settled-bad',
    signal: undefined,
  })
  assert.match(invalid, /Script failed/)
  assert.match(invalid, /stream_settled requires a callback/)
  await dispose()
})

test('Code Mode timer errors match official raw and callback failure semantics', async () => {
  const { tools, dispose } = makeExecHarness()
  const invalid = await tools.get('exec').execute({
    input: 'setTimeout(123); text("AFTER")',
  }, {
    agent: { id: 'timer-agent', session: { id: 'timer-session' } },
    callId: 'c-timer-invalid',
    signal: undefined,
  })
  assert.match(invalid, /Script failed/)
  assert.match(invalid, /Script error:\nsetTimeout expects a function callback/)
  const callbackError = await tools.get('exec').execute({
    input: 'setTimeout(() => { throw new Error("TIMER-BOOM") }, 10); await new Promise(() => {})',
  }, {
    agent: { id: 'timer-agent', session: { id: 'timer-session' } },
    callId: 'c-timer-throw',
    signal: undefined,
  })
  assert.match(callbackError, /Script failed/)
  assert.match(callbackError, /Script error:\nError: TIMER-BOOM/)
  assert.match(callbackError, /at exec_main\.mjs:1:/)
  const clearError = await tools.get('exec').execute({
    input: 'clearTimeout({ toString() { throw new Error("bad-id") } }); text("AFTER")',
  }, {
    agent: { id: 'timer-agent', session: { id: 'timer-session' } },
    callId: 'c-timer-clear',
    signal: undefined,
  })
  assert.match(clearError, /Script failed/)
  assert.match(clearError, /Script error:\nclearTimeout expects a numeric timeout id/)
  await dispose()
})

test('Code Mode media helpers match official validation errors', async () => {
  const { tools, dispose } = makeExecHarness()
  const run = (input, callId) => tools.get('exec').execute({ input }, {
    agent: { id: 'media-error-agent', session: { id: 'media-error-session' } },
    callId,
    signal: undefined,
  })
  const remoteImage = await run('image("https://example.com/a.png"); text("AFTER")', 'c-media-remote')
  assert.match(remoteImage, /Script failed/)
  assert.match(remoteImage, /Script error:\nTool call failed: remote image URLs are not supported in tool outputs\. Pass a base64 data URI instead/)
  const invalidAudio = await run('audio("https://example.com/a.wav"); text("AFTER")', 'c-media-audio')
  assert.match(invalidAudio, /Script error:\nTool call failed: invalid audio output\. Pass a base64 data URI instead/)
  const badDetail = await run('image("data:image/png;base64,AAAA", "bogus")', 'c-media-detail')
  assert.match(badDetail, /Script error:\nimage detail must be one of: auto, low, high, original/)
  const nonStringDetail = await run('image("data:image/png;base64,AAAA", 123)', 'c-media-detail-type')
  assert.match(nonStringDetail, /Script error:\nimage detail must be a string when provided/)
  const generatedPrimitive = await run('generatedImage("data:image/png;base64,AAAA")', 'c-media-gen')
  assert.match(generatedPrimitive, /Script error:\ngeneratedImage expects an image generation result object/)
  const generatedHint = await run('generatedImage({ image_url: "data:image/png;base64,AAAA", output_hint: 123 })', 'c-media-hint')
  assert.match(generatedHint, /Script error:\ngeneratedImage output_hint must be a string when provided/)
  const missingImage = await run('image({ type: "text", text: "x" })', 'c-media-mcp')
  assert.match(missingImage, /Script error:\nimage only accepts MCP image blocks, got "text"/)
  await dispose()
})

test('Code Mode generatedImage renders high-detail media with the output hint', async () => {
  const { tools, dispose } = makeExecHarness()
  try {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const result = await tools.get('exec').execute({
      input: `generatedImage({ image_url: "data:image/png;base64,${png}", output_hint: "SAVED-HINT" })`,
    }, { agent: { id: 'media-gen-agent', session: { id: 'media-gen-session' } }, callId: 'c-media-gen-ok', signal: undefined })
    assert.match(result, /Script completed/)
    const rendered = tools.get('exec').output.render({}, result)
    assert.equal(rendered[0].type, 'text')
    assert.deepEqual(rendered.slice(1), [
      { type: 'image', dataUrl: `data:image/png;base64,${png}`, detail: 'high' },
      { type: 'text', text: 'SAVED-HINT' },
    ])
  } finally {
    await dispose()
  }
})

test('Code Mode image() and audio() render typed media blocks in output order', async () => {
  const { tools, dispose } = makeExecHarness()
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const wav = 'UklGRkQDAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YSADAACAhoyRk5ORjYeAenRwbW1vc3l/hYuQk5OSjoiBfHVwbW1ucnd+hIqPk5OSj4mDfXZxbmxucXZ9g4mPkpOTj4qEfndybm1tcHV8gYiOkpOTkIuFf3lzb21tcHR6gIeNkZOTkYyGgHp0b21tb3N5gIaMkJOTkY2HgXt1cG1tbnJ4f4SLkJOTko6Jgnx2cW1tbnF3fYOKj5KUko+Kg313cW5tbXF2fIKJjpKTk5CLhH94cm5tbXB1e4GHjZGTk5CMhoB5c29tbW90eoCGjJGTk5GNh4B6dHBtbW9zeX+Fi5CTk5KOiIF8dXBtbW5yd36Eio+Tk5KPiYN9dnFubG5xdn2DiY+Sk5OPioR+d3JubW1wdXyBiI6Sk5OQi4V/eXNvbW1wdHqAh42Rk5ORjIaAenRvbW1vc3mAhoyQk5ORjYeBe3VwbW1ucnh/hIuQk5OSjomCfHZxbW1ucXd9g4qPkpSSj4qDfXdxbm1tcXZ8gomOkpOTkIuEf3hybm1tcHV7gYeNkZOTkIyGgHlzb21tb3R6gIaMkZOTkY2HgHp0cG1tb3N5f4WLkJOTko6IgXx1cG1tbnJ3foSKj5OTko+Jg312cW5sbnF2fYOJj5KTk4+KhH53cm5tbXB1fIGIjpKTk5CLhX95c29tbXB0eoCHjZGTk5GMhoB6dG9tbW9zeYCGjJCTk5GNh4F7dXBtbW5yeH+Ei5CTk5KOiYJ8dnFtbW5xd32Dio+SlJKPioN9d3FubW1xdnyCiY6Sk5OQi4R/eHJubW1wdXuBh42Rk5OQjIaAeXNvbW1vdHqAhoyRk5ORjYeAenRwbW1vc3l/hYuQk5OSjoiBfHVwbW1ucnd+hIqPk5OSj4mDfXZxbmxucXZ9g4mPkpOTj4qEfndybm1tcHV8gYiOkpOTkIuFf3lzb21tcHR6gIeNkZOTkYyGgHp0b21tb3N5gIaMkJOTkY2HgXt1cG1tbnJ4f4SLkJOTko6Jgnx2cW1tbnF3fYOKj5KUko+Kg313cW5tbXF2fIKJjpKTk5CLhH94cm5tbXB1e4GHjZGTk5CMhoB5c29tbW90eg=='
  const result = await tools.get('exec').execute({
    input: `text("BEFORE")\nimage({ type: "image", data: ${JSON.stringify(png)}, mimeType: "image/png" })\naudio({ type: "audio", data: ${JSON.stringify(wav)}, mimeType: "audio/wav" })\ntext("AFTER")`,
  }, { agent: { id: 'media-agent', session: { id: 'media-sess' } }, callId: 'c-media', signal: undefined })
  assert.match(result, /Script completed/)
  const rendered = tools.get('exec').output.render({}, result)
  assert.equal(rendered.length, 5)
  assert.match(rendered[0].text, /^Script completed\nWall time [\d.]+ seconds\nOutput:\n$/)
  assert.deepEqual(rendered.slice(1), [
    { type: 'text', text: 'BEFORE' },
    { type: 'image', dataUrl: `data:image/png;base64,${png}` },
    { type: 'audio', audioUrl: `data:audio/wav;base64,${wav}` },
    { type: 'text', text: 'AFTER' },
  ])
})

test('Code Mode cells are keyed by session so equal cell ids do not collide', async () => {
  const { tools, dispose } = makeExecHarness()
  const execTool = tools.get('exec')
  const waitTool = tools.get('wait')
  const agentA = { id: 'cell-key-a', session: { id: 'cell-key-sess-a' } }
  const agentB = { id: 'cell-key-b', session: { id: 'cell-key-sess-b' } }
  try {
    const firstA = await execTool.execute({
      input: 'text("A"); yield_control(); await new Promise((resolve) => setTimeout(resolve, 150)); text("A-DONE")',
    }, { agent: agentA, callId: 'cell-key-exec-a', signal: undefined })
    const firstB = await execTool.execute({
      input: 'text("B"); yield_control(); await new Promise((resolve) => setTimeout(resolve, 350)); text("B-DONE")',
    }, { agent: agentB, callId: 'cell-key-exec-b', signal: undefined })
    assert.match(firstA, /Script running with cell ID 1/)
    assert.match(firstB, /Script running with cell ID 1/)
    assert.match(firstA, /Output:\nA/)
    assert.match(firstB, /Output:\nB/)

    let completedA = ''
    for (let attempt = 0; attempt < 10; attempt += 1) {
      completedA = await waitTool.execute({ cell_id: '1', yield_time_ms: 300 }, {
        agent: agentA,
        callId: `cell-key-wait-a-${attempt}`,
        signal: undefined,
      })
      if (completedA.startsWith('Script completed')) break
    }
    assert.match(completedA, /Script completed/)
    assert.match(completedA, /A-DONE/)
    assert.doesNotMatch(completedA, /B-DONE/)

    let completedB = ''
    for (let attempt = 0; attempt < 10; attempt += 1) {
      completedB = await waitTool.execute({ cell_id: '1', yield_time_ms: 300 }, {
        agent: agentB,
        callId: `cell-key-wait-b-${attempt}`,
        signal: undefined,
      })
      if (completedB.startsWith('Script completed')) break
    }
    assert.match(completedB, /Script completed/)
    assert.match(completedB, /B-DONE/)
    assert.doesNotMatch(completedB, /A-DONE/)

    const secondA = await execTool.execute({
      input: '// @exec: {"yield_time_ms": 100}\ntext("A2"); yield_control(); await new Promise((resolve) => setTimeout(resolve, 60000))',
    }, { agent: agentA, callId: 'cell-key-exec-a2', signal: undefined })
    const secondB = await execTool.execute({
      input: '// @exec: {"yield_time_ms": 100}\ntext("B2"); yield_control(); await new Promise((resolve) => setTimeout(resolve, 60000))',
    }, { agent: agentB, callId: 'cell-key-exec-b2', signal: undefined })
    assert.match(secondA, /Script running with cell ID 2/)
    assert.match(secondB, /Script running with cell ID 2/)

    const terminatedA = await waitTool.execute({ cell_id: '2', terminate: true }, {
      agent: agentA,
      callId: 'cell-key-terminate-a',
      signal: undefined,
    })
    assert.match(terminatedA, /Script terminated/)

    const waitB = await waitTool.execute({ cell_id: '2', yield_time_ms: 100 }, {
      agent: agentB,
      callId: 'cell-key-wait-b',
      signal: undefined,
    })
    assert.match(waitB, /Script running with cell ID 2/)
    const terminatedB = await waitTool.execute({ cell_id: '2', terminate: true }, {
      agent: agentB,
      callId: 'cell-key-terminate-b',
      signal: undefined,
    })
    assert.match(terminatedB, /Script terminated/)
  } finally {
    await dispose()
  }
})

test('dispose and agent disposal terminate in-flight Code Mode cells before they yield', async () => {
  const { readFileSync } = await import('node:fs')
  const children = () => {
    try {
      const raw = readFileSync(`/proc/${process.pid}/task/${process.pid}/children`, 'utf8').trim()
      return raw ? raw.split(/\s+/).map(Number) : []
    } catch {
      return []
    }
  }
  const waitForChildren = async (predicate, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const pids = children()
      if (predicate(pids)) return pids
      if (Date.now() >= deadline) return pids
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }
  const script = '// @exec: {"yield_time_ms": 1500}\nawait new Promise((resolve) => setTimeout(resolve, 60000)); text("DONE")'

  const first = makeExecHarness()
  const firstAgent = { id: 'inflight-dispose-a', session: { id: 'inflight-dispose-sess-a' } }
  try {
    const started = first.tools.get('exec').execute({ input: script }, {
      agent: firstAgent,
      callId: 'inflight-dispose',
      signal: undefined,
    })
    const spawned = await waitForChildren((pids) => pids.length > 0)
    assert.ok(spawned.length > 0, 'expected an in-flight Code Mode child process')
    await first.dispose()
    await assert.rejects(
      () => started,
      (error) => error?.name === 'AbortError' && /disposed before yielding/.test(error.message),
    )
    const remaining = await waitForChildren((pids) => pids.length === 0)
    assert.deepEqual(remaining, [])
    await assert.rejects(
      () => first.tools.get('wait').execute({ cell_id: '1' }, { agent: firstAgent, callId: 'w', signal: undefined }),
      /unknown exec cell/,
    )
  } finally {
    await first.dispose().catch(() => {})
    for (const pid of children()) {
      try { process.kill(pid, 'SIGKILL') } catch { /* ignore */ }
    }
  }

  const second = makeExecHarness()
  const secondAgent = { id: 'inflight-agent-dispose-a', session: { id: 'inflight-agent-dispose-sess-a' } }
  try {
    const started = second.tools.get('exec').execute({ input: script }, {
      agent: secondAgent,
      callId: 'inflight-agent-dispose',
      signal: undefined,
    })
    const spawned = await waitForChildren((pids) => pids.length > 0)
    assert.ok(spawned.length > 0, 'expected an in-flight Code Mode child process')
    second.emit('agent/disposed', { agent: secondAgent })
    await assert.rejects(
      () => started,
      (error) => error?.name === 'AbortError' && /disposed before yielding/.test(error.message),
    )
    const remaining = await waitForChildren((pids) => pids.length === 0)
    assert.deepEqual(remaining, [])
  } finally {
    await second.dispose().catch(() => {})
    for (const pid of children()) {
      try { process.kill(pid, 'SIGKILL') } catch { /* ignore */ }
    }
  }
})

test('wait responds to calling signal abort with AbortError and keeps the cell alive', async () => {
  const { tools, dispose } = makeExecHarness()
  const agent = { id: 'wait-abort-agent', session: { id: 'wait-abort-sess' } }
  try {
    const yielded = await tools.get('exec').execute({
      input: '// @exec: {"yield_time_ms": 50}\nawait new Promise((resolve) => setTimeout(resolve, 60000)); text("DONE")',
    }, { agent, callId: 'wait-abort-exec', signal: undefined })
    const cellId = /Script running with cell ID (\S+)/.exec(yielded)?.[1]
    assert.ok(cellId)
    const controller = new AbortController()
    const started = Date.now()
    const waiting = tools.get('wait').execute({ cell_id: cellId, yield_time_ms: 2000 }, {
      agent,
      callId: 'wait-abort-call',
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(new Error('abort-wait-test')), 50)
    await assert.rejects(
      () => waiting,
      (error) => {
        assert.equal(error?.name, 'AbortError')
        assert.match(error.message, /abort-wait-test/)
        return true
      },
    )
    assert.ok(Date.now() - started < 1000, 'wait must wake as soon as the signal aborts')
    const terminated = await tools.get('wait').execute({ cell_id: cellId, terminate: true }, {
      agent,
      callId: 'wait-abort-terminate',
      signal: undefined,
    })
    assert.match(terminated, /Script terminated/)
  } finally {
    await dispose()
  }
})

test('Code Mode watchdog cleans up an orphaned synchronous loop when its parent dies', async () => {
  const { spawn } = await import('node:child_process')
  const { readFileSync } = await import('node:fs')
  const toolsUrl = new URL('../src/tools.js', import.meta.url).href
  const driverSource = `
import { readFileSync } from 'node:fs'
const { registerTools } = await import(${JSON.stringify(toolsUrl)})
const tools = new Map()
const ctx = {
  tools: { register(definition) { tools.set(definition.name, definition); return () => {} }, getAll() { return [...tools.values()] } },
  get(name) { if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'danger-full-access' }) }; return undefined },
  workingDirectory: { async ensure() { return process.cwd() } },
}
registerTools(ctx, { enableExecTool: true })
const out = await tools.get('exec').execute(
  { input: '// @exec: {"yield_time_ms": 100}\\nwhile (true) {}' },
  { agent: { id: 'orphan-agent', session: { id: 'orphan-session' } }, callId: 'orphan-call', signal: undefined },
)
const children = readFileSync(\`/proc/\${process.pid}/task/\${process.pid}/children\`, 'utf8').trim().split(/\\s+/).filter(Boolean)
console.log(JSON.stringify({ firstLine: out.split('\\n')[0], children }))
setInterval(() => {}, 1000)
`
  const driver = spawn(process.execPath, ['--input-type=module', '-e', driverSource], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
  })
  let stdout = ''
  let stderr = ''
  driver.stdout.setEncoding('utf8')
  driver.stderr.setEncoding('utf8')
  driver.stdout.on('data', (chunk) => { stdout += chunk })
  driver.stderr.on('data', (chunk) => { stderr += chunk })
  let childPid
  try {
    const deadline = Date.now() + 15000
    let parsed
    while (Date.now() < deadline) {
      const line = stdout.split('\n').find((entry) => entry.startsWith('{'))
      if (line !== undefined) {
        try { parsed = JSON.parse(line); break } catch { /* wait for full line */ }
      }
      if (driver.exitCode !== null) break
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.ok(parsed, `orphan driver produced no report: ${stdout}\n${stderr}`)
    assert.match(parsed.firstLine, /Script running with cell ID/)
    assert.equal(parsed.children.length, 1, `expected only the cell child as a direct child, got ${JSON.stringify(parsed.children)}`)
    childPid = Number(parsed.children[0])
    assert.ok(Number.isInteger(childPid) && childPid > 0)
    driver.kill('SIGKILL')
    await new Promise((resolve) => driver.once('close', resolve))
    let alive = true
    const killDeadline = Date.now() + 4000
    while (Date.now() < killDeadline) {
      try {
        process.kill(childPid, 0)
        alive = true
      } catch (error) {
        if (error?.code === 'ESRCH') {
          alive = false
          break
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.equal(alive, false, 'code-mode child survived its parent being SIGKILLed')
  } finally {
    try { driver.kill('SIGKILL') } catch { /* ignore */ }
    if (childPid !== undefined) {
      try { process.kill(childPid, 'SIGKILL') } catch { /* ignore */ }
    }
  }
})

test('view_image consumes a PreToolUse updatedInput rewrite before reading the file', async () => {
  const { recordHookInputRewrite } = await import('../src/hooks.js')
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'codex-view-rewrite-'))
  const tools = new Map()
  const saved = []
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) {
      if (name === 'attachments') return { async saveImage(input) { saved.push(input); return { attachmentId: 'sha256:v', mediaType: input.mediaType } } }
      if (name === 'workingDirectory') return { async ensure() { return dir } }
      return undefined
    },
    workingDirectory: { async ensure() { return dir } },
    effect() {},
  }
  registerTools(ctx, {})
  const view = tools.get('view_image')
  try {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
    await writeFile(join(dir, 'image.png'), png)
    recordHookInputRewrite('call-view-rewrite', { path: 'image.png' }, 'agent-view')
    const result = await view.execute(
      { path: 'missing.png' },
      { callId: 'call-view-rewrite', agent: { id: 'agent-view', session: { id: 'agent-view' } }, signal: undefined },
    )
    assert.equal(result.attachmentId, 'sha256:v')
    assert.equal(saved.length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('spawn_agent validates environment_ids and propagates empty grants to the child', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const codexHome = await mkdtemp(join(tmpdir(), 'codex-env-ids-'))
  try {
    await writeFile(join(codexHome, 'config.toml'), '[features.multi_agent_v2]\nexpose_spawn_agent_environment_ids = true\n')
    const tools = new Map()
    let activations = 0
    const ctx = {
      tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
      get(name) {
        if (name === 'subagents') {
          return {
            async startActivation() {
              activations += 1
              return { childId: `env-child-${activations}`, name: `env-agent-${activations}`, result: new Promise(() => {}), async dispose() {} }
            },
          }
        }
        return undefined
      },
      effect() {},
    }
    registerTools(ctx, { codexHome })
    const spawn = tools.get('spawn_agent')
    const agent = { id: 'env-parent', session: { id: 'env-parent-session' } }
    await assert.rejects(
      () => spawn.execute({
        task_name: 'worker',
        fork_turns: 'none',
        environment_ids: ['missing-environment'],
        message: 'do it',
      }, { agent, signal: undefined }),
      /unknown turn environment id `missing-environment`/,
    )
    assert.equal(activations, 0)
    const result = await spawn.execute({
      task_name: 'worker',
      fork_turns: 'none',
      environment_ids: [],
      message: 'do it',
    }, { agent, signal: undefined })
    assert.deepEqual(JSON.parse(result).task_name, '/root/worker')
    const { lookupSubagentPath } = await import('../src/subagent-paths.js')
    const { spawnedAgentSettings } = await import('../src/multi-agent-runtime.js')
    assert.deepEqual(lookupSubagentPath('env-child-1')?.environmentIds, [])
    assert.deepEqual(spawnedAgentSettings('env-child-1')?.environmentIds, [])
  } finally {
    await rm(codexHome, { recursive: true, force: true })
  }
})

test('tool metadata marks only official parallel-safe tools as concurrency-safe', () => {
  const h = makeMultiAgentHarness({
    config: { enableExecTool: true, tokenBudget: { enabled: true } },
    services: {
      goals: { get() { return undefined } },
      web: { search: async () => ({ sources: [] }) },
    },
  })
  try {
    const flags = new Map([...h.tools].map(([name, tool]) => [
      name,
      typeof tool.isConcurrencySafe === 'function' ? tool.isConcurrencySafe() : tool.isConcurrencySafe,
    ]))
    for (const expected of [
      'exec_command',
      'write_stdin',
      'view_image',
      'list_agent_models',
      'list_agents',
      'tool_search',
      'get_context_remaining',
      'get_goal',
      'web_search',
    ]) {
      assert.equal(flags.get(expected), true, `${expected} should be concurrency-safe`)
    }
    for (const name of [
      'exec',
      'wait',
      'sleep',
      'spawn_agent',
      'send_input',
      'wait_agent',
      'followup_task',
      'send_message',
      'interrupt_agent',
      'create_goal',
      'update_goal',
    ]) {
      assert.notEqual(flags.get(name), true, `${name} must not claim concurrency safety`)
    }
  } finally {
    h.dispose()
  }
})

test('multi-agent tools disappear when agents are disabled unless multi_agent_v2 is enabled', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const home = await mkdtemp(join(tmpdir(), 'codex-ma-disable-'))
  try {
    const disabledCases = [
      `[agents]\nenabled = false\n`,
      `[features]\nmulti_agent = false\n`,
    ]
    for (const toml of disabledCases) {
      await writeFile(join(home, 'config.toml'), toml)
      const h = makeMultiAgentHarness({ config: { codexHome: home, enableExecTool: true } })
      for (const name of ['list_agent_models', 'spawn_agent', 'send_input', 'wait_agent', 'close_agent', 'resume_agent', 'list_agents']) {
        assert.equal(h.tools.has(name), false, `${name} must not register when disabled (${toml.trim()})`)
      }
      await h.dispose()
    }

    await writeFile(join(home, 'config.toml'), `[agents]
enabled = false
[features.multi_agent_v2]
enabled = true
`)
    const h = makeMultiAgentHarness({ config: { codexHome: home, enableExecTool: true } })
    try {
      assert.equal(h.tools.has('spawn_agent'), true)
      const spawned = JSON.parse(await h.tools.get('spawn_agent').execute(
        { task_name: 'worker', message: 'do it', fork_turns: 'none' },
        { agent: { id: 'root', session: { id: 'root-session', header: { id: 'root-session', config: { model: 'gpt-5.5' } } } }, signal: undefined },
      ))
      assert.equal(spawned.task_name, '/root/worker')
    } finally {
      await h.dispose()
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('spawn_agent resolves role > explicit > default > parent model and effort and validates them', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const home = await mkdtemp(join(tmpdir(), 'codex-spawn-defaults-'))
  try {
    await writeFile(join(home, 'config.toml'), `[agents]
default_subagent_model = "gpt-5.5"
default_subagent_reasoning_effort = "high"

[agents.researcher]
description = "Research-focused role."
config_file = "./researcher.toml"
`)
    await writeFile(join(home, 'researcher.toml'), 'model = "gpt-6.2-sol"\nmodel_reasoning_effort = "xhigh"\n')
    const h = makeMultiAgentHarness({ config: { codexHome: home, enableExecTool: true } })
    const parent = { id: 'root', session: { id: 'root-session', header: { id: 'root-session', config: { model: 'gpt-5.5' } } } }
    const lastSpec = () => h.managerCalls.filter(([name]) => name === 'startActivation').at(-1)[1]
    try {
      h.headers.set('root-session', { id: 'root-session' })
      await h.tools.get('spawn_agent').execute({ message: 'defaults' }, { agent: parent, signal: undefined })
      assert.deepEqual(lastSpec().agentOptions, { model: 'gpt-5.5', reasoningEffort: 'high' })

      await h.tools.get('spawn_agent').execute(
        { message: 'explicit', model: 'gpt-5.6-luna', reasoning_effort: 'low' },
        { agent: parent, signal: undefined },
      )
      assert.deepEqual(lastSpec().agentOptions, { model: 'gpt-5.6-luna', reasoningEffort: 'low' })

      await h.tools.get('spawn_agent').execute(
        { message: 'role', model: 'gpt-5.5', reasoning_effort: 'high', agent_type: 'researcher', fork_context: false },
        { agent: parent, signal: undefined },
      )
      assert.deepEqual(lastSpec().agentOptions, { model: 'gpt-6.2-sol', reasoningEffort: 'xhigh' })

      await assert.rejects(
        () => h.tools.get('spawn_agent').execute(
          { message: 'unknown', model: 'no-such-model' },
          { agent: parent, signal: undefined },
        ),
        /Unknown model `no-such-model` for spawn_agent\. Available models: gpt-6\.3-astra/,
      )
      await assert.rejects(
        () => h.tools.get('spawn_agent').execute(
          { message: 'bad effort', model: 'gpt-5.5', reasoning_effort: 'persistent' },
          { agent: parent, signal: undefined },
        ),
        {
          message: 'Reasoning effort `persistent` is not supported for model `gpt-5.5`. Supported reasoning efforts: low, medium, high, xhigh',
        },
      )

      const v2Parent = {
        id: 'v2-root',
        session: { id: 'v2-root-session', header: { id: 'v2-root-session', config: { model: 'gpt-6.3-astra' } } },
      }
      await h.tools.get('spawn_agent').execute(
        { task_name: 'worker', message: 'v2', fork_turns: 'none' },
        { agent: v2Parent, signal: undefined },
      )
      assert.deepEqual(lastSpec().agentOptions, { model: 'gpt-5.5', reasoningEffort: 'high' })
    } finally {
      await h.dispose()
    }

    const invalidHome = await mkdtemp(join(tmpdir(), 'codex-spawn-invalid-default-'))
    try {
      await writeFile(join(invalidHome, 'config.toml'), `[agents]
default_subagent_model = "missing-model"
`)
      const invalid = makeMultiAgentHarness({ config: { codexHome: invalidHome, enableExecTool: true } })
      try {
        await assert.rejects(
          () => invalid.tools.get('spawn_agent').execute(
            { message: 'x' },
            { agent: parent, signal: undefined },
          ),
          /Unknown model `missing-model` for spawn_agent\. Available models: gpt-6\.3-astra/,
        )
      } finally {
        await invalid.dispose()
      }
    } finally {
      await rm(invalidHome, { recursive: true, force: true })
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('list_agent_models and spawn_agent wire expose_spawn_agent_service_tier and service_tier_enabled', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { resetSpawnedAgentSettingsForTest, spawnedAgentSettings } = await import('../src/multi-agent-runtime.js')
  const home = await mkdtemp(join(tmpdir(), 'codex-service-tier-'))
  const parent = { id: 'root', session: { id: 'root-session', header: { id: 'root-session', config: { model: 'gpt-5.5' } } } }
  try {
    await writeFile(join(home, 'config.toml'), `[features.multi_agent_v2]
expose_spawn_agent_service_tier = true
`)
    const h = makeMultiAgentHarness({ config: { codexHome: home, enableExecTool: true } })
    try {
      h.headers.set('root-session', { id: 'root-session' })
      const listing = await h.tools.get('list_agent_models').execute({}, {
        agent: { id: 'm', session: { id: 'ms', header: { config: { model: 'gpt-6.3-astra' } } } },
      })
      assert.equal(listing.includes('Service tiers: priority.'), true)
      resetSpawnedAgentSettingsForTest()
      await h.tools.get('spawn_agent').execute({ message: 'tiered', service_tier: 'priority' }, { agent: parent, signal: undefined })
      assert.equal(spawnedAgentSettings('child-1')?.serviceTier, 'priority')
    } finally {
      await h.dispose()
    }

    await writeFile(join(home, 'config.toml'), `[features]
fast_mode = false
[features.multi_agent_v2]
expose_spawn_agent_service_tier = true
`)
    const slow = makeMultiAgentHarness({ config: { codexHome: home, enableExecTool: true } })
    try {
      slow.headers.set('root-session', { id: 'root-session' })
      const listing = await slow.tools.get('list_agent_models').execute({}, {
        agent: { id: 'm', session: { id: 'ms', header: { config: { model: 'gpt-6.3-astra' } } } },
      })
      assert.equal(listing.includes('Service tiers:'), false)
      await assert.rejects(
        () => slow.tools.get('spawn_agent').execute({ message: 'tiered', service_tier: 'priority' }, { agent: parent, signal: undefined }),
        /Service tier `priority` is unavailable for model `gpt-5\.5`\. Omit service_tier to inherit the usual tier\./,
      )
    } finally {
      await slow.dispose()
      resetSpawnedAgentSettingsForTest()
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('goal tools apply [goals].max_goal_token_budget as default and upper bound', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const home = await mkdtemp(join(tmpdir(), 'codex-goal-budget-config-'))
  try {
    await writeFile(join(home, 'config.toml'), '[goals]\nmax_goal_token_budget = 500\n')
    const tools = new Map()
    let stored
    let sequence = 0
    const goals = {
      get() { return stored },
      create(_agent, request) {
        stored = {
          id: `goal-budget-max-${++sequence}`,
          revision: 1,
          objective: request.objective,
          phase: 'active',
          roundsStarted: 0,
          maxGoalRounds: 256,
          createdAt: 1700000000000,
          updatedAt: 1700000000000,
          activation: 'armed',
        }
        return stored
      },
      complete(_agent, ref) {
        stored = { ...stored, revision: ref.revision + 1, phase: 'complete', updatedAt: 1700000001000 }
        return stored
      },
    }
    const ctx = {
      tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
      get(name) { return name === 'goals' ? goals : undefined },
      effect() {},
    }
    registerTools(ctx, { codexHome: home })
    const exec = {
      agent: {
        id: 'a',
        session: { id: 'thread-goal-max', snapshotEvents() { return [] } },
      },
    }
    const created = JSON.parse(await tools.get('create_goal').execute({ objective: 'Default budget' }, exec))
    assert.equal(created.goal.tokenBudget, 500)
    assert.equal(created.remainingTokens, 500)
    const got = JSON.parse(await tools.get('get_goal').execute({}, exec))
    assert.equal(got.goal.tokenBudget, 500)
    assert.equal(got.goal.status, 'active')

    await tools.get('update_goal').execute({ status: 'complete' }, exec)
    const explicit = JSON.parse(await tools.get('create_goal').execute({ objective: 'Explicit', token_budget: 400 }, exec))
    assert.equal(explicit.goal.tokenBudget, 400)
    await tools.get('update_goal').execute({ status: 'complete' }, exec)
    await assert.rejects(
      () => tools.get('create_goal').execute({ objective: 'Too big', token_budget: 600 }, exec),
      {
        message: 'goal token budget 600 exceeds the maximum allowed goal token budget of 500',
      },
    )
    await assert.rejects(
      () => tools.get('create_goal').execute({ objective: 'Zero', token_budget: 0 }, exec),
      /goal budgets must be positive when provided/,
    )
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('get_goal reports budgetLimited after cold recovery instead of paused', async () => {
  const tools = new Map()
  let stored = {
    id: 'goal-cold-ui',
    revision: 3,
    objective: 'Used the budget',
    phase: 'paused',
    roundsStarted: 0,
    maxGoalRounds: 256,
    createdAt: 1700000000000,
    updatedAt: 1700000001000,
    activation: 'armed',
  }
  const lowStored = { ...stored, id: 'goal-cold-low' }
  const goals = {
    get() { return stored },
  }
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) { return name === 'goals' ? goals : undefined },
    effect() {},
  }
  registerTools(ctx, {})
  const coldEvents = [
    {
      seq: 1,
      type: 'tool/call',
      data: {
        callId: 'call-cold-goal',
        name: 'create_goal',
        arguments: JSON.stringify({ objective: 'Used the budget', token_budget: 100 }),
      },
    },
    {
      seq: 2,
      type: 'goal/change',
      data: { operation: 'create', goal: { id: 'goal-cold-ui', objective: 'Used the budget' } },
    },
    { seq: 3, time: 1000, type: 'assistant/message', data: { usage: { inputTokens: 90, outputTokens: 30 } } },
    {
      seq: 4,
      time: 2000,
      type: 'goal/change',
      data: { operation: 'pause', goal: { id: 'goal-cold-ui', phase: 'paused' } },
    },
  ]
  const coldExec = {
    agent: {
      id: 'a',
      session: { id: 'thread-cold-goal', snapshotEvents() { return coldEvents } },
    },
  }
  const got = JSON.parse(await tools.get('get_goal').execute({}, coldExec))
  assert.equal(got.goal.status, 'budgetLimited')
  assert.equal(got.goal.tokenBudget, 100)
  assert.equal(got.goal.tokensUsed, 120)
  assert.equal(got.remainingTokens, 0)

  stored = lowStored
  const lowEvents = [
    coldEvents[0],
    {
      seq: 2,
      type: 'goal/change',
      data: { operation: 'create', goal: { id: 'goal-cold-low', objective: 'Used the budget' } },
    },
    { seq: 3, time: 1000, type: 'assistant/message', data: { usage: { inputTokens: 20, outputTokens: 10 } } },
    {
      seq: 4,
      time: 2000,
      type: 'goal/change',
      data: { operation: 'pause', goal: { id: 'goal-cold-low', phase: 'paused' } },
    },
  ]
  const lowExec = {
    agent: {
      id: 'a',
      session: { id: 'thread-cold-low', snapshotEvents() { return lowEvents } },
    },
  }
  const low = JSON.parse(await tools.get('get_goal').execute({}, lowExec))
  assert.equal(low.goal.status, 'paused')
  assert.equal(low.goal.tokensUsed, 30)
  assert.equal(low.remainingTokens, 70)
})

test('request_user_input checks restricted subagent threads before mode checks', async () => {
  const tools = new Map()
  const asked = []
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) {
      if (name === 'userQuestions') return { async ask(request) { asked.push(request); return { answers: [] } } }
      return undefined
    },
    effect() {},
  }
  registerTools(ctx, {})
  const question = { id: 'q1', header: 'H', question: 'Q?', options: [{ label: 'A', description: 'd' }] }
  for (const header of [
    { origin: 'subagent' },
    { delegationDepth: 1 },
    { parentSession: 'root-session' },
  ]) {
    await assert.rejects(
      () => tools.get('request_user_input').execute(
        { questions: [question] },
        { agent: { id: 'sub', session: { id: 'sub-session', header } }, signal: undefined },
      ),
      /request_user_input can only be used by the root thread/,
    )
  }
  assert.equal(asked.length, 0)
})

test('V1 wait_agent validates non-empty UUID targets with Codex errors', async () => {
  const h = makeMultiAgentHarness()
  const parent = { id: 'root', session: { id: 'root-session', header: { id: 'root-session' } } }
  h.headers.set('root-session', { id: 'root-session' })
  try {
    await assert.rejects(
      () => h.tools.get('wait_agent').execute({ targets: [], timeout_ms: 1000 }, { agent: parent, signal: undefined }),
      { message: 'agent ids must be non-empty' },
    )
    await assert.rejects(
      () => h.tools.get('wait_agent').execute({ targets: ['not-a-uuid'], timeout_ms: 1000 }, { agent: parent, signal: undefined }),
      /invalid agent id not-a-uuid:/,
    )
    const missingId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const missing = JSON.parse(await h.tools.get('wait_agent').execute(
      { targets: [missingId], timeout_ms: 1000 },
      { agent: parent, signal: undefined },
    ))
    assert.deepEqual(missing, { status: { [missingId]: 'not_found' }, timed_out: false })
  } finally {
    await h.dispose()
  }
})

test('view_image enforces image modality and legacy detail validation without schema exposure', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { resetCustomModelCatalogCache } = await import('../src/model-catalog.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-view-image-r7-'))
  const codexHome = await mkdtemp(join(tmpdir(), 'codex-view-image-catalog-'))
  const previousCodexHome = process.env.CODEX_HOME
  try {
    const tools = new Map()
    const saved = []
    const ctx = {
      tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
      get(name) {
        if (name === 'attachments') return { async saveImage(input) { saved.push(input); return { attachmentId: `sha256:${saved.length}`, mediaType: input.mediaType } } }
        if (name === 'workingDirectory') return { async ensure() { return dir } }
        return undefined
      },
      workingDirectory: { async ensure() { return dir } },
      effect() {},
    }
    registerTools(ctx, {})
    const view = tools.get('view_image')
    assert.equal('detail' in view.parameters.properties, false)
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
    await writeFile(join(dir, 'image.png'), png)
    await assert.rejects(
      () => view.execute({ path: 'missing.png', detail: 'low' }, { agent: { id: 'a', session: { id: 's' } } }),
      {
        message: 'view_image.detail only supports `high` or `original`; omit `detail` for default high resized behavior, got `low`',
      },
    )
    const high = await view.execute({ path: 'image.png', detail: 'high' }, { agent: { id: 'a', session: { id: 's' } } })
    const original = await view.execute({ path: 'image.png', detail: 'original' }, { agent: { id: 'a', session: { id: 's' } } })
    assert.equal(high.attachmentId, 'sha256:1')
    assert.equal(original.attachmentId, 'sha256:2')

    await writeFile(join(codexHome, 'config.toml'), 'model_catalog_json = "./models.json"\n')
    await writeFile(join(codexHome, 'models.json'), JSON.stringify({
      models: [
        { slug: 'text-only-model', input_modalities: ['text'] },
      ],
    }))
    process.env.CODEX_HOME = codexHome
    resetCustomModelCatalogCache()
    await assert.rejects(
      () => view.execute(
        { path: 'image.png' },
        { agent: { id: 'a', session: { id: 's', header: { config: { model: 'text-only-model' } } } } },
      ),
      { message: 'view_image is not allowed because you do not support image inputs' },
    )
  } finally {
    process.env.CODEX_HOME = previousCodexHome
    resetCustomModelCatalogCache()
    await rm(dir, { recursive: true, force: true })
    await rm(codexHome, { recursive: true, force: true })
  }
})

test('close_agent rejects the root target', async () => {
  const h = makeMultiAgentHarness()
  const parent = {
    id: 'root-agent',
    status: 'running',
    session: { id: 'root-session', header: { id: 'root-session' } },
  }
  await assert.rejects(
    () => h.tools.get('close_agent').execute({ target: '/root' }, { agent: parent, signal: undefined }),
    /root is not a spawned agent/,
  )
  await assert.rejects(
    () => h.tools.get('close_agent').execute({ target: 'root-session' }, { agent: parent, signal: undefined }),
    /root is not a spawned agent/,
  )
  assert.equal(h.managerCalls.some((call) => call[0] === 'dispose' || call[0] === 'interrupt'), false)
  h.dispose()
})

test('close_agent forgets subagent path aliases so the roster drops closed children', async () => {
  const { clearSubagentPathsForRoot, listSubagentPaths, subagentRosterLines } = await import('../src/subagent-paths.js')
  const h = makeMultiAgentHarness()
  const parent = {
    id: 'root-agent',
    status: 'running',
    session: { id: 'root-session', header: { id: 'root-session' } },
  }
  clearSubagentPathsForRoot(parent.session.id)
  const spawned = JSON.parse(await h.tools.get('spawn_agent').execute(
    { task_name: 'worker', message: 'hi' },
    { agent: parent, signal: undefined },
  ))
  assert.equal(spawned.task_name, '/root/worker')
  const workerEntries = () => listSubagentPaths(parent.session.id).filter((entry) => entry.taskPath === '/root/worker')
  assert.ok(workerEntries().length >= 1)
  const rosterBefore = subagentRosterLines([parent.session.id], { multiAgentVersion: 'v2' })
  assert.match(rosterBefore ?? '', /\/root\/worker/)
  const activation = [...h.activations.values()][0]
  const closed = JSON.parse(await h.tools.get('close_agent').execute(
    { target: activation.activation.childId },
    { agent: parent, signal: undefined },
  ))
  assert.ok(closed.previous_status !== undefined)
  assert.equal(workerEntries().length, 0)
  assert.equal(subagentRosterLines([parent.session.id], { multiAgentVersion: 'v2' }), undefined)
  h.dispose()
})

test('exec_command and request_user_input validate required argument shapes', async () => {
  const h = makeExecHarness()
  const exec = { agent: { id: 'a', session: { id: 's' } }, signal: undefined }
  for (const bad of [{}, { cmd: 123 }, { cmd: 'echo hi', sandbox_permissions: 'require-elevated' }, { cmd: 'echo hi', workdir: 1 }]) {
    await assert.rejects(
      () => h.tools.get('exec_command').execute(bad, exec),
      /failed to parse function arguments/,
    )
  }
  const tools = new Map()
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) {
      if (name === 'userQuestions') return { async ask() { throw new Error('must not ask') } }
      return undefined
    },
    effect() {},
  }
  const { resolveMode } = await import('../src/modes.js')
  registerTools(ctx, { modeOf: (agent) => resolveMode(agent, { modes: new Map() }) })
  const agent = { id: 'agent-plan', session: { id: 'plan-session', header: { id: 'plan-session' } } }
  const planTool = tools.get('request_user_input')
  // A session in plan mode with an empty questions list still fails validation
  // before asking the host UI.
  const modes = ctx
  await assert.rejects(
    () => planTool.execute({ questions: [] }, { agent, signal: undefined }),
    /questions must not be empty|cannot be used|unavailable/,
  )
  h.dispose()
})

test('failed spawn_agent activation does not leave a ghost subagent path', async () => {
  const { clearSubagentPathsForRoot, listSubagentPaths } = await import('../src/subagent-paths.js')
  const h = makeMultiAgentHarness({
    manager: {
      async startActivation() { throw new Error('capacity exceeded') },
    },
  })
  const parent = {
    id: 'root-agent',
    status: 'running',
    session: { id: 'spawn-fail-root', header: { id: 'spawn-fail-root' } },
  }
  clearSubagentPathsForRoot(parent.session.id)
  await assert.rejects(
    () => h.tools.get('spawn_agent').execute({ task_name: 'ghost', message: 'hi' }, { agent: parent, signal: undefined }),
    /capacity exceeded/,
  )
  assert.equal(listSubagentPaths(parent.session.id).filter((entry) => entry.taskPath === '/root/ghost').length, 0)
  h.dispose()
})

test('web_fetch registers when the web service exposes fetch and returns decoded text', async () => {
  const tools = new Map()
  const calls = []
  const ctx = {
    tools: { register(definition) { tools.set(definition.name, definition); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) {
      if (name === 'web') {
        return {
          async search() { return { sources: [] } },
          async fetch(request, signal) {
            calls.push({ request, signal: signal !== undefined })
            return { url: request.url, statusCode: 200, body: { kind: 'text', content: 'HELLO PAGE' }, truncated: false }
          },
        }
      }
      if (name === 'workingDirectory') return { async ensure() { return process.cwd() } }
      return undefined
    },
    effect() {},
  }
  registerTools(ctx, {})
  const fetchTool = tools.get('web_fetch')
  assert.ok(fetchTool)
  assert.deepEqual(fetchTool.parameters.required, ['url'])
  const signal = new AbortController().signal
  const webAgent = { id: 'web-agent', model: { current: () => ({ provider: 'p1' }) }, session: { requestContext: () => ({ provider: 'p1' }) } }
  const output = await fetchTool.execute({ url: 'https://example.test/page' }, { agent: webAgent, signal })
  assert.match(output, /URL: https:\/\/example\.test\/page/)
  assert.match(output, /Status Code: 200/)
  assert.match(output, /HELLO PAGE/)
  assert.equal(calls.length, 1)
  await assert.rejects(() => fetchTool.execute({ url: 'ftp://example.test/file' }, { agent: webAgent, signal }), /valid HTTP\(S\) URL/)
  await assert.rejects(() => fetchTool.execute({}, { agent: webAgent, signal }), /non-empty string/)
})

test('web_search accepts a queries array, merges results, and keeps single-query compatibility', async () => {
  const tools = new Map()
  const calls = []
  const ctx = {
    tools: { register(definition) { tools.set(definition.name, definition); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) {
      if (name === 'web') {
        return {
          async search({ query }) {
            calls.push(query)
            if (query === 'alpha') {
              return {
                content: 'alpha summary',
                sources: [
                  { url: 'https://example.test/shared', title: 'Shared', snippet: 'shared snippet' },
                  { url: 'https://example.test/a', title: 'A', summary: 'A summary' },
                ],
              }
            }
            return {
              content: 'beta summary',
              sources: [
                { url: 'https://example.test/shared', title: '', summary: 'shared summary' },
                { url: 'https://example.test/b', title: 'B', snippet: 'B snippet' },
              ],
            }
          },
        }
      }
      if (name === 'workingDirectory') return { async ensure() { return process.cwd() } }
      return undefined
    },
    effect() {},
  }
  registerTools(ctx, {})
  const tool = tools.get('web_search')
  const webAgent = { id: 'web-agent', model: { current: () => ({ provider: 'p1' }) }, session: { requestContext: () => ({ provider: 'p1' }) } }
  assert.ok(tool)
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['queries', 'query'])
  assert.deepEqual(tool.parameters.required, [])
  const merged = await tool.execute({ queries: ['alpha', 'beta', 'alpha'] }, { agent: webAgent, signal: undefined })
  assert.deepEqual(calls, ['alpha', 'beta'])
  assert.match(merged, /alpha summary/)
  assert.match(merged, /beta summary/)
  assert.equal(merged.match(/https:\/\/example\.test\/shared/g)?.length, 1)
  assert.match(merged, /shared summary/)
  calls.length = 0
  const single = await tool.execute({ query: 'alpha' }, { agent: webAgent, signal: undefined })
  assert.deepEqual(calls, ['alpha'])
  assert.match(single, /alpha summary/)
  await assert.rejects(() => tool.execute({ query: '   ' }, { agent: webAgent, signal: undefined }), /non-empty string/)
  await assert.rejects(() => tool.execute({ queries: ['', 3] }, { agent: webAgent, signal: undefined }), /non-empty string/)
})
