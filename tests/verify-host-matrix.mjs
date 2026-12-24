// Offline matrix verification through an installed DSH LlmRuntime.
// Usage: node tests/verify-host-matrix.mjs <absolute path to @deepseek-ai/dsh-llm/lib/index.js>
// Run under an empty environment with an isolated temporary HOME.

import './helpers/isolated-env.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'

const deny = (name) => () => { throw new Error(`network disabled: ${name}`) }
net.Socket.prototype.connect = deny('net.Socket.connect')
net.connect = net.createConnection = deny('net.connect')
tls.connect = deny('tls.connect')
http.request = http.get = deny('http.request')
https.request = https.get = deny('https.request')
dns.lookup = deny('dns.lookup')
for (const name of ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveTxt']) {
  if (typeof dns[name] === 'function') dns[name] = deny(`dns.${name}`)
}
globalThis.fetch = async () => { throw new Error('network disabled: fetch') }
globalThis.WebSocket = class WebSocketBlocked { constructor() { throw new Error('network disabled: WebSocket') } }

const hostEntry = process.argv[2]
if (typeof hostEntry !== 'string' || !isAbsolute(hostEntry)) {
  console.error('usage: node tests/verify-host-matrix.mjs <absolute path to @deepseek-ai/dsh-llm/lib/index.js>')
  process.exit(2)
}

const { LlmAdapter, LlmRuntime } = await import(process.argv[2])
const hostRequire = createRequire(hostEntry)
const { Context } = await import(hostRequire.resolve('@deepseek-ai/cordis'))
const { createCodexResponsesAdapter } = await import('../src/responses-transport.js')
const { resetPresetTransportConfig, setPresetTransportConfig } = await import('../src/preset-config.js')
const asset = JSON.parse(readFileSync(new URL('../assets/model-profiles.json', import.meta.url), 'utf8'))
const modelNames = Object.keys(asset.models)
assert.equal(modelNames.length, 15, 'assets/model-profiles.json must define 15 models')

const PROVIDER = 'codex-replica-matrix'
const UPSTREAM = 'openai-codex'
const ENDPOINT = 'https://chatgpt.com/backend-api/codex/responses'
const AUTH = Object.freeze({ access: 'matrix-access-token', accountId: 'matrix-account', fedramp: false })
const PROXY = new URL('http://127.0.0.1:9')
const OFFICIAL_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']
const MESSAGES = [{
  role: 'user',
  source: { kind: 'user' },
  content: [{ type: 'text', text: 'matrix ping' }],
}]
const SSE_EVENTS = [
  { type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', content: [] } },
  { type: 'response.output_text.delta', output_index: 0, delta: 'ok' },
  { type: 'response.output_item.done', output_index: 0, item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }], status: 'completed' } },
  { type: 'response.completed', response: { id: 'matrix-response', status: 'completed', output: [] } },
]

function sseResponse() {
  return new Response(SSE_EVENTS.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

class MockUpstreamAdapter extends LlmAdapter {
  async resolveModel(provider, model) {
    return {
      provider,
      id: model,
      name: `Upstream ${model}`,
      description: 'synthetic upstream',
      context: { contextWindow: 999 },
      inputModalities: ['text'],
      reasoning: {
        efforts: [
          { id: 'low', name: 'Low' },
          { id: 'high', name: 'High' },
          { id: 'turbo', name: 'Turbo' },
        ],
        defaultEffort: 'turbo',
      },
    }
  }

  async *stream() {
    throw new Error('mock upstream must never be dispatched')
  }
}

const catalog = (models) => ({ models })
const effortsFor = (profile) => profile.supportedReasoningEfforts.map((entry) => ({
  effort: entry.effort,
  ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
}))

function expectedBodyReasoning(profile, effort) {
  const reasoning = {}
  if (effort !== undefined) reasoning.effort = effort
  if (profile.defaultReasoningSummary !== undefined
    && profile.defaultReasoningSummary !== 'none'
    && profile.supportsReasoningSummaryParameter !== false) {
    reasoning.summary = profile.defaultReasoningSummary
  }
  if (profile.useResponsesLite === true) reasoning.context = 'all_turns'
  return reasoning
}

function scenariosFor(model, profile) {
  const levels = [...profile.supportedReasoningLevels]
  const efforts = effortsFor(profile)
  const fullEntry = (defaultLevel) => ({
    slug: model,
    supported_reasoning_levels: efforts,
    default_reasoning_level: defaultLevel,
  })
  const missingKnown = OFFICIAL_EFFORTS.find((effort) => !levels.includes(effort))
  const knownInvalid = ['turbo', ...(missingKnown === undefined ? [] : [missingKnown])]
  return [
    {
      name: 'bundled',
      expectedEfforts: levels,
      expectedDefault: profile.defaultReasoningLevel,
      explicitEffort: 'high',
      invalidEfforts: knownInvalid,
    },
    {
      name: 'full-catalog',
      config: { modelCatalogJson: catalog([fullEntry('high')]) },
      expectedEfforts: levels,
      expectedDefault: 'high',
      explicitEffort: 'low',
      invalidEfforts: knownInvalid,
    },
    {
      name: 'empty-list',
      config: { modelCatalogJson: catalog([{ slug: model, supported_reasoning_levels: [], default_reasoning_level: 'low' }]) },
      expectedEfforts: [],
      expectedDefault: undefined,
      invalidEfforts: ['high', 'low'],
    },
    {
      name: 'high-only',
      config: { modelCatalogJson: catalog([{ slug: model, supported_reasoning_levels: [{ effort: 'high' }], default_reasoning_level: 'low' }]) },
      expectedEfforts: ['high'],
      expectedDefault: undefined,
      explicitEffort: 'high',
      invalidEfforts: ['low', 'turbo'],
    },
    {
      name: 'no-default',
      config: { modelCatalogJson: catalog([fullEntry(null)]) },
      expectedEfforts: levels,
      expectedDefault: undefined,
      explicitEffort: 'high',
      invalidEfforts: knownInvalid,
    },
    {
      name: 'binding-over-preset',
      presetCatalog: catalog([{ slug: model, supported_reasoning_levels: [], default_reasoning_level: 'low' }]),
      config: { modelCatalogJson: catalog([fullEntry('low')]), reasoningEffort: 'high' },
      expectedEfforts: levels,
      expectedDefault: 'high',
      explicitEffort: 'low',
      invalidEfforts: knownInvalid,
    },
  ]
}

async function dispatch(prepared, effort, model, profile, calls, label) {
  const before = calls.length
  const chunks = []
  for await (const chunk of prepared.stream({ ...prepared.config, messages: MESSAGES })) chunks.push(chunk)
  const finish = chunks.find((chunk) => chunk.type === 'finish')
  assert.equal(finish?.reason?.kind, 'stop', `${label}: finish=${JSON.stringify(finish?.reason)}`)
  assert.equal(calls.length, before + 1, `${label}: expected one mocked fetch, got ${calls.length - before}`)
  const call = calls.at(-1)
  assert.equal(call.url, ENDPOINT, `${label}: endpoint`)
  assert.equal(call.headers.Authorization, `Bearer ${AUTH.access}`, `${label}: auth header`)
  assert.equal(call.headers['chatgpt-account-id'], AUTH.accountId, `${label}: account header`)
  assert.equal(call.headers['x-openai-internal-codex-responses-lite'] === 'true', profile.useResponsesLite === true, `${label}: lite header`)
  assert.equal(call.body.model, model, `${label}: body model`)
  assert.deepEqual(call.body.reasoning, expectedBodyReasoning(profile, effort), `${label}: body.reasoning`)
}

async function runGroup(model, profile, scenario) {
  resetPresetTransportConfig()
  if (scenario.presetCatalog !== undefined) setPresetTransportConfig({ modelCatalogJson: scenario.presetCatalog })
  const ctx = new Context()
  const runtime = new LlmRuntime(ctx)
  const calls = []
  const label = `${model} × ${scenario.name}`
  let handle
  try {
    runtime.registerAdapter([UPSTREAM], new MockUpstreamAdapter())
    const adapter = createCodexResponsesAdapter(ctx, {
      provider: PROVIDER,
      upstreamProvider: UPSTREAM,
      auth: 'subscription',
      baseURL: 'https://chatgpt.com/backend-api',
      ...scenario.config,
      __subscriptionAuth: AUTH,
      __proxy: PROXY,
      __fetch: async (url, init) => {
        calls.push({ url: String(url), headers: { ...init.headers }, body: JSON.parse(init.body) })
        return sseResponse()
      },
    })
    handle = runtime.registerAdapter([PROVIDER], adapter)

    const info = await runtime.resolveModelInfo(PROVIDER, model)
    assert.equal(info.provider, PROVIDER, `${label}: resolveModelInfo provider`)
    assert.equal(info.id, model, `${label}: resolveModelInfo id`)
    assert.equal(info.name, `Upstream ${model}`, `${label}: upstream display name retained`)
    assert.deepEqual(info.inputModalities, profile.inputModalities, `${label}: inputModalities`)
    assert.deepEqual(info.context, { contextWindow: profile.contextWindow }, `${label}: contextWindow`)
    if (scenario.expectedEfforts.length === 0) {
      assert.equal(info.reasoning, undefined, `${label}: empty list exposes no reasoning metadata`)
    } else {
      assert.ok(info.reasoning, `${label}: reasoning metadata missing`)
      assert.deepEqual(info.reasoning.efforts.map((effort) => effort.id), scenario.expectedEfforts, `${label}: effort ids`)
      assert.equal(info.reasoning.defaultEffort, scenario.expectedDefault, `${label}: defaultEffort`)
      assert.equal(Object.hasOwn(info.reasoning, 'defaultEffort'), scenario.expectedDefault !== undefined, `${label}: defaultEffort presence`)
      for (const effort of info.reasoning.efforts) assert.ok(effort.name.length > 0, `${label}: effort name`)
    }

    const prepared = await runtime.prepareCall({ provider: PROVIDER, model })
    assert.equal(prepared.config.provider, PROVIDER, `${label}: prepared provider`)
    assert.equal(prepared.config.model, model, `${label}: prepared model`)
    assert.equal(prepared.config.reasoningEffort, scenario.expectedDefault, `${label}: prepared default effort`)
    assert.equal(
      prepared.adapterDefaults.reasoningEffort,
      scenario.expectedDefault === undefined ? undefined : true,
      `${label}: adapterDefaults`,
    )
    await dispatch(prepared, scenario.expectedDefault, model, profile, calls, `${label} no-effort`)

    if (scenario.explicitEffort !== undefined) {
      const explicit = await runtime.prepareCall({ provider: PROVIDER, model, reasoningEffort: scenario.explicitEffort })
      assert.equal(explicit.config.reasoningEffort, scenario.explicitEffort, `${label}: explicit effort admitted`)
      assert.equal(explicit.adapterDefaults.reasoningEffort, undefined, `${label}: explicit effort not defaulted`)
      await dispatch(explicit, scenario.explicitEffort, model, profile, calls, `${label} explicit-${scenario.explicitEffort}`)
    }

    for (const effort of scenario.invalidEfforts) {
      const before = calls.length
      let error
      try {
        await runtime.prepareCall({ provider: PROVIDER, model, reasoningEffort: effort })
      } catch (caught) {
        error = caught
      }
      assert.ok(error, `${label}: expected invalid effort "${effort}" to be rejected`)
      assert.equal(error.code, 'UNSUPPORTED_REASONING_EFFORT', `${label}: invalid effort "${effort}" code`)
      assert.equal(calls.length, before, `${label}: invalid effort "${effort}" must not dispatch`)
    }
  } finally {
    try { handle?.() } catch { /* adapter already disposed */ }
    resetPresetTransportConfig()
  }
}

async function runPresetSwitchRegression() {
  resetPresetTransportConfig()
  const model = 'gpt-6.3-astra'
  const profile = asset.models[model]
  const presetA = catalog([{
    slug: model,
    supported_reasoning_levels: effortsFor(profile),
    default_reasoning_level: 'high',
  }])
  const presetB = catalog([{
    slug: model,
    supported_reasoning_levels: [{ effort: 'low' }],
    default_reasoning_level: 'low',
  }])
  setPresetTransportConfig({ modelCatalogJson: presetA })
  const ctx = new Context()
  const runtime = new LlmRuntime(ctx)
  const calls = []
  let handle
  try {
    runtime.registerAdapter([UPSTREAM], new MockUpstreamAdapter())
    const adapter = createCodexResponsesAdapter(ctx, {
      provider: PROVIDER,
      upstreamProvider: UPSTREAM,
      auth: 'subscription',
      baseURL: 'https://chatgpt.com/backend-api',
      __subscriptionAuth: AUTH,
      __proxy: PROXY,
      __fetch: async (url, init) => {
        calls.push({ url: String(url), headers: { ...init.headers }, body: JSON.parse(init.body) })
        return sseResponse()
      },
    })
    handle = runtime.registerAdapter([PROVIDER], adapter)
    const prepared = await runtime.prepareCall({ provider: PROVIDER, model })
    assert.equal(prepared.config.reasoningEffort, 'high', 'preset-switch: prepared default high')
    setPresetTransportConfig({ modelCatalogJson: presetB })
    await dispatch(prepared, 'high', model, profile, calls, 'preset-switch prepared')
    const after = await runtime.resolveModelInfo(PROVIDER, model)
    assert.deepEqual(after.reasoning?.efforts.map((effort) => effort.id), ['low'], 'preset-switch: new preset active')
    assert.equal(after.reasoning?.defaultEffort, 'low', 'preset-switch: new preset default')
  } finally {
    try { handle?.() } catch { /* adapter already disposed */ }
    resetPresetTransportConfig()
  }
}

let passed = 0
let failed = 0
for (const model of modelNames) {
  const profile = asset.models[model]
  for (const scenario of scenariosFor(model, profile)) {
    try {
      await runGroup(model, profile, scenario)
      passed += 1
    } catch (error) {
      failed += 1
      console.error(`FAIL ${model} × ${scenario.name}: ${error.message}`)
    }
  }
}

let regressionFailed = 0
if (failed === 0) {
  try {
    await runPresetSwitchRegression()
  } catch (error) {
    regressionFailed += 1
    console.error(`FAIL preset-switch regression: ${error.message}`)
  }
}

if (failed > 0 || regressionFailed > 0) {
  console.error(`matrix ${passed}/90 passed, ${failed} failed; preset-switch regression failed=${regressionFailed}`)
  process.exitCode = 1
} else {
  console.log(`matrix 90/90 passed; preset-switch regression 1/1 passed`)
}
