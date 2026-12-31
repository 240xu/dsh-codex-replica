import './helpers/isolated-env.js'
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
import { contextWindowIdsFor } from '../src/token-budget-runtime.js'
import { hookTurnIdForSession } from '../src/hook-turn.js'
import { protocolUuid } from '../src/protocol-ids.js'
import { clearSubagentPathsForRoot, forgetSubagentPath, rememberSubagentPath } from '../src/subagent-paths.js'

const ROOT_RAW = 'codex-11111111-2222-7333-8444-555555555555'
const ROOT_BARE = '11111111-2222-7333-8444-555555555555'
const CHILD_ID = 'aaaaaaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee'

async function readEntries(path) {
  return (await readFile(path, 'utf8'))
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

function eventBuilder(startMs = Date.UTC(2026, 11, 26, 18, 0, 0)) {
  let seq = 0
  let time = startMs
  return {
    append(type, data = {}, extra = {}) {
      return { seq: seq++, time: (time += 1000), type, data, ...extra }
    },
    surface(type, data = {}, extra = {}) {
      return { seq: seq++, time: (time += 1000), type, data, surfaceOp: 'append', ...extra }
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

function shadowOptions(dir, outputs, extra = {}) {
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

async function withShadow(id, events, fn, { extraOptions = {}, header = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hook-fields-'))
  const outputs = join(dir, 'outputs')
  try {
    const session = makeSession(id, dir, events, header)
    const path = ensureShadowTranscript(session, shadowOptions(dir, outputs, extraOptions))
    const entries = await readEntries(path)
    await fn({ dir, outputs, path, entries, session })
  } finally {
    forgetShadowTranscript(id, { hookOutputDir: outputs })
    clearHookTurnOverrides(id)
    clearCompactionResponseIds(id)
    await rm(dir, { recursive: true, force: true })
  }
}

function expectedPermissionEntries(cwd) {
  return [
    { path: { type: 'special', value: { kind: 'root' } }, access: 'read' },
    { path: { type: 'path', path: cwd }, access: 'write' },
    { path: { type: 'special', value: { kind: 'slash_tmp' } }, access: 'write' },
    { path: { type: 'special', value: { kind: 'tmpdir' } }, access: 'write' },
    ...['.git', '.agents', '.codex', '.aws'].map((name) => ({
      path: { type: 'path', path: join(cwd, name) },
      access: 'read',
      missing_path_behavior: 'skip',
    })),
  ]
}

function firstResponseItem(entries, predicate) {
  return entries.find((entry) => entry.type === 'response_item' && predicate(entry.payload ?? {}))
}

test('session_meta aligns root fields, ids, history_mode, context_window and key order (B2)', async () => {
  const b = eventBuilder()
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
  ]
  await withShadow(ROOT_RAW, events, async ({ entries }) => {
    const meta = entries.find((entry) => entry.type === 'session_meta')
    assert.ok(meta)
    assert.deepEqual(Object.keys(meta.payload), [
      'account_scoped', 'session_id', 'id', 'timestamp', 'cwd', 'runtime_workspace_roots',
      'originator', 'cli_version', 'source', 'thread_source', 'model_provider',
      'base_instructions', 'history_mode', 'context_window',
    ])
    assert.equal(meta.payload.session_id, ROOT_BARE)
    assert.equal(meta.payload.id, ROOT_BARE)
    assert.equal(meta.payload.source, 'exec')
    assert.equal(meta.payload.thread_source, 'user')
    assert.equal(meta.payload.history_mode, 'paginated')
    assert.deepEqual(meta.payload.context_window, {
      window_id: contextWindowIdsFor(ROOT_RAW, 0).firstWindowId,
    })
    assert.equal('parent_thread_id' in meta.payload, false)
    assert.equal('agent_nickname' in meta.payload, false)
    assert.equal('multi_agent_version' in meta.payload, false)
  })
})

test('subagent session_meta mirrors official parent/child relationship with real nickname (B2)', async () => {
  const b = eventBuilder()
  const parentEvents = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.surface('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'root prompt' }] }),
    b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
    b.append('turn/start', { turn: 2 }),
    b.surface('user/message', { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'spawn child' }] }),
  ]
  const childEvents = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.surface('user/message', { id: 'cu1', role: 'user', source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'Reply with exactly CHILD-OK.' }] }),
  ]
  const dir = await mkdtemp(join(tmpdir(), 'codex-hook-fields-sub-'))
  const outputs = join(dir, 'outputs')
  try {
    rememberSubagentPath(CHILD_ID, {
      taskName: 'Hubble',
      taskPath: '/root/agent-1',
      parentPath: '/root',
      rootId: ROOT_RAW,
      name: 'agent-1',
      nickname: 'Turing',
      reference: CHILD_ID,
    })
    const parentSession = makeSession(ROOT_RAW, dir, parentEvents)
    ensureShadowTranscript(parentSession, shadowOptions(dir, outputs))
    const parentTurn2 = hookTurnIdForSession(ROOT_RAW, 2)
    const childSession = makeSession(CHILD_ID, dir, childEvents, {
      parentSession: ROOT_RAW,
      origin: 'subagent',
      delegationDepth: 1,
    })
    const path = ensureShadowTranscript(childSession, shadowOptions(dir, outputs, { isSubagent: true, agentId: CHILD_ID }))
    const entries = await readEntries(path)
    const meta = entries.find((entry) => entry.type === 'session_meta')
    assert.deepEqual(Object.keys(meta.payload), [
      'account_scoped', 'session_id', 'id', 'parent_thread_id', 'timestamp', 'cwd',
      'runtime_workspace_roots', 'originator', 'cli_version', 'source', 'thread_source',
      'agent_nickname', 'model_provider', 'base_instructions', 'history_mode',
      'multi_agent_version', 'context_window',
    ])
    assert.equal(meta.payload.session_id, ROOT_BARE)
    assert.equal(meta.payload.id, CHILD_ID)
    assert.equal(meta.payload.parent_thread_id, ROOT_BARE)
    assert.equal(meta.payload.thread_source, 'subagent')
    assert.equal(meta.payload.agent_nickname, 'Turing')
    assert.equal(meta.payload.multi_agent_version, 'v1')
    assert.equal(meta.payload.history_mode, 'paginated')
    assert.deepEqual(meta.payload.context_window, {
      window_id: contextWindowIdsFor(CHILD_ID, 0).firstWindowId,
    })
    assert.deepEqual(meta.payload.source, {
      subagent: {
        thread_spawn: {
          parent_thread_id: ROOT_BARE,
          depth: 1,
          agent_path: null,
          agent_nickname: 'Turing',
          agent_role: null,
        },
      },
    })
    const started = entries.find((entry) => entry.type === 'event_msg' && entry.payload?.type === 'task_started')
    assert.deepEqual(started.payload.turn_attribution, {
      turn_id: hookTurnIdForSession(CHILD_ID, 1),
      turn_trigger: 'exec',
      parent_turn_id: parentTurn2,
      initiating_agent_path: null,
      root_turn_id: parentTurn2,
    })
    const turnContext = entries.find((entry) => entry.type === 'turn_context')
    assert.equal(turnContext.payload.turn_id, hookTurnIdForSession(CHILD_ID, 1))
    assert.equal(turnContext.payload.root_turn_id, parentTurn2)
    assert.deepEqual(turnContext.payload.active_permission_profile, { id: ':workspace' })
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

test('subagent SubagentStart fallback derives parent from the parent agent and cached parent turn (B2)', async () => {
  const b = eventBuilder()
  const parentEvents = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.surface('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'root' }] }),
  ]
  const dir = await mkdtemp(join(tmpdir(), 'codex-hook-fields-substart-'))
  const outputs = join(dir, 'outputs')
  try {
    const parentSession = makeSession(ROOT_RAW, dir, parentEvents)
    ensureShadowTranscript(parentSession, shadowOptions(dir, outputs))
    const parentTurn1 = hookTurnIdForSession(ROOT_RAW, 1)
    // hooks.js resolves SubagentStart from a synthetic child session without
    // parentSession; only the parent agent object and child id are available.
    const childSession = makeSession(CHILD_ID, dir, [])
    const path = ensureShadowTranscript(childSession, shadowOptions(dir, outputs, {
      isSubagent: true,
      agentId: CHILD_ID,
      agent: { id: 'parent-agent', session: parentSession },
    }))
    const entries = await readEntries(path)
    const meta = entries.find((entry) => entry.type === 'session_meta')
    assert.equal(meta.payload.session_id, ROOT_BARE)
    assert.equal(meta.payload.id, CHILD_ID)
    assert.equal(meta.payload.parent_thread_id, ROOT_BARE)
    assert.equal(meta.payload.source.subagent.thread_spawn.parent_thread_id, ROOT_BARE)
    assert.equal('agent_nickname' in meta.payload, false)
    assert.equal(meta.payload.source.subagent.thread_spawn.agent_nickname, null)
    const started = entries.find((entry) => entry.payload?.type === 'task_started')
    assert.equal(started.payload.turn_attribution.root_turn_id, parentTurn1)
    assert.equal(started.payload.turn_attribution.parent_turn_id, parentTurn1)
  } finally {
    forgetShadowTranscript(CHILD_ID, { hookOutputDir: outputs })
    forgetShadowTranscript(ROOT_RAW, { hookOutputDir: outputs })
    clearHookTurnOverrides(CHILD_ID)
    clearHookTurnOverrides(ROOT_RAW)
    await rm(dir, { recursive: true, force: true })
  }
})

test('turn_context fills official fields and workspace-write permission profile (B1)', async () => {
  const b = eventBuilder()
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.surface('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }),
    b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
    b.append('turn/start', { turn: 2 }),
    b.surface('user/message', { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'again' }] }),
  ]
  await withShadow(ROOT_RAW, events, async ({ dir, entries }) => {
    const contexts = entries.filter((entry) => entry.type === 'turn_context')
    assert.ok(contexts.length >= 2)
    const first = contexts[0].payload
    assert.deepEqual(Object.keys(first), [
      'turn_id', 'root_turn_id', 'disabled_plugin_ids', 'cwd', 'approval_policy',
      'approvals_reviewer', 'permission_profile', 'model', 'comp_hash',
      'multi_agent_version', 'realtime_active', 'effort', 'summary',
      'sandbox_policy', 'file_system_sandbox_policy',
    ])
    assert.deepEqual(first.disabled_plugin_ids, [])
    assert.equal(first.approval_policy, 'on-request')
    assert.equal(first.approvals_reviewer, 'user')
    assert.equal(first.multi_agent_version, 'v1')
    assert.equal(first.realtime_active, false)
    assert.equal(first.summary, 'none')
    assert.equal(first.effort, 'medium')
    assert.deepEqual(first.permission_profile, {
      type: 'managed',
      file_system: { type: 'restricted', entries: expectedPermissionEntries(dir) },
      network: 'restricted',
    })
    assert.deepEqual(first.sandbox_policy, {
      type: 'workspace-write',
      network_access: false,
      exclude_tmpdir_env_var: false,
      exclude_slash_tmp: false,
    })
    assert.deepEqual(first.file_system_sandbox_policy, {
      kind: 'restricted',
      entries: expectedPermissionEntries(dir),
    })
    assert.equal('active_permission_profile' in first, false)

    const second = contexts.at(-1).payload
    assert.equal(second.root_turn_id, second.turn_id)
    assert.deepEqual(second.active_permission_profile, { id: ':workspace' })
    assert.deepEqual(Object.keys(second), [
      'turn_id', 'root_turn_id', 'disabled_plugin_ids', 'cwd', 'approval_policy',
      'approvals_reviewer', 'permission_profile', 'active_permission_profile',
      'model', 'comp_hash', 'multi_agent_version', 'realtime_active', 'effort',
      'summary', 'sandbox_policy', 'file_system_sandbox_policy',
    ])
  })
})

test('thread_settings_applied has complete fields and turn-start ordering (B3)', async () => {
  const b = eventBuilder()
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.surface('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'one' }] }),
    b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
    b.append('turn/start', { turn: 2 }),
    b.surface('user/message', { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'two' }] }),
    b.append('turn/end', { turn: 2, reason: { kind: 'completed' } }),
    b.append('turn/start', { turn: 3 }),
    b.surface('user/message', { id: 'u3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'three' }] }),
  ]
  await withShadow(ROOT_RAW, events, async ({ dir, entries }) => {
    const settings = entries
      .filter((entry) => entry.type === 'event_msg' && entry.payload?.type === 'thread_settings_applied')
    assert.equal(settings.length, 2)
    assert.deepEqual(Object.keys(settings[0].payload.thread_settings), [
      'model', 'model_provider_id', 'approval_policy', 'approvals_reviewer',
      'requested_approvals_reviewer', 'permission_profile', 'cwd',
      'runtime_workspace_roots', 'reasoning_effort', 'collaboration_mode',
      'disabled_plugin_ids', 'guardian_retention',
    ])
    assert.equal(settings[0].payload.thread_id, ROOT_BARE)
    assert.equal(settings[0].payload.thread_settings.model_provider_id, 'mock')
    assert.equal(settings[0].payload.thread_settings.approval_policy, 'on-request')
    assert.equal(settings[0].payload.thread_settings.approvals_reviewer, 'user')
    assert.equal(settings[0].payload.thread_settings.requested_approvals_reviewer, 'user')
    assert.deepEqual(settings[0].payload.thread_settings.runtime_workspace_roots, [dir])
    assert.deepEqual(settings[0].payload.thread_settings.collaboration_mode, {
      mode: 'default',
      settings: { model: 'gpt-5.5', reasoning_effort: 'medium', developer_instructions: null },
    })
    assert.deepEqual(settings[0].payload.thread_settings.disabled_plugin_ids, [])
    assert.deepEqual(settings[0].payload.thread_settings.guardian_retention, {
      assistant_record_bytes: 3600,
      user_record_bytes: 3600,
    })
    assert.equal('active_permission_profile' in settings[0].payload.thread_settings, false)
    assert.equal('reasoning_summary' in settings[0].payload.thread_settings, false)

    assert.deepEqual(Object.keys(settings[1].payload.thread_settings), [
      'model', 'model_provider_id', 'approval_policy', 'approvals_reviewer',
      'requested_approvals_reviewer', 'permission_profile',
      'active_permission_profile', 'cwd', 'runtime_workspace_roots',
      'reasoning_effort', 'collaboration_mode', 'disabled_plugin_ids',
      'guardian_retention',
    ])
    assert.deepEqual(settings[1].payload.thread_settings.active_permission_profile, { id: ':workspace' })

    const kinds = entries
      .filter((entry) => entry.type === 'event_msg')
      .map((entry) => entry.payload.type)
    const turn2Complete = kinds.indexOf('task_complete')
    assert.deepEqual(kinds.slice(turn2Complete, turn2Complete + 3), [
      'task_complete', 'thread_settings_applied', 'task_started',
    ])
    const turn3Started = entries.findIndex((entry) =>
      entry.type === 'event_msg' && entry.payload?.type === 'task_started'
      && entry.payload.turn_id === hookTurnIdForSession(ROOT_RAW, 3))
    assert.equal(kinds.slice(0, turn3Started + 1).filter((kind) => kind === 'thread_settings_applied').length, 2)
  })
})

test('subagent thread_settings includes active_permission_profile and reasoning_summary (B3)', async () => {
  const b = eventBuilder()
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
  ]
  rememberSubagentPath(CHILD_ID, { rootId: ROOT_RAW, nickname: 'Turing', parentPath: '/root', name: 'agent-1' })
  try {
    await withShadow(CHILD_ID, events, async ({ entries }) => {
      const settings = entries.find((entry) => entry.payload?.type === 'thread_settings_applied')
      assert.ok(settings)
      const ts = settings.payload.thread_settings
      assert.deepEqual(Object.keys(ts), [
        'model', 'model_provider_id', 'approval_policy', 'approvals_reviewer',
        'requested_approvals_reviewer', 'permission_profile',
        'active_permission_profile', 'cwd', 'runtime_workspace_roots',
        'reasoning_effort', 'reasoning_summary', 'collaboration_mode',
        'disabled_plugin_ids', 'guardian_retention',
      ])
      assert.equal(ts.reasoning_summary, 'none')
      assert.deepEqual(ts.active_permission_profile, { id: ':workspace' })
    }, { extraOptions: { isSubagent: true, agentId: CHILD_ID }, header: { parentSession: ROOT_RAW, origin: 'subagent', delegationDepth: 1 } })
  } finally {
    clearSubagentPathsForRoot(ROOT_RAW)
    forgetSubagentPath(CHILD_ID)
  }
})

test('task_started carries turn_attribution and model_context_window (B6)', async () => {
  const b = eventBuilder()
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
  ]
  await withShadow(ROOT_RAW, events, async ({ entries }) => {
    const started = entries.find((entry) => entry.payload?.type === 'task_started')
    assert.ok(started)
    const turn1 = hookTurnIdForSession(ROOT_RAW, 1)
    assert.deepEqual(Object.keys(started.payload), [
      'type', 'turn_attribution', 'turn_id', 'root_turn_id', 'started_at',
      'model_context_window', 'collaboration_mode_kind',
    ])
    assert.deepEqual(started.payload.turn_attribution, {
      turn_id: turn1,
      turn_trigger: 'exec',
      parent_turn_id: null,
      initiating_agent_path: null,
      root_turn_id: turn1,
    })
    assert.equal(started.payload.model_context_window, 258400)
    assert.equal(started.payload.root_turn_id, turn1)
    assert.equal(started.payload.collaboration_mode_kind, 'default')
  })
})

test('response items carry metadata, passthrough, and model item ids (B4, B5, B7)', async () => {
  const b = eventBuilder()
  const longReply = `FIRST-DONE ${'lorem ipsum '.repeat(400)}`
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.surface('user/message', {
      id: 'u-real',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'run two tools' }],
    }),
    b.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'assistant-event-1',
        content: [
          { type: 'tool-call', id: 'call_echo_1', name: 'exec_command', arguments: '{"cmd":"echo hello"}' },
          { type: 'tool-call', id: 'call_err_1', name: 'exec_command', arguments: '{"cmd":"false"}' },
        ],
        source: {
          kind: 'model',
          replayState: {
            response: {
              toolItems: [
                { id: 'fc_echo_1', call_id: 'call_echo_1', type: 'function_call', name: 'exec_command' },
                { id: 'fc_err_1', call_id: 'call_err_1', type: 'function_call', name: 'exec_command' },
              ],
            },
          },
        },
      },
      usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
    }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: { id: 't-echo', role: 'tool', toolCallId: 'call_echo_1', content: [{ type: 'text', text: 'Chunk ID: 1\nWall time: 0.0 seconds\nProcess exited with code 0\nOutput:\nhello\n' }] },
    }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: { id: 't-err', role: 'tool', toolCallId: 'call_err_1', content: [{ type: 'text', text: 'Chunk ID: 2\nWall time: 0.0 seconds\nProcess exited with code 3\nOutput:\nboom\n' }] },
    }),
    b.append('assistant/message', {
      turn: 1,
      step: 2,
      message: {
        id: 'assistant-event-2',
        content: [{ type: 'text', text: longReply }],
        source: { kind: 'model', replayState: { response: { messageItems: [{ id: 'msg_first', text: longReply }] } } },
      },
      usage: { inputTokens: 50000, outputTokens: 10, totalTokens: 50010 },
    }),
    b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  await withShadow(ROOT_RAW, events, async ({ entries }) => {
    const turn1 = hookTurnIdForSession(ROOT_RAW, 1)
    const responseEntries = entries.filter((entry) => entry.type === 'response_item')
    for (const entry of responseEntries) {
      assert.ok(entry.metadata, `response_item ${entry.payload?.type} missing metadata`)
      assert.equal(entry.metadata.client_authored, false)
      assert.equal(Number.isInteger(entry.metadata.history_sequence), true)
      assert.equal(Number.isInteger(entry.metadata.sampled_through_sequence), true)
    }
    assert.deepEqual(entries[0].type, 'session_meta')
    const dev = responseEntries[0]
    assert.equal(dev.metadata.history_sequence, 1)
    assert.equal(dev.metadata.sampled_through_sequence, 0)

    const user = responseEntries.find((entry) => entry.payload?.role === 'user' && entry.payload?.content?.[0]?.text === 'run two tools')
    assert.equal(user.metadata.history_sequence, 3)
    assert.equal(user.metadata.sampled_through_sequence, 0)
    assert.equal(user.metadata.retained_source.id.role, 'user')
    assert.equal(user.metadata.retained_source.id.turn_id, turn1)
    assert.equal(user.metadata.retained_source.complete, true)
    assert.match(user.metadata.retained_source.revision, /^retained_/)
    assert.equal(user.metadata.user_input_order, 0)
    assert.equal(user.payload.internal_chat_message_metadata_passthrough.turn_id, turn1)

    const calls = responseEntries.filter((entry) => entry.payload?.type === 'function_call')
    assert.equal(calls.length, 2)
    assert.deepEqual(calls.map((entry) => entry.payload.id), ['fc_echo_1', 'fc_err_1'])
    assert.deepEqual(calls.map((entry) => entry.payload.call_id), ['call_echo_1', 'call_err_1'])
    assert.deepEqual(calls.map((entry) => entry.metadata.history_sequence), [4, 5])
    assert.deepEqual(calls.map((entry) => entry.metadata.sampled_through_sequence), [3, 3])
    assert.deepEqual(calls.map((entry) => entry.metadata.user_input_order), [1, 2])
    for (const call of calls) {
      assert.deepEqual(call.payload.internal_chat_message_metadata_passthrough, { turn_id: turn1 })
    }

    const outputs = responseEntries.filter((entry) => entry.payload?.type === 'function_call_output')
    assert.equal(outputs.length, 2)
    assert.deepEqual(outputs.map((entry) => entry.payload.call_id), ['call_echo_1', 'call_err_1'])
    for (const output of outputs) {
      assert.match(output.payload.id, /^fco_[0-9a-f-]+$/)
      assert.deepEqual(Object.keys(output.payload.internal_chat_message_metadata_passthrough), ['turn_id', 'create_time'])
      assert.equal(output.payload.internal_chat_message_metadata_passthrough.turn_id, turn1)
      assert.equal(output.metadata.fallback_token_limit_override, 12000)
      assert.equal(output.metadata.sampled_through_sequence, 3)
    }
    assert.deepEqual(outputs.map((entry) => entry.metadata.history_sequence), [6, 7])

    const assistant = responseEntries.find((entry) => entry.payload?.role === 'assistant')
    assert.ok(assistant)
    assert.equal(assistant.payload.id, 'msg_first')
    const completedAgent = entries.find((entry) =>
      entry.type === 'event_msg' && entry.payload?.type === 'item_completed' && entry.payload?.item?.type === 'AgentMessage')
    assert.equal(completedAgent.payload.item.id, 'msg_first')
    assert.equal(assistant.metadata.history_sequence, 8)
    assert.equal(assistant.metadata.sampled_through_sequence, 7)
    assert.equal(assistant.metadata.retained_source.id.message_id, 'msg_first')
    assert.equal(assistant.metadata.retained_source.id.role, 'assistant')
    assert.equal(assistant.metadata.retained_source.complete, false)
    assert.equal(assistant.metadata.user_input_order, 3)
  })
})

test('missing model item ids fall back to prefixed deterministic ids (B7)', async () => {
  const b = eventBuilder()
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.surface('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }),
    b.append('assistant/message', {
      turn: 1,
      step: 1,
      message: { id: 'a1', content: [{ type: 'tool-call', id: 'call_x', name: 'exec_command', arguments: '{"cmd":"true"}' }] },
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: { id: 't1', role: 'tool', toolCallId: 'call_x', content: [{ type: 'text', text: 'ok' }] },
    }),
    b.append('assistant/message', {
      turn: 1,
      step: 2,
      message: { id: 'a2', content: [{ type: 'text', text: 'done' }] },
      usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
    }),
  ]
  await withShadow(ROOT_RAW, events, async ({ entries }) => {
    const call = entries.find((entry) => entry.payload?.type === 'function_call')
    assert.match(call.payload.id, /^fc_[0-9a-f-]+$/)
    assert.notEqual(call.payload.id, 'call_x')
    const output = entries.find((entry) => entry.payload?.type === 'function_call_output')
    assert.match(output.payload.id, /^fco_[0-9a-f-]+$/)
    const assistant = entries.find((entry) => entry.type === 'response_item' && entry.payload?.role === 'assistant')
    assert.match(assistant.payload.id, /^msg_/)
    const completed = entries.find((entry) =>
      entry.type === 'event_msg' && entry.payload?.type === 'item_completed' && entry.payload?.item?.type === 'AgentMessage')
    assert.equal(completed.payload.item.id, assistant.payload.id)
  })
})

test('parallel PostToolUse snapshot defers outputs and collects item_completed rows (B8)', async () => {
  const b = eventBuilder()
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.surface('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'two tools' }] }),
    b.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'a1',
        content: [
          { type: 'tool-call', id: 'call_echo_1', name: 'exec_command', arguments: '{"cmd":"echo hello"}' },
          { type: 'tool-call', id: 'call_err_1', name: 'exec_command', arguments: '{"cmd":"false"}' },
        ],
      },
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    }),
  ]
  const dir = await mkdtemp(join(tmpdir(), 'codex-hook-fields-parallel-'))
  const outputs = join(dir, 'outputs')
  try {
    const session = makeSession(ROOT_RAW, dir, events)
    const pending = [
      { callId: 'call_echo_1', name: 'exec_command', arguments: { cmd: 'echo hello' }, output: 'hello\n' },
      { callId: 'call_err_1', name: 'exec_command', arguments: { cmd: 'false' }, output: 'boom\n' },
    ]
    const path = ensureShadowTranscript(session, shadowOptions(dir, outputs, {
      pendingToolResult: pending[0],
      pendingToolResults: pending,
    }))
    const first = await readEntries(path)
    const completed = first.filter((entry) => entry.type === 'event_msg' && entry.payload?.type === 'item_completed' && entry.payload?.item?.type === 'CommandExecution')
    assert.deepEqual(completed.map((entry) => entry.payload.item.id).sort(), ['call_echo_1', 'call_err_1'])
    assert.equal(first.some((entry) => entry.type === 'response_item' && entry.payload?.type === 'function_call_output'), false)

    const echoEvent = b.append('tool/result', {
      turn: 1,
      step: 1,
      message: { id: 't-echo', role: 'tool', toolCallId: 'call_echo_1', content: [{ type: 'text', text: 'hello\n' }] },
    })
    events.push(echoEvent)
    const path2 = ensureShadowTranscript(session, shadowOptions(dir, outputs, {
      pendingToolResult: pending[1],
    }))
    const second = await readEntries(path2)
    const completed2 = second.filter((entry) => entry.type === 'event_msg' && entry.payload?.type === 'item_completed' && entry.payload?.item?.type === 'CommandExecution')
    assert.deepEqual(completed2.map((entry) => entry.payload.item.id).sort(), ['call_echo_1', 'call_err_1'])
    assert.deepEqual(second
      .filter((entry) => entry.type === 'response_item' && entry.payload?.type === 'function_call_output')
      .map((entry) => entry.payload.call_id), ['call_echo_1'])

    const errEvent = b.append('tool/result', {
      turn: 1,
      step: 1,
      message: { id: 't-err', role: 'tool', toolCallId: 'call_err_1', content: [{ type: 'text', text: 'boom\n' }] },
    })
    events.push(errEvent)
    events.push(b.append('step/end', { turn: 1, step: 1 }))
    events.push(b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }))
    const path3 = ensureShadowTranscript(session, shadowOptions(dir, outputs))
    const third = await readEntries(path3)
    const thirdKinds = third.filter((entry) =>
      (entry.type === 'event_msg' && entry.payload?.type === 'item_completed' && entry.payload?.item?.type === 'CommandExecution')
      || (entry.type === 'response_item' && entry.payload?.type === 'function_call_output'))
    assert.deepEqual(thirdKinds.map((entry) => entry.type === 'event_msg' ? `complete:${entry.payload.item.id}` : `output:${entry.payload.call_id}`), [
      'complete:call_echo_1',
      'complete:call_err_1',
      'output:call_echo_1',
      'output:call_err_1',
    ])
  } finally {
    forgetShadowTranscript(ROOT_RAW, { hookOutputDir: outputs })
    clearHookTurnOverrides(ROOT_RAW)
    await rm(dir, { recursive: true, force: true })
  }
})

test('subagent world_state omits model_catalog_change while root keeps it (B9)', async () => {
  const b = eventBuilder()
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
  ]
  await withShadow(ROOT_RAW, events, async ({ entries }) => {
    const rootState = entries.find((entry) => entry.type === 'world_state' && entry.payload?.full === true)
    assert.equal(typeof rootState.payload.state.model_catalog_change, 'string')
  })
  rememberSubagentPath(CHILD_ID, { rootId: ROOT_RAW, nickname: 'Turing', parentPath: '/root', name: 'agent-1' })
  try {
    await withShadow(CHILD_ID, events, async ({ entries }) => {
      const childState = entries.find((entry) => entry.type === 'world_state' && entry.payload?.full === true)
      assert.equal('model_catalog_change' in childState.payload.state, false)
      assert.equal(typeof childState.payload.state.model_catalog, 'string')
    }, { extraOptions: { isSubagent: true, agentId: CHILD_ID }, header: { parentSession: ROOT_RAW, origin: 'subagent', delegationDepth: 1 } })
  } finally {
    clearSubagentPathsForRoot(ROOT_RAW)
    forgetSubagentPath(CHILD_ID)
  }
})

test('shadow transcript maps legacy UUIDv4 session ids to protocol UUIDv7', async () => {
  const legacyRoot = 'codex-c83bcae1-419d-4e99-a477-eb4aa7a1823d'
  const mapped = protocolUuid(legacyRoot)
  assert.match(mapped, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  const b = eventBuilder()
  const events = [
    b.surface('system/message', { message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
  ]
  await withShadow(legacyRoot, events, async ({ entries }) => {
    const meta = entries.find((entry) => entry.type === 'session_meta').payload
    assert.equal(meta.id, mapped)
    assert.equal(meta.session_id, mapped)
    const turnContext = entries.find((entry) => entry.type === 'turn_context').payload
    assert.equal(turnContext.turn_id, hookTurnIdForSession(legacyRoot, 1))
  })
})

test('nested subagent shadow uses the direct parent agent as parent_thread_id', async () => {
  const parentRaw = 'codex-22222222-3333-7444-8555-666666666666'
  const nestedChild = '33333333-4444-7555-8666-777777777777'
  const dir = await mkdtemp(join(tmpdir(), 'codex-hook-fields-nested-'))
  const outputs = join(dir, 'outputs')
  try {
    rememberSubagentPath(nestedChild, {
      taskName: 'Nested',
      taskPath: '/root/agent-1/nested',
      parentPath: '/root/agent-1',
      rootId: ROOT_RAW,
      name: 'agent-nested',
      nickname: 'Gauss',
      reference: nestedChild,
    })
    const parentSession = makeSession(parentRaw, dir, [])
    const syntheticChild = makeSession(nestedChild, dir, [], { origin: 'subagent' })
    const path = ensureShadowTranscript(syntheticChild, shadowOptions(dir, outputs, {
      isSubagent: true,
      agentId: nestedChild,
      agent: parentSession,
    }))
    const entries = await readEntries(path)
    const meta = entries.find((entry) => entry.type === 'session_meta').payload
    assert.equal(meta.session_id, ROOT_BARE)
    assert.equal(meta.id, nestedChild)
    assert.equal(meta.parent_thread_id, protocolUuid(parentRaw))
    assert.equal(meta.source.subagent.thread_spawn.parent_thread_id, protocolUuid(parentRaw))
    assert.equal(meta.source.subagent.thread_spawn.depth, 2)
  } finally {
    forgetShadowTranscript(nestedChild, { hookOutputDir: outputs })
    clearHookTurnOverrides(nestedChild)
    clearSubagentPathsForRoot(ROOT_RAW)
    forgetSubagentPath(nestedChild)
    await rm(dir, { recursive: true, force: true })
  }
})
