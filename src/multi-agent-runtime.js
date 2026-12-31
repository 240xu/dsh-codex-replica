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
    features: settings?.features !== null && typeof settings?.features === 'object' && !Array.isArray(settings.features)
      ? Object.fromEntries(Object.entries(settings.features).filter((entry) => typeof entry[1] === 'boolean'))
      : undefined,
    skills: settings?.skills !== null && typeof settings?.skills === 'object' && !Array.isArray(settings.skills)
      ? {
        includeInstructions: typeof settings.skills.includeInstructions === 'boolean' ? settings.skills.includeInstructions : undefined,
        bundledEnabled: typeof settings.skills.bundledEnabled === 'boolean' ? settings.skills.bundledEnabled : undefined,
        disabledNames: Array.isArray(settings.skills.disabledNames)
          ? settings.skills.disabledNames.filter((name) => typeof name === 'string' && name.length > 0)
          : undefined,
        disabledPaths: Array.isArray(settings.skills.disabledPaths)
          ? settings.skills.disabledPaths.filter((path) => typeof path === 'string' && path.length > 0)
          : undefined,
      }
      : undefined,
    environmentIds: Array.isArray(settings?.environmentIds)
      ? settings.environmentIds.filter((id) => typeof id === 'string')
      : undefined,
  }
  if (normalized.features !== undefined && Object.keys(normalized.features).length === 0) normalized.features = undefined
  if (normalized.skills !== undefined
    && normalized.skills.includeInstructions === undefined
    && normalized.skills.bundledEnabled === undefined
    && normalized.skills.disabledNames === undefined
    && normalized.skills.disabledPaths === undefined) normalized.skills = undefined
  for (const id of Array.isArray(ids) ? ids : [ids]) {
    if (id === undefined || id === null) continue
    const key = String(id)
    if (normalized.serviceTier === undefined
      && normalized.roleName === undefined
      && normalized.developerInstructions === undefined
      && normalized.features === undefined
      && normalized.skills === undefined
      && normalized.environmentIds === undefined) {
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

/**
 * Drop spawned-agent settings for disposed agents/sessions. Every alias id
 * registered for a spawn shares the same normalized settings object, so
 * deleting all entries that reference that object releases every alias.
 */
export function forgetSpawnedAgentSettings(ids) {
  const list = Array.isArray(ids) ? ids : [ids]
  for (const id of list) {
    if (id === undefined || id === null) continue
    const key = String(id)
    const settings = sessions.get(key)
    if (settings === undefined) continue
    sessions.delete(key)
    for (const [candidate, value] of [...sessions]) {
      if (value === settings) sessions.delete(candidate)
    }
  }
}

export function serviceTierForSession(sessionId) {
  return spawnedAgentSettings(sessionId)?.serviceTier
}

export function resetSpawnedAgentSettingsForTest() {
  sessions.clear()
}
