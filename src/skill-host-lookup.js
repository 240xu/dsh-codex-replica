// Cross-version execution-host awareness for Codex skill lookups.
//
// DSH 0.3.0 (dsh-skill-filesystem) derived single-machine skill roots from
// `ctx.toolExecHosts.allowHostSwitch === false` internally. DSH 0.4 renamed
// the service to `execHostPolicy`, replaced `allowHostSwitch` with
// `canSwitchHosts(session)`, and made callers pass `hostIsOnlyMachine` in
// SkillLookupOptions. Probe the live service shape so both hosts behave the
// same without version sniffing.

function readService(ctx, name) {
  try {
    const value = ctx?.get?.(name)
    if (value !== undefined) return value
  } catch {
    // Cordis service isolation may throw on ctx.get; fall back to property access.
  }
  try {
    return ctx?.[name]
  } catch {
    return undefined
  }
}

export function skillHostOnlyMachine(ctx, session) {
  const policy = readService(ctx, 'execHostPolicy')
  if (policy !== undefined && policy !== null && typeof policy.canSwitchHosts === 'function') {
    try {
      const canSwitch = policy.canSwitchHosts(session)
      if (typeof canSwitch === 'boolean') return !canSwitch
    } catch {
      // Treat unusable service reads as not host-locked and try the legacy service.
    }
  }
  const legacy = readService(ctx, 'toolExecHosts')
  if (legacy !== undefined && legacy !== null && 'allowHostSwitch' in legacy) {
    return legacy.allowHostSwitch === false
  }
  return false
}

export function withSkillHostLookup(ctx, session, lookup) {
  if (lookup === null || typeof lookup !== 'object') return lookup
  if (lookup.host === undefined || !skillHostOnlyMachine(ctx, session)) return { ...lookup }
  return { ...lookup, hostIsOnlyMachine: true }
}

export function skillUsableOnLookupHost(ctx, session, lookup, skill) {
  if (lookup?.host === undefined) return true
  if (!skillHostOnlyMachine(ctx, session)) return true
  const base = skill?.resourceBase
  return base === undefined || base.kind === 'url' || (base.kind === 'directory' && base.host === lookup.host)
}
