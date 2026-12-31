import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  parseOfficialHookStatesToml,
  registerHooks,
  runModelRequestHook,
  runSubagentStartHook,
} from '../src/hooks.js'

const ALL_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PermissionRequest',
  'Stop',
  'SubagentStart',
  'SubagentStop',
  'SessionEnd',
  'PreCompact',
  'Interrupt',
]

const sleep = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms))

async function writeHookHome(dir, events = ALL_EVENTS) {
  const home = join(dir, 'home')
  await mkdir(home, { recursive: true })
  const log = join(dir, 'hooks.log')
  const hooks = { hooks: {} }
  for (const event of events) {
    hooks.hooks[event] = [{
      hooks: [{ type: 'command', command: `echo ${event} >> ${JSON.stringify(log)}` }],
    }]
  }
  await writeFile(join(home, 'hooks.json'), JSON.stringify(hooks), 'utf8')
  return { home, log }
}

async function readLog(path) {
  try {
    return (await readFile(path, 'utf8')).split(/\r?\n/).filter(Boolean)
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
}

function makeSession(id, header, events = []) {
  return { id, header, snapshotEvents: () => events, append() {} }
}

function makeAgent(session, id = 'agent-1') {
  return {
    id,
    session,
    model: { current: () => ({ model: 'gpt-5.5' }) },
    inject() {},
    steer() {},
  }
}

function makeCtx(dir, options = {}) {
  const agents = options.agents ?? []
  const sessions = options.sessions ?? new Map()
  const listeners = new Map()
  const ctx = {
    on(event, handler) { listeners.set(event, handler) },
    workingDirectory: { async ensure() { return dir } },
    get(name) {
      if (name === 'sessions') return { get: (id) => sessions.get(String(id)) }
      if (name === 'agents') return { list: () => agents, get: (id) => agents.find((candidate) => candidate.id === id) }
      return undefined
    },
    effect() {},
  }
  return { ctx, listeners }
}

async function withCodexHome(dir, fn) {
  const previous = process.env.CODEX_HOME
  const { home, log } = await writeHookHome(dir)
  process.env.CODEX_HOME = home
  try {
    return await fn({ home, log })
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
  }
}

async function dispatchSeams(ctx, listeners, session, agent, log) {
  await listeners.get('agent/created')({ agent, source: 'startup', signal: undefined })
  await listeners.get('agent/pre-step')({
    agent,
    turn: 1,
    signal: undefined,
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }],
  }, async () => ({ kind: 'enter', messages: [] }))
  await listeners.get('tools/pre-execute')(
    { name: 'exec_command', arguments: { cmd: 'ls' }, callId: 'call-1', agent, signal: undefined },
    async () => ({ kind: 'allow' }),
  )
  await listeners.get('tools/post-execute')(
    { name: 'exec_command', arguments: { cmd: 'ls' }, callId: 'call-1', agent, signal: undefined },
    { content: [{ type: 'text', text: 'ok' }] },
    async () => ({ kind: 'accept' }),
  )
  let nextCalled = false
  const approval = await listeners.get('approval/request')(
    { agent, callId: 'call-1', toolName: 'exec_command', signal: undefined },
    () => { nextCalled = true; return 'next' },
  )
  assert.equal(approval, 'next')
  assert.equal(nextCalled, true)
  await listeners.get('agent/turn-stopping')({ agent, turn: 1, signal: undefined })
  await listeners.get('session/event')(session, { type: 'compaction/start', data: { compactionId: 'compact-1', turn: 1 } })
  await listeners.get('session/event')(session, {
    type: 'turn/end',
    data: { reason: { kind: 'aborted', reason: { kind: 'user' } }, turn: 1 },
  })
  await sleep()
  return readLog(log)
}

test('hooks skip a session whose selection event chooses a non-Codex preset when the header is unset', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'r8-hooks-scope-'))
  try {
    await withCodexHome(dir, async ({ log }) => {
      const session = makeSession('selected-standard', { cwd: dir }, [
        { type: 'agent-preset/selected', data: { agentPreset: 'standard' } },
      ])
      const agent = makeAgent(session)
      const { ctx, listeners } = makeCtx(dir, { agents: [agent], sessions: new Map([[session.id, session]]) })
      registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'out') })
      const ran = await dispatchSeams(ctx, listeners, session, agent, log)
      assert.deepEqual(ran, [])
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('hooks honor a standard selection event over a stale Codex header', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'r8-hooks-scope-'))
  try {
    await withCodexHome(dir, async ({ log }) => {
      const session = makeSession('stale-codex-header', { cwd: dir, agentPreset: 'codex' }, [
        { type: 'agent-preset/selected', data: { agentPreset: 'standard' } },
      ])
      const agent = makeAgent(session)
      const { ctx, listeners } = makeCtx(dir, { agents: [agent], sessions: new Map([[session.id, session]]) })
      registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'out') })
      const ran = await dispatchSeams(ctx, listeners, session, agent, log)
      assert.deepEqual(ran, [])
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('hooks run when a selection event switches a session to the Codex preset', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'r8-hooks-scope-'))
  try {
    await withCodexHome(dir, async ({ log }) => {
      const session = makeSession('switched-to-codex', { cwd: dir, agentPreset: 'standard' }, [
        { type: 'agent-preset/selected', data: { agentPreset: 'codex' } },
      ])
      const agent = makeAgent(session)
      const { ctx, listeners } = makeCtx(dir, { agents: [agent], sessions: new Map([[session.id, session]]) })
      registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'out') })
      const ran = await dispatchSeams(ctx, listeners, session, agent, log)
      assert.equal(ran.includes('SessionStart'), true)
      assert.equal(ran.includes('UserPromptSubmit'), true)
      assert.equal(ran.includes('PreToolUse'), true)
      assert.equal(ran.includes('PostToolUse'), true)
      assert.equal(ran.includes('PermissionRequest'), true)
      assert.equal(ran.includes('Stop'), true)
      assert.equal(ran.includes('PreCompact'), true)
      assert.equal(ran.includes('Interrupt'), true)
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('hooks still run for legacy sessions without a recorded preset', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'r8-hooks-scope-'))
  try {
    await withCodexHome(dir, async ({ log }) => {
      const session = makeSession('legacy-session', { cwd: dir }, [])
      const agent = makeAgent(session)
      const { ctx, listeners } = makeCtx(dir, { agents: [agent], sessions: new Map([[session.id, session]]) })
      registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'out') })
      await listeners.get('agent/created')({ agent, source: 'startup', signal: undefined })
      await listeners.get('tools/pre-execute')(
        { name: 'exec_command', arguments: { cmd: 'ls' }, callId: 'call-1', agent, signal: undefined },
        async () => ({ kind: 'allow' }),
      )
      await sleep()
      assert.deepEqual(await readLog(log), ['SessionStart', 'PreToolUse'])
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('subagent/end skips hooks when the parent selection event chooses a non-Codex preset', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'r8-hooks-scope-'))
  try {
    const home = join(dir, 'home')
    await mkdir(home, { recursive: true })
    const log = join(dir, 'hooks.log')
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: { SubagentStop: [{ hooks: [{ type: 'command', command: `echo SubagentStop >> ${JSON.stringify(log)}` }] }] },
    }), 'utf8')
    const previous = process.env.CODEX_HOME
    process.env.CODEX_HOME = home
    try {
      const parentSession = makeSession('parent-standard', { cwd: dir }, [
        { type: 'agent-preset/selected', data: { agentPreset: 'standard' } },
      ])
      const childSession = makeSession('child-1', { cwd: dir, agentPreset: 'codex', origin: 'subagent', parentSession: parentSession.id })
      const childAgent = makeAgent(childSession, 'child-1')
      const { ctx, listeners } = makeCtx(dir, {
        agents: [childAgent],
        sessions: new Map([[parentSession.id, parentSession], [childSession.id, childSession]]),
      })
      registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'out') })
      await listeners.get('subagent/end')({
        local: false,
        id: childSession.id,
        parentSessionId: parentSession.id,
        lastAssistantMessage: 'done',
      })
      await sleep()
      assert.deepEqual(await readLog(log), [])
    } finally {
      if (previous === undefined) delete process.env.CODEX_HOME
      else process.env.CODEX_HOME = previous
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('SessionEnd hooks skip non-Codex sessions and still run for Codex sessions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'r8-hooks-scope-'))
  try {
    await withCodexHome(dir, async ({ log }) => {
      const standardSession = makeSession('session-end-standard', { cwd: dir, agentPreset: 'standard' })
      const selectedStandard = makeSession('session-end-selected', { cwd: dir }, [
        { type: 'agent-preset/selected', data: { agentPreset: 'standard' } },
      ])
      const codexSession = makeSession('session-end-codex', { cwd: dir, agentPreset: 'codex' })
      const standardAgent = makeAgent(standardSession, 'standard-agent')
      const selectedAgent = makeAgent(selectedStandard, 'selected-agent')
      const codexAgent = makeAgent(codexSession, 'codex-agent')
      const { ctx, listeners } = makeCtx(dir, {
        agents: [standardAgent, selectedAgent, codexAgent],
        sessions: new Map([
          [standardSession.id, standardSession],
          [selectedStandard.id, selectedStandard],
          [codexSession.id, codexSession],
        ]),
      })
      registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'out') })
      await listeners.get('agent/disposed')({ agent: standardAgent })
      await listeners.get('agent/disposed')({ agent: selectedAgent })
      await sleep()
      assert.deepEqual(await readLog(log), [])
      await listeners.get('agent/disposed')({ agent: codexAgent })
      await sleep()
      assert.deepEqual(await readLog(log), ['SessionEnd'])
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('SubagentStart hooks skip non-Codex parents and still run for Codex parents', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'r8-hooks-scope-'))
  try {
    const home = join(dir, 'home')
    await mkdir(home, { recursive: true })
    const log = join(dir, 'hooks.log')
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: { SubagentStart: [{ hooks: [{ type: 'command', command: `echo SubagentStart >> ${JSON.stringify(log)}` }] }] },
    }), 'utf8')
    const previous = process.env.CODEX_HOME
    process.env.CODEX_HOME = home
    try {
      const { ctx } = makeCtx(dir)
      const standardParent = makeAgent(makeSession('parent-standard', { cwd: dir, agentPreset: 'standard' }), 'parent-standard')
      await runSubagentStartHook(ctx, standardParent, 'child-standard', dir, undefined, {
        bypassHookTrust: true,
        hookOutputDir: join(dir, 'out'),
      })
      await sleep()
      assert.deepEqual(await readLog(log), [])
      const codexParent = makeAgent(makeSession('parent-codex', { cwd: dir, agentPreset: 'codex' }), 'parent-codex')
      await runSubagentStartHook(ctx, codexParent, 'child-codex', dir, undefined, {
        bypassHookTrust: true,
        hookOutputDir: join(dir, 'out'),
      })
      await sleep()
      assert.deepEqual(await readLog(log), ['SubagentStart'])
    } finally {
      if (previous === undefined) delete process.env.CODEX_HOME
      else process.env.CODEX_HOME = previous
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ModelRequest hooks skip non-Codex sessions and still run for Codex sessions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'r8-hooks-scope-'))
  try {
    const home = join(dir, 'home')
    await mkdir(home, { recursive: true })
    const log = join(dir, 'hooks.log')
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: { PreModelRequest: [{ hooks: [{ type: 'command', command: `echo PreModelRequest >> ${JSON.stringify(log)}` }] }] },
    }), 'utf8')
    const previous = process.env.CODEX_HOME
    process.env.CODEX_HOME = home
    try {
      const { ctx } = makeCtx(dir)
      const standardSession = makeSession('model-standard', { cwd: dir, agentPreset: 'standard' })
      const codexSession = makeSession('model-codex', { cwd: dir, agentPreset: 'codex' })
      await runModelRequestHook(ctx, {
        event: 'PreModelRequest', sessionId: standardSession.id, cwd: dir, model: 'gpt-5.5',
      }, {
        bypassHookTrust: true, hookOutputDir: join(dir, 'out'), session: standardSession,
      })
      await sleep()
      assert.deepEqual(await readLog(log), [])
      await runModelRequestHook(ctx, {
        event: 'PreModelRequest', sessionId: codexSession.id, cwd: dir, model: 'gpt-5.5',
      }, {
        bypassHookTrust: true, hookOutputDir: join(dir, 'out'), session: codexSession,
      })
      await sleep()
      assert.deepEqual(await readLog(log), ['PreModelRequest'])
    } finally {
      if (previous === undefined) delete process.env.CODEX_HOME
      else process.env.CODEX_HOME = previous
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('official hook state parser rejects prototype-polluting keys while keeping valid states', () => {
  const states = parseOfficialHookStatesToml([
    '[hooks.state.__proto__]',
    'enabled = true',
    '[hooks.state."__proto__"]',
    'trusted_hash = "h"',
    "[hooks.state.'__proto__']",
    'enabled = true',
    '[hooks.state.constructor]',
    'enabled = false',
    '[hooks.state.prototype]',
    'enabled = true',
    '[hooks.state."\\u005f\\u005fproto\\u005f\\u005f"]',
    'enabled = true',
    '[hooks.state]',
    '__proto__ = { enabled = true, trusted_hash = "x" }',
    'constructor = { enabled = true }',
    '[hooks]',
    'state.__proto__ = { enabled = true }',
    '[hooks.state."file:/legit:pre_tool_use:0:0"]',
    'enabled = false',
    'trusted_hash = "legit-hash"',
  ].join('\n'))
  assert.equal(Object.getPrototypeOf(states), Object.prototype)
  assert.equal(Object.hasOwn(states, '__proto__'), false)
  assert.equal(Object.hasOwn(states, 'constructor'), false)
  assert.equal(Object.hasOwn(states, 'prototype'), false)
  assert.equal(states.enabled, undefined)
  assert.equal(states.trustedHash, undefined)
  assert.equal(({}).enabled, undefined)
  assert.deepEqual(Object.keys(states), ['file:/legit:pre_tool_use:0:0'])
  assert.deepEqual(states['file:/legit:pre_tool_use:0:0'], {
    enabled: false,
    trustedHash: 'legit-hash',
  })
})
