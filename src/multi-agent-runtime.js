// Per-child runtime settings resolved at spawn_agent time (role overrides and
// service tier). Keyed by reserved child id and all DSH activation aliases.

const sessions = new Map()

export function rememberSpawnedAgentSettings(ids, settings) {
  const normalized = {
    serviceTier: typeof settings?.serviceTier === 'string' && settings.serviceTier.length > 0
      ? settings.serviceTier
      : undefined,
    roleName: typeof settings?.roleName === 'string' ? settings.roleName : undefined,
    developerInstructions: typeof settings?.developerInstructions === 'string' && settings.developerInstructions.length > 0
      ? settings.developerInstructions
      : undefined,
  }
  for (const id of Array.isArray(ids) ? ids : [ids]) {
    if (id === undefined || id === null) continue
    const key = String(id)
    if (normalized.serviceTier === undefined && normalized.roleName === undefined && normalized.developerInstructions === undefined) {
      sessions.delete(key)
    } else {
      sessions.set(key, normalized)
    }
  }
}

export function spawnedAgentSettings(sessionId) {
  if (sessionId === undefined || sessionId === null) return undefined
  return sessions.get(String(sessionId))
}

export function serviceTierForSession(sessionId) {
  return spawnedAgentSettings(sessionId)?.serviceTier
}

export function resetSpawnedAgentSettingsForTest() {
  sessions.clear()
}
