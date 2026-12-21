// Optional injected environment timezone. Official Codex derives the
// environment_context date and zone from the system clock; the replica keeps
// that default while allowing a preset/bridge override so deployments whose
// egress and account live in another zone can match it explicitly.

export function hostTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Etc/UTC'
  } catch {
    return 'Etc/UTC'
  }
}

export function normalizeEnvironmentTimezone(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  try {
    const resolved = new Intl.DateTimeFormat('en-US', { timeZone: trimmed }).resolvedOptions().timeZone
    return typeof resolved === 'string' && resolved.length > 0 ? resolved : trimmed
  } catch {
    return undefined
  }
}

export function isAutoEnvironmentTimezone(value) {
  if (typeof value !== 'string') return false
  return ['auto', 'proxy', 'from-proxy', 'proxy-timezone'].includes(value.trim().toLowerCase())
}

export function resolveEnvironmentTimezone(override) {
  return normalizeEnvironmentTimezone(override) ?? hostTimeZone()
}

export function localDateInTimezone(timezone) {
  const now = new Date()
  if (typeof timezone === 'string' && timezone.length > 0) {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(now)
      const year = parts.find((part) => part.type === 'year')?.value
      const month = parts.find((part) => part.type === 'month')?.value
      const day = parts.find((part) => part.type === 'day')?.value
      if (year !== undefined && month !== undefined && day !== undefined) {
        return `${year}-${month}-${day}`
      }
    } catch {
      // Fall through to the host-local formatting below.
    }
  }
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}
