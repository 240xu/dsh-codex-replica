import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildModelSwitchBlocks, makeModelSwitchMessage, MODEL_SWITCH_SOURCE_KIND } from '../src/model-switch.js'
import { loadGpt6Assets, classicInstructionsText } from '../src/model-profiles.js'
import { applyCodexTransportDefaults, buildResponsesRequest } from '../src/responses-transport.js'

test('classic model switch renders the official <model_switch> developer fragment', () => {
  const blocks = buildModelSwitchBlocks({
    previousModel: 'gpt-5.5',
    currentModel: 'gpt-5.5-alt',
    currentEffort: 'medium',
  })
  assert.equal(blocks.length, 1)
  assert.equal(
    blocks[0],
    `<model_switch>\nThe user was previously using a different model. Please continue the conversation according to the following instructions:\n\n${classicInstructionsText(false)}\n</model_switch>`,
  )
  assert.equal(blocks[0].length, 21454)
  assert.deepEqual(buildModelSwitchBlocks({ previousModel: 'gpt-5.5', currentModel: 'gpt-5.5' }), [])
  const message = makeModelSwitchMessage(blocks, 'switch-1')
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, MODEL_SWITCH_SOURCE_KIND)
  assert.deepEqual(message.content, [{ type: 'text', text: blocks[0] }])
})

test('Responses Lite model switch appends model instructions, role, and mode fragments', () => {
  const blocks = buildModelSwitchBlocks({
    previousModel: 'gpt-6.2-sol',
    currentModel: 'gpt-6.3-astra',
    previousEffort: 'low',
    currentEffort: 'low',
  })
  const current = loadGpt6Assets('gpt-6.3-astra')
  assert.equal(blocks.length, 3)
  assert.equal(
    blocks[0],
    `<model_instructions>\nThe current model is gpt-6.3-astra.\nThe following instructions replace the previous base instructions:\n\n${current.instructions}\n</model_instructions>`,
  )
  assert.equal(blocks[0].length, 18288)
  assert.equal(blocks[1], current.roleRoot)
  assert.equal(blocks[1].length, 2160)
  assert.equal(blocks[2], current.modeExplicit)
  assert.equal(blocks[2].length, 271)
})

test('context plugin persists a model-switch message and skips it after compaction', async () => {
  const { registerContext } = await import('../src/context.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-model-switch-ctx-'))
  try {
    await mkdir(join(dir, '.git'))
    const listeners = []
    const ctx = {
      on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
      workingDirectory: { async ensure() { return dir } },
    }
    const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
    registerContext(ctx, state)
    const events = [
      { type: 'user/message', data: { source: { kind: 'codex-context' }, content: [{ type: 'text', text: '<environment_context>' }] } },
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'old' }] } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'ok' }] } } },
    ]
    const agent = {
      id: 'switch-agent',
      session: {
        header: { id: 'switch-agent', cwd: dir },
        snapshotEvents: () => events,
        requestHeader: () => ({ config: { provider: 'codex-replica', model: 'gpt-5.5', reasoningEffort: 'medium' } }),
      },
    }
    const user = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'continue' }] }
    const run = async (selection, sessionEvents) => {
      agent.session.snapshotEvents = () => sessionEvents
      return listeners[0](
        { agent, messages: [], modelSelection: selection, signal: undefined },
        async () => ({ kind: 'enter', messages: [user] }),
      )
    }
    const switched = await run({ provider: 'codex-replica', model: 'gpt-5.5-alt', reasoningEffort: 'medium' }, events)
    const switchMessage = switched.messages.find((message) => message.source?.kind === MODEL_SWITCH_SOURCE_KIND)
    assert.ok(switchMessage)
    assert.match(switchMessage.content[0].text, /^<model_switch>/)

    // After compaction the context re-injection branch owns the window and
    // must not append a model-switch diff.
    const compactedEvents = [
      ...events,
      { type: 'user/message', data: { source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: '<compacted-summary>' }] } },
    ]
    const afterCompaction = await run({ provider: 'codex-replica', model: 'gpt-5.5-alt', reasoningEffort: 'medium' }, compactedEvents)
    assert.equal(afterCompaction.messages.some((message) => message.source?.kind === MODEL_SWITCH_SOURCE_KIND), false)
    assert.equal(afterCompaction.messages[0].source.kind, 'codex-context')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Responses transport preserves the window base instructions and emits model-switch developer items', () => {
  const config = applyCodexTransportDefaults({})
  const systemText = classicInstructionsText(false)
  const request = buildResponsesRequest({
    model: 'gpt-6.3-astra',
    messages: [
      { role: 'system', content: [{ type: 'text', text: systemText }] },
      { role: 'user', source: { kind: 'codex-context' }, content: [{ type: 'text', text: '<environment_context>\n</environment_context>' }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      makeModelSwitchMessage(buildModelSwitchBlocks({
        previousModel: 'gpt-6.2-sol',
        currentModel: 'gpt-6.3-astra',
        previousEffort: 'low',
        currentEffort: 'low',
      }), 'switch-msg'),
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'second' }] },
    ],
  }, {
    ...config,
    skillsInstructions: false,
    toolsContext: false,
    __permissionText: 'permissions',
    __windowBaseModel: 'gpt-6.2-sol',
    __windowBaseEffort: 'low',
  })
  const messages = request.input.filter((item) => item.type === 'message')
  const developerTexts = messages.filter((item) => item.role === 'developer').map((item) => item.content.map((part) => part.text).join('\n'))
  assert.equal(developerTexts[0], loadGpt6Assets('gpt-6.2-sol').instructions)
  assert.equal(developerTexts.some((text) => text.includes(loadGpt6Assets('gpt-6.2-sol').roleRoot)), true)
  assert.equal(developerTexts.some((text) => text.startsWith('<model_instructions>')), true)
  assert.equal(developerTexts.includes(loadGpt6Assets('gpt-6.3-astra').roleRoot), true)
  assert.equal(developerTexts.includes(loadGpt6Assets('gpt-6.3-astra').modeExplicit), true)
  assert.equal(messages.at(-1).content[0].text, 'second')
})

test('compaction requests honor the resolved selected/model-switch effort override', () => {
  const config = applyCodexTransportDefaults({})
  const base = {
    model: 'gpt-5.5',
    purpose: 'compaction',
    reasoningEffort: 'medium',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'compact' }] }],
  }
  const high = buildResponsesRequest(base, {
    ...config,
    __compactionEffort: 'high',
    skillsInstructions: false,
    toolsContext: false,
    __permissionText: 'permissions',
  })
  assert.equal(high.reasoning.effort, 'high')
  const fallback = buildResponsesRequest(base, {
    ...config,
    skillsInstructions: false,
    toolsContext: false,
    __permissionText: 'permissions',
  })
  assert.equal(fallback.reasoning.effort, 'medium')
})
