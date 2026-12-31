import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile, utimes } from 'node:fs/promises'
import { join } from 'node:path'
import { apply as applyPreset } from '../index.js'
import { performTokenBudgetReset } from '../src/context.js'
import {
  registerBridgeCatalogOptions,
  resetPresetTransportConfig,
  setPresetTransportConfig,
  effectiveCatalogOptions,
  effectiveHooksConfig,
  presetConfigOverrides,
} from '../src/preset-config.js'
import {
  resetCustomModelCatalogCache,
  snapshotModelCatalog,
  customModelCatalog,
} from '../src/model-catalog.js'
import {
  resetTokenBudgetRuntime,
  setTokenBudgetRuntimePolicy,
} from '../src/token-budget-runtime.js'
import { normalizeCompactionPolicyConfig } from '../src/compaction-policy.js'
import { resolveTranscriptPath, runCompactionHook } from '../src/hooks.js'
import { forgetShadowTranscript } from '../src/hook-rollout.js'
import * as mp from '../src/model-profiles.js'
import { isolatedTestEnv } from './helpers/isolated-env.js'

const FIXED_TIME = new Date(1_700_000_000_000)

function tokenBudgetCatalog() {
  return {
    models: [{
      slug: 'r11-custom-tb',
      display_name: 'r11-custom-tb',
      context_window: 100000,
      max_context_window: 100000,
      auto_compact_token_limit: 80000,
      comp_hash: 'R11TB',
      supported_reasoning_levels: [{ effort: 'medium' }],
      default_reasoning_level: 'medium',
      model_messages: {
        token_budget: { enabled: true, use_history_notes_extension: true, reminder_threshold_tokens: 1234 },
      },
    }],
  }
}

function templateCatalog(tag, slug = 'gpt-5.5') {
  return {
    models: [{
      slug,
      display_name: slug,
      supported_reasoning_levels: [{ effort: 'high' }],
      default_reasoning_level: 'high',
      model_messages: { instructions_template: `${tag}_TEMPLATE` },
      comp_hash: `${tag}HASH`.slice(0, 8),
    }],
  }
}

function makePresetHost(root) {
  const cwd = join(root, 'project')
  const handlers = new Map()
  const sessions = new Map()
  const agents = new Map()
  const sharedGet = (name) => {
    if (name === 'sessions') return { get: (id) => sessions.get(String(id)) }
    if (name === 'agents') return { get: (id) => agents.get(String(id)), list: () => [...agents.values()] }
    return undefined
  }
  return {
    cwd,
    handlers,
    sessions,
    agents,
    apply(config = {}) {
      const ctx = {
        tools: { register() { return { dispose() {} } }, getAll() { return [] }, get() { return undefined } },
        get: sharedGet,
        on(name, fn) {
          if (!handlers.has(name)) handlers.set(name, [])
          handlers.get(name).push(fn)
          return () => {}
        },
        effect(fn) { return fn() },
        workingDirectory: { async ensure() { return cwd } },
      }
      applyPreset(ctx, {
        hooks: false,
        hooksEnabled: false,
        includeDshSkills: false,
        environmentTimezone: 'UTC',
        enableUpdatePlan: false,
        ...config,
      })
    },
  }
}

function makeAgent(provider, model) {
  const session = {
    id: `s-${Math.random().toString(36).slice(2)}`,
    header: { id: 's', cwd: '/tmp', origin: 'user' },
    snapshotEvents: () => [],
    deriveMessages: () => [],
    toolHistory: () => [],
    surface: { contentGeneration: 0, nodes: [], replaceGeneration: 0 },
    requestHeader: () => ({ config: { provider, model, reasoningEffort: 'medium' }, adapterDefaults: {} }),
    requestContext: () => ({ provider }),
    append(event) { return { seq: 0, ...event } },
  }
  return {
    id: `a-${session.id}`,
    session,
    model: { current: () => ({ provider, model, reasoningEffort: 'medium' }) },
  }
}

async function runPreStep(host, agent, selection) {
  const message = {
    id: `u-${Math.random().toString(36).slice(2)}`,
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'hello' }],
  }
  let decision = { kind: 'enter', messages: [message] }
  for (const handler of host.handlers.get('agent/pre-step') ?? []) {
    decision = await handler({
      agent,
      messages: [message],
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
      modelSelection: selection,
    }, async () => decision)
  }
  return decision.messages
}

function applyCompactionPolicyLikeProduction() {
  const policy = normalizeCompactionPolicyConfig({})
  const initialHooks = effectiveHooksConfig({})
  const policyCatalogOptions = effectiveCatalogOptions(initialHooks)
  if (Object.keys(policyCatalogOptions).length > 0) policy.catalogOptions = policyCatalogOptions
  setTokenBudgetRuntimePolicy(policy)
}

function makeShadowEnv(dir) {
  return {
    cwd: dir,
    policy: { mode: 'read-only', workspaceRoot: dir, approval: 'ask' },
    environmentTimezone: 'UTC',
    hookOutputDir: join(dir, 'hook-outputs'),
  }
}

function makeShadowSession(id, dir, provider = 'r11-hook-provider') {
  return {
    id,
    header: { id, cwd: dir, origin: 'user', model: 'gpt-5.5' },
    requestHeader: () => ({ config: { provider, model: 'gpt-5.5' } }),
    requestContext: () => ({ provider, model: 'gpt-5.5' }),
    snapshotEvents: () => [],
  }
}

function makeShadowCtx(session) {
  return {
    get(name) {
      if (name === 'sessions') return { get: () => session }
      if (name === 'workingDirectory') return { async ensure() { return session.header.cwd } }
      return undefined
    },
  }
}

async function readShadow(path) {
  if (path === null || path === undefined) return ''
  return readFile(path, 'utf8')
}

test('F1 pre-step resolves binding catalog token budget and compaction profile for custom models', async () => {
  try {
    for (const mode of ['modelCatalogJson', 'catalogPath']) {
      resetPresetTransportConfig()
      resetTokenBudgetRuntime()
      resetCustomModelCatalogCache()
      const root = await mkdtemp(join(isolatedTestEnv.temp, 'r11-f1-'))
      await mkdir(join(root, 'project', '.git'), { recursive: true })
      const host = makePresetHost(root)
      const catalog = tokenBudgetCatalog()
      const catalogPath = join(root, 'binding-catalog.json')
      await writeFile(catalogPath, JSON.stringify(catalog), 'utf8')
      host.apply({})
      applyCompactionPolicyLikeProduction()
      const provider = `r11-binding-tb-${mode}`
      const dispose = registerBridgeCatalogOptions(provider, mode === 'catalogPath'
        ? { catalogPath }
        : { modelCatalogJson: catalog })
      const agent = makeAgent(provider, 'r11-custom-tb')
      const messages = await runPreStep(host, agent, { provider, model: 'r11-custom-tb', reasoningEffort: 'medium' })
      const kinds = messages.map((message) => message.source?.kind)
      assert.equal(kinds.includes('codex-token-budget'), true, `${mode}: pre-step must inject codex-token-budget context`)
      const budgetMessage = messages.find((message) => message.source?.kind === 'codex-token-budget')
      assert.match(JSON.stringify(budgetMessage?.content), /<context_window>/)
      dispose()
    }
  } finally {
    resetPresetTransportConfig()
    resetTokenBudgetRuntime()
    resetCustomModelCatalogCache()
  }
})

test('F1 pre-step still injects token budget context for preset catalog custom models', async () => {
  try {
    resetPresetTransportConfig()
    resetTokenBudgetRuntime()
    resetCustomModelCatalogCache()
    const root = await mkdtemp(join(isolatedTestEnv.temp, 'r11-f1-preset-'))
    await mkdir(join(root, 'project', '.git'), { recursive: true })
    const host = makePresetHost(root)
    host.apply({ modelCatalogJson: tokenBudgetCatalog() })
    applyCompactionPolicyLikeProduction()
    const agent = makeAgent('r11-preset-provider', 'r11-custom-tb')
    const messages = await runPreStep(host, agent, { provider: 'r11-preset-provider', model: 'r11-custom-tb', reasoningEffort: 'medium' })
    const kinds = messages.map((message) => message.source?.kind)
    assert.equal(kinds.includes('codex-token-budget'), true)
  } finally {
    resetPresetTransportConfig()
    resetTokenBudgetRuntime()
    resetCustomModelCatalogCache()
  }
})

test('F1 performTokenBudgetReset resolves binding catalog token budget defaults and profile', async () => {
  const root = await mkdtemp(join(isolatedTestEnv.temp, 'r11-f1-reset-'))
  const dir = join(root, 'project')
  await mkdir(dir, { recursive: true })
  const catalogPath = join(root, 'binding-reset-catalog.json')
  await writeFile(catalogPath, JSON.stringify(tokenBudgetCatalog()), 'utf8')
  try {
    resetPresetTransportConfig()
    resetTokenBudgetRuntime()
    resetCustomModelCatalogCache()
    const dispose = registerBridgeCatalogOptions('r11-reset-provider', { catalogPath })
    const appended = []
    const agent = {
      id: 'r11-reset-agent',
      model: { current: () => ({ provider: 'r11-reset-provider', model: 'r11-custom-tb' }) },
      session: {
        id: 'r11-reset-session',
        header: { id: 'r11-reset-session', cwd: dir, origin: 'user' },
        snapshotEvents: () => appended.slice(),
        surface: { nodes: [] },
        eventAt: () => undefined,
        append(type, data, options = {}) {
          const event = { type, data, seq: appended.length, ...options }
          appended.push(event)
          return event
        },
      },
    }
    const ctx = {
      get() { return undefined },
      workingDirectory: { async ensure() { return dir } },
    }
    const result = await performTokenBudgetReset(agent, ctx, {
      trigger: 'auto',
      model: 'r11-custom-tb',
    })
    assert.notEqual(result, undefined)
    assert.equal(result.windowNumber, 1)
    const fresh = appended.filter((event) => event.type === 'user/message').map((event) => event.data)
    assert.equal(fresh.some((message) => message?.source?.kind === 'codex-token-budget'), true)
    const budgetMessage = fresh.find((message) => message?.source?.kind === 'codex-token-budget')
    assert.match(JSON.stringify(budgetMessage?.content), /<context_window>/)
    dispose()
  } finally {
    resetPresetTransportConfig()
    resetTokenBudgetRuntime()
    resetCustomModelCatalogCache()
  }
})

test('F3 resolveTranscriptPath honors explicit catalogPath over preset and binding catalogs', async () => {
  try {
    resetPresetTransportConfig()
    resetCustomModelCatalogCache()
    const dir = await mkdtemp(join(isolatedTestEnv.temp, 'r11-f3-explicit-'))
    await mkdir(join(dir, '.git'), { recursive: true })
    setPresetTransportConfig({ modelCatalogJson: templateCatalog('PRESET') })
    const catalogPath = join(dir, 'catalog.json')
    await writeFile(catalogPath, JSON.stringify(templateCatalog('EXPLICIT_CAT_PATH')), 'utf8')
    const dispose = registerBridgeCatalogOptions('r11-hook-provider', {
      modelCatalogJson: templateCatalog('BINDING_FOR_EXPLICIT'),
    })
    const session = makeShadowSession('r11-f3-explicit', dir)
    const agent = {
      id: `agent-${session.id}`,
      session,
      model: { current: () => ({ provider: 'r11-hook-provider', model: 'gpt-5.5' }) },
    }
    const transcriptPath = await resolveTranscriptPath(makeShadowCtx(session), session.id, {
      session,
      agent,
      cwd: dir,
      model: 'gpt-5.5',
      ...makeShadowEnv(dir),
      catalogPath,
    })
    const transcript = await readShadow(transcriptPath)
    assert.match(transcript, /EXPLICIT_CAT_PATH_TEMPLATE/)
    assert.doesNotMatch(transcript, /PRESET_TEMPLATE/)
    assert.doesNotMatch(transcript, /BINDING_FOR_EXPLICIT_TEMPLATE/)
    forgetShadowTranscript(session.id, { hookOutputDir: join(dir, 'hook-outputs') })
    dispose()
  } finally {
    resetPresetTransportConfig()
    resetCustomModelCatalogCache()
  }
})

test('F3 resolveTranscriptPath uses provider binding catalogPath/modelCatalogJson/codexHome', async () => {
  try {
    for (const mode of ['catalogPath', 'modelCatalogJson', 'codexHome']) {
      resetPresetTransportConfig()
      resetCustomModelCatalogCache()
      const dir = await mkdtemp(join(isolatedTestEnv.temp, `r11-f3-binding-${mode}-`))
      await mkdir(join(dir, '.git'), { recursive: true })
      const provider = `r11-hook-provider-${mode}`
      let binding
      if (mode === 'catalogPath') {
        setPresetTransportConfig({ modelCatalogJson: templateCatalog('PRESET') })
        const catalogPath = join(dir, 'binding.json')
        await writeFile(catalogPath, JSON.stringify(templateCatalog('BINDING_CAT_PATH')), 'utf8')
        binding = { catalogPath }
      } else if (mode === 'modelCatalogJson') {
        setPresetTransportConfig({ modelCatalogJson: templateCatalog('PRESET') })
        binding = { modelCatalogJson: templateCatalog('BINDING_CAT_JSON') }
      } else {
        const presetHome = join(dir, 'preset-home')
        await mkdir(presetHome, { recursive: true })
        await writeFile(join(presetHome, 'catalog.json'), JSON.stringify(templateCatalog('PRESET')), 'utf8')
        await writeFile(join(presetHome, 'config.toml'), 'model_catalog_json = "catalog.json"\n', 'utf8')
        setPresetTransportConfig({ codexHome: presetHome })
        const home = join(dir, 'binding-home')
        await mkdir(home, { recursive: true })
        await writeFile(join(home, 'catalog.json'), JSON.stringify(templateCatalog('BINDING_HOME')), 'utf8')
        await writeFile(join(home, 'config.toml'), 'model_catalog_json = "catalog.json"\n', 'utf8')
        binding = { codexHome: home }
      }
      resetCustomModelCatalogCache()
      const dispose = registerBridgeCatalogOptions(provider, binding)
      const session = makeShadowSession(`r11-f3-bind-${mode}`, dir, provider)
      const agent = {
        id: `agent-${session.id}`,
        session,
        model: { current: () => ({ provider, model: 'gpt-5.5' }) },
      }
      const transcriptPath = await resolveTranscriptPath(makeShadowCtx(session), session.id, {
        session,
        agent,
        cwd: dir,
        model: 'gpt-5.5',
        ...makeShadowEnv(dir),
      })
      const transcript = await readShadow(transcriptPath)
      const expected = mode === 'catalogPath' ? 'BINDING_CAT_PATH' : mode === 'modelCatalogJson' ? 'BINDING_CAT_JSON' : 'BINDING_HOME'
      assert.match(transcript, new RegExp(`${expected}_TEMPLATE`), `${mode}: shadow must use the binding catalog`)
      assert.doesNotMatch(transcript, /PRESET_TEMPLATE/, `${mode}: shadow must not fall back to the preset catalog`)
      forgetShadowTranscript(session.id, { hookOutputDir: join(dir, 'hook-outputs') })
      dispose()
    }
  } finally {
    resetPresetTransportConfig()
    resetCustomModelCatalogCache()
  }
})

test('F3 preset catalogPath is preserved by preset config and used by shadow', async () => {
  try {
    resetPresetTransportConfig()
    resetCustomModelCatalogCache()
    const dir = await mkdtemp(join(isolatedTestEnv.temp, 'r11-f3-preset-path-'))
    await mkdir(join(dir, '.git'), { recursive: true })
    const presetPath = join(dir, 'preset-catalog.json')
    await writeFile(presetPath, JSON.stringify(templateCatalog('PRESET_CAT_PATH')), 'utf8')
    setPresetTransportConfig({
      modelCatalogJson: templateCatalog('PRESET_JSON'),
      catalogPath: presetPath,
    })
    assert.equal(presetConfigOverrides({}).catalogPath, presetPath)
    assert.equal(effectiveCatalogOptions({}).catalogPath, presetPath)
    assert.equal(effectiveCatalogOptions({ modelCatalogJson: templateCatalog('BINDING_JSON') }).modelCatalogJson !== undefined, true)
    const session = makeShadowSession('r11-f3-preset-path', dir)
    const transcriptPath = await resolveTranscriptPath(makeShadowCtx(session), session.id, {
      session,
      cwd: dir,
      model: 'gpt-5.5',
      ...makeShadowEnv(dir),
    })
    const transcript = await readShadow(transcriptPath)
    assert.match(transcript, /PRESET_CAT_PATH_TEMPLATE/)
    assert.doesNotMatch(transcript, /PRESET_JSON_TEMPLATE/)
    forgetShadowTranscript(session.id, { hookOutputDir: join(dir, 'hook-outputs') })
  } finally {
    resetPresetTransportConfig()
    resetCustomModelCatalogCache()
  }
})

test('F3 compaction hook shadow uses the provider binding catalog', async () => {
  const previous = process.env.CODEX_HOME
  try {
    resetPresetTransportConfig()
    resetCustomModelCatalogCache()
    const dir = await mkdtemp(join(isolatedTestEnv.temp, 'r11-f3-compact-'))
    process.env.CODEX_HOME = dir
    const log = join(dir, 'hook.jsonl')
    await writeFile(join(dir, 'hooks.json'), JSON.stringify({
      hooks: {
        PreCompact: [{
          hooks: [{
            type: 'command',
            command: `cat >> ${JSON.stringify(log)}; printf '\\n' >> ${JSON.stringify(log)}; printf '{}'`,
          }],
        }],
      },
    }), 'utf8')
    const catalogPath = join(dir, 'binding-catalog.json')
    await writeFile(catalogPath, JSON.stringify(templateCatalog('BINDING_COMPACT')), 'utf8')
    const presetCatalog = templateCatalog('PRESET_COMPACT')
    setPresetTransportConfig({
      hooksEnabled: true,
      hooksBypassTrust: false,
      modelCatalogJson: presetCatalog,
    })
    const dispose = registerBridgeCatalogOptions('r11-compact-provider', { catalogPath })
    const agent = {
      id: 'r11-compact-agent',
      model: { current: () => ({ provider: 'r11-compact-provider', model: 'gpt-5.5' }) },
      session: {
        id: 'r11-compact-session',
        header: { id: 'r11-compact-session', cwd: dir, origin: 'user' },
        snapshotEvents: () => [],
        requestHeader: () => ({ config: { provider: 'r11-compact-provider', model: 'gpt-5.5' } }),
      },
    }
    await runCompactionHook(agent, 'PreCompact', 'manual', {
      cwd: dir,
      ctx: { get() { return undefined } },
      hookOutputDir: join(dir, 'outputs'),
      bypassHookTrust: true,
      // Production hookOptions forward the preset row config as top-level
      // fields; a forwarded preset catalog must not shadow the binding catalog.
      modelCatalogJson: presetCatalog,
      rawConfig: { modelCatalogJson: presetCatalog },
    })
    const payload = JSON.parse((await readFile(log, 'utf8')).trim().split('\n').at(-1))
    const transcript = await readShadow(payload.transcript_path)
    assert.match(transcript, /BINDING_COMPACT_TEMPLATE/)
    assert.doesNotMatch(transcript, /PRESET_COMPACT_TEMPLATE/)
    dispose()
  } finally {
    resetPresetTransportConfig()
    resetCustomModelCatalogCache()
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
  }
})

test('F4 model-profiles public APIs tolerate explicit null options', () => {
  assert.equal(mp.codexInstructionsForModel('gpt-5.5', null), mp.codexInstructionsForModel('gpt-5.5'))
  assert.equal(mp.codexInstructionsForModel('unknown-x', null), mp.codexInstructionsForModel('unknown-x'))
  assert.equal(mp.multiAgentRoleTextForModel('gpt-5.5', null), mp.multiAgentRoleTextForModel('gpt-5.5'))
  assert.equal(mp.multiAgentRoleBlockForModel('gpt-5.5', null), mp.multiAgentRoleBlockForModel('gpt-5.5'))
  assert.equal(mp.effectiveMultiAgentVersion('gpt-5.5', null), 'v1')
  assert.equal(
    mp.renderPersistentModeInstructions('gpt-6.3-astra', null),
    mp.renderPersistentModeInstructions('gpt-6.3-astra'),
  )
  assert.equal(
    mp.multiAgentModeTextForModel('gpt-6.3-astra', 'high', null),
    mp.multiAgentModeTextForModel('gpt-6.3-astra', 'high'),
  )
  assert.deepEqual(mp.tokenBudgetDefaultsFor('gpt-6.3-astra', null), mp.tokenBudgetDefaultsFor('gpt-6.3-astra'))
})

test('F6 tokenBudgetDefaultsFor resolves custom catalog token budget defaults', async () => {
  const catalog = {
    models: [{
      slug: 'custom-tb',
      context_window: 100000,
      model_messages: {
        token_budget: { enabled: true, use_history_notes_extension: true, reminder_threshold_tokens: 1234 },
      },
    }],
  }
  assert.equal(mp.tokenBudgetDefaultsFor('custom-tb'), undefined)
  const resolved = mp.tokenBudgetDefaultsFor('custom-tb', { modelCatalogJson: catalog })
  assert.equal(resolved.enabled, true)
  assert.equal(resolved.use_history_notes_extension, true)
  assert.equal(resolved.reminder_threshold_tokens, 1234)
  const offCatalog = { models: [{ slug: 'custom-tb-off', model_messages: { token_budget: null } }] }
  assert.equal(mp.tokenBudgetDefaultsFor('custom-tb-off', { modelCatalogJson: offCatalog }), undefined)
  const overrideCatalog = {
    models: [{ slug: 'gpt-6.3-astra', model_messages: { token_budget: { enabled: true, reminder_threshold_tokens: 777 } } }],
  }
  const overridden = mp.tokenBudgetDefaultsFor('gpt-6.3-astra', { modelCatalogJson: overrideCatalog })
  assert.equal(overridden.enabled, true)
  assert.equal(overridden.reminder_threshold_tokens, 777)
  assert.equal(typeof overridden.guidance_message, 'string')
  const dir = await mkdtemp(join(isolatedTestEnv.temp, 'r11-f6-'))
  const catalogPath = join(dir, 'catalog.json')
  await writeFile(catalogPath, JSON.stringify(catalog), 'utf8')
  assert.equal(mp.tokenBudgetDefaultsFor('custom-tb', { catalogPath }).enabled, true)
})

test('F5 catalog cache detects same-size/mtime rewrites via stat signature', async () => {
  try {
    resetCustomModelCatalogCache()
    const home = await mkdtemp(join(isolatedTestEnv.temp, 'r11-f5-'))
    const catalogPath = join(home, 'catalog.json')
    const configPath = join(home, 'config.toml')
    await writeFile(configPath, 'model_catalog_json = "catalog.json"\n', 'utf8')
    await utimes(configPath, FIXED_TIME, FIXED_TIME)
    const write = async (template) => {
      await writeFile(catalogPath, JSON.stringify(templateCatalog(template)), 'utf8')
      await utimes(catalogPath, FIXED_TIME, FIXED_TIME)
    }
    await write('V1')
    assert.equal(mp.profileFor('gpt-5.5', { codexHome: home }).instructionsTemplate, 'V1_TEMPLATE')
    assert.equal(mp.profileFor('gpt-5.5', { codexHome: home }).instructionsTemplate, 'V1_TEMPLATE')
    const snap1 = snapshotModelCatalog({ codexHome: home })
    assert.equal(mp.profileFor('gpt-5.5', { modelCatalogJson: snap1 }).instructionsTemplate, 'V1_TEMPLATE')
    assert.equal(customModelCatalog({ codexHome: home }) !== undefined, true)

    await write('V2')
    assert.equal(mp.profileFor('gpt-5.5', { codexHome: home }).instructionsTemplate, 'V2_TEMPLATE')
    assert.equal(mp.profileFor('gpt-5.5', { modelCatalogJson: snap1 }).instructionsTemplate, 'V1_TEMPLATE')
    const snap2 = snapshotModelCatalog({ codexHome: home })
    assert.equal(mp.profileFor('gpt-5.5', { modelCatalogJson: snap2 }).instructionsTemplate, 'V2_TEMPLATE')

    await write('V3')
    assert.equal(mp.profileFor('gpt-5.5', { codexHome: home }).instructionsTemplate, 'V3_TEMPLATE')
    assert.equal(mp.profileFor('gpt-5.5', { modelCatalogJson: snapshotModelCatalog({ codexHome: home }) }).instructionsTemplate, 'V3_TEMPLATE')
  } finally {
    resetCustomModelCatalogCache()
  }
})
