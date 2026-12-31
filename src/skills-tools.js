// Codex-style `skills.list` / `skills.read` adapter over DSH's ctx.skills
// registry. These tools are model-visible only when the Codex skills catalog
// contains pathless (package) skills; the Classic/RLite transport enforces
// that visibility, while core host services own execution and approvals.

import { realpathSync } from 'node:fs'
import { lstat, open, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { renderCodeModeSignature } from './all-tools.js'
import { allocateSkillHandles, discoverHostSkills, escapePromptText, unescapePromptText } from './skills-discovery.js'
import { parentModelFromAgent } from './agent-models.js'
import { isCodeModeNestedCall } from './code-mode-call-context.js'
import { profileFor } from './model-profiles.js'
import { spawnedAgentSettings } from './multi-agent-runtime.js'
import { skillUsableOnLookupHost, withSkillHostLookup } from './skill-host-lookup.js'
import {
  hostListCursorFingerprint,
  hostReadCursorFingerprint,
  hostReadLocator,
  listedName,
  takeUtf8BytesAtCharBoundary,
  truncateSkillDescription,
} from './skills-host-hash.js'

const PAGE_SKILLS = 20
const MAX_RESOURCE_BYTES = 1024 * 1024
const MAX_SKILL_RESPONSE_BYTES = 512 * 1024
const MAX_HANDLE_BYTES = 2048
const HOST_LIST_SCOPE_RANK = Object.freeze({ Repo: 0, User: 1, System: 2, Admin: 3 })

function jsonOutput(schema) {
  return {
    schema,
    render: (_args, value) => [{
      type: 'text',
      text: typeof value === 'string' ? value : JSON.stringify(value ?? null),
    }],
  }
}

const AUTHORITY_SCHEMA = {
  oneOf: [
    {
      type: 'object',
      properties: { kind: { type: 'string', enum: ['host'] } },
      required: ['kind'],
      additionalProperties: false,
    },
    {
      type: 'object',
      properties: { kind: { type: 'string', enum: ['cloud'] } },
      required: ['kind'],
      additionalProperties: false,
    },
    {
      type: 'object',
      properties: { id: { type: 'string' }, kind: { type: 'string', enum: ['executor'] } },
      required: ['id', 'kind'],
      additionalProperties: false,
    },
  ],
}

const LIST_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    authority: {
      anyOf: [
        {
          oneOf: [{
            type: 'object',
            properties: { kind: { type: 'string', enum: ['host'] } },
            required: ['kind'],
            additionalProperties: false,
          }],
        },
        {
          oneOf: [
            {
              type: 'object',
              properties: { kind: { type: 'string', enum: ['cloud'] } },
              required: ['kind'],
              additionalProperties: false,
            },
            {
              type: 'object',
              properties: { kind: { type: 'string', enum: ['executor'] } },
              required: ['kind'],
              additionalProperties: false,
            },
          ],
        },
      ],
    },
    cursor: { type: 'string' },
    plugin: { type: 'string' },
  },
  additionalProperties: false,
}

const READ_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    cursor: { type: 'string' },
    package: { type: 'string' },
    resource: { type: 'string' },
    source: {
      oneOf: [
        {
          type: 'object',
          properties: { kind: { type: 'string', enum: ['cloud'] } },
          required: ['kind'],
          additionalProperties: false,
        },
        {
          type: 'object',
          properties: {
            environment_id: { type: 'string' },
            kind: { type: 'string', enum: ['executor'] },
          },
          required: ['environment_id', 'kind'],
          additionalProperties: false,
        },
      ],
    },
  },
  required: ['package'],
}

// DSH's enforced output-schema subset has no `type: ["string", "null"]`; a
// oneOf renders identically through Code Mode's TypeScript declaration
// renderer while validating the canonical JSON value returned by execute().
const NULLABLE_STRING_SCHEMA = {
  oneOf: [{ type: 'string' }, { type: 'null' }],
}

const LIST_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    next_cursor: NULLABLE_STRING_SCHEMA,
    skills: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          authority: AUTHORITY_SCHEMA,
          description: { type: 'string' },
          main_resource: { type: 'string' },
          name: { type: 'string' },
          package: { type: 'string' },
        },
        required: ['authority', 'description', 'main_resource', 'name', 'package'],
        additionalProperties: false,
      },
    },
    warnings: { type: 'array', items: { type: 'string' } },
  },
  required: ['skills', 'warnings'],
  additionalProperties: false,
}

const READ_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    contents: { type: 'string' },
    installations: {
      type: 'array',
      items: {
        oneOf: [
          {
            type: 'object',
            properties: { package: { type: 'string' }, resource: { type: 'string' } },
            required: ['package', 'resource'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: { environment_id: { type: 'string' }, skill_root: { type: 'string' } },
            required: ['environment_id', 'skill_root'],
            additionalProperties: false,
          },
        ],
      },
    },
    installations_truncated: { type: 'boolean' },
    next_cursor: NULLABLE_STRING_SCHEMA,
    resource: { type: 'string' },
    skill_root: NULLABLE_STRING_SCHEMA,
  },
  required: ['contents', 'resource'],
  additionalProperties: false,
}

const SKILLS_LIST_DESCRIPTION = 'List skills, optionally filtered by plugin name or authority. Returns each skill\'s authority, package, and main_resource. Pass the package to skills.read, and pass next_cursor back as cursor to continue.'
const SKILLS_READ_DESCRIPTION = 'Read a skill\'s instructions by passing its name as `package`. Cloud and executor skills also accept package IDs and aliases. To read a supporting file, also pass its relative path as `resource`.'

function cleanDescription(value) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return truncateSkillDescription(text)
}

function compareBytes(left, right) {
  return Buffer.compare(Buffer.from(String(left), 'utf8'), Buffer.from(String(right), 'utf8'))
}

function sortHostSkillsForList(skills) {
  return [...skills].sort((left, right) => {
    const rankLeft = HOST_LIST_SCOPE_RANK[left.scope] ?? 4
    const rankRight = HOST_LIST_SCOPE_RANK[right.scope] ?? 4
    if (rankLeft !== rankRight) return rankLeft - rankRight
    const byName = compareBytes(left.name, right.name)
    if (byName !== 0) return byName
    return compareBytes(left.canonicalPath, right.canonicalPath)
  })
}

function validHostHandle(value) {
  return typeof value === 'string' && value.length > 0
    && Buffer.byteLength(value, 'utf8') <= MAX_HANDLE_BYTES
    && !/\p{Cc}/u.test(value)
}

function hostHandleError(name) {
  return new Error(`${name} must be non-empty, contain no control characters, and be at most ${MAX_HANDLE_BYTES} bytes`)
}

function serializedLength(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function agentModel(agent) {
  let model = parentModelFromAgent(agent)
  if (typeof model === 'string' && model.length > 0) return model
  try {
    model = agent?.session?.requestHeader?.()?.config?.model
  } catch {
    model = undefined
  }
  if (typeof model === 'string' && model.length > 0) return model
  try {
    model = agent?.model?.current?.()?.model
  } catch {
    model = undefined
  }
  return typeof model === 'string' && model.length > 0 ? model : undefined
}

// Official `with_serialization_allowance` multiplies the model's truncation
// policy by 1.2 before converting tokens to bytes (4 bytes per token).
function serializationAllowanceByteBudget(profile) {
  const policy = profile?.truncationPolicy
  const limit = policy !== null && typeof policy === 'object'
    && typeof policy.limit === 'number' && Number.isFinite(policy.limit) && policy.limit > 0
    ? Math.floor(policy.limit)
    : 10000
  const allowed = Math.ceil(limit * 1.2)
  return policy?.mode === 'tokens' ? allowed * 4 : allowed
}

function skillResponseByteBudget(exec) {
  const rawRequested = exec?.responseByteBudget
  const requested = Number(rawRequested)
  const hasRequested = rawRequested !== undefined && Number.isFinite(requested) && requested > 0
  let budget = MAX_SKILL_RESPONSE_BYTES
  const nested = exec?.parent !== undefined || isCodeModeNestedCall()
  if (!nested) {
    const model = agentModel(exec?.agent)
    if (model !== undefined) {
      budget = Math.min(MAX_SKILL_RESPONSE_BYTES, serializationAllowanceByteBudget(profileFor(model)))
    }
  }
  if (hasRequested) budget = Math.min(budget, Math.floor(requested))
  return budget
}

function boundedListWarnings(warnings) {
  return (Array.isArray(warnings) ? warnings : [])
    .slice(0, 4)
    .map((warning) => takeUtf8BytesAtCharBoundary(String(warning), 256))
}

function hexFingerprintMatches(value, expected) {
  if (typeof value !== 'string' || !/^[0-9a-fA-F]+$/.test(value)) return false
  try {
    const parsed = BigInt(`0x${value}`)
    return parsed <= 0xffffffffffffffffn && parsed === BigInt(`0x${expected}`)
  } catch {
    return false
  }
}

function parseUsize(value) {
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) return undefined
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 0) return undefined
  return parsed
}

function isUtf8Boundary(buffer, index) {
  if (index === 0 || index === buffer.length) return true
  if (index < 0 || index > buffer.length) return false
  return (buffer[index] & 0xc0) !== 0x80
}

function floorUtf8Boundary(buffer, index) {
  let position = Math.min(Math.max(index, 0), buffer.length)
  while (position > 0 && position < buffer.length && !isUtf8Boundary(buffer, position)) {
    position -= 1
  }
  return position
}

function ceilUtf8Boundary(buffer, index) {
  let position = Math.min(Math.max(index, 0), buffer.length)
  while (position < buffer.length && !isUtf8Boundary(buffer, position)) {
    position += 1
  }
  return position
}

function hostReadResponse({ resource, contentsBuffer, start, end, skillRoot, nextCursor }) {
  return {
    resource,
    contents: contentsBuffer.subarray(start, end).toString('utf8'),
    ...(skillRoot === undefined ? {} : { skill_root: skillRoot }),
    next_cursor: nextCursor,
  }
}

function buildHostReadPage({
  resource,
  contents,
  skillRoot,
  start,
  cursorAt,
  responseByteBudget = MAX_SKILL_RESPONSE_BYTES,
}) {
  const buffer = Buffer.from(contents, 'utf8')
  const complete = hostReadResponse({
    resource, contentsBuffer: buffer, start, end: buffer.length, skillRoot, nextCursor: null,
  })
  if (serializedLength(complete) <= responseByteBudget) return complete
  let lower = start
  let upper = buffer.length
  let best
  while (lower < upper) {
    const midpoint = lower + Math.floor((upper - lower) / 2)
    const end = ceilUtf8Boundary(buffer, midpoint + 1)
    const candidate = hostReadResponse({
      resource, contentsBuffer: buffer, start, end, skillRoot, nextCursor: cursorAt(end),
    })
    if (serializedLength(candidate) <= responseByteBudget) {
      lower = end
      best = candidate
    } else {
      upper = floorUtf8Boundary(buffer, end - 1)
    }
  }
  if (best === undefined) throw new Error('skills.read response budget leaves no room for contents')
  return best
}

async function hostReadPackagePathForService(skill, root) {
  const file = root !== undefined
    ? join(root, 'SKILL.md')
    : (typeof skill?.path === 'string' && skill.path.length > 0 ? skill.path : undefined)
  if (file !== undefined) {
    const absolute = resolve(file)
    try {
      return await realpath(absolute)
    } catch {
      return absolute
    }
  }
  return String(skill?.name ?? '')
}

function skillDirectory(skill, lookup) {
  if (lookup?.host !== undefined) return undefined
  if (skill?.resourceBase?.kind === 'directory' && skill.resourceBase.host === undefined
    && typeof skill.resourceBase.path === 'string' && skill.resourceBase.path.length > 0) {
    return skill.resourceBase.path
  }
  if (typeof skill?.path === 'string' && skill.path.length > 0) return dirname(skill.path)
  return undefined
}

export const OFFICIAL_SKILLS_CODE_MODE_METADATA = Object.freeze({
  skills__list: Object.freeze({
    description: SKILLS_LIST_DESCRIPTION,
    namespaceDescription: 'Tools in the skills namespace.',
    signature: renderCodeModeSignature('skills__list', {
      inputSchema: LIST_INPUT_SCHEMA,
      outputSchema: LIST_OUTPUT_SCHEMA,
    }),
  }),
  skills__read: Object.freeze({
    description: SKILLS_READ_DESCRIPTION,
    namespaceDescription: 'Tools in the skills namespace.',
    signature: renderCodeModeSignature('skills__read', {
      inputSchema: READ_INPUT_SCHEMA,
      outputSchema: READ_OUTPUT_SCHEMA,
    }),
  }),
})

function validHostResourcePath(resource) {
  if (typeof resource !== 'string' || resource.length === 0) return false
  if (resource === 'SKILL.md') return true
  if (/[\\:%?#\0]/.test(resource)) return false
  return resource.split('/').every((segment) => segment.length > 0
    && segment !== '.' && segment !== '..'
    && !segment.endsWith(' ') && !segment.endsWith('.'))
}

function roleSkillsForAgent(agent) {
  try {
    const settings = spawnedAgentSettings(agent?.session?.id) ?? spawnedAgentSettings(agent?.id)
    const skills = settings?.skills
    return skills !== null && typeof skills === 'object' ? skills : undefined
  } catch {
    return undefined
  }
}

function canonicalRolePath(path) {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

function roleSkillAllows(roleSkills, skill) {
  if (roleSkills === undefined || roleSkills === null) return true
  if (Array.isArray(roleSkills.disabledNames)
    && typeof skill?.name === 'string' && roleSkills.disabledNames.includes(skill.name)) return false
  if (Array.isArray(roleSkills.disabledPaths) && roleSkills.disabledPaths.length > 0) {
    const disabledPaths = new Set()
    for (const path of roleSkills.disabledPaths) {
      if (typeof path !== 'string' || path.length === 0) continue
      disabledPaths.add(path)
      disabledPaths.add(canonicalRolePath(path))
    }
    const candidates = []
    if (typeof skill?.canonicalPath === 'string' && skill.canonicalPath.length > 0) candidates.push(skill.canonicalPath)
    if (typeof skill?.path === 'string' && skill.path.length > 0) candidates.push(skill.path)
    if (typeof skill?.filePath === 'string' && skill.filePath.length > 0) candidates.push(skill.filePath)
    for (const candidate of candidates) {
      if (disabledPaths.has(candidate) || disabledPaths.has(canonicalRolePath(candidate))) return false
    }
  }
  return true
}

async function readHostSkillResource(skill, relative) {
  const skillRoot = dirname(skill.canonicalPath)
  const boundary = skill.boundary
  let realRoot
  let realHomeBoundary
  try {
    realRoot = await realpath(skillRoot)
    if (typeof boundary === 'string') realHomeBoundary = await realpath(boundary)
  } catch {
    throw new Error('failed to read skill resource')
  }
  if (typeof realHomeBoundary !== 'string'
    || !(realRoot === realHomeBoundary || realRoot.startsWith(`${realHomeBoundary}${sep}`))) {
    throw new Error('failed to read skill resource')
  }
  let candidatePath
  if (relative === 'SKILL.md') {
    candidatePath = skill.canonicalPath
  } else {
    let current = skillRoot
    for (const segment of relative.split('/')) {
      current = join(current, segment)
      let info
      try {
        info = await lstat(current)
      } catch {
        throw new Error('failed to read skill resource')
      }
      if (info.isSymbolicLink()) throw new Error('failed to read skill resource')
    }
    candidatePath = current
  }
  let realCandidate
  try {
    realCandidate = await realpath(candidatePath)
  } catch {
    throw new Error('failed to read skill resource')
  }
  if (!(realCandidate === realRoot || realCandidate.startsWith(`${realRoot}${sep}`))) {
    throw new Error('failed to read skill resource')
  }
  if (!(realCandidate === realHomeBoundary || realCandidate.startsWith(`${realHomeBoundary}${sep}`))) {
    throw new Error('failed to read skill resource')
  }
  let info
  try {
    info = await stat(realCandidate)
  } catch {
    throw new Error('failed to read skill resource')
  }
  if (!info.isFile() || info.size > MAX_RESOURCE_BYTES) {
    throw new Error('failed to read skill resource')
  }
  let buffer
  const handle = await open(realCandidate, 'r')
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || opened.size > MAX_RESOURCE_BYTES) {
      throw new Error('failed to read skill resource')
    }
    buffer = Buffer.alloc(opened.size)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (bytesRead <= 0) break
      offset += bytesRead
    }
    buffer = buffer.subarray(0, offset)
  } finally {
    await handle.close()
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    throw new Error('failed to read skill resource')
  }
}

function paginateHostList({
  listed,
  args,
  warnings,
  responseByteBudget = MAX_SKILL_RESPONSE_BYTES,
}) {
  const kind = args?.authority?.kind === 'host' ? 'host' : null
  const plugin = typeof args?.plugin === 'string' ? args.plugin : undefined
  const fingerprint = hostListCursorFingerprint({ kind, plugin, skills: listed })
  let start = 0
  let previousBudget = 0
  if (args?.cursor !== undefined) {
    if (typeof args.cursor !== 'string') throw new Error('skills.list cursor is invalid')
    const lastColon = args.cursor.lastIndexOf(':')
    if (lastColon === -1) throw new Error('skills.list cursor is invalid')
    const page = args.cursor.slice(0, lastColon)
    const budgetText = args.cursor.slice(lastColon + 1)
    const colon = page.indexOf(':')
    if (colon === -1) throw new Error('skills.list cursor is invalid')
    const fingerprintText = page.slice(0, colon)
    const offsetText = page.slice(colon + 1)
    if (!hexFingerprintMatches(fingerprintText, fingerprint)) {
      throw new Error('skills.list cursor is stale; restart from the first page')
    }
    const parsedStart = parseUsize(offsetText)
    if (parsedStart === undefined || parsedStart > listed.length) {
      throw new Error('skills.list cursor is invalid')
    }
    const parsedBudget = parseUsize(budgetText)
    if (parsedBudget === undefined) throw new Error('skills.list cursor is invalid')
    start = parsedStart
    previousBudget = parsedBudget
  }
  const cursorAt = (offset) => `${fingerprint}:${offset}:${responseByteBudget}`
  const bounded = []
  let omittedOversizedEntry = false
  for (let index = listed.length - 1; index >= start; index -= 1) {
    const nextCursor = bounded.length > 0 ? cursorAt(index + 1) : null
    const single = { skills: [listed[index]], warnings: [], next_cursor: nextCursor }
    if (serializedLength(single) <= responseByteBudget) {
      bounded.push({ index, skill: listed[index] })
    } else {
      omittedOversizedEntry = true
    }
  }
  bounded.reverse()
  const omissionWarning = omittedOversizedEntry && previousBudget !== responseByteBudget
    ? 'Some skills were omitted because their metadata is too large.'
    : undefined
  const providerWarnings = args?.cursor === undefined ? boundedListWarnings(warnings) : []
  let end = Math.min(PAGE_SKILLS, bounded.length)
  for (;;) {
    const response = {
      skills: bounded.slice(0, end).map((entry) => entry.skill),
      warnings: [
        ...providerWarnings,
        ...(omissionWarning === undefined ? [] : [omissionWarning]),
      ],
      next_cursor: end < bounded.length ? cursorAt(bounded[end - 1].index + 1) : null,
    }
    if (serializedLength(response) <= responseByteBudget) return response
    if (end > 1) {
      end -= 1
      continue
    }
    if (providerWarnings.length > 1) {
      providerWarnings.pop()
      continue
    }
    if (response.warnings.length > 0) {
      const fallback = {
        skills: [],
        warnings: response.warnings,
        next_cursor: cursorAt(start),
      }
      if (serializedLength(fallback) <= responseByteBudget) return fallback
      if (omissionWarning !== undefined && providerWarnings.length > 0) {
        const discoveryOnly = {
          skills: [],
          warnings: providerWarnings,
          next_cursor: `${fingerprint}:${start}:0`,
        }
        if (serializedLength(discoveryOnly) <= responseByteBudget) return discoveryOnly
      }
      throw new Error('skills.list response budget leaves no room for discovery warnings')
    }
    throw new Error('skill metadata is too large to list')
  }
}

export function registerSkillsTools(ctx, options = {}) {
  const skills = () => ctx.get('skills')
  const hostReadMode = options.hostSkillsRead === true || options.pathlessHostSkills === true
  const codexHome = () => options.codexHome || process.env.CODEX_HOME || join(homedir(), '.codex')
  const hostHome = () => options.home || homedir()
  const hostSkills = (lookup, roleSkills) => hostReadMode
    ? discoverHostSkills({
      codexHome: codexHome(),
      cwd: lookup?.cwd,
      home: hostHome(),
      trustProject: options.trustProject === true,
      bundledEnabled: roleSkills?.bundledEnabled === false ? false : undefined,
      requirementsLayers: options.requirementsLayers,
      requirementsPath: options.requirementsPath,
    })
    : []
  const lookupFor = async (agent, signal) => {
    if (agent === undefined || ctx.workingDirectory === undefined) return { signal }
    const host = typeof ctx.workingDirectory?.host === 'function' ? ctx.workingDirectory.host(agent.session) : undefined
    const baseLookup = host !== undefined
      ? { cwd: host.cwd, host: host.id, signal, scope: agent }
      : { cwd: await ctx.workingDirectory.ensure(agent, signal), signal, scope: agent }
    return withSkillHostLookup(ctx, agent?.session, baseLookup)
  }
  const usable = (lookup, skill) => skillUsableOnLookupHost(ctx, lookup?.scope?.session, lookup, skill)
  const modelInvocable = (skill) => skill?.invocation?.modelInvocable !== false

  ctx.tools.register({
    name: 'skills__list',
    description: SKILLS_LIST_DESCRIPTION,
    parameters: LIST_INPUT_SCHEMA,
    isConcurrencySafe: () => true,
    output: jsonOutput(LIST_OUTPUT_SCHEMA),
    async execute(args, exec) {
      if (args?.authority !== undefined) {
        if (args.authority === null || typeof args.authority !== 'object'
          || args.authority.kind !== 'host' || Object.keys(args.authority).some((key) => key !== 'kind')) {
          throw new Error('skill authority is not available')
        }
      }
      if (args?.plugin !== undefined && typeof args.plugin !== 'string') throw new Error('skills.list plugin must be a string')
      const responseByteBudget = skillResponseByteBudget(exec)
      const lookup = await lookupFor(exec?.agent, exec?.signal)
      const service = skills()
      if (!hostReadMode && service === undefined) throw new Error('skills service is unavailable')
      const roleSkills = roleSkillsForAgent(exec?.agent)
      if (roleSkills?.includeInstructions === false) {
        return { skills: [], warnings: [], next_cursor: null }
      }
      const includeService = service !== undefined && (!hostReadMode || options.includeDshSkills !== false)
      const warnings = []
      let serviceVisibleAll = []
      if (includeService) {
        const snapshot = await service.snapshot(lookup)
        if (snapshot?.complete === false) warnings.push('Skill discovery is incomplete.')
        serviceVisibleAll = (Array.isArray(snapshot?.skills) ? snapshot.skills : [])
          .filter((skill) => modelInvocable(skill) && usable(lookup, skill) && roleSkillAllows(roleSkills, skill))
          .map((skill) => ({
            skill,
            listed: {
              authority: { kind: 'host' },
              package: skill.name,
              name: listedName(skill.name),
              description: cleanDescription(skill.description),
              main_resource: 'SKILL.md',
            },
          }))
          .sort((left, right) => compareBytes(left.skill.name, right.skill.name)
            || compareBytes(String(left.skill.path ?? left.skill.filePath ?? ''), String(right.skill.path ?? right.skill.filePath ?? '')))
      }
      const hostVisibleAll = hostReadMode
        ? sortHostSkillsForList(hostSkills(lookup, roleSkills).filter((skill) => skill.enabled && !skill.hidden && roleSkillAllows(roleSkills, skill)))
        : []
      const handles = allocateSkillHandles([
        ...serviceVisibleAll.map((entry) => ({
          key: entry,
          kind: 'service',
          rawName: entry.skill.name,
          sortKey: String(entry.skill.path ?? entry.skill.filePath ?? ''),
        })),
        ...hostVisibleAll.map((skill) => ({
          key: skill,
          kind: 'host',
          rawName: skill.name,
          hostLocator: hostReadLocator(skill),
          sortKey: String(skill.canonicalPath ?? ''),
        })),
      ])
      let hostPluginFiltered = hostVisibleAll
      let servicePluginFiltered = serviceVisibleAll
      if (args?.plugin !== undefined) {
        let prefix = { state: 'missing', id: undefined }
        for (const skill of hostVisibleAll) {
          const identity = skill.remotePluginId ?? skill.pluginId
          if (identity === undefined) continue
          const colon = skill.name.indexOf(':')
          if (colon !== -1 && skill.name.slice(0, colon) === args.plugin) {
            if (prefix.state === 'missing') prefix = { state: 'unique', id: identity }
            else if (prefix.state === 'unique' && prefix.id !== identity) prefix = { state: 'ambiguous', id: undefined }
          }
        }
        if (prefix.state === 'ambiguous') throw new Error('skills.list plugin name is ambiguous')
        if (prefix.state === 'unique') {
          hostPluginFiltered = hostVisibleAll.filter((skill) => (skill.remotePluginId ?? skill.pluginId) === prefix.id)
        } else {
          hostPluginFiltered = []
        }
        servicePluginFiltered = serviceVisibleAll.filter((entry) => entry.skill.provider === args.plugin)
      }
      const hostEntries = hostPluginFiltered.map((skill) => ({
        authority: { kind: 'host' },
        package: handles.get(skill),
        name: listedName(skill.name),
        description: cleanDescription(skill.description),
        main_resource: 'SKILL.md',
      }))
      const serviceEntries = servicePluginFiltered.map((entry) => ({
        ...entry.listed,
        package: handles.get(entry),
      }))
      const listed = hostReadMode ? [...serviceEntries, ...hostEntries] : serviceEntries
      return paginateHostList({ listed, args, warnings, responseByteBudget })
    },
  })

  ctx.tools.register({
    name: 'skills__read',
    description: SKILLS_READ_DESCRIPTION,
    parameters: READ_INPUT_SCHEMA,
    isConcurrencySafe: () => true,
    output: jsonOutput(READ_OUTPUT_SCHEMA),
    async execute(args, exec) {
      const packageName = args?.package
      if (hostReadMode) {
        if (typeof packageName !== 'string' || packageName.length === 0
          || Buffer.byteLength(packageName, 'utf8') > MAX_HANDLE_BYTES) throw hostHandleError('package')
        if (args?.resource !== undefined && typeof args.resource !== 'string') throw hostHandleError('resource')
      } else {
        if (typeof packageName !== 'string' || packageName.length === 0) throw new Error('skills.read package must be a non-empty string')
        if (args?.resource !== undefined && typeof args.resource !== 'string') throw new Error('skills.read resource must be a string')
      }
      const responseByteBudget = skillResponseByteBudget(exec)
      const lookup = await lookupFor(exec?.agent, exec?.signal)
      const service = skills()
      const roleSkills = roleSkillsForAgent(exec?.agent)
      if (roleSkills?.includeInstructions === false) {
        throw hostReadMode
          ? new Error('skill package is not available')
          : new Error(`skill "${packageName}" is unknown or no longer available`)
      }
      const decodedPackageName = unescapePromptText(packageName)
      const hostUnavailableError = () => {
        if (hostReadMode && /\p{Cc}/u.test(packageName)) return hostHandleError('package')
        return new Error(hostReadMode ? 'skill package is not available' : `skill "${packageName}" is unknown or no longer available`)
      }
      let serviceSnapshot
      let serviceSkillName = hostReadMode ? packageName : undefined
      if (hostReadMode && args?.source !== undefined) {
        throw new Error('skill package is not available from the requested source')
      }
      let serviceSummary = []
      if (service !== undefined && (!hostReadMode || options.includeDshSkills !== false)) {
        serviceSnapshot = await service.snapshot(lookup)
        serviceSummary = (Array.isArray(serviceSnapshot?.skills) ? serviceSnapshot.skills : [])
          .filter((skill) => roleSkillAllows(roleSkills, skill))
      }
      const serviceVisibleSkills = serviceSummary
        .filter((skill) => modelInvocable(skill) && usable(lookup, skill))
      const hostEnabledSkills = hostReadMode
        ? sortHostSkillsForList(hostSkills(lookup, roleSkills).filter((skill) => skill.enabled && roleSkillAllows(roleSkills, skill)))
        : []
      const hostVisibleSkills = hostReadMode ? hostEnabledSkills.filter((skill) => !skill.hidden) : []
      const handleRecords = []
      for (const skill of serviceVisibleSkills) {
        handleRecords.push({
          kind: 'service',
          skill,
          rawName: skill.name,
          sortKey: String(skill.path ?? skill.filePath ?? ''),
        })
      }
      for (const skill of hostVisibleSkills) {
        handleRecords.push({
          kind: 'host',
          skill,
          rawName: skill.name,
          hostLocator: hostReadLocator(skill),
          sortKey: String(skill.canonicalPath ?? ''),
        })
      }
      const allocatedHandles = allocateSkillHandles(handleRecords.map((record, index) => ({
        key: index,
        kind: record.kind,
        rawName: record.rawName,
        hostLocator: record.hostLocator,
        sortKey: record.sortKey,
      })))
      for (let index = 0; index < handleRecords.length; index += 1) {
        const record = handleRecords[index]
        record.handle = allocatedHandles.get(index)
        record.display = escapePromptText(record.handle)
      }
      const findHandleRecord = (value) => {
        const matches = handleRecords.filter((record) => record.handle === value || record.display === value)
        return matches.length === 1 ? matches[0] : undefined
      }
      const allocationMatch = findHandleRecord(packageName)
        ?? (decodedPackageName !== packageName ? findHandleRecord(decodedPackageName) : undefined)
      let hostSkill
      if (allocationMatch !== undefined) {
        if (allocationMatch.kind === 'service') serviceSkillName = allocationMatch.skill.name
        else hostSkill = allocationMatch.skill
      }
      if (hostReadMode) {
        if (hostSkill === undefined && allocationMatch === undefined) {
          let serviceVisible = false
          const rawService = serviceSummary.find((skill) => skill?.name === packageName && usable(lookup, skill))
          if (rawService !== undefined && modelInvocable(rawService)) {
            serviceVisible = true
            serviceSkillName = rawService.name
          }
          if (!serviceVisible) {
            const matchHost = (candidate) => {
              const found = []
              for (const skill of hostEnabledSkills) {
                const locator = hostReadLocator(skill)
                if (skill.name === candidate || (candidate.includes('@') && locator === candidate)) {
                  found.push(skill)
                }
              }
              return found
            }
            const pickHost = (matches) => {
              let selected = matches
              if (selected.length > 1) {
                const visible = selected.filter((skill) => !skill.hidden)
                if (visible.length > 0) selected = visible
              }
              return selected
            }
            let selected = pickHost(matchHost(packageName))
            if (selected.length === 0 && decodedPackageName !== packageName) {
              if (service !== undefined && options.includeDshSkills !== false) {
                const decodedService = serviceSummary.find((skill) => skill?.name === decodedPackageName && usable(lookup, skill))
                if (decodedService !== undefined && modelInvocable(decodedService)) {
                  serviceVisible = true
                  serviceSkillName = decodedService.name
                }
              }
              if (!serviceVisible) selected = pickHost(matchHost(decodedPackageName))
            }
            if (selected.length > 1) {
              const choices = selected.slice(0, 16)
                .map((skill) => `${hostReadLocator(skill)} (host)`)
                .join(', ')
              throw new Error(`Ambiguous skill name. Retry skills.read with one of these package values: ${choices}`)
            }
            if (selected.length === 1) hostSkill = selected[0]
          }
        }
        if (hostSkill !== undefined) {
          const requested = args?.resource
          if (requested !== undefined && !validHostHandle(requested)) throw hostHandleError('resource')
          if (requested !== undefined && !validHostResourcePath(requested)) {
            throw new Error('Use a relative resource inside the selected skill package.')
          }
          const resourceName = requested === undefined || requested === 'SKILL.md' ? 'SKILL.md' : requested
          const contents = await readHostSkillResource(hostSkill, resourceName)
          const skillRoot = dirname(hostSkill.canonicalPath)
          const fingerprint = hostReadCursorFingerprint({
            packagePath: hostSkill.canonicalPath,
            resource: resourceName,
            contents,
          })
          let start = 0
          if (args?.cursor !== undefined) {
            if (typeof args.cursor !== 'string') throw new Error('skills.read cursor is invalid')
            const colon = args.cursor.indexOf(':')
            if (colon === -1) throw new Error('skills.read cursor is invalid')
            const fingerprintText = args.cursor.slice(0, colon)
            const offsetText = args.cursor.slice(colon + 1)
            if (!hexFingerprintMatches(fingerprintText, fingerprint)) {
              throw new Error('skills.read cursor is stale; restart from the first page')
            }
            const parsedStart = parseUsize(offsetText)
            if (parsedStart === undefined) throw new Error('skills.read cursor is invalid')
            start = parsedStart
          }
          const buffer = Buffer.from(contents, 'utf8')
          if (start > buffer.length || !isUtf8Boundary(buffer, start)) {
            throw new Error('skills.read cursor is invalid')
          }
          return buildHostReadPage({
            resource: resourceName,
            contents,
            skillRoot,
            start,
            cursorAt: (end) => `${fingerprint}:${end}`,
            responseByteBudget,
          })
        }
        if (service === undefined || options.includeDshSkills === false) {
          throw hostUnavailableError()
        }
      }
      if (service === undefined) throw new Error('skills service is unavailable')
      const summary = serviceSummary
      let lookupName = serviceSkillName ?? packageName
      let found = summary.find((skill) => skill?.name === lookupName && usable(lookup, skill))
      if (!hostReadMode && found === undefined && decodedPackageName !== packageName) {
        const decodedFound = summary.find((skill) => skill?.name === decodedPackageName && usable(lookup, skill))
        if (decodedFound !== undefined) {
          found = decodedFound
          lookupName = decodedPackageName
        }
      }
      if (found === undefined) {
        throw hostUnavailableError()
      }
      if (!modelInvocable(found)) {
        throw new Error(hostReadMode ? 'skill package is not available' : `skill "${packageName}" is not available for model invocation`)
      }
      const skill = await service.get(lookupName, lookup)
      if (skill === undefined || !usable(lookup, skill)) {
        throw hostUnavailableError()
      }
      if (!modelInvocable(skill)) {
        throw new Error(hostReadMode ? 'skill package is not available' : `skill "${packageName}" is not available for model invocation`)
      }
      const root = skillDirectory(skill, lookup)
      const requested = args?.resource
      let resourceName
      let relative
      let contents
      if (requested === undefined || requested.length === 0) {
        resourceName = 'SKILL.md'
        relative = 'SKILL.md'
      } else if (requested.startsWith('skill://')) {
        const rest = requested.slice('skill://'.length)
        const slash = rest.indexOf('/')
        const authority = slash === -1 ? rest : rest.slice(0, slash)
        const remainder = slash === -1 ? undefined : rest.slice(slash + 1)
        if (authority.length === 0 || (authority !== packageName && authority !== lookupName) || remainder === '') {
          throw new Error(`skill resource "${requested}" is outside the skill directory`)
        }
        relative = remainder === undefined ? 'SKILL.md' : remainder
        resourceName = relative
      } else {
        relative = requested
        resourceName = relative
      }
      if (resourceName === 'SKILL.md') {
        contents = String(skill.content ?? '')
      } else {
        if (root === undefined) throw new Error(`skill "${packageName}" has no local resource root`)
        if (relative.length === 0 || isAbsolute(relative) || relative.split(/[\\/]+/).some((segment) => segment === '..')) {
          throw new Error(`skill resource "${requested}" is outside the skill directory`)
        }
        const absoluteRoot = resolve(root)
        const candidate = resolve(absoluteRoot, relative)
        if (candidate !== absoluteRoot && !candidate.startsWith(`${absoluteRoot}${sep}`)) {
          throw new Error(`skill resource "${requested}" is outside the skill directory`)
        }
        let realRoot
        let realCandidate
        try {
          realRoot = await realpath(absoluteRoot)
          realCandidate = await realpath(candidate)
        } catch {
          throw new Error(`skill resource "${requested}" is not available`)
        }
        if (realCandidate !== realRoot && !realCandidate.startsWith(`${realRoot}${sep}`)) {
          throw new Error(`skill resource "${requested}" is outside the skill directory`)
        }
        let info
        try {
          info = await stat(realCandidate)
        } catch {
          throw new Error(`skill resource "${requested}" is not available`)
        }
        if (!info.isFile()) throw new Error(`skill resource "${requested}" is not a regular file`)
        if (info.size > MAX_RESOURCE_BYTES) throw new Error(`skill resource "${requested}" exceeds the size limit`)
        const handle = await open(realCandidate, 'r')
        try {
          const opened = await handle.stat()
          if (!opened.isFile()) throw new Error(`skill resource "${requested}" is not a regular file`)
          if (opened.size > MAX_RESOURCE_BYTES) throw new Error(`skill resource "${requested}" exceeds the size limit`)
          const buffer = Buffer.alloc(Math.min(opened.size, MAX_RESOURCE_BYTES))
          let readOffset = 0
          while (readOffset < buffer.length) {
            const { bytesRead } = await handle.read(buffer, readOffset, buffer.length - readOffset, readOffset)
            if (bytesRead <= 0) break
            readOffset += bytesRead
          }
          contents = buffer.subarray(0, readOffset).toString('utf8')
        } finally {
          await handle.close()
        }
      }
      const packagePath = await hostReadPackagePathForService(skill, root)
      const fingerprint = hostReadCursorFingerprint({
        packagePath,
        resource: resourceName,
        contents,
      })
      let start = 0
      if (args?.cursor !== undefined) {
        if (typeof args.cursor !== 'string') throw new Error('skills.read cursor is invalid')
        const colon = args.cursor.indexOf(':')
        if (colon === -1) throw new Error('skills.read cursor is invalid')
        const fingerprintText = args.cursor.slice(0, colon)
        const offsetText = args.cursor.slice(colon + 1)
        if (!hexFingerprintMatches(fingerprintText, fingerprint)) {
          throw new Error('skills.read cursor is stale; restart from the first page')
        }
        const parsedStart = parseUsize(offsetText)
        if (parsedStart === undefined) throw new Error('skills.read cursor is invalid')
        start = parsedStart
      }
      const buffer = Buffer.from(contents, 'utf8')
      if (start > buffer.length || !isUtf8Boundary(buffer, start)) {
        throw new Error('skills.read cursor is invalid')
      }
      return buildHostReadPage({
        resource: resourceName,
        contents,
        skillRoot: root,
        start,
        cursorAt: (end) => `${fingerprint}:${end}`,
        responseByteBudget,
      })
    },
  })
}
