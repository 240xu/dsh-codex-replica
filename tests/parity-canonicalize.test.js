import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalize, createCanonicalState, diffValues } from '../scripts/parity-canonicalize.js'
import { createIsolatedWorkRoot, pathHasGitAncestor, prepareProfileDirectory, REQUIRED_BUNDLES } from '../scripts/harness-utils.js'

const UUID = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

function body({
  sessionId = `codex-${UUID(1)}`,
  turnId = UUID(2),
  windowNumber = 0,
  itemIds = [UUID(10), UUID(11)],
  toolOutput = 'Chunk ID: abc123\nWall time: 0.1 seconds\nOutput:\nOK',
  historyInitialization = 'new',
  developerText = 'developer text',
  timestamp = 1700000000000,
} = {}) {
  const threadId = sessionId
  const windowId = `${threadId}:${windowNumber}`
  const meta = {
    installation_id: UUID(99),
    session_id: sessionId,
    thread_id: threadId,
    agent_name: '/root',
    turn_id: turnId,
    window_id: windowId,
    window_number: windowNumber,
    context_window_id: UUID(3),
    request_kind: 'turn',
    history_initialization: historyInitialization,
    root_turn_id: turnId,
    thread_source: 'user',
    turn_trigger: 'exec',
    sandbox: 'seccomp',
    sandbox_mode: 'read-only',
    turn_started_at_unix_ms: timestamp,
  }
  return {
    model: 'gpt-5.5',
    stream: true,
    prompt_cache_key: sessionId,
    client_metadata: {
      session_id: sessionId,
      thread_id: threadId,
      'x-codex-window-id': windowId,
      turn_id: turnId,
      root_turn_id: turnId,
      'x-codex-installation-id': UUID(99),
      originator: 'codex_exec',
      'x-codex-turn-metadata': JSON.stringify(meta),
    },
    input: [
      { type: 'message', id: `msg_${itemIds[0]}`, role: 'developer', content: [{ type: 'input_text', text: developerText }] },
      { type: 'function_call_output', id: `fco_${itemIds[1]}`, call_id: 'call_1', output: toolOutput },
    ],
  }
}

function compare(a, b, options = {}) {
  const diffs = []
  diffValues(canonicalize(a, options), canonicalize(b, options), '', diffs)
  return diffs
}

test('canonicalize shares placeholders across requests and catches cross-request identity changes', () => {
  const officialState = createCanonicalState()
  const dshState = createCanonicalState()
  const official1 = body({ sessionId: UUID(1) })
  const dsh1 = body({ sessionId: `codex-${UUID(50)}`, turnId: UUID(51), itemIds: [UUID(52), UUID(53)] })
  const firstDiffs = []
  diffValues(
    canonicalize(official1, { state: officialState, side: 'official' }),
    canonicalize(dsh1, { state: dshState, side: 'dsh' }),
    '',
    firstDiffs,
  )
  assert.deepEqual(firstDiffs, [])

  // Second request reuses the same IDs on both sides: the shared maps must keep them linked.
  const official2 = body({ sessionId: UUID(1), turnId: UUID(2), itemIds: [UUID(10), UUID(11)] })
  const dsh2 = body({ sessionId: `codex-${UUID(50)}`, turnId: UUID(51), itemIds: [UUID(52), UUID(53)] })
  const secondDiffs = []
  diffValues(
    canonicalize(official2, { state: officialState, side: 'official' }),
    canonicalize(dsh2, { state: dshState, side: 'dsh' }),
    '',
    secondDiffs,
  )
  assert.deepEqual(secondDiffs, [])

  // A DSH request 2 that switches to a fresh session ID is caught by the shared map.
  const changedSession = body({ sessionId: `codex-${UUID(70)}`, turnId: UUID(51), itemIds: [UUID(52), UUID(53)] })
  const changedDiffs = []
  diffValues(
    canonicalize(official2, { state: officialState, side: 'official' }),
    canonicalize(changedSession, { state: dshState, side: 'dsh' }),
    '',
    changedDiffs,
  )
  assert.ok(changedDiffs.some((entry) => entry.path === 'prompt_cache_key'))
  // A DSH request 2 that switches to a fresh item ID is caught too.
  const changedItem = body({ sessionId: `codex-${UUID(50)}`, turnId: UUID(51), itemIds: [UUID(71), UUID(53)] })
  const changedItemDiffs = []
  diffValues(
    canonicalize(official2, { state: officialState, side: 'official' }),
    canonicalize(changedItem, { state: dshState, side: 'dsh' }),
    '',
    changedItemDiffs,
  )
  assert.ok(changedItemDiffs.some((entry) => entry.path === 'input[0].id'))
})

test('canonicalize catches duplicate generated item IDs', () => {
  const official = body()
  const duplicate = body()
  duplicate.input[1] = { ...duplicate.input[0], type: 'function_call_output', call_id: 'call_1' }
  const diffs = []
  diffValues(canonicalize(official), canonicalize(duplicate), '', diffs)
  assert.ok(diffs.some((entry) => entry.path.startsWith('input[')))
})

test('canonicalize validates session, window, and timestamp shapes', () => {
  assert.throws(() => canonicalize(body({ sessionId: 'not-a-uuid' }), { side: 'dsh' }), /has invalid shape/)
  assert.doesNotThrow(() => canonicalize(body({ sessionId: `codex-${UUID(1)}` })))
  const badWindow = body()
  const meta = JSON.parse(badWindow.client_metadata['x-codex-turn-metadata'])
  meta.window_id = `${meta.thread_id}:99`
  badWindow.client_metadata['x-codex-window-id'] = meta.window_id
  badWindow.client_metadata['x-codex-turn-metadata'] = JSON.stringify(meta)
  assert.throws(() => canonicalize(badWindow), /does not match window_number/)
  const badTimestamp = body()
  const badMeta = JSON.parse(badTimestamp.client_metadata['x-codex-turn-metadata'])
  badMeta.turn_started_at_unix_ms = '1700000000000'
  badTimestamp.client_metadata['x-codex-turn-metadata'] = JSON.stringify(badMeta)
  assert.throws(() => canonicalize(badTimestamp), /turn_started_at_unix_ms must be a finite number/)
})

test('command_sessions normalizes only session tokens and preserves omitted counts', () => {
  const a = body({
    toolOutput: 'Process running with session ID 15484\nProcess running with session ID 15485',
    developerText: '<command_sessions>running 15484 | exited; poll to collect 15485 | 4 omitted</command_sessions>',
  })
  const b = body({
    toolOutput: 'Process running with session ID 1000\nProcess running with session ID 1001',
    developerText: '<command_sessions>running 1000 | exited; poll to collect 1001 | 4 omitted</command_sessions>',
  })
  assert.deepEqual(compare(a, b), [])
  const wrongCount = body({
    toolOutput: 'Process running with session ID 1000\nProcess running with session ID 1001',
    developerText: '<command_sessions>running 1000 | exited; poll to collect 1001 | 99 omitted</command_sessions>',
  })
  assert.ok(compare(a, wrongCount).some((entry) => entry.path.includes('content')))
  const wrongNumber = body({
    toolOutput: 'Process running with session ID 1000\nProcess running with session ID 1001',
    developerText: '<command_sessions>running 1000 1002 | exited; poll to collect 1001 | 4 omitted</command_sessions>',
  })
  assert.ok(compare(a, wrongNumber).length > 0)
})

test('unified-exec session IDs and CODEX env placeholders normalize dynamically', () => {
  const make = (sessionId, sessionNumber) => ({
    ...body({
      sessionId,
      toolOutput: `Process running with session ID ${sessionNumber}\nCODEX_THREAD_ID=${sessionId}\nCODEX_SESSION_ID=${sessionId}\nOriginal token count: 55`,
    }),
    input: [
      { type: 'function_call', id: 'fc_write', call_id: 'call_write', name: 'write_stdin', arguments: JSON.stringify({ session_id: sessionNumber, chars: '', yield_time_ms: 100 }) },
      { type: 'function_call_output', id: 'fco_1', call_id: 'call_1', output: `Process running with session ID ${sessionNumber}\nCODEX_THREAD_ID=${sessionId}\nCODEX_SESSION_ID=${sessionId}\nOriginal token count: 55` },
    ],
  })
  const diffs = compare(make(`codex-${UUID(1)}`, 15484), make(UUID(50), 1000))
  // Without shared request state the thread/session env placeholders are
  // allocated independently per side; with per-side state compare() still
  // matches because both placeholders are deterministic first-seen values.
  assert.deepEqual(diffs, [])
  const normalized = canonicalize(make(`codex-${UUID(1)}`, 15484), { side: 'official' }, createCanonicalState())
  assert.match(normalized.input[0].arguments, /<session:1>/)
  assert.match(normalized.input[1].output, /CODEX_THREAD_ID=<id:/)
  assert.match(normalized.input[1].output, /Original token count: <tokens>/)
})

test('runtime text normalization is limited to tool outputs', () => {
  const a = body({ toolOutput: 'Chunk ID: aaaaaa\nWall time: 0.1 seconds\nOutput:\nOK' })
  const b = body({ toolOutput: 'Chunk ID: bbbbbb\nWall time: 0.2 seconds\nOutput:\nOK' })
  assert.deepEqual(compare(a, b), [])
  const abortedA = body({ toolOutput: 'aborted by user after 0.1s' })
  const abortedB = body({ toolOutput: 'aborted by user after 0.0s' })
  assert.deepEqual(compare(abortedA, abortedB), [])
  const abortedDev = body({ developerText: 'aborted by user after 0.1s' })
  const abortedDevB = body({ developerText: 'aborted by user after 0.0s' })
  assert.ok(compare(abortedDev, abortedDevB).length > 0)
  const devA = body({ developerText: 'Wall time: 0.1 seconds' })
  const devB = body({ developerText: 'Wall time: 0.2 seconds' })
  assert.ok(compare(devA, devB).length > 0)
})

test('history_initialization only changes through an explicit mapper', () => {
  const official = body({ historyInitialization: 'cold_resume' })
  const warm = body({ historyInitialization: 'new' })
  assert.ok(compare(official, warm).some((entry) => entry.path.includes('history_initialization')))
  const diffs = []
  diffValues(
    canonicalize(official, { side: 'official', historyInitialization: (value) => value === 'cold_resume' ? 'warm-followup' : value }),
    canonicalize(warm, { side: 'dsh', historyInitialization: (value) => value === 'new' ? 'warm-followup' : value }),
    '',
    diffs,
  )
  assert.deepEqual(diffs, [])
})

test('createIsolatedWorkRoot chooses a path without a .git ancestor', async () => {
  const root = await createIsolatedWorkRoot('codex-harness-test-')
  try {
    assert.equal(pathHasGitAncestor(root), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('prepareProfileDirectory is hermetic by default and validates explicit profiles', async () => {
  const base = await mkdtemp(join(tmpdir(), 'codex-profile-test-'))
  const previous = process.env.CODEX_MOCK_PROFILE
  try {
    delete process.env.CODEX_MOCK_PROFILE
    const profile = join(base, 'profiles', 'codesdk')
    const root = join(base, 'plugin-root')
    await mkdir(root, { recursive: true })
    await writeFile(join(root, 'package.json'), '{"name":"@local/dsh-codex-replica"}')
    await prepareProfileDirectory({ profileDir: profile, root })
    const manifest = JSON.parse(await readFile(join(profile, 'package.json'), 'utf8'))
    assert.deepEqual(manifest.dsh.profile.bundles, REQUIRED_BUNDLES)
    assert.equal(manifest.dependencies['@local/dsh-codex-replica'], `link:${root}`)

    process.env.CODEX_MOCK_PROFILE = join(base, 'missing')
    await assert.rejects(
      () => prepareProfileDirectory({ profileDir: join(base, 'bad'), root }),
      /source profile not found/,
    )

    const bad = join(base, 'bad-source')
    await mkdir(bad, { recursive: true })
    await writeFile(join(bad, 'package.json'), '{ not-json')
    process.env.CODEX_MOCK_PROFILE = bad
    await assert.rejects(
      () => prepareProfileDirectory({ profileDir: join(base, 'bad2'), root }),
      /invalid source profile package\.json/,
    )
  } finally {
    if (previous === undefined) delete process.env.CODEX_MOCK_PROFILE
    else process.env.CODEX_MOCK_PROFILE = previous
    await rm(base, { recursive: true, force: true })
  }
})

test('canonicalize normalizes only well-formed environment_context dates', () => {
  const inputBody = (date) => ({
    model: 'gpt-5.5',
    input: [
      {
        type: 'message',
        role: 'user',
        content: [{
          type: 'input_text',
          text: `<environment_context>\n  <cwd>/work</cwd>\n  <current_date>${date}</current_date>\n</environment_context>`,
        }],
      },
    ],
  })
  const first = canonicalize(inputBody('2026-12-20'))
  const second = canonicalize(inputBody('2026-12-21'))
  assert.deepEqual(first, second)
  assert.match(first.input[0].content[0].text, /<current_date><date><\/date><\/current_date>/)
  const malformed = canonicalize(inputBody('2026-1-1'))
  assert.match(malformed.input[0].content[0].text, /<current_date>2026-1-1<\/current_date>/)
})
