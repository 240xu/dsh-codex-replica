// Codex preset-layer slash command overrides.
//
// These commands are registered once in the preset's command layer so they
// shadow the host's global command definitions only inside the Codex preset.
// They mirror official Codex's slash-command names and descriptions without
// touching the host or other presets.

import { randomUUID } from 'node:crypto'
import { registerModeCommands } from './modes.js'

const USER_GOAL_MAX_OBJECTIVE_BYTES = 700
const GOAL_USAGE = 'Usage: /goal [<objective>|clear|edit <objective>|pause|resume]'
const PERMISSION_USAGE = 'Usage: /permissions [read-only|workspace-write|full-access]'

const PERMISSION_ALIASES = Object.freeze({
  'read-only': 'read-only',
  readonly: 'read-only',
  'workspace-write': 'workspace-write',
  auto: 'workspace-write',
  default: 'workspace-write',
  'full-access': 'danger-full-access',
  'danger-full-access': 'danger-full-access',
  yolo: 'danger-full-access',
})

const PERMISSION_LABELS = Object.freeze({
  'read-only': 'Read Only',
  'workspace-write': 'Workspace Write',
  'danger-full-access': 'Full Access',
})

export function userGoalContextText({ objective, status, clear = false } = {}) {
  if (clear === true) {
    return '<codex_internal_context source="user_goal">\nUser cleared the goal.\n</codex_internal_context>'
  }
  let body = '\n'
  if (typeof objective === 'string') {
    const serialized = JSON.stringify(objective)
    if (Buffer.byteLength(serialized, 'utf8') <= USER_GOAL_MAX_OBJECTIVE_BYTES) {
      body += `User set the goal: ${serialized}\n`
    } else {
      body += 'User set the goal: [objective omitted; exceeds the evidence limit].\n'
    }
  }
  if (typeof status === 'string') {
    body += `User set goal status: ${JSON.stringify(status)}.\n`
  }
  return `<codex_internal_context source="user_goal">${body}</codex_internal_context>`
}

function goalRef(goal) {
  return { id: goal.id, revision: goal.revision }
}

function goalStatusForPhase(phase) {
  if (phase === 'paused' || phase === 'blocked' || phase === 'complete') return phase
  return 'active'
}

function phaseLabel(phase) {
  if (phase === 'active' || phase === 'paused' || phase === 'blocked' || phase === 'complete') return phase
  return String(phase ?? 'active')
}

function goalCommandHint(goal) {
  if (goal.phase === 'active') {
    return goal.activation === 'disarmed'
      ? '/goal edit <objective>, /goal resume, /goal clear'
      : '/goal edit <objective>, /goal pause, /goal clear'
  }
  if (goal.phase === 'paused' || goal.phase === 'blocked') {
    return '/goal edit <objective>, /goal resume, /goal clear'
  }
  if (goal.phase === 'complete') return '/goal <objective>, /goal clear'
  return '/goal edit <objective>, /goal clear'
}

function renderGoalGoal(title, goal) {
  const blocker = goal.phase === 'blocked' && goal.blockedReason !== undefined
    ? [`Blocker: ${goal.blockedReason.code ?? 'blocked'}: ${goal.blockedReason.message ?? ''}`]
    : []
  return {
    kind: 'success',
    text: [
      title,
      `Status: ${phaseLabel(goal.phase)}`,
      ...blocker,
      `Objective: ${goal.objective}`,
      ...(goal.roundsStarted !== undefined && goal.maxGoalRounds !== undefined
        ? [`Rounds: ${goal.roundsStarted}/${goal.maxGoalRounds}`]
        : []),
      ...(goal.activation !== undefined ? [`Activation: ${goal.activation}`] : []),
      '',
      `Commands: ${goalCommandHint(goal)}`,
    ].join('\n'),
  }
}

function parseGoalCommand(rawInput) {
  const input = String(rawInput ?? '').trim()
  if (input.length === 0) return { kind: 'show' }
  const control = input.toLowerCase()
  if (control === 'clear') return { kind: 'clear' }
  if (control === 'pause') return { kind: 'pause' }
  if (control === 'resume') return { kind: 'resume' }
  if (control === 'edit') return { kind: 'invalid-edit' }
  if (/^edit(?=\s)/iu.test(input)) return { kind: 'edit', objective: input.slice(4).trim() }
  return { kind: 'create', objective: input }
}

function appendUserGoalMessage(agent, text) {
  const message = {
    id: randomUUID(),
    role: 'user',
    source: { kind: 'codex-user-goal', form: 'notice' },
    content: [{ type: 'text', text }],
  }
  try {
    if (typeof agent?.session?.append === 'function') {
      agent.session.append('user/message', message, { surfaceOp: 'append' })
      return message
    }
  } catch {
    // Fall through to the agent input seams.
  }
  try {
    if (typeof agent?.inject === 'function') {
      agent.inject(message)
      return message
    }
  } catch {
    // Fall through to steering.
  }
  try {
    if (typeof agent?.steer === 'function') {
      agent.steer(message)
      return message
    }
  } catch {
    // Best effort on adapters without a message seam.
  }
  return message
}

function submitGoalAttachments(agent, attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return
  try {
    agent?.followup?.({
      id: randomUUID(),
      role: 'user',
      source: { kind: 'user' },
      content: [...attachments, { type: 'text', text: 'Reference attachments for the goal objective.' }],
    })
  } catch {
    // Attachment delivery is best effort.
  }
}

function goalsServiceFor(ctx) {
  try {
    return ctx?.get?.('goals') ?? ctx?.goals
  } catch {
    return ctx?.goals
  }
}

function executeGoalCommand(ctx, invocation) {
  const command = parseGoalCommand(invocation?.rawInput)
  const attachments = Array.isArray(invocation?.attachments) ? invocation.attachments : []
  if (attachments.length > 0 && command.kind !== 'create' && command.kind !== 'edit') {
    return {
      kind: 'error',
      text: 'Attachments only accompany a goal objective: /goal <objective> or /goal edit <objective>.',
    }
  }
  if (command.kind === 'invalid-edit') {
    return {
      kind: 'error',
      text: `Goal editing requires a replacement objective.\n${GOAL_USAGE}`,
    }
  }
  const goals = goalsServiceFor(ctx)
  const agent = invocation?.agent
  if (goals === undefined || agent === undefined) {
    return { kind: 'error', text: 'Goal service is unavailable in this session.' }
  }
  try {
    const current = goals.get(agent)
    switch (command.kind) {
      case 'show':
        return current === undefined
          ? { kind: 'success', text: `No goal is currently set.\n${GOAL_USAGE}` }
          : renderGoalGoal('Goal', current)
      case 'create': {
        if (current !== undefined && current.phase !== 'complete') {
          goals.clear(agent, goalRef(current))
        }
        const created = goals.create(agent, { objective: command.objective })
        submitGoalAttachments(agent, attachments)
        appendUserGoalMessage(agent, userGoalContextText({
          objective: created.objective,
          status: goalStatusForPhase(created.phase),
        }))
        return renderGoalGoal(current !== undefined && current.phase !== 'complete' ? 'Goal replaced' : 'Goal created', created)
      }
      case 'edit': {
        if (current === undefined) {
          return { kind: 'error', text: `No goal is currently set; /goal edit requires one. ${GOAL_USAGE}` }
        }
        let view
        if (current.phase === 'complete') {
          view = goals.create(agent, { objective: command.objective })
        } else {
          view = goals.edit(agent, goalRef(current), { objective: command.objective })
        }
        submitGoalAttachments(agent, attachments)
        appendUserGoalMessage(agent, userGoalContextText({
          objective: view.objective,
          status: goalStatusForPhase(view.phase),
        }))
        return renderGoalGoal(current.phase === 'complete' ? 'Goal created' : 'Goal updated', view)
      }
      case 'pause': {
        if (current === undefined) {
          return { kind: 'error', text: `No goal is currently set; /goal pause requires one. ${GOAL_USAGE}` }
        }
        const paused = goals.pause(agent, goalRef(current))
        appendUserGoalMessage(agent, userGoalContextText({
          status: goalStatusForPhase(paused.phase),
        }))
        return renderGoalGoal('Goal paused', paused)
      }
      case 'resume': {
        if (current === undefined) {
          return { kind: 'error', text: `No goal is currently set; /goal resume requires one. ${GOAL_USAGE}` }
        }
        const resumed = goals.resume(agent, goalRef(current))
        appendUserGoalMessage(agent, userGoalContextText({
          status: goalStatusForPhase(resumed.phase),
        }))
        return renderGoalGoal('Goal resumed', resumed)
      }
      case 'clear': {
        if (current === undefined) return { kind: 'success', text: 'No goal to clear.' }
        goals.clear(agent, goalRef(current))
        appendUserGoalMessage(agent, userGoalContextText({ clear: true }))
        return { kind: 'success', text: 'Goal cleared.' }
      }
      default:
        return { kind: 'error', text: GOAL_USAGE }
    }
  } catch (error) {
    return {
      kind: 'error',
      text: error?.message ?? String(error),
    }
  }
}

export function registerGoalCommand(ctx) {
  const commands = ctx.commands ?? ctx.get?.('commands')
  if (commands === undefined) return
  const entry = {
    definitionId: '@local/dsh-codex-replica/goal',
    name: 'goal',
    description: 'set or view the goal for a long-running task',
    input: { hint: '[<objective>|clear|edit <objective>|pause|resume]', attachments: true },
    handler: (invocation) => executeGoalCommand(ctx, invocation),
  }
  if (typeof ctx.effect === 'function') ctx.effect(() => commands.register(entry), 'codex preset goal command')
  else commands.register(entry)
}

function currentPermissionMode(ctx, session) {
  try {
    const resolved = ctx?.get?.('sandboxPolicy')?.resolve?.({ session })
    if (typeof resolved?.mode === 'string') return resolved.mode
  } catch {
    // Fall through to the preset service / session events.
  }
  try {
    const presets = ctx?.get?.('permissionPresets')
    const current = presets?.current?.(session)
    if (typeof current === 'string' && current !== 'custom') {
      const spec = presets?.presets?.[current]
      if (typeof spec?.sandbox === 'string') return spec.sandbox
    }
  } catch {
    // Fall through to the session log.
  }
  try {
    const events = session?.snapshotEvents?.() ?? []
    for (let index = events.length - 1; index >= 0; index -= 1) {
      if (events[index]?.type === 'sandbox/mode' && typeof events[index]?.data?.mode === 'string') {
        return events[index].data.mode
      }
    }
  } catch {
    // Unknown current mode.
  }
  return undefined
}

function matchingPresetName(permissionPresets, mode) {
  if (permissionPresets === undefined || permissionPresets === null) return undefined
  const presets = permissionPresets.presets
  if (presets !== null && typeof presets === 'object' && !Array.isArray(presets)) {
    for (const [name, spec] of Object.entries(presets)) {
      if (spec?.sandbox === mode) return name
    }
  }
  let names = []
  try {
    if (Array.isArray(permissionPresets.names)) names = [...permissionPresets.names]
    else if (typeof permissionPresets.names?.[Symbol.iterator] === 'function') names = [...permissionPresets.names]
  } catch {
    names = []
  }
  if (names.length === 0 && typeof permissionPresets.list === 'function') {
    try {
      const listed = permissionPresets.list()
      if (Array.isArray(listed)) names = listed.map((entry) => (typeof entry === 'string' ? entry : entry?.name ?? entry?.value))
        .filter((name) => typeof name === 'string' && name.length > 0)
    } catch {
      names = []
    }
  }
  for (const name of names) {
    try {
      const spec = permissionPresets.resolve?.(name)
      if (spec?.sandbox === mode) return name
    } catch {
      // Skip unknown preset names.
    }
  }
  return undefined
}

function executePermissionsCommand(ctx, invocation) {
  const session = invocation?.agent?.session
  const raw = String(invocation?.rawInput ?? '').trim().toLowerCase()
  if (session === undefined) return { kind: 'error', text: 'Permissions require a live session.' }
  if (raw.length === 0) {
    const mode = currentPermissionMode(ctx, session)
    const label = mode === undefined ? 'unknown' : (PERMISSION_LABELS[mode] ?? mode)
    return {
      kind: 'success',
      text: [
        `Current permissions: ${label} (${mode ?? 'unknown'})`,
        'Options:',
        '- read-only: Read workspace files, with approval required for edits or internet access',
        '- workspace-write: Write inside the workspace and permitted temporary directories; wider retries require approval',
        '- full-access: Full access without approval prompts',
      ].join('\n'),
    }
  }
  const targetMode = PERMISSION_ALIASES[raw]
  if (targetMode === undefined) {
    return { kind: 'error', text: `Unknown permission mode "${raw}". ${PERMISSION_USAGE}` }
  }
  let permissionPresets
  try {
    permissionPresets = ctx?.get?.('permissionPresets')
  } catch {
    permissionPresets = undefined
  }
  const desiredApproval = targetMode === 'danger-full-access' ? 'never' : 'ask'
  const matched = matchingPresetName(permissionPresets, targetMode)
  try {
    if (matched !== undefined && typeof permissionPresets?.set === 'function') {
      permissionPresets.set(session, matched)
      const spec = permissionPresets.presets?.[matched]
      if (spec?.approval !== desiredApproval && typeof session.append === 'function') {
        session.append('approval/policy', { policy: desiredApproval })
      }
    } else {
      if (typeof session.append !== 'function') {
        return { kind: 'error', text: 'This session cannot switch permissions.' }
      }
      session.append('sandbox/mode', { mode: targetMode })
      session.append('approval/policy', { policy: desiredApproval })
    }
  } catch (error) {
    return { kind: 'error', text: error?.message ?? String(error) }
  }
  const label = PERMISSION_LABELS[targetMode] ?? targetMode
  return {
    kind: 'success',
    text: `Permissions updated to ${label} (${targetMode}, approval ${desiredApproval}).`,
  }
}

export function registerPermissionsCommand(ctx) {
  const commands = ctx.commands ?? ctx.get?.('commands')
  if (commands === undefined) return
  const entry = {
    definitionId: '@local/dsh-codex-replica/permissions',
    name: 'permissions',
    description: 'choose what Codex is allowed to do',
    input: { hint: '[read-only|workspace-write|full-access]', attachments: false },
    handler: (invocation) => executePermissionsCommand(ctx, invocation),
  }
  if (typeof ctx.effect === 'function') ctx.effect(() => commands.register(entry), 'codex preset permissions command')
  else commands.register(entry)
}

export function registerCodexCommands(ctx, state, options = {}) {
  registerModeCommands(ctx, state, options)
  registerGoalCommand(ctx)
  registerPermissionsCommand(ctx)
}
