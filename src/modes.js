// Codex collaboration-mode context (Plan / Default).
//
// DSH's own plan mode injects a system-prompt section, which the Codex
// persona's `complete: true` suppresses. This plugin instead injects the
// Codex collaboration-mode developer message as a durable user-role context
// message with a dedicated source kind; the Responses transport lifts it to
// a developer item, matching Codex's `<collaboration_mode>...</collaboration_mode>`
// fragment.

import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import {
  REVIEW_INTERRUPTED_TEXT,
  isEmptyReviewModel,
  parseReviewInput,
  reviewRequestMessageForTarget,
} from './review.js'
import { getConfiguredReviewModel, resolveAgentProvider } from './preset-config.js'

const PLAN_TEXT = readFileSync(
  fileURLToPath(new URL('../assets/gpt-5.5/collaboration/plan.md', import.meta.url)),
  'utf8',
)
const DEFAULT_TEXT = readFileSync(
  fileURLToPath(new URL('../assets/gpt-5.5/collaboration/default.md', import.meta.url)),
  'utf8',
)
const REVIEW_TEXT = readFileSync(
  fileURLToPath(new URL('../assets/gpt-5.5/review/rubric.md', import.meta.url)),
  'utf8',
)

export { REVIEW_UNCOMMITTED_PROMPT, reviewRequestMessage } from './review.js'

export function reviewRubricText() {
  return REVIEW_TEXT
}

// Port of Codex's `without_update_plan_instructions`: when update_plan is
// disabled (the gpt-5.5 profile default), Codex removes checklist-tool
// guidance from Codex-owned collaboration-mode instructions.
export function withoutUpdatePlanInstructions(instructions) {
  const lines = instructions.split(/(?<=\n)/)
  const rendered = []
  let index = 0
  const isSectionStart = (line) => line.startsWith('# ') || line.startsWith('## ')
  while (index < lines.length) {
    const line = lines[index].trimEnd()
    if (['## Planning', '## `update_plan`', '## Plan tool', '## Plan Mode vs update_plan tool'].includes(line)) {
      let end = index + 1
      while (end < lines.length && !isSectionStart(lines[end])) end += 1
      const isChecklistSection = line !== '## Planning'
        || lines.slice(index, end).some((candidate) =>
          candidate.startsWith('You have access to an `update_plan` tool')
          || candidate.startsWith('When `update_plan` is available, follow this section'))
      if (isChecklistSection) {
        index = end
        continue
      }
    }
    if (line === 'Progress visibility:'
      && lines[index + 1]?.startsWith('If update_plan is available')) {
      index += 2
      if (lines[index] !== undefined && lines[index].trim() === '') index += 1
      continue
    }
    if (line.startsWith('- Use the plan tool ')
      || line.startsWith('- If you create a checklist or task list,')) {
      index += 1
      while (index < lines.length
        && (lines[index].startsWith(' ') || lines[index].startsWith('\t'))) {
        index += 1
      }
      continue
    }
    rendered.push(lines[index])
    index += 1
  }
  return rendered.join('')
}

export function collaborationModeText(mode, options = {}) {
  const updatePlanEnabled = options.updatePlanEnabled === true
  if (mode === 'plan') {
    return updatePlanEnabled ? PLAN_TEXT : withoutUpdatePlanInstructions(PLAN_TEXT)
  }
  if (mode === 'default') {
    return updatePlanEnabled ? DEFAULT_TEXT : withoutUpdatePlanInstructions(DEFAULT_TEXT)
  }
  return ''
}

export function collaborationModeMessage(mode, options = {}) {
  const text = collaborationModeText(mode, options)
  if (!text) return undefined
  return {
    role: 'user',
    source: { kind: 'codex-mode', form: 'instructions' },
    content: [{ type: 'text', text: `<collaboration_mode>${text}</collaboration_mode>` }],
  }
}

export function modeFromSession(agent) {
  try {
    const events = agent?.session?.snapshotEvents?.() ?? []
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index]
      if (event?.type !== 'user/message') continue
      if (event.data?.source?.kind !== 'codex-mode') continue
      const content = event.data?.content ?? []
      const text = content
        .filter((part) => part?.type === 'text')
        .map((part) => part.text)
        .join('')
      if (!text.includes('<collaboration_mode>')) return undefined
      return text.includes('# Plan Mode (Conversational)') ? 'plan' : 'default'
    }
  } catch {
    // Session history is best-effort; fall back to the default mode.
  }
  return undefined
}

export function resolveMode(agent, state) {
  const key = String(agent?.id ?? agent?.session?.id ?? '')
  if (state?.modes?.has(key)) return state.modes.get(key)
  const persisted = modeFromSession(agent)
  if (persisted !== undefined) {
    state?.modes?.set(key, persisted)
    return persisted
  }
  return 'default'
}

/**
 * Register Codex mode commands when DSH's command service is composed.
 * @param {any} ctx plugin context
 * @param {{mode: string, lastInjected?: string}} state shared with the context plugin
 * @param {{resolveCwd?: (agent: any, signal?: AbortSignal) => Promise<string|undefined>}} [options]
 */
export function registerModeCommands(ctx, state, options = {}) {
  const commands = ctx.commands ?? ctx.get?.('commands')
  if (commands === undefined) return
  const define = (name, description, mode, text) => ({
    definitionId: `@local/dsh-codex-replica/mode-${name}`,
    name,
    description,
    handler: (invocation) => {
      const agentId = invocation.agent?.id
      if (agentId !== undefined) state.modes.set(String(agentId), mode)
      return { kind: 'success', text }
    },
  })
  const entries = [
    define('codex-plan', 'Switch the Codex preset to Plan mode', 'plan', 'Codex Plan mode selected; applies from the next step.'),
    define('codex-default', 'Switch the Codex preset to Default mode', 'default', 'Codex Default mode selected; applies from the next step.'),
  ]
  // DSH adapters (including the SDK JSON-RPC server) only dispatch the
  // first-party built-in command identities. Register `plan` under the
  // built-in plan-mode definition id so `/plan` and `/plan off` work through
  // those adapters as well as the Web composer.
  entries.push({
    definitionId: '@deepseek-ai/dsh-plan-mode',
    name: 'plan',
    description: 'Enter or leave Codex Plan mode',
    input: { hint: '[off|message]' },
    handler: (invocation) => {
      const agentId = invocation.agent?.id
      const message = String(invocation.rawInput ?? '').trim()
      if (message === 'off') {
        if (agentId !== undefined) state.modes.set(String(agentId), 'default')
        return { kind: 'success', text: 'Codex Default mode selected; applies from the next step.' }
      }
      if (agentId !== undefined) state.modes.set(String(agentId), 'plan')
      if (message.length > 0) {
        invocation.agent?.steer?.({
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: message }],
          id: randomUUID(),
        })
      }
      return { kind: 'success', text: 'Codex Plan mode selected; applies from the next step.' }
    },
  })
  entries.push({
    definitionId: '@local/dsh-codex-replica/mode-codex-review',
    name: 'codex-review',
    description: 'Review code changes using Codex review mode',
    input: { hint: '[--uncommitted | --base <branch> | --commit <sha> [--title <title>] | <instructions>]', attachments: false },
    handler: async (invocation) => {
      try {
        const rawInput = invocation.rawInput ?? ''
        const target = parseReviewInput(rawInput)
        let cwd
        if (target.kind === 'base') {
          try {
            const resolved = await options.resolveCwd?.(invocation.agent, invocation.signal)
            if (typeof resolved === 'string' && resolved.length > 0) cwd = resolved
          } catch {
            // Fall back to the durable session cwd below.
          }
          if (cwd === undefined) {
            const headerCwd = invocation.agent?.session?.header?.cwd
            cwd = typeof headerCwd === 'string' && headerCwd.length > 0 ? headerCwd : process.cwd()
          }
        }
        const message = reviewRequestMessageForTarget(target, cwd === undefined ? {} : { cwd })
        if (isEmptyReviewModel(getConfiguredReviewModel(
          resolveAgentProvider(invocation.agent, invocation.modelSelection),
        ))) {
          return { kind: 'success', text: REVIEW_INTERRUPTED_TEXT }
        }
        invocation.agent?.followup?.({
          ...message,
          id: `codex-review-${Date.now()}`,
        })
        return { kind: 'success', text: 'Codex review request submitted; it applies to this one-off turn.' }
      } catch (error) {
        return { kind: 'error', text: error?.message ?? String(error) }
      }
    },
  })
  for (const entry of entries) {
    ctx.effect(() => commands.register(entry), `codex mode ${entry.name}`)
  }
}
