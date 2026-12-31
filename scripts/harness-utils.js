// Shared isolation and profile helpers for the Codex mock E2E and official
// parity harnesses. Temporary work roots are created under a base directory
// whose ancestor chain contains no .git marker, so host /tmp pollution cannot
// change DSH's project-root discovery. Profiles are generated from a minimal
// manifest by default; CODEX_MOCK_PROFILE is an explicit opt-in source.

import { existsSync, statSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'

export const PACKAGE_SPECIFIER = '@local/dsh-codex-replica'
const PACKAGE_SEGMENTS = PACKAGE_SPECIFIER.split('/')

export const REQUIRED_BUNDLES = [
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-sdk-app',
  '@deepseek-ai/dsh-sdk-preset',
  PACKAGE_SPECIFIER,
]

function fail(message) {
  throw new Error(message)
}

async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function pathHasGitAncestor(path) {
  let current = resolve(path)
  while (true) {
    if (existsSync(join(current, '.git'))) return true
    const parent = dirname(current)
    if (parent === current) return false
    current = parent
  }
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

export async function createIsolatedWorkRoot(prefix) {
  const candidates = [
    process.env.CODEX_TEST_TMPDIR ? resolve(process.env.CODEX_TEST_TMPDIR) : undefined,
    '/var/tmp',
    '/dev/shm',
    tmpdir(),
  ].filter((value, index, array) => typeof value === 'string' && value.length > 0 && array.indexOf(value) === index)
  const failures = []
  const explicitBase = typeof process.env.CODEX_TEST_TMPDIR === 'string' && process.env.CODEX_TEST_TMPDIR.length > 0
    ? resolve(process.env.CODEX_TEST_TMPDIR)
    : undefined
  for (const base of candidates) {
    if (!isDirectory(base)) {
      failures.push(`${base}: not a directory`)
      continue
    }
    const explicit = explicitBase !== undefined && resolve(base) === explicitBase
    if (!explicit && pathHasGitAncestor(base)) {
      failures.push(`${base}: ancestor contains .git`)
      continue
    }
    let workRoot
    try {
      workRoot = await mkdtemp(join(base, prefix))
    } catch (error) {
      failures.push(`${base}: ${error?.message ?? error}`)
      continue
    }
    if (!explicit && pathHasGitAncestor(workRoot)) {
      failures.push(`${base}: created path has a .git ancestor`)
      await rm(workRoot, { recursive: true, force: true })
      continue
    }
    return workRoot
  }
  fail(`cannot create isolated temporary work root (no writable .git-free base): ${failures.join('; ')}; set CODEX_TEST_TMPDIR to a writable directory whose ancestors contain no .git`)
}

export function resolveSourceProfile() {
  const raw = process.env.CODEX_MOCK_PROFILE
  if (raw === undefined || raw.length === 0) return undefined
  return resolve(raw)
}

async function readSourceManifest(sourceProfile, profileDir) {
  const manifestPath = join(profileDir, 'package.json')
  if (!(await pathExists(manifestPath))) {
    fail(`source profile is missing package.json: ${sourceProfile}`)
  }
  let parsed
  try {
    parsed = JSON.parse(await readFile(manifestPath, 'utf8'))
  } catch (error) {
    fail(`invalid source profile package.json (${sourceProfile}): ${error?.message ?? error}`)
  }
  if (!isPlainObject(parsed)) {
    fail(`invalid source profile package.json (${sourceProfile}): expected an object`)
  }
  if (parsed.dependencies !== undefined && !isPlainObject(parsed.dependencies)) {
    fail(`invalid source profile package.json (${sourceProfile}): dependencies must be an object`)
  }
  if (parsed.dsh !== undefined && !isPlainObject(parsed.dsh)) {
    fail(`invalid source profile package.json (${sourceProfile}): dsh must be an object`)
  }
  if (parsed.dsh?.profile !== undefined && !isPlainObject(parsed.dsh.profile)) {
    fail(`invalid source profile package.json (${sourceProfile}): dsh.profile must be an object`)
  }
  if (parsed.dsh?.profile?.bundles !== undefined
    && (!Array.isArray(parsed.dsh.profile.bundles) || parsed.dsh.profile.bundles.some((entry) => typeof entry !== 'string'))) {
    fail(`invalid source profile package.json (${sourceProfile}): dsh.profile.bundles must be an array of strings`)
  }
  return parsed
}

export async function prepareProfileDirectory({ profileDir, root }) {
  const sourceProfile = resolveSourceProfile()
  let sourceManifest
  if (sourceProfile !== undefined) {
    if (!(await pathExists(sourceProfile))) {
      fail(`source profile not found: ${sourceProfile} (CODEX_MOCK_PROFILE)`)
    }
    if (!isDirectory(sourceProfile)) {
      fail(`source profile is not a directory: ${sourceProfile} (CODEX_MOCK_PROFILE)`)
    }
    await mkdir(dirname(profileDir), { recursive: true })
    await cp(sourceProfile, profileDir, {
      recursive: true,
      filter: (src) => {
        const rel = relative(sourceProfile, src)
        if (rel === '') return true
        const first = rel.split(sep)[0]
        return first !== 'node_modules' && first !== '.plugin-manager' && rel !== 'pnpm-lock.yaml'
      },
    })
    sourceManifest = await readSourceManifest(sourceProfile, profileDir)
  } else {
    await mkdir(profileDir, { recursive: true })
  }
  const existingBundles = Array.isArray(sourceManifest?.dsh?.profile?.bundles)
    ? sourceManifest.dsh.profile.bundles
    : []
  const dependencies = isPlainObject(sourceManifest?.dependencies) ? sourceManifest.dependencies : {}
  const manifest = {
    ...(sourceManifest ?? {}),
    name: typeof sourceManifest?.name === 'string' && sourceManifest.name.length > 0 ? sourceManifest.name : 'dsh-profile-codesdk',
    private: true,
    dependencies: {
      ...dependencies,
      [PACKAGE_SPECIFIER]: `link:${root}`,
    },
    dsh: {
      ...(isPlainObject(sourceManifest?.dsh) ? sourceManifest.dsh : {}),
      profile: {
        ...(isPlainObject(sourceManifest?.dsh?.profile) ? sourceManifest.dsh.profile : {}),
        bundles: [...new Set([...existingBundles, ...REQUIRED_BUNDLES])],
      },
    },
  }
  await writeFile(join(profileDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  if (!(await pathExists(join(profileDir, 'pnpm-workspace.yaml')))) {
    await writeFile(join(profileDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n')
  }
  const modulesDir = join(profileDir, 'node_modules')
  const linkPath = join(modulesDir, ...PACKAGE_SEGMENTS)
  await mkdir(dirname(linkPath), { recursive: true })
  await rm(linkPath, { recursive: true, force: true })
  await symlink(root, linkPath, 'dir')
  await writeFile(join(profileDir, 'cordis.patch.yml'), '# replaced after gateway starts\n')
}

export async function verifyProfileResolution({ profileDir, root }) {
  const repoReal = await realpath(root)
  const linkPath = join(profileDir, 'node_modules', ...PACKAGE_SEGMENTS)
  const resolvedLink = await realpath(linkPath)
  if (resolvedLink !== repoReal) {
    fail(`temporary profile resolves ${PACKAGE_SPECIFIER} to ${resolvedLink}, expected ${repoReal}`)
  }
  const requireFromProfile = createRequire(join(profileDir, 'package.json'))
  let providerEntry
  try {
    providerEntry = requireFromProfile.resolve(`${PACKAGE_SPECIFIER}/provider`)
  } catch (error) {
    fail(`temporary profile cannot resolve ${PACKAGE_SPECIFIER}/provider: ${error?.message ?? error}`)
  }
  const providerReal = await realpath(providerEntry)
  if (providerReal !== join(repoReal, 'src', 'provider-entry.js')) {
    fail(`temporary profile resolves provider entry to ${providerReal}, expected ${join(repoReal, 'src', 'provider-entry.js')}`)
  }
  let manifestResolved
  try {
    manifestResolved = requireFromProfile.resolve(`${PACKAGE_SPECIFIER}/package.json`)
  } catch (error) {
    fail(`temporary profile cannot resolve ${PACKAGE_SPECIFIER}/package.json: ${error?.message ?? error}`)
  }
  if (await realpath(manifestResolved) !== join(repoReal, 'package.json')) {
    fail('temporary profile manifest does not resolve to the current checkout')
  }
}
