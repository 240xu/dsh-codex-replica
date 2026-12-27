import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { buildCodexResponseHeaders } from '../src/codex-headers.js'
import {
  deterministicUuidV4,
  deterministicUuidV7,
  newUuidV7,
  protocolUuid,
} from '../src/protocol-ids.js'
import { buildResponsesRequest } from '../src/responses-transport.js'
import { uuidFrom } from '../src/token-budget-runtime.js'

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

test('protocol ids normalize DSH session identifiers to stable UUIDv7 shapes', () => {
  const rootUuid = randomUUID()
  const rawRoot = `codex-${rootUuid}`
  assert.match(rootUuid, UUID_V4)
  const mappedRoot = protocolUuid(rawRoot)
  assert.match(mappedRoot, UUID_V7)
  assert.equal(protocolUuid(rawRoot), mappedRoot)
  assert.notEqual(protocolUuid(`codex-${randomUUID()}`), mappedRoot)
  // A child thread keeps its own deterministic id, distinct from the root.
  const rawChild = randomUUID()
  const mappedChild = protocolUuid(rawChild)
  assert.match(mappedChild, UUID_V7)
  assert.notEqual(mappedChild, mappedRoot)
  assert.equal(protocolUuid(rawChild), mappedChild)
  // Already-official UUIDv7 values pass through; `codex-` prefix is stripped.
  assert.equal(protocolUuid(mappedRoot), mappedRoot)
  assert.equal(protocolUuid(`codex-${mappedRoot}`), mappedRoot)
  // Non-UUID strings stay untouched for legacy/test fixtures.
  assert.equal(protocolUuid('session-123'), 'session-123')
  assert.equal(protocolUuid(undefined), undefined)

  assert.equal(uuidFrom('session-a:0'), deterministicUuidV7('session-a:0'))
  assert.match(uuidFrom('session-a:0'), UUID_V7)
  assert.match(newUuidV7(), UUID_V7)
  assert.match(deterministicUuidV4('installation-id:test'), UUID_V4)
  assert.equal(deterministicUuidV4('installation-id:test'), deterministicUuidV4('installation-id:test'))
})

test('main requests emit consistent UUIDv7 protocol identifiers', () => {
  const rawSessionId = `codex-${randomUUID()}`
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    sessionId: rawSessionId,
    reasoningEffort: 'medium',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    tools: [],
  }, {})
  const metadata = body.client_metadata
  const payload = JSON.parse(metadata['x-codex-turn-metadata'])
  const expectedSession = protocolUuid(rawSessionId)
  for (const value of [
    body.prompt_cache_key,
    metadata.session_id,
    metadata.thread_id,
    metadata['x-codex-window-id'].split(':')[0],
    metadata.turn_id,
    metadata.root_turn_id,
    payload.session_id,
    payload.thread_id,
    payload.turn_id,
    payload.root_turn_id,
    payload.context_window_id,
  ]) {
    assert.match(value, UUID_V7)
  }
  assert.equal(metadata.session_id, expectedSession)
  assert.equal(body.prompt_cache_key, expectedSession)
  assert.equal(metadata.thread_id, expectedSession)
  assert.equal(metadata['x-codex-window-id'], `${expectedSession}:0`)
  assert.equal(payload.window_id, `${expectedSession}:0`)
  assert.equal(payload.session_id, expectedSession)
  assert.equal(payload.thread_id, expectedSession)
  // DSH's internal session key is never rewritten.
  assert.equal(rawSessionId, `codex-${rawSessionId.slice('codex-'.length)}`)

  const headers = buildCodexResponseHeaders({ body, options: { sessionId: rawSessionId }, url: 'https://api.openai.com/v1/responses' })
  assert.equal(headers['session-id'], expectedSession)
  assert.equal(headers['thread-id'], expectedSession)
  assert.equal(headers['x-client-request-id'], expectedSession)
  assert.equal(headers['x-codex-window-id'], metadata['x-codex-window-id'])
  assert.equal(headers['x-codex-turn-metadata'], metadata['x-codex-turn-metadata'])
})

test('subagent requests share the mapped parent session id and use a distinct UUIDv7 child thread', () => {
  const rawParent = `codex-${randomUUID()}`
  const rawChild = randomUUID()
  const state = {
    sessions: new Map([[rawParent, {
      windowNumber: 0,
      turnId: newUuidV7(),
      rootTurnId: newUuidV7(),
      contextWindowId: uuidFrom(`${rawParent}:0`),
      historyInitialization: 'new',
    }]]),
  }
  const body = buildResponsesRequest({
    model: 'gpt-6.3-astra',
    sessionId: rawChild,
    reasoningEffort: 'medium',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'child task' }] }],
    tools: [],
  }, {
    __state: state,
    __sessionHeader: { id: rawChild, parentSession: rawParent, origin: 'subagent', delegationDepth: 1 },
  })
  const metadata = body.client_metadata
  const payload = JSON.parse(metadata['x-codex-turn-metadata'])
  const mappedParent = protocolUuid(rawParent)
  const mappedChild = protocolUuid(rawChild)
  assert.match(mappedParent, UUID_V7)
  assert.match(mappedChild, UUID_V7)
  assert.notEqual(mappedParent, mappedChild)
  assert.equal(body.prompt_cache_key, mappedParent)
  assert.equal(metadata.session_id, mappedParent)
  assert.equal(metadata.thread_id, mappedChild)
  assert.equal(metadata['x-codex-parent-thread-id'], mappedParent)
  assert.equal(metadata['x-codex-window-id'], `${mappedChild}:0`)
  assert.equal(payload.session_id, mappedParent)
  assert.equal(payload.thread_id, mappedChild)
  assert.equal(payload.parent_thread_id, mappedParent)
  assert.equal(payload.window_id, `${mappedChild}:0`)
  assert.equal(payload.thread_source, 'subagent')
  for (const value of [payload.turn_id, payload.root_turn_id, payload.parent_turn_id, payload.context_window_id]) {
    assert.match(value, UUID_V7)
  }
  const headers = buildCodexResponseHeaders({ body, options: { sessionId: rawChild }, url: 'https://api.openai.com/v1/responses' })
  assert.equal(headers['session-id'], mappedParent)
  assert.equal(headers['thread-id'], mappedChild)
  assert.equal(headers['x-client-request-id'], mappedChild)
  assert.equal(headers['x-codex-parent-thread-id'], mappedParent)
})

test('review requests keep a distinct UUIDv7 thread while parent ids stay mapped', () => {
  const rawSession = `codex-${randomUUID()}`
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    sessionId: rawSession,
    reasoningEffort: 'medium',
    messages: [
      { role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'change' }] },
      { role: 'user', source: { kind: 'codex-review' }, id: 'r1', content: [{ type: 'text', text: 'review' }] },
    ],
    tools: [],
  }, {})
  const metadata = body.client_metadata
  const payload = JSON.parse(metadata['x-codex-turn-metadata'])
  const mappedParent = protocolUuid(rawSession)
  assert.match(metadata.session_id, UUID_V7)
  assert.match(metadata.thread_id, UUID_V7)
  assert.equal(metadata.session_id, mappedParent)
  assert.equal(metadata['x-codex-parent-thread-id'], mappedParent)
  assert.equal(payload.parent_thread_id, mappedParent)
  assert.equal(payload.subagent_kind, 'review')
  assert.notEqual(metadata.thread_id, metadata.session_id)
  assert.equal(metadata['x-codex-window-id'], `${metadata.thread_id}:0`)
  assert.match(payload.turn_id, UUID_V7)
  assert.match(payload.parent_turn_id, UUID_V7)
  assert.match(payload.context_window_id, UUID_V7)
})

test('auxiliary requests emit mapped UUIDv7 session headers and prompt cache keys', () => {
  const rawSession = `codex-${randomUUID()}`
  const expected = protocolUuid(rawSession)
  assert.match(expected, UUID_V7)
  for (const purpose of ['session-title', 'auto-review', 'timeline-report']) {
    const body = buildResponsesRequest({
      model: 'gpt-5.5',
      purpose,
      sessionId: rawSession,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }, {})
    assert.equal(body.prompt_cache_key, expected)
    const headers = buildCodexResponseHeaders({ body, options: { sessionId: rawSession }, url: 'https://api.openai.com/v1/responses' })
    assert.equal(headers['session-id'], expected)
    assert.equal(headers['thread-id'], expected)
    assert.equal(headers['x-client-request-id'], expected)
    // Non-UUID fixture ids still pass through unchanged.
    const fixtureBody = buildResponsesRequest({
      model: 'gpt-5.5',
      purpose,
      sessionId: 'sess-aux',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }, {})
    assert.equal(fixtureBody.prompt_cache_key, 'sess-aux')
    const fixtureHeaders = buildCodexResponseHeaders({ body: fixtureBody, options: { sessionId: 'sess-aux' }, url: 'https://api.openai.com/v1/responses' })
    assert.equal(fixtureHeaders['session-id'], 'sess-aux')
  }
})
