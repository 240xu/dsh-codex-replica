import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  clearCompactionResponseIds,
  clearHookTurnOverrides,
  ensureShadowTranscript,
  forgetShadowTranscript,
} from '../src/hook-rollout.js'

const HARNESS_HOOK = { provenance: { type: 'harness', hook: true } }
const HARNESS_CONTEXT = { provenance: { type: 'harness', hook: false } }
const USER_PROVENANCE = { provenance: { type: 'user' } }

async function readEntries(path) {
  return (await readFile(path, 'utf8'))
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

function makeSession(id, cwd, events) {
  return {
    id,
    header: { id, cwd, model: 'gpt-5.5' },
    requestContext: () => ({ model: 'gpt-5.5', provider: 'mock' }),
    requestHeader: () => ({ config: { provider: 'mock', model: 'gpt-5.5' }, tools: [] }),
    snapshotEvents: () => events,
  }
}

function shadowOptions(dir, codexHome, outputs) {
  return {
    hookOutputDir: outputs,
    cwd: dir,
    model: 'gpt-5.5',
    codexHome,
    environmentTimezone: 'UTC',
    policy: { mode: 'read-only', workspaceRoot: dir, approval: 'ask' },
    env: {},
  }
}

function retainedReplacementUsers(compacted) {
  return (compacted.replacement_history ?? []).filter((item) => {
    if (item?.role !== 'user') return false
    const kinds = item.internal_chat_message_metadata_passthrough?.content_item_kinds
    if (Array.isArray(kinds) && kinds[0] === 'compaction.summary') return false
    if (Array.isArray(kinds) && kinds[0] === 'environments.environment_context') return false
    return true
  })
}

function replacementSummary(compacted) {
  return (compacted.replacement_history ?? []).find((item) =>
    item?.internal_chat_message_metadata_passthrough?.content_item_kinds?.[0] === 'compaction.summary')
}

function userSidecarMetadata(compacted) {
  return (compacted.replacement_history_metadata ?? []).filter((entry) =>
    entry.retained_source?.id?.role === 'user')
}

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function renderedHookPrompt(fragment) {
  return `<hook_prompt hook_run_id="${escapeXml(fragment.hookRunId)}">${escapeXml(fragment.prompt)}</hook_prompt>`
}

function assertNoBrokenUnicode(text) {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1)
      assert.ok(next >= 0xdc00 && next <= 0xdfff, 'lone high surrogate in truncated text')
      index += 1
    } else {
      assert.ok(code < 0xdc00 || code > 0xdfff, 'lone low surrogate in truncated text')
    }
  }
  assert.equal(Buffer.from(text, 'utf8').toString('utf8'), text)
}

async function withShadow(id, events, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hook-retention-'))
  const outputs = join(dir, 'outputs')
  const codexHome = join(dir, 'codex-home')
  try {
    await mkdir(codexHome, { recursive: true })
    const session = makeSession(id, dir, events)
    const path = ensureShadowTranscript(session, shadowOptions(dir, codexHome, outputs))
    const entries = await readEntries(path)
    await fn({ dir, codexHome, outputs, entries })
  } finally {
    forgetShadowTranscript(id, { hookOutputDir: outputs })
    clearHookTurnOverrides(id)
    clearCompactionResponseIds(id)
    await rm(dir, { recursive: true, force: true })
  }
}

function eventBuilder() {
  let seq = 0
  let time = Date.UTC(2026, 11, 24, 1, 0, 0)
  return {
    append(type, data = {}, extra = {}) {
      return { seq: seq++, time: (time += 1000), type, data, ...extra }
    },
    surface(type, data = {}, extra = {}) {
      return { seq: seq++, time: (time += 1000), type, data, surfaceOp: 'append', ...extra }
    },
    get nextSeq() { return seq },
  }
}

test('long UTF-8 user messages keep full replacement content while retained metadata stays bounded', async () => {
  const b = eventBuilder()
  const longText = '长🙂é'.repeat(500)
  assert.ok(Buffer.byteLength(longText, 'utf8') > 3600)
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.surface('user/message', { id: 'u-long', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: longText }] }),
    b.surface('assistant/message', { turn: 1, message: { id: 'a1', content: [{ type: 'text', text: 'answer' }] } }),
    b.append('compaction/start', { compactionId: 'c1' }),
    b.append('compaction/summary', {
      compactionId: 'c1',
      summary: [{ type: 'text', text: 'SUMMARY-LONG' }],
      shadowedSeqs: [2, 3],
    }),
    b.surface('user/message', {
      id: 'cp1',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'c1' },
      content: [{ type: 'text', text: '<compacted-summary>SUMMARY-LONG</compacted-summary>' }],
    }, { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 3 } }),
    b.append('compaction/end', { compactionId: 'c1' }),
  ]
  await withShadow('sess-retain-long-utf8', events, async ({ entries }) => {
    const compacted = entries.find((entry) => entry.type === 'compacted')?.payload
    assert.ok(compacted)
    const users = retainedReplacementUsers(compacted)
    assert.equal(users.length, 1)
    assert.equal(users[0].id, 'msg_u-long')
    assert.deepEqual(users[0].content, [{ type: 'input_text', text: longText }])
    assert.deepEqual(users[0].internal_chat_message_metadata_passthrough.content_item_kinds, ['user.text'])
    assert.deepEqual(users[0].internal_chat_message_metadata_passthrough.content_item_metadata, [USER_PROVENANCE])

    const retained = compacted.retained_context.user_messages
    assert.equal(retained.length, 1)
    assert.equal(retained[0].message_id, 'msg_u-long')
    assert.equal(retained[0].text, '')
    assert.equal(retained[0].complete, false)
    assert.deepEqual(compacted.retained_context.message_retention, {
      thread_id: 'sess-retain-long-utf8',
      assistant_record_bytes: 3600,
      user_record_bytes: 3600,
    })
    const metadata = userSidecarMetadata(compacted)
    assert.equal(metadata.length, 1)
    assert.equal(metadata[0].retained_source.id.message_id, 'msg_u-long')
    assert.equal(metadata[0].retained_source.complete, false)
    // Official history sequences count the initial developer (1) and
    // environment_context (2) records before the first real user input (3).
    assert.equal(metadata[0].history_sequence, 3)
    assert.equal(metadata[0].user_input_order, retained[0].order)
    assert.ok(replacementSummary(compacted))
  })
})

test('replacement keeps the 20k newest-first shared user budget, truncates Unicode safely, and marks incompleteness', async () => {
  const b = eventBuilder()
  const droppedText = 'C'.repeat(40000)
  const smallText = '长🙂é'.repeat(100)
  const hugeText = 'H'.repeat(79200)
  assert.equal(Buffer.byteLength(smallText, 'utf8'), 900)
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.surface('user/message', { id: 'u-drop', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: droppedText }] }),
    b.surface('user/message', { id: 'u-small', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: smallText }] }),
    b.surface('user/message', { id: 'u-huge', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: hugeText }] }),
    b.append('compaction/start', { compactionId: 'c-budget' }),
    b.append('compaction/summary', {
      compactionId: 'c-budget',
      summary: [{ type: 'text', text: 'SUMMARY-BUDGET' }],
      shadowedSeqs: [2, 3, 4],
    }),
    b.surface('user/message', {
      id: 'cp-budget',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'c-budget' },
      content: [{ type: 'text', text: '<compacted-summary>SUMMARY-BUDGET</compacted-summary>' }],
    }, { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 4 } }),
    b.append('compaction/end', { compactionId: 'c-budget' }),
  ]
  await withShadow('sess-retain-budget', events, async ({ entries }) => {
    const compacted = entries.find((entry) => entry.type === 'compacted')?.payload
    assert.ok(compacted)
    const users = retainedReplacementUsers(compacted)
    assert.deepEqual(users.map((item) => item.id), ['msg_u-small', 'msg_u-huge'])
    assert.equal(JSON.stringify(users).includes(droppedText), false)

    const huge = users.find((item) => item.id === 'msg_u-huge')
    assert.deepEqual(huge.content, [{ type: 'input_text', text: hugeText }])

    const small = users.find((item) => item.id === 'msg_u-small')
    const smallJoined = small.content.map((part) => part.text).join('')
    assert.match(smallJoined, /…\d+ tokens truncated…/)
    assert.notEqual(smallJoined, smallText)
    assert.ok(smallJoined.includes('长'))
    assert.ok(smallJoined.includes('🙂'))
    assertNoBrokenUnicode(smallJoined)
    assert.ok(Buffer.byteLength(smallJoined, 'utf8') <= 900)
    assert.equal(small.content.every((part) => part.type === 'input_text'), true)
    const smallMeta = small.internal_chat_message_metadata_passthrough
    assert.equal(smallMeta.content_item_kinds.length, small.content.length)
    assert.equal(smallMeta.content_item_metadata.length, small.content.length)
    assert.deepEqual(smallMeta.content_item_kinds, ['user.text', 'unknown', 'user.text'])
    assert.deepEqual(smallMeta.content_item_metadata, [USER_PROVENANCE, HARNESS_CONTEXT, USER_PROVENANCE])

    const retained = compacted.retained_context.user_messages
    assert.deepEqual(retained.map((entry) => entry.message_id), ['msg_u-drop', 'msg_u-small', 'msg_u-huge'])
    assert.equal(retained.find((entry) => entry.message_id === 'msg_u-small').complete, true)
    assert.equal(retained.find((entry) => entry.message_id === 'msg_u-small').text, smallText)
    assert.equal(retained.find((entry) => entry.message_id === 'msg_u-huge').text, '')
    assert.equal(retained.find((entry) => entry.message_id === 'msg_u-huge').complete, false)

    const metadata = userSidecarMetadata(compacted)
    assert.deepEqual(metadata.map((entry) => entry.retained_source.id.message_id), ['msg_u-small', 'msg_u-huge'])
    assert.equal(metadata[0].retained_source.complete, false)
    assert.equal(metadata[1].retained_source.complete, false)
    assert.equal(metadata.some((entry) => entry.retained_source.id.message_id === 'msg_u-drop'), false)
    assert.ok(replacementSummary(compacted))
  })
})

test('duplicate user text is retained twice in order, including the unshadowed tail', async () => {
  const b = eventBuilder()
  const duplicate = 'duplicate text same words'
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.surface('user/message', { id: 'u-dup-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: duplicate }] }),
    b.surface('assistant/message', { turn: 1, message: { id: 'a1', content: [{ type: 'text', text: 'answer one' }] } }),
    b.surface('user/message', { id: 'u-dup-2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: duplicate }] }),
    b.surface('assistant/message', { turn: 1, message: { id: 'a2', content: [{ type: 'text', text: 'answer two' }] } }),
    b.append('compaction/start', { compactionId: 'c-dup' }),
    b.append('compaction/summary', {
      compactionId: 'c-dup',
      summary: [{ type: 'text', text: 'SUMMARY-DUP' }],
      shadowedSeqs: [2, 3],
    }),
    b.surface('user/message', {
      id: 'cp-dup',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'c-dup' },
      content: [{ type: 'text', text: '<compacted-summary>SUMMARY-DUP</compacted-summary>' }],
    }, { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 3 } }),
    b.append('compaction/end', { compactionId: 'c-dup' }),
  ]
  await withShadow('sess-retain-duplicate', events, async ({ entries }) => {
    const compacted = entries.find((entry) => entry.type === 'compacted')?.payload
    assert.ok(compacted)
    const users = retainedReplacementUsers(compacted)
    assert.deepEqual(users.map((item) => item.id), ['msg_u-dup-1', 'msg_u-dup-2'])
    assert.deepEqual(users.map((item) => item.content[0].text), [duplicate, duplicate])
    assert.equal(new Set(users.map((item) => item.id)).size, 2)
    const retained = compacted.retained_context.user_messages
    assert.deepEqual(retained.map((entry) => entry.message_id), ['msg_u-dup-1', 'msg_u-dup-2'])
    assert.deepEqual(retained.map((entry) => entry.text), [duplicate, duplicate])
    assert.ok(retained[0].order < retained[1].order)
    const metadata = userSidecarMetadata(compacted)
    assert.deepEqual(metadata.map((entry) => entry.retained_source.id.message_id), ['msg_u-dup-1', 'msg_u-dup-2'])
    assert.ok(metadata[0].user_input_order < metadata[1].user_input_order)
  })
})

test('real two-checkpoint shape preserves prior retained users, unshadowed tails, and checkpoint replacement order', async () => {
  const b = eventBuilder()
  const longText = 'L'.repeat(5000)
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.surface('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first user' }] }),
    b.surface('assistant/message', { turn: 1, message: { id: 'a1', content: [{ type: 'text', text: 'a1' }] } }),
    b.append('turn/start', { turn: 2 }),
    b.surface('user/message', { id: 'u2-long', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: longText }] }),
    b.surface('assistant/message', { turn: 2, message: { id: 'a2', content: [{ type: 'text', text: 'a2' }] } }),
    b.append('turn/start', { turn: 3 }),
    b.surface('user/message', { id: 'u3-tail', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'RETAINED TAIL U3' }] }),
    b.surface('assistant/message', { turn: 3, message: { id: 'a3', content: [{ type: 'text', text: 'RETAINED TAIL A3' }] } }),
    b.append('compaction/start', { compactionId: 'c1', turn: 2 }),
    b.append('compaction/summary', {
      compactionId: 'c1',
      summary: [{ type: 'text', text: 'SUMMARY-1' }],
      shadowedSeqs: [2, 3, 5, 6],
      shadowedRange: { start: 2, end: 6 },
    }),
    b.surface('user/message', {
      id: 'checkpoint1',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'c1' },
      content: [{ type: 'text', text: '<compacted-summary>SUMMARY-1</compacted-summary>' }],
    }, { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 6 }, sourceEventSeqs: [10, 11, 2, 3, 5, 6] }),
    b.append('compaction/end', { compactionId: 'c1', turn: null }),
    b.append('turn/start', { turn: 4 }),
    b.surface('user/message', { id: 'u4-after', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'RETAINED TAIL U4 AFTER FIRST' }] }),
    b.surface('assistant/message', { turn: 4, message: { id: 'a4', content: [{ type: 'text', text: 'a4' }] } }),
    b.append('compaction/start', { compactionId: 'c2', turn: 4 }),
    b.append('compaction/summary', {
      compactionId: 'c2',
      summary: [{ type: 'text', text: 'SUMMARY-2' }],
      shadowedSeqs: [12, 8, 9],
      shadowedRange: { start: 12, end: 9 },
    }),
    b.surface('user/message', {
      id: 'checkpoint2',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'c2' },
      content: [{ type: 'text', text: '<compacted-summary>SUMMARY-2</compacted-summary>' }],
    }, { surfaceOp: { op: 'replace', startSeq: 12, endSeq: 9 }, sourceEventSeqs: [17, 18, 12, 8, 9] }),
    b.append('compaction/end', { compactionId: 'c2', turn: null }),
  ]
  await withShadow('sess-retain-real-835', events, async ({ entries }) => {
    const compacted = entries.filter((entry) => entry.type === 'compacted').map((entry) => entry.payload)
    assert.equal(compacted.length, 2)

    const first = compacted[0]
    const firstUsers = retainedReplacementUsers(first)
    assert.deepEqual(firstUsers.map((item) => item.id), ['msg_u1', 'msg_u2-long', 'msg_u3-tail'])
    assert.deepEqual(firstUsers.map((item) => item.content[0].text), [
      'first user',
      longText,
      'RETAINED TAIL U3',
    ])
    assert.equal(JSON.stringify(first.replacement_history).includes('RETAINED TAIL U4 AFTER FIRST'), false)
    assert.equal(replacementSummary(first)?.content?.[0]?.text.includes('SUMMARY-1'), true)
    const firstRetained = first.retained_context.user_messages
    assert.deepEqual(firstRetained.map((entry) => entry.message_id), ['msg_u1', 'msg_u2-long', 'msg_u3-tail'])
    assert.equal(firstRetained[1].text, '')
    assert.equal(firstRetained[1].complete, false)
    assert.equal(firstRetained[0].complete, true)
    assert.equal(firstRetained[2].complete, true)

    const second = compacted[1]
    const secondUsers = retainedReplacementUsers(second)
    assert.deepEqual(secondUsers.map((item) => item.id), [
      'msg_u1',
      'msg_u2-long',
      'msg_u3-tail',
      'msg_u4-after',
    ])
    assert.deepEqual(secondUsers.map((item) => item.content[0].text), [
      'first user',
      longText,
      'RETAINED TAIL U3',
      'RETAINED TAIL U4 AFTER FIRST',
    ])
    const replacementText = JSON.stringify(second.replacement_history)
    assert.equal(replacementText.includes('SUMMARY-1'), false)
    assert.equal(replacementText.split('RETAINED TAIL U3').length - 1, 1)
    assert.equal(replacementText.split('RETAINED TAIL U4 AFTER FIRST').length - 1, 1)
    assert.equal(replacementText.split(longText).length - 1, 1)
    assert.equal(replacementSummary(second)?.content?.[0]?.text.includes('SUMMARY-2'), true)

    const secondRetained = second.retained_context.user_messages
    assert.deepEqual(secondRetained.map((entry) => entry.message_id), [
      'msg_u1',
      'msg_u2-long',
      'msg_u3-tail',
      'msg_u4-after',
    ])
    assert.deepEqual(secondRetained.map((entry) => entry.order), [0, 2, 4, 6])
    assert.equal(secondRetained.find((entry) => entry.message_id === 'msg_u2-long').text, '')
    assert.equal(secondRetained.find((entry) => entry.message_id === 'msg_u2-long').complete, false)
    assert.equal(secondRetained.find((entry) => entry.message_id === 'msg_u4-after').complete, true)

    const secondMetadata = userSidecarMetadata(second)
    assert.deepEqual(secondMetadata.map((entry) => entry.retained_source.id.message_id), [
      'msg_u1',
      'msg_u2-long',
      'msg_u3-tail',
      'msg_u4-after',
    ])
    assert.deepEqual(secondMetadata.map((entry) => entry.retained_source.complete), [true, false, true, true])
    assert.deepEqual(secondMetadata.map((entry) => entry.user_input_order), [0, 2, 4, 6])
  })
})

test('failed compaction emits no compacted or partial summary and preserves the prior window', async () => {
  const b = eventBuilder()
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.surface('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'keep me' }] }),
    b.append('compaction/start', { compactionId: 'fail-1' }),
    b.append('compaction/summary', {
      compactionId: 'fail-1',
      summary: [{ type: 'text', text: 'PARTIAL-FAIL' }],
      shadowedSeqs: [2],
    }),
    b.append('compaction/end', { compactionId: 'fail-1', error: 'summary failed' }),
    b.append('compaction/start', { compactionId: 'ok-2' }),
    b.append('compaction/summary', {
      compactionId: 'ok-2',
      summary: [{ type: 'text', text: 'SUMMARY-OK' }],
      shadowedSeqs: [2],
    }),
    b.surface('user/message', {
      id: 'cp-ok',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'ok-2' },
      content: [{ type: 'text', text: '<compacted-summary>SUMMARY-OK</compacted-summary>' }],
    }, { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 }, sourceEventSeqs: [6, 7, 2] }),
    b.append('compaction/end', { compactionId: 'ok-2' }),
  ]
  await withShadow('sess-retain-failed-compact', events, async ({ entries }) => {
    const serialized = JSON.stringify(entries)
    assert.equal(serialized.includes('PARTIAL-FAIL'), false)
    const compacted = entries.filter((entry) => entry.type === 'compacted').map((entry) => entry.payload)
    assert.equal(compacted.length, 1)
    assert.equal(compacted[0].window_number, 1)
    assert.deepEqual(retainedReplacementUsers(compacted[0]).map((item) => item.content[0].text), ['keep me'])
    assert.deepEqual(compacted[0].retained_context.user_messages.map((entry) => entry.message_id), ['msg_u1'])
    assert.equal(compacted[0].retained_context.user_messages.length, 1)
  })
})

test('failed reset keeps committed surface messages and does not revive replaced content', async () => {
  const b = eventBuilder()
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.surface('user/message', { id: 'u-old', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'OLD BEFORE REPLACE' }] }),
    b.surface('assistant/message', { turn: 1, message: { id: 'a-old', content: [{ type: 'text', text: 'old answer' }] } }),
    b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
    b.append('compaction/start', { compactionId: 'fail-reset' }),
    b.surface('user/message', {
      id: 'tb-failed',
      role: 'user',
      source: { kind: 'codex-token-budget', form: 'developer', windowNumber: 1 },
      content: [{ type: 'text', text: '<token_budget>FAILED FRESH TOKEN BUDGET</token_budget>' }],
    }, { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 3 }, sourceEventSeqs: [5, 2, 3] }),
    b.surface('user/message', {
      id: 'ctx-failed',
      role: 'user',
      source: { kind: 'codex-context', form: 'instructions' },
      content: [{ type: 'text', text: '<environment_context>FAILED FRESH</environment_context>' }],
    }),
    b.surface('user/message', {
      id: 'u-mid',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'COMMITTED APPEND' }],
    }),
    b.append('compaction/end', { compactionId: 'fail-reset', error: 'reset failed' }),
    b.append('turn/start', { turn: 2 }),
    b.append('compaction/start', { compactionId: 'ok', turn: 2 }),
    b.append('compaction/summary', {
      compactionId: 'ok',
      summary: [{ type: 'text', text: 'SUMMARY-OK' }],
      shadowedSeqs: [6, 7, 8],
      shadowedRange: { start: 6, end: 8 },
    }),
    b.surface('user/message', {
      id: 'cp-ok',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'ok' },
      content: [{ type: 'text', text: '<compacted-summary>SUMMARY-OK</compacted-summary>' }],
    }, { surfaceOp: { op: 'replace', startSeq: 6, endSeq: 8 }, sourceEventSeqs: [11, 12, 6, 7, 8] }),
    b.append('compaction/end', { compactionId: 'ok', turn: null }),
  ]
  await withShadow('sess-retain-failed-reset', events, async ({ entries }) => {
    assert.equal(entries.some((entry) =>
      entry.type === 'response_item' && entry.payload?.id === 'u-mid'), true)
    const compacted = entries.filter((entry) => entry.type === 'compacted').map((entry) => entry.payload)
    assert.equal(compacted.length, 1)
    const later = compacted[0]
    assert.equal(later.window_number, 1)
    assert.deepEqual(retainedReplacementUsers(later).map((item) => item.id), ['msg_u-mid'])
    assert.deepEqual(retainedReplacementUsers(later).map((item) => item.content[0].text), ['COMMITTED APPEND'])
    assert.deepEqual(later.retained_context.user_messages.map((entry) => entry.message_id), ['msg_u-mid'])
    assert.deepEqual(userSidecarMetadata(later).map((entry) => entry.retained_source.id.message_id), ['msg_u-mid'])
    const serialized = JSON.stringify(later)
    assert.equal(serialized.includes('OLD BEFORE REPLACE'), false)
    assert.equal(serialized.includes('old answer'), false)
  })
})

test('token-budget reset keeps retained metadata without reviving removed content in later replacements', async () => {
  const b = eventBuilder()
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.surface('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'before reset' }] }),
    b.surface('assistant/message', { turn: 1, message: { id: 'a1', content: [{ type: 'text', text: 'answer old' }] } }),
    b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
    b.append('compaction/start', { compactionId: 'reset-1' }),
    b.surface('user/message', {
      id: 'tb-fresh',
      role: 'user',
      source: { kind: 'codex-token-budget' },
      content: [{ type: 'text', text: '<token_budget>fresh budget</token_budget>' }],
    }, { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 3 }, sourceEventSeqs: [5, 2, 3] }),
    b.surface('user/message', {
      id: 'ctx-fresh',
      role: 'user',
      source: { kind: 'codex-context' },
      content: [{ type: 'text', text: '<environment_context>fresh window</environment_context>' }],
    }),
    b.append('compaction/end', { compactionId: 'reset-1' }),
    b.append('turn/start', { turn: 2 }),
    b.surface('user/message', { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'after reset' }] }),
    b.surface('assistant/message', { turn: 2, message: { id: 'a2', content: [{ type: 'text', text: 'answer new' }] } }),
    b.append('compaction/start', { compactionId: 'sum-2' }),
    b.append('compaction/summary', {
      compactionId: 'sum-2',
      summary: [{ type: 'text', text: 'SUMMARY-2' }],
      shadowedSeqs: [6, 7, 10, 11],
    }),
    b.surface('user/message', {
      id: 'cp-2',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'sum-2' },
      content: [{ type: 'text', text: '<compacted-summary>SUMMARY-2</compacted-summary>' }],
    }, { surfaceOp: { op: 'replace', startSeq: 6, endSeq: 11 }, sourceEventSeqs: [12, 13, 6, 7, 10, 11] }),
    b.append('compaction/end', { compactionId: 'sum-2' }),
  ]
  await withShadow('sess-retain-manual-reset', events, async ({ entries }) => {
    const compacted = entries.filter((entry) => entry.type === 'compacted').map((entry) => entry.payload)
    assert.equal(compacted.length, 2)
    const reset = compacted[0]
    assert.equal(reset.window_number, 1)
    assert.equal(reset.message, '')
    assert.deepEqual(reset.retained_context.user_messages.map((entry) => entry.message_id), ['msg_u1'])
    assert.equal(reset.retained_context.user_messages[0].text, 'before reset')
    assert.deepEqual(reset.retained_context.assistant_messages.map((entry) => entry.message_id), ['msg_a1'])
    assert.equal(reset.retained_context.assistant_messages[0].text, 'answer old')
    assert.equal(reset.retained_context.next_order, 2)
    const resetReplacement = JSON.stringify(reset.replacement_history)
    assert.equal(resetReplacement.includes('before reset'), false)
    assert.equal(resetReplacement.includes('answer old'), false)
    assert.equal(resetReplacement.includes('fresh window'), true)

    const later = compacted[1]
    assert.equal(later.window_number, 2)
    assert.deepEqual(retainedReplacementUsers(later).map((item) => item.content[0].text), ['after reset'])
    assert.deepEqual(userSidecarMetadata(later).map((entry) => entry.retained_source.id.message_id), ['msg_u2'])
    assert.deepEqual(later.retained_context.user_messages.map((entry) => entry.message_id), ['msg_u1', 'msg_u2'])
    assert.deepEqual(later.retained_context.assistant_messages.map((entry) => entry.message_id), ['msg_a1', 'msg_a2'])
    assert.equal(later.retained_context.next_order, 4)
    const laterReplacement = JSON.stringify(later.replacement_history)
    assert.equal(laterReplacement.includes('before reset'), false)
    assert.equal(laterReplacement.includes('answer old'), false)
  })
})

test('compaction next_order counts accepted pending user inputs until their user messages arrive', async () => {
  const b = eventBuilder()
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.surface('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] }),
    b.surface('assistant/message', { turn: 1, message: { id: 'a1', content: [{ type: 'text', text: 'answer one' }] } }),
    b.append('agent/inbox/spliced', {
      target: 'next-turn',
      start: 0,
      inserted: [
        { id: 'u-pending', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'pending' }] },
        { id: 'u-plain', role: 'user', content: [{ type: 'text', text: 'pending plain' }] },
        { id: 'u-hook', role: 'user', source: { kind: 'codex-hook' }, content: [{ type: 'text', text: 'hook' }] },
        { id: 42, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'numeric id' }] },
        { id: '', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'empty id' }] },
        { id: 'a-pending', role: 'assistant', source: { kind: 'user' }, content: [] },
      ],
    }),
    b.append('compaction/start', { compactionId: 'c1', turn: 1 }),
    b.append('compaction/summary', {
      compactionId: 'c1',
      summary: [{ type: 'text', text: 'SUMMARY-1' }],
      shadowedSeqs: [2, 3],
    }),
    b.surface('user/message', {
      id: 'cp1',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'c1' },
      content: [{ type: 'text', text: '<compacted-summary>SUMMARY-1</compacted-summary>' }],
    }, { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 3 }, sourceEventSeqs: [5, 6, 2, 3] }),
    b.append('compaction/end', { compactionId: 'c1', turn: 1 }),
    b.append('turn/start', { turn: 2 }),
    b.surface('user/message', { id: 'u-pending', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'pending' }] }),
    b.surface('user/message', { id: 'u-plain', role: 'user', content: [{ type: 'text', text: 'pending plain' }] }),
    b.surface('assistant/message', { turn: 2, message: { id: 'a2', content: [{ type: 'text', text: 'answer two' }] } }),
    b.append('compaction/start', { compactionId: 'c2', turn: 2 }),
    b.append('compaction/summary', {
      compactionId: 'c2',
      summary: [{ type: 'text', text: 'SUMMARY-2' }],
      shadowedSeqs: [7, 10, 11, 12],
    }),
    b.surface('user/message', {
      id: 'cp2',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'c2' },
      content: [{ type: 'text', text: '<compacted-summary>SUMMARY-2</compacted-summary>' }],
    }, { surfaceOp: { op: 'replace', startSeq: 7, endSeq: 12 }, sourceEventSeqs: [14, 15, 7, 10, 11, 12] }),
    b.append('compaction/end', { compactionId: 'c2', turn: 2 }),
  ]
  await withShadow('sess-pending-order', events, async ({ entries }) => {
    const compacted = entries.filter((entry) => entry.type === 'compacted').map((entry) => entry.payload)
    assert.equal(compacted.length, 2)
    const first = compacted[0]
    assert.deepEqual(first.retained_context.user_messages.map((entry) => entry.message_id), ['msg_u1'])
    assert.equal(first.retained_context.next_order, 4)
    const later = compacted[1]
    assert.deepEqual(later.retained_context.user_messages.map((entry) => entry.message_id), [
      'msg_u1',
      'msg_u-pending',
      'msg_u-plain',
    ])
    assert.equal(later.retained_context.next_order, 5)
  })
})

test('pending user input order is rebuilt per session and snapshot without accumulating', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hook-pending-replay-'))
  const outputs = join(dir, 'outputs')
  const codexHome = join(dir, 'codex-home')
  try {
    await mkdir(codexHome, { recursive: true })
    const b = eventBuilder()
    const makeEvents = (pending) => [
      b.append('turn/start', { turn: 1 }),
      b.surface('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] }),
      b.surface('assistant/message', { turn: 1, message: { id: 'a1', content: [{ type: 'text', text: 'answer' }] } }),
      ...(pending ? [b.append('agent/inbox/spliced', {
        target: 'next-turn',
        start: 0,
        inserted: [{ id: 'u-queued', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'queued' }] }],
      })] : []),
      b.append('compaction/start', { compactionId: 'c1', turn: 1 }),
      b.append('compaction/summary', {
        compactionId: 'c1',
        summary: [{ type: 'text', text: 'SUMMARY' }],
        shadowedSeqs: [1, 2],
      }),
      b.surface('user/message', {
        id: 'cp1',
        role: 'user',
        source: { kind: 'compact-checkpoint', compactionId: 'c1' },
        content: [{ type: 'text', text: '<compacted-summary>SUMMARY</compacted-summary>' }],
      }, { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 }, sourceEventSeqs: [4, 5, 1, 2] }),
      b.append('compaction/end', { compactionId: 'c1', turn: 1 }),
    ]
    const readerFor = (id, events) => {
      const session = makeSession(id, dir, events)
      const options = shadowOptions(dir, codexHome, outputs)
      return async () => {
        const path = ensureShadowTranscript(session, options)
        const compacted = (await readEntries(path)).find((entry) => entry.type === 'compacted')?.payload
        return compacted.retained_context.next_order
      }
    }
    const runPending = readerFor('sess-pending-replay', makeEvents(true))
    assert.equal(await runPending(), 3)
    assert.equal(await runPending(), 3)
    const runOther = readerFor('sess-pending-replay-other', makeEvents(false))
    assert.equal(await runOther(), 2)
    assert.equal(await runPending(), 3)
    forgetShadowTranscript('sess-pending-replay', { hookOutputDir: outputs })
    forgetShadowTranscript('sess-pending-replay-other', { hookOutputDir: outputs })
    clearHookTurnOverrides('sess-pending-replay')
    clearHookTurnOverrides('sess-pending-replay-other')
    clearCompactionResponseIds('sess-pending-replay')
    clearCompactionResponseIds('sess-pending-replay-other')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('failed reset with a committed checkpoint replace clears earlier carryover for the next compaction', async () => {
  const b = eventBuilder()
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.surface('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'CARRYOVER USER' }] }),
    b.surface('assistant/message', { turn: 1, message: { id: 'a1', content: [{ type: 'text', text: 'answer one' }] } }),
    b.append('compaction/start', { compactionId: 'c1' }),
    b.append('compaction/summary', {
      compactionId: 'c1',
      summary: [{ type: 'text', text: 'SUMMARY-1' }],
      shadowedSeqs: [2, 3],
    }),
    b.surface('user/message', {
      id: 'cp1',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'c1' },
      content: [{ type: 'text', text: '<compacted-summary>SUMMARY-1</compacted-summary>' }],
    }, { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 3 }, sourceEventSeqs: [4, 5, 2, 3] }),
    b.append('compaction/end', { compactionId: 'c1', turn: null }),
    b.append('compaction/start', { compactionId: 'reset-2' }),
    b.surface('user/message', {
      id: 'tb-reset',
      role: 'user',
      source: { kind: 'codex-token-budget' },
      content: [{ type: 'text', text: '<token_budget>reset window</token_budget>' }],
    }, { surfaceOp: { op: 'replace', startSeq: 6, endSeq: 6 }, sourceEventSeqs: [8, 6] }),
    b.surface('user/message', {
      id: 'ctx-reset',
      role: 'user',
      source: { kind: 'codex-context' },
      content: [{ type: 'text', text: '<environment_context>reset window</environment_context>' }],
    }),
    b.append('compaction/end', { compactionId: 'reset-2', error: 'reset failed after replace' }),
    b.append('turn/start', { turn: 2 }),
    b.append('compaction/start', { compactionId: 'c2' }),
    b.append('compaction/summary', {
      compactionId: 'c2',
      summary: [{ type: 'text', text: 'SUMMARY-2' }],
      shadowedSeqs: [9, 10],
    }),
    b.surface('user/message', {
      id: 'cp2',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'c2' },
      content: [{ type: 'text', text: '<compacted-summary>SUMMARY-2</compacted-summary>' }],
    }, { surfaceOp: { op: 'replace', startSeq: 9, endSeq: 10 }, sourceEventSeqs: [13, 14, 9, 10] }),
    b.append('compaction/end', { compactionId: 'c2', turn: null }),
  ]
  await withShadow('sess-retain-failed-reset-carryover', events, async ({ entries }) => {
    const compacted = entries.filter((entry) => entry.type === 'compacted').map((entry) => entry.payload)
    assert.equal(compacted.length, 2)
    assert.deepEqual(retainedReplacementUsers(compacted[0]).map((item) => item.id), ['msg_u1'])
    assert.deepEqual(retainedReplacementUsers(compacted[1]).map((item) => item.id), [])
    assert.deepEqual(compacted[1].retained_context.user_messages, [])
    assert.equal(JSON.stringify(compacted[1]).includes('CARRYOVER USER'), false)
  })
})

test('failed reset without a committed replace keeps earlier carryover for the next compaction', async () => {
  const b = eventBuilder()
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.surface('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'CARRYOVER USER' }] }),
    b.surface('assistant/message', { turn: 1, message: { id: 'a1', content: [{ type: 'text', text: 'answer one' }] } }),
    b.append('compaction/start', { compactionId: 'c1' }),
    b.append('compaction/summary', {
      compactionId: 'c1',
      summary: [{ type: 'text', text: 'SUMMARY-1' }],
      shadowedSeqs: [2, 3],
    }),
    b.surface('user/message', {
      id: 'cp1',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'c1' },
      content: [{ type: 'text', text: '<compacted-summary>SUMMARY-1</compacted-summary>' }],
    }, { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 3 }, sourceEventSeqs: [4, 5, 2, 3] }),
    b.append('compaction/end', { compactionId: 'c1', turn: null }),
    b.append('compaction/start', { compactionId: 'reset-2' }),
    b.append('compaction/end', { compactionId: 'reset-2', error: 'reset failed before replace' }),
    b.append('turn/start', { turn: 2 }),
    b.append('compaction/start', { compactionId: 'c2' }),
    b.append('compaction/summary', {
      compactionId: 'c2',
      summary: [{ type: 'text', text: 'SUMMARY-2' }],
      shadowedSeqs: [6],
    }),
    b.surface('user/message', {
      id: 'cp2',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'c2' },
      content: [{ type: 'text', text: '<compacted-summary>SUMMARY-2</compacted-summary>' }],
    }, { surfaceOp: { op: 'replace', startSeq: 6, endSeq: 6 }, sourceEventSeqs: [11, 12, 6] }),
    b.append('compaction/end', { compactionId: 'c2', turn: null }),
  ]
  await withShadow('sess-retain-failed-reset-no-replace', events, async ({ entries }) => {
    const compacted = entries.filter((entry) => entry.type === 'compacted').map((entry) => entry.payload)
    assert.equal(compacted.length, 2)
    assert.deepEqual(retainedReplacementUsers(compacted[0]).map((item) => item.id), ['msg_u1'])
    assert.deepEqual(retainedReplacementUsers(compacted[1]).map((item) => item.id), ['msg_u1'])
    assert.deepEqual(compacted[1].retained_context.user_messages.map((entry) => entry.message_id), ['msg_u1'])
  })
})

test('failed reset replacing an unrelated surface node keeps earlier carryover', async () => {
  const b = eventBuilder()
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.surface('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'CARRYOVER USER' }] }),
    b.surface('assistant/message', { turn: 1, message: { id: 'a1', content: [{ type: 'text', text: 'answer one' }] } }),
    b.append('compaction/start', { compactionId: 'c1' }),
    b.append('compaction/summary', {
      compactionId: 'c1',
      summary: [{ type: 'text', text: 'SUMMARY-1' }],
      shadowedSeqs: [2, 3],
    }),
    b.surface('user/message', {
      id: 'cp1',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'c1' },
      content: [{ type: 'text', text: '<compacted-summary>SUMMARY-1</compacted-summary>' }],
    }, { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 3 }, sourceEventSeqs: [4, 5, 2, 3] }),
    b.append('compaction/end', { compactionId: 'c1', turn: null }),
    b.append('turn/start', { turn: 2 }),
    b.surface('user/message', { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'SECOND USER' }] }),
    b.append('compaction/start', { compactionId: 'reset-3' }),
    b.surface('user/message', {
      id: 'tb-partial',
      role: 'user',
      source: { kind: 'codex-token-budget' },
      content: [{ type: 'text', text: '<token_budget>partial reset</token_budget>' }],
    }, { surfaceOp: { op: 'replace', startSeq: 9, endSeq: 9 }, sourceEventSeqs: [10, 9] }),
    b.append('compaction/end', { compactionId: 'reset-3', error: 'reset failed after unrelated replace' }),
    b.append('compaction/start', { compactionId: 'c2' }),
    b.append('compaction/summary', {
      compactionId: 'c2',
      summary: [{ type: 'text', text: 'SUMMARY-2' }],
      shadowedSeqs: [6, 11],
    }),
    b.surface('user/message', {
      id: 'cp2',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'c2' },
      content: [{ type: 'text', text: '<compacted-summary>SUMMARY-2</compacted-summary>' }],
    }, { surfaceOp: { op: 'replace', startSeq: 6, endSeq: 11 }, sourceEventSeqs: [13, 14, 6, 11] }),
    b.append('compaction/end', { compactionId: 'c2', turn: null }),
  ]
  await withShadow('sess-retain-failed-reset-unrelated', events, async ({ entries }) => {
    const compacted = entries.filter((entry) => entry.type === 'compacted').map((entry) => entry.payload)
    assert.equal(compacted.length, 2)
    assert.deepEqual(retainedReplacementUsers(compacted[0]).map((item) => item.id), ['msg_u1'])
    assert.deepEqual(retainedReplacementUsers(compacted[1]).map((item) => item.id), ['msg_u1'])
    assert.equal(JSON.stringify(compacted[1]).includes('SECOND USER'), false)
  })
})

test('multi-fragment Stop hook keeps full content and provenance while additional context is excluded', async () => {
  const b = eventBuilder()
  const fragment1 = { prompt: `F1<&"${'A'.repeat(2000)}>END`, hookRunId: 'stop:0:/hooks/a' }
  const fragment2 = { prompt: `F2>&'${'B'.repeat(2000)}"END`, hookRunId: 'stop:1:/hooks/b' }
  const rendered1 = renderedHookPrompt(fragment1)
  const rendered2 = renderedHookPrompt(fragment2)
  assert.ok(Buffer.byteLength(`${rendered1}\n${rendered2}`, 'utf8') > 3600)
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.surface('user/message', { id: 'u-long', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'L'.repeat(5000) }] }),
    b.surface('assistant/message', { turn: 1, message: { id: 'a1', content: [{ type: 'text', text: 'working' }] } }),
    b.surface('user/message', {
      id: 'hook-context-1',
      role: 'user',
      source: { kind: 'codex-hook', form: 'instructions' },
      content: [{ type: 'text', text: 'ADDTL-CONTEXT-MUST-NOT-RETAIN' }],
    }),
    b.surface('user/message', {
      id: 'hook-stop-1',
      role: 'user',
      source: {
        kind: 'codex-hook-prompt',
        form: 'instructions',
        fragments: [fragment1, fragment2],
      },
      content: [{ type: 'text', text: fragment1.prompt }, { type: 'text', text: fragment2.prompt }],
    }),
    b.surface('assistant/message', { turn: 1, message: { id: 'a2', content: [{ type: 'text', text: 'continued' }] } }),
    b.append('compaction/start', { compactionId: 'c-hook' }),
    b.append('compaction/summary', {
      compactionId: 'c-hook',
      summary: [{ type: 'text', text: 'SUMMARY-HOOK' }],
      shadowedSeqs: [2, 3, 4, 5, 6],
    }),
    b.surface('user/message', {
      id: 'cp-hook',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'c-hook' },
      content: [{ type: 'text', text: '<compacted-summary>SUMMARY-HOOK</compacted-summary>' }],
    }, { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 6 }, sourceEventSeqs: [7, 8, 2, 3, 4, 5, 6] }),
    b.append('compaction/end', { compactionId: 'c-hook' }),
  ]
  await withShadow('sess-retain-hook-stop', events, async ({ entries }) => {
    const compacted = entries.find((entry) => entry.type === 'compacted')?.payload
    assert.ok(compacted)
    const users = retainedReplacementUsers(compacted)
    assert.deepEqual(users.map((item) => item.id), ['msg_u-long', 'msg_hook-stop-1'])
    assert.equal(users[0].content[0].text, 'L'.repeat(5000))
    const hook = users[1]
    assert.deepEqual(hook.content, [
      { type: 'input_text', text: rendered1 },
      { type: 'input_text', text: rendered2 },
    ])
    const metadata = hook.internal_chat_message_metadata_passthrough
    assert.equal(metadata.content_item_kinds, undefined)
    assert.deepEqual(metadata.content_item_metadata, [HARNESS_HOOK, HARNESS_HOOK])
    assert.equal(metadata.turn_id, users[0].internal_chat_message_metadata_passthrough.turn_id)

    const retained = compacted.retained_context.user_messages
    assert.deepEqual(retained.map((entry) => entry.message_id), ['msg_u-long', 'msg_hook-stop-1'])
    assert.equal(retained[0].text, '')
    assert.equal(retained[0].complete, false)
    assert.equal(retained[1].text, '')
    assert.equal(retained[1].complete, false)
    const serialized = JSON.stringify(compacted)
    assert.equal(serialized.includes('ADDTL-CONTEXT-MUST-NOT-RETAIN'), false)
  })
})

test('oversized multi-fragment Stop hook truncates Unicode-safely while preserving per-fragment metadata', async () => {
  const b = eventBuilder()
  const fragment1 = { prompt: `P1<${'🙂'.repeat(15000)}`, hookRunId: 'stop:0:/hooks/a' }
  const fragment2 = { prompt: `${'🙂'.repeat(15000)}>P2`, hookRunId: 'stop:1:/hooks/b' }
  const rendered1 = renderedHookPrompt(fragment1)
  const rendered2 = renderedHookPrompt(fragment2)
  assert.equal(Buffer.byteLength(`${rendered1}${rendered2}`, 'utf8') > 80000, true)
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.surface('user/message', {
      id: 'hook-stop-huge',
      role: 'user',
      source: {
        kind: 'codex-hook-prompt',
        form: 'instructions',
        fragments: [fragment1, fragment2],
      },
      content: [{ type: 'text', text: fragment1.prompt }, { type: 'text', text: fragment2.prompt }],
    }),
    b.append('compaction/start', { compactionId: 'c-stop-huge' }),
    b.append('compaction/summary', {
      compactionId: 'c-stop-huge',
      summary: [{ type: 'text', text: 'SUMMARY-STOP-HUGE' }],
      shadowedSeqs: [2],
    }),
    b.surface('user/message', {
      id: 'cp-stop-huge',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'c-stop-huge' },
      content: [{ type: 'text', text: '<compacted-summary>SUMMARY-STOP-HUGE</compacted-summary>' }],
    }, { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 }, sourceEventSeqs: [3, 4, 2] }),
    b.append('compaction/end', { compactionId: 'c-stop-huge' }),
  ]
  await withShadow('sess-retain-hook-huge', events, async ({ entries }) => {
    const compacted = entries.find((entry) => entry.type === 'compacted')?.payload
    assert.ok(compacted)
    const users = retainedReplacementUsers(compacted)
    assert.equal(users.length, 1)
    const hook = users[0]
    assert.equal(hook.id, 'msg_hook-stop-huge')
    assert.equal(hook.content.length, 3)
    const [head, marker, tail] = hook.content.map((part) => ({ ...part }))
    assert.equal(head.type, 'input_text')
    assert.equal(marker.type, 'input_text')
    assert.equal(tail.type, 'input_text')
    assert.match(marker.text, /^…\d+ tokens truncated…$/)
    assert.ok(head.text.startsWith('<hook_prompt hook_run_id="stop:0:/hooks/a">'))
    assert.ok(tail.text.endsWith('</hook_prompt>'))
    const joined = hook.content.map((part) => part.text).join('')
    assertNoBrokenUnicode(joined)
    assert.ok(joined.includes(marker.text))
    const emojiCount = Array.from(joined).filter((char) => char === '🙂').length
    assert.ok(emojiCount > 10000 && emojiCount <= 20000)
    const metadata = hook.internal_chat_message_metadata_passthrough
    assert.deepEqual(metadata.content_item_metadata, [HARNESS_HOOK, HARNESS_CONTEXT, HARNESS_HOOK])
    assert.deepEqual(metadata.content_item_kinds, ['unknown', 'unknown', 'unknown'])
    assert.equal(metadata.turn_id, entries.find((entry) =>
      entry.type === 'response_item'
      && entry.payload?.role === 'user'
      && entry.payload?.id === 'msg_hook-stop-huge')?.payload?.internal_chat_message_metadata_passthrough?.turn_id)

    const retained = compacted.retained_context.user_messages
    assert.equal(retained.length, 1)
    assert.equal(retained[0].text, '')
    assert.equal(retained[0].complete, false)
    const sidecar = userSidecarMetadata(compacted)
    assert.equal(sidecar.length, 1)
    assert.equal(sidecar[0].retained_source.complete, false)
    assert.equal(JSON.stringify(compacted.replacement_history).includes(rendered1), false)
    assert.equal(JSON.stringify(compacted.replacement_history).includes(rendered2), false)
  })
})

test('checkpoint replacement does not revive content removed outside shadowedSeqs', async () => {
  const b = eventBuilder()
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.surface('user/message', { id: 'u-shadow', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'SHADOWED USER' }] }),
    b.surface('user/message', { id: 'u-deleted', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'DELETED USER' }] }),
    b.surface('user/message', { id: 'u-tail', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'UNSHADOWED TAIL' }] }),
    b.append('compaction/start', { compactionId: 'c-delete' }),
    b.append('compaction/summary', {
      compactionId: 'c-delete',
      summary: [{ type: 'text', text: 'SUMMARY-DELETE' }],
      shadowedSeqs: [2],
    }),
    b.surface('user/message', {
      id: 'cp-delete',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'c-delete' },
      content: [{ type: 'text', text: '<compacted-summary>SUMMARY-DELETE</compacted-summary>' }],
    }, { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 3 }, sourceEventSeqs: [5, 6, 2, 3] }),
    b.append('compaction/end', { compactionId: 'c-delete' }),
  ]
  await withShadow('sess-retain-deleted-checkpoint', events, async ({ entries }) => {
    const compacted = entries.find((entry) => entry.type === 'compacted')?.payload
    assert.ok(compacted)
    const users = retainedReplacementUsers(compacted)
    assert.deepEqual(users.map((item) => item.id), ['msg_u-shadow', 'msg_u-tail'])
    assert.deepEqual(users.map((item) => item.content[0].text), ['SHADOWED USER', 'UNSHADOWED TAIL'])
    assert.equal(JSON.stringify(compacted).includes('DELETED USER'), false)
    assert.deepEqual(compacted.retained_context.user_messages.map((entry) => entry.message_id), [
      'msg_u-shadow',
      'msg_u-tail',
    ])
    assert.deepEqual(userSidecarMetadata(compacted).map((entry) => entry.retained_source.id.message_id), [
      'msg_u-shadow',
      'msg_u-tail',
    ])
  })
})

test('failed compaction preserves user appends committed during the failed summary', async () => {
  const b = eventBuilder()
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.surface('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first user' }] }),
    b.surface('assistant/message', { turn: 1, message: { id: 'a1', content: [{ type: 'text', text: 'a1' }] } }),
    b.append('turn/start', { turn: 2 }),
    b.append('compaction/start', { compactionId: 'c-fail', turn: 2 }),
    b.surface('user/message', { id: 'u-mid', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'INSERTED DURING COMPACTION' }] }),
    b.append('compaction/end', { compactionId: 'c-fail', error: 'compaction: session surface changed during summarization' }),
    b.append('turn/start', { turn: 3 }),
    b.append('compaction/start', { compactionId: 'c2', turn: 3 }),
    b.append('compaction/summary', {
      compactionId: 'c2',
      summary: [{ type: 'text', text: 'SUMMARY-2' }],
      shadowedSeqs: [2, 3, 6],
      shadowedRange: { start: 2, end: 6 },
    }),
    b.surface('user/message', {
      id: 'cp2',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'c2' },
      content: [{ type: 'text', text: '<compacted-summary>SUMMARY-2</compacted-summary>' }],
    }, { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 6 }, sourceEventSeqs: [9, 10, 2, 3, 6] }),
    b.append('compaction/end', { compactionId: 'c2', turn: null }),
  ]
  await withShadow('sess-retain-failed-append', events, async ({ entries }) => {
    assert.equal(entries.some((entry) =>
      entry.type === 'response_item' && entry.payload?.id === 'u-mid'), true)
    const compacted = entries.filter((entry) => entry.type === 'compacted').map((entry) => entry.payload)
    assert.equal(compacted.length, 1)
    assert.equal(compacted[0].window_number, 1)
    const users = retainedReplacementUsers(compacted[0])
    assert.deepEqual(users.map((item) => item.id), ['msg_u1', 'msg_u-mid'])
    assert.deepEqual(users.map((item) => item.content[0].text), ['first user', 'INSERTED DURING COMPACTION'])
    assert.deepEqual(compacted[0].retained_context.user_messages.map((entry) => entry.message_id), [
      'msg_u1',
      'msg_u-mid',
    ])
    assert.deepEqual(userSidecarMetadata(compacted[0]).map((entry) => entry.retained_source.id.message_id), [
      'msg_u1',
      'msg_u-mid',
    ])
  })
})

test('multi-block text and mixed media replacement align metadata and retain text sources', async () => {
  const b = eventBuilder()
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.surface('user/message', {
      id: 'u-multi',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'ALPHA' }, { type: 'text', text: 'BETA' }],
    }),
    b.surface('assistant/message', { turn: 1, message: { id: 'a1', content: [{ type: 'text', text: 'a1' }] } }),
    b.surface('user/message', {
      id: 'u-image',
      role: 'user',
      source: { kind: 'user' },
      content: [
        { type: 'text', text: 'CAPTION' },
        { type: 'image', mediaType: 'image/png', data: 'QUJD' },
      ],
    }),
    b.surface('assistant/message', { turn: 1, message: { id: 'a2', content: [{ type: 'text', text: 'a2' }] } }),
    b.append('compaction/start', { compactionId: 'c1', turn: 1 }),
    b.append('compaction/summary', {
      compactionId: 'c1',
      summary: [{ type: 'text', text: 'SUMMARY-1' }],
      shadowedSeqs: [2, 3, 4, 5],
      shadowedRange: { start: 2, end: 5 },
    }),
    b.surface('user/message', {
      id: 'cp1',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'c1' },
      content: [{ type: 'text', text: '<compacted-summary>SUMMARY-1</compacted-summary>' }],
    }, { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 5 }, sourceEventSeqs: [6, 7, 2, 3, 4, 5] }),
    b.append('compaction/end', { compactionId: 'c1', turn: null }),
  ]
  await withShadow('sess-retain-multiblock-media', events, async ({ entries }) => {
    const responseItems = entries.filter((entry) => entry.type === 'response_item').map((entry) => entry.payload)
    const liveMulti = responseItems.find((item) => item.role === 'user' && item.id === 'u-multi')
    assert.ok(liveMulti)
    assert.deepEqual(liveMulti.content, [
      { type: 'input_text', text: 'ALPHA' },
      { type: 'input_text', text: 'BETA' },
    ])
    assert.deepEqual(liveMulti.internal_chat_message_metadata_passthrough.content_item_kinds, ['user.text', 'user.text'])
    assert.deepEqual(liveMulti.internal_chat_message_metadata_passthrough.content_item_metadata, [
      USER_PROVENANCE,
      USER_PROVENANCE,
    ])
    const liveImage = responseItems.find((item) => item.role === 'user' && item.id === 'u-image')
    assert.ok(liveImage)
    assert.deepEqual(liveImage.content, [
      { type: 'input_text', text: 'CAPTION' },
      { type: 'input_image', image_url: '' },
    ])
    assert.deepEqual(liveImage.internal_chat_message_metadata_passthrough.content_item_kinds, ['user.text', 'user.image'])
    assert.deepEqual(liveImage.internal_chat_message_metadata_passthrough.content_item_metadata, [
      USER_PROVENANCE,
      USER_PROVENANCE,
    ])

    const compacted = entries.find((entry) => entry.type === 'compacted')?.payload
    assert.ok(compacted)
    const users = retainedReplacementUsers(compacted)
    assert.deepEqual(users.map((item) => item.id), ['msg_u-multi', 'msg_u-image'])
    const multi = users[0]
    assert.deepEqual(multi.content, [
      { type: 'input_text', text: 'ALPHA' },
      { type: 'input_text', text: 'BETA' },
    ])
    assert.deepEqual(multi.internal_chat_message_metadata_passthrough.content_item_kinds, ['user.text', 'user.text'])
    assert.deepEqual(multi.internal_chat_message_metadata_passthrough.content_item_metadata, [
      USER_PROVENANCE,
      USER_PROVENANCE,
    ])
    const image = users[1]
    assert.deepEqual(image.content, [{ type: 'input_text', text: 'CAPTION' }])
    assert.equal(image.content.some((part) => part.type === 'input_image' || part.type === 'image'), false)
    assert.deepEqual(image.internal_chat_message_metadata_passthrough.content_item_kinds, ['user.text'])
    assert.deepEqual(image.internal_chat_message_metadata_passthrough.content_item_metadata, [USER_PROVENANCE])
    assert.deepEqual(compacted.retained_context.user_messages.map((entry) => entry.message_id), [
      'msg_u-multi',
      'msg_u-image',
    ])
    assert.deepEqual(compacted.retained_context.user_messages.map((entry) => entry.text), [
      'ALPHA\nBETA',
      'CAPTION',
    ])
    assert.deepEqual(userSidecarMetadata(compacted).map((entry) => entry.retained_source.id.message_id), [
      'msg_u-multi',
      'msg_u-image',
    ])
    assert.deepEqual(userSidecarMetadata(compacted).map((entry) => entry.retained_source.complete), [true, true])
  })
})

test('pure-image user message does not manufacture a blank replacement message', async () => {
  const b = eventBuilder()
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.surface('user/message', {
      id: 'u-pure',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'image', mediaType: 'image/png', data: 'QUJD' }],
    }),
    b.append('compaction/start', { compactionId: 'c-pure', turn: 1 }),
    b.append('compaction/summary', {
      compactionId: 'c-pure',
      summary: [{ type: 'text', text: 'SUMMARY-PURE' }],
      shadowedSeqs: [2],
      shadowedRange: { start: 2, end: 2 },
    }),
    b.surface('user/message', {
      id: 'cp-pure',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'c-pure' },
      content: [{ type: 'text', text: '<compacted-summary>SUMMARY-PURE</compacted-summary>' }],
    }, { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 }, sourceEventSeqs: [3, 4, 2] }),
    b.append('compaction/end', { compactionId: 'c-pure', turn: null }),
  ]
  await withShadow('sess-retain-pure-image', events, async ({ entries }) => {
    const livePure = entries
      .filter((entry) => entry.type === 'response_item')
      .map((entry) => entry.payload)
      .find((item) => item.role === 'user' && item.id === 'u-pure')
    assert.ok(livePure)
    assert.deepEqual(livePure.content, [{ type: 'input_image', image_url: '' }])
    assert.deepEqual(livePure.internal_chat_message_metadata_passthrough.content_item_kinds, ['user.image'])
    assert.deepEqual(livePure.internal_chat_message_metadata_passthrough.content_item_metadata, [USER_PROVENANCE])

    const compacted = entries.find((entry) => entry.type === 'compacted')?.payload
    assert.ok(compacted)
    const users = retainedReplacementUsers(compacted)
    assert.deepEqual(users, [])
    assert.equal(JSON.stringify(compacted.replacement_history).includes('input_image'), false)
    assert.equal(users.some((item) =>
      item.content?.some((part) => part.type === 'input_text' && part.text === '')), false)
    assert.deepEqual(userSidecarMetadata(compacted), [])
  })
})

test('truncated multi-block user text keeps aligned metadata and source order', async () => {
  const b = eventBuilder()
  const part1 = 'A'.repeat(50000)
  const part2 = 'B'.repeat(50000)
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.surface('user/message', {
      id: 'u-multi-huge',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: part1 }, { type: 'text', text: part2 }],
    }),
    b.append('compaction/start', { compactionId: 'c-multi-huge', turn: 1 }),
    b.append('compaction/summary', {
      compactionId: 'c-multi-huge',
      summary: [{ type: 'text', text: 'SUMMARY-MULTI-HUGE' }],
      shadowedSeqs: [2],
      shadowedRange: { start: 2, end: 2 },
    }),
    b.surface('user/message', {
      id: 'cp-multi-huge',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'c-multi-huge' },
      content: [{ type: 'text', text: '<compacted-summary>SUMMARY-MULTI-HUGE</compacted-summary>' }],
    }, { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 }, sourceEventSeqs: [3, 4, 2] }),
    b.append('compaction/end', { compactionId: 'c-multi-huge', turn: null }),
  ]
  await withShadow('sess-retain-multiblock-huge', events, async ({ entries }) => {
    const compacted = entries.find((entry) => entry.type === 'compacted')?.payload
    assert.ok(compacted)
    const users = retainedReplacementUsers(compacted)
    assert.deepEqual(users.map((item) => item.id), ['msg_u-multi-huge'])
    const item = users[0]
    assert.deepEqual(item.content.map((part) => part.type), ['input_text', 'input_text', 'input_text'])
    assert.equal(item.content[0].text, 'A'.repeat(40000))
    assert.match(item.content[1].text, /^…5000 tokens truncated…$/)
    assert.equal(item.content[2].text, 'B'.repeat(40000))
    const meta = item.internal_chat_message_metadata_passthrough
    assert.deepEqual(meta.content_item_kinds, ['user.text', 'unknown', 'user.text'])
    assert.deepEqual(meta.content_item_metadata, [USER_PROVENANCE, HARNESS_CONTEXT, USER_PROVENANCE])
    assert.equal(compacted.retained_context.user_messages[0].text, '')
    assert.equal(compacted.retained_context.user_messages[0].complete, false)
    assert.equal(userSidecarMetadata(compacted)[0].retained_source.complete, false)
  })
})

test('truncated mixed-media user text drops media and uses original-index provenance', async () => {
  const b = eventBuilder()
  const bigText = 'C'.repeat(90000)
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.surface('user/message', {
      id: 'u-media-huge',
      role: 'user',
      source: { kind: 'user' },
      content: [
        { type: 'image', mediaType: 'image/png', data: 'QUJD' },
        { type: 'text', text: bigText },
      ],
    }),
    b.append('compaction/start', { compactionId: 'c-media-huge', turn: 1 }),
    b.append('compaction/summary', {
      compactionId: 'c-media-huge',
      summary: [{ type: 'text', text: 'SUMMARY-MEDIA-HUGE' }],
      shadowedSeqs: [2],
      shadowedRange: { start: 2, end: 2 },
    }),
    b.surface('user/message', {
      id: 'cp-media-huge',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'c-media-huge' },
      content: [{ type: 'text', text: '<compacted-summary>SUMMARY-MEDIA-HUGE</compacted-summary>' }],
    }, { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 }, sourceEventSeqs: [3, 4, 2] }),
    b.append('compaction/end', { compactionId: 'c-media-huge', turn: null }),
  ]
  await withShadow('sess-retain-media-huge', events, async ({ entries }) => {
    const compacted = entries.find((entry) => entry.type === 'compacted')?.payload
    assert.ok(compacted)
    const users = retainedReplacementUsers(compacted)
    assert.deepEqual(users.map((item) => item.id), ['msg_u-media-huge'])
    const item = users[0]
    assert.deepEqual(item.content.map((part) => part.type), ['input_text', 'input_text', 'input_text'])
    assert.equal(item.content[0].text, 'C'.repeat(40000))
    assert.match(item.content[1].text, /^…2500 tokens truncated…$/)
    assert.equal(item.content[2].text, 'C'.repeat(40000))
    assert.equal(item.content.some((part) => part.type === 'input_image' || part.type === 'image'), false)
    const meta = item.internal_chat_message_metadata_passthrough
    assert.deepEqual(meta.content_item_kinds, ['user.text', 'unknown', 'user.text'])
    assert.deepEqual(meta.content_item_metadata, [USER_PROVENANCE, HARNESS_CONTEXT, USER_PROVENANCE])
    assert.equal(userSidecarMetadata(compacted)[0].retained_source.complete, false)
  })
})
