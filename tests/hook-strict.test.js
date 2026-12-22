import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  clearHookTurnOverrides,
  disposeShadowTranscripts,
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
