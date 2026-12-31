// Forwarding OpenAI-compatible provider route for the Codex replica.
//
// DSH's stock pi-ai adapter already speaks the selected upstream provider
// (WorkBuddy Chat Completions in tests). This route delegates every call to
// that upstream route after applying Codex's model-facing tool ordering and,
// when configured, recording the exact request options for parity checks.

import { chmodSync, closeSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, openSync, renameSync, statSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { permissionTextFor, resolvePolicy } from './policy.js'
import { buildSkillsInstructions, dshSkillsFromMessages, isAuxiliaryRequestPurpose, resolveWorkspaceCwd } from './responses-transport.js'
import { effectiveCatalogOptions, presetConfigOverrides } from './preset-config.js'
import { bindingModelAllowed, modelNotAllowedError } from './bridge-config.js'
import { isAllowedPluginRuntimeContext } from './plugin-context.js'
import { adjustReviewEffort, isReviewTurnMessages, resolveReviewModel } from './review.js'
import { resolveReviewModelProfile } from './model-profiles.js'
import { convertTimelineReportMessages } from './report-evidence.js'
import { CODEX_NAMESPACES } from './tool-search-output.js'
import { REVIEW_BLOCKED_TOOLS, SUBAGENT_BLOCKED_TOOLS } from './rlite-tools.js'
import { snapshotMcpServerInstructions } from './mcp-state.js'
import { spawnedAgentSettings } from './multi-agent-runtime.js'

export const CODEX_TOOL_ORDER = Object.freeze([
  'exec_command',
  'write_stdin',
  'new_context',
  'get_context_remaining',
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
  'update_plan',
  'apply_patch',
  'view_image',
  'list_agent_models',
  'image_gen__imagegen',
  'skills__list',
  'skills__read',
  'tool_search',
  'web_search',
  'request_user_input',
  'spawn_agent',
  'send_input',
  'wait_agent',
  'close_agent',
  'resume_agent',
])

// Tools that only exist in the GPT-6 Responses Lite surface. Classic
// chat-completions/forward requests must not advertise them upstream. Keep in
// sync with RLITE_ONLY_TOOLS in responses-transport.js.
const RLITE_ONLY_TOOLS = new Set([
  'exec', 'wait', 'request_user_input_async', 'send_message_to_user_async', 'sleep',
  'followup_task', 'interrupt_agent', 'list_agents', 'send_message',
])

// Forward (chat-completions) requests advertise only the classic deferred
// namespaces, and only when a tool from that namespace is actually available.
const FORWARD_DEFERRED_NAMESPACE_DESCRIPTIONS = new Map([
  ['goals', 'Tools in the goals namespace.'],
  ['message_user', 'Ask the user questions.'],
  ['multi_agent_v1', 'Tools for spawning and managing sub-agents.'],
])

// RLite spells the user-question tool request_user_input_async; both names map
// to the message_user namespace on Codex's surface.
const FORWARD_DEFERRED_TOOL_NAMES = new Map([
  ['request_user_input_async', 'message_user'],
])

function forwardDeferredNamespaces(tools) {
  const namespaces = new Set()
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (tool === null || typeof tool !== 'object') continue
    const explicit = typeof tool.namespace === 'string'
      && FORWARD_DEFERRED_NAMESPACE_DESCRIPTIONS.has(tool.namespace)
      ? tool.namespace
      : undefined
    const mapped = typeof tool.name === 'string'
      ? (CODEX_NAMESPACES.get(tool.name)?.name ?? FORWARD_DEFERRED_TOOL_NAMES.get(tool.name))
      : undefined
    const namespace = explicit ?? mapped
    if (namespace !== undefined && FORWARD_DEFERRED_NAMESPACE_DESCRIPTIONS.has(namespace)) {
      namespaces.add(namespace)
    }
  }
  return [...namespaces]
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    .map((namespace) => [namespace, FORWARD_DEFERRED_NAMESPACE_DESCRIPTIONS.get(namespace)])
}

function forwardToolsContext(options) {
  let tools
  if (options.tools !== undefined) {
    tools = options.tools
  } else if (options.toolHistory !== undefined) {
    // DSH's agent loop omits `tools` when the active tool set is empty, while
    // `toolHistory` still carries the complete active declarations.
    tools = options.toolHistory?.tools
  }
  // A hand-built legacy call with neither `tools` nor `toolHistory` keeps the
  // historical default namespace list; any explicit tool surface is authoritative.
  const entries = tools === undefined
    ? [...FORWARD_DEFERRED_NAMESPACE_DESCRIPTIONS.entries()]
      .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
    : forwardDeferredNamespaces(tools)
  if (entries.length === 0) return undefined
  const lines = entries.map(([namespace, description]) => `- ${namespace}: ${description}`)
  return `<tools>\nDeferred tool namespaces:\n${lines.join('\n')}\n</tools>`
}

// Sources whose messages are part of the Codex-visible transcript. DSH host
// injections (runtime-context from timeline/subagent identity, repeat-tool
// reminders, ...) are not part of the Codex environment and are dropped by the
// forwarding route as a second line of defence.
const CODEX_VISIBLE_SOURCE_KINDS = new Set([
  undefined,
  'system-prompt',
  'user',
  'codex-context',
  'model',
  'tool',
  // DSH subagent relay and completion messages are the transport for Codex
  // multi_agent_v1 input/result traffic; keep them in the child/parent
  // transcript while still dropping unrelated DSH host context.
  'agent-message',
  'subagent-settled',
  'compact-checkpoint',
  'codex-mode',
  'codex-review',
  'codex-hook',
  'codex-goal-budget',
  'codex-goal-objective',
  'codex-user-goal',
  'codex-hook-prompt',
  'codex-content-filter',
  'codex-model-switch',
  'codex-token-budget',
  'codex-token-budget-reminder',
  'codex-token-budget-fallback',
  'goal',
  'tool-goal',
  // Explicit user-action context forwarded by DSH; keep these in the
  // Codex-visible transcript while unrelated host injections remain dropped.
  'user-question-reply',
  'session-reference',
  'plugin-reference',
  'skill-invocation',
])

export function filterCodexMessages(messages, options = {}) {
  if (!Array.isArray(messages)) return messages
  return messages.filter((message) => {
    const kind = message?.source?.kind
    if (options.keepCodexSkills === true && kind === 'codex-skills') return true
    if (kind === 'runtime-context') return isAllowedPluginRuntimeContext(message)
    return CODEX_VISIBLE_SOURCE_KINDS.has(kind)
  })
}

function escapeForwardTag(value, tag) {
  return String(value).replace(new RegExp(`</${tag}\\s*>`, 'gi'), `&lt;/${tag}&gt;`)
}

function forwardMcpInstructions(sessionId) {
  let snapshot
  try {
    snapshot = snapshotMcpServerInstructions(sessionId)
  } catch {
    return undefined
  }
  const entries = Object.entries(snapshot ?? {})
    .filter(([server, text]) => typeof server === 'string' && server.length > 0
      && !server.endsWith(':tools')
      && typeof text === 'string' && text.trim().length > 0)
    .sort(([left], [right]) => left.localeCompare(right))
  if (entries.length === 0) return undefined
  return `<mcp_server_instructions>\n${entries.map(([server, text]) => `### MCP server: ${escapeForwardTag(server.replace(/[\u0000-\u001f\u007f]/g, ' '), 'mcp_server_instructions')}\n\n${escapeForwardTag(text.trim(), 'mcp_server_instructions')}`).join('\n\n')}\n</mcp_server_instructions>`
}

function appendForwardContext(messages, contextText) {
  if (typeof contextText !== 'string' || contextText.length === 0) return messages
  const list = Array.isArray(messages) ? [...messages] : []
  const systemIndex = list.findIndex((message) => message?.role === 'system')
  if (systemIndex !== -1) {
    const target = list[systemIndex]
    const content = Array.isArray(target.content)
      ? [...target.content]
      : [{ type: 'text', text: String(target.content ?? '') }]
    content.push({ type: 'text', text: contextText })
    list[systemIndex] = { ...target, content }
    return list
  }
  return [{
    role: 'system',
    source: { kind: 'codex-context' },
    content: [{ type: 'text', text: contextText }],
  }, ...list]
}

// Internal DSH sources that auxiliary tasks must never see, both as
// source-tagged messages and as auto-review fact envelopes.
const AUXILIARY_HIDDEN_SOURCE_KINDS = new Set([
  'runtime-context',
  'codex-skills',
  'time-context',
  'tool-jobs',
  'skill-catalog',
  'agent-instructions',
  'model-selection',
  'plan-mode',
  'ptc-mode',
])

// Auxiliary tasks have their own sources, so the agent-turn allowlist would
// discard the task itself. DSH auto-review wraps each history block in a
// source-less JSON message. Inspect only that envelope's provenance, never
// nested user text or body keywords.
export function filterAuxiliaryMessages(messages, purpose) {
  if (!Array.isArray(messages)) return messages
  const filtered = messages.filter(message => {
    if (AUXILIARY_HIDDEN_SOURCE_KINDS.has(message.source?.kind)) return false
    if (purpose !== 'auto-review' || message.source !== undefined || message.role !== 'user'
      || message.content?.length !== 1 || message.content[0]?.type !== 'text') return true
    const text = message.content[0].text
    if (typeof text !== 'string'
      || !(text.includes('runtime-context') || text.includes('codex-skills'))) return true
    try {
      const entry = JSON.parse(text)
      return !(entry?.kind === 'user-message' && entry.role === 'fact'
        && AUXILIARY_HIDDEN_SOURCE_KINDS.has(entry.source?.kind) && Array.isArray(entry.content))
    } catch {
      return true
    }
  })
  return purpose === 'timeline-report'
    ? convertTimelineReportMessages(filtered)
    : filtered
}

export function reorderTools(tools, order = CODEX_TOOL_ORDER) {
  if (!Array.isArray(tools) || tools.length === 0) return tools
  const rank = new Map(order.map((name, index) => [name, index]))
  return tools
    .filter((tool) => tool !== null && typeof tool === 'object' && typeof tool.name === 'string')
    .map((tool, index) => ({ tool, index }))
    .sort((left, right) => {
      const leftRank = rank.get(left.tool.name)
      const rightRank = rank.get(right.tool.name)
      if (leftRank === undefined && rightRank === undefined) return left.index - right.index
      if (leftRank === undefined) return 1
      if (rightRank === undefined) return -1
      return leftRank - rightRank || left.index - right.index
    })
    .map((entry) => entry.tool)
}

function assertCaptureNotSymlink(captureFile) {
  try {
    if (lstatSync(captureFile).isSymbolicLink()) throw new Error('captureFile must not be a symbolic link')
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
}

function appendCaptureText(captureFile, text) {
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | (fsConstants.O_NOFOLLOW ?? 0)
  const fd = openSync(captureFile, flags, 0o600)
  try {
    writeSync(fd, text)
  } finally {
    closeSync(fd)
  }
}

function recordCapture(captureFile, options, upstream) {
  if (!captureFile) return
  try {
    assertCaptureNotSymlink(captureFile)
    const directory = dirname(captureFile)
    const existed = existsSync(directory)
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    if (!existed) {
      try { chmodSync(directory, 0o700) } catch { /* best effort */ }
    }
    try {
      const stats = statSync(captureFile)
      try { chmodSync(captureFile, 0o600) } catch { /* best effort */ }
      if (stats.size >= 64 * 1024 * 1024) renameSync(captureFile, `${captureFile}.1`)
    } catch {
      // First write: no existing capture to rotate.
    }
    const record = {
      capturedAt: new Date().toISOString(),
      transport: 'chat-completions-forwarded',
      upstream,
      provider: options.provider,
      model: options.model,
      reasoningEffort: options.reasoningEffort,
      maxTokens: options.maxTokens,
      toolNames: (options.tools ?? []).map((tool) => tool.name),
      tools: options.tools,
      system: options.system,
      messages: options.messages,
    }
    appendCaptureText(captureFile, `${JSON.stringify(record)}\n`)
  } catch (error) {
    // Capture is diagnostic only; never fail a model call because of it.
    process.stderr.write(`codex-replica capture failed: ${error?.message ?? error}\n`)
  }
}

function reasoningEffortDefaulted(ctx, sessionId) {
  if (sessionId === undefined) return false
  try {
    const session = ctx.get?.('sessions')?.get?.(sessionId)
    return session?.requestHeader?.()?.adapterDefaults?.reasoningEffort === true
  } catch {
    return false
  }
}

/**
 * Create the forwarding adapter object accepted by ctx.llm.registerAdapter.
 * @param {any} ctx plugin context with the llm service
 * @param {{provider?: string, upstreamProvider?: string, displayName?: string, captureFile?: string}} [config]
 */
export function createCodexForwardingAdapter(ctx, config = {}) {
  const provider = config.provider || 'codex-replica'
  const upstream = config.upstreamProvider
  if (typeof upstream !== 'string' || upstream.trim().length === 0) {
    throw new Error('codex-replica: upstreamProvider is required')
  }
  if (upstream === provider) throw new Error('codex-replica: upstreamProvider must differ from provider')

  const adapter = {
    providerInfo(route) {
      return {
        id: route,
        name: config.displayName || 'Codex Replica',
      }
    },

    providerRetryPolicy() {
      return upstreamRetryPolicy(ctx, upstream)
    },

    imageRequestPricing() {
      return undefined
    },

    imageRequestTarget(_route, _model, image) {
      return {
        width: image.width,
        height: image.height,
        maxImageBytes: image.bytes,
        imageTargetBytes: image.bytes,
      }
    },

    async listModels(route) {
      // DSH validates that every catalog entry belongs to the queried route,
      // so re-brand upstream entries with this route's provider id.
      const models = await ctx.llm.listModels(upstream)
      const seen = new Set()
      const out = []
      for (const model of models ?? []) {
        const id = model?.id
        if (typeof id !== 'string' || id.length === 0 || seen.has(id)) continue
        if (!bindingModelAllowed(config, id)) continue
        seen.add(id)
        out.push({
          ...model,
          provider: route,
          id,
          name: model.name || id,
        })
      }
      return out
    },

    async resolveModel(route, model, signal) {
      if (!bindingModelAllowed(config, model)) {
        throw modelNotAllowedError(model)
      }
      const info = await ctx.llm.resolveModelInfo(upstream, model, signal)
      const desiredEffort = config.reasoningEffort || 'medium'
      const supportsEffort = info?.reasoning?.efforts?.some((effort) => effort.id === desiredEffort) === true
      const reasoning = info?.reasoning === undefined
        ? info?.reasoning
        : supportsEffort
          ? { ...info.reasoning, defaultEffort: desiredEffort }
          : info.reasoning
      return {
        ...info,
        ...(reasoning === undefined ? {} : { reasoning }),
        provider: route,
        id: model,
        name: info?.name ?? model,
      }
    },

    async prepareCall(route, model, signal) {
      const info = await this.resolveModel(route, model, signal)
      return {
        model: info,
        stream: (options) => this.stream(options),
      }
    },

    async *stream(options) {
      if (!bindingModelAllowed(config, options?.model)) {
        throw modelNotAllowedError(options?.model)
      }
      const auxiliary = isAuxiliaryRequestPurpose(options.purpose)
      const activeConfig = presetConfigOverrides(config, options?.sessionId)
      const reviewTurn = !auxiliary && isReviewTurnMessages(options.messages)
      let session
      if (!auxiliary) {
        try {
          session = options?.sessionId === undefined ? undefined : ctx.get?.('sessions')?.get?.(options.sessionId)
        } catch {
          session = undefined
        }
      }
      const sessionHeader = session?.header
      const isSubagent = !auxiliary && (sessionHeader?.origin === 'subagent'
        || (typeof sessionHeader?.delegationDepth === 'number' && sessionHeader.delegationDepth > 0))
      const spawnedSettings = auxiliary || options?.sessionId === undefined
        ? undefined
        : spawnedAgentSettings(options.sessionId)
      const roleFeatures = isSubagent ? spawnedSettings?.features : undefined
      const roleSkills = isSubagent ? spawnedSettings?.skills : undefined
      const roleDeveloperInstructions = isSubagent
        && typeof spawnedSettings?.developerInstructions === 'string'
        && spawnedSettings.developerInstructions.length > 0
        ? spawnedSettings.developerInstructions
        : undefined
      const childNoEnvironment = isSubagent
        && Array.isArray(spawnedSettings?.environmentIds)
        && !spawnedSettings.environmentIds.includes('local')
      const reviewModel = reviewTurn ? resolveReviewModel(activeConfig) : undefined
      let effectiveModel = options.model
      let effectiveEffort = options.reasoningEffort
      if (reviewModel !== undefined) {
        const defaulted = reasoningEffortDefaulted(ctx, options.sessionId)
        const catalogOptions = effectiveCatalogOptions(activeConfig)
        const reviewProfile = resolveReviewModelProfile(reviewModel, catalogOptions).profile
        const defaultEffort = reviewProfile?.defaultReasoningLevel ?? undefined
        const requestedEffort = defaulted ? undefined : options.reasoningEffort
        effectiveModel = reviewModel
        effectiveEffort = adjustReviewEffort({
          parentModel: options.model,
          reviewModel,
          effort: requestedEffort,
          defaulted,
          catalogOptions,
        }) ?? defaultEffort
      }
      const upstreamOptions = {
        ...options,
        provider: upstream,
        model: effectiveModel,
      }
      if (reviewModel !== undefined) {
        if (!bindingModelAllowed(config, reviewModel)) {
          throw modelNotAllowedError(reviewModel, 'reviewModel')
        }
        if (effectiveEffort === undefined) delete upstreamOptions.reasoningEffort
        else upstreamOptions.reasoningEffort = effectiveEffort
      }
      if (options.messages !== undefined) {
        let messages
        if (auxiliary) {
          messages = filterAuxiliaryMessages(options.messages, options.purpose)
        } else {
          // Keep the durable codex-skills catalog long enough to merge its
          // entries into the Codex skills instructions, but never forward the
          // internal catalog message as user input upstream.
          const withCatalog = filterCodexMessages(options.messages, { keepCodexSkills: true })
          const dshSkills = dshSkillsFromMessages(withCatalog)
          const forwarded = filterCodexMessages(withCatalog)
          messages = forwarded
          if (options.sessionId !== undefined && Array.isArray(withCatalog)) {
            try {
              const cwd = resolveWorkspaceCwd(ctx, session, undefined)
              const policy = resolvePolicy(ctx, session, cwd)
              const blocks = []
              if (roleDeveloperInstructions !== undefined) blocks.push(roleDeveloperInstructions)
              const skillsSuppressed = roleSkills?.includeInstructions === false
              const skills = skillsSuppressed
                ? ''
                : typeof config.skillsInstructions === 'string'
                  ? config.skillsInstructions
                  : config.skillsInstructions === true
                    ? buildSkillsInstructions(config.codexHome || process.env.CODEX_HOME || join(homedir(), '.codex'), true, dshSkills, {
                      cwd,
                      trustProject: config.hooksTrustProject === true || activeConfig.hooksTrustProject === true,
                      requirementsLayers: activeConfig.requirementsLayers ?? config.requirementsLayers,
                      requirementsPath: activeConfig.requirementsPath ?? config.requirementsPath,
                      disabledSkillNames: roleSkills?.disabledNames,
                      disabledSkillPaths: roleSkills?.disabledPaths,
                      disableBundledSkills: roleSkills?.bundledEnabled === false ? true : undefined,
                      skillReadTool: 'skills__read',
                      skillListTool: 'skills__list',
                    })
                    : ''
              if (skills.trim().length > 0) blocks.push(skills)
              const mcpInstructions = forwardMcpInstructions(options.sessionId)
              if (mcpInstructions !== undefined) blocks.push(mcpInstructions)
              let permissionPolicy = reviewTurn ? { ...policy, approval: 'never' } : policy
              if (childNoEnvironment) {
                permissionPolicy = {
                  ...policy,
                  approval: permissionPolicy.approval ?? 'never',
                  workspaceRoot: undefined,
                  additionalWritableRoots: [],
                }
              }
              blocks.push(`<permissions instructions>\n${permissionTextFor(permissionPolicy)}\n</permissions instructions>`)
              if (childNoEnvironment) {
                let timezone
                try {
                  timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Etc/UTC'
                } catch {
                  timezone = 'Etc/UTC'
                }
                const currentDate = new Date().toISOString().slice(0, 10)
                blocks.push([
                  '<environment_context>',
                  '  <environments>',
                  '    <environment id="local" status="unavailable" />',
                  '  </environments>',
                  `  <current_date>${currentDate}</current_date>`,
                  `  <timezone>${timezone}</timezone>`,
                  '</environment_context>',
                ].join('\n'))
              }
              // Forwarding sends flat tools without tool_search/namespaces, so
              // do not advertise deferred tool namespaces to the upstream model.
              messages = appendForwardContext(forwarded, blocks.join('\n\n'))
            } catch {
              // Legacy forwarding is best-effort; keep forwarded messages unchanged on failure.
              messages = forwarded
            }
          }
        }
        upstreamOptions.messages = messages
      }
      if (auxiliary) {
        delete upstreamOptions.tools
        delete upstreamOptions.toolHistory
      } else if (options.tools !== undefined) {
        const toolAllowed = (tool) => {
          if (RLITE_ONLY_TOOLS.has(tool?.name)) return false
          if (reviewTurn && REVIEW_BLOCKED_TOOLS.has(tool?.name)) return false
          if (isSubagent && SUBAGENT_BLOCKED_TOOLS.has(tool?.name)) return false
          if (roleFeatures?.shell_tool === false && (tool?.name === 'exec_command' || tool?.name === 'write_stdin')) return false
          if (roleFeatures?.request_permissions_tool === false && tool?.name === 'request_permissions') return false
          return true
        }
        const reordered = reorderTools(options.tools)
        upstreamOptions.tools = Array.isArray(reordered) ? reordered.filter(toolAllowed) : reordered
        if (options.toolHistory !== undefined && options.toolHistory !== null
          && typeof options.toolHistory === 'object' && Array.isArray(options.toolHistory.tools)) {
          upstreamOptions.toolHistory = {
            ...options.toolHistory,
            tools: options.toolHistory.tools.filter(toolAllowed),
          }
        }
      }
      recordCapture(config.captureFile, upstreamOptions, upstream)
      yield* ctx.llm.stream(upstreamOptions)
    },
  }
  return adapter
}

function upstreamRetryPolicy(ctx, upstream) {
  try {
    return typeof ctx?.llm?.providerRetryPolicy === 'function'
      ? ctx.llm.providerRetryPolicy(upstream)
      : undefined
  } catch {
    // Upstream registration may not be present during early composition.
    return undefined
  }
}

export function registerCodexProvider(ctx, config = {}) {
  const provider = config.provider || 'codex-replica'
  const adapter = createCodexForwardingAdapter(ctx, { ...config, provider })
  return ctx.llm.registerAdapter([provider], adapter)
}
