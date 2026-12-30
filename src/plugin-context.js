// Required plugin runtime-context sections that must survive the Codex
// transcript allowlist when DSH projects them as runtime-context snapshots.
// Generic host runtime context remains filtered; these are the model-visible
// state required by configured plugins (Timeline and Codex subscription).

export const ALLOWED_PLUGIN_RUNTIME_CONTEXT_SECTIONS = Object.freeze([
  'timeline:state',
  'timeline:maintenance',
  'dsh-codex-subscription:persistent',
])

const ALLOWED_SET = new Set(ALLOWED_PLUGIN_RUNTIME_CONTEXT_SECTIONS)

export function isAllowedPluginRuntimeContext(message) {
  if (message?.source?.kind !== 'runtime-context') return false
  const sections = message.source.sections
  if (!Array.isArray(sections) || sections.length === 0) return false
  let hasAllowed = false
  for (const section of sections) {
    const name = section?.name
    if (typeof name !== 'string' || !ALLOWED_SET.has(name)) return false
    hasAllowed = true
  }
  return hasAllowed
}
