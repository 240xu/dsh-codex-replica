// Hot-reload compatibility for helpers added to bridge-config.js after a host
// process may have cached an older copy of that module.
import * as bridgeConfig from './bridge-config.js'

const BLOCKED = new Set(['subagent','subagent_fork','subagent_claude_code','subagent_codex','plugin_manager','bash','pwsh','workflow','read','write','edit','glob','grep','todo_write','skill','ask_user_question'])
const BLOCKED_PREFIXES = ['mcp__','subagent_','team_task_','terminal_','user_terminal_','job_','schedule_']
export const isBlockedExtraToolName = typeof bridgeConfig.isBlockedExtraToolName === 'function'
  ? bridgeConfig.isBlockedExtraToolName
  : (name) => {
    if (typeof name !== 'string') return false
    const normalized = name.trim().toLowerCase()
    if (normalized.length === 0) return false
    return BLOCKED.has(normalized) || BLOCKED_PREFIXES.some((prefix) => normalized.startsWith(prefix))
  }

const FORBIDDEN_RUNTIME_BINDING_KEYS = new Set([
  'sessionflagstoml','sessionflags','hookstates','hookmodel','hookoutputdir','hooksenabled','hooksbypasstrust','hookstrustproject','hooksenvmode','hooks','features','modelprofile','modelmessages','mcptools','enableexectool','enableupdateplan','updateplanenabled','codemodealltoolsschema','hostskillsread','pathlesshostskills','multitenantconfig','multiagentconfig','multiagentenabled','multiagentversion','collabenabled','agentsenabled','agents','tokenbudget','websearch','includeauth','autocompactfallbackprompt','autocompactfallbackbuffertokens','streamidletimeoutms','maxwaittimeoutms','minwaittimeoutms','defaultwaittimeoutms','imagegeneration','imagegenerationanimation','skill','skills',
])
function normalizedRuntimeKey(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, '')
}
export const isForbiddenRuntimeBindingKey = typeof bridgeConfig.isForbiddenRuntimeBindingKey === 'function'
  ? bridgeConfig.isForbiddenRuntimeBindingKey
  : (key) => FORBIDDEN_RUNTIME_BINDING_KEYS.has(normalizedRuntimeKey(key))

export const SETTINGS_BLOCKED_ENV_KEYS = bridgeConfig.SETTINGS_BLOCKED_ENV_KEYS instanceof Set
  ? bridgeConfig.SETTINGS_BLOCKED_ENV_KEYS
  : Object.freeze(new Set([
      'NODE_OPTIONS',
      'CODEX_HOME',
      'NODE_PATH',
      'NODE_REPL_EXTERNAL_MODULE',
      'LD_PRELOAD',
      'LD_LIBRARY_PATH',
      'DYLD_INSERT_LIBRARIES',
      'DYLD_LIBRARY_PATH',
      'BASH_ENV',
      'ENV',
      'PERL5OPT',
      'RUBYOPT',
      'JAVA_TOOL_OPTIONS',
      'PYTHONSTARTUP',
    ]))

// Keep this list identical to BINDING_RUNTIME_FIELDS in bridge-config.js.
const BINDING_RUNTIME_FIELDS = Object.freeze([
  'provider',
  'upstreamProvider',
  'displayName',
  'transport',
  'auth',
  'baseURL',
  'credentialMode',
  'apiKeyEnv',
  'officialModelProfiles',
  'sendMaxOutputTokens',
  'freeformApplyPatch',
  'namespaces',
  'toolSearch',
  'toolSearchCall',
  'toolSearchOutput',
  'goalObjectiveContext',
  'hostedWebSearch',
  'toolsContext',
  'skillsInstructions',
  'deferTools',
  'enabled',
  'models',
  'endpoint',
  'captureFile',
  'env',
  'extraTools',
  'webFetch',
  'includeDshSkills',
  'requirementsLayers',
  'requirementsPath',
  'catalogPath',
  'codexHome',
  'codexProfile',
  'modelCatalogJson',
  'reviewModel',
  'review_model',
  'environmentTimezone',
  'environment_timezone',
  'reasoningEffort',
  'userAgent',
  'originator',
])
export const bindingRuntimeConfig = typeof bridgeConfig.bindingRuntimeConfig === 'function'
  ? bridgeConfig.bindingRuntimeConfig
  : (binding) => {
    if (binding === null || typeof binding !== 'object' || Array.isArray(binding)) return {}
    const out = {}
    for (const key of BINDING_RUNTIME_FIELDS) {
      if (Object.hasOwn(binding, key) && binding[key] !== undefined) out[key] = binding[key]
    }
    return out
  }
