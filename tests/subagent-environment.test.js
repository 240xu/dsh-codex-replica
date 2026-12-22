import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function contextText(message) {
  return message.content.map((part) => part.text ?? '').join('\n')
}

function createHarness(cwdRef, model) {
  const listeners = new Map()
  const ctx = {
    on(event, handler) { listeners.set(event, handler) },
    workingDirectory: { async ensure() { return cwdRef.current } },
    get() { return undefined },
  }
  const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
  return { listeners, ctx, state, model }
}

function agentFor(id, sessionId, model) {
  return {
    id,
    session: {
      id: sessionId,
      header: { origin: 'user', config: { model } },
      snapshotEvents: () => [],
    },
  }
}

test('V2 environment context renders direct live subagents in official sorted format', async () => {
  const { registerContext } = await import('../src/context.js')
  const { rememberSubagentPath, resetSubagentPaths } = await import('../src/subagent-paths.js')
  resetSubagentPaths()
  const dir = await mkdtemp(join(tmpdir(), 'codex-subagents-env-'))
  try {
    rememberSubagentPath('root-v2', { taskPath: '/root', rootId: 'root-v2', name: 'root' })
    rememberSubagentPath('worker-child', {
      taskPath: '/root/worker',
      parentPath: '/root',
      rootId: 'root-v2',
      name: 'worker',
      nickname: 'Atlas',
      reference: 'child-1',
    })
    rememberSubagentPath('deep-grandchild', {
      taskPath: '/root/worker/deep',
      parentPath: '/root/worker',
      rootId: 'root-v2',
      name: 'deep',
      nickname: 'Hypatia',
      reference: 'child-2',
    })
    const harness = createHarness({ current: dir }, 'gpt-6.3-astra')
    registerContext(harness.ctx, harness.state)
    const agent = agentFor('root-v2', 'root-session-v2', 'gpt-6.3-astra')
    const result = await harness.listeners.get('agent/pre-step')(
      { agent, modelSelection: { provider: 'codex-replica' }, messages: [], signal: undefined },
      async () => ({
        kind: 'enter',
        messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
      }),
    )
    const context = result.messages.find((message) => message.source?.kind === 'codex-context')
    assert.ok(context)
    const text = contextText(context)
    assert.match(text, /  <subagents>\n    <agent name="\/root\/worker" \/>\n  <\/subagents>\n<\/environment_context>$/)
    assert.doesNotMatch(text, /deep/)
  } finally {
    resetSubagentPaths()
    await rm(dir, { recursive: true, force: true })
  }
})

test('V1 environment context renders legacy subagent references with nicknames', async () => {
  const { registerContext } = await import('../src/context.js')
  const { rememberSubagentPath, resetSubagentPaths } = await import('../src/subagent-paths.js')
  resetSubagentPaths()
  const dir = await mkdtemp(join(tmpdir(), 'codex-subagents-v1-'))
  try {
    rememberSubagentPath('root-v1', { taskPath: '/root', rootId: 'root-v1', name: 'root' })
    rememberSubagentPath('child-session-v1', {
      parentPath: '/root',
      rootId: 'root-v1',
      name: 'agent-1',
      nickname: 'Atlas',
      reference: 'child-thread-1',
    })
    const harness = createHarness({ current: dir }, 'gpt-5.5')
    registerContext(harness.ctx, harness.state)
    const agent = agentFor('root-v1', 'root-session-v1', 'gpt-5.5')
    const result = await harness.listeners.get('agent/pre-step')(
      { agent, modelSelection: { provider: 'codex-replica' }, messages: [], signal: undefined },
      async () => ({
        kind: 'enter',
        messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
      }),
    )
    const context = result.messages.find((message) => message.source?.kind === 'codex-context')
    assert.ok(context)
    assert.match(contextText(context), /  <subagents>\n    - child-thread-1: Atlas\n  <\/subagents>\n<\/environment_context>$/)
    const childAgent = agentFor('child-session-v1', 'child-session-v1', 'gpt-5.5')
    childAgent.session.header.origin = 'subagent'
    const childResult = await harness.listeners.get('agent/pre-step')(
      { agent: childAgent, modelSelection: { provider: 'codex-replica' }, messages: [], signal: undefined },
      async () => ({
        kind: 'enter',
        messages: [{ id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'child' }] }],
      }),
    )
    const childContext = childResult.messages.find((message) => message.source?.kind === 'codex-context')
    assert.ok(childContext)
    assert.doesNotMatch(contextText(childContext), /<subagents>/)
  } finally {
    resetSubagentPaths()
    await rm(dir, { recursive: true, force: true })
  }
})

test('subagent-only changes do not trigger an environment diff, but env changes include the current subagents block', async () => {
  const { registerContext } = await import('../src/context.js')
  const { rememberSubagentPath, resetSubagentPaths } = await import('../src/subagent-paths.js')
  resetSubagentPaths()
  const dir = await mkdtemp(join(tmpdir(), 'codex-subagents-diff-'))
  const dir2 = await mkdtemp(join(tmpdir(), 'codex-subagents-diff2-'))
  try {
    const harness = createHarness({ current: dir }, 'gpt-6.3-astra')
    registerContext(harness.ctx, harness.state)
    const agent = agentFor('root-diff', 'root-session-diff', 'gpt-6.3-astra')
    rememberSubagentPath('root-diff', { taskPath: '/root', rootId: 'root-diff', name: 'root' })
    const run = async () => harness.listeners.get('agent/pre-step')(
      { agent, modelSelection: { provider: 'codex-replica' }, messages: [], signal: undefined },
      async () => ({
        kind: 'enter',
        messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
      }),
    )
    await run()
    rememberSubagentPath('worker-diff', {
      taskPath: '/root/worker',
      parentPath: '/root',
      rootId: 'root-diff',
      name: 'worker',
      nickname: 'Atlas',
      reference: 'child-1',
    })
    const unchanged = await run()
    assert.equal(unchanged.messages.some((message) => message.source?.kind === 'codex-context'), false)
    harness.ctx.workingDirectory.ensure = async () => dir2
    const changed = await run()
    const update = changed.messages.find((message) => message.source?.kind === 'codex-context')
    assert.ok(update)
    const text = contextText(update)
    assert.match(text, /<cwd>/)
    assert.match(text, /  <subagents>\n    <agent name="\/root\/worker" \/>\n  <\/subagents>\n<\/environment_context>$/)
  } finally {
    resetSubagentPaths()
    await rm(dir, { recursive: true, force: true })
    await rm(dir2, { recursive: true, force: true })
  }
})

test('a child with an empty environment grant renders the no-environment context', async () => {
  const { registerContext } = await import('../src/context.js')
  const { rememberSubagentPath, resetSubagentPaths } = await import('../src/subagent-paths.js')
  resetSubagentPaths()
  const dir = await mkdtemp(join(tmpdir(), 'codex-no-environment-'))
  try {
    rememberSubagentPath('root-no-env', { taskPath: '/root', rootId: 'root-no-env', name: 'root' })
    rememberSubagentPath('child-no-env', {
      taskPath: '/root/worker',
      parentPath: '/root',
      rootId: 'root-no-env',
      name: 'worker',
      nickname: 'Atlas',
      reference: 'child-1',
      environmentIds: [],
    })
    const harness = createHarness({ current: dir }, 'gpt-6.3-astra')
    registerContext(harness.ctx, harness.state)
    const agent = agentFor('child-no-env', 'child-session-no-env', 'gpt-6.3-astra')
    agent.session.header.origin = 'subagent'
    const result = await harness.listeners.get('agent/pre-step')(
      { agent, modelSelection: { provider: 'codex-replica' }, messages: [], signal: undefined },
      async () => ({
        kind: 'enter',
        messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
      }),
    )
    const context = result.messages.find((message) => message.source?.kind === 'codex-context')
    assert.ok(context)
    const text = contextText(context)
    assert.match(text, /^<environment_context>\n  <current_date>\d{4}-\d{2}-\d{2}<\/current_date>\n  <timezone>[^<]+<\/timezone>\n<\/environment_context>$/)
    assert.doesNotMatch(text, /<cwd>|<shell>|<filesystem>|<environments>/)
  } finally {
    resetSubagentPaths()
    await rm(dir, { recursive: true, force: true })
  }
})
