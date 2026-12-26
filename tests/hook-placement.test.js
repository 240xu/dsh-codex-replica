import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  clearHookTurnOverrides,
  ensureShadowTranscript,
  forgetShadowTranscript,
} from '../src/hook-rollout.js'
import { buildResponsesRequest, CODEX_TRANSPORT_DEFAULTS } from '../src/responses-transport.js'

const HARNESS_HOOK = { provenance: { type: 'harness', hook: true } }
const USAGE_STEP_1 = { inputTokens: 5, cacheReadTokens: 0, outputTokens: 1, reasoningTokens: 0, totalTokens: 6 }
const USAGE_STEP_2 = { inputTokens: 7, cacheReadTokens: 0, outputTokens: 2, reasoningTokens: 0, totalTokens: 9 }
const PATCH_INPUT = '*** Begin Patch\n*** End Patch'

function execOutput(label) {
  return `Chunk ID: ${label}\nWall time: 0.01 seconds\nProcess exited with code 0\nOutput:\n${label}`
}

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

async function withFixture(id, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'r3-hook-placement-'))
  const outputs = join(dir, 'outputs')
  const codexHome = join(dir, 'codex-home')
  await mkdir(codexHome, { recursive: true })
  const render = async (session, extra = {}) => {
    const path = ensureShadowTranscript(session, {
      ...shadowOptions(dir, codexHome, outputs),
      ...extra,
    })
    const entries = await readEntries(path)
    const responseEntries = entries.filter((entry) => entry.type === 'response_item')
    return {
      path,
      entries,
      responseEntries,
      items: responseEntries.map((entry) => entry.payload),
      labels: shadowLabels(entries),
    }
  }
  try {
    await fn({ dir, outputs, codexHome, render })
  } finally {
    forgetShadowTranscript(id, { hookOutputDir: outputs })
    clearHookTurnOverrides(id)
    await rm(dir, { recursive: true, force: true })
  }
}

function eventBuilder() {
  let seq = 0
  let time = Date.UTC(2026, 11, 24, 3, 0, 0)
  return {
    append(type, data = {}, extra = {}) {
      return { seq: seq++, time: (time += 1000), type, data, ...extra }
    },
  }
}

function labelOf(item) {
  if (!item || typeof item !== 'object') return undefined
  if (item.type === 'function_call') return `FC:${item.call_id}`
  if (item.type === 'custom_tool_call') return `CC:${item.call_id}`
  if (item.type === 'function_call_output') return `FCO:${item.call_id}`
  if (item.type === 'custom_tool_call_output') return `CCO:${item.call_id}`
  if (item.type === 'message') {
    const text = (Array.isArray(item.content) ? item.content : [])
      .filter((part) => typeof part?.text === 'string')
      .map((part) => part.text)
      .join('')
    if (text.startsWith('DEV:')) return text
    if (text.startsWith('USER:')) return text
    if (text.startsWith('ASST:')) return text
    if (text.startsWith('ORDINARY')) return text
    if (text.startsWith('<hook_prompt')) return 'PROMPT'
  }
  return undefined
}

function shadowLabels(entries) {
  return entries
    .filter((entry) => entry.type === 'response_item')
    .map((entry) => labelOf(entry.payload))
    .filter((label) => label !== undefined)
}

function wireLabels(body) {
  return body.input.map(labelOf).filter((label) => label !== undefined)
}

function hookItem(responseEntries, text) {
  return responseEntries.find((entry) =>
    entry.payload?.type === 'message'
    && entry.payload?.role === 'developer'
    && entry.payload?.content?.some?.((part) => part?.text === text))
}

function responseItem(responseEntries, predicate) {
  return responseEntries.find((entry) => predicate(entry.payload))
}

function anchoredHookMessage(text, toolUseId) {
  return {
    role: 'user',
    source: {
      kind: 'codex-hook',
      form: 'instructions',
      toolUseId,
      placement: 'before-tool-output',
    },
    content: [{ type: 'text', text }],
  }
}

function ordinaryDeveloperMessage(text) {
  return { role: 'developer', content: [{ type: 'text', text }] }
}

test('anchored PostToolUse context is placed before its function_call_output across steps and matches the wire order', async () => {
  const id = 'r3-hook-placement-single'
  const b = eventBuilder()
  const output = execOutput('SINGLE')
  const events = [
    b.append('system/message', { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.append('user/message', {
      id: 'u-single',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:single' }],
    }),
    b.append('step/start', { turn: 1, step: 1 }),
    b.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'a1',
        content: [{ type: 'tool-call', id: 'call_single', name: 'exec_command', arguments: '{"cmd":"echo hi"}' }],
      },
      usage: USAGE_STEP_1,
    }),
    b.append('tool/call', {
      turn: 1,
      step: 1,
      callId: 'call_single',
      name: 'exec_command',
      arguments: '{"cmd":"echo hi"}',
    }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: {
        id: 't1',
        role: 'tool',
        toolCallId: 'call_single',
        content: [{ type: 'text', text: output }],
      },
    }),
    b.append('step/end', { turn: 1, step: 1 }),
    b.append('step/start', { turn: 1, step: 2 }),
    b.append('user/message', {
      id: 'h-single',
      role: 'user',
      source: {
        kind: 'codex-hook',
        form: 'instructions',
        toolUseId: 'call_single',
        placement: 'before-tool-output',
      },
      content: [{ type: 'text', text: 'DEV:POST' }],
    }),
    b.append('assistant/message', {
      turn: 1,
      step: 2,
      message: { id: 'a2', content: [{ type: 'text', text: 'ASST:single' }] },
      usage: USAGE_STEP_2,
    }),
    b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  const userEvent = events.find((event) => event.data?.id === 'u-single')
  const hookEvent = events.find((event) => event.data?.id === 'h-single')
  await withFixture(id, async ({ dir, render }) => {
    const before = JSON.stringify(events)
    const session = makeSession(id, dir, events)
    const { entries, responseEntries, items, labels } = await render(session)
    assert.deepEqual(labels, ['USER:single', 'FC:call_single', 'DEV:POST', 'FCO:call_single', 'ASST:single'])
    assert.equal(JSON.stringify(events), before)

    const hookEntry = hookItem(responseEntries, 'DEV:POST')
    assert.ok(hookEntry, 'missing anchored developer context')
    assert.equal(hookEntry.payload.id, 'msg_h-single')
    assert.equal(hookEntry.timestamp, new Date(hookEvent.time).toISOString())
    const hookMetadata = hookEntry.payload.internal_chat_message_metadata_passthrough
    assert.equal(hookMetadata.create_time, hookEvent.time / 1000)
    assert.deepEqual(hookMetadata.content_item_kinds, ['hooks.additional_context'])
    assert.deepEqual(hookMetadata.content_item_metadata, [HARNESS_HOOK])
    const turnContext = entries.find((entry) => entry.type === 'turn_context')
    assert.equal(hookMetadata.turn_id, turnContext.payload.turn_id)

    const userEntry = responseItem(responseEntries, (item) =>
      item.type === 'message' && item.role === 'user' && item.content?.[0]?.text === 'USER:single')
    assert.ok(userEntry)
    assert.equal(userEntry.payload.id, 'u-single')
    assert.equal(
      userEntry.payload.internal_chat_message_metadata_passthrough.create_time,
      userEvent.time / 1000,
    )

    const outputEntry = responseItem(responseEntries, (item) =>
      item.type === 'function_call_output' && item.call_id === 'call_single')
    assert.ok(outputEntry)
    assert.equal(outputEntry.payload.output, output)
    assert.equal(items.filter((item) => item.type === 'custom_tool_call_output').length, 0)

    const body = buildResponsesRequest({
      model: 'gpt-5.5',
      messages: [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:single' }] },
        {
          role: 'assistant',
          source: { kind: 'model' },
          content: [{ type: 'tool-call', id: 'call_single', name: 'exec_command', arguments: '{"cmd":"echo hi"}' }],
        },
        { role: 'tool', toolCallId: 'call_single', content: [{ type: 'text', text: output }] },
        {
          role: 'user',
          source: {
            kind: 'codex-hook',
            form: 'instructions',
            toolUseId: 'call_single',
            placement: 'before-tool-output',
          },
          content: [{ type: 'text', text: 'DEV:POST' }],
        },
      ],
      tools: [],
    }, {})
    const expectedWire = ['USER:single', 'FC:call_single', 'DEV:POST', 'FCO:call_single']
    assert.deepEqual(wireLabels(body), expectedWire)
    assert.deepEqual(labels.slice(0, expectedWire.length), expectedWire)
  })
})

test('multiple Pre and Post contexts on the same anchor keep source order before the output and remain stable on re-render', async () => {
  const id = 'r3-hook-placement-multi-context'
  const b = eventBuilder()
  const events = [
    b.append('system/message', { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.append('user/message', {
      id: 'u-multi',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:hooks' }],
    }),
    b.append('step/start', { turn: 1, step: 1 }),
    b.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'a1',
        content: [{ type: 'tool-call', id: 'call_multi', name: 'exec_command', arguments: '{"cmd":"true"}' }],
      },
      usage: USAGE_STEP_1,
    }),
    b.append('tool/call', {
      turn: 1,
      step: 1,
      callId: 'call_multi',
      name: 'exec_command',
      arguments: '{"cmd":"true"}',
    }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: {
        id: 't1',
        role: 'tool',
        toolCallId: 'call_multi',
        content: [{ type: 'text', text: execOutput('MULTI') }],
      },
    }),
    b.append('step/end', { turn: 1, step: 1 }),
    b.append('step/start', { turn: 1, step: 2 }),
    b.append('user/message', {
      id: 'h-pre',
      role: 'user',
      source: {
        kind: 'codex-hook',
        form: 'instructions',
        toolUseId: 'call_multi',
        placement: 'before-tool-output',
      },
      content: [{ type: 'text', text: 'DEV:PRE-1' }, { type: 'text', text: 'DEV:PRE-2' }],
    }),
    b.append('user/message', {
      id: 'h-post',
      role: 'user',
      source: {
        kind: 'codex-hook',
        form: 'instructions',
        toolUseId: 'call_multi',
        placement: 'before-tool-output',
      },
      content: [{ type: 'text', text: 'DEV:POST-1' }, { type: 'text', text: 'DEV:POST-2' }],
    }),
  ]
  const preEvent = events.find((event) => event.data?.id === 'h-pre')
  const postEvent = events.find((event) => event.data?.id === 'h-post')
  await withFixture(id, async ({ dir, render }) => {
    const beforeFirst = JSON.stringify(events)
    const session = makeSession(id, dir, events)
    const first = await render(session)
    const expected = [
      'USER:hooks',
      'FC:call_multi',
      'DEV:PRE-1',
      'DEV:PRE-2',
      'DEV:POST-1',
      'DEV:POST-2',
      'FCO:call_multi',
    ]
    assert.deepEqual(first.labels, expected)
    assert.equal(JSON.stringify(events), beforeFirst)

    const devEntries = first.responseEntries.filter((entry) =>
      entry.payload?.type === 'message' && entry.payload?.role === 'developer'
      && entry.payload.content?.[0]?.text?.startsWith('DEV:'))
    assert.deepEqual(devEntries.map((entry) => entry.payload.id), [
      'msg_h-pre_0',
      'msg_h-pre_1',
      'msg_h-post_0',
      'msg_h-post_1',
    ])
    assert.deepEqual(devEntries.map((entry) => entry.payload.content[0].text), [
      'DEV:PRE-1',
      'DEV:PRE-2',
      'DEV:POST-1',
      'DEV:POST-2',
    ])
    assert.deepEqual(devEntries.map((entry) => entry.timestamp), [
      new Date(preEvent.time).toISOString(),
      new Date(preEvent.time).toISOString(),
      new Date(postEvent.time).toISOString(),
      new Date(postEvent.time).toISOString(),
    ])
    for (const entry of devEntries) {
      const metadata = entry.payload.internal_chat_message_metadata_passthrough
      assert.deepEqual(metadata.content_item_kinds, ['hooks.additional_context'])
      assert.deepEqual(metadata.content_item_metadata, [HARNESS_HOOK])
    }
    assert.equal(
      devEntries[0].payload.internal_chat_message_metadata_passthrough.create_time,
      preEvent.time / 1000,
    )
    assert.equal(
      devEntries[2].payload.internal_chat_message_metadata_passthrough.create_time,
      postEvent.time / 1000,
    )

    events.push(b.append('assistant/message', {
      turn: 1,
      step: 2,
      message: { id: 'a2', content: [{ type: 'text', text: 'ASST:hooks' }] },
      usage: USAGE_STEP_2,
    }))
    events.push(b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }))
    const beforeSecond = JSON.stringify(events)
    const second = await render(session)
    assert.deepEqual(second.labels, [...expected, 'ASST:hooks'])
    assert.equal(JSON.stringify(events), beforeSecond)
    const devIdsAfter = second.responseEntries
      .filter((entry) => entry.payload?.type === 'message'
        && entry.payload?.role === 'developer'
        && entry.payload.content?.[0]?.text?.startsWith('DEV:'))
      .map((entry) => entry.payload.id)
    assert.deepEqual(devIdsAfter, [
      'msg_h-pre_0',
      'msg_h-pre_1',
      'msg_h-post_0',
      'msg_h-post_1',
    ])
    assert.equal(second.labels.filter((label) => label.startsWith('DEV:')).length, 4)
  })
})

test('parallel normal tool calls place anchored contexts in source order before the batch first output without reordering tool events', async () => {
  const id = 'r3-hook-placement-parallel-normal'
  const b = eventBuilder()
  const outputA = execOutput('A')
  const outputB = execOutput('B')
  const events = [
    b.append('system/message', { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.append('user/message', {
      id: 'u-par',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:parallel' }],
    }),
    b.append('step/start', { turn: 1, step: 1 }),
    b.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'a1',
        content: [
          { type: 'tool-call', id: 'call_a', name: 'exec_command', arguments: '{"cmd":"echo a"}' },
          { type: 'tool-call', id: 'call_b', name: 'exec_command', arguments: '{"cmd":"echo b"}' },
        ],
      },
      usage: { inputTokens: 12, cacheReadTokens: 0, outputTokens: 3, reasoningTokens: 0, totalTokens: 15 },
    }),
    b.append('tool/call', { turn: 1, step: 1, callId: 'call_a', name: 'exec_command', arguments: '{"cmd":"echo a"}' }),
    b.append('tool/call', { turn: 1, step: 1, callId: 'call_b', name: 'exec_command', arguments: '{"cmd":"echo b"}' }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: { id: 't-a', role: 'tool', toolCallId: 'call_a', content: [{ type: 'text', text: outputA }] },
    }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: { id: 't-b', role: 'tool', toolCallId: 'call_b', content: [{ type: 'text', text: outputB }] },
    }),
    b.append('step/end', { turn: 1, step: 1 }),
    b.append('step/start', { turn: 1, step: 2 }),
    b.append('user/message', {
      id: 'h-a',
      role: 'user',
      source: {
        kind: 'codex-hook',
        form: 'instructions',
        toolUseId: 'call_a',
        placement: 'before-tool-output',
      },
      content: [{ type: 'text', text: 'DEV:A-1' }, { type: 'text', text: 'DEV:A-2' }],
    }),
    b.append('user/message', {
      id: 'h-b',
      role: 'user',
      source: {
        kind: 'codex-hook',
        form: 'instructions',
        toolUseId: 'call_b',
        placement: 'before-tool-output',
      },
      content: [{ type: 'text', text: 'DEV:B' }],
    }),
    b.append('assistant/message', {
      turn: 1,
      step: 2,
      message: { id: 'a2', content: [{ type: 'text', text: 'ASST:parallel' }] },
      usage: USAGE_STEP_2,
    }),
    b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  await withFixture(id, async ({ dir, render }) => {
    const before = JSON.stringify(events)
    const session = makeSession(id, dir, events)
    const { responseEntries, labels } = await render(session)
    const expected = [
      'USER:parallel',
      'FC:call_a',
      'FC:call_b',
      'DEV:A-1',
      'DEV:A-2',
      'DEV:B',
      'FCO:call_a',
      'FCO:call_b',
      'ASST:parallel',
    ]
    assert.deepEqual(labels, expected)
    assert.equal(JSON.stringify(events), before)
    const callEntries = responseEntries.filter((entry) => entry.payload?.type === 'function_call')
    assert.deepEqual(callEntries.map((entry) => entry.payload.call_id), ['call_a', 'call_b'])
    const outputEntries = responseEntries.filter((entry) => entry.payload?.type === 'function_call_output')
    assert.deepEqual(outputEntries.map((entry) => entry.payload.call_id), ['call_a', 'call_b'])
    assert.deepEqual(outputEntries.map((entry) => entry.payload.output), [outputA, outputB])
    assert.equal(
      responseEntries.filter((entry) => entry.payload?.type === 'message'
        && entry.payload?.role === 'developer'
        && entry.payload.content?.[0]?.text?.startsWith('DEV:')).length,
      3,
    )
    const body = buildResponsesRequest({
      model: 'gpt-5.5',
      messages: [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:parallel' }] },
        {
          role: 'assistant',
          source: { kind: 'model' },
          content: [
            { type: 'tool-call', id: 'call_a', name: 'exec_command', arguments: '{"cmd":"echo a"}' },
            { type: 'tool-call', id: 'call_b', name: 'exec_command', arguments: '{"cmd":"echo b"}' },
          ],
        },
        { role: 'tool', toolCallId: 'call_a', content: [{ type: 'text', text: outputA }] },
        { role: 'tool', toolCallId: 'call_b', content: [{ type: 'text', text: outputB }] },
        {
          role: 'user',
          source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_a', placement: 'before-tool-output' },
          content: [{ type: 'text', text: 'DEV:A-1' }, { type: 'text', text: 'DEV:A-2' }],
        },
        {
          role: 'user',
          source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_b', placement: 'before-tool-output' },
          content: [{ type: 'text', text: 'DEV:B' }],
        },
        { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'ASST:parallel' }] },
      ],
      tools: [],
    }, {})
    assert.deepEqual(wireLabels(body), expected)
  })
})

test('parallel normal and custom tool calls place anchored contexts in source order before the shared batch first output', async () => {
  const id = 'r3-hook-placement-parallel-custom'
  const b = eventBuilder()
  const outputNorm = execOutput('NORM')
  const patchArguments = JSON.stringify({ input: PATCH_INPUT })
  const events = [
    b.append('system/message', { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.append('user/message', {
      id: 'u-mixed',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:mixed' }],
    }),
    b.append('step/start', { turn: 1, step: 1 }),
    b.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'a1',
        content: [
          { type: 'tool-call', id: 'call_norm', name: 'exec_command', arguments: '{"cmd":"echo norm"}' },
          { type: 'tool-call', id: 'call_patch', name: 'apply_patch', arguments: patchArguments },
        ],
      },
      usage: { inputTokens: 12, cacheReadTokens: 0, outputTokens: 3, reasoningTokens: 0, totalTokens: 15 },
    }),
    b.append('tool/call', { turn: 1, step: 1, callId: 'call_norm', name: 'exec_command', arguments: '{"cmd":"echo norm"}' }),
    b.append('tool/call', { turn: 1, step: 1, callId: 'call_patch', name: 'apply_patch', arguments: patchArguments }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: { id: 't-norm', role: 'tool', toolCallId: 'call_norm', content: [{ type: 'text', text: outputNorm }] },
    }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: { id: 't-patch', role: 'tool', toolCallId: 'call_patch', content: [{ type: 'text', text: 'Success.' }] },
    }),
    b.append('step/end', { turn: 1, step: 1 }),
    b.append('step/start', { turn: 1, step: 2 }),
    b.append('user/message', {
      id: 'h-norm',
      role: 'user',
      source: {
        kind: 'codex-hook',
        form: 'instructions',
        toolUseId: 'call_norm',
        placement: 'before-tool-output',
      },
      content: [{ type: 'text', text: 'DEV:NORM-1' }, { type: 'text', text: 'DEV:NORM-2' }],
    }),
    b.append('user/message', {
      id: 'h-patch',
      role: 'user',
      source: {
        kind: 'codex-hook',
        form: 'instructions',
        toolUseId: 'call_patch',
        placement: 'before-tool-output',
      },
      content: [{ type: 'text', text: 'DEV:PATCH' }],
    }),
    b.append('assistant/message', {
      turn: 1,
      step: 2,
      message: { id: 'a2', content: [{ type: 'text', text: 'ASST:mixed' }] },
      usage: USAGE_STEP_2,
    }),
    b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  await withFixture(id, async ({ dir, render }) => {
    const before = JSON.stringify(events)
    const session = makeSession(id, dir, events)
    const { responseEntries, labels } = await render(session)
    assert.deepEqual(labels, [
      'USER:mixed',
      'FC:call_norm',
      'CC:call_patch',
      'DEV:NORM-1',
      'DEV:NORM-2',
      'DEV:PATCH',
      'FCO:call_norm',
      'CCO:call_patch',
      'ASST:mixed',
    ])
    assert.equal(JSON.stringify(events), before)
    const customCall = responseItem(responseEntries, (item) =>
      item.type === 'custom_tool_call' && item.call_id === 'call_patch')
    assert.ok(customCall)
    assert.equal(customCall.payload.name, 'apply_patch')
    assert.equal(customCall.payload.input, PATCH_INPUT)
    const customOutput = responseItem(responseEntries, (item) =>
      item.type === 'custom_tool_call_output' && item.call_id === 'call_patch')
    assert.ok(customOutput)
    assert.equal(customOutput.payload.output, 'Success.')
    const normalOutput = responseItem(responseEntries, (item) =>
      item.type === 'function_call_output' && item.call_id === 'call_norm')
    assert.ok(normalOutput)
    assert.equal(normalOutput.payload.output, outputNorm)
  })
})

test('reused call ids across turns anchor within each turn and never cross the turn boundary', async () => {
  const id = 'r3-hook-placement-reused-id'
  const b = eventBuilder()
  const outputOne = execOutput('ONE')
  const outputTwo = execOutput('TWO')
  const events = [
    b.append('system/message', { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.append('user/message', {
      id: 'u-one',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:one' }],
    }),
    b.append('step/start', { turn: 1, step: 1 }),
    b.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'a1',
        content: [{ type: 'tool-call', id: 'call_reused', name: 'exec_command', arguments: '{"cmd":"echo one"}' }],
      },
      usage: USAGE_STEP_1,
    }),
    b.append('tool/call', {
      turn: 1,
      step: 1,
      callId: 'call_reused',
      name: 'exec_command',
      arguments: '{"cmd":"echo one"}',
    }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: { id: 't1', role: 'tool', toolCallId: 'call_reused', content: [{ type: 'text', text: outputOne }] },
    }),
    b.append('step/end', { turn: 1, step: 1 }),
    b.append('step/start', { turn: 1, step: 2 }),
    b.append('user/message', {
      id: 'h-t1',
      role: 'user',
      source: {
        kind: 'codex-hook',
        form: 'instructions',
        toolUseId: 'call_reused',
        placement: 'before-tool-output',
      },
      content: [{ type: 'text', text: 'DEV:T1' }],
    }),
    b.append('assistant/message', {
      turn: 1,
      step: 2,
      message: { id: 'a1b', content: [{ type: 'text', text: 'ASST:one' }] },
      usage: USAGE_STEP_2,
    }),
    b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
    b.append('turn/start', { turn: 2 }),
    b.append('user/message', {
      id: 'u-two',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:two' }],
    }),
    b.append('step/start', { turn: 2, step: 1 }),
    b.append('assistant/message', {
      turn: 2,
      step: 1,
      message: {
        id: 'a2',
        content: [{ type: 'tool-call', id: 'call_reused', name: 'exec_command', arguments: '{"cmd":"echo two"}' }],
      },
      usage: USAGE_STEP_1,
    }),
    b.append('tool/call', {
      turn: 2,
      step: 1,
      callId: 'call_reused',
      name: 'exec_command',
      arguments: '{"cmd":"echo two"}',
    }),
    b.append('tool/result', {
      turn: 2,
      step: 1,
      message: { id: 't2', role: 'tool', toolCallId: 'call_reused', content: [{ type: 'text', text: outputTwo }] },
    }),
    b.append('step/end', { turn: 2, step: 1 }),
    b.append('step/start', { turn: 2, step: 2 }),
    b.append('user/message', {
      id: 'h-t2',
      role: 'user',
      source: {
        kind: 'codex-hook',
        form: 'instructions',
        toolUseId: 'call_reused',
        placement: 'before-tool-output',
      },
      content: [{ type: 'text', text: 'DEV:T2' }],
    }),
    b.append('assistant/message', {
      turn: 2,
      step: 2,
      message: { id: 'a2b', content: [{ type: 'text', text: 'ASST:two' }] },
      usage: USAGE_STEP_2,
    }),
    b.append('turn/end', { turn: 2, reason: { kind: 'completed' } }),
  ]
  await withFixture(id, async ({ dir, render }) => {
    const before = JSON.stringify(events)
    const session = makeSession(id, dir, events)
    const { entries, responseEntries, items, labels } = await render(session)
    const expected = [
      'USER:one',
      'FC:call_reused',
      'DEV:T1',
      'FCO:call_reused',
      'ASST:one',
      'USER:two',
      'FC:call_reused',
      'DEV:T2',
      'FCO:call_reused',
      'ASST:two',
    ]
    assert.deepEqual(labels, expected)
    assert.equal(JSON.stringify(events), before)
    const calls = responseEntries.filter((entry) => entry.payload?.type === 'function_call')
    assert.deepEqual(calls.map((entry) => entry.payload.call_id), ['call_reused', 'call_reused'])
    assert.deepEqual(calls.map((entry) => entry.payload.arguments), [
      '{"cmd":"echo one"}',
      '{"cmd":"echo two"}',
    ])
    const outputs = responseEntries.filter((entry) =>
      entry.payload?.type === 'function_call_output' && entry.payload.call_id === 'call_reused')
    assert.deepEqual(outputs.map((entry) => entry.payload.output), [outputOne, outputTwo])
    const t1Index = items.findIndex((item) => item?.type === 'message' && item?.content?.[0]?.text === 'DEV:T1')
    const t2Index = items.findIndex((item) => item?.type === 'message' && item?.content?.[0]?.text === 'DEV:T2')
    const outputOneIndex = items.findIndex((item) => item?.type === 'function_call_output' && item?.output === outputOne)
    const outputTwoIndex = items.findIndex((item) => item?.type === 'function_call_output' && item?.output === outputTwo)
    assert.ok(t1Index > 0 && t1Index < outputOneIndex)
    assert.ok(outputOneIndex < t2Index && t2Index < outputTwoIndex)
    const turnContexts = entries.filter((entry) => entry.type === 'turn_context').map((entry) => entry.payload.turn_id)
    const metadata = (text) => hookItem(responseEntries, text).payload.internal_chat_message_metadata_passthrough
    assert.equal(metadata('DEV:T1').turn_id, turnContexts[0])
    assert.equal(metadata('DEV:T2').turn_id, turnContexts.at(-1))
    assert.notEqual(metadata('DEV:T1').turn_id, metadata('DEV:T2').turn_id)
    const userTexts = responseEntries
      .filter((entry) => entry.payload?.type === 'message' && entry.payload?.role === 'user'
        && entry.payload.content?.[0]?.text?.startsWith('USER:'))
      .map((entry) => entry.payload.content[0].text)
    assert.deepEqual(userTexts, ['USER:one', 'USER:two'])
    const body = buildResponsesRequest({
      model: 'gpt-5.5',
      messages: [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:one' }] },
        {
          role: 'assistant',
          source: { kind: 'model' },
          content: [{ type: 'tool-call', id: 'call_reused', name: 'exec_command', arguments: '{"cmd":"echo one"}' }],
        },
        { role: 'tool', toolCallId: 'call_reused', content: [{ type: 'text', text: outputOne }] },
        {
          role: 'user',
          source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_reused', placement: 'before-tool-output' },
          content: [{ type: 'text', text: 'DEV:T1' }],
        },
        { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'ASST:one' }] },
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:two' }] },
        {
          role: 'assistant',
          source: { kind: 'model' },
          content: [{ type: 'tool-call', id: 'call_reused', name: 'exec_command', arguments: '{"cmd":"echo two"}' }],
        },
        { role: 'tool', toolCallId: 'call_reused', content: [{ type: 'text', text: outputTwo }] },
        {
          role: 'user',
          source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_reused', placement: 'before-tool-output' },
          content: [{ type: 'text', text: 'DEV:T2' }],
        },
        { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'ASST:two' }] },
      ],
      tools: [],
    }, {})
    assert.deepEqual(wireLabels(body), expected)
  })
})

test('cross-turn, missing-output, and unknown anchors stay at their source position while unique anchors still move', async () => {
  const id = 'r3-hook-placement-fallback'
  const b = eventBuilder()
  const events = [
    b.append('system/message', { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.append('user/message', {
      id: 'u-t1',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:t1' }],
    }),
    b.append('step/start', { turn: 1, step: 1 }),
    b.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'a1',
        content: [{ type: 'tool-call', id: 'call_t1', name: 'exec_command', arguments: '{"cmd":"echo t1"}' }],
      },
      usage: USAGE_STEP_1,
    }),
    b.append('tool/call', { turn: 1, step: 1, callId: 'call_t1', name: 'exec_command', arguments: '{"cmd":"echo t1"}' }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: { id: 't-t1', role: 'tool', toolCallId: 'call_t1', content: [{ type: 'text', text: execOutput('T1') }] },
    }),
    b.append('step/end', { turn: 1, step: 1 }),
    b.append('step/start', { turn: 1, step: 2 }),
    b.append('user/message', {
      id: 'h-t1',
      role: 'user',
      source: {
        kind: 'codex-hook',
        form: 'instructions',
        toolUseId: 'call_t1',
        placement: 'before-tool-output',
      },
      content: [{ type: 'text', text: 'DEV:T1' }],
    }),
    b.append('assistant/message', {
      turn: 1,
      step: 2,
      message: { id: 'a1b', content: [{ type: 'text', text: 'ASST:one' }] },
      usage: USAGE_STEP_2,
    }),
    b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
    b.append('turn/start', { turn: 2 }),
    b.append('user/message', {
      id: 'u-t2',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:t2' }],
    }),
    b.append('step/start', { turn: 2, step: 1 }),
    b.append('assistant/message', {
      turn: 2,
      step: 1,
      message: {
        id: 'a2',
        content: [
          { type: 'tool-call', id: 'call_t2', name: 'exec_command', arguments: '{"cmd":"echo t2"}' },
          { type: 'tool-call', id: 'call_no_output', name: 'exec_command', arguments: '{"cmd":"echo missing"}' },
        ],
      },
      usage: { inputTokens: 12, cacheReadTokens: 0, outputTokens: 3, reasoningTokens: 0, totalTokens: 15 },
    }),
    b.append('tool/call', { turn: 2, step: 1, callId: 'call_t2', name: 'exec_command', arguments: '{"cmd":"echo t2"}' }),
    b.append('tool/call', {
      turn: 2,
      step: 1,
      callId: 'call_no_output',
      name: 'exec_command',
      arguments: '{"cmd":"echo missing"}',
    }),
    b.append('tool/result', {
      turn: 2,
      step: 1,
      message: { id: 't-t2', role: 'tool', toolCallId: 'call_t2', content: [{ type: 'text', text: execOutput('T2') }] },
    }),
    b.append('step/end', { turn: 2, step: 1 }),
    b.append('step/start', { turn: 2, step: 2 }),
    b.append('user/message', {
      id: 'h-stale',
      role: 'user',
      source: {
        kind: 'codex-hook',
        form: 'instructions',
        toolUseId: 'call_t1',
        placement: 'before-tool-output',
      },
      content: [{ type: 'text', text: 'DEV:STALE' }],
    }),
    b.append('user/message', {
      id: 'h-unknown',
      role: 'user',
      source: {
        kind: 'codex-hook',
        form: 'instructions',
        toolUseId: 'call_unknown',
        placement: 'before-tool-output',
      },
      content: [{ type: 'text', text: 'DEV:UNKNOWN' }],
    }),
    b.append('user/message', {
      id: 'h-no-output',
      role: 'user',
      source: {
        kind: 'codex-hook',
        form: 'instructions',
        toolUseId: 'call_no_output',
        placement: 'before-tool-output',
      },
      content: [{ type: 'text', text: 'DEV:NO-OUTPUT' }],
    }),
    b.append('assistant/message', {
      turn: 2,
      step: 2,
      message: { id: 'a2b', content: [{ type: 'text', text: 'ASST:two' }] },
      usage: USAGE_STEP_2,
    }),
    b.append('turn/end', { turn: 2, reason: { kind: 'completed' } }),
  ]
  await withFixture(id, async ({ dir, render }) => {
    const before = JSON.stringify(events)
    const session = makeSession(id, dir, events)
    const { entries, labels } = await render(session)
    assert.deepEqual(labels, [
      'USER:t1',
      'FC:call_t1',
      'DEV:T1',
      'FCO:call_t1',
      'ASST:one',
      'USER:t2',
      'FC:call_t2',
      'FC:call_no_output',
      'FCO:call_t2',
      'DEV:STALE',
      'DEV:UNKNOWN',
      'DEV:NO-OUTPUT',
      'ASST:two',
    ])
    assert.equal(JSON.stringify(events), before)
    const turnContexts = entries.filter((entry) => entry.type === 'turn_context').map((entry) => entry.payload.turn_id)
    for (const text of ['DEV:STALE', 'DEV:UNKNOWN', 'DEV:NO-OUTPUT']) {
      const metadata = hookItem(
        entries.filter((entry) => entry.type === 'response_item'),
        text,
      ).payload.internal_chat_message_metadata_passthrough
      assert.equal(metadata.turn_id, turnContexts.at(-1))
    }
    const userTexts = entries
      .filter((entry) => entry.type === 'response_item'
        && entry.payload?.type === 'message'
        && entry.payload?.role === 'user'
        && entry.payload.content?.[0]?.text?.startsWith('USER:'))
      .map((entry) => entry.payload.content[0].text)
    assert.deepEqual(userTexts, ['USER:t1', 'USER:t2'])
  })
})

test('duplicate outputs for one call id keep the whole contiguous shadow hook block in place', async () => {
  const id = 'r3-hook-placement-duplicate'
  const b = eventBuilder()
  const outputA = execOutput('DUP-1')
  const outputB = execOutput('DUP-2')
  const outputOk = execOutput('OK')
  const events = [
    b.append('system/message', { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.append('user/message', {
      id: 'u-dup',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:conflict' }],
    }),
    b.append('step/start', { turn: 1, step: 1 }),
    b.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'a1',
        content: [
          { type: 'tool-call', id: 'call_dup', name: 'exec_command', arguments: '{"cmd":"echo dup"}' },
          { type: 'tool-call', id: 'call_ok', name: 'exec_command', arguments: '{"cmd":"echo ok"}' },
        ],
      },
      usage: { inputTokens: 12, cacheReadTokens: 0, outputTokens: 3, reasoningTokens: 0, totalTokens: 15 },
    }),
    b.append('tool/call', { turn: 1, step: 1, callId: 'call_dup', name: 'exec_command', arguments: '{"cmd":"echo dup"}' }),
    b.append('tool/call', { turn: 1, step: 1, callId: 'call_ok', name: 'exec_command', arguments: '{"cmd":"echo ok"}' }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: { id: 't-dup-1', role: 'tool', toolCallId: 'call_dup', content: [{ type: 'text', text: outputA }] },
    }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: { id: 't-dup-2', role: 'tool', toolCallId: 'call_dup', content: [{ type: 'text', text: outputB }] },
    }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: { id: 't-ok', role: 'tool', toolCallId: 'call_ok', content: [{ type: 'text', text: outputOk }] },
    }),
    b.append('step/end', { turn: 1, step: 1 }),
    b.append('step/start', { turn: 1, step: 2 }),
    b.append('user/message', {
      id: 'h-dup',
      role: 'user',
      source: {
        kind: 'codex-hook',
        form: 'instructions',
        toolUseId: 'call_dup',
        placement: 'before-tool-output',
      },
      content: [{ type: 'text', text: 'DEV:DUP' }],
    }),
    b.append('user/message', {
      id: 'h-ok',
      role: 'user',
      source: {
        kind: 'codex-hook',
        form: 'instructions',
        toolUseId: 'call_ok',
        placement: 'before-tool-output',
      },
      content: [{ type: 'text', text: 'DEV:OK' }],
    }),
    b.append('assistant/message', {
      turn: 1,
      step: 2,
      message: { id: 'a2', content: [{ type: 'text', text: 'ASST:conflict' }] },
      usage: USAGE_STEP_2,
    }),
    b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  await withFixture(id, async ({ dir, render }) => {
    const before = JSON.stringify(events)
    const session = makeSession(id, dir, events)
    const { responseEntries, labels } = await render(session)
    assert.deepEqual(labels, [
      'USER:conflict',
      'FC:call_dup',
      'FC:call_ok',
      'FCO:call_dup',
      'FCO:call_dup',
      'FCO:call_ok',
      'DEV:DUP',
      'DEV:OK',
      'ASST:conflict',
    ])
    assert.equal(JSON.stringify(events), before)
    const outputs = responseEntries.filter((entry) =>
      entry.payload?.type === 'function_call_output' && entry.payload?.call_id === 'call_dup')
    assert.deepEqual(outputs.map((entry) => entry.payload.output), [outputA, outputB])
    assert.ok(hookItem(responseEntries, 'DEV:DUP'))
    assert.ok(hookItem(responseEntries, 'DEV:OK'))
  })
})

test('pending shadow items keep a reused call id after an earlier turn used it', async () => {
  const id = 'r3-hook-placement-pending-reuse'
  const b = eventBuilder()
  const events = [
    b.append('system/message', { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.append('user/message', {
      id: 'u-one',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:one' }],
    }),
    b.append('step/start', { turn: 1, step: 1 }),
    b.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'a1',
        content: [{ type: 'tool-call', id: 'call_pending', name: 'exec_command', arguments: '{"cmd":"echo one"}' }],
      },
      usage: USAGE_STEP_1,
    }),
    b.append('tool/call', { turn: 1, step: 1, callId: 'call_pending', name: 'exec_command', arguments: '{"cmd":"echo one"}' }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: { id: 't1', role: 'tool', toolCallId: 'call_pending', content: [{ type: 'text', text: execOutput('ONE') }] },
    }),
    b.append('step/end', { turn: 1, step: 1 }),
    b.append('step/start', { turn: 1, step: 2 }),
    b.append('assistant/message', {
      turn: 1,
      step: 2,
      message: { id: 'a2', content: [{ type: 'text', text: 'ASST:one' }] },
      usage: USAGE_STEP_2,
    }),
    b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
    b.append('turn/start', { turn: 2 }),
    b.append('user/message', {
      id: 'u-two',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:two' }],
    }),
  ]
  await withFixture(id, async ({ dir, render }) => {
    const session = makeSession(id, dir, events)
    const { responseEntries, labels } = await render(session, {
      pendingResponseItems: [{
        type: 'function_call',
        id: 'fc_pending_call_pending',
        call_id: 'call_pending',
        name: 'exec_command',
        arguments: '{"cmd":"echo pending"}',
      }],
    })
    assert.deepEqual(labels, [
      'USER:one',
      'FC:call_pending',
      'FCO:call_pending',
      'ASST:one',
      'USER:two',
      'FC:call_pending',
    ])
    const calls = responseEntries
      .filter((entry) => entry.payload?.type === 'function_call' && entry.payload.call_id === 'call_pending')
      .map((entry) => entry.payload)
    assert.deepEqual(calls.map((call) => call.arguments), [
      '{"cmd":"echo one"}',
      '{"cmd":"echo pending"}',
    ])
  })
})

test('repeated tool-call batches within one turn keep separate anchors and reuse the nearest batch', async () => {
  const id = 'r3-hook-placement-same-turn-batches'
  const b = eventBuilder()
  const events = [
    b.append('system/message', { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.append('user/message', {
      id: 'u-batches',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:batches' }],
    }),
    b.append('step/start', { turn: 1, step: 1 }),
    b.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'a1',
        content: [{ type: 'tool-call', id: 'call_same', name: 'exec_command', arguments: '{"cmd":"echo one"}' }],
      },
      usage: USAGE_STEP_1,
    }),
    b.append('tool/call', { turn: 1, step: 1, callId: 'call_same', name: 'exec_command', arguments: '{"cmd":"echo one"}' }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: { id: 't1', role: 'tool', toolCallId: 'call_same', content: [{ type: 'text', text: execOutput('ONE') }] },
    }),
    b.append('step/end', { turn: 1, step: 1 }),
    b.append('step/start', { turn: 1, step: 2 }),
    b.append('assistant/message', {
      turn: 1,
      step: 2,
      message: {
        id: 'a2',
        content: [{ type: 'tool-call', id: 'call_same', name: 'exec_command', arguments: '{"cmd":"echo two"}' }],
      },
      usage: USAGE_STEP_2,
    }),
    b.append('tool/call', { turn: 1, step: 2, callId: 'call_same', name: 'exec_command', arguments: '{"cmd":"echo two"}' }),
    b.append('tool/result', {
      turn: 1,
      step: 2,
      message: { id: 't2', role: 'tool', toolCallId: 'call_same', content: [{ type: 'text', text: execOutput('TWO') }] },
    }),
    b.append('step/end', { turn: 1, step: 2 }),
    b.append('step/start', { turn: 1, step: 3 }),
    b.append('user/message', {
      id: 'h-late',
      role: 'user',
      source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_same', placement: 'before-tool-output' },
      content: [{ type: 'text', text: 'DEV:LATE' }],
    }),
    b.append('assistant/message', {
      turn: 1,
      step: 3,
      message: { id: 'a3', content: [{ type: 'text', text: 'ASST:batches' }] },
      usage: USAGE_STEP_2,
    }),
    b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  await withFixture(id, async ({ dir, render }) => {
    const session = makeSession(id, dir, events)
    const { labels } = await render(session)
    const expected = [
      'USER:batches',
      'FC:call_same',
      'FCO:call_same',
      'FC:call_same',
      'DEV:LATE',
      'FCO:call_same',
      'ASST:batches',
    ]
    assert.deepEqual(labels, expected)
    const body = buildResponsesRequest({
      model: 'gpt-5.5',
      messages: [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:batches' }] },
        {
          role: 'assistant',
          source: { kind: 'model' },
          content: [{ type: 'tool-call', id: 'call_same', name: 'exec_command', arguments: '{"cmd":"echo one"}' }],
        },
        { role: 'tool', toolCallId: 'call_same', content: [{ type: 'text', text: execOutput('ONE') }] },
        {
          role: 'assistant',
          source: { kind: 'model' },
          content: [{ type: 'tool-call', id: 'call_same', name: 'exec_command', arguments: '{"cmd":"echo two"}' }],
        },
        { role: 'tool', toolCallId: 'call_same', content: [{ type: 'text', text: execOutput('TWO') }] },
        {
          role: 'user',
          source: { kind: 'codex-hook', form: 'instructions', toolUseId: 'call_same', placement: 'before-tool-output' },
          content: [{ type: 'text', text: 'DEV:LATE' }],
        },
        { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'ASST:batches' }] },
      ],
      tools: [],
    }, {})
    assert.deepEqual(wireLabels(body), expected)
  })
})

test('pending tool results for a reused call id are recorded in the later turn', async () => {
  const id = 'r3-hook-placement-pending-tool-result-reuse'
  const b = eventBuilder()
  const events = [
    b.append('system/message', { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.append('user/message', {
      id: 'u-one',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:one' }],
    }),
    b.append('step/start', { turn: 1, step: 1 }),
    b.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'a1',
        content: [{ type: 'tool-call', id: 'call_result_reuse', name: 'exec_command', arguments: '{"cmd":"echo one"}' }],
      },
      usage: USAGE_STEP_1,
    }),
    b.append('tool/call', { turn: 1, step: 1, callId: 'call_result_reuse', name: 'exec_command', arguments: '{"cmd":"echo one"}' }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: { id: 't1', role: 'tool', toolCallId: 'call_result_reuse', content: [{ type: 'text', text: execOutput('ONE') }] },
    }),
    b.append('step/end', { turn: 1, step: 1 }),
    b.append('step/start', { turn: 1, step: 2 }),
    b.append('assistant/message', {
      turn: 1,
      step: 2,
      message: { id: 'a2', content: [{ type: 'text', text: 'ASST:one' }] },
      usage: USAGE_STEP_2,
    }),
    b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
    b.append('turn/start', { turn: 2 }),
    b.append('user/message', {
      id: 'u-two',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:two' }],
    }),
    b.append('step/start', { turn: 2, step: 1 }),
    b.append('assistant/message', {
      turn: 2,
      step: 1,
      message: {
        id: 'a3',
        content: [{ type: 'tool-call', id: 'call_result_reuse', name: 'exec_command', arguments: '{"cmd":"echo two"}' }],
      },
      usage: USAGE_STEP_1,
    }),
    b.append('tool/call', { turn: 2, step: 1, callId: 'call_result_reuse', name: 'exec_command', arguments: '{"cmd":"echo two"}' }),
  ]
  await withFixture(id, async ({ dir, render }) => {
    const session = makeSession(id, dir, events)
    const { entries } = await render(session, {
      pendingToolResult: {
        callId: 'call_result_reuse',
        name: 'exec_command',
        arguments: { cmd: 'echo two' },
        output: execOutput('TWO'),
      },
    })
    const completed = entries.filter((entry) =>
      entry.type === 'event_msg'
      && entry.payload?.type === 'item_completed'
      && entry.payload?.item?.type === 'CommandExecution'
      && entry.payload.item.id === 'call_result_reuse')
    assert.deepEqual(completed.map((entry) => entry.payload.item.aggregated_output), ['ONE', 'TWO'])
  })
})

test('unanchored hook context is a barrier and anchored context keeps its source position after it', async () => {
  const id = 'r3-hook-placement-timeline'
  const b = eventBuilder()
  const events = [
    b.append('system/message', { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.append('user/message', {
      id: 'u-first',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:first' }],
    }),
    b.append('step/start', { turn: 1, step: 1 }),
    b.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'a1',
        content: [{ type: 'tool-call', id: 'call_plain', name: 'exec_command', arguments: '{"cmd":"echo plain"}' }],
      },
      usage: USAGE_STEP_1,
    }),
    b.append('tool/call', { turn: 1, step: 1, callId: 'call_plain', name: 'exec_command', arguments: '{"cmd":"echo plain"}' }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: { id: 't-plain', role: 'tool', toolCallId: 'call_plain', content: [{ type: 'text', text: execOutput('PLAIN') }] },
    }),
    b.append('step/end', { turn: 1, step: 1 }),
    b.append('step/start', { turn: 1, step: 2 }),
    b.append('user/message', {
      id: 'h-plain',
      role: 'user',
      source: { kind: 'codex-hook', form: 'instructions' },
      content: [{ type: 'text', text: 'DEV:PLAIN' }],
    }),
    b.append('user/message', {
      id: 'h-anchor',
      role: 'user',
      source: {
        kind: 'codex-hook',
        form: 'instructions',
        toolUseId: 'call_plain',
        placement: 'before-tool-output',
      },
      content: [{ type: 'text', text: 'DEV:ANCHOR' }],
    }),
    b.append('user/message', {
      id: 'u-second',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:second' }],
    }),
    b.append('assistant/message', {
      turn: 1,
      step: 2,
      message: { id: 'a2', content: [{ type: 'text', text: 'ASST:timeline' }] },
      usage: USAGE_STEP_2,
    }),
    b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  const firstUserEvent = events.find((event) => event.data?.id === 'u-first')
  const secondUserEvent = events.find((event) => event.data?.id === 'u-second')
  await withFixture(id, async ({ dir, render }) => {
    const before = JSON.stringify(events)
    const session = makeSession(id, dir, events)
    const { responseEntries, labels } = await render(session)
    assert.deepEqual(labels, [
      'USER:first',
      'FC:call_plain',
      'FCO:call_plain',
      'DEV:PLAIN',
      'DEV:ANCHOR',
      'USER:second',
      'ASST:timeline',
    ])
    assert.equal(JSON.stringify(events), before)
    const users = responseEntries.filter((entry) =>
      entry.payload?.type === 'message' && entry.payload?.role === 'user'
      && entry.payload.content?.[0]?.text?.startsWith('USER:'))
    assert.deepEqual(users.map((entry) => entry.payload.id), ['u-first', 'u-second'])
    assert.deepEqual(users.map((entry) => entry.payload.content[0].text), ['USER:first', 'USER:second'])
    assert.equal(
      users[0].payload.internal_chat_message_metadata_passthrough.create_time,
      firstUserEvent.time / 1000,
    )
    assert.equal(
      users[1].payload.internal_chat_message_metadata_passthrough.create_time,
      secondUserEvent.time / 1000,
    )
    const plain = hookItem(responseEntries, 'DEV:PLAIN')
    assert.ok(plain)
    assert.ok(!plain.payload.source)
    assert.deepEqual(
      plain.payload.internal_chat_message_metadata_passthrough.content_item_metadata,
      [HARNESS_HOOK],
    )
    const anchored = hookItem(responseEntries, 'DEV:ANCHOR')
    assert.ok(anchored)
    assert.equal(anchored.payload.id, 'msg_h-anchor')
  })
})

test('unflushed PostToolUse snapshot records CommandExecution without synthetic output or hook message and aligns after persistence', async () => {
  const id = 'r3-hook-placement-post-snapshot'
  const b = eventBuilder()
  const output = execOutput('POST')
  const events = [
    b.append('system/message', { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.append('user/message', {
      id: 'u-snapshot',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:snapshot' }],
    }),
    b.append('step/start', { turn: 1, step: 1 }),
    b.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'a1',
        content: [{ type: 'tool-call', id: 'call_post', name: 'exec_command', arguments: '{"cmd":"echo post"}' }],
      },
      usage: USAGE_STEP_1,
    }),
    b.append('tool/call', {
      turn: 1,
      step: 1,
      callId: 'call_post',
      name: 'exec_command',
      arguments: '{"cmd":"echo post"}',
    }),
  ]
  await withFixture(id, async ({ dir, render }) => {
    const session = makeSession(id, dir, events)
    const beforeSnapshot = JSON.stringify(events)
    const snapshot = await render(session, {
      pendingToolResult: {
        callId: 'call_post',
        name: 'exec_command',
        arguments: { cmd: 'echo post' },
        output,
      },
    })
    assert.deepEqual(snapshot.labels, ['USER:snapshot', 'FC:call_post'])
    assert.equal(JSON.stringify(events), beforeSnapshot)
    assert.equal(
      snapshot.items.some((item) =>
        item.type === 'function_call_output'
        || item.type === 'custom_tool_call_output'),
      false,
      'unflushed PostToolUse snapshot must not synthesize a tool output',
    )
    assert.equal(
      snapshot.items.some((item) => item.type === 'message' && item.role === 'developer'
        && item.content?.some?.((part) => String(part?.text ?? '').startsWith('DEV:'))),
      false,
      'unflushed PostToolUse snapshot must not contain the current hook message',
    )
    const completedCommands = snapshot.entries.filter((entry) =>
      entry.type === 'event_msg'
      && entry.payload?.type === 'item_completed'
      && entry.payload?.item?.type === 'CommandExecution'
      && entry.payload.item.id === 'call_post')
    assert.equal(completedCommands.length, 1)
    assert.equal(completedCommands[0].payload.item.aggregated_output, 'POST')

    const toolResultEvent = b.append('tool/result', {
      turn: 1,
      step: 1,
      message: { id: 't-post', role: 'tool', toolCallId: 'call_post', content: [{ type: 'text', text: output }] },
    })
    events.push(toolResultEvent)
    events.push(b.append('step/end', { turn: 1, step: 1 }))
    events.push(b.append('step/start', { turn: 1, step: 2 }))
    const hookEvent = b.append('user/message', {
      id: 'h-post-live',
      role: 'user',
      source: {
        kind: 'codex-hook',
        form: 'instructions',
        toolUseId: 'call_post',
        placement: 'before-tool-output',
      },
      content: [{ type: 'text', text: 'DEV:POST-LIVE' }],
    })
    events.push(hookEvent)
    events.push(b.append('assistant/message', {
      turn: 1,
      step: 2,
      message: { id: 'a2', content: [{ type: 'text', text: 'ASST:snapshot' }] },
      usage: USAGE_STEP_2,
    }))
    events.push(b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }))

    const beforePersisted = JSON.stringify(events)
    const persisted = await render(session)
    assert.deepEqual(persisted.labels, [
      'USER:snapshot',
      'FC:call_post',
      'DEV:POST-LIVE',
      'FCO:call_post',
      'ASST:snapshot',
    ])
    assert.equal(JSON.stringify(events), beforePersisted)
    const hookEntry = hookItem(persisted.responseEntries, 'DEV:POST-LIVE')
    assert.ok(hookEntry)
    assert.equal(hookEntry.timestamp, new Date(hookEvent.time).toISOString())
    assert.equal(
      hookEntry.payload.internal_chat_message_metadata_passthrough.create_time,
      hookEvent.time / 1000,
    )
    assert.equal(
      persisted.entries.filter((entry) =>
        entry.type === 'event_msg'
        && entry.payload?.type === 'item_completed'
        && entry.payload?.item?.type === 'CommandExecution').length,
      1,
    )
  })
})

test('unflushed PostToolUse snapshot for apply_patch records FileChange without output or hook message and aligns after persistence', async () => {
  const id = 'r3-hook-placement-custom-snapshot'
  const b = eventBuilder()
  const patchArguments = JSON.stringify({ input: PATCH_INPUT })
  const events = [
    b.append('system/message', { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.append('user/message', {
      id: 'u-custom-snapshot',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:custom-snapshot' }],
    }),
    b.append('step/start', { turn: 1, step: 1 }),
    b.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'a1',
        content: [{ type: 'tool-call', id: 'call_custom', name: 'apply_patch', arguments: patchArguments }],
      },
      usage: USAGE_STEP_1,
    }),
    b.append('tool/call', {
      turn: 1,
      step: 1,
      callId: 'call_custom',
      name: 'apply_patch',
      arguments: patchArguments,
    }),
  ]
  await withFixture(id, async ({ dir, render }) => {
    const session = makeSession(id, dir, events)
    const beforeSnapshot = JSON.stringify(events)
    const snapshot = await render(session, {
      pendingToolResult: {
        callId: 'call_custom',
        name: 'apply_patch',
        arguments: { input: PATCH_INPUT },
        output: 'Success.',
      },
    })
    assert.deepEqual(snapshot.labels, ['USER:custom-snapshot', 'CC:call_custom'])
    assert.equal(JSON.stringify(events), beforeSnapshot)
    assert.equal(
      snapshot.items.some((item) =>
        item.type === 'custom_tool_call_output' || item.type === 'function_call_output'),
      false,
    )
    assert.equal(
      snapshot.items.some((item) => item.type === 'message' && item.role === 'developer'
        && item.content?.some?.((part) => String(part?.text ?? '').startsWith('DEV:'))),
      false,
    )
    const completedChanges = snapshot.entries.filter((entry) =>
      entry.type === 'event_msg'
      && entry.payload?.type === 'item_completed'
      && entry.payload?.item?.type === 'FileChange'
      && entry.payload.item.id === 'call_custom')
    assert.equal(completedChanges.length, 1)
    assert.equal(completedChanges[0].payload.item.status, 'completed')

    events.push(b.append('tool/result', {
      turn: 1,
      step: 1,
      message: { id: 't-custom', role: 'tool', toolCallId: 'call_custom', content: [{ type: 'text', text: 'Success.' }] },
    }))
    events.push(b.append('step/end', { turn: 1, step: 1 }))
    events.push(b.append('step/start', { turn: 1, step: 2 }))
    const hookEvent = b.append('user/message', {
      id: 'h-custom-live',
      role: 'user',
      source: {
        kind: 'codex-hook',
        form: 'instructions',
        toolUseId: 'call_custom',
        placement: 'before-tool-output',
      },
      content: [{ type: 'text', text: 'DEV:CUSTOM-LIVE' }],
    })
    events.push(hookEvent)
    events.push(b.append('assistant/message', {
      turn: 1,
      step: 2,
      message: { id: 'a2', content: [{ type: 'text', text: 'ASST:custom-snapshot' }] },
      usage: USAGE_STEP_2,
    }))
    events.push(b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }))
    const persisted = await render(session)
    assert.deepEqual(persisted.labels, [
      'USER:custom-snapshot',
      'CC:call_custom',
      'DEV:CUSTOM-LIVE',
      'CCO:call_custom',
      'ASST:custom-snapshot',
    ])
    const hookEntry = hookItem(persisted.responseEntries, 'DEV:CUSTOM-LIVE')
    assert.ok(hookEntry)
    assert.equal(
      hookEntry.payload.internal_chat_message_metadata_passthrough.create_time,
      hookEvent.time / 1000,
    )
  })
})

test('anchored contexts never cross a compacted boundary while post-compaction unique anchors still align', async () => {
  const id = 'r3-hook-placement-compacted-boundary'
  const b = eventBuilder()
  const events = [
    b.append('system/message', { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
  ]
  const userPre = b.append('user/message', {
    id: 'u-pre-compact',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'USER:pre-compact' }],
  })
  events.push(userPre)
  events.push(b.append('step/start', { turn: 1, step: 1 }))
  const assistantPre = b.append('assistant/message', {
    turn: 1,
    step: 1,
    message: {
      id: 'a-pre-compact',
      content: [{ type: 'tool-call', id: 'call_before', name: 'exec_command', arguments: '{"cmd":"echo before"}' }],
    },
    usage: USAGE_STEP_1,
  })
  events.push(assistantPre)
  events.push(b.append('tool/call', {
    turn: 1,
    step: 1,
    callId: 'call_before',
    name: 'exec_command',
    arguments: '{"cmd":"echo before"}',
  }))
  events.push(b.append('tool/result', {
    turn: 1,
    step: 1,
    message: {
      id: 't-before',
      role: 'tool',
      toolCallId: 'call_before',
      content: [{ type: 'text', text: execOutput('BEFORE') }],
    },
  }))
  events.push(b.append('step/end', { turn: 1, step: 1 }))
  events.push(b.append('compaction/start', { compactionId: 'c-boundary' }))
  events.push(b.append('compaction/summary', {
    compactionId: 'c-boundary',
    summary: [{ type: 'text', text: 'SUMMARY-BOUNDARY' }],
    shadowedSeqs: [userPre.seq, assistantPre.seq],
  }))
  events.push(b.append('user/message', {
    id: 'cp-boundary',
    role: 'user',
    source: { kind: 'compact-checkpoint', compactionId: 'c-boundary' },
    content: [{ type: 'text', text: '<compacted-summary>SUMMARY-BOUNDARY</compacted-summary>' }],
  }, {
    surfaceOp: { op: 'replace', startSeq: userPre.seq, endSeq: assistantPre.seq },
  }))
  events.push(b.append('compaction/end', { compactionId: 'c-boundary' }))
  events.push(b.append('step/start', { turn: 1, step: 2 }))
  events.push(b.append('user/message', {
    id: 'h-cross-boundary',
    role: 'user',
    source: {
      kind: 'codex-hook',
      form: 'instructions',
      toolUseId: 'call_before',
      placement: 'before-tool-output',
    },
    content: [{ type: 'text', text: 'DEV:CROSS-BOUNDARY' }],
  }))
  events.push(b.append('assistant/message', {
    turn: 1,
    step: 2,
    message: {
      id: 'a-post-compact',
      content: [{ type: 'tool-call', id: 'call_after', name: 'exec_command', arguments: '{"cmd":"echo after"}' }],
    },
    usage: { inputTokens: 12, cacheReadTokens: 0, outputTokens: 3, reasoningTokens: 0, totalTokens: 15 },
  }))
  events.push(b.append('tool/call', {
    turn: 1,
    step: 2,
    callId: 'call_after',
    name: 'exec_command',
    arguments: '{"cmd":"echo after"}',
  }))
  events.push(b.append('tool/result', {
    turn: 1,
    step: 2,
    message: {
      id: 't-after',
      role: 'tool',
      toolCallId: 'call_after',
      content: [{ type: 'text', text: execOutput('AFTER') }],
    },
  }))
  events.push(b.append('step/end', { turn: 1, step: 2 }))
  events.push(b.append('step/start', { turn: 1, step: 3 }))
  events.push(b.append('user/message', {
    id: 'h-post-compact',
    role: 'user',
    source: {
      kind: 'codex-hook',
      form: 'instructions',
      toolUseId: 'call_after',
      placement: 'before-tool-output',
    },
    content: [{ type: 'text', text: 'DEV:POST-COMPACT' }],
  }))
  events.push(b.append('assistant/message', {
    turn: 1,
    step: 3,
    message: { id: 'a-final', content: [{ type: 'text', text: 'ASST:done' }] },
    usage: USAGE_STEP_2,
  }))
  events.push(b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }))

  await withFixture(id, async ({ dir, render }) => {
    const before = JSON.stringify(events)
    const session = makeSession(id, dir, events)
    const { entries, labels } = await render(session)
    assert.deepEqual(labels, [
      'USER:pre-compact',
      'FC:call_before',
      'FCO:call_before',
      'DEV:CROSS-BOUNDARY',
      'FC:call_after',
      'DEV:POST-COMPACT',
      'FCO:call_after',
      'ASST:done',
    ])
    assert.equal(JSON.stringify(events), before)
    const entryKinds = entries.map((entry) => entry.type)
    const compactedIndex = entries.findIndex((entry) => entry.type === 'compacted')
    assert.ok(compactedIndex >= 0, 'missing compacted record')
    const crossEntryIndex = entries.findIndex((entry) =>
      entry.type === 'response_item'
      && entry.payload?.type === 'message'
      && entry.payload.content?.[0]?.text === 'DEV:CROSS-BOUNDARY')
    const beforeOutputIndex = entries.findIndex((entry) =>
      entry.type === 'response_item'
      && entry.payload?.type === 'function_call_output'
      && entry.payload.call_id === 'call_before')
    const postEntryIndex = entries.findIndex((entry) =>
      entry.type === 'response_item'
      && entry.payload?.type === 'message'
      && entry.payload.content?.[0]?.text === 'DEV:POST-COMPACT')
    const afterOutputIndex = entries.findIndex((entry) =>
      entry.type === 'response_item'
      && entry.payload?.type === 'function_call_output'
      && entry.payload.call_id === 'call_after')
    assert.ok(beforeOutputIndex >= 0 && beforeOutputIndex < compactedIndex)
    assert.ok(compactedIndex < crossEntryIndex)
    assert.ok(crossEntryIndex < afterOutputIndex)
    assert.ok(postEntryIndex >= compactedIndex && postEntryIndex < afterOutputIndex)
    assert.equal(entryKinds.filter((kind) => kind === 'compacted').length, 1)
  })
})

test('native tool_search_output keeps its source position and is not treated as a before-tool-output anchor target', async () => {
  // Official Codex does not emit Pre/PostToolUse hook payloads for the
  // ToolSearch tool payload, and the request wire's anchored pass only
  // matches function/custom call outputs. Keep shadow ordering aligned with
  // the real request instead of moving only the shadow transcript.
  const id = 'r3-hook-placement-tool-search'
  const b = eventBuilder()
  const events = [
    b.append('system/message', { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.append('user/message', {
      id: 'u-tool-search',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:tool-search' }],
    }),
    b.append('step/start', { turn: 1, step: 1 }),
    b.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'a1',
        content: [{ type: 'tool-call', id: 'call_ts', name: 'tool_search', arguments: '{"query":"spawn_agent"}' }],
      },
      usage: USAGE_STEP_1,
    }),
    b.append('tool/call', {
      turn: 1,
      step: 1,
      callId: 'call_ts',
      name: 'tool_search',
      arguments: '{"query":"spawn_agent"}',
    }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: {
        id: 't-tool-search',
        role: 'tool',
        toolCallId: 'call_ts',
        content: [{ type: 'text', text: 'Available deferred tools: spawn_agent' }],
      },
    }),
    b.append('step/end', { turn: 1, step: 1 }),
    b.append('step/start', { turn: 1, step: 2 }),
    b.append('user/message', {
      id: 'h-tool-search',
      role: 'user',
      source: {
        kind: 'codex-hook',
        form: 'instructions',
        toolUseId: 'call_ts',
        placement: 'before-tool-output',
      },
      content: [{ type: 'text', text: 'DEV:TS-ANCHOR' }],
    }),
    b.append('assistant/message', {
      turn: 1,
      step: 2,
      message: { id: 'a2', content: [{ type: 'text', text: 'ASST:tool-search' }] },
      usage: USAGE_STEP_2,
    }),
    b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  await withFixture(id, async ({ dir, render }) => {
    const before = JSON.stringify(events)
    const session = makeSession(id, dir, events)
    const { items, responseEntries } = await render(session)
    assert.equal(JSON.stringify(events), before)

    const tsCall = items.find((item) => item.type === 'tool_search_call')
    const tsOutput = items.find((item) => item.type === 'tool_search_output')
    const hookEntry = hookItem(responseEntries, 'DEV:TS-ANCHOR')
    assert.ok(tsCall && tsOutput && hookEntry)
    assert.equal(tsCall.call_id, 'call_ts')
    assert.equal(tsOutput.call_id, 'call_ts')
    const tsCallIndex = responseEntries.findIndex((entry) => entry.payload === tsCall)
    const tsOutputIndex = responseEntries.findIndex((entry) => entry.payload === tsOutput)
    const hookIndex = responseEntries.indexOf(hookEntry)
    assert.ok(
      tsCallIndex < tsOutputIndex && tsOutputIndex < hookIndex,
      'shadow must keep the anchored context at its source position after tool_search_output',
    )

    const body = buildResponsesRequest({
      model: 'gpt-5.5',
      messages: [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:tool-search' }] },
        {
          role: 'assistant',
          source: { kind: 'model' },
          content: [{ type: 'tool-call', id: 'call_ts', name: 'tool_search', arguments: '{"query":"spawn_agent"}' }],
        },
        {
          role: 'tool',
          source: { kind: 'tool' },
          toolCallId: 'call_ts',
          content: [{ type: 'text', text: 'Available deferred tools: spawn_agent' }],
        },
        {
          role: 'user',
          source: {
            kind: 'codex-hook',
            form: 'instructions',
            toolUseId: 'call_ts',
            placement: 'before-tool-output',
          },
          content: [{ type: 'text', text: 'DEV:TS-ANCHOR' }],
        },
      ],
      tools: [],
    }, { ...CODEX_TRANSPORT_DEFAULTS })
    const wireOrder = body.input
      .map((item) => {
        if (item.type === 'tool_search_call' || item.type === 'tool_search_output') return item.type
        if (item.type === 'message' && item.content?.[0]?.text === 'DEV:TS-ANCHOR') return 'DEV'
        return undefined
      })
      .filter((label) => label !== undefined)
    assert.deepEqual(wireOrder, ['tool_search_call', 'tool_search_output', 'DEV'])
    const wireCall = body.input.find((item) => item.type === 'tool_search_call')
    const wireOutput = body.input.find((item) => item.type === 'tool_search_output')
    assert.equal(wireCall.call_id, 'call_ts')
    assert.equal(wireOutput.call_id, 'call_ts')
  })
})

test('partial batch outputs keep the whole contiguous shadow hook block in source order', async () => {
  for (const [resultCall, resultText, expected] of [
    ['call_A', 'A', ['FCO:call_A']],
    ['call_B', 'B', ['FCO:call_B']],
  ]) {
    const id = `r3-hook-placement-partial-${resultCall}`
    const b = eventBuilder()
    const events = [
      b.append('system/message', { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'SYS' }] } }),
      b.append('turn/start', { turn: 1 }),
      b.append('user/message', {
        id: 'u-partial',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'USER:partial' }],
      }),
      b.append('step/start', { turn: 1, step: 1 }),
      b.append('assistant/message', {
        turn: 1,
        step: 1,
        message: {
          id: 'a1',
          content: [
            { type: 'tool-call', id: 'call_A', name: 'exec_command', arguments: '{"cmd":"echo A"}' },
            { type: 'tool-call', id: 'call_B', name: 'exec_command', arguments: '{"cmd":"echo B"}' },
          ],
        },
        usage: { inputTokens: 12, cacheReadTokens: 0, outputTokens: 3, reasoningTokens: 0, totalTokens: 15 },
      }),
      b.append('tool/call', { turn: 1, step: 1, callId: 'call_A', name: 'exec_command', arguments: '{"cmd":"echo A"}' }),
      b.append('tool/call', { turn: 1, step: 1, callId: 'call_B', name: 'exec_command', arguments: '{"cmd":"echo B"}' }),
      b.append('tool/result', {
        turn: 1,
        step: 1,
        message: {
          id: `t-${resultCall}`,
          role: 'tool',
          toolCallId: resultCall,
          content: [{ type: 'text', text: execOutput(resultText) }],
        },
      }),
      b.append('step/end', { turn: 1, step: 1 }),
      b.append('step/start', { turn: 1, step: 2 }),
      b.append('user/message', anchoredHookMessage('DEV:ctxA', 'call_A')),
      b.append('user/message', anchoredHookMessage('DEV:ctxB', 'call_B')),
      b.append('assistant/message', {
        turn: 1,
        step: 2,
        message: { id: 'a2', content: [{ type: 'text', text: 'ASST:end' }] },
        usage: USAGE_STEP_2,
      }),
      b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]
    const expectedLabels = [
      'USER:partial',
      'FC:call_A',
      'FC:call_B',
      ...expected,
      'DEV:ctxA',
      'DEV:ctxB',
      'ASST:end',
    ]
    await withFixture(id, async ({ dir, render }) => {
      const session = makeSession(id, dir, events)
      const { labels } = await render(session)
      assert.deepEqual(labels, expectedLabels)
      const body = buildResponsesRequest({
        model: 'gpt-5.5',
        messages: [
          { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:partial' }] },
          {
            role: 'assistant',
            source: { kind: 'model' },
            content: [
              { type: 'tool-call', id: 'call_A', name: 'exec_command', arguments: '{"cmd":"echo A"}' },
              { type: 'tool-call', id: 'call_B', name: 'exec_command', arguments: '{"cmd":"echo B"}' },
            ],
          },
          { role: 'tool', toolCallId: resultCall, content: [{ type: 'text', text: execOutput(resultText) }] },
          anchoredHookMessage('DEV:ctxA', 'call_A'),
          anchoredHookMessage('DEV:ctxB', 'call_B'),
          { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'ASST:end' }] },
        ],
        tools: [],
      }, { ...CODEX_TRANSPORT_DEFAULTS })
      assert.deepEqual(wireLabels(body), expectedLabels)
    })
  }
})

test('a newer assistant tool batch is the only rebinding target for delayed shadow hooks', async () => {
  const id = 'r3-hook-placement-late-old-batch'
  const b = eventBuilder()
  const events = [
    b.append('system/message', { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.append('user/message', {
      id: 'u-old-batch',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:old-batch' }],
    }),
    b.append('step/start', { turn: 1, step: 1 }),
    b.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'a1',
        content: [{ type: 'tool-call', id: 'call_A', name: 'exec_command', arguments: '{"cmd":"echo A"}' }],
      },
      usage: USAGE_STEP_1,
    }),
    b.append('tool/call', { turn: 1, step: 1, callId: 'call_A', name: 'exec_command', arguments: '{"cmd":"echo A"}' }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: { id: 't-A', role: 'tool', toolCallId: 'call_A', content: [{ type: 'text', text: execOutput('A') }] },
    }),
    b.append('step/end', { turn: 1, step: 1 }),
    b.append('step/start', { turn: 1, step: 2 }),
    b.append('assistant/message', {
      turn: 1,
      step: 2,
      message: {
        id: 'a2',
        content: [{ type: 'tool-call', id: 'call_B', name: 'exec_command', arguments: '{"cmd":"echo B"}' }],
      },
      usage: USAGE_STEP_2,
    }),
    b.append('tool/call', { turn: 1, step: 2, callId: 'call_B', name: 'exec_command', arguments: '{"cmd":"echo B"}' }),
    b.append('tool/result', {
      turn: 1,
      step: 2,
      message: { id: 't-B', role: 'tool', toolCallId: 'call_B', content: [{ type: 'text', text: execOutput('B') }] },
    }),
    b.append('step/end', { turn: 1, step: 2 }),
    b.append('step/start', { turn: 1, step: 3 }),
    b.append('user/message', anchoredHookMessage('DEV:LATE-A', 'call_A')),
    b.append('assistant/message', {
      turn: 1,
      step: 3,
      message: { id: 'a3', content: [{ type: 'text', text: 'ASST:end' }] },
      usage: USAGE_STEP_2,
    }),
    b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  const expectedLabels = [
    'USER:old-batch',
    'FC:call_A',
    'FCO:call_A',
    'FC:call_B',
    'FCO:call_B',
    'DEV:LATE-A',
    'ASST:end',
  ]
  await withFixture(id, async ({ dir, render }) => {
    const session = makeSession(id, dir, events)
    const { labels } = await render(session)
    assert.deepEqual(labels, expectedLabels)
    const body = buildResponsesRequest({
      model: 'gpt-5.5',
      messages: [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:old-batch' }] },
        {
          role: 'assistant',
          source: { kind: 'model' },
          content: [{ type: 'tool-call', id: 'call_A', name: 'exec_command', arguments: '{"cmd":"echo A"}' }],
        },
        { role: 'tool', toolCallId: 'call_A', content: [{ type: 'text', text: execOutput('A') }] },
        {
          role: 'assistant',
          source: { kind: 'model' },
          content: [{ type: 'tool-call', id: 'call_B', name: 'exec_command', arguments: '{"cmd":"echo B"}' }],
        },
        { role: 'tool', toolCallId: 'call_B', content: [{ type: 'text', text: execOutput('B') }] },
        anchoredHookMessage('DEV:LATE-A', 'call_A'),
        { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'ASST:end' }] },
      ],
      tools: [],
    }, { ...CODEX_TRANSPORT_DEFAULTS })
    assert.deepEqual(wireLabels(body), expectedLabels)
  })
})

test('steer user input keeps following hooks in the preceding claim batch for shadow and wire', async () => {
  const id = 'r3-hook-placement-steer-batch'
  const b = eventBuilder()
  const events = [
    b.append('system/message', { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.append('user/message', {
      id: 'u-one',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:one' }],
    }),
    b.append('step/start', { turn: 1, step: 1 }),
    b.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'a1',
        content: [{ type: 'tool-call', id: 'call_steer', name: 'exec_command', arguments: '{"cmd":"echo s"}' }],
      },
      usage: USAGE_STEP_1,
    }),
    b.append('tool/call', { turn: 1, step: 1, callId: 'call_steer', name: 'exec_command', arguments: '{"cmd":"echo s"}' }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: {
        id: 't-steer',
        role: 'tool',
        toolCallId: 'call_steer',
        content: [{ type: 'text', text: execOutput('S') }],
      },
    }),
    b.append('step/end', { turn: 1, step: 1 }),
    b.append('step/start', { turn: 1, step: 2 }),
    b.append('user/message', {
      id: 'u-steer',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:steer' }],
    }),
    b.append('user/message', anchoredHookMessage('DEV:PRE', 'call_steer')),
    b.append('user/message', anchoredHookMessage('DEV:POST', 'call_steer')),
    b.append('assistant/message', {
      turn: 1,
      step: 2,
      message: { id: 'a2', content: [{ type: 'text', text: 'ASST:end' }] },
      usage: USAGE_STEP_2,
    }),
    b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  const expectedLabels = [
    'USER:one',
    'FC:call_steer',
    'DEV:PRE',
    'DEV:POST',
    'FCO:call_steer',
    'USER:steer',
    'ASST:end',
  ]
  await withFixture(id, async ({ dir, render }) => {
    const session = makeSession(id, dir, events)
    const { labels } = await render(session)
    assert.deepEqual(labels, expectedLabels)
    const body = buildResponsesRequest({
      model: 'gpt-5.5',
      messages: [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:one' }] },
        {
          role: 'assistant',
          source: { kind: 'model' },
          content: [{ type: 'tool-call', id: 'call_steer', name: 'exec_command', arguments: '{"cmd":"echo s"}' }],
        },
        { role: 'tool', toolCallId: 'call_steer', content: [{ type: 'text', text: execOutput('S') }] },
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:steer' }] },
        anchoredHookMessage('DEV:PRE', 'call_steer'),
        anchoredHookMessage('DEV:POST', 'call_steer'),
        { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'ASST:end' }] },
      ],
      tools: [],
    }, { ...CODEX_TRANSPORT_DEFAULTS })
    assert.deepEqual(wireLabels(body), expectedLabels)
  })
})

test('a new-turn assistant message prevents late shadow hooks from rebinding to the previous batch', async () => {
  const id = 'r3-hook-placement-new-turn-assistant'
  const b = eventBuilder()
  const events = [
    b.append('system/message', { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.append('user/message', {
      id: 'u-one',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:one' }],
    }),
    b.append('step/start', { turn: 1, step: 1 }),
    b.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'a1',
        content: [{ type: 'tool-call', id: 'call_old', name: 'exec_command', arguments: '{"cmd":"echo old"}' }],
      },
      usage: USAGE_STEP_1,
    }),
    b.append('tool/call', { turn: 1, step: 1, callId: 'call_old', name: 'exec_command', arguments: '{"cmd":"echo old"}' }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: { id: 't-old', role: 'tool', toolCallId: 'call_old', content: [{ type: 'text', text: execOutput('OLD') }] },
    }),
    b.append('step/end', { turn: 1, step: 1 }),
    b.append('step/start', { turn: 1, step: 2 }),
    b.append('assistant/message', {
      turn: 1,
      step: 2,
      message: { id: 'a2', content: [{ type: 'text', text: 'ASST:one' }] },
      usage: USAGE_STEP_2,
    }),
    b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
    b.append('turn/start', { turn: 2 }),
    b.append('user/message', {
      id: 'u-two',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:two' }],
    }),
    b.append('step/start', { turn: 2, step: 1 }),
    b.append('assistant/message', {
      turn: 2,
      step: 1,
      message: { id: 'a3', content: [{ type: 'text', text: 'ASST:two' }] },
      usage: USAGE_STEP_2,
    }),
    b.append('step/end', { turn: 2, step: 1 }),
    b.append('step/start', { turn: 2, step: 2 }),
    b.append('user/message', anchoredHookMessage('DEV:LATE-OLD', 'call_old')),
    b.append('assistant/message', {
      turn: 2,
      step: 2,
      message: { id: 'a4', content: [{ type: 'text', text: 'ASST:three' }] },
      usage: USAGE_STEP_2,
    }),
    b.append('turn/end', { turn: 2, reason: { kind: 'completed' } }),
  ]
  const expectedLabels = [
    'USER:one',
    'FC:call_old',
    'FCO:call_old',
    'ASST:one',
    'USER:two',
    'ASST:two',
    'DEV:LATE-OLD',
    'ASST:three',
  ]
  await withFixture(id, async ({ dir, render }) => {
    const session = makeSession(id, dir, events)
    const { labels } = await render(session)
    assert.deepEqual(labels, expectedLabels)
    const body = buildResponsesRequest({
      model: 'gpt-5.5',
      messages: [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:one' }] },
        {
          role: 'assistant',
          source: { kind: 'model' },
          content: [{ type: 'tool-call', id: 'call_old', name: 'exec_command', arguments: '{"cmd":"echo old"}' }],
        },
        { role: 'tool', toolCallId: 'call_old', content: [{ type: 'text', text: execOutput('OLD') }] },
        { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'ASST:one' }] },
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:two' }] },
        { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'ASST:two' }] },
        anchoredHookMessage('DEV:LATE-OLD', 'call_old'),
        { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'ASST:three' }] },
      ],
      tools: [],
    }, { ...CODEX_TRANSPORT_DEFAULTS })
    assert.deepEqual(wireLabels(body), expectedLabels)
  })
})

test('hook projection in shadow and wire does not cross an intervening non-hook developer message', async () => {
  const id = 'r3-hook-placement-non-hook-barrier'
  const b = eventBuilder()
  const events = [
    b.append('system/message', { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.append('user/message', {
      id: 'u-barrier',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:barrier' }],
    }),
    b.append('step/start', { turn: 1, step: 1 }),
    b.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'a1',
        content: [
          { type: 'tool-call', id: 'call_a', name: 'exec_command', arguments: '{"cmd":"echo a"}' },
          { type: 'tool-call', id: 'call_b', name: 'exec_command', arguments: '{"cmd":"echo b"}' },
        ],
      },
      usage: { inputTokens: 12, cacheReadTokens: 0, outputTokens: 3, reasoningTokens: 0, totalTokens: 15 },
    }),
    b.append('tool/call', { turn: 1, step: 1, callId: 'call_a', name: 'exec_command', arguments: '{"cmd":"echo a"}' }),
    b.append('tool/call', { turn: 1, step: 1, callId: 'call_b', name: 'exec_command', arguments: '{"cmd":"echo b"}' }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: { id: 't-a', role: 'tool', toolCallId: 'call_a', content: [{ type: 'text', text: execOutput('A') }] },
    }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: { id: 't-b', role: 'tool', toolCallId: 'call_b', content: [{ type: 'text', text: execOutput('B') }] },
    }),
    b.append('step/end', { turn: 1, step: 1 }),
    b.append('step/start', { turn: 1, step: 2 }),
    b.append('user/message', anchoredHookMessage('DEV:ctxA', 'call_a')),
    b.append('developer/message', {
      turn: 1,
      step: 2,
      message: { id: 'dev-ordinary', content: [{ type: 'text', text: 'ORDINARY' }] },
    }),
    b.append('user/message', anchoredHookMessage('DEV:ctxB', 'call_b')),
    b.append('assistant/message', {
      turn: 1,
      step: 2,
      message: { id: 'a2', content: [{ type: 'text', text: 'ASST:end' }] },
      usage: USAGE_STEP_2,
    }),
    b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  const expectedLabels = [
    'USER:barrier',
    'FC:call_a',
    'FC:call_b',
    'DEV:ctxA',
    'FCO:call_a',
    'FCO:call_b',
    'ORDINARY',
    'DEV:ctxB',
    'ASST:end',
  ]
  await withFixture(id, async ({ dir, render }) => {
    const session = makeSession(id, dir, events)
    const { labels } = await render(session)
    assert.deepEqual(labels, expectedLabels)
    const body = buildResponsesRequest({
      model: 'gpt-5.5',
      messages: [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:barrier' }] },
        {
          role: 'assistant',
          source: { kind: 'model' },
          content: [
            { type: 'tool-call', id: 'call_a', name: 'exec_command', arguments: '{"cmd":"echo a"}' },
            { type: 'tool-call', id: 'call_b', name: 'exec_command', arguments: '{"cmd":"echo b"}' },
          ],
        },
        { role: 'tool', toolCallId: 'call_a', content: [{ type: 'text', text: execOutput('A') }] },
        { role: 'tool', toolCallId: 'call_b', content: [{ type: 'text', text: execOutput('B') }] },
        anchoredHookMessage('DEV:ctxA', 'call_a'),
        ordinaryDeveloperMessage('ORDINARY'),
        anchoredHookMessage('DEV:ctxB', 'call_b'),
        { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'ASST:end' }] },
      ],
      tools: [],
    }, { ...CODEX_TRANSPORT_DEFAULTS })
    assert.deepEqual(wireLabels(body), expectedLabels)
  })
})

test('failed compaction keeps the current shadow tool batch available to following hooks', async () => {
  const id = 'r3-hook-placement-failed-compaction'
  const b = eventBuilder()
  const events = [
    b.append('system/message', { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.append('user/message', {
      id: 'u-fail-compact',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:fail-compact' }],
    }),
    b.append('step/start', { turn: 1, step: 1 }),
    b.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'a1',
        content: [{ type: 'tool-call', id: 'call_A', name: 'exec_command', arguments: '{"cmd":"echo A"}' }],
      },
      usage: USAGE_STEP_1,
    }),
    b.append('tool/call', { turn: 1, step: 1, callId: 'call_A', name: 'exec_command', arguments: '{"cmd":"echo A"}' }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: { id: 't-A', role: 'tool', toolCallId: 'call_A', content: [{ type: 'text', text: execOutput('A') }] },
    }),
    b.append('step/end', { turn: 1, step: 1 }),
    b.append('compaction/start', { compactionId: 'c-fail', turn: 1 }),
    b.append('compaction/end', { compactionId: 'c-fail', turn: 1, error: 'compaction failed' }),
    b.append('step/start', { turn: 1, step: 2 }),
    b.append('user/message', anchoredHookMessage('DEV:ctxA', 'call_A')),
    b.append('assistant/message', {
      turn: 1,
      step: 2,
      message: { id: 'a2', content: [{ type: 'text', text: 'ASST:end' }] },
      usage: USAGE_STEP_2,
    }),
    b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  await withFixture(id, async ({ dir, render }) => {
    const session = makeSession(id, dir, events)
    const { labels } = await render(session)
    assert.deepEqual(labels, [
      'USER:fail-compact',
      'FC:call_A',
      'DEV:ctxA',
      'FCO:call_A',
      'ASST:end',
    ])
  })
})

test('pending write_stdin results do not duplicate an already persisted original exec result', async () => {
  const id = 'r3-hook-placement-write-stdin-origin-reuse'
  const b = eventBuilder()
  const events = [
    b.append('system/message', { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.append('user/message', {
      id: 'u-one',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:one' }],
    }),
    b.append('step/start', { turn: 1, step: 1 }),
    b.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'a1',
        content: [{ type: 'tool-call', id: 'call_origin', name: 'exec_command', arguments: '{"cmd":"echo one"}' }],
      },
      usage: USAGE_STEP_1,
    }),
    b.append('tool/call', { turn: 1, step: 1, callId: 'call_origin', name: 'exec_command', arguments: '{"cmd":"echo one"}' }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: {
        id: 't-origin',
        role: 'tool',
        toolCallId: 'call_origin',
        content: [{ type: 'text', text: execOutput('ONE') }],
      },
    }),
    b.append('step/end', { turn: 1, step: 1 }),
    b.append('step/start', { turn: 1, step: 2 }),
    b.append('assistant/message', {
      turn: 1,
      step: 2,
      message: { id: 'a2', content: [{ type: 'text', text: 'ASST:one' }] },
      usage: USAGE_STEP_2,
    }),
    b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
    b.append('turn/start', { turn: 2 }),
    b.append('user/message', {
      id: 'u-two',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:two' }],
    }),
    b.append('step/start', { turn: 2, step: 1 }),
    b.append('assistant/message', {
      turn: 2,
      step: 1,
      message: {
        id: 'a3',
        content: [{
          type: 'tool-call',
          id: 'call_write',
          name: 'write_stdin',
          arguments: '{"session_id":7}',
        }],
      },
      usage: USAGE_STEP_1,
    }),
    b.append('tool/call', {
      turn: 2,
      step: 1,
      callId: 'call_write',
      name: 'write_stdin',
      arguments: '{"session_id":7}',
    }),
  ]
  await withFixture(id, async ({ dir, render }) => {
    const session = makeSession(id, dir, events)
    const { entries } = await render(session, {
      pendingToolResult: {
        callId: 'call_origin',
        name: 'exec_command',
        arguments: { cmd: 'echo two' },
        output: execOutput('TWO'),
      },
    })
    const completed = entries.filter((entry) =>
      entry.type === 'event_msg'
      && entry.payload?.type === 'item_completed'
      && entry.payload?.item?.type === 'CommandExecution'
      && entry.payload.item.id === 'call_origin')
    assert.deepEqual(completed.map((entry) => entry.payload.item.aggregated_output), ['ONE'])
  })
})

test('cross-turn user input does not rebind delayed hooks to an aborted previous turn batch', async () => {
  const id = 'r3-hook-placement-cross-turn-aborted'
  const b = eventBuilder()
  const hookMessage = { ...anchoredHookMessage('DEV:LATE-A', 'call_A'), id: 'h-late' }
  const events = [
    b.append('system/message', { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.append('user/message', {
      id: 'u-one',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:one' }],
    }),
    b.append('step/start', { turn: 1, step: 1 }),
    b.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'a1',
        content: [{ type: 'tool-call', id: 'call_A', name: 'exec_command', arguments: '{"cmd":"echo A"}' }],
      },
      usage: USAGE_STEP_1,
    }),
    b.append('tool/call', { turn: 1, step: 1, callId: 'call_A', name: 'exec_command', arguments: '{"cmd":"echo A"}' }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: { id: 't-A', role: 'tool', toolCallId: 'call_A', content: [{ type: 'text', text: execOutput('A') }] },
    }),
    b.append('step/end', { turn: 1, step: 1 }),
    b.append('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } }),
    b.append('turn/start', { turn: 2 }),
    b.append('user/message', {
      id: 'u-two',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:two' }],
    }),
    b.append('step/start', { turn: 2, step: 1 }),
    b.append('user/message', hookMessage),
    b.append('assistant/message', {
      turn: 2,
      step: 1,
      message: { id: 'a2', content: [{ type: 'text', text: 'ASST:end' }] },
      usage: USAGE_STEP_2,
    }),
    b.append('turn/end', { turn: 2, reason: { kind: 'completed' } }),
  ]
  const expectedLabels = [
    'USER:one',
    'FC:call_A',
    'FCO:call_A',
    'USER:two',
    'DEV:LATE-A',
    'ASST:end',
  ]
  await withFixture(id, async ({ dir, render }) => {
    const session = makeSession(id, dir, events)
    const { labels } = await render(session)
    assert.deepEqual(labels, expectedLabels)
    const body = buildResponsesRequest({
      model: 'gpt-5.5',
      sessionId: id,
      messages: [
        { id: 'u-one', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:one' }] },
        {
          id: 'a1',
          role: 'assistant',
          source: { kind: 'model' },
          content: [{ type: 'tool-call', id: 'call_A', name: 'exec_command', arguments: '{"cmd":"echo A"}' }],
        },
        { role: 'tool', toolCallId: 'call_A', content: [{ type: 'text', text: execOutput('A') }] },
        { id: 'u-two', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:two' }] },
        hookMessage,
        { id: 'a2', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'ASST:end' }] },
      ],
      tools: [],
    }, { ...CODEX_TRANSPORT_DEFAULTS, __sessionTurnEvents: events })
    assert.deepEqual(wireLabels(body), expectedLabels)
  })
})

test('steer keeps following hooks bound when synthetic codex-skills or codex-context messages intervene', async () => {
  for (const [kind, syntheticMessage, expectedLabels] of [
    [
      'codex-skills',
      {
        id: 'synth-1',
        role: 'user',
        source: { kind: 'codex-skills' },
        content: [{ type: 'text', text: 'SKILLS' }],
      },
      [
        'USER:one',
        'FC:call_steer',
        'DEV:PRE',
        'DEV:POST',
        'FCO:call_steer',
        'USER:steer',
        'ASST:end',
      ],
    ],
    [
      'codex-context',
      {
        id: 'synth-1',
        role: 'user',
        source: { kind: 'codex-context' },
        content: [{ type: 'text', text: 'USER:ctx' }],
      },
      [
        'USER:one',
        'FC:call_steer',
        'DEV:PRE',
        'DEV:POST',
        'FCO:call_steer',
        'USER:steer',
        'USER:ctx',
        'ASST:end',
      ],
    ],
  ]) {
    const id = `r3-hook-placement-steer-synthetic-${kind}`
    const b = eventBuilder()
    const events = [
      b.append('system/message', { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'SYS' }] } }),
      b.append('turn/start', { turn: 1 }),
      b.append('user/message', {
        id: 'u-one',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'USER:one' }],
      }),
      b.append('step/start', { turn: 1, step: 1 }),
      b.append('assistant/message', {
        turn: 1,
        step: 1,
        message: {
          id: 'a1',
          content: [{ type: 'tool-call', id: 'call_steer', name: 'exec_command', arguments: '{"cmd":"echo s"}' }],
        },
        usage: USAGE_STEP_1,
      }),
      b.append('tool/call', { turn: 1, step: 1, callId: 'call_steer', name: 'exec_command', arguments: '{"cmd":"echo s"}' }),
      b.append('tool/result', {
        turn: 1,
        step: 1,
        message: {
          id: 't-steer',
          role: 'tool',
          toolCallId: 'call_steer',
          content: [{ type: 'text', text: execOutput('S') }],
        },
      }),
      b.append('step/end', { turn: 1, step: 1 }),
      b.append('step/start', { turn: 1, step: 2 }),
      b.append('user/message', {
        id: 'u-steer',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'USER:steer' }],
      }),
      b.append('user/message', syntheticMessage),
      b.append('user/message', { ...anchoredHookMessage('DEV:PRE', 'call_steer'), id: 'h-pre' }),
      b.append('user/message', { ...anchoredHookMessage('DEV:POST', 'call_steer'), id: 'h-post' }),
      b.append('assistant/message', {
        turn: 1,
        step: 2,
        message: { id: 'a2', content: [{ type: 'text', text: 'ASST:end' }] },
        usage: USAGE_STEP_2,
      }),
      b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]
    await withFixture(id, async ({ dir, render }) => {
      const session = makeSession(id, dir, events)
      const { labels } = await render(session)
      assert.deepEqual(labels, expectedLabels, kind)
      const body = buildResponsesRequest({
        model: 'gpt-5.5',
        sessionId: id,
        messages: [
          { id: 'u-one', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:one' }] },
          {
            id: 'a1',
            role: 'assistant',
            source: { kind: 'model' },
            content: [{ type: 'tool-call', id: 'call_steer', name: 'exec_command', arguments: '{"cmd":"echo s"}' }],
          },
          { role: 'tool', toolCallId: 'call_steer', content: [{ type: 'text', text: execOutput('S') }] },
          { id: 'u-steer', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:steer' }] },
          syntheticMessage,
          { ...anchoredHookMessage('DEV:PRE', 'call_steer'), id: 'h-pre' },
          { ...anchoredHookMessage('DEV:POST', 'call_steer'), id: 'h-post' },
          { id: 'a2', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'ASST:end' }] },
        ],
        tools: [],
      }, { ...CODEX_TRANSPORT_DEFAULTS, __sessionTurnEvents: events })
      assert.deepEqual(wireLabels(body), expectedLabels, kind)
    })
  }
})

test('hook prompt messages are barriers and anchored hooks never cross them', async () => {
  const id = 'r3-hook-placement-hook-prompt-barrier'
  const b = eventBuilder()
  const hookPromptMessage = {
    id: 'h-prompt',
    role: 'user',
    source: {
      kind: 'codex-hook-prompt',
      form: 'instructions',
      fragments: [{ prompt: 'prompt-body', hookRunId: 'stop:0:test' }],
    },
    content: [{ type: 'text', text: 'prompt-body' }],
  }
  const hookMessage = { ...anchoredHookMessage('DEV:H-B', 'call_B'), id: 'h-b' }
  const events = [
    b.append('system/message', { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.append('user/message', {
      id: 'u-prompt',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:prompt' }],
    }),
    b.append('step/start', { turn: 1, step: 1 }),
    b.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'a1',
        content: [
          { type: 'tool-call', id: 'call_A', name: 'exec_command', arguments: '{"cmd":"echo A"}' },
          { type: 'tool-call', id: 'call_B', name: 'exec_command', arguments: '{"cmd":"echo B"}' },
        ],
      },
      usage: { inputTokens: 12, cacheReadTokens: 0, outputTokens: 3, reasoningTokens: 0, totalTokens: 15 },
    }),
    b.append('tool/call', { turn: 1, step: 1, callId: 'call_A', name: 'exec_command', arguments: '{"cmd":"echo A"}' }),
    b.append('tool/call', { turn: 1, step: 1, callId: 'call_B', name: 'exec_command', arguments: '{"cmd":"echo B"}' }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: { id: 't-A', role: 'tool', toolCallId: 'call_A', content: [{ type: 'text', text: execOutput('A') }] },
    }),
    b.append('step/end', { turn: 1, step: 1 }),
    b.append('step/start', { turn: 1, step: 2 }),
    b.append('user/message', hookPromptMessage),
    b.append('user/message', hookMessage),
    b.append('tool/result', {
      turn: 1,
      step: 2,
      message: { id: 't-B', role: 'tool', toolCallId: 'call_B', content: [{ type: 'text', text: execOutput('B') }] },
    }),
    b.append('assistant/message', {
      turn: 1,
      step: 2,
      message: { id: 'a2', content: [{ type: 'text', text: 'ASST:end' }] },
      usage: USAGE_STEP_2,
    }),
    b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  const expectedLabels = [
    'USER:prompt',
    'FC:call_A',
    'FC:call_B',
    'FCO:call_A',
    'PROMPT',
    'DEV:H-B',
    'FCO:call_B',
    'ASST:end',
  ]
  await withFixture(id, async ({ dir, render }) => {
    const session = makeSession(id, dir, events)
    const { labels } = await render(session)
    assert.deepEqual(labels, expectedLabels)
    const body = buildResponsesRequest({
      model: 'gpt-5.5',
      sessionId: id,
      messages: [
        { id: 'u-prompt', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:prompt' }] },
        {
          id: 'a1',
          role: 'assistant',
          source: { kind: 'model' },
          content: [
            { type: 'tool-call', id: 'call_A', name: 'exec_command', arguments: '{"cmd":"echo A"}' },
            { type: 'tool-call', id: 'call_B', name: 'exec_command', arguments: '{"cmd":"echo B"}' },
          ],
        },
        { role: 'tool', toolCallId: 'call_A', content: [{ type: 'text', text: execOutput('A') }] },
        hookPromptMessage,
        hookMessage,
        { role: 'tool', toolCallId: 'call_B', content: [{ type: 'text', text: execOutput('B') }] },
        { id: 'a2', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'ASST:end' }] },
      ],
      tools: [],
    }, { ...CODEX_TRANSPORT_DEFAULTS, __sessionTurnEvents: events })
    assert.deepEqual(wireLabels(body), expectedLabels)
  })
})

test('unanchored codex-hook messages are barriers and anchored hooks never cross them', async () => {
  const id = 'r3-hook-placement-unanchored-hook-barrier'
  const b = eventBuilder()
  const unanchoredMessage = {
    id: 'h-plain',
    role: 'user',
    source: { kind: 'codex-hook', form: 'instructions' },
    content: [{ type: 'text', text: 'DEV:PLAIN' }],
  }
  const hookMessage = { ...anchoredHookMessage('DEV:H-B', 'call_B'), id: 'h-b' }
  const events = [
    b.append('system/message', { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'SYS' }] } }),
    b.append('turn/start', { turn: 1 }),
    b.append('user/message', {
      id: 'u-unanchored',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'USER:unanchored' }],
    }),
    b.append('step/start', { turn: 1, step: 1 }),
    b.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'a1',
        content: [
          { type: 'tool-call', id: 'call_A', name: 'exec_command', arguments: '{"cmd":"echo A"}' },
          { type: 'tool-call', id: 'call_B', name: 'exec_command', arguments: '{"cmd":"echo B"}' },
        ],
      },
      usage: { inputTokens: 12, cacheReadTokens: 0, outputTokens: 3, reasoningTokens: 0, totalTokens: 15 },
    }),
    b.append('tool/call', { turn: 1, step: 1, callId: 'call_A', name: 'exec_command', arguments: '{"cmd":"echo A"}' }),
    b.append('tool/call', { turn: 1, step: 1, callId: 'call_B', name: 'exec_command', arguments: '{"cmd":"echo B"}' }),
    b.append('tool/result', {
      turn: 1,
      step: 1,
      message: { id: 't-A', role: 'tool', toolCallId: 'call_A', content: [{ type: 'text', text: execOutput('A') }] },
    }),
    b.append('step/end', { turn: 1, step: 1 }),
    b.append('step/start', { turn: 1, step: 2 }),
    b.append('user/message', unanchoredMessage),
    b.append('user/message', hookMessage),
    b.append('tool/result', {
      turn: 1,
      step: 2,
      message: { id: 't-B', role: 'tool', toolCallId: 'call_B', content: [{ type: 'text', text: execOutput('B') }] },
    }),
    b.append('assistant/message', {
      turn: 1,
      step: 2,
      message: { id: 'a2', content: [{ type: 'text', text: 'ASST:end' }] },
      usage: USAGE_STEP_2,
    }),
    b.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  const expectedLabels = [
    'USER:unanchored',
    'FC:call_A',
    'FC:call_B',
    'FCO:call_A',
    'DEV:PLAIN',
    'DEV:H-B',
    'FCO:call_B',
    'ASST:end',
  ]
  await withFixture(id, async ({ dir, render }) => {
    const session = makeSession(id, dir, events)
    const { labels } = await render(session)
    assert.deepEqual(labels, expectedLabels)
    const body = buildResponsesRequest({
      model: 'gpt-5.5',
      sessionId: id,
      messages: [
        { id: 'u-unanchored', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER:unanchored' }] },
        {
          id: 'a1',
          role: 'assistant',
          source: { kind: 'model' },
          content: [
            { type: 'tool-call', id: 'call_A', name: 'exec_command', arguments: '{"cmd":"echo A"}' },
            { type: 'tool-call', id: 'call_B', name: 'exec_command', arguments: '{"cmd":"echo B"}' },
          ],
        },
        { role: 'tool', toolCallId: 'call_A', content: [{ type: 'text', text: execOutput('A') }] },
        unanchoredMessage,
        hookMessage,
        { role: 'tool', toolCallId: 'call_B', content: [{ type: 'text', text: execOutput('B') }] },
        { id: 'a2', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'ASST:end' }] },
      ],
      tools: [],
    }, { ...CODEX_TRANSPORT_DEFAULTS, __sessionTurnEvents: events })
    assert.deepEqual(wireLabels(body), expectedLabels)
  })
})
