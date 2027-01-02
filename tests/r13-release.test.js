import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const releaseScript = join(repoRoot, 'scripts', 'release-github.mjs')
const notesScript = join(repoRoot, 'scripts', 'release-notes.mjs')
const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
// Per-run temp root under CODEX_TEST_TMPDIR (or the isolated os.tmpdir()).
// Never share a fixed /var/tmp path between concurrent test runs; strip
// inherited ACLs when setfacl is available so chmod 700 is effective.
const TMP_BASE = (() => {
  const configured = process.env.CODEX_TEST_TMPDIR
  const parent = typeof configured === 'string' && configured.length > 0 ? configured : tmpdir()
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const base = mkdtempSync(join(parent, 'codex-release-'))
  spawnSync('setfacl', ['-b', '-k', base], { stdio: 'ignore' })
  chmodSync(base, 0o700)
  process.once('exit', () => {
    try { rmSync(base, { recursive: true, force: true }) } catch {}
  })
  return base
})()
const NPM_SHA1 = '1234567890abcdef1234567890abcdef12345678'
const NPM_TARBALL = 'https://registry.npmjs.org/@240xu/dsh-codex-replica/-/dsh-codex-replica-0.2.22.tgz'
const notesModule = await import(pathToFileURL(notesScript).href)

const FAKE_GH_SOURCE = `#!${process.execPath}
import { readFileSync, writeFileSync } from 'node:fs'

const statePath = process.env.FAKE_GH_STATE
const state = JSON.parse(readFileSync(statePath, 'utf8'))
state.releases ||= {}
state.calls ||= []
const args = process.argv.slice(2)

function fail(message, code = 1) {
  process.stderr.write(message + '\\n')
  process.exit(code)
}

function flagValue(name) {
  const index = args.indexOf(name)
  if (index < 0) return undefined
  const value = args[index + 1]
  return value && !value.startsWith('--') ? value : true
}

function latestFlag() {
  if (args.includes('--latest=false')) return false
  if (args.includes('--latest')) return true
  return undefined
}

function save() {
  writeFileSync(statePath, JSON.stringify(state, null, 2))
}

if (args[0] === 'release' && args[1] === 'view') {
  const tag = args[2]
  const release = state.releases[tag]
  if (!release) fail('release not found')
  const fieldsIndex = args.indexOf('--json')
  const fields = fieldsIndex >= 0 ? args[fieldsIndex + 1].split(',') : ['tagName', 'name', 'body']
  const out = {}
  for (const field of fields) out[field] = release[field]
  process.stdout.write(JSON.stringify(out) + '\\n')
  process.exit(0)
}

if (args[0] === 'release' && args[1] === 'create') {
  const tag = args[2]
  if (!tag || tag.startsWith('--')) fail('missing tag')
  if (state.releases[tag]) fail('release already exists')
  const title = flagValue('--title') || flagValue('-t') || tag
  const notesFile = flagValue('--notes-file') || flagValue('-F')
  const body = notesFile ? readFileSync(notesFile, 'utf8') : (flagValue('--notes') || '')
  const latest = latestFlag()
  state.releases[tag] = { tagName: tag, name: title, body, isDraft: args.includes('--draft') || args.includes('-d'), isPrerelease: args.includes('--prerelease') || args.includes('-p') }
  if (latest === true) state.latest = tag
  state.calls.push({ cmd: 'create', tag, title, latest: latest === true, args })
  save()
  process.exit(0)
}

if (args[0] === 'release' && args[1] === 'edit') {
  const tag = args[2]
  const release = state.releases[tag]
  if (!release) fail('release not found')
  const title = flagValue('--title') || flagValue('-t')
  const notesFile = flagValue('--notes-file') || flagValue('-F')
  if (title && title !== true) release.name = title
  if (notesFile && notesFile !== true) release.body = readFileSync(notesFile, 'utf8')
  const latest = latestFlag()
  if (latest === true) state.latest = tag
  state.calls.push({ cmd: 'edit', tag, latest: latest === true, args })
  save()
  process.exit(0)
}

if (args[0] === 'release' && args[1] === 'list') {
  const fieldsIndex = args.indexOf('--json')
  const fields = fieldsIndex >= 0 ? args[fieldsIndex + 1].split(',') : ['tagName']
  const list = Object.values(state.releases).map((release) => {
    const out = {}
    for (const field of fields) {
      if (field === 'isLatest') out[field] = release.tagName === state.latest
      else out[field] = release[field]
    }
    return out
  })
  process.stdout.write(JSON.stringify(list) + '\\n')
  process.exit(0)
}

fail('unexpected gh invocation: ' + args.join(' '), 2)
`

function git(cwd, ...args) {
  const result = spawnSync(realGit, args, { cwd, encoding: 'utf8' })
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${result.stderr || result.stdout}`)
  }
  return result.stdout.trim()
}

function writeJson(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2))
}

function packageJson(version, codex) {
  return JSON.stringify({
    name: '@local/dsh-codex-replica',
    version,
    private: true,
    description: `Codex Replica for DeepSeek Harness: test fixture for Codex v${codex}.`,
    engines: { node: '>=22', dsh: '^0.3.0-rc.3 || ^0.4.0-rc.1' },
    repository: { type: 'git', url: 'https://github.com/240xu/dsh-codex-replica.git' },
  }, null, 2) + '\n'
}

function readme(version) {
  return [
    `# Codex Replica ${version}`,
    '',
    `## 本版更新 · v${version}`,
    '',
    '- Test change one',
    '- Test change two',
    '',
    '## Next section',
    '',
    'Nothing else.',
    '',
  ].join('\n')
}

function slimReadme(version) {
  return [
    `# Codex Replica ${version}`,
    '',
    '## 安装',
    '',
    'No changelog here; see docs/NOTES.md and GitHub Releases.',
    '',
  ].join('\n')
}

function notesDoc(version) {
  return [
    '# Implementation notes and roadmap',
    '',
    '## 版本更新记录',
    '',
    `### v${version}`,
    '',
    '- Notes change one',
    '- Notes change two',
    '',
    '### v0.2.21',
    '',
    '- Older notes change',
    '',
    '## Unrelated section',
    '',
    'Nothing else.',
    '',
  ].join('\n')
}

function releasesDoc(version, codex, shortCommit, sha1) {
  return [
    '# 版本、Tag 与 GitHub Release 规则',
    '',
    '## 当前 Codex 基线映射',
    '',
    `- **Codex CLI v${codex}**（\`rust-v${codex}\`）`,
    `  - 别名 tag：\`codex-v${codex}\` → 最新插件发布 **v${version}**（\`${shortCommit}\`）`,
    `  - 推荐安装：\`dsh plugin --profile web add @240xu/dsh-codex-replica@${version} --registry=https://registry.npmjs.org\``,
    `  - 兼容的插件发布：\`v${version}\`（见下表）`,
    '',
    '## 版本 — Tag — 提交 — npm 映射',
    '',
    '| 插件版本 | Tag | 提交 | 发布日期 | npm SHA1 | DSH 兼容 | Codex 基线 | Release |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    `| \`${version}\` | \`v${version}\` | \`${shortCommit}\` | 2027-01-01 | \`${sha1}\` | \`^0.3.0-rc.3 \\|\\| ^0.4.0-rc.1\` | Codex CLI v${codex} | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v${version}) |`,
    '',
    '## 以后如何发布新版本',
    '',
    'Placeholder.',
    '',
  ].join('\n')
}

function makeFixture(t, {
  baseVersion = '0.2.21',
  version = '0.2.22',
  oldCodex = '0.179.0',
  newCodex,
  releaseReadme,
  releaseNotes,
} = {}) {
  const dir = mkdtempSync(join(TMP_BASE, 'case-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const repo = join(dir, 'repo')
  const remote = join(dir, 'remote.git')
  const bin = join(dir, 'bin')
  const home = join(dir, 'home')
  const statePath = join(dir, 'gh-state.json')
  const gitLog = join(dir, 'git.log')
  mkdirSync(repo)
  mkdirSync(remote)
  mkdirSync(bin)
  mkdirSync(home)

  const ghPath = join(bin, 'gh')
  writeFileSync(ghPath, FAKE_GH_SOURCE)
  chmodSync(ghPath, 0o755)
  const gitPath = join(bin, 'git')
  writeFileSync(gitPath, [
    '#!/bin/sh',
    'printf \'%s\\n\' "$*" >> "$FAKE_GIT_LOG"',
    'if [ -n "$FAKE_GIT_FAIL_ON" ] && [ "$1" = "$FAKE_GIT_FAIL_ON" ]; then',
    '  echo "fatal: simulated git $1 failure (e.g. missing user.name/user.email)" >&2',
    '  exit 128',
    'fi',
    `exec "${realGit}" "$@"`,
    '',
  ].join('\n'))
  chmodSync(gitPath, 0o755)

  git(remote, 'init', '-q', '--bare')
  git(repo, 'init', '-q')
  git(repo, 'checkout', '-q', '-b', 'main')
  git(repo, 'config', 'user.name', 'Release Test')
  git(repo, 'config', 'user.email', 'release-test@example.invalid')
  git(repo, 'config', 'commit.gpgsign', 'false')
  git(repo, 'config', 'tag.gpgsign', 'false')

  const oldSha1 = '0'.repeat(40)
  writeFileSync(join(repo, 'package.json'), packageJson(baseVersion, oldCodex))
  writeFileSync(join(repo, 'README.md'), readme(baseVersion))
  mkdirSync(join(repo, 'docs'), { recursive: true })
  writeFileSync(join(repo, 'docs', 'RELEASES.md'), releasesDoc(baseVersion, oldCodex, '00000000', oldSha1))
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', `release: ${baseVersion}`)
  const oldCommit = git(repo, 'rev-parse', 'HEAD')
  writeFileSync(join(repo, 'docs', 'RELEASES.md'), releasesDoc(baseVersion, oldCodex, oldCommit.slice(0, 8), oldSha1))
  git(repo, 'add', 'docs/RELEASES.md')
  git(repo, 'commit', '-q', '-m', 'docs: update release mapping')
  const baseHead = git(repo, 'rev-parse', 'HEAD')
  git(repo, 'tag', '-a', `v${baseVersion}`, '-m', `Codex Replica v${baseVersion}`, baseHead)
  git(repo, 'tag', '-a', `codex-v${oldCodex}`, '-m', `Codex CLI v${oldCodex} compatibility baseline`, baseHead)
  git(repo, 'remote', 'add', 'origin', remote)
  git(repo, 'push', '-q', 'origin', 'main', `refs/tags/v${baseVersion}`, `refs/tags/codex-v${oldCodex}`)

  const releaseCodex = newCodex ?? oldCodex
  writeFileSync(join(repo, 'package.json'), packageJson(version, releaseCodex))
  writeFileSync(join(repo, 'README.md'), releaseReadme ?? readme(version))
  if (releaseNotes !== undefined) writeFileSync(join(repo, 'docs', 'NOTES.md'), releaseNotes)
  git(repo, 'add', 'package.json', 'README.md', ...(releaseNotes !== undefined ? ['docs/NOTES.md'] : []))
  git(repo, 'commit', '-q', '-m', `release: ${version}`)
  const releaseCommit = git(repo, 'rev-parse', 'HEAD')
  git(repo, 'push', '-q', 'origin', 'main')

  const state = {
    latest: `v${baseVersion}`,
    releases: {
      [`v${baseVersion}`]: {
        tagName: `v${baseVersion}`,
        name: `v${baseVersion} — Codex Replica (Codex CLI v${oldCodex})`,
        body: 'old version body',
        isDraft: false,
        isPrerelease: false,
      },
      [`codex-v${oldCodex}`]: {
        tagName: `codex-v${oldCodex}`,
        name: `Codex CLI v${oldCodex} — 兼容基线（最新插件 v${baseVersion}）`,
        body: 'old alias body',
        isDraft: false,
        isPrerelease: false,
      },
    },
    calls: [],
  }
  writeJson(statePath, state)

  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    HOME: home,
    FAKE_GH_STATE: statePath,
    FAKE_GIT_LOG: gitLog,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  }
  return { dir, repo, remote, bin, home, statePath, gitLog, env, baseVersion, version, oldCodex, releaseCodex, oldCommit, baseHead, releaseCommit }
}

function runRelease(fixtureOrCwd, args, extraEnv = {}) {
  const fixture = typeof fixtureOrCwd === 'string' ? null : fixtureOrCwd
  const cwd = fixture ? fixture.repo : fixtureOrCwd
  const env = fixture ? { ...fixture.env, ...extraEnv } : { ...process.env, ...extraEnv }
  return spawnSync(process.execPath, [releaseScript, ...args], { cwd, env, encoding: 'utf8', timeout: 30000 })
}

function runReleaseAsync(fixture, args, extraEnv = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [releaseScript, ...args], {
      cwd: fixture.repo,
      env: { ...fixture.env, ...extraEnv },
      encoding: 'utf8',
      timeout: 30000,
    }, (error, stdout, stderr) => {
      const status = error ? (typeof error.code === 'number' ? error.code : 1) : 0
      resolve({ status, stdout, stderr })
    })
  })
}

function runNotes(fixtureOrCwd, args, extraEnv = {}) {
  const fixture = typeof fixtureOrCwd === 'string' ? null : fixtureOrCwd
  const cwd = fixture ? fixture.repo : fixtureOrCwd
  const env = fixture ? { ...fixture.env, ...extraEnv } : { ...process.env, ...extraEnv }
  return spawnSync(process.execPath, [notesScript, ...args], { cwd, env, encoding: 'utf8', timeout: 30000 })
}

function readState(fixture) {
  return JSON.parse(readFileSync(fixture.statePath, 'utf8'))
}

function gitLogLines(fixture) {
  try {
    return readFileSync(fixture.gitLog, 'utf8').trim().split('\n').filter(Boolean)
  } catch {
    return []
  }
}

function remoteTagCommit(fixture, tag) {
  const result = spawnSync(realGit, ['--git-dir', fixture.remote, 'rev-parse', `refs/tags/${tag}^{commit}`], { encoding: 'utf8' })
  return result.status === 0 ? result.stdout.trim() : null
}

test('release-github --help documents the dry-run default and release flags', () => {
  const result = runRelease(repoRoot, ['--help'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /Usage: node scripts\/release-github\.mjs/)
  assert.match(result.stdout, /--execute/)
  assert.match(result.stdout, /--dry-run/)
  assert.match(result.stdout, /--move-alias/)
  assert.match(result.stdout, /--npm-sha1/)
  assert.match(result.stdout, /--commit-docs/)
  assert.match(result.stdout, /--no-commit-docs/)
  assert.match(result.stdout, /--no-npm/)
  assert.match(result.stdout, /preflight/i)
  assert.match(result.stdout, /offline/i)
  assert.match(result.stdout, /X\.Y\.Z --move-alias/)
  assert.doesNotMatch(result.stdout, /\b0\.2\.2\d\b/, 'help examples should not hardcode a release version')
})

test('dry-run is the default and makes no tag, release, or docs changes', (t) => {
  const fixture = makeFixture(t)
  const docsBefore = readFileSync(join(fixture.repo, 'docs', 'RELEASES.md'), 'utf8')
  const result = runRelease(fixture, [
    '0.2.22', '--move-alias', '--npm-sha1', NPM_SHA1, '--npm-tarball', NPM_TARBALL, '--date', '2027-01-02',
  ])
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  assert.match(result.stdout, /Dry run/i)
  assert.match(result.stdout, /v0\.2\.22/)
  assert.match(result.stdout, /codex-v0\.179\.0/)
  assert.match(result.stdout, /docs\/RELEASES\.md/)

  assert.equal(git(fixture.repo, 'tag', '-l', 'v0.2.22'), '')
  assert.equal(remoteTagCommit(fixture, 'v0.2.22'), null)
  assert.equal(git(fixture.repo, 'rev-parse', 'refs/tags/codex-v0.179.0^{commit}'), fixture.baseHead)
  assert.equal(remoteTagCommit(fixture, 'codex-v0.179.0'), fixture.baseHead)
  assert.equal(readFileSync(join(fixture.repo, 'docs', 'RELEASES.md'), 'utf8'), docsBefore)
  assert.equal(git(fixture.repo, 'status', '--porcelain'), '')

  const state = readState(fixture)
  assert.equal(state.calls.length, 0)
  assert.equal(state.releases['v0.2.22'], undefined)
  assert.equal(state.releases['codex-v0.179.0'].body, 'old alias body')
  assert.equal(state.latest, 'v0.2.21')
})

test('rejects a dirty working tree before planning any mutation', (t) => {
  const fixture = makeFixture(t)
  writeFileSync(join(fixture.repo, 'untracked.txt'), 'dirty\n')
  const result = runRelease(fixture, ['0.2.22', '--move-alias', '--npm-sha1', NPM_SHA1])
  assert.notEqual(result.status, 0)
  assert.match(`${result.stdout}\n${result.stderr}`, /working tree|clean/i)
  assert.equal(readState(fixture).calls.length, 0)
  assert.equal(git(fixture.repo, 'tag', '-l', 'v0.2.22'), '')
})

test('rejects a package.json version that does not match the requested version', (t) => {
  const fixture = makeFixture(t)
  const result = runRelease(fixture, ['0.2.23', '--move-alias', '--npm-sha1', NPM_SHA1])
  assert.notEqual(result.status, 0)
  assert.match(`${result.stdout}\n${result.stderr}`, /package\.json|version/i)
  assert.equal(readState(fixture).calls.length, 0)
  assert.equal(git(fixture.repo, 'tag', '-l', 'v0.2.23'), '')
})

test('requires --move-alias before creating tags or releases when the alias points elsewhere', (t) => {
  const fixture = makeFixture(t)
  const result = runRelease(fixture, [
    '0.2.22', '--execute', '--npm-sha1', NPM_SHA1, '--npm-tarball', NPM_TARBALL, '--date', '2027-01-02',
  ])
  assert.notEqual(result.status, 0)
  assert.match(`${result.stdout}\n${result.stderr}`, /--move-alias/)
  assert.equal(git(fixture.repo, 'tag', '-l', 'v0.2.22'), '')
  assert.equal(remoteTagCommit(fixture, 'v0.2.22'), null)
  assert.equal(git(fixture.repo, 'rev-parse', 'refs/tags/codex-v0.179.0^{commit}'), fixture.baseHead)
  assert.equal(remoteTagCommit(fixture, 'codex-v0.179.0'), fixture.baseHead)
  assert.equal(readState(fixture).calls.length, 0)
})

test('refuses to overwrite a remote version tag that points at another commit', (t) => {
  const fixture = makeFixture(t)
  git(fixture.repo, 'tag', '-a', 'v0.2.22', '-m', 'stale tag', fixture.baseHead)
  git(fixture.repo, 'push', '-q', 'origin', 'refs/tags/v0.2.22')
  git(fixture.repo, 'tag', '-d', 'v0.2.22')

  const result = runRelease(fixture, [
    '0.2.22', '--execute', '--move-alias', '--npm-sha1', NPM_SHA1, '--npm-tarball', NPM_TARBALL,
  ])
  assert.notEqual(result.status, 0)
  assert.match(`${result.stdout}\n${result.stderr}`, /remote tag|immutable|already exists/i)
  assert.equal(remoteTagCommit(fixture, 'v0.2.22'), fixture.baseHead)
  assert.equal(readState(fixture).calls.length, 0)
})

test('--execute creates the version tag/release, moves the alias tag/release, and updates docs', (t) => {
  const fixture = makeFixture(t)
  const oldAliasTagObject = git(fixture.repo, 'rev-parse', 'refs/tags/codex-v0.179.0')
  const result = runRelease(fixture, [
    '0.2.22', '--execute', '--move-alias', '--npm-sha1', NPM_SHA1, '--npm-tarball', NPM_TARBALL, '--date', '2027-01-02',
  ])
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)

  assert.equal(git(fixture.repo, 'cat-file', '-t', 'refs/tags/v0.2.22'), 'tag')
  assert.equal(git(fixture.repo, 'rev-parse', 'refs/tags/v0.2.22^{commit}'), fixture.releaseCommit)
  assert.equal(remoteTagCommit(fixture, 'v0.2.22'), fixture.releaseCommit)
  assert.equal(git(fixture.repo, 'rev-parse', 'refs/tags/codex-v0.179.0^{commit}'), fixture.releaseCommit)
  assert.equal(remoteTagCommit(fixture, 'codex-v0.179.0'), fixture.releaseCommit)
  assert.equal(remoteTagCommit(fixture, 'v0.2.21'), fixture.baseHead)

  const log = gitLogLines(fixture)
  assert.ok(log.some((line) => line === 'push origin refs/tags/v0.2.22'), log.join('\n'))
  assert.ok(log.some((line) => line === `push --force-with-lease=refs/tags/codex-v0.179.0:${oldAliasTagObject} origin refs/tags/codex-v0.179.0`), log.join('\n'))
  assert.equal(log.some((line) => /^push\b/.test(line) && /--force(?![-\w])/.test(line)), false, log.join('\n'))
  assert.ok(!log.some((line) => /^push\b/.test(line) && line.includes('v0.2.22') && line.includes('--force')))

  const state = readState(fixture)
  const versionRelease = state.releases['v0.2.22']
  assert.ok(versionRelease)
  assert.equal(versionRelease.name, 'v0.2.22 — Codex Replica (Codex CLI v0.179.0)')
  assert.equal(versionRelease.isDraft, false)
  assert.match(versionRelease.body, /^# Codex Replica v0\.2\.22$/m)
  assert.match(versionRelease.body, /- Test change one/)
  assert.match(versionRelease.body, /- Test change two/)
  assert.match(versionRelease.body, /- \*\*DSH 兼容\*\*：`\^0\.3\.0-rc\.3 \|\| \^0\.4\.0-rc\.1`/)
  assert.match(versionRelease.body, /- \*\*提交\*\*：`[0-9a-f]{40}`/)
  assert.match(versionRelease.body, new RegExp(NPM_TARBALL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.match(versionRelease.body, new RegExp(NPM_SHA1))
  assert.match(versionRelease.body, /dsh plugin --profile web add @240xu\/dsh-codex-replica@0\.2\.22 --registry=https:\/\/registry\.npmjs\.org/)

  const aliasRelease = state.releases['codex-v0.179.0']
  assert.equal(aliasRelease.name, 'Codex CLI v0.179.0 — 兼容基线（最新插件 v0.2.22）')
  assert.match(aliasRelease.body, /指向插件版本 \*\*v0\.2\.22\*\*/)
  assert.match(aliasRelease.body, new RegExp(fixture.releaseCommit))
  assert.match(aliasRelease.body, /`v0\.2\.21`, `v0\.2\.22`/)
  assert.match(aliasRelease.body, /推荐插件版本\*\*：v0\.2\.22/)
  assert.equal(state.latest, 'v0.2.22')

  const createVersionCall = state.calls.find((call) => call.cmd === 'create' && call.tag === 'v0.2.22')
  assert.ok(createVersionCall)
  assert.equal(createVersionCall.latest, true)
  assert.ok(createVersionCall.args.includes('--verify-tag'))
  assert.ok(createVersionCall.args.includes('--latest'))
  const aliasCall = state.calls.find((call) => call.tag === 'codex-v0.179.0')
  assert.ok(aliasCall)
  assert.equal(aliasCall.latest, false)
  assert.equal(aliasCall.args.includes('--latest'), false)

  const docs = readFileSync(join(fixture.repo, 'docs', 'RELEASES.md'), 'utf8')
  const expectedRow = `| \`0.2.22\` | \`v0.2.22\` | \`${fixture.releaseCommit.slice(0, 8)}\` | 2027-01-02 | \`${NPM_SHA1}\` | \`^0.3.0-rc.3 \\|\\| ^0.4.0-rc.1\` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.22) |`
  assert.ok(docs.includes(expectedRow), docs)
  const generatedRow = docs.split('\n').find((line) => line.startsWith('| `0.2.22`'))
  const separators = [...generatedRow.matchAll(/(?<!\\)\|/g)].length
  assert.equal(separators, 9, `expected 8 GFM columns: ${generatedRow}`)
  assert.match(generatedRow, /`\^0\.3\.0-rc\.3 \\\|\\\| \^0\.4\.0-rc\.1`/)
  assert.match(docs, /别名 tag：`codex-v0\.179\.0` → 最新插件发布 \*\*v0\.2\.22\*\*（`[0-9a-f]{40}`）/)
  assert.match(docs, /推荐安装：`dsh plugin --profile web add @240xu\/dsh-codex-replica@0\.2\.22 --registry=https:\/\/registry\.npmjs\.org`/)
  assert.match(docs, /兼容的插件发布：`v0\.2\.21`、`v0\.2\.22`（见下表）/)

  assert.equal(git(fixture.repo, 'status', '--porcelain'), '')
  assert.equal(git(fixture.repo, 'log', '-1', '--format=%s'), 'docs: update release mapping for v0.2.22')
  assert.notEqual(git(fixture.repo, 'rev-parse', 'HEAD'), fixture.releaseCommit)
})

test('docs commit failure restores docs/RELEASES.md, unstages it, and reports recovery steps', (t) => {
  const fixture = makeFixture(t)
  const docsPath = join(fixture.repo, 'docs', 'RELEASES.md')
  const docsBefore = readFileSync(docsPath, 'utf8')
  const result = runRelease(fixture, [
    '0.2.22', '--execute', '--move-alias', '--npm-sha1', NPM_SHA1, '--npm-tarball', NPM_TARBALL, '--date', '2027-01-02',
  ], { FAKE_GIT_FAIL_ON: 'commit' })
  assert.notEqual(result.status, 0)
  const output = `${result.stdout}\n${result.stderr}`
  assert.match(output, /git commit .* failed/i)
  assert.match(output, /simulated git commit failure/)
  assert.match(output, /docs\/RELEASES\.md was restored[^.]*unstaged/i)
  assert.match(output, /working tree is clean again/i)
  assert.match(output, /re-run the release with --execute/i)
  assert.equal(readFileSync(docsPath, 'utf8'), docsBefore, 'docs/RELEASES.md must be restored to its pre-release content')
  assert.equal(git(fixture.repo, 'status', '--porcelain'), '', 'no staged or unstaged docs changes may remain')
  assert.equal(git(fixture.repo, 'diff', '--cached', '--name-only'), '')
  assert.equal(git(fixture.repo, 'log', '-1', '--format=%s'), `release: ${fixture.version}`)
})

test('a second --execute run is idempotent and does not need --move-alias again', (t) => {
  const fixture = makeFixture(t)
  const args = [
    '0.2.22', '--execute', '--move-alias', '--npm-sha1', NPM_SHA1, '--npm-tarball', NPM_TARBALL, '--date', '2027-01-02',
  ]
  const first = runRelease(fixture, args)
  assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`)
  const stateAfterFirst = readState(fixture)
  const headAfterFirst = git(fixture.repo, 'rev-parse', 'HEAD')
  const docsAfterFirst = readFileSync(join(fixture.repo, 'docs', 'RELEASES.md'), 'utf8')
  const logLengthAfterFirst = gitLogLines(fixture).length

  const second = runRelease(fixture, [
    '0.2.22', '--execute', '--npm-sha1', NPM_SHA1, '--npm-tarball', NPM_TARBALL, '--date', '2027-01-02',
  ])
  assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`)
  assert.match(second.stdout, /\[skip\]/)

  const stateAfterSecond = readState(fixture)
  assert.equal(stateAfterSecond.calls.length, stateAfterFirst.calls.length)
  assert.deepEqual(stateAfterSecond.releases, stateAfterFirst.releases)
  assert.equal(stateAfterSecond.latest, 'v0.2.22')
  assert.equal(git(fixture.repo, 'rev-parse', 'HEAD'), headAfterFirst)
  assert.equal(readFileSync(join(fixture.repo, 'docs', 'RELEASES.md'), 'utf8'), docsAfterFirst)
  assert.equal(git(fixture.repo, 'status', '--porcelain'), '')
  const newLog = gitLogLines(fixture).slice(logLengthAfterFirst)
  assert.equal(newLog.some((line) => /^(tag|push|commit|add)\b/.test(line)), false, newLog.join('\n'))
})

test('supports a new Codex baseline alias tag and release without moving the old alias', (t) => {
  const fixture = makeFixture(t, { newCodex: '0.4.1' })
  const oldAliasCommit = git(fixture.repo, 'rev-parse', 'refs/tags/codex-v0.179.0^{commit}')
  const result = runRelease(fixture, [
    '0.2.22', '--execute', '--npm-sha1', NPM_SHA1, '--npm-tarball', NPM_TARBALL, '--date', '2027-01-02',
  ])
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)

  assert.equal(git(fixture.repo, 'rev-parse', 'refs/tags/codex-v0.4.1^{commit}'), fixture.releaseCommit)
  assert.equal(remoteTagCommit(fixture, 'codex-v0.4.1'), fixture.releaseCommit)
  assert.equal(git(fixture.repo, 'rev-parse', 'refs/tags/codex-v0.179.0^{commit}'), oldAliasCommit)
  assert.equal(remoteTagCommit(fixture, 'codex-v0.179.0'), oldAliasCommit)

  const state = readState(fixture)
  const aliasRelease = state.releases['codex-v0.4.1']
  assert.ok(aliasRelease)
  assert.equal(aliasRelease.name, 'Codex CLI v0.4.1 — 兼容基线（最新插件 v0.2.22）')
  assert.match(aliasRelease.body, /Codex CLI v0\.4\.1/)
  assert.match(aliasRelease.body, /`rust-v0\.4\.1`/)
  assert.match(aliasRelease.body, /兼容的插件发布\*\*：`v0\.2\.22`/)
  assert.doesNotMatch(aliasRelease.body, /`v0\.2\.21`/)
  assert.equal(state.latest, 'v0.2.22')
  const aliasCreate = state.calls.find((call) => call.cmd === 'create' && call.tag === 'codex-v0.4.1')
  assert.ok(aliasCreate)
  assert.ok(aliasCreate.args.includes('--latest=false'))

  const docs = readFileSync(join(fixture.repo, 'docs', 'RELEASES.md'), 'utf8')
  assert.match(docs, /- \*\*Codex CLI v0\.4\.1\*\*（`rust-v0\.4\.1`）/)
  assert.match(docs, /别名 tag：`codex-v0\.4\.1` → 最新插件发布 \*\*v0\.2\.22\*\*/)
  assert.match(docs, /Codex CLI v0\.4\.1 \| \[Release\]\(https:\/\/github\.com\/240xu\/dsh-codex-replica\/releases\/tag\/v0\.2\.22\)/)
  assert.match(docs, /别名 tag：`codex-v0\.179\.0` → 最新插件发布 \*\*v0\.2\.21\*\*/)
})

test('--no-npm allows placeholders and a later run fills in the npm SHA1 in docs', (t) => {
  const fixture = makeFixture(t)
  const first = runRelease(fixture, [
    '0.2.22', '--execute', '--move-alias', '--no-npm', '--date', '2027-01-02',
  ])
  assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`)
  let docs = readFileSync(join(fixture.repo, 'docs', 'RELEASES.md'), 'utf8')
  assert.ok(docs.includes('| `0.2.22` | `v0.2.22` |'), docs)
  assert.ok(docs.includes(`| \`0.2.22\` | \`v0.2.22\` | \`${fixture.releaseCommit.slice(0, 8)}\` | 2027-01-02 | \`—\` |`), docs)
  const placeholderState = readState(fixture)
  assert.doesNotMatch(placeholderState.releases['v0.2.22'].body, /npm tarball SHA1/)
  assert.equal(git(fixture.repo, 'log', '-1', '--format=%s'), 'docs: update release mapping for v0.2.22')

  const second = runRelease(fixture, [
    '0.2.22', '--execute', '--npm-sha1', NPM_SHA1, '--npm-tarball', NPM_TARBALL, '--update-release', '--date', '2027-01-02',
  ])
  assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`)
  docs = readFileSync(join(fixture.repo, 'docs', 'RELEASES.md'), 'utf8')
  assert.ok(docs.includes(`| \`0.2.22\` | \`v0.2.22\` | \`${fixture.releaseCommit.slice(0, 8)}\` | 2027-01-02 | \`${NPM_SHA1}\` |`), docs)
  assert.equal(git(fixture.repo, 'status', '--porcelain'), '')
  assert.match(git(fixture.repo, 'log', '-1', '--format=%s'), /docs: update release mapping/)
  assert.equal(git(fixture.repo, 'rev-list', '--count', 'HEAD'), '5')
  const state = readState(fixture)
  assert.match(state.releases['v0.2.22'].body, new RegExp(NPM_SHA1))
  assert.match(state.releases['v0.2.22'].body, new RegExp(NPM_TARBALL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
})

test('execute fails before mutations when npm metadata is missing and --no-npm was not passed', async (t) => {
  const fixture = makeFixture(t)
  const server = createServer((request, response) => {
    response.statusCode = 404
    response.end('{}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.closeAllConnections()
    return new Promise((resolve) => server.close(resolve))
  })
  const port = server.address().port
  const result = await runReleaseAsync(fixture, [
    '0.2.22', '--execute', '--move-alias', '--date', '2027-01-02',
  ], { RELEASE_NPM_REGISTRY: `http://127.0.0.1:${port}` })
  assert.notEqual(result.status, 0)
  assert.match(`${result.stdout}\n${result.stderr}`, /npm|registry/i)
  assert.equal(git(fixture.repo, 'tag', '-l', 'v0.2.22'), '')
  assert.equal(remoteTagCommit(fixture, 'v0.2.22'), null)
  assert.equal(readState(fixture).calls.length, 0)
  assert.equal(git(fixture.repo, 'rev-parse', 'refs/tags/codex-v0.179.0^{commit}'), fixture.baseHead)
})

test('release-notes.mjs includes the README update section, npm tarball, and SHA1', (t) => {
  const fixture = makeFixture(t)
  git(fixture.repo, 'tag', '-a', 'v0.2.22', '-m', 'test tag', fixture.releaseCommit)
  const outFile = join(fixture.dir, 'notes.md')
  const result = spawnSync(process.execPath, [
    notesScript, '0.2.22', '--out', outFile, '--npm-sha1', NPM_SHA1, '--npm-tarball', NPM_TARBALL,
  ], { cwd: fixture.repo, env: fixture.env, encoding: 'utf8', timeout: 30000 })
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  const notes = readFileSync(outFile, 'utf8')
  assert.match(notes, /^# Codex Replica v0\.2\.22$/m)
  assert.match(notes, /- Test change one/)
  assert.match(notes, /- Test change two/)
  assert.match(notes, /- \*\*DSH 兼容\*\*：`\^0\.3\.0-rc\.3 \|\| \^0\.4\.0-rc\.1` · \*\*Node\*\*：`>=22`/)
  assert.match(notes, new RegExp(NPM_SHA1))
  assert.match(notes, new RegExp(NPM_TARBALL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.match(notes, /dsh plugin --profile web add @240xu\/dsh-codex-replica@0\.2\.22 --registry=https:\/\/registry\.npmjs\.org/)
})

test('release-notes reads docs/NOTES.md `### v<version>` when README has no changelog (CLI --ref and exports)', (t) => {
  const fixture = makeFixture(t, {
    releaseReadme: slimReadme('0.2.22'),
    releaseNotes: notesDoc('0.2.22'),
  })
  const cli = runNotes(fixture, ['0.2.22', '--ref', fixture.releaseCommit, '--no-npm'])
  assert.equal(cli.status, 0, `${cli.stdout}\n${cli.stderr}`)
  assert.match(cli.stdout, /^# Codex Replica v0\.2\.22$/m)
  assert.match(cli.stdout, /- Notes change one/)
  assert.match(cli.stdout, /- Notes change two/)
  assert.doesNotMatch(cli.stdout, /Older notes change/)
  assert.doesNotMatch(cli.stdout, /Unrelated section/)
  assert.doesNotMatch(cli.stdout, /- release: 0\.2\.22/)

  const extracted = notesModule.extractReleaseSection(fixture.repo, fixture.releaseCommit, '0.2.22')
  assert.equal(extracted.source, 'docs/NOTES.md')
  assert.equal(extracted.section, '- Notes change one\n- Notes change two')
  assert.equal(notesModule.extractNotesChangelog(fixture.repo, fixture.releaseCommit, '0.2.22'), extracted.section)
  assert.equal(notesModule.extractReadmeChangelog(fixture.repo, fixture.releaseCommit, '0.2.22'), '')
  assert.equal(notesModule.extractReadmeSection(fixture.repo, fixture.releaseCommit, '0.2.22'), extracted.section)

  const generated = notesModule.generateReleaseNotes({
    version: '0.2.22',
    tag: 'v0.2.22',
    ref: fixture.releaseCommit,
    root: fixture.repo,
  })
  assert.equal(generated.sectionSource, 'docs/NOTES.md')
  assert.match(generated.notes, /- Notes change one/)
  assert.doesNotMatch(generated.notes, /- release: 0\.2\.22/)
})

test('legacy README `## 本版更新 · v<version>` still works and takes precedence over docs/NOTES.md', (t) => {
  const fixture = makeFixture(t, { releaseNotes: notesDoc('0.2.22') })
  const cli = runNotes(fixture, ['0.2.22', '--ref', fixture.releaseCommit, '--npm-sha1', NPM_SHA1, '--npm-tarball', NPM_TARBALL])
  assert.equal(cli.status, 0, `${cli.stdout}\n${cli.stderr}`)
  assert.match(cli.stdout, /- Test change one/)
  assert.match(cli.stdout, /- Test change two/)
  assert.doesNotMatch(cli.stdout, /- Notes change one/)
  assert.doesNotMatch(cli.stdout, /- release: 0\.2\.22/)

  const extracted = notesModule.extractReleaseSection(fixture.repo, fixture.releaseCommit, '0.2.22')
  assert.equal(extracted.source, 'readme')
  assert.equal(extracted.section, '- Test change one\n- Test change two')
  assert.equal(notesModule.extractNotesChangelog(fixture.repo, fixture.releaseCommit, '0.2.22'), '- Notes change one\n- Notes change two')

  // Legacy tags keep working without --ref (tag is resolved from the version argument).
  git(fixture.repo, 'tag', '-a', 'v0.2.22', '-m', 'legacy test tag', fixture.releaseCommit)
  const tagCli = runNotes(fixture, ['0.2.22', '--no-npm'])
  assert.equal(tagCli.status, 0, `${tagCli.stdout}\n${tagCli.stderr}`)
  assert.match(tagCli.stdout, /- Test change one/)
  assert.doesNotMatch(tagCli.stdout, /- Notes change one/)
})

test('release-notes falls back to git log when neither README nor docs/NOTES.md has the version section', (t) => {
  const fixture = makeFixture(t, {
    releaseReadme: slimReadme('0.2.22'),
    releaseNotes: '# Notes\n\n## 版本更新记录\n\n### v0.2.21\n\n- Old only\n',
  })
  const extracted = notesModule.extractReleaseSection(fixture.repo, fixture.releaseCommit, '0.2.22')
  assert.equal(extracted.source, 'git-log')
  assert.match(extracted.section, /- release: 0\.2\.22/)
  const cli = runNotes(fixture, ['0.2.22', '--ref', fixture.releaseCommit, '--no-npm'])
  assert.equal(cli.status, 0, `${cli.stdout}\n${cli.stderr}`)
  assert.match(cli.stdout, /- release: 0\.2\.22/)
  assert.doesNotMatch(cli.stdout, /Old only/)
})

test('release-notes anchors docs/NOTES.md extraction to `## 版本更新记录` and ignores fenced headings', (t) => {
  const fencedNotes = [
    '# Implementation notes and roadmap',
    '',
    '### v0.2.22',
    '',
    '- Decoy outside the version history section',
    '',
    '## 版本更新记录',
    '',
    '```md',
    '### v0.2.22',
    '- Fenced decoy before the real section',
    '```',
    '',
    '### v0.2.22',
    '',
    '- Notes intro',
    '',
    '```md',
    '### v0.2.21',
    '## Not a section boundary',
    '- Fenced content',
    '```',
    '',
    '- Notes after fence',
    '',
    '### v0.2.21',
    '',
    '- Older notes change',
    '',
    '## Unrelated section',
    '',
    '### v0.2.22',
    '',
    '- Decoy after section',
    '',
  ].join('\n')
  const fixture = makeFixture(t, {
    releaseReadme: slimReadme('0.2.22'),
    releaseNotes: fencedNotes,
  })
  const extracted = notesModule.extractReleaseSection(fixture.repo, fixture.releaseCommit, '0.2.22')
  assert.equal(extracted.source, 'docs/NOTES.md')
  assert.match(extracted.section, /- Notes intro/)
  assert.match(extracted.section, /```md\n### v0\.2\.21\n## Not a section boundary\n- Fenced content\n```/)
  assert.match(extracted.section, /- Notes after fence/)
  assert.doesNotMatch(extracted.section, /Fenced decoy/)
  assert.doesNotMatch(extracted.section, /Older notes change/)
  assert.doesNotMatch(extracted.section, /Decoy outside/)
  assert.doesNotMatch(extracted.section, /Decoy after/)
  const cli = runNotes(fixture, ['0.2.22', '--ref', fixture.releaseCommit, '--no-npm'])
  assert.equal(cli.status, 0, `${cli.stdout}\n${cli.stderr}`)
  assert.match(cli.stdout, /- Notes after fence/)
  assert.doesNotMatch(cli.stdout, /Fenced decoy/)

  // A heading outside `## 版本更新记录` must not be used.
  const outside = makeFixture(t, {
    releaseReadme: slimReadme('0.2.22'),
    releaseNotes: '# Notes\n\n### v0.2.22\n\n- Only outside the section\n',
  })
  const outsideExtracted = notesModule.extractReleaseSection(outside.repo, outside.releaseCommit, '0.2.22')
  assert.equal(outsideExtracted.source, 'git-log')
  assert.doesNotMatch(outsideExtracted.section, /Only outside the section/)
})

test('legacy README extraction ignores headings inside fenced code blocks', (t) => {
  const fencedReadme = [
    '# Codex Replica 0.2.22',
    '',
    '## 本版更新 · v0.2.22',
    '',
    '- Legacy intro',
    '',
    '```md',
    '## Not the next section',
    '### Also not a heading boundary',
    '- Fenced legacy content',
    '```',
    '',
    '- Legacy after fence',
    '',
    '## Next section',
    '',
    'ignored tail',
    '',
  ].join('\n')
  const fixture = makeFixture(t, {
    releaseReadme: fencedReadme,
    releaseNotes: notesDoc('0.2.22'),
  })
  const extracted = notesModule.extractReleaseSection(fixture.repo, fixture.releaseCommit, '0.2.22')
  assert.equal(extracted.source, 'readme')
  assert.match(extracted.section, /- Legacy intro/)
  assert.match(extracted.section, /```md\n## Not the next section\n### Also not a heading boundary\n- Fenced legacy content\n```/)
  assert.match(extracted.section, /- Legacy after fence/)
  assert.doesNotMatch(extracted.section, /ignored tail/)
  const cli = runNotes(fixture, ['0.2.22', '--ref', fixture.releaseCommit, '--no-npm'])
  assert.equal(cli.status, 0, `${cli.stdout}\n${cli.stderr}`)
  assert.match(cli.stdout, /- Legacy after fence/)
  assert.doesNotMatch(cli.stdout, /ignored tail/)
})

test('release-notes CLI removes the dead --npm-lookup flag and does not query npm by default', (t) => {
  const help = runNotes(repoRoot, ['--help'])
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /--ref <git-ref>/)
  assert.match(help.stdout, /--npm-sha1/)
  assert.match(help.stdout, /--npm-tarball/)
  assert.match(help.stdout, /--no-npm/)
  assert.match(help.stdout, /docs\/NOTES\.md/)
  assert.match(help.stdout, /(does not contact|never contacts) the npm registry/i)
  assert.doesNotMatch(help.stdout, /--npm-lookup/)

  const dead = runNotes(repoRoot, ['0.2.22', '--npm-lookup'])
  assert.equal(dead.status, 2)
  assert.match(dead.stderr, /unknown option --npm-lookup/)

  const fixture = makeFixture(t)
  const offline = runNotes(fixture, ['0.2.22', '--ref', fixture.releaseCommit], {
    RELEASE_NPM_REGISTRY: 'http://127.0.0.1:1',
  })
  assert.equal(offline.status, 0, `${offline.stdout}\n${offline.stderr}`)
  assert.doesNotMatch(offline.stdout, /npm tarball SHA1/)
  assert.doesNotMatch(offline.stdout, /\[tarball\]/)
  assert.doesNotMatch(offline.stderr, /npm metadata|npm registry/i)

  const explicit = runNotes(fixture, ['0.2.22', '--ref', fixture.releaseCommit, '--npm-sha1', NPM_SHA1], {
    RELEASE_NPM_REGISTRY: 'http://127.0.0.1:1',
  })
  assert.equal(explicit.status, 0, `${explicit.stdout}\n${explicit.stderr}`)
  assert.match(explicit.stdout, new RegExp(NPM_SHA1))
  assert.ok(explicit.stdout.includes(NPM_TARBALL), explicit.stdout)

  const conflict = runNotes(fixture, ['0.2.22', '--ref', fixture.releaseCommit, '--no-npm', '--npm-sha1', NPM_SHA1])
  assert.equal(conflict.status, 2)
  assert.match(conflict.stderr, /--no-npm cannot be combined/)
})

test('release-github writes the docs/NOTES.md version description into the GitHub Release body', (t) => {
  const fixture = makeFixture(t, {
    releaseReadme: slimReadme('0.2.22'),
    releaseNotes: notesDoc('0.2.22'),
  })
  const result = runRelease(fixture, [
    '0.2.22', '--execute', '--move-alias', '--npm-sha1', NPM_SHA1, '--npm-tarball', NPM_TARBALL, '--date', '2027-01-02',
  ])
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  const body = readState(fixture).releases['v0.2.22'].body
  assert.match(body, /- Notes change one/)
  assert.match(body, /- Notes change two/)
  assert.doesNotMatch(body, /Older notes change/)
  assert.doesNotMatch(body, /- release: 0\.2\.22/)
})

test('dry-run reports an actionable error when gh is unavailable', (t) => {
  const fixture = makeFixture(t)
  const noGhBin = join(fixture.dir, 'bin-no-gh')
  mkdirSync(noGhBin)
  writeFileSync(join(noGhBin, 'git'), readFileSync(join(fixture.bin, 'git')))
  chmodSync(join(noGhBin, 'git'), 0o755)
  const result = runRelease(fixture, ['0.2.22', '--move-alias', '--npm-sha1', NPM_SHA1], { PATH: noGhBin })
  assert.notEqual(result.status, 0)
  assert.match(`${result.stdout}\n${result.stderr}`, /gh CLI not found on PATH|gh.*not found/i)
  assert.match(`${result.stdout}\n${result.stderr}`, /dry-run|GitHub Releases/i)
  assert.equal(git(fixture.repo, 'tag', '-l', 'v0.2.22'), '')
  assert.equal(readState(fixture).calls.length, 0)
})

test('--push-main pushes the docs commit to origin main', (t) => {
  const fixture = makeFixture(t)
  const result = runRelease(fixture, [
    '0.2.22', '--execute', '--move-alias', '--push-main', '--npm-sha1', NPM_SHA1, '--npm-tarball', NPM_TARBALL, '--date', '2027-01-02',
  ])
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  const localHead = git(fixture.repo, 'rev-parse', 'HEAD')
  const remoteMain = spawnSync(realGit, ['--git-dir', fixture.remote, 'rev-parse', 'refs/heads/main'], { encoding: 'utf8' })
  assert.equal(remoteMain.status, 0, remoteMain.stderr)
  assert.equal(remoteMain.stdout.trim(), localHead)
  assert.equal(git(fixture.repo, 'log', '-1', '--format=%s'), 'docs: update release mapping for v0.2.22')
})

test('--push-main is rejected before mutations when docs would be left uncommitted', (t) => {
  const fixture = makeFixture(t)
  const docsBefore = readFileSync(join(fixture.repo, 'docs', 'RELEASES.md'), 'utf8')
  const result = runRelease(fixture, [
    '0.2.22', '--execute', '--move-alias', '--no-commit-docs', '--push-main', '--npm-sha1', NPM_SHA1,
  ])
  assert.notEqual(result.status, 0)
  assert.match(`${result.stdout}\n${result.stderr}`, /push-main|commit/i)
  assert.equal(git(fixture.repo, 'tag', '-l', 'v0.2.22'), '')
  assert.equal(remoteTagCommit(fixture, 'v0.2.22'), null)
  assert.equal(readState(fixture).calls.length, 0)
  assert.equal(readFileSync(join(fixture.repo, 'docs', 'RELEASES.md'), 'utf8'), docsBefore)
})

test('--no-docs leaves docs/RELEASES.md untouched and skips the docs commit', (t) => {
  const fixture = makeFixture(t)
  const docsBefore = readFileSync(join(fixture.repo, 'docs', 'RELEASES.md'), 'utf8')
  const result = runRelease(fixture, [
    '0.2.22', '--execute', '--move-alias', '--no-docs', '--npm-sha1', NPM_SHA1, '--npm-tarball', NPM_TARBALL,
  ])
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  assert.equal(readFileSync(join(fixture.repo, 'docs', 'RELEASES.md'), 'utf8'), docsBefore)
  assert.equal(git(fixture.repo, 'rev-parse', 'HEAD'), fixture.releaseCommit)
  assert.equal(git(fixture.repo, 'status', '--porcelain'), '')
  assert.equal(readState(fixture).latest, 'v0.2.22')
})

test('--no-npm rerun preserves recorded npm SHA1 in docs and release notes', (t) => {
  const fixture = makeFixture(t)
  const first = runRelease(fixture, [
    '0.2.22', '--execute', '--move-alias', '--npm-sha1', NPM_SHA1, '--npm-tarball', NPM_TARBALL, '--date', '2027-01-02',
  ])
  assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`)
  const second = runRelease(fixture, [
    '0.2.22', '--execute', '--no-npm', '--update-release', '--date', '2027-01-02',
  ])
  assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`)
  const docs = readFileSync(join(fixture.repo, 'docs', 'RELEASES.md'), 'utf8')
  const row = docs.split('\n').find((line) => line.startsWith('| `0.2.22`'))
  assert.ok(row && row.includes('`' + NPM_SHA1 + '`'), row)
  assert.doesNotMatch(docs, /`0\.2\.22`[^\n]*`—`/)
  const body = readState(fixture).releases['v0.2.22'].body
  assert.match(body, new RegExp(NPM_SHA1))
  assert.match(body, /npm tarball SHA1/)
})

test('--move-alias refuses to move the Codex baseline alias backwards to an older release', (t) => {
  const fixture = makeFixture(t)
  const first = runRelease(fixture, [
    '0.2.22', '--execute', '--move-alias', '--npm-sha1', NPM_SHA1, '--npm-tarball', NPM_TARBALL, '--date', '2027-01-02',
  ])
  assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`)
  assert.equal(remoteTagCommit(fixture, 'codex-v0.179.0'), fixture.releaseCommit)
  git(fixture.repo, 'checkout', '-q', fixture.baseHead)
  const older = runRelease(fixture, [
    '0.2.21', '--execute', '--move-alias', '--npm-sha1', NPM_SHA1,
  ])
  assert.notEqual(older.status, 0)
  assert.match(`${older.stdout}\n${older.stderr}`, /backwards|older|descendant|newer/i)
  assert.equal(remoteTagCommit(fixture, 'codex-v0.179.0'), fixture.releaseCommit)
})

test('--move-alias checks both local and remote alias targets when they diverge (local old, remote new)', (t) => {
  const fixture = makeFixture(t)
  const aliasTag = `codex-v${fixture.oldCodex}`
  // Build a newer 0.2.23 release commit on a side branch and move origin's
  // alias there, while the local alias still points at the old 0.2.21 baseline.
  git(fixture.repo, 'checkout', '-q', '-b', 'future')
  writeFileSync(join(fixture.repo, 'package.json'), packageJson('0.2.23', fixture.oldCodex))
  git(fixture.repo, 'add', 'package.json')
  git(fixture.repo, 'commit', '-q', '-m', 'release: 0.2.23')
  const futureCommit = git(fixture.repo, 'rev-parse', 'HEAD')
  git(fixture.repo, 'tag', '-f', '-a', aliasTag, '-m', 'newer remote alias', futureCommit)
  git(fixture.repo, 'push', '-q', '-f', 'origin', `refs/tags/${aliasTag}`)
  git(fixture.repo, 'checkout', '-q', 'main')
  git(fixture.repo, 'tag', '-f', '-a', aliasTag, '-m', 'old local alias', fixture.baseHead)
  assert.equal(git(fixture.repo, 'rev-parse', `refs/tags/${aliasTag}^{commit}`), fixture.baseHead)
  assert.equal(remoteTagCommit(fixture, aliasTag), futureCommit)

  const result = runRelease(fixture, [
    fixture.version, '--execute', '--move-alias', '--npm-sha1', NPM_SHA1, '--npm-tarball', NPM_TARBALL, '--date', '2027-01-02',
  ])
  assert.notEqual(result.status, 0, `expected split-state refusal, got:\n${result.stdout}\n${result.stderr}`)
  assert.match(`${result.stdout}\n${result.stderr}`, /backwards|older|descendant|newer/i)
  // No release mutation, remote alias not moved backwards, and no force push.
  assert.equal(remoteTagCommit(fixture, aliasTag), futureCommit)
  assert.equal(git(fixture.repo, 'rev-parse', `refs/tags/${aliasTag}^{commit}`), fixture.baseHead)
  assert.equal(git(fixture.repo, 'tag', '-l', `v${fixture.version}`), '')
  assert.equal(remoteTagCommit(fixture, `v${fixture.version}`), null)
  assert.equal(readState(fixture).calls.length, 0)
  assert.equal(gitLogLines(fixture).some((line) => line.includes('force-with-lease')), false)
})

test('--move-alias allows a forward move when the local alias is newer than the remote alias', (t) => {
  const fixture = makeFixture(t)
  const aliasTag = `codex-v${fixture.oldCodex}`
  // Local alias points at the newer 0.2.22 release; origin still points at the
  // older 0.2.21 baseline. Moving both forward to 0.2.23 must still work.
  git(fixture.repo, 'tag', '-f', '-a', aliasTag, '-m', 'local new alias', fixture.releaseCommit)
  assert.equal(git(fixture.repo, 'rev-parse', `refs/tags/${aliasTag}^{commit}`), fixture.releaseCommit)
  assert.equal(remoteTagCommit(fixture, aliasTag), fixture.baseHead)

  writeFileSync(join(fixture.repo, 'package.json'), packageJson('0.2.23', fixture.oldCodex))
  writeFileSync(join(fixture.repo, 'README.md'), readme('0.2.23'))
  git(fixture.repo, 'add', 'package.json', 'README.md')
  git(fixture.repo, 'commit', '-q', '-m', 'release: 0.2.23')
  const targetCommit = git(fixture.repo, 'rev-parse', 'HEAD')
  git(fixture.repo, 'push', '-q', 'origin', 'main')

  const result = runRelease(fixture, [
    '0.2.23', '--execute', '--move-alias', '--no-docs', '--npm-sha1', NPM_SHA1, '--npm-tarball', NPM_TARBALL, '--date', '2027-01-02',
  ])
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  assert.equal(remoteTagCommit(fixture, aliasTag), targetCommit)
  assert.equal(remoteTagCommit(fixture, 'v0.2.23'), targetCommit)
  assert.equal(git(fixture.repo, 'rev-parse', `refs/tags/${aliasTag}^{commit}`), targetCommit)
  assert.equal(readState(fixture).releases[aliasTag].name, `Codex CLI v${fixture.oldCodex} — 兼容基线（最新插件 v0.2.23）`)
})
