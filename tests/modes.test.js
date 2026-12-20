import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { collaborationModeMessage, registerModeCommands, reviewRequestMessage, reviewRubricText } from '../src/modes.js'

test('collaboration mode messages carry Codex collaboration_mode XML', () => {
  const plan = collaborationModeMessage('plan')
  assert.equal(plan.role, 'user')
  assert.equal(plan.source.kind, 'codex-mode')
  assert.match(plan.content[0].text, /^<collaboration_mode># Plan Mode/)
  assert.match(plan.content[0].text, /<\/collaboration_mode>$/)
  const fallback = collaborationModeMessage('default')
  assert.match(fallback.content[0].text, /^<collaboration_mode># Collaboration Mode: Default/)
})

test('mode commands update per-agent state', async () => {
  const registered = new Map()
  const ctx = {
    get(name) {
      if (name !== 'commands') return undefined
      return {
        register(definition) {
          registered.set(definition.name, definition)
          return () => {}
        },
      }
    },
    effect(fn) {
      return fn()
    },
  }
  const state = { modes: new Map() }
  registerModeCommands(ctx, state)
  assert.deepEqual([...registered.keys()].sort(), ['codex-default', 'codex-plan', 'codex-review', 'plan'])
  await registered.get('codex-plan').handler({ agent: { id: 'a1' } })
  assert.equal(state.modes.get('a1'), 'plan')
  await registered.get('codex-default').handler({ agent: { id: 'a1' } })
  assert.equal(state.modes.get('a1'), 'default')
})

test('plan command steer messages carry an id and codex-review wakes the agent with followup', async () => {
  const registered = new Map()
  const ctx = {
    get(name) {
      if (name !== 'commands') return undefined
      return {
        register(definition) {
          registered.set(definition.name, definition)
          return () => {}
        },
      }
    },
    effect(fn) { return fn() },
  }
  const state = { modes: new Map() }
  registerModeCommands(ctx, state)
  const steered = []
  const followups = []
  const agent = {
    id: 'a1',
    steer(message) { steered.push(message) },
    followup(message) { followups.push(message) },
  }
  await registered.get('plan').handler({ agent, rawInput: 'build the feature' })
  assert.equal(state.modes.get('a1'), 'plan')
  assert.equal(steered.length, 1)
  assert.equal(typeof steered[0].id, 'string')
  assert.equal(steered[0].content[0].text, 'build the feature')
  const review = await registered.get('codex-review').handler({ agent, rawInput: 'focus on tests' })
  assert.equal(followups.length, 1)
  assert.equal(typeof followups[0].id, 'string')
  assert.equal(followups[0].source.kind, 'codex-review')
  assert.equal(followups[0].content[0].text, 'focus on tests')
  assert.equal(review.text, 'Codex review request submitted; it applies to this one-off turn.')
})

test('resolveMode restores the latest durable codex-mode message when no in-memory mode exists', async () => {
  const { resolveMode } = await import('../src/modes.js')
  const events = [
    { type: 'user/message', data: { source: { kind: 'codex-mode' }, content: [{ type: 'text', text: '<collaboration_mode># Collaboration Mode: Default\n</collaboration_mode>' }] } },
    { type: 'user/message', data: { source: { kind: 'codex-mode' }, content: [{ type: 'text', text: '<collaboration_mode># Plan Mode (Conversational)\n</collaboration_mode>' }] } },
  ]
  const state = { modes: new Map() }
  const agent = { id: 'a1', session: { snapshotEvents: () => events } }
  assert.equal(resolveMode(agent, state), 'plan')
  assert.equal(state.modes.get('a1'), 'plan')
  state.modes.set('a1', 'default')
  assert.equal(resolveMode(agent, state), 'default')
  assert.equal(resolveMode({ id: 'a2', session: { snapshotEvents: () => [] } }, state), 'default')
})

test('agent disposal clears the in-memory Codex context and mode maps', async () => {
  const { resetAgentState } = await import('../index.js')
  const state = {
    startInjected: new Set(['a1']),
    modes: new Map([['a1', 'plan']]),
    lastModes: new Map([['a1', 'plan']]),
    fingerprints: new Map([['a1', 'fp']]),
    snapshots: new Map([['a1', { cwd: '/tmp' }]]),
  }
  resetAgentState(state, 'a1')
  assert.equal(state.startInjected.size, 0)
  assert.equal(state.modes.size, 0)
  assert.equal(state.lastModes.size, 0)
  assert.equal(state.fingerprints.size, 0)
  assert.equal(state.snapshots.size, 0)
})

test('review request message uses default uncommitted prompt or custom instructions', () => {
  const fallback = reviewRequestMessage('')
  assert.equal(fallback.source.kind, 'codex-review')
  assert.equal(fallback.content[0].text, 'Review the current code changes (staged, unstaged, and untracked files) and provide prioritized findings.')
  const custom = reviewRequestMessage('  focus on security  ')
  assert.equal(custom.content[0].text, 'focus on security')
  assert.match(reviewRubricText(), /^# Review guidelines:/)
})

test('withoutUpdatePlanInstructions strips the Plan Mode vs update_plan section like Codex', async () => {
  const { collaborationModeText, withoutUpdatePlanInstructions } = await import('../src/modes.js')
  const stripped = collaborationModeText('plan', { updatePlanEnabled: false })
  assert.equal(stripped.includes('## Plan Mode vs update_plan tool'), false)
  assert.equal(stripped.includes('update_plan'), false)
  const full = collaborationModeText('plan', { updatePlanEnabled: true })
  assert.equal(full.includes('## Plan Mode vs update_plan tool'), true)
  // Non-matching input is unchanged.
  assert.equal(withoutUpdatePlanInstructions('hello\nworld\n'), 'hello\nworld\n')
})
