import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeCompactionPolicyConfig } from '../src/compaction-policy.js'
import { normalizeTokenBudgetConfig } from '../src/token-budget.js'
import {
  completedWindowCount,
  contextWindowIdsFor,
  requestNewContextWindow,
  resetTokenBudgetRuntime,
  resolveTokenBudgetSessionStatus,
  syncTokenBudgetWindowState,
  takeNewContextWindowRequest,
  tokenBudgetSessionState,
} from '../src/token-budget-runtime.js'

test('token budget window ids are deterministic and track previous windows', () => {
  const initial = contextWindowIdsFor('session-a', 0)
  assert.match(initial.firstWindowId, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.equal(initial.firstWindowId, initial.currentWindowId)
  assert.equal(initial.previousWindowId, undefined)
  const next = contextWindowIdsFor('session-a', 1)
  assert.equal(next.firstWindowId, initial.firstWindowId)
  assert.equal(next.previousWindowId, initial.currentWindowId)
  assert.notEqual(next.currentWindowId, initial.currentWindowId)
  assert.deepEqual(contextWindowIdsFor('session-a', 1), next)
  assert.notEqual(contextWindowIdsFor('session-b', 1).currentWindowId, next.currentWindowId)
  assert.equal(completedWindowCount([
    { type: 'compaction/end', data: {} },
    { type: 'compaction/end', data: { error: 'boom' } },
    { type: 'assistant/message' },
    { type: 'compaction/end', data: {} },
  ]), 2)
})

test('token budget session claims are one-shot and reset on a new window', () => {
  resetTokenBudgetRuntime()
  requestNewContextWindow('session-a')
  assert.equal(takeNewContextWindowRequest('session-a'), true)
  assert.equal(takeNewContextWindowRequest('session-a'), false)
  const state = tokenBudgetSessionState('session-a')
  state.reminderClaimed = true
  state.fallbackClaimed = true
  syncTokenBudgetWindowState('session-a', 1)
  assert.equal(state.reminderClaimed, false)
  assert.equal(state.fallbackClaimed, false)
  assert.equal(state.windowNumber, 1)
  resetTokenBudgetRuntime()
})

test('token budget status resolves body_after_prefix remaining from durable usage', () => {
  resetTokenBudgetRuntime()
  const events = [
    { type: 'compaction/end', data: {} },
    { type: 'assistant/message', data: { usage: { inputTokens: 8000, outputTokens: 600 } } },
  ]
  const agent = {
    session: {
      id: 'session-status',
      snapshotEvents: () => events,
    },
  }
  const ctx = {
    get(name) {
      if (name === 'tokenMeter') {
        return { measure: () => ({ totalTokens: 8600, surfaceTokens: 100 }) }
      }
      return undefined
    },
  }
  const status = resolveTokenBudgetSessionStatus({
    ctx,
    agent,
    model: 'gpt-5.5',
    tokenBudgetConfig: normalizeTokenBudgetConfig({ enabled: true, reminder_threshold_tokens: 600 }),
    policy: normalizeCompactionPolicyConfig({
      modelContextWindow: 10000,
      modelAutoCompactTokenLimit: 1000,
      modelAutoCompactTokenLimitScope: 'body_after_prefix',
    }),
  })
  assert.equal(status.activeTokens, 8600)
  assert.equal(status.autoCompactScopeTokens, 600)
  assert.equal(status.baseWindowTokensRemaining, 400)
  assert.equal(status.tokenLimitReached, false)
  resetTokenBudgetRuntime()
})
