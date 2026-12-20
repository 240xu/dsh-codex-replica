// Official Codex 0.179.0 model profiles and pinned GPT-6 Responses Lite assets.
// Profile fields come from codex-rs/models-manager/models.json at rust-v0.179.0.

import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const PROFILES_URL = new URL('../assets/model-profiles.json', import.meta.url)
const profiled = JSON.parse(readFileSync(fileURLToPath(PROFILES_URL), 'utf8'))
export const MODEL_PROFILES = Object.freeze(profiled.models)

export const CLASSIC_MODEL_PROFILE = Object.freeze({
  useResponsesLite: false,
  toolMode: null,
  multiAgentVersion: null,
  includeSkillsUsageInstructions: true,
  defaultReasoningLevel: 'medium',
  defaultReasoningSummary: 'none',
  defaultVerbosity: 'low',
})

export function getModelProfile(model) {
  if (typeof model !== 'string' || model.length === 0) return null
  return Object.prototype.hasOwnProperty.call(MODEL_PROFILES, model) ? MODEL_PROFILES[model] : null
}

export function profileFor(model) {
  return getModelProfile(model) ?? CLASSIC_MODEL_PROFILE
}

export function requiresResponsesLite(model) {
  return getModelProfile(model)?.useResponsesLite === true
}

function readText(name) {
  return readFileSync(fileURLToPath(new URL(`../assets/gpt-6.3-astra/${name}`, import.meta.url)), 'utf8')
}

function modelInstructions(model) {
  const slug = typeof model === 'string' && /^[A-Za-z0-9._-]+$/.test(model) ? model : 'gpt-6.3-astra'
  const candidate = fileURLToPath(new URL(`../assets/gpt-6/${slug}/instructions.md`, import.meta.url))
  if (existsSync(candidate)) return readFileSync(candidate, 'utf8')
  return readText('instructions.md')
}

const assetsCache = new Map()

export function loadGpt6Assets(model = 'gpt-6.3-astra') {
  const key = typeof model === 'string' && model.length > 0 ? model : 'gpt-6.3-astra'
  const cached = assetsCache.get(key)
  if (cached !== undefined) return cached
  const assets = Object.freeze({
    instructions: modelInstructions(key),
    multiAgentRole: readText('multi_agent_role.md'),
    multiAgentMode: readText('multi_agent_mode.md'),
    additionalTools: JSON.parse(readText('additional_tools.json')),
  })
  assetsCache.set(key, assets)
  return assets
}
