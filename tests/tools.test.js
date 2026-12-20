import test from 'node:test'
import assert from 'node:assert/strict'
import { registerTools } from '../src/tools.js'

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

test('registers the 13-tool compat Codex surface', () => {
  const ctx = makeContext()
  registerTools(ctx, { enableUpdatePlan: false })
  assert.deepEqual(ctx.tools.getAll().map((tool) => tool.name).sort(), [
    'apply_patch',
    'close_agent',
    'exec_command',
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
    message: 'do it', model: 'gpt-6', reasoning_effort: 'high',
    fork_context: false,
  }, { agent, signal: undefined })
  assert.deepEqual(JSON.parse(spawnResult), { agent_id: 'child-1', nickname: 'agent-1' })
  assert.equal(specs[0].provider, 'spawn')
  assert.equal(specs[0].maxDepth, 1)
  assert.equal(specs[0].agentPreset, 'codex')
  assert.deepEqual(specs[0].agentOptions, { model: 'gpt-6', reasoningEffort: 'high' })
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
            return { childId: `child-${counter}`, name: `agent-${counter}`, result: Promise.resolve(results[counter]), async dispose() { calls.push('dispose') } }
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
  const waited = JSON.parse(await tools.get('wait_agent').execute({ targets: ['child-1', 'child-3'], timeout_ms: 1000 }, { agent, signal: undefined }))
  assert.deepEqual(waited, {
    status: {
      'child-1': { completed: 'CHILD-OK' },
      'child-3': { errored: 'boom' },
    },
    timed_out: false,
  })
  const closedInterrupted = JSON.parse(await tools.get('close_agent').execute({ target: 'child-2' }, { agent, signal: undefined }))
  assert.deepEqual(closedInterrupted, { previous_status: 'interrupted' })
  await assert.rejects(
    () => tools.get('wait_agent').execute({ targets: ['child-1'], timeout_ms: 0 }, { agent, signal: undefined }),
    /timeout_ms must be greater than zero/,
  )
  const sent = await tools.get('send_input').execute({ target: 'child-1', message: 'more', interrupt: true }, { agent, signal: undefined })
  assert.equal(JSON.parse(sent).submission_id, 'msg-1')
  assert.deepEqual(calls.slice(-2), ['interrupt:child-1', 'send:child-1'])
  await tools.get('send_input').execute({ target: 'child-1', message: 'queued', interrupt: false }, { agent, signal: undefined })
  assert.deepEqual(calls.slice(-1), ['send:child-1'])
  const closed = JSON.parse(await tools.get('close_agent').execute({ target: 'child-1' }, { agent, signal: undefined }))
  assert.deepEqual(closed, { previous_status: { completed: 'CHILD-OK' } })
  assert.equal(calls.includes('dispose'), true)
})

test('wait_agent returns immediately when the tool signal is aborted and resume_agent rethrows aborts', async () => {
  const tools = new Map()
  let liveAgent = true
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) {
      if (name === 'subagents') {
        return {
          async resolveName() { return 'child-1' },
          async sendMessage() { throw new Error('cancelled by user') },
        }
      }
      if (name === 'agents') {
        return {
          get: () => (liveAgent ? { id: 'child-1', status: 'running', session: { snapshotEvents: () => [] } } : undefined),
        }
      }
      return undefined
    },
    effect() {},
  }
  registerTools(ctx, {})
  const agent = { id: 'parent' }
  const started = Date.now()
  const waited = JSON.parse(await tools.get('wait_agent').execute({ targets: ['child-1'], timeout_ms: 60000 }, { agent, signal: AbortSignal.abort() }))
  assert.ok(Date.now() - started < 1000)
  assert.equal(waited.timed_out, true)
  liveAgent = false
  await assert.rejects(
    () => tools.get('resume_agent').execute({ id: 'child-1' }, { agent, signal: AbortSignal.abort() }),
    /cancelled by user/,
  )
})

test('wait_agent and close_agent use Codex AgentStatus result shapes', async () => {
  const tools = new Map()
  const finalMessage = {
    type: 'assistant/message',
    data: { message: { role: 'assistant', content: [{ type: 'text', text: 'CHILD-OK' }] } },
  }
  const child = { id: 'child-1', status: 'idle', session: { snapshotEvents: () => [finalMessage] } }
  const subagents = {
    async resolveName() { return 'child-1' },
    interrupt() {},
  }
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) {
      if (name === 'subagents') return subagents
      if (name === 'agents') return { get: (id) => (id === 'child-1' ? child : undefined) }
      return undefined
    },
    effect() {},
  }
  registerTools(ctx, {})
  const wait = await tools.get('wait_agent').execute({ targets: ['child-1'], timeout_ms: 1000 }, { agent: { id: 'parent' } })
  assert.deepEqual(JSON.parse(wait), { status: { 'child-1': { completed: 'CHILD-OK' } }, timed_out: false })
  const missing = await tools.get('wait_agent').execute({ targets: ['nope'], timeout_ms: 1000 }, { agent: { id: 'parent' } })
  assert.deepEqual(JSON.parse(missing), { status: { nope: 'not_found' }, timed_out: false })
  const closed = await tools.get('close_agent').execute({ target: 'child-1' }, { agent: { id: 'parent' } })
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
  const { mkdtemp, writeFile, mkdir, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'codex-view-image-'))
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
    const result = await view.execute({ path: 'image.bin' }, { agent: { id: 'a' }, signal: undefined })
    assert.equal(result.attachmentId, 'sha256:v')
    assert.equal(saved[0].mediaType, 'image/png')
    await assert.rejects(() => view.execute({ path: 'missing.png' }, { agent: { id: 'a' } }), /unable to locate image at `missing\.png`/)
    await assert.rejects(() => view.execute({ path: 'folder' }, { agent: { id: 'a' } }), /image path `folder` is not a file/)
    await assert.rejects(() => view.execute({ path: 'not-image.txt' }, { agent: { id: 'a' } }), /unable to process image: invalid or unsupported image data/)
    await assert.rejects(() => view.execute({ path: 'fake.png' }, { agent: { id: 'a' } }), /unable to process image: invalid or unsupported image data/)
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
  // Not present in the official golden fixtures; bm25 2.3.2 scoring over
  // default_tool_search_text ranks create_goal, update_goal ahead of get_goal
  // for the single token `goal` (verified with Snowball/stop-words pipeline).
  assert.deepEqual(await names({ query: 'goal', limit: 2 }), ['create_goal', 'update_goal'])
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
    complete(_agent, ref) { stored = { ...stored, revision: ref.revision + 1, phase: 'complete', updatedAt: 1700000010000 }; return stored },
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
  const exec = {
    agent: {
      id: 'a', session: {
        id: 'thread-2',
        snapshotEvents() {
          return [
            { seq: 1, type: 'goal/change', data: { operation: 'create' } },
            { seq: 2, type: 'assistant/message', data: { usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 50 } } },
            { seq: 3, type: 'assistant/message', data: { usage: { inputTokens: 10, outputTokens: 5 } } },
          ]
        },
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
  assert.equal(got.goal.tokensUsed, 135)
  assert.equal(got.remainingTokens, 365)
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
  const childHeader = { id: 'cold-child', parentSession: 'parent-session', agentPreset: 'codex', origin: 'subagent', delegationDepth: 1 }
  const snapshot = {
    session: { header: childHeader },
    events: [{ type: 'subagent/descriptor', data: { version: 3, mode: 'continuable', provider: 'spawn', label: 'task' } }],
  }
  const resumedAgent = {
    id: 'cold-child',
    status: 'idle',
    followup(message) { followups.push(message) },
    steer(message) { steers.push(message) },
    session: {
      id: 'cold-child',
      header: childHeader,
      snapshotEvents: () => [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'RESTORED' }] } } }],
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
          get(id) { return resumedLive && id === 'cold-child' ? resumedAgent : undefined },
          async resume(options) {
            assert.equal(options.resumeSessionId, 'cold-child')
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
        return { async readSession(id) { assert.equal(id, 'cold-child'); return snapshot } }
      }
      if (name === 'sessions') return { get: () => undefined }
      return undefined
    },
    effect() {},
  }
  registerTools(ctx, {})
  const parent = { id: 'parent', session: { id: 'parent-session', header: { id: 'parent-session' } } }
  const resumed = JSON.parse(await tools.get('resume_agent').execute({ id: 'cold-child' }, { agent: parent, signal: undefined }))
  assert.deepEqual(resumed, { status: { completed: 'RESTORED' } })
  assert.deepEqual(mounted, ['codex'])
  assert.equal(contexts[0].name, 'subagent:delegation')
  assert.match(contexts[0].text, /delegated subagent/)
  assert.equal(followups.length, 0)
  const queued = JSON.parse(await tools.get('send_input').execute({ target: 'cold-child', message: 'queued', interrupt: false }, { agent: parent, signal: undefined }))
  assert.equal(typeof queued.submission_id, 'string')
  assert.equal(followups.length, 1)
  assert.equal(followups[0].source.kind, 'agent-message')
  assert.match(followups[0].content[0].text, /^Agent lead sent a message: /)
  assert.equal(followups[0].content[1].text, 'queued')
  await tools.get('send_input').execute({ target: 'cold-child', message: 'now', interrupt: true }, { agent: parent, signal: undefined })
  assert.equal(steers.length, 1)
  assert.deepEqual(interrupts, [['cold-child', 'ancestor']])
  const waited = JSON.parse(await tools.get('wait_agent').execute({ targets: ['cold-child'], timeout_ms: 1000 }, { agent: parent, signal: undefined }))
  assert.deepEqual(waited, { status: { 'cold-child': { completed: 'RESTORED' } }, timed_out: false })
  const closed = JSON.parse(await tools.get('close_agent').execute({ target: 'cold-child' }, { agent: parent, signal: undefined }))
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

test('RLite top-level aliases register with official schemas and execute', async () => {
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
  assert.equal(tools.get('list_agents').parameters.additionalProperties, false)
  const sleep = await tools.get('sleep').execute({ duration_ms: 5 }, { signal: undefined })
  assert.ok(Number.isFinite(JSON.parse(sleep).elapsed_ms))
  const sent = await tools.get('send_message_to_user_async').execute({ message: 'hello' })
  assert.deepEqual(JSON.parse(sent), { sent: true })
  const listed = await tools.get('list_agents').execute({})
  assert.ok(Array.isArray(JSON.parse(listed).agents))
  const agent = { id: 'agent-rlite', session: { id: 'sess-rlite' } }
  const interrupted = await tools.get('interrupt_agent').execute({ target: 'child' }, { agent, signal: undefined })
  assert.equal(typeof JSON.parse(interrupted).previous_status, 'string')
  const followed = await tools.get('followup_task').execute({ target: 'child', message: 'follow up' }, { agent, callId: 'call-1', signal: undefined })
  assert.ok(JSON.parse(followed).submission_id)
})
