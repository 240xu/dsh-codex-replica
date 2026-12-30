import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  applyCodexTransportDefaults,
  buildResponsesRequest,
  streamResponses,
} from '../src/responses-transport.js'
import { registerContext } from '../src/context.js'
import { mirroredSkillDirName, safeSkillMirrorName } from '../src/skills-mirror.js'
import { registerCodexCommands } from '../src/commands.js'
import { parseMcpToolName, sanitizeMcpToolNameComponent } from '../src/mcp-tools.js'
import { filterCodexMessages } from '../src/provider.js'
import { permissionTextFor, resolvePolicy } from '../src/policy.js'

const PERMISSIONS = 'Filesystem sandboxing defines which files can be read or written. `sandbox_mode` is `danger-full-access`: No filesystem sandboxing - all commands are permitted. Network access is enabled.\nApproval policy is currently never.'

function sseResponse(events) {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function contextHarness({ skills, cwd }) {
  const listeners = new Map()
  const ctx = {
    on(event, handler) {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
      return () => {}
    },
    get(name) {
      if (name === 'skills') return skills
      return undefined
    },
    workingDirectory: {
      async ensure() { return cwd },
      host() { return undefined },
    },
  }
  const state = {
    startInjected: new Set(),
    modes: new Map(),
    lastModes: new Map(),
    fingerprints: new Map(),
    snapshots: new Map(),
    goalObjectives: new Map(),
  }
  return { ctx, listeners, state }
}

function sessionWith(events = []) {
  return {
    id: 'skills-session',
    header: { id: 'skills-session' },
    snapshotEvents() { return events },
    surface: { nodes: events.map((event) => event.seq) },
  }
}

function commandsHarness(services = {}) {
  const registered = new Map()
  const ctx = {
    get(name) {
      if (name === 'commands') {
        return {
          register(definition) {
            if (registered.has(definition.name)) throw new Error(`duplicate ${definition.name}`)
            registered.set(definition.name, definition)
            return () => {}
          },
        }
      }
      return services[name]
    },
    effect(fn) { return fn() },
  }
  return { ctx, registered }
}

test('MCP names follow official Responses API sanitization with raw names preserved', () => {
  assert.equal(sanitizeMcpToolNameComponent('chrome-devtools'), 'chrome_devtools')
  assert.equal(sanitizeMcpToolNameComponent('get-file'), 'get_file')
  assert.equal(sanitizeMcpToolNameComponent('a.b/c:d'), 'a_b_c_d')
  assert.equal(sanitizeMcpToolNameComponent(''), '_')
  assert.equal(sanitizeMcpToolNameComponent('工具'), '__')
  assert.deepEqual(parseMcpToolName('mcp__chrome-devtools__navigate_page'), {
    server: 'chrome-devtools',
    namespace: 'mcp__chrome_devtools',
    member: 'navigate_page',
    rawMember: 'navigate_page',
  })
  assert.deepEqual(parseMcpToolName('mcp__open-design__get-file'), {
    server: 'open-design',
    namespace: 'mcp__open_design',
    member: 'get_file',
    rawMember: 'get-file',
  })
})

test('classic deferred MCP context and tool_search_output expose sanitized names', () => {
  const config = { ...applyCodexTransportDefaults({}), skillsInstructions: false, __permissionText: PERMISSIONS }
  const tools = [
    { name: 'exec_command', description: 'exec', parameters: { type: 'object', properties: {} } },
    { name: 'tool_search', description: 'search', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
    { name: 'mcp__chrome-devtools__navigate_page', description: 'Navigate a page', parameters: { type: 'object', properties: {} } },
    { name: 'mcp__open-design__get-file', description: 'Read a design file', parameters: { type: 'object', properties: { file_id: { type: 'string' } } } },
  ]
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    system: 'BASE PROMPT\n\nFilesystem sandboxing defines which files can be read or written.',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'inspect the design' }] },
      { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'tool-call', id: 'ts1', name: 'tool_search', arguments: '{"query":"navigate"}' }] },
      {
        role: 'tool',
        source: { kind: 'tool', callId: 'ts1' },
        toolCallId: 'ts1',
        content: [{ type: 'text', text: 'Available deferred tools: mcp__chrome-devtools__navigate_page, mcp__open-design__get-file' }],
      },
    ],
    tools,
  }, config)
  assert.equal(body.tools.some((tool) => tool.name?.startsWith('mcp__')), false)
  const developer = body.input.find((item) => item.role === 'developer' && item.content.some((part) => part.text.startsWith('<tools>')))
  const toolsText = developer.content.find((part) => part.text.startsWith('<tools>')).text
  assert.match(toolsText, /- mcp__chrome_devtools\n/)
  assert.match(toolsText, /- mcp__open_design\n/)
  assert.equal(toolsText.includes('mcp__chrome-devtools'), false)
  assert.equal(toolsText.includes('mcp__open-design'), false)
  const output = body.input.find((item) => item.type === 'tool_search_output')
  assert.ok(output)
  const chrome = output.tools.find((entry) => entry.name === 'mcp__chrome_devtools')
  assert.ok(chrome)
  assert.deepEqual(chrome.tools.map((entry) => entry.name), ['navigate_page'])
  const openDesign = output.tools.find((entry) => entry.name === 'mcp__open_design')
  assert.ok(openDesign)
  assert.deepEqual(openDesign.tools.map((entry) => entry.name), ['get_file'])
})

test('model MCP namespace calls reverse-resolve to real host tool names and arguments', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  const calls = [
    { namespace: 'mcp__chrome_devtools', name: 'navigate_page', arguments: '{"url":"https://example.test"}' },
    { namespace: 'mcp__open_design', name: 'get_file', arguments: '{"file_id":"f1"}' },
  ]
  globalThis.fetch = async () => sseResponse([
    ...calls.map((call, index) => ({
      type: 'response.output_item.done',
      output_index: index,
      item: {
        type: 'function_call',
        status: 'completed',
        call_id: `call_${index}`,
        namespace: call.namespace,
        name: call.name,
        arguments: call.arguments,
      },
    })),
    { type: 'response.completed', response: { id: 'r', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ])
  const rawTools = [
    {
      name: 'mcp__chrome-devtools__navigate_page',
      description: 'Navigate a page',
      parameters: { type: 'object', properties: {} },
      execute: async (args) => ({ tool: 'navigate', args }),
    },
    {
      name: 'mcp__open-design__get-file',
      description: 'Read a design file',
      parameters: { type: 'object', properties: {} },
      execute: async (args) => ({ tool: 'get-file', args }),
    },
  ]
  try {
    const chunks = []
    for await (const chunk of streamResponses({ get() { return undefined } }, {
      model: 'gpt-5.5',
      system: 'BASE',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }],
      tools: [
        { name: 'exec_command', description: 'exec', parameters: { type: 'object', properties: {} } },
        ...rawTools,
      ],
    }, {
      ...applyCodexTransportDefaults({}),
      skillsInstructions: false,
      baseURL: 'http://mock.invalid/v1',
      apiKeyEnv: 'WBCN_API_KEY',
    })) {
      chunks.push(chunk)
    }
    const ends = chunks.filter((chunk) => chunk.type === 'block-end').map((chunk) => chunk.block)
    assert.deepEqual(ends.map((block) => block.name), [
      'mcp__chrome-devtools__navigate_page',
      'mcp__open-design__get-file',
    ])
    const byName = new Map(rawTools.map((tool) => [tool.name, tool]))
    const firstResult = await byName.get(ends[0].name).execute(JSON.parse(ends[0].arguments))
    const secondResult = await byName.get(ends[1].name).execute(JSON.parse(ends[1].arguments))
    assert.deepEqual(firstResult, { tool: 'navigate', args: { url: 'https://example.test' } })
    assert.deepEqual(secondResult, { tool: 'get-file', args: { file_id: 'f1' } })
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('flat sanitized MCP calls also reverse-resolve to real host tool names', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  globalThis.fetch = async () => sseResponse([
    {
      type: 'response.output_item.done',
      output_index: 0,
      item: {
        type: 'function_call',
        status: 'completed',
        call_id: 'call_flat',
        name: 'mcp__open_design__get_file',
        arguments: '{"file_id":"f2"}',
      },
    },
    { type: 'response.completed', response: { id: 'r', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ])
  try {
    const chunks = []
    for await (const chunk of streamResponses({ get() { return undefined } }, {
      model: 'gpt-5.5',
      system: 'BASE',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }],
      tools: [
        { name: 'exec_command', description: 'exec', parameters: { type: 'object', properties: {} } },
        { name: 'mcp__open-design__get-file', description: 'Read a design file', parameters: { type: 'object', properties: {} }, execute: async () => 'x' },
      ],
    }, {
      ...applyCodexTransportDefaults({}),
      skillsInstructions: false,
      baseURL: 'http://mock.invalid/v1',
      apiKeyEnv: 'WBCN_API_KEY',
    })) {
      chunks.push(chunk)
    }
    const ends = chunks.filter((chunk) => chunk.type === 'block-end').map((chunk) => chunk.block)
    assert.deepEqual(ends.map((block) => block.name), ['mcp__open-design__get-file'])
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
  }
})

test('DSH skills are mirrored under codexHome/skills/.dsh-skills and paths stay clean', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-skills-mirror-'))
  try {
    const cwd = join(root, 'workspace')
    const codexHome = join(root, 'codex-home')
    const skillDir = join(root, 'outside', 'demo-skill')
    await mkdir(cwd, { recursive: true })
    await mkdir(codexHome, { recursive: true })
    await mkdir(join(skillDir, 'references'), { recursive: true })
    await writeFile(join(skillDir, 'SKILL.md'), '---\nname: demo\ndescription: Demo skill\n---\n\nDEMO BODY\n', 'utf8')
    await writeFile(join(skillDir, 'references', 'guide.md'), 'GUIDE BODY\n', 'utf8')
    const runtimeContent = '---\nname: runtime\ndescription: Runtime skill\n---\n\nRUNTIME BODY\n'
    const skills = {
      async snapshot() {
        return {
          complete: true,
          skills: [
            {
              name: 'demo',
              description: 'Demo skill',
              invocation: { modelInvocable: true, userInvocable: true },
              source: 'project-dsh',
              provider: 'filesystem',
              path: join(skillDir, 'SKILL.md'),
              resourceBase: { kind: 'directory', path: skillDir },
            },
            {
              name: 'runtime',
              description: 'Runtime skill',
              invocation: { modelInvocable: true, userInvocable: true },
              source: 'runtime',
              provider: 'superpowers-bootstrap',
              resourceBase: { kind: 'opaque', description: 'runtime' },
            },
          ],
        }
      },
      async get(name) {
        if (name === 'runtime') return { name: 'runtime', description: 'Runtime skill', content: runtimeContent }
        return undefined
      },
    }
    const { ctx, listeners, state } = contextHarness({ cwd, skills })
    registerContext(ctx, state, { codexHome })
    const preStep = listeners.get('agent/pre-step')[0]
    const user = { role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hello' }] }
    const payload = { agent: { id: 'agent-mirror', session: sessionWith([]) }, messages: [user], signal: new AbortController().signal }
    const result = await preStep(payload, async () => ({ kind: 'enter', messages: [user] }))
    const catalog = result.messages.find((message) => message.source?.kind === 'codex-skills')
    assert.ok(catalog)
    const mirrorRoot = join(codexHome, 'skills', '.dsh-skills')
    const demoEntry = catalog.source.entries.find((entry) => entry.name === 'demo')
    const runtimeEntry = catalog.source.entries.find((entry) => entry.name === 'runtime')
    const demoDirName = mirroredSkillDirName({ name: 'demo', filePath: join(skillDir, 'SKILL.md') })
    const runtimeDirName = mirroredSkillDirName({ name: 'runtime', content: runtimeContent })
    assert.equal(demoEntry.filePath, join(mirrorRoot, demoDirName, 'SKILL.md'))
    assert.equal(runtimeEntry.filePath, join(mirrorRoot, runtimeDirName, 'SKILL.md'))
    assert.equal(catalog.source.entries.some((entry) => String(entry.filePath ?? '').includes('/opt/')), false)
    assert.equal(lstatSync(join(mirrorRoot, demoDirName)).isSymbolicLink(), true)
    assert.equal(readlinkSync(join(mirrorRoot, demoDirName)), skillDir)
    assert.equal(await readFile(join(mirrorRoot, demoDirName, 'SKILL.md'), 'utf8'), await readFile(join(skillDir, 'SKILL.md'), 'utf8'))
    assert.equal(await readFile(join(mirrorRoot, demoDirName, 'references', 'guide.md'), 'utf8'), 'GUIDE BODY\n')
    assert.equal(await readFile(join(mirrorRoot, runtimeDirName, 'SKILL.md'), 'utf8'), runtimeContent)

    const kept = join(codexHome, 'skills', 'keep-me')
    await mkdir(kept, { recursive: true })
    await writeFile(join(kept, 'SKILL.md'), 'KEEP\n', 'utf8')
    await mkdir(join(mirrorRoot, 'other-session-skill'), { recursive: true })
    await writeFile(join(mirrorRoot, 'other-session-skill', 'SKILL.md'), 'OTHER\n', 'utf8')
    await symlink('/nonexistent/mirror-target', join(mirrorRoot, 'broken-entry'))
    const payloadAgain = { agent: { id: 'agent-mirror-2', session: sessionWith([]) }, messages: [user], signal: new AbortController().signal }
    await preStep(payloadAgain, async () => ({ kind: 'enter', messages: [user] }))
    assert.equal(existsSync(join(mirrorRoot, 'broken-entry')), false)
    assert.equal(existsSync(join(mirrorRoot, 'other-session-skill', 'SKILL.md')), true)
    assert.equal(existsSync(join(kept, 'SKILL.md')), true)
    assert.equal(lstatSync(join(mirrorRoot, demoDirName)).isSymbolicLink(), true)

    const body = buildResponsesRequest({
      model: 'gpt-5.5',
      system: 'BASE PROMPT\n\nFilesystem sandboxing defines which files can be read or written.',
      messages: [
        catalog,
        user,
      ],
      tools: [
        { name: 'exec_command', description: 'exec', parameters: { type: 'object', properties: {} } },
        { name: 'skills__list', description: 'List skills', parameters: { type: 'object', properties: {} } },
        { name: 'skills__read', description: 'Read skill', parameters: { type: 'object', properties: { package: { type: 'string' } }, required: ['package'] } },
      ],
    }, {
      ...applyCodexTransportDefaults({}),
      skillsInstructions: true,
      codexHome,
      __permissionText: PERMISSIONS,
      toolsContext: false,
    })
    const skillsText = body.input
      .filter((item) => item.role === 'developer')
      .flatMap((item) => item.content)
      .map((part) => part.text)
      .find((text) => text.startsWith('<skills_instructions>'))
    assert.ok(skillsText)
    assert.match(skillsText, new RegExp(`- \`r\\d+\` = \`${mirrorRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\``))
    assert.equal(skillsText.includes(skillDir), false)
    assert.equal(skillsText.includes('/opt/'), false)
    assert.match(skillsText, /- demo: \(file: r\d+\/file-demo-[0-9a-f]{8}\/SKILL\.md\)/)
    assert.match(skillsText, /- runtime: \(file: r\d+\/content-runtime-[0-9a-f]{8}\/SKILL\.md\)/)
    assert.equal(skillsText.includes('(package:'), false)
    assert.equal(body.tools.some((tool) => tool.name === 'skills__list' || tool.name === 'skills__read'), false)
    assert.equal(body.tools.some((tool) => tool.name === 'skills'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('unmirrored package skills keep a pathless fallback and expose skills tools', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-skills-fallback-'))
  try {
    const cwd = join(root, 'workspace')
    const codexHome = join(root, 'codex-home')
    await mkdir(cwd, { recursive: true })
    await mkdir(codexHome, { recursive: true })
    const skills = {
      async snapshot() {
        return {
          complete: true,
          skills: [{
            name: 'runtime',
            description: 'Runtime skill',
            invocation: { modelInvocable: true, userInvocable: true },
            source: 'runtime',
            provider: 'remote',
            resourceBase: { kind: 'opaque', description: 'remote' },
          }],
        }
      },
    }
    const { ctx, listeners, state } = contextHarness({ cwd, skills })
    registerContext(ctx, state, { codexHome })
    const preStep = listeners.get('agent/pre-step')[0]
    const user = { role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hello' }] }
    const result = await preStep(
      { agent: { id: 'agent-fallback', session: sessionWith([]) }, messages: [user], signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [user] }),
    )
    const catalog = result.messages.find((message) => message.source?.kind === 'codex-skills')
    assert.ok(catalog)
    const entry = catalog.source.entries.find((item) => item.name === 'runtime')
    assert.equal(entry.filePath, undefined)
    assert.equal(entry.unmirrored, true)
    const body = buildResponsesRequest({
      model: 'gpt-5.5',
      system: 'BASE PROMPT\n\nFilesystem sandboxing defines which files can be read or written.',
      messages: [catalog, user],
      tools: [
        { name: 'exec_command', description: 'exec', parameters: { type: 'object', properties: {} } },
        { name: 'skills__list', description: 'List skills', parameters: { type: 'object', properties: {} } },
        { name: 'skills__read', description: 'Read skill', parameters: { type: 'object', properties: { package: { type: 'string' } }, required: ['package'] } },
      ],
    }, {
      ...applyCodexTransportDefaults({}),
      skillsInstructions: true,
      codexHome,
      __permissionText: PERMISSIONS,
      toolsContext: false,
    })
    const skillsNamespace = body.tools.find((tool) => tool.name === 'skills')
    assert.ok(skillsNamespace)
    assert.equal(skillsNamespace.type, 'namespace')
    assert.deepEqual(skillsNamespace.tools.map((tool) => tool.name), ['list', 'read'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Codex preset registers official plan, review, goal, and permissions commands', () => {
  const { ctx, registered } = commandsHarness()
  registerCodexCommands(ctx, { modes: new Map() })
  assert.deepEqual([...registered.keys()].sort(), ['goal', 'permissions', 'plan', 'review'])
  assert.equal(registered.has('codex-plan'), false)
  assert.equal(registered.has('codex-default'), false)
  assert.equal(registered.has('codex-review'), false)
  assert.equal(registered.get('plan').description, 'switch to Plan mode')
  assert.equal(registered.get('review').description, 'review my current changes and find issues')
  assert.equal(registered.get('goal').description, 'set or view the goal for a long-running task')
  assert.equal(registered.get('permissions').description, 'choose what Codex is allowed to do')
  assert.equal(registered.get('goal').input.attachments, true)
  assert.match(registered.get('goal').input.hint, /\[<objective>\|clear\|edit <objective>\|pause\|resume\]/)
  assert.equal(registered.get('permissions').input.hint, '[read-only|workspace-write|full-access]')
})

test('goal command mutates the goal and injects the official user_goal context fragment', async () => {
  let current
  const goalCalls = []
  const goals = {
    get() { return current },
    create(_agent, { objective }) {
      goalCalls.push(['create', objective])
      current = { id: 'goal-1', revision: 1, objective, phase: 'active', createdAt: 1, updatedAt: 1, roundsStarted: 0, maxGoalRounds: 256, activation: 'armed' }
      return current
    },
    edit(_agent, ref, { objective }) {
      goalCalls.push(['edit', ref, objective])
      current = { ...current, revision: current.revision + 1, objective }
      return current
    },
    pause(_agent, ref) {
      goalCalls.push(['pause', ref])
      current = { ...current, revision: current.revision + 1, phase: 'paused', activation: 'disarmed' }
      return current
    },
    resume(_agent, ref) {
      goalCalls.push(['resume', ref])
      current = { ...current, revision: current.revision + 1, phase: 'active', activation: 'armed' }
      return current
    },
    clear(_agent, ref) {
      goalCalls.push(['clear', ref])
      const cleared = { id: current.id, revision: current.revision + 1 }
      current = undefined
      return cleared
    },
  }
  const { ctx, registered } = commandsHarness({ goals })
  registerCodexCommands(ctx, { modes: new Map() })
  const appended = []
  const followups = []
  const steers = []
  const agent = {
    id: 'goal-agent',
    session: {
      append(type, data, options) {
        appended.push({ type, data, options })
        return { seq: appended.length }
      },
      snapshotEvents: () => [],
    },
    followup(message) { followups.push(message) },
    steer(message) { steers.push(message) },
  }
  const handler = registered.get('goal').handler

  const created = await handler({ agent, rawInput: 'ship the feature', attachments: [] })
  assert.equal(created.kind, 'success')
  assert.deepEqual(goalCalls.at(-1), ['create', 'ship the feature'])
  assert.equal(followups.length, 0)
  assert.equal(steers.length, 0)
  assert.equal(appended.length, 1)
  assert.equal(appended[0].type, 'user/message')
  assert.equal(appended[0].options?.surfaceOp, 'append')
  assert.equal(appended[0].data.role, 'user')
  assert.equal(appended[0].data.source.kind, 'codex-user-goal')
  assert.equal(
    appended[0].data.content[0].text,
    '<codex_internal_context source="user_goal">\nUser set the goal: "ship the feature"\nUser set goal status: "active".\n</codex_internal_context>',
  )

  const edited = await handler({ agent, rawInput: 'edit ship it safely', attachments: [] })
  assert.equal(edited.kind, 'success')
  assert.deepEqual(goalCalls.at(-1), ['edit', { id: 'goal-1', revision: 1 }, 'ship it safely'])
  assert.equal(
    appended.at(-1).data.content[0].text,
    '<codex_internal_context source="user_goal">\nUser set the goal: "ship it safely"\nUser set goal status: "active".\n</codex_internal_context>',
  )

  const paused = await handler({ agent, rawInput: 'pause', attachments: [] })
  assert.equal(paused.kind, 'success')
  assert.deepEqual(goalCalls.at(-1), ['pause', { id: 'goal-1', revision: 2 }])
  assert.equal(
    appended.at(-1).data.content[0].text,
    '<codex_internal_context source="user_goal">\nUser set goal status: "paused".\n</codex_internal_context>',
  )

  const resumed = await handler({ agent, rawInput: 'resume', attachments: [] })
  assert.equal(resumed.kind, 'success')
  assert.deepEqual(goalCalls.at(-1), ['resume', { id: 'goal-1', revision: 3 }])
  assert.equal(
    appended.at(-1).data.content[0].text,
    '<codex_internal_context source="user_goal">\nUser set goal status: "active".\n</codex_internal_context>',
  )

  const replaced = await handler({ agent, rawInput: 'replace with new objective', attachments: [] })
  assert.equal(replaced.kind, 'success')
  assert.deepEqual(goalCalls.slice(-2), [
    ['clear', { id: 'goal-1', revision: 4 }],
    ['create', 'replace with new objective'],
  ])
  assert.equal(
    appended.at(-1).data.content[0].text,
    '<codex_internal_context source="user_goal">\nUser set the goal: "replace with new objective"\nUser set goal status: "active".\n</codex_internal_context>',
  )

  const cleared = await handler({ agent, rawInput: 'clear', attachments: [] })
  assert.equal(cleared.kind, 'success')
  assert.equal(
    appended.at(-1).data.content[0].text,
    '<codex_internal_context source="user_goal">\nUser cleared the goal.\n</codex_internal_context>',
  )

  const noGoal = await handler({ agent, rawInput: '', attachments: [] })
  assert.equal(noGoal.kind, 'success')
  assert.match(noGoal.text, /No goal is currently set/)
  const before = appended.length
  const noClear = await handler({ agent, rawInput: 'clear', attachments: [] })
  assert.equal(noClear.kind, 'success')
  assert.equal(appended.length, before)

  const huge = 'x'.repeat(701)
  await handler({ agent, rawInput: huge, attachments: [] })
  assert.match(appended.at(-1).data.content[0].text, /User set the goal: \[objective omitted; exceeds the evidence limit\]\./)
  assert.match(appended.at(-1).data.content[0].text, /User set goal status: "active"\./)

  const invalidEdit = await handler({ agent, rawInput: 'edit', attachments: [] })
  assert.equal(invalidEdit.kind, 'error')
  assert.match(invalidEdit.text, /replacement objective|requires/)
})

test('user_goal fragments survive provider filtering and transport request serialization', async () => {
  const fragment = '<codex_internal_context source="user_goal">\nUser set the goal: "ship it"\nUser set goal status: "active".\n</codex_internal_context>'
  const message = {
    id: 'ug1',
    role: 'user',
    source: { kind: 'codex-user-goal', form: 'notice' },
    content: [{ type: 'text', text: fragment }],
  }
  assert.equal(filterCodexMessages([message]).length, 1)
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    system: 'BASE PROMPT\n\nFilesystem sandboxing defines which files can be read or written.',
    messages: [
      { role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hi' }] },
      message,
    ],
    tools: [],
  }, { ...applyCodexTransportDefaults({}), skillsInstructions: false, __permissionText: PERMISSIONS, toolsContext: false })
  const item = body.input.find((entry) => entry.role === 'user' && entry.content?.some((part) => part.text === fragment))
  assert.ok(item)
  assert.ok(body.input.some((entry) => entry.content?.some((part) => typeof part.text === 'string'
    && part.text.includes('<codex_internal_context source="user_goal">'))))

  const { registerContext } = await import('../src/context.js')
  const listeners = []
  const ctx = {
    on(event, handler) { if (event === 'agent/pre-step') listeners.push(handler) },
    workingDirectory: { async ensure() { return '/tmp' } },
  }
  const state = { startInjected: new Set(), modes: new Map(), lastModes: new Map(), fingerprints: new Map(), snapshots: new Map() }
  registerContext(ctx, state, {})
  const agents = []
  const preStep = listeners[0]
  const result = await preStep(
    { agent: { id: 'a', session: sessionWith([]) }, messages: [], signal: undefined },
    async () => ({ kind: 'enter', messages: [message, { role: 'user', source: { kind: 'user' }, id: 'u2', content: [{ type: 'text', text: 'hi' }] }] }),
  )
  assert.ok(result.messages.some((entry) => entry.id === 'ug1'))
  void agents
})

test('permissions command switches only the current session and drives official sandbox templates', async () => {
  const makeSession = (id) => {
    const events = []
    return {
      id,
      header: { id, cwd: '/work' },
      events,
      append(type, data) {
        events.push({ type, data })
        return { seq: events.length }
      },
      snapshotEvents() { return events },
    }
  }
  const sessions = [makeSession('s1'), makeSession('s2')]
  const sessionOrder = sessions
  const permissionState = (session) => {
    let sandbox
    let approval
    for (const event of session.events) {
      if (event.type === 'sandbox/mode') sandbox = event.data.mode
      if (event.type === 'approval/policy') approval = event.data.policy
    }
    return { sandbox, approval }
  }
  const presetSetCalls = []
  const presets = {
    'workspace-write': { sandbox: 'workspace-write', approval: 'ask', name: 'Workspace Write' },
    'danger-full-access': { sandbox: 'danger-full-access', approval: 'never', name: 'Full Access' },
  }
  const permissionPresets = {
    presets,
    names: [...Object.keys(presets)],
    resolve(name) {
      if (!Object.hasOwn(presets, name)) throw new Error(`unknown preset ${name}`)
      return presets[name]
    },
    set(session, name) {
      const spec = presets[name]
      presetSetCalls.push([session.id, name])
      session.append('permission/preset', { preset: name })
      session.append('sandbox/mode', { mode: spec.sandbox })
      session.append('approval/policy', { policy: spec.approval })
    },
    current(session) {
      const { sandbox, approval } = permissionState(session)
      for (const [name, spec] of Object.entries(presets)) {
        if (spec.sandbox === (sandbox ?? 'danger-full-access') && spec.approval === (approval ?? 'ask')) return name
      }
      return 'custom'
    },
  }
  const sandboxPolicy = {
    resolve({ session }) {
      const { sandbox } = permissionState(session)
      return { mode: sandbox ?? 'danger-full-access', workspaceRoot: session.header.cwd, networkAccess: 'restricted' }
    },
  }
  const approval = {
    effectivePolicy(session) {
      const { approval: policy } = permissionState(session)
      return policy ?? 'ask'
    },
  }
  const { ctx, registered } = commandsHarness({ permissionPresets, sandboxPolicy, approval })
  registerCodexCommands(ctx, { modes: new Map() })
  const handler = registered.get('permissions').handler
  const agent = { id: 'a1', session: sessionOrder[0] }
  const envBefore = JSON.stringify(process.env)

  const requestFor = () => {
    const policy = resolvePolicy(ctx, agent.session, '/work')
    const body = buildResponsesRequest({
      model: 'gpt-5.5',
      system: 'BASE',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
      tools: [],
    }, {
      ...applyCodexTransportDefaults({}),
      skillsInstructions: false,
      __permissionText: permissionTextFor(policy),
      __policy: policy,
      toolsContext: false,
    })
    const developer = body.input.find((item) => item.role === 'developer'
      && item.content.some((part) => part.text.startsWith('<permissions instructions>')))
    return developer.content.find((part) => part.text.startsWith('<permissions instructions>')).text
  }

  for (const [input, mode] of [
    ['read-only', 'read-only'],
    ['readonly', 'read-only'],
    ['workspace-write', 'workspace-write'],
    ['auto', 'workspace-write'],
    ['default', 'workspace-write'],
    ['full-access', 'danger-full-access'],
    ['danger-full-access', 'danger-full-access'],
    ['yolo', 'danger-full-access'],
  ]) {
    const result = await handler({ agent, rawInput: input })
    assert.equal(result.kind, 'success', input)
    const { sandbox, approval: policy } = permissionState(agent.session)
    assert.equal(sandbox, mode, input)
    assert.equal(policy, mode === 'danger-full-access' ? 'never' : 'ask', input)
    const text = requestFor()
    assert.match(text, new RegExp('`sandbox_mode` is `' + mode + '`'), input)
    if (mode === 'danger-full-access') assert.match(text, /Approval policy is currently never\./, input)
    else assert.match(text, /# Escalation Requests/, input)
  }
  assert.deepEqual(sessions[1].events, [])
  assert.equal(JSON.stringify(process.env), envBefore)
  assert.ok(presetSetCalls.some(([sessionId, name]) => sessionId === 's1' && name === 'workspace-write'))
  assert.ok(presetSetCalls.some(([sessionId, name]) => sessionId === 's1' && name === 'danger-full-access'))

  const listing = await handler({ agent, rawInput: '' })
  assert.equal(listing.kind, 'success')
  assert.match(listing.text, /read-only|workspace-write|full-access/)
  const bad = await handler({ agent, rawInput: 'bogus' })
  assert.equal(bad.kind, 'error')
  assert.match(bad.text, /read-only|workspace-write|full-access/)
})

test('permissions command falls back to session events when no preset matches', async () => {
  const events = []
  const session = {
    id: 's-fallback',
    header: { id: 's-fallback', cwd: '/work' },
    append(type, data) { events.push({ type, data }); return { seq: events.length } },
    snapshotEvents() { return events },
  }
  const sandboxPolicy = {
    resolve({ session: target }) {
      const mode = [...target.events].reverse().find((event) => event.type === 'sandbox/mode')?.data.mode
      return { mode: mode ?? 'danger-full-access', workspaceRoot: '/work' }
    },
  }
  const approval = {
    effectivePolicy(target) {
      return [...target.events].reverse().find((event) => event.type === 'approval/policy')?.data.policy ?? 'ask'
    },
  }
  const { ctx, registered } = commandsHarness({ sandboxPolicy, approval })
  registerCodexCommands(ctx, { modes: new Map() })
  const handler = registered.get('permissions').handler
  const result = await handler({ agent: { id: 'a', session }, rawInput: 'read-only' })
  assert.equal(result.kind, 'success')
  assert.deepEqual(events.map((event) => event.type), ['sandbox/mode', 'approval/policy'])
  assert.equal(events[0].data.mode, 'read-only')
  assert.equal(events[1].data.policy, 'ask')
  const policy = resolvePolicy(ctx, session, '/work')
  assert.equal(policy.mode, 'read-only')
  assert.equal(policy.approval, 'ask')
})
