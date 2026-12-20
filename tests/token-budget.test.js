import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  bufferedAutoCompactLimit,
  evaluateTokenBudgetStatus,
  normalizeTokenBudgetConfig,
  renderAutoCompactFallbackPrompt,
  renderContextRemainingText,
  renderContextWindowBlocks,
  renderContextWindowGuidance,
  renderTokenBudgetReminder,
  tokenBudgetFallbackDecision,
  tokenBudgetFromConfig,
  tokenBudgetReminderDecision,
} from '../src/token-budget.js'

test('token budget config accepts official snake_case and feature shapes', () => {
  assert.equal(normalizeTokenBudgetConfig(false), undefined)
  assert.equal(normalizeTokenBudgetConfig({ enabled: false }), undefined)
  const snake = normalizeTokenBudgetConfig({
    reminder_threshold_tokens: 6144,
    reminder_message_template: 'only {n_remaining} left',
    auto_compact_fallback_prompt: 'fallback',
    auto_compact_fallback_buffer_tokens: 16384,
    context_window_as_tool_output: true,
  })
  assert.equal(snake.reminderThresholdTokens, 6144)
  assert.equal(snake.reminderMessageTemplate, 'only {n_remaining} left')
  assert.equal(snake.autoCompactFallbackPrompt, 'fallback')
  assert.equal(snake.autoCompactFallbackBufferTokens, 16384)
  assert.equal(snake.contextWindowAsToolOutput, true)
  assert.equal(tokenBudgetFromConfig({ features: { token_budget: true } }).enabled, true)
  assert.equal(tokenBudgetFromConfig({ tokenBudget: { enabled: true } }).enabled, true)
  assert.throws(
    () => normalizeTokenBudgetConfig({ auto_compact_fallback_prompt: 'x' }),
    /auto_compact_fallback_buffer_tokens is required/,
  )
})

test('token budget prompt helpers match official fragments', () => {
  assert.deepEqual(
    renderContextWindowBlocks({
      agentPath: '/root',
      firstWindowId: 'win-0',
      currentWindowId: 'win-1',
      previousWindowId: 'win-0',
    }),
    [
      '<context_window>',
      '\nAgent name: /root\nFirst context window id: win-0\nCurrent context window id: win-1\nPrevious context window id: win-0\n',
      '</context_window>',
    ],
  )
  assert.equal(
    renderContextWindowGuidance('guide'),
    '<context_window_guidance>\nguide\n</context_window_guidance>',
  )
  assert.equal(renderTokenBudgetReminder('only {n_remaining} remain', 42), 'only 42 remain')
  assert.equal(renderAutoCompactFallbackPrompt('stop'), 'stop')
  assert.equal(renderContextRemainingText(7), 'You have 7 tokens left in this context window.')
  assert.equal(renderContextRemainingText(null), 'You have unknown tokens left in this context window.')
})

test('token budget reminder and fallback decisions are one-shot', () => {
  assert.deepEqual(tokenBudgetReminderDecision({ remainingTokens: 10, thresholdTokens: 10, claimed: false }), { emit: true, claim: true })
  assert.deepEqual(tokenBudgetReminderDecision({ remainingTokens: 11, thresholdTokens: 10, claimed: false }), { emit: false, claim: false })
  assert.deepEqual(tokenBudgetReminderDecision({ remainingTokens: 0, thresholdTokens: 10, claimed: true }), { emit: false, claim: false })
  assert.deepEqual(tokenBudgetFallbackDecision({ remainingTokens: 0, allowFallback: true, prompt: 'p', claimed: false }), { emit: true, claim: true })
  assert.deepEqual(tokenBudgetFallbackDecision({ remainingTokens: 1, allowFallback: true, prompt: 'p', claimed: false }), { emit: false, claim: false })
  assert.deepEqual(tokenBudgetFallbackDecision({ remainingTokens: 0, allowFallback: false, prompt: 'p', claimed: false }), { emit: false, claim: false })
  assert.equal(bufferedAutoCompactLimit({ scopeLimit: 10000, fallbackBufferTokens: 16384 }), 26384)
  assert.equal(bufferedAutoCompactLimit({}), undefined)
})

test('token budget status computes remaining tokens and buffers fallback only with a prompt', () => {
  const config = normalizeTokenBudgetConfig({
    enabled: true,
    auto_compact_fallback_prompt: 'Save state.',
    auto_compact_fallback_buffer_tokens: 4000,
  })
  const profile = { autoCompactTokenLimit: 9000, fullContextWindowLimit: 47500 }
  const fallback = evaluateTokenBudgetStatus({
    activeTokens: 9500,
    autoCompactScopeTokens: 9500,
    profile,
    tokenBudgetConfig: config,
  })
  assert.equal(fallback.baseWindowTokensRemaining, 0)
  assert.equal(fallback.bufferedAutoCompactLimit, 13000)
  assert.equal(fallback.tokenLimitReached, false)
  assert.equal(fallback.fullContextWindowLimitReached, false)

  const buffered = evaluateTokenBudgetStatus({
    activeTokens: 13000,
    autoCompactScopeTokens: 13000,
    profile,
    tokenBudgetConfig: config,
  })
  assert.equal(buffered.baseWindowTokensRemaining, 0)
  assert.equal(buffered.tokenLimitReached, true)

  const noPrompt = evaluateTokenBudgetStatus({
    activeTokens: 9500,
    autoCompactScopeTokens: 9500,
    profile,
    tokenBudgetConfig: normalizeTokenBudgetConfig({ enabled: true }),
  })
  assert.equal(noPrompt.bufferedAutoCompactLimit, 9000)
  assert.equal(noPrompt.tokenLimitReached, true)

  const scoped = evaluateTokenBudgetStatus({
    activeTokens: 8600,
    autoCompactScopeTokens: 600,
    profile: { autoCompactTokenLimit: 1000, fullContextWindowLimit: 9500 },
    tokenBudgetConfig: normalizeTokenBudgetConfig({ enabled: true }),
  })
  assert.equal(scoped.baseWindowTokensRemaining, 400)
  assert.equal(scoped.tokenLimitReached, false)

  const unbounded = evaluateTokenBudgetStatus({
    activeTokens: 100,
    profile: { autoCompactTokenLimit: undefined, fullContextWindowLimit: undefined },
    tokenBudgetConfig: normalizeTokenBudgetConfig({ enabled: true }),
  })
  assert.equal(unbounded.baseWindowTokensRemaining, undefined)
  assert.equal(unbounded.tokenLimitReached, false)
})
