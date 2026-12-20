import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildResponsesRequest, buildSkillsInstructions } from '../src/responses-transport.js'
import { applyCodexTransportDefaults } from '../src/responses-transport.js'

const PERMISSIONS = 'Filesystem sandboxing defines which files can be read or written. `sandbox_mode` is `danger-full-access`: No filesystem sandboxing - all commands are permitted. Network access is enabled.\nApproval policy is currently never.'

async function withCodexHome(fn) {
  const root = await mkdtemp(join(tmpdir(), 'codex-skills-test-'))
  try {
    await mkdir(join(root, 'skills', '.system', 'builtin'), { recursive: true })
    await writeFile(join(root, 'skills', '.system', 'builtin', 'SKILL.md'), '---\nname: builtin\ndescription: Built in\n---\n', 'utf8')
    await fn(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('DSH skills merge into Codex skills instructions with roots and package entries', async () => {
  await withCodexHome(async (root) => {
    const instructions = buildSkillsInstructions(root, true, [
      { name: 'demo', description: 'Demo skill', filePath: '/opt/skills/demo/SKILL.md' },
      { name: 'builtin', description: 'Duplicate builtin', filePath: '/opt/skills/dupe/SKILL.md' },
      { name: 'runtime', description: 'Runtime skill' },
    ])
    assert.match(instructions, /- `r0` = `.*skills\/\.system`/)
    assert.match(instructions, /- `r1` = `\/opt\/skills\/demo`/)
    assert.match(instructions, /- builtin: \(file: r0\/builtin\/SKILL\.md\)/)
    assert.match(instructions, /- demo: \(file: r1\/SKILL\.md\)/)
    assert.match(instructions, /- runtime: \(package: runtime\)/)
    assert.equal(instructions.match(/- builtin:/g)?.length, 1)
    assert.match(instructions, /skills\.read/)
    assert.match(instructions, /skills\.list/)
    const noPackages = buildSkillsInstructions(root, false, [
      { name: 'demo', description: 'Demo skill', filePath: '/opt/skills/demo/SKILL.md' },
    ])
    assert.doesNotMatch(noPackages, /skills\.read/)
    assert.doesNotMatch(noPackages, /How to use skills/)
  })
})

test('hostSkillsRead exposes official Code Mode skills declarations and exec section', async () => {
  await withCodexHome(async (root) => {
    const { registerSkillsTools, OFFICIAL_SKILLS_CODE_MODE_METADATA } = await import('../src/skills-tools.js')
    const { renderCodeModeSignature } = await import('../src/all-tools.js')
    const toolMap = new Map()
    registerSkillsTools({
      tools: { register(definition) { toolMap.set(definition.name, definition); return () => {} } },
      get: () => undefined,
      workingDirectory: { async ensure() { return root } },
    })
    for (const name of ['skills__list', 'skills__read']) {
      const definition = toolMap.get(name)
      assert.equal(renderCodeModeSignature(name, {
        inputSchema: definition.parameters,
        outputSchema: definition.output.schema,
      }), OFFICIAL_SKILLS_CODE_MODE_METADATA[name].signature)
    }
    const asset = JSON.parse(readFileSync(new URL('../assets/gpt-6.3-astra/additional_tools.json', import.meta.url), 'utf8'))
    const assetExec = asset.flatMap((namespace) => namespace.tools ?? []).find((tool) => tool.name === 'exec')
    const skillsSection = readFileSync(new URL('./fixtures/official-gpt-6.3-exec-skills-section.txt', import.meta.url), 'utf8')
    const body = buildResponsesRequest({
      model: 'gpt-6.3-astra',
      system: 'BASE PROMPT\n\nFilesystem sandboxing defines which files can be read or written.',
      messages: [{ role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hi' }] }],
      tools: [assetExec, ...toolMap.values()],
    }, {
      ...applyCodexTransportDefaults({}),
      skillsInstructions: true,
      codexHome: root,
      __permissionText: PERMISSIONS,
      toolsContext: false,
      includeDshSkills: false,
      hostSkillsRead: true,
    })
    const additional = body.input.find((item) => item.type === 'additional_tools')
    assert.equal(additional.tools.some((namespace) => namespace.name === 'skills'), false)
    const execTool = additional.tools.find((namespace) => namespace.name === 'functions').tools.find((tool) => tool.name === 'exec')
    assert.equal(execTool.description, `${assetExec.description}${skillsSection}`)
    const skillsTools = toolMap.get('skills__list')
    assert.equal(skillsTools.description, OFFICIAL_SKILLS_CODE_MODE_METADATA.skills__list.description)
  })
})

test('exec description matches official indirect prefix and function prefix fixture', async () => {
  await withCodexHome(async (root) => {
    const { registerSkillsTools } = await import('../src/skills-tools.js')
    const toolMap = new Map()
    registerSkillsTools({
      tools: { register(definition) { toolMap.set(definition.name, definition); return () => {} } },
      get: () => undefined,
      workingDirectory: { async ensure() { return root } },
    }, { codexHome: root, pathlessHostSkills: true, includeDshSkills: false })
    const asset = JSON.parse(readFileSync(new URL('../assets/gpt-6.3-astra/additional_tools.json', import.meta.url), 'utf8'))
    const assetExec = asset.flatMap((namespace) => namespace.tools ?? []).find((tool) => tool.name === 'exec')
    const expected = readFileSync(new URL('./fixtures/official-gpt-6.3-exec-prefixes.txt', import.meta.url), 'utf8')
    const body = buildResponsesRequest({
      model: 'gpt-6.3-astra',
      system: 'BASE PROMPT\n\nFilesystem sandboxing defines which files can be read or written.',
      messages: [{ role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hi' }] }],
      tools: [assetExec, ...toolMap.values()],
    }, {
      ...applyCodexTransportDefaults({}),
      skillsInstructions: true,
      codexHome: root,
      __permissionText: PERMISSIONS,
      toolsContext: false,
      includeDshSkills: false,
      pathlessHostSkills: true,
      indirectDescriptionPrefixes: {
        namespaces: {
          functions: 'Functions namespace guidance.',
          skills: 'Skills namespace guidance.',
          unused_ns: 'Unused namespace guidance.',
        },
        builtin_tool_namespaces: {
          clock: 'Clock header guidance.',
          unused_builtin: 'Ignored builtin guidance.',
        },
        mcp_servers: {},
      },
      functionsNamespaceFunctionPrefixes: {
        exec_command: 'Exec function guidance.',
        view_image: 'View function guidance.',
      },
    })
    const additional = body.input.find((item) => item.type === 'additional_tools')
    const execTool = additional.tools.find((namespace) => namespace.name === 'functions').tools.find((tool) => tool.name === 'exec')
    assert.equal(execTool.description, expected)
  })
})

test('exec description renders configured custom namespace descriptions and indirect prefixes', async () => {
  const asset = JSON.parse(readFileSync(new URL('../assets/gpt-6.3-astra/additional_tools.json', import.meta.url), 'utf8'))
  const assetExec = asset.flatMap((namespace) => namespace.tools ?? []).find((tool) => tool.name === 'exec')
  const body = buildResponsesRequest({
    model: 'gpt-6.3-astra',
    system: 'BASE PROMPT\n\nFilesystem sandboxing defines which files can be read or written.',
    messages: [{ role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hi' }] }],
    tools: [assetExec, {
      name: 'editor__apply_patch',
      description: 'Apply an editor patch.',
      parameters: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'], additionalProperties: false },
      output: { schema: { type: 'string' } },
      execute: async () => '',
    }],
  }, {
    ...applyCodexTransportDefaults({}),
    skillsInstructions: false,
    __permissionText: PERMISSIONS,
    toolsContext: false,
    indirectDescriptionPrefixes: {
      namespaces: { editor: 'Editor namespace prefix.' },
      builtin_tool_namespaces: { ghost: 'Ignored unregistered builtin guidance.' },
    },
    namespaceDescriptions: { editor: 'Configured editor tools.' },
  })
  const additional = body.input.find((item) => item.type === 'additional_tools')
  const execTool = additional.tools.find((namespace) => namespace.name === 'functions').tools.find((tool) => tool.name === 'exec')
  assert.ok(execTool.description.includes(
    '## editor\nEditor namespace prefix.\n\nConfigured editor tools.\n\n### `editor__apply_patch`\nApply an editor patch.\n\nexec tool declaration:\n```ts\ndeclare const tools: { editor__apply_patch(args: { input: string; }): Promise<string>; };\n```'))
  const clockIndex = execTool.description.indexOf('## clock')
  const editorIndex = execTool.description.indexOf('## editor')
  assert.ok(clockIndex >= 0 && editorIndex > clockIndex)
})

test('codex-skills catalog messages are merged and not replayed as user input', async () => {
  await withCodexHome(async (root) => {
    const body = buildResponsesRequest({
      model: 'm',
      system: 'BASE PROMPT\n\nFilesystem sandboxing defines which files can be read or written.',
      messages: [
        { role: 'user', source: { kind: 'codex-skills', entries: [
          { name: 'demo', description: 'Demo skill', filePath: '/opt/skills/demo/SKILL.md' },
          { name: 'runtime', description: 'Runtime skill' },
        ] }, id: 'skills-1', content: [{ type: 'text', text: 'CATALOG-MARKER' }] },
        { role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'do it' }] },
      ],
      tools: [],
    }, {
      skillsInstructions: true,
      codexHome: root,
      __permissionText: PERMISSIONS,
      toolsContext: false,
    })
    const skillsText = body.input[1].content[0].text
    assert.match(skillsText, /- builtin: \(file: r0\/builtin\/SKILL\.md\)/)
    assert.match(skillsText, /- demo: \(file: r1\/SKILL\.md\)/)
    assert.match(skillsText, /- runtime: \(package: runtime\)/)
    assert.equal(body.input.some((item) => JSON.stringify(item).includes('CATALOG-MARKER')), false)
    assert.equal(body.input.filter((item) => item.role === 'user').length, 1)
  })
})

test('classic and RLite expose the skills namespace only when pathless DSH skills exist', async () => {
  await withCodexHome(async (root) => {
    const tools = [
      { name: 'exec_command', description: 'exec', parameters: { type: 'object', properties: {} } },
      { name: 'tool_search', description: 'search', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
      { name: 'skills__list', description: 'List skills', parameters: { type: 'object', properties: {} } },
      { name: 'skills__read', description: 'Read skill', parameters: { type: 'object', properties: { package: { type: 'string' } }, required: ['package'] } },
    ]
    const withEntry = (entries) => [
      { role: 'user', source: { kind: 'codex-skills', entries }, id: 'skills-1', content: [{ type: 'text', text: 'catalog' }] },
      { role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hi' }] },
    ]
    const config = {
      ...applyCodexTransportDefaults({}),
      skillsInstructions: true,
      codexHome: root,
      __permissionText: PERMISSIONS,
      toolsContext: false,
    }
    const fileOnly = buildResponsesRequest({
      model: 'm', system: 'BASE PROMPT\n\nFilesystem sandboxing defines which files can be read or written.',
      messages: withEntry([{ name: 'demo', description: 'Demo', filePath: '/opt/skills/demo/SKILL.md' }]),
      tools,
    }, config)
    assert.equal(fileOnly.tools.some((tool) => tool.name === 'skills__list' || tool.name === 'skills__read'), false)
    assert.equal(fileOnly.tools.some((tool) => tool.name === 'skills'), false)

    const withPathless = buildResponsesRequest({
      model: 'm', system: 'BASE PROMPT\n\nFilesystem sandboxing defines which files can be read or written.',
      messages: withEntry([{ name: 'runtime', description: 'Runtime' }]),
      tools,
    }, config)
    const skillsNamespace = withPathless.tools.find((tool) => tool.name === 'skills')
    assert.equal(skillsNamespace.type, 'namespace')
    assert.deepEqual(skillsNamespace.tools.map((tool) => tool.name), ['list', 'read'])

    const rliteFileOnly = buildResponsesRequest({
      model: 'gpt-6.3-astra', system: 'BASE PROMPT\n\nFilesystem sandboxing defines which files can be read or written.',
      messages: withEntry([{ name: 'demo', description: 'Demo', filePath: '/opt/skills/demo/SKILL.md' }]),
      tools: [{ name: 'exec', description: 'exec', parameters: { type: 'object', properties: {} } }, ...tools.slice(2)],
    }, config)
    const rliteAdditionalFileOnly = rliteFileOnly.input.find((item) => item.type === 'additional_tools')
    const rliteNamespacesFileOnly = rliteAdditionalFileOnly.tools.map((namespace) => namespace.name)
    assert.equal(rliteNamespacesFileOnly.includes('skills'), false)

    const rlitePathless = buildResponsesRequest({
      model: 'gpt-6.3-astra', system: 'BASE PROMPT\n\nFilesystem sandboxing defines which files can be read or written.',
      messages: withEntry([{ name: 'runtime', description: 'Runtime' }]),
      tools: [{ name: 'exec', description: 'exec', parameters: { type: 'object', properties: {} } }, ...tools.slice(2)],
    }, config)
    const rliteAdditional = rlitePathless.input.find((item) => item.type === 'additional_tools')
    assert.equal(rliteAdditional.tools.some((namespace) => namespace.name === 'skills'), false)
  })
})

function makeContextHarness({ skills, cwd }) {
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

test('agent/pre-step publishes durable codex-skills catalog and updates it only when digests change', async () => {
  const { registerContext } = await import('../src/context.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-skills-context-'))
  try {
    const cwd = join(dir, 'project')
    const skillDir = join(dir, 'runtime-skill')
    await mkdir(join(skillDir, 'nested'), { recursive: true })
    await writeFile(join(skillDir, 'SKILL.md'), '---\nname: runtime\ndescription: Runtime skill\n---\n', 'utf8')
    await mkdir(join(cwd, '.dsh', 'skills', 'demo'), { recursive: true })
    await writeFile(join(cwd, '.dsh', 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: Demo skill\n---\n', 'utf8')
    let harnessSnapshot = async () => ({
      complete: true,
      skills: [
              {
                name: 'demo',
                description: '  Demo   skill ',
                invocation: { modelInvocable: true, userInvocable: true },
                source: 'project-dsh',
                provider: 'filesystem',
                path: join(cwd, '.dsh', 'skills', 'demo', 'SKILL.md'),
                resourceBase: { kind: 'directory', path: join(cwd, '.dsh', 'skills', 'demo') },
              },
              {
                name: 'runtime',
                description: 'Runtime skill',
                invocation: { modelInvocable: true, userInvocable: true },
                source: 'runtime',
                provider: 'superpowers-bootstrap',
                resourceBase: { kind: 'directory', path: skillDir },
              },
              {
                name: 'opaque',
                description: 'Opaque skill',
                invocation: { modelInvocable: true, userInvocable: true },
                source: 'runtime',
                provider: 'remote',
                resourceBase: { kind: 'opaque', description: 'remote' },
              },
              {
                name: 'hidden',
                description: 'Hidden skill',
                invocation: { modelInvocable: false, userInvocable: true },
                source: 'runtime',
                provider: 'remote',
                resourceBase: { kind: 'opaque', description: 'hidden' },
              },
            ],
          })
    const { ctx, listeners, state } = makeContextHarness({
      cwd,
      skills: {
        snapshot: () => harnessSnapshot(),
      },
    })
    registerContext(ctx, state, {})
    const preStep = listeners.get('agent/pre-step')[0]
    const user = { role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hello' }] }
    const payload = { agent: { id: 'agent-skills', session: sessionWith([]) }, messages: [user], signal: new AbortController().signal }
    const first = await preStep(payload, async () => ({ kind: 'enter', messages: [user] }))
    const catalog = first.messages.find((message) => message.source?.kind === 'codex-skills')
    assert.ok(catalog)
    assert.equal(catalog.source.entries.length, 3)
    assert.deepEqual(catalog.source.entries.map((entry) => entry.name), ['demo', 'opaque', 'runtime'])
    assert.equal(catalog.source.entries.find((entry) => entry.name === 'demo').filePath, join(cwd, '.dsh', 'skills', 'demo', 'SKILL.md'))
    assert.equal(catalog.source.entries.find((entry) => entry.name === 'demo').source, 'project-dsh')
    assert.equal(catalog.source.entries.find((entry) => entry.name === 'runtime').filePath, join(skillDir, 'SKILL.md'))
    assert.equal(catalog.source.entries.find((entry) => entry.name === 'opaque').filePath, undefined)
    assert.equal(catalog.source.entries.some((entry) => entry.name === 'hidden'), false)
    assert.match(catalog.content[0].text, /demo/)

    // Same digest in visible history: do not append another catalog message.
    const historyEvent = { type: 'user/message', seq: 9, data: { source: catalog.source, content: catalog.content } }
    const payloadAgain = { agent: { id: 'agent-skills', session: sessionWith([historyEvent]) }, messages: [user], signal: new AbortController().signal }
    const second = await preStep(payloadAgain, async () => ({ kind: 'enter', messages: [user] }))
    assert.equal(second.messages.some((message) => message.source?.kind === 'codex-skills'), false)

    // Changed digest publishes a replacement.
    const originalSnapshot = harnessSnapshot
    harnessSnapshot = async () => ({
      complete: true,
      skills: [
        {
          name: 'demo',
          description: 'Changed demo skill',
          invocation: { modelInvocable: true, userInvocable: true },
          source: 'project-dsh',
          provider: 'filesystem',
          path: join(cwd, '.dsh', 'skills', 'demo', 'SKILL.md'),
          resourceBase: { kind: 'directory', path: join(cwd, '.dsh', 'skills', 'demo') },
        },
      ],
    })
    const changed = await preStep(payloadAgain, async () => ({ kind: 'enter', messages: [user] }))
    const replacement = changed.messages.find((message) => message.source?.kind === 'codex-skills')
    assert.ok(replacement)
    assert.equal(replacement.source.update, true)
    assert.deepEqual(replacement.source.entries.map((entry) => entry.name), ['demo'])
    assert.equal(replacement.source.entries[0].description, 'Changed demo skill')
    harnessSnapshot = originalSnapshot
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('skills__list and skills__read adapt DSH ctx.skills with host authority, resources, pagination and guards', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-skills-tools-'))
  try {
    const demoDir = join(dir, 'demo')
    await mkdir(join(demoDir, 'references'), { recursive: true })
    await writeFile(join(demoDir, 'SKILL.md'), 'DEMO BODY', 'utf8')
    await writeFile(join(demoDir, 'references', 'guide.md'), 'GUIDE BODY', 'utf8')
    const bigContent = 'x'.repeat(40_000)
    const definitions = {
      demo: {
        name: 'demo',
        description: 'Demo skill',
        content: 'DEMO BODY',
        path: join(demoDir, 'SKILL.md'),
        resourceBase: { kind: 'directory', path: demoDir },
        invocation: { modelInvocable: true, userInvocable: true },
        source: 'project-dsh',
        provider: 'filesystem',
      },
      runtime: {
        name: 'runtime',
        description: 'Runtime skill',
        content: 'RUNTIME BODY',
        resourceBase: { kind: 'opaque', description: 'runtime' },
        invocation: { modelInvocable: true, userInvocable: true },
        source: 'runtime',
        provider: 'superpowers-bootstrap',
      },
      big: {
        name: 'big',
        description: 'Big skill',
        content: bigContent,
        path: join(dir, 'big', 'SKILL.md'),
        resourceBase: { kind: 'directory', path: join(dir, 'big') },
        invocation: { modelInvocable: true, userInvocable: true },
        source: 'project-dsh',
        provider: 'filesystem',
      },
      hidden: {
        name: 'hidden',
        description: 'Hidden skill',
        content: 'HIDDEN',
        invocation: { modelInvocable: false, userInvocable: true },
        source: 'runtime',
        provider: 'filesystem',
      },
    }
    const skills = {
      async snapshot() {
        return {
          complete: true,
          skills: Object.values(definitions).map((skill) => ({
            name: skill.name,
            description: skill.description,
            invocation: skill.invocation,
            source: skill.source,
            provider: skill.provider,
            ...(skill.path === undefined ? {} : { path: skill.path }),
            ...(skill.resourceBase === undefined ? {} : { resourceBase: skill.resourceBase }),
          })),
        }
      },
      async get(name) { return definitions[name] },
    }
    const { registerTools } = await import('../src/tools.js')
    const tools = new Map()
    const services = { skills, workingDirectory: { async ensure() { return dir } } }
    const ctx = {
      tools: { register(definition) { tools.set(definition.name, definition); return () => {} }, getAll() { return [...tools.values()] } },
      get(name) { return services[name] },
      workingDirectory: services.workingDirectory,
    }
    const dispose = registerTools(ctx, {})
    const harness = { tools, dispose }
    const agent = { id: 'skills-agent', session: { id: 'skills-session' } }
    assert.ok(harness.tools.has('skills__list'))
    assert.ok(harness.tools.has('skills__read'))
    const listed = await harness.tools.get('skills__list').execute({}, { agent, signal: undefined })
    assert.equal(listed.warnings.length, 0)
    assert.equal(listed.next_cursor, null)
    assert.deepEqual(listed.skills.map((skill) => skill.name), ['big', 'demo', 'runtime'])
    const demoEntry = listed.skills.find((skill) => skill.name === 'demo')
    assert.equal(demoEntry.authority.kind, 'host')
    assert.equal(demoEntry.package, 'demo')
    assert.equal(demoEntry.description, 'Demo skill')
    assert.equal(demoEntry.main_resource, 'SKILL.md')
    const runtimeEntry = listed.skills.find((skill) => skill.name === 'runtime')
    assert.equal(runtimeEntry.main_resource, 'SKILL.md')

    const hostOnly = await harness.tools.get('skills__list').execute({ authority: { kind: 'host' } }, { agent, signal: undefined })
    assert.deepEqual(hostOnly.skills.map((skill) => skill.name), ['big', 'demo', 'runtime'])
    await assert.rejects(
      () => harness.tools.get('skills__list').execute({ authority: { kind: 'cloud' } }, { agent, signal: undefined }),
      /skill authority is not available/,
    )

    const demoRead = await harness.tools.get('skills__read').execute({ package: 'demo' }, { agent, signal: undefined })
    assert.equal(demoRead.resource, 'SKILL.md')
    assert.equal(demoRead.contents, 'DEMO BODY')
    assert.equal(demoRead.skill_root, demoDir)
    assert.equal(demoRead.next_cursor, null)
    const guide = await harness.tools.get('skills__read').execute({ package: 'demo', resource: 'references/guide.md' }, { agent, signal: undefined })
    assert.equal(guide.contents, 'GUIDE BODY')
    assert.equal(guide.resource, 'references/guide.md')
    const runtimeRead = await harness.tools.get('skills__read').execute({ package: 'runtime' }, { agent, signal: undefined })
    assert.equal(runtimeRead.contents, 'RUNTIME BODY')
    assert.equal(runtimeRead.skill_root, undefined)
    const runtimeByUri = await harness.tools.get('skills__read').execute({ package: 'runtime', resource: 'skill://runtime/SKILL.md' }, { agent, signal: undefined })
    assert.equal(runtimeByUri.resource, 'SKILL.md')
    assert.equal(runtimeByUri.contents, 'RUNTIME BODY')
    assert.equal(runtimeByUri.skill_root, undefined)
    const runtimeBareUri = await harness.tools.get('skills__read').execute({ package: 'runtime', resource: 'skill://runtime' }, { agent, signal: undefined })
    assert.equal(runtimeBareUri.contents, 'RUNTIME BODY')
    const demoUri = await harness.tools.get('skills__read').execute({ package: 'demo', resource: 'skill://demo/SKILL.md' }, { agent, signal: undefined })
    assert.equal(demoUri.contents, 'DEMO BODY')
    const demoUriResource = await harness.tools.get('skills__read').execute({ package: 'demo', resource: 'skill://demo/references/guide.md' }, { agent, signal: undefined })
    assert.equal(demoUriResource.contents, 'GUIDE BODY')
    for (const resource of ['skill://other/SKILL.md', 'skill://other', 'skill://../outside.txt', 'skill:///etc/passwd', 'skill://demo/../../outside.txt']) {
      await assert.rejects(
        () => harness.tools.get('skills__read').execute({ package: 'demo', resource }, { agent, signal: undefined }),
        /outside the skill directory/,
        resource,
      )
    }

    const outsideSecret = join(dir, 'outside-secret.txt')
    await writeFile(outsideSecret, 'TOP-SECRET', 'utf8')
    await symlink(outsideSecret, join(demoDir, 'escape.txt'))
    await assert.rejects(
      () => harness.tools.get('skills__read').execute({ package: 'demo', resource: 'escape.txt' }, { agent, signal: undefined }),
      /outside the skill directory/,
    )
    await writeFile(join(demoDir, 'huge.txt'), 'x'.repeat(1024 * 1024 + 1), 'utf8')
    await assert.rejects(
      () => harness.tools.get('skills__read').execute({ package: 'demo', resource: 'huge.txt' }, { agent, signal: undefined }),
      /exceeds the size limit/,
    )

    const firstPage = await harness.tools.get('skills__read').execute({ package: 'big' }, { agent, signal: undefined })
    assert.ok(firstPage.next_cursor, 'long skill body must page')
    const secondPage = await harness.tools.get('skills__read').execute({ package: 'big', cursor: firstPage.next_cursor }, { agent, signal: undefined })
    assert.equal(firstPage.contents + secondPage.contents, bigContent)
    assert.equal(secondPage.next_cursor, null)

    await assert.rejects(
      () => harness.tools.get('skills__read').execute({ package: 'demo', resource: '../outside.txt' }, { agent, signal: undefined }),
      /resource/,
    )
    await assert.rejects(
      () => harness.tools.get('skills__read').execute({ package: 'missing' }, { agent, signal: undefined }),
      /unknown or no longer available/,
    )
    await harness.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})


test('host-read skills fallback serves CODEX_HOME host skills with official outputs and safety boundaries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-host-skills-'))
  try {
    const codexHome = join(root, 'codex-home')
    const customDir = join(codexHome, 'skills', 'custom-skill')
    await mkdir(join(customDir, 'references'), { recursive: true })
    await writeFile(join(customDir, 'SKILL.md'), '---\nname: custom-skill\ndescription: Custom parity skill.\n---\n\nBODY-CUSTOM\n', 'utf8')
    await writeFile(join(customDir, 'references', 'guide.md'), 'GUIDE-BODY\n', 'utf8')
    const hiddenDir = join(codexHome, 'skills', 'hidden-skill')
    await mkdir(join(hiddenDir, 'agents'), { recursive: true })
    await writeFile(join(hiddenDir, 'SKILL.md'), '---\nname: hidden-skill\ndescription: Hidden parity skill.\n---\n\nHIDDEN-BODY\n', 'utf8')
    await writeFile(join(hiddenDir, 'agents', 'openai.yaml'), 'policy:\n  allow_implicit_invocation: false\n', 'utf8')
    const systemDir = join(codexHome, 'skills', '.system', 'sys-skill')
    await mkdir(systemDir, { recursive: true })
    await writeFile(join(systemDir, 'SKILL.md'), '---\nname: sys-skill\ndescription: System skill.\n---\n\nSYS-BODY\n', 'utf8')
    const outsideDir = join(root, 'outside-skill')
    await mkdir(outsideDir, { recursive: true })
    await writeFile(join(outsideDir, 'SKILL.md'), '---\nname: outside-link\ndescription: Outside.\n---\n\nOUTSIDE\n', 'utf8')
    await writeFile(join(codexHome, 'outside-secret.txt'), 'OUTSIDE-SECRET\n', 'utf8')
    await symlink(join(codexHome, 'outside-secret.txt'), join(customDir, 'escape.txt'))
    await symlink(join(customDir, 'references'), join(customDir, 'linked-dir'))
    await symlink(outsideDir, join(codexHome, 'skills', 'outside-link'))

    const { registerTools } = await import('../src/tools.js')
    const tools = new Map()
    const ctx = {
      tools: { register(definition) { tools.set(definition.name, definition); return () => {} }, getAll() { return [...tools.values()] } },
      get: () => undefined,
      workingDirectory: { async ensure() { return root } },
    }
    const dispose = registerTools(ctx, {
      codexHome,
      pathlessHostSkills: true,
      includeDshSkills: false,
    })
    try {
      const agent = { id: 'host-skills-agent', session: { id: 'host-skills-session' } }
      const listed = await tools.get('skills__list').execute({}, { agent, signal: undefined })
      assert.deepEqual(listed, {
        skills: [
          {
            authority: { kind: 'host' },
            package: 'custom-skill',
            name: 'custom-skill',
            description: 'Custom parity skill.',
            main_resource: 'SKILL.md',
          },
          {
            authority: { kind: 'host' },
            package: 'sys-skill',
            name: 'sys-skill',
            description: 'System skill.',
            main_resource: 'SKILL.md',
          },
        ],
        warnings: [],
        next_cursor: null,
      })
      const pluginList = await tools.get('skills__list').execute({ plugin: 'custom-skill' }, { agent, signal: undefined })
      assert.deepEqual(pluginList.skills, [])
      await assert.rejects(
        () => tools.get('skills__list').execute({ authority: { kind: 'cloud' } }, { agent, signal: undefined }),
        /skill authority is not available/,
      )
      await assert.rejects(
        () => tools.get('skills__list').execute({ cursor: 'bogus' }, { agent, signal: undefined }),
        /skills\.list cursor is invalid/,
      )

      const custom = await tools.get('skills__read').execute({ package: 'custom-skill' }, { agent, signal: undefined })
      assert.equal(custom.resource, 'SKILL.md')
      assert.equal(custom.contents, '---\nname: custom-skill\ndescription: Custom parity skill.\n---\n\nBODY-CUSTOM\n')
      assert.equal(custom.skill_root, customDir)
      assert.equal(custom.next_cursor, null)
      const guide = await tools.get('skills__read').execute({ package: 'custom-skill', resource: 'references/guide.md' }, { agent, signal: undefined })
      assert.equal(guide.resource, 'references/guide.md')
      assert.equal(guide.contents, 'GUIDE-BODY\n')
      assert.equal(guide.skill_root, customDir)
      const hidden = await tools.get('skills__read').execute({ package: 'hidden-skill' }, { agent, signal: undefined })
      assert.equal(hidden.contents, '---\nname: hidden-skill\ndescription: Hidden parity skill.\n---\n\nHIDDEN-BODY\n')
      const unknownArg = await tools.get('skills__read').execute({ package: 'custom-skill', bogus: 1 }, { agent, signal: undefined })
      assert.equal(unknownArg.resource, 'SKILL.md')

      for (const resource of [
        'skill://custom-skill/SKILL.md',
        '../outside-secret.txt',
        '/etc/passwd',
        '..\\outside-secret.txt',
        'C:/absolute',
        'references//guide.md',
        '%2e%2e/hidden',
        '',
      ]) {
        await assert.rejects(
          () => tools.get('skills__read').execute({ package: 'custom-skill', resource }, { agent, signal: undefined }),
          /Use a relative resource inside the selected skill package\./,
          resource,
        )
      }
      for (const resource of ['escape.txt', 'linked-dir/guide.md', 'missing.txt']) {
        await assert.rejects(
          () => tools.get('skills__read').execute({ package: 'custom-skill', resource }, { agent, signal: undefined }),
          /failed to read skill resource/,
          resource,
        )
      }
      for (const pkg of ['missing-skill', 'outside-link']) {
        await assert.rejects(
          () => tools.get('skills__read').execute({ package: pkg }, { agent, signal: undefined }),
          /skill package is not available/,
          pkg,
        )
      }
      await assert.rejects(
        () => tools.get('skills__read').execute({ package: 'custom-skill', source: { kind: 'cloud' } }, { agent, signal: undefined }),
        /skill package is not available from the requested source/,
      )
      await assert.rejects(
        () => tools.get('skills__read').execute({ package: 'custom-skill', cursor: 'bogus' }, { agent, signal: undefined }),
        /skills\.read cursor is invalid/,
      )
      // Host fallback also works when the DSH skills service is absent.
      assert.ok(tools.has('skills__list'))
      assert.ok(tools.has('skills__read'))
    } finally {
      await dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('filterCodexMessages keeps codex-skills only for the Responses transport', async () => {
  const { filterCodexMessages } = await import('../src/provider.js')
  const messages = [
    { role: 'user', source: { kind: 'codex-skills' }, content: [{ type: 'text', text: 'catalog' }] },
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] },
  ]
  assert.equal(filterCodexMessages(messages).length, 1)
  assert.equal(filterCodexMessages(messages, { keepCodexSkills: true }).length, 2)
})


test('codex-skills catalog messages do not advance the Codex user turn id', () => {
  const state = { sessions: new Map() }
  const user = { role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hello' }] }
  const catalog = { role: 'user', source: { kind: 'codex-skills', entries: [{ name: 'demo', description: 'Demo' }] }, id: 'skills-1', content: [{ type: 'text', text: '<codex_skills_catalog>demo</codex_skills_catalog>' }] }
  const base = {
    model: 'm',
    system: 'BASE PROMPT',
    sessionId: 'sess-skill-metadata',
    tools: [],
  }
  const config = { skillsInstructions: false, toolsContext: false, __state: state }
  const first = buildResponsesRequest({ ...base, messages: [user] }, config)
  const second = buildResponsesRequest({ ...base, messages: [user, catalog] }, config)
  const meta1 = JSON.parse(first.client_metadata['x-codex-turn-metadata'])
  const meta2 = JSON.parse(second.client_metadata['x-codex-turn-metadata'])
  assert.equal(meta2.turn_id, meta1.turn_id)
  assert.equal(meta2.root_turn_id, meta1.root_turn_id)
})


test('user skills use the official root order, visibility filter, and prioritized listing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-skills-user-'))
  try {
    await mkdir(join(root, 'skills', '.system', 'zeta'), { recursive: true })
    await writeFile(join(root, 'skills', '.system', 'zeta', 'SKILL.md'), '---\nname: zeta\ndescription: Zeta\n---\n', 'utf8')
    await mkdir(join(root, 'skills', '.system', 'alpha'), { recursive: true })
    await writeFile(join(root, 'skills', '.system', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: Alpha\n---\n', 'utf8')
    await mkdir(join(root, 'skills', 'custom-skill'), { recursive: true })
    await writeFile(join(root, 'skills', 'custom-skill', 'SKILL.md'), '---\nname: custom-skill\ndescription: Custom\n---\n', 'utf8')
    await mkdir(join(root, 'skills', 'hidden-skill', 'agents'), { recursive: true })
    await writeFile(join(root, 'skills', 'hidden-skill', 'SKILL.md'), '---\nname: hidden-skill\ndescription: Hidden\n---\n', 'utf8')
    await writeFile(join(root, 'skills', 'hidden-skill', 'agents', 'openai.yaml'), 'policy:\n  allow_implicit_invocation: false\n', 'utf8')
    const instructions = buildSkillsInstructions(root, true, [])
    assert.ok(instructions.includes(`- \`r0\` = \`${root}/skills\``))
    assert.ok(instructions.includes(`- \`r1\` = \`${root}/skills/.system\``))
    const available = instructions.slice(instructions.indexOf('### Available skills'), instructions.indexOf('### How to use skills'))
    assert.match(available, /- alpha: \(file: r1\/alpha\/SKILL\.md\)\n- zeta: \(file: r1\/zeta\/SKILL\.md\)\n- custom-skill: \(file: r0\/custom-skill\/SKILL\.md\)/)
    assert.doesNotMatch(available, /hidden-skill/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
