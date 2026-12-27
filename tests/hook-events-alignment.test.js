import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply as applyCompaction } from '../src/compaction-entry.js'
import { apply as applyHostPlugin } from '../index.js'
import {
  hookToolName,
  registerHooks,
  runSubagentStartHook,
} from '../src/hooks.js'
import { hookTurnUuid } from '../src/hook-rollout.js'
import { normalizeTokenBudgetConfig } from '../src/token-budget.js'
import {
  requestNewContextWindow,
  resetTokenBudgetRuntime,
} from '../src/token-budget-runtime.js'

const RESULT_DELIVERY_GUIDANCE =
  'Your final answer is delivered automatically if your parent is still online. Include the result and relevant evidence in that answer; the parent does not receive your full transcript, tool output, or reasoning. If your last action is a message to your parent, the completion notice omits your final answer; include the result and relevant evidence in that message.'

function makeAgent(id, session, extra = {}) {
  return {
    id,
    session,
    model: { current: () => ({ provider: 'codex-replica', model: session?.requestContext?.()?.model ?? 'gpt-5.5' }) },
    inject() {},
    steer() {},
    ...extra,
  }
}

function makeSession(id, header, events = []) {
  return {
    id,
    header: { id, cwd: header.cwd, ...header },
    snapshotEvents: () => events,
    requestContext: () => ({ provider: 'codex-replica', model: 'gpt-5.5' }),
    requestHeader: () => ({ config: { provider: 'codex-replica', model: 'gpt-5.5' } }),
    append() {},
  }
}

test('subagent initial agent-message triggers UserPromptSubmit once with parent root id and official field order', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-child-prompt-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home, { recursive: true })
    const log = join(dir, 'prompts.jsonl')
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        UserPromptSubmit: [{
          hooks: [{
            type: 'command',
            command: `cat >> ${JSON.stringify(log)}; printf '\\n' >> ${JSON.stringify(log)}; printf '{}'`,
          }],
        }],
      },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const rootSession = makeSession('root-session', { cwd: dir }, [
      { type: 'turn/start', seq: 1, time: Date.now(), data: { turn: 1 } },
    ])
    const childSession = makeSession('child-session', {
      cwd: dir,
      parentSession: 'root-session',
      origin: 'subagent',
    }, [
      { type: 'turn/start', seq: 1, time: Date.now(), data: { turn: 1 } },
    ])
    const rootAgent = makeAgent('root-session', rootSession)
    const childAgent = makeAgent('child-session', childSession)
    const sessions = new Map([['root-session', rootSession], ['child-session', childSession]])
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      effect() {},
      workingDirectory: { async ensure() { return dir } },
      get(name) {
        if (name === 'sessions') return { get: (id) => sessions.get(String(id)) }
        if (name === 'agents') return { get: () => undefined, list: () => [rootAgent, childAgent] }
        if (name === 'approval') return { effectivePolicy: (session) => (session?.id === 'child-session' ? 'never' : 'ask') }
        return undefined
      },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    const preStep = listeners.get('agent/pre-step')
    const childTask = 'Reply with exactly CHILD-OK. Do not call any tools.'
    const childMessage = {
      id: 'u-child-task',
      role: 'user',
      source: { kind: 'agent-message', form: 'relay', senderSessionId: 'root-session' },
      content: [
        { type: 'text', text: 'Agent lead sent a message: ' },
        { type: 'text', text: childTask },
        { type: 'text', text: RESULT_DELIVERY_GUIDANCE },
      ],
    }
    const childDecision = await preStep(
      { agent: childAgent, messages: [childMessage], signal: undefined },
      async () => ({ kind: 'enter', messages: [childMessage] }),
    )
    assert.equal(childDecision.kind, 'enter')
    const lines = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(lines.length, 1)
    const payload = lines[0]
    assert.equal(payload.hook_event_name, 'UserPromptSubmit')
    assert.equal(payload.session_id, 'root-session')
    assert.equal(payload.turn_id, hookTurnUuid('child-session', 1))
    assert.equal(payload.agent_id, 'child-session')
    assert.equal(payload.agent_type, 'default')
    assert.equal(payload.cwd, dir)
    assert.equal(payload.model, 'gpt-5.5')
    assert.equal(payload.permission_mode, 'default')
    assert.equal(payload.prompt, childTask)
    assert.match(payload.transcript_path, /outputs[/\\]child-session[/\\]sessions[/\\].*rollout-.*-child-session\.jsonl$/)
    assert.equal(existsSync(payload.transcript_path), true)
    assert.deepEqual(Object.keys(payload), [
      'session_id',
      'turn_id',
      'agent_id',
      'agent_type',
      'transcript_path',
      'cwd',
      'hook_event_name',
      'model',
      'permission_mode',
      'prompt',
    ])

    // A parent relay from the child must not trigger UserPromptSubmit.
    const parentRelay = {
      id: 'u-parent-relay',
      role: 'user',
      source: { kind: 'agent-message', form: 'relay', senderSessionId: 'child-session' },
      content: [
        { type: 'text', text: 'Agent child-session sent a message: ' },
        { type: 'text', text: 'CHILD-OK' },
      ],
    }
    const relayDecision = await preStep(
      { agent: rootAgent, messages: [parentRelay], signal: undefined },
      async () => ({ kind: 'enter', messages: [parentRelay] }),
    )
    assert.equal(relayDecision.kind, 'enter')
    assert.equal((await readFile(log, 'utf8')).trim().split('\n').length, 1)

    // Real parent user prompts keep the normal payload shape and order.
    const parentMessage = {
      id: 'u-parent',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'PARENT-PROMPT' }],
    }
    const parentDecision = await preStep(
      { agent: rootAgent, messages: [parentMessage], signal: undefined },
      async () => ({ kind: 'enter', messages: [parentMessage] }),
    )
    assert.equal(parentDecision.kind, 'enter')
    const parentLines = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(parentLines.length, 2)
    assert.equal(parentLines[1].prompt, 'PARENT-PROMPT')
    assert.equal(parentLines[1].agent_id, undefined)
    assert.deepEqual(Object.keys(parentLines[1]), [
      'session_id',
      'turn_id',
      'transcript_path',
      'cwd',
      'hook_event_name',
      'model',
      'permission_mode',
      'prompt',
    ])
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('SubagentStart/SubagentStop use official key order, parent permission_mode, and parent policy for child transcript', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-subagent-order-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home, { recursive: true })
    const startLog = join(dir, 'start.jsonl')
    const stopLog = join(dir, 'stop.jsonl')
    const writeCommand = (log) => `cat >> ${JSON.stringify(log)}; printf '\\n' >> ${JSON.stringify(log)}; printf '{}'`
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        SubagentStart: [{ hooks: [{ type: 'command', command: writeCommand(startLog) }] }],
        SubagentStop: [{ hooks: [{ type: 'command', command: writeCommand(stopLog) }] }],
      },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const now = Date.now()
    const rootSession = makeSession('root-session', { cwd: dir }, [
      { type: 'turn/start', seq: 1, time: now, data: { turn: 1 } },
    ])
    const childEvents = [
      { type: 'turn/start', seq: 1, time: now, data: { turn: 1 } },
      {
        type: 'user/message',
        seq: 2,
        time: now + 1,
        data: {
          id: 'u-child',
          role: 'user',
          source: { kind: 'agent-message', form: 'relay', senderSessionId: 'root-session' },
          content: [{ type: 'text', text: 'Reply with exactly CHILD-OK.' }],
        },
      },
      {
        type: 'assistant/message',
        seq: 3,
        time: now + 2,
        data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'CHILD-OK' }] } },
      },
    ]
    const childSession = makeSession('child-session', {
      cwd: dir,
      parentSession: 'root-session',
      origin: 'subagent',
    }, childEvents)
    const rootAgent = makeAgent('root-session', rootSession)
    const childAgent = makeAgent('child-session', childSession, {
      inject() {},
      steer() {},
      lastAssistantMessage: 'CHILD-OK',
    })
    const sessions = new Map([['root-session', rootSession], ['child-session', childSession]])
    const agents = new Map([['root-session', rootAgent], ['child-session', childAgent]])
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      effect() {},
      workingDirectory: { async ensure() { return dir } },
      get(name) {
        if (name === 'sessions') return { get: (id) => sessions.get(String(id)) }
        if (name === 'agents') return { get: (id) => agents.get(String(id)), list: () => [...agents.values()] }
        if (name === 'approval') return { effectivePolicy: (session) => (session?.id === 'child-session' ? 'never' : 'ask') }
        if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'workspace-write', workspaceRoot: dir }) }
        return undefined
      },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    await runSubagentStartHook(ctx, rootAgent, 'child-session', dir, undefined, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      hookOutputDir: join(dir, 'outputs'),
    })
    const startPayload = JSON.parse((await readFile(startLog, 'utf8')).trim().split('\n')[0])
    assert.deepEqual(Object.keys(startPayload), [
      'session_id',
      'turn_id',
      'transcript_path',
      'cwd',
      'hook_event_name',
      'model',
      'permission_mode',
      'agent_id',
      'agent_type',
    ])
    assert.equal(startPayload.permission_mode, 'default')
    const startTranscript = await readFile(startPayload.transcript_path, 'utf8')
    assert.match(startTranscript, /Escalation Requests/)

    await listeners.get('agent/turn-stopping')({ agent: childAgent, turn: 1, signal: undefined })
    const stopLines = (await readFile(stopLog, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(stopLines.length, 1)
    const stopPayload = stopLines[0]
    assert.equal(stopPayload.hook_event_name, 'SubagentStop')
    assert.equal(stopPayload.permission_mode, 'default')
    assert.deepEqual(Object.keys(stopPayload), [
      'session_id',
      'turn_id',
      'transcript_path',
      'agent_transcript_path',
      'cwd',
      'hook_event_name',
      'model',
      'permission_mode',
      'stop_hook_active',
      'agent_id',
      'agent_type',
      'last_assistant_message',
    ])
    assert.equal(stopPayload.session_id, 'root-session')
    assert.equal(stopPayload.agent_id, 'child-session')
    assert.equal(stopPayload.agent_type, 'default')
    assert.equal(stopPayload.turn_id, hookTurnUuid('child-session', 1))
    assert.equal(stopPayload.last_assistant_message, 'CHILD-OK')
    assert.equal(existsSync(stopPayload.transcript_path), true)
    assert.equal(existsSync(stopPayload.agent_transcript_path), true)
    const stopAgentTranscript = await readFile(stopPayload.agent_transcript_path, 'utf8')
    assert.match(stopAgentTranscript, /Escalation Requests/)
    assert.doesNotMatch(stopAgentTranscript, /Approval policy is currently never\./)
    const stopParentTranscript = await readFile(stopPayload.transcript_path, 'utf8')
    assert.doesNotMatch(stopParentTranscript, /Approval policy is currently never\./)
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('wait_agent hooks use multi_agent_v1wait_agent in both directions and tool_search skips pre/post hooks', async () => {
  assert.equal(hookToolName('wait_agent'), 'multi_agent_v1wait_agent')
  assert.equal(hookToolName('spawn_agent'), 'spawn_agent')
  assert.equal(hookToolName('exec_command'), 'Bash')
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-tool-names-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home, { recursive: true })
    const preLog = join(dir, 'pre.jsonl')
    const postLog = join(dir, 'post.jsonl')
    const writeCommand = (log) => `cat >> ${JSON.stringify(log)}; printf '\\n' >> ${JSON.stringify(log)}; printf '{}'`
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        PreToolUse: [{ hooks: [{ type: 'command', command: writeCommand(preLog) }] }],
        PostToolUse: [{ hooks: [{ type: 'command', command: writeCommand(postLog) }] }],
      },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const session = makeSession('sess-tools', { cwd: dir }, [
      { type: 'turn/start', seq: 1, time: Date.now(), data: { turn: 1 } },
    ])
    const agent = makeAgent('sess-tools', session)
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      effect() {},
      workingDirectory: { async ensure() { return dir } },
      get(name) {
        if (name === 'sessions') return { get: (id) => (String(id) === 'sess-tools' ? session : undefined) }
        if (name === 'approval') return { effectivePolicy: () => 'ask' }
        return undefined
      },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    const args = { targets: ['child-1'], timeout_ms: 30000 }
    const pre = await listeners.get('tools/pre-execute')(
      { name: 'wait_agent', arguments: args, callId: 'call_wait_1', agent, signal: undefined },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(pre.kind, 'allow')
    const prePayload = JSON.parse((await readFile(preLog, 'utf8')).trim().split('\n').at(-1))
    assert.equal(prePayload.tool_name, 'multi_agent_v1wait_agent')
    assert.deepEqual(prePayload.tool_input, args)
    assert.equal(prePayload.tool_use_id, 'call_wait_1')
    const responseText = '{"status":{"child-1":{"completed":"CHILD-OK"}},"timed_out":false}'
    const post = await listeners.get('tools/post-execute')(
      { name: 'wait_agent', arguments: args, callId: 'call_wait_1', agent, signal: undefined },
      { isError: false, content: [{ type: 'text', text: responseText }] },
      async () => ({ kind: 'accept' }),
    )
    assert.equal(post.kind, 'accept')
    const postPayload = JSON.parse((await readFile(postLog, 'utf8')).trim().split('\n').at(-1))
    assert.equal(postPayload.tool_name, 'multi_agent_v1wait_agent')
    assert.equal(postPayload.tool_response, responseText)

    const preCount = (await readFile(preLog, 'utf8')).trim().split('\n').length
    const postCount = (await readFile(postLog, 'utf8')).trim().split('\n').length
    let preNextCalls = 0
    let postNextCalls = 0
    const searchPre = await listeners.get('tools/pre-execute')(
      { name: 'tool_search', arguments: { query: 'spawn_agent' }, callId: 'call_search_1', agent, signal: undefined },
      async () => {
        preNextCalls += 1
        return { kind: 'allow' }
      },
    )
    assert.deepEqual(searchPre, { kind: 'allow' })
    const searchPost = await listeners.get('tools/post-execute')(
      { name: 'tool_search', arguments: { query: 'spawn_agent' }, callId: 'call_search_1', agent, signal: undefined },
      { isError: false, content: [{ type: 'text', text: 'Available deferred tools: spawn_agent' }] },
      async () => {
        postNextCalls += 1
        return { kind: 'accept' }
      },
    )
    assert.deepEqual(searchPost, { kind: 'accept' })
    assert.equal(preNextCalls, 1)
    assert.equal(postNextCalls, 1)
    assert.equal((await readFile(preLog, 'utf8')).trim().split('\n').length, preCount)
    assert.equal((await readFile(postLog, 'utf8')).trim().split('\n').length, postCount)
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('auto compaction hooks run PreCompact, PostCompact, SessionStart(compact), then UserPromptSubmit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-compact-order-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home, { recursive: true })
    const log = join(dir, 'order.jsonl')
    const appendName = (name) => `printf '${name}\\n' >> ${JSON.stringify(log)}; printf '{}'`
    const sessionStartCommand = `cat >> ${JSON.stringify(log)}; printf '\\n' >> ${JSON.stringify(log)}; printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"COMPACT-CTX"}}'`
    const userPromptCommand = `cat >> ${JSON.stringify(log)}; printf '\\n' >> ${JSON.stringify(log)}; printf '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"USER-CTX"}}'`
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        PreCompact: [{ hooks: [{ type: 'command', command: appendName('PreCompact') }] }],
        PostCompact: [{ hooks: [{ type: 'command', command: appendName('PostCompact') }] }],
        SessionStart: [{ matcher: 'compact', hooks: [{ type: 'command', command: sessionStartCommand }] }],
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: userPromptCommand }] }],
      },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const events = []
    const session = {
      id: 'sess-order',
      header: { id: 'sess-order', cwd: dir },
      snapshotEvents: () => events,
      requestHeader: () => ({ config: { provider: 'codex-replica', model: 'gpt-5.5' } }),
      append(type, data) {
        const event = { type, data, seq: events.length }
        events.push(event)
        return event
      },
    }
    const agent = {
      id: 'sess-order',
      session,
      model: { current: () => ({ provider: 'codex-replica', model: 'gpt-5.5' }) },
      inject() {},
      steer() {},
    }
    let originalCompactionCalls = 0
    const engine = {
      async compactIfNeeded(agentArg, trigger, signal) {
        return this.compactRegion('s1', 'e1', agentArg, signal)
      },
      async compactRegion() {
        originalCompactionCalls += 1
        return { shadowedSeqs: ['s1'] }
      },
      async compactNow() { return null },
    }
    const preStepListeners = []
    const otherListeners = new Map()
    const cleanups = []
    const ctx = {
      compaction: engine,
      on(event, handler) {
        if (event === 'agent/pre-step') preStepListeners.push(handler)
        else otherListeners.set(event, handler)
      },
      effect(fn) {
        const cleanup = fn()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
      },
      get(name) {
        if (name === 'compaction') return engine
        return undefined
      },
      workingDirectory: { async ensure() { return dir } },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    // Match the real preset listener order: hooks -> compaction-basic -> codex-compaction wrapper.
    ctx.on('agent/pre-step', async (payload, next) => {
      await engine.compactIfNeeded(payload.agent, 'pressure', payload.signal)
      return next()
    })
    applyCompaction(ctx, { hooksBypassTrust: true })
    const dispatchPreStep = async (payload) => {
      const call = (index) => {
        if (index >= preStepListeners.length) return { kind: 'enter', messages: payload.messages }
        return preStepListeners[index](payload, () => call(index + 1))
      }
      return call(0)
    }
    const userMessage = {
      id: 'u-two',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'AUDIT-PROMPT-TWO' }],
    }
    const decision = await dispatchPreStep({
      agent,
      messages: [userMessage],
      signal: new AbortController().signal,
    })
    assert.equal(decision.kind, 'enter')
    assert.equal(originalCompactionCalls, 1)
    const entries = (await readFile(log, 'utf8')).trim().split('\n').map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return line
      }
    })
    const names = entries.map((entry) => (typeof entry === 'string' ? entry : entry.hook_event_name))
    assert.deepEqual(names, ['PreCompact', 'PostCompact', 'SessionStart', 'UserPromptSubmit'])
    const sessionStartPayload = entries[2]
    assert.equal(sessionStartPayload.source, 'compact')
    const promptPayload = entries[3]
    assert.equal(promptPayload.prompt, 'AUDIT-PROMPT-TWO')
    const contexts = (decision.messages ?? [])
      .filter((message) => message?.source?.kind === 'codex-hook')
      .flatMap((message) => message.content.map((part) => part.text))
      .join('\n')
    assert.match(contexts, /USER-CTX/)
    const compactHookMessage = events.find((event) =>
      event.type === 'user/message' && event.data?.source?.kind === 'codex-hook')
    assert.ok(compactHookMessage)
    assert.match(compactHookMessage.data.content.map((part) => part.text).join(''), /COMPACT-CTX/)
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('SubagentStart turn_id binds to the child first turn id used by later hooks and transcript', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-subagent-turn-id-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home, { recursive: true })
    const startLog = join(dir, 'start.jsonl')
    const promptLog = join(dir, 'prompt.jsonl')
    const stopLog = join(dir, 'stop.jsonl')
    const writeCommand = (log) => `cat >> ${JSON.stringify(log)}; printf '\\n' >> ${JSON.stringify(log)}; printf '{}'`
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        SubagentStart: [{ hooks: [{ type: 'command', command: writeCommand(startLog) }] }],
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: writeCommand(promptLog) }] }],
        SubagentStop: [{ hooks: [{ type: 'command', command: writeCommand(stopLog) }] }],
      },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const rootSession = makeSession('root-turn-id', { cwd: dir }, [
      { type: 'turn/start', seq: 1, time: Date.now(), data: { turn: 1 } },
    ])
    const childEvents = []
    const childSession = makeSession('child-turn-id', {
      cwd: dir,
      parentSession: 'root-turn-id',
      origin: 'subagent',
    }, childEvents)
    const rootAgent = makeAgent('root-turn-id', rootSession)
    const childAgent = makeAgent('child-turn-id', childSession)
    const sessions = new Map([['root-turn-id', rootSession], ['child-turn-id', childSession]])
    const agents = new Map([['root-turn-id', rootAgent], ['child-turn-id', childAgent]])
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      effect() {},
      workingDirectory: { async ensure() { return dir } },
      get(name) {
        if (name === 'sessions') return { get: (id) => sessions.get(String(id)) }
        if (name === 'agents') return { get: (id) => agents.get(String(id)), list: () => [...agents.values()] }
        if (name === 'approval') return { effectivePolicy: (session) => (session?.id === 'child-turn-id' ? 'never' : 'ask') }
        return undefined
      },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    await runSubagentStartHook(ctx, rootAgent, 'child-turn-id', dir, undefined, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      hookOutputDir: join(dir, 'outputs'),
    })
    const startPayload = JSON.parse((await readFile(startLog, 'utf8')).trim().split('\n')[0])

    // The child's real turn/start timestamp appears only after SubagentStart.
    const turnTime = Date.now() + 2500
    childEvents.push({ type: 'turn/start', seq: 1, time: turnTime, data: { turn: 1 } })
    const childTask = 'Reply with exactly CHILD-OK.'
    const childMessage = {
      id: 'u-child',
      role: 'user',
      source: { kind: 'agent-message', form: 'relay', senderSessionId: 'root-turn-id' },
      content: [
        { type: 'text', text: 'Agent lead sent a message: ' },
        { type: 'text', text: childTask },
        { type: 'text', text: RESULT_DELIVERY_GUIDANCE },
      ],
    }
    await listeners.get('agent/pre-step')(
      { agent: childAgent, messages: [childMessage], signal: undefined },
      async () => ({ kind: 'enter', messages: [childMessage] }),
    )
    const promptPayload = JSON.parse((await readFile(promptLog, 'utf8')).trim().split('\n').at(-1))
    await listeners.get('agent/turn-stopping')({ agent: childAgent, turn: 1, signal: undefined })
    const stopPayload = JSON.parse((await readFile(stopLog, 'utf8')).trim().split('\n').at(-1))
    const transcriptEntries = (await readFile(stopPayload.agent_transcript_path, 'utf8'))
      .trim().split('\n').map((line) => JSON.parse(line))
    const firstTurnContext = transcriptEntries.find((entry) =>
      entry.type === 'turn_context' && entry.payload?.turn_id === startPayload.turn_id)
      ?? transcriptEntries.find((entry) => entry.type === 'turn_context')
    assert.equal(startPayload.turn_id, promptPayload.turn_id)
    assert.equal(startPayload.turn_id, stopPayload.turn_id)
    assert.equal(startPayload.turn_id, firstTurnContext?.payload?.turn_id)
    assert.equal(promptPayload.agent_id, 'child-turn-id')
    assert.equal(stopPayload.agent_id, 'child-turn-id')
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('token-budget reset runs PreCompact, PostCompact, SessionStart(compact), then UserPromptSubmit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-token-budget-order-'))
  const previous = process.env.CODEX_HOME
  resetTokenBudgetRuntime()
  try {
    const home = join(dir, 'home')
    await mkdir(home, { recursive: true })
    const log = join(dir, 'tb-order.jsonl')
    const appendName = (name) => `printf '${name}\\n' >> ${JSON.stringify(log)}; printf '{}'`
    const sessionStartCommand = `cat >> ${JSON.stringify(log)}; printf '\\n' >> ${JSON.stringify(log)}; printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"TB-COMPACT-CTX"}}'`
    const userPromptCommand = `cat >> ${JSON.stringify(log)}; printf '\\n' >> ${JSON.stringify(log)}; printf '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"TB-USER-CTX"}}'`
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        PreCompact: [{ hooks: [{ type: 'command', command: appendName('PreCompact') }] }],
        PostCompact: [{ hooks: [{ type: 'command', command: appendName('PostCompact') }] }],
        SessionStart: [{ matcher: 'compact', hooks: [{ type: 'command', command: sessionStartCommand }] }],
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: userPromptCommand }] }],
      },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const events = []
    const eventBySeq = new Map()
    const nodes = []
    let nextSeq = 0
    const append = (type, data, options = {}) => {
      const event = {
        seq: nextSeq++,
        type,
        data,
        ...(options.surfaceOp === undefined ? {} : { surfaceOp: options.surfaceOp }),
        ...(options.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: options.sourceEventSeqs }),
      }
      events.push(event)
      eventBySeq.set(event.seq, event)
      if (options.surfaceOp === 'append') nodes.push(event.seq)
      else if (options.surfaceOp?.op === 'replace') {
        const start = nodes.indexOf(options.surfaceOp.startSeq)
        const end = nodes.indexOf(options.surfaceOp.endSeq)
        if (start !== -1 && end !== -1 && end >= start) nodes.splice(start, end - start + 1, event.seq)
      }
      return event
    }
    const session = {
      id: 'sess-tb-order',
      header: { id: 'sess-tb-order', cwd: dir, origin: 'user' },
      surface: { nodes },
      append,
      eventAt: (seq) => eventBySeq.get(seq),
      snapshotEvents: () => events,
      deriveEventMessage: (event) => {
        if (event === undefined) return undefined
        if (event.type === 'system/message') return event.data?.message
        if (event.type === 'assistant/message') return event.data?.message
        if (event.type === 'user/message') {
          return {
            id: event.data?.id,
            role: event.data?.role ?? 'user',
            source: event.data?.source,
            content: event.data?.content ?? [],
          }
        }
        return undefined
      },
      deriveMessages: () => nodes
        .map((seq) => session.deriveEventMessage(eventBySeq.get(seq)))
        .filter((message) => message !== undefined),
      requestHeader: () => ({
        config: { provider: 'codex-replica', model: 'gpt-5.5', reasoningEffort: 'high' },
        tools: [],
      }),
    }
    const agent = {
      id: 'sess-tb-order',
      options: { model: 'gpt-5.5' },
      model: { current: () => ({ provider: 'codex-replica', model: 'gpt-5.5', reasoningEffort: 'high' }) },
      session,
      async runMaintenance(task) { return task(new AbortController().signal) },
      inject() {},
      steer() {},
    }
    const handlers = new Map()
    const ctx = {
      tools: {
        register() { return () => {} },
        getAll() { return [] },
        get() { return undefined },
      },
      effect(callback) { return callback() },
      on(event, handler) {
        if (!handlers.has(event)) handlers.set(event, [])
        handlers.get(event).push(handler)
        return () => {}
      },
      get(name) {
        if (name === 'sessions') return { get: (id) => (String(id) === session.id ? session : undefined) }
        if (name === 'agents') return { get: () => undefined, list: () => [agent] }
        return undefined
      },
      workingDirectory: { async ensure() { return dir } },
    }
    await applyHostPlugin(ctx, {
      codexHome: home,
      hooksEnabled: true,
      hooksBypassTrust: true,
      hookOutputDir: join(dir, 'outputs'),
      includeDshSkills: false,
      environmentTimezone: 'UTC',
      tokenBudget: normalizeTokenBudgetConfig({ enabled: true }),
    })
    session.append('system/message', {
      message: { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
    }, { surfaceOp: 'append' })
    const runPreStep = async (text) => {
      const user = {
        id: `u-${text}`,
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text }],
      }
      const payload = {
        agent,
        messages: [user],
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
        modelSelection: { provider: 'codex-replica', model: 'gpt-5.5', reasoningEffort: 'high' },
      }
      const preStepHandlers = handlers.get('agent/pre-step') ?? []
      let cursor = 0
      const next = () => {
        const handler = preStepHandlers[cursor++]
        if (handler === undefined) return Promise.resolve({ kind: 'enter', messages: payload.messages })
        return handler(payload, next)
      }
      const result = await next()
      if (result.kind === 'enter') {
        for (const message of result.messages) {
          session.append('user/message', message, { surfaceOp: 'append' })
        }
      }
      return result
    }
    const first = await runPreStep('FIRST-PROMPT')
    assert.equal(first.kind, 'enter')
    await writeFile(log, '', 'utf8')
    requestNewContextWindow('sess-tb-order')
    const second = await runPreStep('AFTER-AUTO-RESET')
    assert.equal(second.kind, 'enter')
    const entries = (await readFile(log, 'utf8')).trim().split('\n').map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return line
      }
    })
    const names = entries.map((entry) => (typeof entry === 'string' ? entry : entry.hook_event_name))
    assert.deepEqual(names, ['PreCompact', 'PostCompact', 'SessionStart', 'UserPromptSubmit'])
    const sessionStartPayload = entries[2]
    assert.equal(sessionStartPayload.source, 'compact')
    const promptPayload = entries[3]
    assert.equal(promptPayload.prompt, 'AFTER-AUTO-RESET')
    const contexts = (second.messages ?? [])
      .filter((message) => message?.source?.kind === 'codex-hook')
      .flatMap((message) => message.content.map((part) => part.text))
      .join('\n')
    assert.match(contexts, /TB-USER-CTX/)
  } finally {
    resetTokenBudgetRuntime()
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})
