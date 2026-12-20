// Polling helpers for tests that wait on child processes, async hooks, or
// filesystem markers. Avoid fixed sleeps that race under concurrent load.

export async function waitForCondition(predicate, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 10_000
  const intervalMs = Number.isFinite(options.intervalMs) ? options.intervalMs : 10
  const message = options.message ?? 'condition not met'
  const deadline = Date.now() + timeoutMs
  let lastError
  while (true) {
    try {
      const value = await predicate()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, remaining)))
  }
  const detail = lastError === undefined ? '' : `: ${lastError?.message ?? String(lastError)}`
  throw new Error(`${message} within ${timeoutMs}ms${detail}`)
}
