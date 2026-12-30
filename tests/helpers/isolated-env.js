// Test-only environment isolation. Every test file imports this module first
// so DSH/Codex sidecars, installation ids, user skills, and hooks never touch
// the developer's real home directories or a shared /tmp cache.
//
// Pick a temporary root with no `.git` ancestor. DSH and Codex locate project
// roots by walking up to a `.git` marker, so a stray /tmp/.git would otherwise
// make every test workspace appear to belong to /tmp and hide project-level
// fixtures.

import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

function hasGitAncestor(path) {
  let current = resolve(path)
  while (true) {
    if (existsSync(join(current, '.git'))) return true
    const parent = dirname(current)
    if (parent === current) return false
    current = parent
  }
}

function selectTempBase() {
  if (typeof process.env.CODEX_TEST_TMPDIR === 'string' && process.env.CODEX_TEST_TMPDIR.length > 0) {
    try {
      mkdirSync(process.env.CODEX_TEST_TMPDIR, { recursive: true })
      return realpathSync(process.env.CODEX_TEST_TMPDIR)
    } catch {
      // Fall back to the automatic candidates below.
    }
  }
  const candidates = []
  const systemTemp = tmpdir()
  if (!hasGitAncestor(systemTemp)) candidates.push(systemTemp)
  if (process.platform !== 'win32') candidates.push('/var/tmp')
  candidates.push(systemTemp)
  for (const candidate of candidates) {
    try {
      mkdirSync(candidate, { recursive: true })
      const real = realpathSync(candidate)
      if (!hasGitAncestor(real)) return real
    } catch {
      // Try the next candidate.
    }
  }
  return systemTemp
}

const root = mkdtempSync(join(selectTempBase(), 'codex-replica-test-'))
const home = join(root, 'home')
const xdg = join(root, 'xdg')
const temp = join(root, 'tmp')
for (const directory of [
  home,
  join(home, '.agents'),
  join(root, 'dsh-home'),
  join(root, 'codex-home'),
  temp,
  join(xdg, 'config'),
  join(xdg, 'cache'),
  join(xdg, 'data'),
]) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
}

process.env.DSH_HOME = join(root, 'dsh-home')
process.env.CODEX_HOME = join(root, 'codex-home')
process.env.HOME = home
process.env.USERPROFILE = home
process.env.DSH_AGENTS_HOME = join(home, '.agents')
process.env.TMPDIR = temp
process.env.TMP = temp
process.env.TEMP = temp
process.env.XDG_CONFIG_HOME = join(xdg, 'config')
process.env.XDG_CACHE_HOME = join(xdg, 'cache')
process.env.XDG_DATA_HOME = join(xdg, 'data')
// catalog-binding-step uses DUMMY as a placeholder API-key env var; keep
// `npm test` self-contained in clean environments without real credentials.
if (process.env.DUMMY === undefined) process.env.DUMMY = 'mock'

process.once('exit', () => {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    // Best-effort cleanup; the OS cleans its temp directory eventually.
  }
})

export const isolatedTestEnv = Object.freeze({
  root,
  home,
  dshHome: process.env.DSH_HOME,
  codexHome: process.env.CODEX_HOME,
  agentsHome: process.env.DSH_AGENTS_HOME,
  temp,
})
