import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mirrorDshSkills, mirroredSkillDirName } from '../src/skills-mirror.js'
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildResponsesRequest, buildSkillsInstructions } from '../src/responses-transport.js'
import { applyCodexTransportDefaults } from '../src/responses-transport.js'
import { hostListCursorFingerprint, hostReadCursorFingerprint } from '../src/skills-host-hash.js'
import { runAsCodeModeNestedCall } from '../src/code-mode-call-context.js'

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
    const mirrorRoot = join(root, 'skills', '.dsh-skills')
    const instructions = buildSkillsInstructions(root, true, [
      { name: 'demo', description: 'Demo skill', filePath: join(mirrorRoot, 'demo', 'SKILL.md') },
      { name: 'builtin', description: 'Duplicate builtin', filePath: join(mirrorRoot, 'dupe', 'SKILL.md') },
      { name: 'runtime', description: 'Runtime skill' },
    ])
    assert.match(instructions, /- `r0` = `.*skills\/\.system`/)
    assert.ok(instructions.includes(`- \`r1\` = \`${mirrorRoot}\``))
    assert.match(instructions, /- builtin: \(file: r0\/builtin\/SKILL\.md\)/)
    assert.match(instructions, /- demo: \(file: r1\/demo\/SKILL\.md\)/)
    assert.match(instructions, /- runtime: \(package: runtime\)/)
    assert.equal(instructions.match(/- builtin:/g)?.length, 1)
    assert.match(instructions, /skills\.read/)
    assert.match(instructions, /skills\.list/)
    const noPackages = buildSkillsInstructions(root, false, [
      { name: 'demo', description: 'Demo skill', filePath: join(mirrorRoot, 'demo', 'SKILL.md') },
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
          { name: 'demo', description: 'Demo skill', filePath: join(root, 'skills', '.dsh-skills', 'demo', 'SKILL.md') },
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
    assert.match(skillsText, /- demo: \(file: r1\/demo\/SKILL\.md\)/)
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
    assert.equal(withPathless.tools.some((tool) => tool.name === 'skills'), false)

    for (const flag of ['hostSkillsRead', 'pathlessHostSkills']) {
      const explicit = buildResponsesRequest({
        model: 'm', system: 'BASE PROMPT\n\nFilesystem sandboxing defines which files can be read or written.',
        messages: withEntry([{ name: 'demo', description: 'Demo', filePath: '/opt/skills/demo/SKILL.md' }]),
        tools,
      }, { ...config, [flag]: true })
      const skillsNamespace = explicit.tools.find((tool) => tool.name === 'skills')
      assert.equal(skillsNamespace.type, 'namespace', flag)
      assert.deepEqual(skillsNamespace.tools.map((tool) => tool.name), ['list', 'read'], flag)
    }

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
        async get(name) {
          if (name === 'opaque') return { name: 'opaque', description: 'Opaque skill', content: 'OPAQUE BODY\n' }
          return undefined
        },
      },
    })
    const codexHome = join(dir, 'codex-home')
    registerContext(ctx, state, { codexHome })
    const mirrorRoot = join(codexHome, 'skills', '.dsh-skills')
    const preStep = listeners.get('agent/pre-step')[0]
    const user = { role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'hello' }] }
    const payload = { agent: { id: 'agent-skills', session: sessionWith([]) }, messages: [user], signal: new AbortController().signal }
    const first = await preStep(payload, async () => ({ kind: 'enter', messages: [user] }))
    const catalog = first.messages.find((message) => message.source?.kind === 'codex-skills')
    assert.ok(catalog)
    assert.equal(catalog.source.entries.length, 3)
    assert.deepEqual(catalog.source.entries.map((entry) => entry.name), ['demo', 'opaque', 'runtime'])
    const demoDirName = mirroredSkillDirName({ name: 'demo', filePath: join(cwd, '.dsh', 'skills', 'demo', 'SKILL.md') })
    assert.equal(catalog.source.entries.find((entry) => entry.name === 'demo').filePath, join(mirrorRoot, demoDirName, 'SKILL.md'))
    assert.equal(catalog.source.entries.find((entry) => entry.name === 'demo').source, 'project-dsh')
    assert.equal(catalog.source.entries.find((entry) => entry.name === 'runtime').filePath, join(mirrorRoot, mirroredSkillDirName({ name: 'runtime', filePath: join(skillDir, 'SKILL.md') }), 'SKILL.md'))
    const opaqueDirName = mirroredSkillDirName({ name: 'opaque', content: 'OPAQUE BODY\n' })
    assert.equal(catalog.source.entries.find((entry) => entry.name === 'opaque').filePath, join(mirrorRoot, opaqueDirName, 'SKILL.md'))
    assert.equal(readFileSync(join(mirrorRoot, opaqueDirName, 'SKILL.md'), 'utf8'), 'OPAQUE BODY\n')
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
    const bigContent = 'x'.repeat(600_000)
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
    assert.match(firstPage.next_cursor, /^[0-9a-f]{16}:\d+$/)
    assert.ok(firstPage.contents.length > 500000 && firstPage.contents.length < 530000)
    const secondPage = await harness.tools.get('skills__read').execute({ package: 'big', cursor: firstPage.next_cursor }, { agent, signal: undefined })
    assert.equal(firstPage.contents + secondPage.contents, bigContent)
    assert.equal(secondPage.next_cursor, null)
    const bigFingerprint = firstPage.next_cursor.split(':')[0]
    await assert.rejects(
      () => harness.tools.get('skills__read').execute({ package: 'big', cursor: '0000000000000000:0' }, { agent, signal: undefined }),
      /skills\.read cursor is stale; restart from the first page/,
    )
    await assert.rejects(
      () => harness.tools.get('skills__read').execute({ package: 'big', cursor: 'bogus' }, { agent, signal: undefined }),
      /skills\.read cursor is invalid/,
    )
    await assert.rejects(
      () => harness.tools.get('skills__read').execute({ package: 'big', cursor: `${bigFingerprint}:999999999` }, { agent, signal: undefined }),
      /skills\.read cursor is invalid/,
    )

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
      ]) {
        await assert.rejects(
          () => tools.get('skills__read').execute({ package: 'custom-skill', resource }, { agent, signal: undefined }),
          /Use a relative resource inside the selected skill package\./,
          resource,
        )
      }
      await assert.rejects(
        () => tools.get('skills__read').execute({ package: 'custom-skill', resource: '' }, { agent, signal: undefined }),
        /resource must be non-empty, contain no control characters, and be at most 2048 bytes/,
      )
      await assert.rejects(
        () => tools.get('skills__read').execute({ package: '' }, { agent, signal: undefined }),
        /package must be non-empty, contain no control characters, and be at most 2048 bytes/,
      )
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

test('host-read fallback covers project/home roots, disabled/hidden rules, duplicates and official pagination', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-host-roots-'))
  const homeDir = homedir()
  const homeSkills = join(homeDir, '.agents', 'skills')
  try {
    await rm(homeSkills, { recursive: true, force: true })
    const codexHome = join(root, 'codex-home')
    const workspace = join(root, 'workspace')
    const outside = join(root, 'outside')
    await mkdir(join(workspace, '.codex'), { recursive: true })
    await mkdir(outside, { recursive: true })
    const put = async (base, rel, name, desc, body = `BODY-${name}`, policy) => {
      const dir = join(base, rel)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${desc}\n---\n\n${body}\n`, 'utf8')
      if (policy !== undefined) {
        await mkdir(join(dir, 'agents'), { recursive: true })
        await writeFile(join(dir, 'agents', 'openai.yaml'), policy, 'utf8')
      }
      return dir
    }
    await put(join(workspace, '.codex/skills'), 'proj-codex', 'proj-codex', 'Project codex skill.', 'PROJ-CODEX')
    await put(join(workspace, '.agents/skills'), 'proj-agents', 'proj-agents', 'Project agents skill.', 'PROJ-AGENTS')
    await writeFile(join(workspace, '.codex', 'config.toml'), '[[skills.config]]\nname = "proj-codex"\nenabled = false\n', 'utf8')
    await put(homeSkills, 'home-skill', 'home-skill', 'Home agents skill.', 'HOME-BODY')
    const userSkills = join(codexHome, 'skills')
    await put(userSkills, 'user-skill', 'user-skill', 'User skill.', 'USER-BODY')
    await put(userSkills, 'dup-a', 'dup', 'Dup A.', 'DUP-A')
    await put(userSkills, 'dup-b', 'dup', 'Dup B.', 'DUP-B')
    await put(userSkills, 'reserved-uri', 'skill://notes', 'Reserved uri.', 'RES-URI')
    await put(userSkills, 'reserved-alias', 'r0/notes', 'Reserved alias.', 'RES-ALIAS')
    await put(userSkills, 'hidden-skill', 'hidden-skill', 'Hidden skill.', 'HIDDEN', 'policy:\n  allow_implicit_invocation: false\n')
    await writeFile(join(userSkills, 'hidden-skill', 'keep.txt'), 'HIDDEN-KEEP\n', 'utf8')
    const disabledPath = await put(userSkills, 'disabled-path', 'disabled-path', 'Disabled by path.', 'DISABLED-PATH')
    await put(userSkills, 'disabled-name', 'disabled-name', 'Disabled by name.', 'DISABLED-NAME')
    await put(userSkills, 'product-chatgpt', 'product-chatgpt', 'ChatGPT only.', 'CHATGPT', 'policy:\n  products: [chatgpt]\n')
    await put(userSkills, 'product-codex', 'product-codex', 'Codex allowed.', 'CODEX', 'policy:\n  products: [codex]\n')
    for (let i = 0; i < 22; i += 1) {
      const n = String(i).padStart(2, '0')
      await put(userSkills, `bulk-${n}`, `bulk-${n}`, `Bulk ${n}.`)
    }
    // Symlink escapes from each allowed boundary are skipped.
    await put(outside, 'escaped-codex', 'escaped-codex', 'Escaped codex.')
    await put(outside, 'escaped-home', 'escaped-home', 'Escaped home.')
    await symlink(join(outside, 'escaped-codex'), join(workspace, '.codex/skills/escaped-link'))
    await symlink(join(outside, 'escaped-home'), join(homeSkills, 'escaped-link'))
    await writeFile(join(codexHome, 'config.toml'), `[skills.bundled]\nenabled = false\n\n[[skills.config]]\nname = "disabled-name"\nenabled = false\n\n[[skills.config]]\npath = ${JSON.stringify(join(disabledPath, 'SKILL.md'))}\nenabled = false\n`, 'utf8')

    const { registerTools } = await import('../src/tools.js')
    const tools = new Map()
    const ctx = {
      tools: { register(definition) { tools.set(definition.name, definition); return () => {} }, getAll() { return [...tools.values()] } },
      get: () => undefined,
      workingDirectory: { async ensure() { return workspace } },
    }
    const dispose = registerTools(ctx, { codexHome, pathlessHostSkills: true, includeDshSkills: false })
    try {
      const agent = { id: 'host-roots-agent', session: { id: 'host-roots-session' } }
      const listAll = []
      let page = await tools.get('skills__list').execute({}, { agent, signal: undefined })
      const firstPage = page
      assert.equal(page.skills.length, 20)
      assert.match(page.next_cursor, /^[0-9a-f]{16}:20:524288$/)
      listAll.push(...page.skills)
      while (page.next_cursor !== null) {
        page = await tools.get('skills__list').execute({ cursor: page.next_cursor }, { agent, signal: undefined })
        listAll.push(...page.skills)
      }
      const names = listAll.map((entry) => entry.name)
      assert.deepEqual(names.slice(0, 2), ['proj-agents', 'proj-codex'])
      assert.equal(names.includes('home-skill'), true)
      assert.equal(names.includes('hidden-skill'), false)
      assert.equal(names.includes('disabled-name'), false)
      assert.equal(names.includes('disabled-path'), false)
      assert.equal(names.includes('product-chatgpt'), false)
      assert.equal(names.includes('product-codex'), true)
      assert.equal(names.includes('escaped-codex'), false)
      assert.equal(names.includes('escaped-home'), false)
      assert.equal(names.filter((name) => name === 'dup').length, 2)
      const dupEntries = listAll.filter((entry) => entry.name === 'dup')
      assert.match(dupEntries[0].package, /^dup@[0-9a-f]{8}$/)
      assert.match(dupEntries[1].package, /^dup@[0-9a-f]{8}$/)
      assert.notEqual(dupEntries[0].package, dupEntries[1].package)
      const reserved = listAll.filter((entry) => entry.name === 'skill://notes' || entry.name === 'r0/notes')
      assert.deepEqual(reserved.map((entry) => entry.package).sort(), [
        'host:r0/notes@' + reserved.find((entry) => entry.name === 'r0/notes').package.slice('host:r0/notes@'.length),
        'host:skill://notes@' + reserved.find((entry) => entry.name === 'skill://notes').package.slice('host:skill://notes@'.length),
      ])
      const listHost = await tools.get('skills__list').execute({ authority: { kind: 'host' } }, { agent, signal: undefined })
      assert.deepEqual(listHost.skills.map((entry) => entry.package), firstPage.skills.map((entry) => entry.package))
      assert.equal((await tools.get('skills__list').execute({ plugin: 'custom-skill' }, { agent, signal: undefined })).skills.length, 0)

      await assert.rejects(
        () => tools.get('skills__read').execute({ package: 'dup' }, { agent, signal: undefined }),
        /Ambiguous skill name\. Retry skills\.read with one of these package values: dup@[0-9a-f]{8} \(host\), dup@[0-9a-f]{8} \(host\)/,
      )
      for (const [index, entry] of dupEntries.entries()) {
        const result = await tools.get('skills__read').execute({ package: entry.package }, { agent, signal: undefined })
        assert.equal(result.contents, `---\nname: dup\ndescription: Dup ${index === 0 ? 'A' : 'B'}.\n---\n\nDUP-${index === 0 ? 'A' : 'B'}\n`)
      }
      const hidden = await tools.get('skills__read').execute({ package: 'hidden-skill', resource: 'keep.txt' }, { agent, signal: undefined })
      assert.equal(hidden.contents, 'HIDDEN-KEEP\n')
      await assert.rejects(
        () => tools.get('skills__read').execute({ package: 'disabled-name' }, { agent, signal: undefined }),
        /skill package is not available/,
      )
      await assert.rejects(
        () => tools.get('skills__read').execute({ package: 'disabled-path' }, { agent, signal: undefined }),
        /skill package is not available/,
      )
      await assert.rejects(
        () => tools.get('skills__read').execute({ package: 'product-chatgpt' }, { agent, signal: undefined }),
        /skill package is not available/,
      )
      await assert.rejects(
        () => tools.get('skills__list').execute({ cursor: 'bogus' }, { agent, signal: undefined }),
        /skills\.list cursor is invalid/,
      )
      await assert.rejects(
        () => tools.get('skills__list').execute({ cursor: '0000000000000000:0:524288' }, { agent, signal: undefined }),
        /skills\.list cursor is stale; restart from the first page/,
      )
      await assert.rejects(
        () => tools.get('skills__read').execute({ package: 'user-skill', cursor: '0000000000000000:0' }, { agent, signal: undefined }),
        /skills\.read cursor is stale; restart from the first page/,
      )

      // Read pagination uses the official 512 KiB response budget and byte offsets.
      const big = 'x'.repeat(600000)
      await writeFile(join(userSkills, 'user-skill', 'big.txt'), big, 'utf8')
      const firstBig = await tools.get('skills__read').execute({ package: 'user-skill', resource: 'big.txt' }, { agent, signal: undefined })
      assert.match(firstBig.next_cursor, /^[0-9a-f]{16}:\d+$/)
      assert.ok(firstBig.contents.length > 500000 && firstBig.contents.length < 530000)
      const secondBig = await tools.get('skills__read').execute({ package: 'user-skill', resource: 'big.txt', cursor: firstBig.next_cursor }, { agent, signal: undefined })
      assert.equal(secondBig.next_cursor, null)
      assert.equal(firstBig.contents + secondBig.contents, big)
      const fingerprint = firstBig.next_cursor.split(':')[0]
      await assert.rejects(
        () => tools.get('skills__read').execute({ package: 'user-skill', resource: 'big.txt', cursor: `${fingerprint}:999999999` }, { agent, signal: undefined }),
        /skills\.read cursor is invalid/,
      )
      await assert.rejects(
        () => tools.get('skills__read').execute({ package: 'user-skill', resource: 'big.txt', cursor: `${fingerprint}:1:2` }, { agent, signal: undefined }),
        /skills\.read cursor is invalid/,
      )
    } finally {
      await dispose()
    }

    // Direct discovery with an injected admin root additionally covers the Admin scope and boundary.
    const adminRoot = join(root, 'admin-skills')
    await put(adminRoot, 'admin-skill', 'admin-skill', 'Admin skill.', 'ADMIN')
    await put(outside, 'escaped-admin', 'escaped-admin', 'Escaped admin.')
    await symlink(join(outside, 'escaped-admin'), join(adminRoot, 'escaped-link'))
    const { discoverHostSkills } = await import('../src/skills-discovery.js')
    const discovered = discoverHostSkills({ codexHome, cwd: workspace, home: homeDir, adminRoot })
    const adminNames = discovered.filter((skill) => skill.scope === 'Admin').map((skill) => skill.name)
    assert.deepEqual(adminNames, ['admin-skill'])
    assert.equal(discovered.some((skill) => skill.name.startsWith('escaped-')), false)
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(homeSkills, { recursive: true, force: true })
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

test('host-read fallback serves repo ancestor project roots from a subdirectory cwd with boundary checks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-host-ancestors-'))
  try {
    const codexHome = join(root, 'codex-home')
    const repo = join(root, 'repo')
    const sub = join(repo, 'sub')
    const deep = join(sub, 'deep')
    const outside = join(root, 'outside')
    await mkdir(deep, { recursive: true })
    await mkdir(outside, { recursive: true })
    execFileSync('git', ['init', '-q', '-b', 'main', repo], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } })
    const put = async (base, rel, name, body) => {
      const dir = join(base, rel)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} desc\n---\n\n${body}\n`, 'utf8')
    }
    await mkdir(codexHome, { recursive: true })
    await writeFile(join(codexHome, 'config.toml'), '[skills.bundled]\nenabled = false\n', 'utf8')
    await put(join(codexHome, 'skills'), 'user-skill', 'user-skill', 'USER')
    await put(join(repo, '.codex/skills'), 'root-codex', 'root-codex', 'ROOT-CODEX')
    await put(join(repo, '.agents/skills'), 'root-agents', 'root-agents', 'ROOT-AGENTS')
    await put(join(sub, '.codex/skills'), 'sub-codex', 'sub-codex', 'SUB-CODEX')
    await put(join(sub, '.agents/skills'), 'sub-agents', 'sub-agents', 'SUB-AGENTS')
    await put(join(deep, '.codex/skills'), 'deep-codex', 'deep-codex', 'DEEP-CODEX')
    await put(join(deep, '.agents/skills'), 'deep-agents', 'deep-agents', 'DEEP-AGENTS')
    await put(join(repo, '.codex/skills'), 'shared', 'shared', 'ROOT-SHARED')
    await put(join(deep, '.agents/skills'), 'shared', 'shared', 'DEEP-SHARED')
    await put(outside, 'escaped', 'escaped', 'ESCAPED')
    await symlink(join(outside, 'escaped'), join(repo, '.codex/skills/escaped-link'))
    await symlink(join(outside, 'escaped'), join(repo, '.agents/skills/escaped-link'))

    const { registerTools } = await import('../src/tools.js')
    const tools = new Map()
    const ctx = {
      tools: { register(definition) { tools.set(definition.name, definition); return () => {} }, getAll() { return [...tools.values()] } },
      get: () => undefined,
      workingDirectory: { async ensure() { return deep } },
    }
    const dispose = registerTools(ctx, { codexHome, pathlessHostSkills: true, includeDshSkills: false })
    try {
      const agent = { id: 'host-ancestors-agent', session: { id: 'host-ancestors-session' } }
      const listed = await tools.get('skills__list').execute({}, { agent, signal: undefined })
      assert.deepEqual(listed.skills.map((entry) => entry.name), [
        'deep-agents', 'deep-codex', 'root-agents', 'root-codex', 'shared', 'shared',
        'sub-agents', 'sub-codex', 'user-skill',
      ])
      assert.equal(listed.skills.some((entry) => entry.name === 'escaped'), false)
      const shared = listed.skills.filter((entry) => entry.name === 'shared')
      assert.match(shared[0].package, /^shared@[0-9a-f]{8}$/)
      assert.match(shared[1].package, /^shared@[0-9a-f]{8}$/)
      const readShared = await Promise.all(shared.map((entry) => tools.get('skills__read').execute({ package: entry.package }, { agent, signal: undefined })))
      assert.deepEqual(readShared.map((result) => result.contents.trim().split('\n\n').pop()).sort(), ['DEEP-SHARED', 'ROOT-SHARED'])
      await assert.rejects(
        () => tools.get('skills__read').execute({ package: 'shared' }, { agent, signal: undefined }),
        /Ambiguous skill name/,
      )
      const deepCodex = await tools.get('skills__read').execute({ package: 'deep-codex' }, { agent, signal: undefined })
      assert.equal(deepCodex.contents.trim().split('\n\n').pop(), 'DEEP-CODEX')
      const rootAgents = await tools.get('skills__read').execute({ package: 'root-agents' }, { agent, signal: undefined })
      assert.equal(rootAgents.contents.trim().split('\n\n').pop(), 'ROOT-AGENTS')
      await assert.rejects(
        () => tools.get('skills__read').execute({ package: 'escaped' }, { agent, signal: undefined }),
        /skill package is not available/,
      )
    } finally {
      await dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('host plugin filter enforces unique prefix identity and excludes non-plugin host skills', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-plugin-filter-'))
  try {
    const codexHome = join(root, 'codex-home')
    const workspace = join(root, 'workspace')
    await mkdir(workspace, { recursive: true })
    await mkdir(join(codexHome, 'skills/demo-user'), { recursive: true })
    await writeFile(join(codexHome, 'skills/demo-user/SKILL.md'), '---\nname: demo:user\ndescription: Non-plugin colon skill.\n---\n\nUSER\n', 'utf8')
    const putPlugin = async (marketplace, plugin, manifestName, skillName) => {
      const pluginRoot = join(codexHome, 'plugins/cache', marketplace, plugin, '1.0.0')
      await mkdir(join(pluginRoot, '.codex-plugin'), { recursive: true })
      await writeFile(join(pluginRoot, '.codex-plugin/plugin.json'), JSON.stringify({ name: manifestName, version: '1.0.0', skills: ['./skills'] }), 'utf8')
      await mkdir(join(pluginRoot, 'skills', skillName), { recursive: true })
      await writeFile(join(pluginRoot, 'skills', skillName, 'SKILL.md'), `---\nname: ${skillName}\ndescription: Plugin ${skillName}.\n---\n\nPLUGIN-${skillName}\n`, 'utf8')
    }
    await putPlugin('local', 'demo', 'demo', 'one')
    await putPlugin('other', 'other', 'demo', 'two')
    await writeFile(join(codexHome, 'config.toml'), '[skills.bundled]\nenabled = false\n\n[plugins."demo@local"]\nenabled = true\n\n[plugins."other@other"]\nenabled = true\n', 'utf8')
    const { registerTools } = await import('../src/tools.js')
    const tools = new Map()
    const ctx = {
      tools: { register(definition) { tools.set(definition.name, definition); return () => {} }, getAll() { return [...tools.values()] } },
      get: () => undefined,
      workingDirectory: { async ensure() { return workspace } },
    }
    const dispose = registerTools(ctx, { codexHome, pathlessHostSkills: true, includeDshSkills: false })
    try {
      const agent = { id: 'plugin-filter-agent', session: { id: 'plugin-filter-session' } }
      const all = await tools.get('skills__list').execute({}, { agent, signal: undefined })
      assert.deepEqual(all.skills.map((entry) => entry.name), ['demo:one', 'demo:two', 'demo:user'])
      await assert.rejects(
        () => tools.get('skills__list').execute({ plugin: 'demo' }, { agent, signal: undefined }),
        /skills\.list plugin name is ambiguous/,
      )
      await writeFile(join(codexHome, 'config.toml'), '[skills.bundled]\nenabled = false\n\n[plugins."demo@local"]\nenabled = true\n\n[plugins."other@other"]\nenabled = false\n', 'utf8')
      const allAfter = await tools.get('skills__list').execute({}, { agent, signal: undefined })
      assert.deepEqual(allAfter.skills.map((entry) => entry.name), ['demo:one', 'demo:user'])
      const filtered = await tools.get('skills__list').execute({ plugin: 'demo' }, { agent, signal: undefined })
      assert.deepEqual(filtered.skills.map((entry) => entry.name), ['demo:one'])
      for (const plugin of ['demo@local', 'missing', 'demo:user']) {
        const empty = await tools.get('skills__list').execute({ plugin }, { agent, signal: undefined })
        assert.deepEqual(empty.skills, [], plugin)
      }
      const pluginRead = await tools.get('skills__read').execute({ package: 'demo:one' }, { agent, signal: undefined })
      assert.match(pluginRead.contents, /PLUGIN-one/)
      await assert.rejects(
        () => tools.get('skills__read').execute({ package: 'demo:two' }, { agent, signal: undefined }),
        /skill package is not available/,
      )
    } finally {
      await dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ctx.skills list pagination, oversized omission warnings, and mixed host-read service reads use official cursors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-service-pagination-'))
  try {
    const { registerTools } = await import('../src/tools.js')
    const makeSkill = (name, content = `BODY-${name}`) => ({
      name,
      description: `Desc ${name}`,
      content,
      invocation: { modelInvocable: true, userInvocable: true },
      source: 'runtime',
      provider: 'filesystem',
      resourceBase: { kind: 'opaque', description: 'opaque' },
    })
    const state = {
      entries: Array.from({ length: 21 }, (_, index) => makeSkill(`bulk-${String(index).padStart(2, '0')}`)),
      complete: true,
    }
    const service = {
      async snapshot() {
        return { complete: state.complete, skills: state.entries }
      },
      async get(name) {
        return state.entries.find((entry) => entry.name === name)
      },
    }
    const tools = new Map()
    const ctx = {
      tools: { register(definition) { tools.set(definition.name, definition); return () => {} }, getAll() { return [...tools.values()] } },
      get(name) { return name === 'skills' ? service : undefined },
      workingDirectory: { async ensure() { return root } },
    }
    const dispose = registerTools(ctx, {})
    try {
      const agent = { id: 'service-page-agent', session: { id: 'service-page-session' } }
      const first = await tools.get('skills__list').execute({}, { agent, signal: undefined })
      assert.equal(first.skills.length, 20)
      assert.match(first.next_cursor, /^[0-9a-f]{16}:20:524288$/)
      const expectedListFingerprint = hostListCursorFingerprint({
        kind: null,
        plugin: undefined,
        skills: state.entries.map((entry) => ({
          authority: { kind: 'host' },
          package: entry.name,
          name: entry.name,
          description: entry.description,
          main_resource: 'SKILL.md',
        })),
      })
      assert.equal(first.next_cursor, `${expectedListFingerprint}:20:524288`)
      const second = await tools.get('skills__list').execute({ cursor: first.next_cursor }, { agent, signal: undefined })
      assert.deepEqual(second.skills.map((entry) => entry.name), ['bulk-20'])
      assert.equal(second.next_cursor, null)
      const hostFirst = await tools.get('skills__list').execute({ authority: { kind: 'host' } }, { agent, signal: undefined })
      assert.notEqual(hostFirst.next_cursor, first.next_cursor)
      await assert.rejects(
        () => tools.get('skills__list').execute({ cursor: 'bogus' }, { agent, signal: undefined }),
        /skills\.list cursor is invalid/,
      )
      await assert.rejects(
        () => tools.get('skills__list').execute({ cursor: '0000000000000000:0:524288' }, { agent, signal: undefined }),
        /skills\.list cursor is stale; restart from the first page/,
      )

      // An oversized entry is omitted with the official warning and skipped by continuation offsets.
      state.entries.push(makeSkill(`bulk-10${'x'.repeat(600_000)}`))
      const omitted = await tools.get('skills__list').execute({}, { agent, signal: undefined })
      assert.equal(omitted.skills.length, 20)
      assert.deepEqual(omitted.warnings, ['Some skills were omitted because their metadata is too large.'])
      assert.match(omitted.next_cursor, /^[0-9a-f]{16}:21:524288$/)
      const omittedNext = await tools.get('skills__list').execute({ cursor: omitted.next_cursor }, { agent, signal: undefined })
      assert.deepEqual(omittedNext.skills.map((entry) => entry.name), ['bulk-20'])
      assert.deepEqual(omittedNext.warnings, [])
      const changedBudgetCursor = `${omitted.next_cursor.split(':')[0]}:0:0`
      const warnedAgain = await tools.get('skills__list').execute({ cursor: changedBudgetCursor }, { agent, signal: undefined })
      assert.deepEqual(warnedAgain.warnings, ['Some skills were omitted because their metadata is too large.'])
      assert.equal(warnedAgain.skills.length, 20)
      assert.equal(warnedAgain.next_cursor, omitted.next_cursor)

      // Provider warnings and omission warnings share the response budget; no room is an error.
      state.complete = false
      await assert.rejects(
        () => tools.get('skills__list').execute({}, { agent, signal: undefined, responseByteBudget: 1 }),
        /skills\.list response budget leaves no room for discovery warnings/,
      )
      state.complete = true
    } finally {
      await dispose()
    }

    // Mixed host-read mode: host fallback entries plus ctx.skills service entries share official read pagination.
    const codexHome = join(root, 'codex-home')
    await mkdir(join(codexHome, 'skills/host-skill'), { recursive: true })
    await writeFile(join(codexHome, 'config.toml'), '[skills.bundled]\nenabled = false\n', 'utf8')
    await writeFile(join(codexHome, 'skills/host-skill/SKILL.md'), '---\nname: host-skill\ndescription: Host skill.\n---\n\nHOST\n', 'utf8')
    const big = 'z'.repeat(600_000)
    const mixedService = {
      async snapshot() {
        return { complete: true, skills: [makeSkill('service-big', big), makeSkill('service-small', 'SMALL')] }
      },
      async get(name) {
        return name === 'service-big' ? makeSkill('service-big', big) : (name === 'service-small' ? makeSkill('service-small', 'SMALL') : undefined)
      },
    }
    const mixedTools = new Map()
    const mixedCtx = {
      tools: { register(definition) { mixedTools.set(definition.name, definition); return () => {} }, getAll() { return [...mixedTools.values()] } },
      get(name) { return name === 'skills' ? mixedService : undefined },
      workingDirectory: { async ensure() { return root } },
    }
    const disposeMixed = registerTools(mixedCtx, { codexHome, pathlessHostSkills: true, includeDshSkills: true })
    try {
      const agent = { id: 'mixed-page-agent', session: { id: 'mixed-page-session' } }
      const listed = await mixedTools.get('skills__list').execute({}, { agent, signal: undefined })
      assert.deepEqual(listed.skills.map((entry) => entry.name), ['service-big', 'service-small', 'host-skill'])
      const firstRead = await mixedTools.get('skills__read').execute({ package: 'service-big' }, { agent, signal: undefined })
      assert.match(firstRead.next_cursor, /^[0-9a-f]{16}:\d+$/)
      assert.equal(
        firstRead.next_cursor.split(':')[0],
        hostReadCursorFingerprint({ packagePath: 'service-big', resource: 'SKILL.md', contents: big }),
      )
      assert.ok(firstRead.contents.length > 500000 && firstRead.contents.length < 530000)
      const secondRead = await mixedTools.get('skills__read').execute({ package: 'service-big', cursor: firstRead.next_cursor }, { agent, signal: undefined })
      assert.equal(secondRead.next_cursor, null)
      assert.equal(firstRead.contents + secondRead.contents, big)
      await assert.rejects(
        () => mixedTools.get('skills__read').execute({ package: 'service-big', cursor: '0000000000000000:0' }, { agent, signal: undefined }),
        /skills\.read cursor is stale; restart from the first page/,
      )
    } finally {
      await disposeMixed()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('skills tools direct response budgets follow model truncation policy with serialization allowance', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-skills-direct-budget-'))
  try {
    const big = 'x'.repeat(100_000)
    const makeSkill = (name, content = `BODY-${name}`) => ({
      name,
      description: `Desc ${name}`,
      content,
      invocation: { modelInvocable: true, userInvocable: true },
      source: 'runtime',
      provider: 'filesystem',
      resourceBase: { kind: 'opaque', description: 'opaque' },
    })
    const entries = [
      makeSkill('big', big),
      ...Array.from({ length: 21 }, (_, index) => makeSkill(`bulk-${String(index).padStart(2, '0')}`)),
    ]
    const service = {
      async snapshot() { return { complete: true, skills: entries } },
      async get(name) { return entries.find((entry) => entry.name === name) },
    }
    const { registerTools } = await import('../src/tools.js')
    const tools = new Map()
    const ctx = {
      tools: { register(definition) { tools.set(definition.name, definition); return () => {} }, getAll() { return [...tools.values()] } },
      get(name) { return name === 'skills' ? service : undefined },
      workingDirectory: { async ensure() { return root } },
    }
    const dispose = registerTools(ctx, {})
    try {
      const agentFor = (model) => ({
        id: 'direct-budget-agent',
        session: { id: 'direct-budget-session', header: { config: { model } } },
      })
      const list = tools.get('skills__list')
      const read = tools.get('skills__read')

      // gpt-6.3-astra: tokens 10000 * 1.2 = 12000 tokens -> 48000 bytes.
      const astraAgent = agentFor('gpt-6.3-astra')
      const astraList = await list.execute({}, { agent: astraAgent, signal: undefined })
      assert.match(astraList.next_cursor, /^[0-9a-f]{16}:20:48000$/)
      const astraRead = await read.execute({ package: 'big' }, { agent: astraAgent, signal: undefined })
      assert.ok(astraRead.contents.length > 40000 && astraRead.contents.length < 48000)
      assert.equal(Number(astraRead.next_cursor.split(':')[1]), Buffer.byteLength(astraRead.contents))
      let astraCombined = astraRead.contents
      let astraCursor = astraRead.next_cursor
      while (astraCursor !== null) {
        const next = await read.execute({ package: 'big', cursor: astraCursor }, { agent: astraAgent, signal: undefined })
        astraCombined += next.contents
        astraCursor = next.next_cursor
      }
      assert.equal(astraCombined, big)

      // Unknown models fall back to the official synthetic bytes:10000 policy -> 12000 bytes.
      const unknownAgent = agentFor('unknown-model')
      const unknownList = await list.execute({}, { agent: unknownAgent, signal: undefined })
      assert.match(unknownList.next_cursor, /^[0-9a-f]{16}:20:12000$/)
      const unknownRead = await read.execute({ package: 'big' }, { agent: unknownAgent, signal: undefined })
      assert.ok(unknownRead.contents.length > 10000 && unknownRead.contents.length < 12000)

      // Classic gpt-5.5 uses tokens:10000 as well.
      const classicList = await list.execute({}, { agent: agentFor('gpt-5.5'), signal: undefined })
      assert.match(classicList.next_cursor, /^[0-9a-f]{16}:20:48000$/)

      // Program/Code Mode nested calls keep the full 512 KiB tool budget.
      const nestedList = await list.execute({}, { agent: astraAgent, parent: {}, signal: undefined })
      assert.match(nestedList.next_cursor, /^[0-9a-f]{16}:20:524288$/)
      const nestedRead = await read.execute({ package: 'big' }, { agent: astraAgent, parent: {}, signal: undefined })
      assert.equal(nestedRead.next_cursor, null)
      assert.equal(nestedRead.contents, big)
      const alsRead = await runAsCodeModeNestedCall(() =>
        read.execute({ package: 'big' }, { agent: astraAgent, signal: undefined }))
      assert.equal(alsRead.next_cursor, null)
      assert.equal(alsRead.contents, big)

      // Explicit responseByteBudget still caps the effective budget.
      const cappedList = await list.execute({}, { agent: astraAgent, responseByteBudget: 1000, signal: undefined })
      assert.match(cappedList.next_cursor, /:1000$/)
      assert.ok(Buffer.byteLength(JSON.stringify(cappedList), 'utf8') <= 1000)
      const cappedRead = await read.execute({ package: 'big' }, { agent: astraAgent, responseByteBudget: 1000, signal: undefined })
      assert.ok(Buffer.byteLength(JSON.stringify(cappedRead), 'utf8') <= 1000)

      // Callers without a model keep the 512 KiB embedding/test fallback budget.
      const embeddingAgent = { id: 'embedding-agent', session: { id: 'embedding-session' } }
      const embeddingList = await list.execute({}, { agent: embeddingAgent, signal: undefined })
      assert.match(embeddingList.next_cursor, /:20:524288$/)
      const embeddingRead = await read.execute({ package: 'big' }, { agent: embeddingAgent, signal: undefined })
      assert.equal(embeddingRead.next_cursor, null)
    } finally {
      await dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('mirror keeps same-named file-backed skills from different sources isolated and prunes symlinks without SKILL.md', async () => {
  await withCodexHome(async (root) => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-mirror-isolation-'))
    try {
      const dirA = join(dir, 'project-a', 'shared')
      const dirB = join(dir, 'project-b', 'shared')
      await mkdir(dirA, { recursive: true })
      await mkdir(dirB, { recursive: true })
      await writeFile(join(dirA, 'SKILL.md'), 'A-BODY\n', 'utf8')
      await writeFile(join(dirB, 'SKILL.md'), 'B-BODY\n', 'utf8')
      const a = mirrorDshSkills(root, [{ name: 'shared', description: 'A', filePath: join(dirA, 'SKILL.md') }])[0]
      const b = mirrorDshSkills(root, [{ name: 'shared', description: 'B', filePath: join(dirB, 'SKILL.md') }])[0]
      assert.notEqual(a.filePath, b.filePath)
      assert.equal(readFileSync(a.filePath, 'utf8'), 'A-BODY\n')
      assert.equal(readFileSync(b.filePath, 'utf8'), 'B-BODY\n')
      const emptyDir = join(dir, 'empty-target')
      await mkdir(emptyDir, { recursive: true })
      const mirrorRoot = join(root, 'skills', '.dsh-skills')
      await symlink(emptyDir, join(mirrorRoot, 'dangling-skill'))
      mirrorDshSkills(root, [])
      assert.equal(existsSync(join(mirrorRoot, 'dangling-skill')), false)
      assert.equal(readFileSync(a.filePath, 'utf8'), 'A-BODY\n')
      assert.equal(readFileSync(b.filePath, 'utf8'), 'B-BODY\n')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
