// Resolve the IANA timezone of a subscription proxy's exit IP. Results are
// cached per proxy URL (memory + hashed disk cache) so context assembly does
// not repeatedly query geolocation services.

import { createHash } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { normalizeSubscriptionProxyUrl, dshHomeDir } from './account-proxy.js'
import { proxyFetch } from './subscription-auth.js'
import { normalizeEnvironmentTimezone, hostTimeZone } from './environment-timezone.js'
import { resolveSubscriptionProxyPlan } from './subscription-proxy.js'

const PROXY_TIMEZONE_TTL_MS = 6 * 60 * 60 * 1000
const LOOKUP_FAILURE_TTL_MS = 60 * 1000
const LOOKUP_TIMEOUT_MS = 4000
const MAX_CACHE_ENTRIES = 512
const MAX_CACHE_AGE_MS = 30 * 24 * 60 * 60 * 1000
const cache = new Map()
const sessionTimezones = new Map()
const failureCache = new Map()
let diskLoaded = false
const LOCK_WAIT_MS = 2000
const LOCK_STALE_MS = 5000
const LOCK_SLEEP = new Int32Array(new SharedArrayBuffer(4))

function cacheKey(proxy) {
  return createHash('sha256').update(String(proxy)).digest('hex').slice(0, 32)
}

function diskCachePath(env = process.env) {
  return join(dshHomeDir(env), 'state', 'codex-replica', 'proxy-timezones.json')
}

function loadDiskCache(env = process.env) {
  if (diskLoaded) return
  diskLoaded = true
  try {
    const parsed = JSON.parse(readFileSync(diskCachePath(env), 'utf8'))
    if (parsed && typeof parsed === 'object') {
      const loaded = []
      for (const [key, value] of Object.entries(parsed)) {
        const timezone = value && typeof value.timezone === 'string'
          ? normalizeEnvironmentTimezone(value.timezone)
          : undefined
        if (timezone !== undefined && typeof value.checkedAt === 'number' && Number.isFinite(value.checkedAt)) {
          loaded.push([key, {
            timezone,
            checkedAt: value.checkedAt,
            ...readEntryMetadata(value),
          }])
        }
      }
      loaded.sort((a, b) => b[1].checkedAt - a[1].checkedAt)
      for (const [key, entry] of loaded.slice(0, MAX_CACHE_ENTRIES)) cache.set(key, entry)
    }
  } catch {
    // No disk cache yet.
  }
}

function acquireCacheLock(file) {
  const lock = `${file}.lock`
  const deadline = Date.now() + LOCK_WAIT_MS
  while (true) {
    try {
      const fd = openSync(lock, 'wx', 0o600)
      return () => {
        try { closeSync(fd) } catch { /* ignore */ }
        try { unlinkSync(lock) } catch { /* ignore */ }
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') return () => {}
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lock)
          continue
        }
      } catch {
        continue
      }
      if (Date.now() >= deadline) return () => {}
      Atomics.wait(LOCK_SLEEP, 0, 0, 10)
    }
  }
}

function saveDiskCache(env = process.env, now = Date.now()) {
  const file = diskCachePath(env)
  let release = () => {}
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    release = acquireCacheLock(file)
    const merged = new Map()
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed && typeof parsed === 'object') {
        for (const [key, value] of Object.entries(parsed)) {
          const timezone = value && typeof value.timezone === 'string'
            ? normalizeEnvironmentTimezone(value.timezone)
            : undefined
          if (timezone !== undefined && typeof value.checkedAt === 'number' && Number.isFinite(value.checkedAt)) {
            merged.set(key, { timezone, checkedAt: value.checkedAt, ...readEntryMetadata(value) })
          }
        }
      }
    } catch {
      // No existing cache file.
    }
    for (const [key, entry] of cache) {
      const existing = merged.get(key)
      if (existing === undefined || entry.checkedAt >= existing.checkedAt) merged.set(key, entry)
    }
    const cutoff = now - MAX_CACHE_AGE_MS
    for (const [key, entry] of merged) {
      if (!Number.isFinite(entry.checkedAt) || entry.checkedAt < cutoff) merged.delete(key)
    }
    if (merged.size > MAX_CACHE_ENTRIES) {
      const newest = [...merged.entries()].sort((a, b) => b[1].checkedAt - a[1].checkedAt).slice(0, MAX_CACHE_ENTRIES)
      merged.clear()
      for (const [key, entry] of newest) merged.set(key, entry)
    }
    cache.clear()
    for (const [key, entry] of merged) cache.set(key, entry)
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(temp, JSON.stringify(Object.fromEntries(merged)), { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, file)
  } catch {
    // Disk caching is best effort; memory cache remains authoritative.
  } finally {
    release()
  }
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function readEntryMetadata(source) {
  const metadata = {}
  const exitIp = nonEmptyString(source?.exitIp)
  if (exitIp !== undefined) metadata.exitIp = exitIp
  const countryCode = nonEmptyString(source?.countryCode)
  if (countryCode !== undefined) metadata.countryCode = countryCode
  const region = nonEmptyString(source?.region)
  if (region !== undefined) metadata.region = region
  const city = nonEmptyString(source?.city)
  if (city !== undefined) metadata.city = city
  const sourceUrl = nonEmptyString(source?.source)
  if (sourceUrl !== undefined) metadata.source = sourceUrl
  return metadata
}

function extractMetadata(endpoint, payload) {
  return readEntryMetadata({
    exitIp: payload?.ip,
    countryCode: payload?.country_code,
    region: payload?.region,
    city: payload?.city,
    source: endpoint.url,
  })
}

function extractTimezone(payload) {
  const value = payload?.timezone?.id
    ?? payload?.timezone
    ?? payload?.time_zone
    ?? payload?.timeZone
  return normalizeEnvironmentTimezone(typeof value === 'string' ? value : undefined)
}

const LOOKUP_ENDPOINTS = [
  { url: 'https://ipwho.is/', pick: (payload) => payload?.timezone?.id },
  { url: 'https://api.ip.sb/geoip', pick: (payload) => payload?.timezone },
]

export async function lookupProxyTimezone(proxy, {
  env = process.env,
  fetchImpl = proxyFetch,
  now = Date.now(),
  force = false,
  allowStale = true,
} = {}) {
  const normalized = normalizeSubscriptionProxyUrl(proxy)
  if (normalized === undefined) return undefined
  loadDiskCache(env)
  const key = cacheKey(normalized)
  const cached = cache.get(key)
  if (cached !== undefined && !force && now - cached.checkedAt < PROXY_TIMEZONE_TTL_MS) {
    cache.delete(key)
    cache.set(key, cached)
    return cached.timezone
  }
  const failedAt = failureCache.get(key)
  if (!force && failedAt !== undefined && now - failedAt < LOOKUP_FAILURE_TTL_MS) {
    return allowStale ? cached?.timezone : undefined
  }
  for (const endpoint of LOOKUP_ENDPOINTS) {
    try {
      const signal = AbortSignal.timeout(LOOKUP_TIMEOUT_MS)
      const response = await fetchImpl(endpoint.url, {
        headers: { accept: 'application/json' },
        signal,
      }, normalized)
      if (response === undefined || response === null || response.ok === false) continue
      const payload = typeof response.json === 'function' ? await response.json() : JSON.parse(await response.text())
      const timezone = normalizeEnvironmentTimezone(endpoint.pick(payload) ?? extractTimezone(payload))
      if (timezone !== undefined) {
        cache.set(key, {
          timezone,
          checkedAt: now,
          ...extractMetadata(endpoint, payload),
        })
        failureCache.delete(key)
        saveDiskCache(env, now)
        return timezone
      }
    } catch {
      // Try the next lookup endpoint or fall back to the stale cached zone.
    }
  }
  failureCache.set(key, now)
  while (failureCache.size > MAX_CACHE_ENTRIES) failureCache.delete(failureCache.keys().next().value)
  return allowStale ? cached?.timezone : undefined
}

function cachedProxyTimezone(proxy, env = process.env) {
  const normalized = normalizeSubscriptionProxyUrl(proxy)
  if (normalized === undefined) return undefined
  loadDiskCache(env)
  return cache.get(cacheKey(normalized))?.timezone
}

export function rememberSessionEnvironmentTimezone(sessionIds, timezone, options = {}) {
  if (typeof timezone !== 'string' || timezone.length === 0) return
  const proxy = normalizeSubscriptionProxyUrl(options?.proxy)
  for (const id of Array.isArray(sessionIds) ? sessionIds : [sessionIds]) {
    if (id === undefined || id === null) continue
    const key = String(id)
    sessionTimezones.delete(key)
    sessionTimezones.set(key, {
      timezone,
      ...(proxy === undefined ? {} : { proxy }),
    })
    while (sessionTimezones.size > MAX_CACHE_ENTRIES) sessionTimezones.delete(sessionTimezones.keys().next().value)
  }
}

export function sessionEnvironmentTimezone(sessionId) {
  if (sessionId === undefined || sessionId === null) return undefined
  return sessionTimezones.get(String(sessionId))?.timezone
}

export function sessionEnvironmentProxy(sessionId) {
  if (sessionId === undefined || sessionId === null) return undefined
  return sessionTimezones.get(String(sessionId))?.proxy
}

export function resetProxyTimezoneCacheForTest({ reloadDisk = false } = {}) {
  cache.clear()
  failureCache.clear()
  sessionTimezones.clear()
  diskLoaded = !reloadDisk
}

export async function resolveProxyTimezoneForSession(ctx, {
  sessionId,
  isSubagent,
  accountId,
  env = process.env,
  profileDir,
  fetchImpl,
  provider,
  proxyMode,
} = {}) {
  const native = proxyMode === 'native' || provider === 'openai-codex'
  const plan = await resolveSubscriptionProxyPlan(ctx, {
    sessionId,
    isSubagent,
    accountId,
    env,
    profileDir,
    native,
  })
  if (plan.error !== undefined) throw plan.error
  if (proxyMode === 'host') return undefined
  if (native) {
    if (sessionId !== undefined && sessionId !== null) {
      const key = String(sessionId)
      const rememberedEntry = sessionTimezones.get(key)
      const selectedProxy = normalizeSubscriptionProxyUrl(plan.proxy ?? plan.candidates?.[0])
      if (rememberedEntry !== undefined
        && (rememberedEntry.proxy === undefined || selectedProxy === undefined || rememberedEntry.proxy === selectedProxy)) {
        return rememberedEntry.timezone
      }
    }
    for (const candidate of plan.candidates) {
      const timezone = await lookupProxyTimezone(candidate, { env, fetchImpl, allowStale: false })
      if (timezone !== undefined) {
        if (sessionId !== undefined && sessionId !== null) {
          rememberSessionEnvironmentTimezone(sessionId, timezone)
        }
        return timezone
      }
    }
    for (const candidate of plan.candidates) {
      const stale = cachedProxyTimezone(candidate, env)
      if (stale !== undefined) {
        if (sessionId !== undefined && sessionId !== null) {
          rememberSessionEnvironmentTimezone(sessionId, stale)
        }
        return stale
      }
    }
    return undefined
  }
  if (plan.proxy === undefined) return undefined
  const cached = sessionId === undefined || sessionId === null
    ? undefined
    : sessionTimezones.get(String(sessionId))
  const selected = normalizeSubscriptionProxyUrl(plan.proxy)
  if (cached !== undefined && selected !== undefined && cached.proxy === selected) {
    return cached.timezone
  }
  const timezone = await lookupProxyTimezone(plan.proxy, { env, fetchImpl })
  if (timezone !== undefined && sessionId !== undefined && sessionId !== null) {
    rememberSessionEnvironmentTimezone(sessionId, timezone, { proxy: plan.proxy })
  }
  return timezone
}

export function fallbackEnvironmentTimezone(override) {
  const normalized = normalizeEnvironmentTimezone(override)
  return normalized ?? hostTimeZone()
}
