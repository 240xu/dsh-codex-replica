import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  clearGoalTokenBudget,
  getGoalTokenBudget,
  goalTimeUsedSeconds,
  goalTokensUsed,
  goalTokensUsedCached,
  goalTokensUsedIncludingPersisted,
  isGoalBudgetLimited,
  markGoalBudgetLimited,
  setGoalTokenBudget,
} from '../src/goal-state.js'

function makeAgent(events) {
  return {
    id: 'goal-agent',
    session: {
      id: 'goal-session',
      snapshotEvents: () => events,
      append(type, data) {
        events.push({ seq: events.length + 1, type, data: JSON.parse(JSON.stringify(data)) })
      },
    },
  }
}

test('goal token budget is reconstructed from real session events without plugin records', () => {
  const events = [
    {
      seq: 1,
      type: 'tool/call',
      data: { name: 'create_goal', arguments: JSON.stringify({ objective: 'ship it', token_budget: 300 }) },
    },
    {
      seq: 2,
      type: 'goal/change',
      data: { kind: 'goal/change', version: 1, operation: 'create', goal: { id: 'goal-persist', objective: 'ship it' } },
    },
  ]
  const first = makeAgent(events)
  setGoalTokenBudget(first, 'goal-persist', 300)
  assert.equal(getGoalTokenBudget(first, 'goal-persist'), 300)
  assert.equal(events.some((event) => String(event.type).startsWith('plugin:')), false)
  const second = makeAgent(events)
  assert.equal(getGoalTokenBudget(second, 'goal-persist'), 300)
  markGoalBudgetLimited(second, 'goal-persist')
  assert.equal(isGoalBudgetLimited(second, 'goal-persist'), true)
  clearGoalTokenBudget(second, 'goal-persist')
  assert.equal(getGoalTokenBudget(second, 'goal-persist'), undefined)
  assert.equal(isGoalBudgetLimited(second, 'goal-persist'), false)

  // A new agent after a clear change no longer resurrects the old goal budget.
  events.push({ seq: 3, type: 'goal/change', data: { kind: 'goal/change', version: 1, operation: 'clear', cleared: { id: 'goal-persist' } } })
  assert.equal(getGoalTokenBudget(makeAgent(events), 'goal-persist'), undefined)
})

test('goalTokensUsed skips assistant usage recorded while Plan mode is active', () => {
  const events = [
    { seq: 1, type: 'goal/change', data: { operation: 'create' } },
    { seq: 2, type: 'plan/mode', data: { active: true } },
    { seq: 3, type: 'assistant/message', data: { usage: { inputTokens: 100, outputTokens: 50 } } },
    { seq: 4, type: 'plan/mode', data: { active: false } },
    { seq: 5, type: 'assistant/message', data: { usage: { inputTokens: 10, outputTokens: 5 } } },
  ]
  assert.equal(goalTokensUsed(makeAgent(events)), 15)
})

test('goalTokensUsed excludes an in-flight assistant response when requested', () => {
  const events = [
    { seq: 1, type: 'goal/change', data: { operation: 'create' } },
    { seq: 2, type: 'assistant/message', data: { usage: { inputTokens: 8, outputTokens: 0 } } },
    { seq: 3, type: 'assistant/message', data: { usage: { inputTokens: 4, outputTokens: 0 } } },
  ]
  assert.equal(goalTokensUsed(makeAgent(events)), 12)
  assert.equal(goalTokensUsed(makeAgent(events), undefined, { excludeInFlightAssistant: true }), 8)
  // An assistant message recorded before the latest goal/change transition is
  // already complete and must remain counted (e.g. get_goal after complete).
  const completed = [
    { seq: 1, type: 'goal/change', data: { operation: 'create' } },
    { seq: 2, type: 'assistant/message', data: { usage: { inputTokens: 8, outputTokens: 0 } } },
    { seq: 3, type: 'goal/change', data: { operation: 'complete', goal: { id: 'g', phase: 'complete' } } },
    { seq: 4, type: 'assistant/message', data: { usage: { inputTokens: 4, outputTokens: 0 } } },
  ]
  assert.equal(goalTokensUsed(makeAgent(completed), undefined, { excludeInFlightAssistant: true }), 8)
})

test('goalTimeUsedSeconds uses active intervals and falls back to view timestamps', () => {
  const events = [
    { seq: 1, time: 1000, type: 'goal/change', data: { operation: 'create', goal: { id: 'g-t' } } },
    { seq: 2, time: 5000, type: 'goal/change', data: { operation: 'complete', goal: { id: 'g-t', phase: 'complete' } } },
  ]
  assert.equal(goalTimeUsedSeconds(makeAgent(events), { id: 'g-t', phase: 'complete', createdAt: 1000, updatedAt: 5000 }), 4)
  assert.equal(goalTimeUsedSeconds({ createdAt: 1000, updatedAt: 12_000 }), 11)
})

test('goalTokensUsed only bills active intervals and honors Codex Plan mode messages', () => {
  const events = [
    { seq: 1, type: 'goal/change', data: { operation: 'create', goal: { id: 'g-active' } } },
    { seq: 2, type: 'assistant/message', data: { usage: { inputTokens: 100, outputTokens: 20 } } },
    { seq: 3, type: 'goal/change', data: { operation: 'pause', goal: { id: 'g-active', phase: 'paused' } } },
    { seq: 4, type: 'assistant/message', data: { usage: { inputTokens: 50, outputTokens: 50 } } },
    { seq: 5, type: 'goal/change', data: { operation: 'resume', goal: { id: 'g-active', phase: 'active' } } },
    { seq: 6, type: 'assistant/message', data: { usage: { inputTokens: 10, outputTokens: 5 } } },
    { seq: 7, type: 'user/message', data: { source: { kind: 'codex-mode' }, content: [{ type: 'text', text: '<collaboration_mode># Plan Mode (Conversational)</collaboration_mode>' }] } },
    { seq: 8, type: 'assistant/message', data: { usage: { inputTokens: 20, outputTokens: 20 } } },
    { seq: 9, type: 'user/message', data: { source: { kind: 'codex-mode' }, content: [{ type: 'text', text: '<collaboration_mode># Default</collaboration_mode>' }] } },
    { seq: 10, type: 'assistant/message', data: { usage: { inputTokens: 4, outputTokens: 1 } } },
    { seq: 11, type: 'goal/change', data: { operation: 'complete', goal: { id: 'g-active', phase: 'complete' } } },
    { seq: 12, type: 'assistant/message', data: { usage: { inputTokens: 99, outputTokens: 99 } } },
  ]
  assert.equal(goalTokensUsed(makeAgent(events)), 140)
})

test('goalTimeUsedSeconds accumulates active wall-clock intervals instead of turn deltas', () => {
  const events = [
    { seq: 1, time: 1000, type: 'goal/change', data: { operation: 'create', goal: { id: 'g-time' } } },
    { seq: 2, time: 5000, type: 'goal/change', data: { operation: 'pause', goal: { id: 'g-time', phase: 'paused' } } },
    { seq: 3, time: 10000, type: 'goal/change', data: { operation: 'resume', goal: { id: 'g-time', phase: 'active' } } },
    { seq: 4, time: 14000, type: 'goal/change', data: { operation: 'complete', goal: { id: 'g-time', phase: 'complete' } } },
  ]
  const view = { id: 'g-time', phase: 'complete', createdAt: 1000, updatedAt: 14000 }
  assert.equal(goalTimeUsedSeconds(makeAgent(events), view), 8)
})

test('goalTokensUsed aggregates active-window descendant assistant usage', () => {
  const events = [
    { seq: 1, time: 1000, type: 'goal/change', data: { operation: 'create', goal: { id: 'g-desc' } } },
    { seq: 2, time: 3000, type: 'goal/change', data: { operation: 'pause', goal: { id: 'g-desc', phase: 'paused' } } },
    { seq: 3, time: 5000, type: 'goal/change', data: { operation: 'resume', goal: { id: 'g-desc', phase: 'active' } } },
  ]
  const child = {
    id: 'child-session',
    snapshotEvents: () => [
      { time: 2000, type: 'assistant/message', data: { usage: { inputTokens: 10, outputTokens: 5 } } },
      { time: 4000, type: 'assistant/message', data: { usage: { inputTokens: 99, outputTokens: 99 } } },
      { time: 6000, type: 'assistant/message', data: { usage: { inputTokens: 4, outputTokens: 1 } } },
    ],
  }
  assert.equal(goalTokensUsed(makeAgent(events), { descendants: [child] }), 20)
})

test('goalTokensUsedIncludingPersisted reads non-live descendants from sessionQuery', async () => {
  const events = [
    { seq: 1, time: 1000, type: 'goal/change', data: { operation: 'create', goal: { id: 'g-persist' } } },
  ]
  const agent = makeAgent(events)
  const ctx = {
    get(name) {
      if (name !== 'sessionQuery') return undefined
      return {
        async listSessions() {
          return [
            { header: { id: 'goal-session' }, live: true },
            { header: { id: 'cold-child', parentSession: 'goal-session' }, live: false },
          ]
        },
        async readSession(id) {
          assert.equal(id, 'cold-child')
          return {
            events: [{ time: 2000, type: 'assistant/message', data: { usage: { inputTokens: 7, outputTokens: 3 } } }],
          }
        },
      }
    },
  }
  assert.equal(await goalTokensUsedIncludingPersisted(agent, ctx), 10)
  assert.equal(goalTokensUsedCached(agent, ctx, 'g-persist'), 10)
  assert.equal(await goalTokensUsedIncludingPersisted(agent, { get() { return undefined } }), 0)
})

test('goalTokensUsedIncludingPersisted counts root, live and cold usage once', async () => {
  const events = [
    { seq: 1, time: 1000, type: 'goal/change', data: { operation: 'create', goal: { id: 'g-root-cold' } } },
    { seq: 2, time: 1500, type: 'assistant/message', data: { usage: { inputTokens: 100, outputTokens: 20 } } },
  ]
  const agent = makeAgent(events)
  assert.equal(goalTokensUsed(agent), 120)
  const liveSession = {
    id: 'live-child',
    header: { parentSession: 'goal-session' },
    snapshotEvents: () => [
      { time: 1600, type: 'assistant/message', data: { usage: { inputTokens: 4, outputTokens: 1 } } },
    ],
  }
  const liveAgent = { id: 'live-child', session: liveSession }
  const ctx = {
    get(name) {
      if (name === 'agents') return { list: () => [agent, liveAgent] }
      if (name !== 'sessionQuery') return undefined
      return {
        async listSessions() {
          return [
            { header: { id: 'goal-session' }, live: true },
            { header: { id: 'live-child', parentSession: 'goal-session' }, live: false },
            { header: { id: 'cold-child', parentSession: 'goal-session' }, live: false },
          ]
        },
        async readSession(id) {
          assert.equal(id, 'cold-child')
          return {
            events: [{ time: 2000, type: 'assistant/message', data: { usage: { inputTokens: 7, outputTokens: 3 } } }],
          }
        },
      }
    },
  }
  assert.equal(goalTokensUsed(agent, ctx), 125)
  assert.equal(await goalTokensUsedIncludingPersisted(agent, ctx), 135)
  assert.equal(goalTokensUsedCached(agent, ctx, 'g-root-cold'), 135)
  assert.equal(await goalTokensUsedIncludingPersisted(agent, ctx), 135)
})

test('goal budgetLimited state is reconstructed from durable session usage after cold recovery', () => {
  const goalId = 'goal-cold-budget'
  const events = [
    {
      seq: 1,
      type: 'tool/call',
      data: {
        callId: 'call-create-cold',
        name: 'create_goal',
        arguments: JSON.stringify({ objective: 'Ship it', token_budget: 100 }),
      },
    },
    {
      seq: 2,
      type: 'goal/change',
      data: { kind: 'goal/change', version: 1, operation: 'create', goal: { id: goalId, objective: 'Ship it' } },
    },
    {
      seq: 3,
      time: 1000,
      type: 'assistant/message',
      data: { usage: { inputTokens: 70, outputTokens: 40 } },
    },
    {
      seq: 4,
      time: 2000,
      type: 'goal/change',
      data: { kind: 'goal/change', version: 1, operation: 'pause', goal: { id: goalId, phase: 'paused' } },
    },
  ]
  const cold = makeAgent(events)
  assert.equal(getGoalTokenBudget(cold, goalId), 100)
  assert.equal(goalTokensUsed(cold), 110)
  assert.equal(isGoalBudgetLimited(cold, goalId), true)

  const belowBudget = makeAgent([
    events[0],
    events[1],
    { seq: 3, time: 1000, type: 'assistant/message', data: { usage: { inputTokens: 20, outputTokens: 10 } } },
    events[3],
  ])
  assert.equal(isGoalBudgetLimited(belowBudget, goalId), false)

  const cleared = makeAgent([
    ...events,
    { seq: 5, type: 'goal/change', data: { kind: 'goal/change', version: 1, operation: 'clear', cleared: { id: goalId } } },
  ])
  assert.equal(isGoalBudgetLimited(cleared, goalId), false)

  // A max/default budget applied at create_goal time is recovered from the
  // persisted create_goal tool result when the call omitted token_budget.
  const defaultBudgetGoal = 'goal-default-budget'
  const defaultBudgetEvents = [
    {
      seq: 1,
      type: 'tool/call',
      data: { callId: 'call-create-default', name: 'create_goal', arguments: JSON.stringify({ objective: 'Default budget' }) },
    },
    {
      seq: 2,
      type: 'goal/change',
      data: { operation: 'create', goal: { id: defaultBudgetGoal, objective: 'Default budget' } },
    },
    {
      seq: 3,
      type: 'tool/result',
      data: {
        callId: 'call-create-default',
        message: {
          role: 'tool',
          toolCallId: 'call-create-default',
          content: [{
            type: 'text',
            text: JSON.stringify({ goal: { tokenBudget: 50, tokensUsed: 0 }, remainingTokens: 50, completionBudgetReport: null }),
          }],
        },
      },
    },
    { seq: 4, time: 1000, type: 'assistant/message', data: { usage: { inputTokens: 30, outputTokens: 25 } } },
  ]
  assert.equal(getGoalTokenBudget(makeAgent(defaultBudgetEvents), defaultBudgetGoal), 50)
  assert.equal(isGoalBudgetLimited(makeAgent(defaultBudgetEvents), defaultBudgetGoal), true)
})
