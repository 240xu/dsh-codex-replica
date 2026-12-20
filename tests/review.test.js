import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  REVIEW_UNCOMMITTED_PROMPT,
  adjustReviewEffort,
  parseReviewInput,
  resolveBaseBranchPrompt,
  reviewBaseBranchBackupPrompt,
  reviewCommitPrompt,
  reviewRequestMessage,
} from '../src/review.js'
import {
  buildResponsesRequest,
  streamResponses,
} from '../src/responses-transport.js'
import { registerModeCommands, reviewRubricText } from '../src/modes.js'
import { registerContext } from '../src/context.js'
import {
  presetConfigOverrides,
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
    assert.equal(reviewRequestMessage('--base --help', { cwd: repo.dir }).content[0].text, reviewBaseBranchBackupPrompt('--help'))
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

test('reviewModel preset config propagates and review effort follows official rules', () => {
  try {
    setPresetTransportConfig({ reviewModel: ' gpt-6.3-astra ' })
    assert.equal(presetConfigOverrides({}).reviewModel, 'gpt-6.3-astra')
    setPresetTransportConfig({ review_model: 'gpt-5.5' })
    assert.equal(presetConfigOverrides({}).reviewModel, 'gpt-5.5')
  } finally {
    resetPresetTransportConfig()
  }
  assert.equal(presetConfigOverrides({}).reviewModel, undefined)

  assert.equal(adjustReviewEffort({ parentModel: 'gpt-5.5', reviewModel: 'gpt-6.3-astra', defaulted: true }), 'low')
  assert.equal(adjustReviewEffort({ parentModel: 'gpt-5.5', reviewModel: 'gpt-6.3-astra', effort: 'medium' }), 'medium')
  assert.equal(adjustReviewEffort({ parentModel: 'gpt-6.3-astra', reviewModel: 'gpt-5.5', effort: 'max' }), 'medium')
  assert.equal(adjustReviewEffort({ parentModel: 'gpt-6.3-astra', reviewModel: 'gpt-5.5', effort: 'persistent' }), 'medium')
  assert.equal(adjustReviewEffort({ parentModel: 'gpt-5.5', reviewModel: 'gpt-5.5', effort: 'max' }), 'max')
  assert.equal(adjustReviewEffort({ parentModel: 'gpt-5.5', reviewModel: 'gpt-6.3-astra', effort: 'max' }), 'max')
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
      reviewModel: 'gpt-6.3-astra',
      skillsInstructions: false,
    })) { /* drain */ }
    const explicitCall = calls.at(-1)
    const explicitBody = JSON.parse(explicitCall.body)
    assert.equal(explicitBody.model, 'gpt-6.3-astra')
    assert.equal(explicitBody.reasoning.effort, 'medium')
    assert.equal(explicitCall.headers['x-openai-internal-codex-responses-lite'], 'true')
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})
