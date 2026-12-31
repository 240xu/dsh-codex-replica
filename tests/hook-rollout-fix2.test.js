import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  clearCompactionResponseIds,
  clearHookTurnOverrides,
  ensureShadowTranscript,
  forgetShadowTranscript,
  rememberCompactionResponseId,
} from '../src/hook-rollout.js'
import { hookTurnIdForSession } from '../src/hook-turn.js'
import {
  clearSubagentPathsForRoot,
  forgetSubagentPath,
  rememberSubagentPath,
} from '../src/subagent-paths.js'

const ROOT_RAW = 'codex-11111111-2222-7333-8444-555555555555'
const ROOT_BARE = '11111111-2222-7333-8444-555555555555'
const CHILD_ID = 'aaaaaaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee'
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

async function readEntries(path) {
  return (await readFile(path, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

function eventBuilder(startMs = 1798365000000) {
  let seq = 0
  let time = startMs
  return {
    append(type, data = {}, extra = {}) {
      return { seq: seq++, time: (time += 1000), type, data, surfaceOp: 'append', ...extra }
    },
    at(ms, type, data = {}, extra = {}) {
      return { seq: seq++, time: ms, type, data, surfaceOp: 'append', ...extra }
    },
  }
}

function makeSession(id, cwd, events, header = {}) {
  return {
    id,
    header: { id, cwd, model: 'gpt-5.5', ...header },
    requestContext: () => ({ model: 'gpt-5.5', provider: 'mock' }),
    requestHeader: () => ({ config: { provider: 'mock', model: 'gpt-5.5', reasoningEffort: 'medium' }, tools: [] }),
    snapshotEvents: () => events,
  }
}

function optionsFor(dir, outputs, extra = {}) {
  return {
    hookOutputDir: outputs,
    cwd: dir,
    model: 'gpt-5.5',
    environmentTimezone: 'UTC',
    policy: { mode: 'workspace-write', workspaceRoot: dir, approval: 'ask' },
    env: {},
    ...extra,
  }
}

test('synthetic initial and summary message ids use deterministic UUIDv7 and initial env omits stale subagents', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-fix2-ids-'))
  const outputs = join(dir, 'outputs')
  try {
    await writeFile(join(dir, 'AGENTS.md'), '# Project\n', 'utf8')
    rememberSubagentPath(ROOT_RAW, { taskPath: '/root', rootId: ROOT_RAW, name: 'root' })
    rememberSubagentPath(CHILD_ID, {
      taskPath: '/root/worker', parentPath: '/root', rootId: ROOT_RAW,
      name: 'agent-1', nickname: 'Atlas', reference: CHILD_ID,
    })
    const b = eventBuilder()
    const events = [
      b.append('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
      b.append('turn/start', { turn: 1 }),
      b.append('user/message', { id: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }),
      b.append('assistant/message', { turn: 1, step: 1, message: { id: 'a1', content: [{ type: 'text', text: 'answer' }] }, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }),
      b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
      b.append('turn/start', { turn: 2 }),
      b.append('compaction/start', { compactionId: 'c1', turn: 2 }),
      b.append('compaction/summary', {
        compactionId: 'c1',
        summary: [{ type: 'text', text: 'SUMMARY-X' }],
        llmStreamCall: true,
        usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
      }),
      b.append('user/message', { id: 'cp-1', role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: '<compacted-summary>SUMMARY-X</compacted-summary>' }] }),
      b.append('compaction/end', { compactionId: 'c1', turn: 2 }),
    ]
    const session = makeSession(ROOT_RAW, dir, events)
    const path = ensureShadowTranscript(session, optionsFor(dir, outputs))
    const entries = await readEntries(path)
    const initialMessages = entries.filter((entry) => entry.type === 'response_item' && entry.payload?.type === 'message')
    const dev = initialMessages.find((entry) => entry.payload.role === 'developer')
    const agentsEnv = initialMessages.find((entry) => entry.payload.role === 'user' && entry.payload.content?.length === 2)
    const realUser = initialMessages.find((entry) => entry.payload.content?.[0]?.text === 'hello')
    assert.match(dev.payload.id, /^msg_(?:[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/)
    assert.match(agentsEnv.payload.id, /^msg_(?:[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/)
    assert.equal(realUser.payload.id, 'msg_bbbbbbbb-cccc-4ddd-8eee-ffffffffffff')
    assert.notEqual(dev.payload.id.length, 44, 'legacy msg_<40hex> id must not be used')
    const envText = agentsEnv.payload.content[1].text
    assert.doesNotMatch(envText, /<subagents>/)
    for (const stateEntry of entries.filter((entry) => entry.type === 'world_state')) {
      assert.equal(stateEntry.payload?.state?.environments?.subagents, undefined)
    }

    const compacted = entries.find((entry) => entry.type === 'compacted').payload
    const summaryItem = compacted.replacement_history.at(-1)
    assert.match(summaryItem.id.slice(4), UUID_V7)
    const summaryEvent = entries.find((entry) => entry.type === 'response_item' && entry.payload?.role === 'assistant' && entry.payload.content?.[0]?.text === 'SUMMARY-X')
    assert.match(summaryEvent.payload.id.slice(4), UUID_V7)

    const usage = entries.filter((entry) => entry.type === 'token_usage_record')
    assert.ok(usage.length >= 1)
    for (const entry of usage) {
      assert.equal(entry.payload.thread_id, ROOT_BARE)
      assert.equal(entry.payload.session_id, ROOT_BARE)
    }
    assert.equal(compacted.retained_context.message_retention.thread_id, ROOT_BARE)
    assert.equal(compacted.latest_token_usage_record.thread_id, ROOT_BARE)
    assert.equal(compacted.latest_token_usage_record.session_id, ROOT_BARE)
    assert.equal(compacted.resume_metadata.dynamic_tools.thread_id, ROOT_BARE)
  } finally {
    forgetShadowTranscript(ROOT_RAW, { hookOutputDir: outputs })
    clearHookTurnOverrides(ROOT_RAW)
    clearSubagentPathsForRoot(ROOT_RAW)
    forgetSubagentPath(CHILD_ID)
    await rm(dir, { recursive: true, force: true })
  }
})

test('parent emits a standalone subagents world_state patch after spawn and full CollabAgentToolCall items', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-fix2-collab-'))
  const outputs = join(dir, 'outputs')
  try {
    rememberSubagentPath(ROOT_RAW, { taskPath: '/root', rootId: ROOT_RAW, name: 'root' })
    rememberSubagentPath(CHILD_ID, {
      taskPath: '/root/worker', parentPath: '/root', rootId: ROOT_RAW,
      name: 'agent-1', nickname: 'Atlas', reference: CHILD_ID,
    })
    const b = eventBuilder()
    const events = [
      b.append('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
      b.append('turn/start', { turn: 1 }),
      b.append('user/message', { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'spawn and wait' }] }),
      b.append('assistant/message', {
        turn: 1, step: 1,
        message: { id: 'a1', content: [{ type: 'tool-call', id: 'call_spawn_1', name: 'spawn_agent', arguments: JSON.stringify({ message: 'Reply CHILD-OK' }) }] },
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      }),
      b.append('tool/call', { turn: 1, step: 1, callId: 'call_spawn_1', name: 'spawn_agent', arguments: JSON.stringify({ message: 'Reply CHILD-OK' }) }),
      b.append('subagent/catalog', { childId: CHILD_ID, name: 'agent-1', label: 'Reply CHILD-OK' }),
      b.append('tool/result', {
        turn: 1, step: 1,
        message: { id: 't1', role: 'tool', toolCallId: 'call_spawn_1', content: [{ type: 'text', text: JSON.stringify({ agent_id: CHILD_ID, nickname: 'Atlas' }) }] },
      }),
      b.append('step/end', { turn: 1, step: 1 }),
      b.append('step/start', { turn: 1, step: 2 }),
      b.append('assistant/message', {
        turn: 1, step: 2,
        message: { id: 'a2', content: [{ type: 'tool-call', id: 'call_wait_1', name: 'wait_agent', arguments: JSON.stringify({ targets: [CHILD_ID], timeout_ms: 30000 }) }] },
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      }),
      b.append('tool/call', { turn: 1, step: 2, callId: 'call_wait_1', name: 'wait_agent', arguments: JSON.stringify({ targets: [CHILD_ID], timeout_ms: 30000 }) }),
      b.append('tool/result', {
        turn: 1, step: 2,
        message: { id: 't2', role: 'tool', toolCallId: 'call_wait_1', content: [{ type: 'text', text: JSON.stringify({ status: { [CHILD_ID]: { completed: 'CHILD-OK' } }, timed_out: false }) }] },
      }),
      b.append('step/end', { turn: 1, step: 2 }),
      b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]
    const session = makeSession(ROOT_RAW, dir, events)
    const path = ensureShadowTranscript(session, optionsFor(dir, outputs))
    const entries = await readEntries(path)
    const collabItems = entries.filter((entry) =>
      entry.type === 'event_msg' && entry.payload?.type === 'item_completed' && entry.payload?.item?.type === 'CollabAgentToolCall')
    assert.equal(collabItems.length, 2)
    const spawn = collabItems[0].payload.item
    assert.deepEqual(Object.keys(spawn), [
      'type', 'id', 'tool', 'status', 'sender_thread_id', 'receiver_thread_ids',
      'receiver_agents', 'prompt', 'model', 'reasoning_effort', 'agents_states',
    ])
    assert.equal(spawn.tool, 'spawn_agent')
    assert.equal(spawn.status, 'completed')
    assert.equal(spawn.sender_thread_id, ROOT_BARE)
    assert.deepEqual(spawn.receiver_thread_ids, [CHILD_ID])
    assert.deepEqual(spawn.receiver_agents, [{ thread_id: CHILD_ID, agent_nickname: 'Atlas' }])
    assert.equal(spawn.prompt, 'Reply CHILD-OK')
    assert.equal(spawn.model, 'gpt-5.5')
    assert.equal(spawn.reasoning_effort, 'medium')
    assert.deepEqual(spawn.agents_states, { [CHILD_ID]: 'pending_init' })
    const wait = collabItems[1].payload.item
    assert.deepEqual(Object.keys(wait), [
      'type', 'id', 'tool', 'status', 'sender_thread_id', 'receiver_thread_ids',
      'receiver_agents', 'agents_states',
    ])
    assert.equal(wait.tool, 'wait')
    assert.equal(wait.sender_thread_id, ROOT_BARE)
    assert.deepEqual(wait.receiver_thread_ids, [CHILD_ID])
    assert.deepEqual(wait.receiver_agents, [{ thread_id: CHILD_ID, agent_nickname: 'Atlas' }])
    assert.deepEqual(wait.agents_states, { [CHILD_ID]: { completed: 'CHILD-OK' } })
    assert.equal('prompt' in wait, false)
    assert.equal('model' in wait, false)

    const patches = entries.filter((entry) =>
      entry.type === 'world_state' && entry.payload?.full === false && entry.payload?.state?.environments?.subagents !== undefined)
    assert.equal(patches.length, 1)
    assert.equal(patches[0].payload.state.environments.subagents, `- ${CHILD_ID}: Atlas`)
    const patchIndex = entries.indexOf(patches[0])
    const waitCallIndex = entries.findIndex((entry) => entry.type === 'response_item' && entry.payload?.type === 'function_call' && entry.payload.call_id === 'call_wait_1')
    assert.ok(patchIndex < waitCallIndex, 'subagents patch must precede the wait function_call')
    const initialEnv = entries.find((entry) => entry.type === 'response_item' && entry.payload?.role === 'user' && entry.payload.content?.some((part) => part?.text?.startsWith('<environment_context>')))
    assert.doesNotMatch(initialEnv.payload.content.map((part) => part.text).join('\n'), /<subagents>/)
  } finally {
    forgetShadowTranscript(ROOT_RAW, { hookOutputDir: outputs })
    clearHookTurnOverrides(ROOT_RAW)
    clearSubagentPathsForRoot(ROOT_RAW)
    forgetSubagentPath(CHILD_ID)
    await rm(dir, { recursive: true, force: true })
  }
})

test('token_usage_record advances response_id after compaction and child records use root session id', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-fix2-usage-'))
  const outputs = join(dir, 'outputs')
  try {
    const b = eventBuilder()
    const events = [
      b.append('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
      b.append('turn/start', { turn: 1 }),
      b.append('user/message', { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'one' }] }),
    ]
    const session = makeSession(ROOT_RAW, dir, events)
    ensureShadowTranscript(session, optionsFor(dir, outputs, { responseId: 'resp_mock_1' }))
    events.push(b.append('assistant/message', { turn: 1, step: 1, message: { id: 'a1', content: [{ type: 'text', text: 'one done' }] }, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }))
    events.push(b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }))
    events.push(b.append('turn/start', { turn: 2 }))
    events.push(b.append('user/message', { id: 'u-2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'two' }] }))
    ensureShadowTranscript(session, optionsFor(dir, outputs, { responseId: 'resp_mock_3' }))
    rememberCompactionResponseId(ROOT_RAW, 'resp_mock_3', { hookOutputDir: outputs }, 'msg_summary_1')
    events.push(b.append('compaction/start', { compactionId: 'c1', turn: 2 }))
    events.push(b.append('compaction/summary', {
      compactionId: 'c1',
      summary: [{ type: 'text', text: 'SUMMARY' }],
      llmStreamCall: true,
      usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 },
    }))
    events.push(b.append('user/message', { id: 'cp1', role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: '<compacted-summary>SUMMARY</compacted-summary>' }] }))
    events.push(b.append('compaction/end', { compactionId: 'c1', turn: 2 }))
    ensureShadowTranscript(session, optionsFor(dir, outputs, { responseId: 'resp_mock_4' }))
    events.push(b.append('assistant/message', { turn: 2, step: 1, message: { id: 'a2', content: [{ type: 'text', text: 'two done' }] }, usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 } }))
    events.push(b.append('turn/end', { turn: 2, reason: { kind: 'completed' } }))
    const path = ensureShadowTranscript(session, optionsFor(dir, outputs))
    const entries = await readEntries(path)
    assert.deepEqual(entries.filter((entry) => entry.type === 'token_usage_record').map((entry) => entry.payload.response_id), [
      'resp_mock_1', 'resp_mock_3', 'resp_mock_4',
    ])
    const compacted = entries.find((entry) => entry.type === 'compacted').payload
    assert.equal(compacted.latest_token_usage_record.response_id, 'resp_mock_3')
    const summaryMessage = entries.find((entry) =>
      entry.type === 'response_item'
      && entry.payload?.type === 'message'
      && entry.payload?.role === 'assistant'
      && entry.payload?.content?.some?.((part) => part?.text === 'SUMMARY'))
    assert.equal(summaryMessage?.payload?.id, 'msg_summary_1')
    const replacementSummary = compacted.replacement_history?.find((item) =>
      item?.content?.some?.((part) => typeof part?.text === 'string' && part.text.includes('SUMMARY')))
    assert.match(replacementSummary?.id ?? '', /^msg_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.equal(compacted.latest_token_usage_record.thread_id, ROOT_BARE)
    assert.equal(compacted.latest_token_usage_record.session_id, ROOT_BARE)
    for (const entry of entries.filter((item) => item.type === 'token_usage_record')) {
      assert.equal(entry.payload.thread_id, ROOT_BARE)
      assert.equal(entry.payload.session_id, ROOT_BARE)
    }
  } finally {
    forgetShadowTranscript(ROOT_RAW, { hookOutputDir: outputs })
    clearHookTurnOverrides(ROOT_RAW)
    clearCompactionResponseIds(ROOT_RAW)
    await rm(dir, { recursive: true, force: true })
  }
})

test('task_complete carries timing fields and PreToolUse snapshots include token_usage_record', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-fix2-complete-'))
  const outputs = join(dir, 'outputs')
  try {
    const t0 = 1798365000000
    const events = [
      { seq: 0, time: t0, type: 'turn/start', data: { turn: 1 }, surfaceOp: 'append' },
      { seq: 1, time: t0 + 50, type: 'user/message', data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }, surfaceOp: 'append' },
      { seq: 2, time: t0 + 120, type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'a1', content: [{ type: 'tool-call', id: 'call_1', name: 'exec_command', arguments: '{"cmd":"echo hi"}' }] }, usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 }, stream: [{ type: 'chunk', time: t0 + 100, chunk: {} }] }, surfaceOp: 'append' },
    ]
    const session = makeSession(ROOT_RAW, dir, events)
    const prePath = ensureShadowTranscript(session, optionsFor(dir, outputs, { preTool: true }))
    const preEntries = await readEntries(prePath)
    assert.equal(preEntries.filter((entry) => entry.type === 'token_usage_record').length, 1)
    assert.equal(preEntries.some((entry) => entry.type === 'response_item' && entry.payload?.type === 'function_call_output'), false)
    events.push({ seq: 3, time: t0 + 200, type: 'tool/result', data: { turn: 1, step: 1, message: { id: 't1', role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'hi' }] } }, surfaceOp: 'append' })
    events.push({ seq: 4, time: t0 + 250, type: 'assistant/message', data: { turn: 1, step: 2, message: { id: 'a2', content: [{ type: 'text', text: 'done' }] }, usage: { inputTokens: 11, outputTokens: 2, totalTokens: 13 }, stream: [{ type: 'chunk', time: t0 + 240, chunk: {} }] }, surfaceOp: 'append' })
    events.push({ seq: 5, time: t0 + 500, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, surfaceOp: 'append' })
    const path = ensureShadowTranscript(session, optionsFor(dir, outputs))
    const entries = await readEntries(path)
    const complete = entries.find((entry) => entry.type === 'event_msg' && entry.payload?.type === 'task_complete').payload
    assert.deepEqual(complete, {
      type: 'task_complete',
      root_turn_id: hookTurnIdForSession(ROOT_RAW, 1),
      turn_id: hookTurnIdForSession(ROOT_RAW, 1),
      last_agent_message: 'done',
      started_at: Math.floor(t0 / 1000),
      completed_at: Math.floor((t0 + 500) / 1000),
      duration_ms: 500,
      time_to_first_token_ms: 100,
    })
  } finally {
    forgetShadowTranscript(ROOT_RAW, { hookOutputDir: outputs })
    clearHookTurnOverrides(ROOT_RAW)
    await rm(dir, { recursive: true, force: true })
  }
})

test('child agent-message prompt is retained with order 0 and assistant order 1', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-fix2-child-'))
  const outputs = join(dir, 'outputs')
  try {
    rememberSubagentPath(ROOT_RAW, { taskPath: '/root', rootId: ROOT_RAW, name: 'root' })
    rememberSubagentPath(CHILD_ID, {
      taskPath: '/root/worker', parentPath: '/root', rootId: ROOT_RAW,
      name: 'agent-1', nickname: 'Atlas', reference: CHILD_ID,
    })
    const b = eventBuilder()
    const parentSession = makeSession(ROOT_RAW, dir, [
      b.append('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
      b.append('turn/start', { turn: 1 }),
      b.append('user/message', { id: 'pu1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'root' }] }),
    ])
    ensureShadowTranscript(parentSession, optionsFor(dir, outputs))
    const parentTurn1 = hookTurnIdForSession(ROOT_RAW, 1)
    const childEvents = [
      b.append('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
      b.append('turn/start', { turn: 1 }),
      b.append('user/message', {
        id: 'c-u1',
        role: 'user',
        source: { kind: 'agent-message', form: 'relay', senderSessionId: ROOT_RAW },
        content: [{ type: 'text', text: 'Reply with exactly CHILD-OK.' }],
      }),
      b.append('assistant/message', {
        turn: 1, step: 1,
        message: { id: 'c-a1', content: [{ type: 'text', text: 'CHILD-OK' }], source: { kind: 'model', replayState: { response: { messageItems: [{ id: 'msg_ok', text: 'CHILD-OK' }] } } } },
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      }),
    ]
    const childSession = makeSession(CHILD_ID, dir, childEvents, { parentSession: ROOT_RAW, origin: 'subagent', delegationDepth: 1 })
    const path = ensureShadowTranscript(childSession, optionsFor(dir, outputs, { isSubagent: true, agentId: CHILD_ID }))
    const entries = await readEntries(path)
    const user = entries.find((entry) => entry.type === 'response_item' && entry.payload?.role === 'user' && entry.payload.content?.[0]?.text === 'Reply with exactly CHILD-OK.')
    assert.equal(user.metadata.user_input_order, 0)
    assert.equal(user.metadata.retained_source.id.role, 'user')
    assert.equal(user.metadata.retained_source.complete, true)
    assert.equal(user.metadata.retained_source.id.turn_id, hookTurnIdForSession(CHILD_ID, 1))
    const assistant = entries.find((entry) => entry.type === 'response_item' && entry.payload?.role === 'assistant')
    assert.equal(assistant.metadata.user_input_order, 1)
    const usage = entries.find((entry) => entry.type === 'token_usage_record').payload
    assert.equal(usage.thread_id, CHILD_ID)
    assert.equal(usage.session_id, ROOT_BARE)
    assert.equal(usage.root_turn_id, parentTurn1)
    assert.equal(usage.turn_id, hookTurnIdForSession(CHILD_ID, 1))
  } finally {
    forgetShadowTranscript(CHILD_ID, { hookOutputDir: outputs })
    forgetShadowTranscript(ROOT_RAW, { hookOutputDir: outputs })
    clearHookTurnOverrides(CHILD_ID)
    clearHookTurnOverrides(ROOT_RAW)
    clearSubagentPathsForRoot(ROOT_RAW)
    forgetSubagentPath(CHILD_ID)
    await rm(dir, { recursive: true, force: true })
  }
})

test('subagent completion notice is normalized to official subagent_notification without UserMessage completion', async () => {
  const b = eventBuilder()
  const dir = await mkdtemp(join(tmpdir(), 'codex-fix2-notice-'))
  const outputs = join(dir, 'outputs')
  try {
    const events = [
      b.append('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
      b.append('turn/start', { turn: 1 }),
      b.append('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }),
      b.append('user/message', {
        id: '5dbfc344-3b41-491e-8708-dbf4f8732389',
        role: 'user',
        source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent agent-1 finished and will do no further work unless you send it more.', stopReason: 'completed', senderSessionId: CHILD_ID },
        content: [
          { type: 'text', text: 'Background subagent agent-1 finished and will do no further work unless you send it more.' },
          { type: 'text', text: 'Its closing message:' },
          { type: 'text', text: 'CHILD-OK' },
        ],
      }),
    ]
    const session = makeSession(ROOT_RAW, dir, events)
    const path = ensureShadowTranscript(session, optionsFor(dir, outputs))
    const entries = await readEntries(path)
    const notice = entries.find((entry) => entry.type === 'response_item' && entry.payload?.role === 'user' && entry.payload.content?.[0]?.text?.startsWith('<subagent_notification>'))
    assert.ok(notice)
    assert.equal(notice.payload.content.length, 1)
    assert.equal(notice.payload.content[0].text, `<subagent_notification>\n${JSON.stringify({ agent_path: CHILD_ID, status: { completed: 'CHILD-OK' } })}\n</subagent_notification>`)
    assert.deepEqual(notice.payload.internal_chat_message_metadata_passthrough.content_item_kinds, ['multi_agent.subagent_notification'])
    assert.deepEqual(notice.payload.internal_chat_message_metadata_passthrough.content_item_metadata, [{ provenance: { type: 'tool', namespace: 'multi_agent_v1' } }])
    assert.equal(notice.metadata.retained_source, undefined)
    assert.equal(notice.metadata.user_input_order, undefined)
    const userCompletions = entries.filter((entry) =>
      entry.type === 'event_msg' && entry.payload?.type === 'item_completed' && entry.payload?.item?.type === 'UserMessage')
    assert.equal(userCompletions.some((entry) => entry.payload.item.id.includes('5dbfc344')), false)
  } finally {
    forgetShadowTranscript(ROOT_RAW, { hookOutputDir: outputs })
    clearHookTurnOverrides(ROOT_RAW)
    await rm(dir, { recursive: true, force: true })
  }
})
