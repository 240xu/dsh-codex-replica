import test from 'node:test'
import assert from 'node:assert/strict'
import {
  compactionModelSwitchReason,
  compactionPhaseForSessionEvents,
  evaluateCompactionTokenStatus,
  normalizeCompactionPolicyConfig,
  resolveModelCompactionProfile,
} from '../src/compaction-policy.js'

test('normalizeCompactionPolicyConfig accepts official snake_case and camelCase keys', () => {
  const config = normalizeCompactionPolicyConfig({
    modelAutoCompactTokenLimit: 10000,
    modelPostTurnCompactThresholdPercent: 50,
    modelContextWindow: 30000,
    modelAutoCompactTokenLimitScope: 'total',
  })
  assert.equal(config.modelAutoCompactTokenLimit, 10000)
  assert.equal(config.modelPostTurnCompactThresholdPercent, 50)
  assert.equal(config.modelContextWindow, 30000)
  assert.equal(config.autoCompactTokenLimitScope, 'total')

  const snake = normalizeCompactionPolicyConfig({
    model_auto_compact_token_limit: 12000,
    model_post_turn_compact_threshold_percent: 25,
    model_context_window: 40000,
    model_auto_compact_token_limit_scope: 'total',
  })
  assert.equal(snake.modelAutoCompactTokenLimit, 12000)
  assert.equal(snake.modelPostTurnCompactThresholdPercent, 25)
  assert.equal(snake.modelContextWindow, 40000)
  assert.equal(snake.autoCompactTokenLimitScope, 'total')
  assert.equal(normalizeCompactionPolicyConfig({}).modelPostTurnCompactThresholdPercent, 0)
  assert.throws(() => normalizeCompactionPolicyConfig({ modelPostTurnCompactThresholdPercent: 101 }), /between 0 and 100/)
  assert.throws(() => normalizeCompactionPolicyConfig({ modelAutoCompactTokenLimit: -1 }), /non-negative/)
})

test('resolveModelCompactionProfile matches Codex 0.179.0 catalog defaults and overrides', () => {
  const policy = normalizeCompactionPolicyConfig({})
  const gpt55 = resolveModelCompactionProfile('gpt-5.5', policy)
  assert.equal(gpt55.known, true)
  assert.equal(gpt55.contextWindow, 272000)
  assert.equal(gpt55.effectiveContextWindowPercent, 95)
  assert.equal(gpt55.usableContextWindow, 258400)
  assert.equal(gpt55.autoCompactTokenLimit, 244800)
  assert.equal(gpt55.compHash, '2911')

  const sol = resolveModelCompactionProfile('gpt-6.2-sol', policy)
  assert.equal(sol.contextWindow, 500000)
  assert.equal(sol.usableContextWindow, 475000)
  assert.equal(sol.autoCompactTokenLimit, 450000)

  const limited = resolveModelCompactionProfile('gpt-5.5', normalizeCompactionPolicyConfig({ modelAutoCompactTokenLimit: 10000 }))
  assert.equal(limited.autoCompactTokenLimit, 10000)
  const clamped = resolveModelCompactionProfile('gpt-5.5', normalizeCompactionPolicyConfig({ modelAutoCompactTokenLimit: 999999 }))
  assert.equal(clamped.autoCompactTokenLimit, 244800)

  const context = resolveModelCompactionProfile('gpt-5.5', normalizeCompactionPolicyConfig({ modelContextWindow: 100000 }))
  assert.equal(context.contextWindow, 100000)
  assert.equal(context.usableContextWindow, 95000)
  assert.equal(context.autoCompactTokenLimit, 90000)

  const unknown = resolveModelCompactionProfile('custom-model', policy)
  assert.equal(unknown.known, false)
  assert.equal(unknown.contextWindow, undefined)
  assert.equal(unknown.autoCompactTokenLimit, undefined)
})

test('evaluateCompactionTokenStatus applies auto limit, usable window, and post-turn threshold', () => {
  const policy = normalizeCompactionPolicyConfig({ modelPostTurnCompactThresholdPercent: 50 })
  const profile = resolveModelCompactionProfile('gpt-5.5', policy)
  const below = evaluateCompactionTokenStatus(100000, profile, policy)
  assert.equal(below.tokenLimitReached, false)
  assert.equal(below.turnEndCompactionThresholdReached, false)
  const postTurn = evaluateCompactionTokenStatus(150000, profile, policy)
  assert.equal(postTurn.tokenLimitReached, false)
  assert.equal(postTurn.turnEndCompactionThresholdReached, true)
  const atLimit = evaluateCompactionTokenStatus(244800, profile, policy)
  assert.equal(atLimit.tokenLimitReached, true)
  assert.equal(atLimit.turnEndCompactionThresholdReached, true)

  const disabled = normalizeCompactionPolicyConfig({})
  assert.equal(evaluateCompactionTokenStatus(258400, profile, disabled).tokenLimitReached, true)
  const belowWindowProfile = { ...profile, autoCompactTokenLimit: null }
  assert.equal(evaluateCompactionTokenStatus(258399, belowWindowProfile, disabled).tokenLimitReached, false)
  assert.equal(evaluateCompactionTokenStatus(258400, belowWindowProfile, disabled).tokenLimitReached, true)
  // post-turn compaction is disabled at the upstream default 0 percent.
  assert.equal(evaluateCompactionTokenStatus(244800, profile, disabled).turnEndCompactionThresholdReached, false)
})

test('evaluateCompactionTokenStatus supports body_after_prefix scope tokens', () => {
  const policy = normalizeCompactionPolicyConfig({
    modelAutoCompactTokenLimit: 10000,
    autoCompactTokenLimitScope: 'body_after_prefix',
  })
  const profile = resolveModelCompactionProfile('gpt-5.5', policy)
  // 65000 active tokens is over the 10000 total limit, but only 15000 tokens
  // are after the 50000-token window prefill.
  const overScope = evaluateCompactionTokenStatus(65000, profile, policy, { autoCompactScopeTokens: 15000 })
  assert.equal(overScope.autoCompactScopeTokens, 15000)
  assert.equal(overScope.tokenLimitReached, true)
  const underScope = evaluateCompactionTokenStatus(65000, profile, policy, { autoCompactScopeTokens: 500 })
  assert.equal(underScope.tokenLimitReached, false)
  // The full usable window remains a hard cap regardless of scope.
  const fullWindow = evaluateCompactionTokenStatus(258400, profile, policy, { autoCompactScopeTokens: 500 })
  assert.equal(fullWindow.fullContextWindowLimitReached, true)
  assert.equal(fullWindow.tokenLimitReached, true)
})

test('compactionModelSwitchReason matches comp_hash_changed and model_downshift rules', () => {
  const policy = normalizeCompactionPolicyConfig({})
  const gpt55 = resolveModelCompactionProfile('gpt-5.5', policy)
  const rlite = resolveModelCompactionProfile('gpt-6.3-astra', policy)
  const sol = resolveModelCompactionProfile('gpt-6.2-sol', policy)
  assert.equal(compactionModelSwitchReason({
    previousModel: 'gpt-5.5', previousProfile: gpt55,
    currentModel: 'gpt-6.3-astra', currentProfile: rlite,
    activeTokens: 20, policy,
  }), 'comp_hash_changed')
  assert.equal(compactionModelSwitchReason({
    previousModel: 'gpt-6.3-astra', previousProfile: rlite,
    currentModel: 'gpt-5.5', currentProfile: gpt55,
    activeTokens: 20, policy,
  }), 'comp_hash_changed')
  // Same slug but changed compatibility hash still triggers.
  assert.equal(compactionModelSwitchReason({
    previousModel: 'gpt-5.5', previousProfile: { ...gpt55, compHash: 'old' },
    currentModel: 'gpt-5.5', currentProfile: gpt55,
    activeTokens: 20, policy,
  }), 'comp_hash_changed')
  // Missing hashes do not trigger.
  assert.equal(compactionModelSwitchReason({
    previousModel: 'gpt-5.5', previousProfile: { ...gpt55, compHash: undefined },
    currentModel: 'gpt-6.3-astra', currentProfile: rlite,
    activeTokens: 100000, policy,
  }), undefined)
  assert.equal(compactionModelSwitchReason({
    previousModel: 'gpt-6.2-sol', previousProfile: sol,
    currentModel: 'gpt-6.3-astra', currentProfile: rlite,
    activeTokens: 250000, policy,
  }), 'model_downshift')
  assert.equal(compactionModelSwitchReason({
    previousModel: 'gpt-6.2-sol', previousProfile: sol,
    currentModel: 'gpt-6.3-astra', currentProfile: rlite,
    activeTokens: 100000, policy,
  }), undefined)
  assert.equal(compactionModelSwitchReason({
    previousModel: 'gpt-6.3-astra', previousProfile: rlite,
    currentModel: 'gpt-6.2-sol', currentProfile: sol,
    activeTokens: 300000, policy,
  }), undefined)
  assert.equal(compactionModelSwitchReason({
    previousModel: 'gpt-6.3-astra', previousProfile: rlite,
    currentModel: 'gpt-6.3-astra', currentProfile: rlite,
    activeTokens: 300000, policy,
  }), undefined)
})

test('compactionPhaseForSessionEvents distinguishes pre-turn and mid-turn compaction', () => {
  assert.equal(compactionPhaseForSessionEvents([]), 'pre_turn')
  assert.equal(compactionPhaseForSessionEvents([{ type: 'turn/start' }, { type: 'turn/end' }, { type: 'turn/start' }]), 'pre_turn')
  assert.equal(compactionPhaseForSessionEvents([
    { type: 'turn/start' }, { type: 'step/start' }, { type: 'assistant/message' },
  ]), 'mid_turn')
  assert.equal(compactionPhaseForSessionEvents([
    { type: 'turn/start' }, { type: 'step/start' }, { type: 'turn/end' }, { type: 'turn/start' },
  ]), 'pre_turn')
})
