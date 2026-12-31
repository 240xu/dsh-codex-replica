import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const root = new URL('..', import.meta.url).pathname
const fileUrl = (rel) => pathToFileURL(join(root, rel)).href

function tempDir(name) {
  return mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `${name}-`))
}

test('r10 multiagent tests run with isolated DSH_HOME (never live ~/.dsh)', () => {
  assert.equal(process.env.DSH_HOME === '/home/dsh/.dsh', false)
  assert.equal(process.env.DSH_HOME.includes('codex-replica-test-'), true)
  assert.equal(process.env.DSH_HOME.startsWith(process.env.HOME), false)
})

// ---------------------------------------------------------------- F1

test('F1 role settings persist to disk, restore lazily/cold, and forget by alias group', async () => {
  const {
    rememberSpawnedAgentSettings,
    spawnedAgentSettings,
    forgetSpawnedAgentSettings,
    restoreSpawnedAgentSettings,
    clearSpawnedAgentSettingsMemoryForTest,
    resetSpawnedAgentSettingsForTest,
  } = await import(fileUrl('src/multi-agent-runtime.js'))
  resetSpawnedAgentSettingsForTest()
  try {
    rememberSpawnedAgentSettings(['child-a', 'child-session-a'], {
      roleName: 'researcher',
      developerInstructions: 'ROLE-DEV',
      features: { shell_tool: false, request_permissions_tool: false },
      skills: { includeInstructions: false, disabledNames: ['demo'] },
      environmentIds: [],
    }, { rootId: 'root-a' })
    const diskPath = join(process.env.DSH_HOME, 'state', 'codex-replica', 'subagent-settings.json')
    assert.equal(existsSync(diskPath), true)
    const disk = JSON.parse(readFileSync(diskPath, 'utf8'))
    assert.equal(disk.entries['child-session-a']?.settings?.roleName, 'researcher')
    assert.equal(disk.entries['child-session-a']?.rootId, 'root-a')

    clearSpawnedAgentSettingsMemoryForTest()
    assert.equal(spawnedAgentSettings('child-session-a')?.roleName, 'researcher')
    assert.deepEqual(spawnedAgentSettings('child-session-a')?.features, { shell_tool: false, request_permissions_tool: false })
    assert.deepEqual(spawnedAgentSettings('child-session-a')?.environmentIds, [])

    clearSpawnedAgentSettingsMemoryForTest()
    const restored = restoreSpawnedAgentSettings(['child-a'])
    assert.equal(restored?.developerInstructions, 'ROLE-DEV')
    assert.equal(spawnedAgentSettings('child-session-a')?.roleName, 'researcher')

    forgetSpawnedAgentSettings(['child-a'])
    clearSpawnedAgentSettingsMemoryForTest()
    assert.equal(spawnedAgentSettings('child-session-a'), undefined)
    assert.equal(spawnedAgentSettings('child-a'), undefined)
  } finally {
    resetSpawnedAgentSettingsForTest()
  }
})

test('F1 role settings cap counts child groups, evicts memory in sync, and prunes stale groups', async () => {
  const {
    rememberSpawnedAgentSettings,
    spawnedAgentSettings,
    clearSpawnedAgentSettingsMemoryForTest,
    resetSpawnedAgentSettingsForTest,
  } = await import(fileUrl('src/multi-agent-runtime.js'))
  resetSpawnedAgentSettingsForTest()
  try {
    const diskPath = join(process.env.DSH_HOME, 'state', 'codex-replica', 'subagent-settings.json')
    for (let index = 0; index < 300; index += 1) {
      rememberSpawnedAgentSettings([`g-${index}-a`, `g-${index}-b`], {
        multiAgentVersion: 'v2',
        forked: false,
        roleName: 'r',
        features: { shell_tool: false },
      }, { rootId: 'root-bounded' })
    }
    let disk = JSON.parse(readFileSync(diskPath, 'utf8'))
    const groups = new Set(Object.values(disk.entries).map((entry) => entry.groupId))
    assert.equal(groups.size <= 256, true)
    assert.equal(Object.keys(disk.entries).length <= 256 * 2, true)
    // Oldest groups are evicted from both disk and in-memory maps.
    assert.equal(disk.entries['g-0-a'], undefined)
    assert.equal(spawnedAgentSettings('g-0-a'), undefined)
    assert.equal(spawnedAgentSettings('g-0-b'), undefined)
    assert.equal(disk.entries['g-299-a']?.settings?.roleName, 'r')
    assert.equal(spawnedAgentSettings('g-299-b')?.multiAgentVersion, 'v2')
    // Memory maps stay bounded in sync with the disk group cap.
    const firstEntriesBefore = Object.keys(disk.entries).length
    assert.ok(firstEntriesBefore <= 512)

    // Age pruning removes the whole stale group from disk even if aliases remain.
    const oldKey = Object.keys(disk.entries)[0]
    const oldGroup = disk.entries[oldKey].groupId
    for (const entry of Object.values(disk.entries)) {
      if (entry.groupId === oldGroup) entry.updatedAt = Date.now() - 30 * 24 * 60 * 60 * 1000
    }
    writeFileSync(diskPath, JSON.stringify(disk))
    clearSpawnedAgentSettingsMemoryForTest()
    rememberSpawnedAgentSettings(['fresh-entry'], { roleName: 'fresh' }, { rootId: 'root-bounded' })
    disk = JSON.parse(readFileSync(diskPath, 'utf8'))
    assert.equal(Object.values(disk.entries).some((entry) => entry.groupId === oldGroup), false)
    assert.equal(spawnedAgentSettings(oldKey), undefined)
    assert.equal(spawnedAgentSettings('fresh-entry')?.roleName, 'fresh')
  } finally {
    resetSpawnedAgentSettingsForTest()
  }
})

test('F1 root disposal clears descendant role settings from memory while keeping cold-resume disk state', async () => {
  const {
    rememberSpawnedAgentSettings,
    forgetSpawnedAgentSettings,
    spawnedAgentSettings,
    restoreSpawnedAgentSettings,
    clearSpawnedAgentSettingsMemoryForTest,
    resetSpawnedAgentSettingsForTest,
  } = await import(fileUrl('src/multi-agent-runtime.js'))
  resetSpawnedAgentSettingsForTest()
  try {
    const diskPath = join(process.env.DSH_HOME, 'state', 'codex-replica', 'subagent-settings.json')
    rememberSpawnedAgentSettings(['root-a', 'root-a-session'], { roleName: 'root' }, { rootId: 'root-a' })
    rememberSpawnedAgentSettings(['child-a', 'child-a-session'], {
      multiAgentVersion: 'v2',
      forked: false,
      roleName: 'researcher',
      features: { shell_tool: false },
      environmentIds: [],
    }, { rootId: 'root-a' })
    forgetSpawnedAgentSettings(['root-a', 'root-a-session'], { keepDescendantDisk: true })
    assert.equal(spawnedAgentSettings('child-a'), undefined)
    assert.equal(spawnedAgentSettings('child-a-session'), undefined)
    let disk = JSON.parse(readFileSync(diskPath, 'utf8'))
    assert.equal(disk.entries['child-a']?.rootId, 'root-a')
    assert.equal(disk.entries['child-a']?.settings?.forked, false)
    assert.equal(disk.entries['root-a'], undefined)
    // Explicit resume in the same process restores from disk.
    assert.equal(restoreSpawnedAgentSettings(['child-a'])?.features?.shell_tool, false)
    assert.equal(spawnedAgentSettings('child-a-session')?.multiAgentVersion, 'v2')
    // Cold process (fresh memory, diskLoaded=false) lazily reloads from disk.
    clearSpawnedAgentSettingsMemoryForTest()
    assert.equal(spawnedAgentSettings('child-a')?.environmentIds.length, 0)
    disk = JSON.parse(readFileSync(diskPath, 'utf8'))
    assert.equal(disk.entries['child-a']?.settings?.roleName, 'researcher')
  } finally {
    resetSpawnedAgentSettingsForTest()
  }
})

test('F1 agent/disposed keeps settings for settled child agents and clears root-like agents', async () => {
  const { apply } = await import(fileUrl('index.js'))
  const {
    rememberSpawnedAgentSettings,
    spawnedAgentSettings,
    resetSpawnedAgentSettingsForTest,
  } = await import(fileUrl('src/multi-agent-runtime.js'))
  resetSpawnedAgentSettingsForTest()
  const listeners = new Map()
  const ctx = {
    tools: { register() { return () => {} }, getAll() { return [] } },
    effect(callback) { return callback() },
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(handler)
      return () => {}
    },
    get() { return undefined },
    workingDirectory: { async ensure() { return process.cwd() }, host() { return undefined } },
  }
  await apply(ctx, { codexHome: process.env.CODEX_HOME, hooks: false, hooksEnabled: false, environmentTimezone: 'UTC', includeDshSkills: false })
  try {
    const dispose = listeners.get('agent/disposed') ?? []
    assert.ok(dispose.length > 0)
    rememberSpawnedAgentSettings(['child-agent', 'child-session'], {
      roleName: 'researcher',
      features: { shell_tool: false },
      environmentIds: [],
    })
    const child = { id: 'child-agent', session: { id: 'child-session', header: { id: 'child-session', origin: 'subagent', parentSession: 'root-session', delegationDepth: 1 } } }
    for (const handler of dispose) await handler({ agent: child })
    assert.equal(spawnedAgentSettings('child-session')?.features?.shell_tool, false)
    rememberSpawnedAgentSettings(['root-agent', 'root-session'], { roleName: 'root-role', serviceTier: 'priority' })
    rememberSpawnedAgentSettings(['root-child-1', 'root-child-session-1'], {
      multiAgentVersion: 'v2',
      forked: false,
      roleName: 'researcher',
      features: { shell_tool: false },
    }, { rootId: 'root-session' })
    const rootAgent = { id: 'root-agent', session: { id: 'root-session', header: { id: 'root-session' } } }
    for (const handler of dispose) await handler({ agent: rootAgent })
    assert.equal(spawnedAgentSettings('root-session'), undefined)
    assert.equal(spawnedAgentSettings('root-child-session-1'), undefined)
    const diskPath = join(process.env.DSH_HOME, 'state', 'codex-replica', 'subagent-settings.json')
    const disk = JSON.parse(readFileSync(diskPath, 'utf8'))
    assert.equal(disk.entries['root-child-session-1']?.settings?.multiAgentVersion, 'v2')
    assert.equal(disk.entries['root-session'], undefined)
  } finally {
    resetSpawnedAgentSettingsForTest()
  }
})

test('F1 resume_agent restores persisted role settings for the resumed child', async () => {
  const { registerTools } = await import(fileUrl('src/tools.js'))
  const {
    rememberSpawnedAgentSettings,
    spawnedAgentSettings,
    clearSpawnedAgentSettingsMemoryForTest,
    resetSpawnedAgentSettingsForTest,
  } = await import(fileUrl('src/multi-agent-runtime.js'))
  resetSpawnedAgentSettingsForTest()
  try {
    rememberSpawnedAgentSettings(['child-resume', 'child-resume-session'], {
      roleName: 'researcher',
      developerInstructions: 'RESTORED-ROLE',
      features: { shell_tool: false, request_permissions_tool: false },
      skills: { includeInstructions: false, disabledNames: ['demo'] },
      environmentIds: [],
    }, { rootId: 'root-resume' })
    clearSpawnedAgentSettingsMemoryForTest()
    const tools = new Map()
    const childHeader = { id: 'child-resume', parentSession: 'parent-session', agentPreset: 'codex', origin: 'subagent', delegationDepth: 1 }
    const resumedAgent = {
      id: 'child-resume',
      status: 'idle',
      followup() {},
      steer() {},
      session: { id: 'child-resume', header: childHeader, snapshotEvents: () => [] },
      ctx: { on() { return () => {} } },
    }
    const ctx = {
      tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
      get(name) {
        if (name === 'subagents') {
          return {
            async resolveName(_agent, target) { return String(target) },
            async sendMessage() { throw new Error('plan A should not call sendMessage') },
            async startActivation() { throw new Error('not used') },
            interrupt() {},
          }
        }
        if (name === 'agents') {
          return {
            get() { return undefined },
            async resume(options) {
              assert.equal(options.resumeSessionId, 'child-resume')
              const childCtx = {
                get(service) { return service === 'agentPresets' ? { mount: async () => {} } : undefined },
                systemPrompt: { getContextOrder() { return 10 }, context() {} },
                tools: { restrict() {} },
              }
              await options.setup(childCtx)
              return { agent: resumedAgent, async dispose() {} }
            },
          }
        }
        if (name === 'sessionQuery') {
          return {
            async readSession(id) {
              assert.equal(id, 'child-resume')
              return { session: { header: childHeader }, events: [{ type: 'subagent/descriptor', data: { version: 3, mode: 'continuable', provider: 'spawn', label: 'task' } }] }
            },
          }
        }
        if (name === 'sessions') return { get: () => undefined }
        return undefined
      },
      effect() {},
    }
    registerTools(ctx, {})
    const parent = { id: 'parent', status: 'running', session: { id: 'parent-session', header: { id: 'parent-session' } } }
    const out = JSON.parse(await tools.get('resume_agent').execute({ id: 'child-resume' }, { agent: parent, signal: undefined }))
    assert.deepEqual(out, { status: 'pending_init' })
    assert.equal(spawnedAgentSettings('child-resume')?.developerInstructions, 'RESTORED-ROLE')
    assert.deepEqual(spawnedAgentSettings('child-resume')?.features, { shell_tool: false, request_permissions_tool: false })
    assert.deepEqual(spawnedAgentSettings('child-resume-session')?.environmentIds, [])
  } finally {
    resetSpawnedAgentSettingsForTest()
  }
})

// ---------------------------------------------------------------- F2

test('F2 failed V1 nested spawn preserves caller entry and does not leak sibling roster', async () => {
  const { registerTools } = await import(fileUrl('src/tools.js'))
  const { lookupSubagentPath, resetSubagentPaths, subagentRosterLines } = await import(fileUrl('src/subagent-paths.js'))
  resetSubagentPaths()
  let count = 0
  const rootAgent = { id: 'root-v1', session: { id: 'root-v1', header: { id: 'root-v1' } } }
  const manager = {
    rootOf: () => rootAgent,
    async startActivation(spec) {
      if (spec.parent && spec.parent.id !== 'root-v1') throw new Error('maxDepth reached')
      count += 1
      const id = `v1-child-${count}`
      return { childId: id, name: `agent-${count}`, sessionId: id, childSessionId: id, result: new Promise(() => {}), async dispose() {} }
    },
    async resolveName(_a, name) { return String(name) },
  }
  const tools = makeSpawnToolsRaw(registerTools, manager)
  const spawn = tools.get('spawn_agent')
  await spawn.execute({ message: 'work', fork_context: false }, { agent: rootAgent, signal: undefined })
  await spawn.execute({ message: 'work2', fork_context: false }, { agent: rootAgent, signal: undefined })
  const before = lookupSubagentPath('v1-child-1')
  assert.ok(before?.reference)
  assert.ok(before?.nickname)
  const childAgent = { id: 'v1-child-1', session: { id: 'v1-child-1', header: { id: 'v1-child-1', parentSession: 'root-v1' } } }
  await assert.rejects(() => spawn.execute({ message: 'nested', fork_context: false }, { agent: childAgent, signal: undefined }), /maxDepth reached/)
  assert.deepEqual(lookupSubagentPath('v1-child-1'), before)
  assert.equal(subagentRosterLines(['v1-child-1'], { multiAgentVersion: 'v1' }), undefined)
  resetSubagentPaths()
})

function makeSpawnToolsRaw(registerTools, manager, config = {}) {
  const tools = new Map()
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) {
      if (name === 'subagents') return manager
      if (name === 'sessions') return { get: () => undefined }
      if (name === 'agents') return { get: () => undefined, list: () => [] }
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'danger-full-access', approval: 'never', workspaceRoot: '/tmp' }) }
      if (name === 'workingDirectory') return { async ensure() { return '/tmp' } }
      return undefined
    },
    workingDirectory: { async ensure() { return '/tmp' } },
    on() { return () => {} },
  }
  registerTools(ctx, config)
  return tools
}

test('F2 nested V2 spawn inherits empty environment grant and preserves caller path entry', async () => {
  const { registerTools } = await import(fileUrl('src/tools.js'))
  const { lookupSubagentPath, resetSubagentPaths } = await import(fileUrl('src/subagent-paths.js'))
  const { spawnedAgentSettings, resetSpawnedAgentSettingsForTest } = await import(fileUrl('src/multi-agent-runtime.js'))
  resetSubagentPaths()
  resetSpawnedAgentSettingsForTest()
  const home = tempDir('r10-spawn-env')
  try {
    writeFileSync(join(home, 'config.toml'), '[features.multi_agent_v2]\nexpose_spawn_agent_environment_ids = true\n')
    let count = 0
    const rootAgent = { id: 'root-v2', session: { id: 'root-v2', header: { id: 'root-v2' } } }
    const manager = {
      rootOf: () => rootAgent,
      async startActivation(spec) {
        count += 1
        const id = `v2-child-${count}`
        return { childId: id, name: spec.name ?? `agent-${count}`, sessionId: id, childSessionId: id, result: new Promise(() => {}), async dispose() {} }
      },
      async resolveName(_a, name) { return String(name) },
    }
    const tools = makeSpawnToolsRaw(registerTools, manager, { codexHome: home })
    const spawn = tools.get('spawn_agent')
    await spawn.execute({ message: 'work', task_name: 'worker', fork_turns: 'none', environment_ids: [] }, { agent: rootAgent, signal: undefined })
    const childBefore = lookupSubagentPath('v2-child-1')
    assert.deepEqual(childBefore?.environmentIds, [])
    const childAgent = { id: 'v2-child-1', session: { id: 'v2-child-1', header: { id: 'v2-child-1', parentSession: 'root-v2' } } }
    await spawn.execute({ message: 'subwork', task_name: 'sub', fork_turns: 'none' }, { agent: childAgent, signal: undefined })
    const childAfter = lookupSubagentPath('v2-child-1')
    assert.equal(childAfter?.taskPath, '/root/worker')
    assert.equal(childAfter?.nickname, childBefore?.nickname)
    assert.deepEqual(childAfter?.environmentIds, [])
    assert.deepEqual(spawnedAgentSettings('v2-child-2')?.environmentIds, [])
    assert.deepEqual(lookupSubagentPath('v2-child-2')?.environmentIds, [])
  } finally {
    resetSpawnedAgentSettingsForTest()
    resetSubagentPaths()
    rmSync(home, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- F3

test('F3 config-layer role declarations merge field-by-field', async () => {
  const { loadMultiAgentConfig, resolveAgentRole } = await import(fileUrl('src/multi-agent-config.js'))
  const home = tempDir('r10-layers')
  try {
    writeFileSync(join(home, 'config.toml'), '[agents.researcher]\ndescription = "Base role."\nconfig_file = "./researcher.toml"\nnickname_candidates = ["Atlas"]\n')
    writeFileSync(join(home, 'researcher.toml'), 'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "high"\ndeveloper_instructions = "INSTR"\n')
    writeFileSync(join(home, 'profile.config.toml'), '[agents.researcher]\nnickname_candidates = ["Overlay"]\n')
    const merged = loadMultiAgentConfig({ codexHome: home, profile: 'profile', env: {} })
    const role = resolveAgentRole(merged, 'researcher')
    assert.deepEqual(role.nickname_candidates, ['Overlay'])
    assert.equal(role.description, 'Base role.')
    assert.equal(role.config_file, join(home, 'researcher.toml'))
    assert.equal(role.config?.developer_instructions, 'INSTR')
    assert.equal(role.config?.model_reasoning_effort, 'high')

    writeFileSync(join(home, 'profile2.config.toml'), '[agents.researcher]\ndescription = "Overlay role."\n')
    const merged2 = loadMultiAgentConfig({ codexHome: home, profile: 'profile2', env: {} })
    const role2 = resolveAgentRole(merged2, 'researcher')
    assert.equal(role2.description, 'Overlay role.')
    assert.equal(role2.config_file, join(home, 'researcher.toml'))
    assert.equal(role2.config?.developer_instructions, 'INSTR')
    assert.deepEqual(role2.nickname_candidates, ['Atlas'])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- F4

test('F4 forward route enforces role tools, developer instructions, skills and no-environment', async () => {
  const { createCodexForwardingAdapter } = await import(fileUrl('src/provider.js'))
  const { rememberSpawnedAgentSettings, resetSpawnedAgentSettingsForTest } = await import(fileUrl('src/multi-agent-runtime.js'))
  resetSpawnedAgentSettingsForTest()
  const home = tempDir('r10-forward-role')
  try {
    const codexHome = join(home, 'codex-home')
    mkdirSync(join(codexHome, 'skills', 'demo'), { recursive: true })
    mkdirSync(join(codexHome, 'skills', 'keep'), { recursive: true })
    writeFileSync(join(codexHome, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: disabled demo skill\n---\nbody\n')
    writeFileSync(join(codexHome, 'skills', 'keep', 'SKILL.md'), '---\nname: keep\ndescription: kept skill\n---\nbody\n')
    const session = { id: 'child-sess', header: { id: 'child-sess', origin: 'subagent', delegationDepth: 1, parentSession: 'root-sess' } }
    const seen = []
    const ctx = {
      get(name) {
        if (name === 'sessions') return { get: (id) => (id === session.id ? session : undefined) }
        if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'danger-full-access', approval: 'never', workspaceRoot: '/tmp' }) }
        return undefined
      },
      llm: {
        async resolveModelInfo(provider, model) { return { provider, id: model, name: model } },
        async *stream(options) { seen.push(options); yield { type: 'finish', reason: { kind: 'stop' } } },
      },
    }
    rememberSpawnedAgentSettings('child-sess', {
      roleName: 'researcher',
      developerInstructions: 'ROLE-DEV-INSTRUCTIONS',
      features: { shell_tool: false, request_permissions_tool: false },
      skills: { includeInstructions: false, disabledNames: ['demo'], bundledEnabled: false },
      environmentIds: [],
    })
    const adapter = createCodexForwardingAdapter(ctx, { provider: 'codex-replica', upstreamProvider: 'wbcn', codexHome, skillsInstructions: true })
    const tools = [
      { name: 'exec_command', description: 'shell' },
      { name: 'write_stdin', description: 'stdin' },
      { name: 'request_permissions', description: 'perms' },
      { name: 'exec', description: 'code mode' },
      { name: 'view_image', description: 'img' },
    ]
    const options = {
      provider: 'codex-replica',
      model: 'deepseek-v4.1-flash',
      sessionId: 'child-sess',
      messages: [
        { role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'CODEX SYSTEM' }] },
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] },
      ],
      tools,
    }
    for await (const _ of adapter.stream(options)) { /* drain */ }
    const upstream = seen.at(-1)
    const names = upstream.tools.map((tool) => tool.name)
    assert.equal(names.includes('exec_command'), false)
    assert.equal(names.includes('write_stdin'), false)
    assert.equal(names.includes('request_permissions'), false)
    assert.ok(names.includes('view_image'))
    const sys = upstream.messages[0].content.map((part) => part.text).join('\n\n')
    assert.ok(sys.includes('ROLE-DEV-INSTRUCTIONS'))
    assert.equal(sys.includes('<skills_instructions>'), false)
    assert.equal(sys.includes('disabled demo skill'), false)
    assert.ok(sys.includes('status="unavailable"'))
  } finally {
    resetSpawnedAgentSettingsForTest()
    rmSync(home, { recursive: true, force: true })
  }
})

test('F4 forward route keeps allowed skills while filtering disabled role skills', async () => {
  const { createCodexForwardingAdapter } = await import(fileUrl('src/provider.js'))
  const { rememberSpawnedAgentSettings, resetSpawnedAgentSettingsForTest } = await import(fileUrl('src/multi-agent-runtime.js'))
  resetSpawnedAgentSettingsForTest()
  const home = tempDir('r10-forward-skills')
  try {
    const codexHome = join(home, 'codex-home')
    mkdirSync(join(codexHome, 'skills', 'demo'), { recursive: true })
    mkdirSync(join(codexHome, 'skills', 'keep'), { recursive: true })
    writeFileSync(join(codexHome, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: disabled demo skill\n---\nbody\n')
    writeFileSync(join(codexHome, 'skills', 'keep', 'SKILL.md'), '---\nname: keep\ndescription: kept skill\n---\nbody\n')
    const session = { id: 'child-sess', header: { id: 'child-sess', origin: 'subagent', delegationDepth: 1, parentSession: 'root-sess' } }
    const seen = []
    const ctx = {
      get(name) {
        if (name === 'sessions') return { get: (id) => (id === session.id ? session : undefined) }
        if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'danger-full-access', approval: 'never', workspaceRoot: '/tmp' }) }
        return undefined
      },
      llm: {
        async resolveModelInfo(provider, model) { return { provider, id: model, name: model } },
        async *stream(options) { seen.push(options); yield { type: 'finish', reason: { kind: 'stop' } } },
      },
    }
    rememberSpawnedAgentSettings('child-sess', { roleName: 'researcher', skills: { disabledNames: ['demo'] }, features: { shell_tool: false } })
    const adapter = createCodexForwardingAdapter(ctx, { provider: 'codex-replica', upstreamProvider: 'wbcn', codexHome, skillsInstructions: true })
    for await (const _ of adapter.stream({
      provider: 'codex-replica',
      model: 'deepseek-v4.1-flash',
      sessionId: 'child-sess',
      messages: [{ role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'CODEX SYSTEM' }] }],
    })) { /* drain */ }
    const sys = seen.at(-1).messages[0].content.map((part) => part.text).join('\n\n')
    assert.ok(sys.includes('<skills_instructions>'))
    assert.ok(sys.includes('keep'))
    assert.equal(sys.includes('demo'), false)
  } finally {
    resetSpawnedAgentSettingsForTest()
    rmSync(home, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- F5

test('F5 stale lock steal race in subagent-paths preserves all concurrent path writes', async () => {
  const url = fileUrl('src/subagent-paths.js')
  const N = 4
  for (let iter = 0; iter < 2; iter += 1) {
    const home = mkdtempSync(join(tmpdir(), 'r10-path-stale-'))
    try {
      const stateDir = join(home, 'state', 'codex-replica')
      mkdirSync(stateDir, { recursive: true })
      const lock = join(stateDir, 'subagent-paths.json.lock')
      writeFileSync(lock, JSON.stringify({ token: 'dead', pid: 999999, createdAt: Date.now() - 60_000 }))
      const stale = new Date(Date.now() - 60_000)
      utimesSync(lock, stale, stale)
      const ready = join(home, 'ready')
      mkdirSync(ready)
      const go = join(home, 'go')
      const worker = (id) => new Promise((resolve, reject) => {
        const script = `
          import { existsSync, writeFileSync } from 'node:fs'
          import { rememberSubagentPath } from ${JSON.stringify(url)}
          writeFileSync(${JSON.stringify(ready)} + '/' + ${JSON.stringify(id)}, 'r')
          const sleep = new Int32Array(new SharedArrayBuffer(4))
          while (!existsSync(${JSON.stringify(go)})) Atomics.wait(sleep, 0, 0, 1)
          rememberSubagentPath(${JSON.stringify(id)}, { taskPath: '/root/${id}', rootId: 'root', name: ${JSON.stringify(id)} })
          process.stdout.write('ok')
        `
        const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
          env: { ...process.env, DSH_HOME: home },
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let err = ''
        child.stderr.on('data', (chunk) => { err += chunk })
        child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err))))
      })
      const workers = []
      for (let i = 0; i < N; i += 1) workers.push(worker(`c${i}`))
      for (let t = 0; t < 600; t += 1) {
        if (Array.from({ length: N }, (_, i) => i).every((i) => existsSync(join(ready, `c${i}`)))) break
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      writeFileSync(go, 'go')
      await Promise.all(workers)
      const disk = JSON.parse(readFileSync(join(stateDir, 'subagent-paths.json'), 'utf8'))
      assert.deepEqual(Object.keys(disk).sort(), ['c0', 'c1', 'c2', 'c3'])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }
})

// ---------------------------------------------------------------- F8

test('F8 V1 roster lines XML-escape reference and nickname', async () => {
  const { rememberSubagentPath, resetSubagentPaths, subagentRosterLines } = await import(fileUrl('src/subagent-paths.js'))
  resetSubagentPaths()
  try {
    rememberSubagentPath('root-xml', { taskPath: '/root', rootId: 'root-xml', name: 'root' })
    rememberSubagentPath('child-xml', { parentPath: '/root', rootId: 'root-xml', name: 'agent-1', reference: 'ref<1>&', nickname: 'bad</subagents><x>&' })
    const lines = subagentRosterLines(['root-xml'], { multiAgentVersion: 'v1' })
    assert.ok(lines)
    assert.equal(lines.includes('</subagents>'), false)
    assert.equal(lines.includes('<x>'), false)
    assert.match(lines, /ref&lt;1&gt;&amp;/)
    assert.match(lines, /bad&lt;\/subagents&gt;&lt;x&gt;&amp;/)
  } finally {
    resetSubagentPaths()
  }
})

// ---------------------------------------------------------------- F1 V2/V1 guards

test('F1 V2/V1 multiAgentVersion+forked persist and enforce V2 child async/colab tool guards', async () => {
  const { registerTools } = await import(fileUrl('src/tools.js'))
  const {
    spawnedAgentSettings,
    restoreSpawnedAgentSettings,
    clearSpawnedAgentSettingsMemoryForTest,
    resetSpawnedAgentSettingsForTest,
  } = await import(fileUrl('src/multi-agent-runtime.js'))
  const { resetSubagentPaths } = await import(fileUrl('src/subagent-paths.js'))
  resetSpawnedAgentSettingsForTest()
  resetSubagentPaths()
  const home = tempDir('r10-v2guard')
  try {
    const buildHarness = (model) => {
      const tools = new Map()
      let count = 0
      const rootAgent = {
        id: `root-${model}`,
        session: {
          id: `root-${model}`,
          header: { id: `root-${model}`, config: { model } },
          snapshotEvents: () => [],
          requestContext: () => ({ provider: 'codex-replica', model }),
        },
        model: { current: () => ({ provider: 'codex-replica', model }) },
      }
      const manager = {
        rootOf: () => rootAgent,
        async startActivation(spec) {
          count += 1
          const id = `child-${model}-${count}`
          return {
            childId: id,
            name: spec.name ?? `agent-${count}`,
            sessionId: id,
            childSessionId: id,
            result: new Promise(() => {}),
            async dispose() {},
          }
        },
        async resolveName(_agent, target) { return String(target) },
      }
      const ctx = {
        tools: { register(def) { tools.set(def.name, def); return () => {} }, getAll() { return [...tools.values()] } },
        get(name) {
          if (name === 'subagents') return manager
          if (name === 'sessions') return { get: () => undefined }
          if (name === 'agents') return { get: () => undefined, list: () => [] }
          if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'danger-full-access', approval: 'never', workspaceRoot: '/tmp' }) }
          if (name === 'workingDirectory') return { async ensure() { return '/tmp' } }
          return undefined
        },
        workingDirectory: { async ensure() { return '/tmp' } },
        on() { return () => {} },
      }
      registerTools(ctx, { codexHome: home, enableExecTool: true })
      return { tools, rootAgent }
    }

    // V2 non-fork child: async user tools blocked; V2 collaboration tools available.
    const v2 = buildHarness('gpt-6.3-astra')
    const spawn2 = v2.tools.get('spawn_agent')
    await spawn2.execute({ task_name: 'worker', fork_turns: 'none', message: 'do work' }, { agent: v2.rootAgent, signal: undefined })
    const nonFork = spawnedAgentSettings('child-gpt-6.3-astra-1')
    assert.equal(nonFork?.multiAgentVersion, 'v2')
    assert.equal(nonFork?.forked, false)
    // Persisted fields survive memory clear/cold restore.
    clearSpawnedAgentSettingsMemoryForTest()
    const restored = restoreSpawnedAgentSettings(['child-gpt-6.3-astra-1'])
    assert.equal(restored?.multiAgentVersion, 'v2')
    assert.equal(restored?.forked, false)
    assert.equal(spawnedAgentSettings('child-gpt-6.3-astra-1')?.forked, false)

    const childHeader = (id, parent) => ({ id, origin: 'subagent', delegationDepth: 1, parentSession: parent, config: { model: 'gpt-6.3-astra' } })
    const v2Child = {
      id: 'child-gpt-6.3-astra-1',
      session: { id: 'child-gpt-6.3-astra-1', header: childHeader('child-gpt-6.3-astra-1', 'root-gpt-6.3-astra'), snapshotEvents: () => [], requestContext: () => ({ provider: 'codex-replica', model: 'gpt-6.3-astra' }) },
      model: { current: () => ({ provider: 'codex-replica', model: 'gpt-6.3-astra' }) },
    }
    assert.throws(
      () => v2.tools.get('request_user_input_async').execute({ questions: [{ title: 'q?' }] }, { agent: v2Child, signal: undefined }),
      /request_user_input_async is not available in this agent context/,
    )
    assert.throws(
      () => v2.tools.get('send_message_to_user_async').execute({ message: 'hi' }, { agent: v2Child, signal: undefined }),
      /send_message_to_user_async is not available in this agent context/,
    )
    const models = await v2.tools.get('list_agent_models').execute({}, { agent: v2Child, signal: undefined })
    assert.equal(typeof models, 'string')
    assert.ok(models.length > 0)
    await spawn2.execute({ task_name: 'sub', fork_turns: 'none', message: 'nested' }, { agent: v2Child, signal: undefined })
    assert.equal(spawnedAgentSettings('child-gpt-6.3-astra-2')?.multiAgentVersion, 'v2')
    await assert.rejects(
      async () => v2.tools.get('wait_agent').execute({ targets: ['not-a-uuid'] }, { agent: v2Child, signal: undefined }),
      (error) => !/not available in this agent context/.test(error.message),
    )

    // V2 forked child: async user tools are not blocked by the non-fork guard.
    await spawn2.execute({ task_name: 'forked', fork_turns: 'all', message: 'fork' }, { agent: v2.rootAgent, signal: undefined })
    assert.equal(spawnedAgentSettings('child-gpt-6.3-astra-3')?.forked, true)
    const v2Fork = {
      id: 'child-gpt-6.3-astra-3',
      session: { id: 'child-gpt-6.3-astra-3', header: childHeader('child-gpt-6.3-astra-3', 'root-gpt-6.3-astra'), snapshotEvents: () => [], requestContext: () => ({ provider: 'codex-replica', model: 'gpt-6.3-astra' }) },
      model: { current: () => ({ provider: 'codex-replica', model: 'gpt-6.3-astra' }) },
    }
    await assert.rejects(
      async () => v2.tools.get('request_user_input_async').execute({ questions: [{ title: 'q?' }] }, { agent: v2Fork, signal: undefined }),
      /requires the userQuestions service/,
    )
    await assert.rejects(
      async () => v2.tools.get('send_message_to_user_async').execute({ message: 'hi' }, { agent: v2Fork, signal: undefined }),
      /requires the userQuestions service/,
    )

    // V1 child: collaboration tools blocked, async user tools not blocked by the V2 guard.
    resetSubagentPaths()
    const v1 = buildHarness('gpt-5.5')
    const spawn1 = v1.tools.get('spawn_agent')
    await spawn1.execute({ message: 'v1 work', fork_context: false }, { agent: v1.rootAgent, signal: undefined })
    const v1Settings = spawnedAgentSettings('child-gpt-5.5-1')
    assert.equal(v1Settings?.multiAgentVersion, 'v1')
    assert.equal(v1Settings?.forked, false)
    const v1Child = {
      id: 'child-gpt-5.5-1',
      session: { id: 'child-gpt-5.5-1', header: { id: 'child-gpt-5.5-1', origin: 'subagent', delegationDepth: 1, parentSession: 'root-gpt-5.5', config: { model: 'gpt-5.5' } }, snapshotEvents: () => [], requestContext: () => ({ provider: 'codex-replica', model: 'gpt-5.5' }) },
      model: { current: () => ({ provider: 'codex-replica', model: 'gpt-5.5' }) },
    }
    await assert.rejects(
      async () => v1.tools.get('request_user_input_async').execute({ questions: [{ title: 'q?' }] }, { agent: v1Child, signal: undefined }),
      /requires the userQuestions service/,
    )
    for (const [name, args] of [
      ['spawn_agent', { message: 'nested', fork_context: false }],
      ['wait_agent', { targets: ['not-a-uuid'] }],
      ['list_agent_models', {}],
    ]) {
      assert.throws(
        () => v1.tools.get(name).execute(args, { agent: v1Child, signal: undefined }),
        new RegExp(`${name} is not available in this agent context`),
      )
    }
  } finally {
    resetSpawnedAgentSettingsForTest()
    resetSubagentPaths()
    rmSync(home, { recursive: true, force: true })
  }
})
