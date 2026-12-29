import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildSkillsInstructions } from '../src/responses-transport.js'
import { hostReadLocator } from '../src/skills-host-hash.js'

function frontmatter(name, description = 'Desc', extra = '') {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n${extra}`
}

async function putSkill(root, relativeDir, content) {
  const dir = join(root, relativeDir)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'SKILL.md'), content, 'utf8')
  return dir
}

async function putPolicy(root, relativeDir, yaml) {
  const dir = join(root, relativeDir, 'agents')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'openai.yaml'), yaml, 'utf8')
}

function sections(instructions) {
  const rootsStart = instructions.indexOf('### Skill roots')
  const availableStart = instructions.indexOf('### Available skills')
  const usageStart = instructions.indexOf('### How to use skills')
  return {
    roots: instructions.slice(rootsStart, availableStart).trim().split('\n').slice(1),
    available: instructions.slice(availableStart, usageStart === -1 ? instructions.length : usageStart)
      .trim().split('\n').slice(1),
  }
}

function skillNames(available) {
  return available.map((line) => /^- (.*?): \(/.exec(line)?.[1] ?? line)
}

test('SKILL.md frontmatter parsing follows official name, description, repair, and validation rules', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-skills-fm-'))
  try {
    const codexHome = join(root, 'codex')
    const cwd = join(root, 'workspace')
    await mkdir(cwd, { recursive: true })
    await putSkill(codexHome, 'skills/.system/sys', frontmatter('sys'))
    const skills = join(codexHome, 'skills')
    await putSkill(skills, 'good-dir', frontmatter('front-name'))
    await putSkill(skills, 'quoted-dir', '---\nname: "quoted-name"\ndescription: "Quoted"\n---\n')
    await putSkill(skills, 'no-frontmatter', '# no frontmatter\n')
    await putSkill(skills, 'no-description', '---\nname: nodesc\n---\nbody\n')
    await putSkill(skills, 'empty-description', '---\nname: empty-desc\ndescription: "   "\n---\nbody\n')
    await putSkill(skills, 'desc-only', '---\ndescription: only description\n---\nbody\n')
    await putSkill(skills, 'empty-name', '---\nname: ""\ndescription: D\n---\nbody\n')
    await putSkill(skills, 'bad-yaml', '---\nname: [oops\ndescription: bad\n---\nbody\n')
    await putSkill(skills, 'colon-desc', '---\nname: colon-desc\ndescription: Build for AWS: ECS\n---\nbody\n')
    await putSkill(skills, 'map-name', '---\nname: {a: b}\ndescription: D\n---\nbody\n')
    await putSkill(skills, 'flow-list', '---\nname: [a, b]\ndescription: D\n---\nbody\n')
    await putSkill(skills, 'raw-bool', '---\nname: True\ndescription: D\n---\nbody\n')
    await putSkill(skills, 'null-name', '---\nname: null\ndescription: D\n---\nbody\n')
    await putSkill(skills, 'long-name', `---\nname: ${'a'.repeat(65)}\ndescription: D\n---\nbody\n`)
    await putSkill(skills, 'unclosed', '---\nname: unclosed\ndescription: D\nbody\n')
    await putSkill(skills, 'dots-close', '---\nname: dots\ndescription: D\n...\n')
    await putSkill(skills, 'crlf', '---\r\nname: crlf-name\r\ndescription: D\r\n---\r\nbody\r\n')
    const unreadable = await putSkill(skills, 'unreadable', frontmatter('unreadable'))
    await chmod(join(unreadable, 'SKILL.md'), 0o000)

    const output = buildSkillsInstructions(codexHome, true, [], { cwd })
    const { available } = sections(output)
    assert.deepEqual(skillNames(available), [
      'sys',
      'True',
      '[oops',
      'colon-desc',
      'crlf-name',
      'desc-only',
      'empty-name',
      'front-name',
      'null-name',
      'quoted-name',
      '{a: b}',
    ])
    assert.ok(available.includes('- front-name: (file: r0/good-dir/SKILL.md)'))
    assert.ok(available.includes('- desc-only: (file: r0/desc-only/SKILL.md)'))
    assert.ok(available.includes('- empty-name: (file: r0/empty-name/SKILL.md)'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('agents/openai.yaml hidden policy follows YAML bool parsing and fails open on bad metadata', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-skills-policy-'))
  try {
    const codexHome = join(root, 'codex')
    const cwd = join(root, 'workspace')
    await mkdir(cwd, { recursive: true })
    await putSkill(codexHome, 'skills/.system/sys', frontmatter('sys'))
    const skills = join(codexHome, 'skills')
    const variants = {
      'policy-false': ['policy:\n  allow_implicit_invocation: false\n', false],
      'policy-comment': ['policy:\n  allow_implicit_invocation: false # trailing comment\n', false],
      'policy-False': ['policy:\n  allow_implicit_invocation: False\n', false],
      'policy-FALSE': ['policy:\n  allow_implicit_invocation: FALSE\n', false],
      'policy-flow': ['policy: { allow_implicit_invocation: false }\n', false],
      'policy-extra': ['policy:\n  allow_implicit_invocation: false\n  other: value\n', false],
      'policy-true': ['policy:\n  allow_implicit_invocation: true\n', true],
      'policy-quoted': ['policy:\n  allow_implicit_invocation: "false"\n', true],
      'policy-yes': ['policy:\n  allow_implicit_invocation: yes\n', true],
      'policy-zero': ['policy:\n  allow_implicit_invocation: 0\n', true],
      'policy-top-level': ['allow_implicit_invocation: false\n', true],
      'policy-other-key': ['other:\n  allow_implicit_invocation: false\n', true],
      'policy-null': ['policy: null\n', true],
      'policy-scalar': ['policy: false\n', true],
      'policy-malformed': ['policy:\n  allow_implicit_invocation: false\n  bad: [\n', true],
      'policy-two-docs': ['---\npolicy:\n  allow_implicit_invocation: false\n---\n', true],
      'policy-tab-indent': ['policy:\n\tallow_implicit_invocation: false\n', true],
    }
    for (const [name, [yaml]] of Object.entries(variants)) {
      await putSkill(skills, name, frontmatter(name))
      await putPolicy(skills, name, yaml)
    }
    const unreadable = join(skills, 'policy-unreadable')
    await putSkill(skills, 'policy-unreadable', frontmatter('policy-unreadable'))
    await putPolicy(skills, 'policy-unreadable', 'policy:\n  allow_implicit_invocation: false\n')
    await chmod(join(unreadable, 'agents', 'openai.yaml'), 0o000)
    const yamlDir = join(skills, 'policy-dir')
    await putSkill(skills, 'policy-dir', frontmatter('policy-dir'))
    await mkdir(join(yamlDir, 'agents', 'openai.yaml'), { recursive: true })
    const outsideFalse = join(root, 'outside-false.yaml')
    await writeFile(outsideFalse, 'policy:\n  allow_implicit_invocation: false\n', 'utf8')
    const symlinkPolicy = join(skills, 'policy-symlink')
    await putSkill(skills, 'policy-symlink', frontmatter('policy-symlink'))
    await mkdir(join(symlinkPolicy, 'agents'), { recursive: true })
    await symlink(outsideFalse, join(symlinkPolicy, 'agents', 'openai.yaml'))

    const output = buildSkillsInstructions(codexHome, true, [], { cwd })
    const names = skillNames(sections(output).available)
    for (const [name, [, visible]] of Object.entries(variants)) {
      assert.equal(names.includes(name), visible, `${name} visibility`)
    }
    assert.equal(names.includes('policy-unreadable'), true)
    assert.equal(names.includes('policy-dir'), true)
    assert.equal(names.includes('policy-symlink'), false)
    assert.equal(names[0], 'sys')
    assert.deepEqual(names.slice(1), [...names.slice(1)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('host skill discovery follows directory symlinks, skips symlink SKILL.md and hidden dirs, and scans nested dirs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-skills-symlink-'))
  try {
    const codexHome = join(root, 'codex')
    const cwd = join(root, 'workspace')
    await mkdir(cwd, { recursive: true })
    await putSkill(codexHome, 'skills/.system/sys', frontmatter('sys'))
    const skills = join(codexHome, 'skills')
    const external = join(root, 'external')
    await putSkill(external, 'real-skill', frontmatter('linked-name'))
    await symlink(join(external, 'real-skill'), join(skills, 'link-dir'))
    await putSkill(skills, 'normal', frontmatter('normal-skill'))
    await symlink('normal', join(skills, 'normal-link'))
    const outsideSkillMd = join(external, 'outside-skill.md')
    await writeFile(outsideSkillMd, frontmatter('symlinked-md'), 'utf8')
    await mkdir(join(skills, 'md-symlink'), { recursive: true })
    await symlink(outsideSkillMd, join(skills, 'md-symlink', 'SKILL.md'))
    await mkdir(join(skills, 'md-is-dir', 'SKILL.md'), { recursive: true })
    await symlink(join(root, 'missing-target'), join(skills, 'broken-link'))
    const externalFile = join(root, 'plain.txt')
    await writeFile(externalFile, 'plain', 'utf8')
    await symlink(externalFile, join(skills, 'file-link'))
    await putSkill(skills, '.hidden-skill', frontmatter('hidden-dir-skill'))
    await putSkill(skills, 'group/nested-skill', frontmatter('nested-skill'))
    await putSkill(skills, 'group/.secret', frontmatter('nested-hidden'))

    const output = buildSkillsInstructions(codexHome, true, [], { cwd })
    const { available } = sections(output)
    assert.deepEqual(skillNames(available), ['sys', 'linked-name', 'nested-skill', 'normal-skill'])
    assert.ok(available.includes('- linked-name: (file: r0/link-dir/SKILL.md)'))
    assert.ok(available.includes('- nested-skill: (file: r0/group/nested-skill/SKILL.md)'))
    assert.ok(available.includes('- normal-skill: (file: r0/normal/SKILL.md)'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('root discovery scans git repo ancestors in official order and ignores non-repo parents', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-skills-roots-'))
  const homeSkills = join(homedir(), '.agents', 'skills')
  try {
    await rm(homeSkills, { recursive: true, force: true })
    const codexHome = join(root, 'codex')
    const repo = join(root, 'repo')
    const workspace = join(repo, 'sub', 'deep')
    await mkdir(workspace, { recursive: true })
    execFileSync('git', ['init', '-q', repo])
    await putSkill(codexHome, 'skills/.system/sys-skill', frontmatter('sys-skill'))
    await putSkill(codexHome, 'skills/user-skill', frontmatter('user-skill'))
    await putSkill(homedir(), '.agents/skills/home-skill', frontmatter('home-skill'))
    await putSkill(repo, '.codex/skills/root-codex', frontmatter('root-codex'))
    await putSkill(repo, '.agents/skills/root-agents', frontmatter('root-agents'))
    await putSkill(repo, 'sub/.codex/skills/sub-codex', frontmatter('sub-codex'))
    await putSkill(repo, 'sub/.agents/skills/sub-agents', frontmatter('sub-agents'))
    await putSkill(workspace, '.codex/skills/deep-codex', frontmatter('deep-codex'))
    await putSkill(workspace, '.agents/skills/deep-agents', frontmatter('deep-agents'))
    await putSkill(root, '.codex/skills/outside-codex', frontmatter('outside-codex'))
    await putSkill(root, '.agents/skills/outside-agents', frontmatter('outside-agents'))

    const output = buildSkillsInstructions(codexHome, true, [], { cwd: workspace })
    const { roots, available } = sections(output)
    const realCodexHome = await realpath(codexHome)
    assert.deepEqual(roots, [
      `- \`r0\` = \`${join(workspace, '.codex', 'skills')}\``,
      `- \`r1\` = \`${join(repo, 'sub', '.codex', 'skills')}\``,
      `- \`r2\` = \`${join(repo, '.codex', 'skills')}\``,
      `- \`r3\` = \`${join(realCodexHome, 'skills')}\``,
      `- \`r4\` = \`${join(await realpath(homedir()), '.agents', 'skills')}\``,
      `- \`r5\` = \`${join(realCodexHome, 'skills', '.system')}\``,
      `- \`r6\` = \`${join(repo, '.agents', 'skills')}\``,
      `- \`r7\` = \`${join(repo, 'sub', '.agents', 'skills')}\``,
      `- \`r8\` = \`${join(workspace, '.agents', 'skills')}\``,
    ])
    assert.deepEqual(available, [
      '- sys-skill: (file: r5/sys-skill/SKILL.md)',
      '- deep-agents: (file: r8/deep-agents/SKILL.md)',
      '- deep-codex: (file: r0/deep-codex/SKILL.md)',
      '- root-agents: (file: r6/root-agents/SKILL.md)',
      '- root-codex: (file: r2/root-codex/SKILL.md)',
      '- sub-agents: (file: r7/sub-agents/SKILL.md)',
      '- sub-codex: (file: r1/sub-codex/SKILL.md)',
      '- home-skill: (file: r4/home-skill/SKILL.md)',
      '- user-skill: (file: r3/user-skill/SKILL.md)',
    ])

    // Without a git marker the project root is cwd, so non-repo parent roots are not scanned.
    const plainParent = join(root, 'plain-parent')
    const plainCwd = join(plainParent, 'child')
    await mkdir(plainCwd, { recursive: true })
    await putSkill(plainParent, '.codex/skills/parent-codex', frontmatter('parent-codex'))
    await putSkill(plainParent, '.agents/skills/parent-agents', frontmatter('parent-agents'))
    await putSkill(plainCwd, '.codex/skills/child-codex', frontmatter('child-codex'))
    await putSkill(plainCwd, '.agents/skills/child-agents', frontmatter('child-agents'))
    const plainOutput = buildSkillsInstructions(codexHome, true, [], { cwd: plainCwd })
    const plainAvailable = sections(plainOutput).available
    assert.ok(plainAvailable.some((line) => line.startsWith('- child-codex:')))
    assert.ok(plainAvailable.some((line) => line.startsWith('- child-agents:')))
    assert.equal(plainAvailable.some((line) => line.startsWith('- parent-codex:')), false)
    assert.equal(plainAvailable.some((line) => line.startsWith('- parent-agents:')), false)
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(homeSkills, { recursive: true, force: true })
  }
})

test('duplicate skill names are preserved and ordered by scope, name, then canonical path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-skills-order-'))
  const homeSkills = join(homedir(), '.agents', 'skills')
  try {
    await rm(homeSkills, { recursive: true, force: true })
    const codexHome = join(root, 'codex')
    const repo = join(root, 'repo')
    await mkdir(repo, { recursive: true })
    execFileSync('git', ['init', '-q', repo])
    await putSkill(codexHome, 'skills/.system/aaa', frontmatter('aaa'))
    await putSkill(codexHome, 'skills/.system/shared', frontmatter('shared'))
    await putSkill(codexHome, 'skills/u1', frontmatter('shared'))
    await putSkill(codexHome, 'skills/alpha', frontmatter('Alpha'))
    await putSkill(codexHome, 'skills/beta', frontmatter('Beta'))
    await putSkill(codexHome, 'skills/beta2', frontmatter('beta'))
    await putSkill(codexHome, 'skills/zeta', frontmatter('zeta'))
    await putSkill(homedir(), '.agents/skills/h1', frontmatter('shared'))
    await putSkill(repo, '.agents/skills/b1', frontmatter('shared'))
    await putSkill(repo, '.codex/skills/a1', frontmatter('shared'))

    const output = buildSkillsInstructions(codexHome, true, [], { cwd: repo })
    const { roots, available } = sections(output)
    assert.deepEqual(roots, [
      `- \`r0\` = \`${join(repo, '.codex', 'skills')}\``,
      `- \`r1\` = \`${join(await realpath(codexHome), 'skills')}\``,
      `- \`r2\` = \`${join(await realpath(homedir()), '.agents', 'skills')}\``,
      `- \`r3\` = \`${join(await realpath(codexHome), 'skills', '.system')}\``,
      `- \`r4\` = \`${join(repo, '.agents', 'skills')}\``,
    ])
    const codexHomeReal = await realpath(codexHome)
    const homeReal = await realpath(homedir())
    const userShared = [
      { line: '- shared: (file: r1/u1/SKILL.md)', path: join(codexHomeReal, 'skills', 'u1', 'SKILL.md') },
      { line: '- shared: (file: r2/h1/SKILL.md)', path: join(homeReal, '.agents', 'skills', 'h1', 'SKILL.md') },
    ].sort((left, right) => Buffer.compare(Buffer.from(left.path), Buffer.from(right.path))).map((entry) => entry.line)
    assert.deepEqual(available, [
      '- aaa: (file: r3/aaa/SKILL.md)',
      '- shared: (file: r3/shared/SKILL.md)',
      '- shared: (file: r4/b1/SKILL.md)',
      '- shared: (file: r0/a1/SKILL.md)',
      '- Alpha: (file: r1/alpha/SKILL.md)',
      '- Beta: (file: r1/beta/SKILL.md)',
      '- beta: (file: r1/beta2/SKILL.md)',
      ...userShared,
      '- zeta: (file: r1/zeta/SKILL.md)',
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(homeSkills, { recursive: true, force: true })
  }
})

test('hidden-only roots are omitted from the skills roots table', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-skills-hidden-roots-'))
  try {
    const codexHome = join(root, 'codex')
    const cwd = join(root, 'project')
    await mkdir(cwd, { recursive: true })
    await putSkill(codexHome, 'skills/.system/sys', frontmatter('sys'))
    await putSkill(codexHome, 'skills/only-hidden', frontmatter('only-hidden'))
    await putPolicy(codexHome, 'skills/only-hidden', 'policy:\n  allow_implicit_invocation: false\n')
    await putSkill(cwd, '.codex/skills/only-hidden-project', frontmatter('only-hidden-project'))
    await putPolicy(cwd, '.codex/skills/only-hidden-project', 'policy:\n  allow_implicit_invocation: false\n')

    const output = buildSkillsInstructions(codexHome, true, [], { cwd })
    const { roots, available } = sections(output)
    assert.deepEqual(roots, [`- \`r0\` = \`${join(await realpath(codexHome), 'skills', '.system')}\``])
    assert.deepEqual(skillNames(available), ['sys'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('DSH catalog merge gives project-dsh priority, dedupes canonical paths, and resists re-adding hidden host skills', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-skills-merge-'))
  try {
    const codexHome = join(root, 'codex')
    const cwd = join(root, 'project')
    await mkdir(join(codexHome, 'skills', '.system'), { recursive: true })
    await mkdir(cwd, { recursive: true })
    await putSkill(cwd, '.agents/skills/foo', frontmatter('foo'))
    await putSkill(cwd, '.agents/skills/dir-a', frontmatter('front-a'))
    await putSkill(cwd, '.agents/skills/hidden-host', frontmatter('hidden-host'))
    await putPolicy(cwd, '.agents/skills/hidden-host', 'policy:\n  allow_implicit_invocation: false\n')
    const dshFoo = await putSkill(cwd, '.dsh/skills/foo', frontmatter('foo'))
    const dshSkills = [
      // No explicit source: a .dsh/skills path is recognized as project-dsh.
      { name: 'foo', description: 'dsh foo', filePath: join(dshFoo, 'SKILL.md') },
      { name: 'front-a', description: 'front-a', filePath: join(cwd, '.agents', 'skills', 'dir-a', 'SKILL.md'), source: 'project-agents' },
      { name: 'hidden-host', description: 'hidden', filePath: join(cwd, '.agents', 'skills', 'hidden-host', 'SKILL.md'), source: 'project-agents' },
    ]
    const output = buildSkillsInstructions(codexHome, true, dshSkills, { cwd })
    const { roots, available } = sections(output)
    assert.ok(roots.some((line) => line.includes(`= \`${join(cwd, '.dsh', 'skills', 'foo')}\``)))
    assert.ok(roots.some((line) => line.includes(`= \`${join(cwd, '.agents', 'skills')}\``)))
    const fooLines = available.filter((line) => line.startsWith('- foo:'))
    assert.equal(fooLines.length, 1)
    assert.match(fooLines[0], /\(file: r\d+\/SKILL\.md\)$/)
    assert.equal(available.filter((line) => line.startsWith('- front-a:')).length, 1)
    assert.ok(available.some((line) => line.startsWith('- front-a: (file: r')))
    assert.ok(available.some((line) => line.includes('/dir-a/SKILL.md')))
    assert.equal(available.some((line) => line.startsWith('- hidden-host:')), false)
    assert.equal(available.length, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('includeUsage=false still explains package entries when pathless skills exist', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-skills-usage-'))
  try {
    const codexHome = join(root, 'codex')
    const cwd = join(root, 'project')
    await mkdir(cwd, { recursive: true })
    await putSkill(codexHome, 'skills/.system/sys', frontmatter('sys'))
    const output = buildSkillsInstructions(codexHome, false, [
      { name: 'runtime', description: 'Runtime' },
    ], { cwd })
    assert.match(output, /- runtime: \(package: runtime\)/)
    assert.match(output, /skills\.read/)
    assert.match(output, /skills\.list/)
    assert.doesNotMatch(output, /How to use skills/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})


test('pathlessHostSkills renders official bare host names without skill roots or usage block', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-pathless-skills-'))
  try {
    await mkdir(join(root, 'skills', '.system', 'builtin'), { recursive: true })
    await writeFile(join(root, 'skills', '.system', 'builtin', 'SKILL.md'), '---\nname: builtin\ndescription: Built in\n---\n', 'utf8')
    await mkdir(join(root, 'skills', 'custom-skill'), { recursive: true })
    await writeFile(join(root, 'skills', 'custom-skill', 'SKILL.md'), '---\nname: custom-skill\ndescription: Custom\n---\n', 'utf8')
    const noUsage = buildSkillsInstructions(root, false, [], { pathlessHostSkills: true })
    assert.equal(noUsage, `<skills_instructions>
## Skills
A skill is a set of local instructions to follow that is stored in a \`SKILL.md\` file. Below is the list of skills that can be used. Each entry includes a name. Pass the listed name as \`package\` to \`skills.read\`.
### Available skills
- builtin
- custom-skill
</skills_instructions>`)
    const withUsage = buildSkillsInstructions(root, true, [], { pathlessHostSkills: true })
    assert.match(withUsage, /- Discovery: The list above is the skills available in this session \(name\)\. Skill bodies live on disk\./)
    assert.match(withUsage, /pass the listed name as `package` to `skills\.read`/)
    assert.equal(withUsage.includes('### Skill roots'), false)
    const flatTools = buildSkillsInstructions(root, true, [{ name: 'pkg', description: 'Pkg' }], {
      pathlessHostSkills: true,
      skillReadTool: 'skills__read',
      skillListTool: 'skills__list',
    })
    assert.match(flatTools, /to `skills__read`/)
    assert.match(flatTools, /Use `skills__list`/)
    assert.equal(flatTools.includes('`skills.read`'), false)
    assert.equal(flatTools.includes('`skills.list`'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('pathless host prompt rows qualify duplicate/reserved names and honor config visibility', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-skills-pathless-config-'))
  try {
    const codexHome = join(root, 'codex')
    const cwd = join(root, 'project')
    await mkdir(cwd, { recursive: true })
    await putSkill(codexHome, 'skills/.system/sys-skill', frontmatter('sys-skill'))
    await putSkill(codexHome, 'skills/user-skill', frontmatter('user-skill'))
    await putSkill(codexHome, 'skills/dup-a', frontmatter('dup'))
    await putSkill(codexHome, 'skills/dup-b', frontmatter('dup'))
    await putSkill(codexHome, 'skills/reserved-uri', frontmatter('skill://notes'))
    await putSkill(codexHome, 'skills/reserved-alias', frontmatter('r0/notes'))
    await putSkill(codexHome, 'skills/hidden-skill', frontmatter('hidden-skill'))
    await putPolicy(codexHome, 'skills/hidden-skill', 'policy:\n  allow_implicit_invocation: false\n')
    const disabledDir = await putSkill(codexHome, 'skills/disabled-path', frontmatter('disabled-path'))
    await putSkill(codexHome, 'skills/disabled-name', frontmatter('disabled-name'))
    await writeFile(join(codexHome, 'config.toml'), `[skills.bundled]\nenabled = false\n\n[[skills.config]]\nname = "disabled-name"\nenabled = false\n\n[[skills.config]]\npath = ${JSON.stringify(join(disabledDir, 'SKILL.md'))}\nenabled = false\n`)
    const output = buildSkillsInstructions(codexHome, true, [], { cwd, pathlessHostSkills: true })
    const { available } = sections(output)
    const dupA = join(await realpath(join(codexHome, 'skills/dup-a/SKILL.md')))
    const dupB = join(await realpath(join(codexHome, 'skills/dup-b/SKILL.md')))
    const reservedUri = join(await realpath(join(codexHome, 'skills/reserved-uri/SKILL.md')))
    const reservedAlias = join(await realpath(join(codexHome, 'skills/reserved-alias/SKILL.md')))
    assert.deepEqual(available, [
      `- ${hostReadLocator({ name: 'dup', canonicalPath: dupA })}`,
      `- ${hostReadLocator({ name: 'dup', canonicalPath: dupB })}`,
      `- ${hostReadLocator({ name: 'r0/notes', canonicalPath: reservedAlias })}`,
      `- ${hostReadLocator({ name: 'skill://notes', canonicalPath: reservedUri })}`,
      '- user-skill',
    ])

    // A later name rule re-enables a path-disabled skill; project config rules are ignored.
    await putSkill(cwd, '.codex/skills/project-skill', frontmatter('project-skill'))
    await writeFile(join(cwd, '.codex', 'config.toml'), '[[skills.config]]\nname = "project-skill"\nenabled = false\n')
    await writeFile(join(codexHome, 'config.toml'), `[skills.bundled]\nenabled = false\n\n[[skills.config]]\npath = ${JSON.stringify(join(disabledDir, 'SKILL.md'))}\nenabled = false\n\n[[skills.config]]\nname = "disabled-name"\nenabled = false\n\n[[skills.config]]\nname = "disabled-path"\nenabled = true\n`)
    const reenabled = buildSkillsInstructions(codexHome, true, [], { cwd, pathlessHostSkills: true })
    const reenabledRows = sections(reenabled).available
    assert.equal(reenabledRows.includes('- disabled-path'), true)
    assert.equal(reenabledRows.includes('- disabled-name'), false)
    assert.equal(reenabledRows.includes('- project-skill'), true)
    assert.equal(reenabledRows.includes('- sys-skill'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('host plugin cache skills expose namespace/plugin metadata and enabled filtering', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-skills-plugin-'))
  try {
    const codexHome = join(root, 'codex')
    const cwd = join(root, 'workspace')
    await mkdir(cwd, { recursive: true })
    const putPlugin = async (marketplace, plugin, version, name, skillName) => {
      const pluginRoot = join(codexHome, 'plugins', 'cache', marketplace, plugin, version)
      await mkdir(join(pluginRoot, '.codex-plugin'), { recursive: true })
      await writeFile(join(pluginRoot, '.codex-plugin', 'plugin.json'), JSON.stringify({ name, version, skills: ['./skills'] }), 'utf8')
      await putSkill(pluginRoot, `skills/${skillName}`, `---\nname: ${skillName}\ndescription: Plugin ${skillName} skill.\n---\n`)
      await writeFile(join(pluginRoot, `skills/${skillName}`, 'keep.txt'), `${skillName}-KEEP\n`, 'utf8')
    }
    await putPlugin('created-by-me-remote', 'demo', '1.0.0', 'demo', 'demo-skill')
    await putPlugin('created-by-me-remote', 'off', '1.0.0', 'off', 'off-skill')
    await writeFile(join(codexHome, 'plugins', 'cache', 'created-by-me-remote', 'demo', '.codex-remote-plugin-install.json'), JSON.stringify({ schema_version: 1, remote_plugin_id: 'remote-demo' }), 'utf8')
    await writeFile(join(codexHome, 'config.toml'), '[skills.bundled]\nenabled = false\n\n[plugins."demo@created-by-me-remote"]\nenabled = true\n\n[plugins."off@created-by-me-remote"]\nenabled = false\n', 'utf8')
    const { discoverHostSkills } = await import('../src/skills-discovery.js')
    const discovered = discoverHostSkills({ codexHome, cwd, home: join(root, 'home') })
    const pluginSkills = discovered.filter((skill) => skill.rootKind === 'plugin')
    assert.deepEqual(pluginSkills.map((skill) => skill.name), ['demo:demo-skill'])
    assert.equal(pluginSkills[0].pluginId, 'demo@created-by-me-remote')
    assert.equal(pluginSkills[0].remotePluginId, 'remote-demo')
    assert.equal(discovered.some((skill) => skill.name === 'off:off-skill'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('trusted project config layers override bundled and plugin config while skills.config stays user-only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-skills-project-config-'))
  try {
    const codexHome = join(root, 'codex')
    const repo = join(root, 'repo')
    const deep = join(repo, 'sub', 'deep')
    await mkdir(deep, { recursive: true })
    execFileSync('git', ['init', '-q', '-b', 'main', repo], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } })
    await putSkill(codexHome, 'skills/.system/sys-skill', frontmatter('sys-skill'))
    await putSkill(repo, '.codex/skills/proj-skill', frontmatter('proj-skill'))
    await putSkill(deep, '.codex/skills/deep-proj', frontmatter('deep-proj'))
    const pluginRoot = join(codexHome, 'plugins/cache/local/demo/1.0.0')
    await mkdir(join(pluginRoot, '.codex-plugin'), { recursive: true })
    await writeFile(join(pluginRoot, '.codex-plugin/plugin.json'), JSON.stringify({ name: 'demo', version: '1.0.0', skills: ['./skills'] }), 'utf8')
    await putSkill(pluginRoot, 'skills/demo-skill', frontmatter('demo-skill'))
    await mkdir(join(repo, '.codex'), { recursive: true })
    await writeFile(join(repo, '.codex/config.toml'), '[skills.bundled]\nenabled = true\n\n[plugins."demo@local"]\nenabled = true\n\n[[skills.config]]\nname = "deep-proj"\nenabled = false\n', 'utf8')
    await writeFile(join(codexHome, 'config.toml'), '[skills.bundled]\nenabled = false\n\n[[skills.config]]\nname = "proj-skill"\nenabled = false\n', 'utf8')
    const { discoverHostSkills, buildSkillsCatalog } = await import('../src/skills-discovery.js')

    const listedNames = (skills) => skills.filter((skill) => skill.enabled).map((skill) => skill.name)
    const untrusted = discoverHostSkills({ codexHome, cwd: deep, home: join(root, 'home'), trustProject: false })
    assert.deepEqual(listedNames(untrusted), ['deep-proj'])
    const untrustedPromptRows = buildSkillsCatalog(codexHome, [], { cwd: deep, pathlessHostSkills: true, trustProject: false }).available
    assert.equal(untrustedPromptRows.includes('- sys-skill'), false)

    const trusted = discoverHostSkills({ codexHome, cwd: deep, home: join(root, 'home'), trustProject: true })
    assert.deepEqual(listedNames(trusted).sort(), ['deep-proj', 'demo:demo-skill', 'sys-skill'])
    const trustedPromptRows = buildSkillsCatalog(codexHome, [], { cwd: deep, pathlessHostSkills: true, trustProject: true }).available
    assert.equal(trustedPromptRows.includes('- sys-skill'), true)

    // A deeper project layer overrides a shallower one; untrusted project disable is ignored when user default is true.
    await writeFile(join(deep, '.codex/config.toml'), '[skills.bundled]\nenabled = false\n', 'utf8')
    const nestedTrusted = discoverHostSkills({ codexHome, cwd: deep, home: join(root, 'home'), trustProject: true })
    assert.equal(listedNames(nestedTrusted).includes('sys-skill'), false)
    await writeFile(join(codexHome, 'config.toml'), '', 'utf8')
    await writeFile(join(repo, '.codex/config.toml'), '[skills.bundled]\nenabled = false\n', 'utf8')
    await rm(join(deep, '.codex/config.toml'), { force: true })
    const projectDisableUntrusted = discoverHostSkills({ codexHome, cwd: deep, home: join(root, 'home'), trustProject: false })
    assert.equal(listedNames(projectDisableUntrusted).includes('sys-skill'), true)
    const projectDisableTrusted = discoverHostSkills({ codexHome, cwd: deep, home: join(root, 'home'), trustProject: true })
    assert.equal(listedNames(projectDisableTrusted).includes('sys-skill'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('plugin active version selection follows semver ordering and local preference', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-skills-plugin-semver-'))
  try {
    const codexHome = join(root, 'codex')
    const cwd = join(root, 'workspace')
    await mkdir(codexHome, { recursive: true })
    await mkdir(cwd, { recursive: true })
    await writeFile(join(codexHome, 'config.toml'), '[skills.bundled]\nenabled = false\n\n[plugins."demo@local"]\nenabled = true\n', 'utf8')
    const putVersion = async (version, skillName) => {
      const pluginRoot = join(codexHome, 'plugins/cache/local/demo', version)
      await mkdir(join(pluginRoot, '.codex-plugin'), { recursive: true })
      await writeFile(join(pluginRoot, '.codex-plugin/plugin.json'), JSON.stringify({ name: 'demo', version, skills: ['./skills'] }), 'utf8')
      await putSkill(pluginRoot, `skills/${skillName}`, frontmatter(skillName))
    }
    await putVersion('1.2.0', 'version-1-2')
    await putVersion('1.10.0', 'version-1-10')
    const { discoverHostSkills } = await import('../src/skills-discovery.js')
    assert.deepEqual(
      discoverHostSkills({ codexHome, cwd, home: join(root, 'home') }).map((skill) => skill.name),
      ['demo:version-1-10'],
    )
    await putVersion('1.0.0', 'version-1-0')
    assert.deepEqual(
      discoverHostSkills({ codexHome, cwd, home: join(root, 'home') }).map((skill) => skill.name),
      ['demo:version-1-10'],
    )
    await putVersion('local', 'version-local')
    assert.deepEqual(
      discoverHostSkills({ codexHome, cwd, home: join(root, 'home') }).map((skill) => skill.name),
      ['demo:version-local'],
    )
    for (const version of ['1.0.0', '1.2.0', '1.10.0', 'local']) {
      await rm(join(codexHome, 'plugins/cache/local/demo', version), { recursive: true, force: true })
    }
    await putVersion('2.0.0-alpha.2', 'version-alpha-2')
    await putVersion('2.0.0-alpha.10', 'version-alpha-10')
    assert.deepEqual(
      discoverHostSkills({ codexHome, cwd, home: join(root, 'home') }).map((skill) => skill.name),
      ['demo:version-alpha-10'],
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('persisted project trust records gate project config layers and explicit untrusted wins over DSH trust flag', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-persisted-trust-'))
  try {
    const codexHome = join(root, 'codex')
    const repo = join(root, 'repo')
    const deep = join(repo, 'sub', 'deep')
    await mkdir(deep, { recursive: true })
    await mkdir(codexHome, { recursive: true })
    execFileSync('git', ['init', '-q', '-b', 'main', repo], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } })
    await putSkill(codexHome, 'skills/.system/sys-skill', frontmatter('sys-skill'))
    await putSkill(repo, '.codex/skills/proj-skill', frontmatter('proj-skill'))
    const pluginRoot = join(codexHome, 'plugins/cache/local/demo/1.0.0')
    await mkdir(join(pluginRoot, '.codex-plugin'), { recursive: true })
    await writeFile(join(pluginRoot, '.codex-plugin/plugin.json'), JSON.stringify({ name: 'demo', services: undefined, version: '1.0.0', skills: ['./skills'] }), 'utf8')
    await putSkill(pluginRoot, 'skills/demo-skill', frontmatter('demo-skill'))
    await mkdir(join(repo, '.codex'), { recursive: true })
    await writeFile(join(repo, '.codex/config.toml'), '[skills.bundled]\nenabled = false\n\n[plugins."demo@local"]\nenabled = true\n', 'utf8')
    const { discoverHostSkills } = await import('../src/skills-discovery.js')
    const listed = (skills) => skills.filter((skill) => skill.enabled).map((skill) => skill.name)
    const writeUserConfig = async (text) => writeFile(join(codexHome, 'config.toml'), text, 'utf8')
    const trustLine = (repoPath, level) => `[projects.${JSON.stringify(repoPath)}]\ntrust_level = ${JSON.stringify(level)}\n`

    await writeUserConfig(trustLine(repo, 'trusted'))
    const persistedTrusted = discoverHostSkills({ codexHome, cwd: deep, home: join(root, 'home'), trustProject: false })
    assert.deepEqual(listed(persistedTrusted).sort(), ['demo:demo-skill', 'proj-skill'])

    await writeUserConfig(trustLine(repo, 'untrusted'))
    const explicitUntrusted = discoverHostSkills({ codexHome, cwd: deep, home: join(root, 'home'), trustProject: true })
    assert.deepEqual(listed(explicitUntrusted).sort(), ['proj-skill', 'sys-skill'])

    const inlineRepo = JSON.stringify(repo)
    await writeUserConfig(`projects = { ${inlineRepo} = { trust_level = "trusted" } }\n`)
    assert.deepEqual(
      listed(discoverHostSkills({ codexHome, cwd: deep, home: join(root, 'home'), trustProject: false })).sort(),
      ['demo:demo-skill', 'proj-skill'],
    )

    await writeUserConfig(`[projects]\n${inlineRepo} = { trust_level = "trusted" }\n`)
    assert.deepEqual(
      listed(discoverHostSkills({ codexHome, cwd: deep, home: join(root, 'home'), trustProject: false })).sort(),
      ['demo:demo-skill', 'proj-skill'],
    )

    // A persisted trust key matches a symlinked cwd/project-root spelling via canonicalization.
    const alias = join(root, 'repo-link')
    await symlink(repo, alias)
    await writeUserConfig(trustLine(repo, 'trusted'))
    assert.deepEqual(
      listed(discoverHostSkills({ codexHome, cwd: join(alias, 'sub', 'deep'), home: join(root, 'home'), trustProject: false })).sort(),
      ['demo:demo-skill', 'proj-skill'],
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('worktree project trust resolves repository-root trust keys through validated gitdir metadata', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-worktree-trust-'))
  try {
    const codexHome = join(root, 'codex')
    const main = join(root, 'main-repo')
    const worktree = join(root, 'linked-worktree')
    const gitDir = join(main, '.git', 'worktrees', 'linked')
    await mkdir(codexHome, { recursive: true })
    await mkdir(gitDir, { recursive: true })
    await mkdir(join(worktree, '.codex'), { recursive: true })
    await writeFile(join(main, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
    await writeFile(join(worktree, '.git'), `gitdir: ${gitDir}\n`, 'utf8')
    await writeFile(join(gitDir, 'gitdir'), `${join(worktree, '.git')}\n`, 'utf8')
    await writeFile(join(gitDir, 'commondir'), '../..\n', 'utf8')
    await writeFile(join(worktree, '.codex', 'config.toml'), '[skills.bundled]\nenabled = false\n', 'utf8')
    await putSkill(codexHome, 'skills/.system/sys-skill', frontmatter('sys-skill'))
    await putSkill(worktree, '.codex/skills/worktree-skill', frontmatter('worktree-skill'))
    await writeFile(join(codexHome, 'config.toml'), `[projects.${JSON.stringify(main)}]\ntrust_level = "trusted"\n`, 'utf8')
    const { discoverHostSkills } = await import('../src/skills-discovery.js')
    const skills = discoverHostSkills({ codexHome, cwd: worktree, home: join(root, 'home'), trustProject: false })
    assert.deepEqual(skills.filter((skill) => skill.enabled).map((skill) => skill.name), ['worktree-skill'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('remote plugin metadata is scoped to remote marketplaces and validated with auth-aware eligibility', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-remote-plugin-meta-'))
  try {
    const codexHome = join(root, 'codex')
    const cwd = join(root, 'workspace')
    await mkdir(cwd, { recursive: true })
    const putPlugin = async (marketplace, plugin, manifestName, skillName) => {
      const pluginRoot = join(codexHome, 'plugins/cache', marketplace, plugin, 'local')
      await mkdir(join(pluginRoot, '.codex-plugin'), { recursive: true })
      await writeFile(join(pluginRoot, '.codex-plugin/plugin.json'), JSON.stringify({ name: manifestName, skills: ['./skills'] }), 'utf8')
      await putSkill(pluginRoot, `skills/${skillName}`, frontmatter(skillName))
    }
    await putPlugin('created-by-me-remote', 'created', 'created', 'created-skill')
    await putPlugin('openai-curated-remote', 'global', 'global', 'global-skill')
    await putPlugin('local', 'localmeta', 'localmeta', 'local-skill')
    const writeMeta = async (marketplace, plugin, value) => {
      const path = join(codexHome, 'plugins/cache', marketplace, plugin, '.codex-remote-plugin-install.json')
      await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value), 'utf8')
    }
    await writeMeta('created-by-me-remote', 'created', { schema_version: 1, remote_plugin_id: 'created-id' })
    await writeMeta('openai-curated-remote', 'global', { schema_version: 1, remote_plugin_id: 'global-id' })
    await writeMeta('local', 'localmeta', { schema_version: 1, remote_plugin_id: 'should-not-read' })
    await mkdir(join(codexHome, 'plugins/cache/local/badkey/local/.codex-plugin'), { recursive: true })
    await writeFile(join(codexHome, 'plugins/cache/local/badkey/local/.codex-plugin/plugin.json'), JSON.stringify({ name: 'badkey', skills: ['./skills'] }), 'utf8')
    await putSkill(join(codexHome, 'plugins/cache/local/badkey/local'), 'skills/badkey-skill', frontmatter('badkey-skill'))
    await writeFile(join(codexHome, 'config.toml'), '[skills.bundled]\nenabled = false\n\n[plugins."created@created-by-me-remote"]\nenabled = true\n\n[plugins."global@openai-curated-remote"]\nenabled = true\n\n[plugins."localmeta@local"]\nenabled = true\n\n[plugins."bad key@local"]\nenabled = true\n\n[plugins."bad..name@local"]\nenabled = true\n', 'utf8')
    const { discoverHostSkills } = await import('../src/skills-discovery.js')
    const pluginsByName = (skills) => new Map(skills.filter((skill) => skill.rootKind === 'plugin').map((skill) => [skill.name, skill]))
    const withoutAuth = pluginsByName(discoverHostSkills({ codexHome, cwd, home: join(root, 'home') }))
    assert.deepEqual([...withoutAuth.keys()].sort(), ['created:created-skill', 'localmeta:local-skill'])
    assert.equal(withoutAuth.get('created:created-skill').remotePluginId, 'created-id')
    assert.equal(withoutAuth.get('localmeta:local-skill').remotePluginId, undefined)

    await writeFile(join(codexHome, 'auth.json'), JSON.stringify({ tokens: { access_token: 'token', account_id: 'acct' } }), 'utf8')
    const withAuth = pluginsByName(discoverHostSkills({ codexHome, cwd, home: join(root, 'home') }))
    assert.deepEqual([...withAuth.keys()].sort(), ['created:created-skill', 'global:global-skill', 'localmeta:local-skill'])
    assert.equal(withAuth.get('global:global-skill').remotePluginId, 'global-id')

    for (const invalid of [
      { schema_version: 2, remote_plugin_id: 'x' },
      { schema_version: 1, remote_plugin_id: '   ' },
      { schema_version: 1, remote_plugin_id: 'x'.repeat(1025) },
      JSON.stringify({ schema_version: 1, remote_plugin_id: 'x', padding: 'y'.repeat(20 * 1024) }),
    ]) {
      await writeMeta('created-by-me-remote', 'created', invalid)
      const skills = pluginsByName(discoverHostSkills({ codexHome, cwd, home: join(root, 'home') }))
      assert.equal(skills.get('created:created-skill').remotePluginId, undefined)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('trusted project layers merge plugin defaults and marketplace config under requirements policy', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-marketplace-policy-'))
  try {
    const codexHome = join(root, 'codex')
    const repo = join(root, 'repo')
    const deep = join(repo, 'sub', 'deep')
    await mkdir(deep, { recursive: true })
    await mkdir(codexHome, { recursive: true })
    execFileSync('git', ['init', '-q', '-b', 'main', repo], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } })
    await mkdir(join(repo, '.codex'), { recursive: true })
    const putPlugin = async (marketplace, plugin) => {
      const pluginRoot = join(codexHome, 'plugins/cache', marketplace, plugin, 'local')
      await mkdir(join(pluginRoot, '.codex-plugin'), { recursive: true })
      await writeFile(join(pluginRoot, '.codex-plugin/plugin.json'), JSON.stringify({ name: plugin, skills: ['./skills'] }), 'utf8')
      await putSkill(pluginRoot, `skills/${plugin}-skill`, frontmatter(`${plugin}-skill`))
    }
    for (const [marketplace, plugin] of [
      ['local', 'demo'],
      ['local', 'explicit'],
      ['local', 'off'],
      ['other', 'unconfigured'],
      ['openai-bundled', 'reserved'],
      ['gitmarket', 'gitplugin'],
      ['hostmarket', 'hostplugin'],
    ]) await putPlugin(marketplace, plugin)
    const basePlugins = `[plugins._default]
enabled = false

[plugins."demo@local"]

[plugins."explicit@local"]
enabled = true

[plugins."off@local"]
enabled = false

[plugins."unconfigured@other"]
enabled = true

[plugins."reserved@openai-bundled"]
enabled = true

[plugins."gitplugin@gitmarket"]
enabled = true

[plugins."hostplugin@hostmarket"]
enabled = true
`
    const writeConfigs = async ({ level = 'trusted', repoConfig, extraUser = '' } = {}) => {
      await writeFile(join(codexHome, 'config.toml'), `${extraUser}${level === undefined ? '' : `[projects.${JSON.stringify(repo)}]\ntrust_level = ${JSON.stringify(level)}\n`}\n${basePlugins}`, 'utf8')
      await writeFile(join(repo, '.codex/config.toml'), repoConfig, 'utf8')
    }
    const localRepoConfig = `[plugins._default]
enabled = true

[marketplaces.local]
source_type = "local"
source = ${JSON.stringify(join(repo, 'marketplace'))}

[marketplaces.openai-bundled]
source_type = "local"
source = ${JSON.stringify(join(repo, 'marketplace'))}
`
    const { readSkillsConfig } = await import('../src/skills-discovery.js')
    const read = (options = {}) => readSkillsConfig(codexHome, { cwd: deep, home: join(root, 'home'), ...options }).plugins

    await writeConfigs({ repoConfig: localRepoConfig })
    assert.deepEqual(read({ trustProject: false }), [
      'demo@local', 'explicit@local', 'unconfigured@other', 'gitplugin@gitmarket', 'hostplugin@hostmarket',
    ])
    assert.deepEqual(read({ trustProject: true }), [
      'demo@local', 'explicit@local', 'unconfigured@other', 'gitplugin@gitmarket', 'hostplugin@hostmarket',
    ])

    await writeConfigs({ level: 'untrusted', repoConfig: localRepoConfig })
    assert.deepEqual(read({ trustProject: true }), [
      'explicit@local', 'unconfigured@other', 'reserved@openai-bundled', 'gitplugin@gitmarket', 'hostplugin@hostmarket',
    ])

    const localAllowed = `[marketplaces]
restrict_to_allowed_sources = true

[marketplaces.allowed_sources.local]
source = "local"
path = ${JSON.stringify(join(repo, 'marketplace'))}
`
    await writeConfigs({ repoConfig: localRepoConfig })
    assert.deepEqual(read({ requirementsLayers: [{ source: 'system', text: localAllowed }] }), ['demo@local', 'explicit@local'])
    const otherAllowed = localAllowed.replace(JSON.stringify(join(repo, 'marketplace')), JSON.stringify(join(repo, 'other-marketplace')))
    assert.deepEqual(read({ requirementsLayers: [{ source: 'system', text: otherAllowed }] }), [])

    // A trusted project layer overrides a lower-precedence user marketplace source.
    await writeConfigs({
      repoConfig: localRepoConfig,
      extraUser: `[marketplaces.local]\nsource_type = "local"\nsource = ${JSON.stringify(join(repo, 'wrong-local'))}\n\n`,
    })
    assert.deepEqual(read({ requirementsLayers: [{ source: 'system', text: localAllowed }] }), ['demo@local', 'explicit@local'])
    await writeConfigs({
      level: 'untrusted',
      repoConfig: localRepoConfig,
      extraUser: `[marketplaces.local]\nsource_type = "local"\nsource = ${JSON.stringify(join(repo, 'wrong-local'))}\n\n`,
    })
    assert.deepEqual(read({ requirementsLayers: [{ source: 'system', text: localAllowed }] }), [])

    const gitRepoConfig = `[marketplaces.gitmarket]
source_type = "git"
source = "https://github.com/example/plugins.git"
ref = "release"

[plugins._default]
enabled = true
`
    const lowGit = `[marketplaces]
restrict_to_allowed_sources = true

[marketplaces.allowed_sources.shared]
source = "git"
url = "https://github.com/example/plugins.git"
ref = "main"
`
    const highGitRef = `[marketplaces.allowed_sources.shared]
ref = "release"
`
    await writeConfigs({ repoConfig: gitRepoConfig })
    assert.deepEqual(read({ requirementsLayers: [{ source: 'system', text: lowGit }] }), [])
    assert.deepEqual(read({
      requirementsLayers: [
        { source: 'system', text: lowGit },
        { source: 'cloud', text: highGitRef },
      ],
    }), ['gitplugin@gitmarket'])

    const hostPattern = `[marketplaces]
restrict_to_allowed_sources = true

[marketplaces.allowed_sources.hosts]
source = "host_pattern"
host_pattern = "^github\\\\.com$"
`
    await writeConfigs({ repoConfig: gitRepoConfig })
    assert.deepEqual(read({ requirementsLayers: [{ source: 'system', text: hostPattern }] }), ['gitplugin@gitmarket'])
    const gitlabRepoConfig = gitRepoConfig.replace('https://github.com/example/plugins.git', 'https://gitlab.com/example/plugins.git')
    await writeConfigs({ repoConfig: gitlabRepoConfig })
    assert.deepEqual(read({ requirementsLayers: [{ source: 'system', text: hostPattern }] }), [])

    // A requirements file document can be supplied via a layer descriptor path.
    const requirementsFile = join(root, 'requirements.toml')
    await writeFile(requirementsFile, lowGit.replace('ref = "main"', 'ref = "release"'), 'utf8')
    await writeConfigs({ repoConfig: gitRepoConfig })
    assert.deepEqual(read({ requirementsLayers: [{ source: 'system', path: requirementsFile }] }), ['gitplugin@gitmarket'])

    // A malformed allowed source fails closed for configured marketplaces.
    const malformed = `[marketplaces]
restrict_to_allowed_sources = true

[marketplaces.allowed_sources.bad]
source = "local"
path = "../relative"
`
    await writeConfigs({ repoConfig: gitRepoConfig })
    assert.deepEqual(read({ requirementsLayers: [{ source: 'system', text: malformed }] }), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('plugin manifest resolution supports discoverable fallback paths, agent direct-children, migration roots, and rejects invalid manifests', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-plugin-manifest-formats-'))
  try {
    const codexHome = join(root, 'codex')
    const cwd = join(root, 'workspace')
    await mkdir(cwd, { recursive: true })
    const putFile = async (path, content) => {
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, content, 'utf8')
    }
    const pluginDir = (plugin, marketplace = 'local', version = 'local') => join(codexHome, 'plugins/cache', marketplace, plugin, version)
    const skillFile = (name, body = `${name}-BODY`) => frontmatter(name, `${name} skill`, `\n## Body\n${body}\n`)
    const manifest = (name, extra = {}) => JSON.stringify({ name, skills: ['./skills'], ...extra })

    await putFile(join(pluginDir('claude-demo'), '.claude-plugin/plugin.json'), manifest('claude-demo'))
    await putFile(join(pluginDir('claude-demo'), 'skills/claude-skill/SKILL.md'), skillFile('claude-skill'))
    await putFile(join(pluginDir('cursor-demo'), '.cursor-plugin/plugin.json'), manifest('cursor-demo', { skills: ['./skills'] }))
    await putFile(join(pluginDir('cursor-demo'), 'skills/cursor-skill/SKILL.md'), skillFile('cursor-skill'))
    await putFile(join(pluginDir('agent-demo'), 'plugin.json'), JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
      name: 'agent-demo',
      version: '1.0.0',
      description: 'Agent plugin',
      extensions: { 'com.openai': { onboardingSkill: './onboarding/SKILL.md' } },
    }))
    await putFile(join(pluginDir('agent-demo'), 'skills/direct/SKILL.md'), skillFile('direct-skill'))
    await putFile(join(pluginDir('agent-demo'), 'skills/nested/deep/SKILL.md'), skillFile('deep-skill'))
    await putFile(join(pluginDir('agent-demo'), 'skills/SKILL.md'), skillFile('root-skill'))
    await putFile(join(pluginDir('agent-demo'), 'onboarding/SKILL.md'), skillFile('onboarding-skill'))
    await putFile(join(pluginDir('fallback-demo'), 'plugin.json'), JSON.stringify({ name: 'npm-package' }))
    await putFile(join(pluginDir('fallback-demo'), '.codex-plugin/plugin.json'), manifest('fallback-demo'))
    await putFile(join(pluginDir('fallback-demo'), 'skills/fallback-skill/SKILL.md'), skillFile('fallback-skill'))
    await putFile(join(pluginDir('fallback-demo'), '.codex-plugin/migrated-command-skills/migrated-skill/SKILL.md'), skillFile('migrated-skill'))
    await putFile(join(pluginDir('migratedonly'), '.codex-plugin/plugin.json'), JSON.stringify({ name: 'migratedonly' }))
    await putFile(join(pluginDir('migratedonly'), '.codex-plugin/migrated-command-skills/migrated-only-skill/SKILL.md'), skillFile('migrated-only-skill'))
    await putFile(join(pluginDir('invalidskills'), '.codex-plugin/plugin.json'), JSON.stringify({ name: 'invalidskills', skills: 'skills' }))
    await putFile(join(pluginDir('invalidskills'), 'skills/invalid-skill/SKILL.md'), skillFile('invalid-skill'))
    await putFile(join(pluginDir('badschema'), 'plugin.json'), JSON.stringify({ $schema: 'https://agent-plugins.org/schemas/9.0.0/plugin.schema.json', name: 'badschema' }))
    await putFile(join(pluginDir('badschema'), 'skills/bad-schema-skill/SKILL.md'), skillFile('bad-schema-skill'))
    await putFile(join(pluginDir('badname'), 'plugin.json'), JSON.stringify({ $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'Bad_Name' }))
    await putFile(join(pluginDir('badname'), 'skills/bad-name-skill/SKILL.md'), skillFile('bad-name-skill'))
    await putFile(join(pluginDir('nullversion'), 'plugin.json'), JSON.stringify({ $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'nullversion', version: null }))
    await putFile(join(pluginDir('nullversion'), 'skills/null-version-skill/SKILL.md'), skillFile('null-version-skill'))
    const symlinkTarget = join(root, 'symlink-agent-plugin.json')
    await writeFile(symlinkTarget, JSON.stringify({ $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'symlinkroot' }), 'utf8')
    await mkdir(pluginDir('symlinkroot'), { recursive: true })
    await symlink(symlinkTarget, join(pluginDir('symlinkroot'), 'plugin.json'))
    await putFile(join(pluginDir('symlinkroot'), '.codex-plugin/plugin.json'), manifest('symlinkroot'))
    await putFile(join(pluginDir('symlinkroot'), 'skills/symlink-root-skill/SKILL.md'), skillFile('symlink-root-skill'))

    const names = [
      'claude-demo', 'cursor-demo', 'agent-demo', 'fallback-demo', 'migratedonly',
      'invalidskills', 'badschema', 'badname', 'nullversion', 'symlinkroot',
    ]
    const config = `[skills.bundled]\nenabled = false\n\n${names.map((name) => `[plugins."${name}@local"]\nenabled = true\n`).join('\n')}`
    await writeFile(join(codexHome, 'config.toml'), config, 'utf8')
    const { discoverHostSkills } = await import('../src/skills-discovery.js')
    const discovered = discoverHostSkills({ codexHome, cwd, home: join(root, 'home') })
      .filter((skill) => skill.rootKind === 'plugin')
      .map((skill) => skill.name)
      .sort()
    assert.deepEqual(discovered, [
      'agent-demo:direct-skill',
      'claude-demo:claude-skill',
      'cursor-demo:cursor-skill',
      'fallback-demo:fallback-skill',
      'fallback-demo:migrated-skill',
      'invalidskills:invalid-skill',
      'migratedonly:migrated-only-skill',
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
