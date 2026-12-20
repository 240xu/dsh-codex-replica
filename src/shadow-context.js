// Official Codex rollout context builders for the hook shadow transcript:
// initial developer message (skills/permissions/tools developer context),
// environment_context user message, world_state snapshot, and deterministic
// world-state fragment hashes.

import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { buildSkillsInstructions, dshSkillsFromMessages } from './skills-instructions.js'
import {
  environmentPermissionParts,
  normalizedWorkspaceRoots,
  permissionTextFor,
} from './policy.js'
import { profileFor } from './model-profiles.js'

function xmlEscape(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function localDate() {
  const now = new Date()
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function localTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Etc/UTC'
  } catch {
    return 'Etc/UTC'
  }
}

/** Official Codex environment_context fields (context.js-equivalent). */
export function shadowEnvironmentParts(cwd, policy) {
  const shell = basename(process.env.SHELL || 'bash')
  const roots = normalizedWorkspaceRoots(policy, cwd)
  const renderedRoots = roots.length > 0 ? roots : [cwd]
  const workspaceRoots = renderedRoots.map((root) => `<root>${xmlEscape(root)}</root>`).join('')
  const filesystem = `<filesystem><workspace_roots>${workspaceRoots}</workspace_roots>`
    + `${environmentPermissionParts(policy, cwd)}</filesystem>`
  return {
    cwd: xmlEscape(cwd),
    rawCwd: cwd,
    shell: xmlEscape(shell),
    rawShell: shell,
    current_date: localDate(),
    timezone: xmlEscape(localTimeZone()),
    rawTimezone: localTimeZone(),
    filesystem,
  }
}

export function shadowEnvironmentContext(cwd, parts = shadowEnvironmentParts(cwd)) {
  return [
    '<environment_context>',
    `  <cwd>${parts.cwd}</cwd>`,
    `  <shell>${parts.shell}</shell>`,
    `  <current_date>${parts.current_date}</current_date>`,
    `  <timezone>${parts.timezone}</timezone>`,
    `  ${parts.filesystem}`,
    '</environment_context>',
  ].join('\n')
}

function sha1Fragment(role, text) {
  const hash = createHash('sha1')
  hash.update('codex-world-state-fragment-v1\0')
  const component = (value) => {
    const buffer = Buffer.from(String(value), 'utf8')
    const length = Buffer.alloc(8)
    length.writeBigUInt64BE(BigInt(buffer.length))
    hash.update(length)
    hash.update(buffer)
  }
  component(role)
  component(String(text).replaceAll('\r\n', '\n'))
  return hash.digest('hex')
}

/** WorldStateHash::from_fragment for a developer input_text fragment. */
export function shadowFragmentHash(role, text) {
  return sha1Fragment(role, text)
}

function deferredToolsMap(model, profile, isSubagent, isReview) {
  const map = {}
  if (profile?.synthetic === true) return map
  if (isReview) {
    map.message_user = 'Ask the user questions.'
    return map
  }
  if (isSubagent) {
    map.goals = 'Tools in the goals namespace.'
    map.message_user = 'Ask the user questions.'
    return map
  }
  if (profile?.useResponsesLite === true) {
    map.goals = 'Tools in the goals namespace.'
    map.message_user = 'Ask the user questions.'
    if (profile?.multiAgentVersion !== 'v2') {
      map.multi_agent_v1 = 'Tools for spawning and managing sub-agents.'
    }
    return map
  }
  map.goals = 'Tools in the goals namespace.'
  map.message_user = 'Ask the user questions.'
  map.multi_agent_v1 = 'Tools for spawning and managing sub-agents.'
  return map
}

function skillsInstructionsFor(options) {
  const root = options.codexHome || process.env.CODEX_HOME || join(homedir(), '.codex')
  const dshSkills = Array.isArray(options.dshSkills) ? options.dshSkills : []
  const pathlessHostSkills = options.pathlessHostSkills === true
  try {
    return buildSkillsInstructions(root, true, dshSkills, {
      cwd: options.cwd,
      pathlessHostSkills,
    })
  } catch {
    return ''
  }
}

/**
 * Build the official-shaped initial developer message, environment context,
 * and world_state snapshot payload for a shadow rollout.
 */
export function buildInitialShadowContext(options = {}) {
  const cwd = typeof options.cwd === 'string' && options.cwd.length > 0 ? options.cwd : process.cwd()
  const model = typeof options.model === 'string' && options.model.length > 0 ? options.model : 'gpt-5.5'
  const profile = options.profile ?? profileFor(model)
  const isSubagent = options.isSubagent === true
  const isReview = options.isReview === true
  const policy = options.policy ?? {
    mode: 'read-only',
    workspaceRoot: cwd,
    approval: 'ask',
  }
  const sessionId = String(options.sessionId ?? 'hook-session')
  const events = Array.isArray(options.events) ? options.events : []
  const skillMessages = events
    .filter((event) => event?.type === 'user/message' && event?.data?.source?.kind === 'codex-skills')
    .map((event) => event.data)
  const dshSkills = options.dshSkills ?? dshSkillsFromMessages(skillMessages)
  const pathlessHostSkills = options.pathlessHostSkills === true
    || dshSkills.some((skill) => skill?.filePath === undefined && skill?.name !== undefined)
  const skillsInstructions = skillsInstructionsFor({
    codexHome: options.codexHome,
    cwd,
    dshSkills,
    pathlessHostSkills,
  })
  const permissionsText = permissionTextFor(policy)
  const permissionsFragment = `<permissions instructions>\n${permissionsText}\n</permissions instructions>`
  const toolsMap = deferredToolsMap(model, profile, isSubagent, isReview)
  const toolLines = Object.entries(toolsMap).map(([name, description]) => `- ${name}: ${description}`)
  const toolsText = toolLines.length > 0
    ? `<tools>\nDeferred tool namespaces:\n${toolLines.join('\n')}\n</tools>`
    : ''
  const content = []
  if (skillsInstructions.length > 0) content.push({ type: 'input_text', text: skillsInstructions })
  content.push({ type: 'input_text', text: permissionsFragment })
  if (toolsText.length > 0) content.push({ type: 'input_text', text: toolsText })
  const developerId = `msg_${createHash('sha1').update(`shadow-developer\0${sessionId}\0${model}`).digest('hex')}`
  const developerMessage = {
    type: 'message',
    id: developerId,
    role: 'developer',
    content,
  }
  const envParts = shadowEnvironmentParts(cwd, policy)
  const envContextText = shadowEnvironmentContext(cwd, envParts)
  let hostSkillsBody = null
  if (skillsInstructions.startsWith('<skills_instructions>') && skillsInstructions.endsWith('</skills_instructions>')) {
    hostSkillsBody = skillsInstructions.slice('<skills_instructions>'.length, -'</skills_instructions>'.length)
  } else if (skillsInstructions.length > 0) {
    hostSkillsBody = skillsInstructions
  }
  const collaborationInstructions = shadowFragmentHash('developer', '<collaboration_mode></collaboration_mode>')
  const permissionsHash = shadowFragmentHash('developer', permissionsFragment)
  const worldState = {
    full: true,
    state: {
      agents_md: {},
      apps_instructions: false,
      collaboration_mode: {
        mode: 'default',
        model,
        instructions: collaborationInstructions,
      },
      context_window_guidance: '',
      environments: {
        environments: {
          local: {
            cwd: envParts.rawCwd,
            status: 'available',
            shell: envParts.rawShell,
          },
        },
        current_date: envParts.current_date,
        timezone: envParts.rawTimezone,
        filesystem: envParts.filesystem,
      },
      environments_instructions: false,
      git_attribution: false,
      ...(hostSkillsBody === null
        ? { host_skills: { body: null, includeInstructions: false } }
        : { host_skills: { body: hostSkillsBody, includeInstructions: true } }),
      managed_developer_instructions: {},
      model,
      model_catalog: null,
      model_catalog_change: null,
      multi_agent_mode: {},
      permissions: {
        instructions: permissionsHash,
        approved_command_prefixes: [],
      },
      persistent_mode: {},
      plugins_instructions: false,
      realtime: { active: false },
      skills: { includeInstructions: skillsInstructions.length > 0 },
      tools: toolsMap,
    },
  }
  return {
    developerMessage,
    envContextText,
    envContextUserMessage: {
      type: 'message',
      id: `msg_${createHash('sha1').update(`shadow-env\0${sessionId}\0${model}`).digest('hex')}`,
      role: 'user',
      content: [{ type: 'input_text', text: envContextText }],
    },
    worldState,
    skillsInstructions,
    permissionsText,
    toolsText,
    toolsMap,
  }
}

/** Official-shaped compacted record with the deterministically available fields. */
export function buildCompactedRecord({ message, latestTokenUsageRecord } = {}) {
  return {
    message: String(message ?? ''),
    replacement_history: null,
    replacement_history_metadata: null,
    retained_context: null,
    window_number: null,
    first_window_id: null,
    previous_window_id: null,
    window_id: null,
    compaction_response_id: null,
    latest_token_usage_record: latestTokenUsageRecord ?? null,
    resume_metadata: null,
  }
}
