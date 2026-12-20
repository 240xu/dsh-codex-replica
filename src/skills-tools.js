// Codex-style `skills.list` / `skills.read` adapter over DSH's ctx.skills
// registry. These tools are model-visible only when the Codex skills catalog
// contains pathless (package) skills; the Classic/RLite transport enforces
// that visibility, while core host services own execution and approvals.

import { open, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { renderCodeModeSignature } from './all-tools.js'

const PAGE_SKILLS = 20
const PAGE_CONTENT_CHARS = 32_000
const MAX_RESOURCE_BYTES = 1024 * 1024
const MAX_DESCRIPTION_CHARS = 1024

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

function pageCursor(offset) {
  return Buffer.from(JSON.stringify({ offset }), 'utf8').toString('base64url')
}

function parseCursor(value) {
  if (typeof value !== 'string' || value.length === 0) return undefined
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
    if (parsed === null || typeof parsed !== 'object') return undefined
    if (!Number.isInteger(parsed.offset) || parsed.offset < 0) return undefined
    return parsed.offset
  } catch {
    return undefined
  }
}

function cleanDescription(value) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length <= MAX_DESCRIPTION_CHARS ? text : `${text.slice(0, MAX_DESCRIPTION_CHARS - 3)}...`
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

export function registerSkillsTools(ctx) {
  const skills = () => ctx.get('skills')
  const lookupFor = async (agent, signal) => {
    if (agent === undefined) return { signal }
    const host = typeof ctx.workingDirectory?.host === 'function' ? ctx.workingDirectory.host(agent.session) : undefined
    if (host !== undefined) return { cwd: host.cwd, host: host.id, signal, scope: agent }
    return { cwd: await ctx.workingDirectory.ensure(agent, signal), signal, scope: agent }
  }
  const usable = (lookup, skill) => {
    if (lookup.host === undefined) return true
    let allowHostSwitch
    try { allowHostSwitch = ctx.get?.('toolExecHosts')?.allowHostSwitch } catch { allowHostSwitch = undefined }
    if (allowHostSwitch !== false) return true
    const base = skill?.resourceBase
    return base === undefined || base.kind === 'url' || (base.kind === 'directory' && base.host === lookup.host)
  }
  const modelInvocable = (skill) => skill?.invocation?.modelInvocable !== false

  ctx.tools.register({
    name: 'skills__list',
    description: SKILLS_LIST_DESCRIPTION,
    parameters: LIST_INPUT_SCHEMA,
    isConcurrencySafe: () => true,
    output: jsonOutput(LIST_OUTPUT_SCHEMA),
    async execute(args, exec) {
      const service = skills()
      if (service === undefined) throw new Error('skills service is unavailable')
      if (args?.authority !== undefined) {
        if (args.authority === null || typeof args.authority !== 'object'
          || args.authority.kind !== 'host' || Object.keys(args.authority).some((key) => key !== 'kind')) {
          throw new Error('skill authority is not available')
        }
      }
      if (args?.plugin !== undefined && typeof args.plugin !== 'string') throw new Error('skills.list plugin must be a string')
      const offset = args?.cursor === undefined ? 0 : parseCursor(args.cursor)
      if (offset === undefined) throw new Error('skills.list cursor is invalid')
      const lookup = await lookupFor(exec?.agent, exec?.signal)
      const snapshot = await service.snapshot(lookup)
      const warnings = snapshot?.complete === false ? ['Skill discovery is incomplete.'] : []
      const visible = (Array.isArray(snapshot?.skills) ? snapshot.skills : [])
        .filter((skill) => modelInvocable(skill) && usable(lookup, skill))
        .filter((skill) => args?.plugin === undefined || skill.provider === args.plugin)
        .slice()
        .sort((left, right) => String(left.name).localeCompare(String(right.name)))
      if (offset > visible.length) throw new Error('skills.list cursor is invalid')
      const page = visible.slice(offset, offset + PAGE_SKILLS)
      const listed = page.map((skill) => ({
        authority: { kind: 'host' },
        package: skill.name,
        name: skill.name,
        description: cleanDescription(skill.description),
        main_resource: typeof skill.path === 'string' && skill.path.length > 0
          ? skill.path
          : `skill://${skill.name}/SKILL.md`,
      }))
      const nextOffset = offset + page.length
      return {
        skills: listed,
        warnings,
        next_cursor: nextOffset < visible.length ? pageCursor(nextOffset) : null,
      }
    },
  })

  ctx.tools.register({
    name: 'skills__read',
    description: SKILLS_READ_DESCRIPTION,
    parameters: READ_INPUT_SCHEMA,
    isConcurrencySafe: () => true,
    output: jsonOutput(READ_OUTPUT_SCHEMA),
    async execute(args, exec) {
      const service = skills()
      if (service === undefined) throw new Error('skills service is unavailable')
      const packageName = args?.package
      if (typeof packageName !== 'string' || packageName.length === 0) throw new Error('skills.read package must be a non-empty string')
      if (args?.resource !== undefined && typeof args.resource !== 'string') throw new Error('skills.read resource must be a string')
      const offset = args?.cursor === undefined ? 0 : parseCursor(args.cursor)
      if (offset === undefined) throw new Error('skills.read cursor is invalid')
      const lookup = await lookupFor(exec?.agent, exec?.signal)
      const snapshot = await service.snapshot(lookup)
      const summary = Array.isArray(snapshot?.skills) ? snapshot.skills : []
      const found = summary.find((skill) => skill?.name === packageName && usable(lookup, skill))
      if (found === undefined) throw new Error(`skill "${packageName}" is unknown or no longer available`)
      if (!modelInvocable(found)) throw new Error(`skill "${packageName}" is not available for model invocation`)
      const skill = await service.get(packageName, lookup)
      if (skill === undefined || !usable(lookup, skill)) throw new Error(`skill "${packageName}" is unknown or no longer available`)
      if (!modelInvocable(skill)) throw new Error(`skill "${packageName}" is not available for model invocation`)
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
        if (authority.length === 0 || authority !== packageName || remainder === '') {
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
          let offset = 0
          while (offset < buffer.length) {
            const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
            if (bytesRead <= 0) break
            offset += bytesRead
          }
          contents = buffer.subarray(0, offset).toString('utf8')
        } finally {
          await handle.close()
        }
      }
      if (offset > contents.length) throw new Error('skills.read cursor is invalid')
      const end = Math.min(contents.length, offset + PAGE_CONTENT_CHARS)
      const page = contents.slice(offset, end)
      const result = {
        resource: resourceName,
        contents: page,
        ...(root === undefined ? {} : { skill_root: root }),
        next_cursor: end < contents.length ? pageCursor(end) : null,
      }
      return result
    },
  })
}
