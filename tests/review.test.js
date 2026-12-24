import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  REVIEW_UNCOMMITTED_PROMPT,
  REVIEW_INTERRUPTED_TEXT,
  adjustReviewEffort,
  parseReviewInput,
  resolveReviewModel,
  resolveBaseBranchPrompt,
  reviewBaseBranchBackupPrompt,
  reviewCommitPrompt,
  reviewRequestMessage,
} from '../src/review.js'
import { SYNTHETIC_MODEL_PROFILE, resolveReviewModelProfile } from '../src/model-profiles.js'
import {
  buildResponsesRequest,
  streamResponses,
} from '../src/responses-transport.js'
import { registerModeCommands, reviewRubricText } from '../src/modes.js'
import { registerContext } from '../src/context.js'
import {
  getConfiguredReviewModel,
  presetConfigOverrides,
  registerBridgeReviewModel,
  resetPresetTransportConfig,
  setPresetTransportConfig,
} from '../src/preset-config.js'

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      HOME: process.env.HOME,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Review Test',
      GIT_AUTHOR_EMAIL: 'review-test@example.invalid',
      GIT_COMMITTER_NAME: 'Review Test',
      GIT_COMMITTER_EMAIL: 'review-test@example.invalid',
      GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
      GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
    },
  }).trim()
}

function writeRepoFile(dir, path, text) {
  const full = join(dir, path)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, text)
}

function makeReviewRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'codex-review-targets-'))
  git(['init', '-q', '-b', 'main'], dir)
  git(['config', 'user.email', 'review-test@example.invalid'], dir)
  git(['config', 'user.name', 'Review Test'], dir)
  writeRepoFile(dir, 'review.txt', 'base line\n')
  git(['add', '-A'], dir)
  git(['commit', '-qm', 'Base commit', '--no-gpg-sign'], dir)
  const base = git(['rev-parse', 'HEAD'], dir)
  git(['checkout', '-qb', 'feature'], dir)
  writeRepoFile(dir, 'review.txt', 'feature line\n')
  git(['add', '-A'], dir)
  git(['commit', '-qm', 'Feature commit', '--no-gpg-sign'], dir)
  const feature = git(['rev-parse', 'HEAD'], dir)
  writeRepoFile(dir, 'review.txt', 'dirty line\n')
  return { dir, base, feature, mergeBase: git(['merge-base', 'HEAD', 'main'], dir) }
}

test('parseReviewInput mirrors official review target flags and validation', () => {
  assert.deepEqual(parseReviewInput(''), { kind: 'uncommitted' })
  assert.deepEqual(parseReviewInput('   '), { kind: 'uncommitted' })
  assert.deepEqual(parseReviewInput(' --uncommitted '), { kind: 'uncommitted' })
  assert.deepEqual(parseReviewInput('focus on tests'), { kind: 'custom', instructions: 'focus on tests' })
  assert.deepEqual(parseReviewInput('  focus on tests  '), { kind: 'custom', instructions: 'focus on tests' })
  assert.deepEqual(parseReviewInput('--base main'), { kind: 'base', branch: 'main' })
  assert.deepEqual(parseReviewInput('--base=main'), { kind: 'base', branch: 'main' })
  assert.deepEqual(parseReviewInput('--base "release branch"'), { kind: 'base', branch: 'release branch' })
  assert.deepEqual(parseReviewInput('--base="release branch"'), { kind: 'base', branch: 'release branch' })
  assert.deepEqual(parseReviewInput('--commit abc123'), { kind: 'commit', sha: 'abc123' })
  assert.deepEqual(parseReviewInput('--commit abc123 --title "  Fix bug  "'), { kind: 'commit', sha: 'abc123', title: 'Fix bug' })
  assert.deepEqual(parseReviewInput('--commit=abc123 --title="Fix bug"'), { kind: 'commit', sha: 'abc123', title: 'Fix bug' })
  assert.deepEqual(parseReviewInput('--commit abc123 --title "   "'), { kind: 'commit', sha: 'abc123' })
  // Official CLI accepts an ignored --title with targets/prompts other than commit.
  assert.deepEqual(parseReviewInput('--base main --title ignored'), { kind: 'base', branch: 'main' })
  assert.deepEqual(parseReviewInput('--title x focus on tests'), { kind: 'custom', instructions: 'focus on tests' })
  assert.deepEqual(parseReviewInput('-- --base main'), { kind: 'custom', instructions: '--base main' })
  assert.deepEqual(parseReviewInput('focus --title x'), { kind: 'custom', instructions: 'focus' })
  assert.deepEqual(parseReviewInput('focus on tests --title x'), { kind: 'custom', instructions: 'focus on tests' })
  assert.deepEqual(parseReviewInput('--title x --base main'), { kind: 'base', branch: 'main' })
  assert.deepEqual(parseReviewInput('--base main --'), { kind: 'base', branch: 'main' })
  assert.deepEqual(parseReviewInput('--uncommitted --'), { kind: 'uncommitted' })
  assert.deepEqual(parseReviewInput('--commit abc --title x --'), { kind: 'commit', sha: 'abc', title: 'x' })
  assert.deepEqual(parseReviewInput('--title x -- focus'), { kind: 'custom', instructions: 'focus' })
  assert.deepEqual(parseReviewInput('-- "focus"'), { kind: 'custom', instructions: 'focus' })
  assert.deepEqual(parseReviewInput("-- 'focus on tests'"), { kind: 'custom', instructions: 'focus on tests' })
  assert.deepEqual(parseReviewInput('--base release/v1.0-rc+1'), { kind: 'base', branch: 'release/v1.0-rc+1' })
  assert.deepEqual(parseReviewInput("--commit abc --title 'Fix \"quote\" \\backslash 中文'"), {
    kind: 'commit',
    sha: 'abc',
    title: 'Fix "quote" \\backslash 中文',
  })

  assert.throws(() => parseReviewInput('--uncommitted --base main'), /cannot be used with '--base <BRANCH>'/)
  assert.throws(() => parseReviewInput('--commit abc --base main'), /cannot be used with '--base <BRANCH>'/)
  assert.throws(() => parseReviewInput('--uncommitted focus'), /cannot be used with '\[PROMPT\]'/)
  assert.throws(() => parseReviewInput('--base main focus'), /cannot be used with '\[PROMPT\]'/)
  assert.throws(() => parseReviewInput('--commit abc focus'), /cannot be used with '\[PROMPT\]'/)
  assert.throws(() => parseReviewInput('--title x'), /--commit <SHA>/)
  assert.throws(() => parseReviewInput('--base'), /a value is required for '--base <BRANCH>'/)
  assert.throws(() => parseReviewInput('--commit abc --title'), /a value is required for '--title <TITLE>'/)
  assert.throws(() => parseReviewInput('--base main --base feature'), /cannot be used multiple times/)
  assert.throws(() => parseReviewInput('--commit a --commit b'), /cannot be used multiple times/)
  assert.throws(() => parseReviewInput('--foo'), /unexpected argument '--foo'/)
  assert.throws(() => parseReviewInput('--base ""'), /branch must not be empty/)
  assert.throws(() => parseReviewInput('--commit ""'), /sha must not be empty/)
  assert.throws(() => parseReviewInput('--base "unterminated'), /unterminated quoted value/)
  // Official clap option placement/terminator/conflict semantics.
  assert.throws(() => parseReviewInput('focus --base main'), /'\[PROMPT\]' cannot be used with '--base <BRANCH>'/)
  assert.throws(() => parseReviewInput('focus --uncommitted'), /'\[PROMPT\]' cannot be used with '--uncommitted'/)
  assert.throws(() => parseReviewInput('focus --commit abc'), /'\[PROMPT\]' cannot be used with '--commit <SHA>'/)
  assert.throws(() => parseReviewInput('--title x focus --base main'), /'\[PROMPT\]' cannot be used with '--base <BRANCH>'/)
  assert.throws(() => parseReviewInput('--base main focus --title x'), /'--base <BRANCH>' cannot be used with '\[PROMPT\]'/)
  assert.throws(() => parseReviewInput('--base main -- focus'), /'--base <BRANCH>' cannot be used with '\[PROMPT\]'/)
  assert.throws(() => parseReviewInput('--uncommitted -- focus'), /'--uncommitted' cannot be used with '\[PROMPT\]'/)
  assert.throws(() => parseReviewInput('--'), /Specify --uncommitted, --base, --commit, or provide custom review instructions/)
  assert.throws(() => parseReviewInput('-- ""'), /Review prompt cannot be empty/)
  assert.throws(() => parseReviewInput('--base -- main'), /a value is required for '--base <BRANCH>'/)
  assert.throws(() => parseReviewInput('--base --help'), /a value is required for '--base <BRANCH>'/)
  assert.throws(() => parseReviewInput('--base -x'), /unexpected argument '-x' found/)
})

test('reviewRequestMessage renders official target prompts and custom instructions', () => {
  const fallback = reviewRequestMessage('')
  assert.equal(fallback.role, 'user')
  assert.equal(fallback.source.kind, 'codex-review')
  assert.equal(fallback.source.form, 'instructions')
  assert.equal(fallback.content[0].text, REVIEW_UNCOMMITTED_PROMPT)
  assert.equal(reviewRequestMessage('  focus on security  ').content[0].text, 'focus on security')
  assert.match(reviewRubricText(), /^# Review guidelines:/)

  assert.equal(
    reviewRequestMessage('--uncommitted').content[0].text,
    'Review the current code changes (staged, unstaged, and untracked files) and provide prioritized findings.',
  )
  assert.equal(
    reviewRequestMessage('--commit deadbeef').content[0].text,
    'Review the code changes introduced by commit deadbeef. Provide prioritized, actionable findings.',
  )
  assert.equal(
    reviewRequestMessage('--commit deadbeef --title "Fix bug"').content[0].text,
    'Review the code changes introduced by commit deadbeef ("Fix bug"). Provide prioritized, actionable findings.',
  )
  assert.equal(
    reviewRequestMessage('--commit deadbeef --title ""').content[0].text,
    'Review the code changes introduced by commit deadbeef. Provide prioritized, actionable findings.',
  )
  assert.equal(
    reviewCommitPrompt('abc', 'has "quote" \\backslash 中文'),
    'Review the code changes introduced by commit abc ("has "quote" \\backslash 中文"). Provide prioritized, actionable findings.',
  )
  assert.equal(
    reviewBaseBranchBackupPrompt('missing'),
    "Review the code changes against the base branch 'missing'. Start by finding the merge diff between the current branch and missing's upstream e.g. (`git merge-base HEAD \"$(git rev-parse --abbrev-ref \"missing@{upstream}\")\"`), then run `git diff` against that SHA to see what changes we would merge into the missing branch. Provide prioritized, actionable findings.",
  )
})

test('base review prompts resolve merge-base through the deterministic git fixture', () => {
  const repo = makeReviewRepo()
  try {
    const base = reviewRequestMessage('--base main', { cwd: repo.dir })
    assert.equal(
      base.content[0].text,
      `Review the code changes against the base branch 'main'. The merge base commit for this comparison is ${repo.mergeBase}. Run \`git diff ${repo.mergeBase}\` to inspect the changes relative to main. Provide prioritized, actionable findings.`,
    )
    const commit = reviewRequestMessage(`--commit ${repo.feature}`, { cwd: repo.dir })
    assert.equal(
      commit.content[0].text,
      `Review the code changes introduced by commit ${repo.feature}. Provide prioritized, actionable findings.`,
    )
    const missing = reviewRequestMessage('--base does-not-exist', { cwd: repo.dir })
    assert.equal(missing.content[0].text, reviewBaseBranchBackupPrompt('does-not-exist'))
    assert.throws(() => resolveBaseBranchPrompt('', { cwd: repo.dir }), /branch must not be empty/)
    // Branch-like option strings are passed to git as data, not executed.
    assert.equal(reviewRequestMessage('--base=--help', { cwd: repo.dir }).content[0].text, reviewBaseBranchBackupPrompt('--help'))
  } finally {
    rmSync(repo.dir, { recursive: true, force: true })
  }
})

test('base review rejects a failing merge-base and injectable git failures', () => {
  const calls = []
  const runGit = (args) => {
    calls.push(args)
    if (args.includes('HEAD^{commit}')) return 'head123\n'
    if (args.some((arg) => arg === 'main^{commit}')) return 'base456\n'
    throw new Error('merge-base failed (status 1)')
  }
  assert.throws(
    () => resolveBaseBranchPrompt('main', { cwd: '/work', runGit }),
    /merge-base head123 base456/,
  )
  assert.deepEqual(calls[0], ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}'])
  assert.deepEqual(calls[1], ['rev-parse', '--verify', '--quiet', '--end-of-options', 'main^{commit}'])
  assert.deepEqual(calls[2], ['-c', 'safe.bareRepository=explicit', '-c', 'core.hooksPath=/dev/null', 'merge-base', 'head123', 'base456'])

  const missingBase = (args) => {
    if (args.includes('HEAD^{commit}')) return 'head123'
    throw new Error('unknown revision')
  }
  assert.equal(
    resolveBaseBranchPrompt('nope', { cwd: '/work', runGit: missingBase }),
    reviewBaseBranchBackupPrompt('nope'),
  )
})

test('codex-review command and context fallback resolve target prompts identically', async () => {
  const repo = makeReviewRepo()
  try {
    const registered = new Map()
    const commandCtx = {
      get(name) { return name === 'commands' ? { register(def) { registered.set(def.name, def); return () => {} } } : undefined },
      effect(fn) { return fn() },
    }
    const state = { modes: new Map() }
    registerModeCommands(commandCtx, state, { resolveCwd: async () => repo.dir })
    const followups = []
    const agent = { id: 'a1', session: { header: { cwd: repo.dir } }, followup(message) { followups.push(message) }, steer() {} }
    const handler = registered.get('codex-review').handler
    const ok = await handler({ agent, rawInput: ' --base main' })
    assert.equal(ok.kind, 'success')
    assert.equal(followups.length, 1)
    assert.equal(followups[0].source.kind, 'codex-review')
    assert.match(followups[0].content[0].text, new RegExp(`merge base commit for this comparison is ${repo.mergeBase}`))

    const bad = await handler({ agent, rawInput: ' --base main focus' })
    assert.equal(bad.kind, 'error')
    assert.match(bad.text, /cannot be used with '\[PROMPT\]'/)
    assert.equal(followups.length, 1)

    const listeners = []
    const contextCtx = {
      on(event, fn) { if (event === 'agent/pre-step') listeners.push(fn) },
      workingDirectory: { async ensure() { return repo.dir } },
    }
    const contextState = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
    registerContext(contextCtx, contextState)
    const userMessage = (text) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
    const decision = await listeners[0](
      { agent, messages: [], signal: undefined },
      async () => ({ kind: 'enter', messages: [userMessage('/codex-review --base main')] }),
    )
    const reviewMessage = decision.messages.find((message) => message.source.kind === 'codex-review')
    assert.ok(reviewMessage)
    assert.equal(reviewMessage.content[0].text, followups[0].content[0].text)
    await assert.rejects(
      () => listeners[0](
        { agent, messages: [], signal: undefined },
        async () => ({ kind: 'enter', messages: [userMessage('/codex-review --base main focus')] }),
      ),
      /cannot be used with '\[PROMPT\]'/,
    )
  } finally {
    rmSync(repo.dir, { recursive: true, force: true })
  }
})

test('empty and whitespace reviewModel interrupt command and fallback reviews with zero model calls', async () => {
  const repo = makeReviewRepo()
  try {
    const registered = new Map()
    const commandCtx = {
      get(name) { return name === 'commands' ? { register(def) { registered.set(def.name, def); return () => {} } } : undefined },
      effect(fn) { return fn() },
    }
    registerModeCommands(commandCtx, { modes: new Map() }, { resolveCwd: async () => repo.dir })
    const handler = registered.get('codex-review').handler
    const followups = []
    const appendedEvents = []
    const agent = {
      id: 'a1',
      session: {
        header: { cwd: repo.dir },
        snapshotEvents: () => [],
        requestHeader: () => undefined,
        append(type, data, opts) { appendedEvents.push({ type, data, opts }) },
      },
      model: { current: () => ({ provider: 'codex-replica', model: 'gpt-5.5' }) },
      followup(message) { followups.push(message) },
      steer() {},
    }

    try {
      setPresetTransportConfig({ reviewModel: '' })
      for (const rawInput of ['', ' --uncommitted', ' --base main', ' focus on tests']) {
        assert.deepEqual(await handler({ agent, rawInput }), {
          kind: 'success',
          text: REVIEW_INTERRUPTED_TEXT,
        })
      }
      setPresetTransportConfig({ reviewModel: '   ' })
      assert.deepEqual(await handler({ agent, rawInput: '--uncommitted' }), {
        kind: 'success',
        text: REVIEW_INTERRUPTED_TEXT,
      })
      // Parser conflicts still surface before the interruption shortcut.
      const bad = await handler({ agent, rawInput: ' focus --base main' })
      assert.equal(bad.kind, 'error')
      assert.match(bad.text, /'\[PROMPT\]' cannot be used with '--base <BRANCH>'/)
      assert.equal(followups.length, 0)
    } finally {
      resetPresetTransportConfig()
    }

    let disposeBinding
    try {
      disposeBinding = registerBridgeReviewModel('codex-replica', '')
      assert.equal(getConfiguredReviewModel('codex-replica'), '')
      assert.deepEqual(await handler({ agent, rawInput: '--uncommitted' }), {
        kind: 'success',
        text: REVIEW_INTERRUPTED_TEXT,
      })
      assert.equal(followups.length, 0)
    } finally {
      disposeBinding?.()
      resetPresetTransportConfig()
    }
    assert.equal(getConfiguredReviewModel('codex-replica'), undefined)

    const normal = await handler({ agent, rawInput: '--uncommitted' })
    assert.equal(normal.kind, 'success')
    assert.equal(followups.length, 1)

    const listeners = []
    const contextCtx = {
      on(event, fn) { if (event === 'agent/pre-step') listeners.push(fn) },
      workingDirectory: { async ensure() { return repo.dir } },
    }
    const contextState = {
      startInjected: new Set(),
      modes: new Map(),
      lastModes: new Map(),
      fingerprints: new Map(),
      snapshots: new Map(),
    }
    registerContext(contextCtx, contextState)
    const userMessage = (text) => ({
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text }],
    })
    const payload = (messages) => ({
      agent,
      messages: [],
      signal: undefined,
      turn: 1,
      step: 1,
      modelSelection: { provider: 'codex-replica', model: 'gpt-5.5' },
    })

    try {
      setPresetTransportConfig({ reviewModel: '  ' })
      const decision = await listeners[0](
        payload(),
        async () => ({ kind: 'enter', messages: [userMessage('/codex-review --uncommitted')] }),
      )
      assert.deepEqual(decision.messages, [])
      assert.equal(followups.length, 1)
      assert.equal(appendedEvents.length, 1)
      const event = appendedEvents[0]
      assert.equal(event.type, 'assistant/message')
      assert.deepEqual(event.opts, { surfaceOp: 'append' })
      assert.equal(event.data.turn, 1)
      assert.equal(event.data.step, 1)
      assert.deepEqual(event.data.stream, [])
      assert.equal(event.data.message.role, 'assistant')
      assert.deepEqual(event.data.message.source, { kind: 'model', provider: 'codex-replica', model: 'gpt-5.5' })
      assert.deepEqual(event.data.message.content, [{ type: 'text', text: REVIEW_INTERRUPTED_TEXT }])

      const nonReview = await listeners[0](
        payload(),
        async () => ({ kind: 'enter', messages: [userMessage('hello')] }),
      )
      assert.equal(nonReview.messages.some((message) => message.content?.[0]?.text === 'hello'), true)
      assert.equal(appendedEvents.length, 1)

      await assert.rejects(
        () => listeners[0](
          payload(),
          async () => ({ kind: 'enter', messages: [userMessage('/codex-review focus --base main')] }),
        ),
        /'\[PROMPT\]' cannot be used with '--base <BRANCH>'/,
      )
      assert.equal(appendedEvents.length, 1)

      await assert.rejects(
        () => listeners[0](
          { ...payload(), step: 2 },
          async () => ({ kind: 'enter', messages: [userMessage('/codex-review --uncommitted')] }),
        ),
        /reviewModel must not be empty/,
      )
      assert.equal(appendedEvents.length, 1)
    } finally {
      resetPresetTransportConfig()
    }
  } finally {
    rmSync(repo.dir, { recursive: true, force: true })
  }
})

test('reviewModel preset config propagates and review effort follows official rules', () => {
  try {
    setPresetTransportConfig({ reviewModel: ' gpt-6.3-astra ' })
    assert.equal(presetConfigOverrides({}).reviewModel, ' gpt-6.3-astra ')
    setPresetTransportConfig({ review_model: 'gpt-5.5 ' })
    assert.equal(presetConfigOverrides({}).reviewModel, 'gpt-5.5 ')
  } finally {
    resetPresetTransportConfig()
  }
  assert.equal(presetConfigOverrides({}).reviewModel, undefined)

  assert.equal(resolveReviewModel({}), undefined)
  assert.equal(resolveReviewModel({ reviewModel: ' gpt-5.5 ' }), ' gpt-5.5 ')
  assert.throws(() => resolveReviewModel({ reviewModel: '' }), /reviewModel must not be empty/)
  assert.throws(() => resolveReviewModel({ review_model: '   ' }), /reviewModel must not be empty/)

  assert.equal(adjustReviewEffort({ parentModel: 'gpt-5.5', reviewModel: 'gpt-6.3-astra', defaulted: true }), 'low')
  assert.equal(adjustReviewEffort({ parentModel: 'gpt-5.5', reviewModel: 'gpt-6.3-astra', effort: 'medium' }), 'medium')
  assert.equal(adjustReviewEffort({ parentModel: 'gpt-6.3-astra', reviewModel: 'gpt-5.5', effort: 'max' }), 'medium')
  assert.equal(adjustReviewEffort({ parentModel: 'gpt-6.3-astra', reviewModel: 'gpt-5.5', effort: 'persistent' }), 'medium')
  assert.equal(adjustReviewEffort({ parentModel: 'gpt-5.5', reviewModel: 'gpt-5.5', effort: 'max' }), 'max')
  assert.equal(adjustReviewEffort({ parentModel: 'gpt-5.5', reviewModel: 'gpt-6.3-astra', effort: 'max' }), 'max')
  // Synthetic fallback metadata skips effort clamping and has no default.
  assert.equal(adjustReviewEffort({ parentModel: 'gpt-5.5', reviewModel: 'nonexistent-model', defaulted: true }), undefined)
  assert.equal(adjustReviewEffort({ parentModel: 'gpt-5.5', reviewModel: 'nonexistent-model', effort: 'high' }), 'high')
  assert.equal(adjustReviewEffort({ parentModel: 'gpt-6.3-astra', reviewModel: 'GPT-5.5', effort: 'max' }), 'max')
  // Matched catalog profiles keep their own default/supported levels.
  assert.equal(adjustReviewEffort({ parentModel: 'gpt-5.5', reviewModel: 'openai/gpt-6.3-astra', defaulted: true }), 'low')
  assert.equal(adjustReviewEffort({ parentModel: 'gpt-6.3-astra', reviewModel: 'gpt-5.5-extra', effort: 'max' }), 'medium')
  assert.equal(adjustReviewEffort({ parentModel: 'gpt-6.3-astra', reviewModel: 'openai/gpt-6.3-astra', effort: 'max' }), 'max')
})

test('review model matching mirrors official longest-prefix and namespaced-suffix lookup', () => {
  const cases = [
    ['gpt-5.5', false, 'gpt-5.5', false, 'medium'],
    ['openai/gpt-5.5', false, 'gpt-5.5', false, 'medium'],
    ['openai-codex/gpt-5.5', false, 'gpt-5.5', false, 'medium'],
    ['a_b/gpt-5.5', false, 'gpt-5.5', false, 'medium'],
    ['a.b/gpt-5.5', true, undefined, false, null],
    ['/gpt-5.5', true, undefined, false, null],
    ['ns1/ns2/gpt-5.5', true, undefined, false, null],
    ['gpt-5.5-extra', false, 'gpt-5.5', false, 'medium'],
    ['gpt-5.5foo', false, 'gpt-5.5', false, 'medium'],
    ['gpt-6.3-astra-extra', false, 'gpt-6.3-astra', true, 'low'],
    ['gpt-6.3', true, undefined, false, null],
    ['GPT-5.5', true, undefined, false, null],
    ['gpt-5.5 ', false, 'gpt-5.5', false, 'medium'],
    [' gpt-5.5', true, undefined, false, null],
    ['gpt-5.5/gpt-5.5', false, 'gpt-5.5', false, 'medium'],
    ['custom/gpt-6.3-astra', false, 'gpt-6.3-astra', true, 'low'],
    ['openai/codex-auto-review', false, 'codex-auto-review', true, 'medium'],
    ['nonexistent-model', true, undefined, false, null],
    ['', true, undefined, false, null],
  ]
  for (const [model, synthetic, matchedSlug, lite, defaultEffort] of cases) {
    const resolved = resolveReviewModelProfile(model)
    assert.equal(resolved.synthetic, synthetic, `${JSON.stringify(model)} synthetic`)
    assert.equal(resolved.matchedSlug, matchedSlug, `${JSON.stringify(model)} matchedSlug`)
    assert.equal(resolved.profile.useResponsesLite, lite, `${JSON.stringify(model)} useResponsesLite`)
    assert.equal(resolved.profile.defaultReasoningLevel, defaultEffort, `${JSON.stringify(model)} defaultReasoningLevel`)
  }
  assert.equal(SYNTHETIC_MODEL_PROFILE.synthetic, true)
  assert.equal(SYNTHETIC_MODEL_PROFILE.useResponsesLite, false)
  assert.deepEqual(SYNTHETIC_MODEL_PROFILE.inputModalities, ['text', 'image'])
  assert.equal(SYNTHETIC_MODEL_PROFILE.includeSkillsUsageInstructions, false)
  assert.equal(SYNTHETIC_MODEL_PROFILE.defaultReasoningLevel, null)
  assert.equal(SYNTHETIC_MODEL_PROFILE.defaultReasoningSummary, 'auto')
  assert.equal(SYNTHETIC_MODEL_PROFILE.supportsReasoningSummaryParameter, true)
  assert.deepEqual(SYNTHETIC_MODEL_PROFILE.supportedReasoningLevels, [])
  assert.equal(SYNTHETIC_MODEL_PROFILE.supportVerbosity, false)
  assert.equal(SYNTHETIC_MODEL_PROFILE.defaultVerbosity, null)
  assert.equal(SYNTHETIC_MODEL_PROFILE.applyPatchToolType, null)
  assert.equal(SYNTHETIC_MODEL_PROFILE.supportsSearchTool, false)
  assert.equal(SYNTHETIC_MODEL_PROFILE.deferredMessageUserTools, false)
  assert.equal(SYNTHETIC_MODEL_PROFILE.supportsImageDetailOriginal, false)
  assert.equal(SYNTHETIC_MODEL_PROFILE.nodeReplAutoReviewRequired, false)
  assert.equal(SYNTHETIC_MODEL_PROFILE.nodeReplDisabled, false)
  assert.deepEqual(SYNTHETIC_MODEL_PROFILE.truncationPolicy, { mode: 'bytes', limit: 10000 })
})

test('buildResponsesRequest applies reviewModel to model, profile, effort, and metadata', () => {
  const reviewMessages = [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'change' }] },
    { role: 'user', source: { kind: 'codex-review' }, content: [{ type: 'text', text: 'review' }] },
  ]
  const tools = [
    { name: 'exec_command', description: 'exec', parameters: { type: 'object', properties: {} } },
    { name: 'exec', description: 'code mode', parameters: { type: 'object', properties: {} } },
    { name: 'web_search', description: 'web', parameters: { type: 'object', properties: {} } },
  ]
  const baseConfig = {
    toolsContext: true,
    skillsInstructions: false,
    __permissionText: 'Filesystem sandboxing defines which files can be read or written. `sandbox_mode` is `read-only`: The sandbox only permits reading files. Network access is restricted.',
  }
  const defaulted = buildResponsesRequest({
    model: 'gpt-5.5',
    sessionId: 'sess-review-model-default',
    messages: reviewMessages,
    tools,
  }, {
    ...baseConfig,
    reviewModel: 'gpt-6.3-astra',
    __reasoningEffortDefaulted: true,
  })
  assert.equal(defaulted.model, 'gpt-6.3-astra')
  assert.deepEqual(defaulted.reasoning, { effort: 'low', context: 'all_turns' })
  assert.equal(defaulted.parallel_tool_calls, false)
  assert.equal(defaulted.tools, undefined)
  assert.ok(Array.isArray(defaulted.input[0].tools))
  const defaultedMeta = JSON.parse(defaulted.client_metadata['x-codex-turn-metadata'])
  assert.equal(defaultedMeta.model, 'gpt-6.3-astra')
  assert.equal(defaultedMeta.reasoning_effort, 'low')
  assert.equal(defaultedMeta.node_repl_auto_review_required, true)

  const explicit = buildResponsesRequest({
    model: 'gpt-5.5',
    sessionId: 'sess-review-model-explicit',
    reasoningEffort: 'medium',
    messages: reviewMessages,
    tools,
  }, { ...baseConfig, review_model: 'gpt-6.3-astra' })
  assert.equal(explicit.model, 'gpt-6.3-astra')
  assert.equal(explicit.reasoning.effort, 'medium')
  assert.equal(explicit.reasoning.context, 'all_turns')

  const adjusted = buildResponsesRequest({
    model: 'gpt-6.3-astra',
    sessionId: 'sess-review-model-adjusted',
    reasoningEffort: 'max',
    messages: reviewMessages,
    tools,
  }, { ...baseConfig, reviewModel: 'gpt-5.5' })
  assert.equal(adjusted.model, 'gpt-5.5')
  assert.deepEqual(adjusted.reasoning, { effort: 'medium' })
  assert.equal(adjusted.parallel_tool_calls, true)
  assert.equal(adjusted.tools.some((tool) => tool.name === 'web_search'), false)
  const adjustedMeta = JSON.parse(adjusted.client_metadata['x-codex-turn-metadata'])
  assert.equal(adjustedMeta.model, 'gpt-5.5')
  assert.equal(adjustedMeta.reasoning_effort, 'medium')
  assert.equal(adjustedMeta.node_repl_auto_review_required, false)

  const nonReview = buildResponsesRequest({
    model: 'gpt-5.5',
    sessionId: 'sess-normal',
    reasoningEffort: 'medium',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'normal turn' }] }],
    tools,
  }, { ...baseConfig, reviewModel: 'gpt-6.3-astra' })
  assert.equal(nonReview.model, 'gpt-5.5')
  assert.deepEqual(nonReview.reasoning, { effort: 'medium' })
})

test('buildResponsesRequest mirrors official synthetic and matched review model profiles', () => {
  const reviewMessages = [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'change' }] },
    { role: 'user', source: { kind: 'codex-review' }, content: [{ type: 'text', text: 'review' }] },
  ]
  const tools = [
    { name: 'exec_command', description: 'exec', parameters: { type: 'object', properties: {} } },
    { name: 'write_stdin', description: 'stdin', parameters: { type: 'object', properties: {} } },
    { name: 'apply_patch', description: 'patch', parameters: { type: 'object', properties: {} } },
    { name: 'view_image', description: 'view', parameters: { type: 'object', properties: {} } },
    { name: 'tool_search', description: 'search', parameters: { type: 'object', properties: {} } },
    { name: 'request_user_input', description: 'ask', parameters: { type: 'object', properties: {} } },
    { name: 'web_search', description: 'web', parameters: { type: 'object', properties: {} } },
    { name: 'exec', description: 'code mode', parameters: { type: 'object', properties: {} } },
    { name: 'wait', description: 'wait', parameters: { type: 'object', properties: {} } },
  ]
  const baseConfig = {
    freeformApplyPatch: true,
    namespaces: true,
    toolSearch: true,
    toolSearchCall: true,
    toolSearchOutput: true,
    goalObjectiveContext: true,
    hostedWebSearch: true,
    toolsContext: true,
    deferTools: true,
    skillsInstructions: false,
    __permissionText: 'Filesystem sandboxing defines which files can be read or written. `sandbox_mode` is `read-only`: The sandbox only permits reading files. Network access is restricted.',
  }
  const request = (model, options = {}) => buildResponsesRequest({
    model,
    sessionId: `sess-${options.name ?? 'review'}`,
    system: 'BASE',
    messages: reviewMessages,
    tools,
    ...options,
  }, {
    ...baseConfig,
    ...(options.reviewModel === undefined ? {} : { reviewModel: options.reviewModel }),
    ...(options.__reasoningEffortDefaulted === true ? { __reasoningEffortDefaulted: true } : {}),
  })

  const synthetic = request('gpt-5.5', {
    name: 'synthetic',
    reviewModel: 'nonexistent-model',
    __reasoningEffortDefaulted: true,
  })
  assert.equal(synthetic.model, 'nonexistent-model')
  assert.deepEqual(synthetic.reasoning, { summary: 'auto' })
  assert.equal(Object.hasOwn(synthetic, 'text'), false)
  assert.equal(synthetic.parallel_tool_calls, true)
  assert.deepEqual(
    synthetic.tools.map((tool) => tool.type === 'namespace'
      ? `${tool.name}:${tool.tools.map((inner) => inner.name).join(',')}`
      : tool.name),
    ['exec_command', 'write_stdin', 'message_user:request_user_input', 'view_image'],
  )
  const syntheticDeveloper = synthetic.input.find((item) => item.role === 'developer'
    && item.content?.some((part) => part.text?.startsWith('<permissions instructions>')))
  assert.equal(syntheticDeveloper.content.length, 1)
  assert.equal(syntheticDeveloper.content[0].text.startsWith('<permissions instructions>'), true)
  const syntheticMeta = JSON.parse(synthetic.client_metadata['x-codex-turn-metadata'])
  assert.equal(syntheticMeta.model, 'nonexistent-model')
  assert.equal(Object.hasOwn(syntheticMeta, 'reasoning_effort'), false)
  assert.equal(syntheticMeta.node_repl_auto_review_required, false)
  assert.equal(syntheticMeta.node_repl_disabled, false)

  const explicitHigh = request('gpt-5.5', {
    name: 'synthetic-high',
    reviewModel: 'nonexistent-model',
    reasoningEffort: 'high',
    __reasoningEffortDefaulted: false,
  })
  assert.deepEqual(explicitHigh.reasoning, { effort: 'high', summary: 'auto' })
  assert.equal(JSON.parse(explicitHigh.client_metadata['x-codex-turn-metadata']).reasoning_effort, 'high')

  const upperCase = request('gpt-5.5', {
    name: 'synthetic-upper',
    reviewModel: 'GPT-5.5',
    __reasoningEffortDefaulted: true,
  })
  assert.equal(upperCase.model, 'GPT-5.5')
  assert.deepEqual(upperCase.reasoning, { summary: 'auto' })
  assert.equal(Object.hasOwn(upperCase, 'text'), false)

  assert.throws(() => request('gpt-5.5', { name: 'empty', reviewModel: '' }), /reviewModel must not be empty/)
  assert.throws(() => request('gpt-5.5', { name: 'space', reviewModel: '   ' }), /reviewModel must not be empty/)

  const namespaced = request('gpt-5.5', {
    name: 'namespaced-astra',
    reviewModel: 'openai/gpt-6.3-astra',
    __reasoningEffortDefaulted: true,
  })
  assert.equal(namespaced.model, 'openai/gpt-6.3-astra')
  assert.deepEqual(namespaced.reasoning, { effort: 'low', context: 'all_turns' })
  assert.equal(namespaced.parallel_tool_calls, false)
  assert.equal(namespaced.tools, undefined)
  assert.ok(Array.isArray(namespaced.input[0].tools))
  assert.deepEqual(namespaced.text, { verbosity: 'low' })
  const namespacedMeta = JSON.parse(namespaced.client_metadata['x-codex-turn-metadata'])
  assert.equal(namespacedMeta.model, 'openai/gpt-6.3-astra')
  assert.equal(namespacedMeta.reasoning_effort, 'low')
  assert.equal(namespacedMeta.node_repl_auto_review_required, true)

  const prefix = request('gpt-6.3-astra', {
    name: 'prefix-gpt55',
    reviewModel: 'gpt-5.5-extra',
    reasoningEffort: 'max',
    __reasoningEffortDefaulted: false,
  })
  assert.equal(prefix.model, 'gpt-5.5-extra')
  assert.deepEqual(prefix.reasoning, { effort: 'medium' })
  assert.deepEqual(prefix.text, { verbosity: 'low' })
  assert.equal(prefix.tools.some((tool) => tool.name === 'apply_patch'), true)
  assert.equal(prefix.tools.some((tool) => tool.type === 'tool_search'), true)
  assert.equal(prefix.tools.some((tool) => tool.name === 'request_user_input'
    || (tool.type === 'namespace' && tool.name === 'message_user')), false)
  const prefixMeta = JSON.parse(prefix.client_metadata['x-codex-turn-metadata'])
  assert.equal(prefixMeta.model, 'gpt-5.5-extra')
  assert.equal(prefixMeta.reasoning_effort, 'medium')
  assert.equal(prefixMeta.node_repl_auto_review_required, false)
})

test('streamResponses uses the review model for Responses Lite headers and defaulted effort', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  const calls = []
  globalThis.fetch = async (_url, init) => {
    calls.push(init)
    const sse = [
      { type: 'response.output_text.delta', output_index: 0, delta: 'ok' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'm1', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] } },
      { type: 'response.completed', response: { id: 'r1', status: 'completed', output: [] } },
    ].map((event, index) => ({ ...event, sequence_number: index }))
    const body = `${sse.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    const header = (adapterDefaults) => ({
      config: { provider: 'codex-replica', model: 'gpt-5.5', reasoningEffort: 'medium' },
      ...(adapterDefaults ? { adapterDefaults } : {}),
    })
    const ctxWith = (headerValue) => ({
      get(name) {
        if (name === 'sessions') {
          return {
            get: (id) => ({ id, header: { cwd: '/tmp' }, requestHeader: () => headerValue }),
          }
        }
        return undefined
      },
    })
    const messages = [{ role: 'user', source: { kind: 'codex-review' }, content: [{ type: 'text', text: 'review' }] }]
    for await (const _chunk of streamResponses(ctxWith(header({ reasoningEffort: true })), {
      model: 'gpt-5.5',
      sessionId: 'sess-review-defaulted',
      reasoningEffort: 'medium',
      messages,
      tools: [],
    }, {
      baseURL: 'http://127.0.0.1:9/v1',
      apiKeyEnv: 'WBCN_API_KEY',
      reviewModel: 'gpt-6.3-astra',
      skillsInstructions: false,
    })) { /* drain */ }
    const defaultedCall = calls.at(-1)
    const defaultedBody = JSON.parse(defaultedCall.body)
    assert.equal(defaultedBody.model, 'gpt-6.3-astra')
    assert.equal(defaultedBody.reasoning.effort, 'low')
    assert.equal(defaultedCall.headers['x-openai-internal-codex-responses-lite'], 'true')

    for await (const _chunk of streamResponses(ctxWith(header(undefined)), {
      model: 'gpt-5.5',
      sessionId: 'sess-review-explicit',
      reasoningEffort: 'medium',
      messages,
      tools: [],
    }, {
      baseURL: 'http://127.0.0.1:9/v1',
      apiKeyEnv: 'WBCN_API_KEY',
      reviewModel: 'gpt-6.3-astra',
      skillsInstructions: false,
    })) { /* drain */ }
    const explicitCall = calls.at(-1)
    const explicitBody = JSON.parse(explicitCall.body)
    assert.equal(explicitBody.model, 'gpt-6.3-astra')
    assert.equal(explicitBody.reasoning.effort, 'medium')
    assert.equal(explicitCall.headers['x-openai-internal-codex-responses-lite'], 'true')

    for await (const _chunk of streamResponses(ctxWith(header({ reasoningEffort: true })), {
      model: 'gpt-5.5',
      sessionId: 'sess-review-namespaced',
      reasoningEffort: 'medium',
      messages,
      tools: [],
    }, {
      baseURL: 'http://127.0.0.1:9/v1',
      apiKeyEnv: 'WBCN_API_KEY',
      reviewModel: 'openai/gpt-6.3-astra',
      skillsInstructions: false,
    })) { /* drain */ }
    const namespacedCall = calls.at(-1)
    const namespacedBody = JSON.parse(namespacedCall.body)
    assert.equal(namespacedBody.model, 'openai/gpt-6.3-astra')
    assert.deepEqual(namespacedBody.reasoning, { effort: 'low', context: 'all_turns' })
    assert.equal(namespacedCall.headers['x-openai-internal-codex-responses-lite'], 'true')

    for await (const _chunk of streamResponses(ctxWith(header({ reasoningEffort: true })), {
      model: 'gpt-5.5',
      sessionId: 'sess-review-synthetic',
      reasoningEffort: 'medium',
      messages,
      tools: [],
    }, {
      baseURL: 'http://127.0.0.1:9/v1',
      apiKeyEnv: 'WBCN_API_KEY',
      reviewModel: 'nonexistent-model',
      skillsInstructions: false,
    })) { /* drain */ }
    const syntheticCall = calls.at(-1)
    const syntheticBody = JSON.parse(syntheticCall.body)
    assert.equal(syntheticBody.model, 'nonexistent-model')
    assert.deepEqual(syntheticBody.reasoning, { summary: 'auto' })
    assert.equal(Object.hasOwn(syntheticBody, 'text'), false)
    assert.equal(syntheticCall.headers['x-openai-internal-codex-responses-lite'], undefined)
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})
