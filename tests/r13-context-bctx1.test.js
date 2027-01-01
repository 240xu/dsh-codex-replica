import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerTools } from '../src/tools.js'
import {
  registerBridgeCatalogOptions,
  resetPresetTransportConfig,
} from '../src/preset-config.js'
import { resetTokenBudgetRuntime } from '../src/token-budget-runtime.js'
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

function makeToolsHarness({ cwd, services = {} } = {}) {
  const tools = new Map()
  const ctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return { dispose() { tools.delete(definition.name) } }
      },
      getAll() { return [...tools.values()] },
      get(name) { return tools.get(name) },
    },
    get(name) { return services[name] },
    on() { return () => {} },
    effect(callback) {
      const dispose = callback()
      return () => { if (typeof dispose === 'function') dispose() }
    },
    workingDirectory: { async ensure() { return cwd }, host() { return undefined } },
  }
  return { ctx, tools }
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

test('B-CTX-1 catalog-only token_budget registers new_context/get_context_remaining and resolves remaining from the catalog', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'r13-ctx1-catalogpath-'))
  try {
    const catalogFile = join(dir, 'catalog.json')
    await writeFile(catalogFile, JSON.stringify(tokenBudgetCatalog('r13-tb-minimal')), 'utf8')
    resetPresetTransportConfig()
    resetTokenBudgetRuntime()
    resetMcpServerInstructions()
    const meter = { measure: () => ({ surfaceTokens: 1000, totalTokens: 1000 }) }
    const { ctx, tools } = makeToolsHarness({ cwd: dir, services: { tokenMeter: meter } })
    const dispose = registerTools(ctx, {
      includeDshSkills: false,
      tools: {},
      codexHome: join(dir, 'missing-codex-home'),
      catalogPath: catalogFile,
    })
    try {
      assert.deepEqual(tokenBudgetToolNames(tools), ['get_context_remaining', 'new_context'])
      const remaining = await tools.get('get_context_remaining').execute({}, {
        agent: makeAgent({ id: 'r13-ctx1-agent', provider: 'r13-stock', model: 'r13-tb-minimal', cwd: dir }),
        signal: undefined,
      })
      assert.deepEqual(remaining, { tokens_left: 179000 })
    } finally {
      await dispose?.()
    }
  } finally {
    resetPresetTransportConfig()
    resetTokenBudgetRuntime()
    await rm(dir, { recursive: true, force: true })
  }
})

test('B-CTX-1 preset modelCatalogJson token_budget override registers the tools and explicit disable still wins', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'r13-ctx1-json-'))
  try {
    const catalog = tokenBudgetCatalog('gpt-6.3-astra', { contextWindow: 400000, autoCompactLimit: 380000 })
    resetPresetTransportConfig()
    resetTokenBudgetRuntime()
    resetMcpServerInstructions()
    const enabled = makeToolsHarness({ cwd: dir })
    const disposeEnabled = registerTools(enabled.ctx, {
      includeDshSkills: false,
      tools: {},
      codexHome: join(dir, 'codex-home'),
      modelCatalogJson: catalog,
    })
    try {
      assert.deepEqual(tokenBudgetToolNames(enabled.tools), ['get_context_remaining', 'new_context'])
    } finally {
      await disposeEnabled?.()
    }

    const disabled = makeToolsHarness({ cwd: dir })
    const disposeDisabled = registerTools(disabled.ctx, {
      includeDshSkills: false,
      tools: {},
      codexHome: join(dir, 'codex-home'),
      modelCatalogJson: catalog,
      tokenBudget: false,
    })
    try {
      assert.deepEqual(tokenBudgetToolNames(disabled.tools), [])
    } finally {
      await disposeDisabled?.()
    }
  } finally {
    resetPresetTransportConfig()
    resetTokenBudgetRuntime()
    await rm(dir, { recursive: true, force: true })
  }
})

test('B-CTX-1 known bridge binding catalogs enable tool registration and get_context_remaining resolves per exec provider', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'r13-ctx1-binding-'))
  const presetCatalog = join(dir, 'preset-catalog.json')
  let disposeBinding
  try {
    await writeFile(presetCatalog, JSON.stringify(tokenBudgetCatalog('bound-model')), 'utf8')
    resetPresetTransportConfig()
    resetTokenBudgetRuntime()
    resetMcpServerInstructions()
    disposeBinding = registerBridgeCatalogOptions('r13-binding-provider', {
      modelCatalogJson: tokenBudgetCatalog('bound-model', { contextWindow: 300000, autoCompactLimit: 270000 }),
    })
    const meter = { measure: () => ({ surfaceTokens: 1000, totalTokens: 1000 }) }
    const llm = { listProviders: () => [{ id: 'r13-binding-provider', name: 'Codex Replica Test' }] }
    const { ctx, tools } = makeToolsHarness({ cwd: dir, services: { tokenMeter: meter, llm } })
    const dispose = registerTools(ctx, {
      includeDshSkills: false,
      tools: {},
      codexHome: join(dir, 'codex-home'),
      catalogPath: presetCatalog,
    })
    try {
      assert.deepEqual(tokenBudgetToolNames(tools), ['get_context_remaining', 'new_context'])
      const remaining = await tools.get('get_context_remaining').execute({}, {
        agent: makeAgent({
          id: 'r13-ctx1-binding-agent',
          provider: 'r13-binding-provider',
          model: 'bound-model',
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
