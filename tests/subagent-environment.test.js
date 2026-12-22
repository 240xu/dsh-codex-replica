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

test('parentModelFromAgent reads real DSH AgentModel handles and never returns the handle object', async () => {
  const { parentModelFromAgent } = await import('../src/agent-models.js')
  const modelHandle = {
    provider: 'codex-replica',
    current() {
      return { provider: 'codex-replica', model: 'gpt-6.3-astra' }
    },
  }
  assert.equal(parentModelFromAgent({
    id: 'real-model-agent',
    model: modelHandle,
    session: {
      id: 'real-model-session',
      header: { origin: 'user' },
      requestHeader: () => ({ config: { provider: 'codex-replica', model: 'gpt-6.3-astra' } }),
    },
  }), 'gpt-6.3-astra')
  assert.equal(parentModelFromAgent({ model: modelHandle, session: { header: {} } }), 'gpt-6.3-astra')
  assert.equal(parentModelFromAgent({ model: {}, session: { header: {} } }), undefined)
  assert.equal(parentModelFromAgent({
    model: {},
    session: { header: {}, requestHeader: () => ({ config: { model: 'gpt-6.2-sol' } }) },
  }), 'gpt-6.2-sol')
  assert.equal(parentModelFromAgent({
    model: {},
    session: { header: { config: { model: 'gpt-6.2-astra' } } },
  }), 'gpt-6.2-astra')
  assert.equal(parentModelFromAgent({
    model: {},
    session: { header: {}, model: 'gpt-6-sol' },
  }), 'gpt-6-sol')
  assert.equal(parentModelFromAgent({
    model: {},
    options: { model: 'gpt-6-luna' },
    session: { header: {} },
  }), 'gpt-6-luna')
  assert.equal(parentModelFromAgent({ model: 'gpt-6.1-sol', session: {} }), 'gpt-6.1-sol')
})

test('real DSH AgentModel V2 sessions render direct subagents without a forged header.config.model', async () => {
  const { registerContext } = await import('../src/context.js')
  const { rememberSubagentPath, resetSubagentPaths } = await import('../src/subagent-paths.js')
  resetSubagentPaths()
  const dir = await mkdtemp(join(tmpdir(), 'codex-subagents-real-model-'))
  try {
    rememberSubagentPath('real-root-agent', { taskPath: '/root', rootId: 'real-root-agent', name: 'root' })
    rememberSubagentPath('real-root-session', { taskPath: '/root', rootId: 'real-root-agent', name: 'root' })
    rememberSubagentPath('real-worker', {
      taskPath: '/root/worker',
      parentPath: '/root',
      rootId: 'real-root-agent',
      name: 'worker',
      nickname: 'Atlas',
      reference: 'child-1',
    })
    const harness = createHarness({ current: dir })
    registerContext(harness.ctx, harness.state)
    const agent = {
      id: 'real-root-agent',
      model: { current: () => ({ provider: 'codex-replica', model: 'gpt-6.3-astra' }) },
      session: {
        id: 'real-root-session',
        header: { origin: 'user' },
        snapshotEvents: () => [],
        requestHeader: () => ({ config: { provider: 'codex-replica', model: 'gpt-6.3-astra' } }),
      },
    }
    const result = await harness.listeners.get('agent/pre-step')(
      { agent, messages: [], signal: undefined },
      async () => ({
        kind: 'enter',
        messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
      }),
    )
    const context = result.messages.find((message) => message.source?.kind === 'codex-context')
    assert.ok(context)
    assert.match(contextText(context), /  <subagents>\n    <agent name="\/root\/worker" \/>\n  <\/subagents>\n<\/environment_context>$/)
  } finally {
    resetSubagentPaths()
    await rm(dir, { recursive: true, force: true })
  }
})

test('V2 subagent lists are isolated by rootId and session aliases across dual roots', async () => {
  const { registerContext } = await import('../src/context.js')
  const { rememberSubagentPath, resetSubagentPaths } = await import('../src/subagent-paths.js')
  resetSubagentPaths()
  const dir = await mkdtemp(join(tmpdir(), 'codex-subagents-roots-'))
  try {
    rememberSubagentPath('root-a', { taskPath: '/root', rootId: 'root-a', name: 'root' })
    rememberSubagentPath('root-a-session', { taskPath: '/root', rootId: 'root-a', name: 'root' })
    rememberSubagentPath('child-a', {
      taskPath: '/root/alpha',
      parentPath: '/root',
      rootId: 'root-a',
      name: 'alpha',
      nickname: 'Atlas',
      reference: 'child-a-ref',
    })
    rememberSubagentPath('root-b', { taskPath: '/root', rootId: 'root-b', name: 'root' })
    rememberSubagentPath('child-b', {
      taskPath: '/root/beta',
      parentPath: '/root',
      rootId: 'root-b',
      name: 'beta',
      nickname: 'Babbage',
      reference: 'child-b-ref',
    })
    rememberSubagentPath('child-a-shared', {
      taskPath: '/root/shared',
      parentPath: '/root',
      rootId: 'root-a',
      name: 'shared',
      nickname: 'A-shared',
      reference: 'a-shared',
    })
    rememberSubagentPath('child-b-shared', {
      taskPath: '/root/shared',
      parentPath: '/root',
      rootId: 'root-b',
      name: 'shared',
      nickname: 'B-shared',
      reference: 'b-shared',
    })
    const harness = createHarness({ current: dir })
    registerContext(harness.ctx, harness.state)
    const run = async (agent) => {
      const result = await harness.listeners.get('agent/pre-step')(
        { agent, messages: [], signal: undefined },
        async () => ({
          kind: 'enter',
          messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
        }),
      )
      return contextText(result.messages.find((message) => message.source?.kind === 'codex-context'))
    }
    const rootA = await run({
      id: 'root-a',
      model: { current: () => ({ provider: 'codex-replica', model: 'gpt-6.3-astra' }) },
      session: { id: 'root-a-session', header: { origin: 'user' }, snapshotEvents: () => [] },
    })
    assert.match(rootA, /<agent name="\/root\/alpha" \/>/)
    assert.match(rootA, /<agent name="\/root\/shared" \/>/)
    assert.doesNotMatch(rootA, /\/root\/beta/)
    assert.equal((rootA.match(/<agent name="\/root\/shared" \/>/g) ?? []).length, 1)

    const rootB = await run({
      id: 'root-b',
      model: { current: () => ({ provider: 'codex-replica', model: 'gpt-6.3-astra' }) },
      session: { id: 'root-b-session', header: { origin: 'user' }, snapshotEvents: () => [] },
    })
    assert.match(rootB, /<agent name="\/root\/beta" \/>/)
    assert.match(rootB, /<agent name="\/root\/shared" \/>/)
    assert.doesNotMatch(rootB, /\/root\/alpha/)
    // An unregistered new root must not inherit any old /root entries.
    const rootC = await run({
      id: 'root-c',
      model: { current: () => ({ provider: 'codex-replica', model: 'gpt-6.3-astra' }) },
      session: { id: 'root-c-session', header: { origin: 'user' }, snapshotEvents: () => [] },
    })
    assert.doesNotMatch(rootC, /<subagents>/)
  } finally {
    resetSubagentPaths()
    await rm(dir, { recursive: true, force: true })
  }
})

test('V1 subagent lists are isolated by rootId and survive root/session aliases', async () => {
  const { registerContext } = await import('../src/context.js')
  const { rememberSubagentPath, resetSubagentPaths } = await import('../src/subagent-paths.js')
  resetSubagentPaths()
  const dir = await mkdtemp(join(tmpdir(), 'codex-subagents-v1-roots-'))
  try {
    rememberSubagentPath('root-one', { taskPath: '/root', rootId: 'root-one', name: 'root' })
    rememberSubagentPath('child-one', {
      parentPath: '/root',
      rootId: 'root-one',
      name: 'agent-1',
      nickname: 'Atlas',
      reference: 'one-ref',
    })
    rememberSubagentPath('root-two', { taskPath: '/root', rootId: 'root-two', name: 'root' })
    rememberSubagentPath('child-two', {
      parentPath: '/root',
      rootId: 'root-two',
      name: 'agent-2',
      nickname: 'Babbage',
      reference: 'two-ref',
    })
    // Legacy disk entries without rootId must never be inherited by another root.
    rememberSubagentPath('legacy-child', {
      parentPath: '/root',
      name: 'legacy',
      nickname: 'Legacy',
      reference: 'legacy-ref',
    })
    const harness = createHarness({ current: dir })
    registerContext(harness.ctx, harness.state)
    const run = async (agent) => {
      const result = await harness.listeners.get('agent/pre-step')(
        { agent, messages: [], signal: undefined },
        async () => ({
          kind: 'enter',
          messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
        }),
      )
      return contextText(result.messages.find((message) => message.source?.kind === 'codex-context'))
    }
    const rootOneText = await run({
      id: 'root-one',
      model: { current: () => ({ provider: 'codex-replica', model: 'gpt-5.5' }) },
      session: { id: 'root-one-session', header: { origin: 'user' }, snapshotEvents: () => [] },
    })
    assert.match(rootOneText, /- one-ref: Atlas/)
    assert.doesNotMatch(rootOneText, /two-ref|legacy-ref/)
    const rootTwoText = await run({
      id: 'root-two',
      model: { current: () => ({ provider: 'codex-replica', model: 'gpt-5.5' }) },
      session: { id: 'root-two-session', header: { origin: 'user' }, snapshotEvents: () => [] },
    })
    assert.match(rootTwoText, /- two-ref: Babbage/)
    assert.doesNotMatch(rootTwoText, /one-ref|legacy-ref/)
    const unregistered = await run({
      id: 'root-three',
      model: { current: () => ({ provider: 'codex-replica', model: 'gpt-5.5' }) },
      session: { id: 'root-three-session', header: { origin: 'user' }, snapshotEvents: () => [] },
    })
    assert.doesNotMatch(unregistered, /<subagents>/)
  } finally {
    resetSubagentPaths()
    await rm(dir, { recursive: true, force: true })
  }
})

test('disposed roots and path lookups are scoped to the current root', async () => {
  const {
    rememberSubagentPath,
    resetSubagentPaths,
    findSubagentPathByName,
    lookupSubagentPath,
    clearSubagentPathsForRoot,
  } = await import('../src/subagent-paths.js')
  resetSubagentPaths()
  try {
    rememberSubagentPath('root-a', { taskPath: '/root', rootId: 'root-a', name: 'root' })
    rememberSubagentPath('root-a-session', { taskPath: '/root', rootId: 'root-a', name: 'root' })
    rememberSubagentPath('worker-a', { taskPath: '/root/worker', parentPath: '/root', rootId: 'root-a', name: 'shared', reference: 'a-ref' })
    rememberSubagentPath('root-b', { taskPath: '/root', rootId: 'root-b', name: 'root' })
    rememberSubagentPath('worker-b', { taskPath: '/root/worker', parentPath: '/root', rootId: 'root-b', name: 'shared', reference: 'b-ref' })
    rememberSubagentPath('legacy', { parentPath: '/root', name: 'shared', reference: 'legacy-ref' })

    assert.equal(findSubagentPathByName('shared', 'root-a')?.id, 'worker-a')
    assert.equal(findSubagentPathByName('shared', 'root-a-session')?.id, 'worker-a')
    assert.equal(findSubagentPathByName('shared', 'root-b')?.id, 'worker-b')
    assert.equal(findSubagentPathByName('only-a', 'root-b'), undefined)
    assert.equal(findSubagentPathByName('shared', 'root-unknown'), undefined)
    assert.equal(findSubagentPathByName('shared', 'root-unknown')?.reference, undefined)
    assert.equal(findSubagentPathByName('shared')?.reference, 'a-ref')

    clearSubagentPathsForRoot('root-a', { persist: false })
    assert.equal(lookupSubagentPath('worker-a'), undefined)
    assert.equal(findSubagentPathByName('shared', 'root-a'), undefined)
    assert.equal(findSubagentPathByName('shared', 'root-b')?.id, 'worker-b')
  } finally {
    resetSubagentPaths()
  }
})

test('live-shaped subagent-paths.json disk data filters stale roots instead of leaking /root entries', async () => {
  const { writeFile, mkdir, rm } = await import('node:fs/promises')
  const stateDir = join(process.env.DSH_HOME, 'state', 'codex-replica')
  const stateFile = join(stateDir, 'subagent-paths.json')
  await mkdir(stateDir, { recursive: true })
  await writeFile(stateFile, JSON.stringify({
    'sess-root': { taskPath: '/root', rootId: 'sess-root', name: 'root' },
    'old-child': { taskName: 't1', taskPath: '/root/t1', parentPath: '/root', rootId: 'sess-root', name: 't1', nickname: 'Gibbs', reference: 'child-1' },
    sess: { taskPath: '/root', rootId: 'sess', name: 'root' },
    'new-child': { taskName: 't1', taskPath: '/root/t1', parentPath: '/root', rootId: 'sess', name: 'a', nickname: 'Dalton', reference: 'child-1' },
    'root-session2': { taskPath: '/root', rootId: 'root-session2', name: 'root' },
    'child-session-3': { taskName: 'worker', taskPath: '/root/worker', parentPath: '/root', rootId: 'root-session2', name: 'worker', nickname: 'Hilbert', reference: 'child-session-3' },
  }), 'utf8')
  try {
    const fresh = await import(`../src/subagent-paths.js?live-shape=${Date.now()}`)
    // Same task path under two roots resolves strictly by the caller's root.
    assert.equal(fresh.findSubagentPathByName('t1', 'sess')?.id, 'new-child')
    assert.equal(fresh.findSubagentPathByName('t1', 'sess-root')?.id, 'old-child')
    assert.equal(fresh.findSubagentPathByName('a', 'sess')?.id, 'new-child')
    assert.equal(fresh.findSubagentPathByName('t1', 'unregistered-root'), undefined)
    // A fresh unregistered root gets no roster, even though the disk file has many /root children.
    assert.equal(fresh.subagentRosterLines(['brand-new-agent', 'brand-new-session'], { multiAgentVersion: 'v2' }), undefined)
    // Registered roots still see their own V2 children only.
    assert.match(fresh.subagentRosterLines(['sess', 'sess'], { multiAgentVersion: 'v2' }) ?? '', /<agent name="\/root\/t1" \/>/)
    assert.match(fresh.subagentRosterLines(['root-session2', 'root-session2'], { multiAgentVersion: 'v2' }) ?? '', /<agent name="\/root\/worker" \/>/)
  } finally {
    await rm(stateFile, { force: true })
    await rm(stateDir, { recursive: true, force: true })
  }
})
