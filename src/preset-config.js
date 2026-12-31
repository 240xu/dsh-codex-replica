// Bridge between the codex preset plugin row and the separate provider/bridge
// row. The preset owns model-facing integration switches (`mcpTools`,
// `extraTools`, `includeDshSkills`); the bridge adapter reads them at request
// time so both the filtered tool root and the Responses transport use one
// source of truth.

import { snapshotMcpServerInstructions } from './mcp-state.js'
import { codeModeAllToolsSchemaEnabled } from './all-tools.js'
import { isAutoEnvironmentTimezone } from './environment-timezone.js'
import { isBlockedExtraToolName } from './bridge-compat.js'

let presetTransportConfig = {}
const bridgeReviewModels = new Map()
const bridgeEnvironmentRegistrations = new Map()
const bridgeRequirements = new Map()
const bridgeCatalogOptions = new Map()
const resolvedEnvironmentTimezones = new Map()
// Native dsh-codex-subscription provider. Selecting it directly (instead of a
// bridge binding) still routes traffic through the subscription account proxy,
// so its environment timezone must follow that proxy's geography by default.
const nativeSubscriptionProviders = new Set(['openai-codex'])
const subscriptionRoutes = new Map()

export function registerSubscriptionProviderConfig(provider, config = {}) {
  if (typeof provider !== 'string' || provider.length === 0) return () => {}
  const entry = {
    auth: typeof config.auth === 'string' ? config.auth : 'subscription',
    baseURL: typeof config.baseURL === 'string' ? config.baseURL : undefined,
    codexHome: typeof config.codexHome === 'string' ? config.codexHome : undefined,
    originator: typeof config.originator === 'string' ? config.originator : undefined,
  }
  const had = subscriptionRoutes.has(provider)
  const previous = subscriptionRoutes.get(provider)
  subscriptionRoutes.set(provider, entry)
  return () => {
    if (subscriptionRoutes.get(provider) !== entry) return
    if (had) subscriptionRoutes.set(provider, previous)
    else subscriptionRoutes.delete(provider)
  }
}

export function unregisterSubscriptionProviderConfig(provider) {
  subscriptionRoutes.delete(provider)
}

export function subscriptionProviderConfig(provider) {
  if (typeof provider !== 'string' || provider.length === 0) return undefined
  if (subscriptionRoutes.has(provider)) return subscriptionRoutes.get(provider)
  if (nativeSubscriptionProviders.has(provider)) {
    return { auth: 'subscription', baseURL: undefined, codexHome: undefined, originator: undefined }
  }
  return undefined
}

function activeBridgeEnvironmentTimezone(provider) {
  if (typeof provider !== 'string' || provider.length === 0) return undefined
  const registrations = bridgeEnvironmentRegistrations.get(provider)
  if (!Array.isArray(registrations) || registrations.length === 0) return undefined
  return registrations[registrations.length - 1].value
}

export function isRegisteredBridgeProvider(provider) {
  if (typeof provider !== 'string' || provider.length === 0) return false
  const registrations = bridgeEnvironmentRegistrations.get(provider)
  return Array.isArray(registrations) && registrations.length > 0
}

// Per-provider skill requirements captured from the bridge binding row. Only
// the two requirements fields cross this boundary; credentials and transport
// settings never enter the shadow snapshot. Registrations form a stack so an
// older row disposed after a replacement cannot drop the active binding.
export function registerBridgeRequirements(provider, config = {}) {
  if (typeof provider !== 'string' || provider.length === 0) return () => {}
  const entry = {}
  if (config?.requirementsLayers !== undefined) {
    entry.requirementsLayers = Array.isArray(config.requirementsLayers)
      ? [...config.requirementsLayers]
      : config.requirementsLayers
  }
  if (config?.requirementsPath !== undefined) entry.requirementsPath = config.requirementsPath
  const registrations = bridgeRequirements.get(provider) ?? []
  registrations.push(entry)
  bridgeRequirements.set(provider, registrations)
  return () => {
    const current = bridgeRequirements.get(provider)
    if (!Array.isArray(current)) return
    const index = current.indexOf(entry)
    if (index === -1) return
    current.splice(index, 1)
    if (current.length === 0) bridgeRequirements.delete(provider)
  }
}

export function getBridgeRequirements(provider) {
  if (typeof provider !== 'string' || provider.length === 0) return undefined
  const registrations = bridgeRequirements.get(provider)
  if (!Array.isArray(registrations) || registrations.length === 0) return undefined
  const active = registrations[registrations.length - 1]
  const out = {}
  if (active.requirementsLayers !== undefined) out.requirementsLayers = active.requirementsLayers
  if (active.requirementsPath !== undefined) out.requirementsPath = active.requirementsPath
  return out
}

// Per-provider model catalog selection captured from the active bridge
// binding. Only catalog-resolution inputs cross this boundary: credentials,
// transport settings and the rest of the binding stay in provider-entry.
// A binding env contributes only its catalog-relevant CODEX_HOME value while
// preserving the presence of an explicit env override.
function minimalCatalogEnv(env) {
  if (env === undefined) return undefined
  if (env !== null && typeof env === 'object'
    && typeof env.CODEX_HOME === 'string' && env.CODEX_HOME.length > 0) {
    return { CODEX_HOME: env.CODEX_HOME }
  }
  return {}
}

function catalogConfigForBinding(config = {}) {
  const entry = {}
  for (const key of ['modelCatalogJson', 'catalogPath', 'codexHome', 'codexProfile']) {
    if (config?.[key] !== undefined) entry[key] = config[key]
  }
  if (config?.env !== undefined) entry.env = minimalCatalogEnv(config.env)
  return entry
}

export function registerBridgeCatalogOptions(provider, config = {}) {
  if (typeof provider !== 'string' || provider.length === 0) return () => {}
  const entry = catalogConfigForBinding(config)
  const registrations = bridgeCatalogOptions.get(provider) ?? []
  registrations.push(entry)
  bridgeCatalogOptions.set(provider, registrations)
  return () => {
    const current = bridgeCatalogOptions.get(provider)
    if (!Array.isArray(current)) return
    const index = current.indexOf(entry)
    if (index === -1) return
    current.splice(index, 1)
    if (current.length === 0) bridgeCatalogOptions.delete(provider)
  }
}

export function getBridgeCatalogOptions(provider) {
  if (typeof provider !== 'string' || provider.length === 0) return undefined
  const registrations = bridgeCatalogOptions.get(provider)
  if (!Array.isArray(registrations) || registrations.length === 0) return undefined
  return registrations[registrations.length - 1]
}

// Merge preset/binding requirements by field exactly like presetConfigOverrides:
// explicit preset fields (including an empty requirementsLayers stack) win over
// the binding, while absent preset fields fall back to the binding.
export function shadowRequirementsForConfig(config = {}, provider) {
  const preset = config ?? {}
  const binding = getBridgeRequirements(provider) ?? {}
  const out = {}
  const requirementsLayers = preset.requirementsLayers !== undefined
    ? preset.requirementsLayers
    : binding.requirementsLayers
  if (requirementsLayers !== undefined) out.requirementsLayers = requirementsLayers
  const requirementsPath = preset.requirementsPath !== undefined
    ? preset.requirementsPath
    : binding.requirementsPath
  if (requirementsPath !== undefined) out.requirementsPath = requirementsPath
  return out
}

export function registerBridgeEnvironmentTimezone(provider, value, auth) {
  if (typeof provider !== 'string' || provider.length === 0) return () => {}
  const trimmed = typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
  // API-key routes stay on the host clock even when a binding carries an
  // automatic timezone alias. Static IANA overrides, subscription defaults and
  // legacy two-argument registrations keep their existing behavior.
  const normalized = auth === 'api-key' && trimmed !== undefined && isAutoEnvironmentTimezone(trimmed)
    ? undefined
    : trimmed
  const registration = { value: normalized }
  const registrations = bridgeEnvironmentRegistrations.get(provider) ?? []
  registrations.push(registration)
  bridgeEnvironmentRegistrations.set(provider, registrations)
  return () => {
    const current = bridgeEnvironmentRegistrations.get(provider)
    if (!Array.isArray(current)) return
    const index = current.indexOf(registration)
    if (index === -1) return
    current.splice(index, 1)
    if (current.length === 0) bridgeEnvironmentRegistrations.delete(provider)
  }
}

export function getConfiguredEnvironmentTimezone(provider) {
  const bridge = activeBridgeEnvironmentTimezone(provider)
  if (typeof bridge === 'string' && bridge.trim().length > 0 && !isAutoEnvironmentTimezone(bridge)) {
    return bridge
  }
  if (Object.prototype.hasOwnProperty.call(presetTransportConfig, 'environmentTimezone')) {
    return presetTransportConfig.environmentTimezone
  }
  if (typeof bridge === 'string' && bridge.trim().length > 0) {
    return bridge
  }
  if (typeof provider === 'string' && nativeSubscriptionProviders.has(provider)) {
    return 'auto'
  }
  return undefined
}

// Which proxy source may supply the auto environment timezone for a provider.
// Only subscription-backed routes route through the account proxy; API-key and
// stock providers keep the host zone even when the preset default asks for
// automatic resolution.
export function environmentTimezoneProxyModeForProvider(provider) {
  if (typeof provider !== 'string' || provider.length === 0) return undefined
  if (nativeSubscriptionProviders.has(provider)) return 'native'
  const bridge = activeBridgeEnvironmentTimezone(provider)
  if (typeof bridge === 'string' && isAutoEnvironmentTimezone(bridge)) return 'bridge'
  return undefined
}

export function getDefaultConfiguredEnvironmentTimezone() {
  const preset = Object.prototype.hasOwnProperty.call(presetTransportConfig, 'environmentTimezone')
    ? presetTransportConfig.environmentTimezone
    : undefined
  if (typeof preset === 'string' && preset.trim().length > 0 && !isAutoEnvironmentTimezone(preset)) {
    return preset
  }
  for (const registrations of bridgeEnvironmentRegistrations.values()) {
    const value = registrations[registrations.length - 1]?.value
    if (typeof value === 'string' && value.trim().length > 0 && !isAutoEnvironmentTimezone(value)) {
      return value
    }
  }
  if (typeof preset === 'string' && preset.trim().length > 0) {
    return preset
  }
  for (const registrations of bridgeEnvironmentRegistrations.values()) {
    const value = registrations[registrations.length - 1]?.value
    if (typeof value === 'string' && value.trim().length > 0) return value
  }
  return undefined
}

export function rememberResolvedEnvironmentTimezone(provider, timezone) {
  if (typeof timezone !== 'string' || timezone.trim().length === 0) return
  if (typeof provider !== 'string' || provider.length === 0) return
  resolvedEnvironmentTimezones.set(provider, timezone.trim())
}

export function getResolvedEnvironmentTimezone(provider) {
  if (typeof provider !== 'string') return undefined
  return resolvedEnvironmentTimezones.get(provider)
}

export function getAnyResolvedEnvironmentTimezone() {
  for (const value of resolvedEnvironmentTimezones.values()) return value
  return undefined
}

export function resetResolvedEnvironmentTimezonesForTest() {
  resolvedEnvironmentTimezones.clear()
}

export function registerBridgeReviewModel(provider, value) {
  if (typeof provider !== 'string' || provider.length === 0) return () => {}
  const had = bridgeReviewModels.has(provider)
  const previous = bridgeReviewModels.get(provider)
  if (typeof value === 'string') bridgeReviewModels.set(provider, value)
  else bridgeReviewModels.delete(provider)
  return () => {
    if (typeof value === 'string') {
      if (bridgeReviewModels.get(provider) !== value) return
      if (had) bridgeReviewModels.set(provider, previous)
      else bridgeReviewModels.delete(provider)
    } else if (had && !bridgeReviewModels.has(provider)) {
      bridgeReviewModels.set(provider, previous)
    }
  }
}

export function getConfiguredReviewModel(provider) {
  if (Object.prototype.hasOwnProperty.call(presetTransportConfig, 'reviewModel')) {
    return presetTransportConfig.reviewModel
  }
  if (typeof provider === 'string' && bridgeReviewModels.has(provider)) {
    return bridgeReviewModels.get(provider)
  }
  return undefined
}

export function resolveAgentProvider(agent, selection) {
  if (typeof selection?.provider === 'string' && selection.provider.length > 0) return selection.provider
  try {
    const current = agent?.model?.current?.()
    if (typeof current?.provider === 'string' && current.provider.length > 0) return current.provider
  } catch {
    // Fall through to the durable session request header.
  }
  try {
    const provider = agent?.session?.requestHeader?.()?.config?.provider
    if (typeof provider === 'string' && provider.length > 0) return provider
  } catch {
    // Best effort only; a missing route behaves like an unconfigured provider.
  }
  return undefined
}

export function setPresetTransportConfig(config = {}) {
  const next = {}
  if (config.mcpTools !== undefined) next.mcpTools = config.mcpTools
  if (config.extraTools !== undefined) {
    next.extraTools = Array.isArray(config.extraTools)
      ? config.extraTools.filter((name) => !isBlockedExtraToolName(name))
      : []
  }
  if (config.includeDshSkills !== undefined) next.includeDshSkills = config.includeDshSkills !== false
  if (config.hostSkillsRead !== undefined || config.features?.host_skills_read !== undefined) {
    next.hostSkillsRead = config.hostSkillsRead === true || config.features?.host_skills_read === true
  }
  if (config.pathlessHostSkills !== undefined || config.features?.pathless_host_skills !== undefined) {
    next.pathlessHostSkills = config.pathlessHostSkills === true || config.features?.pathless_host_skills === true
  }
  if (config.updatePlanEnabled !== undefined) next.updatePlanEnabled = config.updatePlanEnabled === true
  const indirect = config.indirectDescriptionPrefixes !== undefined
    ? config.indirectDescriptionPrefixes
    : (config.indirect_description_prefixes ?? config.modelMessages?.tools?.indirect_description_prefixes)
  if (indirect !== undefined) next.indirectDescriptionPrefixes = indirect
  const functionPrefixes = config.functionsNamespaceFunctionPrefixes
    ?? config.functions_namespace_functions_description_prefixes
    ?? config.modelMessages?.tools?.functions_namespace_functions_description_prefixes
  if (functionPrefixes !== undefined) next.functionsNamespaceFunctionPrefixes = functionPrefixes
  const namespaceDescriptions = config.namespaceDescriptions ?? config.namespace_descriptions
  if (namespaceDescriptions !== undefined) next.namespaceDescriptions = namespaceDescriptions
  if (config.codeModeAllToolsSchema !== undefined || config.features?.code_mode_all_tools_schema !== undefined) {
    next.codeModeAllToolsSchema = codeModeAllToolsSchemaEnabled(config)
  }
  const environmentTimezone = config.environmentTimezone ?? config.environment_timezone
  if (typeof environmentTimezone === 'string' && environmentTimezone.trim().length > 0) {
    next.environmentTimezone = environmentTimezone.trim()
  }
  const reviewModel = config.reviewModel ?? config.review_model
  // Preserve the exact configured slug: official model lookup is case- and
  // whitespace-sensitive (longest prefix / namespaced suffix matching).
  if (typeof reviewModel === 'string') next.reviewModel = reviewModel
  if (config.hooksEnabled !== undefined) next.hooksEnabled = config.hooksEnabled === true
  if (typeof config.hookModel === 'string') next.hookModel = config.hookModel
  if (config.hooksTrustProject !== undefined) next.hooksTrustProject = config.hooksTrustProject === true
  if (config.hooksBypassTrust !== undefined) next.hooksBypassTrust = config.hooksBypassTrust === true
  if (config.hookStates !== undefined) next.hookStates = config.hookStates
  if (typeof config.hookOutputDir === 'string') next.hookOutputDir = config.hookOutputDir
  if (typeof config.codexProfile === 'string' && config.codexProfile.length > 0) next.codexProfile = config.codexProfile
  if (typeof config.codexHome === 'string' && config.codexHome.length > 0) next.codexHome = config.codexHome
  if (config.modelCatalogJson !== undefined) next.modelCatalogJson = config.modelCatalogJson
  if (config.catalogPath !== undefined) next.catalogPath = config.catalogPath
  if (config.env !== undefined) next.env = config.env
  if (typeof config.sessionFlagsToml === 'string') next.sessionFlagsToml = config.sessionFlagsToml
  if (Array.isArray(config.requirementsLayers)) next.requirementsLayers = config.requirementsLayers
  if (typeof config.requirementsPath === 'string') next.requirementsPath = config.requirementsPath
  presetTransportConfig = next
  return next
}

export function getPresetTransportConfig() {
  return presetTransportConfig
}

export function resetPresetTransportConfig() {
  presetTransportConfig = {}
  resetBridgeExtraToolsForTests()
}

const bridgeExtraTools = new Map()

export function registerBridgeExtraTools(provider, extraTools) {
  if (typeof provider !== 'string' || provider.length === 0) return () => {}
  const names = Array.isArray(extraTools)
    ? [...new Set(extraTools.filter((name) => (
        typeof name === 'string' && name.length > 0 && !isBlockedExtraToolName(name)
      )))]
    : []
  if (names.length === 0) return () => {}
  const entry = { names: new Set(names) }
  let entries = bridgeExtraTools.get(provider)
  if (entries === undefined) {
    entries = new Set()
    bridgeExtraTools.set(provider, entries)
  }
  entries.add(entry)
  return () => {
    const current = bridgeExtraTools.get(provider)
    if (current === undefined) return
    current.delete(entry)
    if (current.size === 0) bridgeExtraTools.delete(provider)
  }
}

export function hasBridgeExtraTools(name, scopeOrProvider) {
  if (typeof name !== 'string' || name.length === 0) return false
  const provider = typeof scopeOrProvider === 'string'
    ? scopeOrProvider
    : resolveAgentProvider(scopeOrProvider)
  if (typeof provider !== 'string' || provider.length === 0) return false
  const entries = bridgeExtraTools.get(provider)
  if (entries === undefined) return false
  for (const entry of entries) if (entry.names.has(name)) return true
  return false
}

function resetBridgeExtraToolsForTests() {
  bridgeExtraTools.clear()
}

export function effectiveModelCatalog(config = {}) {
  if (config.modelCatalogJson !== undefined) return config.modelCatalogJson
  if (config.catalogPath !== undefined) return undefined
  if (presetTransportConfig.catalogPath !== undefined) return undefined
  return presetTransportConfig.modelCatalogJson
}

export function effectiveCodexHome(config = {}) {
  return config.codexHome === undefined ? presetTransportConfig.codexHome : config.codexHome
}

export function effectiveEnv(config = {}) {
  return config.env === undefined ? presetTransportConfig.env : config.env
}

export function effectiveCodexProfile(config = {}) {
  return config.codexProfile === undefined ? presetTransportConfig.codexProfile : config.codexProfile
}

export function effectiveCatalogOptions(config = {}) {
  const out = {}
  const catalog = effectiveModelCatalog(config)
  if (catalog !== undefined) out.modelCatalogJson = catalog
  const catalogPath = config.catalogPath !== undefined ? config.catalogPath : presetTransportConfig.catalogPath
  if (catalogPath !== undefined) out.catalogPath = catalogPath
  const codexHome = effectiveCodexHome(config)
  if (codexHome !== undefined) out.codexHome = codexHome
  const codexProfile = effectiveCodexProfile(config)
  if (codexProfile !== undefined) out.codexProfile = codexProfile
  const env = effectiveEnv(config)
  if (env !== undefined) out.env = env
  return out
}

export function presetConfigOverrides(config = {}, sessionId = undefined) {
  const preset = getPresetTransportConfig()
  const overrides = {}
  const catalog = effectiveModelCatalog(config)
  if (catalog !== undefined) overrides.modelCatalogJson = catalog
  if (preset.catalogPath !== undefined && config.catalogPath === undefined && config.modelCatalogJson === undefined) {
    overrides.catalogPath = preset.catalogPath
  }
  if (preset.extraTools !== undefined || config.extraTools !== undefined) {
    overrides.extraTools = [...new Set([
      ...(Array.isArray(preset.extraTools) ? preset.extraTools : []),
      ...(Array.isArray(config.extraTools) ? config.extraTools : []),
    ].filter((name) => !isBlockedExtraToolName(name)))]
  }
  for (const key of [
    'mcpTools', 'includeDshSkills', 'hostSkillsRead', 'pathlessHostSkills', 'updatePlanEnabled', 'codeModeAllToolsSchema', 'reviewModel', 'indirectDescriptionPrefixes', 'functionsNamespaceFunctionPrefixes', 'namespaceDescriptions',
    'environmentTimezone',
    'hooksEnabled', 'hookModel', 'hooksTrustProject', 'hooksBypassTrust', 'hookStates', 'hookOutputDir',
    'sessionFlagsToml', 'requirementsLayers', 'requirementsPath',
  ]) {
    if (preset[key] !== undefined) overrides[key] = preset[key]
  }
  if (config.codexHome === undefined && preset.codexHome !== undefined) overrides.codexHome = preset.codexHome
  if (config.codexProfile === undefined && preset.codexProfile !== undefined) overrides.codexProfile = preset.codexProfile
  if (config.env === undefined && preset.env !== undefined) overrides.env = preset.env
  const mcpKeys = [
    sessionId,
    config.__sessionId,
    config.sessionId,
    config.__sessionHeader?.id,
  ].filter((key) => typeof key === 'string' && key.length > 0)
  const instructions = snapshotMcpServerInstructions(mcpKeys.length > 0 ? mcpKeys : undefined)
  if (Object.keys(instructions).length > 0) overrides.mcpServerInstructions = instructions
  return { ...config, ...overrides }
}

// Resolve hook switches and trust policy from the current preset row plus the
// caller's binding/entry config. The preset overrides binding fields when it
// defines them (the preset row owns hook switches); config fields remain the
// fallback for standalone rows and explicit transport/adapter configs.
export function effectiveHooksConfig(config = {}) {
  const effective = presetConfigOverrides(config)
  return {
    enabled: effective.hooksEnabled !== false && effective.hooks !== false,
    model: typeof effective.hookModel === 'string' ? effective.hookModel : undefined,
    trustProject: effective.hooksTrustProject === true,
    bypassHookTrust: effective.hooksBypassTrust === true,
    hookStates: effective.hookStates,
    hookOutputDir: effective.hookOutputDir,
    codexProfile: effective.codexProfile,
    codexHome: effective.codexHome,
    modelCatalogJson: effective.modelCatalogJson,
    env: effective.env,
    rawConfig: effective,
    transportConfig: effective,
    sessionFlagsToml: effective.sessionFlagsToml,
    requirementsLayers: effective.requirementsLayers,
    requirementsPath: effective.requirementsPath,
  }
}
