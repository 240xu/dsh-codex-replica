import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerTools } from '../src/tools.js'
import {
  registerBridgeCatalogOptions,
  resetPresetTransportConfig,
} from '../src/preset-config.js'
import {
  resetTokenBudgetRuntime,
  setTokenBudgetRuntimeConfig,
  setTokenBudgetRuntimeRawConfig,
} from '../src/token-budget-runtime.js'
import { normalizeTokenBudgetConfig } from '../src/token-budget.js'
import { resetMcpServerInstructions } from '../src/mcp-state.js'

function tokenBudgetCatalog(slug, { contextWindow = 200000, autoCompactLimit = 180000 } = {}) {
  return {
    models: [{
      slug,
      display_name: slug,
      context_window: contextWindow,
      max_context_window: contextWindow,
      auto_compact_token_limit: autoCompactLimit,
      supported_reasoning_levels: [{ effort: 'medium' }],
      default_reasoning_level: 'medium',
      model_messages: { token_budget: { enabled: true } },
    }],
  }
}

function catalogWithoutBudget(slug) {
  return {
    models: [{
      slug,
      display_name: slug,
      context_window: 200000,
      max_context_window: 200000,
      auto_compact_token_limit: 180000,
      supported_reasoning_levels: [{ effort: 'medium' }],
      default_reasoning_level: 'medium',
      model_messages: {},
    }],
  }
}

function catalogTokenBudgetDisabled(slug, tokenBudget = null) {
  const catalog = catalogWithoutBudget(slug)
  catalog.models[0].model_messages.token_budget = tokenBudget
  return catalog
}

function makeToolsHarness({ cwd, services = {} } = {}) {
  const tools = new Map()
  const listeners = new Map()
  const context = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return {
          dispose() {
            if (tools.get(definition.name) === definition) tools.delete(definition.name)
          },
        }
      },
      getAll() { return [...tools.values()] },
      get(name) { return tools.get(name) },
    },
    get(name) { return services[name] },
    on(event, handler) {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
      return () => {
        const current = listeners.get(event) ?? []
        listeners.set(event, current.filter((entry) => entry !== handler))
      }
    },
    effect(callback) {
      const dispose = callback()
      return () => { if (typeof dispose === 'function') dispose() }
    },
    workingDirectory: { async ensure() { return cwd }, host() { return undefined } },
  }
  const emit = (event) => {
    for (const handler of [...(listeners.get(event) ?? [])]) handler()
  }
  return { ctx: context, tools, listeners, emit, services }
}

function tokenBudgetToolNames(tools) {
  return [...tools.keys()].filter((name) => name === 'new_context' || name === 'get_context_remaining').sort()
}

function makeAgent({ id, provider, model, cwd }) {
  return {
    id,
    model: { current: () => ({ provider, model }) },
    session: {
      id,
      header: { id, cwd, origin: 'user', agentPreset: 'codex' },
      snapshotEvents: () => [],
      requestHeader: () => ({ config: { provider, model } }),
    },
  }
}

test('R14 explicit tokenBudget:false in row config beats global runtime config and catalogs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'r14-tb-disable-'))
  try {
    resetPresetTransportConfig()
    resetTokenBudgetRuntime()
    resetMcpServerInstructions()
    setTokenBudgetRuntimeConfig(normalizeTokenBudgetConfig({ enabled: true }))
    setTokenBudgetRuntimeRawConfig({
      tokenBudget: { enabled: true },
      codexHome: join(dir, 'codex-home'),
    })
    const { ctx, tools } = makeToolsHarness({ cwd: dir })
    const dispose = registerTools(ctx, {
      includeDshSkills: false,
      tools: {},
      codexHome: join(dir, 'codex-home'),
      modelCatalogJson: tokenBudgetCatalog('gpt-6.3-astra'),
      tokenBudget: false,
    })
    try {
      assert.deepEqual(tokenBudgetToolNames(tools), [])
    } finally {
      await dispose?.()
    }
  } finally {
    resetPresetTransportConfig()
    resetTokenBudgetRuntime()
    await rm(dir, { recursive: true, force: true })
  }
})

test('R14 late provider binding registration enables context tools on adapter update', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'r14-tb-late-'))
  let disposeBinding
  try {
    resetPresetTransportConfig()
    resetTokenBudgetRuntime()
    resetMcpServerInstructions()
    const meter = { measure: () => ({ surfaceTokens: 1000, totalTokens: 1000 }) }
    const harness = makeToolsHarness({ cwd: dir, services: { tokenMeter: meter } })
    const dispose = registerTools(harness.ctx, {
      includeDshSkills: false,
      tools: {},
      codexHome: join(dir, 'codex-home'),
      modelCatalogJson: catalogWithoutBudget('late-unbudgeted-model'),
    })
    try {
      assert.deepEqual(tokenBudgetToolNames(harness.tools), [])
      // Provider list/adapters changed without any budget-enabled binding yet:
      // default configs must not expose the tools.
      harness.services.llm = { listProviders: () => [{ id: 'late-other-provider', name: 'Other' }] }
      harness.emit('llm/adapters-updated')
      assert.deepEqual(tokenBudgetToolNames(harness.tools), [])

      disposeBinding = registerBridgeCatalogOptions('late-provider', {
        modelCatalogJson: tokenBudgetCatalog('late-bound-model', { contextWindow: 300000, autoCompactLimit: 270000 }),
      })
      harness.services.llm = { listProviders: () => [{ id: 'late-provider', name: 'Late' }] }
      harness.emit('llm/adapters-updated')

      assert.deepEqual(tokenBudgetToolNames(harness.tools), ['get_context_remaining', 'new_context'])
      const remaining = await harness.tools.get('get_context_remaining').execute({}, {
        agent: makeAgent({
          id: 'r14-late-agent',
          provider: 'late-provider',
          model: 'late-bound-model',
          cwd: dir,
        }),
        signal: undefined,
      })
      assert.deepEqual(remaining, { tokens_left: 269000 })
    } finally {
      await dispose?.()
    }
  } finally {
    disposeBinding?.()
    resetPresetTransportConfig()
    resetTokenBudgetRuntime()
    await rm(dir, { recursive: true, force: true })
  }
})

test('R14 explicit tokenBudget:false still wins after a late budget-enabled binding registers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'r14-tb-late-disable-'))
  let disposeBinding
  try {
    resetPresetTransportConfig()
    resetTokenBudgetRuntime()
    resetMcpServerInstructions()
    setTokenBudgetRuntimeConfig(normalizeTokenBudgetConfig({ enabled: true }))
    setTokenBudgetRuntimeRawConfig({
      tokenBudget: { enabled: true },
      codexHome: join(dir, 'codex-home'),
    })
    const harness = makeToolsHarness({ cwd: dir })
    const dispose = registerTools(harness.ctx, {
      includeDshSkills: false,
      tools: {},
      codexHome: join(dir, 'codex-home'),
      tokenBudget: false,
    })
    try {
      disposeBinding = registerBridgeCatalogOptions('late-disabled-provider', {
        modelCatalogJson: tokenBudgetCatalog('late-disabled-model'),
      })
      harness.services.llm = {
        listProviders: () => [{ id: 'late-disabled-provider', name: 'Late Disabled' }],
      }
      harness.emit('llm/adapters-updated')
      assert.deepEqual(tokenBudgetToolNames(harness.tools), [])
    } finally {
      await dispose?.()
    }
  } finally {
    disposeBinding?.()
    resetPresetTransportConfig()
    resetTokenBudgetRuntime()
    await rm(dir, { recursive: true, force: true })
  }
})

test('R14 per-exec binding catalog disabling token_budget returns null instead of global budget', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'r14-tb-perexec-off-'))
  let disposeDisabled
  let disposeMissing
  try {
    resetPresetTransportConfig()
    resetTokenBudgetRuntime()
    resetMcpServerInstructions()
    const meter = { measure: () => ({ surfaceTokens: 1000, totalTokens: 1000 }) }
    disposeDisabled = registerBridgeCatalogOptions('r14-binding-null', {
      modelCatalogJson: catalogTokenBudgetDisabled('binding-null-model', null),
    })
    disposeMissing = registerBridgeCatalogOptions('r14-binding-missing', {
      modelCatalogJson: catalogWithoutBudget('binding-missing-model'),
    })
    const llm = {
      listProviders: () => [
        { id: 'r14-binding-null', name: 'Binding Null' },
        { id: 'r14-binding-missing', name: 'Binding Missing' },
      ],
    }
    const harness = makeToolsHarness({ cwd: dir, services: { tokenMeter: meter, llm } })
    const dispose = registerTools(harness.ctx, {
      includeDshSkills: false,
      tools: {},
      codexHome: join(dir, 'codex-home'),
      modelCatalogJson: tokenBudgetCatalog('global-budget-model'),
    })
    try {
      assert.deepEqual(tokenBudgetToolNames(harness.tools), ['get_context_remaining', 'new_context'])

      // Another row / preset-wide runtime budget must not leak into a
      // per-exec binding catalog that disables token_budget.
      setTokenBudgetRuntimeConfig(normalizeTokenBudgetConfig({ enabled: true }))
      setTokenBudgetRuntimeRawConfig({
        tokenBudget: { enabled: true },
        codexHome: join(dir, 'codex-home'),
      })

      const disabled = await harness.tools.get('get_context_remaining').execute({}, {
        agent: makeAgent({
          id: 'r14-perexec-null',
          provider: 'r14-binding-null',
          model: 'binding-null-model',
          cwd: dir,
        }),
        signal: undefined,
      })
      assert.deepEqual(disabled, { tokens_left: null })

      const missing = await harness.tools.get('get_context_remaining').execute({}, {
        agent: makeAgent({
          id: 'r14-perexec-missing',
          provider: 'r14-binding-missing',
          model: 'binding-missing-model',
          cwd: dir,
        }),
        signal: undefined,
      })
      assert.deepEqual(missing, { tokens_left: null })

      // Without a per-exec binding the preset catalog + global runtime budget
      // still resolve as before.
      const fallback = await harness.tools.get('get_context_remaining').execute({}, {
        agent: makeAgent({
          id: 'r14-no-binding',
          provider: 'r14-unbound-provider',
          model: 'global-budget-model',
          cwd: dir,
        }),
        signal: undefined,
      })
      assert.deepEqual(fallback, { tokens_left: 179000 })
    } finally {
      await dispose?.()
    }
  } finally {
    disposeDisabled?.()
    disposeMissing?.()
    resetPresetTransportConfig()
    resetTokenBudgetRuntime()
    await rm(dir, { recursive: true, force: true })
  }
})
