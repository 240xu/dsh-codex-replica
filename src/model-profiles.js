// Official Codex 0.179.0 model profiles and pinned GPT-6 Responses Lite assets.
// Profile fields come from codex-rs/models-manager/models.json at rust-v0.179.0.

import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const PROFILES_URL = new URL('../assets/model-profiles.json', import.meta.url)
const profiled = JSON.parse(readFileSync(fileURLToPath(PROFILES_URL), 'utf8'))
export const MODEL_PROFILES = Object.freeze(profiled.models)

export const CLASSIC_MODEL_PROFILE = Object.freeze({
  useResponsesLite: false,
  inputModalities: ['text', 'image'],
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

function safeSlug(model) {
  return typeof model === 'string' && /^[A-Za-z0-9._-]+$/.test(model) ? model : 'gpt-6.3-astra'
}

function readAsset(slug, name) {
  const candidate = fileURLToPath(new URL(`../assets/gpt-6/${slug}/${name}`, import.meta.url))
  return existsSync(candidate) ? readFileSync(candidate, 'utf8') : undefined
}

function modelInstructions(slug) {
  return readAsset(slug, 'instructions.md') ?? readText('instructions.md')
}

const assetsCache = new Map()

export function loadGpt6Assets(model = 'gpt-6.3-astra') {
  const slug = safeSlug(model)
  const cached = assetsCache.get(slug)
  if (cached !== undefined) return cached
  const roleRoot = slug === 'gpt-6.3-astra'
    ? readText('role_root.md')
    : (readAsset(slug, 'role_root.md') ?? readText('role_root.md'))
  const roleSubagent = slug === 'gpt-6.3-astra'
    ? readText('role_subagent.md')
    : (readAsset(slug, 'role_subagent.md') ?? readAsset('gpt-6.3-astra', 'role_subagent.md') ?? readText('role_root.md'))
  const assets = Object.freeze({
    instructions: modelInstructions(slug),
    roleRoot,
    roleSubagent,
    modeExplicit: readText('mode_explicit.md'),
    modeProactive: readText('mode_proactive.md'),
    // Back-compat aliases used by earlier tests and external callers.
    multiAgentRole: roleRoot,
    multiAgentMode: readText('mode_explicit.md'),
    additionalTools: JSON.parse(readText('additional_tools.json')),
  })
  assetsCache.set(slug, assets)
  return assets
}
