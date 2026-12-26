import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildResponsesRequest } from '../src/responses-transport.js'
import { rememberSubagentPath, resetSubagentPaths } from '../src/subagent-paths.js'
import {
  aliasChildFork,
  captureChildForkSnapshot,
  childForkStoreDir,
  forkHistoryCacheStatsForTests,
  lookupChildFork,
  rememberRequestInput,
  rememberResponseToolItems,
  resetForkHistoryForTests,
  resetForkHistoryPersistenceForTests,
} from '../src/fork-history.js'

const TTL_MS = 24 * 60 * 60 * 1000
const MAX_SNAPSHOT_FILES = 128
const MAX_ALIAS_FILES = 512
const MAX_STRING_CHARS = 32 * 1024
const STORE_FILE_PATTERN = /^[0-9a-f]{64}\.json$/

const RLITE_TOOLS = [
  'exec', 'wait', 'request_user_input_async', 'send_message_to_user_async', 'list_agent_models',
  'sleep', 'followup_task', 'interrupt_agent', 'list_agents', 'send_message', 'spawn_agent', 'wait_agent',
].map((name) => ({ name, description: name, parameters: { type: 'object', properties: {} } }))

function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

function snapshotPathFor(childId) {
  return join(childForkStoreDir(), 'snapshots', `${sha256(childId)}.json`)
}

function aliasPathFor(alias) {
  return join(childForkStoreDir(), 'aliases', `${sha256(alias)}.json`)
}

function pathState(path) {
  try {
    const stats = statSync(path)
    if (!stats.isDirectory()) return { kind: 'file', size: stats.size, mtimeMs: stats.mtimeMs }
    const entries = readdirSync(path, { withFileTypes: true })
      .map((entry) => [entry.name, pathState(join(path, entry.name))])
      .sort(([left], [right]) => left.localeCompare(right))
    return { kind: 'directory', mtimeMs: stats.mtimeMs, entries }
  } catch {
    return { kind: 'absent' }
  }
}

// Every test pins HOME and DSH_HOME inside a fresh temp root, restores them
// afterwards, and verifies the caller's real fork store was never touched.
function withTestStore(fn) {
  const root = mkdtempSync(join(tmpdir(), 'codex-fork-persistence-'))
  const previousDshHome = process.env.DSH_HOME
  const previousHome = process.env.HOME
  const outerHome = previousHome || homedir()
  const outerStore = join(outerHome, '.dsh', 'state', 'codex-replica', 'child-forks')
  const outerBefore = pathState(outerStore)
  const tempHome = join(root, 'home')
  const tempDshHome = join(root, 'dsh-home')
  mkdirSync(tempHome, { recursive: true, mode: 0o700 })
  mkdirSync(tempDshHome, { recursive: true, mode: 0o700 })
  process.env.HOME = tempHome
  process.env.DSH_HOME = tempDshHome
  resetForkHistoryForTests()
  resetForkHistoryPersistenceForTests()
  resetSubagentPaths()
  try {
    fn({ root, tempHome, tempDshHome })
    assert.deepEqual(
      pathState(outerStore),
      outerBefore,
      'fork persistence tests must not create or modify files outside their temp root',
    )
    assert.ok(childForkStoreDir().startsWith(root), 'fork store must resolve inside the temp root')
  } finally {
    resetForkHistoryForTests()
    resetForkHistoryPersistenceForTests()
    resetSubagentPaths()
    if (previousDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousDshHome
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    rmSync(root, { recursive: true, force: true })
  }
}

function parentInputFor(parentId) {
  return [
    {
      type: 'additional_tools',
      role: 'developer',
      tools: [{
        name: 'functions',
        tools: [{ name: 'exec' }, { name: 'request_user_input_async' }, { name: 'send_message_to_user_async' }],
      }],
    },
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'BASE' }] },
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'PERMS' }] },
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<multi_agent_role>root</multi_agent_role>' }] },
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<multi_agent_mode>mode</multi_agent_mode>' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: `<environment_context>\n  <cwd>/w/${parentId}</cwd>\n</environment_context>` }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: `parent prompt ${parentId}` }] },
  ]
}

function spawnToolItems(callId, taskName, message) {
  return [{
    type: 'function_call',
    id: `fc_${callId}`,
    call_id: callId,
    name: 'spawn_agent',
    namespace: 'collaboration',
    arguments: JSON.stringify({ task_name: taskName, message }),
    status: 'completed',
  }]
}

function captureFork({ childId, parentId, callId = 'call_spawn_1', taskName = 'worker', taskPath = '/root/worker', message = 'Reply CHILD' }) {
  rememberSubagentPath(parentId, { taskPath: '/root', rootId: parentId, name: 'root' })
  rememberSubagentPath(childId, { taskPath, parentPath: '/root', rootId: parentId, name: taskName })
  captureChildForkSnapshot({
    childId,
    parentSessionId: parentId,
    callId,
    taskName,
    taskPath,
    message,
    authorPath: '/root',
    fork: true,
  })
}

function buildForkChildRequest(childId, parentId, options = {}) {
  const headerParent = Object.hasOwn(options, 'headerParent') ? options.headerParent : parentId
  const sessionState = options.historyInitialization === undefined ? {} : { historyInitialization: options.historyInitialization }
  const parentState = { contextWindowId: `ctx-${parentId}` }
  return buildResponsesRequest({
    model: 'gpt-6.3-astra',
    sessionId: childId,
    system: 'BASE\n\nFilesystem sandboxing defines which files can be read or written.',
    messages: [
      { role: 'user', source: { kind: 'codex-context' }, content: [{ type: 'text', text: '<environment_context>child</environment_context>' }] },
      {
        role: 'user',
        source: { kind: 'agent-message', senderSessionId: parentId },
        content: [{ type: 'text', text: 'Agent lead sent a message: ' }, { type: 'text', text: 'Reply CHILD' }],
      },
    ],
    tools: RLITE_TOOLS,
  }, {
    skillsInstructions: false,
    toolsContext: true,
    __permissionText: 'Filesystem sandboxing defines which files can be read or written.',
    __sessionHeader: {
      id: childId,
      ...(headerParent === undefined ? {} : { parentSession: headerParent }),
      origin: 'subagent',
      delegationDepth: 1,
    },
    __state: { sessions: new Map([[parentId, parentState], [childId, sessionState]]) },
  })
}

function storeFileCount() {
  const root = childForkStoreDir()
  let count = 0
  for (const directory of ['snapshots', 'aliases']) {
    const path = join(root, directory)
    if (existsSync(path)) count += readdirSync(path).filter((name) => STORE_FILE_PATTERN.test(name)).length
  }
  return count
}

function assertForkReplay(body, parentId, callId = 'call_spawn_1') {
  const texts = body.input.map((item) => item?.content?.[0]?.text ?? item?.type ?? item?.role)
  assert.ok(texts.includes(`parent prompt ${parentId}`), 'parent prompt is replayed')
  const env = texts.find((text) => typeof text === 'string' && text.includes(`<cwd>/w/${parentId}</cwd>`))
  assert.ok(env, 'parent environment context is replayed')
  const spawnCall = body.input.find((item) => item.type === 'function_call' && item.call_id === callId)
  assert.ok(spawnCall, 'spawn call is replayed')
  assert.equal(spawnCall.name, 'spawn_agent')
  const aborted = body.input.find((item) => item.type === 'function_call_output' && item.call_id === callId)
  assert.equal(aborted?.output, 'aborted')
  const preface = body.input.find((item) => item.role === 'developer'
    && String(item.content?.[0]?.text).startsWith('You are now a newly spawned child agent.'))
  assert.ok(preface, 'fork preface is replayed')
  const newTask = body.input.find((item) => item.type === 'agent_message')
  assert.ok(newTask, 'NEW_TASK agent message is present')
  assert.equal(newTask.author, '/root')
  assert.equal(newTask.recipient, '/root/worker')
  assert.equal(newTask.content[1]?.encrypted_content, 'Reply CHILD')
  const meta = JSON.parse(body.client_metadata['x-codex-turn-metadata'])
  assert.equal(meta.history_initialization, 'warm_fork')
  assert.equal(meta.context_window_id, `ctx-${parentId}`)
  assert.equal(body.input.some((item) => item.role === 'user' && String(item.content?.[0]?.text).includes('Agent lead sent a message')), false)
}

test('FIFO eviction of more than 64 children restores full fork snapshot from durable store', () => {
  withTestStore(() => {
    const parentId = 'fifo-parent'
    rememberRequestInput(parentId, parentInputFor(parentId))
    rememberResponseToolItems(parentId, spawnToolItems('call_spawn_1', 'worker', 'Reply CHILD'))
    captureFork({ childId: 'fifo-child-0', parentId })
    const baseline = buildForkChildRequest('fifo-child-0', parentId)
    assertForkReplay(baseline, parentId)
    // Baseline captures the exact parent prefix. Later recovered bodies must
    // match it item for item, not merely contain a few markers.
    const expectedInput = JSON.parse(JSON.stringify(baseline.input))
    const expectedMeta = JSON.parse(baseline.client_metadata['x-codex-turn-metadata'])

    for (let index = 1; index <= 64; index += 1) {
      const otherParent = `fifo-other-parent-${index}`
      const otherChild = `fifo-other-child-${index}`
      rememberRequestInput(otherParent, parentInputFor(otherParent))
      rememberResponseToolItems(otherParent, spawnToolItems(`call_other_${index}`, 'worker', `Other ${index}`))
      captureFork({
        childId: otherChild,
        parentId: otherParent,
        callId: `call_other_${index}`,
        message: `Other ${index}`,
      })
    }
    assert.equal(lookupChildFork('fifo-other-child-1') !== undefined, true)
    assert.equal(forkHistoryCacheStatsForTests().primaries, 64)

    const recovered = buildForkChildRequest('fifo-child-0', parentId)
    assertForkReplay(recovered, parentId)
    assert.deepEqual(recovered.input, expectedInput)
    const recoveredMeta = JSON.parse(recovered.client_metadata['x-codex-turn-metadata'])
    delete recoveredMeta.turn_started_at_unix_ms
    delete expectedMeta.turn_started_at_unix_ms
    assert.deepEqual(recoveredMeta, expectedMeta)
  })
})

test('cold restore (empty memory cache) recovers the fork snapshot from durable store', () => {
  withTestStore(() => {
    const parentId = 'cold-parent'
    rememberRequestInput(parentId, parentInputFor(parentId))
    rememberResponseToolItems(parentId, spawnToolItems('call_cold', 'worker', 'Reply CHILD'))
    captureFork({ childId: 'cold-child', parentId, callId: 'call_cold' })
    const before = buildForkChildRequest('cold-child', parentId)
    assertForkReplay(before, parentId, 'call_cold')

    // Simulate a fresh process: all in-process fork tables are gone while the
    // child's durable metadata remains on disk.
    resetForkHistoryForTests()
    assert.deepEqual(forkHistoryCacheStatsForTests(), { primaries: 0, keys: 0 })

    const after = buildForkChildRequest('cold-child', parentId)
    assertForkReplay(after, parentId, 'call_cold')
    assert.deepEqual(after.input, before.input)
    const beforeMeta = JSON.parse(before.client_metadata['x-codex-turn-metadata'])
    const afterMeta = JSON.parse(after.client_metadata['x-codex-turn-metadata'])
    delete beforeMeta.turn_started_at_unix_ms
    delete afterMeta.turn_started_at_unix_ms
    assert.deepEqual(afterMeta, beforeMeta)
  })
})

test('aliases are recovered after eviction and do not consume child cache slots', () => {
  withTestStore(() => {
    const parentId = 'alias-parent'
    rememberRequestInput(parentId, parentInputFor(parentId))
    rememberResponseToolItems(parentId, spawnToolItems('call_alias', 'worker', 'Reply CHILD'))
    captureFork({ childId: 'alias-child-0', parentId, callId: 'call_alias' })
    for (let index = 0; index < 70; index += 1) {
      aliasChildFork(`alias-child-0-alias-${index}`, 'alias-child-0')
    }
    aliasChildFork('alias-child-0-real-session', 'alias-child-0')
    const stats = forkHistoryCacheStatsForTests()
    assert.equal(stats.primaries, 1)
    assert.ok(stats.keys >= 72)

    for (let index = 1; index <= 63; index += 1) {
      const otherParent = `alias-other-parent-${index}`
      const otherChild = `alias-other-child-${index}`
      rememberRequestInput(otherParent, parentInputFor(otherParent))
      rememberResponseToolItems(otherParent, spawnToolItems(`call_alias_other_${index}`, 'worker', `Other ${index}`))
      captureFork({
        childId: otherChild,
        parentId: otherParent,
        callId: `call_alias_other_${index}`,
        message: `Other ${index}`,
      })
    }
    // 70 aliases plus 64 primary children still fit: aliases share one slot.
    assert.equal(forkHistoryCacheStatsForTests().primaries, 64)
    assert.equal(forkHistoryCacheStatsForTests().keys > 64, true)

    const recoveredByPrimary = buildForkChildRequest('alias-child-0', parentId)
    assertForkReplay(recoveredByPrimary, parentId, 'call_alias')
    const recoveredByAlias = buildForkChildRequest('alias-child-0-real-session', parentId)
    assertForkReplay(recoveredByAlias, parentId, 'call_alias')
    assert.deepEqual(recoveredByAlias.input, recoveredByPrimary.input)

    resetForkHistoryForTests()
    const recoveredFromDisk = buildForkChildRequest('alias-child-0-real-session', parentId)
    assertForkReplay(recoveredFromDisk, parentId, 'call_alias')
    assert.deepEqual(recoveredFromDisk.input, recoveredByPrimary.input)
  })
})

test('fork metadata is ignored when the child session header names another or no parent', () => {
  withTestStore(() => {
    const parentId = 'boundary-parent'
    rememberRequestInput(parentId, parentInputFor(parentId))
    rememberResponseToolItems(parentId, spawnToolItems('call_boundary', 'worker', 'Reply CHILD'))
    captureFork({ childId: 'boundary-child', parentId, callId: 'call_boundary' })

    for (const headerParent of ['someone-else', undefined]) {
      const body = buildForkChildRequest('boundary-child', parentId, { headerParent })
      const input = body.input
      assert.equal(input.some((item) => item.type === 'function_call' && item.call_id === 'call_boundary'), false)
      assert.equal(input.some((item) => item.role === 'developer'
        && String(item.content?.[0]?.text).startsWith('You are now a newly spawned child agent.')), false)
      assert.equal(input.some((item) => item.type === 'function_call_output' && item.output === 'aborted'), false)
      assert.equal(input.some((item) => String(item.content?.[0]?.text ?? '').includes('parent prompt boundary-parent')), false)
      const meta = JSON.parse(body.client_metadata['x-codex-turn-metadata'])
      assert.notEqual(meta.history_initialization, 'warm_fork')
    }
  })
})

test('normal sessions and non-fork subagents neither write nor replay fork metadata', () => {
  withTestStore(() => {
    const normalBody = buildResponsesRequest({
      model: 'gpt-6.3-astra',
      sessionId: 'plain-session',
      system: 'BASE PROMPT',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
      tools: RLITE_TOOLS,
    }, { skillsInstructions: false, toolsContext: false })
    assert.equal(normalBody.input.some((item) => item.role === 'developer'
      && String(item.content?.[0]?.text).startsWith('You are now a newly spawned child agent.')), false)
    assert.equal(JSON.parse(normalBody.client_metadata['x-codex-turn-metadata']).history_initialization, 'new')

    const spawnParent = 'spawn-parent'
    rememberRequestInput(spawnParent, parentInputFor(spawnParent))
    rememberResponseToolItems(spawnParent, spawnToolItems('call_spawn_child', 'worker', 'Reply CHILD'))
    // A non-fork child never gets captureChildForkSnapshot persisted.
    const nonForkBody = buildForkChildRequest('spawn-child', spawnParent)
    assert.equal(nonForkBody.input.some((item) => item.type === 'function_call' && item.call_id === 'call_spawn_child'), false)
    assert.equal(nonForkBody.input.some((item) => item.role === 'developer'
      && String(item.content?.[0]?.text).startsWith('You are now a newly spawned child agent.')), false)
    assert.notEqual(JSON.parse(nonForkBody.client_metadata['x-codex-turn-metadata']).history_initialization, 'warm_fork')

    assert.equal(lookupChildFork('plain-session'), undefined)
    assert.equal(lookupChildFork('spawn-child'), undefined)
    assert.equal(storeFileCount(), 0)
    assert.equal(existsSync(childForkStoreDir()), false)
  })
})

test('oversized fork snapshots skip durable persistence without writing truncated history', () => {
  withTestStore(() => {
    // A single text field above the per-field bound is skipped.
    const parentSingle = 'oversize-single-parent'
    rememberRequestInput(parentSingle, [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'A'.repeat(MAX_STRING_CHARS + 1) }] },
    ])
    rememberResponseToolItems(parentSingle, spawnToolItems('call_big_single', 'worker', 'Big'))
    captureFork({
      childId: 'oversize-single-child',
      parentId: parentSingle,
      callId: 'call_big_single',
      message: 'Big',
    })
    assert.ok(lookupChildFork('oversize-single-child') !== undefined, 'in-memory cache still works')
    assert.equal(existsSync(snapshotPathFor('oversize-single-child')), false)
    resetForkHistoryForTests()
    assert.equal(lookupChildFork('oversize-single-child'), undefined)

    // Many medium messages below the per-field bound but above the total bound.
    const parentTotal = 'oversize-total-parent'
    const chunk = 'B'.repeat(30 * 1024)
    const manyMessages = []
    for (let index = 0; index < 20; index += 1) {
      manyMessages.push({
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: `${index}:${chunk}` }],
      })
    }
    rememberRequestInput(parentTotal, manyMessages)
    rememberResponseToolItems(parentTotal, spawnToolItems('call_big_total', 'worker', 'Big total'))
    captureFork({
      childId: 'oversize-total-child',
      parentId: parentTotal,
      callId: 'call_big_total',
      message: 'Big total',
    })
    assert.ok(lookupChildFork('oversize-total-child') !== undefined)
    assert.equal(existsSync(snapshotPathFor('oversize-total-child')), false)
    resetForkHistoryForTests()
    assert.equal(lookupChildFork('oversize-total-child'), undefined)

    // A base64 data-URL image must not create an oversized sidecar either.
    const parentImage = 'oversize-image-parent'
    rememberRequestInput(parentImage, [
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_image', image_url: `data:image/png;base64,${'i'.repeat(60 * 1024)}` }],
      },
    ])
    rememberResponseToolItems(parentImage, spawnToolItems('call_big_image', 'worker', 'Big image'))
    captureFork({
      childId: 'oversize-image-child',
      parentId: parentImage,
      callId: 'call_big_image',
      message: 'Big image',
    })
    assert.ok(lookupChildFork('oversize-image-child') !== undefined)
    assert.equal(existsSync(snapshotPathFor('oversize-image-child')), false)

    // Updating a persisted child with an oversized snapshot removes the stale
    // sidecar instead of leaving old parent history behind.
    const parentReplace = 'oversize-replace-parent'
    rememberRequestInput(parentReplace, parentInputFor(parentReplace))
    rememberResponseToolItems(parentReplace, spawnToolItems('call_replace', 'worker', 'Small'))
    captureFork({
      childId: 'oversize-replace-child',
      parentId: parentReplace,
      callId: 'call_replace',
      message: 'Small',
    })
    assert.equal(existsSync(snapshotPathFor('oversize-replace-child')), true)
    rememberRequestInput(parentReplace, [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Z'.repeat(MAX_STRING_CHARS + 1) }] },
    ])
    captureFork({
      childId: 'oversize-replace-child',
      parentId: parentReplace,
      callId: 'call_replace',
      message: 'Small',
    })
    assert.ok(lookupChildFork('oversize-replace-child') !== undefined)
    assert.equal(existsSync(snapshotPathFor('oversize-replace-child')), false)
    resetForkHistoryForTests()
    assert.equal(lookupChildFork('oversize-replace-child'), undefined)
  })
})

test('expired fork records are rejected and deleted on read', () => {
  withTestStore(() => {
    const parentId = 'ttl-read-parent'
    rememberRequestInput(parentId, parentInputFor(parentId))
    rememberResponseToolItems(parentId, spawnToolItems('call_ttl', 'worker', 'Reply CHILD'))
    captureFork({ childId: 'ttl-read-child', parentId, callId: 'call_ttl' })
    aliasChildFork('ttl-read-fresh-alias', 'ttl-read-child')
    assert.ok(lookupChildFork('ttl-read-child') !== undefined)
    assert.ok(lookupChildFork('ttl-read-fresh-alias') !== undefined)

    // Expire only the snapshot record; its fresh alias must also fail and be
    // removed once the target is gone.
    const snapshotPath = snapshotPathFor('ttl-read-child')
    const snapshotRecord = JSON.parse(readFileSync(snapshotPath, 'utf8'))
    snapshotRecord.createdAt = Date.now() - TTL_MS - 60_000
    writeFileSync(snapshotPath, JSON.stringify(snapshotRecord))
    resetForkHistoryForTests()
    assert.equal(lookupChildFork('ttl-read-child'), undefined)
    assert.equal(existsSync(snapshotPath), false)
    assert.equal(lookupChildFork('ttl-read-fresh-alias'), undefined)
    assert.equal(existsSync(aliasPathFor('ttl-read-fresh-alias')), false)

    // An expired alias is ignored and deleted even when its snapshot is fresh.
    rememberResponseToolItems(parentId, spawnToolItems('call_ttl_alias', 'worker', 'Reply CHILD'))
    captureFork({ childId: 'ttl-alias-child', parentId, callId: 'call_ttl_alias' })
    aliasChildFork('ttl-old-alias', 'ttl-alias-child')
    const aliasPath = aliasPathFor('ttl-old-alias')
    const aliasRecord = JSON.parse(readFileSync(aliasPath, 'utf8'))
    aliasRecord.createdAt = Date.now() - TTL_MS - 60_000
    writeFileSync(aliasPath, JSON.stringify(aliasRecord))
    resetForkHistoryForTests()
    assert.equal(lookupChildFork('ttl-old-alias'), undefined)
    assert.equal(existsSync(aliasPath), false)
    assert.ok(lookupChildFork('ttl-alias-child') !== undefined)
  })
})

test('writes prune expired records and dangling aliases while sparing unrelated files', () => {
  withTestStore(() => {
    const parentId = 'prune-parent'
    rememberRequestInput(parentId, parentInputFor(parentId))
    rememberResponseToolItems(parentId, spawnToolItems('call_old', 'worker', 'Old'))
    captureFork({ childId: 'old-child', parentId, callId: 'call_old', message: 'Old' })
    aliasChildFork('old-alias', 'old-child')
    // A dangling alias whose target snapshot never existed.
    mkdirSync(join(childForkStoreDir(), 'aliases'), { recursive: true })
    writeFileSync(
      aliasPathFor('dangling-alias'),
      JSON.stringify({ version: 1, alias: 'dangling-alias', childId: 'missing-child', createdAt: Date.now() }),
    )
    // Unrelated files beside our hash-named records must survive cleanup.
    const unrelatedSnapshot = join(childForkStoreDir(), 'snapshots', 'notes.txt')
    const unrelatedAlias = join(childForkStoreDir(), 'aliases', 'notes.txt')
    const unrelatedSibling = join(childForkStoreDir(), '..', 'keep-me.json')
    writeFileSync(unrelatedSnapshot, 'keep')
    writeFileSync(unrelatedAlias, 'keep')
    writeFileSync(unrelatedSibling, 'keep')

    const oldTime = new Date(Date.now() - TTL_MS - 60_000)
    utimesSync(snapshotPathFor('old-child'), oldTime, oldTime)
    utimesSync(aliasPathFor('old-alias'), oldTime, oldTime)

    rememberRequestInput('prune-fresh-parent', parentInputFor('prune-fresh-parent'))
    rememberResponseToolItems('prune-fresh-parent', spawnToolItems('call_prune', 'worker', 'Fresh'))
    captureFork({
      childId: 'prune-fresh-child',
      parentId: 'prune-fresh-parent',
      callId: 'call_prune',
      message: 'Fresh',
    })

    assert.equal(existsSync(snapshotPathFor('old-child')), false)
    assert.equal(existsSync(aliasPathFor('old-alias')), false)
    assert.equal(existsSync(aliasPathFor('dangling-alias')), false)
    assert.equal(existsSync(snapshotPathFor('prune-fresh-child')), true)
    assert.equal(readFileSync(unrelatedSnapshot, 'utf8'), 'keep')
    assert.equal(readFileSync(unrelatedAlias, 'utf8'), 'keep')
    assert.equal(readFileSync(unrelatedSibling, 'utf8'), 'keep')
  })
})

test('store cleanup enforces snapshot and alias caps and removes aliases of pruned snapshots', () => {
  withTestStore(() => {
    const snapshotsDir = join(childForkStoreDir(), 'snapshots')
    const aliasesDir = join(childForkStoreDir(), 'aliases')
    mkdirSync(snapshotsDir, { recursive: true })
    mkdirSync(aliasesDir, { recursive: true })
    const snapshotBase = Date.now() - 600_000
    for (let index = 0; index < 140; index += 1) {
      const childId = `cap-fake-${index}`
      const path = snapshotPathFor(childId)
      writeFileSync(path, JSON.stringify({
        version: 1,
        childId,
        createdAt: Date.now(),
        snapshot: { parentSessionId: 'parent', parentInput: [], fork: true, messageFormat: 'encrypted' },
      }))
      const time = new Date(snapshotBase + index * 1000)
      utimesSync(path, time, time)
    }
    writeFileSync(
      aliasPathFor('cap-oldest-alias'),
      JSON.stringify({ version: 1, alias: 'cap-oldest-alias', childId: 'cap-fake-0', createdAt: Date.now() }),
    )
    writeFileSync(
      aliasPathFor('cap-newest-alias'),
      JSON.stringify({ version: 1, alias: 'cap-newest-alias', childId: 'cap-fake-139', createdAt: Date.now() }),
    )
    const unrelated = join(aliasesDir, 'notes.txt')
    writeFileSync(unrelated, 'keep')

    rememberRequestInput('cap-parent', parentInputFor('cap-parent'))
    rememberResponseToolItems('cap-parent', spawnToolItems('call_cap', 'worker', 'Cap'))
    captureFork({ childId: 'cap-child', parentId: 'cap-parent', callId: 'call_cap', message: 'Cap' })

    const snapshotNames = readdirSync(snapshotsDir).filter((name) => STORE_FILE_PATTERN.test(name))
    assert.equal(snapshotNames.length, MAX_SNAPSHOT_FILES)
    assert.equal(existsSync(snapshotPathFor('cap-fake-0')), false)
    assert.equal(existsSync(snapshotPathFor('cap-fake-139')), true)
    assert.equal(existsSync(snapshotPathFor('cap-child')), true)
    assert.equal(existsSync(aliasPathFor('cap-oldest-alias')), false)
    assert.equal(existsSync(aliasPathFor('cap-newest-alias')), true)

    const aliasBase = Date.now() - 700_000
    for (let index = 0; index < 520; index += 1) {
      const alias = `cap-alias-${index}`
      const path = aliasPathFor(alias)
      writeFileSync(path, JSON.stringify({ version: 1, alias, childId: 'cap-child', createdAt: Date.now() }))
      const time = new Date(aliasBase + index * 1000)
      utimesSync(path, time, time)
    }
    aliasChildFork('cap-new-alias', 'cap-child')

    const aliasNames = readdirSync(aliasesDir).filter((name) => STORE_FILE_PATTERN.test(name))
    assert.equal(aliasNames.length, MAX_ALIAS_FILES)
    assert.equal(existsSync(aliasPathFor('cap-alias-0')), false)
    assert.equal(existsSync(aliasPathFor('cap-alias-519')), true)
    assert.equal(existsSync(aliasPathFor('cap-new-alias')), true)
    assert.equal(readFileSync(unrelated, 'utf8'), 'keep')
  })
})

test('fork store follows explicit DSH_HOME/HOME and restores the process environment', () => {
  const originalDshHome = process.env.DSH_HOME
  const originalHome = process.env.HOME
  const outerHome = originalHome || homedir()
  const outerStore = join(outerHome, '.dsh', 'state', 'codex-replica', 'child-forks')
  const outerBefore = pathState(outerStore)
  const root = mkdtempSync(join(tmpdir(), 'codex-fork-isolation-'))
  const tempHome = join(root, 'home')
  const tempDshHome = join(root, 'dsh-home')
  mkdirSync(tempHome, { recursive: true, mode: 0o700 })
  mkdirSync(tempDshHome, { recursive: true, mode: 0o700 })
  try {
    process.env.HOME = tempHome
    delete process.env.DSH_HOME
    resetForkHistoryForTests()
    resetForkHistoryPersistenceForTests()
    resetSubagentPaths()
    assert.equal(childForkStoreDir(), join(tempHome, '.dsh', 'state', 'codex-replica', 'child-forks'))
    rememberRequestInput('isolation-parent', parentInputFor('isolation-parent'))
    rememberResponseToolItems('isolation-parent', spawnToolItems('call_iso', 'worker', 'Iso'))
    captureFork({ childId: 'isolation-child', parentId: 'isolation-parent', callId: 'call_iso', message: 'Iso' })
    aliasChildFork('isolation-alias', 'isolation-child')
    assert.ok(childForkStoreDir().startsWith(root))
    assert.equal(existsSync(join(tempHome, '.dsh', 'state', 'codex-replica', 'child-forks', 'snapshots')), true)
    assert.equal(existsSync(join(tempHome, '.dsh', 'state', 'codex-replica', 'child-forks', 'aliases')), true)

    process.env.DSH_HOME = tempDshHome
    resetForkHistoryForTests()
    resetForkHistoryPersistenceForTests()
    captureFork({ childId: 'isolation-child-2', parentId: 'isolation-parent', callId: 'call_iso', message: 'Iso2' })
    assert.ok(childForkStoreDir().startsWith(tempDshHome))
    assert.equal(existsSync(join(tempDshHome, 'state', 'codex-replica', 'child-forks', 'snapshots')), true)
    assert.deepEqual(pathState(outerStore), outerBefore)
  } finally {
    resetForkHistoryForTests()
    resetForkHistoryPersistenceForTests()
    resetSubagentPaths()
    if (originalDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = originalDshHome
    if (originalHome === undefined) delete process.env.HOME
    else process.env.HOME = originalHome
    rmSync(root, { recursive: true, force: true })
  }
  assert.equal(process.env.DSH_HOME, originalDshHome)
  assert.equal(process.env.HOME, originalHome)
  assert.deepEqual(pathState(outerStore), outerBefore)
})
