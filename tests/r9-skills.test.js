import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerSkillsTools } from '../src/skills-tools.js'
import { buildSkillsInstructions } from '../src/skills-instructions.js'
import { discoverHostSkills } from '../src/skills-discovery.js'
import { hostReadLocator } from '../src/skills-host-hash.js'
import { rememberSpawnedAgentSettings, resetSpawnedAgentSettingsForTest } from '../src/multi-agent-runtime.js'

const baseAgent = { id: 'r9-agent', session: { id: 'r9-session' } }
const subagentFor = (sessionId) => ({
  id: sessionId,
  session: { id: sessionId, header: { id: sessionId, origin: 'subagent', delegationDepth: 1 } },
})

async function putHostSkill(codexHome, dirName, { name, description = `${name} description`, body = `${name} BODY`, policy, resource, resourceBody } = {}) {
  const dir = join(codexHome, 'skills', dirName)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'SKILL.md'), `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}\n`, 'utf8')
  if (policy !== undefined) {
    await mkdir(join(dir, 'agents'), { recursive: true })
    await writeFile(join(dir, 'agents', 'openai.yaml'), policy, 'utf8')
  }
  if (resource !== undefined) {
    await mkdir(join(dir, 'references'), { recursive: true })
    await writeFile(join(dir, 'references', resource), resourceBody ?? `${name} RESOURCE\n`, 'utf8')
  }
  return dir
}

async function putSystemSkill(codexHome, dirName, { name, description = `${name} description`, body = `${name} BODY` } = {}) {
  const dir = join(codexHome, 'skills', '.system', dirName)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'SKILL.md'), `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}\n`, 'utf8')
  return dir
}

async function makeServiceSkill(dir, name, body, { description = `Service ${name}.`, modelInvocable = true, resource, resourceBody } = {}) {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'SKILL.md'), body, 'utf8')
  if (resource !== undefined) {
    await mkdir(join(dir, 'references'), { recursive: true })
    await writeFile(join(dir, 'references', resource), resourceBody ?? `${name} RESOURCE\n`, 'utf8')
  }
  return {
    name,
    description,
    content: body,
    invocation: { modelInvocable, userInvocable: true },
    source: 'project-dsh',
    provider: 'filesystem',
    path: join(dir, 'SKILL.md'),
    resourceBase: { kind: 'directory', path: dir },
  }
}

function createTools(codexHome, cwd, service, options = { pathlessHostSkills: true, includeDshSkills: true }) {
  const tools = new Map()
  const ctx = {
    tools: { register(definition) { tools.set(definition.name, definition); return () => {} }, getAll() { return [...tools.values()] } },
    get(name) { return name === 'skills' ? service : undefined },
    workingDirectory: { async ensure() { return cwd } },
  }
  registerSkillsTools(ctx, { codexHome, home: join(cwd, 'home'), ...options })
  return tools
}

function serviceFor(skills) {
  return {
    async snapshot() { return { complete: true, skills } },
    async get(name) { return skills.find((skill) => skill.name === name) },
  }
}

const callTool = (tools, name, args, agent = baseAgent) => tools.get(name).execute(args, { agent, signal: undefined })

function promptHandleRows(instructions, pathlessHostSkills) {
  const start = instructions.indexOf('### Available skills\n')
  const end = instructions.indexOf('\n### How to use skills', start)
  const block = end === -1 ? instructions.slice(start) : instructions.slice(start, end)
  const lines = block.split('\n').slice(1).filter((line) => line.startsWith('- '))
  if (pathlessHostSkills) {
    return lines.map((line) => {
      const match = /^- (.*?)(?:: \(file: .*\))?$/.exec(line)
      return { line, handle: match ? match[1] : line.slice(2) }
    })
  }
  return lines.map((line) => {
    const packageMatch = /^- (.*?): \(package: (.*)\)$/.exec(line)
    if (packageMatch !== null) return { line, name: packageMatch[1], package: packageMatch[2], kind: 'package' }
    const fileMatch = /^- (.*?): \(file: (.*)\)$/.exec(line)
    if (fileMatch !== null) return { line, name: fileMatch[1], file: fileMatch[2], kind: 'file' }
    return { line, name: line.slice(2), kind: 'other' }
  })
}

test('catalog handles disambiguate literal entity skill names across list, prompt and read (host pathless)', async () => {
  const base = await mkdtemp(join(tmpdir(), 'r9-entity-host-'))
  try {
    const codexHome = join(base, 'codex-home')
    await putHostSkill(codexHome, 'raw-angle', { name: 'a<b', description: 'Angle host.', body: 'ANGLE HOST BODY' })
    await putHostSkill(codexHome, 'literal-entity', { name: 'a&lt;b', description: 'Entity host.', body: 'ENTITY HOST BODY' })
    const tools = createTools(codexHome, base, undefined, { pathlessHostSkills: true, includeDshSkills: false })
    const list = await callTool(tools, 'skills__list', {})
    assert.equal(list.skills.length, 2)
    const packages = list.skills.map((entry) => entry.package)
    assert.equal(new Set(packages).size, 2, `packages must be unique: ${JSON.stringify(packages)}`)
    const bodyByDescription = new Map([['Angle host.', 'ANGLE HOST BODY'], ['Entity host.', 'ENTITY HOST BODY']])
    for (const entry of list.skills) {
      const read = await callTool(tools, 'skills__read', { package: entry.package })
      assert.match(read.contents, new RegExp(bodyByDescription.get(entry.description)))
    }

    const instructions = buildSkillsInstructions(codexHome, false, [], { cwd: base, home: join(base, 'home'), pathlessHostSkills: true })
    const rows = promptHandleRows(instructions, true)
    assert.equal(rows.length, 2, `prompt rows: ${JSON.stringify(rows)}`)
    const promptBodies = []
    for (const row of rows) {
      const read = await callTool(tools, 'skills__read', { package: row.handle })
      promptBodies.push(read.contents.includes('ANGLE HOST BODY') ? 'ANGLE HOST BODY' : read.contents.includes('ENTITY HOST BODY') ? 'ENTITY HOST BODY' : read.contents)
    }
    assert.deepEqual([...promptBodies].sort(), ['ANGLE HOST BODY', 'ENTITY HOST BODY'])

    const rawAngle = await callTool(tools, 'skills__read', { package: 'a<b' })
    assert.match(rawAngle.contents, /ANGLE HOST BODY/)
    const rawEntity = await callTool(tools, 'skills__read', { package: 'a&lt;b' })
    assert.match(rawEntity.contents, /ENTITY HOST BODY/)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('catalog handles disambiguate literal entity service names across list, prompt and read', async () => {
  const base = await mkdtemp(join(tmpdir(), 'r9-entity-service-'))
  try {
    const codexHome = join(base, 'codex-home')
    await mkdir(codexHome, { recursive: true })
    const angle = await makeServiceSkill(join(base, 'svc-angle'), 'a<b', 'SVC ANGLE BODY\n', { description: 'Service angle.' })
    const entity = await makeServiceSkill(join(base, 'svc-entity'), 'a&lt;b', 'SVC ENTITY BODY\n', { description: 'Service entity.' })
    const service = serviceFor([angle, entity])
    const tools = createTools(codexHome, base, service, { includeDshSkills: true })
    const list = await callTool(tools, 'skills__list', {})
    const packages = list.skills.map((entry) => entry.package)
    assert.equal(new Set(packages).size, 2, `packages must be unique: ${JSON.stringify(packages)}`)
    const bodyByDescription = new Map([['Service angle.', 'SVC ANGLE BODY'], ['Service entity.', 'SVC ENTITY BODY']])
    for (const entry of list.skills) {
      const read = await callTool(tools, 'skills__read', { package: entry.package })
      assert.match(read.contents, new RegExp(bodyByDescription.get(entry.description)))
    }

    const instructions = buildSkillsInstructions(codexHome, false, [
      { name: 'a<b', description: 'Service angle.' },
      { name: 'a&lt;b', description: 'Service entity.' },
    ], { cwd: base, home: join(base, 'home'), pathlessHostSkills: false })
    const rows = promptHandleRows(instructions, false).filter((row) => row.kind === 'package')
    assert.equal(rows.length, 2, `prompt rows: ${JSON.stringify(rows)}`)
    const promptBodies = []
    for (const row of rows) {
      const read = await callTool(tools, 'skills__read', { package: row.package })
      promptBodies.push(read.contents.includes('SVC ANGLE BODY') ? 'SVC ANGLE BODY' : read.contents.includes('SVC ENTITY BODY') ? 'SVC ENTITY BODY' : read.contents)
    }
    assert.deepEqual([...promptBodies].sort(), ['SVC ANGLE BODY', 'SVC ENTITY BODY'])

    const rawAngle = await callTool(tools, 'skills__read', { package: 'a<b' })
    assert.match(rawAngle.contents, /SVC ANGLE BODY/)
    const rawEntity = await callTool(tools, 'skills__read', { package: 'a&lt;b' })
    assert.match(rawEntity.contents, /SVC ENTITY BODY/)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('qualified host locator colliding with a service package keeps every listed handle unique and routable', async () => {
  const base = await mkdtemp(join(tmpdir(), 'r9-host-locator-collision-'))
  try {
    const codexHome = join(base, 'codex-home')
    await putHostSkill(codexHome, 'dup-a', { name: 'dup', description: 'Host A.', body: 'HOST A BODY' })
    await putHostSkill(codexHome, 'dup-b', { name: 'dup', description: 'Host B.', body: 'HOST B BODY' })
    const hosts = discoverHostSkills({ codexHome, cwd: base, home: join(base, 'home') }).filter((skill) => skill.name === 'dup')
    const locators = hosts.map(hostReadLocator).sort()
    const serviceSkill = await makeServiceSkill(join(base, 'svc'), locators[0], 'SERVICE COL BODY\n', { description: 'Service col.' })
    const service = serviceFor([serviceSkill])
    const tools = createTools(codexHome, base, service, { pathlessHostSkills: true, includeDshSkills: true })

    const list = await callTool(tools, 'skills__list', {})
    const packages = list.skills.map((entry) => entry.package)
    assert.equal(list.skills.length, 3)
    assert.equal(new Set(packages).size, 3, `packages must be unique: ${JSON.stringify(packages)}`)
    const bodyByDescription = new Map([['Host A.', 'HOST A BODY'], ['Host B.', 'HOST B BODY'], ['Service col.', 'SERVICE COL BODY']])
    for (const entry of list.skills) {
      const read = await callTool(tools, 'skills__read', { package: entry.package })
      assert.match(read.contents, new RegExp(bodyByDescription.get(entry.description)))
    }
    await assert.rejects(
      () => callTool(tools, 'skills__read', { package: 'dup' }),
      /Ambiguous skill name/,
    )

    const instructions = buildSkillsInstructions(codexHome, false, [{ name: locators[0], description: 'Service col.' }], {
      cwd: base, home: join(base, 'home'), pathlessHostSkills: true,
    })
    const rows = promptHandleRows(instructions, true)
    const hostRows = rows.filter((row) => !row.line.includes(': (file:') && !row.line.includes(': (package:'))
    const packageRows = rows.filter((row) => row.line.includes(': (package:'))
    assert.equal(hostRows.length, 2, `host rows: ${JSON.stringify(rows)}`)
    assert.equal(packageRows.length, 1, `package rows: ${JSON.stringify(rows)}`)
    const hostBodies = []
    for (const row of hostRows) {
      const read = await callTool(tools, 'skills__read', { package: row.handle })
      hostBodies.push(read.contents.includes('HOST A BODY') ? 'HOST A BODY' : read.contents.includes('HOST B BODY') ? 'HOST B BODY' : read.contents)
    }
    assert.deepEqual([...hostBodies].sort(), ['HOST A BODY', 'HOST B BODY'])
    const servicePackage = /\(package: (.*)\)$/.exec(packageRows[0].line)?.[1]
    assert.ok(servicePackage !== undefined)
    const serviceRead = await callTool(tools, 'skills__read', { package: servicePackage })
    assert.match(serviceRead.contents, /SERVICE COL BODY/)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('reserved host locator name colliding with a service package stays unique and readable', async () => {
  const base = await mkdtemp(join(tmpdir(), 'r9-reserved-collision-'))
  try {
    const codexHome = join(base, 'codex-home')
    await putHostSkill(codexHome, 'reserved', { name: 'skill://notes', description: 'Reserved host.', body: 'RESERVED HOST BODY' })
    const host = discoverHostSkills({ codexHome, cwd: base, home: join(base, 'home') })[0]
    const locator = hostReadLocator(host)
    const serviceSkill = await makeServiceSkill(join(base, 'svc'), locator, 'SERVICE RESERVED BODY\n', { description: 'Service reserved.' })
    const tools = createTools(codexHome, base, serviceFor([serviceSkill]), { pathlessHostSkills: true, includeDshSkills: true })
    const list = await callTool(tools, 'skills__list', {})
    const packages = list.skills.map((entry) => entry.package)
    assert.equal(new Set(packages).size, 2, `packages must be unique: ${JSON.stringify(packages)}`)
    for (const entry of list.skills) {
      const read = await callTool(tools, 'skills__read', { package: entry.package })
      if (entry.description === 'Reserved host.') assert.match(read.contents, /RESERVED HOST BODY/)
      else assert.match(read.contents, /SERVICE RESERVED BODY/)
    }
    const rawHost = await callTool(tools, 'skills__read', { package: 'skill://notes' })
    assert.match(rawHost.contents, /RESERVED HOST BODY/)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('subagent role disabledNames, disabledPaths and bundledEnabled filter skills__list and skills__read', async () => {
  const base = await mkdtemp(join(tmpdir(), 'r9-role-restrictions-'))
  try {
    const codexHome = join(base, 'codex-home')
    await putHostSkill(codexHome, 'keep', { name: 'keep', description: 'Keep host.', body: 'KEEP HOST BODY' })
    await putHostSkill(codexHome, 'secret', { name: 'secret', description: 'Secret host.', body: 'SECRET HOST BODY' })
    const disabledDir = await putHostSkill(codexHome, 'disabled-path', { name: 'disabled-path', description: 'Disabled path host.', body: 'DISABLED PATH HOST BODY' })
    await putSystemSkill(codexHome, 'bundled', { name: 'bundled', description: 'Bundled host.', body: 'BUNDLED HOST BODY' })
    const svcKeep = await makeServiceSkill(join(base, 'svc-keep'), 'svc-keep', 'SVC KEEP BODY\n', { description: 'Keep service.' })
    const svcSecret = await makeServiceSkill(join(base, 'svc-secret'), 'svc-secret', 'SVC SECRET BODY\n', { description: 'Secret service.' })
    const svcDisabled = await makeServiceSkill(join(base, 'svc-disabled'), 'svc-disabled', 'SVC DISABLED BODY\n', { description: 'Disabled service.' })
    const service = serviceFor([svcKeep, svcSecret, svcDisabled])
    const tools = createTools(codexHome, base, service, { pathlessHostSkills: true, includeDshSkills: true })
    const baseline = await callTool(tools, 'skills__list', {})
    const baselineNames = baseline.skills.map((entry) => entry.name)
    for (const name of ['keep', 'secret', 'disabled-path', 'bundled', 'svc-keep', 'svc-secret', 'svc-disabled']) {
      assert.equal(baselineNames.includes(name), true, `baseline should include ${name}`)
    }

    const sessionId = 'r9-role-child'
    resetSpawnedAgentSettingsForTest()
    rememberSpawnedAgentSettings([sessionId], {
      roleName: 'worker',
      skills: {
        disabledNames: ['secret', 'svc-secret'],
        disabledPaths: [join(disabledDir, 'SKILL.md'), join(base, 'svc-disabled', 'SKILL.md')],
        bundledEnabled: false,
      },
    })
    const child = subagentFor(sessionId)
    const filtered = await callTool(tools, 'skills__list', {}, child)
    const filteredNames = filtered.skills.map((entry) => entry.name).sort()
    assert.deepEqual(filteredNames, ['keep', 'svc-keep'])
    for (const name of ['secret', 'disabled-path', 'bundled', 'svc-secret', 'svc-disabled']) {
      await assert.rejects(
        () => callTool(tools, 'skills__read', { package: name }, child),
        /skill package is not available/,
        name,
      )
    }
    const hostRead = await callTool(tools, 'skills__read', { package: 'keep' }, child)
    assert.match(hostRead.contents, /KEEP HOST BODY/)
    const serviceRead = await callTool(tools, 'skills__read', { package: 'svc-keep' }, child)
    assert.match(serviceRead.contents, /SVC KEEP BODY/)
    resetSpawnedAgentSettingsForTest()
  } finally {
    resetSpawnedAgentSettingsForTest()
    await rm(base, { recursive: true, force: true })
  }
})

test('subagent role includeInstructions false hides skills from tools', async () => {
  const base = await mkdtemp(join(tmpdir(), 'r9-role-suppress-'))
  try {
    const codexHome = join(base, 'codex-home')
    await putHostSkill(codexHome, 'keep', { name: 'keep', description: 'Keep host.', body: 'KEEP HOST BODY' })
    const svc = await makeServiceSkill(join(base, 'svc'), 'svc-keep', 'SVC KEEP BODY\n')
    const tools = createTools(codexHome, base, serviceFor([svc]), { pathlessHostSkills: true, includeDshSkills: true })
    const sessionId = 'r9-role-suppressed-child'
    resetSpawnedAgentSettingsForTest()
    rememberSpawnedAgentSettings([sessionId], { roleName: 'worker', skills: { includeInstructions: false } })
    const child = subagentFor(sessionId)
    const listed = await callTool(tools, 'skills__list', {}, child)
    assert.deepEqual(listed, { skills: [], warnings: [], next_cursor: null })
    await assert.rejects(
      () => callTool(tools, 'skills__read', { package: 'keep' }, child),
      /skill package is not available/,
    )
    await assert.rejects(
      () => callTool(tools, 'skills__read', { package: 'svc-keep' }, child),
      /skill package is not available/,
    )
    resetSpawnedAgentSettingsForTest()
  } finally {
    resetSpawnedAgentSettingsForTest()
    await rm(base, { recursive: true, force: true })
  }
})

test('catalog escaping encodes Unicode format and C1 control characters', async () => {
  const base = await mkdtemp(join(tmpdir(), 'r9-unicode-controls-'))
  try {
    const codexHome = join(base, 'codex-home')
    const cases = [
      ['rlo', 'x\u202ey', 'RLO BODY'],
      ['zwsp', 'x\u200by', 'ZWSP BODY'],
      ['c1', 'x\u0080\u009by', 'C1 BODY'],
      ['iso', 'x\u2066y', 'ISO BODY'],
    ]
    for (const [dir, name, body] of cases) await putHostSkill(codexHome, dir, { name, body })
    const instructions = buildSkillsInstructions(codexHome, false, [], { cwd: base, home: join(base, 'home'), pathlessHostSkills: true })
    for (const raw of ['\u202e', '\u200b', '\u0080', '\u009b', '\u2066']) {
      assert.equal(instructions.includes(raw), false, `raw U+${raw.codePointAt(0).toString(16)} must not appear`)
    }
    for (const entity of ['&#8238;', '&#8203;', '&#128;', '&#155;', '&#8294;']) {
      assert.equal(instructions.includes(entity), true, `missing entity ${entity}`)
    }
    const rows = promptHandleRows(instructions, true)
    assert.equal(rows.length, 4)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('listed package handles containing control characters remain readable in hostReadMode', async () => {
  const base = await mkdtemp(join(tmpdir(), 'r9-control-handles-'))
  try {
    const codexHome = join(base, 'codex-home')
    await putHostSkill(codexHome, 'ctrl-host', { name: 'a\u0001b', description: 'Ctrl host.', body: 'CTRL HOST BODY' })
    const svc = await makeServiceSkill(join(base, 'svc'), 's\u0001v', 'CTRL SVC BODY\n', { description: 'Ctrl service.' })
    const tools = createTools(codexHome, base, serviceFor([svc]), { pathlessHostSkills: true, includeDshSkills: true })
    const list = await callTool(tools, 'skills__list', {})
    assert.equal(list.skills.length, 2)
    for (const entry of list.skills) {
      const read = await callTool(tools, 'skills__read', { package: entry.package })
      if (entry.description === 'Ctrl host.') assert.match(read.contents, /CTRL HOST BODY/)
      else assert.match(read.contents, /CTRL SVC BODY/)
    }
    await assert.rejects(
      () => callTool(tools, 'skills__read', { package: 'unknown\u0001skill' }),
      /package must be non-empty, contain no control characters, and be at most 2048 bytes/,
    )
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('hostReadMode leaves service resource validation and skill:// URIs to the service branch', async () => {
  const base = await mkdtemp(join(tmpdir(), 'r9-service-resources-'))
  try {
    const codexHome = join(base, 'codex-home')
    await mkdir(codexHome, { recursive: true })
    const svc = await makeServiceSkill(join(base, 'svc'), 'svc-one', 'SVC BODY\n', { resource: 'ref.txt', resourceBody: 'REF BODY\n' })
    await writeFile(join(base, 'svc', 'references', 'weird%20name.txt'), 'PERCENT BODY\n', 'utf8')
    const service = serviceFor([svc])
    const mixed = createTools(codexHome, base, service, { pathlessHostSkills: true, includeDshSkills: true })
    const only = createTools(codexHome, base, service, { includeDshSkills: true })
    for (const [tools, label] of [[mixed, 'hostReadMode'], [only, 'serviceOnly']]) {
      const uri = await callTool(tools, 'skills__read', { package: 'svc-one', resource: 'skill://svc-one/references/ref.txt' })
      assert.equal(uri.contents, 'REF BODY\n', label)
      const percent = await callTool(tools, 'skills__read', { package: 'svc-one', resource: 'references/weird%20name.txt' })
      assert.equal(percent.contents, 'PERCENT BODY\n', label)
      const empty = await callTool(tools, 'skills__read', { package: 'svc-one', resource: '' })
      assert.equal(empty.contents, 'SVC BODY\n', label)
    }
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})
