// Official Codex 0.179 agent nickname pool and reservation semantics.
// Mirrors codex-rs/core/src/agent/control/spawn.rs and registry.rs.

import { randomInt } from 'node:crypto'
import { readFileSync } from 'node:fs'

let cachedDefaultNames

export function defaultAgentNicknameCandidates() {
  if (cachedDefaultNames === undefined) {
    const text = readFileSync(new URL('../assets/agent/agent_names.txt', import.meta.url), 'utf8')
    cachedDefaultNames = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
  }
  return [...cachedDefaultNames]
}

export function formatAgentNickname(name, resetCount = 0) {
  if (!Number.isInteger(resetCount) || resetCount <= 0) return String(name)
  const value = resetCount + 1
  const suffix = value % 100 >= 11 && value % 100 <= 13
    ? 'th'
    : ({ 1: 'st', 2: 'nd', 3: 'rd' }[value % 10] ?? 'th')
  return `${name} the ${value}${suffix}`
}

export function createAgentNicknamePool() {
  return { used: new Set(), resetCount: 0 }
}

export function reserveAgentNickname(pool, candidates, { random = (max) => randomInt(max) } = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw new Error('no available agent nicknames')
  }
  let available = candidates
    .map((name) => formatAgentNickname(name, pool.resetCount))
    .filter((name) => !pool.used.has(name))
  if (available.length === 0) {
    pool.used.clear()
    pool.resetCount += 1
    available = candidates.map((name) => formatAgentNickname(name, pool.resetCount))
  }
  const index = random(available.length)
  const chosen = available[Math.min(Math.max(Number.isInteger(index) ? index : 0, 0), available.length - 1)]
  pool.used.add(chosen)
  return chosen
}
