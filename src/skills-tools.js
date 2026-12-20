// Codex-style `skills.list` / `skills.read` adapter over DSH's ctx.skills
// registry. These tools are model-visible only when the Codex skills catalog
// contains pathless (package) skills; the Classic/RLite transport enforces
// that visibility, while core host services own execution and approvals.

import { open, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'

const PAGE_SKILLS = 20
const PAGE_CONTENT_CHARS = 32_000
const MAX_RESOURCE_BYTES = 1024 * 1024
const MAX_DESCRIPTION_CHARS = 1024

function textOutput() {
  return {
    schema: { type: 'string' },
    render: (_args, value) => [{
      type: 'text',
      text: typeof value === 'string' ? value : JSON.stringify(value ?? null),
    }],
  }
}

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
    description: 'List skills, optionally filtered by plugin name or authority. Returns each skill\'s authority, package, and main_resource. Pass the package to skills.read, and pass next_cursor back as cursor to continue.',
    parameters: {
      type: 'object',
      properties: {
        authority: {
          type: 'object',
          properties: { kind: { type: 'string', enum: ['host'] } },
          required: ['kind'],
          additionalProperties: false,
        },
        plugin: { type: 'string' },
        cursor: { type: 'string' },
      },
      additionalProperties: false,
    },
    isConcurrencySafe: () => true,
    output: textOutput(),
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
      return JSON.stringify({
        skills: listed,
        warnings,
        next_cursor: nextOffset < visible.length ? pageCursor(nextOffset) : null,
      })
    },
  })

  ctx.tools.register({
    name: 'skills__read',
    description: 'Read one page from a skill. Pass its provided package directly; root aliases are resolved automatically. Omit resource to read SKILL.md; to read another file, use the same package and pass the file\'s relative path as resource. For local skills, skill_root is the skill\'s absolute directory and can be used to locate bundled scripts. Pass next_cursor back as cursor to continue the same snapshot while it is cached; omit cursor to read again.',
    parameters: {
      type: 'object',
      properties: {
        package: { type: 'string' },
        resource: { type: 'string' },
        cursor: { type: 'string' },
      },
      required: ['package'],
      additionalProperties: false,
    },
    isConcurrencySafe: () => true,
    output: textOutput(),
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
      return JSON.stringify(result)
    },
  })
}
