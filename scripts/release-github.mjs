#!/usr/bin/env node
// One-command GitHub release automation for Codex Replica.
// Dry-run is the default; pass --execute to create tags, push, create/update
// GitHub Releases, and update docs/RELEASES.md.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  NPM_PACKAGE,
  defaultNpmTarball,
  fetchNpmMetadata,
  generateReleaseNotes,
} from './release-notes.mjs'

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const CODEX_SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/
const DATE = /^\d{4}-\d{2}-\d{2}$/
const SHA1 = /^[0-9a-fA-F]{40}$/

const HELP = `Usage: node scripts/release-github.mjs [version] [options]

Release a Codex Replica version. Dry-run is the default; nothing is changed
unless --execute is given. The script validates a clean git tree and matching
package.json version, generates release notes, creates and pushes vX.Y.Z,
creates or updates the GitHub Release for vX.Y.Z (marked Latest), updates the
codex-v<CodexVersion> alias tag and its GitHub Release body, and updates the
mapping table in docs/RELEASES.md.

Dry-run (the default) is read-only but still runs full preflight validation:
it requires a clean working tree, an 'origin' remote reachable by git, an
authenticated 'gh' CLI (existing Releases are inspected), and npm registry
metadata unless --npm-sha1 or --no-npm is passed. Offline previews can avoid
the npm lookup with --npm-sha1/--no-npm, but git and gh access are still
needed. No tags, releases, pushes, or files are changed in dry-run mode.

Arguments:
  version                 X.Y.Z or vX.Y.Z (default: package.json version)

Options:
  --execute               apply the release (default: dry-run)
  --dry-run               validate and print the plan without changing anything
  --codex <version>       Codex CLI baseline version (default: from package.json description)
  --move-alias            allow moving an existing codex-v<version> tag/release to this release
  --npm-sha1 <sha1>       npm tarball SHA1 (skips the npm registry lookup)
  --npm-tarball <url>     npm tarball URL (default: registry dist.tarball)
  --no-npm                skip npm registry lookup (dry-run prints a placeholder;
                          --execute records a placeholder SHA1 in docs unless a
                          real SHA1 was already recorded)
  --no-docs               do not update docs/RELEASES.md
  --commit-docs           commit docs/RELEASES.md after updating it (default with --execute)
  --no-commit-docs        leave docs/RELEASES.md modified but uncommitted
  --update-release        rewrite an existing version GitHub Release title/notes
  --push-main             after a successful docs commit push HEAD to origin main
  --date <YYYY-MM-DD>     release date for a new docs mapping row (default: today UTC)
  --help, -h              show this help

Examples:
  node scripts/release-github.mjs X.Y.Z --move-alias
  node scripts/release-github.mjs X.Y.Z --move-alias --execute
  node scripts/release-github.mjs X.Y.Z --execute --npm-sha1 <40-hex> --no-commit-docs
`

class UsageError extends Error {}

function parseArgs(argv) {
  const options = {
    versionArg: undefined,
    execute: false,
    dryRun: false,
    codex: undefined,
    moveAlias: false,
    npmSha1: undefined,
    npmTarball: undefined,
    noNpm: false,
    updateDocs: true,
    commitDocs: undefined,
    updateRelease: false,
    pushMain: false,
    date: undefined,
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index]
    if (raw === '-h' || raw === '--help') {
      options.help = true
      continue
    }
    if (!raw.startsWith('--')) {
      if (raw.startsWith('-') && raw.length > 1) throw new UsageError(`unknown option ${raw}`)
      if (options.versionArg !== undefined) throw new UsageError(`unexpected argument ${raw}`)
      options.versionArg = raw
      continue
    }
    let name = raw
    let inline
    const eq = raw.indexOf('=')
    if (eq > 0) {
      name = raw.slice(0, eq)
      inline = raw.slice(eq + 1)
    }
    const takeValue = () => {
      if (inline !== undefined) return inline
      index += 1
      if (index >= argv.length || argv[index].startsWith('--')) throw new UsageError(`option ${name} requires a value`)
      return argv[index]
    }
    const rejectValue = () => {
      if (inline !== undefined) throw new UsageError(`option ${name} does not take a value`)
    }
    switch (name) {
      case '--execute': rejectValue(); options.execute = true; break
      case '--dry-run': rejectValue(); options.dryRun = true; break
      case '--codex': options.codex = takeValue(); break
      case '--move-alias': rejectValue(); options.moveAlias = true; break
      case '--npm-sha1': options.npmSha1 = takeValue(); break
      case '--npm-tarball': options.npmTarball = takeValue(); break
      case '--no-npm': rejectValue(); options.noNpm = true; break
      case '--no-docs': rejectValue(); options.updateDocs = false; break
      case '--commit-docs': rejectValue(); options.commitDocs = true; break
      case '--no-commit-docs': rejectValue(); options.commitDocs = false; break
      case '--update-release': rejectValue(); options.updateRelease = true; break
      case '--push-main': rejectValue(); options.pushMain = true; break
      case '--date': options.date = takeValue(); break
      default: throw new UsageError(`unknown option ${name}`)
    }
  }
  if (options.execute && options.dryRun) throw new UsageError('--execute and --dry-run cannot be used together')
  if (options.npmSha1 !== undefined && !SHA1.test(options.npmSha1)) throw new UsageError('--npm-sha1 must be a 40-character hex SHA1')
  if (options.npmTarball !== undefined && !/^https?:\/\//.test(options.npmTarball)) throw new UsageError('--npm-tarball must be an http(s) URL')
  if (options.date !== undefined && !DATE.test(options.date)) throw new UsageError('--date must use YYYY-MM-DD')
  if (options.codex !== undefined && !CODEX_SEMVER.test(options.codex)) throw new UsageError('--codex must be a version such as 0.179.0')
  if (options.commitDocs === undefined) options.commitDocs = true
  return options
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function normalizeBody(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').trimEnd()
}

function gitResult(cwd, args, timeout = 120000) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', timeout, env: process.env })
}

function gitOrThrow(cwd, args, timeout = 120000) {
  const result = gitResult(cwd, args, timeout)
  if (result.error) throw new Error(`git ${args.join(' ')} failed: ${result.error.message}`)
  if (result.status !== 0) {
    const detail = `${result.stderr || ''}${result.stdout || ''}`.trim()
    throw new Error(`git ${args.join(' ')} failed: ${detail || `exit ${result.status}`}`)
  }
  return result.stdout.trim()
}

function gitMaybe(cwd, args) {
  const result = gitResult(cwd, args, 30000)
  return result.status === 0 ? result.stdout.trim() : null
}

function commitExists(cwd, commit) {
  const result = gitResult(cwd, ['cat-file', '-e', `${commit}^{commit}`], 30000)
  return result.status === 0
}

function restoreDocsAfterFailure(repoRoot, docsPath, docsBefore, docsExisted) {
  const problems = []
  try {
    if (docsExisted) writeFileSync(docsPath, docsBefore)
    else rmSync(docsPath, { force: true })
  } catch (error) {
    problems.push(`restore docs/RELEASES.md: ${error.message}`)
  }
  try {
    const unstaged = gitResult(repoRoot, ['reset', '-q', '--', 'docs/RELEASES.md'], 30000)
    if (unstaged.error) problems.push(`unstage docs/RELEASES.md: ${unstaged.error.message}`)
    else if (unstaged.status !== 0) {
      problems.push(`unstage docs/RELEASES.md: ${(unstaged.stderr || unstaged.stdout || `exit ${unstaged.status}`).trim()}`)
    }
  } catch (error) {
    problems.push(`unstage docs/RELEASES.md: ${error.message}`)
  }
  if (problems.length === 0) {
    const dirty = gitResult(repoRoot, ['status', '--porcelain', '--', 'docs/RELEASES.md'], 30000)
    if (dirty.error) problems.push(`verify docs/RELEASES.md status: ${dirty.error.message}`)
    else if (dirty.status === 0 && dirty.stdout.trim() !== '') {
      problems.push(`docs/RELEASES.md still dirty after rollback: ${dirty.stdout.trim()}`)
    }
  }
  return problems
}

function docsFailureError(tag, error, problems) {
  const detail = error instanceof Error ? error.message : String(error)
  if (problems.length === 0) {
    return new Error(
      `${detail}\n` +
      'docs/RELEASES.md was restored to its pre-release content and unstaged; the working tree is clean again. ' +
      'Fix the git error (for example configure user.name/user.email) and re-run the release with --execute; ' +
      `already-created tags/releases for ${tag} are detected and skipped.`,
    )
  }
  return new Error(
    `${detail}\n` +
    `docs/RELEASES.md could not be fully rolled back (${problems.join('; ')}). ` +
    'Recover manually before retrying: git reset -q -- docs/RELEASES.md && git checkout -- docs/RELEASES.md ' +
    '(or restore the previous docs/RELEASES.md), then verify git status --porcelain is clean.',
  )
}

function isAncestor(cwd, ancestor, descendant) {
  const result = gitResult(cwd, ['merge-base', '--is-ancestor', ancestor, descendant], 30000)
  if (result.status === 0) return true
  if (result.status === 1) return false
  throw new Error(`git merge-base --is-ancestor failed: ${(result.stderr || result.stdout || '').trim()}`)
}

function findRepoRoot() {
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: process.cwd(), encoding: 'utf8', timeout: 10000 })
  if (result.error) throw new Error(`cannot run git: ${result.error.message}`)
  if (result.status !== 0) throw new Error('not inside a git repository')
  return resolve(result.stdout.trim())
}

function localTagCommit(repoRoot, tag) {
  return gitMaybe(repoRoot, ['rev-parse', '-q', '--verify', `refs/tags/${tag}^{commit}`]) || null
}

function readRemoteTags(repoRoot, versionTag, aliasTag) {
  const args = [
    'ls-remote', '--tags', 'origin',
    `refs/tags/${versionTag}`, `refs/tags/${versionTag}^{}`,
    `refs/tags/${aliasTag}`, `refs/tags/${aliasTag}^{}`,
  ]
  const result = gitResult(repoRoot, args, 30000)
  if (result.error) {
    throw new Error(`git ls-remote origin failed: ${result.error.message} (dry-run also reads remote tags; check network access to origin)`)
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim()
    throw new Error(`git ls-remote origin failed: ${detail || `exit ${result.status}`} (dry-run also reads remote tags; check network access to origin)`)
  }
  const entries = new Map()
  for (const line of result.stdout.split('\n')) {
    const match = /^([0-9a-f]+)\s+(\S+)$/.exec(line.trim())
    if (match) entries.set(match[2], match[1])
  }
  const read = (tag) => {
    const raw = entries.get(`refs/tags/${tag}`)
    if (!raw) return null
    return { raw, commit: entries.get(`refs/tags/${tag}^{}`) ?? raw }
  }
  return { version: read(versionTag), alias: read(aliasTag) }
}

function ghResult(repoRoot, args, timeout = 60000) {
  return spawnSync('gh', args, { cwd: repoRoot, encoding: 'utf8', timeout, env: process.env })
}

function ghOrThrow(repoRoot, args) {
  const result = ghResult(repoRoot, args)
  if (result.error) throw new Error(`gh ${args.join(' ')} failed: ${result.error.message}`)
  if (result.status !== 0) {
    const detail = `${result.stderr || ''}${result.stdout || ''}`.trim()
    throw new Error(`gh ${args.join(' ')} failed: ${detail || `exit ${result.status}`}`)
  }
  return result.stdout.trim()
}

function viewRelease(repoRoot, tag) {
  const result = ghResult(repoRoot, ['release', 'view', tag, '--json', 'tagName,name,body,isDraft,isPrerelease'])
  if (result.error) {
    const reason = result.error.code === 'ENOENT'
      ? 'gh CLI not found on PATH; install the GitHub CLI and run "gh auth login"'
      : result.error.message
    throw new Error(`gh release view ${tag} failed: ${reason} (dry-run also inspects existing GitHub Releases; offline dry-run is not supported)`)
  }
  if (result.status !== 0) {
    const detail = `${result.stderr || ''}\n${result.stdout || ''}`.trim()
    if (/not found|404/i.test(detail)) return null
    const authHint = /auth|login|401|403|bad credentials|not logged in/i.test(detail)
      ? '; run "gh auth login"'
      : ''
    throw new Error(`gh release view ${tag} failed: ${detail || `exit ${result.status}`}${authHint} (dry-run also inspects existing GitHub Releases)`)
  }
  try {
    return JSON.parse(result.stdout)
  } catch {
    throw new Error(`gh release view ${tag} returned invalid JSON`)
  }
}

function resolveCodex(pkg, override) {
  if (override) return override
  const match = /Codex (?:CLI )?v?([0-9]+\.[0-9]+\.[0-9]+)/.exec(pkg.description ?? '')
  if (!match) throw new Error('cannot determine the Codex baseline version from package.json; pass --codex <version>')
  return match[1]
}

async function resolveNpm(opts, version) {
  if (opts.npmSha1) {
    return {
      shasum: opts.npmSha1,
      tarball: opts.npmTarball ?? defaultNpmTarball(version),
    }
  }
  if (opts.noNpm) {
    return opts.npmTarball ? { tarball: opts.npmTarball } : null
  }
  let metadata = null
  let problem = null
  try {
    metadata = await fetchNpmMetadata(version)
  } catch (error) {
    problem = error.message
  }
  if (!metadata) {
    const reason = problem ?? `no published metadata for ${NPM_PACKAGE}@${version}`
    if (opts.execute) {
      throw new Error(`npm metadata unavailable (${reason}); publish npm first, pass --npm-sha1, or use --no-npm to allow a placeholder`)
    }
    process.stderr.write(`warning: npm metadata unavailable (${reason}); dry-run uses a placeholder. Pass --no-npm to skip the npm lookup explicitly, or --npm-sha1 to supply the SHA1. --execute requires npm metadata, --npm-sha1, or --no-npm.\n`)
    return opts.npmTarball ? { tarball: opts.npmTarball } : null
  }
  return opts.npmTarball ? { ...metadata, tarball: opts.npmTarball } : metadata
}

function parseTableRow(line) {
  const trimmed = line.trim()
  if (!trimmed.startsWith('|')) return null
  // Split only on unescaped pipes; `\|` is a literal pipe inside a GFM cell.
  const raw = []
  let current = ''
  for (let index = 0; index < trimmed.length; index += 1) {
    const char = trimmed[index]
    if (char === '\\' && trimmed[index + 1] === '|') {
      current += '\\|'
      index += 1
    } else if (char === '|') {
      raw.push(current)
      current = ''
    } else {
      current += char
    }
  }
  raw.push(current)
  if (raw[0].trim() === '') raw.shift()
  if (raw.length && raw[raw.length - 1].trim() === '') raw.pop()
  const parts = raw.map((part) => part.trim())
  if (parts.length < 8) return null
  const version = parts[0].replace(/^`|`$/g, '').trim()
  if (!SEMVER.test(version)) return null
  if (parts.length === 8) {
    return { version, cells: parts.map((part) => part.replace(/\\\|/g, '|')) }
  }
  // Legacy rows with unescaped pipes inside the DSH range cell stay parseable.
  const first = parts.slice(0, 5)
  const last = parts.slice(-2)
  return { version, cells: [...first, parts.slice(5, -2).join('|').trim(), ...last] }
}

function escapeTableCell(value) {
  return String(value).replace(/(?<!\\)\|/g, '\\|')
}

function compareSemver(left, right) {
  const parse = (value) => value.split(/[.+-]/).slice(0, 3).map((part) => Number.parseInt(part, 10) || 0)
  const a = parse(left)
  const b = parse(right)
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index]
  }
  return left.localeCompare(right)
}

function collectCompatibleVersions(docs, codex, currentVersion) {
  const versions = []
  for (const line of docs.split('\n')) {
    const parsed = parseTableRow(line)
    if (!parsed || parsed.cells.length < 8) continue
    if (parsed.cells[6] !== `Codex CLI v${codex}`) continue
    if (!versions.includes(parsed.version)) versions.push(parsed.version)
  }
  if (!versions.includes(currentVersion)) versions.push(currentVersion)
  return versions.sort(compareSemver)
}

function updateMappingTable(docs, info) {
  const lines = docs.split('\n')
  const headerIndex = lines.findIndex((line) => /^\|\s*插件版本\s*\|/.test(line.trim()))
  if (headerIndex < 0) throw new Error('docs/RELEASES.md: could not find the version mapping table header')
  const separator = lines[headerIndex + 1]
  if (!separator || !/^\|\s*---/.test(separator.trim())) {
    throw new Error('docs/RELEASES.md: could not find the version mapping table separator')
  }
  let end = headerIndex + 2
  while (end < lines.length && lines[end].trim().startsWith('|')) end += 1
  let foundIndex = -1
  let existingDate = null
  let existingSha1 = null
  for (let index = headerIndex + 2; index < end; index += 1) {
    const parsed = parseTableRow(lines[index])
    if (parsed && parsed.version === info.version) {
      foundIndex = index
      existingDate = parsed.cells[3]
      existingSha1 = parsed.cells[4]?.replace(/^`|`$/g, '').trim() ?? null
      break
    }
  }
  const date = foundIndex >= 0 && existingDate && !/^[—\-]+$/.test(existingDate) ? existingDate : info.date
  // Never replace a recorded npm SHA1 with a placeholder on a --no-npm re-run.
  const npmSha1 = info.npmSha1 && !/^[—\-]+$/.test(String(info.npmSha1))
    ? info.npmSha1
    : (existingSha1 && !/^[—\-]+$/.test(existingSha1) ? existingSha1 : '—')
  const row = `| \`${escapeTableCell(info.version)}\` | \`${escapeTableCell(info.tag)}\` | \`${escapeTableCell(info.commit.slice(0, 8))}\` | ${escapeTableCell(date)} | \`${escapeTableCell(npmSha1)}\` | \`${escapeTableCell(info.dshRange)}\` | ${escapeTableCell(`Codex CLI v${info.codex}`)} | [Release](${escapeTableCell(info.releaseUrl)}) |`
  if (foundIndex >= 0) lines[foundIndex] = row
  else lines.splice(end, 0, row)
  return lines.join('\n')
}

function formatCompatibleVersions(versions) {
  const tags = versions.map((version) => `\`v${version}\``)
  if (tags.length <= 2) return tags.join('、')
  return `${tags[0]}、${tags[1]} … ${tags[tags.length - 1]}`
}

function updateBaselineSection(docs, info) {
  const lines = docs.split('\n')
  const { codex, version, commit, aliasTag, compatibleVersions } = info
  const aliasLine = `  - 别名 tag：\`${aliasTag}\` → 最新插件发布 **v${version}**（\`${commit}\`）`
  const installLine = `  - 推荐安装：\`dsh plugin --profile web add ${NPM_PACKAGE}@${version} --registry=https://registry.npmjs.org\``
  const compatibleLine = `  - 兼容的插件发布：${formatCompatibleVersions(compatibleVersions)}（见下表）`
  const sectionStart = lines.findIndex((line) => /^## 当前 Codex 基线映射\s*$/.test(line))
  if (sectionStart < 0) {
    const tableStart = lines.findIndex((line) => /^## 版本 — Tag/.test(line))
    const block = [
      '## 当前 Codex 基线映射',
      '',
      `- **Codex CLI v${codex}**（\`rust-v${codex}\`）`,
      aliasLine,
      installLine,
      compatibleLine,
      '',
    ]
    lines.splice(tableStart >= 0 ? tableStart : lines.length, 0, ...block)
    return lines.join('\n')
  }
  let sectionEnd = sectionStart + 1
  while (sectionEnd < lines.length && !/^## /.test(lines[sectionEnd])) sectionEnd += 1
  const headingPattern = new RegExp(`^-\\s+\\*\\*Codex CLI v${escapeRegex(codex)}\\*\\*`)
  let blockStart = -1
  for (let index = sectionStart + 1; index < sectionEnd; index += 1) {
    if (headingPattern.test(lines[index])) {
      blockStart = index
      break
    }
  }
  if (blockStart >= 0) {
    let blockEnd = blockStart + 1
    while (blockEnd < sectionEnd && !/^- /.test(lines[blockEnd])) blockEnd += 1
    const block = lines.slice(blockStart + 1, blockEnd)
    const preserved = block.filter((line) => !/^\s*-\s+(别名 tag|推荐安装|兼容的插件发布)：/.test(line))
    const replacement = [aliasLine, installLine, compatibleLine, ...preserved]
    lines.splice(blockStart + 1, blockEnd - (blockStart + 1), ...replacement)
    return lines.join('\n')
  }
  const newBlock = [`- **Codex CLI v${codex}**（\`rust-v${codex}\`）`, aliasLine, installLine, compatibleLine]
  const additions = []
  if (sectionEnd > 0 && lines[sectionEnd - 1].trim() !== '') additions.push('')
  additions.push(...newBlock, '')
  lines.splice(sectionEnd, 0, ...additions)
  return lines.join('\n')
}

function renderAliasReleaseBody({ codex, version, commit, compatibleVersions, aliasTag }) {
  const compatible = compatibleVersions.map((entry) => `\`v${entry}\``).join(', ')
  return [
    `# Codex CLI v${codex} compatibility baseline`,
    '',
    `本 tag（\`${aliasTag}\`）标记 **Codex CLI v${codex}** 兼容基线的当前最新兼容发布，指向插件版本 **v${version}**（提交 \`${commit}\`）。`,
    '',
    `- **Codex 基线**：Codex CLI v${codex}（\`rust-v${codex}\`）`,
    `- **推荐插件版本**：v${version}（\`${NPM_PACKAGE}@${version}\`）`,
    `- **兼容的插件发布**：${compatible}`,
    `- **说明**：同一 Codex 版本可对应多个插件修复版本；\`vX.Y.Z\` tag 记录每个插件发布，\`${aliasTag}\` 始终指向该 Codex 基线的最新兼容插件发布。未来支持新的 Codex 基线时新增 \`codex-vA.B.C\` tag，并在 \`docs/RELEASES.md\` 维护映射表。`,
    '',
    '## 获取代码与安装',
    '',
    `- 本 tag 的 GitHub Release **Source code (zip)** / **Source code (tar.gz)** 即对应 v${version} 的完整源码快照。`,
    `- 安装：\`dsh plugin --profile web add ${NPM_PACKAGE}@${version} --registry=https://registry.npmjs.org\``,
    '',
  ].join('\n')
}

function versionTagMessage({ version, codex, commit }) {
  return `Codex Replica v${version} (Codex CLI v${codex} baseline)\n\nPlugin release ${NPM_PACKAGE}@${version}\nCommit: ${commit}`
}

function aliasTagMessage({ codex, version, commit }) {
  return `Codex CLI v${codex} compatibility baseline\n\nPoints to latest compatible plugin release v${version} (${commit}).\nPlugin release tags are vX.Y.Z; this alias tracks the newest release for Codex CLI v${codex}.`
}

async function main(argv) {
  const opts = parseArgs(argv)
  if (opts.help) {
    process.stdout.write(HELP)
    return
  }
  const repoRoot = findRepoRoot()
  const pkgPath = join(repoRoot, 'package.json')
  if (!existsSync(pkgPath)) throw new Error('package.json not found in repository root')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))

  let version = opts.versionArg ?? pkg.version
  if (typeof version !== 'string' || version.length === 0) throw new Error('version is required (pass it as an argument or set package.json version)')
  if (version.startsWith('v')) version = version.slice(1)
  if (!SEMVER.test(version)) throw new Error(`invalid version ${JSON.stringify(version)}; expected X.Y.Z or vX.Y.Z`)
  if (pkg.version !== version) {
    throw new Error(`package.json version (${pkg.version}) does not match requested version ${version}; bump package.json first`)
  }
  const tag = `v${version}`
  const codex = resolveCodex(pkg, opts.codex)
  const aliasTag = `codex-v${codex}`
  const date = opts.date ?? new Date().toISOString().slice(0, 10)

  const status = gitOrThrow(repoRoot, ['status', '--porcelain'], 30000)
  if (status !== '') {
    throw new Error(`working tree is not clean; commit or stash changes before releasing (this check also runs in dry-run):\n${status}`)
  }
  const remoteUrl = gitMaybe(repoRoot, ['remote', 'get-url', 'origin'])
  if (!remoteUrl) throw new Error("git remote 'origin' is required")

  const remote = readRemoteTags(repoRoot, tag, aliasTag)
  const localVersionCommit = localTagCommit(repoRoot, tag)
  const localAliasCommit = localTagCommit(repoRoot, aliasTag)
  const headCommit = gitOrThrow(repoRoot, ['rev-parse', 'HEAD'], 30000)

  let targetCommit = localVersionCommit
  if (!targetCommit && remote.version) {
    if (remote.version.commit === headCommit) {
      targetCommit = headCommit
    } else {
      if (!commitExists(repoRoot, remote.version.commit)) {
        throw new Error(`remote tag ${tag} exists at ${remote.version.commit}, which is not available locally; fetch tags first`)
      }
      let remoteVersion = null
      try {
        remoteVersion = JSON.parse(gitOrThrow(repoRoot, ['show', `${remote.version.commit}:package.json`], 30000)).version
      } catch { /* not a reachable release commit */ }
      if (remoteVersion !== version || !isAncestor(repoRoot, remote.version.commit, headCommit)) {
        throw new Error(`remote tag ${tag} already exists on origin at ${remote.version.commit}, expected ${headCommit}; version tags are immutable, bump the version instead`)
      }
      targetCommit = remote.version.commit
    }
  }
  if (!targetCommit) targetCommit = headCommit
  if (localVersionCommit && localVersionCommit !== headCommit && !isAncestor(repoRoot, localVersionCommit, headCommit)) {
    throw new Error(`local tag ${tag} (${localVersionCommit}) is not an ancestor of HEAD (${headCommit})`)
  }
  if (remote.version && remote.version.commit !== targetCommit) {
    throw new Error(`remote tag ${tag} already exists on origin at ${remote.version.commit}, expected ${targetCommit}; version tags are immutable, bump the version instead`)
  }
  const targetPkg = JSON.parse(gitOrThrow(repoRoot, ['show', `${targetCommit}:package.json`], 30000))
  if (targetPkg.version !== version) {
    throw new Error(`package.json at ${targetCommit} has version ${targetPkg.version}, expected ${version}`)
  }

  const aliasRemoteMatches = Boolean(remote.alias) && remote.alias.commit === targetCommit
  const aliasLocalMatches = localAliasCommit === targetCommit
  const requiresAliasMove = Boolean((localAliasCommit && !aliasLocalMatches) || (remote.alias && !aliasRemoteMatches))
  if (requiresAliasMove && !opts.moveAlias) {
    const locations = []
    if (localAliasCommit && !aliasLocalMatches) locations.push(`local ${localAliasCommit}`)
    if (remote.alias && !aliasRemoteMatches) locations.push(`origin ${remote.alias.commit}`)
    throw new Error(`alias tag ${aliasTag} already exists at ${locations.join(', ')}; pass --move-alias to move it to ${targetCommit}`)
  }
  if (requiresAliasMove && opts.moveAlias) {
    const aliasCandidates = []
    if (localAliasCommit && !aliasLocalMatches) aliasCandidates.push({ location: 'local', commit: localAliasCommit })
    if (remote.alias && !aliasRemoteMatches) aliasCandidates.push({ location: 'origin', commit: remote.alias.commit })
    const checkedAliasCommits = new Set()
    for (const { location, commit: aliasCurrent } of aliasCandidates) {
      if (aliasCurrent === targetCommit || checkedAliasCommits.has(aliasCurrent)) continue
      checkedAliasCommits.add(aliasCurrent)
      let currentVersion = null
      try {
        currentVersion = JSON.parse(gitOrThrow(repoRoot, ['show', `${aliasCurrent}:package.json`], 30000)).version
      } catch { /* unknown alias target */ }
      if (currentVersion && compareSemver(version, currentVersion) < 0) {
        throw new Error(`refusing to move alias tag ${aliasTag} backwards from v${currentVersion} (${location} ${aliasCurrent}) to v${version}; pass a newer release or create a new codex-* alias for a new Codex baseline`)
      }
      if (currentVersion && compareSemver(version, currentVersion) === 0 && !isAncestor(repoRoot, aliasCurrent, targetCommit)) {
        throw new Error(`refusing to move alias tag ${aliasTag} to a non-descendant commit for the same version v${version} (${location} ${aliasCurrent})`)
      }
      if (!currentVersion && !isAncestor(repoRoot, aliasCurrent, targetCommit)) {
        throw new Error(`refusing to move alias tag ${aliasTag} to ${targetCommit}: target is not a descendant of ${aliasCurrent} (${location})`)
      }
    }
  }

  const versionRelease = viewRelease(repoRoot, tag)
  const aliasRelease = viewRelease(repoRoot, aliasTag)
  if (versionRelease?.isDraft) throw new Error(`GitHub Release ${tag} exists as a draft; publish or delete it before releasing`)
  if (aliasRelease?.isDraft) throw new Error(`GitHub Release ${aliasTag} exists as a draft; publish or delete it before releasing`)

  let npm = await resolveNpm(opts, version)
  if (!npm?.shasum && versionRelease?.body) {
    const existingSha = /\*\*npm tarball SHA1\*\*：`([0-9a-f]{40})`/.exec(versionRelease.body)
    if (existingSha) {
      const existingTarball = /\[tarball\]\((https?:\/\/[^)]+)\)/.exec(versionRelease.body)
      npm = {
        ...(npm ?? {}),
        shasum: existingSha[1],
        tarball: npm?.tarball ?? existingTarball?.[1] ?? defaultNpmTarball(version),
      }
    }
  }
  const notesResult = generateReleaseNotes({ version, tag, ref: targetCommit, root: repoRoot, npm })
  const repoSlug = notesResult.repositorySlug

  const docsPath = join(repoRoot, 'docs', 'RELEASES.md')
  const docsExists = existsSync(docsPath)
  if (opts.updateDocs && !docsExists) throw new Error('docs/RELEASES.md not found; create it or pass --no-docs')
  const docsBefore = docsExists ? readFileSync(docsPath, 'utf8') : ''
  const compatibleVersions = collectCompatibleVersions(docsBefore, codex, version)
  let docsAfter = docsBefore
  let docsChanged = false
  if (opts.updateDocs) {
    const info = {
      version,
      tag,
      codex,
      aliasTag,
      commit: targetCommit,
      date,
      npmSha1: npm?.shasum ?? null,
      dshRange: notesResult.pkg?.engines?.dsh ?? '',
      releaseUrl: `https://github.com/${repoSlug}/releases/tag/${tag}`,
      compatibleVersions,
    }
    docsAfter = updateMappingTable(docsBefore, info)
    docsAfter = updateBaselineSection(docsAfter, info)
    docsChanged = docsAfter !== docsBefore
  }
  if (opts.pushMain && docsChanged && !opts.commitDocs) {
    throw new Error('--push-main requires the docs update to be committed; remove --no-commit-docs or use --no-docs')
  }

  const aliasTitle = `Codex CLI v${codex} — 兼容基线（最新插件 v${version}）`
  const aliasBody = renderAliasReleaseBody({ codex, version, commit: targetCommit, compatibleVersions, aliasTag })
  const versionTitle = `v${version} — Codex Replica (Codex CLI v${codex})`

  const tempDir = mkdtempSync(join(tmpdir(), 'codex-replica-release-'))
  const versionNotesFile = join(tempDir, `release-notes-${tag}.md`)
  const aliasNotesFile = join(tempDir, `release-notes-${aliasTag}.md`)
  writeFileSync(versionNotesFile, notesResult.notes)
  writeFileSync(aliasNotesFile, aliasBody)

  try {
    const steps = []
    const run = (label, action) => steps.push({ label, action })
    const skip = (label) => steps.push({ label, skip: true })

    if (localVersionCommit) skip(`tag ${tag} already exists locally at ${targetCommit}`)
    else if (remote.version) skip(`tag ${tag} already exists on origin at ${targetCommit}`)
    else run(`create annotated tag ${tag} -> ${targetCommit}`, () => {
      gitOrThrow(repoRoot, ['tag', '-a', tag, '-m', versionTagMessage({ version, codex, commit: targetCommit }), targetCommit])
    })
    if (remote.version) skip(`tag ${tag} already exists on origin at ${targetCommit}`)
    else run(`push ${tag} to origin`, () => {
      gitOrThrow(repoRoot, ['push', 'origin', `refs/tags/${tag}`])
    })

    if (localAliasCommit && aliasLocalMatches) skip(`alias tag ${aliasTag} already exists locally at ${targetCommit}`)
    else if (!localAliasCommit && aliasRemoteMatches) skip(`alias tag ${aliasTag} already exists on origin at ${targetCommit}`)
    else if (localAliasCommit) {
      run(`move alias tag ${aliasTag} -> ${targetCommit}`, () => {
        gitOrThrow(repoRoot, ['tag', '-f', '-a', aliasTag, '-m', aliasTagMessage({ codex, version, commit: targetCommit }), targetCommit])
      })
    } else {
      run(`create alias tag ${aliasTag} -> ${targetCommit}`, () => {
        gitOrThrow(repoRoot, ['tag', '-a', aliasTag, '-m', aliasTagMessage({ codex, version, commit: targetCommit }), targetCommit])
      })
    }
    if (aliasRemoteMatches) skip(`alias tag ${aliasTag} already exists on origin at ${targetCommit}`)
    else if (remote.alias) {
      run(`force-with-lease push alias tag ${aliasTag} -> ${targetCommit} (expected ${remote.alias.raw})`, () => {
        gitOrThrow(repoRoot, ['push', `--force-with-lease=refs/tags/${aliasTag}:${remote.alias.raw}`, 'origin', `refs/tags/${aliasTag}`])
      })
    } else {
      run(`push alias tag ${aliasTag} to origin`, () => {
        gitOrThrow(repoRoot, ['push', 'origin', `refs/tags/${aliasTag}`])
      })
    }

    if (!versionRelease) {
      run(`create GitHub Release ${tag} (Latest)`, () => {
        ghOrThrow(repoRoot, ['release', 'create', tag, '--verify-tag', '--title', versionTitle, '--notes-file', versionNotesFile, '--latest'])
      })
    } else if (opts.updateRelease && (versionRelease.name !== versionTitle || normalizeBody(versionRelease.body) !== normalizeBody(notesResult.notes))) {
      run(`update GitHub Release ${tag} notes/title`, () => {
        ghOrThrow(repoRoot, ['release', 'edit', tag, '--title', versionTitle, '--notes-file', versionNotesFile])
      })
    } else {
      skip(`GitHub Release ${tag} already exists`)
    }

    if (!aliasRelease) {
      run(`create GitHub Release ${aliasTag} (not Latest)`, () => {
        ghOrThrow(repoRoot, ['release', 'create', aliasTag, '--verify-tag', '--title', aliasTitle, '--notes-file', aliasNotesFile, '--latest=false'])
      })
    } else if (aliasRelease.name !== aliasTitle || normalizeBody(aliasRelease.body) !== normalizeBody(aliasBody)) {
      run(`update GitHub Release ${aliasTag} title/body`, () => {
        ghOrThrow(repoRoot, ['release', 'edit', aliasTag, '--title', aliasTitle, '--notes-file', aliasNotesFile])
      })
    } else {
      skip(`GitHub Release ${aliasTag} is already up to date`)
    }

    if (opts.updateDocs) {
      if (docsChanged) {
        run(`update docs/RELEASES.md mapping table for ${tag}`, () => {
          try {
            writeFileSync(docsPath, docsAfter)
          } catch (error) {
            const problems = restoreDocsAfterFailure(repoRoot, docsPath, docsBefore, docsExists)
            throw docsFailureError(tag, error, problems)
          }
        })
        if (opts.commitDocs) {
          run(`commit docs/RELEASES.md for ${tag}`, () => {
            let headBefore = null
            try {
              headBefore = gitOrThrow(repoRoot, ['rev-parse', 'HEAD'], 30000)
              gitOrThrow(repoRoot, ['add', 'docs/RELEASES.md'])
              gitOrThrow(repoRoot, ['commit', '-m', `docs: update release mapping for ${tag}`])
            } catch (error) {
              // If the commit did land (for example a hook exited non-zero after
              // committing), leave it alone instead of rolling back a clean tree.
              const headAfter = gitMaybe(repoRoot, ['rev-parse', 'HEAD'])
              if (headBefore !== null && headAfter !== null && headAfter !== headBefore
                && gitMaybe(repoRoot, ['status', '--porcelain', '--', 'docs/RELEASES.md']) === '') {
                return
              }
              const problems = restoreDocsAfterFailure(repoRoot, docsPath, docsBefore, docsExists)
              throw docsFailureError(tag, error, problems)
            }
          })
        }
      } else {
        skip('docs/RELEASES.md mapping table is already up to date')
      }
    } else {
      skip('docs/RELEASES.md update disabled (--no-docs)')
    }
    if (opts.pushMain) {
      run('push HEAD to origin main', () => {
        gitOrThrow(repoRoot, ['push', 'origin', 'HEAD:refs/heads/main'])
      })
    }

    const npmLabel = npm?.shasum ? `sha1=${npm.shasum}` : 'placeholder (npm metadata unavailable)'
    process.stdout.write(`Release plan for ${tag} (Codex CLI v${codex}, alias ${aliasTag})\n`)
    process.stdout.write(`  repository: ${repoRoot}\n`)
    process.stdout.write(`  target commit: ${targetCommit}\n`)
    process.stdout.write(`  npm: ${NPM_PACKAGE}@${version} ${npmLabel}\n`)
    if (!opts.execute) {
      for (const step of steps) process.stdout.write(`  ${step.skip ? '[skip]' : '[plan]'} ${step.label}\n`)
      process.stdout.write('Dry run complete: no tags, releases, pushes, or files were changed. Re-run with --execute to apply.\n')
      return
    }
    for (const step of steps) {
      if (step.skip) {
        process.stdout.write(`  [skip] ${step.label}\n`)
        continue
      }
      process.stdout.write(`  [run] ${step.label}\n`)
      step.action()
    }
    process.stdout.write(`Release ${tag} completed.\n`)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

const isMain = Boolean(process.argv[1]) && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`release-github: ${error.message}\nRun node scripts/release-github.mjs --help for usage.\n`)
      process.exitCode = 2
    } else {
      process.stderr.write(`release-github: ${error.message}\n`)
      process.exitCode = 1
    }
  }
}
