import test from 'node:test'
import assert from 'node:assert/strict'
import {
  clearHookTurnOverrides,
  hookTurnIdForSession,
  hookTurnUuid,
  noteHookTurnTimes,
} from '../src/hook-rollout.js'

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
