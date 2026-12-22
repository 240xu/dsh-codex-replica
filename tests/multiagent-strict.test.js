import test from 'node:test'
import assert from 'node:assert/strict'
import { registerTools } from '../src/tools.js'

const CHILD_ID = '88888888-8888-4888-8888-888888888888'

function makeResumedHarness({ pending = false } = {}) {
  const tools = new Map()
  const listeners = new Map()
  let disposedHandles = 0
  let disposedEvents = 0
  let resumedEventHandler
  let resumedLive = false
  const resumedAgent = {
    id: CHILD_ID,
    status: pending ? 'running' : 'idle',
    followup() {},
    steer() {},
    session: {
      id: CHILD_ID,
      header: { id: CHILD_ID, parentSession: 'parent-session', agentPreset: 'codex', origin: 'subagent', delegationDepth: 1 },
      snapshotEvents: () => [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'RESTORED-OK' }] } } }],
    },
    ctx: {
      on(event, handler) {
        if (event === 'session/event') resumedEventHandler = handler
        return () => { disposedEvents += 1 }
      },
    },
  }
  const snapshot = {
    session: { id: CHILD_ID, parentSession: 'parent-session', agentPreset: 'codex', origin: 'subagent', delegationDepth: 1 },
    events: [{ type: 'subagent/descriptor', data: { version: 3, mode: 'continuable', provider: 'spawn', label: 'task' } }],
  }
  const ctx = {
    tools: { register(definition) { tools.set(definition.name, definition); return () => {} }, getAll() { return [...tools.values()] } },
    on(event, handler) {
      const set = listeners.get(event) ?? new Set()
      set.add(handler)
      listeners.set(event, set)
      return () => set.delete(handler)
    },
    get(name) {
      if (name === 'subagents') {
        return {
          async resolveName(_agent, target) { return String(target) },
          interrupt() {},
          async sendMessage() { throw new Error('should not use sendMessage') },
          async startActivation() { throw new Error('not used') },
          async listDescendants() { return [] },
        }
      }
      if (name === 'agents') {
        return {
          get(id) { return resumedLive && id === CHILD_ID ? resumedAgent : undefined },
          async resume(options) {
            await options.setup({
              get(service) {
                if (service === 'agentPresets') return { async mount() {} }
                return undefined
              },
              systemPrompt: { getContextOrder() { return 10 }, context() {} },
              tools: { restrict() {} },
            })
            resumedLive = true
            return { agent: resumedAgent, async dispose() { disposedHandles += 1 } }
          },
        }
      }
      if (name === 'sessionQuery') return { async readSession() { return snapshot } }
      if (name === 'sessions') return { get() { return undefined } }
      return undefined
    },
    effect() {},
  }
  registerTools(ctx, { enableExecTool: true })
  const parent = {
    id: 'parent',
    status: 'running',
    session: { id: 'parent-session', header: { id: 'parent-session' } },
    steer() {},
    followup() {},
  }
  return {
    tools,
    parent,
    emit(event, payload) {
      if (event === 'agent/disposed' && payload?.agent === resumedAgent) resumedLive = false
      for (const handler of [...(listeners.get(event) ?? [])]) handler(payload)
    },
    get resumedEventHandler() { return resumedEventHandler },
    get disposedHandles() { return disposedHandles },
    get disposedEvents() { return disposedEvents },
    resumedAgent,
  }
}

test('resumed child tracking survives DSH agent disposal and close releases the session listener', async () => {
  const h = makeResumedHarness()
  const resumed = JSON.parse(await h.tools.get('resume_agent').execute({ id: CHILD_ID }, {
    agent: h.parent,
    signal: undefined,
  }))
  assert.deepEqual(resumed, { status: 'pending_init' })
  assert.equal(typeof h.resumedEventHandler, 'function')
  h.emit('agent/disposed', { agent: h.resumedAgent })
  const waited = JSON.parse(await h.tools.get('wait_agent').execute({ targets: [CHILD_ID], timeout_ms: 1000 }, {
    agent: h.parent,
    signal: undefined,
  }))
  assert.deepEqual(waited, { status: { [CHILD_ID]: { completed: 'RESTORED-OK' } }, timed_out: false })
  const listed = JSON.parse(await h.tools.get('list_agents').execute({}, {
    agent: h.parent,
    signal: undefined,
  }))
  assert.equal(listed.agents.some((entry) => entry.agent_status?.completed === 'RESTORED-OK'), true)
  const closed = JSON.parse(await h.tools.get('close_agent').execute({ target: CHILD_ID }, {
    agent: h.parent,
    signal: undefined,
  }))
  assert.deepEqual(closed, { previous_status: { completed: 'RESTORED-OK' } })
  assert.equal(h.disposedHandles, 1)
  assert.equal(h.disposedEvents, 1)
  const reopened = JSON.parse(await h.tools.get('wait_agent').execute({ targets: [CHILD_ID], timeout_ms: 1000 }, {
    agent: h.parent,
    signal: undefined,
  }))
  assert.deepEqual(reopened, { status: { [CHILD_ID]: 'not_found' }, timed_out: false })
})

test('resuming a tracked child again releases its previous session listener', async () => {
  const h = makeResumedHarness()
  const first = JSON.parse(await h.tools.get('resume_agent').execute({ id: CHILD_ID }, {
    agent: h.parent,
    signal: undefined,
  }))
  assert.deepEqual(first, { status: 'pending_init' })
  h.emit('agent/disposed', { agent: h.resumedAgent })
  const second = JSON.parse(await h.tools.get('resume_agent').execute({ id: CHILD_ID }, {
    agent: h.parent,
    signal: undefined,
  }))
  assert.deepEqual(second, { status: 'pending_init' })
  assert.equal(h.disposedEvents, 1)
  await h.tools.get('close_agent').execute({ target: CHILD_ID }, {
    agent: h.parent,
    signal: undefined,
  })
  assert.equal(h.disposedEvents, 2)
})
