// Official Codex 0.179.0 installs its bundled system skills into
// $CODEX_HOME/skills/.system on startup. This module replicates the minimal
// marker-gated installer behavior so DSH starts with the same model-visible
// skill catalog even when CODEX_HOME is clean.

import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const SYSTEM_SKILLS_MARKER = '1c4a52356a7ca1c0'
export const SYSTEM_SKILLS_MARKER_FILE = '.codex-system-skills.marker'
const DEFAULT_ASSET_ROOT = fileURLToPath(new URL('../assets/codex-system-skills', import.meta.url))

export function resolveCodexHome(config = {}) {
  if (typeof config?.codexHome === 'string' && config.codexHome.length > 0) return config.codexHome
  if (typeof process.env.CODEX_HOME === 'string' && process.env.CODEX_HOME.length > 0) return process.env.CODEX_HOME
  return join(homedir(), '.codex')
}

function readMarker(markerPath) {
  try {
    return readFileSync(markerPath, 'utf8').trim()
  } catch {
    return undefined
  }
}

function copyAssetTree(sourceDir, targetDir, skipRootMarker = false) {
  mkdirSync(targetDir, { recursive: true })
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    if (skipRootMarker && entry.name === SYSTEM_SKILLS_MARKER_FILE) continue
    const source = join(sourceDir, entry.name)
    const target = join(targetDir, entry.name)
    const info = lstatSync(source)
    if (info.isSymbolicLink()) {
      throw new Error(`unexpected symlink in system skills asset: ${source}`)
    }
    if (info.isDirectory()) {
      copyAssetTree(source, target)
    } else if (info.isFile()) {
      // Match official fs::write permissions (0666 & ~umask) while preserving
      // executable bits if a bundled asset ever carries them.
      const executable = (info.mode & 0o111) !== 0
      const mode = executable ? (info.mode & 0o777) : 0o666
      writeFileSync(target, readFileSync(source), { mode })
    } else {
      throw new Error(`unsupported entry in system skills asset: ${source}`)
    }
  }
}

/**
 * Install the bundled Codex system skills into `$CODEX_HOME/skills/.system`.
 *
 * Mirrors official Codex 0.179.0 behavior:
 * - If `.codex-system-skills.marker` trims to the bundled marker, skip
 *   entirely (official does not repair or overwrite files in that case).
 * - Otherwise remove the existing `.system` directory and copy the bundled
 *   tree, writing the marker last.
 * - Fail open: never throw, and leave user skills outside `.system` alone.
 */
export function ensureCodexSystemSkills(options = {}) {
  let codexHome
  let systemDir
  let markerPath
  try {
    if (typeof options === 'string') options = { codexHome: options }
    codexHome = resolveCodexHome(options)
    systemDir = join(codexHome, 'skills', '.system')
    markerPath = join(systemDir, SYSTEM_SKILLS_MARKER_FILE)
    if (readMarker(markerPath) === SYSTEM_SKILLS_MARKER) {
      return { ok: true, installed: false, skipped: true, codexHome, systemDir, markerPath }
    }
    const assetRoot = typeof options.assetRoot === 'string' && options.assetRoot.length > 0
      ? options.assetRoot
      : DEFAULT_ASSET_ROOT
    const assetInfo = statSync(assetRoot)
    if (!assetInfo.isDirectory()) {
      throw new Error(`system skills asset is not a directory: ${assetRoot}`)
    }
    mkdirSync(join(codexHome, 'skills'), { recursive: true })
    let existing
    try {
      existing = lstatSync(systemDir)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    if (existing !== undefined) {
      if (!existing.isDirectory() || existing.isSymbolicLink()) {
        throw new Error(`existing system skills path is not a directory: ${systemDir}`)
      }
      rmSync(systemDir, { recursive: true, force: true })
    }
    copyAssetTree(assetRoot, systemDir, true)
    writeFileSync(markerPath, `${SYSTEM_SKILLS_MARKER}\n`, { mode: 0o666 })
    return { ok: true, installed: true, skipped: false, codexHome, systemDir, markerPath }
  } catch (error) {
    return {
      ok: false,
      installed: false,
      skipped: false,
      codexHome,
      systemDir,
      markerPath,
      error: error instanceof Error ? error : new Error(String(error)),
    }
  }
}
