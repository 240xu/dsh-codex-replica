// Child-process environment scrubbing shared by exec sessions and hooks.
// Mirrors DSH's subprocess hygiene: credentials and harness-internal variables
// from the parent process are never inherited by tool or hook children.

const SENSITIVE = /KEY|PASSWORD|SECRET|TOKEN/i

export function scrubbedChildEnv(extra = {}) {
  const env = {}
  for (const [key, value] of Object.entries({ ...process.env, ...extra })) {
    if (SENSITIVE.test(key) || key.toUpperCase().startsWith('DSH_')) continue
    env[key] = value
  }
  return env
}
