#!/usr/bin/env node
// Stage the publishable @240xu/dsh-codex-replica package.
//
// The working checkout keeps the @local/dsh-codex-replica specifier so a live
// DSH profile can link it directly. npm publication needs the public package
// name in package.json, the bundle patch, client registration, and internal
// module specifiers, so this script copies the runtime files to a staging
// directory and rewrites that one specifier consistently.

import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, extname, join, relative as relativeToRoot, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const localName = '@local/dsh-codex-replica'
const publishName = process.env.NPM_PACKAGE_NAME || '@240xu/dsh-codex-replica'
const localScope = localName.slice(0, localName.indexOf('/'))
const publishScope = publishName.includes('/') ? publishName.slice(0, publishName.indexOf('/')) : publishName
const publishVersion = process.env.NPM_VERSION || pkg.version
const requested = process.argv[2]
const staging = requested
  ? resolve(requested)
  : join(tmpdir(), `dsh-codex-replica-npm-${process.pid}`)

if (existsSync(staging)) {
  const entries = await readdir(staging)
  if (entries.length > 0 && !requested) throw new Error(`staging directory already exists: ${staging}`)
  if (requested && entries.length > 0) {
    const info = await stat(staging)
    if (!info.isDirectory()) throw new Error(`staging target is not a directory: ${staging}`)
    // Clear stale files from a reused explicit staging directory so private or
    // obsolete files can never leak into a publishable package.
    for (const entry of entries) await rm(join(staging, entry), { recursive: true, force: true })
  }
}
await mkdir(staging, { recursive: true })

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
