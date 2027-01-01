// Resolve the IANA timezone of a subscription proxy's exit IP. Results are
// cached per proxy URL (memory + hashed disk cache) so context assembly does
// not repeatedly query geolocation services.

import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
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
const nativeSessionBindings = new Map()
let diskLoaded = false
const LOCK_WAIT_MS = 400
const LOCK_STALE_MS = 5000
const LOCK_RETRY_MS = 10
const LOCK_READ_LIMIT = 4096

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

// Read only a bounded prefix of a regular lock file without following
// symlinks and without blocking on FIFOs/devices swapped in after lstat.
function readLockPayload(lock) {
  let fd
  try {
    fd = openSync(lock, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0))
    const info = fstatSync(fd)
    if (!info.isFile()) return undefined
    const buffer = Buffer.allocUnsafe(LOCK_READ_LIMIT)
    let total = 0
    while (total < LOCK_READ_LIMIT) {
      const count = readSync(fd, buffer, total, LOCK_READ_LIMIT - total, total)
      if (count <= 0) break
      total += count
    }
    return buffer.subarray(0, total).toString('utf8')
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

function parseLockMetadata(raw) {
  let pid
  let createdAt
  if (typeof raw !== 'string' || raw.length === 0) return { pid, createdAt }
  try {
    const parsed = JSON.parse(raw)
    if (typeof parsed === 'number') pid = parsed
    else {
      pid = parsed?.pid
      if (typeof parsed?.createdAt === 'number') createdAt = parsed.createdAt
    }
  } catch {
    // Truncated/oversized lock: recover pid/createdAt from the bounded prefix.
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    const match = /"pid"\s*:\s*"?(\d+)"?/.exec(raw) ?? /^\s*(\d+)\s*$/.exec(raw)
    if (match !== null) {
      const value = Number(match[1])
      if (Number.isInteger(value) && value > 0) pid = value
    }
  }
  if (createdAt === undefined) {
    const match = /"createdAt"\s*:\s*(\d+)/.exec(raw)
    if (match !== null) {
      const value = Number(match[1])
      if (Number.isFinite(value)) createdAt = value
    }
  }
  return { pid, createdAt }
}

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

function tryStealStaleLock(lock) {
  const guard = `${lock}.steal`
  let guardFd
  try {
    guardFd = openSync(guard, 'wx', 0o600)
    writeSync(guardFd, JSON.stringify({ token: randomUUID(), pid: process.pid, createdAt: Date.now() }), null, 'utf8')
  } catch (error) {
    if (error?.code === 'EEXIST') {
      try {
        if (Date.now() - statSync(guard).mtimeMs > LOCK_STALE_MS) {
          const staleGuard = `${guard}.stale.${process.pid}.${randomUUID()}`
          try {
            renameSync(guard, staleGuard)
            unlinkSync(staleGuard)
          } catch {
            /* Another waiter cleaned the stale guard. */
          }
        }
      } catch {
        /* Guard disappeared. */
      }
    }
    return false
  }
  try {
    let lockStats
    try {
      lockStats = lstatSync(lock)
    } catch (error) {
      return error?.code === 'ENOENT'
    }
    if (lockStats.isSymbolicLink() || !lockStats.isFile()) {
      // Never open/read symlinks, FIFOs, devices or real directories. Remove
      // link/FIFO-style entries (never following them); an empty directory is
      // removable, a non-empty one is left intact for the owner.
      try {
        if (lockStats.isDirectory()) rmdirSync(lock)
        else unlinkSync(lock)
        return true
      } catch {
        return false
      }
    }
    if (Date.now() - lockStats.mtimeMs <= LOCK_STALE_MS) return false
    const raw = readLockPayload(lock)
    if (raw !== undefined) {
      const owner = parseLockMetadata(raw)
      if (Number.isInteger(owner.pid) && owner.pid > 0 && processAlive(owner.pid)) return false
      if (typeof owner.createdAt === 'number' && Date.now() - owner.createdAt <= LOCK_STALE_MS) return false
    }
    const stale = `${lock}.stale.${process.pid}.${randomUUID()}`
    try {
      renameSync(lock, stale)
      unlinkSync(stale)
      return true
    } catch (error) {
      return error?.code === 'ENOENT'
    }
  } finally {
    try { closeSync(guardFd) } catch { /* ignore */ }
    try { unlinkSync(guard) } catch { /* ignore */ }
  }
}

async function acquireCacheLock(file) {
  const lock = `${file}.lock`
  const deadline = Date.now() + LOCK_WAIT_MS
  const payload = JSON.stringify({ token: randomUUID(), pid: process.pid, createdAt: Date.now() })
  while (true) {
    let fd
    try {
      fd = openSync(lock, 'wx', 0o600)
    } catch (error) {
      if (error?.code !== 'EEXIST') return undefined
      if (tryStealStaleLock(lock)) continue
      if (Date.now() >= deadline) return undefined
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS))
      continue
    }
    let stats
    try {
      stats = fstatSync(fd)
      writeSync(fd, payload, null, 'utf8')
    } catch {
      try { unlinkSync(lock) } catch { /* ignore */ }
      try { closeSync(fd) } catch { /* ignore */ }
      return undefined
    }
    try { closeSync(fd) } catch { /* ignore */ }
    let released = false
    return () => {
      if (released) return
      released = true
      try {
        const current = lstatSync(lock)
        if (current.isSymbolicLink() || !current.isFile()) return
        if (current.ino !== stats.ino || current.dev !== stats.dev) return
        if (readLockPayload(lock) !== payload) return
        unlinkSync(lock)
      } catch {
        /* Lock already replaced or removed. */
      }
    }
  }
}

async function saveDiskCache(env = process.env, now = Date.now()) {
  const file = diskCachePath(env)
  const temp = `${file}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`
  let release
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    release = await acquireCacheLock(file)
    if (release === undefined) return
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
    writeFileSync(temp, JSON.stringify(Object.fromEntries(merged)), { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, file)
  } catch {
    try { unlinkSync(temp) } catch { /* ignore */ }
    // Disk caching is best effort; memory cache remains authoritative.
  } finally {
    if (release !== undefined) release()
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
        await saveDiskCache(env, now)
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
  nativeSessionBindings.clear()
  diskLoaded = !reloadDisk
}

function nativePlanBindingKey(plan) {
  const candidates = Array.isArray(plan?.candidates)
    ? plan.candidates.map((candidate) => normalizeSubscriptionProxyUrl(candidate)).filter((candidate) => candidate !== undefined)
    : []
  const selected = normalizeSubscriptionProxyUrl(plan?.proxy ?? plan?.candidates?.[0])
  return JSON.stringify({
    accountId: plan?.accountId === undefined || plan?.accountId === null ? '' : String(plan.accountId),
    selected: selected ?? '',
    candidates,
  })
}

function rememberNativeBinding(key, binding) {
  nativeSessionBindings.delete(key)
  nativeSessionBindings.set(key, binding)
  while (nativeSessionBindings.size > MAX_CACHE_ENTRIES) {
    nativeSessionBindings.delete(nativeSessionBindings.keys().next().value)
  }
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
    const key = sessionId === undefined || sessionId === null ? undefined : String(sessionId)
    const candidates = Array.isArray(plan.candidates) ? plan.candidates : []
    const binding = nativePlanBindingKey(plan)
    if (key !== undefined) {
      const rememberedEntry = sessionTimezones.get(key)
      if (candidates.length > 0 && rememberedEntry !== undefined && nativeSessionBindings.get(key) === binding) {
        return rememberedEntry.timezone
      }
      // A changed account/proxy plan or a removed proxy invalidates the old
      // session timezone. Do not reuse a timezone from a different exit.
      sessionTimezones.delete(key)
      nativeSessionBindings.delete(key)
    }
    if (candidates.length === 0) return undefined
    for (const candidate of candidates) {
      const timezone = await lookupProxyTimezone(candidate, { env, fetchImpl, allowStale: false })
      if (timezone !== undefined) {
        if (key !== undefined) {
          rememberSessionEnvironmentTimezone(key, timezone)
          rememberNativeBinding(key, binding)
        }
        return timezone
      }
    }
    for (const candidate of candidates) {
      const stale = cachedProxyTimezone(candidate, env)
      if (stale !== undefined) {
        if (key !== undefined) {
          rememberSessionEnvironmentTimezone(key, stale)
          rememberNativeBinding(key, binding)
        }
        return stale
      }
    }
    return undefined
  }
  const sessionKey = sessionId === undefined || sessionId === null ? undefined : String(sessionId)
  if (plan.proxy === undefined) {
    if (sessionKey !== undefined) sessionTimezones.delete(sessionKey)
    return undefined
  }
  const cached = sessionKey === undefined ? undefined : sessionTimezones.get(sessionKey)
  const selected = normalizeSubscriptionProxyUrl(plan.proxy)
  if (cached !== undefined && selected !== undefined && cached.proxy === selected) {
    return cached.timezone
  }
  if (sessionKey !== undefined && cached !== undefined) sessionTimezones.delete(sessionKey)
  const timezone = await lookupProxyTimezone(plan.proxy, { env, fetchImpl })
  if (timezone !== undefined && sessionKey !== undefined) {
    rememberSessionEnvironmentTimezone(sessionKey, timezone, { proxy: plan.proxy })
  }
  return timezone
}

export function fallbackEnvironmentTimezone(override) {
  const normalized = normalizeEnvironmentTimezone(override)
  return normalized ?? hostTimeZone()
}
