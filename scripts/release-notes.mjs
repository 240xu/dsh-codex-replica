#!/usr/bin/env node
// Generate GitHub Release notes for a Codex Replica version/tag from git data.
// Usage: node scripts/release-notes.mjs <version|tag> [--out <file>]
//          [--ref <git-ref>] [--npm-sha1 <sha1>] [--npm-tarball <url>] [--no-npm]
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const NPM_PACKAGE = '@240xu/dsh-codex-replica'
export const DEFAULT_REPO_SLUG = '240xu/dsh-codex-replica'
export const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org'

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function parseCodexVersion(pkg, fallback = '0.179.0') {
  const match = /Codex (?:CLI )?v?([0-9]+\.[0-9]+\.[0-9]+)/.exec(pkg?.description ?? '')
  return match?.[1] ?? fallback
}

export function repoSlugFromPackage(pkg, fallback = DEFAULT_REPO_SLUG) {
  const match = /github\.com[/:]([^/]+)\/([^/#.]+)/.exec(pkg?.repository?.url ?? '')
  return match ? `${match[1]}/${match[2]}` : fallback
}

export function defaultNpmTarball(version, registry = DEFAULT_NPM_REGISTRY) {
  const packageName = NPM_PACKAGE.split('/')[1]
  return `${registry.replace(/\/$/, '')}/${NPM_PACKAGE}/-/${packageName}-${version}.tgz`
}

export async function fetchNpmMetadata(version, { registry = process.env.RELEASE_NPM_REGISTRY || DEFAULT_NPM_REGISTRY, timeoutMs = 10000 } = {}) {
  const base = registry.replace(/\/$/, '')
  const url = `${base}/${NPM_PACKAGE}/${encodeURIComponent(version)}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  try {
    const response = await fetch(url, { signal: controller.signal })
    if (response.status === 404) return null
    if (!response.ok) throw new Error(`npm registry returned HTTP ${response.status} for ${NPM_PACKAGE}@${version}`)
    const data = await response.json()
    const shasum = data?.dist?.shasum
    if (!shasum) throw new Error(`npm registry response for ${NPM_PACKAGE}@${version} has no dist.shasum`)
    return {
      shasum,
      tarball: data.dist.tarball || defaultNpmTarball(version, base),
      registry: base,
    }
  } catch (error) {
    if (controller.signal.aborted) throw new Error(`npm registry request timed out after ${timeoutMs}ms for ${NPM_PACKAGE}@${version}`)
    throw error
  } finally {
    clearTimeout(timer)
  }
}

function gitText(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

export function extractReadmeSection(root, ref, version) {
  let section = ''
  try {
    const readme = gitText(root, ['show', `${ref}:README.md`])
    const heading = new RegExp(`^## 本版更新 · v${escapeRegex(version)}\\s*$`, 'm').exec(readme)
    if (heading) {
      const rest = readme.slice(heading.index + heading[0].length)
      const next = /^## /m.exec(rest.trimStart())
      section = (next ? rest.trimStart().slice(0, next.index) : rest).trim()
    }
  } catch { /* README missing at ref */ }
  if (!section) {
    try {
      const log = gitText(root, ['log', '--reverse', '--format=- %s', '--no-merges', ref]).split('\n').slice(-15)
      section = log.join('\n')
    } catch {
      section = `- Release v${version}`
    }
  }
  return section
}

export function renderReleaseNotes({ version, tag = `v${version}`, commit, date, pkg, section, npm }) {
  const engines = pkg?.engines ?? {}
  const codex = parseCodexVersion(pkg)
  const npmLine = `- **npm**：\`${NPM_PACKAGE}@${version}\` · [npm 页面](https://www.npmjs.com/package/${NPM_PACKAGE}/v/${version})${npm?.tarball ? ` · [tarball](${npm.tarball})` : ''}`
  const lines = [
    `# Codex Replica ${tag}`,
    '',
    `- **Codex 基线**：Codex CLI v${codex}`,
    `- **DSH 兼容**：\`${engines.dsh ?? ''}\` · **Node**：\`${engines.node ?? ''}\``,
    `- **提交**：\`${commit}\` · **发布**：${date}`,
    npmLine,
  ]
  if (npm?.shasum) lines.push(`- **npm tarball SHA1**：\`${npm.shasum}\``)
  lines.push(
    '',
    '## 版本说明',
    '',
    section,
    '',
    '## 获取代码与安装',
    '',
    '- GitHub Release 页面附带的 **Source code (zip)** / **Source code (tar.gz)** 即该 tag 的完整源码快照。',
    ...(npm?.tarball ? [`- 发布包：${npm.tarball}`] : []),
    `- 安装：\`dsh plugin --profile web add ${NPM_PACKAGE}@${version} --registry=https://registry.npmjs.org\``,
    '',
  )
  return lines.join('\n')
}

export function generateReleaseNotes({ version, tag = `v${version}`, ref, root = process.cwd(), npm } = {}) {
  if (!version) throw new Error('version is required')
  const resolvedRef = ref ?? tag
  let commit
  let date
  let pkg
  try {
    commit = gitText(root, ['rev-list', '-n', '1', `${resolvedRef}^{commit}`])
    date = gitText(root, ['show', '-s', '--format=%aI', `${resolvedRef}^{commit}`])
    pkg = JSON.parse(gitText(root, ['show', `${resolvedRef}:package.json`]))
  } catch (error) {
    throw new Error(`cannot read ${resolvedRef} from git: ${error.message}`)
  }
  const section = extractReadmeSection(root, resolvedRef, version)
  const repositorySlug = repoSlugFromPackage(pkg, DEFAULT_REPO_SLUG)
  const notes = renderReleaseNotes({ version, tag, commit, date, pkg, section, npm })
  return {
    notes,
    commit,
    date,
    codex: parseCodexVersion(pkg),
    pkg,
    repositorySlug,
  }
}

function parseCliArgs(argv) {
  const options = {
    input: undefined,
    out: undefined,
    ref: undefined,
    npmSha1: undefined,
    npmTarball: undefined,
    noNpm: false,
    npmLookup: false,
    help: false,
  }
  const requireValue = (name, index) => {
    const value = argv[index + 1]
    if (!value || value.startsWith('--')) throw new Error(`option ${name} requires a value`)
    return value
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--out') {
      options.out = requireValue(arg, index)
      index += 1
    } else if (arg === '--ref') {
      options.ref = requireValue(arg, index)
      index += 1
    } else if (arg === '--npm-sha1') {
      options.npmSha1 = requireValue(arg, index)
      index += 1
    } else if (arg === '--npm-tarball') {
      options.npmTarball = requireValue(arg, index)
      index += 1
    } else if (arg === '--no-npm') {
      options.noNpm = true
    } else if (arg === '--npm-lookup') {
      options.npmLookup = true
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown option ${arg}`)
    } else if (options.input === undefined) {
      options.input = arg
    } else {
      throw new Error(`unexpected argument ${arg}`)
    }
  }
  return options
}

async function resolveCliNpm(options, version) {
  if (options.npmSha1) {
    return {
      shasum: options.npmSha1,
      tarball: options.npmTarball ?? defaultNpmTarball(version),
    }
  }
  if (options.noNpm) return null
  try {
    const metadata = await fetchNpmMetadata(version)
    if (!metadata) {
      process.stderr.write(`npm metadata not found for ${NPM_PACKAGE}@${version}; omitting tarball SHA1\n`)
      return null
    }
    return options.npmTarball ? { ...metadata, tarball: options.npmTarball } : metadata
  } catch (error) {
    process.stderr.write(`warning: npm metadata lookup failed for ${NPM_PACKAGE}@${version}: ${error.message}\n`)
    return null
  }
}

const USAGE = `usage: node scripts/release-notes.mjs <version|tag> [options]

Options:
  --out <file>          write notes to a file instead of stdout
  --ref <git-ref>       read package.json/README from this git ref (default: the tag)
  --npm-sha1 <sha1>     npm tarball SHA1 (skips the npm registry lookup)
  --npm-tarball <url>   npm tarball URL
  --no-npm              do not query the npm registry; omit tarball SHA1
  --npm-lookup          query the npm registry (default unless --npm-sha1/--no-npm)
  --help, -h            show this help
`

async function main(argv) {
  let options
  try {
    options = parseCliArgs(argv)
  } catch (error) {
    process.stderr.write(`release-notes: ${error.message}\n${USAGE}`)
    process.exitCode = 2
    return
  }
  if (options.help) {
    process.stdout.write(USAGE)
    return
  }
  if (!options.input) {
    process.stderr.write(USAGE)
    process.exitCode = 2
    return
  }
  const version = options.input.startsWith('v') ? options.input.slice(1) : options.input
  const tag = `v${version}`
  try {
    const npm = await resolveCliNpm(options, version)
    const { notes } = generateReleaseNotes({
      version,
      tag,
      ref: options.ref ?? tag,
      root: process.cwd(),
      npm,
    })
    if (options.out) {
      writeFileSync(options.out, notes)
      console.log(`wrote ${options.out} (${tag})`)
    } else {
      process.stdout.write(notes)
    }
  } catch (error) {
    process.stderr.write(`release-notes: ${error.message}\n`)
    process.exitCode = 1
  }
}

const isMain = Boolean(process.argv[1]) && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (isMain) await main(process.argv.slice(2))
