#!/usr/bin/env node
// Stage the publishable @240xu/dsh-codex-replica package.
//
// The working checkout keeps the @local/dsh-codex-replica specifier so a live
// DSH profile can link it directly. npm publication needs the public package
// name in package.json, the bundle patch, client registration, and internal
// module specifiers, so this script copies the runtime files to a staging
// directory and rewrites that one specifier consistently.

import { cp, lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, extname, join, relative as relativeToRoot, resolve, sep } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const STAGING_MARKER = '.dsh-codex-replica-staging'
const STAGING_MARKER_CONTENT = 'dsh-codex-replica npm staging directory (safe to clean on rerun)\n'
const USAGE = `Usage: node scripts/pack-npm.mjs [staging-dir] [--force]

Stage the publishable @240xu/dsh-codex-replica package into staging-dir.
Omit staging-dir to create a fresh directory under the system temp base.
Prefer a fresh directory per run, e.g.:
  stage="$(mktemp -d)"
  npm run pack:npm -- "$stage"

Safety:
  - staging-dir itself must not be a symlink and must resolve outside the
    repository, home, and current working directory (and must not be an
    ancestor of them).
  - an existing non-empty staging directory is cleared only when it carries
    the prior-staging marker (${STAGING_MARKER}) or --force is passed.
  - --force clears an unrecognized non-empty directory only after the
    symlink and path-scope checks above pass.
  - --help prints this message.
`

function fail(message) {
  process.stderr.write(`pack-npm: ${message}\n`)
  process.exit(1)
}

function parseCli(argv) {
  const out = { force: false, help: false, requested: undefined }
  for (const arg of argv) {
    if (arg === '--force') out.force = true
    else if (arg === '--help' || arg === '-h') out.help = true
    else if (arg.startsWith('--')) {
      process.stderr.write(`pack-npm: unknown option ${arg}\n\n${USAGE}`)
      process.exit(2)
    } else if (out.requested === undefined) out.requested = arg
    else {
      process.stderr.write(`pack-npm: unexpected argument ${arg}\n\n${USAGE}`)
      process.exit(2)
    }
  }
  return out
}

const cli = parseCli(process.argv.slice(2))
if (cli.help) {
  process.stdout.write(USAGE)
  process.exit(0)
}

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const localName = '@local/dsh-codex-replica'
const publishName = process.env.NPM_PACKAGE_NAME || '@240xu/dsh-codex-replica'
const localScope = localName.slice(0, localName.indexOf('/'))
const publishScope = publishName.includes('/') ? publishName.slice(0, publishName.indexOf('/')) : publishName
const publishVersion = process.env.NPM_VERSION || pkg.version
const requested = cli.requested
const staging = requested
  ? resolve(requested)
  : join(tmpdir(), `dsh-codex-replica-npm-${process.pid}`)

function isSameOrInside(path, base) {
  return path === base || path.startsWith(base.endsWith(sep) ? base : `${base}${sep}`)
}

function isSameOrAncestor(path, base) {
  return path === base || base.startsWith(path.endsWith(sep) ? path : `${path}${sep}`)
}

async function canonicalizePath(target) {
  const resolvedTarget = resolve(target)
  const suffix = []
  let current = resolvedTarget
  while (true) {
    try {
      const real = await realpath(current)
      return suffix.length === 0 ? real : join(real, ...suffix.reverse())
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      const parent = dirname(current)
      if (parent === current) return resolvedTarget
      suffix.push(basename(current))
      current = parent
    }
  }
}

async function protectedRoots() {
  const roots = []
  for (const [label, path, refuseInside] of [
    ['repository', root, true],
    ['home', homedir(), true],
    ['working directory', process.cwd(), false],
  ]) {
    let real
    try {
      real = await realpath(path)
    } catch {
      real = resolve(path)
    }
    roots.push({ label, path: real, refuseInside })
  }
  return roots
}

async function validateStagingScope(canonical) {
  for (const { label, path, refuseInside } of await protectedRoots()) {
    if (refuseInside && isSameOrInside(canonical, path)) {
      fail(`refusing staging path ${staging}: it is inside or equal to the ${label} (${path}); choose a fresh directory outside the ${label}`)
    }
    if (isSameOrAncestor(canonical, path)) {
      fail(`refusing staging path ${staging}: it is an ancestor of the ${label} (${path}); choose a fresh directory outside the ${label}`)
    }
  }
}

let existingInfo = null
try {
  existingInfo = await lstat(staging)
} catch (error) {
  if (error?.code === 'ENOENT') existingInfo = null
  else if (error?.code === 'ENOTDIR') fail(`refusing staging path ${staging}: a parent component is not a directory`)
  else throw error
}
if (existingInfo?.isSymbolicLink()) {
  fail(`refusing staging path ${staging}: it is a symbolic link; pass a real directory path outside the repository and home`)
}
if (existingInfo && !existingInfo.isDirectory()) {
  fail(`refusing staging path ${staging}: target exists and is not a directory`)
}

const canonicalStaging = await canonicalizePath(staging)
await validateStagingScope(canonicalStaging)

let clearExisting = false
if (existingInfo) {
  let entries
  try {
    entries = await readdir(staging)
  } catch (error) {
    fail(`cannot read staging directory ${staging}: ${error?.message ?? error}`)
  }
  if (entries.length > 0) {
    if (!requested) fail(`staging directory already exists: ${staging}`)
    const markerPath = join(staging, STAGING_MARKER)
    let recognizedMarker = false
    try {
      const markerInfo = await lstat(markerPath)
      if (markerInfo.isFile()) {
        recognizedMarker = (await readFile(markerPath, 'utf8')) === STAGING_MARKER_CONTENT
      }
    } catch { /* missing or unreadable marker */ }
    if (!recognizedMarker && !cli.force) {
      fail(`refusing to clear non-empty directory ${staging}: it is not a recognized pack-npm staging directory (missing or invalid ${STAGING_MARKER}); use a fresh/empty directory or pass --force`)
    }
    // Clear stale files from a reused explicit staging directory so private or
    // obsolete files can never leak into a publishable package.
    clearExisting = true
  }
}
if (clearExisting) {
  for (const entry of await readdir(staging)) await rm(join(staging, entry), { recursive: true, force: true })
}
await mkdir(staging, { recursive: true })
const createdInfo = await lstat(staging)
if (createdInfo.isSymbolicLink() || !createdInfo.isDirectory()) {
  fail(`refusing staging path ${staging}: target is not a real directory`)
}
await writeFile(join(staging, STAGING_MARKER), STAGING_MARKER_CONTENT)

const copyEntries = new Set([
  'package.json',
  'README.md',
  'README.zh-CN.md',
  'README.en.md',
  'LICENSE',
  ...(Array.isArray(pkg.files) ? pkg.files : []),
])

async function copyEntry(relative) {
  const source = join(root, relative)
  if (!existsSync(source)) return
  const target = join(staging, relative)
  await mkdir(dirname(target), { recursive: true })
  await cp(source, target, {
    recursive: true,
    force: true,
    preserveTimestamps: false,
    filter: (path) => {
      if (path.split(/[\\/]/).some((part) => part === '.git' || part === 'node_modules' || part === '.superpowers')) return false
      const relativePath = relativeToRoot(root, path).split(/[\\/]/).join('/')
      if (relativePath === 'docs/superpowers' || relativePath.startsWith('docs/superpowers/')) return false
      return true
    },
  })
}

for (const entry of copyEntries) await copyEntry(entry)

const stagedPkgPath = join(staging, 'package.json')
const stagedPkg = JSON.parse(await readFile(stagedPkgPath, 'utf8'))
stagedPkg.name = publishName
stagedPkg.version = publishVersion
delete stagedPkg.private
stagedPkg.publishConfig = { ...(stagedPkg.publishConfig || {}), access: 'public' }
await writeFile(stagedPkgPath, `${JSON.stringify(stagedPkg, null, 2)}\n`)

const textExtensions = new Set([
  '.cjs', '.css', '.html', '.js', '.json', '.jsonl', '.md', '.mjs', '.py', '.sh', '.svg', '.txt', '.yaml', '.yml',
])

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// Package specifiers are not always one contiguous literal: path helpers may
// split the scope and package name across arguments (`'@local', 'dsh-codex-replica'`),
// template literals (`` `@local/${name}` ``), or relative joins. Rewrite the
// standalone scope token too so every assembly form publishes as the public
// package; unrelated ids such as `demo@local` are left untouched.
const standaloneScopePattern = new RegExp(`(?<![\\w@.-])${escapeRegExp(localScope)}(?![\\w.-])`, 'g')
const standaloneScopeProbe = new RegExp(standaloneScopePattern.source)

function rewriteText(text) {
  let rewritten = text.replaceAll(localName, publishName)
  if (localScope !== publishScope) rewritten = rewritten.replace(standaloneScopePattern, publishScope)
  return rewritten
}

function hasLocalSpecifier(text) {
  if (text.includes(localName)) return true
  return localScope !== publishScope && standaloneScopeProbe.test(text)
}

const needsRewrite = localName !== publishName

async function rewrite(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      await rewrite(path)
      continue
    }
    if (!entry.isFile() || !textExtensions.has(extname(entry.name))) continue
    const original = await readFile(path, 'utf8')
    if (!original.includes(localScope)) continue
    const rewritten = rewriteText(original)
    if (rewritten !== original) await writeFile(path, rewritten)
  }
}

if (needsRewrite) await rewrite(staging)

let leftover = 0
async function scan(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      await scan(path)
      continue
    }
    if (!entry.isFile() || !textExtensions.has(extname(entry.name))) continue
    const text = await readFile(path, 'utf8')
    if (hasLocalSpecifier(text)) leftover++
  }
}
if (needsRewrite) {
  await scan(staging)
  if (leftover > 0) throw new Error(`staging still contains ${localName} in ${leftover} file(s)`)
}

console.log(staging)
