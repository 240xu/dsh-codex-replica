import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  clearHookTurnOverrides,
  disposeShadowTranscripts,
  ensureShadowTranscript,
  forgetShadowTranscript,
  hookTurnIdForSession,
  hookTurnUuid,
  noteHookTurnTimes,
} from '../src/hook-rollout.js'
import { buildInitialShadowContext } from '../src/shadow-context.js'

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

test('hook turn ids are deterministic time-ordered UUIDv7 values with the turn timestamp', () => {
  const timeMs = Date.UTC(2026, 5, 17, 17, 34, 15)
  const first = hookTurnUuid('session-v7', 1, timeMs)
  const again = hookTurnUuid('session-v7', 1, timeMs)
  const second = hookTurnUuid('session-v7', 2, timeMs + 1000)
  const other = hookTurnUuid('other-session', 1, timeMs)
  assert.match(first, UUID_V7)
  assert.equal(first, again)
  assert.notEqual(first, second)
  assert.notEqual(first, other)
  assert.equal(first.replaceAll('-', '').slice(0, 12), timeMs.toString(16).padStart(12, '0'))
  assert.equal(second.replaceAll('-', '').slice(0, 12), (timeMs + 1000).toString(16).padStart(12, '0'))
  assert.ok(second.replaceAll('-', '').slice(0, 12) > first.replaceAll('-', '').slice(0, 12))
})

test('hookTurnIdForSession uses recorded DSH turn/start timestamps and stays stable after resume', () => {
  const timeMs = Date.UTC(2026, 5, 17, 17, 34, 15)
  clearHookTurnOverrides('session-turn-times')
  const events = [
    { type: 'turn/start', data: { turn: 1 }, time: timeMs },
    { type: 'user/message', time: timeMs + 10 },
    { type: 'turn/start', data: { turn: 2 }, time: timeMs + 5000 },
  ]
  noteHookTurnTimes('session-turn-times', events)
  const first = hookTurnIdForSession('session-turn-times', 1)
  const second = hookTurnIdForSession('session-turn-times', 2)
  assert.match(first, UUID_V7)
  assert.match(second, UUID_V7)
  assert.equal(first, hookTurnUuid('session-turn-times', 1, timeMs))
  assert.equal(second, hookTurnUuid('session-turn-times', 2, timeMs + 5000))
  assert.ok(second.replaceAll('-', '').slice(0, 12) > first.replaceAll('-', '').slice(0, 12))
  // A cold process rebuilds the same ids from the same durable turn events.
  clearHookTurnOverrides('session-turn-times')
  assert.match(hookTurnIdForSession('session-turn-times', 1), UUID_V7)
  assert.equal(hookTurnUuid('session-turn-times', 1, timeMs), first)
  assert.doesNotMatch(hookTurnUuid('unrecorded-session', 1), UUID_V4)
  clearHookTurnOverrides('session-turn-times')
})

test('disposeShadowTranscripts clears turn overrides without throwing', () => {
  noteHookTurnTimes('session-dispose', [{ type: 'turn/start', data: { turn: 1 }, time: 1700000000000 }])
  assert.doesNotThrow(() => disposeShadowTranscripts())
  clearHookTurnOverrides('session-dispose')
})

test('shadow persistent turn budget renews after the refresh interval', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-shadow-persist-renew-'))
  try {
    const turnStart = Date.UTC(2026, 5, 17, 17, 34, 15)
    const refreshMs = 43200 * 1000
    const context = buildInitialShadowContext({
      sessionId: 'shadow-persist-renew',
      cwd: dir,
      model: 'gpt-6.3-astra',
      effort: 'persistent',
      turnId: '66666666-6666-4666-8666-666666666666',
      time: turnStart / 1000,
      now: turnStart + refreshMs + 5000,
      events: [
        { seq: 1, time: turnStart, type: 'turn/start', data: { turn: 1 } },
        { seq: 2, time: turnStart + refreshMs, type: 'step/start', data: { turn: 1, step: 1 } },
      ],
      policy: { mode: 'read-only', workspaceRoot: dir, approval: 'ask' },
    })
    const texts = [
      ...context.developerMessage.content.map((part) => part.text),
      ...context.initialResponseItems.flatMap((item) => item.content ?? []).map((part) => part.text),
    ].filter(Boolean)
    assert.equal(texts.some((text) => text.includes('The task deadline is 2026-06-19 05:34:15 UTC.')), true)
    assert.equal(texts.some((text) => text.includes('The task deadline is 2026-06-18 17:34:15 UTC.')), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('shadow token_count is emitted after pending tool results like official rollout', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-shadow-token-order-'))
  try {
    const t0 = Date.now() - 5000
    const events = [
      { seq: 0, time: t0, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: t0 + 10, type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'order' }] } },
      {
        seq: 2,
        time: t0 + 20,
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          message: {
            id: 'a1',
            content: [
              { type: 'text', text: 'running tool' },
              { type: 'tool-call', id: 'call_1', name: 'exec_command', arguments: '{"cmd":"echo hi"}' },
            ],
          },
          usage: { inputTokens: 10, cacheReadTokens: 1, outputTokens: 2, reasoningTokens: 1, totalTokens: 12 },
        },
      },
      { seq: 3, time: t0 + 30, type: 'tool/call', data: { turn: 1, step: 1, callId: 'call_1', name: 'exec_command', arguments: '{"cmd":"echo hi"}' } },
      { seq: 4, time: t0 + 40, type: 'tool/result', data: { turn: 1, step: 1, message: { id: 't1', role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'Chunk ID: c1\nWall time: 0.01 seconds\nProcess exited with code 0\nFinal output:\nhi' }] } } },
      {
        seq: 5,
        time: t0 + 50,
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 2,
          message: { id: 'a2', content: [{ type: 'text', text: 'done order' }] },
          usage: { inputTokens: 20, cacheReadTokens: 2, outputTokens: 3, reasoningTokens: 0, totalTokens: 23 },
        },
      },
      { seq: 6, time: t0 + 60, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    const session = {
      id: 'sess-token-order',
      header: { id: 'sess-token-order', cwd: dir },
      requestContext: () => ({ model: 'gpt-5.5', provider: 'mock' }),
      snapshotEvents: () => events,
    }
    const path = ensureShadowTranscript(session, { hookOutputDir: join(dir, 'outputs'), cwd: dir, model: 'gpt-5.5' })
    const entries = (await readFile(path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    const tokenUsageRecords = entries
      .map((entry, index) => ({ entry, index }))
      .filter(({ entry }) => entry.type === 'token_usage_record')
    const tokenCounts = entries
      .map((entry, index) => ({ entry, index }))
      .filter(({ entry }) => entry.type === 'event_msg' && entry.payload?.type === 'token_count')
    assert.equal(tokenUsageRecords.length, 2)
    assert.equal(tokenCounts.length, 2)
    const firstOutputIndex = entries.findIndex((entry) => entry.type === 'response_item'
      && entry.payload?.type === 'function_call_output' && entry.payload?.call_id === 'call_1')
    const secondAssistantIndex = entries.findIndex((entry) => entry.type === 'response_item'
      && entry.payload?.type === 'message' && entry.payload?.role === 'assistant' && entry.payload?.id === 'msg_a2')
    const taskCompleteIndex = entries.findIndex((entry) => entry.type === 'event_msg' && entry.payload?.type === 'task_complete')
    assert.ok(tokenUsageRecords[0].index < firstOutputIndex)
    assert.ok(firstOutputIndex < tokenCounts[0].index)
    assert.ok(tokenCounts[0].index < secondAssistantIndex)
    assert.ok(secondAssistantIndex < tokenUsageRecords[1].index)
    assert.ok(tokenUsageRecords[1].index < tokenCounts[1].index)
    assert.ok(tokenCounts[1].index < taskCompleteIndex)
  } finally {
    forgetShadowTranscript('sess-token-order', { hookOutputDir: join(dir, 'outputs') })
    await rm(dir, { recursive: true, force: true })
  }
})

test('shadow compaction start emits rate-limit token_count for summary compactions only', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-shadow-compaction-token-count-'))
  const cases = [
    { id: 'sess-compaction-mid-turn', startData: { compactionId: 'c1', turn: 1 }, expected: 2 },
    { id: 'sess-compaction-manual', startData: { compactionId: 'c1', turn: null }, expected: 2 },
    { id: 'sess-compaction-reset', startData: { compactionId: 'c1' }, expected: 1 },
  ]
  try {
    for (const testCase of cases) {
      const t0 = Date.now() - 5000
      const events = [
        { seq: 0, time: t0, type: 'turn/start', data: { turn: 1 } },
        {
          seq: 1,
          time: t0 + 10,
          type: 'user/message',
          data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'compact' }] },
          surfaceOp: 'append',
        },
        {
          seq: 2,
          time: t0 + 20,
          type: 'assistant/message',
          data: {
            turn: 1,
            step: 1,
            message: { id: 'a1', content: [{ type: 'text', text: 'working' }] },
            usage: { inputTokens: 10, cacheReadTokens: 1, outputTokens: 2, reasoningTokens: 1, totalTokens: 12 },
          },
          surfaceOp: 'append',
        },
        { seq: 3, time: t0 + 30, type: 'compaction/start', data: testCase.startData },
      ]
      const session = {
        id: testCase.id,
        header: { id: testCase.id, cwd: dir },
        requestContext: () => ({ model: 'gpt-5.5', provider: 'mock' }),
        snapshotEvents: () => events,
      }
      const path = ensureShadowTranscript(session, {
        hookOutputDir: join(dir, 'outputs'),
        cwd: dir,
        model: 'gpt-5.5',
      })
      const entries = (await readFile(path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
      const tokenCounts = entries
        .filter((entry) => entry.type === 'event_msg' && entry.payload?.type === 'token_count')
      assert.equal(tokenCounts.length, testCase.expected, testCase.id)
      for (const tokenCount of tokenCounts) {
        assert.equal(tokenCount.payload.info.last_token_usage.total_tokens, 12)
      }
    }
  } finally {
    for (const testCase of cases) {
      forgetShadowTranscript(testCase.id, { hookOutputDir: join(dir, 'outputs') })
    }
    await rm(dir, { recursive: true, force: true })
  }
})
