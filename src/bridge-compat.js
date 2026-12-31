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

const FORBIDDEN = new Set([
  'sessionflagstoml','sessionflags','hookstates','hookmodel','hookoutputdir','hooksenabled','hooksbypasstrust','hookstrustproject','hooksenvmode','hooks','features','modelprofile','modelmessages','mcptools','enableexectool','enableupdateplan','updateplanenabled','codemodealltoolsschema','hostskillsread','pathlesshostskills','multitenantconfig','multiagentconfig','multiagentenabled','multiagentversion','collabenabled','agentsenabled','agents','tokenbudget','websearch','includeauth','autocompactfallbackprompt','autocompactfallbackbuffertokens','streamidletimeoutms','maxwaittimeoutms','minwaittimeoutms',
])
export const bindingRuntimeConfig = typeof bridgeConfig.bindingRuntimeConfig === 'function'
  ? bridgeConfig.bindingRuntimeConfig
  : (binding) => {
    if (binding === null || typeof binding !== 'object' || Array.isArray(binding)) return {}
    const out = {}
    for (const [key, value] of Object.entries(binding)) {
      if (FORBIDDEN.has(String(key).toLowerCase())) continue
      out[key] = value
    }
    return out
  }
