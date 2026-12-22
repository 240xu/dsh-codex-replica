import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  applyV1SpawnProperties,
  applyRoleTextConfig,
  applyV2SpawnToolSpec,
  applyV2WaitToolSpec,
  formatAgentTypeDescription,
  loadMultiAgentConfig,
  parseTomlDocument,
  resolveAgentRole,
  waitTimeoutValues,
} from '../src/multi-agent-config.js'
import {
  rememberSpawnedAgentSettings,
  resetSpawnedAgentSettingsForTest,
  serviceTierForSession,
  spawnedAgentSettings,
} from '../src/multi-agent-runtime.js'
import { removeCodeModeToolSection } from '../src/rlite-tools.js'
import { applyCodexTransportDefaults, buildResponsesRequest, buildSkillsInstructions } from '../src/responses-transport.js'

test('parseTomlDocument reads sections, quoted role names, arrays, and inline tables', () => {
  const parsed = parseTomlDocument(`
[features]
fast_mode = true

[features.multi_agent_v2]
hide_spawn_agent_metadata = false
min_wait_timeout_ms = 2500
usage_hint_text = "Delegate carefully."

[agents."researcher.one"]
description = "Research."
config_file = "./researcher.toml"
nickname_candidates = ["Herodotus", "Ibn Battuta"]

[agents.inline]
description = "Inline role."
features = { fast_mode = true, notes = "x" }
`)
  assert.equal(parsed.features.fast_mode, true)
  assert.equal(parsed.features.multi_agent_v2.hide_spawn_agent_metadata, false)
  assert.equal(parsed.features.multi_agent_v2.min_wait_timeout_ms, 2500)
  assert.equal(parsed.features.multi_agent_v2.usage_hint_text, 'Delegate carefully.')
  assert.deepEqual(parsed.agents['researcher.one'].nickname_candidates, ['Herodotus', 'Ibn Battuta'])
  assert.equal(parsed.agents.inline.features.fast_mode, true)
})

test('loadMultiAgentConfig resolves user roles, built-in roles, and spawn flags', async () => {
  const home = await mkdtemp(join(tmpdir(), 'multi-agent-config-'))
  await mkdir(join(home, 'agents'), { recursive: true })
  await writeFile(join(home, 'config.toml'), `[features]
fast_mode = true

[features.multi_agent_v2]
hide_spawn_agent_metadata = false
expose_spawn_agent_service_tier = true
expose_spawn_agent_environment_ids = true
expose_spawn_agent_model_overrides = true

[agents.researcher]
description = "Research-focused role."
config_file = "./researcher.toml"
`)
  await writeFile(join(home, 'researcher.toml'), 'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "high"\nservice_tier = "fast"\n')
  const config = loadMultiAgentConfig({ codexHome: home, env: {} })
  assert.equal(config.fastMode, true)
  assert.equal(config.v2.hideSpawnAgentMetadata, false)
  assert.equal(config.v2.exposeSpawnAgentServiceTier, true)
  assert.equal(config.v2.exposeSpawnAgentEnvironmentIds, true)
  assert.equal(config.rolesExposed, true)
  assert.equal(resolveAgentRole(config, 'researcher').config.model, 'gpt-6.3-astra')
  assert.equal(resolveAgentRole(config, 'default').builtin, true)
  assert.equal(resolveAgentRole(config, 'explorer').builtin, true)
  assert.equal(resolveAgentRole(config, 'missing'), undefined)
  assert.match(formatAgentTypeDescription({ userRoles: config.userRoles }), /researcher: \{\nResearch-focused role\.\n- This role's model is set to `gpt-6\.3-astra` and its reasoning effort is set to `high`\. These settings cannot be changed\.\n\}\ndefault: \{\nDefault agent\.\n\}/)
})

test('missing role config file is unavailable and role locking note falls back to description only', async () => {
  const home = await mkdtemp(join(tmpdir(), 'multi-agent-missing-'))
  await writeFile(join(home, 'config.toml'), `[agents.missing]
description = "Missing file role."
config_file = "./missing.toml"
`)
  const config = loadMultiAgentConfig({ codexHome: home, env: {} })
  const role = resolveAgentRole(config, 'missing')
  assert.equal(role.unavailable, true)
  assert.match(formatAgentTypeDescription({ userRoles: config.userRoles }), /missing: \{\nMissing file role\.\n\}/)
})

test('V2 spawn schema exposes config-driven fields and preserves default asset shape', async () => {
  const asset = JSON.parse(await readFile(new URL('../assets/gpt-6.3-astra/additional_tools.json', import.meta.url), 'utf8'))
  let spawn
  for (const namespace of asset) {
    for (const tool of namespace.tools ?? []) {
      if (tool.name === 'spawn_agent') spawn = tool
    }
  }
  const home = await mkdtemp(join(tmpdir(), 'multi-agent-schema-'))
  await writeFile(join(home, 'config.toml'), `[features.multi_agent_v2]
hide_spawn_agent_metadata = false
expose_spawn_agent_service_tier = true
expose_spawn_agent_environment_ids = true
expose_spawn_agent_model_overrides = true

[agents.researcher]
description = "Research-focused role."
`)
  await writeFile(join(home, 'researcher.toml'), 'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "high"\n')
  const config = loadMultiAgentConfig({ codexHome: home, env: {} })
  const updated = applyV2SpawnToolSpec(spawn, config)
  assert.deepEqual(Object.keys(updated.parameters.properties).sort(), [
    'agent_type', 'environment_ids', 'fork_turns', 'message', 'model', 'reasoning_effort', 'service_tier', 'task_name',
  ])
  assert.equal(updated.parameters.properties.agent_type.description.startsWith('Agent type override for the new agent. Omit unless explicitly asked.'), true)
  assert.equal(updated.parameters.properties.environment_ids.type, 'array')
  assert.equal(updated.parameters.properties.service_tier.description, 'Service tier override for this agent. Use `default` or a tier supported by its model. Omit unless explicitly requested.')
  assert.deepEqual(spawn.parameters.properties, JSON.parse(JSON.stringify(spawn.parameters.properties)))
  assert.equal('agent_type' in spawn.parameters.properties, false)

  const noOverrideHome = await mkdtemp(join(tmpdir(), 'multi-agent-nooverride-'))
  await writeFile(join(noOverrideHome, 'config.toml'), `[features.multi_agent_v2]
expose_spawn_agent_model_overrides = false
expose_spawn_agent_service_tier = true
expose_spawn_agent_environment_ids = true
`)
  const noOverride = loadMultiAgentConfig({ codexHome: noOverrideHome, env: {} })
  const stripped = applyV2SpawnToolSpec(spawn, noOverride)
  assert.deepEqual(Object.keys(stripped.parameters.properties).sort(), ['environment_ids', 'fork_turns', 'message', 'task_name'])
  assert.equal(stripped.description.includes('inherit your current model'), false)
})

test('V1 spawn properties add roles/service tier and honor explicit metadata hiding', async () => {
  const home = await mkdtemp(join(tmpdir(), 'multi-agent-v1-'))
  await writeFile(join(home, 'config.toml'), `[features.multi_agent_v2]
hide_spawn_agent_metadata = false
expose_spawn_agent_service_tier = true

[agents.researcher]
description = "Research-focused role."
`)
  const config = loadMultiAgentConfig({ codexHome: home, env: {} })
  const properties = {
    message: { type: 'string' },
    model: { type: 'string' },
    reasoning_effort: { type: 'string' },
  }
  applyV1SpawnProperties(properties, config)
  assert.equal(properties.agent_type.description.includes('Available roles:'), true)
  assert.equal(properties.service_tier.description.startsWith('Service tier override'), true)
  const hiddenHome = await mkdtemp(join(tmpdir(), 'multi-agent-v1-hidden-'))
  await writeFile(join(hiddenHome, 'config.toml'), `[features.multi_agent_v2]
hide_spawn_agent_metadata = true
expose_spawn_agent_service_tier = true
`)
  applyV1SpawnProperties(properties, loadMultiAgentConfig({ codexHome: hiddenHome, env: {} }))
  assert.equal('agent_type' in properties, false)
  assert.equal('model' in properties, false)
  assert.equal('reasoning_effort' in properties, false)
  assert.equal('service_tier' in properties, false)
})

test('spawned agent runtime settings follow aliases and reset per test', () => {
  resetSpawnedAgentSettingsForTest()
  rememberSpawnedAgentSettings(['reserved', 'child-session'], {
    serviceTier: 'priority',
    roleName: 'researcher',
    features: { shell_tool: false, apps: true },
    skills: { includeInstructions: false, disabledNames: ['demo'] },
  })
  assert.equal(serviceTierForSession('child-session'), 'priority')
  assert.equal(spawnedAgentSettings('reserved').roleName, 'researcher')
  assert.deepEqual(spawnedAgentSettings('reserved').features, { shell_tool: false, apps: true })
  assert.deepEqual(spawnedAgentSettings('reserved').skills, {
    includeInstructions: false,
    bundledEnabled: undefined,
    disabledNames: ['demo'],
    disabledPaths: undefined,
  })
  rememberSpawnedAgentSettings('child-session', {})
  assert.equal(serviceTierForSession('child-session'), undefined)
  assert.equal(serviceTierForSession('reserved'), 'priority')
  resetSpawnedAgentSettingsForTest()
})

test('Code Mode exec description drops disabled nested tool sections', () => {
  const description = [
    'Intro',
    '',
    '### `apply_patch`',
    'Patch.',
    '',
    'exec tool declaration:',
    '```ts',
    'declare const tools: { apply_patch(input: string): Promise<unknown>; };',
    '```',
    '',
    '### `exec_command`',
    'Shell.',
    '',
    'exec tool declaration:',
    '```ts',
    'declare const tools: { exec_command(args: {}): Promise<unknown>; };',
    '```',
    '',
    '### `write_stdin`',
    'Stdin.',
    '',
    'exec tool declaration:',
    '```ts',
    'declare const tools: { write_stdin(args: {}): Promise<unknown>; };',
    '```',
    '',
    '## clock',
    'Time.',
  ].join('\n')
  const withoutShell = removeCodeModeToolSection(removeCodeModeToolSection(description, 'exec_command'), 'write_stdin')
  assert.equal(withoutShell.includes('### `exec_command`'), false)
  assert.equal(withoutShell.includes('### `write_stdin`'), false)
  assert.equal(withoutShell.includes('### `apply_patch`'), true)
  assert.equal(withoutShell.includes('## clock'), true)
  assert.equal(withoutShell.includes('```\n\n\n## clock'), false)
})

test('V2 spawn description appends configured usage hint after model guidance handling', async () => {
  const asset = JSON.parse(await readFile(new URL('../assets/gpt-6.3-astra/additional_tools.json', import.meta.url), 'utf8'))
  let spawn
  for (const namespace of asset) {
    for (const tool of namespace.tools ?? []) {
      if (tool.name === 'spawn_agent') spawn = tool
    }
  }
  const home = await mkdtemp(join(tmpdir(), 'multi-agent-usage-'))
  await writeFile(join(home, 'config.toml'), `[features.multi_agent_v2]
usage_hint_text = "CUSTOM-USAGE-HINT"
expose_spawn_agent_model_overrides = false
`)
  const updated = applyV2SpawnToolSpec(spawn, loadMultiAgentConfig({ codexHome: home, env: {} }))
  assert.equal(updated.description.startsWith('\n        \n        Spawns an agent'), true)
  assert.equal(updated.description.endsWith('\nCUSTOM-USAGE-HINT'), true)
  assert.equal(updated.description.includes('inherit your current model'), false)
})

test('role config parses skills and multi_agent_v2 namespace/direct-message flags', async () => {
  const home = await mkdtemp(join(tmpdir(), 'multi-agent-r13-'))
  await writeFile(join(home, 'config.toml'), `[features.multi_agent_v2]
tool_namespace = "agents"
disable_direct_message = true

[agents.researcher]
description = "Research role."
config_file = "./researcher.toml"
`)
  await writeFile(join(home, 'researcher.toml'), `skills = { include_instructions = false, bundled = { enabled = false }, config = [{ name = "demo", enabled = false }, { path = "/tmp/demo/SKILL.md", enabled = false }, { name = "keep", enabled = true }] }
`)
  const loaded = loadMultiAgentConfig({ codexHome: home, env: {} })
  assert.equal(loaded.v2.toolNamespace, 'agents')
  assert.equal(loaded.v2.disableDirectMessage, true)
  const role = resolveAgentRole(loaded, 'researcher')
  assert.deepEqual(role.config.skills, {
    includeInstructions: false,
    bundledEnabled: false,
    disabledNames: ['demo'],
    disabledPaths: ['/tmp/demo/SKILL.md'],
  })
})

test('skills instructions filter role-disabled and bundled skills', async () => {
  const home = await mkdtemp(join(tmpdir(), 'role-skills-'))
  const writeSkill = async (path, name) => {
    const dir = join(home, 'skills', path)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} desc\n---\n`)
  }
  await writeSkill('disabled', 'disabled-skill')
  await writeSkill('kept', 'kept-skill')
  await writeSkill('.system/bundled', 'bundled-skill')
  const kitchen = (options = {}) => buildSkillsInstructions(home, false, [], options)
  const base = await kitchen()
  assert.equal(base.includes('- disabled-skill:'), true)
  assert.equal(base.includes('- kept-skill:'), true)
  assert.equal(base.includes('- bundled-skill:'), true)
  const filtered = await kitchen({ disabledSkillNames: ['disabled-skill'], disableBundledSkills: true })
  assert.equal(filtered.includes('- disabled-skill:'), false)
  assert.equal(filtered.includes('- kept-skill:'), true)
  assert.equal(filtered.includes('- bundled-skill:'), false)
  const filteredByPath = await kitchen({ disabledSkillPaths: [join(home, 'skills', 'kept', 'SKILL.md')] })
  assert.equal(filteredByPath.includes('- kept-skill:'), false)
  assert.equal(filteredByPath.includes('- disabled-skill:'), true)
})

test('explicit spawned service tier is emitted at the official top-level position', async () => {
  const home = await mkdtemp(join(tmpdir(), 'service-tier-body-'))
  resetSpawnedAgentSettingsForTest()
  rememberSpawnedAgentSettings('child-session', { serviceTier: 'priority' })
  const body = buildResponsesRequest({
    model: 'gpt-6.3-astra',
    sessionId: 'child-session',
    system: 'BASE PROMPT',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    tools: [],
  }, {
    ...applyCodexTransportDefaults({}),
    codexHome: home,
    skillsInstructions: false,
    __permissionText: 'Filesystem sandboxing defines which files can be read or written. `sandbox_mode` is `danger-full-access`: No filesystem sandboxing - all commands are permitted. Network access is enabled.\nApproval policy is currently never.',
  })
  assert.deepEqual(Object.keys(body).slice(0, 4), ['model', 'stream', 'service_tier', 'input'])
  assert.equal(body.service_tier, 'priority')
  resetSpawnedAgentSettingsForTest()
})

test('role instructions apply wait, concurrency, and model-override flags', async () => {
  const text = await readFile(new URL('../assets/gpt-6.3-astra/role_root.md', import.meta.url), 'utf8')
  const config = {
    v2: {
      waitAgentEnabled: false,
      maxConcurrentThreadsPerSession: 5,
      exposeSpawnAgentModelOverrides: false,
    },
  }
  const updated = applyRoleTextConfig(text, config)
  assert.equal(updated.includes('When calling `wait_agent`'), false)
  assert.equal(updated.includes('There are 5 available concurrency slots, meaning that up to 5 agents can be active at once, including you.'), true)
  assert.equal(updated.includes('Full-history forks'), false)
  assert.equal(updated.endsWith('</multi_agent_role>'), true)
  assert.equal(applyRoleTextConfig('Configured.', { v2: config.v2 }), 'Configured.')
})

test('wait tool schema description reflects configured default/min/max timeouts', () => {
  const waitTool = {
    type: 'function',
    name: 'wait_agent',
    description: 'Wait.',
    strict: false,
    parameters: {
      type: 'object',
      properties: {
        timeout_ms: {
          type: 'number',
          description: 'Timeout in milliseconds. Defaults to 30000, min 10000, max 3600000.',
        },
      },
      additionalProperties: false,
      required: [],
    },
  }
  const config = { v2: { defaultWaitTimeoutMs: 30000, minWaitTimeoutMs: 2500, maxWaitTimeoutMs: 120000 } }
  assert.deepEqual(waitTimeoutValues(config), { defaultMs: 30000, minMs: 2500, maxMs: 120000 })
  const updated = applyV2WaitToolSpec(waitTool, config)
  assert.equal(updated.parameters.properties.timeout_ms.description, 'Timeout in milliseconds. Defaults to 30000, min 2500, max 120000.')
  assert.equal(applyV2WaitToolSpec(waitTool, { v2: {} }), waitTool)
})

test('loadMultiAgentConfig computes effective multi-agent version and exposes defaults and goals budget', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const module = await import('../src/multi-agent-config.js')
  const { isServiceTierEnabled, resolveMultiAgentVersion } = module
  assert.equal(typeof isServiceTierEnabled, 'function')
  assert.equal(typeof resolveMultiAgentVersion, 'function')

  const home = await mkdtemp(join(tmpdir(), 'multi-agent-version-'))
  try {
    await writeFile(join(home, 'config.toml'), `[agents]
enabled = false
default_subagent_model = "gpt-5.5"
default_subagent_reasoning_effort = "high"

[features]
multi_agent = false

[goals]
max_goal_token_budget = 25000
`)
    const disabled = loadMultiAgentConfig({ codexHome: home, env: {} })
    assert.equal(disabled.agentsEnabled, false)
    assert.equal(disabled.features.multiAgent, false)
    assert.equal(disabled.multiAgentVersion, 'disabled')
    assert.equal(disabled.effectiveMultiAgentVersion, 'disabled')
    assert.equal(disabled.defaultSubagentModel, 'gpt-5.5')
    assert.equal(disabled.defaultSubagentReasoningEffort, 'high')
    assert.equal(disabled.maxGoalTokenBudget, 25000)
    assert.equal(disabled.goals.maxGoalTokenBudget, 25000)
    assert.equal(resolveMultiAgentVersion(disabled, undefined), 'disabled')
    assert.equal(resolveMultiAgentVersion(disabled, 'v2'), 'disabled')
    assert.equal(resolveMultiAgentVersion(disabled, 'v1'), 'disabled')

    const legacyHome = await mkdtemp(join(tmpdir(), 'multi-agent-legacy-'))
    try {
      await writeFile(join(legacyHome, 'config.toml'), `[features]
multi_agent = false
`)
      const legacy = loadMultiAgentConfig({ codexHome: legacyHome, env: {} })
      assert.equal(legacy.agentsEnabled, true)
      assert.equal(legacy.features.multiAgent, false)
      assert.equal(legacy.multiAgentVersion, 'disabled')
      assert.equal(resolveMultiAgentVersion(legacy, undefined), 'disabled')
      assert.equal(resolveMultiAgentVersion(legacy, 'v2'), 'v2')
      assert.equal(resolveMultiAgentVersion(legacy, 'disabled'), 'disabled')
    } finally {
      await rm(legacyHome, { recursive: true, force: true })
    }

    const v2Home = await mkdtemp(join(tmpdir(), 'multi-agent-v2-'))
    try {
      await writeFile(join(v2Home, 'config.toml'), `[agents]
enabled = false

[features]
fast_mode = false
ultrafast_mode = false

[features.multi_agent_v2]
enabled = true
expose_spawn_agent_service_tier = true
`)
      const v2 = loadMultiAgentConfig({ codexHome: v2Home, env: {} })
      assert.equal(v2.agentsEnabled, false)
      assert.equal(v2.features.multiAgentV2, true)
      assert.equal(v2.multiAgentVersion, 'v2')
      assert.equal(resolveMultiAgentVersion(v2, 'v1'), 'v2')
      assert.equal(resolveMultiAgentVersion(v2, 'v2'), 'v2')
      assert.equal(v2.exposeSpawnAgentServiceTier, true)
      assert.equal(v2.v2.exposeSpawnAgentServiceTier, true)
      assert.equal(isServiceTierEnabled(v2, 'priority'), false)
      assert.equal(isServiceTierEnabled(v2, 'flex'), true)
      assert.equal(isServiceTierEnabled(v2, 'ultrafast'), false)
      assert.equal(v2.serviceTierEnabled('priority'), false)
    } finally {
      await rm(v2Home, { recursive: true, force: true })
    }

    const defaults = loadMultiAgentConfig({ codexHome: join(home, 'missing'), env: {} })
    assert.equal(defaults.agentsEnabled, true)
    assert.equal(defaults.features.multiAgent, true)
    assert.equal(defaults.features.multiAgentV2, false)
    assert.equal(defaults.multiAgentVersion, 'v1')
    assert.equal(defaults.defaultSubagentModel, undefined)
    assert.equal(defaults.defaultSubagentReasoningEffort, undefined)
    assert.equal(defaults.maxGoalTokenBudget, undefined)
    assert.equal(defaults.exposeSpawnAgentServiceTier, false)
    assert.equal(isServiceTierEnabled(defaults, 'priority'), true)
    assert.equal(isServiceTierEnabled(defaults, 'flex'), true)
    assert.equal(isServiceTierEnabled(defaults, 'ultrafast'), true)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('session flag layers override agents defaults, legacy toggles, and v2 feature activation', () => {
  const config = loadMultiAgentConfig({
    codexHome: '/nonexistent-codex-home',
    env: {},
    sessionFlagsToml: `[agents]
enabled = false
default_subagent_model = "gpt-6.2-sol"
default_subagent_reasoning_effort = "medium"

[features]
multi_agent = false

[features.multi_agent_v2]
enabled = true
`,
  })
  assert.equal(config.agentsEnabled, false)
  assert.equal(config.features.multiAgent, false)
  assert.equal(config.features.multiAgentV2, true)
  assert.equal(config.multiAgentVersion, 'v2')
  assert.equal(config.defaultSubagentModel, 'gpt-6.2-sol')
  assert.equal(config.defaultSubagentReasoningEffort, 'medium')
})
