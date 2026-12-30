#!/usr/bin/env node
// Differential mock-gateway parity check: runs the official Codex CLI
// (rust-v0.179.0) and the DSH Codex Replica against the same deterministic
// Responses fixture in the same filesystem/home/environment, then compares
// the captured model-visible request bodies and functional HTTP headers with
// only nondeterministic identifiers, timestamps, and environment-specific
// fixture differences canonicalized. Every other key and string is compared
// verbatim. Transport-layer framing headers (host/content-length) are checked
// for consistency, and the known DSH fetch-layer extras (accept-language,
// connection, sec-fetch-mode) are explicitly exempted.

import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { accessSync, constants as fsConstants, existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, statSync } from 'node:fs'
import { chmod, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { startMockGateway } from './mock-responses-gateway.js'
import { createIsolatedWorkRoot, prepareProfileDirectory, verifyProfileResolution } from './harness-utils.js'
import {
  canonicalize,
  canonicalizeTurnMetadata,
  createCanonicalState,
  diffValues,
  placeholderFor,
} from './parity-canonicalize.js'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const sdkDrive = join(root, 'scripts', 'sdk-drive.js')
const mockHookMcpServer = join(root, 'scripts', 'mock-hook-mcp-server.js')

let cachedParityModelProfiles
// DSH 0.3.0-rc.3's llm-pi-ai config schema only names these reasoning levels.
// Codex profiles may additionally advertise ultra/persistent wire efforts;
// those stay in model-profiles/transport tests rather than the mock catalog.
const DSH_SUPPORTED_REASONING_LEVELS = Object.freeze(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const DSH_SUPPORTED_REASONING_LEVEL_SET = new Set(DSH_SUPPORTED_REASONING_LEVELS)

function parityModelProfiles() {
  if (cachedParityModelProfiles !== undefined) return cachedParityModelProfiles
  try {
    const parsed = JSON.parse(readFileSync(join(root, 'assets', 'model-profiles.json'), 'utf8'))
    cachedParityModelProfiles = parsed?.models !== null && typeof parsed?.models === 'object' && !Array.isArray(parsed.models)
      ? parsed.models
      : {}
  } catch {
    cachedParityModelProfiles = {}
  }
  return cachedParityModelProfiles
}

function parityModelProfileFor(model) {
  if (typeof model !== 'string' || model.length === 0) return undefined
  const profiles = parityModelProfiles()
  const longestPrefix = (value) => {
    let best
    for (const slug of Object.keys(profiles)) {
      if (!value.startsWith(slug)) continue
      if (best === undefined || slug.length > best.slug.length) best = { slug, profile: profiles[slug] }
    }
    return best
  }
  const direct = longestPrefix(model)
  if (direct !== undefined) return direct.profile
  const slash = model.indexOf('/')
  if (slash !== -1) {
    const namespace = model.slice(0, slash)
    const suffix = model.slice(slash + 1)
    if (namespace.length > 0 && !suffix.includes('/') && /^[A-Za-z0-9_-]+$/.test(namespace)) {
      const namespaced = longestPrefix(suffix)
      if (namespaced !== undefined) return namespaced.profile
    }
  }
  return undefined
}

function parityDefaultEffort(model) {
  const profile = parityModelProfileFor(model)
  const raw = profile?.defaultReasoningLevel
  if (typeof raw === 'string' && raw.length > 0) {
    if (DSH_SUPPORTED_REASONING_LEVEL_SET.has(raw)) return raw
    if (raw === 'ultra' || raw === 'persistent') return 'max'
  }
  return undefined
}

function parityReasoningLevels(model) {
  const profile = parityModelProfileFor(model)
  if (Array.isArray(profile?.supportedReasoningLevels)) {
    const levels = [...new Set(profile.supportedReasoningLevels
      .filter((level) => typeof level === 'string'
        && level.length > 0
        && level !== 'off'
        && DSH_SUPPORTED_REASONING_LEVEL_SET.has(level)))]
    if (levels.length > 0) return levels
  }
  return ['low', 'medium', 'high', 'xhigh', 'max']
}

function harnessTimeZone() {
  try {
    const target = readlinkSync('/etc/localtime', 'utf8').trim()
    const marker = '/zoneinfo/'
    const index = target.indexOf(marker)
    if (index !== -1) {
      const zone = target.slice(index + marker.length)
      if (zone.length > 0) return zone
    }
  } catch {
    // Fall back to env/Intl when /etc/localtime is not a symlink.
  }
  if (typeof process.env.TZ === 'string' && process.env.TZ.trim().length > 0) return process.env.TZ.trim()
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
  } catch {
    return 'Asia/Shanghai'
  }
}

const HARNESS_TIME_ZONE = harnessTimeZone()

const SAFE_ENV_KEYS = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'SHELL', 'TERM', 'USER', 'LOGNAME', 'COLORTERM', 'NO_COLOR', 'FORCE_COLOR']
const IS_WINDOWS = process.platform === 'win32'
let archiveTargetCounter = 0

function fail(message) {
  throw new Error(message)
}

function verifyOfficialBinary(binaryPath, label) {
  if (!existsSync(binaryPath)) throw new Error(`${label}: file not found: ${binaryPath}`)
  try {
    const info = statSync(binaryPath)
    if (!info.isFile()) throw new Error('not a regular file')
    accessSync(binaryPath, fsConstants.X_OK)
  } catch (error) {
    throw new Error(`${label}: not an executable file: ${binaryPath} (${error?.message ?? error})`)
  }
  let versionOutput
  try {
    versionOutput = execFileSync(binaryPath, ['--version'], { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  } catch (error) {
    const detail = error?.stderr ? Buffer.from(error.stderr).toString('utf8').trim() : error?.message ?? String(error)
    throw new Error(`${label}: failed to run ${binaryPath} --version: ${detail}`)
  }
  if (!/\b0\.179\.0\b/.test(versionOutput)) {
    throw new Error(`${label}: expected Codex 0.179.0, got ${JSON.stringify(versionOutput)} (${binaryPath})`)
  }
  return binaryPath
}

function extractOfficialArchive(archive, workRoot, label) {
  if (!existsSync(archive)) throw new Error(`${label}: archive not found: ${archive}`)
  const target = join(workRoot, 'official', String(archiveTargetCounter++))
  mkdirSync(target, { recursive: true })
  try {
    execFileSync('tar', ['-xzf', archive, '-C', target, '--strip-components=1'], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 120000 })
  } catch (error) {
    const detail = error?.stderr ? Buffer.from(error.stderr).toString('utf8').trim() : error?.message ?? String(error)
    throw new Error(`${label}: extraction failed for ${archive}: ${detail}`)
  }
  return verifyOfficialBinary(join(target, 'vendor', 'x86_64-unknown-linux-musl', 'bin', 'codex'), label)
}

function resolveOfficialBinary(workRoot) {
  if (process.env.CODEX_OFFICIAL_BIN) {
    const explicit = resolve(process.env.CODEX_OFFICIAL_BIN)
    try { return verifyOfficialBinary(explicit, 'CODEX_OFFICIAL_BIN') } catch (error) { fail(error?.message ?? String(error)) }
  }
  if (process.env.CODEX_OFFICIAL_ARCHIVE) {
    const explicitArchive = resolve(process.env.CODEX_OFFICIAL_ARCHIVE)
    try { return extractOfficialArchive(explicitArchive, workRoot, 'CODEX_OFFICIAL_ARCHIVE') } catch (error) { fail(error?.message ?? String(error)) }
  }
  const archives = [join(homedir(), 'codex-docker', 'downloads', 'codex-0.179.0-linux-x64.tgz')]
  const errors = []
  for (const archive of archives) {
    try { return extractOfficialArchive(archive, workRoot, 'official archive') } catch (error) { errors.push(error?.message ?? String(error)) }
  }
  fail(`official Codex 0.179.0 binary not found or unusable:\n${errors.map((entry) => `- ${entry}`).join('\n')}\nSet CODEX_OFFICIAL_BIN to a Codex 0.179.0 binary, set CODEX_OFFICIAL_ARCHIVE to the pinned tarball, or place codex-0.179.0-linux-x64.tgz under ~/codex-docker/downloads/.`)
}

function killProcessTree(child, signal) {
  if (!child) return false
  if (!IS_WINDOWS && typeof child.pid === 'number') {
    try { process.kill(-child.pid, signal); return true } catch (error) { if (error?.code !== 'ESRCH') { /* fallback */ } }
  }
  try { child.kill(signal); return true } catch { return false }
}

function reapProcessGroup(child) {
  if (IS_WINDOWS || !child || typeof child.pid !== 'number') return
  try { process.kill(-child.pid, 'SIGKILL') } catch { /* gone */ }
}

function waitForChildClose(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolvePromise) => {
    let settled = false
    let timer
    const finish = () => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      child.removeListener('close', finish)
      resolvePromise()
    }
    timer = setTimeout(finish, timeoutMs)
    child.once('close', finish)
  })
}

async function terminateProcessTree(child, graceMs = 500) {
  if (!child || typeof child.pid !== 'number' || child.exitCode !== null || child.signalCode !== null) {
    reapProcessGroup(child)
    return
  }
  killProcessTree(child, 'SIGTERM')
  await waitForChildClose(child, graceMs)
  if (child.exitCode === null && child.signalCode === null) killProcessTree(child, 'SIGKILL')
  reapProcessGroup(child)
}

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--model') out.model = argv[++i]
    else if (arg === '--scenario') out.scenario = argv[++i]
    else if (arg === '--effort') out.effort = argv[++i]
    else if (arg === '--prompt') out.prompt = argv[++i]
    else if (arg === '--keep') out.keep = true
    else if (arg === '--dump') out.dump = argv[++i]
    else if (arg === '--raw-dump') out.rawDump = argv[++i]
    else if (arg === '--strict-key-order') out.strictKeyOrder = true
    else if (arg === '--no-strict-key-order') out.strictKeyOrder = false
    else fail(`unknown argument ${arg}`)
  }
  return out
}

function buildBaseEnv({ home, codexHome, dshHome, modal, tmpDir, envOverrides }) {
  const env = {}
  for (const key of SAFE_ENV_KEYS) {
    if (typeof process.env[key] === 'string') env[key] = process.env[key]
  }
  env.HOME = home
  env.CODEX_HOME = codexHome
  env.DSH_HOME = dshHome
  env.TMPDIR = tmpDir
  env.XDG_CONFIG_HOME = join(home, '.config')
  env.XDG_CACHE_HOME = join(home, '.cache')
  env.XDG_DATA_HOME = join(home, '.local', 'share')
  env.TZ = HARNESS_TIME_ZONE
  env.SHELL = '/bin/bash'
  // Pin unified-exec env defaults that are otherwise restored from the host
  // environment by official Codex's v1 shell snapshot (for example a valid
  // LANG=en_US.UTF-8 overrides UNIFIED_EXEC_ENV's LANG=C.UTF-8, while DSH has
  // no shell snapshot). Keeping both sides pinned removes host locale variance.
  env.LANG = 'C.UTF-8'
  env.LC_ALL = 'C.UTF-8'
  env.LC_CTYPE = 'C.UTF-8'
  env.TERM = 'dumb'
  env.NO_COLOR = '1'
  env.COLORTERM = ''
  env.NO_PROXY = '127.0.0.1,localhost,::1'
  env.no_proxy = env.NO_PROXY
  env.MOCK_API_KEY = 'mock-key'
  env.GIT_ALLOW_PROTOCOL = 'file'
  env.GIT_TERMINAL_PROMPT = '0'
  if (modal) env.DSH_PERMISSION_MODE = modal
  if (envOverrides !== undefined) {
    for (const [key, value] of Object.entries(envOverrides)) {
      if (value === undefined) delete env[key]
      else env[key] = String(value)
    }
  }
  return env
}

const activeResources = { child: undefined, gateway: undefined, workRoot: undefined, keep: false }
let signalExitScheduled = false

function handleTerminationSignal(signal) {
  if (signalExitScheduled) return
  signalExitScheduled = true
  killProcessTree(activeResources.child, 'SIGTERM')
  try { activeResources.gateway?.close?.() } catch { /* best effort */ }
  setTimeout(() => {
    killProcessTree(activeResources.child, 'SIGKILL')
    reapProcessGroup(activeResources.child)
    if (activeResources.workRoot !== undefined && !activeResources.keep) {
      try { rmSync(activeResources.workRoot, { recursive: true, force: true }) } catch { /* best effort */ }
    }
    process.exit(signal === 'SIGINT' ? 130 : 143)
  }, 500)
}
process.once('SIGINT', () => handleTerminationSignal('SIGINT'))
process.once('SIGTERM', () => handleTerminationSignal('SIGTERM'))

function runCommand(command, args, { cwd, env, timeoutMs, onSpawn, allowFailure = false }) {
  const child = spawn(command, args, {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: !IS_WINDOWS,
  })
  activeResources.child = child
  onSpawn?.(child)
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    let timedOut = false
    let killTimer
    let giveUpTimer
    const cleanup = () => {
      clearTimeout(watchdog)
      if (killTimer !== undefined) clearTimeout(killTimer)
      if (giveUpTimer !== undefined) clearTimeout(giveUpTimer)
    }
    const settle = (fn, value) => {
      if (settled) return
      settled = true
      cleanup()
      fn(value)
    }
    const watchdog = setTimeout(() => {
      timedOut = true
      killProcessTree(child, 'SIGTERM')
      killTimer = setTimeout(() => {
        killProcessTree(child, 'SIGKILL')
        reapProcessGroup(child)
      }, 1000)
      giveUpTimer = setTimeout(() => {
        settle(rejectPromise, new Error(`command timed out after ${timeoutMs}ms\n${stdout}\n${stderr}`))
      }, 3000)
    }, timeoutMs)
    child.once('error', (error) => {
      if (activeResources.child === child) activeResources.child = undefined
      settle(rejectPromise, new Error(`failed to spawn ${command}: ${error.message}`))
    })
    child.once('close', (code, signal) => {
      reapProcessGroup(child)
      if (activeResources.child === child) activeResources.child = undefined
      if (timedOut) settle(rejectPromise, new Error(`command timed out after ${timeoutMs}ms (code=${code}, signal=${signal})\n${stdout}\n${stderr}`))
      else if (code !== 0 && !allowFailure) settle(rejectPromise, new Error(`command exited ${code}${signal ? ` (signal ${signal})` : ''}\n${stdout}\n${stderr}`))
      else settle(resolvePromise, { stdout, stderr, code, signal, failed: code !== 0 })
    })
  })
}

function presetOverrideYaml(compactionConfig, bypassHookTrust = true, hookStates, reviewModel, codexCompactionConfig, hostSkillsRead = false, pathlessHostSkills = false, codeModeAllToolsSchema = false, hooksEnvMode, tokenBudget, hookConfig, updatePlanEnabled = false, trustProject = false) {
  const bundlePatch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
  const lines = bundlePatch.split('\n')
  const start = lines.findIndex((line) => /^    - id: preset-codex$/.test(line))
  if (start === -1) fail('cannot find preset-codex row in cordis.patch.yml')
  let end = lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^    - id: /.test(lines[i])) { end = i; break }
  }
  let block = lines.slice(start, end).map((line) => (line.startsWith('    ') ? line.slice(4) : line)).join('\n')
  if (!block.includes('includeDshSkills: true')) fail('preset-codex row has no includeDshSkills: true')
  block = block.replace(/^[ \t]*hooksBypassTrust:[^\n]*(?:\n|$)/m, '')
  block = block.replace(/^[ \t]*webFetch:[^\n]*(?:\n|$)/m, '')
  const trustConfig = [
    'includeDshSkills: false',
    '          webFetch: false',
    `          hooksBypassTrust: ${bypassHookTrust === true}`,
  ]
  if (hostSkillsRead === true) trustConfig.push('          hostSkillsRead: true')
  if (pathlessHostSkills === true) trustConfig.push('          pathlessHostSkills: true')
  if (codeModeAllToolsSchema === true) trustConfig.push('          codeModeAllToolsSchema: true')
  if (trustProject === true) trustConfig.push('          hooksTrustProject: true')
  if (hookStates !== undefined) trustConfig.push(`          hookStates: ${JSON.stringify(hookStates)}`)
  if (reviewModel !== undefined) trustConfig.push(`          reviewModel: ${JSON.stringify(reviewModel)}`)
  if (hooksEnvMode !== undefined) trustConfig.push(`          hooksEnvMode: ${JSON.stringify(hooksEnvMode)}`)
  if (tokenBudget !== undefined) trustConfig.push(`          tokenBudget: ${JSON.stringify(tokenBudget)}`)
  if (hookConfig !== undefined && hookConfig !== null && typeof hookConfig === 'object') {
    for (const [key, value] of Object.entries(hookConfig)) {
      if (value === undefined) continue
      trustConfig.push(`          ${key}: ${JSON.stringify(value)}`)
    }
  }
  block = block.replace('includeDshSkills: true', trustConfig.join('\n'))
  if (updatePlanEnabled === true) {
    const lines = block.split('\n')
    const start = lines.findIndex((line) => /^[ \t]*- id: codex-replica[ \t]*$/.test(line))
    if (start === -1) fail('preset-codex row has no codex-replica row')
    const rowIndent = /^[ \t]*/.exec(lines[start])[0].length
    let end = lines.length
    for (let i = start + 1; i < lines.length; i += 1) {
      const match = /^([ \t]*)- id:/.exec(lines[i])
      if (match !== null && match[1].length <= rowIndent) {
        end = i
        break
      }
    }
    let found = false
    for (let i = start + 1; i < end; i += 1) {
      const match = /^([ \t]*enableUpdatePlan:[ \t]*)(false|true)([ \t]*)$/.exec(lines[i])
      if (match === null) continue
      found = true
      lines[i] = `${match[1]}true${match[3]}`
      break
    }
    if (!found) fail('codex-replica row has no enableUpdatePlan config')
    block = lines.join('\n')
  }
  if (compactionConfig !== undefined) {
    const needle = "name: '@deepseek-ai/dsh-compaction-basic'"
    const index = block.indexOf(needle)
    if (index === -1) fail('preset-codex row has no compaction-basic plugin')
    const lineStart = block.lastIndexOf('\n', index) + 1
    const indent = /^\s*/.exec(block.slice(lineStart))[0]
    const configLines = [`${indent}config:`]
    for (const [key, value] of Object.entries(compactionConfig)) {
      if (typeof value !== 'number' && typeof value !== 'boolean') fail(`unsupported compaction config value for ${key}`)
      configLines.push(`${indent}  ${key}: ${value}`)
    }
    const insertAt = index + needle.length
    block = `${block.slice(0, insertAt)}\n${configLines.join('\n')}${block.slice(insertAt)}`
  }
  if (codexCompactionConfig !== undefined) {
    const needle = "name: '@local/dsh-codex-replica/compaction'"
    const index = block.indexOf(needle)
    if (index === -1) fail('preset-codex row has no codex-compaction plugin')
    const lineStart = block.lastIndexOf('\n', index) + 1
    const indent = /^\s*/.exec(block.slice(lineStart))[0]
    const configLines = [`${indent}config:`]
    for (const [key, value] of Object.entries(codexCompactionConfig)) {
      if (value === undefined) continue
      if (typeof value === 'number' || typeof value === 'boolean') configLines.push(`${indent}  ${key}: ${value}`)
      else if (typeof value === 'string') configLines.push(`${indent}  ${key}: ${JSON.stringify(value)}`)
      else if (value === null || typeof value === 'object') configLines.push(`${indent}  ${key}: ${JSON.stringify(value)}`)
      else fail(`unsupported codex compaction config value for ${key}`)
    }
    const insertAt = index + needle.length
    block = `${block.slice(0, insertAt)}\n${configLines.join('\n')}${block.slice(insertAt)}`
  }
  return block
}


function dshPatch({ gatewayUrl, model, resumeModel, effort, compactionConfig, codexCompactionConfig, modelConfig, reviewModel, bypassHookTrust = true, hookStates, hooksEnvMode, additionalWritableRoots, mcpServers = [], hostSkillsRead = false, pathlessHostSkills = false, codeModeAllToolsSchema = false, tokenBudget, hookConfig, updatePlanEnabled = false, trustProject = false, codexHome, modelCatalogJson }) {
  const contextWindow = modelConfig?.contextWindow ?? 1000000
  const maxTokens = modelConfig?.maxTokens ?? 128000
  const defaultModelConfig = [
    '    provider: codex-replica',
    `    model: ${model}`,
    ...(effort === undefined ? [] : [`    reasoningEffort: ${effort}`]),
  ].join('\n')
  const configuredModels = resumeModel !== undefined && resumeModel !== model ? [model, resumeModel] : [model]
  const modelCatalog = configuredModels.map((entry) => {
    const effortLines = ['off', ...parityReasoningLevels(entry)]
      .map((level) => `              ${level}: ${level === 'off' ? 'none' : level}`)
      .join('\n')
    return `          - id: ${entry}
            name: ${entry}
            contextWindow: ${contextWindow}
            maxTokens: ${maxTokens}
            input:
              - text
              - image
            reasoningEfforts:
${effortLines}`
  }).join('\n')
  const sandboxPolicyConfig = Array.isArray(additionalWritableRoots) && additionalWritableRoots.length > 0
    ? `- id: sandbox-policy
  name: '@deepseek-ai/dsh-sandbox-policy'
  config:
    mode: !!js process.env.DSH_PERMISSION_MODE ?? 'workspace-write'
    workspaceRoot: !!js process.cwd()
    additionalWritableRoots:
${additionalWritableRoots.map((root) => `      - ${JSON.stringify(root)}`).join('\n')}
`
    : ''
  const mcpRows = mcpServers.length === 0 ? '' : `- insert:
    ${mcpServers.map((server) => `- id: mcp-${server.name}
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: ${server.name}
        transport: stdio
        command: ${JSON.stringify(server.command)}
        args: [${(server.args ?? []).map((arg) => JSON.stringify(arg)).join(', ')}]
        failOnStartupError: true`).join('\n    ')}
`
  return `${mcpRows}${presetOverrideYaml(compactionConfig, bypassHookTrust, hookStates, reviewModel, codexCompactionConfig, hostSkillsRead, pathlessHostSkills, codeModeAllToolsSchema, hooksEnvMode, tokenBudget, hookConfig, updatePlanEnabled, trustProject)}
${sandboxPolicyConfig}
- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      wbcn:
        displayName: WorkBuddy (Mock)
        apiKeyEnv: MOCK_API_KEY
        api: openai-completions
        baseURL: ${gatewayUrl}/v1
        reasoning: max
        compat:
          supportsReasoningEffort: true
        models:
${modelCatalog}
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
${defaultModelConfig}
- id: codex-replica-bridge
  name: '@local/dsh-codex-replica/provider'
  config:
    bindings:
      - provider: codex-replica
        upstreamProvider: wbcn
        displayName: Codex Replica (Mock Parity)
        transport: responses
        auth: api-key
        baseURL: ${gatewayUrl}/v1
        apiKeyEnv: MOCK_API_KEY
${codexHome === undefined ? '' : `        codexHome: ${JSON.stringify(codexHome)}\n`}${modelCatalogJson === undefined ? '' : `        modelCatalogJson: ${JSON.stringify(modelCatalogJson)}\n`}- id: agent-preset-registry
  name: '@deepseek-ai/dsh-agent-preset-registry'
  config:
    default: codex
`
}

async function prepareWorkspaceFiles(workspace, files) {
  if (files === undefined) return
  for (const [relativePath, base64] of Object.entries(files)) {
    const target = join(workspace, relativePath)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, Buffer.from(base64, 'base64'))
  }
}

async function prepareTextFiles(root, files) {
  if (files === undefined) return
  for (const [relativePath, text] of Object.entries(files)) {
    const target = join(root, relativePath)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, text)
  }
}

function resolvePlaceholderString(text, context) {
  return String(text)
    .replaceAll('{{CODEX_HOME}}', context.codexHome)
    .replaceAll('{{DSH_HOME}}', context.dshHome)
    .replaceAll('{{WORKSPACE}}', context.workspace)
    .replaceAll('{{HOME}}', context.home)
    .replaceAll('{{NODE}}', process.execPath)
}

function resolveTextPlaceholders(files, context) {
  if (files === undefined) return undefined
  const resolved = {}
  for (const [relativePath, text] of Object.entries(files)) {
    resolved[relativePath] = resolvePlaceholderString(text, context)
  }
  return resolved
}

function resolveScenarioImages(images, context) {
  if (images === undefined) return []
  if (!Array.isArray(images)) fail('scenario images must be an array')
  const resolve = (value) => String(value)
    .replaceAll('{{CODEX_HOME}}', context.codexHome)
    .replaceAll('{{DSH_HOME}}', context.dshHome)
    .replaceAll('{{WORKSPACE}}', context.workspace)
    .replaceAll('{{HOME}}', context.home)
    .replaceAll('{{NODE}}', process.execPath)
  return images.map((entry) => {
    if (typeof entry === 'string') {
      return { file: entry, arg: entry, name: basename(entry) }
    }
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)
      || typeof entry.file !== 'string' || entry.file.length === 0) {
      fail('scenario image entries must be path strings or {file, arg?, name?, mimeType?} objects')
    }
    const arg = resolve(entry.arg ?? entry.file)
    return {
      file: entry.file,
      arg,
      name: resolve(entry.name ?? basename(arg)),
      ...(typeof entry.mimeType === 'string' ? { mimeType: entry.mimeType } : {}),
    }
  })
}

function resolveMcpServers(servers, context) {
  if (servers === undefined) return []
  return servers.map((server) => ({
    ...server,
    command: resolvePlaceholderString(server.command, context),
    args: (server.args ?? []).map((arg) => resolvePlaceholderString(arg, context)),
  }))
}

async function captureWorkspaceFiles(workspace, names) {
  const captures = {}
  for (const name of names ?? []) {
    const path = join(workspace, name)
    captures[name] = existsSync(path) ? await readFile(path, 'utf8') : null
  }
  return captures
}

function parseHookLog(captures, label) {
  const raw = captures?.['hook-log.jsonl']
  if (raw === null || raw === undefined) return null
  return raw.split('\n').filter((line) => line.length > 0).map((line, index) => {
    try {
      return JSON.parse(line)
    } catch {
      fail(`${label}: invalid JSON in captured hook-log.jsonl line ${index + 1}`)
    }
  })
}

function parseCaptureJsonl(captures, file, label) {
  const raw = captures?.[file]
  if (raw === null || raw === undefined) return []
  return raw.split('\n').filter((line) => line.length > 0).map((line, index) => {
    try {
      return JSON.parse(line)
    } catch {
      fail(`${label}: invalid JSON in captured ${file} line ${index + 1}`)
    }
  })
}

function hookEventNames(entries) {
  return entries.map((entry) => entry?.payload?.hook_event_name ?? entry?.hook_event_name)
}

function assertHookEvents(captures, expectedEvents, label) {
  const entries = parseHookLog(captures, label)
  if (entries === null) fail(`${label}: expected hook-log.jsonl but it was not created`)
  const events = hookEventNames(entries)
  if (JSON.stringify(events) !== JSON.stringify(expectedEvents)) {
    fail(`${label}: hook event sequence ${JSON.stringify(events)} != expected ${JSON.stringify(expectedEvents)}`)
  }
  return entries
}

function assertNoHookLog(captures, label) {
  const raw = captures?.['hook-log.jsonl']
  if (raw !== null && raw !== undefined) {
    fail(`${label}: untrusted hooks must not run, but hook-log.jsonl was created`)
  }
}

function verifyHooksContextCaptures({ official, dsh, label }) {
  for (const [side, captures] of [['official', official], ['dsh', dsh]]) {
    assertHookEvents(captures, ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse'], `${label} ${side}`)
  }
}

function verifyHooksDenyCaptures({ official, dsh, label }) {
  for (const [side, captures] of [['official', official], ['dsh', dsh]]) {
    assertHookEvents(captures, ['PreToolUse'], `${label} ${side}`)
  }
}

function verifyHooksRewriteCaptures({ official, dsh, label }) {
  for (const [side, captures] of [['official', official], ['dsh', dsh]]) {
    assertHookEvents(captures, ['PreToolUse'], `${label} ${side}`)
  }
}

function verifyHooksPostBlockCaptures({ official, dsh, label }) {
  for (const [side, captures] of [['official', official], ['dsh', dsh]]) {
    assertHookEvents(captures, ['PostToolUse'], `${label} ${side}`)
  }
}

function verifyHooksStopCaptures({ official, dsh, label }) {
  for (const [side, captures] of [['official', official], ['dsh', dsh]]) {
    assertHookEvents(captures, ['Stop', 'Stop'], `${label} ${side}`)
    const count = String(captures?.['stop-count'] ?? '').trim()
    if (count !== '2') fail(`${label} ${side}: expected stop-count 2, got ${JSON.stringify(count)}`)
  }
}

function verifyHooksUntrustedCaptures({ official, dsh, label }) {
  assertNoHookLog(official, `${label} official`)
  assertNoHookLog(dsh, `${label} dsh`)
}

function verifyHooksConfigCompatCaptures({ official, dsh, label }) {
  for (const [side, captures] of [['official', official], ['dsh', dsh]]) {
    assertHookEvents(captures, ['SessionStart', 'PreModelRequest'], `${label} ${side}`)
  }
}

function verifyHooksRewriteImageCaptures({ official, dsh, label }) {
  for (const [side, captures] of [['official', official], ['dsh', dsh]]) {
    assertHookEvents(captures, ['PreToolUse'], `${label} ${side}`)
  }
}

function verifyHooksEnvCaptures({ official, dsh, label }) {
  const officialEntries = assertHookEvents(official, ['PreToolUse', 'PostToolUse'], `${label} official`)
  const dshEntries = assertHookEvents(dsh, ['PreToolUse', 'PostToolUse'], `${label} dsh`)
  const project = (entry) => {
    const payload = entry?.payload ?? {}
    const env = { ...(entry?.env ?? {}) }
    // Official replays MOCK_API_KEY from the session environment snapshot;
    // DSH scrubs sensitive names (KEY/TOKEN/SECRET/PASSWORD) in hook children.
    // That host-only residual is asserted separately and documented in
    // docs/PARITY.md; compare the remaining cwd/payload/env fields.
    delete env.MOCK_API_KEY
    return {
      processCwd: entry?.processCwd,
      hook_event_name: payload.hook_event_name,
      cwd: payload.cwd,
      model: payload.model,
      permission_mode: payload.permission_mode,
      tool_name: payload.tool_name,
      tool_input: payload.tool_input,
      tool_use_id: payload.tool_use_id,
      tool_response: payload.tool_response,
      env,
    }
  }
  const officialProjected = officialEntries.map(project)
  const dshProjected = dshEntries.map(project)
  if (JSON.stringify(officialProjected) !== JSON.stringify(dshProjected)) {
    fail(`${label}: hook cwd/payload/env mismatch\n- official: ${JSON.stringify(officialProjected)}\n- dsh: ${JSON.stringify(dshProjected)}`)
  }
  if (officialEntries[0]?.env?.MOCK_API_KEY !== true || dshEntries[0]?.env?.MOCK_API_KEY !== false) {
    fail(`${label}: documented hook env residual changed: official MOCK_API_KEY=${JSON.stringify(officialEntries[0]?.env?.MOCK_API_KEY)}, dsh MOCK_API_KEY=${JSON.stringify(dshEntries[0]?.env?.MOCK_API_KEY)}`)
  }
}

function verifyHooksModelRequestCaptures({ official, dsh, fail, label, officialBodies, dshBodies }) {
  const expectedUsage = {
    input_tokens: 10,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 2,
    reasoning_output_tokens: 0,
    total_tokens: 12,
  }
  const projectedSides = {}
  for (const [side, captures, bodies] of [
    ['official', official, officialBodies],
    ['dsh', dsh, dshBodies],
  ]) {
    const sideLabel = `${label} ${side}`
    const pre = parseCaptureJsonl(captures, 'pre-model.jsonl', sideLabel)
    const post = parseCaptureJsonl(captures, 'post-model.jsonl', sideLabel)
    if (pre.length !== 2 || post.length !== 2) {
      fail(`${sideLabel}: expected 2 PreModelRequest and 2 PostModelRequest hooks, got pre=${pre.length} post=${post.length}`)
    }
    const projected = []
    for (let index = 0; index < 2; index += 1) {
      const preEntry = pre[index]
      const postEntry = post[index]
      if (preEntry.hook_event_name !== 'PreModelRequest') {
        fail(`${sideLabel}: pre hook ${index + 1} event=${JSON.stringify(preEntry.hook_event_name)}`)
      }
      if (postEntry.hook_event_name !== 'PostModelRequest') {
        fail(`${sideLabel}: post hook ${index + 1} event=${JSON.stringify(postEntry.hook_event_name)}`)
      }
      for (const field of [
        'kind', 'request_id', 'attempt_number', 'session_id', 'thread_id', 'turn_id',
        'cwd', 'transcript_path', 'model', 'hook_event_name',
      ]) {
        if (!Object.hasOwn(preEntry, field)) fail(`${sideLabel}: PreModelRequest hook missing ${field}`)
      }
      for (const field of ['status', 'error', 'token_usage', 'response_id']) {
        if (!Object.hasOwn(postEntry, field)) fail(`${sideLabel}: PostModelRequest hook missing ${field}`)
      }
      for (const [eventName, entry] of [['PreModelRequest', preEntry], ['PostModelRequest', postEntry]]) {
        if (typeof entry.request_id !== 'string' || entry.request_id.length === 0) {
          fail(`${sideLabel}: ${eventName} request_id must be a non-empty string`)
        }
        if (typeof entry.session_id !== 'string' || entry.session_id.length === 0) {
          fail(`${sideLabel}: ${eventName} session_id must be a non-empty string`)
        }
        if (typeof entry.thread_id !== 'string' || entry.thread_id.length === 0) {
          fail(`${sideLabel}: ${eventName} thread_id must be a non-empty string`)
        }
        if (typeof entry.turn_id !== 'string' || entry.turn_id.length === 0) {
          fail(`${sideLabel}: ${eventName} turn_id must be a non-empty string`)
        }
        if (entry.transcript_path !== null && typeof entry.transcript_path !== 'string') {
          fail(`${sideLabel}: ${eventName} transcript_path must be string or null`)
        }
        if (entry.kind !== 'sampling') fail(`${sideLabel}: ${eventName} kind=${JSON.stringify(entry.kind)}`)
        if (entry.attempt_number !== 1) fail(`${sideLabel}: ${eventName} attempt_number=${JSON.stringify(entry.attempt_number)}`)
        if (entry.model !== 'gpt-5.5') fail(`${sideLabel}: ${eventName} model=${JSON.stringify(entry.model)}`)
      }
      if (preEntry.request_id !== postEntry.request_id) {
        fail(`${sideLabel}: Pre/Post request_id mismatch at request ${index + 1}`)
      }
      if (preEntry.turn_id !== postEntry.turn_id) {
        fail(`${sideLabel}: Pre/Post turn_id mismatch at request ${index + 1}`)
      }
      if (preEntry.session_id !== pre[0].session_id || preEntry.thread_id !== pre[0].thread_id || preEntry.turn_id !== pre[0].turn_id) {
        fail(`${sideLabel}: model request hooks within one turn must share session/thread/turn ids`)
      }
      if (index > 0 && preEntry.request_id === pre[index - 1].request_id) {
        fail(`${sideLabel}: separate model requests must have distinct request_id values`)
      }
      if (postEntry.status !== 'completed' || postEntry.error !== null) {
        fail(`${sideLabel}: completed PostModelRequest must report status=completed,error=null; got ${JSON.stringify({ status: postEntry.status, error: postEntry.error })}`)
      }
      if (JSON.stringify(postEntry.token_usage) !== JSON.stringify(expectedUsage)) {
        fail(`${sideLabel}: PostModelRequest token_usage mismatch: ${JSON.stringify(postEntry.token_usage)}`)
      }
      if (postEntry.response_id !== `resp_mock_${index + 1}`) {
        fail(`${sideLabel}: PostModelRequest response_id=${JSON.stringify(postEntry.response_id)}`)
      }
      if (typeof postEntry.response_id !== 'string') {
        fail(`${sideLabel}: PostModelRequest response_id must be string`)
      }
      projected.push({
        index,
        kind: preEntry.kind,
        attempt_number: preEntry.attempt_number,
        model: preEntry.model,
        pre_hook_event_name: preEntry.hook_event_name,
        post_hook_event_name: postEntry.hook_event_name,
        post_status: postEntry.status,
        post_error: postEntry.error,
        post_token_usage: postEntry.token_usage,
        post_response_id: postEntry.response_id,
        cwdBasename: basename(preEntry.cwd),
      })
    }
    if (Array.isArray(bodies)) {
      if (bodies.length !== 2) fail(`${sideLabel}: expected 2 model requests, got ${bodies.length}`)
      const serialized = JSON.stringify(bodies)
      for (const marker of ['IGNORED-CONTROL', 'SHOULD-NOT-APPEAR']) {
        if (serialized.includes(marker)) {
          fail(`${sideLabel}: PreModelRequest observer output leaked model-visible marker ${marker}`)
        }
      }
    }
    projectedSides[side] = projected
  }
  if (JSON.stringify(projectedSides.official) !== JSON.stringify(projectedSides.dsh)) {
    fail(`${label}: model request hook payload mismatch\n- official: ${JSON.stringify(projectedSides.official)}\n- dsh: ${JSON.stringify(projectedSides.dsh)}`)
  }
}

function verifyHooksPermissionCaptures({ official, dsh, fail, label }) {
  const projectedSides = {}
  for (const [side, captures] of [['official', official], ['dsh', dsh]]) {
    const sideLabel = `${label} ${side}`
    const entries = parseCaptureJsonl(captures, 'permission-log.jsonl', sideLabel)
    if (entries.length !== 1) fail(`${sideLabel}: expected 1 PermissionRequest hook, got ${entries.length}`)
    const entry = entries[0]
    if (entry.hook_event_name !== 'PermissionRequest') fail(`${sideLabel}: hook event=${JSON.stringify(entry.hook_event_name)}`)
    if (Object.hasOwn(entry, 'tool_use_id')) fail(`${sideLabel}: PermissionRequest hook must not carry tool_use_id`)
    for (const idField of ['session_id', 'turn_id']) {
      if (typeof entry[idField] !== 'string' || entry[idField].length === 0) {
        fail(`${sideLabel}: PermissionRequest ${idField} must be a non-empty string`)
      }
    }
    if (entry.transcript_path !== null && typeof entry.transcript_path !== 'string') {
      fail(`${sideLabel}: PermissionRequest transcript_path must be string or null`)
    }
    projectedSides[side] = {
      hook_event_name: entry.hook_event_name,
      permission_mode: entry.permission_mode,
      tool_name: entry.tool_name,
      tool_input: entry.tool_input,
      model: entry.model,
      cwdBasename: basename(entry.cwd),
      hasToolUseId: Object.hasOwn(entry, 'tool_use_id'),
    }
  }
  if (JSON.stringify(projectedSides.official) !== JSON.stringify(projectedSides.dsh)) {
    fail(`${label}: PermissionRequest hook payload mismatch\n- official: ${JSON.stringify(projectedSides.official)}\n- dsh: ${JSON.stringify(projectedSides.dsh)}`)
  }
  const expected = {
    hook_event_name: 'PermissionRequest',
    permission_mode: 'default',
    tool_name: 'Bash',
    tool_input: {
      command: "printf 'PERM-OK'",
      description: 'run printf',
      sandbox_permissions: 'require_escalated',
    },
    model: 'gpt-5.5',
    cwdBasename: 'workspace',
    hasToolUseId: false,
  }
  if (JSON.stringify(projectedSides.official) !== JSON.stringify(expected)) {
    fail(`${label}: PermissionRequest hook payload differs from expected: ${JSON.stringify(projectedSides.official)}`)
  }
}

function verifyHooksMcpToolCaptures({ official, dsh, fail, label, officialBodies, dshBodies }) {
  const projectedSides = {}
  for (const [side, captures, bodies] of [
    ['official', official, officialBodies],
    ['dsh', dsh, dshBodies],
  ]) {
    const sideLabel = `${label} ${side}`
    const entries = parseCaptureJsonl(captures, 'mcp-hook-log.jsonl', sideLabel)
    if (entries.length !== 2) fail(`${sideLabel}: expected 2 MCP hook tool calls, got ${entries.length}`)
    const outputs = entries.map((entry) => entry?.arguments?.output)
    if (!outputs.every((output) => typeof output === 'string')) {
      fail(`${sideLabel}: MCP hook tool arguments must contain string output: ${JSON.stringify(entries)}`)
    }
    if (!outputs[0].includes('MCP-HOOK ') || !outputs[0].includes("printf 'MCP-OK'")) {
      fail(`${sideLabel}: UserPromptSubmit MCP hook input was not expanded: ${JSON.stringify(outputs[0])}`)
    }
    if (!outputs[1].includes('MCP DENIED ') || !outputs[1].includes("printf 'MCP-OK'")) {
      fail(`${sideLabel}: PreToolUse MCP hook input was not expanded: ${JSON.stringify(outputs[1])}`)
    }
    if (JSON.stringify(bodies).includes('${prompt}') || JSON.stringify(bodies).includes('${tool_input.command}')) {
      fail(`${sideLabel}: unexpanded hook input placeholder leaked into model request`)
    }
    if (!JSON.stringify(bodies).includes('MCP-HOOK ') || !JSON.stringify(bodies).includes('MCP DENIED ')) {
      fail(`${sideLabel}: MCP hook output did not reach the model request`)
    }
    projectedSides[side] = entries
  }
  if (JSON.stringify(projectedSides.official) !== JSON.stringify(projectedSides.dsh)) {
    fail(`${label}: MCP hook input mismatch\n- official: ${JSON.stringify(projectedSides.official)}\n- dsh: ${JSON.stringify(projectedSides.dsh)}`)
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function assertEventOrder(actual, expected, label) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    fail(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

function verifyHooksTranscriptCaptures({ official, dsh, fail, label }) {
  const projectedSides = {}
  const expectedEvents = [
    'SessionStart', 'UserPromptSubmit',
    'PreModelRequest', 'PostModelRequest', 'PreToolUse', 'PostToolUse',
    'PreModelRequest', 'PostModelRequest', 'PreToolUse', 'PostToolUse',
    'PreModelRequest', 'PostModelRequest', 'Stop', 'SessionEnd',
  ]
  const expectedCounts = new Map()
  for (const event of expectedEvents) expectedCounts.set(event, (expectedCounts.get(event) ?? 0) + 1)
  for (const [side, captures] of [['official', official], ['dsh', dsh]]) {
    const sideLabel = `${label} ${side}`
    const entries = parseCaptureJsonl(captures, 'transcript-log.jsonl', sideLabel)
    if (entries.length !== expectedEvents.length) {
      fail(`${sideLabel}: expected ${expectedEvents.length} transcript hook snapshots, got ${entries.length}: ${JSON.stringify(entries.map((entry) => entry.event))}`)
    }
    const actualCounts = new Map()
    for (const entry of entries) actualCounts.set(entry.event, (actualCounts.get(entry.event) ?? 0) + 1)
    for (const [event, count] of expectedCounts) {
      if (actualCounts.get(event) !== count) {
        fail(`${sideLabel}: expected ${count} ${event} transcript hook snapshots, got ${actualCounts.get(event) ?? 0}: ${JSON.stringify(entries.map((entry) => entry.event))}`)
      }
    }
    if (entries[0]?.event !== 'SessionStart' || entries[entries.length - 1]?.event !== 'SessionEnd') {
      fail(`${sideLabel}: transcript hook sequence must start at SessionStart and end at SessionEnd: ${JSON.stringify(entries.map((entry) => entry.event))}`)
    }
    const indicesFor = (event) => entries.map((entry, index) => entry.event === event ? index : -1).filter((index) => index >= 0)
    for (const [before, after] of [['PreModelRequest', 'PostModelRequest'], ['PreToolUse', 'PostToolUse']]) {
      const beforeIndices = indicesFor(before)
      const afterIndices = indicesFor(after)
      if (beforeIndices.length !== afterIndices.length || beforeIndices.some((index, pair) => index >= afterIndices[pair])) {
        fail(`${sideLabel}: ${before}/${after} pairing order invalid: ${JSON.stringify(entries.map((entry) => entry.event))}`)
      }
    }
    const lastPostModel = Math.max(...indicesFor('PostModelRequest'))
    const stopIndex = indicesFor('Stop')[0]
    if (stopIndex < lastPostModel || indicesFor('SessionEnd')[0] < stopIndex) {
      fail(`${sideLabel}: Stop/SessionEnd ordering invalid: ${JSON.stringify(entries.map((entry) => entry.event))}`)
    }
    const byEvent = new Map()
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]
      if (entry.transcript_exists !== true) fail(`${sideLabel}: ${entry.event} snapshot could not read transcript_path`)
      if (entry.transcript_path_kind !== 'rollout') {
        fail(`${sideLabel}: ${entry.event} transcript_path is not rollout-shaped: ${JSON.stringify(entry.transcript_path_kind)}`)
      }
      if (side === 'dsh' && entry.transcript_private_mode !== true) {
        fail(`${sideLabel}: ${entry.event} shadow transcript is not mode 0600`)
      }
      const hookTurn = entry.hook_turn_id
      if (hookTurn !== null && !UUID_RE.test(String(hookTurn))) {
        fail(`${sideLabel}: ${entry.event} hook turn_id is not a UUID: ${JSON.stringify(hookTurn)}`)
      }
      if (entry.turn_matches_transcript === false) {
        fail(`${sideLabel}: ${entry.event} hook turn_id ${JSON.stringify(hookTurn)} does not match transcript turn_context ${JSON.stringify(entry.last_turn_context_turn_id)}`)
      }
      if (entry.has_task_complete !== (entry.event === 'SessionEnd')) {
        fail(`${sideLabel}: ${entry.event} task_complete timing mismatch: ${entry.has_task_complete}`)
      }
      if ((entry.response_item_types ?? []).includes('function_call') && entry.response_item_types.filter((type) => type === 'function_call').length > 1) {
        fail(`${sideLabel}: ${entry.event} transcript has duplicate function_call items: ${JSON.stringify(entry.response_item_types)}`)
      }
      const projected = {
        event: entry.event,
        turn_id_kind: hookTurn === null ? 'absent' : 'uuid',
        turn_matches_transcript: entry.turn_matches_transcript,
        has_task_complete: entry.has_task_complete,
        response_items: entry.response_items,
        line_sequence: entry.line_sequence,
        world_states: entry.world_states,
        compacted: entry.compacted,
      }
      if (!byEvent.has(entry.event)) byEvent.set(entry.event, [])
      byEvent.get(entry.event).push(projected)
    }
    const initial = entries[0]
    const expectedShape = [
      'session_meta',
      'event_msg:task_started',
      'response_item:message:developer',
      'response_item:message:user',
      'world_state',
      'turn_context',
      'event_msg:thread_settings_applied',
    ]
    if (JSON.stringify(initial.initial_shape) !== JSON.stringify(expectedShape)) {
      fail(`${sideLabel}: initial rollout line order mismatch: ${JSON.stringify(initial.initial_shape)}`)
    }
    if (!Array.isArray(initial.initial_developer_texts) || initial.initial_developer_texts.length !== 3) {
      fail(`${sideLabel}: initial developer message parts mismatch: ${JSON.stringify(initial.initial_developer_texts)}`)
    }
    if (!initial.initial_developer_texts[0]?.startsWith('<skills_instructions>')
      || !initial.initial_developer_texts[1]?.startsWith('<permissions instructions>')
      || !initial.initial_developer_texts[2]?.startsWith('<tools>')) {
      fail(`${sideLabel}: initial developer message part order mismatch`)
    }
    if (typeof initial.initial_base_instructions_text !== 'string' || initial.initial_base_instructions_text.length === 0) {
      fail(`${sideLabel}: initial session_meta.base_instructions.text is missing`)
    }
    if (initial.initial_base_instructions_provenance?.type !== 'model'
      || initial.initial_base_instructions_provenance?.model !== initial.initial_world_state?.model) {
      fail(`${sideLabel}: initial session_meta.base_instructions.provenance mismatch: ${JSON.stringify(initial.initial_base_instructions_provenance)}`)
    }
    if (!initial.initial_env_text?.startsWith('<environment_context>')) {
      fail(`${sideLabel}: initial environment context missing`)
    }
    if (initial.initial_world_state === null || typeof initial.initial_world_state !== 'object') {
      fail(`${sideLabel}: initial world_state missing`)
    }
    projectedSides[side] = {
      events: Object.fromEntries([...byEvent.entries()].sort(([left], [right]) => left.localeCompare(right))),
      initial: {
        shape: initial.initial_shape,
        developer_texts: initial.initial_developer_texts,
        base_instructions_text: initial.initial_base_instructions_text,
        base_instructions_provenance: initial.initial_base_instructions_provenance,
        env_text: initial.initial_env_text,
        world_state: initial.initial_world_state,
        world_state_keys: initial.initial_world_state_keys,
      },
    }
  }
  for (const event of Object.keys(projectedSides.official.events)) {
    const officialSnapshots = projectedSides.official.events[event] ?? []
    const dshSnapshots = projectedSides.dsh.events[event] ?? []
    const count = Math.max(officialSnapshots.length, dshSnapshots.length)
    for (let snapshot = 0; snapshot < count; snapshot += 1) {
      const officialLines = officialSnapshots[snapshot]?.line_sequence ?? []
      const dshLines = dshSnapshots[snapshot]?.line_sequence ?? []
      const length = Math.max(officialLines.length, dshLines.length)
      for (let index = 0; index < length; index += 1) {
        if (officialLines[index] !== dshLines[index]) {
          fail(`${label}: transcript line_sequence mismatch ${event}[${snapshot}] at index ${index}: official=${JSON.stringify(officialLines[index])} dsh=${JSON.stringify(dshLines[index])}\n- official-tail: ${JSON.stringify(officialLines.slice(Math.max(0, index - 3), index + 6))}\n- dsh-tail: ${JSON.stringify(dshLines.slice(Math.max(0, index - 3), index + 6))}`)
        }
      }
    }
  }
  if (JSON.stringify(projectedSides.official) !== JSON.stringify(projectedSides.dsh)) {
    fail(`${label}: transcript shadow semantics mismatch\n- official: ${JSON.stringify(projectedSides.official)}\n- dsh: ${JSON.stringify(projectedSides.dsh)}`)
  }
}

function verifyHooksTranscriptRichCaptures({ official, dsh, fail, label }) {
  const expectedEvents = [
    'SessionStart', 'UserPromptSubmit', 'PreModelRequest', 'PostModelRequest',
    'PreModelRequest', 'PostModelRequest', 'Stop', 'SessionEnd',
  ]
  const projectedSides = {}
  for (const [side, captures] of [['official', official], ['dsh', dsh]]) {
    const sideLabel = `${label} ${side}`
    const entries = parseCaptureJsonl(captures, 'transcript-log.jsonl', sideLabel)
    if (entries.length !== expectedEvents.length) {
      fail(`${sideLabel}: expected ${expectedEvents.length} rich transcript snapshots, got ${entries.length}: ${JSON.stringify(entries.map((entry) => entry.event))}`)
    }
    if (JSON.stringify(entries.map((entry) => entry.event)) !== JSON.stringify(expectedEvents)) {
      fail(`${sideLabel}: rich transcript hook sequence mismatch: ${JSON.stringify(entries.map((entry) => entry.event))}`)
    }
    const projected = []
    for (const [entryIndex, entry] of entries.entries()) {
      if (entry.transcript_exists !== true || entry.transcript_path_kind !== 'rollout') {
        fail(`${sideLabel}: ${entry.event} transcript missing or not rollout-shaped`)
      }
      if (side === 'dsh' && entry.transcript_private_mode !== true) {
        fail(`${sideLabel}: ${entry.event} shadow transcript is not mode 0600`)
      }
      if (entry.turn_matches_transcript === false) {
        fail(`${sideLabel}: ${entry.event} hook turn_id does not match transcript turn_context`)
      }
      if (entry.has_task_complete !== (entry.event === 'SessionEnd')) {
        fail(`${sideLabel}: ${entry.event} task_complete timing mismatch: ${entry.has_task_complete}`)
      }
      if (entry.initial_base_instructions_text === null || entry.initial_base_instructions_text.length === 0) {
        fail(`${sideLabel}: ${entry.event} base_instructions missing`)
      }
      if (entry.initial_base_instructions_provenance?.type !== 'model') {
        fail(`${sideLabel}: ${entry.event} base_instructions provenance mismatch`)
      }
      if (entry.world_states.length < 1) fail(`${sideLabel}: ${entry.event} world_state missing`)
      if (entry.world_states[0].full !== true
        || entry.world_states[0].keys.includes('agents_md')
        || entry.world_states[0].keys.includes('environments')) {
        fail(`${sideLabel}: ${entry.event} unexpected initial world_state shape`)
      }
      if (entry.world_states[0].model_catalog !== 'ea1a55de2973a50e2e404222c5499c24df5591ed'
        || entry.world_states[0].model_catalog_change !== '1249afa31bb6ca3f3209d8debe2bd75f03e223a0') {
        fail(`${sideLabel}: ${entry.event} model_catalog hashes mismatch: ${JSON.stringify({ catalog: entry.world_states[0].model_catalog, change: entry.world_states[0].model_catalog_change })}`)
      }
      const projectedEntry = {
        event: entry.event,
        turn_id_kind: entry.hook_turn_id === null ? 'absent' : 'uuid',
        turn_matches_transcript: entry.turn_matches_transcript,
        has_task_complete: entry.has_task_complete,
        initial_shape: entry.initial_shape,
        initial_developer_texts: entry.initial_developer_texts,
        initial_base_instructions_text: entry.initial_base_instructions_text,
        initial_base_instructions_provenance: entry.initial_base_instructions_provenance,
        initial_env_text: entry.initial_env_text,
        world_states: entry.world_states,
        response_items: entry.response_items,
        compacted: entry.compacted,
      }
      projected.push(projectedEntry)
    }
    const hasToolSearch = projected.some((entry) => entry.response_items.some((item) => item.type === 'tool_search_output' && Array.isArray(item.tools) && item.tools.length > 0))
    if (!hasToolSearch) fail(`${sideLabel}: expected non-empty tool_search_output.tools in rich transcript`)
    projectedSides[side] = projected
  }
  if (JSON.stringify(projectedSides.official) !== JSON.stringify(projectedSides.dsh)) {
    fail(`${label}: rich transcript mismatch\n- official: ${JSON.stringify(projectedSides.official)}\n- dsh: ${JSON.stringify(projectedSides.dsh)}`)
  }
}

const SHADOW_COMPACTED_UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi

function canonicalizeShadowCompactedValue(value, key = '') {
  if (typeof value === 'string') {
    let text = value.replace(SHADOW_COMPACTED_UUID_RE, '<uuid>')
    if (text === 'codex-<uuid>') text = '<uuid>'
    if (key === 'message' || key === 'text') return text
    if (/^retained_/.test(text)) return '<retained>'
    if (/^msg_/.test(text)) return '<msg>'
    if (/^tso_/.test(text)) return '<tso>'
    if (/^resp_/.test(text)) return '<resp>'
    return text
  }
  if (Array.isArray(value)) return value.map((entry) => canonicalizeShadowCompactedValue(entry))
  if (value === null || typeof value !== 'object') return value
  const out = {}
  for (const [childKey, child] of Object.entries(value)) {
    if (childKey === 'history_sequence' || childKey === 'sampled_through_sequence') {
      out[childKey] = typeof child === 'number' ? '<number>' : child
    } else if (childKey === 'create_time') {
      out[childKey] = typeof child === 'number' ? '<time>' : child
    } else {
      out[childKey] = canonicalizeShadowCompactedValue(child, childKey)
    }
  }
  return out
}

function sortShadowKeys(value) {
  if (Array.isArray(value)) return value.map(sortShadowKeys)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortShadowKeys(value[key])]))
}

function canonicalizeShadowItemCompletedEvent(payload) {
  const item = payload?.item
  let canonicalItem
  if (item?.type === 'UserMessage') {
    canonicalItem = {
      type: 'UserMessage',
      id: '<user-id>',
      content: canonicalizeShadowCompactedValue(item.content),
    }
  } else if (item?.type === 'AgentMessage') {
    canonicalItem = {
      type: 'AgentMessage',
      id: '<agent-id>',
      content: canonicalizeShadowCompactedValue(item.content),
    }
  } else if (item?.type === 'ContextCompaction') {
    canonicalItem = { type: 'ContextCompaction', id: '<compaction-id>' }
  } else if (item?.type === 'Reasoning') {
    canonicalItem = {
      type: 'Reasoning',
      id: '<reasoning-id>',
      summary_text: canonicalizeShadowCompactedValue(item.summary_text),
      raw_content: canonicalizeShadowCompactedValue(item.raw_content),
    }
  } else if (item?.type === 'FileChange') {
    canonicalItem = canonicalizeShadowCompactedValue(item)
  } else if (item?.type === 'CommandExecution') {
    canonicalItem = {
      ...canonicalizeShadowCompactedValue(item),
      process_id: '<pid>',
      duration: '<duration>',
    }
  } else {
    canonicalItem = canonicalizeShadowCompactedValue(item)
  }
  return sortShadowKeys({
    type: payload?.type,
    thread_id: '<uuid>',
    turn_id: '<uuid>',
    item: canonicalItem,
    started_at_ms: typeof payload?.started_at_ms === 'number' ? '<ms>' : payload?.started_at_ms,
    completed_at_ms: typeof payload?.completed_at_ms === 'number' ? '<ms>' : payload?.completed_at_ms,
  })
}

function canonicalizeShadowItemCompletedEvents(entry, sideLabel, fail) {
  const assistantIds = new Set(
    (Array.isArray(entry?.assistant_response_item_ids) ? entry.assistant_response_item_ids : [])
      .filter((id) => typeof id === 'string' && id.length > 0),
  )
  const events = Array.isArray(entry?.item_completed_events) ? entry.item_completed_events : []
  const canonical = []
  for (const payload of events) {
    if (payload?.type !== 'item_completed') {
      fail(`${sideLabel}: unexpected item_completed payload type: ${JSON.stringify(payload?.type)}`)
    }
    if (typeof payload.thread_id !== 'string' || typeof payload.turn_id !== 'string') {
      fail(`${sideLabel}: item_completed missing thread_id/turn_id`)
    }
    if (!Number.isInteger(payload.started_at_ms) || !Number.isInteger(payload.completed_at_ms)) {
      fail(`${sideLabel}: item_completed timestamps must be integers: ${JSON.stringify(payload)}`)
    }
    const item = payload.item
    if (item === null || typeof item !== 'object' || typeof item.type !== 'string') {
      fail(`${sideLabel}: item_completed missing item payload`)
    }
    if (item.type === 'AgentMessage') {
      if (typeof item.id !== 'string' || !assistantIds.has(item.id)) {
        fail(`${sideLabel}: AgentMessage item_completed id does not match an assistant response item: ${JSON.stringify(item.id)}`)
      }
    } else if (item.type === 'UserMessage' || item.type === 'ContextCompaction') {
      if (!UUID_RE.test(String(item.id ?? ''))) {
        fail(`${sideLabel}: ${item.type} item_completed id is not a UUID: ${JSON.stringify(item.id)}`)
      }
    } else if (item.type === 'CommandExecution' || item.type === 'Reasoning' || item.type === 'FileChange') {
      if (typeof item.id !== 'string' || item.id.length === 0) {
        fail(`${sideLabel}: ${item.type} item_completed missing id`)
      }
    } else {
      fail(`${sideLabel}: unexpected item_completed item type: ${item.type}`)
    }
    canonical.push(canonicalizeShadowItemCompletedEvent(payload))
  }
  return canonical
}

function verifyShadowCompactionCaptures({ official, dsh, fail, label }) {
  const sides = {}
  const finalSnapshots = {}
  const finalLineSequences = {}
  const hasSummaryCompactionBySide = {}
  for (const [side, captures] of [['official', official], ['dsh', dsh]]) {
    const sideLabel = `${label} ${side}`
    const entries = parseCaptureJsonl(captures, 'transcript-log.jsonl', sideLabel)
    const compactedEntries = entries.filter((entry) => Array.isArray(entry.compacted) && entry.compacted.length > 0)
    if (compactedEntries.length === 0) {
      fail(`${sideLabel}: no shadow transcript snapshot contained a compacted record`)
    }
    const preCompact = entries.filter((entry) => entry.event === 'PreCompact')
    const postCompact = entries.filter((entry) => entry.event === 'PostCompact')
    for (const entry of [...preCompact, ...postCompact]) {
      if (entry.transcript_exists !== true || entry.transcript_path_kind !== 'rollout') {
        fail(`${sideLabel}: ${entry.event} transcript missing or not rollout-shaped`)
      }
      if (side === 'dsh' && entry.transcript_private_mode !== true) {
        fail(`${sideLabel}: ${entry.event} shadow transcript is not mode 0600`)
      }
      if (entry.hook_turn_id !== null && !UUID_RE.test(String(entry.hook_turn_id))) {
        fail(`${sideLabel}: ${entry.event} hook turn_id is not a UUID`)
      }
      if (entry.event === 'PostCompact' && entry.turn_matches_transcript === false) {
        fail(`${sideLabel}: ${entry.event} hook turn_id does not match transcript turn_context`)
      }
    }
    for (const entry of entries) {
      for (const compacted of entry.compacted ?? []) {
        if (compacted === null || typeof compacted !== 'object') fail(`${sideLabel}: compacted payload is not an object`)
        if (typeof compacted.message !== 'string') fail(`${sideLabel}: compacted.message must be a string`)
        if (!Array.isArray(compacted.replacement_history) || compacted.replacement_history.length === 0) {
          fail(`${sideLabel}: compacted.replacement_history must be a non-empty array`)
        }
        if (!Array.isArray(compacted.replacement_history_metadata)
          || compacted.replacement_history_metadata.length !== compacted.replacement_history.length) {
          fail(`${sideLabel}: compacted.replacement_history_metadata must align with replacement_history`)
        }
        if (compacted.retained_context === null || typeof compacted.retained_context !== 'object') {
          fail(`${sideLabel}: compacted.retained_context missing`)
        }
        if (!Number.isInteger(compacted.window_number) || compacted.window_number < 1) {
          fail(`${sideLabel}: compacted.window_number invalid: ${JSON.stringify(compacted.window_number)}`)
        }
        for (const key of ['first_window_id', 'previous_window_id', 'window_id']) {
          if (!UUID_RE.test(String(compacted[key] ?? ''))) fail(`${sideLabel}: compacted.${key} is not a UUID`)
        }
        for (const metadata of compacted.replacement_history_metadata) {
          if (!Number.isInteger(metadata.history_sequence) || !Number.isInteger(metadata.sampled_through_sequence)) {
            fail(`${sideLabel}: compacted metadata sequence values must be integers`)
          }
          if (typeof metadata.client_authored !== 'boolean') fail(`${sideLabel}: compacted metadata.client_authored must be boolean`)
          if (metadata.retained_source !== undefined) {
            const retained = compacted.retained_context.user_messages?.find((entry) => entry.revision === metadata.retained_source.revision)
            if (retained === undefined
              || retained.message_id !== metadata.retained_source.id?.message_id
              || retained.turn_id !== metadata.retained_source.id?.turn_id
              || retained.order !== metadata.user_input_order
              || metadata.retained_source.id?.role !== 'user'
              || metadata.retained_source.complete !== true) {
              fail(`${sideLabel}: retained_source metadata does not match retained_context user message`)
            }
          }
        }
        if (compacted.resume_metadata === null || typeof compacted.resume_metadata !== 'object') {
          fail(`${sideLabel}: compacted.resume_metadata missing`)
        }
      }
    }
    const latestEntry = compactedEntries.at(-1)
    const latestCompacted = latestEntry.compacted.at(-1)
    const canonical = canonicalizeShadowCompactedValue(latestCompacted)
    canonical.window_relationships = {
      first_equals_previous: latestCompacted.first_window_id === latestCompacted.previous_window_id,
      window_differs_from_first: latestCompacted.window_id !== latestCompacted.first_window_id,
    }
    canonical.compaction_response_id_kind = latestCompacted.compaction_response_id === null ? 'null' : 'string'
    const preIds = preCompact.map((entry) => entry.hook_turn_id).filter((id) => typeof id === 'string')
    const postIds = postCompact.map((entry) => entry.hook_turn_id).filter((id) => typeof id === 'string')
    const preItems = preCompact[0]?.response_items ?? []
    const postItems = postCompact[0]?.response_items ?? []
    const hasSummaryCompaction = typeof canonical.message === 'string' && canonical.message.length > 0
    if (hasSummaryCompaction) {
      const prefixMatches = preItems.every((item, index) => JSON.stringify(item) === JSON.stringify(postItems[index]))
      const appendedSummary = postItems.length === preItems.length + 1
        && prefixMatches
        && postItems.at(-1)?.type === 'message'
        && postItems.at(-1)?.role === 'assistant'
      const noSummaryItem = postItems.length === preItems.length && prefixMatches
      if (!appendedSummary && !noSummaryItem) {
        fail(`${sideLabel}: PostCompact transcript response items mismatch summary-compaction shape`)
      }
    } else if (JSON.stringify(postItems) !== JSON.stringify(preItems)) {
      fail(`${sideLabel}: token-budget rollover must not append a compaction-summary response item`)
    }
    const postEntry = postCompact.at(-1) ?? latestEntry
    const postItemCompleted = canonicalizeShadowItemCompletedEvents(postEntry, sideLabel, fail)
    const hasContextCompactionItem = postItemCompleted.some((payload) => payload.item?.type === 'ContextCompaction')
    if (!hasContextCompactionItem) {
      fail(`${sideLabel}: PostCompact transcript must contain a ContextCompaction item_completed event`)
    }
    const finalEntry = entries.at(-1)
    finalSnapshots[side] = {
      event: finalEntry?.event,
      item_completed_events: canonicalizeShadowItemCompletedEvents(finalEntry, sideLabel, fail),
    }
    finalLineSequences[side] = Array.isArray(finalEntry?.line_sequence) ? finalEntry.line_sequence : []
    hasSummaryCompactionBySide[side] = hasSummaryCompaction
    sides[side] = {
      compacted: canonical,
      postcompact_has_compacted: postCompact.some((entry) => (entry.compacted?.length ?? 0) > 0),
      precompact_turn_matches: preCompact.map((entry) => entry.turn_matches_transcript),
      postcompact_turn_matches: postCompact.map((entry) => entry.turn_matches_transcript),
      precompact_response_items: preCompact.map((entry) => sortShadowKeys(canonicalizeShadowCompactedValue(entry.response_items))),
      postcompact_response_items: postCompact.map((entry) => sortShadowKeys(canonicalizeShadowCompactedValue(entry.response_items))),
      postcompact_item_completed_events: postItemCompleted,
      pre_compact_turn_ids_equal: preIds.length > 0 && preIds.every((id) => id === preIds[0]),
      post_compact_turn_ids_equal: postIds.length > 0 && postIds.every((id) => id === postIds[0]),
    }
  }
  if (JSON.stringify(sides.official) !== JSON.stringify(sides.dsh)) {
    fail(`${label}: compacted shadow record mismatch\n- official: ${JSON.stringify(sides.official)}\n- dsh: ${JSON.stringify(sides.dsh)}`)
  }
  const trimToCompaction = (lines) => {
    const index = lines.findIndex((line) => line === 'event_msg:item_completed:ContextCompaction')
    return index === -1 ? lines : lines.slice(0, index + 1)
  }
  const officialCompactionLines = trimToCompaction(finalLineSequences.official)
  const dshCompactionLines = trimToCompaction(finalLineSequences.dsh)
  if (hasSummaryCompactionBySide.official && hasSummaryCompactionBySide.dsh
    && JSON.stringify(officialCompactionLines) !== JSON.stringify(dshCompactionLines)) {
    const count = Math.max(officialCompactionLines.length, dshCompactionLines.length)
    let mismatch = `lengths ${officialCompactionLines.length}/${dshCompactionLines.length}`
    for (let index = 0; index < count; index += 1) {
      if (officialCompactionLines[index] !== dshCompactionLines[index]) {
        mismatch = `index ${index}: official=${JSON.stringify(officialCompactionLines[index])} dsh=${JSON.stringify(dshCompactionLines[index])}`
        break
      }
    }
    fail(`${label}: compaction transcript line_sequence mismatch (${mismatch})\n- official: ${JSON.stringify(officialCompactionLines)}\n- dsh: ${JSON.stringify(dshCompactionLines)}`)
  }
  const truncateThroughContextCompaction = (events) => {
    const index = events.findIndex((payload) => payload.item?.type === 'ContextCompaction')
    return index === -1 ? events : events.slice(0, index + 1)
  }
  const officialFinal = finalSnapshots.official
  const dshFinal = finalSnapshots.dsh
  const officialFinalEvents = officialFinal.event === dshFinal.event
    ? officialFinal.item_completed_events
    : truncateThroughContextCompaction(officialFinal.item_completed_events)
  const dshFinalEvents = officialFinal.event === dshFinal.event
    ? dshFinal.item_completed_events
    : truncateThroughContextCompaction(dshFinal.item_completed_events)
  if (JSON.stringify(officialFinalEvents) !== JSON.stringify(dshFinalEvents)) {
    fail(`${label}: final item_completed events mismatch\n- official: ${JSON.stringify(officialFinalEvents)}\n- dsh: ${JSON.stringify(dshFinalEvents)}`)
  }
}

const RLITE_TOP_LEVEL_TOOLS = Object.freeze({
  clock: '056c51947a5ff3696d9903c0056dda49a7b4a700',
  'clock.sleep': 'd950878350d3930efdf6960ff2a2209affa5961f',
  collaboration: '1a57bec22b804d9b7cd49b48ad24adfd4a1feea1',
  'collaboration.followup_task': '8af28fd0b803a052209ece91fc9f67d124318928',
  'collaboration.interrupt_agent': '2267464134322564b477c2071a43759fd536efa3',
  'collaboration.list_agents': 'd987d2a1e82acbbae7443d42e8f2d95193658cf8',
  'collaboration.send_message': 'b819d4153e4de3810e02069a09a02d792d729740',
  'collaboration.spawn_agent': 'e3493e61338461281ddd55ea9d35be74eb4746cf',
  'collaboration.wait_agent': 'dc7676a6bd8dfdc175b52d69b71c14b1c6e276fd',
  functions: '1280f4a8681f8bc4035e99ba9c8e3ba2e657c6af',
  'functions.exec': 'a6089751b6c1f019a2bed7bc49b45485f3cabc04',
  'functions.list_agent_models': '6105a2354578e5d703f3519aeaf24b5731662c77',
  'functions.request_user_input_async': '32fcc4bbb4a5ae6aa165ae1cabca86d57a4189aa',
  'functions.send_message_to_user_async': 'b388117d8c0f58308a6af0cefd17f4cb89a44d36',
  'functions.wait': '4c5f0afb6eaa30c948be423b972535b5bc88a95a',
})

function verifyShadowModelSwitchCaptures({ official, dsh, fail, label }) {
  const expectedEvents = [
    'SessionStart', 'UserPromptSubmit', 'PreModelRequest', 'PostModelRequest', 'Stop', 'SessionEnd',
    'SessionStart', 'UserPromptSubmit', 'PreModelRequest', 'PostModelRequest', 'Stop', 'SessionEnd',
  ]
  const sides = {}
  for (const [side, captures] of [['official', official], ['dsh', dsh]]) {
    const sideLabel = `${label} ${side}`
    const entries = parseCaptureJsonl(captures, 'transcript-log.jsonl', sideLabel)
    if (entries.length !== expectedEvents.length
      || JSON.stringify(entries.map((entry) => entry.event)) !== JSON.stringify(expectedEvents)) {
      fail(`${sideLabel}: model-switch hook sequence mismatch: ${JSON.stringify(entries.map((entry) => entry.event))}`)
    }
    const projected = []
    for (const [entryIndex, entry] of entries.entries()) {
      if (entry.transcript_exists !== true || entry.transcript_path_kind !== 'rollout') {
        fail(`${sideLabel}: ${entry.event} transcript missing or not rollout-shaped`)
      }
      if (side === 'dsh' && entry.transcript_private_mode !== true) {
        fail(`${sideLabel}: ${entry.event} shadow transcript is not mode 0600`)
      }
      if (entry.hook_turn_id !== null && entry.turn_matches_transcript === false) {
        fail(`${sideLabel}: ${entry.event} hook turn_id does not match transcript turn_context`)
      }
      if (typeof entry.initial_base_instructions_text !== 'string' || entry.initial_base_instructions_text.length === 0) {
        fail(`${sideLabel}: ${entry.event} base_instructions missing`)
      }
      if (entry.initial_base_instructions_provenance?.type !== 'model'
        || entry.session_meta_base_instructions_model !== 'gpt-6.2-sol') {
        fail(`${sideLabel}: ${entry.event} base_instructions provenance/model mismatch: ${JSON.stringify({
          provenance: entry.initial_base_instructions_provenance,
          model: entry.session_meta_base_instructions_model,
        })}`)
      }
      if (entry.initial_world_state?.model?.model !== 'gpt-6.2-sol'
        || entry.initial_world_state?.model?.instructions !== '440b3749b9afb75ffe5450aa278279d15894564e'
        || entry.initial_world_state?.collaboration_mode?.model !== 'gpt-6.2-sol'
        || entry.initial_world_state?.collaboration_mode?.instructions !== 'dfd53114f5f6f9f5fd7816370d0bf2847806246d'
        || entry.initial_world_state?.multi_agent_mode?.mode !== 'explicitRequestOnly'
        || entry.initial_world_state?.multi_agent_mode?.usage_hint_hash !== '288fbaaba4ce0b63e4443b2df37dce92bfe45839'
        || entry.initial_world_state?.multi_agent_usage_hint !== '288fbaaba4ce0b63e4443b2df37dce92bfe45839'
        || entry.initial_world_state?.model_catalog !== 'ea1a55de2973a50e2e404222c5499c24df5591ed'
        || entry.initial_world_state?.model_catalog_change !== '1249afa31bb6ca3f3209d8debe2bd75f03e223a0') {
        fail(`${sideLabel}: ${entry.event} RLite initial world_state mismatch: ${JSON.stringify({
          model: entry.initial_world_state?.model,
          collaboration_mode: entry.initial_world_state?.collaboration_mode,
          multi_agent_mode: entry.initial_world_state?.multi_agent_mode,
          multi_agent_usage_hint: entry.initial_world_state?.multi_agent_usage_hint,
          model_catalog: entry.initial_world_state?.model_catalog,
          model_catalog_change: entry.initial_world_state?.model_catalog_change,
        })}`)
      }
      if (JSON.stringify(entry.initial_world_state_keys) !== JSON.stringify([
        'agents_md', 'apps_instructions', 'collaboration_mode', 'context_window_guidance',
        'environments', 'environments_instructions', 'git_attribution', 'host_skills',
        'managed_developer_instructions', 'model', 'model_catalog', 'model_catalog_change',
        'multi_agent_mode', 'multi_agent_usage_hint', 'permissions', 'persistent_mode',
        'plugins_instructions', 'realtime', 'skills', 'tools', 'top_level_tools',
      ])) {
        fail(`${sideLabel}: ${entry.event} RLite initial world_state keys mismatch: ${JSON.stringify(entry.initial_world_state_keys)}`)
      }
      if (JSON.stringify(entry.initial_world_state?.top_level_tools) !== JSON.stringify(RLITE_TOP_LEVEL_TOOLS)) {
        fail(`${sideLabel}: ${entry.event} RLite top_level_tools hashes mismatch: ${JSON.stringify(entry.initial_world_state?.top_level_tools)}`)
      }
      if (entry.developer_item_texts.length < 4
        || entry.developer_item_texts[0].length !== 25933
        || entry.developer_item_texts[1].length !== 4613
        || entry.developer_item_texts[2].length !== 2400
        || entry.developer_item_texts[3].length !== 271) {
        fail(`${sideLabel}: ${entry.event} RLite initial developer item texts mismatch: ${JSON.stringify(entry.developer_item_texts.map((text) => text.length))}`)
      }
      if (entry.additional_tools_items.length !== 1
        || entry.additional_tools_items[0].digest !== 'e1258cfb450b345b3e42e97388deb973314ac377') {
        fail(`${sideLabel}: ${entry.event} RLite additional_tools item mismatch: ${JSON.stringify(entry.additional_tools_items)}`)
      }
      if (entryIndex >= 6 && entry.event === 'SessionStart') {
        if (entry.developer_item_texts.length !== 7
          || entry.developer_item_texts[4].length !== 18288
          || entry.developer_item_texts[5].length !== 2160
          || entry.developer_item_texts[6].length !== 271
          || JSON.stringify(entry.developer_item_metadata.slice(4).map((item) => item.kinds)) !== JSON.stringify([
            ['model.instructions'],
            ['multi_agent.role_instructions'],
            ['multi_agent.mode_instructions'],
          ])) {
          fail(`${sideLabel}: ${entry.event} RLite resumed model-switch developer items mismatch: ${JSON.stringify({
            lengths: entry.developer_item_texts.map((text) => text.length),
            kinds: entry.developer_item_metadata.map((item) => item.kinds),
          })}`)
        }
      }
      const worldStates = entry.world_states.map((state) => ({
        full: state.full,
        keys: state.keys,
        model: state.model,
        collaboration_mode: state.collaboration_mode,
        multi_agent_mode: state.multi_agent_mode,
        multi_agent_usage_hint: state.multi_agent_usage_hint,
        top_level_tools: state.top_level_tools,
        model_catalog: state.model_catalog,
        model_catalog_change: state.model_catalog_change,
        agents_md: state.agents_md,
        environments: state.environments,
      }))
      const hasSecondWindow = entry.world_states.length === 2
      if (hasSecondWindow) {
        const patch = worldStates[1]
        if (patch.full !== false
          || JSON.stringify(patch.keys) !== JSON.stringify(['collaboration_mode', 'model', 'multi_agent_mode', 'multi_agent_usage_hint'])
          || JSON.stringify(patch.model) !== JSON.stringify({ model: 'gpt-6.3-astra', instructions: '4b1ce7945a8b0cc984a79d9be1ddca0a190bd090' })
          || JSON.stringify(patch.collaboration_mode) !== JSON.stringify({ model: 'gpt-6.3-astra' })
          || JSON.stringify(patch.multi_agent_mode) !== JSON.stringify({ usage_hint_hash: '6da0a1bd7585ae5c859fe5b4a3e1adc727648855' })
          || patch.multi_agent_usage_hint !== '6da0a1bd7585ae5c859fe5b4a3e1adc727648855') {
          fail(`${sideLabel}: ${entry.event} RLite model-switch world_state patch mismatch: ${JSON.stringify(patch)}`)
        }
      }
      projected.push({
        event: entry.event,
        hook_model: entry.hook_model,
        base_instructions_model: entry.session_meta_base_instructions_model,
        initial_shape: entry.initial_shape,
        line_sequence: entry.line_sequence,
        initial_developer_items: entry.developer_item_texts.slice(0, 4),
        developer_item_texts: entry.developer_item_texts,
        developer_item_metadata: entry.developer_item_metadata,
        item_completed_events: canonicalizeShadowItemCompletedEvents(entry, sideLabel, fail),
        initial_env_text: entry.initial_env_text,
        initial_world_state: sortShadowKeys(entry.initial_world_state),
        additional_tools_items: entry.additional_tools_items,
        world_states: worldStates,
        response_items: sortShadowKeys(canonicalizeShadowCompactedValue(entry.response_items)),
      })
    }
    const final = projected.at(-1)
    const finalTurnContexts = entries.at(-1).turn_contexts
    const finalTurnModels = finalTurnContexts.map((context) => `${context.model}:${context.comp_hash}`)
    if (JSON.stringify(finalTurnModels) !== JSON.stringify(['gpt-6.2-sol:3000', 'gpt-6.3-astra:3000'])) {
      fail(`${sideLabel}: final turn_context model history mismatch: ${JSON.stringify(finalTurnModels)}`)
    }
    if (final.world_states.length !== 2 || final.world_states[0].full !== true || final.world_states[1].full !== false) {
      fail(`${sideLabel}: final model-switch world_state history mismatch: ${JSON.stringify(final.world_states.map((state) => state.full))}`)
    }
    const hookModels = entries.map((entry) => entry.hook_model)
    if (JSON.stringify(hookModels) !== JSON.stringify([
      'gpt-6.2-sol', 'gpt-6.2-sol', 'gpt-6.2-sol', 'gpt-6.2-sol', 'gpt-6.2-sol', null,
      'gpt-6.3-astra', 'gpt-6.3-astra', 'gpt-6.3-astra', 'gpt-6.3-astra', 'gpt-6.3-astra', null,
    ])) {
      fail(`${sideLabel}: model-switch hook model sequence mismatch: ${JSON.stringify(hookModels)}`)
    }
    sides[side] = {
      snapshots: projected,
      hook_models: hookModels,
      final_turn_contexts: finalTurnContexts.map((context) => ({
        model: context.model,
        comp_hash: context.comp_hash,
        root_equals_turn: context.turn_id === context.root_turn_id,
      })),
      final_world_states: final.world_states,
      final_response_items: final.response_items,
    }
  }
  if (JSON.stringify(sides.official) !== JSON.stringify(sides.dsh)) {
    fail(`${label}: model-switch shadow transcript mismatch\n- official: ${JSON.stringify(sides.official)}\n- dsh: ${JSON.stringify(sides.dsh)}`)
  }
}

function verifyShadowClassicModelSwitchCaptures({ official, dsh, fail, label }) {
  const expectedEvents = [
    'SessionStart', 'UserPromptSubmit', 'PreModelRequest', 'PostModelRequest', 'Stop', 'SessionEnd',
    'SessionStart', 'UserPromptSubmit', 'PreModelRequest', 'PostModelRequest', 'Stop', 'SessionEnd',
  ]
  const sides = {}
  for (const [side, captures] of [['official', official], ['dsh', dsh]]) {
    const sideLabel = `${label} ${side}`
    const entries = parseCaptureJsonl(captures, 'transcript-log.jsonl', sideLabel)
    if (entries.length !== expectedEvents.length
      || JSON.stringify(entries.map((entry) => entry.event)) !== JSON.stringify(expectedEvents)) {
      fail(`${sideLabel}: classic model-switch hook sequence mismatch: ${JSON.stringify(entries.map((entry) => entry.event))}`)
    }
    const projected = []
    for (const entry of entries) {
      if (entry.transcript_exists !== true || entry.transcript_path_kind !== 'rollout') {
        fail(`${sideLabel}: ${entry.event} transcript missing or not rollout-shaped`)
      }
      if (side === 'dsh' && entry.transcript_private_mode !== true) {
        fail(`${sideLabel}: ${entry.event} shadow transcript is not mode 0600`)
      }
      if (entry.hook_turn_id !== null && entry.turn_matches_transcript === false) {
        fail(`${sideLabel}: ${entry.event} hook turn_id does not match transcript turn_context`)
      }
      if (entry.initial_base_instructions_text?.length !== 21299) {
        fail(`${sideLabel}: ${entry.event} custom catalog base_instructions length mismatch: ${entry.initial_base_instructions_text?.length}`)
      }
      if (entry.initial_base_instructions_provenance?.type !== 'model'
        || entry.initial_base_instructions_provenance?.model !== 'gpt-5.5'
        || entry.session_meta_base_instructions_model !== 'gpt-5.5') {
        fail(`${sideLabel}: ${entry.event} base_instructions provenance/model mismatch`)
      }
      if (JSON.stringify(entry.initial_world_state_keys) !== JSON.stringify([
        'agents_md', 'apps_instructions', 'collaboration_mode', 'context_window_guidance',
        'environments', 'environments_instructions', 'git_attribution', 'host_skills',
        'managed_developer_instructions', 'model', 'model_catalog', 'model_catalog_change',
        'multi_agent_mode', 'permissions', 'persistent_mode', 'plugins_instructions',
        'realtime', 'skills', 'tools',
      ])) {
        fail(`${sideLabel}: ${entry.event} classic initial world_state keys mismatch: ${JSON.stringify(entry.initial_world_state_keys)}`)
      }
      if (entry.initial_world_state?.model !== 'gpt-5.5'
        || entry.initial_world_state?.model_catalog !== 'ea1a55de2973a50e2e404222c5499c24df5591ed'
        || entry.initial_world_state?.model_catalog_change !== 'ac203c904e8ea2b62419de56ecd37acd45a7eeaa') {
        fail(`${sideLabel}: ${entry.event} classic custom catalog world_state mismatch`)
      }
      const worldStates = entry.world_states.map((state) => ({
        full: state.full,
        keys: state.keys,
        model: state.model,
        collaboration_mode: state.collaboration_mode,
        multi_agent_mode: state.multi_agent_mode,
        model_catalog: state.model_catalog,
        model_catalog_change: state.model_catalog_change,
        agents_md: state.agents_md,
        environments: state.environments,
      }))
      if (worldStates.length === 2) {
        const patch = worldStates[1]
        if (patch.full !== false
          || JSON.stringify(patch.keys) !== JSON.stringify(['collaboration_mode', 'model'])
          || patch.model !== 'gpt-5.5-alt'
          || JSON.stringify(patch.collaboration_mode) !== JSON.stringify({ model: 'gpt-5.5-alt' })) {
          fail(`${sideLabel}: ${entry.event} classic model-switch world_state patch mismatch: ${JSON.stringify(patch)}`)
        }
      }
      projected.push({
        event: entry.event,
        hook_model: entry.hook_model,
        base_instructions_text: entry.initial_base_instructions_text,
        base_instructions_provenance: entry.initial_base_instructions_provenance,
        initial_shape: entry.initial_shape,
        line_sequence: entry.line_sequence,
        developer_item_texts: entry.developer_item_texts,
        developer_item_metadata: entry.developer_item_metadata,
        item_completed_events: canonicalizeShadowItemCompletedEvents(entry, sideLabel, fail),
        initial_developer_metadata: entry.developer_item_metadata.slice(0, 1),
        initial_world_state: sortShadowKeys(entry.initial_world_state),
        initial_world_state_keys: entry.initial_world_state_keys,
        world_states: worldStates,
        response_items: sortShadowKeys(canonicalizeShadowCompactedValue(entry.response_items)),
      })
    }
    const finalEntry = entries.at(-1)
    const finalTurnContexts = finalEntry.turn_contexts
    const finalTurnModels = finalTurnContexts.map((context) => `${context.model}:${context.comp_hash}`)
    if (JSON.stringify(finalTurnModels) !== JSON.stringify(['gpt-5.5:2911', 'gpt-5.5-alt:2911'])) {
      fail(`${sideLabel}: final classic turn_context model history mismatch: ${JSON.stringify(finalTurnModels)}`)
    }
    const finalDeveloperTexts = finalEntry.developer_item_texts
    const finalDeveloperMetadata = finalEntry.developer_item_metadata
    if (finalDeveloperTexts.length !== 2
      || finalDeveloperTexts[0].length !== 7208
      || finalDeveloperTexts[1].length !== 21454
      || !finalDeveloperTexts[1].startsWith('<model_switch>\nThe user was previously using a different model.')
      || JSON.stringify(finalDeveloperMetadata[1]?.kinds) !== JSON.stringify(['model_switch.instructions'])
      || finalDeveloperMetadata[1]?.hasTurnId !== true
      || finalDeveloperMetadata[1]?.hasCreateTime !== true) {
      fail(`${sideLabel}: final classic developer items mismatch: ${JSON.stringify(finalDeveloperTexts.map((text) => [text.length, text.slice(0, 80)]))}`)
    }
    const hookModels = entries.map((entry) => entry.hook_model)
    if (JSON.stringify(hookModels) !== JSON.stringify([
      'gpt-5.5', 'gpt-5.5', 'gpt-5.5', 'gpt-5.5', 'gpt-5.5', null,
      'gpt-5.5-alt', 'gpt-5.5-alt', 'gpt-5.5-alt', 'gpt-5.5-alt', 'gpt-5.5-alt', null,
    ])) {
      fail(`${sideLabel}: classic model-switch hook model sequence mismatch: ${JSON.stringify(hookModels)}`)
    }
    sides[side] = {
      snapshots: projected,
      hook_models: hookModels,
      final_turn_contexts: finalTurnContexts.map((context) => ({
        model: context.model,
        comp_hash: context.comp_hash,
        root_equals_turn: context.turn_id === context.root_turn_id,
      })),
      final_world_states: projected.at(-1).world_states,
      final_response_items: projected.at(-1).response_items,
      final_developer_item_texts: finalDeveloperTexts,
      final_developer_item_metadata: finalDeveloperMetadata,
    }
  }
  if (JSON.stringify(sides.official) !== JSON.stringify(sides.dsh)) {
    fail(`${label}: classic model-switch shadow transcript mismatch\n- official: ${JSON.stringify(sides.official)}\n- dsh: ${JSON.stringify(sides.dsh)}`)
  }
}

function verifyShadowTokenBudgetFallbackReminderCaptures({ official, dsh, fail, label }) {
  const expectedEvents = ['SessionStart', 'SessionEnd', 'SessionStart', 'SessionEnd']
  const sides = {}
  for (const [side, captures] of [['official', official], ['dsh', dsh]]) {
    const sideLabel = `${label} ${side}`
    const entries = parseCaptureJsonl(captures, 'transcript-log.jsonl', sideLabel)
    if (entries.length !== expectedEvents.length
      || JSON.stringify(entries.map((entry) => entry.event)) !== JSON.stringify(expectedEvents)) {
      fail(`${sideLabel}: fallback-reminder hook sequence mismatch: ${JSON.stringify(entries.map((entry) => entry.event))}`)
    }
    const stable = []
    const full = []
    for (const entry of entries) {
      if (entry.transcript_exists !== true || entry.transcript_path_kind !== 'rollout') {
        fail(`${sideLabel}: ${entry.event} transcript missing or not rollout-shaped`)
      }
      if (side === 'dsh' && entry.transcript_private_mode !== true) {
        fail(`${sideLabel}: ${entry.event} shadow transcript is not mode 0600`)
      }
      if (entry.hook_turn_id !== null && entry.turn_matches_transcript === false) {
        fail(`${sideLabel}: ${entry.event} hook turn_id does not match transcript turn_context`)
      }
      if (Array.isArray(entry.compacted) && entry.compacted.length > 0) {
        fail(`${sideLabel}: ${entry.event} fallback-reminder must not emit a compacted record`)
      }
      if (entry.initial_base_instructions_provenance?.type !== 'model'
        || entry.initial_base_instructions_provenance?.model !== 'gpt-5.5'
        || entry.session_meta_base_instructions_model !== 'gpt-5.5') {
        fail(`${sideLabel}: ${entry.event} base_instructions provenance/model mismatch`)
      }
      if (JSON.stringify(entry.initial_world_state_keys) !== JSON.stringify([
        'agents_md', 'apps_instructions', 'collaboration_mode', 'context_window',
        'context_window_guidance', 'environments', 'environments_instructions',
        'git_attribution', 'host_skills', 'managed_developer_instructions', 'model',
        'model_catalog', 'model_catalog_change', 'multi_agent_mode', 'permissions',
        'persistent_mode', 'plugins_instructions', 'realtime', 'skills', 'tools',
      ])) {
        fail(`${sideLabel}: ${entry.event} fallback-reminder initial world_state keys mismatch: ${JSON.stringify(entry.initial_world_state_keys)}`)
      }
      if (entry.initial_world_state?.context_window !== '/root'
        || entry.initial_world_state?.model !== 'gpt-5.5'
        || entry.initial_world_state?.model_catalog !== 'ea1a55de2973a50e2e404222c5499c24df5591ed'
        || entry.initial_world_state?.model_catalog_change !== '1249afa31bb6ca3f3209d8debe2bd75f03e223a0') {
        fail(`${sideLabel}: ${entry.event} fallback-reminder world_state mismatch: ${JSON.stringify({
          context_window: entry.initial_world_state?.context_window,
          model: entry.initial_world_state?.model,
          model_catalog: entry.initial_world_state?.model_catalog,
          model_catalog_change: entry.initial_world_state?.model_catalog_change,
        })}`)
      }
      stable.push({
        event: entry.event,
        hook_model: entry.hook_model,
        initial_shape: entry.initial_shape,
        initial_base_instructions_text: entry.initial_base_instructions_text,
        initial_world_state: sortShadowKeys(entry.initial_world_state),
        initial_world_state_keys: entry.initial_world_state_keys,
        response_items: sortShadowKeys(canonicalizeShadowCompactedValue(entry.response_items)),
        item_completed_events: canonicalizeShadowItemCompletedEvents(entry, sideLabel, fail),
        world_states: sortShadowKeys(canonicalizeShadowCompactedValue(entry.world_states)),
      })
      full.push({
        line_sequence: entry.line_sequence,
        developer_item_texts: entry.developer_item_texts,
        developer_item_metadata: entry.developer_item_metadata,
        turn_context_models: entry.turn_contexts.map((context) => `${context.model}:${context.comp_hash}`),
        response_items: sortShadowKeys(canonicalizeShadowCompactedValue(entry.response_items)),
        item_completed_events: canonicalizeShadowItemCompletedEvents(entry, sideLabel, fail),
        world_states: sortShadowKeys(canonicalizeShadowCompactedValue(entry.world_states)),
      })
    }
    const finalEntry = entries.at(-1)
    const finalDeveloperTexts = finalEntry.developer_item_texts
    if (!finalDeveloperTexts.includes('Reminder: 0 left')
      || !finalDeveloperTexts.includes('Save state now.')
      || JSON.stringify(finalEntry.developer_item_metadata.map((item) => item.kinds)) !== JSON.stringify([
        ['host_skills.instructions', 'permissions.instructions', 'tools.deferred_namespaces'],
        ['token_budget.reminder'],
        ['compaction.auto_fallback_prompt'],
      ])) {
      fail(`${sideLabel}: fallback-reminder developer notices mismatch: ${JSON.stringify({
        texts: finalDeveloperTexts,
        kinds: finalEntry.developer_item_metadata.map((item) => item.kinds),
      })}`)
    }
    const finalItemTypes = full.at(-1).item_completed_events.map((payload) => payload.item?.type)
    if (JSON.stringify(finalItemTypes) !== JSON.stringify(['UserMessage', 'AgentMessage', 'UserMessage', 'AgentMessage'])) {
      fail(`${sideLabel}: fallback-reminder item_completed sequence mismatch: ${JSON.stringify(finalItemTypes)}`)
    }
    if (entries.some((entry) => Array.isArray(entry.compacted) && entry.compacted.length > 0)) {
      fail(`${sideLabel}: fallback-reminder unexpectedly contains compacted records`)
    }
    sides[side] = {
      // The initial SessionStart and final SessionEnd transcripts are
      // line-for-line comparable. Between them DSH generates token-budget
      // notices/started-turn context lazily on the next pre-step, so the
      // intermediate snapshots are compared on stable item/world fields only.
      initial: { stable: stable[0], full: full[0] },
      intermediate: stable.slice(1, -1),
      final: { stable: stable.at(-1), full: full.at(-1) },
    }
  }
  if (JSON.stringify(sides.official) !== JSON.stringify(sides.dsh)) {
    fail(`${label}: fallback-reminder shadow transcript mismatch\n- official: ${JSON.stringify(sides.official)}\n- dsh: ${JSON.stringify(sides.dsh)}`)
  }
}

function verifyHooksEnvExactCaptures({ official, dsh, fail, label }) {
  const projectedSides = {}
  for (const [side, captures] of [['official', official], ['dsh', dsh]]) {
    const entries = parseCaptureJsonl(captures, 'env-exact-log.jsonl', `${label} ${side}`)
    if (entries.length !== 1) fail(`${label} ${side}: expected 1 env hook, got ${entries.length}`)
    const env = entries[0].env ?? {}
    const normalizePath = (value) => String(value ?? '').split(':').filter((part) => part.length > 0 && !part.includes('codex-arg0') && !part.endsWith('/codex-path')).join(':')
    const projected = { ...env }
    projected.PATH = normalizePath(env.PATH)
    // DSH_HOME intentionally points at each side's isolated profile home.
    projected.DSH_HOME = env.DSH_HOME === null || env.DSH_HOME === undefined ? null : 'present'
    projectedSides[side] = projected
  }
  if (JSON.stringify(projectedSides.official) !== JSON.stringify(projectedSides.dsh)) {
    fail(`${label}: official-mode hook env mismatch\n- official: ${JSON.stringify(projectedSides.official)}\n- dsh: ${JSON.stringify(projectedSides.dsh)}`)
  }
  if (projectedSides.official.MOCK_API_KEY !== 'mock-key' || projectedSides.dsh.MOCK_API_KEY !== 'mock-key') {
    fail(`${label}: official-mode hook env did not replay MOCK_API_KEY`)
  }
  if (projectedSides.official.DSH_HOME !== 'present' || projectedSides.dsh.DSH_HOME !== 'present') {
    fail(`${label}: official-mode hook env did not replay DSH_HOME`)
  }
}

function verifyHooksTrustConfigCaptures({ officialBodies, dshBodies, label, fail }) {
  for (const [side, bodies] of [['official', officialBodies], ['dsh', dshBodies]]) {
    if (!Array.isArray(bodies) || bodies.length === 0) fail(`${label} ${side}: no captured requests`)
    const serialized = JSON.stringify(bodies)
    if (!serialized.includes('TRUST-CONFIG-CTX')) {
      fail(`${label} ${side}: config.toml [hooks.state] trusted hash did not enable the hook`)
    }
    if (serialized.includes('UNTRUSTED-CONFIG-CTX')) {
      fail(`${label} ${side}: untrusted sibling hook unexpectedly ran`)
    }
  }
}

function verifyHooksTomlConfigCaptures({ officialBodies, dshBodies, label, fail }) {
  for (const [side, bodies] of [['official', officialBodies], ['dsh', dshBodies]]) {
    if (!Array.isArray(bodies) || bodies.length === 0) fail(`${label} ${side}: no captured requests`)
    if (!JSON.stringify(bodies).includes('TOML-CONFIG-CTX')) {
      fail(`${label} ${side}: config.toml TOML hook declaration did not inject context`)
    }
  }
}

function verifyHooksPluginLayerCaptures({ official, dsh, fail, label, officialBodies, dshBodies }) {
  const projectedSides = {}
  for (const [side, captures, bodies] of [
    ['official', official, officialBodies],
    ['dsh', dsh, dshBodies],
  ]) {
    const sideLabel = `${label} ${side}`
    const entries = parseCaptureJsonl(captures, 'plugin-layer-log.jsonl', sideLabel)
    if (entries.length !== 1) fail(`${sideLabel}: expected 1 plugin hook call, got ${entries.length}`)
    const entry = entries[0]
    if (entry.event !== 'SessionStart') fail(`${sideLabel}: plugin hook event mismatch: ${entry.event}`)
    if (entry.pluginRoot !== entry.claudeRoot) fail(`${sideLabel}: PLUGIN_ROOT/CLAUDE_PLUGIN_ROOT mismatch`)
    if (entry.pluginData !== entry.claudeData) fail(`${sideLabel}: PLUGIN_DATA/CLAUDE_PLUGIN_DATA mismatch`)
    if (!String(entry.pluginRoot).endsWith('/plugins/cache/test/sample/local')) {
      fail(`${sideLabel}: PLUGIN_ROOT does not point at the plugin cache root: ${entry.pluginRoot}`)
    }
    if (!String(entry.pluginData).endsWith('/plugins/data/sample-test')) {
      fail(`${sideLabel}: PLUGIN_DATA does not point at the isolated plugin data root: ${entry.pluginData}`)
    }
    if (side === 'official' && !UUID_RE.test(String(entry.sessionId))) {
      fail(`${sideLabel}: plugin hook session_id is not a UUID`)
    }
    if (typeof entry.sessionId !== 'string' || entry.sessionId.length === 0) {
      fail(`${sideLabel}: plugin hook session_id is missing`)
    }
    if (!JSON.stringify(bodies).includes('PLUGIN-LAYER-CTX')) {
      fail(`${sideLabel}: plugin hook additionalContext did not reach the model request`)
    }
    projectedSides[side] = {
      event: entry.event,
      rootSuffix: '/plugins/cache/test/sample/local',
      dataSuffix: '/plugins/data/sample-test',
      cwdName: String(entry.cwd ?? '').split('/').at(-1),
    }
  }
  if (JSON.stringify(projectedSides.official) !== JSON.stringify(projectedSides.dsh)) {
    fail(`${label}: plugin hook env projection mismatch\n- official: ${JSON.stringify(projectedSides.official)}\n- dsh: ${JSON.stringify(projectedSides.dsh)}`)
  }
}

function verifyHooksPluginMcpCaptures({ official, dsh, fail, label, officialBodies, dshBodies }) {
  const projectedSides = {}
  for (const [side, captures, bodies] of [
    ['official', official, officialBodies],
    ['dsh', dsh, dshBodies],
  ]) {
    const sideLabel = `${label} ${side}`
    const entries = parseCaptureJsonl(captures, 'plugin-mcp-log.jsonl', sideLabel)
    if (entries.length !== 1) fail(`${sideLabel}: expected 1 plugin MCP hook call, got ${entries.length}`)
    const entry = entries[0]
    if (typeof entry?.args?.output !== 'string' || !entry.args.output.includes('PLUGIN-MCP-CTX')) {
      fail(`${sideLabel}: plugin MCP hook arguments missing output template: ${JSON.stringify(entry)}`)
    }
    if (!JSON.stringify(bodies).includes('PLUGIN-MCP-CTX')) {
      fail(`${sideLabel}: plugin MCP hook additionalContext did not reach the model request`)
    }
    if (entry.env?.configured !== 'flag-value') {
      fail(`${sideLabel}: configured MCP server env was not applied: ${JSON.stringify(entry.env)}`)
    }
    if (side === 'dsh') {
      if (!String(entry.env.pluginRoot).endsWith('/plugins/cache/test/sample/local')
        || entry.env.pluginRoot !== entry.env.claudeRoot
        || !String(entry.env.pluginData).endsWith('/plugins/data/sample-test')
        || entry.env.pluginData !== entry.env.claudeData) {
        fail(`${sideLabel}: plugin MCP hook did not receive plugin env: ${JSON.stringify(entry.env)}`)
      }
    } else if (entry.env.pluginRoot !== null || entry.env.pluginData !== null) {
      // Official Codex does not pass plugin handler env into MCP server processes.
      fail(`${sideLabel}: unexpected official plugin MCP env: ${JSON.stringify(entry.env)}`)
    }
    projectedSides[side] = {
      output: entry.args.output,
      configured: entry.env.configured,
    }
  }
  if (JSON.stringify(projectedSides.official) !== JSON.stringify(projectedSides.dsh)) {
    fail(`${label}: plugin MCP hook projection mismatch\n- official: ${JSON.stringify(projectedSides.official)}\n- dsh: ${JSON.stringify(projectedSides.dsh)}`)
  }
}

function verifyHooksContextBodies(expectedContexts) {
  return ({ officialBodies, dshBodies, fail, label }) => {
    for (const [side, bodies] of [['official', officialBodies], ['dsh', dshBodies]]) {
      const serialized = JSON.stringify(bodies)
      for (const expected of expectedContexts) {
        if (!serialized.includes(expected)) {
          fail(`${label} ${side}: expected hook context ${JSON.stringify(expected)} did not reach the model request`)
        }
      }
    }
  }
}

function summarizeSubagentTranscript(path) {
  if (typeof path !== 'string' || path.length === 0) return null
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return { exists: false }
  }
  const lines = text.split('\n').filter((line) => line.length > 0).map((line) => JSON.parse(line))
  const meta = lines.find((line) => line.type === 'session_meta')?.payload
  const firstWorldState = lines.find((line) => line.type === 'world_state')?.payload?.state
  const responseItems = []
  for (const line of lines) {
    if (line.type !== 'response_item') continue
    const item = line.payload ?? {}
    if (item.type === 'message') {
      const textContent = (item.content ?? [])
        .filter((part) => part?.type === 'input_text' || part?.type === 'output_text')
        .map((part) => part.text)
        .join('\n')
      if (item.role !== 'user' && item.role !== 'assistant') continue
      if (textContent.startsWith('<environment_context>') || textContent.startsWith('<skills_instructions>') || textContent.startsWith('<permissions')) continue
      responseItems.push({ type: 'message', role: item.role, text: textContent })
    } else if (item.type === 'reasoning') {
      responseItems.push({ type: 'reasoning', summary: (item.summary ?? []).map((part) => part?.text ?? '') })
    } else if (item.type === 'function_call') {
      responseItems.push({ type: 'function_call', name: item.name, call_id: item.call_id, arguments: item.arguments })
    } else if (item.type === 'custom_tool_call') {
      responseItems.push({ type: 'custom_tool_call', name: item.name, call_id: item.call_id, input: item.input })
    } else if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      responseItems.push({ type: item.type, call_id: item.call_id, output: String(item.output ?? '').replace(/Wall time: [0-9.]+ seconds/g, 'Wall time: <time>') })
    } else if (item.type === 'tool_search_call') {
      responseItems.push({ type: 'tool_search_call', call_id: item.call_id, arguments: item.arguments })
    } else if (item.type === 'tool_search_output') {
      responseItems.push({ type: 'tool_search_output', call_id: item.call_id })
    }
  }
  const turnContexts = lines.filter((line) => line.type === 'turn_context').map((line) => line.payload?.turn_id ?? null)
  return {
    exists: true,
    rollout: /\/sessions\/\d{4}\/\d{2}\/\d{2}\/rollout-.*\.jsonl$/.test(path),
    metaId: meta?.id ?? null,
    baseInstructionsLength: typeof meta?.base_instructions?.text === 'string' ? meta.base_instructions.text.length : null,
    baseInstructionsProvenance: meta?.base_instructions?.provenance ?? null,
    worldStateModel: firstWorldState?.model ?? null,
    worldStateCatalog: firstWorldState?.model_catalog ?? null,
    worldStateCatalogChange: firstWorldState?.model_catalog_change ?? null,
    worldStateAgentsMd: firstWorldState?.agents_md ?? null,
    source: meta?.source ?? null,
    threadSource: meta?.thread_source ?? null,
    turnContexts,
    responseItems,
    hasTaskComplete: lines.some((line) => line.type === 'event_msg' && line.payload?.type === 'task_complete'),
  }
}

function verifyHooksSubagentCaptures({ official, dsh, fail, label }) {
  const normalizeOpaque = (value) => String(value ?? '')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/"(nickname|agent_id|agent_name)":"[^"]*"/g, '"$1":"<opaque>"')
  const normalizeParentItems = (items) => items.map((item) => {
    if (item.type === 'function_call') {
      return { ...item, arguments: normalizeOpaque(item.arguments) }
    }
    if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      return { ...item, output: normalizeOpaque(item.output) }
    }
    return item
  })
  const sides = {}
  for (const [side, captures] of [['official', official], ['dsh', dsh]]) {
    const sideLabel = `${label} ${side}`
    const entries = parseCaptureJsonl(captures, 'subagent-log.jsonl', sideLabel)
    if (entries.length !== 2) fail(`${sideLabel}: expected SubagentStart+SubagentStop, got ${JSON.stringify(entries.map((entry) => entry.event))}`)
    if (entries[0].event !== 'SubagentStart' || entries[1].event !== 'SubagentStop') {
      fail(`${sideLabel}: unexpected subagent hook order: ${JSON.stringify(entries.map((entry) => entry.event))}`)
    }
    const start = entries[0]
    const stop = entries[1]
    if (side === 'official' && (!UUID_RE.test(String(start.session_id)) || !UUID_RE.test(String(stop.session_id)))) {
      fail(`${sideLabel}: subagent hook session_id is not a UUID`)
    }
    if (typeof start.session_id !== 'string' || start.session_id.length === 0
      || typeof start.agent_id !== 'string' || start.agent_id.length === 0) {
      fail(`${sideLabel}: subagent hook session_id/agent_id missing`)
    }
    if (start.session_id !== stop.session_id) fail(`${sideLabel}: SubagentStart/Stop session_id differ`)
    if (start.agent_id !== stop.agent_id) fail(`${sideLabel}: SubagentStart/Stop agent_id differ`)
    if (!UUID_RE.test(String(start.turn_id)) || !UUID_RE.test(String(stop.turn_id))) {
      fail(`${sideLabel}: subagent hook turn_id is not a UUID`)
    }
    if (!start.transcript || start.transcript.exists !== true || start.transcript.rollout !== true) {
      fail(`${sideLabel}: SubagentStart transcript_path is not a readable rollout: ${JSON.stringify(start.transcript)}`)
    }
    if (!stop.transcript || stop.transcript.exists !== true || stop.transcript.rollout !== true) {
      fail(`${sideLabel}: SubagentStop transcript_path is not a readable rollout: ${JSON.stringify(stop.transcript)}`)
    }
    if (!stop.agent_transcript || stop.agent_transcript.exists !== true || stop.agent_transcript.rollout !== true) {
      fail(`${sideLabel}: SubagentStop agent_transcript_path is not a readable rollout: ${JSON.stringify(stop.agent_transcript)}`)
    }
    if (side === 'dsh' && (start.transcript_private !== true || stop.transcript_private !== true || stop.agent_transcript_private !== true)) {
      fail(`${sideLabel}: subagent shadow transcripts are not mode 0600`)
    }
    const childTranscript = stop.agent_transcript
    const childHasReply = childTranscript.responseItems.some((item) => item.type === 'message' && item.role === 'assistant' && item.text === 'CHILD-OK')
    if (!childHasReply) fail(`${sideLabel}: child transcript lacks CHILD-OK assistant message: ${JSON.stringify(childTranscript.responseItems)}`)
    if (childTranscript.metaId !== start.agent_id && childTranscript.metaId !== stop.agent_id) {
      fail(`${sideLabel}: child rollout session_meta id does not match agent_id: ${childTranscript.metaId} vs ${start.agent_id}`)
    }
    if (!childTranscript.turnContexts.includes(stop.turn_id)) {
      fail(`${sideLabel}: SubagentStop turn_id does not match child transcript turn_context: ${stop.turn_id} vs ${JSON.stringify(childTranscript.turnContexts)}`)
    }
    if (!start.transcript.turnContexts.includes(start.turn_id)) {
      fail(`${sideLabel}: SubagentStart turn_id does not match its transcript turn_context: ${start.turn_id} vs ${JSON.stringify(start.transcript.turnContexts)}`)
    }
    sides[side] = {
      startSessionKind: 'root',
      startAgentKind: 'child',
      startTranscriptResponseItems: start.transcript.responseItems,
      stopTranscriptResponseItems: stop.transcript.responseItems,
      childTranscriptResponseItems: childTranscript.responseItems,
      startTranscriptShadow: {
        baseInstructionsLength: start.transcript.baseInstructionsLength,
        baseInstructionsProvenance: start.transcript.baseInstructionsProvenance,
        worldStateModel: start.transcript.worldStateModel,
        worldStateCatalog: start.transcript.worldStateCatalog,
        worldStateCatalogChange: start.transcript.worldStateCatalogChange,
        worldStateAgentsMd: start.transcript.worldStateAgentsMd,
      },
      childTranscriptShadow: {
        baseInstructionsLength: childTranscript.baseInstructionsLength,
        baseInstructionsProvenance: childTranscript.baseInstructionsProvenance,
        worldStateModel: childTranscript.worldStateModel,
        worldStateCatalog: childTranscript.worldStateCatalog,
        worldStateCatalogChange: childTranscript.worldStateCatalogChange,
        worldStateAgentsMd: childTranscript.worldStateAgentsMd,
      },
      stopLastAssistantMessage: stop.last_assistant_message,
    }
  }
  const comparable = (side) => ({
    startTranscriptResponseItems: normalizeParentItems(side.startTranscriptResponseItems),
    stopTranscriptResponseItems: normalizeParentItems(side.stopTranscriptResponseItems),
    childTranscriptResponseItems: side.childTranscriptResponseItems,
    startTranscriptShadow: side.startTranscriptShadow,
    childTranscriptShadow: side.childTranscriptShadow,
    stopLastAssistantMessage: side.stopLastAssistantMessage,
  })
  if (JSON.stringify(comparable(sides.official)) !== JSON.stringify(comparable(sides.dsh))) {
    fail(`${label}: subagent transcript mismatch\n- official: ${JSON.stringify(comparable(sides.official))}\n- dsh: ${JSON.stringify(comparable(sides.dsh))}`)
  }
}

async function prepareWorkspace(workspace, { files, workspaceTextFiles, directories, modes, symlinks, gitInit, home }) {
  await prepareWorkspaceFiles(workspace, files)
  await prepareTextFiles(workspace, workspaceTextFiles)
  for (const relativePath of directories ?? []) {
    await mkdir(join(workspace, relativePath), { recursive: true })
  }
  for (const [relativePath, mode] of Object.entries(modes ?? {})) {
    await chmod(join(workspace, relativePath), mode)
  }
  if (gitInit === true) {
    execFileSync('git', ['init', '-q'], {
      cwd: workspace,
      env: { ...process.env, ...(home === undefined ? {} : { HOME: home }), GIT_CONFIG_NOSYSTEM: '1' },
      stdio: 'ignore',
    })
  }
  for (const [relativePath, target] of Object.entries(symlinks ?? {})) {
    const linkPath = join(workspace, relativePath)
    await mkdir(dirname(linkPath), { recursive: true })
    await rm(linkPath, { recursive: true, force: true })
    await symlink(target, linkPath)
  }
}

function okResponse(text = 'OK') {
  return {
    output: [{
      id: 'msg_ok', type: 'message', status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text, annotations: [] }],
    }],
  }
}

function messageOutput(id, text) {
  return {
    id, type: 'message', status: 'completed', role: 'assistant',
    content: [{ type: 'output_text', text, annotations: [] }],
  }
}

function runGit(args, cwd, home) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Codex Parity',
      GIT_AUTHOR_EMAIL: 'parity@example.invalid',
      GIT_COMMITTER_NAME: 'Codex Parity',
      GIT_COMMITTER_EMAIL: 'parity@example.invalid',
      GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
      GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
    },
  }).trim()
}

async function prepareGitWorkspace(workspace, spec, home) {
  if (spec === undefined) return undefined
  await prepareTextFiles(workspace, spec.initial)
  runGit(['init', '-q', '-b', spec.branch ?? 'main'], workspace, home)
  runGit(['config', 'user.email', 'parity@example.invalid'], workspace, home)
  runGit(['config', 'user.name', 'Codex Parity'], workspace, home)
  runGit(['add', '-A'], workspace, home)
  runGit(['commit', '-qm', spec.commitMessage ?? 'initial commit', '--no-gpg-sign'], workspace, home)
  const refs = { base: runGit(['rev-parse', 'HEAD'], workspace, home) }
  for (let index = 0; index < (spec.commits ?? []).length; index += 1) {
    const step = spec.commits[index]
    if (step.from !== undefined) runGit(['checkout', '-q', step.from], workspace, home)
    if (step.branch !== undefined) {
      runGit(step.createBranch === true
        ? ['checkout', '-qb', step.branch]
        : ['checkout', '-q', step.branch], workspace, home)
    }
    await prepareTextFiles(workspace, step.files)
    runGit(['add', '-A'], workspace, home)
    runGit([
      'commit', '-qm', step.message ?? `commit ${index + 1}`, '--no-gpg-sign',
      ...(step.allowEmpty === true ? ['--allow-empty'] : []),
    ], workspace, home)
    refs[step.ref ?? `commit${index + 1}`] = runGit(['rev-parse', 'HEAD'], workspace, home)
  }
  if (spec.checkout !== undefined) runGit(['checkout', '-q', spec.checkout], workspace, home)
  refs.head = runGit(['rev-parse', 'HEAD'], workspace, home)
  await prepareTextFiles(workspace, spec.dirty)
  return refs
}

async function resetGitWorkspace(workspace, spec, home, { files, workspaceTextFiles, directories, modes }) {
  runGit(['reset', '--hard', '-q', 'HEAD'], workspace, home)
  runGit(['clean', '-fdq'], workspace, home)
  await prepareWorkspace(workspace, { files, workspaceTextFiles, directories, modes })
  await prepareTextFiles(workspace, spec?.dirty)
}

function classicToolScenario() {
  const patch = '*** Begin Patch\n*** Add File: mock-e2e.txt\n+MOCK-PATCH-OK\n*** End Patch\n'
  return {
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'workspace-write',
    prompt: "Use exec_command to run printf 'MOCK-EXEC-OK', then use apply_patch to create mock-e2e.txt containing MOCK-PATCH-OK, then use tool_search with query spawn_agent, then reply with exactly MOCK-SEARCH-OK.",
    fixture: {
      maxRequests: 16,
      responses: [
        { output: [
          { id: 'rs_mock_1', type: 'reasoning', summary: [{ type: 'summary_text', text: 'mock plan' }], encrypted_content: 'ENC-MOCK-1' },
          { id: 'fc_exec_1', type: 'function_call', status: 'completed', call_id: 'call_exec_1', name: 'exec_command', arguments: JSON.stringify({ cmd: "printf 'MOCK-EXEC-OK'" }) },
        ] },
        { output: [
          { id: 'ctc_patch_1', type: 'custom_tool_call', status: 'completed', call_id: 'call_patch_1', name: 'apply_patch', input: patch },
        ] },
        { output: [
          { id: 'tsc_search_1', type: 'tool_search_call', status: 'completed', call_id: 'call_search_1', execution: 'client', arguments: { query: 'spawn_agent' } },
        ] },
        okResponse('MOCK-SEARCH-OK'),
      ],
    },
  }
}

function rliteToolScenario() {
  const execCommandSource = "text((await tools.exec_command({ cmd: \"printf 'RLITE-EXEC-OK'\" })).output)\n"
  const execPatchSource = 'await tools.apply_patch("*** Begin Patch\\n*** Add File: rlite.txt\\n+RLITE-PATCH-OK\\n*** End Patch\\n"); text("RLITE-PATCH-APPLIED")\n'
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: "Use code mode to run printf 'RLITE-EXEC-OK' in the shell, use code mode and tools.apply_patch to create rlite.txt containing RLITE-PATCH-OK, call list_agent_models, then sleep 10 milliseconds, then reply with exactly RLITE-ALIAS-OK.",
    fixture: {
      maxRequests: 16,
      responses: [
        { output: [
          { id: 'rs_rlite_1', type: 'reasoning', summary: [{ type: 'summary_text', text: 'rlite plan' }], encrypted_content: 'ENC-RLITE-1' },
          { id: 'ctc_rlite_1', type: 'custom_tool_call', status: 'completed', call_id: 'call_rlite_1', name: 'exec', input: execCommandSource },
        ] },
        { output: [
          { id: 'ctc_rlite_2', type: 'custom_tool_call', status: 'completed', call_id: 'call_rlite_2', name: 'exec', input: execPatchSource },
        ] },
        { output: [
          { id: 'fc_models_1', type: 'function_call', status: 'completed', call_id: 'call_models_1', namespace: 'functions', name: 'list_agent_models', arguments: '{}' },
        ] },
        { output: [
          { id: 'fc_sleep_1', type: 'function_call', status: 'completed', call_id: 'call_sleep_1', namespace: 'clock', name: 'sleep', arguments: '{"duration_ms":10}' },
        ] },
        okResponse('RLITE-ALIAS-OK'),
      ],
    },
  }
}

function skillsScenario() {
  return {
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Reply with exactly OK.',
    codexHomeFiles: {
      'skills/custom-skill/SKILL.md': '---\nname: custom-skill\ndescription: Custom parity skill.\n---\n\n# Custom Skill\n',
      'skills/hidden-skill/SKILL.md': '---\nname: hidden-skill\ndescription: Hidden parity skill.\n---\n\n# Hidden Skill\n',
      'skills/hidden-skill/agents/openai.yaml': 'policy:\n  allow_implicit_invocation: false\n',
    },
    fixture: { maxRequests: 8, responses: [okResponse('OK')] },
  }
}

function systemSkillsScenario() {
  return {
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Reply with exactly OK.',
    dshCleanCodexHome: true,
    codexHomeFiles: {
      'skills/custom-skill/SKILL.md': '---\nname: custom-skill\ndescription: Custom parity skill.\n---\n\n# Custom Skill\n',
      'skills/hidden-skill/SKILL.md': '---\nname: hidden-skill\ndescription: Hidden parity skill.\n---\n\n# Hidden Skill\n',
      'skills/hidden-skill/agents/openai.yaml': 'policy:\n  allow_implicit_invocation: false\n',
    },
    fixture: { maxRequests: 8, responses: [okResponse('OK')] },
  }
}

function repoSkillsScenario() {
  return {
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Reply with exactly OK.',
    workspaceTextFiles: {
      '.agents/skills/agents-skill/SKILL.md': '---\nname: agents-skill\ndescription: Agents project skill.\n---\n\n# Agents Skill\n',
      '.codex/skills/codex-skill/SKILL.md': '---\nname: codex-skill\ndescription: Codex project skill.\n---\n\n# Codex Skill\n',
    },
    fixture: { maxRequests: 8, responses: [okResponse('OK')] },
  }
}

function skillsDiscoveryScenario() {
  const hidden = (name, yaml) => ({
    [`skills/${name}/SKILL.md`]: `---\nname: ${name}\ndescription: ${name} desc\n---\n`,
    [`skills/${name}/agents/openai.yaml`]: yaml,
  })
  return {
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Reply with exactly OK.',
    codexHomeFiles: {
      'skills/front-dir/SKILL.md': '---\nname: front-name\ndescription: Front\n---\n',
      'skills/quoted-dir/SKILL.md': '---\nname: "quoted-name"\ndescription: "Quoted"\n---\n',
      'skills/no-front/SKILL.md': 'plain body without frontmatter\n',
      'skills/no-desc/SKILL.md': '---\nname: no-desc\n---\n',
      'skills/desc-only/SKILL.md': '---\ndescription: only description\n---\n',
      'skills/empty-name/SKILL.md': '---\nname: ""\ndescription: D\n---\n',
      'skills/bad-yaml/SKILL.md': '---\nname: [oops\ndescription: bad\n---\n',
      'skills/colon-desc/SKILL.md': '---\nname: colon-desc\ndescription: Build for AWS: ECS\n---\n',
      'skills/long-name/SKILL.md': `---\nname: ${'a'.repeat(65)}\ndescription: D\n---\n`,
      ...hidden('hidden-false', 'policy:\n  allow_implicit_invocation: false\n'),
      ...hidden('hidden-comment', 'policy:\n  allow_implicit_invocation: false # comment\n'),
      ...hidden('hidden-False', 'policy:\n  allow_implicit_invocation: False\n'),
      ...hidden('hidden-flow', 'policy: { allow_implicit_invocation: false }\n'),
      ...hidden('hidden-quoted', 'policy:\n  allow_implicit_invocation: "false"\n'),
      ...hidden('hidden-malformed', 'policy:\n  allow_implicit_invocation: false\n  bad: [\n'),
      ...hidden('hidden-top', 'allow_implicit_invocation: false\n'),
      ...hidden('hidden-other', 'other:\n  allow_implicit_invocation: false\n'),
    },
    workspaceTextFiles: {
      'external-skill/SKILL.md': '---\nname: linked-name\ndescription: Linked\n---\n',
      'external-skill.md': '---\nname: symlinked-md\ndescription: Symlinked\n---\n',
      'external-false.yaml': 'policy:\n  allow_implicit_invocation: false\n',
      '.codex/skills/normal/SKILL.md': '---\nname: normal-skill\ndescription: Normal\n---\n',
      '.codex/skills/nested-group/nested-skill/SKILL.md': '---\nname: nested-skill\ndescription: Nested\n---\n',
      '.codex/skills/.hidden-dir/SKILL.md': '---\nname: hidden-dir-skill\ndescription: Hidden\n---\n',
      '.codex/skills/policy-link/SKILL.md': '---\nname: policy-link\ndescription: Policy link\n---\n',
    },
    directories: ['.codex/skills/md-is-dir/SKILL.md'],
    symlinks: {
      '.codex/skills/link-dir': '../../external-skill',
      '.codex/skills/normal-link': 'normal',
      '.codex/skills/md-link/SKILL.md': '../../../external-skill.md',
      '.codex/skills/policy-link/agents/openai.yaml': '../../../../external-false.yaml',
    },
    fixture: { maxRequests: 8, responses: [okResponse('OK')] },
  }
}

function skillsAncestorsScenario() {
  const hidden = (name, prefix) => ({
    [`${prefix}/${name}/SKILL.md`]: `---\nname: ${name}\ndescription: ${name} desc\n---\n`,
    [`${prefix}/${name}/agents/openai.yaml`]: 'policy:\n  allow_implicit_invocation: false\n',
  })
  return {
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Reply with exactly OK.',
    gitInit: true,
    cwd: 'sub/deep',
    directories: ['sub/deep'],
    codexHomeFiles: {
      'skills/u-shared/SKILL.md': '---\nname: shared\ndescription: user shared\n---\n',
      'skills/Alpha/SKILL.md': '---\nname: Alpha\ndescription: Alpha\n---\n',
      'skills/beta/SKILL.md': '---\nname: beta\ndescription: beta\n---\n',
    },
    workspaceTextFiles: {
      '.codex/skills/root-codex/SKILL.md': '---\nname: root-codex\ndescription: Root codex\n---\n',
      '.agents/skills/root-agents/SKILL.md': '---\nname: root-agents\ndescription: Root agents\n---\n',
      'sub/.codex/skills/sub-codex/SKILL.md': '---\nname: sub-codex\ndescription: Sub codex\n---\n',
      'sub/.agents/skills/sub-agents/SKILL.md': '---\nname: sub-agents\ndescription: Sub agents\n---\n',
      'sub/deep/.codex/skills/deep-codex/SKILL.md': '---\nname: deep-codex\ndescription: Deep codex\n---\n',
      'sub/deep/.agents/skills/deep-agents/SKILL.md': '---\nname: deep-agents\ndescription: Deep agents\n---\n',
      '.codex/skills/a1/SKILL.md': '---\nname: shared\ndescription: repo codex shared\n---\n',
      '.agents/skills/b1/SKILL.md': '---\nname: shared\ndescription: repo agents shared\n---\n',
      'sub/.agents/skills/c1/SKILL.md': '---\nname: shared\ndescription: sub agents shared\n---\n',
      '.codex/skills/Beta/SKILL.md': '---\nname: Beta\ndescription: Beta\n---\n',
      ...hidden('hidden-project', '.codex/skills'),
      ...hidden('hidden-agents', '.agents/skills'),
    },
    fixture: { maxRequests: 8, responses: [okResponse('OK')] },
  }
}

function viewImageScenario() {
  return {
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'workspace-write',
    prompt: 'Inspect image.png and report what you see.',
    files: {
      'image.png': 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    },
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'fc_view', type: 'function_call', status: 'completed', call_id: 'call_view', name: 'view_image', arguments: JSON.stringify({ path: 'image.png' }) }] },
        okResponse('VIEW-DONE'),
      ],
    },
  }
}

function imageMimeType(bytes) {
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6) {
    const header = bytes.subarray(0, 6).toString('ascii')
    if (header === 'GIF87a' || header === 'GIF89a') return 'image/gif'
  }
  if (bytes.length >= 12
    && bytes.subarray(0, 4).toString('ascii') === 'RIFF'
    && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  fail('userimage scenario contains an unsupported image')
}

function userImageScenario() {
  return {
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Describe these images.',
    images: ['red.png', 'alpha.png', 'alpha_meta.png', 'gray16.png', 'photo.jpg', 'photo_exif.jpg', 'pic.webp'],
    files: {
      'red.png': 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==',
      'alpha.png': 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAHUlEQVR4nGNkYPjPYMPAoADDLAw2DAoMDAhMWAAAu9sEVSZe5YsAAAAASUVORK5CYII=',
      'alpha_meta.png': 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAEnRFWHRDb21tZW50AGhlbGxvLW1ldGEmjFD0AAAAHUlEQVR4nGNkYPjPYMPAoADDLAw2DAoMDAhMWAAAu9sEVSZe5YsAAAAASUVORK5CYII=',
      'gray16.png': 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAEEAAAAADcCh3hAAAAJElEQVR4nGNkYGB+wfKC5QUj/wIWCEPegeUFywvmF4x6DyAiANXPDS+ranaJAAAAAElFTkSuQmCC',
      'photo.jpg': '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAQABADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDmaKKK/og/CT//2Q==',
      'photo_exif.jpg': '/9j/4AAQSkZJRgABAQAAAQABAAD/4QA4RXhpZgAATU0AKgAAAAgAAgEOAAIAAAAKAAAAJgESAAMAAAABAAYAAAAAAABleGlmLWRlc2MA/9sAQwAIBgYHBgUIBwcHCQkICgwUDQwLCwwZEhMPFB0aHx4dGhwcICQuJyAiLCMcHCg3KSwwMTQ0NB8nOT04MjwuMzQy/9sAQwEJCQkMCwwYDQ0YMiEcITIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIy/8AAEQgAEAAQAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/aAAwDAQACEQMRAD8Ax6KKK/TD89P/2Q==',
      'pic.webp': 'UklGRjoAAABXRUJQVlA4IC4AAAAQAgCdASoIAAgAAUAmJaACdLoB+AH4AAPIAP7Lt//TRRhTH3Jv/u82AMJf8IAA',
    },
    fixture: { maxRequests: 8, responses: [okResponse('OK')] },
  }
}

function userImagePathsScenario() {
  const base = userImageScenario().files
  return {
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Describe these images.',
    directories: ['sub'],
    images: [
      { file: 'red.png', arg: './red.png', name: './red.png' },
      { file: 'alpha.png', arg: 'sub/../alpha.png', name: 'sub/../alpha.png' },
      { file: 'photo.jpg', arg: '{{WORKSPACE}}/photo.jpg', name: '{{WORKSPACE}}/photo.jpg' },
      { file: 'a&"<b>.webp', arg: 'a&"<b>.webp', name: 'a&"<b>.webp' },
    ],
    files: {
      ...base,
      'a&"<b>.webp': base['pic.webp'],
    },
    fixture: { maxRequests: 8, responses: [okResponse('OK')] },
  }
}

function userImageMimeScenario() {
  const base = userImageScenario().files
  return {
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Describe these images.',
    images: [
      { file: 'png_as.jpg', arg: 'png_as.jpg', name: 'png_as.jpg', mimeType: 'image/jpeg' },
      { file: 'jpg_as.png', arg: 'jpg_as.png', name: 'jpg_as.png', mimeType: 'image/png' },
      { file: 'noext', arg: 'noext', name: 'noext', mimeType: 'image/jpeg' },
    ],
    files: {
      ...base,
      'png_as.jpg': base['red.png'],
      'jpg_as.png': base['photo.jpg'],
      noext: base['alpha.png'],
    },
    fixture: { maxRequests: 8, responses: [okResponse('OK')] },
  }
}

function userImageInvalidScenario() {
  const base = userImageScenario().files
  const red = Buffer.from(base['red.png'], 'base64')
  const bmp = Buffer.from([0x42, 0x4d, 0x36, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x36, 0x00, 0x00, 0x00])
  return {
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Describe these images.',
    images: [
      { file: 'red.png', arg: 'red.png', name: 'red.png' },
      { file: 'text.png', arg: 'text.png', name: 'text.png', mimeType: 'image/png' },
      { file: 'trunc.png', arg: 'trunc.png', name: 'trunc.png', mimeType: 'image/png' },
      { file: 'bmp.png', arg: 'bmp.png', name: 'bmp.png', mimeType: 'image/png' },
      { file: 'alpha.png', arg: 'alpha.png', name: 'alpha.png' },
    ],
    files: {
      ...base,
      'text.png': Buffer.from('not an image\n').toString('base64'),
      'trunc.png': red.subarray(0, 30).toString('base64'),
      'bmp.png': bmp.toString('base64'),
    },
    fixture: { maxRequests: 8, responses: [okResponse('OK')] },
  }
}

function userImageUnsupportedMimeScenario() {
  const base = userImageScenario().files
  const bmp = Buffer.from([0x42, 0x4d, 0x36, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x36, 0x00, 0x00, 0x00])
  return {
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Describe these images.',
    usePrompt: true,
    images: [
      { file: 'bmp.png', arg: 'bmp.png', name: 'bmp.png', mimeType: 'image/bmp' },
      { file: 'text.png', arg: 'text.png', name: 'text.png', mimeType: 'text/plain' },
      { file: 'red.png', arg: 'red.png', name: 'red.png' },
    ],
    files: {
      ...base,
      'bmp.png': bmp.toString('base64'),
      'text.png': Buffer.from('not an image\n').toString('base64'),
    },
    fixture: { maxRequests: 8, responses: [okResponse('OK')] },
  }
}

function userImageManyScenario() {
  const base = userImageScenario().files
  const names = Array.from({ length: 21 }, (_, index) => `img${String(index + 1).padStart(2, '0')}.png`)
  const files = { ...base }
  for (const name of names) files[name] = base['red.png']
  return {
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Describe these images.',
    images: names,
    files,
    fixture: { maxRequests: 8, responses: [okResponse('OK')] },
  }
}

function userImageHistoryScenario() {
  const base = userImageScenario().files
  return {
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'First image turn.',
    followup: 'Second image turn.',
    images: [
      { file: 'red.png', arg: './red.png', name: './red.png' },
      { file: 'text.png', arg: 'text.png', name: 'text.png', mimeType: 'image/png' },
      { file: 'alpha.png', arg: '{{WORKSPACE}}/alpha.png', name: '{{WORKSPACE}}/alpha.png' },
    ],
    followupImages: ['photo.jpg'],
    files: {
      ...base,
      'text.png': Buffer.from('not an image\n').toString('base64'),
    },
    fixture: {
      maxRequests: 8,
      responses: [okResponse('OK1'), okResponse('OK2')],
    },
  }
}

function userImageColdResumeScenario() {
  const base = userImageScenario().files
  return {
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'First image turn.',
    followup: 'Second image turn.',
    coldResume: true,
    images: [
      { file: 'red.png', arg: '{{WORKSPACE}}/red.png', name: '{{WORKSPACE}}/red.png' },
      { file: 'text.png', arg: 'text.png', name: 'text.png', mimeType: 'image/png' },
    ],
    followupImages: ['photo.jpg'],
    files: {
      ...base,
      'text.png': Buffer.from('not an image\n').toString('base64'),
    },
    fixture: {
      maxRequests: 8,
      responses: [okResponse('OK1'), okResponse('OK2')],
    },
  }
}

function userImageRefCollisionScenario({ coldResume = false } = {}) {
  const base = userImageScenario().files
  const meta1 = 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAE3RFWHRDb21tZW50AGNvbW1lbnQtb25lM/kxrAAAAB1JREFUeJxjZGD4z2DDwKAAwywMNgwKDAwITFgAALvbBFUmXuWLAAAAAElFTkSuQmCC'
  const meta2 = 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAE3RFWHRDb21tZW50AGNvbW1lbnQtdHdvWF89OwAAAB1JREFUeJxjZGD4z2DDwKAAwywMNgwKDAwITFgAALvbBFUmXuWLAAAAAElFTkSuQmCC'
  return {
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'First collision turn.',
    followup: 'Second collision turn.',
    coldResume,
    images: [
      { file: 'a/red.png', arg: 'a/red.png', name: 'a/red.png' },
      { file: 'b/red.png', arg: 'b/red.png', name: 'b/red.png' },
      { file: 'meta1.png', arg: 'meta1.png', name: 'meta1.png' },
      { file: 'meta2.png', arg: 'meta2.png', name: 'meta2.png' },
    ],
    followupImages: [
      { file: 'b/red.png', arg: 'b/red.png', name: 'b/red.png' },
      { file: 'photo.jpg', arg: '{{WORKSPACE}}/photo.jpg', name: '{{WORKSPACE}}/photo.jpg' },
    ],
    files: {
      ...base,
      'a/red.png': base['red.png'],
      'b/red.png': base['red.png'],
      'meta1.png': meta1,
      'meta2.png': meta2,
    },
    fixture: {
      maxRequests: 8,
      responses: [okResponse('OK1'), okResponse('OK2')],
    },
  }
}

function edgeCaseScenario() {
  const patchCall = (callId, body) => ({
    output: [{
      id: `ctc_${callId}`,
      type: 'custom_tool_call',
      status: 'completed',
      call_id: callId,
      name: 'apply_patch',
      input: `*** Begin Patch\n${body}\n*** End Patch\n`,
    }],
  })
  const viewCall = (callId, path) => ({
    output: [{
      id: `fc_${callId}`,
      type: 'function_call',
      status: 'completed',
      call_id: callId,
      name: 'view_image',
      arguments: JSON.stringify({ path }),
    }],
  })
  return {
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'workspace-write',
    prompt: 'Exercise the requested tools and report the outcome.',
    directories: ['folder'],
    workspaceTextFiles: {
      'edge-file.txt': 'alpha\n',
      'secret.txt': 'secret\n',
      'secret-image.png': 'not-an-image\n',
    },
    modes: {
      'secret.txt': 0,
      'secret-image.png': 0,
    },
    fixture: {
      maxRequests: 32,
      responses: [
        { output: [{ id: 'fc_pty', type: 'function_call', status: 'completed', call_id: 'call_pty', name: 'exec_command', arguments: JSON.stringify({ cmd: "printf 'PTY-OK'", tty: true, yield_time_ms: 1000 }) }] },
        { output: [{ id: 'fc_unknown', type: 'function_call', status: 'completed', call_id: 'call_unknown', name: 'write_stdin', arguments: JSON.stringify({ session_id: 999999, chars: '', yield_time_ms: 100 }) }] },
        patchCall('call_badpatch', '*** Update File: missing-here.txt\n@@\n-nope\n+yes'),
        patchCall('call_delete_missing', '*** Delete File: missing-delete.txt'),
        patchCall('call_delete_dir', '*** Delete File: folder'),
        patchCall('call_update_dir', '*** Update File: folder\n@@\n-a\n+b'),
        patchCall('call_update_enotdir', '*** Update File: edge-file.txt/child\n@@\n-a\n+b'),
        patchCall('call_delete_enotdir', '*** Delete File: edge-file.txt/child'),
        patchCall('call_update_eacces', '*** Update File: secret.txt\n@@\n-secret\n+changed'),
        patchCall('call_delete_eacces', '*** Delete File: secret.txt'),
        viewCall('call_missing_image', '/nonexistent/codex-parity-image.png'),
        viewCall('call_missing_relative_image', 'missing-relative.png'),
        viewCall('call_dir_image', 'folder'),
        viewCall('call_eacces_image', 'secret-image.png'),
        { output: [{ id: 'fc_sleep', type: 'function_call', status: 'completed', call_id: 'call_sleep_session', name: 'exec_command', arguments: JSON.stringify({ cmd: 'sleep 5', tty: true, yield_time_ms: 100 }) }] },
        okResponse('ALL-DONE'),
      ],
    },
  }
}

function execCarveoutScenario() {
  const execCall = (callId, args) => ({
    output: [{
      id: `fc_${callId}`,
      type: 'function_call',
      status: 'completed',
      call_id: callId,
      name: 'exec_command',
      arguments: JSON.stringify(args),
    }],
  })
  const workspaceCommand = [
    'exec 2>&1',
    'printf \'pwd=%s\\n\' "$PWD"',
    'for n in .git .agents .codex .aws; do',
    '  printf \'%s \' "$n"',
    '  stat -c \'%A %a %F\' "$n"',
    '  touch "$n/new"',
    '  echo "touch=$?"',
    'done',
    'cat .git/config',
    'printf changed > .git/config',
    'echo "write=$?"',
    'rm .git/config',
    'echo "rm=$?"',
    'mv .git/config .git/config2',
    'echo "rename=$?"',
    'chmod 600 .git/config',
    'echo "chmod=$?"',
    'mv .git .git-moved',
    'echo "mvdir=$?"',
    'printf ok > .gitignore',
    'echo "gitignore=$?"',
    'printf ok > .GIT/new',
    'echo "upper=$?"',
  ].join('\n')
  const nestedCommand = [
    'exec 2>&1',
    'printf \'pwd=%s\\n\' "$PWD"',
    'stat -c \'%A %a %F\' .git',
    'touch .git/new',
    'echo "nested-git=$?"',
    'printf \'changed\\n\' > .git/config',
    'echo "nested-write=$?"',
    'cat .git/config',
    'touch ../.git/new',
    'echo "root-git=$?"',
    'touch ../.codex/new',
    'echo "root-codex=$?"',
    'touch .codex/new',
    'echo "nested-codex=$?"',
    'printf created > .codex',
    'echo "nested-codex-create=$?"',
  ].join('\n')
  const extraAbsentCommand = [
    'exec 2>&1',
    'cd ../extra-absent',
    'printf \'pwd=%s\\n\' "$PWD"',
    'for n in .git .agents .codex .aws; do',
    '  printf \'%s \' "$n"',
    '  stat -c \'%A %a %F\' "$n"',
    '  touch "$n/new"',
    '  echo "touch=$?"',
    'done',
    'printf ok > allowed.txt',
    'echo "allowed=$?"',
  ].join('\n')
  const extraExistingCommand = [
    'exec 2>&1',
    'cd ../extra-existing',
    'printf \'pwd=%s\\n\' "$PWD"',
    'cat .git/config',
    'cat .agents/note.txt',
    'cat .codex/config.toml',
    'cat .aws',
    'printf changed > .git/config',
    'echo "git-write=$?"',
    'printf changed > .agents/note.txt',
    'echo "agents-write=$?"',
    'printf changed > .codex/config.toml',
    'echo "codex-write=$?"',
    'printf changed > .aws',
    'echo "aws-write=$?"',
    'rm .aws',
    'echo "aws-rm=$?"',
    'mv .git .git-moved',
    'echo "git-mv=$?"',
  ].join('\n')
  const extraEmptyFilesCommand = [
    'exec 2>&1',
    'cd ../extra-empty-files',
    'printf \'pwd=%s\\n\' "$PWD"',
    'for n in .git .agents .codex .aws; do',
    '  printf \'%s \' "$n"',
    '  stat -c \'%A %a %F %s\' "$n"',
    '  cat "$n"',
    '  echo "cat=$?"',
    '  printf x > "$n"',
    '  echo "write=$?"',
    '  rm "$n"',
    '  echo "rm=$?"',
    '  mv "$n" "$n-moved"',
    '  echo "mv=$?"',
    'done',
    'printf ok > plain.txt',
    'echo "plain=$?"',
  ].join('\n')
  const extraEmptyDirsCommand = [
    'exec 2>&1',
    'cd ../extra-empty-dirs',
    'printf \'pwd=%s\\n\' "$PWD"',
    'for n in .git .agents .codex .aws; do',
    '  printf \'%s \' "$n"',
    '  stat -c \'%A %a %F\' "$n"',
    '  touch "$n/new"',
    '  echo "touch=$?"',
    '  rmdir "$n"',
    '  echo "rmdir=$?"',
    '  mv "$n" "$n-moved"',
    '  echo "mv=$?"',
    'done',
    'printf ok > plain.txt',
    'echo "plain=$?"',
  ].join('\n')
  const nestedExtraCommand = [
    'exec 2>&1',
    'cd nested-extra',
    'printf \'pwd=%s\\n\' "$PWD"',
    'for n in .git .agents .codex .aws; do',
    '  printf \'%s \' "$n"',
    '  stat -c \'%A %a %F\' "$n"',
    '  touch "$n/new"',
    '  echo "touch=$?"',
    'done',
    'printf ok > allowed.txt',
    'echo "allowed=$?"',
  ].join('\n')
  const tmpCommand = [
    'exec 2>&1',
    'for n in .git .agents .codex .aws; do',
    '  printf \'%s \' "/tmp/$n"',
    '  stat -c \'%A %a %F\' "/tmp/$n"',
    '  touch "/tmp/$n/new"',
    '  echo "touch=$?"',
    'done',
  ].join('\n')
  return {
    name: 'exec-carveout',
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'workspace-write',
    cwd: 'sub',
    prompt: 'Run the requested workspace metadata read-only checks and report.',
    directories: [
      'sub/nested',
      'sub/nested-extra',
      'extra-absent',
      'extra-existing',
      'extra-empty-files',
      'extra-empty-dirs/.git',
      'extra-empty-dirs/.agents',
      'extra-empty-dirs/.codex',
      'extra-empty-dirs/.aws',
    ],
    workspaceTextFiles: {
      'sub/.git/config': '[core]\n',
      'sub/.git/hooks/pre-commit': '#!/bin/sh\n',
      'sub/.agents/note.txt': 'agents\n',
      'sub/.gitignore': 'ignored\n',
      'sub/.GIT/keep.txt': 'upper\n',
      'sub/nested/.git/config': '[core]\nnested\n',
      'sub/nested/plain.txt': 'plain\n',
      'sub/nested-extra/ordinary.txt': 'ordinary\n',
      'extra-absent/.keep': 'keep\n',
      'extra-existing/.git/config': 'extra git\n',
      'extra-existing/.agents/note.txt': 'extra agents\n',
      'extra-existing/.codex/config.toml': 'extra codex\n',
      'extra-existing/.aws': 'aws-file\n',
      'extra-empty-files/.git': '',
      'extra-empty-files/.agents': '',
      'extra-empty-files/.codex': '',
      'extra-empty-files/.aws': '',
      'extra-empty-files/plain.txt': 'plain\n',
      'extra-empty-dirs/plain.txt': 'plain\n',
    },
    additionalWritableRoots: ['extra-absent', 'extra-existing', 'extra-empty-files', 'extra-empty-dirs', 'sub/nested-extra'],
    fixture: {
      maxRequests: 24,
      responses: [
        execCall('call_carveout_1', { cmd: workspaceCommand }),
        execCall('call_carveout_2', { cmd: nestedCommand, workdir: 'nested' }),
        execCall('call_carveout_3', { cmd: extraAbsentCommand }),
        execCall('call_carveout_4', { cmd: extraExistingCommand }),
        execCall('call_carveout_5', { cmd: extraEmptyFilesCommand }),
        execCall('call_carveout_6', { cmd: extraEmptyDirsCommand }),
        execCall('call_carveout_7', { cmd: nestedExtraCommand }),
        execCall('call_carveout_8', { cmd: tmpCommand }),
        okResponse('CARVEOUT-DONE'),
      ],
    },
  }
}

function execCarveoutReadonlyScenario() {
  const execCall = (callId, args) => ({
    output: [{
      id: `fc_${callId}`,
      type: 'function_call',
      status: 'completed',
      call_id: callId,
      name: 'exec_command',
      arguments: JSON.stringify(args),
    }],
  })
  const command = [
    'exec 2>&1',
    'printf \'pwd=%s\\n\' "$PWD"',
    'for n in .git .agents .codex .aws; do',
    '  printf \'%s \' "$n"',
    '  stat -c \'%A %a %F %s\' "$n" 2>&1',
    'done',
    'cat .git/config',
    'cat .agents',
    'cat .aws',
    'echo "cat-aws=$?"',
    'touch .git/new',
    'echo "touch-git=$?"',
    'touch .codex',
    'echo "touch-codex=$?"',
    'printf changed > normal.txt',
    'echo "normal=$?"',
  ].join('\n')
  return {
    name: 'exec-carveout-readonly',
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Run the requested read-only metadata checks and report.',
    workspaceTextFiles: {
      '.git/config': '[core]\n',
      '.git/hooks/pre-commit': '#!/bin/sh\n',
      '.agents': 'agents-file\n',
      '.aws': '',
      'normal.txt': 'normal\n',
    },
    fixture: {
      maxRequests: 8,
      responses: [
        execCall('call_carveout_ro_1', { cmd: command }),
        okResponse('CARVEOUT-RO-DONE'),
      ],
    },
  }
}

function execCarveoutRootScenario() {
  const execCall = (callId, args) => ({
    output: [{
      id: `fc_${callId}`,
      type: 'function_call',
      status: 'completed',
      call_id: callId,
      name: 'exec_command',
      arguments: JSON.stringify(args),
    }],
  })
  return {
    name: 'exec-carveout-root',
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'workspace-write',
    prompt: 'Run the requested root writable boundary check and report.',
    workspaceTextFiles: {
      'ordinary.txt': 'ordinary\n',
    },
    additionalWritableRoots: ['/'],
    fixture: {
      maxRequests: 8,
      responses: [
        execCall('call_carveout_root_1', { cmd: 'printf ran > marker' }),
        okResponse('CARVEOUT-ROOT-DONE'),
      ],
    },
  }
}

function execCarveoutSymlinkScenario() {
  const execCall = (callId, args) => ({
    output: [{
      id: `fc_${callId}`,
      type: 'function_call',
      status: 'completed',
      call_id: callId,
      name: 'exec_command',
      arguments: JSON.stringify(args),
    }],
  })
  return {
    name: 'exec-carveout-symlink',
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'workspace-write',
    cwd: 'sub',
    prompt: 'Run the requested symlinked metadata ordering check and report.',
    directories: ['sub/realdir', 'extra-sym/realdir'],
    symlinks: {
      'sub/.git': 'realdir',
      'extra-sym/.aws': 'realdir',
    },
    additionalWritableRoots: ['extra-sym'],
    fixture: {
      maxRequests: 8,
      responses: [
        execCall('call_carveout_symlink_1', { cmd: 'printf ran > marker' }),
        okResponse('CARVEOUT-SYMLINK-DONE'),
      ],
    },
  }
}

function classicListModelsScenario() {
  return {
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Call list_agent_models and report.',
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'fc_models_classic', type: 'function_call', status: 'completed', call_id: 'call_models_classic', name: 'list_agent_models', arguments: '{}' }] },
        okResponse('MODELS-DONE'),
      ],
    },
  }
}

function rliteNotifyScenario() {
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Notify once from code mode and report.',
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_notify', type: 'custom_tool_call', status: 'completed', call_id: 'call_notify', name: 'exec', input: 'notify("NOTIFY-1"); text("TAIL")\n' }] },
        okResponse('NOTIFY-DONE'),
      ],
    },
  }
}

function rliteNotifyWaitScenario() {
  const source = 'notify("N1")\nyield_control()\nawait new Promise((resolve) => setTimeout(resolve, 300))\nnotify("N2")\ntext("DONE")\n'
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Notify across yield and wait.',
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_nw_1', type: 'custom_tool_call', status: 'completed', call_id: 'call_nw_1', name: 'exec', input: source }] },
        { output: [{ id: 'fc_nw_2', type: 'function_call', status: 'completed', call_id: 'call_nw_2', namespace: 'functions', name: 'wait', arguments: JSON.stringify({ cell_id: '1', yield_time_ms: 1000 }) }] },
        okResponse('NW-DONE'),
      ],
    },
  }
}

function rliteYieldScenario() {
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Yield once from code mode and report.',
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_yield', type: 'custom_tool_call', status: 'completed', call_id: 'call_yield', name: 'exec', input: '// @exec: {"yield_time_ms": 100}\nyield_control(); text("YIELD-OK")\n' }] },
        okResponse('YIELD-DONE'),
      ],
    },
  }
}

function rliteErrorScenario() {
  const source = 'function inner() {\n  throw new Error("DEEP-PROBE")\n}\nawait Promise.resolve()\ninner()\n'
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Trigger a script error from code mode.',
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_error', type: 'custom_tool_call', status: 'completed', call_id: 'call_error', name: 'exec', input: source }] },
        okResponse('ERROR-DONE'),
      ],
    },
  }
}

function rliteStoreScenario() {
  const source = 'store(123, "v"); text(String(load(123))); text(String(load("123"))); text(String(load("missing")))\n'
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Store values with non-string keys and load missing keys.',
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_store', type: 'custom_tool_call', status: 'completed', call_id: 'call_store', name: 'exec', input: source }] },
        okResponse('STORE-DONE'),
      ],
    },
  }
}

function rliteStoreErrorScenario() {
  const source = 'store("k", undefined); text("AFTER")\n'
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Reject an unserializable stored value.',
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_store_error', type: 'custom_tool_call', status: 'completed', call_id: 'call_store_error', name: 'exec', input: source }] },
        okResponse('STORE-ERROR-DONE'),
      ],
    },
  }
}

function rliteHelperErrorsScenario() {
  const calls = [
    ['ctc_he_1', 'call_he_1', 'store(Symbol("x"), 1); text("AFTER")\n'],
    ['ctc_he_2', 'call_he_2', 'notify("   "); text("AFTER")\n'],
    ['ctc_he_3', 'call_he_3', 'store("k", () => {}); text("AFTER")\n'],
    ['ctc_he_4', 'call_he_4', 'text(load("missing"))\n'],
  ]
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Exercise store, load, and notify helper errors.',
    fixture: {
      maxRequests: 12,
      responses: [
        ...calls.map(([id, callId, input]) => ({
          output: [{ id, type: 'custom_tool_call', status: 'completed', call_id: callId, name: 'exec', input }],
        })),
        okResponse('HELPER-ERROR-DONE'),
      ],
    },
  }
}

function rliteAllToolsSkillsScenario() {
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Print ALL_TOOLS from code mode and report.',
    officialEnable: ['pathless_host_skills'],
    pathlessHostSkills: true,
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_alltools_skills', type: 'custom_tool_call', status: 'completed', call_id: 'call_alltools_skills', name: 'exec', input: 'text(JSON.stringify(ALL_TOOLS))\n' }] },
        okResponse('ALLTOOLS-SKILLS-DONE'),
      ],
    },
  }
}

function rliteAllToolsSkillsStructuredScenario() {
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Print structured ALL_TOOLS from code mode and report.',
    officialEnable: ['pathless_host_skills', 'code_mode_all_tools_schema'],
    pathlessHostSkills: true,
    codeModeAllToolsSchema: true,
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_alltools_skills_structured', type: 'custom_tool_call', status: 'completed', call_id: 'call_alltools_skills_structured', name: 'exec', input: 'text(JSON.stringify(ALL_TOOLS))\n' }] },
        okResponse('ALLTOOLS-SKILLS-STRUCTURED-DONE'),
      ],
    },
  }
}

function rliteHostSkillsScenario() {
  const source = `const out = {};
for (const [k, args] of Object.entries({
  list: {},
  listHost: { authority: { kind: "host" } },
  listCloud: { authority: { kind: "cloud" } },
  listPlugin: { plugin: "custom-skill" },
  listBadCursor: { cursor: "bogus" },
  custom: { package: "custom-skill" },
  guide: { package: "custom-skill", resource: "references/guide.md" },
  openaiDocs: { package: "openai-docs" },
  hidden: { package: "hidden-skill" },
  customUri: { package: "custom-skill", resource: "skill://custom-skill/SKILL.md" },
  traversal: { package: "custom-skill", resource: "../outside-secret.txt" },
  abs: { package: "custom-skill", resource: "/etc/passwd" },
  missing: { package: "missing-skill" },
  cloud: { package: "custom-skill", source: { kind: "cloud" } },
  unknownArg: { package: "custom-skill", bogus: 1 },
  readBadCursor: { package: "custom-skill", cursor: "bogus" },
})) {
  try {
    out[k] = k.startsWith("list") ? await tools.skills__list(args) : await tools.skills__read(args);
  } catch (error) {
    out[k] = { error: String(error && error.message || error) };
  }
}
text(JSON.stringify(out));
`
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'List and read host-only skills from code mode.',
    officialEnable: ['pathless_host_skills'],
    pathlessHostSkills: true,
    codexHomeFiles: {
      'skills/custom-skill/SKILL.md': '---\nname: custom-skill\ndescription: Custom parity skill.\n---\n\n# Custom Skill\n\nBODY-CUSTOM\n',
      'skills/custom-skill/references/guide.md': 'GUIDE-BODY\n',
      'skills/hidden-skill/SKILL.md': '---\nname: hidden-skill\ndescription: Hidden parity skill.\n---\n\nHIDDEN-BODY\n',
      'skills/hidden-skill/agents/openai.yaml': 'policy:\n  allow_implicit_invocation: false\n',
    },
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_host_skills', type: 'custom_tool_call', status: 'completed', call_id: 'call_host_skills', name: 'exec', input: source }] },
        okResponse('HOST-SKILLS-DONE'),
      ],
    },
  }
}

function rliteHostSkillsRootsScenario() {
  const source = `const out = {};
const summarize = (r) => ({ count: r.skills.length, next_cursor: r.next_cursor, warnings: r.warnings, first: r.skills[0] || null, last: r.skills[r.skills.length - 1] || null });
let page = await tools.skills__list({});
out.listPages = [summarize(page)];
const all = [...page.skills];
while (page.next_cursor) {
  page = await tools.skills__list({ cursor: page.next_cursor });
  out.listPages.push(summarize(page));
  all.push(...page.skills);
}
out.all = all.map((s) => ({ name: s.name, package: s.package, description: s.description.slice(0, 40) }));
out.dup = all.filter((s) => s.name === "dup");
out.reserved = all.filter((s) => s.name.startsWith("skill://") || s.name.startsWith("r0/"));
out.hiddenListed = all.some((s) => s.name === "hidden-skill");
out.disabledListed = all.filter((s) => s.name === "disabled-name" || s.name === "disabled-path");
out.productListed = all.filter((s) => s.name === "product-chatgpt" || s.name === "product-codex");
const read = async (args) => { try { return await tools.skills__read(args); } catch (e) { return { error: String(e && e.message || e) }; } };
out.readDupBare = await read({ package: "dup" });
out.readDupLocators = [];
for (const s of out.dup) { const r = await read({ package: s.package }); out.readDupLocators.push({ package: s.package, contents: r.contents, error: r.error }); }
out.readReserved = [];
for (const s of out.reserved) { const r = await read({ package: s.package }); out.readReserved.push({ package: s.package, contents: r.contents, error: r.error }); }
out.readHidden = await read({ package: "hidden-skill" });
out.readHiddenResource = await read({ package: "hidden-skill", resource: "keep.txt" });
out.readDisabledName = await read({ package: "disabled-name" });
out.readDisabledPath = await read({ package: "disabled-path" });
out.readProductExcluded = await read({ package: "product-chatgpt" });
out.readTraversal = await read({ package: "user-skill", resource: "../hidden-skill/SKILL.md" });
out.readEmptyResource = await read({ package: "user-skill", resource: "" });
out.readBadCursor = await read({ package: "user-skill", cursor: "bogus" });
out.readStaleCursor = await read({ package: "user-skill", cursor: "0000000000000000:0" });
out.listPlugin = await tools.skills__list({ plugin: "custom-skill" });
try { await tools.skills__list({ cursor: "bogus" }); out.listBadCursor = "no-error"; } catch (e) { out.listBadCursor = String(e && e.message || e); }
try { await tools.skills__list({ cursor: "0000000000000000:0:524288" }); out.listStaleCursor = "no-error"; } catch (e) { out.listStaleCursor = String(e && e.message || e); }
text(JSON.stringify(out));`
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'List and read host skills across roots from code mode.',
    officialEnable: ['pathless_host_skills'],
    pathlessHostSkills: true,
    gitInit: true,
    codexHomeFiles: {
      'config.toml': '[skills.bundled]\nenabled = false\n\n[[skills.config]]\nname = "disabled-name"\nenabled = false\n\n[[skills.config]]\npath = "{{CODEX_HOME}}/skills/disabled-path/SKILL.md"\nenabled = false\n',
      'skills/user-skill/SKILL.md': '---\nname: user-skill\ndescription: User skill.\n---\n\nUSER-BODY\n',
      'skills/user-skill/keep.txt': 'USER-KEEP\n',
      'skills/dup-a/SKILL.md': '---\nname: dup\ndescription: Dup A.\n---\n\nDUP-CONTENT-A\n',
      'skills/dup-b/SKILL.md': '---\nname: dup\ndescription: Dup B.\n---\n\nDUP-CONTENT-B\n',
      'skills/reserved-uri/SKILL.md': '---\nname: skill://notes\ndescription: Reserved uri name.\n---\n\nRESERVED-URI\n',
      'skills/reserved-alias/SKILL.md': '---\nname: r0/notes\ndescription: Reserved alias name.\n---\n\nRESERVED-ALIAS\n',
      'skills/hidden-skill/SKILL.md': '---\nname: hidden-skill\ndescription: Hidden skill.\n---\n\nHIDDEN-CONTENT\n',
      'skills/hidden-skill/agents/openai.yaml': 'policy:\n  allow_implicit_invocation: false\n',
      'skills/hidden-skill/keep.txt': 'HIDDEN-KEEP\n',
      'skills/disabled-path/SKILL.md': '---\nname: disabled-path\ndescription: Disabled by path.\n---\n\nDISABLED-PATH\n',
      'skills/disabled-name/SKILL.md': '---\nname: disabled-name\ndescription: Disabled by name.\n---\n\nDISABLED-NAME\n',
      'skills/product-chatgpt/SKILL.md': '---\nname: product-chatgpt\ndescription: ChatGPT only.\n---\n\nCHATGPT-ONLY\n',
      'skills/product-chatgpt/agents/openai.yaml': 'policy:\n  products: [chatgpt]\n',
      'skills/product-codex/SKILL.md': '---\nname: product-codex\ndescription: Codex allowed.\n---\n\nCODEX-ONLY\n',
      'skills/product-codex/agents/openai.yaml': 'policy:\n  products: [codex]\n',
    },
    workspaceTextFiles: {
      '.codex/config.toml': '[[skills.config]]\nname = "proj-codex"\nenabled = false\n',
      '.codex/skills/proj-codex/SKILL.md': '---\nname: proj-codex\ndescription: Project codex skill.\n---\n\nPROJ-CODEX\n',
      '.agents/skills/proj-agents/SKILL.md': '---\nname: proj-agents\ndescription: Project agents skill.\n---\n\nPROJ-AGENTS\n',
    },
    homeTextFiles: {
      '.agents/skills/home-skill/SKILL.md': '---\nname: home-skill\ndescription: Home agents skill.\n---\n\nHOME-BODY\n',
    },
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_host_roots', type: 'custom_tool_call', status: 'completed', call_id: 'call_host_roots', name: 'exec', input: source }] },
        okResponse('HOST-SKILLS-ROOTS-DONE'),
      ],
    },
  }
}

function rliteHostSkillsPaginationScenario() {
  const source = `const out = { listPages: [], readPages: [] };
for (const [key, args] of [["all", {}], ["host", { authority: { kind: "host" } }]]) {
  let page = await tools.skills__list(args);
  out.listPages.push({ key, count: page.skills.length, next_cursor: page.next_cursor, first: page.skills[0] ? page.skills[0].package : null, last: page.skills.length ? page.skills[page.skills.length - 1].package : null });
  while (page.next_cursor) {
    page = await tools.skills__list({ ...args, cursor: page.next_cursor });
    out.listPages.push({ key, count: page.skills.length, next_cursor: page.next_cursor, first: page.skills[0] ? page.skills[0].package : null, last: page.skills.length ? page.skills[page.skills.length - 1].package : null });
  }
}
for (const [key, resource] of [["ascii", "big.txt"], ["emoji", "emoji.txt"]]) {
  let response = await tools.skills__read({ package: "user-skill", resource });
  const pages = [{ len: response.contents.length, next_cursor: response.next_cursor, head: response.contents.slice(0, 1), tail: response.contents.slice(-1) }];
  while (response.next_cursor) {
    response = await tools.skills__read({ package: "user-skill", resource, cursor: response.next_cursor });
    pages.push({ len: response.contents.length, next_cursor: response.next_cursor, head: response.contents.slice(0, 1), tail: response.contents.slice(-1) });
  }
  out.readPages.push({ key, pages, totalChars: pages.reduce((sum, page) => sum + page.len, 0) });
}
try { await tools.skills__list({ cursor: "0000000000000000:0:524288" }); out.listStale = "no-error"; } catch (e) { out.listStale = String(e && e.message || e); }
try { await tools.skills__read({ package: "user-skill", resource: "big.txt", cursor: "0000000000000000:0" }); out.readStale = "no-error"; } catch (e) { out.readStale = String(e && e.message || e); }
try { await tools.skills__list({ cursor: "bogus" }); out.listInvalid = "no-error"; } catch (e) { out.listInvalid = String(e && e.message || e); }
try { await tools.skills__read({ package: "user-skill", resource: "big.txt", cursor: "bogus" }); out.readInvalid = "no-error"; } catch (e) { out.readInvalid = String(e && e.message || e); }
text(JSON.stringify(out));`
  const bulk = {}
  for (let i = 0; i < 25; i += 1) {
    const n = String(i).padStart(2, '0')
    bulk[`skills/bulk-${n}/SKILL.md`] = `---\nname: bulk-${n}\ndescription: Bulk skill ${n}.\n---\n\nBULK-${n}\n`
  }
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Exercise host skill list and read pagination from code mode.',
    officialEnable: ['pathless_host_skills'],
    pathlessHostSkills: true,
    codexHomeFiles: {
      'config.toml': '[skills.bundled]\nenabled = false\n',
      'skills/user-skill/SKILL.md': '---\nname: user-skill\ndescription: User skill.\n---\n\nUSER-BODY\n',
      'skills/user-skill/big.txt': 'x'.repeat(600000),
      'skills/user-skill/emoji.txt': `${'🦀'.repeat(131000)}${'x'.repeat(60000)}`,
      ...bulk,
    },
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_host_pagination', type: 'custom_tool_call', status: 'completed', call_id: 'call_host_pagination', name: 'exec', input: source }] },
        okResponse('HOST-SKILLS-PAGINATION-DONE'),
      ],
    },
  }
}

function rliteHostSkillsPluginScenario() {
  const source = `const out = {};
const read = async (args) => { try { return await tools.skills__read(args); } catch (e) { return { error: String(e && e.message || e) }; } };
out.list = await tools.skills__list({});
out.listHost = await tools.skills__list({ authority: { kind: "host" } });
out.listPlugin = await tools.skills__list({ plugin: "demo" });
out.listPluginMissing = await tools.skills__list({ plugin: "missing" });
out.readPlugin = await read({ package: "demo:demo-skill" });
out.readPluginResource = await read({ package: "demo:demo-skill", resource: "keep.txt" });
out.readUser = await read({ package: "user-skill" });
text(JSON.stringify(out));`
  const pluginManifest = '{"name":"demo","version":"1.0.0","description":"Demo plugin","skills":["./skills"]}'
  const pluginSkill = '---\nname: demo-skill\ndescription: Demo plugin skill.\n---\n\nDEMO-PLUGIN-BODY\n'
  const marketplace = '{"name":"local","plugins":[{"name":"demo","source":{"source":"local","path":"./plugins/demo"},"policy":{"installation":"AVAILABLE"}}]}'
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'List and read plugin host skills from code mode.',
    officialEnable: ['pathless_host_skills'],
    pathlessHostSkills: true,
    pluginsEnabled: true,
    codexHomeFiles: {
      'config.toml': '[skills.bundled]\nenabled = false\n\n[marketplaces.local]\nsource_type = "local"\nsource = "{{WORKSPACE}}/marketplace"\n\n[plugins."demo@local"]\nenabled = true\n',
      'skills/user-skill/SKILL.md': '---\nname: user-skill\ndescription: User skill.\n---\n\nUSER-BODY\n',
      'plugins/cache/local/demo/1.0.0/.codex-plugin/plugin.json': pluginManifest,
      'plugins/cache/local/demo/1.0.0/skills/demo-skill/SKILL.md': pluginSkill,
      'plugins/cache/local/demo/1.0.0/skills/demo-skill/keep.txt': 'DEMO-KEEP\n',
    },
    workspaceTextFiles: {
      'marketplace/.agents/plugins/marketplace.json': marketplace,
      'marketplace/plugins/demo/.codex-plugin/plugin.json': pluginManifest,
      'marketplace/plugins/demo/skills/demo-skill/SKILL.md': pluginSkill,
      'marketplace/plugins/demo/skills/demo-skill/keep.txt': 'DEMO-KEEP\n',
    },
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_host_plugin', type: 'custom_tool_call', status: 'completed', call_id: 'call_host_plugin', name: 'exec', input: source }] },
        okResponse('HOST-SKILLS-PLUGIN-DONE'),
      ],
    },
  }
}

function rliteHostSkillsAncestorsScenario() {
  const source = `const out = {};
const summarize = (r) => ({ count: r.skills.length, next_cursor: r.next_cursor, warnings: r.warnings, first: r.skills[0] || null, last: r.skills[r.skills.length - 1] || null });
let page = await tools.skills__list({});
out.listPages = [summarize(page)];
const all = [...page.skills];
while (page.next_cursor) {
  page = await tools.skills__list({ cursor: page.next_cursor });
  out.listPages.push(summarize(page));
  all.push(...page.skills);
}
out.all = all.map((s) => ({ name: s.name, package: s.package, description: s.description.slice(0, 40) }));
const read = async (args) => { try { return await tools.skills__read(args); } catch (e) { return { error: String(e && e.message || e) }; } };
out.readDeepCodex = await read({ package: "deep-codex" });
out.readRootAgents = await read({ package: "root-agents" });
out.readSubAgents = await read({ package: "sub-agents" });
out.shared = all.filter((s) => s.name === "shared");
out.readSharedBare = await read({ package: "shared" });
out.readSharedLocators = [];
for (const s of out.shared) { const r = await read({ package: s.package }); out.readSharedLocators.push({ package: s.package, contents: r.contents, error: r.error }); }
text(JSON.stringify(out));`
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'List and read ancestor project host skills from code mode.',
    officialEnable: ['pathless_host_skills'],
    pathlessHostSkills: true,
    gitInit: true,
    cwd: 'sub/deep',
    directories: ['sub/deep'],
    codexHomeFiles: {
      'config.toml': '[skills.bundled]\nenabled = false\n',
      'skills/user-skill/SKILL.md': '---\nname: user-skill\ndescription: User skill.\n---\n\nUSER-BODY\n',
    },
    workspaceTextFiles: {
      '.codex/skills/root-codex/SKILL.md': '---\nname: root-codex\ndescription: Root codex skill.\n---\n\nROOT-CODEX\n',
      '.agents/skills/root-agents/SKILL.md': '---\nname: root-agents\ndescription: Root agents skill.\n---\n\nROOT-AGENTS\n',
      'sub/.codex/skills/sub-codex/SKILL.md': '---\nname: sub-codex\ndescription: Sub codex skill.\n---\n\nSUB-CODEX\n',
      'sub/.agents/skills/sub-agents/SKILL.md': '---\nname: sub-agents\ndescription: Sub agents skill.\n---\n\nSUB-AGENTS\n',
      'sub/deep/.codex/skills/deep-codex/SKILL.md': '---\nname: deep-codex\ndescription: Deep codex skill.\n---\n\nDEEP-CODEX\n',
      'sub/deep/.agents/skills/deep-agents/SKILL.md': '---\nname: deep-agents\ndescription: Deep agents skill.\n---\n\nDEEP-AGENTS\n',
      '.codex/skills/shared/SKILL.md': '---\nname: shared\ndescription: Root shared.\n---\n\nROOT-SHARED\n',
      'sub/deep/.agents/skills/shared/SKILL.md': '---\nname: shared\ndescription: Deep shared.\n---\n\nDEEP-SHARED\n',
    },
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_host_ancestors', type: 'custom_tool_call', status: 'completed', call_id: 'call_host_ancestors', name: 'exec', input: source }] },
        okResponse('HOST-SKILLS-ANCESTORS-DONE'),
      ],
    },
  }
}

function rliteHostSkillsProjectConfigScenario() {
  const source = `const out = {};
const read = async (args) => { try { return await tools.skills__read(args); } catch (e) { return { error: String(e && e.message || e) }; } };
out.list = await tools.skills__list({});
out.listPlugin = await tools.skills__list({ plugin: "demo" });
out.readProj = await read({ package: "proj-codex" });
out.readOpenaiDocs = await read({ package: "openai-docs" });
out.readPlugin = await read({ package: "demo:demo-skill" });
text(JSON.stringify(out));`
  const pluginManifest = '{"name":"demo","version":"1.0.0","description":"Demo plugin","skills":["./skills"]}'
  const pluginSkill = '---\nname: demo-skill\ndescription: Demo plugin skill.\n---\n\nDEMO-PLUGIN-BODY\n'
  const marketplace = '{"name":"local","plugins":[{"name":"demo","source":{"source":"local","path":"./plugins/demo"},"policy":{"installation":"AVAILABLE"}}]}'
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Verify trusted project config bundled and plugin overrides from code mode.',
    officialEnable: ['pathless_host_skills'],
    pathlessHostSkills: true,
    pluginsEnabled: true,
    trustProject: true,
    gitInit: true,
    cwd: 'sub/deep',
    directories: ['sub/deep'],
    codexHomeFiles: {
      'config.toml': '[skills.bundled]\nenabled = false\n',
      'skills/user-skill/SKILL.md': '---\nname: user-skill\ndescription: User skill.\n---\n\nUSER-BODY\n',
      'plugins/cache/local/demo/1.0.0/.codex-plugin/plugin.json': pluginManifest,
      'plugins/cache/local/demo/1.0.0/skills/demo-skill/SKILL.md': pluginSkill,
    },
    workspaceTextFiles: {
      '.codex/config.toml': '[skills.bundled]\nenabled = true\n\n[marketplaces.local]\nsource_type = "local"\nsource = "{{WORKSPACE}}/marketplace"\n\n[plugins."demo@local"]\nenabled = true\n',
      '.codex/skills/proj-codex/SKILL.md': '---\nname: proj-codex\ndescription: Project codex skill.\n---\n\nPROJ-CODEX\n',
      'sub/deep/.codex/skills/deep-skill/SKILL.md': '---\nname: deep-skill\ndescription: Deep project skill.\n---\n\nDEEP-PROJ\n',
      'marketplace/.agents/plugins/marketplace.json': marketplace,
      'marketplace/plugins/demo/.codex-plugin/plugin.json': pluginManifest,
      'marketplace/plugins/demo/skills/demo-skill/SKILL.md': pluginSkill,
    },
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_host_project_config', type: 'custom_tool_call', status: 'completed', call_id: 'call_host_project_config', name: 'exec', input: source }] },
        okResponse('HOST-SKILLS-PROJECT-CONFIG-DONE'),
      ],
    },
  }
}

function rliteHostSkillsPluginEdgesScenario() {
  const source = `const out = {};
const read = async (args) => { try { return await tools.skills__read(args); } catch (e) { return { error: String(e && e.message || e) }; } };
out.list = await tools.skills__list({});
out.filterDemo = await (async () => { try { return await tools.skills__list({ plugin: "demo" }); } catch (e) { return { error: String(e && e.message || e) }; } })();
out.filterMissing = await tools.skills__list({ plugin: "missing" });
out.readPlugin = await read({ package: "demo:demo-skill" });
out.readSecond = await read({ package: "demo:second" });
out.readUser = await read({ package: "demo:user" });
text(JSON.stringify(out));`
  const manifest = (name, version) => `{"name":"${name}","version":"${version}","description":"Plugin","skills":["./skills"]}`
  const skill = (name, body) => `---\nname: ${name}\ndescription: ${name} skill.\n---\n\n${body}\n`
  const marketplace = '{"name":"local","plugins":[{"name":"demo","source":{"source":"local","path":"./plugins/demo"},"policy":{"installation":"AVAILABLE"}},{"name":"other","source":{"source":"local","path":"./plugins/other"},"policy":{"installation":"AVAILABLE"}}]}'
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Verify plugin semver selection and ambiguous plugin filter from code mode.',
    officialEnable: ['pathless_host_skills'],
    pathlessHostSkills: true,
    pluginsEnabled: true,
    codexHomeFiles: {
      'config.toml': '[skills.bundled]\nenabled = false\n\n[marketplaces.local]\nsource_type = "local"\nsource = "{{WORKSPACE}}/marketplace"\n\n[plugins."demo@local"]\nenabled = true\n\n[plugins."other@local"]\nenabled = true\n',
      'skills/demo-user/SKILL.md': '---\nname: demo:user\ndescription: Non-plugin colon skill.\n---\n\nUSER-COLON\n',
      'plugins/cache/local/demo/1.2.0/.codex-plugin/plugin.json': manifest('demo', '1.2.0'),
      'plugins/cache/local/demo/1.2.0/skills/demo-skill/SKILL.md': skill('demo-skill', 'OLD-VERSION-BODY'),
      'plugins/cache/local/demo/1.10.0/.codex-plugin/plugin.json': manifest('demo', '1.10.0'),
      'plugins/cache/local/demo/1.10.0/skills/demo-skill/SKILL.md': skill('demo-skill', 'NEW-VERSION-BODY'),
      'plugins/cache/local/other/1.0.0/.codex-plugin/plugin.json': manifest('demo', '1.0.0'),
      'plugins/cache/local/other/1.0.0/skills/second/SKILL.md': skill('second', 'SECOND-BODY'),
    },
    workspaceTextFiles: {
      'marketplace/.agents/plugins/marketplace.json': marketplace,
      'marketplace/plugins/demo/.codex-plugin/plugin.json': manifest('demo', '1.10.0'),
      'marketplace/plugins/demo/skills/demo-skill/SKILL.md': skill('demo-skill', 'NEW-VERSION-BODY'),
      'marketplace/plugins/other/.codex-plugin/plugin.json': manifest('demo', '1.0.0'),
      'marketplace/plugins/other/skills/second/SKILL.md': skill('second', 'SECOND-BODY'),
    },
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_host_plugin_edges', type: 'custom_tool_call', status: 'completed', call_id: 'call_host_plugin_edges', name: 'exec', input: source }] },
        okResponse('HOST-SKILLS-PLUGIN-EDGES-DONE'),
      ],
    },
  }
}

function rliteHostSkillsPersistedTrustScenario() {
  const source = `const out = {};
const read = async (args) => { try { return await tools.skills__read(args); } catch (e) { return { error: String(e && e.message || e) }; } };
out.list = await tools.skills__list({});
out.readProj = await read({ package: "proj-codex" });
out.readOpenaiDocs = await read({ package: "openai-docs" });
text(JSON.stringify(out));`
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Verify persisted project trust config without the DSH trust switch.',
    officialEnable: ['pathless_host_skills'],
    pathlessHostSkills: true,
    officialTrustOnly: true,
    gitInit: true,
    cwd: 'sub/deep',
    directories: ['sub/deep'],
    codexHomeFiles: {
      'config.toml': '[skills.bundled]\nenabled = false\n',
    },
    workspaceTextFiles: {
      '.codex/config.toml': '[skills.bundled]\nenabled = true\n',
      '.codex/skills/proj-codex/SKILL.md': '---\nname: proj-codex\ndescription: Project codex skill.\n---\n\nPROJ-CODEX\n',
      'sub/deep/.codex/skills/deep-skill/SKILL.md': '---\nname: deep-skill\ndescription: Deep project skill.\n---\n\nDEEP-PROJ\n',
    },
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_persisted_trust', type: 'custom_tool_call', status: 'completed', call_id: 'call_persisted_trust', name: 'exec', input: source }] },
        okResponse('HOST-SKILLS-PERSISTED-TRUST-DONE'),
      ],
    },
  }
}

function rliteHostSkillsPluginFormatsScenario() {
  const source = `const out = {};
const read = async (args) => { try { return await tools.skills__read(args); } catch (e) { return { error: String(e && e.message || e) }; } };
out.list = await tools.skills__list({});
out.readClaude = await read({ package: "claude-demo:claude-skill" });
out.readCursor = await read({ package: "cursor-demo:cursor-skill" });
out.readAgent = await read({ package: "agent-demo:direct-skill" });
out.readAgentNested = await read({ package: "agent-demo:deep-skill" });
out.readFallback = await read({ package: "fallback-demo:fallback-skill" });
out.readMigrated = await read({ package: "fallback-demo:migrated-skill" });
out.readLocalVersion = await read({ package: "versioned:local-skill" });
out.readZzVersion = await read({ package: "versioned:zz-skill" });
out.readRemote = await read({ package: "remote-demo:remote-skill" });
out.readRemoteGlobal = await read({ package: "remote-global-demo:remote-global-skill" });
out.readReserved = await read({ package: "reserved-demo:reserved-skill" });
text(JSON.stringify(out));`
  const legacyManifest = (name, skills = './skills') => JSON.stringify({ name, version: '1.0.0', description: `${name} plugin`, skills })
  const agentManifest = JSON.stringify({
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
    name: 'agent-demo',
    version: '1.0.0',
    description: 'Agent plugin',
    extensions: { 'com.openai': { onboardingSkill: './onboarding/SKILL.md' } },
  })
  const skill = (name, body) => `---\nname: ${name}\ndescription: ${name} skill.\n---\n\n${body}\n`
  const marketplacePlugins = ['claude-demo', 'cursor-demo', 'agent-demo', 'fallback-demo', 'versioned']
  const marketplace = JSON.stringify({
    name: 'local',
    plugins: marketplacePlugins.map((name) => ({
      name,
      source: { source: 'local', path: `./plugins/${name}` },
      policy: { installation: 'AVAILABLE' },
    })),
  })
  const marketplaceFiles = {
    'marketplace/.agents/plugins/marketplace.json': marketplace,
  }
  for (const name of marketplacePlugins) {
    marketplaceFiles[`marketplace/plugins/${name}/.codex-plugin/plugin.json`] = legacyManifest(name)
    marketplaceFiles[`marketplace/plugins/${name}/skills/${name}-skill/SKILL.md`] = skill(`${name}-skill`, `${name.toUpperCase()}-BODY`)
  }
  const codexHomeFiles = {
    'config.toml': '[skills.bundled]\nenabled = false\n\n[marketplaces.local]\nsource_type = "local"\nsource = "{{WORKSPACE}}/marketplace"\n\n[marketplaces.openai-curated]\nsource_type = "git"\nsource = "https://github.com/openai/curated.git"\n\n[plugins."claude-demo@local"]\nenabled = true\n\n[plugins."cursor-demo@local"]\nenabled = true\n\n[plugins."agent-demo@local"]\nenabled = true\n\n[plugins."fallback-demo@local"]\nenabled = true\n\n[plugins."versioned@local"]\nenabled = true\n\n[plugins."remote-demo@created-by-me-remote"]\nenabled = true\n\n[plugins."remote-global-demo@openai-curated-remote"]\nenabled = true\n\n[plugins."reserved-demo@openai-curated"]\nenabled = true\n',
    'plugins/cache/local/claude-demo/1.0.0/.claude-plugin/plugin.json': legacyManifest('claude-demo'),
    'plugins/cache/local/claude-demo/1.0.0/skills/claude-skill/SKILL.md': skill('claude-skill', 'CLAUDE-BODY'),
    'plugins/cache/local/cursor-demo/1.0.0/.cursor-plugin/plugin.json': legacyManifest('cursor-demo', ['./skills']),
    'plugins/cache/local/cursor-demo/1.0.0/skills/cursor-skill/SKILL.md': skill('cursor-skill', 'CURSOR-BODY'),
    'plugins/cache/local/agent-demo/1.0.0/plugin.json': agentManifest,
    'plugins/cache/local/agent-demo/1.0.0/skills/direct/SKILL.md': skill('direct-skill', 'AGENT-DIRECT-BODY'),
    'plugins/cache/local/agent-demo/1.0.0/skills/nested/deep/SKILL.md': skill('deep-skill', 'AGENT-DEEP-BODY'),
    'plugins/cache/local/agent-demo/1.0.0/skills/SKILL.md': skill('root-skill', 'AGENT-ROOT-BODY'),
    'plugins/cache/local/agent-demo/1.0.0/onboarding/SKILL.md': skill('onboarding-skill', 'AGENT-ONBOARDING-BODY'),
    'plugins/cache/local/fallback-demo/1.0.0/plugin.json': JSON.stringify({ name: 'npm-package' }),
    'plugins/cache/local/fallback-demo/1.0.0/.codex-plugin/plugin.json': legacyManifest('fallback-demo'),
    'plugins/cache/local/fallback-demo/1.0.0/skills/fallback-skill/SKILL.md': skill('fallback-skill', 'FALLBACK-BODY'),
    'plugins/cache/local/fallback-demo/1.0.0/.codex-plugin/migrated-command-skills/migrated-skill/SKILL.md': skill('migrated-skill', 'MIGRATED-BODY'),
    'plugins/cache/local/versioned/local/.codex-plugin/plugin.json': legacyManifest('versioned'),
    'plugins/cache/local/versioned/local/skills/local-skill/SKILL.md': skill('local-skill', 'LOCAL-VERSION-BODY'),
    'plugins/cache/local/versioned/zz/.codex-plugin/plugin.json': legacyManifest('versioned'),
    'plugins/cache/local/versioned/zz/skills/zz-skill/SKILL.md': skill('zz-skill', 'ZZ-VERSION-BODY'),
    'plugins/cache/created-by-me-remote/remote-demo/local/.codex-plugin/plugin.json': legacyManifest('remote-demo'),
    'plugins/cache/created-by-me-remote/remote-demo/local/skills/remote-skill/SKILL.md': skill('remote-skill', 'REMOTE-BODY'),
    'plugins/cache/created-by-me-remote/remote-demo/.codex-remote-plugin-install.json': JSON.stringify({ schema_version: 1, remote_plugin_id: 'remote-demo-id' }),
    'plugins/cache/openai-curated-remote/remote-global-demo/local/.codex-plugin/plugin.json': legacyManifest('remote-global-demo'),
    'plugins/cache/openai-curated-remote/remote-global-demo/local/skills/remote-global-skill/SKILL.md': skill('remote-global-skill', 'REMOTE-GLOBAL-BODY'),
    'plugins/cache/openai-curated-remote/remote-global-demo/.codex-remote-plugin-install.json': JSON.stringify({ schema_version: 1, remote_plugin_id: 'remote-global-id' }),
    'plugins/cache/openai-curated/reserved-demo/local/.codex-plugin/plugin.json': legacyManifest('reserved-demo'),
    'plugins/cache/openai-curated/reserved-demo/local/skills/reserved-skill/SKILL.md': skill('reserved-skill', 'RESERVED-BODY'),
  }
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Verify plugin manifest formats, version selection, migration roots, and remote metadata.',
    officialEnable: ['pathless_host_skills'],
    pathlessHostSkills: true,
    pluginsEnabled: true,
    codexHomeFiles,
    workspaceTextFiles: marketplaceFiles,
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_plugin_formats', type: 'custom_tool_call', status: 'completed', call_id: 'call_plugin_formats', name: 'exec', input: source }] },
        okResponse('HOST-SKILLS-PLUGIN-FORMATS-DONE'),
      ],
    },
  }
}

function rliteHostSkillsClassicDirectScenario() {
  const big = 'c'.repeat(100000)
  return {
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'workspace-write',
    prompt: 'List and read a host skill through classic direct tools.',
    officialEnable: ['pathless_host_skills'],
    pathlessHostSkills: true,
    codexHomeFiles: {
      'config.toml': '[skills.bundled]\nenabled = false\n',
      'skills/big-skill/SKILL.md': '---\nname: big-skill\ndescription: Big skill.\n---\n\nBIG-SKILL-BODY\n',
      'skills/big-skill/big.txt': big,
    },
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'fc_classic_list', type: 'function_call', status: 'completed', call_id: 'call_classic_list', namespace: 'skills', name: 'list', arguments: '{}' }] },
        { output: [{ id: 'fc_classic_read', type: 'function_call', status: 'completed', call_id: 'call_classic_read', namespace: 'skills', name: 'read', arguments: JSON.stringify({ package: 'big-skill', resource: 'big.txt' }) }] },
        { output: [messageOutput('msg_classic_direct_done', 'CLASSIC-DIRECT-DONE')] },
      ],
    },
  }
}

function rliteAllToolsScenario() {
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Print ALL_TOOLS from code mode and report.',
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_alltools', type: 'custom_tool_call', status: 'completed', call_id: 'call_alltools', name: 'exec', input: 'text(JSON.stringify(ALL_TOOLS))\n' }] },
        okResponse('ALLTOOLS-DONE'),
      ],
    },
  }
}

function rliteContentHelperScenario() {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const source = `content({ type: "text", text: "T1" })\ncontent([{ type: "text", text: "T2" }, { type: "text", text: "T3" }])\ncontent({ type: "image", data: "${png}", mimeType: "image/png" })\ncontent({ type: "resource_link", uri: "file:///x", name: "x", description: "d" })\ntext("END")\n`
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Emit MCP content blocks with the content helper.',
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_content', type: 'custom_tool_call', status: 'completed', call_id: 'call_content', name: 'exec', input: source }] },
        okResponse('CONTENT-DONE'),
      ],
    },
  }
}

function rliteContentHelperExtraScenario() {
  const data = Buffer.alloc(160)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(8000, 24)
  header.writeUInt32LE(16000, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  const shortB64 = Buffer.concat([header, data]).toString('base64')
  const first = [
    `audio("data:audio/wav;base64,${shortB64}")`,
    `content({ type: "audio", data: "${shortB64}", mimeType: "audio/wav" })`,
    'let calls = 0; const it = { get [Symbol.iterator]() { calls += 1; return function* () { yield { type: "text", text: "I1" }; yield { type: "text", text: "I2" }; }; } }; content(it); text("CALLS=" + calls)',
    'text("EXTRA-DONE")',
  ].join('\n') + '\n'
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Exercise content helper encrypted, iterator, and short-audio cases.',
    fixture: {
      maxRequests: 10,
      responses: [
        { output: [{ id: 'ctc_ce_1', type: 'custom_tool_call', status: 'completed', call_id: 'call_ce_1', name: 'exec', input: first }] },
        { output: [{ id: 'ctc_ce_2', type: 'custom_tool_call', status: 'completed', call_id: 'call_ce_2', name: 'exec', input: 'content({ type: "text", text: "SECRET", _meta: { "codex/encryptedContent": true } })\n' }] },
        okResponse('EXTRA-DONE'),
      ],
    },
  }
}

function rliteExitScenario() {
  const source = 'text("BEFORE")\ntry { exit() } catch { text("CAUGHT") } finally { text("FINALLY") }\ntext("AFTER")\n'
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Exit early from code mode.',
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_exit', type: 'custom_tool_call', status: 'completed', call_id: 'call_exit', name: 'exec', input: source }] },
        okResponse('EXIT-DONE'),
      ],
    },
  }
}

function rliteSettledHelpersScenario() {
  const source = 'for await (const result of as_settled([Promise.resolve("ready")])) text(result);\nawait stream_settled(new Map([["failed", Promise.reject("unavailable")], ["completed", "done"]]), text);\n'
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Collect settled results from promise helpers.',
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_settled', type: 'custom_tool_call', status: 'completed', call_id: 'call_settled', name: 'exec', input: source }] },
        okResponse('SETTLED-DONE'),
      ],
    },
  }
}

function rliteTimerErrorsScenario() {
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Exercise timer validation and callback failures.',
    fixture: {
      maxRequests: 10,
      responses: [
        { output: [{ id: 'ctc_timer_1', type: 'custom_tool_call', status: 'completed', call_id: 'call_timer_1', name: 'exec', input: 'setTimeout(123); text("AFTER")\n' }] },
        { output: [{ id: 'ctc_timer_2', type: 'custom_tool_call', status: 'completed', call_id: 'call_timer_2', name: 'exec', input: 'setTimeout(() => { throw new Error("TIMER-BOOM") }, 10); await new Promise(() => {})\n' }] },
        okResponse('TIMER-DONE'),
      ],
    },
  }
}

function rliteMediaHelperErrorsScenario() {
  const responses = [
    ['ctc_mh_1', 'call_mh_1', 'image("https://example.com/a.png"); text("AFTER")\n'],
    ['ctc_mh_2', 'call_mh_2', 'audio("https://example.com/a.wav"); text("AFTER")\n'],
    ['ctc_mh_3', 'call_mh_3', 'image("data:image/png;base64,AAAA", "bogus")\n'],
    ['ctc_mh_4', 'call_mh_4', 'generatedImage({ image_url: "data:image/png;base64,AAAA", output_hint: 123 })\n'],
    ['ctc_mh_5', 'call_mh_5', 'image({ type: "text", text: "x" })\n'],
  ].map(([id, callId, input]) => ({
    output: [{ id, type: 'custom_tool_call', status: 'completed', call_id: callId, name: 'exec', input }],
  }))
  responses.push(okResponse('MEDIA-ERROR-DONE'))
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Exercise media helper validation errors.',
    fixture: { maxRequests: 12, responses },
  }
}

function toolSearchScenario() {
  const queries = ['spawn_agent', 'goal budget token', 'user question ask', 'message', 'web search']
  const responses = queries.map((query, index) => ({
    output: [{ id: `tsc_q_${index}`, type: 'tool_search_call', status: 'completed', call_id: `call_q_${index}`, execution: 'client', arguments: { query } }],
  }))
  responses.push(okResponse('SEARCH-DONE'))
  return {
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Search the deferred tools and report.',
    fixture: { maxRequests: 20, responses },
  }
}

function followupScenario() {
  return {
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Reply with exactly FIRST-REPLY.',
    followup: 'Reply with exactly SECOND-REPLY.',
    normalizeColdResume: true,
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [
          { id: 'rs_follow_1', type: 'reasoning', summary: [{ type: 'summary_text', text: 'first plan' }], encrypted_content: 'ENC-FOLLOW-1' },
          { id: 'msg_first', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'FIRST-REPLY', annotations: [] }] },
        ] },
        { output: [
          { id: 'msg_second', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'SECOND-REPLY', annotations: [] }] },
        ] },
      ],
    },
  }
}

function coldResumeScenario() {
  return {
    ...followupScenario(),
    coldResume: true,
  }
}

function classicMultiAgentScenario() {
  return {
    model: 'gpt-5.5',
    unorderedRequests: true,
    effort: 'medium',
    sandbox: 'workspace-write',
    prompt: 'Spawn a child to reply CHILD-OK, wait for it, and report the result.',
    fixture: {
      maxRequests: 20,
      responses: [
        {
          when: { model: 'gpt-5.5', contains: '"thread_source":"subagent"' },
          output: okResponse('CHILD-OK').output,
        },
        {
          when: { model: 'gpt-5.5', notContains: 'tool_search_call' },
          output: [{
            id: 'tsc_multi_1', type: 'tool_search_call', status: 'completed', call_id: 'call_search_1',
            execution: 'client', arguments: { query: 'spawn_agent' },
          }],
        },
        {
          when: { model: 'gpt-5.5', contains: 'tool_search_call', notContains: 'call_spawn_1' },
          output: [{
            id: 'fc_spawn_multi_1', type: 'function_call', status: 'completed', call_id: 'call_spawn_1',
            namespace: 'multi_agent_v1', name: 'spawn_agent',
            arguments: JSON.stringify({ message: 'Reply with exactly CHILD-OK. Do not call any tools.' }),
          }],
        },
        {
          when: { model: 'gpt-5.5', contains: 'call_spawn_1', notContains: 'call_wait_1' },
          output: [{
            id: 'fc_wait_multi_1', type: 'function_call', status: 'completed', call_id: 'call_wait_1',
            namespace: 'multi_agent_v1', name: 'wait_agent',
            arguments: JSON.stringify({ targets: ['{{call_output:call_spawn_1:agent_id}}'], timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-5.5', contains: 'call_wait_1' },
          output: okResponse('PARENT-DONE').output,
        },
      ],
    },
  }
}

function classicMultiAgentLifecycleScenario() {
  const spawnId = '{{call_output:call_spawn_1:agent_id}}'
  const subagent = '"thread_source":"subagent"'
  return {
    model: 'gpt-5.5',
    unorderedRequests: true,
    effort: 'medium',
    sandbox: 'workspace-write',
    prompt: 'Spawn a child, wait for it, send it a second task, wait again, close it, and report the result.',
    fixture: {
      maxRequests: 24,
      responses: [
        {
          when: { model: 'gpt-5.5', contains: [subagent, 'SECOND-OK'] },
          output: okResponse('SECOND-OK').output,
        },
        {
          when: { model: 'gpt-5.5', contains: subagent },
          output: okResponse('CHILD-OK').output,
        },
        {
          when: { model: 'gpt-5.5', notContains: 'tool_search_call' },
          output: [{
            id: 'tsc_life_1', type: 'tool_search_call', status: 'completed', call_id: 'call_search_1',
            execution: 'client', arguments: { query: 'spawn_agent' },
          }],
        },
        {
          when: { model: 'gpt-5.5', contains: 'tool_search_call', notContains: 'call_spawn_1' },
          output: [{
            id: 'fc_spawn_life_1', type: 'function_call', status: 'completed', call_id: 'call_spawn_1',
            namespace: 'multi_agent_v1', name: 'spawn_agent',
            arguments: JSON.stringify({ message: 'Reply with exactly CHILD-OK. Do not call any tools.' }),
          }],
        },
        {
          when: { model: 'gpt-5.5', contains: 'call_spawn_1', notContains: 'call_wait_1' },
          output: [{
            id: 'fc_wait_life_1', type: 'function_call', status: 'completed', call_id: 'call_wait_1',
            namespace: 'multi_agent_v1', name: 'wait_agent',
            arguments: JSON.stringify({ targets: [spawnId], timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-5.5', contains: 'call_wait_1', notContains: 'call_send_1' },
          output: [{
            id: 'fc_send_life_1', type: 'function_call', status: 'completed', call_id: 'call_send_1',
            namespace: 'multi_agent_v1', name: 'send_input',
            arguments: JSON.stringify({ target: spawnId, message: 'Reply with exactly SECOND-OK. Do not call any tools.' }),
          }],
        },
        {
          when: { model: 'gpt-5.5', contains: 'call_send_1', notContains: 'call_wait_2' },
          output: [{
            id: 'fc_wait_life_2', type: 'function_call', status: 'completed', call_id: 'call_wait_2',
            namespace: 'multi_agent_v1', name: 'wait_agent',
            arguments: JSON.stringify({ targets: [spawnId], timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-5.5', contains: 'call_wait_2', notContains: 'call_close_1' },
          output: [{
            id: 'fc_close_life_1', type: 'function_call', status: 'completed', call_id: 'call_close_1',
            namespace: 'multi_agent_v1', name: 'close_agent',
            arguments: JSON.stringify({ target: spawnId }),
          }],
        },
        {
          when: { model: 'gpt-5.5', contains: 'call_close_1' },
          output: okResponse('PARENT-DONE-2').output,
        },
      ],
    },
  }
}

function rliteMultiAgentMessagesScenario() {
  const spawnId = '/root/worker'
  const childMeta = '"agent_name":"/root/worker"'
  const rootMeta = '"agent_name":"/root"'
  return {
    model: 'gpt-6.3-astra',
    unorderedRequests: true,
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Spawn a child, wait for it, message it, send a follow-up, wait, list agents, and report.',
    fixture: {
      maxRequests: 30,
      responses: [
        {
          when: { model: 'gpt-6.3-astra', contains: ['"thread_source":"subagent"', 'SECOND-OK'] },
          output: okResponse('SECOND-OK').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: ['"thread_source":"subagent"', 'QUEUED-MSG'], notContains: 'SECOND-OK' },
          output: okResponse('WOKEN-BY-SEND').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: '"thread_source":"subagent"' },
          output: okResponse('CHILD-OK').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_spawn_1'], notContains: 'call_wait_1' },
          output: [{
            id: 'fc_wait_msg_1', type: 'function_call', status: 'completed', call_id: 'call_wait_1',
            namespace: 'collaboration', name: 'wait_agent',
            arguments: JSON.stringify({ timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_wait_1'], notContains: 'call_send_1' },
          output: [{
            id: 'fc_send_msg_1', type: 'function_call', status: 'completed', call_id: 'call_send_1',
            namespace: 'collaboration', name: 'send_message',
            arguments: JSON.stringify({ target: 'worker', message: 'QUEUED-MSG' }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_send_1'], notContains: 'call_follow_1' },
          output: [{
            id: 'fc_follow_msg_1', type: 'function_call', status: 'completed', call_id: 'call_follow_1',
            namespace: 'collaboration', name: 'followup_task',
            arguments: JSON.stringify({ target: spawnId, message: 'Reply with exactly SECOND-OK. Do not call any tools.' }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_follow_1'], notContains: 'call_wait_2' },
          output: [{
            id: 'fc_wait_msg_2', type: 'function_call', status: 'completed', call_id: 'call_wait_2',
            namespace: 'collaboration', name: 'wait_agent',
            arguments: JSON.stringify({ timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_wait_2'], notContains: 'call_list_2' },
          output: [{
            id: 'fc_list_msg_2', type: 'function_call', status: 'completed', call_id: 'call_list_2',
            namespace: 'collaboration', name: 'list_agents',
            arguments: '{}',
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_list_2'] },
          output: okResponse('PARENT-DONE-2').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: rootMeta, notContains: 'call_spawn_1' },
          output: [{
            id: 'fc_spawn_msg_1', type: 'function_call', status: 'completed', call_id: 'call_spawn_1',
            namespace: 'collaboration', name: 'spawn_agent',
            arguments: JSON.stringify({ task_name: 'worker', message: 'Reply with exactly CHILD-OK. Do not call any tools.' }),
          }],
        },
      ],
    },
  }
}

function rliteMultiAgentInterruptScenario() {
  const childMeta = '"agent_name":"/root/worker"'
  const rootMeta = '"agent_name":"/root"'
  return {
    model: 'gpt-6.3-astra',
    unorderedRequests: true,
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Spawn a child, wait for its start message, interrupt it, list agents, and report.',
    fixture: {
      maxRequests: 24,
      responses: [
        {
          when: { model: 'gpt-6.3-astra', contains: ['"thread_source":"subagent"', 'call_child_sleep_1'] },
          output: okResponse('CHILD-AFTER-SLEEP').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: '"thread_source":"subagent"' },
          output: [
            {
              id: 'fc_child_send_1', type: 'function_call', status: 'completed', call_id: 'call_child_send_1',
              namespace: 'collaboration', name: 'send_message',
              arguments: JSON.stringify({ target: '/root', message: 'CHILD-STARTED' }),
            },
            {
              id: 'fc_child_sleep_1', type: 'function_call', status: 'completed', call_id: 'call_child_sleep_1',
              namespace: 'clock', name: 'sleep',
              arguments: JSON.stringify({ duration_ms: 30000 }),
            },
          ],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_spawn_1'], notContains: 'call_wait_1' },
          output: [{
            id: 'fc_wait_int_1', type: 'function_call', status: 'completed', call_id: 'call_wait_1',
            namespace: 'collaboration', name: 'wait_agent',
            arguments: JSON.stringify({ timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_wait_1'], notContains: 'call_interrupt_1' },
          output: [{
            id: 'fc_interrupt_int_1', type: 'function_call', status: 'completed', call_id: 'call_interrupt_1',
            namespace: 'collaboration', name: 'interrupt_agent',
            arguments: JSON.stringify({ target: 'worker' }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_interrupt_1'], notContains: 'call_list_int_1' },
          output: [{
            id: 'fc_list_int_1', type: 'function_call', status: 'completed', call_id: 'call_list_int_1',
            namespace: 'collaboration', name: 'list_agents',
            arguments: '{}',
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_list_int_1'] },
          output: okResponse('PARENT-DONE-INT').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: rootMeta, notContains: 'call_spawn_1' },
          output: [{
            id: 'fc_spawn_int_1', type: 'function_call', status: 'completed', call_id: 'call_spawn_1',
            namespace: 'collaboration', name: 'spawn_agent',
            arguments: JSON.stringify({ task_name: 'worker', message: 'Wait for interrupt.' }),
          }],
        },
      ],
    },
  }
}

function rliteMultiAgentForkNoneScenario() {
  const childMeta = '"agent_name":"/root/worker"'
  const rootMeta = '"agent_name":"/root"'
  return {
    model: 'gpt-6.3-astra',
    unorderedRequests: true,
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Spawn a child without inherited history, wait for it, and report.',
    fixture: {
      maxRequests: 20,
      responses: [
        {
          when: { model: 'gpt-6.3-astra', contains: '"thread_source":"subagent"' },
          output: okResponse('CHILD-OK').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_spawn_1'], notContains: 'call_wait_1' },
          output: [{
            id: 'fc_wait_forknone_1', type: 'function_call', status: 'completed', call_id: 'call_wait_1',
            namespace: 'collaboration', name: 'wait_agent',
            arguments: JSON.stringify({ timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_wait_1'] },
          output: okResponse('PARENT-DONE').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: rootMeta, notContains: 'call_spawn_1' },
          output: [{
            id: 'fc_spawn_forknone_1', type: 'function_call', status: 'completed', call_id: 'call_spawn_1',
            namespace: 'collaboration', name: 'spawn_agent',
            arguments: JSON.stringify({ task_name: 'worker', message: 'Reply with exactly CHILD-OK. Do not call any tools.', fork_turns: 'none' }),
          }],
        },
      ],
    },
  }
}

function rliteMultiAgentConfigSchemaScenario() {
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    prompt: 'Reply with exactly CONFIG-OK.',
    codexHomeFiles: {
      'config.toml': `[features.multi_agent_v2]
hide_spawn_agent_metadata = false
expose_spawn_agent_service_tier = true
expose_spawn_agent_environment_ids = true
expose_spawn_agent_model_overrides = true

[agents.researcher]
description = "Research-focused role."
config_file = "./researcher.toml"
`,
      'researcher.toml': 'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "high"\n',
    },
    fixture: {
      maxRequests: 2,
      responses: [{ output: okResponse('CONFIG-OK').output }],
    },
  }
}

function classicMultiAgentConfigSchemaScenario() {
  return {
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Search the deferred tools and report.',
    codexHomeFiles: {
      'config.toml': `[features.multi_agent_v2]
hide_spawn_agent_metadata = false
expose_spawn_agent_service_tier = true
expose_spawn_agent_environment_ids = true
usage_hint_text = "CUSTOM-USAGE-HINT"

[agents.researcher]
description = "Research-focused role."
config_file = "./researcher.toml"
`,
      'researcher.toml': 'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "high"\n',
    },
    fixture: {
      maxRequests: 6,
      responses: [
        { output: [{
          id: 'tsc_cfg_1', type: 'tool_search_call', status: 'completed', call_id: 'call_search_1',
          execution: 'client', arguments: { query: 'spawn_agent' },
        }] },
        { output: okResponse('SEARCH-CONFIG-DONE').output },
      ],
    },
  }
}


function rliteMultiAgentConfigRoleScenario() {
  const childMeta = '"agent_name":"/root/worker"'
  const rootMeta = '"agent_name":"/root"'
  return {
    model: 'gpt-6.3-astra',
    unorderedRequests: true,
    preserveNickname: true,
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Spawn a researcher child without inherited history, wait for it, and report.',
    codexHomeFiles: {
      'config.toml': `[features]
fast_mode = true

[features.multi_agent_v2]
hide_spawn_agent_metadata = false
expose_spawn_agent_service_tier = true
expose_spawn_agent_environment_ids = true
expose_spawn_agent_model_overrides = true

[agents.researcher]
description = "Research-focused role."
config_file = "./researcher.toml"
nickname_candidates = ["Atlas"]
`,
      'researcher.toml': 'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "high"\nservice_tier = "priority"\ndeveloper_instructions = "ROLE-DEV-INSTRUCTIONS"\nfeatures = { shell_tool = false }\nskills = { include_instructions = false }\n',
    },
    fixture: {
      maxRequests: 20,
      responses: [
        {
          when: { model: 'gpt-6.3-astra', contains: '"thread_source":"subagent"' },
          output: okResponse('CHILD-OK').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_spawn_1'], notContains: 'call_wait_1' },
          output: [{
            id: 'fc_wait_cfg_1', type: 'function_call', status: 'completed', call_id: 'call_wait_1',
            namespace: 'collaboration', name: 'wait_agent',
            arguments: JSON.stringify({ timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_wait_1'] },
          output: okResponse('PARENT-DONE').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: rootMeta, notContains: 'call_spawn_1' },
          output: [{
            id: 'fc_spawn_cfg_1', type: 'function_call', status: 'completed', call_id: 'call_spawn_1',
            namespace: 'collaboration', name: 'spawn_agent',
            arguments: JSON.stringify({
              task_name: 'worker',
              agent_type: 'researcher',
              service_tier: 'priority',
              message: 'Reply with exactly CHILD-OK. Do not call any tools.',
              fork_turns: 'none',
            }),
          }],
        },
      ],
    },
  }
}

function rliteMultiAgentConfigErrorsScenario() {
  const rootMeta = '"agent_name":"/root"'
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    prompt: 'Try invalid spawn arguments, then reply CONFIG-ERRORS-DONE.',
    codexHomeFiles: {
      'config.toml': `[features.multi_agent_v2]
hide_spawn_agent_metadata = false
expose_spawn_agent_environment_ids = false

[agents.researcher]
description = "Research-focused role."
`,
    },
    fixture: {
      maxRequests: 10,
      responses: [
        {
          when: { model: 'gpt-6.3-astra', contains: ['call_spawn_env', 'call_spawn_unknown'], notContains: 'call_done' },
          output: okResponse('CONFIG-ERRORS-DONE').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: 'call_spawn_env', notContains: 'call_spawn_unknown' },
          output: [{
            id: 'fc_spawn_unknown', type: 'function_call', status: 'completed', call_id: 'call_spawn_unknown',
            namespace: 'collaboration', name: 'spawn_agent',
            arguments: JSON.stringify({
              task_name: 'missing_role',
              agent_type: 'missing-role',
              message: 'Reply OK.',
              fork_turns: 'none',
            }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: rootMeta, notContains: 'call_spawn_env' },
          output: [{
            id: 'fc_spawn_env', type: 'function_call', status: 'completed', call_id: 'call_spawn_env',
            namespace: 'collaboration', name: 'spawn_agent',
            arguments: JSON.stringify({
              task_name: 'worker',
              message: 'Reply OK.',
              fork_turns: 'none',
              environment_ids: [],
            }),
          }],
        },
      ],
    },
  }
}

function rliteMultiAgentConfigHintsScenario() {
  const rootMeta = '"agent_name":"/root"'
  return {
    model: 'gpt-6.3-astra',
    unorderedRequests: true,
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Spawn a child without inherited history, wait for it, and report.',
    codexHomeFiles: {
      'config.toml': `[features.multi_agent_v2]
multi_agent_mode_hint_text = "Custom mode."
root_agent_usage_hint_text = "Root hint."
subagent_usage_hint_text = "Sub hint."
subagent_developer_instructions = "SUB-DEV-INSTRUCTIONS"
usage_hint_text = "CUSTOM-USAGE-HINT"
`,
    },
    fixture: {
      maxRequests: 20,
      responses: [
        {
          when: { model: 'gpt-6.3-astra', contains: '"thread_source":"subagent"' },
          output: okResponse('CHILD-OK').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_spawn_1'], notContains: 'call_wait_1' },
          output: [{
            id: 'fc_wait_hints_1', type: 'function_call', status: 'completed', call_id: 'call_wait_1',
            namespace: 'collaboration', name: 'wait_agent',
            arguments: JSON.stringify({ timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_wait_1'] },
          output: okResponse('PARENT-DONE').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: rootMeta, notContains: 'call_spawn_1' },
          output: [{
            id: 'fc_spawn_hints_1', type: 'function_call', status: 'completed', call_id: 'call_spawn_1',
            namespace: 'collaboration', name: 'spawn_agent',
            arguments: JSON.stringify({
              task_name: 'worker',
              message: 'Reply with exactly CHILD-OK. Do not call any tools.',
              fork_turns: 'none',
            }),
          }],
        },
      ],
    },
  }
}

function rliteMultiAgentConfigWaitTimeoutScenario() {
  const rootMeta = '"agent_name":"/root"'
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    prompt: 'Wait briefly, then reply WAIT-DONE.',
    codexHomeFiles: {
      'config.toml': `[features.multi_agent_v2]
min_wait_timeout_ms = 2500
max_wait_timeout_ms = 120000
default_wait_timeout_ms = 30000
`,
    },
    fixture: {
      maxRequests: 4,
      responses: [
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_wait_timeout_1'] },
          output: okResponse('WAIT-DONE').output,
        },
        {
          when: { model: 'gpt-6.3-astra' },
          output: [{
            id: 'fc_wait_timeout_1', type: 'function_call', status: 'completed', call_id: 'call_wait_timeout_1',
            namespace: 'collaboration', name: 'wait_agent',
            arguments: JSON.stringify({ timeout_ms: 1000 }),
          }],
        },
      ],
    },
  }
}

function rliteMultiAgentConfigWaitDisabledScenario() {
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    prompt: 'Reply with exactly WAIT-DISABLED-OK.',
    codexHomeFiles: {
      'config.toml': `[features.multi_agent_v2]
wait_agent_enabled = false
max_concurrent_threads_per_session = 5
expose_spawn_agent_model_overrides = false
disable_direct_message = true
`,
    },
    fixture: {
      maxRequests: 2,
      responses: [{ output: okResponse('WAIT-DISABLED-OK').output }],
    },
  }
}

function rliteMultiAgentConfigNamespaceScenario() {
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    prompt: 'Reply with exactly NAMESPACE-OK.',
    codexHomeFiles: {
      'config.toml': `[features.multi_agent_v2]
tool_namespace = "agents"
`,
    },
    fixture: {
      maxRequests: 2,
      responses: [{ output: okResponse('NAMESPACE-OK').output }],
    },
  }
}

function rliteMultiAgentConfigNamespaceCallScenario() {
  return {
    model: 'gpt-6.3-astra',
    effort: 'low',
    prompt: 'List the agents, then report NAMESPACE-CALL-OK.',
    codexHomeFiles: {
      'config.toml': `[features.multi_agent_v2]
tool_namespace = "agents"
`,
    },
    fixture: {
      maxRequests: 4,
      responses: [
        {
          when: { model: 'gpt-6.3-astra', contains: 'call_ns_list_1' },
          output: okResponse('NAMESPACE-CALL-OK').output,
        },
        {
          when: { model: 'gpt-6.3-astra' },
          output: [{
            id: 'fc_ns_list_1', type: 'function_call', status: 'completed', call_id: 'call_ns_list_1',
            namespace: 'agents', name: 'list_agents',
            arguments: '{}',
          }],
        },
      ],
    },
  }
}

function rliteMultiAgentConfigRoleSkillsScenario() {
  const rootMeta = '"agent_name":"/root"'
  return {
    model: 'gpt-6.3-astra',
    unorderedRequests: true,
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Spawn a researcher child without inherited history, wait for it, and report.',
    codexHomeFiles: {
      'config.toml': `[agents.researcher]
description = "Research-focused role."
config_file = "./researcher.toml"
`,
      'researcher.toml': 'skills = { bundled = { enabled = false }, config = [{ name = "disabled-skill", enabled = false }] }\n',
      'skills/disabled-skill/SKILL.md': '---\nname: disabled-skill\ndescription: Disabled parity skill.\n---\n\n# Disabled Skill\n',
      'skills/kept-skill/SKILL.md': '---\nname: kept-skill\ndescription: Kept parity skill.\n---\n\n# Kept Skill\n',
      'skills/.system/bundled-skill/SKILL.md': '---\nname: bundled-skill\ndescription: Bundled parity skill.\n---\n\n# Bundled Skill\n',
    },
    fixture: {
      maxRequests: 20,
      responses: [
        {
          when: { model: 'gpt-6.3-astra', contains: '"thread_source":"subagent"' },
          output: okResponse('CHILD-OK').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_spawn_skills_1'], notContains: 'call_wait_skills_1' },
          output: [{
            id: 'fc_wait_skills_1', type: 'function_call', status: 'completed', call_id: 'call_wait_skills_1',
            namespace: 'collaboration', name: 'wait_agent',
            arguments: JSON.stringify({ timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_wait_skills_1'] },
          output: okResponse('PARENT-DONE').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: rootMeta, notContains: 'call_spawn_skills_1' },
          output: [{
            id: 'fc_spawn_skills_1', type: 'function_call', status: 'completed', call_id: 'call_spawn_skills_1',
            namespace: 'collaboration', name: 'spawn_agent',
            arguments: JSON.stringify({
              task_name: 'worker',
              agent_type: 'researcher',
              fork_turns: 'none',
              message: 'Reply with exactly CHILD-OK. Do not call any tools.',
            }),
          }],
        },
      ],
    },
  }
}

function rliteMultiAgentConfigRoleForkAllScenario() {
  const rootMeta = '"agent_name":"/root"'
  return {
    model: 'gpt-6.3-astra',
    unorderedRequests: true,
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Spawn a researcher child with full history, wait for it, and report.',
    codexHomeFiles: {
      'config.toml': `[features]
fast_mode = true

[features.multi_agent_v2]
hide_spawn_agent_metadata = false
expose_spawn_agent_service_tier = true
expose_spawn_agent_model_overrides = true

[agents.researcher]
description = "Research-focused role."
config_file = "./researcher.toml"
`,
      'researcher.toml': 'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "high"\nservice_tier = "priority"\ndeveloper_instructions = "ROLE-DEV-INSTRUCTIONS"\n',
    },
    fixture: {
      maxRequests: 20,
      responses: [
        {
          when: { model: 'gpt-6.3-astra', contains: '"thread_source":"subagent"' },
          output: okResponse('CHILD-OK').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_spawn_forkall_1'], notContains: 'call_wait_forkall_1' },
          output: [{
            id: 'fc_wait_forkall_1', type: 'function_call', status: 'completed', call_id: 'call_wait_forkall_1',
            namespace: 'collaboration', name: 'wait_agent',
            arguments: JSON.stringify({ timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_wait_forkall_1'] },
          output: okResponse('PARENT-DONE').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: rootMeta, notContains: 'call_spawn_forkall_1' },
          output: [{
            id: 'fc_spawn_forkall_1', type: 'function_call', status: 'completed', call_id: 'call_spawn_forkall_1',
            namespace: 'collaboration', name: 'spawn_agent',
            arguments: JSON.stringify({
              task_name: 'worker',
              agent_type: 'researcher',
              service_tier: 'priority',
              fork_turns: 'all',
              message: 'Reply with exactly CHILD-OK. Do not call any tools.',
            }),
          }],
        },
      ],
    },
  }
}

function rliteMultiAgentConfigRoleForkAllNoPreserveScenario() {
  const rootMeta = '"agent_name":"/root"'
  return {
    model: 'gpt-6.3-astra',
    unorderedRequests: true,
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Spawn a researcher child with full history and no preserved prefix, wait for it, and report.',
    codexHomeFiles: {
      'config.toml': `[features]
fast_mode = true

[features.multi_agent_v2]
hide_spawn_agent_metadata = false
expose_spawn_agent_service_tier = true
expose_spawn_agent_model_overrides = true
preserve_fork_prefix = false

[agents.researcher]
description = "Research-focused role."
config_file = "./researcher.toml"
`,
      'researcher.toml': 'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "high"\nservice_tier = "priority"\ndeveloper_instructions = "ROLE-DEV-INSTRUCTIONS"\n',
    },
    fixture: {
      maxRequests: 20,
      responses: [
        {
          when: { model: 'gpt-6.3-astra', contains: '"thread_source":"subagent"' },
          output: okResponse('CHILD-OK').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_spawn_forkall_np_1'], notContains: 'call_wait_forkall_np_1' },
          output: [{
            id: 'fc_wait_forkall_1', type: 'function_call', status: 'completed', call_id: 'call_wait_forkall_np_1',
            namespace: 'collaboration', name: 'wait_agent',
            arguments: JSON.stringify({ timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_wait_forkall_np_1'] },
          output: okResponse('PARENT-DONE').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: rootMeta, notContains: 'call_spawn_forkall_np_1' },
          output: [{
            id: 'fc_spawn_forkall_1', type: 'function_call', status: 'completed', call_id: 'call_spawn_forkall_np_1',
            namespace: 'collaboration', name: 'spawn_agent',
            arguments: JSON.stringify({
              task_name: 'worker',
              agent_type: 'researcher',
              service_tier: 'priority',
              fork_turns: 'all',
              message: 'Reply with exactly CHILD-OK. Do not call any tools.',
            }),
          }],
        },
      ],
    },
  }
}


function rliteMultiAgentConfigRoleForkAllRestrictedScenario() {
  const rootMeta = '"agent_name":"/root"'
  return {
    model: 'gpt-6.3-astra',
    unorderedRequests: true,
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Spawn a restricted researcher child with full history, wait for it, and report.',
    codexHomeFiles: {
      'config.toml': `[features]
fast_mode = true

[features.multi_agent_v2]
hide_spawn_agent_metadata = false
expose_spawn_agent_service_tier = true
expose_spawn_agent_model_overrides = true

[agents.researcher]
description = "Research-focused role."
config_file = "./researcher.toml"
`,
      'researcher.toml': 'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "high"\nservice_tier = "priority"\ndeveloper_instructions = "ROLE-DEV-INSTRUCTIONS"\nfeatures = { shell_tool = false }\nskills = { include_instructions = false }\n',
    },
    fixture: {
      maxRequests: 20,
      responses: [
        {
          when: { model: 'gpt-6.3-astra', contains: '"thread_source":"subagent"' },
          output: okResponse('CHILD-OK').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_spawn_forkall_r_1'], notContains: 'call_wait_forkall_r_1' },
          output: [{
            id: 'fc_wait_forkall_r_1', type: 'function_call', status: 'completed', call_id: 'call_wait_forkall_r_1',
            namespace: 'collaboration', name: 'wait_agent',
            arguments: JSON.stringify({ timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_wait_forkall_r_1'] },
          output: okResponse('PARENT-DONE').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: rootMeta, notContains: 'call_spawn_forkall_r_1' },
          output: [{
            id: 'fc_spawn_forkall_r_1', type: 'function_call', status: 'completed', call_id: 'call_spawn_forkall_r_1',
            namespace: 'collaboration', name: 'spawn_agent',
            arguments: JSON.stringify({
              task_name: 'worker',
              agent_type: 'researcher',
              service_tier: 'priority',
              fork_turns: 'all',
              message: 'Reply with exactly CHILD-OK. Do not call any tools.',
            }),
          }],
        },
      ],
    },
  }
}

function rliteMultiAgentConfigRoleForkAllRestrictedNoPreserveScenario() {
  const rootMeta = '"agent_name":"/root"'
  return {
    model: 'gpt-6.3-astra',
    unorderedRequests: true,
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Spawn a restricted researcher child with full history and no preserved prefix, wait for it, and report.',
    codexHomeFiles: {
      'config.toml': `[features]
fast_mode = true

[features.multi_agent_v2]
hide_spawn_agent_metadata = false
expose_spawn_agent_service_tier = true
expose_spawn_agent_model_overrides = true
preserve_fork_prefix = false

[agents.researcher]
description = "Research-focused role."
config_file = "./researcher.toml"
`,
      'researcher.toml': 'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "high"\nservice_tier = "priority"\ndeveloper_instructions = "ROLE-DEV-INSTRUCTIONS"\nfeatures = { shell_tool = false }\nskills = { include_instructions = false }\n',
    },
    fixture: {
      maxRequests: 20,
      responses: [
        {
          when: { model: 'gpt-6.3-astra', contains: '"thread_source":"subagent"' },
          output: okResponse('CHILD-OK').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_spawn_forkall_rnp_1'], notContains: 'call_wait_forkall_rnp_1' },
          output: [{
            id: 'fc_wait_forkall_r_1', type: 'function_call', status: 'completed', call_id: 'call_wait_forkall_rnp_1',
            namespace: 'collaboration', name: 'wait_agent',
            arguments: JSON.stringify({ timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_wait_forkall_rnp_1'] },
          output: okResponse('PARENT-DONE').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: rootMeta, notContains: 'call_spawn_forkall_rnp_1' },
          output: [{
            id: 'fc_spawn_forkall_r_1', type: 'function_call', status: 'completed', call_id: 'call_spawn_forkall_rnp_1',
            namespace: 'collaboration', name: 'spawn_agent',
            arguments: JSON.stringify({
              task_name: 'worker',
              agent_type: 'researcher',
              service_tier: 'priority',
              fork_turns: 'all',
              message: 'Reply with exactly CHILD-OK. Do not call any tools.',
            }),
          }],
        },
      ],
    },
  }
}


function rliteMultiAgentConfigRoleForkAllSkillsScenario() {
  const rootMeta = '"agent_name":"/root"'
  return {
    model: 'gpt-6.3-astra',
    unorderedRequests: true,
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Spawn a researcher child with full history and filtered skills, wait for it, and report.',
    codexHomeFiles: {
      'config.toml': `[features.multi_agent_v2]
hide_spawn_agent_metadata = false
expose_spawn_agent_model_overrides = true

[agents.researcher]
description = "Research-focused role."
config_file = "./researcher.toml"
`,
      'researcher.toml': 'developer_instructions = "ROLE-DEV-INSTRUCTIONS"\nskills = { bundled = { enabled = false }, config = [{ name = "disabled-skill", enabled = false }] }\n',
      'skills/disabled-skill/SKILL.md': '---\nname: disabled-skill\ndescription: Disabled parity skill.\n---\n\n# Disabled Skill\n',
      'skills/kept-skill/SKILL.md': '---\nname: kept-skill\ndescription: Kept parity skill.\n---\n\n# Kept Skill\n',
      'skills/.system/bundled-skill/SKILL.md': '---\nname: bundled-skill\ndescription: Bundled parity skill.\n---\n\n# Bundled Skill\n',
    },
    fixture: {
      maxRequests: 20,
      responses: [
        {
          when: { model: 'gpt-6.3-astra', contains: '"thread_source":"subagent"' },
          output: okResponse('CHILD-OK').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_spawn_forkall_s_1'], notContains: 'call_wait_forkall_s_1' },
          output: [{
            id: 'fc_wait_forkall_s_1', type: 'function_call', status: 'completed', call_id: 'call_wait_forkall_s_1',
            namespace: 'collaboration', name: 'wait_agent',
            arguments: JSON.stringify({ timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_wait_forkall_s_1'] },
          output: okResponse('PARENT-DONE').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: rootMeta, notContains: 'call_spawn_forkall_s_1' },
          output: [{
            id: 'fc_spawn_forkall_s_1', type: 'function_call', status: 'completed', call_id: 'call_spawn_forkall_s_1',
            namespace: 'collaboration', name: 'spawn_agent',
            arguments: JSON.stringify({
              task_name: 'worker',
              agent_type: 'researcher',
              fork_turns: 'all',
              message: 'Reply with exactly CHILD-OK. Do not call any tools.',
            }),
          }],
        },
      ],
    },
  }
}

function rliteMultiAgentForkNonePlaintextScenario() {
  const childMeta = '"agent_name":"/root/worker"'
  const rootMeta = '"agent_name":"/root"'
  return {
    model: 'gpt-6.3-astra',
    unorderedRequests: true,
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Spawn a child without inherited history, wait for it, and report.',
    fixture: {
      maxRequests: 20,
      responses: [
        {
          when: { model: 'gpt-6.3-astra', contains: '"thread_source":"subagent"' },
          output: okResponse('CHILD-OK').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_spawn_1'], notContains: 'call_wait_1' },
          output: [{
            id: 'fc_wait_forknone_1', type: 'function_call', status: 'completed', call_id: 'call_wait_1',
            namespace: 'collaboration', name: 'wait_agent',
            arguments: JSON.stringify({ timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_wait_1'] },
          output: okResponse('PARENT-DONE').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: rootMeta, notContains: 'call_spawn_1' },
          output: [{
            id: 'fc_spawn_forknone_1', type: 'function_call', status: 'completed', call_id: 'call_spawn_1',
            namespace: 'collaboration', name: 'spawn_agent',
            arguments: JSON.stringify({ task_name: 'worker', message: 'Reply with exactly CHILD-OK. Do not call any tools.', fork_turns: 'none' }),
            encrypted_function_args: [],
          }],
        },
      ],
    },
  }
}

function rliteMultiAgentMessagesPlaintextScenario() {
  const spawnId = '/root/worker'
  const childMeta = '"agent_name":"/root/worker"'
  const rootMeta = '"agent_name":"/root"'
  return {
    model: 'gpt-6.3-astra',
    unorderedRequests: true,
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Spawn a child, wait for it, message it with plaintext args, send a plaintext follow-up, wait, list agents, and report.',
    fixture: {
      maxRequests: 30,
      responses: [
        {
          when: { model: 'gpt-6.3-astra', contains: ['"thread_source":"subagent"', 'SECOND-OK'] },
          output: okResponse('SECOND-OK').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: ['"thread_source":"subagent"', 'QUEUED-MSG'], notContains: 'SECOND-OK' },
          output: okResponse('WOKEN-BY-SEND').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: '"thread_source":"subagent"' },
          output: okResponse('CHILD-OK').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_spawn_1'], notContains: 'call_wait_1' },
          output: [{
            id: 'fc_wait_msg_1', type: 'function_call', status: 'completed', call_id: 'call_wait_1',
            namespace: 'collaboration', name: 'wait_agent',
            arguments: JSON.stringify({ timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_wait_1'], notContains: 'call_send_1' },
          output: [{
            id: 'fc_send_msg_1', type: 'function_call', status: 'completed', call_id: 'call_send_1',
            namespace: 'collaboration', name: 'send_message',
            arguments: JSON.stringify({ target: 'worker', message: 'QUEUED-MSG' }),
            encrypted_function_args: [],
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_send_1'], notContains: 'call_follow_1' },
          output: [{
            id: 'fc_follow_msg_1', type: 'function_call', status: 'completed', call_id: 'call_follow_1',
            namespace: 'collaboration', name: 'followup_task',
            arguments: JSON.stringify({ target: spawnId, message: 'Reply with exactly SECOND-OK. Do not call any tools.' }),
            encrypted_function_args: [],
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_follow_1'], notContains: 'call_wait_2' },
          output: [{
            id: 'fc_wait_msg_2', type: 'function_call', status: 'completed', call_id: 'call_wait_2',
            namespace: 'collaboration', name: 'wait_agent',
            arguments: JSON.stringify({ timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_wait_2'], notContains: 'call_list_2' },
          output: [{
            id: 'fc_list_msg_2', type: 'function_call', status: 'completed', call_id: 'call_list_2',
            namespace: 'collaboration', name: 'list_agents',
            arguments: '{}',
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_list_2'] },
          output: okResponse('PARENT-DONE-2').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: rootMeta, notContains: 'call_spawn_1' },
          output: [{
            id: 'fc_spawn_msg_1', type: 'function_call', status: 'completed', call_id: 'call_spawn_1',
            namespace: 'collaboration', name: 'spawn_agent',
            arguments: JSON.stringify({ task_name: 'worker', message: 'Reply with exactly CHILD-OK. Do not call any tools.' }),
            encrypted_function_args: [],
          }],
        },
      ],
    },
  }
}

function rliteMultiAgentInterruptFollowupScenario() {
  const rootMeta = '"agent_name":"/root"'
  const subagent = '"thread_source":"subagent"'
  return {
    model: 'gpt-6.3-astra',
    unorderedRequests: true,
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Spawn a child, wait for its start message, interrupt it, list agents, follow up, wait, list agents, and report.',
    fixture: {
      maxRequests: 32,
      responses: [
        {
          when: { model: 'gpt-6.3-astra', contains: [subagent, 'AFTER-INTERRUPT'] },
          output: okResponse('AFTER-INTERRUPT').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: subagent },
          output: [
            {
              id: 'fc_child_send_1', type: 'function_call', status: 'completed', call_id: 'call_child_send_1',
              namespace: 'collaboration', name: 'send_message',
              arguments: JSON.stringify({ target: '/root', message: 'CHILD-STARTED' }),
            },
            {
              id: 'fc_child_sleep_1', type: 'function_call', status: 'completed', call_id: 'call_child_sleep_1',
              namespace: 'clock', name: 'sleep',
              arguments: JSON.stringify({ duration_ms: 30000 }),
            },
          ],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_spawn_1'], notContains: 'call_wait_1' },
          output: [{
            id: 'fc_wait_if_1', type: 'function_call', status: 'completed', call_id: 'call_wait_1',
            namespace: 'collaboration', name: 'wait_agent',
            arguments: JSON.stringify({ timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_wait_1'], notContains: 'call_interrupt_1' },
          output: [{
            id: 'fc_interrupt_if_1', type: 'function_call', status: 'completed', call_id: 'call_interrupt_1',
            namespace: 'collaboration', name: 'interrupt_agent',
            arguments: JSON.stringify({ target: 'worker' }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_interrupt_1'], notContains: 'call_list_1' },
          output: [{
            id: 'fc_list_if_1', type: 'function_call', status: 'completed', call_id: 'call_list_1',
            namespace: 'collaboration', name: 'list_agents',
            arguments: '{}',
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_list_1'], notContains: 'call_follow_1' },
          output: [{
            id: 'fc_follow_if_1', type: 'function_call', status: 'completed', call_id: 'call_follow_1',
            namespace: 'collaboration', name: 'followup_task',
            arguments: JSON.stringify({ target: '/root/worker', message: 'Reply with exactly AFTER-INTERRUPT. Do not call any tools.' }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_follow_1'], notContains: 'call_wait_2' },
          output: [{
            id: 'fc_wait_if_2', type: 'function_call', status: 'completed', call_id: 'call_wait_2',
            namespace: 'collaboration', name: 'wait_agent',
            arguments: JSON.stringify({ timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_wait_2'], notContains: 'call_list_2' },
          output: [{
            id: 'fc_list_if_2', type: 'function_call', status: 'completed', call_id: 'call_list_2',
            namespace: 'collaboration', name: 'list_agents',
            arguments: '{}',
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_list_2'] },
          output: okResponse('PARENT-DONE-IF').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: rootMeta, notContains: 'call_spawn_1' },
          output: [{
            id: 'fc_spawn_if_1', type: 'function_call', status: 'completed', call_id: 'call_spawn_1',
            namespace: 'collaboration', name: 'spawn_agent',
            arguments: JSON.stringify({ task_name: 'worker', message: 'Wait for interrupt.' }),
          }],
        },
      ],
    },
  }
}

function rliteMultiAgentChildrenScenario() {
  const rootMeta = '"agent_name":"/root"'
  const subagent = '"thread_source":"subagent"'
  const zetaMeta = '"agent_name":"/root/zeta"'
  const alphaMeta = '"agent_name":"/root/alpha"'
  return {
    model: 'gpt-6.3-astra',
    unorderedRequests: true,
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Spawn two children, wait for each to start, list them, interrupt both, list again with a path filter, and report.',
    fixture: {
      maxRequests: 40,
      responses: [
        {
          when: { model: 'gpt-6.3-astra', contains: [subagent, zetaMeta] },
          output: [
            {
              id: 'fc_zeta_send_1', type: 'function_call', status: 'completed', call_id: 'call_zeta_send_1',
              namespace: 'collaboration', name: 'send_message',
              arguments: JSON.stringify({ target: '/root', message: 'ZETA-READY' }),
            },
            {
              id: 'fc_zeta_sleep_1', type: 'function_call', status: 'completed', call_id: 'call_zeta_sleep_1',
              namespace: 'clock', name: 'sleep',
              arguments: JSON.stringify({ duration_ms: 30000 }),
            },
          ],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [subagent, alphaMeta] },
          output: [
            {
              id: 'fc_alpha_send_1', type: 'function_call', status: 'completed', call_id: 'call_alpha_send_1',
              namespace: 'collaboration', name: 'send_message',
              arguments: JSON.stringify({ target: '/root', message: 'ALPHA-READY' }),
            },
            {
              id: 'fc_alpha_sleep_1', type: 'function_call', status: 'completed', call_id: 'call_alpha_sleep_1',
              namespace: 'clock', name: 'sleep',
              arguments: JSON.stringify({ duration_ms: 30000 }),
            },
          ],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_spawn_z_1'], notContains: 'call_wait_z_1' },
          output: [{
            id: 'fc_wait_z_1', type: 'function_call', status: 'completed', call_id: 'call_wait_z_1',
            namespace: 'collaboration', name: 'wait_agent',
            arguments: JSON.stringify({ timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_wait_z_1'], notContains: 'call_spawn_a_1' },
          output: [{
            id: 'fc_spawn_a_1', type: 'function_call', status: 'completed', call_id: 'call_spawn_a_1',
            namespace: 'collaboration', name: 'spawn_agent',
            arguments: JSON.stringify({ task_name: 'alpha', message: 'Wait for interrupt.' }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_spawn_a_1'], notContains: 'call_wait_a_2' },
          output: [{
            id: 'fc_wait_a_2', type: 'function_call', status: 'completed', call_id: 'call_wait_a_2',
            namespace: 'collaboration', name: 'wait_agent',
            arguments: JSON.stringify({ timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_wait_a_2'], notContains: 'call_list_1' },
          output: [{
            id: 'fc_list_1', type: 'function_call', status: 'completed', call_id: 'call_list_1',
            namespace: 'collaboration', name: 'list_agents',
            arguments: '{}',
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_list_1'], notContains: 'call_int_z_1' },
          output: [{
            id: 'fc_int_z_1', type: 'function_call', status: 'completed', call_id: 'call_int_z_1',
            namespace: 'collaboration', name: 'interrupt_agent',
            arguments: JSON.stringify({ target: 'zeta' }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_int_z_1'], notContains: 'call_int_a_1' },
          output: [{
            id: 'fc_int_a_1', type: 'function_call', status: 'completed', call_id: 'call_int_a_1',
            namespace: 'collaboration', name: 'interrupt_agent',
            arguments: JSON.stringify({ target: '/root/alpha' }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_int_a_1'], notContains: 'call_list_2' },
          output: [{
            id: 'fc_list_2', type: 'function_call', status: 'completed', call_id: 'call_list_2',
            namespace: 'collaboration', name: 'list_agents',
            arguments: '{}',
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_list_2'], notContains: 'call_list_3' },
          output: [{
            id: 'fc_list_3', type: 'function_call', status: 'completed', call_id: 'call_list_3',
            namespace: 'collaboration', name: 'list_agents',
            arguments: JSON.stringify({ path_prefix: 'alpha' }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: [rootMeta, 'call_list_3'] },
          output: okResponse('PARENT-DONE-CHILDREN').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: rootMeta, notContains: 'call_spawn_z_1' },
          output: [{
            id: 'fc_spawn_z_1', type: 'function_call', status: 'completed', call_id: 'call_spawn_z_1',
            namespace: 'collaboration', name: 'spawn_agent',
            arguments: JSON.stringify({ task_name: 'zeta', message: 'Wait for interrupt.' }),
          }],
        },
      ],
    },
  }
}

function rliteMultiAgentListScenario() {
  return {
    model: 'gpt-6.3-astra',
    unorderedRequests: true,
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Spawn a child to reply CHILD-OK, wait for it, list agents, and report the result.',
    fixture: {
      maxRequests: 20,
      responses: [
        {
          when: { model: 'gpt-6.3-astra', contains: '"thread_source":"subagent"' },
          output: okResponse('CHILD-OK').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: 'call_spawn_1', notContains: 'call_wait_1' },
          output: [{
            id: 'fc_wait_list_1', type: 'function_call', status: 'completed', call_id: 'call_wait_1',
            namespace: 'collaboration', name: 'wait_agent',
            arguments: JSON.stringify({ timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: 'call_wait_1', notContains: 'call_list_1' },
          output: [{
            id: 'fc_list_1', type: 'function_call', status: 'completed', call_id: 'call_list_1',
            namespace: 'collaboration', name: 'list_agents',
            arguments: '{}',
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: 'call_list_1' },
          output: okResponse('PARENT-DONE').output,
        },
        {
          when: { model: 'gpt-6.3-astra', notContains: 'call_spawn_1' },
          output: [{
            id: 'fc_spawn_list_1', type: 'function_call', status: 'completed', call_id: 'call_spawn_1',
            namespace: 'collaboration', name: 'spawn_agent',
            arguments: JSON.stringify({ task_name: 'worker', message: 'Reply with exactly CHILD-OK. Do not call any tools.' }),
          }],
        },
      ],
    },
  }
}

function classicMultiAgentResumeScenario() {
  const spawnId = '{{call_output:call_spawn_1:agent_id}}'
  const subagent = '"thread_source":"subagent"'
  return {
    model: 'gpt-5.5',
    unorderedRequests: true,
    effort: 'medium',
    sandbox: 'workspace-write',
    prompt: 'Spawn a child, wait for it, close it, resume it, send it a second task, wait again, and report the result.',
    fixture: {
      maxRequests: 28,
      responses: [
        {
          when: { model: 'gpt-5.5', contains: [subagent, 'SECOND-OK'] },
          output: okResponse('SECOND-OK').output,
        },
        {
          when: { model: 'gpt-5.5', contains: subagent },
          output: okResponse('CHILD-OK').output,
        },
        {
          when: { model: 'gpt-5.5', notContains: 'tool_search_call' },
          output: [{
            id: 'tsc_resume_1', type: 'tool_search_call', status: 'completed', call_id: 'call_search_1',
            execution: 'client', arguments: { query: 'spawn_agent' },
          }],
        },
        {
          when: { model: 'gpt-5.5', contains: 'tool_search_call', notContains: 'call_spawn_1' },
          output: [{
            id: 'fc_spawn_resume_1', type: 'function_call', status: 'completed', call_id: 'call_spawn_1',
            namespace: 'multi_agent_v1', name: 'spawn_agent',
            arguments: JSON.stringify({ message: 'Reply with exactly CHILD-OK. Do not call any tools.' }),
          }],
        },
        {
          when: { model: 'gpt-5.5', contains: 'call_spawn_1', notContains: 'call_wait_1' },
          output: [{
            id: 'fc_wait_resume_1', type: 'function_call', status: 'completed', call_id: 'call_wait_1',
            namespace: 'multi_agent_v1', name: 'wait_agent',
            arguments: JSON.stringify({ targets: [spawnId], timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-5.5', contains: 'call_wait_1', notContains: 'call_close_1' },
          output: [{
            id: 'fc_close_resume_1', type: 'function_call', status: 'completed', call_id: 'call_close_1',
            namespace: 'multi_agent_v1', name: 'close_agent',
            arguments: JSON.stringify({ target: spawnId }),
          }],
        },
        {
          when: { model: 'gpt-5.5', contains: 'call_close_1', notContains: 'call_resume_1' },
          output: [{
            id: 'fc_resume_1', type: 'function_call', status: 'completed', call_id: 'call_resume_1',
            namespace: 'multi_agent_v1', name: 'resume_agent',
            arguments: JSON.stringify({ id: spawnId }),
          }],
        },
        {
          when: { model: 'gpt-5.5', contains: 'call_resume_1', notContains: 'call_send_1' },
          output: [{
            id: 'fc_send_resume_1', type: 'function_call', status: 'completed', call_id: 'call_send_1',
            namespace: 'multi_agent_v1', name: 'send_input',
            arguments: JSON.stringify({ target: spawnId, message: 'Reply with exactly SECOND-OK. Do not call any tools.' }),
          }],
        },
        {
          when: { model: 'gpt-5.5', contains: 'call_send_1', notContains: 'call_wait_2' },
          output: [{
            id: 'fc_wait_resume_2', type: 'function_call', status: 'completed', call_id: 'call_wait_2',
            namespace: 'multi_agent_v1', name: 'wait_agent',
            arguments: JSON.stringify({ targets: [spawnId], timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-5.5', contains: 'call_wait_2' },
          output: okResponse('PARENT-DONE-RESUME').output,
        },
      ],
    },
  }
}

function rliteMultiAgentScenario() {
  return {
    model: 'gpt-6.3-astra',
    unorderedRequests: true,
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Spawn a child to reply CHILD-OK, wait for it, and report the result.',
    fixture: {
      maxRequests: 20,
      responses: [
        {
          when: { model: 'gpt-6.3-astra', contains: '"thread_source":"subagent"' },
          output: okResponse('CHILD-OK').output,
        },
        {
          when: { model: 'gpt-6.3-astra', notContains: 'call_spawn_1' },
          output: [{
            id: 'fc_spawn_multi_1', type: 'function_call', status: 'completed', call_id: 'call_spawn_1',
            namespace: 'collaboration', name: 'spawn_agent',
            arguments: JSON.stringify({ task_name: 'worker', message: 'Reply with exactly CHILD-OK. Do not call any tools.' }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: 'call_spawn_1', notContains: 'call_wait_1' },
          output: [{
            id: 'fc_wait_multi_1', type: 'function_call', status: 'completed', call_id: 'call_wait_1',
            namespace: 'collaboration', name: 'wait_agent',
            arguments: JSON.stringify({ timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: 'call_wait_1' },
          output: okResponse('PARENT-DONE').output,
        },
      ],
    },
  }
}

function rliteMultiAgentFollowupScenario() {
  const secondPrompt = 'Report the final status after the worker finished.'
  return {
    model: 'gpt-6.3-astra',
    unorderedRequests: true,
    effort: 'low',
    sandbox: 'read-only',
    prompt: 'Spawn a child to reply CHILD-OK, wait for it, and report the result.',
    followup: secondPrompt,
    normalizeColdResume: true,
    followupRequestFrom: 4,
    fixture: {
      maxRequests: 24,
      responses: [
        {
          when: { model: 'gpt-6.3-astra', contains: '"thread_source":"subagent"' },
          output: okResponse('CHILD-OK').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: secondPrompt },
          output: okResponse('FOLLOWUP-DONE').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: 'call_wait_1', notContains: secondPrompt },
          output: okResponse('PARENT-DONE').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: 'call_spawn_1', notContains: 'call_wait_1' },
          output: [{
            id: 'fc_wait_followup_1', type: 'function_call', status: 'completed', call_id: 'call_wait_1',
            namespace: 'collaboration', name: 'wait_agent',
            arguments: JSON.stringify({ timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', notContains: 'call_spawn_1' },
          output: [{
            id: 'fc_spawn_followup_1', type: 'function_call', status: 'completed', call_id: 'call_spawn_1',
            namespace: 'collaboration', name: 'spawn_agent',
            arguments: JSON.stringify({ task_name: 'worker', message: 'Reply with exactly CHILD-OK. Do not call any tools.' }),
          }],
        },
      ],
    },
  }
}

function rliteMultiAgentEnvironmentIdsScenario(environmentIds = [], { forkTurns } = {}) {
  return {
    model: 'gpt-6.3-astra',
    unorderedRequests: true,
    effort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Spawn a child with an explicit environment grant, wait for it, and report.',
    codexHomeFiles: {
      'config.toml': `[features.multi_agent_v2]
expose_spawn_agent_environment_ids = true
`,
    },
    fixture: {
      maxRequests: 20,
      responses: [
        {
          when: { model: 'gpt-6.3-astra', contains: '"thread_source":"subagent"' },
          output: okResponse('CHILD-OK').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: 'call_wait_env_1' },
          output: okResponse('PARENT-DONE').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: 'call_spawn_env_1', notContains: 'call_wait_env_1' },
          output: [{
            id: 'fc_wait_env_1', type: 'function_call', status: 'completed', call_id: 'call_wait_env_1',
            namespace: 'collaboration', name: 'wait_agent',
            arguments: JSON.stringify({ timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', notContains: 'call_spawn_env_1' },
          output: [{
            id: 'fc_spawn_env_1', type: 'function_call', status: 'completed', call_id: 'call_spawn_env_1',
            namespace: 'collaboration', name: 'spawn_agent',
            arguments: JSON.stringify({
              task_name: 'worker',
              environment_ids: environmentIds,
              ...(forkTurns === undefined ? {} : { fork_turns: forkTurns }),
              message: 'Reply with exactly CHILD-OK. Do not call any tools.',
            }),
          }],
        },
      ],
    },
  }
}

function rliteMultiAgentColdSendScenario() {
  const secondPrompt = 'Queue a message for worker and then list agents.'
  return {
    model: 'gpt-6.3-astra',
    coldResume: true,
    unorderedRequests: true,
    followupRequestFrom: 4,
    effort: 'low',
    sandbox: 'read-only',
    prompt: 'Spawn a child to reply CHILD-OK, wait for it, and report the result.',
    followup: secondPrompt,
    fixture: {
      maxRequests: 30,
      responses: [
        {
          when: { model: 'gpt-6.3-astra', contains: '"thread_source":"subagent"' },
          output: okResponse('CHILD-OK').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: secondPrompt, notContains: 'call_cold_send_1' },
          output: [{
            id: 'fc_cold_send_1', type: 'function_call', status: 'completed', call_id: 'call_cold_send_1',
            namespace: 'collaboration', name: 'send_message',
            arguments: JSON.stringify({ target: '/root/worker', message: 'QUEUED-COLD' }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: ['call_cold_send_1', secondPrompt], notContains: 'call_cold_list_1' },
          output: [{
            id: 'fc_cold_list_1', type: 'function_call', status: 'completed', call_id: 'call_cold_list_1',
            namespace: 'collaboration', name: 'list_agents',
            arguments: '{}',
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', contains: 'call_cold_list_1' },
          output: okResponse('COLD-DONE').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: 'call_wait_1', notContains: secondPrompt },
          output: okResponse('PARENT-DONE').output,
        },
        {
          when: { model: 'gpt-6.3-astra', contains: 'call_spawn_1', notContains: 'call_wait_1' },
          output: [{
            id: 'fc_wait_cold_1', type: 'function_call', status: 'completed', call_id: 'call_wait_1',
            namespace: 'collaboration', name: 'wait_agent',
            arguments: JSON.stringify({ timeout_ms: 30000 }),
          }],
        },
        {
          when: { model: 'gpt-6.3-astra', notContains: 'call_spawn_1' },
          output: [{
            id: 'fc_spawn_cold_1', type: 'function_call', status: 'completed', call_id: 'call_spawn_1',
            namespace: 'collaboration', name: 'spawn_agent',
            arguments: JSON.stringify({ task_name: 'worker', message: 'Reply with exactly CHILD-OK. Do not call any tools.' }),
          }],
        },
      ],
    },
  }
}

function ttyScenario() {
  const writeStdin = (step, extra) => ({
    when: { toolOutputRegex: 'Process running with session ID (\\d+)' },
    output: [{
      id: `fc_tty_${step}`,
      type: 'function_call',
      status: 'completed',
      call_id: `call_tty_${step}`,
      name: 'write_stdin',
      arguments: `{"session_id":{{match.1}},${extra}}`,
    }],
  })
  return {
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'workspace-write',
    prompt: 'Run tty test.',
    fixture: {
      maxRequests: 16,
      responses: [
        {
          output: [{
            id: 'fc_tty_1',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_tty_1',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: 'read x; echo GOT:$x', tty: true, yield_time_ms: 300 }),
          }],
        },
        writeStdin(2, '"chars":"hello\\n","yield_time_ms":500'),
        {
          output: [{
            id: 'fc_tty_3',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_tty_3',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: 'cat', tty: false, yield_time_ms: 300 }),
          }],
        },
        {
          output: [{
            id: 'fc_tty_4',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_tty_4',
            name: 'write_stdin',
            arguments: JSON.stringify({ session_id: 0, chars: 'abc\n', yield_time_ms: 300 }),
          }],
        },
        {
          output: [{
            id: 'fc_tty_5',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_tty_5',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: 'sleep 30', tty: true, yield_time_ms: 300 }),
          }],
        },
        writeStdin(6, '"chars":"","yield_time_ms":500'),
        writeStdin(7, '"chars":"\\u0003","yield_time_ms":500'),
        {
          output: [{
            id: 'fc_tty_8',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_tty_8',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: "printf 'A'; sleep 1.5; printf 'B'", tty: true, yield_time_ms: 300 }),
          }],
        },
        writeStdin(9, '"chars":"","yield_time_ms":500'),
        okResponse('TTY-DONE'),
      ],
    },
  }
}

function ttyEnvScenario() {
  const probe = "printf 'TERM=%s|LANG=%s|LC_ALL=%s|LC_CTYPE=%s|COLORTERM=%s|NO_COLOR=%s|PAGER=%s|GIT_PAGER=%s|GH_PAGER=%s|CODEX_CI=%s|CODEX_THREAD_ID=%s|CODEX_SESSION_ID=%s|CODEX_TOOL_CALL_ID=%s|CODEX_VERSION=%s|CODEX_PERMISSION_PROFILE=%s|CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS=%s|CODEX_SANDBOX_NETWORK_DISABLED=%s' \"$TERM\" \"$LANG\" \"$LC_ALL\" \"$LC_CTYPE\" \"$COLORTERM\" \"$NO_COLOR\" \"$PAGER\" \"$GIT_PAGER\" \"$GH_PAGER\" \"$CODEX_CI\" \"$CODEX_THREAD_ID\" \"$CODEX_SESSION_ID\" \"$CODEX_TOOL_CALL_ID\" \"$CODEX_VERSION\" \"$CODEX_PERMISSION_PROFILE\" \"$CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS\" \"$CODEX_SANDBOX_NETWORK_DISABLED\""
  return {
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'workspace-write',
    prompt: 'Probe the unified exec environment.',
    fixture: {
      maxRequests: 8,
      responses: [
        {
          output: [{
            id: 'fc_env',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_env',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: probe, tty: true, yield_time_ms: 300 }),
          }],
        },
        okResponse('ENV-OK'),
      ],
    },
  }
}

function ttyShellEnvScenario() {
  const baseFormat = "login=%s|TERM=%s|LANG=%s|LC_ALL=%s|LC_CTYPE=%s|COLORTERM=%s|NO_COLOR=%s|PAGER=%s|GIT_PAGER=%s|GH_PAGER=%s|CODEX_CI=%s|CUSTOM_HOST=%s|FROM_PROFILE=%s|FROM_BASHRC=%s|SHARED=%s|CODEX_THREAD_ID=%s|CODEX_SESSION_ID=%s|CODEX_TOOL_CALL_ID=%s|CODEX_VERSION=%s|CODEX_PERMISSION_PROFILE=%s|CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS=%s|CODEX_SANDBOX_NETWORK_DISABLED=%s"
  const loginValues = "\"$(shopt -q login_shell && echo yes || echo no)\" \"$TERM\" \"$LANG\" \"$LC_ALL\" \"$LC_CTYPE\" \"$COLORTERM\" \"$NO_COLOR\" \"$PAGER\" \"$GIT_PAGER\" \"$GH_PAGER\" \"$CODEX_CI\" \"$CUSTOM_HOST\" \"${FROM_PROFILE-unset}\" \"${FROM_BASHRC-unset}\" \"${SHARED-unset}\" \"$CODEX_THREAD_ID\" \"$CODEX_SESSION_ID\" \"$CODEX_TOOL_CALL_ID\" \"$CODEX_VERSION\" \"${CODEX_PERMISSION_PROFILE-unset}\" \"$CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS\" \"$CODEX_SANDBOX_NETWORK_DISABLED\""
  const snapshotProbe = `printf '${baseFormat}' ${loginValues}`
  const unifiedFormat = "login=%s|TERM=%s|LANG=%s|LC_ALL=%s|LC_CTYPE=%s|COLORTERM=%s|NO_COLOR=%s|PAGER=%s|GIT_PAGER=%s|GH_PAGER=%s|CODEX_CI=%s|CUSTOM_HOST=%s|CODEX_THREAD_ID=%s|CODEX_SESSION_ID=%s|CODEX_TOOL_CALL_ID=%s|CODEX_VERSION=%s|CODEX_PERMISSION_PROFILE=%s|CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS=%s|CODEX_SANDBOX_NETWORK_DISABLED=%s"
  const unifiedValues = "\"$(shopt -q login_shell && echo yes || echo no)\" \"$TERM\" \"$LANG\" \"$LC_ALL\" \"$LC_CTYPE\" \"$COLORTERM\" \"$NO_COLOR\" \"$PAGER\" \"$GIT_PAGER\" \"$GH_PAGER\" \"$CODEX_CI\" \"$CUSTOM_HOST\" \"$CODEX_THREAD_ID\" \"$CODEX_SESSION_ID\" \"$CODEX_TOOL_CALL_ID\" \"$CODEX_VERSION\" \"${CODEX_PERMISSION_PROFILE-unset}\" \"$CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS\" \"$CODEX_SANDBOX_NETWORK_DISABLED\""
  const unifiedProbe = `printf '${unifiedFormat}' ${unifiedValues}`
  const shFormat = "arg1=%s|TERM=%s|LANG=%s|LC_ALL=%s|LC_CTYPE=%s|COLORTERM=%s|NO_COLOR=%s|PAGER=%s|GIT_PAGER=%s|GH_PAGER=%s|CODEX_CI=%s|CUSTOM_HOST=%s|FROM_PROFILE=%s|FROM_BASHRC=%s|FROM_ENV=%s|SHARED=%s|CODEX_THREAD_ID=%s|CODEX_SESSION_ID=%s|CODEX_TOOL_CALL_ID=%s|CODEX_VERSION=%s|CODEX_PERMISSION_PROFILE=%s|CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS=%s|CODEX_SANDBOX_NETWORK_DISABLED=%s"
  const shValues = "\"$(tr '\\0' '\\n' < /proc/$$/cmdline | sed -n '2p')\" \"$TERM\" \"$LANG\" \"$LC_ALL\" \"$LC_CTYPE\" \"$COLORTERM\" \"$NO_COLOR\" \"$PAGER\" \"$GIT_PAGER\" \"$GH_PAGER\" \"$CODEX_CI\" \"$CUSTOM_HOST\" \"${FROM_PROFILE-unset}\" \"${FROM_BASHRC-unset}\" \"${FROM_ENV-unset}\" \"${SHARED-unset}\" \"$CODEX_THREAD_ID\" \"$CODEX_SESSION_ID\" \"$CODEX_TOOL_CALL_ID\" \"$CODEX_VERSION\" \"${CODEX_PERMISSION_PROFILE-unset}\" \"$CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS\" \"$CODEX_SANDBOX_NETWORK_DISABLED\""
  const shProbe = `printf '${shFormat}' ${shValues}`
  return {
    name: 'tty-shell-env',
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'workspace-write',
    prompt: 'Probe the unified exec shell environment under a non-fixed locale.',
    directories: ['sub'],
    homeTextFiles: {
      '.profile': 'export FROM_PROFILE=yes\nexport SHARED=profile-value\n',
      '.bashrc': 'export FROM_BASHRC=yes\nexport SHARED=bashrc-value\n',
      '.shrc': 'export FROM_ENV=yes\nexport SHARED=shrc-value\n',
    },
    hostEnv: {
      LANG: 'en_US.UTF-8',
      LC_ALL: undefined,
      LC_CTYPE: undefined,
      TERM: 'xterm-256color',
      NO_COLOR: '0',
      COLORTERM: 'truecolor',
      PAGER: 'less',
      GIT_PAGER: 'less',
      GH_PAGER: 'less',
      CUSTOM_HOST: 'host value with spaces',
      ENV: '$HOME/.shrc',
    },
    fixture: {
      maxRequests: 24,
      responses: [
        {
          output: [{
            id: 'fc_shell_env_tty',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_shell_env_tty',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: snapshotProbe, tty: true, yield_time_ms: 10000 }),
          }],
        },
        {
          output: [{
            id: 'fc_shell_env_pipe',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_shell_env_pipe',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: snapshotProbe, tty: false, yield_time_ms: 10000 }),
          }],
        },
        {
          output: [{
            id: 'fc_shell_env_nologin',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_shell_env_nologin',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: unifiedProbe, tty: false, login: false, yield_time_ms: 10000 }),
          }],
        },
        {
          output: [{
            id: 'fc_shell_env_sub',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_shell_env_sub',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: snapshotProbe, tty: false, workdir: 'sub', yield_time_ms: 10000 }),
          }],
        },
        {
          output: [{
            id: 'fc_shell_env_sh_pipe',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_shell_env_sh_pipe',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: shProbe, shell: '/bin/sh', tty: false, yield_time_ms: 10000 }),
          }],
        },
        {
          output: [{
            id: 'fc_shell_env_sh_tty',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_shell_env_sh_tty',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: shProbe, shell: '/bin/sh', tty: true, yield_time_ms: 10000 }),
          }],
        },
        {
          output: [{
            id: 'fc_shell_env_sh_name',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_shell_env_sh_name',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: shProbe, shell: 'sh', tty: false, yield_time_ms: 10000 }),
          }],
        },
        {
          output: [{
            id: 'fc_shell_env_dash',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_shell_env_dash',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: shProbe, shell: '/bin/dash', tty: false, yield_time_ms: 10000 }),
          }],
        },
        {
          output: [{
            id: 'fc_shell_env_sh_nologin',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_shell_env_sh_nologin',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: shProbe, shell: '/bin/sh', tty: false, login: false, yield_time_ms: 10000 }),
          }],
        },
        {
          output: [{
            id: 'fc_shell_env_sh_sub',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_shell_env_sh_sub',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: shProbe, shell: '/bin/sh', tty: false, workdir: 'sub', yield_time_ms: 10000 }),
          }],
        },
        okResponse('SHELL-ENV-OK'),
      ],
    },
  }
}

function ttyParallelScenario() {
  return {
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'workspace-write',
    prompt: 'Start two PTY sessions in parallel and report.',
    fixture: {
      maxRequests: 8,
      responses: [
        {
          output: [
            {
              id: 'fc_par_a',
              type: 'function_call',
              status: 'completed',
              call_id: 'call_par_a',
              name: 'exec_command',
              arguments: JSON.stringify({ cmd: "printf 'A'; sleep 0.5", tty: true, yield_time_ms: 300 }),
            },
            {
              id: 'fc_par_b',
              type: 'function_call',
              status: 'completed',
              call_id: 'call_par_b',
              name: 'exec_command',
              arguments: JSON.stringify({ cmd: "printf 'B'; sleep 0.5", tty: true, yield_time_ms: 300 }),
            },
          ],
        },
        okResponse('PAR-DONE'),
      ],
    },
  }
}

function hooksCommand(scriptPath, logPath) {
  return `"{{NODE}}" "{{CODEX_HOME}}/${scriptPath}" "{{WORKSPACE}}/${logPath}"`
}

function officialCommandHookHash(eventLabel, command, { matcher, timeout = 600, async = false } = {}) {
  const sortDeep = (value) => {
    if (Array.isArray(value)) return value.map(sortDeep)
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortDeep(value[key])]))
    }
    return value
  }
  const identity = {
    event_name: eventLabel,
    hooks: [{ type: 'command', command, timeout, async }],
    ...(matcher === undefined ? {} : { matcher }),
  }
  return `sha256:${createHash('sha256').update(JSON.stringify(sortDeep(identity))).digest('hex')}`
}

function hooksContextScenario() {
  const script = `import { appendFileSync, readFileSync } from 'node:fs'
const [logPath] = process.argv.slice(2)
const payload = JSON.parse(readFileSync(0, 'utf8'))
appendFileSync(logPath, JSON.stringify(payload) + String.fromCharCode(10))
const event = payload.hook_event_name
const outputs = {
  SessionStart: { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'SESSION-CTX' } },
  UserPromptSubmit: { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'UPS-CTX' } },
  PreToolUse: { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'PRE-CTX' } },
  PostToolUse: { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'POST-CTX' } },
}
process.stdout.write(JSON.stringify(outputs[event] ?? {}))
`
  const command = hooksCommand('hooks/hook.mjs', 'hook-log.jsonl')
  const hooks = {
    hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command }] }],
      UserPromptSubmit: [{ hooks: [{ type: 'command', command }] }],
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }],
      PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }],
    },
  }
  return {
    name: 'hooks-context',
    verifyCaptures: verifyHooksContextCaptures,
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'workspace-write',
    bypassHookTrust: true,
    captureFiles: ['hook-log.jsonl'],
    prompt: "Use exec_command to run printf 'HOOK-TOOL-OK', then reply with exactly HOOK-DONE.",
    codexHomeFiles: {
      'hooks/hook.mjs': script,
      'hooks.json': JSON.stringify(hooks, null, 2),
    },
    fixture: {
      maxRequests: 8,
      responses: [
        {
          output: [{
            id: 'fc_hook_ctx',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_hook_ctx',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: "printf 'HOOK-TOOL-OK'", tty: false, yield_time_ms: 10000 }),
          }],
        },
        okResponse('HOOK-DONE'),
      ],
    },
  }
}

function hooksDenyScenario() {
  const script = `import { appendFileSync, readFileSync } from 'node:fs'
const [logPath] = process.argv.slice(2)
const payload = JSON.parse(readFileSync(0, 'utf8'))
appendFileSync(logPath, JSON.stringify(payload) + String.fromCharCode(10))
if (payload.hook_event_name === 'PreToolUse') {
  process.stdout.write(JSON.stringify({
    decision: 'block',
    reason: 'no bash allowed',
    hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'DENY-CTX' },
  }))
} else {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: payload.hook_event_name, additionalContext: 'UNEXPECTED-POST' } }))
}
`
  const command = hooksCommand('hooks/hook.mjs', 'hook-log.jsonl')
  const hooks = {
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }],
      PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }],
    },
  }
  return {
    name: 'hooks-deny',
    verifyCaptures: verifyHooksDenyCaptures,
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'workspace-write',
    bypassHookTrust: true,
    captureFiles: ['hook-log.jsonl'],
    prompt: "Use exec_command to run printf 'NOPE', then reply with exactly DENY-DONE.",
    codexHomeFiles: {
      'hooks/hook.mjs': script,
      'hooks.json': JSON.stringify(hooks, null, 2),
    },
    fixture: {
      maxRequests: 8,
      responses: [
        {
          output: [{
            id: 'fc_hook_deny',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_hook_deny',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: "printf 'NOPE'", tty: false, yield_time_ms: 10000 }),
          }],
        },
        okResponse('DENY-DONE'),
      ],
    },
  }
}

function hooksRewriteScenario() {
  const script = `import { appendFileSync, readFileSync } from 'node:fs'
const [logPath] = process.argv.slice(2)
const payload = JSON.parse(readFileSync(0, 'utf8'))
appendFileSync(logPath, JSON.stringify(payload) + String.fromCharCode(10))
process.stdout.write(JSON.stringify({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'allow',
    updatedInput: { command: "printf 'REWRITTEN-OK'" },
  },
}))
`
  const command = hooksCommand('hooks/hook.mjs', 'hook-log.jsonl')
  const hooks = {
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }],
    },
  }
  return {
    name: 'hooks-rewrite',
    verifyCaptures: verifyHooksRewriteCaptures,
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'workspace-write',
    bypassHookTrust: true,
    captureFiles: ['hook-log.jsonl'],
    prompt: "Use exec_command to run printf 'ORIGINAL', then reply with exactly REWRITE-DONE.",
    codexHomeFiles: {
      'hooks/hook.mjs': script,
      'hooks.json': JSON.stringify(hooks, null, 2),
    },
    fixture: {
      maxRequests: 8,
      responses: [
        {
          output: [{
            id: 'fc_hook_rewrite',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_hook_rewrite',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: "printf 'ORIGINAL'", tty: false, yield_time_ms: 10000 }),
          }],
        },
        okResponse('REWRITE-DONE'),
      ],
    },
  }
}

function hooksPostBlockScenario() {
  const script = `import { appendFileSync, readFileSync } from 'node:fs'
const [logPath] = process.argv.slice(2)
const payload = JSON.parse(readFileSync(0, 'utf8'))
appendFileSync(logPath, JSON.stringify(payload) + String.fromCharCode(10))
process.stdout.write(JSON.stringify({ decision: 'block', reason: 'post says no' }))
`
  const command = hooksCommand('hooks/hook.mjs', 'hook-log.jsonl')
  const hooks = {
    hooks: {
      PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }],
    },
  }
  return {
    name: 'hooks-postblock',
    verifyCaptures: verifyHooksPostBlockCaptures,
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'workspace-write',
    bypassHookTrust: true,
    captureFiles: ['hook-log.jsonl'],
    prompt: "Use exec_command to run printf 'POST-OK', then reply with exactly BLOCK-DONE.",
    codexHomeFiles: {
      'hooks/hook.mjs': script,
      'hooks.json': JSON.stringify(hooks, null, 2),
    },
    fixture: {
      maxRequests: 8,
      responses: [
        {
          output: [{
            id: 'fc_hook_postblock',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_hook_postblock',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: "printf 'POST-OK'", tty: false, yield_time_ms: 10000 }),
          }],
        },
        okResponse('BLOCK-DONE'),
      ],
    },
  }
}

function hooksStopScenario() {
  const script = `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
const [logPath, countPath] = process.argv.slice(2)
const payload = JSON.parse(readFileSync(0, 'utf8'))
appendFileSync(logPath, JSON.stringify(payload) + String.fromCharCode(10))
const count = existsSync(countPath) ? Number(readFileSync(countPath, 'utf8')) : 0
writeFileSync(countPath, String(count + 1))
if (count === 0) {
  process.stdout.write(JSON.stringify({ decision: 'block', reason: 'STOP-CONTINUE' }))
} else {
  process.stdout.write(JSON.stringify({ systemMessage: 'stop complete' }))
}
`
  const command = `"{{NODE}}" "{{CODEX_HOME}}/hooks/hook.mjs" "{{WORKSPACE}}/hook-log.jsonl" "{{WORKSPACE}}/stop-count"`
  const hooks = {
    hooks: {
      Stop: [{ hooks: [{ type: 'command', command }] }],
    },
  }
  return {
    name: 'hooks-stop',
    verifyCaptures: verifyHooksStopCaptures,
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    bypassHookTrust: true,
    captureFiles: ['hook-log.jsonl', 'stop-count'],
    prompt: 'Reply with exactly FIRST-REPLY.',
    codexHomeFiles: {
      'hooks/hook.mjs': script,
      'hooks.json': JSON.stringify(hooks, null, 2),
    },
    fixture: {
      maxRequests: 8,
      responses: [
        {
          output: [{
            id: 'msg_hook_first',
            type: 'message',
            status: 'completed',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'FIRST-REPLY', annotations: [] }],
          }],
        },
        {
          output: [{
            id: 'msg_hook_second',
            type: 'message',
            status: 'completed',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'SECOND-REPLY', annotations: [] }],
          }],
        },
      ],
    },
  }
}

function hooksUntrustedScenario() {
  return {
    ...hooksContextScenario(),
    name: 'hooks-untrusted',
    bypassHookTrust: false,
    verifyCaptures: verifyHooksUntrustedCaptures,
  }
}

function hooksConfigCompatScenario() {
  const script = `import { appendFileSync, readFileSync } from 'node:fs'
const [logPath] = process.argv.slice(2)
const payload = JSON.parse(readFileSync(0, 'utf8'))
appendFileSync(logPath, JSON.stringify(payload) + String.fromCharCode(10))
if (payload.hook_event_name === 'SessionStart') {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'SESSION-CTX' } }))
} else {
  process.stdout.write('{}')
}
`
  const command = hooksCommand('hooks/hook.mjs', 'hook-log.jsonl')
  const hooks = {
    description: 'Codex hooks compatibility fixture',
    hooks: {
      PreModelRequest: [{ hooks: [{ type: 'command', command }] }],
      SessionStart: [{ hooks: [{ type: 'command', command }] }],
    },
  }
  return {
    name: 'hooks-config-compat',
    verifyCaptures: verifyHooksConfigCompatCaptures,
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    bypassHookTrust: true,
    captureFiles: ['hook-log.jsonl'],
    prompt: 'Reply with exactly OK.',
    codexHomeFiles: {
      'hooks/hook.mjs': script,
      'hooks.json': JSON.stringify(hooks, null, 2),
    },
    fixture: { maxRequests: 8, responses: [okResponse('OK')] },
  }
}

function hooksRewriteImageScenario() {
  const script = `import { appendFileSync, readFileSync } from 'node:fs'
const [logPath] = process.argv.slice(2)
const payload = JSON.parse(readFileSync(0, 'utf8'))
appendFileSync(logPath, JSON.stringify(payload) + String.fromCharCode(10))
process.stdout.write(JSON.stringify({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'allow',
    updatedInput: { path: 'image.png' },
  },
}))
`
  const command = hooksCommand('hooks/hook.mjs', 'hook-log.jsonl')
  const hooks = {
    hooks: {
      PreToolUse: [{ hooks: [{ type: 'command', command }] }],
    },
  }
  return {
    name: 'hooks-rewrite-image',
    verifyCaptures: verifyHooksRewriteImageCaptures,
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'workspace-write',
    bypassHookTrust: true,
    captureFiles: ['hook-log.jsonl'],
    prompt: 'Inspect image.png and report what you see.',
    files: {
      'image.png': 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    },
    codexHomeFiles: {
      'hooks/hook.mjs': script,
      'hooks.json': JSON.stringify(hooks, null, 2),
    },
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'fc_hook_view', type: 'function_call', status: 'completed', call_id: 'call_hook_view', name: 'view_image', arguments: JSON.stringify({ path: 'image.png' }) }] },
        okResponse('VIEW-HOOK-DONE'),
      ],
    },
  }
}

function hooksEnvScenario() {
  const script = `import { appendFileSync, readFileSync } from 'node:fs'
const [logPath] = process.argv.slice(2)
const payload = JSON.parse(readFileSync(0, 'utf8'))
const env = {
  MOCK_API_KEY: Boolean(process.env.MOCK_API_KEY),
  TERM: process.env.TERM ?? null,
  LANG: process.env.LANG ?? null,
  LC_ALL: process.env.LC_ALL ?? null,
  LC_CTYPE: process.env.LC_CTYPE ?? null,
  NO_COLOR: process.env.NO_COLOR ?? null,
  CODEX_CI: process.env.CODEX_CI ?? null,
  PAGER: process.env.PAGER ?? null,
  GH_PAGER: process.env.GH_PAGER ?? null,
  SHELL: process.env.SHELL ?? null,
}
appendFileSync(logPath, JSON.stringify({ payload, processCwd: process.cwd(), env }) + String.fromCharCode(10))
process.stdout.write('{}')
`
  const command = hooksCommand('hooks/hook.mjs', 'hook-log.jsonl')
  const hooks = {
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }],
      PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }],
    },
  }
  return {
    name: 'hooks-env',
    verifyCaptures: verifyHooksEnvCaptures,
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'workspace-write',
    bypassHookTrust: true,
    captureFiles: ['hook-log.jsonl'],
    prompt: 'Run pwd in the sub directory and report.',
    files: { 'sub/.keep': '' },
    codexHomeFiles: {
      'hooks/hook.mjs': script,
      'hooks.json': JSON.stringify(hooks, null, 2),
    },
    fixture: {
      maxRequests: 8,
      responses: [
        {
          output: [{
            id: 'fc_hook_env',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_hook_env',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: 'pwd', workdir: 'sub', tty: false, yield_time_ms: 10000 }),
          }],
        },
        okResponse('ENV-DONE'),
      ],
    },
  }
}

function hooksModelRequestScenario() {
  const script = `import { appendFileSync, readFileSync } from 'node:fs'
const [logPath] = process.argv.slice(2)
const payload = JSON.parse(readFileSync(0, 'utf8'))
appendFileSync(logPath, JSON.stringify(payload) + String.fromCharCode(10))
process.stdout.write(JSON.stringify({
  continue: false,
  decision: 'block',
  reason: 'IGNORED-CONTROL',
  hookSpecificOutput: {
    hookEventName: payload.hook_event_name,
    additionalContext: 'SHOULD-NOT-APPEAR',
  },
}))
`
  const hooks = {
    hooks: {
      PreModelRequest: [{ hooks: [{ type: 'command', command: hooksCommand('hooks/model-hook.mjs', 'pre-model.jsonl') }] }],
      PostModelRequest: [{ hooks: [{ type: 'command', command: hooksCommand('hooks/model-hook.mjs', 'post-model.jsonl') }] }],
    },
  }
  return {
    name: 'hooks-model-request',
    verifyCaptures: verifyHooksModelRequestCaptures,
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'workspace-write',
    bypassHookTrust: true,
    captureFiles: ['pre-model.jsonl', 'post-model.jsonl'],
    prompt: "Use exec_command to run printf 'MODEL-HOOK-OK', then reply with exactly MODEL-HOOK-DONE.",
    codexHomeFiles: {
      'hooks/model-hook.mjs': script,
      'hooks.json': JSON.stringify(hooks, null, 2),
    },
    fixture: {
      maxRequests: 8,
      responses: [
        {
          output: [{
            id: 'fc_hook_model_request',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_hook_model_request',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: "printf 'MODEL-HOOK-OK'", tty: false, yield_time_ms: 10000 }),
          }],
        },
        okResponse('MODEL-HOOK-DONE'),
      ],
    },
  }
}

function hooksPermissionScenario(mode) {
  const script = `import { appendFileSync, readFileSync } from 'node:fs'
const [logPath, mode] = process.argv.slice(2)
const payload = JSON.parse(readFileSync(0, 'utf8'))
appendFileSync(logPath, JSON.stringify(payload) + String.fromCharCode(10))
if (mode === 'allow') {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
  }))
} else {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: { behavior: 'deny', message: 'PERM DENIED: nope' },
    },
  }))
}
`
  const command = `${hooksCommand('hooks/permission-hook.mjs', 'permission-log.jsonl')} "${mode}"`
  const hooks = {
    hooks: {
      PermissionRequest: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }],
    },
  }
  return {
    name: `hooks-permission-${mode}`,
    verifyCaptures: verifyHooksPermissionCaptures,
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    bypassHookTrust: true,
    officialConfigArgs: ['-c', 'approval_policy="on-request"'],
    captureFiles: ['permission-log.jsonl'],
    prompt: "Use exec_command to run printf 'PERM-OK' with sandbox_permissions require_escalated and justification 'run printf', then reply with exactly PERM-DONE.",
    codexHomeFiles: {
      'hooks/permission-hook.mjs': script,
      'hooks.json': JSON.stringify(hooks, null, 2),
    },
    fixture: {
      maxRequests: 8,
      responses: [
        {
          output: [{
            id: 'fc_hook_permission',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_hook_permission',
            name: 'exec_command',
            arguments: JSON.stringify({
              cmd: "printf 'PERM-OK'",
              justification: 'run printf',
              sandbox_permissions: 'require_escalated',
              tty: false,
              yield_time_ms: 10000,
            }),
          }],
        },
        okResponse('PERM-DONE'),
      ],
    },
  }
}

function hooksMcpToolScenario() {
  const hooks = {
    hooks: {
      UserPromptSubmit: [{
        hooks: [{
          type: 'mcp_tool',
          server: 'hookmock',
          tool: 'hook',
          input: {
            output: '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"MCP-HOOK ${prompt}"}}',
          },
        }],
      }],
      PreToolUse: [{
        matcher: 'Bash',
        hooks: [{
          type: 'mcp_tool',
          server: 'hookmock',
          tool: 'hook',
          input: {
            output: '{"decision":"block","reason":"MCP DENIED ${tool_input.command}"}',
          },
        }],
      }],
    },
  }
  return {
    name: 'hooks-mcp-tool',
    verifyCaptures: verifyHooksMcpToolCaptures,
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'workspace-write',
    bypassHookTrust: true,
    captureFiles: ['mcp-hook-log.jsonl'],
    mcpServers: [{
      name: 'hookmock',
      command: process.execPath,
      args: [mockHookMcpServer, '{{WORKSPACE}}/mcp-hook-log.jsonl'],
    }],
    prompt: "Use exec_command to run printf 'MCP-OK', then reply with exactly MCP-DONE.",
    codexHomeFiles: {
      'hooks.json': JSON.stringify(hooks, null, 2),
    },
    fixture: {
      maxRequests: 8,
      responses: [
        {
          output: [{
            id: 'fc_hook_mcp_tool',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_hook_mcp_tool',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: "printf 'MCP-OK'", tty: false, yield_time_ms: 10000 }),
          }],
        },
        okResponse('MCP-DONE'),
      ],
    },
  }
}

function hooksTranscriptScenario() {
  const script = `import { appendFileSync, readFileSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
const [logPath] = process.argv.slice(2)
const payload = JSON.parse(readFileSync(0, 'utf8'))
const sortDeep = (value) => {
  if (Array.isArray(value)) return value.map(sortDeep)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortDeep(value[key])]))
  }
  return value
}
const normalizeOutput = (output) => String(output ?? '')
  .replace(/Chunk ID: [0-9a-f]+/g, 'Chunk ID: <id>')
  .replace(/Wall time: [0-9.]+ seconds/g, 'Wall time: <time>')
  .replace(/Original token count: [0-9]+/g, 'Original token count: <n>')
const summary = {
  event: payload.hook_event_name,
  hook_model: payload.model ?? null,
  hook_turn_id: payload.turn_id ?? null,
  transcript_exists: false,
  transcript_path_kind: null,
  transcript_private_mode: null,
  response_items: [],
  response_item_types: [],
  developer_item_texts: [],
  developer_item_metadata: [],
  additional_tools_items: [],
  initial_shape: null,
  initial_developer_texts: null,
  initial_base_instructions_text: null,
  initial_base_instructions_provenance: null,
  session_meta_model: null,
  session_meta_base_instructions_model: null,
  initial_env_text: null,
  initial_world_state: null,
  initial_world_state_keys: null,
  world_states: [],
  compacted: [],
  turn_contexts: [],
  last_turn_context_turn_id: null,
  turn_matches_transcript: null,
  has_task_complete: false,
  item_completed_events: [],
  assistant_response_item_ids: [],
  line_sequence: null,
}
const transcript = payload.transcript_path
if (typeof transcript === 'string' && transcript.length > 0) {
  let text
  try { text = readFileSync(transcript, 'utf8'); summary.transcript_exists = true } catch {}
  if (text !== undefined) {
    summary.transcript_path_kind = /\\/sessions\\/[0-9]{4}\\/[0-9]{2}\\/[0-9]{2}\\/rollout-.*\\.jsonl$/.test(transcript) ? 'rollout' : 'other'
    try { summary.transcript_private_mode = (statSync(transcript).mode & 0o777) === 0o600 } catch {}
    const lines = text.split('\\n').filter((line) => line.length > 0).map((line) => JSON.parse(line))
    summary.line_sequence = lines.map((line) => {
      if (line.type === 'response_item') return 'response_item:' + (line.payload?.type ?? '') + ':' + (line.payload?.role ?? '')
      if (line.type === 'event_msg') return 'event_msg:' + (line.payload?.type ?? '') + (line.payload?.item?.type ? ':' + line.payload.item.type : '')
      if (line.type === 'world_state') return 'world_state:' + (line.payload?.full ? 'full' : 'patch')
      return line.type
    })
    const firstSeven = lines.slice(0, 7).map((line) => {
      if (line.type === 'response_item') return 'response_item:' + (line.payload?.type ?? '') + ':' + (line.payload?.role ?? '')
      if (line.type === 'event_msg') return 'event_msg:' + (line.payload?.type ?? '')
      return line.type
    })
    summary.initial_shape = firstSeven
    const developer = lines.find((line) => line.type === 'response_item' && line.payload?.type === 'message' && line.payload?.role === 'developer')
    const sessionMeta = lines.find((line) => line.type === 'session_meta')?.payload
    summary.initial_base_instructions_text = sessionMeta?.base_instructions?.text ?? null
    summary.initial_base_instructions_provenance = sessionMeta?.base_instructions?.provenance ?? null
    summary.session_meta_model = sessionMeta?.model ?? null
    summary.session_meta_base_instructions_model = sessionMeta?.base_instructions?.provenance?.model ?? null
    summary.initial_developer_texts = developer === undefined
      ? null
      : (developer.payload.content ?? []).map((part) => part?.text ?? '')
    const envMessage = lines.find((line) => line.type === 'response_item' && line.payload?.type === 'message' && line.payload?.role === 'user'
      && (line.payload.content ?? []).some((part) => typeof part?.text === 'string' && part.text.startsWith('<environment_context>')))
    summary.initial_env_text = envMessage === undefined
      ? null
      : (envMessage.payload.content ?? []).map((part) => part?.text ?? '').join('\\n')
    const worldState = lines.find((line) => line.type === 'world_state')?.payload?.state
    if (worldState !== undefined) {
      const selected = {}
      for (const key of [
        'agents_md', 'apps_instructions', 'collaboration_mode', 'context_window', 'context_window_guidance',
        'environments', 'environments_instructions', 'git_attribution', 'host_skills',
        'managed_developer_instructions', 'model', 'multi_agent_mode', 'permissions',
        'multi_agent_usage_hint', 'top_level_tools',
        'persistent_mode', 'plugins_instructions', 'realtime', 'skills', 'tools',
        'model_catalog', 'model_catalog_change',
      ]) {
        selected[key] = worldState[key]
      }
      summary.initial_world_state = selected
      summary.initial_world_state_keys = Object.keys(worldState).sort()
    }
    for (const line of lines) {
      if (line.type === 'turn_context') {
        summary.last_turn_context_turn_id = line.payload?.turn_id ?? null
        summary.turn_contexts.push({
          turn_id: line.payload?.turn_id ?? null,
          root_turn_id: line.payload?.root_turn_id ?? null,
          model: line.payload?.model ?? null,
          comp_hash: line.payload?.comp_hash ?? null,
        })
      }
      if (line.type === 'event_msg' && line.payload?.type === 'task_complete') summary.has_task_complete = true
      if (line.type === 'world_state') {
        const state = line.payload?.state ?? {}
        summary.world_states.push({
          full: line.payload?.full === true,
          keys: Object.keys(state).sort(),
          agents_md: state.agents_md,
          environments: state.environments,
          model: state.model,
          collaboration_mode: state.collaboration_mode,
          multi_agent_mode: state.multi_agent_mode,
          multi_agent_usage_hint: state.multi_agent_usage_hint,
          top_level_tools: state.top_level_tools,
          model_catalog: state.model_catalog,
          model_catalog_change: state.model_catalog_change,
        })
      }
      if (line.type === 'compacted') summary.compacted.push(line.payload ?? null)
      if (line.type === 'event_msg' && line.payload?.type === 'item_completed') {
        summary.item_completed_events.push(line.payload)
      }
      if (line.type !== 'response_item') continue
      const item = line.payload ?? {}
      summary.response_item_types.push(item.type)
      if (item.type === 'message' && item.role === 'assistant') {
        summary.assistant_response_item_ids.push(typeof item.id === 'string' ? item.id : null)
      }
      if (item.type === 'additional_tools') {
        summary.additional_tools_items.push({
          role: item.role ?? null,
          namespaces: (item.tools ?? []).map((namespace) => ({
            name: namespace?.name ?? null,
            tools: (namespace?.tools ?? []).map((tool) => tool?.name ?? null),
          })),
          digest: createHash('sha1').update(JSON.stringify(sortDeep(item.tools ?? []))).digest('hex'),
        })
        continue
      }
      if (item.type === 'message') {
        const passthrough = item.internal_chat_message_metadata_passthrough
        const metadataSummary = {
          role: item.role ?? null,
          kinds: passthrough?.content_item_kinds ?? null,
          provenance: passthrough?.content_item_metadata ?? null,
          hasTurnId: typeof passthrough?.turn_id === 'string' && passthrough.turn_id.length > 0,
          hasCreateTime: typeof passthrough?.create_time === 'number',
        }
        const textContent = (item.content ?? [])
          .filter((part) => part?.type === 'input_text' || part?.type === 'output_text')
          .map((part) => part.text)
          .join('\\n')
        if (item.role === 'developer') {
          summary.developer_item_texts.push(textContent)
          summary.developer_item_metadata.push(metadataSummary)
          continue
        }
        if (item.role !== 'user' && item.role !== 'assistant') continue
        if (textContent.startsWith('<environment_context>') || textContent.startsWith('<skills_instructions>') || textContent.startsWith('<permissions')) continue
        summary.response_items.push({ type: 'message', role: item.role, text: textContent, metadata: metadataSummary })
      } else if (item.type === 'reasoning') {
        summary.response_items.push({ type: 'reasoning', summary: (item.summary ?? []).map((part) => part?.text ?? '') })
      } else if (item.type === 'function_call') {
        summary.response_items.push({ type: 'function_call', name: item.name, arguments: item.arguments, call_id: item.call_id })
      } else if (item.type === 'custom_tool_call') {
        summary.response_items.push({ type: 'custom_tool_call', name: item.name, input: item.input, call_id: item.call_id })
      } else if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
        summary.response_items.push({ type: item.type, call_id: item.call_id, output: normalizeOutput(item.output) })
      } else if (item.type === 'tool_search_call') {
        summary.response_items.push({ type: 'tool_search_call', call_id: item.call_id, arguments: item.arguments })
      } else if (item.type === 'tool_search_output') {
        summary.response_items.push({
          type: 'tool_search_output',
          call_id: item.call_id,
          status: item.status,
          execution: item.execution,
          tools: item.tools ?? [],
        })
      }
    }
    if (summary.hook_turn_id !== null && summary.last_turn_context_turn_id !== null) {
      summary.turn_matches_transcript = summary.hook_turn_id === summary.last_turn_context_turn_id
    }
  }
}
appendFileSync(logPath, JSON.stringify(summary) + String.fromCharCode(10))
process.stdout.write('{}')
`
  const command = hooksCommand('hooks/transcript-hook.mjs', 'transcript-log.jsonl')
  const hooks = {
    hooks: Object.fromEntries(
      ['SessionStart', 'UserPromptSubmit', 'PreModelRequest', 'PostModelRequest', 'PreToolUse', 'PostToolUse', 'Stop', 'SessionEnd']
        .map((event) => [event, [{ hooks: [{ type: 'command', command }] }]]),
    ),
  }
  const patch = '*** Begin Patch\n*** Add File: trans.txt\n+TRANS-PATCH\n*** End Patch'
  return {
    name: 'hooks-transcript',
    verifyCaptures: verifyHooksTranscriptCaptures,
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'workspace-write',
    bypassHookTrust: true,
    captureFiles: ['transcript-log.jsonl'],
    prompt: "Use exec_command to run printf 'TRANS-OK', then apply_patch to create trans.txt with TRANS-PATCH, then reply with exactly TRANS-DONE.",
    codexHomeFiles: {
      'hooks/transcript-hook.mjs': script,
      'hooks.json': JSON.stringify(hooks, null, 2),
    },
    fixture: {
      maxRequests: 10,
      responses: [
        {
          output: [
            { id: 'rs_trans', type: 'reasoning', summary: [{ type: 'summary_text', text: 'THINK-TRANS' }], encrypted_content: 'ENC' },
            {
              id: 'fc_trans_exec',
              type: 'function_call',
              status: 'completed',
              call_id: 'call_trans_exec',
              name: 'exec_command',
              arguments: JSON.stringify({ cmd: "printf 'TRANS-OK'", tty: false, yield_time_ms: 10000 }),
            },
          ],
        },
        {
          output: [{
            id: 'ctc_trans_patch',
            type: 'custom_tool_call',
            status: 'completed',
            call_id: 'call_trans_patch',
            name: 'apply_patch',
            input: patch,
          }],
        },
        okResponse('TRANS-DONE'),
      ],
    },
  }
}

function hooksTranscriptRichScenario() {
  const base = hooksTranscriptScenario()
  const command = hooksCommand('hooks/transcript-hook.mjs', 'transcript-log.jsonl')
  const hooks = {
    hooks: Object.fromEntries(
      ['SessionStart', 'UserPromptSubmit', 'PreModelRequest', 'PostModelRequest', 'Stop', 'SessionEnd']
        .map((event) => [event, [{ hooks: [{ type: 'command', command }] }]]),
    ),
  }
  return {
    ...base,
    name: 'hooks-transcript-rich',
    verifyCaptures: verifyHooksTranscriptRichCaptures,
    workspaceTextFiles: { 'AGENTS.md': 'Use concise answers.\n' },
    codexHomeFiles: {
      ...base.codexHomeFiles,
      'hooks.json': JSON.stringify(hooks, null, 2),
    },
    prompt: 'Use tool_search with query spawn_agent, then reply with exactly RICH-DONE.',
    fixture: {
      maxRequests: 8,
      responses: [
        {
          output: [{
            id: 'tsc_rich_1',
            type: 'tool_search_call',
            status: 'completed',
            call_id: 'call_rich_search_1',
            execution: 'client',
            arguments: { query: 'spawn_agent' },
          }],
        },
        okResponse('RICH-DONE'),
      ],
    },
  }
}

function hooksEnvExactScenario() {
  const script = `import { appendFileSync, readFileSync } from 'node:fs'
const [logPath] = process.argv.slice(2)
const payload = JSON.parse(readFileSync(0, 'utf8'))
const keys = [
  'HOME', 'CODEX_HOME', 'DSH_HOME', 'TMPDIR',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME',
  'TZ', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'NO_COLOR', 'COLORTERM',
  'MOCK_API_KEY', 'GIT_ALLOW_PROTOCOL', 'GIT_TERMINAL_PROMPT', 'NO_PROXY', 'no_proxy', 'PATH', 'PWD',
  'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CODEX_TOOL_CALL_ID', 'CODEX_VERSION',
  'CODEX_PERMISSION_PROFILE', 'CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS',
  'CODEX_SANDBOX_NETWORK_DISABLED', 'CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN',
]
const env = {}
for (const key of keys) env[key] = process.env[key] ?? null
appendFileSync(logPath, JSON.stringify({ event: payload.hook_event_name, env }) + String.fromCharCode(10))
process.stdout.write('{}')
`
  const command = hooksCommand('hooks/env-exact-hook.mjs', 'env-exact-log.jsonl')
  const hooks = {
    hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command }] }],
    },
  }
  return {
    name: 'hooks-env-exact',
    verifyCaptures: verifyHooksEnvExactCaptures,
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'workspace-write',
    bypassHookTrust: true,
    hooksEnvMode: 'official',
    captureFiles: ['env-exact-log.jsonl'],
    prompt: 'Reply with exactly ENV-EXACT-DONE.',
    codexHomeFiles: {
      'hooks/env-exact-hook.mjs': script,
      'hooks.json': JSON.stringify(hooks, null, 2),
    },
    fixture: { maxRequests: 4, responses: [okResponse('ENV-EXACT-DONE')] },
  }
}

function hooksTrustConfigScenario() {
  const trustedCommand = `printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"TRUST-CONFIG-CTX"}}'`
  const untrustedCommand = `printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"UNTRUSTED-CONFIG-CTX"}}'`
  const trustedHash = officialCommandHookHash('session_start', trustedCommand)
  const hooks = {
    hooks: {
      SessionStart: [
        { hooks: [{ type: 'command', command: trustedCommand }] },
        { hooks: [{ type: 'command', command: untrustedCommand }] },
      ],
    },
  }
  return {
    name: 'hooks-trust-config',
    verifyCaptures: verifyHooksTrustConfigCaptures,
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    bypassHookTrust: false,
    prompt: 'Reply with exactly TRUST-DONE.',
    codexHomeFiles: {
      'hooks.json': JSON.stringify(hooks, null, 2),
      'config.toml': [
        `[hooks.state.${JSON.stringify('{{CODEX_HOME}}/hooks.json:session_start:0:0')}]`,
        `trusted_hash = ${JSON.stringify(trustedHash)}`,
        '',
      ].join('\n'),
    },
    fixture: { maxRequests: 4, responses: [okResponse('TRUST-DONE')] },
  }
}

function hooksTomlConfigScenario() {
  const command = `printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"TOML-CONFIG-CTX"}}'`
  const hash = officialCommandHookHash('session_start', command)
  const configToml = [
    '[[hooks.SessionStart]]',
    '[[hooks.SessionStart.hooks]]',
    'type = "command"',
    `command = ${JSON.stringify(command)}`,
    '',
    `[hooks.state.${JSON.stringify('{{CODEX_HOME}}/config.toml:session_start:0:0')}]`,
    `trusted_hash = ${JSON.stringify(hash)}`,
    '',
  ].join('\n')
  return {
    name: 'hooks-toml-config',
    verifyCaptures: verifyHooksTomlConfigCaptures,
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    bypassHookTrust: false,
    prompt: 'Reply with exactly TOML-OK.',
    codexHomeFiles: { 'config.toml': configToml },
    fixture: { maxRequests: 4, responses: [okResponse('TOML-OK')] },
  }
}

function hooksPluginLayerScenario() {
  const script = `import { appendFileSync, readFileSync } from 'node:fs'
const [logPath] = process.argv.slice(2)
const payload = JSON.parse(readFileSync(0, 'utf8'))
appendFileSync(logPath, JSON.stringify({
  event: payload.hook_event_name,
  pluginRoot: process.env.PLUGIN_ROOT ?? null,
  claudeRoot: process.env.CLAUDE_PLUGIN_ROOT ?? null,
  pluginData: process.env.PLUGIN_DATA ?? null,
  claudeData: process.env.CLAUDE_PLUGIN_DATA ?? null,
  cwd: process.cwd(),
  sessionId: payload.session_id,
}) + String.fromCharCode(10))
process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'PLUGIN-LAYER-CTX' } }))
`
  const command = `"{{NODE}}" "\${PLUGIN_ROOT}/hooks/plugin-hook.mjs" "{{WORKSPACE}}/plugin-layer-log.jsonl"`
  const pluginManifest = JSON.stringify({ name: 'sample', hooks: './hooks/hooks.json' }, null, 2)
  const pluginHooks = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command }] }] } }, null, 2)
  return {
    name: 'hooks-plugin-layer',
    verifyCaptures: verifyHooksPluginLayerCaptures,
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    bypassHookTrust: true,
    officialConfigArgs: ['-c', 'features.plugins=true'],
    captureFiles: ['plugin-layer-log.jsonl'],
    prompt: 'Reply with exactly PLUGIN-OK.',
    codexHomeFiles: {
      'config.toml': '[plugins."sample@test"]\nenabled = true\n',
      'plugins/cache/test/sample/local/.codex-plugin/plugin.json': pluginManifest,
      'plugins/cache/test/sample/local/hooks/hooks.json': pluginHooks,
      'plugins/cache/test/sample/local/hooks/plugin-hook.mjs': script,
    },
    fixture: { maxRequests: 4, responses: [okResponse('PLUGIN-OK')] },
  }
}

function hooksPluginMcpScenario() {
  const serverScript = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const logPath = process.argv[2]
const send = (message) => process.stdout.write(JSON.stringify(message) + String.fromCharCode(10))
const tools = [{ name: 'hook', description: 'hook', inputSchema: { type: 'object', properties: { output: { type: 'string' } }, additionalProperties: true } }]
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (trimmed.length === 0) return
  let message
  try { message = JSON.parse(trimmed) } catch { return }
  if (message.id === undefined) return
  const reply = (result) => send({ jsonrpc: '2.0', id: message.id, result })
  if (message.method === 'initialize') {
    reply({ protocolVersion: '2025-11-25', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'mock-plugin-mcp', version: '1' } })
  } else if (message.method === 'tools/list') {
    reply({ tools })
  } else if (message.method === 'tools/call') {
    const args = message.params?.arguments ?? {}
    appendFileSync(logPath, JSON.stringify({
      args,
      env: {
        pluginRoot: process.env.PLUGIN_ROOT ?? null,
        claudeRoot: process.env.CLAUDE_PLUGIN_ROOT ?? null,
        pluginData: process.env.PLUGIN_DATA ?? null,
        claudeData: process.env.CLAUDE_PLUGIN_DATA ?? null,
        configured: process.env.MCP_FIXTURE_FLAG ?? null,
      },
    }) + String.fromCharCode(10))
    reply({ content: [{ type: 'text', text: typeof args.output === 'string' ? args.output : '{}' }], isError: false })
  } else {
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'method not found' } })
  }
})
rl.on('close', () => process.exit(0))
`
  const output = JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'PLUGIN-MCP-CTX' } })
  const pluginManifest = JSON.stringify({ name: 'sample', hooks: './hooks/hooks.json' }, null, 2)
  const pluginHooks = JSON.stringify({
    hooks: {
      SessionStart: [{
        hooks: [{
          type: 'mcp_tool',
          server: 'hookmock',
          tool: 'hook',
          input: { output },
        }],
      }],
    },
  }, null, 2)
  const configToml = [
    '[plugins."sample@test"]',
    'enabled = true',
    '',
    '[mcp_servers.hookmock]',
    'command = "{{NODE}}"',
    'args = ["{{CODEX_HOME}}/mcp/plugin-mcp-server.mjs", "{{WORKSPACE}}/plugin-mcp-log.jsonl"]',
    'env = { MCP_FIXTURE_FLAG = "flag-value" }',
    '',
  ].join('\n')
  return {
    name: 'hooks-plugin-mcp',
    verifyCaptures: verifyHooksPluginMcpCaptures,
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    bypassHookTrust: true,
    officialConfigArgs: ['-c', 'features.plugins=true'],
    mcpServers: [{
      name: 'hookmock',
      command: process.execPath,
      args: ['{{CODEX_HOME}}/mcp/plugin-mcp-server.mjs', '{{WORKSPACE}}/plugin-mcp-log.jsonl'],
    }],
    captureFiles: ['plugin-mcp-log.jsonl'],
    prompt: 'Reply with exactly PLUGIN-MCP-OK.',
    codexHomeFiles: {
      'config.toml': configToml,
      'mcp/plugin-mcp-server.mjs': serverScript,
      'plugins/cache/test/sample/local/.codex-plugin/plugin.json': pluginManifest,
      'plugins/cache/test/sample/local/hooks/hooks.json': pluginHooks,
    },
    fixture: { maxRequests: 4, responses: [okResponse('PLUGIN-MCP-OK')] },
  }
}

function hooksSessionFlagsScenario() {
  const command = `printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"SESSION-FLAGS-CTX"}}'`
  const tomlValue = `hooks.SessionStart=[{hooks=[{type="command",command=${JSON.stringify(command)}}]}]`
  const sessionFlagsToml = [
    '[[hooks.SessionStart]]',
    '[[hooks.SessionStart.hooks]]',
    'type = "command"',
    `command = ${JSON.stringify(command)}`,
    '',
  ].join('\n')
  return {
    name: 'hooks-session-flags',
    verifyCaptures: verifyHooksContextBodies(['SESSION-FLAGS-CTX']),
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    bypassHookTrust: true,
    officialConfigArgs: ['-c', tomlValue],
    prompt: 'Reply with exactly SESSION-FLAGS-OK.',
    codexHomeFiles: {
      'config.toml': '',
    },
    hookConfig: {
      sessionFlagsToml,
    },
    fixture: { maxRequests: 4, responses: [okResponse('SESSION-FLAGS-OK')] },
  }
}

function hooksProfileConfigScenario() {
  const baseCommand = `printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"BASE-USER-CTX"}}'`
  const profileCommand = `printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"PROFILE-USER-CTX"}}'`
  const baseHash = officialCommandHookHash('session_start', baseCommand)
  const profileHash = officialCommandHookHash('session_start', profileCommand)
  const baseToml = [
    '[[hooks.SessionStart]]',
    '[[hooks.SessionStart.hooks]]',
    'type = "command"',
    `command = ${JSON.stringify(baseCommand)}`,
    '',
    `[hooks.state."{{CODEX_HOME}}/config.toml:session_start:0:0"]`,
    `trusted_hash = ${JSON.stringify(baseHash)}`,
    '',
  ].join('\n')
  const profileToml = [
    '[[hooks.SessionStart]]',
    '[[hooks.SessionStart.hooks]]',
    'type = "command"',
    `command = ${JSON.stringify(profileCommand)}`,
    '',
    `[hooks.state."{{CODEX_HOME}}/work.config.toml:session_start:0:0"]`,
    `trusted_hash = ${JSON.stringify(profileHash)}`,
    '',
  ].join('\n')
  return {
    name: 'hooks-profile-config',
    verifyCaptures: verifyHooksContextBodies(['BASE-USER-CTX', 'PROFILE-USER-CTX']),
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    bypassHookTrust: false,
    officialConfigArgs: ['--profile', 'work'],
    prompt: 'Reply with exactly PROFILE-CONFIG-OK.',
    codexHomeFiles: {
      'config.toml': baseToml,
      'work.config.toml': profileToml,
    },
    hookConfig: {
      codexProfile: 'work',
    },
    fixture: { maxRequests: 4, responses: [okResponse('PROFILE-CONFIG-OK')] },
  }
}

function hooksSubagentScenario() {
  const script = `import { appendFileSync, readFileSync, statSync } from 'node:fs'
const [logPath] = process.argv.slice(2)
const payload = JSON.parse(readFileSync(0, 'utf8'))
const summarize = (path) => {
  if (typeof path !== 'string' || path.length === 0) return null
  let text
  try { text = readFileSync(path, 'utf8') } catch { return { exists: false } }
  const lines = text.split('\\n').filter((line) => line.length > 0).map((line) => JSON.parse(line))
  const meta = lines.find((line) => line.type === 'session_meta')?.payload
  const responseItems = []
  for (const line of lines) {
    if (line.type !== 'response_item') continue
    const item = line.payload ?? {}
    if (item.type === 'message') {
      const content = (item.content ?? []).filter((part) => part?.type === 'input_text' || part?.type === 'output_text').map((part) => part.text).join('\\n')
      if (item.role !== 'user' && item.role !== 'assistant') continue
      if (content.startsWith('<environment_context>') || content.startsWith('<skills_instructions>') || content.startsWith('<permissions')) continue
      responseItems.push({ type: 'message', role: item.role, text: content })
    } else if (item.type === 'reasoning') {
      responseItems.push({ type: 'reasoning', summary: (item.summary ?? []).map((part) => part?.text ?? '') })
    } else if (item.type === 'function_call') {
      responseItems.push({ type: 'function_call', name: item.name, call_id: item.call_id, arguments: item.arguments })
    } else if (item.type === 'custom_tool_call') {
      responseItems.push({ type: 'custom_tool_call', name: item.name, call_id: item.call_id, input: item.input })
    } else if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      responseItems.push({ type: item.type, call_id: item.call_id, output: String(item.output ?? '').replace(/Wall time: [0-9.]+ seconds/g, 'Wall time: <time>') })
    } else if (item.type === 'tool_search_call') {
      responseItems.push({ type: 'tool_search_call', call_id: item.call_id, arguments: item.arguments })
    } else if (item.type === 'tool_search_output') {
      responseItems.push({ type: 'tool_search_output', call_id: item.call_id })
    }
  }
  let privateMode = null
  try { privateMode = (statSync(path).mode & 0o777) === 0o600 } catch {}
  return {
    exists: true,
    rollout: /\\/sessions\\/[0-9]{4}\\/[0-9]{2}\\/[0-9]{2}\\/rollout-.*\\.jsonl$/.test(path),
    privateMode,
    metaId: meta?.id ?? null,
    source: meta?.source ?? null,
    threadSource: meta?.thread_source ?? null,
    turnContexts: lines.filter((line) => line.type === 'turn_context').map((line) => line.payload?.turn_id ?? null),
    responseItems,
    hasTaskComplete: lines.some((line) => line.type === 'event_msg' && line.payload?.type === 'task_complete'),
  }
}
appendFileSync(logPath, JSON.stringify({
  event: payload.hook_event_name,
  session_id: payload.session_id,
  turn_id: payload.turn_id,
  agent_id: payload.agent_id,
  agent_type: payload.agent_type,
  cwd: payload.cwd,
  permission_mode: payload.permission_mode,
  stop_hook_active: payload.stop_hook_active,
  last_assistant_message: payload.last_assistant_message ?? null,
  transcript_private: (() => { try { return (statSync(payload.transcript_path).mode & 0o777) === 0o600 } catch { return null } })(),
  agent_transcript_private: (() => { try { return (statSync(payload.agent_transcript_path).mode & 0o777) === 0o600 } catch { return null } })(),
  transcript: summarize(payload.transcript_path),
  agent_transcript: summarize(payload.agent_transcript_path),
}) + String.fromCharCode(10))
process.stdout.write('{}')
`
  const command = hooksCommand('hooks/subagent-hook.mjs', 'subagent-log.jsonl')
  const hooks = {
    hooks: {
      SubagentStart: [{ hooks: [{ type: 'command', command }] }],
      SubagentStop: [{ hooks: [{ type: 'command', command }] }],
    },
  }
  const base = classicMultiAgentScenario()
  return {
    ...base,
    name: 'hooks-subagent',
    verifyCaptures: verifyHooksSubagentCaptures,
    bypassHookTrust: true,
    captureFiles: ['subagent-log.jsonl'],
    codexHomeFiles: {
      'hooks/subagent-hook.mjs': script,
      'hooks.json': JSON.stringify(hooks, null, 2),
    },
  }
}

function baselineScenario(model) {
  return {
    model,
    effort: parityDefaultEffort(model),
    prompt: 'Reply with exactly OK.',
    fixture: { maxRequests: 8, responses: [okResponse('OK')] },
  }
}

function reviewScenario(model) {
  const reviewOutput = JSON.stringify({
    findings: [],
    overall_correctness: 'patch is correct',
    overall_explanation: 'Differential review fixture.',
    overall_confidence_score: 0.9,
  })
  return {
    name: 'review',
    model,
    review: true,
    dshPrompt: '/codex-review',
    fixture: { maxRequests: 8, responses: [okResponse(reviewOutput)] },
    gitWorkspace: {
      initial: { 'review.txt': 'original line\n' },
      dirty: { 'review.txt': 'changed line\n', 'untracked.txt': 'new file\n' },
    },
  }
}

function reviewTargetGitWorkspace() {
  return {
    initial: { 'review.txt': 'base line\n', 'note.txt': 'base note\n' },
    commits: [
      {
        branch: 'feature',
        createBranch: true,
        message: 'Add feature file',
        files: { 'review.txt': 'feature line\n', 'feature.txt': 'new file\n' },
        ref: 'feature1',
      },
      {
        message: 'Tweak feature file',
        files: { 'review.txt': 'feature line 2\n' },
        ref: 'feature2',
      },
    ],
    dirty: { 'review.txt': 'dirty line\n', 'untracked.txt': 'new untracked\n' },
  }
}

function reviewTargetFixture() {
  const reviewOutput = JSON.stringify({
    findings: [],
    overall_correctness: 'patch is correct',
    overall_explanation: 'Differential review fixture.',
    overall_confidence_score: 0.9,
  })
  return { maxRequests: 8, responses: [okResponse(reviewOutput)] }
}

function reviewBaseScenario(model) {
  return {
    name: 'review-base',
    model,
    review: true,
    officialReviewArgs: ['--base', 'main'],
    dshPrompt: '/codex-review --base main',
    fixture: reviewTargetFixture(),
    gitWorkspace: reviewTargetGitWorkspace(),
  }
}

function reviewBaseMissingScenario(model) {
  return {
    name: 'review-base-missing',
    model,
    review: true,
    officialReviewArgs: ['--base', 'does-not-exist'],
    dshPrompt: '/codex-review --base does-not-exist',
    fixture: reviewTargetFixture(),
    gitWorkspace: reviewTargetGitWorkspace(),
  }
}

function reviewCommitScenario(model) {
  return {
    name: 'review-commit',
    model,
    review: true,
    officialReviewArgs: (repo) => ['--commit', repo.feature1],
    dshPrompt: (repo) => `/codex-review --commit ${repo.feature1}`,
    fixture: reviewTargetFixture(),
    gitWorkspace: reviewTargetGitWorkspace(),
  }
}

function reviewCommitTitleScenario(model) {
  return {
    name: 'review-commit-title',
    model,
    review: true,
    officialReviewArgs: (repo) => ['--commit', repo.feature2, '--title', 'Tweak feature file'],
    dshPrompt: (repo) => `/codex-review --commit ${repo.feature2} --title "Tweak feature file"`,
    fixture: reviewTargetFixture(),
    gitWorkspace: reviewTargetGitWorkspace(),
  }
}

function reviewCustomScenario(model) {
  return {
    name: 'review-custom',
    model,
    review: true,
    officialReviewArgs: ['focus on tests and edge cases'],
    dshPrompt: '/codex-review focus on tests and edge cases',
    fixture: reviewTargetFixture(),
    gitWorkspace: reviewTargetGitWorkspace(),
  }
}

function reviewSpecialBaseGitWorkspace() {
  return {
    initial: { 'review.txt': 'base line\n', 'note.txt': 'base note\n' },
    commits: [
      {
        branch: 'feature',
        createBranch: true,
        message: 'Add feature file',
        files: { 'review.txt': 'feature line\n', 'feature.txt': 'new file\n' },
        ref: 'feature1',
      },
      {
        from: 'main',
        branch: 'release/v1.0-rc+1',
        createBranch: true,
        message: 'Release branch commit',
        files: { 'release.txt': 'release branch file\n' },
        ref: 'release1',
      },
    ],
    checkout: 'feature',
    dirty: { 'review.txt': 'dirty line\n', 'untracked.txt': 'new untracked\n' },
  }
}

function reviewBaseSpecialScenario(model) {
  return {
    name: 'review-base-special',
    model,
    review: true,
    officialReviewArgs: ['--base', 'release/v1.0-rc+1'],
    dshPrompt: '/codex-review --base release/v1.0-rc+1',
    fixture: reviewTargetFixture(),
    gitWorkspace: reviewSpecialBaseGitWorkspace(),
  }
}

function reviewCommitTitleSpecialScenario(model) {
  const title = 'Fix "quote" \\backslash 中文'
  return {
    name: 'review-commit-title-special',
    model,
    review: true,
    officialReviewArgs: (repo) => ['--commit', repo.feature2, '--title', title],
    dshPrompt: (repo) => `/codex-review --commit ${repo.feature2} --title '${title.replaceAll("'", "'\\''")}'`,
    fixture: reviewTargetFixture(),
    gitWorkspace: reviewTargetGitWorkspace(),
  }
}

function reviewPositionalTitleScenario(model) {
  return {
    name: 'review-positional-title',
    model,
    review: true,
    officialReviewArgs: ['focus on tests', '--title', 'ignored'],
    dshPrompt: '/codex-review focus on tests --title ignored',
    fixture: reviewTargetFixture(),
    gitWorkspace: reviewTargetGitWorkspace(),
  }
}

function reviewDashdashPromptScenario(model) {
  return {
    name: 'review-dashdash-prompt',
    model,
    review: true,
    officialReviewArgs: ['--', '--base main'],
    dshPrompt: '/codex-review -- --base main',
    fixture: reviewTargetFixture(),
    gitWorkspace: reviewTargetGitWorkspace(),
  }
}

function reviewModelScenario(parentModel, reviewModel, { effort, omitDshEffort = false, name } = {}) {
  return {
    name: name ?? `review-model-${reviewModel}`,
    model: parentModel,
    review: true,
    ...(effort === undefined ? {} : { effort }),
    ...(omitDshEffort ? { omitDshEffort: true } : {}),
    reviewModel,
    officialReviewArgs: ['--uncommitted'],
    dshPrompt: '/codex-review --uncommitted',
    fixture: reviewTargetFixture(),
    gitWorkspace: {
      initial: { 'review.txt': 'original line\n' },
      dirty: { 'review.txt': 'changed line\n', 'untracked.txt': 'new file\n' },
    },
  }
}

function compactionAutoScenario() {
  const firstReply = 'FIRST-REPLY ' + 'lorem ipsum dolor sit amet '.repeat(900)
  const bigUsage = {
    input_tokens: 50000,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 10,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 50010,
  }
  const smallUsage = {
    input_tokens: 20,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 5,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 25,
  }
  return {
    name: 'compaction-auto',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Reply with a long sentence.',
    followup: 'Now reply DONE.',
    normalizeColdResume: true,
    officialConfigArgs: ['-c', 'model_auto_compact_token_limit=10000'],
    compactionConfig: { thresholdRatio: 0.25, headroomTokens: 1000, retainRatio: 0.1 },
    codexCompactionConfig: { modelAutoCompactTokenLimit: 10000, modelPostTurnCompactThresholdPercent: 0 },
    modelConfig: { contextWindow: 30000, maxTokens: 1000 },
    fixture: {
      maxRequests: 10,
      responses: [
        { usage: bigUsage, output: [messageOutput('msg_first', firstReply)] },
        { usage: smallUsage, output: [messageOutput('msg_summary', 'SUMMARY-OF-EARLIER-CONTEXT')] },
        { usage: smallUsage, output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}

function compactionMidTurnScenario() {
  const bigUsage = {
    input_tokens: 20000,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 5,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 20005,
  }
  const smallUsage = {
    input_tokens: 20,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 5,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 25,
  }
  return {
    name: 'compaction-mid-turn',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'workspace-write',
    prompt: "Run printf 'MID-TURN' using exec_command, then reply DONE.",
    officialConfigArgs: [
      '-c', 'model_auto_compact_token_limit=10000',
      '-c', 'model_post_turn_compact_threshold_percent=0',
    ],
    codexCompactionConfig: {
      modelAutoCompactTokenLimit: 10000,
      modelPostTurnCompactThresholdPercent: 0,
    },
    fixture: {
      maxRequests: 10,
      responses: [
        {
          usage: bigUsage,
          output: [{
            id: 'fc_mid_1', type: 'function_call', status: 'completed', call_id: 'call_mid_1',
            name: 'exec_command', arguments: JSON.stringify({ cmd: "printf 'MID-TURN'" }),
          }],
        },
        {
          when: { contains: 'You are performing a CONTEXT CHECKPOINT COMPACTION' },
          usage: smallUsage,
          output: [messageOutput('msg_summary', 'SUMMARY-MID-TURN')],
        },
        { usage: smallUsage, output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}

function compactionPostTurnScenario() {
  const bigUsage = {
    input_tokens: 150000,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 5,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 150005,
  }
  const smallUsage = {
    input_tokens: 20,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 5,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 25,
  }
  return {
    name: 'compaction-post-turn',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Reply OK.',
    followup: 'Now reply DONE.',
    coldResume: true,
    coldResumeFromRequest: 3,
    officialConfigArgs: ['-c', 'model_post_turn_compact_threshold_percent=50'],
    codexCompactionConfig: { modelPostTurnCompactThresholdPercent: 50 },
    fixture: {
      maxRequests: 10,
      responses: [
        { usage: bigUsage, output: [messageOutput('msg_first', 'FIRST-REPLY')] },
        {
          when: { contains: 'You are performing a CONTEXT CHECKPOINT COMPACTION' },
          usage: smallUsage,
          output: [messageOutput('msg_summary', 'SUMMARY-POST-TURN')],
        },
        { usage: smallUsage, output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}

function compactionCompHashChangeScenario() {
  const smallUsage = {
    input_tokens: 20,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 5,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 25,
  }
  return {
    name: 'compaction-comp-hash-change',
    model: 'gpt-5.5',
    resumeModel: 'gpt-6.3-astra',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Reply OK.',
    followup: 'Now reply DONE.',
    coldResume: true,
    fixture: {
      maxRequests: 10,
      responses: [
        { usage: smallUsage, output: [messageOutput('msg_first', 'FIRST-REPLY')] },
        {
          when: { contains: 'You are performing a CONTEXT CHECKPOINT COMPACTION' },
          usage: smallUsage,
          output: [messageOutput('msg_summary', 'SUMMARY-COMP-HASH')],
        },
        { usage: smallUsage, output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}

function compactionModelDownshiftScenario() {
  const bigUsage = {
    input_tokens: 250000,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 5,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 250005,
  }
  const smallUsage = {
    input_tokens: 20,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 5,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 25,
  }
  return {
    name: 'compaction-model-downshift',
    model: 'gpt-6.2-sol',
    resumeModel: 'gpt-6.3-astra',
    opaqueItemIds: true,
    effort: 'low',
    sandbox: 'read-only',
    prompt: 'Reply OK.',
    followup: 'Now reply DONE.',
    coldResume: true,
    fixture: {
      maxRequests: 10,
      responses: [
        { usage: bigUsage, output: [messageOutput('msg_first', 'FIRST-REPLY')] },
        {
          when: { contains: 'You are performing a CONTEXT CHECKPOINT COMPACTION' },
          usage: smallUsage,
          output: [messageOutput('msg_summary', 'SUMMARY-DOWNSHIFT')],
        },
        { usage: smallUsage, output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}

function modelSwitchClassicScenario() {
  const smallUsage = {
    input_tokens: 20,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 5,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 25,
  }
  return {
    name: 'model-switch-classic',
    model: 'gpt-5.5',
    resumeModel: 'gpt-5.5-alt',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Reply OK.',
    followup: 'Now reply DONE.',
    officialCatalogCompHashChange: { initial: '2911', resumed: '2911' },
    coldResume: true,
    fixture: {
      maxRequests: 10,
      responses: [
        { usage: smallUsage, output: [messageOutput('msg_first', 'FIRST-REPLY')] },
        { usage: smallUsage, output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}

function modelSwitchRliteScenario() {
  const smallUsage = {
    input_tokens: 20,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 5,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 25,
  }
  return {
    name: 'model-switch-rlite',
    model: 'gpt-6.2-sol',
    resumeModel: 'gpt-6.3-astra',
    opaqueItemIds: true,
    effort: 'low',
    sandbox: 'read-only',
    prompt: 'Reply OK.',
    followup: 'Now reply DONE.',
    coldResume: true,
    fixture: {
      maxRequests: 10,
      responses: [
        { usage: smallUsage, output: [messageOutput('msg_first', 'FIRST-REPLY')] },
        { usage: smallUsage, output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}

function compactionSelectedEffortScenario() {
  const firstReply = 'FIRST-REPLY ' + 'lorem ipsum dolor sit amet '.repeat(900)
  const bigUsage = {
    input_tokens: 50000,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 10,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 50010,
  }
  const smallUsage = {
    input_tokens: 20,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 5,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 25,
  }
  return {
    name: 'compaction-selected-effort',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'high',
    sandbox: 'read-only',
    prompt: 'Reply with a long sentence.',
    followup: 'Now reply DONE.',
    normalizeColdResume: true,
    officialConfigArgs: ['-c', 'model_auto_compact_token_limit=10000'],
    compactionConfig: { thresholdRatio: 0.25, headroomTokens: 1000, retainRatio: 0.1 },
    codexCompactionConfig: { modelAutoCompactTokenLimit: 10000, modelPostTurnCompactThresholdPercent: 0 },
    modelConfig: { contextWindow: 30000, maxTokens: 1000 },
    fixture: {
      maxRequests: 10,
      responses: [
        { usage: bigUsage, output: [messageOutput('msg_first', firstReply)] },
        { usage: smallUsage, output: [messageOutput('msg_summary', 'SUMMARY-SELECTED-EFFORT')] },
        { usage: smallUsage, output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}

function compactionSwitchEffortScenario() {
  const bigUsage = {
    input_tokens: 250000,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 5,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 250005,
  }
  const smallUsage = {
    input_tokens: 20,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 5,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 25,
  }
  return {
    name: 'compaction-model-switch-effort',
    model: 'gpt-6.2-sol',
    resumeModel: 'gpt-6.3-astra',
    opaqueItemIds: true,
    omitDshEffort: true,
    sandbox: 'read-only',
    prompt: 'Reply OK.',
    followup: 'Now reply DONE.',
    coldResume: true,
    fixture: {
      maxRequests: 10,
      responses: [
        { usage: bigUsage, output: [messageOutput('msg_first', 'FIRST-REPLY')] },
        {
          when: { contains: 'You are performing a CONTEXT CHECKPOINT COMPACTION' },
          usage: smallUsage,
          output: [messageOutput('msg_summary', 'SUMMARY-SWITCH-EFFORT')],
        },
        { usage: smallUsage, output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}

function compactionCrossProcessCompHashScenario() {
  const smallUsage = {
    input_tokens: 20,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 5,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 25,
  }
  return {
    name: 'compaction-cross-process-comp-hash',
    model: 'gpt-5.5',
    resumeModel: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Reply OK.',
    followup: 'Now reply DONE.',
    coldResume: true,
    officialCatalogCompHashChange: { initial: 'catalog-hash-a', resumed: 'catalog-hash-b' },
    codexCompactionConfig: { modelProfiles: { 'gpt-5.5': { compHash: 'catalog-hash-a' } } },
    resumeCodexCompactionConfig: { modelProfiles: { 'gpt-5.5': { compHash: 'catalog-hash-b' } } },
    fixture: {
      maxRequests: 10,
      responses: [
        { usage: smallUsage, output: [messageOutput('msg_first', 'FIRST-REPLY')] },
        {
          when: { contains: 'You are performing a CONTEXT CHECKPOINT COMPACTION' },
          usage: smallUsage,
          output: [messageOutput('msg_summary', 'SUMMARY-CROSS-PROCESS-HASH')],
        },
        { usage: smallUsage, output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}

function compactionBodyAfterPrefixScenario() {
  const bigUsage = {
    input_tokens: 50000,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 15000,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 65000,
  }
  const smallUsage = {
    input_tokens: 20,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 5,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 25,
  }
  return {
    name: 'compaction-body-after-prefix',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Reply OK.',
    followup: 'Now reply DONE.',
    coldResume: true,
    officialConfigArgs: [
      '-c', 'model_auto_compact_token_limit=10000',
      '-c', 'model_auto_compact_token_limit_scope="body_after_prefix"',
    ],
    compactionConfig: { thresholdRatio: 0.25, headroomTokens: 1000, retainRatio: 0.1 },
    codexCompactionConfig: {
      modelAutoCompactTokenLimit: 10000,
      autoCompactTokenLimitScope: 'body_after_prefix',
      modelPostTurnCompactThresholdPercent: 0,
    },
    modelConfig: { contextWindow: 30000, maxTokens: 1000 },
    fixture: {
      maxRequests: 10,
      responses: [
        { usage: bigUsage, output: [messageOutput('msg_first', 'FIRST-REPLY')] },
        {
          when: { contains: 'You are performing a CONTEXT CHECKPOINT COMPACTION' },
          usage: smallUsage,
          output: [messageOutput('msg_summary', 'SUMMARY-BODY-AFTER-PREFIX')],
        },
        { usage: smallUsage, output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}

function compactionBodyAfterPrefixBelowScenario() {
  const bigUsage = {
    input_tokens: 6000,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 500,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 6500,
  }
  const smallUsage = {
    input_tokens: 20,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 5,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 25,
  }
  return {
    name: 'compaction-body-after-prefix-below',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Reply OK.',
    followup: 'Now reply DONE.',
    coldResume: true,
    officialConfigArgs: [
      '-c', 'model_auto_compact_token_limit=10000',
      '-c', 'model_auto_compact_token_limit_scope="body_after_prefix"',
    ],
    compactionConfig: { thresholdRatio: 0.25, headroomTokens: 1000, retainRatio: 0.1 },
    codexCompactionConfig: {
      modelAutoCompactTokenLimit: 10000,
      autoCompactTokenLimitScope: 'body_after_prefix',
      modelPostTurnCompactThresholdPercent: 0,
    },
    modelConfig: { contextWindow: 30000, maxTokens: 1000 },
    fixture: {
      maxRequests: 10,
      responses: [
        { usage: bigUsage, output: [messageOutput('msg_first', 'FIRST-REPLY')] },
        { usage: smallUsage, output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}


function tbFunctionCall(callId, name, args = '{}') {
  return {
    id: `fc_${callId}`, type: 'function_call', status: 'completed', call_id: callId,
    name, arguments: args,
  }
}

function tbUsage(input, output = 0) {
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: input + output,
  }
}

function tokenBudgetClassicScenario() {
  return {
    name: 'token-budget-classic',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Reply OK.',
    officialConfigArgs: [
      '-c', 'features.token_budget.enabled=true',
      '-c', 'features.token_budget.guidance_message="Use the model-owned context-window guidance."',
      '-c', 'model_context_window=10000',
    ],
    modelConfig: { contextWindow: 10000, maxTokens: 1000 },
    codexCompactionConfig: { modelContextWindow: 10000 },
    tokenBudget: {
      enabled: true,
      guidanceMessage: 'Use the model-owned context-window guidance.',
    },
    fixture: {
      maxRequests: 10,
      responses: [
        { output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}

function tokenBudgetGetRemainingScenario() {
  return {
    name: 'token-budget-get-remaining',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Check remaining context.',
    officialConfigArgs: ['-c', 'features.token_budget.enabled=true', '-c', 'model_context_window=10000'],
    modelConfig: { contextWindow: 10000, maxTokens: 1000 },
    codexCompactionConfig: { modelContextWindow: 10000 },
    tokenBudget: { enabled: true },
    fixture: {
      maxRequests: 10,
      responses: [
        { usage: tbUsage(2500), output: [tbFunctionCall('remaining-call', 'get_context_remaining')] },
        { output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}

function tokenBudgetReminderScenario() {
  return {
    name: 'token-budget-reminder',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Cross threshold.',
    followup: 'Observe reminder.',
    coldResume: true,
    officialConfigArgs: [
      '-c', 'features.token_budget.enabled=true',
      '-c', 'features.token_budget.reminder_threshold_tokens=2000',
      '-c', 'model_context_window=10000',
    ],
    modelConfig: { contextWindow: 10000, maxTokens: 1000 },
    codexCompactionConfig: { modelContextWindow: 10000 },
    tokenBudget: { enabled: true, reminderThresholdTokens: 2000 },
    fixture: {
      maxRequests: 10,
      responses: [
        { usage: tbUsage(8000), output: [messageOutput('msg_first', 'FIRST-REPLY')] },
        { output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}

function tokenBudgetFallbackScenario() {
  return {
    name: 'token-budget-fallback',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Use fallback buffer.',
    followup: 'Observe fallback.',
    coldResume: true,
    officialConfigArgs: [
      '-c', 'features.token_budget.enabled=true',
      '-c', 'features.token_budget.auto_compact_fallback_prompt="Save the important state before rollover."',
      '-c', 'features.token_budget.auto_compact_fallback_buffer_tokens=4000',
      '-c', 'model_context_window=50000',
      '-c', 'model_auto_compact_token_limit=9000',
    ],
    modelConfig: { contextWindow: 50000, maxTokens: 1000 },
    codexCompactionConfig: { modelContextWindow: 50000, modelAutoCompactTokenLimit: 9000 },
    tokenBudget: {
      enabled: true,
      autoCompactFallbackPrompt: 'Save the important state before rollover.',
      autoCompactFallbackBufferTokens: 4000,
    },
    fixture: {
      maxRequests: 10,
      responses: [
        { usage: tbUsage(9500), output: [messageOutput('msg_first', 'FIRST-REPLY')] },
        { output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}

function tokenBudgetPreTurnResetScenario() {
  return {
    name: 'token-budget-pre-turn-reset',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Spend over limit.',
    followup: 'Continue in a fresh window.',
    coldResume: true,
    officialConfigArgs: [
      '-c', 'features.token_budget.enabled=true',
      '-c', 'model_context_window=10000',
      '-c', 'model_auto_compact_token_limit=9000',
    ],
    modelConfig: { contextWindow: 10000, maxTokens: 1000 },
    codexCompactionConfig: { modelContextWindow: 10000, modelAutoCompactTokenLimit: 9000 },
    tokenBudget: { enabled: true },
    fixture: {
      maxRequests: 10,
      responses: [
        { usage: tbUsage(9500), output: [messageOutput('msg_first', 'FIRST-REPLY')] },
        { output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}

function tokenBudgetNewContextScenario() {
  return {
    name: 'token-budget-new-context',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Start a new context window.',
    officialConfigArgs: ['-c', 'features.token_budget.enabled=true', '-c', 'model_context_window=50000'],
    modelConfig: { contextWindow: 50000, maxTokens: 1000 },
    codexCompactionConfig: { modelContextWindow: 50000 },
    tokenBudget: { enabled: true },
    fixture: {
      maxRequests: 10,
      responses: [
        { usage: tbUsage(500), output: [tbFunctionCall('new-window-call', 'new_context')] },
        { usage: tbUsage(10000), output: [tbFunctionCall('after-reset-call', 'get_context_remaining')] },
        { output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}

function tokenBudgetAutoResetScenario() {
  return {
    name: 'token-budget-auto-reset',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Trigger auto compaction.',
    officialConfigArgs: [
      '-c', 'features.token_budget.enabled=true',
      '-c', 'model_context_window=10000',
      '-c', 'model_auto_compact_token_limit=9000',
    ],
    modelConfig: { contextWindow: 10000, maxTokens: 1000 },
    codexCompactionConfig: { modelContextWindow: 10000, modelAutoCompactTokenLimit: 9000 },
    tokenBudget: { enabled: true },
    fixture: {
      maxRequests: 10,
      responses: [
        { usage: tbUsage(9500), output: [tbFunctionCall('remaining-call', 'get_context_remaining')] },
        { output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}

function tokenBudgetBodyAfterPrefixScenario() {
  return {
    name: 'token-budget-body-after-prefix',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Check remaining context.',
    officialConfigArgs: [
      '-c', 'features.token_budget.enabled=true',
      '-c', 'model_context_window=10000',
      '-c', 'model_auto_compact_token_limit=7000',
      '-c', 'model_auto_compact_token_limit_scope=body_after_prefix',
    ],
    modelConfig: { contextWindow: 10000, maxTokens: 1000 },
    codexCompactionConfig: {
      modelContextWindow: 10000,
      modelAutoCompactTokenLimit: 7000,
      modelAutoCompactTokenLimitScope: 'body_after_prefix',
    },
    tokenBudget: { enabled: true },
    fixture: {
      maxRequests: 10,
      responses: [
        { usage: tbUsage(2000, 500), output: [tbFunctionCall('remaining-call', 'get_context_remaining')] },
        { output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}

function tokenBudgetRliteScenario() {
  return {
    name: 'token-budget-rlite',
    model: 'gpt-6.3-astra',
    opaqueItemIds: true,
    effort: 'low',
    sandbox: 'read-only',
    prompt: 'Reply OK.',
    officialConfigArgs: [
      '-c', 'features.token_budget.enabled=true',
      '-c', 'features.token_budget.guidance_message="Use the custom RLite guidance."',
      '-c', 'features.token_budget.reminder_threshold_tokens=2000',
      '-c', 'features.token_budget.reminder_message_template="Model reminder: {n_remaining} tokens remain."',
      '-c', 'features.token_budget.auto_compact_fallback_prompt="Save state before rollover."',
      '-c', 'features.token_budget.auto_compact_fallback_buffer_tokens=4000',
      '-c', 'model_context_window=10000',
    ],
    modelConfig: { contextWindow: 10000, maxTokens: 1000 },
    codexCompactionConfig: { modelContextWindow: 10000 },
    tokenBudget: {
      enabled: true,
      guidanceMessage: 'Use the custom RLite guidance.',
      reminderThresholdTokens: 2000,
      reminderMessageTemplate: 'Model reminder: {n_remaining} tokens remain.',
      autoCompactFallbackPrompt: 'Save state before rollover.',
      autoCompactFallbackBufferTokens: 4000,
    },
    fixture: {
      maxRequests: 10,
      responses: [
        { output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}


function tokenBudgetToolOutputScenario() {
  return {
    name: 'token-budget-tool-output',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Reply OK.',
    officialConfigArgs: [
      '-c', 'features.token_budget.enabled=true',
      '-c', 'features.token_budget.context_window_as_tool_output=true',
      '-c', 'model_context_window=10000',
    ],
    modelConfig: { contextWindow: 10000, maxTokens: 1000 },
    codexCompactionConfig: { modelContextWindow: 10000 },
    tokenBudget: {
      enabled: true,
      contextWindowAsToolOutput: true,
    },
    fixture: {
      maxRequests: 10,
      responses: [
        { output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}


function tokenBudgetManualCompactionScenario() {
  return {
    name: 'token-budget-manual-compaction',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Reply FIRST-REPLY.',
    followup: 'Now reply DONE.',
    dshFollowups: ['/compact', 'Now reply DONE.'],
    manualCompaction: true,
    officialConfigArgs: [
      '-c', 'features.token_budget.enabled=true',
      '-c', 'model_context_window=10000',
    ],
    modelConfig: { contextWindow: 10000, maxTokens: 1000 },
    codexCompactionConfig: { modelContextWindow: 10000 },
    tokenBudget: { enabled: true },
    fixture: {
      maxRequests: 10,
      responses: [
        { output: [messageOutput('msg_first', 'FIRST-REPLY')] },
        { output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}


function tokenBudgetModelDefaultsScenario() {
  return {
    name: 'token-budget-model-defaults',
    model: 'gpt-6.3-astra',
    opaqueItemIds: true,
    effort: 'low',
    sandbox: 'read-only',
    prompt: 'Cross the model default threshold.',
    followup: 'Observe model defaults.',
    coldResume: true,
    officialConfigArgs: ['-c', 'features.token_budget.enabled=true', '-c', 'model_context_window=10000'],
    modelConfig: { contextWindow: 10000, maxTokens: 1000 },
    codexCompactionConfig: { modelContextWindow: 10000 },
    tokenBudget: { enabled: true },
    fixture: {
      maxRequests: 10,
      responses: [
        { usage: tbUsage(9000), output: [messageOutput('msg_first', 'FIRST-REPLY')] },
        { output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}

function tokenBudgetHistoryNotesScenario() {
  return {
    name: 'token-budget-history-notes',
    model: 'gpt-6.3-astra',
    opaqueItemIds: true,
    effort: 'low',
    sandbox: 'read-only',
    prompt: 'Reply OK.',
    officialConfigArgs: [
      '-c', 'features.token_budget.enabled=true',
      '-c', 'features.token_budget.use_history_notes_extension=true',
      '-c', 'model_context_window=10000',
    ],
    modelConfig: { contextWindow: 10000, maxTokens: 1000 },
    codexCompactionConfig: { modelContextWindow: 10000 },
    tokenBudget: { enabled: true, useHistoryNotesExtension: true },
    fixture: { maxRequests: 10, responses: [{ output: [messageOutput('msg_done', 'DONE')] }] },
  }
}


function tokenBudgetRliteCodeModeScenario() {
  return {
    name: 'token-budget-rlite-code-mode',
    model: 'gpt-6.3-astra',
    opaqueItemIds: true,
    effort: 'low',
    sandbox: 'read-only',
    prompt: 'Check remaining tokens from code mode.',
    officialConfigArgs: [
      '-c', 'features.token_budget.enabled=true',
      '-c', 'features.token_budget.guidance_message="Use the custom RLite guidance."',
      '-c', 'model_context_window=50000',
    ],
    modelConfig: { contextWindow: 50000, maxTokens: 1000 },
    codexCompactionConfig: { modelContextWindow: 50000 },
    tokenBudget: { enabled: true, guidanceMessage: 'Use the custom RLite guidance.' },
    fixture: {
      maxRequests: 10,
      responses: [
        {
          usage: tbUsage(10000),
          output: [{
            id: 'ctc_remaining',
            type: 'custom_tool_call',
            status: 'completed',
            call_id: 'call_remaining',
            name: 'exec',
            input: 'const r = await tools.get_context_remaining({}); text(JSON.stringify(r));\n',
          }],
        },
        { output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}

function tokenBudgetRliteNewContextScenario() {
  return {
    name: 'token-budget-rlite-new-context',
    model: 'gpt-6.3-astra',
    opaqueItemIds: true,
    effort: 'low',
    sandbox: 'read-only',
    prompt: 'Start a new context window.',
    officialConfigArgs: [
      '-c', 'features.token_budget.enabled=true',
      '-c', 'features.token_budget.guidance_message="Use the custom RLite guidance."',
      '-c', 'model_context_window=10000',
    ],
    modelConfig: { contextWindow: 10000, maxTokens: 1000 },
    codexCompactionConfig: { modelContextWindow: 10000 },
    tokenBudget: { enabled: true, guidanceMessage: 'Use the custom RLite guidance.' },
    fixture: {
      maxRequests: 10,
      responses: [
        { usage: tbUsage(500), output: [{ id: 'fc_new_context', type: 'function_call', status: 'completed', call_id: 'call_new_context', namespace: 'functions', name: 'new_context', arguments: '{}' }] },
        { output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}

function tokenBudgetToolOutputRolloverScenario() {
  return {
    name: 'token-budget-tool-output-rollover',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Trigger a tool-output context rollover.',
    officialConfigArgs: [
      '-c', 'features.token_budget.enabled=true',
      '-c', 'features.token_budget.context_window_as_tool_output=true',
      '-c', 'model_context_window=10000',
      '-c', 'model_auto_compact_token_limit=9000',
    ],
    modelConfig: { contextWindow: 10000, maxTokens: 1000 },
    codexCompactionConfig: { modelContextWindow: 10000, modelAutoCompactTokenLimit: 9000 },
    tokenBudget: { enabled: true, contextWindowAsToolOutput: true },
    fixture: {
      maxRequests: 10,
      responses: [
        { usage: tbUsage(9500), output: [tbFunctionCall('remaining-call', 'get_context_remaining')] },
        { output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}

function tokenBudgetFallbackReminderScenario() {
  return {
    name: 'token-budget-fallback-reminder',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Cross reminder and fallback thresholds.',
    followup: 'Observe both notices.',
    coldResume: true,
    officialConfigArgs: [
      '-c', 'features.token_budget.enabled=true',
      '-c', 'features.token_budget.context_window_as_tool_output=true',
      '-c', 'features.token_budget.reminder_threshold_tokens=1000',
      '-c', 'features.token_budget.reminder_message_template="Reminder: {n_remaining} left"',
      '-c', 'features.token_budget.auto_compact_fallback_prompt="Save state now."',
      '-c', 'features.token_budget.auto_compact_fallback_buffer_tokens=4000',
      '-c', 'model_context_window=50000',
      '-c', 'model_auto_compact_token_limit=9000',
    ],
    modelConfig: { contextWindow: 50000, maxTokens: 1000 },
    codexCompactionConfig: { modelContextWindow: 50000, modelAutoCompactTokenLimit: 9000 },
    tokenBudget: {
      enabled: true,
      contextWindowAsToolOutput: true,
      reminderThresholdTokens: 1000,
      reminderMessageTemplate: 'Reminder: {n_remaining} left',
      autoCompactFallbackPrompt: 'Save state now.',
      autoCompactFallbackBufferTokens: 4000,
    },
    fixture: {
      maxRequests: 10,
      responses: [
        { usage: tbUsage(9500), output: [messageOutput('msg_first', 'FIRST-REPLY')] },
        { output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}


function goalBudgetLimitSteeringScenario() {
  return {
    name: 'goal-budget-limit-steering',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Create a budgeted goal and continue.',
    fixture: {
      maxRequests: 10,
      responses: [
        { output: [{ id: 'tsc_goal', type: 'tool_search_call', status: 'completed', call_id: 'call_ts_goal', execution: 'client', arguments: { query: 'goal budget token' } }] },
        { usage: tbUsage(0), output: [{ id: 'fc_create_goal', type: 'function_call', status: 'completed', call_id: 'call_create_goal', namespace: 'goals', name: 'create_goal', arguments: JSON.stringify({ objective: 'Finish the task', token_budget: 100 }) }] },
        { usage: tbUsage(200), output: [{ id: 'fc_models_goal', type: 'function_call', status: 'completed', call_id: 'call_models_goal', name: 'list_agent_models', arguments: '{}' }] },
        { output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}

function compactionManualScenario() {
  return {
    name: 'compaction-manual',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Reply with a long sentence.',
    followup: 'Now reply DONE.',
    dshFollowups: ['/compact', 'Now reply DONE.'],
    manualCompaction: true,
    officialConfigArgs: ['-c', 'model_auto_compact_token_limit=1000000'],
    fixture: {
      maxRequests: 10,
      responses: [
        { output: [messageOutput('msg_first', 'FIRST-REPLY')] },
        { output: [messageOutput('msg_summary', 'SUMMARY-OF-EARLIER-CONTEXT')] },
        { output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}

function withShadowCompactionHooks(base, name) {
  const hookBase = hooksTranscriptScenario()
  const command = hooksCommand('hooks/transcript-hook.mjs', 'transcript-log.jsonl')
  const events = ['SessionStart', 'PreCompact', 'PostCompact', 'SessionEnd']
  const hooks = {
    hooks: Object.fromEntries(events.map((event) => [event, [{ hooks: [{ type: 'command', command }] }]])),
  }
  return {
    ...base,
    name,
    bypassHookTrust: true,
    verifyCaptures: verifyShadowCompactionCaptures,
    captureFiles: ['transcript-log.jsonl'],
    codexHomeFiles: {
      ...(base.codexHomeFiles ?? {}),
      ...hookBase.codexHomeFiles,
      'hooks.json': JSON.stringify(hooks, null, 2),
    },
    trustedHookCommands: [
      { label: 'session_start', command },
      { label: 'pre_compact', command },
      { label: 'post_compact', command },
      { label: 'session_end', command },
    ],
  }
}

function shadowCompactionAutoScenario() {
  const base = compactionAutoScenario()
  const shortReply = {
    ...base.fixture.responses[0],
    output: [messageOutput('msg_first', 'FIRST-REPLY')],
  }
  return withShadowCompactionHooks({
    ...base,
    fixture: {
      ...base.fixture,
      responses: [shortReply, ...base.fixture.responses.slice(1)],
    },
  }, 'shadow-compaction-auto')
}

function shadowCompactionManualScenario() {
  return withShadowCompactionHooks(compactionManualScenario(), 'shadow-compaction-manual')
}

function shadowCompactionTokenBudgetScenario() {
  return withShadowCompactionHooks(tokenBudgetNewContextScenario(), 'shadow-compaction-token-budget')
}

function shadowCompactionPostTurnScenario() {
  return withShadowCompactionHooks(compactionPostTurnScenario(), 'shadow-compaction-post-turn')
}

function shadowCompactionMidTurnScenario() {
  return withShadowCompactionHooks(compactionMidTurnScenario(), 'shadow-compaction-mid-turn')
}

function shadowTokenBudgetAutoResetScenario() {
  return withShadowCompactionHooks(tokenBudgetAutoResetScenario(), 'shadow-token-budget-auto-reset')
}

function shadowCompactionCompHashChangeScenario() {
  return withShadowCompactionHooks(compactionCompHashChangeScenario(), 'shadow-compaction-comp-hash-change')
}

function shadowCompactionModelDownshiftScenario() {
  return withShadowCompactionHooks(compactionModelDownshiftScenario(), 'shadow-compaction-model-downshift')
}

function shadowTokenBudgetFallbackReminderScenario() {
  return {
    ...withShadowCompactionHooks(tokenBudgetFallbackReminderScenario(), 'shadow-token-budget-fallback-reminder'),
    verifyCaptures: verifyShadowTokenBudgetFallbackReminderCaptures,
  }
}

function shadowTokenBudgetToolOutputRolloverScenario() {
  return withShadowCompactionHooks(tokenBudgetToolOutputRolloverScenario(), 'shadow-token-budget-tool-output-rollover')
}


function shadowModelSwitchRliteScenario() {
  const base = modelSwitchRliteScenario()
  const hookBase = hooksTranscriptScenario()
  const command = hooksCommand('hooks/transcript-hook.mjs', 'transcript-log.jsonl')
  const events = ['SessionStart', 'UserPromptSubmit', 'PreModelRequest', 'PostModelRequest', 'Stop', 'SessionEnd']
  const hooks = {
    hooks: Object.fromEntries(events.map((event) => [event, [{ hooks: [{ type: 'command', command }] }]])),
  }
  return {
    ...base,
    name: 'shadow-model-switch-rlite',
    bypassHookTrust: true,
    verifyCaptures: verifyShadowModelSwitchCaptures,
    captureFiles: ['transcript-log.jsonl'],
    codexHomeFiles: {
      ...(base.codexHomeFiles ?? {}),
      ...hookBase.codexHomeFiles,
      'hooks.json': JSON.stringify(hooks, null, 2),
    },
  }
}

function shadowModelSwitchClassicScenario() {
  const base = modelSwitchClassicScenario()
  const hookBase = hooksTranscriptScenario()
  const command = hooksCommand('hooks/transcript-hook.mjs', 'transcript-log.jsonl')
  const events = ['SessionStart', 'UserPromptSubmit', 'PreModelRequest', 'PostModelRequest', 'Stop', 'SessionEnd']
  const hooks = {
    hooks: Object.fromEntries(events.map((event) => [event, [{ hooks: [{ type: 'command', command }] }]])),
  }
  return {
    ...base,
    name: 'shadow-model-switch-classic',
    bypassHookTrust: true,
    dshModelCatalogJson: true,
    verifyCaptures: verifyShadowClassicModelSwitchCaptures,
    captureFiles: ['transcript-log.jsonl'],
    codexHomeFiles: {
      ...(base.codexHomeFiles ?? {}),
      ...hookBase.codexHomeFiles,
      'hooks.json': JSON.stringify(hooks, null, 2),
    },
  }
}

const HEADER_TRANSPORT_EXEMPT = new Set(['accept-language', 'connection', 'sec-fetch-mode'])
const HEADER_FRAMING = new Set(['host', 'content-length'])
const HEADER_ID_FIELDS = new Set([
  'session-id',
  'thread-id',
  'x-client-request-id',
  'x-codex-window-id',
  'x-codex-parent-thread-id',
])

function lowerCaseHeaders(headers) {
  const out = {}
  if (headers === undefined || headers === null || typeof headers !== 'object') return out
  for (const [rawName, rawValue] of Object.entries(headers)) {
    const name = rawName.toLowerCase()
    const value = Array.isArray(rawValue) ? rawValue.join(', ') : String(rawValue ?? '')
    out[name] = out[name] === undefined ? value : `${out[name]}, ${value}`
  }
  return out
}

function canonicalizeHeaderValues(headers, placeholders, options = {}) {
  const lower = lowerCaseHeaders(headers)
  const out = {}
  for (const [name, rawValue] of Object.entries(lower)) {
    if (HEADER_TRANSPORT_EXEMPT.has(name) || HEADER_FRAMING.has(name)) continue
    let value = rawValue
    if (HEADER_ID_FIELDS.has(name)) {
      value = placeholderFor(value, placeholders)
    } else if (name === 'x-codex-turn-metadata') {
      let meta
      try { meta = JSON.parse(value) } catch { /* leave malformed for diff */ }
      if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
        value = canonicalizeTurnMetadata(meta, placeholders, options)
      }
    }
    // DSH requires adapter requests to append its attribution product token;
    // compare the Codex protocol portion while leaving host attribution intact.
    if (name === 'user-agent') {
      const attributionAt = value.indexOf(' deepseek-harness/')
      if (attributionAt >= 0) value = value.slice(0, attributionAt)
    }
    out[name] = value
  }
  return out
}

function validateHeaderFraming(headers, body, label) {
  const lower = lowerCaseHeaders(headers)
  const errors = []
  if (lower.host === undefined || lower.host.length === 0) errors.push(`${label}: missing host header`)
  const expectedLength = Buffer.byteLength(JSON.stringify(body))
  if (lower['content-length'] === undefined) {
    errors.push(`${label}: missing content-length header`)
  } else if (Number(lower['content-length']) !== expectedLength) {
    errors.push(`${label}: content-length ${lower['content-length']} does not match serialized body byte length ${expectedLength}`)
  }
  return errors
}

function validateHeaderRelations(headers, body, label) {
  const lower = lowerCaseHeaders(headers)
  const cm = body?.client_metadata
  const errors = []
  if (cm && typeof cm === 'object') {
    const expectedHeaders = [
      ['originator', cm.originator],
      ['session-id', cm.session_id],
      ['thread-id', cm.thread_id],
      ['x-client-request-id', cm.thread_id],
      ['x-codex-window-id', cm['x-codex-window-id']],
      ['x-codex-turn-metadata', cm['x-codex-turn-metadata']],
      ['x-codex-parent-thread-id', cm['x-codex-parent-thread-id']],
      ['x-openai-subagent', cm['x-openai-subagent']],
    ]
    for (const [name, expected] of expectedHeaders) {
      if (expected === undefined) continue
      if (lower[name] !== String(expected)) {
        const actualText = lower[name] === undefined ? '<missing>' : JSON.stringify(String(lower[name]).slice(0, 200))
        const expectedText = JSON.stringify(String(expected).slice(0, 200))
        errors.push(`${label}: header ${name} does not match body client_metadata (${actualText} != ${expectedText})`)
      }
    }
    for (const name of ['x-codex-parent-thread-id', 'x-openai-subagent']) {
      if (lower[name] !== undefined && cm[name] === undefined) {
        errors.push(`${label}: header ${name} is present without a matching body client_metadata field`)
      }
    }
    if (lower['x-codex-installation-id'] !== undefined
      && cm['x-codex-installation-id'] !== undefined
      && lower['x-codex-installation-id'] !== cm['x-codex-installation-id']) {
      errors.push(`${label}: header x-codex-installation-id does not match body client_metadata`)
    }
  }
  return errors
}

function formatDiffValue(path, value) {
  if (path.startsWith('headers.')) {
    if (path === 'headers.authorization' || path.startsWith('headers.authorization.')) {
      return value === undefined ? '<missing>' : '[REDACTED]'
    }
    return value === undefined ? '<missing>' : JSON.stringify(value)
  }
  return JSON.stringify(value)
}

function redactHeadersForDump(headers) {
  const sensitive = new Set(['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key'])
  const out = {}
  if (headers === undefined || headers === null || typeof headers !== 'object') return out
  for (const [name, value] of Object.entries(headers)) {
    out[name] = sensitive.has(name.toLowerCase()) ? '[REDACTED]' : value
  }
  return out
}

function diffKeyOrder(a, b, path, out) {
  if (a === b) return
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return
    const n = Math.max(a.length, b.length)
    for (let i = 0; i < n; i += 1) {
      if (a[i] !== undefined && b[i] !== undefined) diffKeyOrder(a[i], b[i], `${path}[${i}]`, out)
    }
    return
  }
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  // Official Codex serializes client_metadata from a Rust HashMap, so its
  // top-level key order changes on every request; all other object orders are
  // stable serde struct/BTreeMap order.
  const skip = path === 'client_metadata'
  if (!skip && (aKeys.length !== bKeys.length || aKeys.some((key, index) => key !== bKeys[index]))) {
    out.push({ path: path || '<root>', golden: aKeys, actual: bKeys })
  }
  for (const key of new Set([...aKeys, ...bKeys])) {
    if (Object.hasOwn(a, key) && Object.hasOwn(b, key)) {
      diffKeyOrder(a[key], b[key], path ? `${path}.${key}` : key, out)
    }
  }
}

function rawMetadataToken(rawBody) {
  const match = /"x-codex-turn-metadata":("(?:[^"\\]|\\.)*")/.exec(rawBody)
  return match?.[1]
}

function normalizeMetadataRawToken(token, options = {}) {
  if (typeof token !== 'string') return token
  let normalized = token
    .replace(/codex-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/turn_started_at_unix_ms\\":\d+/g, 'turn_started_at_unix_ms\\":<ms>')
  if (options.resumeKind === 'warm' && options.side === 'official' && options.requestIndex > 0) {
    normalized = normalized.replace(
      /history_initialization\\":\\"cold_resume\\"/g,
      'history_initialization\\":\\"new\\"',
    )
  }
  return normalized
}

function assertRuntimeFormats(bodies, label) {
  for (let requestIndex = 0; requestIndex < bodies.length; requestIndex += 1) {
    const body = bodies[requestIndex]
    const runningIds = []
    const input = Array.isArray(body?.input) ? body.input : []
    for (const item of input) {
      const texts = []
      if (item && typeof item.output === 'string') texts.push(item.output)
      if (item && Array.isArray(item.output)) {
        for (const part of item.output) {
          if (part && typeof part.text === 'string') texts.push(part.text)
        }
      }
      if (item && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part && typeof part.text === 'string') texts.push(part.text)
        }
      }
      for (const text of texts) {
        for (const match of text.matchAll(/Chunk ID: ([^\n]+)/g)) {
          if (!/^[0-9a-f]{6}$/.test(match[1])) {
            fail(`${label} request ${requestIndex + 1}: bad Chunk ID format ${JSON.stringify(match[1])}`)
          }
        }
        if (text.includes('Chunk ID: ')) {
          for (const match of text.matchAll(/Wall time: ([0-9.]+) seconds/g)) {
            if (!/^\d+\.\d{4}$/.test(match[1])) {
              fail(`${label} request ${requestIndex + 1}: bad exec Wall time format ${JSON.stringify(match[1])}`)
            }
          }
        }
        for (const match of text.matchAll(/Original token count: (\d+)/g)) {
          if (!/^\d+$/.test(match[1])) {
            fail(`${label} request ${requestIndex + 1}: bad token count ${JSON.stringify(match[1])}`)
          }
        }
        for (const match of text.matchAll(/Process running with session ID (\d+)/g)) {
          const id = Number(match[1])
          if (!Number.isInteger(id) || id < 1000 || id > 99999 || String(id) !== match[1]) {
            fail(`${label} request ${requestIndex + 1}: bad session ID format ${JSON.stringify(match[1])}`)
          }
          runningIds.push(id)
        }
        for (const match of text.matchAll(/<command_sessions>([\s\S]*?)<\/command_sessions>/g)) {
          for (const segment of match[1].split(' | ')) {
            const prefix = segment.startsWith('running ')
              ? 'running '
              : segment.startsWith('exited; poll to collect ')
                ? 'exited; poll to collect '
                : undefined
            if (prefix === undefined) continue
            const ids = (segment.slice(prefix.length).match(/\b\d+\b/g) ?? []).map(Number)
            for (let i = 1; i < ids.length; i += 1) {
              if (ids[i] <= ids[i - 1]) {
                fail(`${label} request ${requestIndex + 1}: command_sessions not sorted numerically: ${match[0]}`)
              }
            }
          }
        }
      }
      if (item?.type === 'function_call' && item.name === 'write_stdin') {
        let parsed
        try {
          parsed = JSON.parse(item.arguments)
        } catch {
          fail(`${label} request ${requestIndex + 1}: non-JSON write_stdin arguments ${JSON.stringify(item.arguments)}`)
        }
        if (typeof parsed.session_id !== 'number' || !Number.isInteger(parsed.session_id)) {
          fail(`${label} request ${requestIndex + 1}: write_stdin session_id is not an integer: ${JSON.stringify(parsed.session_id)}`)
        }
        // Valid unified-exec session IDs are 1000..99999; out-of-range IDs are
        // intentional invalid-input fixtures (e.g. the edge scenario's 999999)
        // that must be allowed to reach the tool and produce an error output.
        if (parsed.session_id !== 0 && parsed.session_id >= 1000 && parsed.session_id <= 99999 && !runningIds.includes(parsed.session_id)) {
          fail(`${label} request ${requestIndex + 1}: write_stdin targets ${parsed.session_id} without a prior running output (${runningIds.join(',')})`)
        }
      }
    }
  }
}

async function writeOfficialCatalogCompHash(path, compHash) {
  const fixture = JSON.parse(readFileSync(join(root, 'scripts/fixtures/models-catalog-gpt-5.5.json'), 'utf8'))
  const instructions = readFileSync(join(root, 'assets/gpt-5.5/instructions.md'), 'utf8')
  for (const model of fixture.models ?? []) {
    model.comp_hash = compHash
    model.model_messages ??= {}
    model.model_messages.instructions_template = instructions
  }
  await writeFile(path, JSON.stringify(fixture))
}

async function runOfficialManualCompaction({ officialBin, workspace, env, providerConfig, model, prompt, followup, timeoutMs, onSpawn }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(officialBin, ['app-server', '--stdio', ...providerConfig], {
      cwd: workspace,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: !IS_WINDOWS,
    })
    activeResources.child = child
    onSpawn?.(child)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdin.on('error', () => { /* child exited while replying to a server request */ })
    let stderr = ''
    child.stderr.on('data', (chunk) => { stderr += chunk })
    const rl = createInterface({ input: child.stdout })
    const pending = new Map()
    const notifications = []
    let nextId = 1
    let settled = false
    const rejectPending = (error) => {
      for (const waiter of pending.values()) waiter.reject(error)
      pending.clear()
    }
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(watchdog)
      try { rl.close() } catch { /* ignore */ }
      killProcessTree(child, 'SIGKILL')
      reapProcessGroup(child)
      if (activeResources.child === child) activeResources.child = undefined
      fn(value)
    }
    const watchdog = setTimeout(() => {
      finish(rejectPromise, new Error(`official app-server compaction timed out after ${timeoutMs}ms\n${stderr}`))
    }, timeoutMs)
    child.once('error', (error) => {
      finish(rejectPromise, new Error(`failed to spawn official app-server: ${error.message}`))
    })
    child.once('exit', (code, signal) => {
      rejectPending(new Error(`official app-server exited before completing compaction (code=${code}, signal=${signal ?? 'none'})\n${stderr}`))
    })
    rl.on('line', (line) => {
      let frame
      try { frame = JSON.parse(line) } catch { return }
      if (frame.id !== undefined && frame.method !== undefined) {
        try {
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: {} })}\n`)
        } catch { /* ignore */ }
        return
      }
      if (frame.id !== undefined) {
        const waiter = pending.get(frame.id)
        if (waiter !== undefined) {
          pending.delete(frame.id)
          if (frame.error) waiter.reject(new Error(JSON.stringify(frame.error)))
          else waiter.resolve(frame.result)
        }
        return
      }
      if (typeof frame.method === 'string') notifications.push(frame)
    })
    const send = (method, params) => new Promise((resolve, reject) => {
      const id = nextId++
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`official app-server ${method} timed out\n${stderr}`))
      }, 30000)
      pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value) },
        reject: (error) => { clearTimeout(timer); reject(error) },
      })
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      } catch (error) {
        clearTimeout(timer)
        pending.delete(id)
        reject(error)
      }
    })
    const waitNotification = async (predicate, label) => {
      const start = Date.now()
      while (Date.now() - start < 30000) {
        for (const notification of notifications) {
          if (predicate(notification)) return notification
        }
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      throw new Error(`official app-server timed out waiting for ${label}\n${stderr}`)
    }
    ;(async () => {
      try {
        await send('initialize', { clientInfo: { name: 'codex_exec', version: '0.179.0' } })
        const threadResult = await send('thread/start', {
          model,
          cwd: workspace,
          approvalPolicy: 'on-request',
          threadSource: 'user',
        })
        const threadId = threadResult?.thread?.id
        if (typeof threadId !== 'string' || threadId.length === 0) fail('official app-server thread/start returned no thread id')
        const firstTurn = await send('turn/start', {
          threadId,
          turnTrigger: 'exec',
          input: [{ type: 'text', text: prompt }],
        })
        const firstTurnId = firstTurn?.turn?.id
        await waitNotification((n) => n.method === 'turn/completed' && n.params?.turn?.id === firstTurnId, 'first turn completion')
        await send('thread/compact/start', { threadId })
        await waitNotification((n) => n.method === 'turn/completed' && n.params?.turn?.id !== firstTurnId, 'manual compaction completion')
        const secondTurn = await send('turn/start', {
          threadId,
          turnTrigger: 'exec',
          input: [{ type: 'text', text: followup }],
        })
        await waitNotification((n) => n.method === 'turn/completed' && n.params?.turn?.id === secondTurn?.turn?.id, 'post-compaction turn completion')
        finish(resolvePromise, undefined)
      } catch (error) {
        finish(rejectPromise, error)
      }
    })()
  })
}

async function runOfficialAppServerAsyncAnswer({ officialBin, workspace, env, providerConfig, model, prompt, answerText, waitForRequests, gateway, timeoutMs, onSpawn }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(officialBin, ['app-server', '--stdio', ...providerConfig], {
      cwd: workspace,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: !IS_WINDOWS,
    })
    activeResources.child = child
    onSpawn?.(child)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdin.on('error', () => { /* child exited while replying to a server request */ })
    let stderr = ''
    child.stderr.on('data', (chunk) => { stderr += chunk })
    const rl = createInterface({ input: child.stdout })
    const pending = new Map()
    const notifications = []
    let nextId = 1
    let settled = false
    const rejectPending = (error) => {
      for (const waiter of pending.values()) waiter.reject(error)
      pending.clear()
    }
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(watchdog)
      try { rl.close() } catch { /* ignore */ }
      killProcessTree(child, 'SIGKILL')
      reapProcessGroup(child)
      if (activeResources.child === child) activeResources.child = undefined
      fn(value)
    }
    const watchdog = setTimeout(() => {
      finish(rejectPromise, new Error(`official app-server async answer timed out after ${timeoutMs}ms\n${stderr}`))
    }, timeoutMs)
    child.once('error', (error) => {
      finish(rejectPromise, new Error(`failed to spawn official app-server: ${error.message}`))
    })
    child.once('exit', (code, signal) => {
      rejectPending(new Error(`official app-server exited before answering async question (code=${code}, signal=${signal ?? 'none'})\n${stderr}`))
    })
    rl.on('line', (line) => {
      let frame
      try { frame = JSON.parse(line) } catch { return }
      if (frame.id !== undefined && frame.method !== undefined) {
        try {
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: {} })}\n`)
        } catch { /* ignore */ }
        return
      }
      if (frame.id !== undefined) {
        const waiter = pending.get(frame.id)
        if (waiter !== undefined) {
          pending.delete(frame.id)
          if (frame.error) waiter.reject(new Error(JSON.stringify(frame.error)))
          else waiter.resolve(frame.result)
        }
        return
      }
      if (typeof frame.method === 'string') notifications.push(frame)
    })
    const send = (method, params) => new Promise((resolve, reject) => {
      const id = nextId++
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`official app-server ${method} timed out\n${stderr}`))
      }, 30000)
      pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value) },
        reject: (error) => { clearTimeout(timer); reject(error) },
      })
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      } catch (error) {
        clearTimeout(timer)
        pending.delete(id)
        reject(error)
      }
    })
    const waitNotification = async (predicate, label) => {
      const start = Date.now()
      while (Date.now() - start < 30000) {
        for (const notification of notifications) {
          if (predicate(notification)) return notification
        }
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      throw new Error(`official app-server timed out waiting for ${label}\n${stderr}`)
    }
    ;(async () => {
      try {
        await send('initialize', { clientInfo: { name: 'codex_exec', version: '0.179.0' } })
        const threadResult = await send('thread/start', {
          model,
          cwd: workspace,
          approvalPolicy: 'never',
          threadSource: 'user',
        })
        const threadId = threadResult?.thread?.id
        if (typeof threadId !== 'string' || threadId.length === 0) fail('official app-server thread/start returned no thread id')
        const turn = await send('turn/start', {
          threadId,
          turnTrigger: 'exec',
          input: [{ type: 'text', text: prompt }],
        })
        const turnId = turn?.turn?.id
        if (typeof turnId !== 'string' || turnId.length === 0) fail('official app-server turn/start returned no turn id')
        const desired = Number.isInteger(waitForRequests) && waitForRequests > 0 ? waitForRequests : 2
        const started = Date.now()
        while (gateway.requests.length < desired) {
          if (Date.now() - started > 15000) throw new Error(`official app-server timed out waiting for ${desired} model requests (got ${gateway.requests.length})\n${stderr}`)
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
        await send('turn/steer', {
          threadId,
          expectedTurnId: turnId,
          input: [{ type: 'text', text: answerText }],
        })
        await waitNotification((notification) => notification.method === 'turn/completed' && notification.params?.turn?.id === turnId, 'answered async turn completion')
        finish(resolvePromise, undefined)
      } catch (error) {
        finish(rejectPromise, error)
      }
    })()
  })
}

async function runScenario(scenario, { keep, dump, rawDump, strictKeyOrder } = {}) {
  const {
    name: scenarioName,
    model,
    resumeModel,
    effort,
    prompt,
    followup,
    coldResume = false,
    coldResumeFromRequest,
    dshCleanCodexHome = false,
    fixture,
    files,
    images,
    followupImages,
    workspaceTextFiles,
    codexHomeFiles,
    homeTextFiles,
    hostEnv,
    directories,
    modes,
    symlinks,
    gitInit,
    sandbox = 'read-only',
    gitWorkspace,
    compactionConfig,
    codexCompactionConfig,
    modelConfig,
    tokenBudget,
    updatePlanEnabled,
    officialConfigArgs,
    officialAppServerAsyncAnswer,
    compareAsyncAnswerTail = false,
    review,
    reviewModel,
    officialReviewArgs,
    omitDshEffort = false,
    manualCompaction,
    dshPrompt,
    dshFollowups,
    normalizeColdResume,
    bypassHookTrust = false,
    hookStates,
    hooksEnvMode,
    hookConfig,
    captureFiles,
    usePrompt,
    additionalWritableRoots,
    mcpServers,
    officialEnable,
    hostSkillsRead,
    pathlessHostSkills,
    codeModeAllToolsSchema,
    pluginsEnabled,
    trustProject,
    officialTrustOnly,
    officialCatalogCompHashChange,
    resumeCodexCompactionConfig,
    expectCommandFailure = false,
    trustedHookCommands,
  } = scenario
  const scenarioCwd = scenario.cwd
  const workRoot = await createIsolatedWorkRoot('codex-official-parity-')
  activeResources.workRoot = workRoot
  activeResources.keep = keep === true
  let activeChild
  let gateway
  const officialCommandResults = []
  const dshCommandResults = []
  try {
    const officialBin = resolveOfficialBinary(workRoot)
    const runOfficialCommand = async (args, options) => {
      const result = await runCommand(officialBin, args, { ...options, allowFailure: expectCommandFailure })
      officialCommandResults.push(result)
      return result
    }
    const home = join(workRoot, 'home')
    const codexHome = join(workRoot, 'codex-home')
    const dshHome = join(workRoot, 'dsh-home')
    const workspace = join(workRoot, 'workspace')
    const tmpDir = join(workRoot, 'tmp')
    const runCwd = scenarioCwd === undefined ? workspace : join(workspace, scenarioCwd)
    const resolvedAdditionalWritableRoots = (additionalWritableRoots ?? [])
      .map((root) => resolve(workspace, root))
    await Promise.all([
      mkdir(home, { recursive: true }),
      mkdir(codexHome, { recursive: true }),
      mkdir(dshHome, { recursive: true }),
      mkdir(workspace, { recursive: true }),
      mkdir(runCwd, { recursive: true }),
      mkdir(tmpDir, { recursive: true }),
    ])
    const pathContext = { home, codexHome, dshHome, workspace }
    const resolvedMcpServers = resolveMcpServers(mcpServers, pathContext)
    const resolvedWorkspaceTextFiles = resolveTextPlaceholders(workspaceTextFiles, pathContext)
    const resolvedCodexHomeFiles = resolveTextPlaceholders(codexHomeFiles, pathContext)
    const resolvedHomeTextFiles = resolveTextPlaceholders(homeTextFiles, pathContext)
    const resolvedImages = resolveScenarioImages(images, pathContext)
    const resolvedFollowupImages = resolveScenarioImages(followupImages, pathContext)
    await prepareWorkspace(workspace, { files, workspaceTextFiles: resolvedWorkspaceTextFiles, directories, modes, symlinks, gitInit, home })
    await prepareTextFiles(codexHome, resolvedCodexHomeFiles)
    if (Array.isArray(trustedHookCommands) && trustedHookCommands.length > 0) {
      const configPath = join(codexHome, 'config.toml')
      const existingConfig = existsSync(configPath) ? await readFile(configPath, 'utf8') : ''
      const trustedLines = []
      for (const { label, command } of trustedHookCommands) {
        const resolvedCommand = resolvePlaceholderString(command, pathContext)
        const trustedHash = officialCommandHookHash(label, resolvedCommand)
        trustedLines.push(
          `[hooks.state.${JSON.stringify(`${join(codexHome, 'hooks.json')}:${label}:0:0`)}]`,
          `trusted_hash = ${JSON.stringify(trustedHash)}`,
          '',
        )
      }
      await writeFile(configPath, `${existingConfig.trimEnd()}${existingConfig.trim().length > 0 ? '\n\n' : ''}${trustedLines.join('\n')}`)
    }
    await prepareTextFiles(home, resolvedHomeTextFiles)
    const repoRefs = await prepareGitWorkspace(workspace, gitWorkspace, home)
    const resolveReviewValue = (value) => (typeof value === 'function' ? value(repoRefs ?? {}) : value)

    // 1. Official Codex CLI against the mock gateway. This also installs the
    // official system skills and installation_id into the shared CODEX_HOME.
    gateway = await startMockGateway({ fixture, includeRaw: rawDump !== undefined || strictKeyOrder === true })
    activeResources.gateway = gateway
    const officialEnv = buildBaseEnv({ home, codexHome, dshHome: join(workRoot, 'official-dsh-home'), modal: undefined, tmpDir, envOverrides: hostEnv })
    let officialCatalogPath
    if (officialCatalogCompHashChange !== undefined) {
      officialCatalogPath = join(workRoot, 'models-catalog.json')
      await writeOfficialCatalogCompHash(officialCatalogPath, officialCatalogCompHashChange.initial)
    }
    const providerConfig = [
      ...(pluginsEnabled === true ? [] : ['-c', 'features.plugins=false']),
      ...(officialCatalogPath === undefined
        ? []
        : ['-c', `model_catalog_json=${JSON.stringify(officialCatalogPath)}`]),
      '-c', 'model_provider="mock"',
      '-c', 'model_providers.mock.name="Mock"',
      '-c', `model_providers.mock.base_url="${gateway.url}/v1"`,
      '-c', 'model_providers.mock.env_key="MOCK_API_KEY"',
      '-c', 'model_providers.mock.wire_api="responses"',
      ...(effort !== undefined ? ['-c', `model_reasoning_effort="${effort}"`] : []),
      ...(Array.isArray(officialConfigArgs) ? officialConfigArgs : []),
      ...(reviewModel !== undefined ? ['-c', `review_model=${JSON.stringify(reviewModel)}`] : []),
      ...resolvedMcpServers.flatMap((server) => [
        '-c', `mcp_servers.${server.name}.command=${JSON.stringify(server.command)}`,
        '-c', `mcp_servers.${server.name}.args=[${(server.args ?? []).map((arg) => JSON.stringify(arg)).join(', ')}]`,
      ]),
    ]
    if (officialAppServerAsyncAnswer !== undefined) {
      const answerText = resolveReviewValue(officialAppServerAsyncAnswer.answerText) ?? officialAppServerAsyncAnswer.answerText
      await runOfficialAppServerAsyncAnswer({
        officialBin,
        workspace: runCwd,
        env: officialEnv,
        providerConfig,
        model,
        prompt,
        answerText,
        waitForRequests: officialAppServerAsyncAnswer.waitForRequests,
        gateway,
        timeoutMs: 120000,
        onSpawn: (child) => { activeChild = child },
      })
      activeChild = undefined
    } else if (manualCompaction) {
      await runOfficialManualCompaction({
        officialBin,
        workspace: runCwd,
        env: officialEnv,
        providerConfig,
        model,
        prompt,
        followup,
        timeoutMs: 120000,
        onSpawn: (child) => { activeChild = child },
      })
      activeChild = undefined
    } else if (review) {
      const reviewArgs = resolveReviewValue(officialReviewArgs ?? ['--uncommitted'])
      const officialArgs = [
        'exec', 'review', '--skip-git-repo-check', '-m', model,
        ...providerConfig, ...reviewArgs,
      ]
      await runOfficialCommand(officialArgs, {
        cwd: runCwd,
        env: officialEnv,
        timeoutMs: 120000,
        onSpawn: (child) => { activeChild = child },
      })
      activeChild = undefined
    } else {
      const officialImageArgs = resolvedImages.flatMap((image) => ['-i', image.arg])
      const officialArgs = [
        'exec', '--skip-git-repo-check', '-C', runCwd, '-m', model, '-s', sandbox,
        ...resolvedAdditionalWritableRoots.flatMap((root) => ['--add-dir', root]),
        ...(Array.isArray(officialEnable) ? officialEnable.flatMap((feature) => ['--enable', feature]) : []),
        ...(bypassHookTrust ? ['--dangerously-bypass-hook-trust'] : []),
        ...(trustProject === true || officialTrustOnly === true ? ['--trust'] : []),
        ...providerConfig,
        ...officialImageArgs,
        ...(officialImageArgs.length > 0 ? ['--'] : []),
        prompt,
      ]
      const officialRunResult = await runOfficialCommand(officialArgs, {
        cwd: runCwd,
        env: officialEnv,
        timeoutMs: 120000,
        onSpawn: (child) => { activeChild = child },
      })
      activeChild = undefined
      if (followup !== undefined && officialRunResult?.failed !== true) {
        if (officialCatalogPath !== undefined) {
          await writeOfficialCatalogCompHash(officialCatalogPath, officialCatalogCompHashChange.resumed)
        }
        await runOfficialCommand([
          'exec', 'resume', '--last', '--skip-git-repo-check', '-m', resumeModel ?? model,
          ...(bypassHookTrust ? ['--dangerously-bypass-hook-trust'] : []),
          ...providerConfig,
          ...resolvedFollowupImages.flatMap((image) => ['-i', image.arg]),
          ...(resolvedFollowupImages.length > 0 ? ['--'] : []),
          followup,
        ], {
          cwd: runCwd,
          env: officialEnv,
          timeoutMs: 120000,
          onSpawn: (child) => { activeChild = child },
        })
        activeChild = undefined
      }
    }
    const officialRequests = gateway.requests.map((record) => ({ headers: record.headers, body: record.body, rawBody: record.rawBody }))
    const officialBodies = officialRequests.map((record) => record.body)
    const officialHeaders = officialRequests.map((record) => record.headers)
    const officialRawBodies = officialRequests.map((record) => record.rawBody)
    if (officialBodies.length === 0) fail('official CLI produced no captured request')
    const officialCaptures = await captureWorkspaceFiles(workspace, captureFiles)
    await gateway.close()
    gateway = undefined
    activeResources.gateway = undefined
    if (gitWorkspace !== undefined) {
      await resetGitWorkspace(workspace, gitWorkspace, home, { files, workspaceTextFiles: resolvedWorkspaceTextFiles, directories, modes, symlinks, gitInit })
      await mkdir(runCwd, { recursive: true })
    } else {
      await rm(workspace, { recursive: true, force: true })
      await mkdir(workspace, { recursive: true })
      await mkdir(runCwd, { recursive: true })
      await prepareWorkspace(workspace, { files, workspaceTextFiles: resolvedWorkspaceTextFiles, directories, modes, symlinks, gitInit, home })
    }
    if (dshCleanCodexHome) {
      // Recreate a clean CODEX_HOME for DSH (keeping only the shared
      // installation_id so parity canonicalization need not special-case it).
      // The official run's system skills, sessions, and state are removed.
      let installationId
      try { installationId = await readFile(join(codexHome, 'installation_id'), 'utf8') } catch { installationId = undefined }
      await rm(codexHome, { recursive: true, force: true })
      await mkdir(codexHome, { recursive: true })
      if (installationId !== undefined) await writeFile(join(codexHome, 'installation_id'), installationId)
      await prepareTextFiles(codexHome, codexHomeFiles)
      if (existsSync(join(codexHome, 'skills', '.system'))) fail('clean CODEX_HOME for DSH unexpectedly contains system skills')
    }

    // 2. DSH Codex Replica against an identical gateway/fixture/environment.
    if (scenario.dshModelCatalogJson === true && officialCatalogPath !== undefined) {
      const configPath = join(codexHome, 'config.toml')
      const existingConfig = existsSync(configPath) ? await readFile(configPath, 'utf8') : ''
      if (!existingConfig.includes('model_catalog_json')) {
        const nextConfig = `${existingConfig.trimEnd()}${existingConfig.trim().length > 0 ? '\n' : ''}model_catalog_json = ${JSON.stringify(officialCatalogPath)}\n`
        await writeFile(configPath, nextConfig)
      }
    }
    const profile = join(dshHome, 'profiles', 'codesdk')
    await prepareProfileDirectory({ profileDir: profile, root })
    await verifyProfileResolution({ profileDir: profile, root })
    gateway = await startMockGateway({ fixture, includeRaw: rawDump !== undefined || strictKeyOrder === true })
    activeResources.gateway = gateway
    const resolvedEffort = effort ?? parityDefaultEffort(model)
    const dshEffort = omitDshEffort ? undefined : resolvedEffort
    const dshPatchInput = {
      gatewayUrl: gateway.url,
      model,
      resumeModel,
      effort: dshEffort,
      compactionConfig,
      codexCompactionConfig,
      modelConfig,
      tokenBudget,
      updatePlanEnabled,
      reviewModel,
      bypassHookTrust,
      hookStates,
      hooksEnvMode,
      hookConfig,
      additionalWritableRoots: resolvedAdditionalWritableRoots,
      mcpServers: resolvedMcpServers,
      codexHome,
      ...(scenario.dshModelCatalogJson === true && officialCatalogPath !== undefined
        ? { modelCatalogJson: officialCatalogPath }
        : {}),
      hostSkillsRead,
      pathlessHostSkills,
      codeModeAllToolsSchema,
      trustProject,
    }
    await writeFile(join(profile, 'cordis.patch.yml'), dshPatch(dshPatchInput))
    const dshEnv = buildBaseEnv({ home, codexHome, dshHome, modal: sandbox, tmpDir, envOverrides: hostEnv })
    dshEnv.CODEX_SDK_PROFILE = 'codesdk'
    dshEnv.CODEX_SDK_CWD = runCwd
    dshEnv.CODEX_SDK_PROVIDER = 'codex-replica'
    dshEnv.CODEX_SDK_MODEL = model
    dshEnv.CODEX_SDK_EFFORT = dshEffort ?? ''
    dshEnv.CODEX_SDK_TIMEOUT_MS = '120000'
    dshEnv.CODEX_SDK_SETTLE_MS = '0'
    if (usePrompt === true) dshEnv.CODEX_SDK_USE_PROMPT = '1'
    const resolvedDshFollowups = dshFollowups ?? (followup !== undefined ? [followup] : [])
    if (!coldResume) {
      if (resolvedDshFollowups[0] !== undefined) dshEnv.CODEX_SDK_FOLLOWUP = resolvedDshFollowups[0]
      if (resolvedDshFollowups[1] !== undefined) dshEnv.CODEX_SDK_FOLLOWUP2 = resolvedDshFollowups[1]
    }
    if (resolvedImages.length > 0) {
      const contentBlocks = []
      for (const image of resolvedImages) {
        const bytes = await readFile(join(workspace, image.file))
        contentBlocks.push({
          type: 'image',
          data: bytes.toString('base64'),
          mimeType: image.mimeType ?? imageMimeType(bytes),
          name: image.name,
        })
      }
      contentBlocks.push({ type: 'text', text: prompt })
      const blocksFile = join(workRoot, 'sdk-content-blocks.json')
      await writeFile(blocksFile, JSON.stringify(contentBlocks))
      dshEnv.CODEX_SDK_CONTENT_BLOCKS_FILE = blocksFile
    }
    if (resolvedFollowupImages.length > 0 && followup !== undefined) {
      const contentBlocks = []
      for (const image of resolvedFollowupImages) {
        const bytes = await readFile(join(workspace, image.file))
        contentBlocks.push({
          type: 'image',
          data: bytes.toString('base64'),
          mimeType: image.mimeType ?? imageMimeType(bytes),
          name: image.name,
        })
      }
      contentBlocks.push({ type: 'text', text: resolvedDshFollowups[0] ?? followup })
      const blocksFile = join(workRoot, coldResume ? 'sdk-resume-content-blocks.json' : 'sdk-followup-content-blocks.json')
      await writeFile(blocksFile, JSON.stringify(contentBlocks))
      if (coldResume) {
        dshEnv.CODEX_SDK_RESUME_CONTENT_BLOCKS_FILE = blocksFile
      } else {
        dshEnv.CODEX_SDK_FOLLOWUP_CONTENT_BLOCKS_FILE = blocksFile
        delete dshEnv.CODEX_SDK_FOLLOWUP
      }
    }
    const runDshCommand = async (input, options) => {
      const result = await runCommand(process.execPath, [sdkDrive, input], { ...options, allowFailure: expectCommandFailure })
      dshCommandResults.push(result)
      return result
    }
    const dshInput = resolveReviewValue(dshPrompt) ?? prompt
    if (coldResume) {
      const sessionId = `codex-${randomUUID()}`
      const firstEnv = { ...dshEnv, CODEX_SDK_SESSION_ID: sessionId }
      const firstDshResult = await runDshCommand(dshInput, {
        cwd: runCwd,
        env: firstEnv,
        timeoutMs: 150000,
        onSpawn: (child) => { activeChild = child },
      })
      activeChild = undefined
      if (resumeCodexCompactionConfig !== undefined) {
        await writeFile(join(profile, 'cordis.patch.yml'), dshPatch({
          ...dshPatchInput,
          codexCompactionConfig: resumeCodexCompactionConfig,
        }))
      }
      const resumeEnv = { ...firstEnv, CODEX_SDK_RESUME: '1' }
      if (resumeModel !== undefined) resumeEnv.CODEX_SDK_MODEL = resumeModel
      if (firstDshResult?.failed !== true) {
        await runDshCommand(followup, {
          cwd: runCwd,
          env: resumeEnv,
          timeoutMs: 150000,
          onSpawn: (child) => { activeChild = child },
        })
        activeChild = undefined
      }
    } else {
      await runDshCommand(dshInput, {
        cwd: runCwd,
        env: dshEnv,
        timeoutMs: 150000,
        onSpawn: (child) => { activeChild = child },
      })
      activeChild = undefined
    }
    const dshRequests = gateway.requests.map((record) => ({ headers: record.headers, body: record.body, rawBody: record.rawBody }))
    const dshBodies = dshRequests.map((record) => record.body)
    const dshHeaders = dshRequests.map((record) => record.headers)
    const dshRawBodies = dshRequests.map((record) => record.rawBody)
    if (dshBodies.length === 0) fail('DSH replica produced no captured request')
    if (dshCleanCodexHome) {
      const dshMarkerPath = join(codexHome, 'skills', '.system', '.codex-system-skills.marker')
      if (!existsSync(dshMarkerPath)) fail('DSH clean CODEX_HOME did not install system skills marker')
      const dshMarker = readFileSync(dshMarkerPath, 'utf8').trim()
      if (dshMarker !== '1c4a52356a7ca1c0') fail(`DSH clean CODEX_HOME system skills marker mismatch: ${JSON.stringify(dshMarker)}`)
    }
    const dshCaptures = await captureWorkspaceFiles(workspace, captureFiles)
    await gateway.close()
    gateway = undefined
    activeResources.gateway = undefined
    const displayName = scenarioName ? `${model} (${scenarioName})` : model

    if (rawDump) {
      await mkdir(rawDump, { recursive: true })
      for (const [name, raws] of [['official', officialRawBodies], ['dsh', dshRawBodies]]) {
        for (let i = 0; i < raws.length; i += 1) {
          if (typeof raws[i] !== 'string') fail('raw request body was not captured')
          await writeFile(join(rawDump, `${model}.${name}.${i + 1}.raw.json`), raws[i])
        }
      }
    }

    if (dump) {
      const modelSlug = String(model).replace(/[^A-Za-z0-9._-]+/g, '_') || 'model'
      await mkdir(dirname(dump), { recursive: true })
      for (const [name, requests] of [['official', officialRequests], ['dsh', dshRequests]]) {
        for (let i = 0; i < requests.length; i += 1) {
          await writeFile(`${dump}.${modelSlug}.${name}.${i + 1}.json`, `${JSON.stringify(requests[i].body, null, 2)}\n`)
          await writeFile(`${dump}.${modelSlug}.${name}.${i + 1}.headers.json`, `${JSON.stringify(redactHeadersForDump(requests[i].headers), null, 2)}\n`)
        }
      }
      for (const [name, captures] of [['official', officialCaptures], ['dsh', dshCaptures]]) {
        for (const [file, content] of Object.entries(captures)) {
          if (content === null) continue
          const safe = file.replace(/[^A-Za-z0-9._-]/g, '_')
          await writeFile(`${dump}.${modelSlug}.${name}.capture.${safe}`, content)
        }
      }
    }

    if (typeof scenario.verifyCaptures === 'function') {
      scenario.verifyCaptures({
        official: officialCaptures,
        dsh: dshCaptures,
        fail,
        label: displayName,
        officialBodies,
        dshBodies,
      })
    }
    if (officialBodies.length !== dshBodies.length) {
      fail(`parity request count mismatch for ${displayName}: official=${officialBodies.length}, dsh=${dshBodies.length}`)
    }
    assertRuntimeFormats(officialBodies, 'official')
    assertRuntimeFormats(dshBodies, 'dsh')
    let totalDiffs = 0
    const officialState = createCanonicalState()
    const dshState = createCanonicalState()
    const warmResume = !coldResume && (normalizeColdResume === true || (followup !== undefined && manualCompaction !== true))
    const resumeKind = coldResume ? 'cold' : warmResume ? 'warm' : undefined
    const coldResumeStart = Number.isInteger(coldResumeFromRequest) && coldResumeFromRequest > 1 ? coldResumeFromRequest : 2
    const historyMapperFor = (requestIndex, side) => {
      if (resumeKind === undefined) return undefined
      return (value) => {
        if (scenario.followupRequestFrom !== undefined && requestIndex < scenario.followupRequestFrom) {
          return value
        }
        if (requestIndex === 0) {
          if (value !== 'new') {
            fail(`history_initialization mismatch for request 1 (${side}): expected "new", got ${JSON.stringify(value)}`)
          }
          return value
        }
        if (resumeKind === 'cold' && requestIndex + 1 < coldResumeStart) {
          if (value !== 'new') {
            fail(`pre-resume request ${requestIndex + 1} (${side}): expected history_initialization "new", got ${JSON.stringify(value)}`)
          }
          return value
        }
        if (resumeKind === 'cold') {
          if (value !== 'cold_resume') {
            fail(`cold-resume request ${requestIndex + 1} (${side}): expected history_initialization "cold_resume", got ${JSON.stringify(value)}`)
          }
          return value
        }
        if (side === 'official') {
          if (value !== 'cold_resume') {
            fail(`warm follow-up/compaction request ${requestIndex + 1} (official): expected history_initialization "cold_resume", got ${JSON.stringify(value)}`)
          }
          return 'warm-followup'
        }
        if (side === 'dsh') {
          if (value !== 'new') {
            fail(`warm follow-up/compaction request ${requestIndex + 1} (dsh): expected history_initialization "new", got ${JSON.stringify(value)}`)
          }
          return 'warm-followup'
        }
        return value
      }
    }
    const canonicalOptionsFor = (requestIndex, side) => ({
      side,
      opaqueItemIds: scenario.unorderedRequests === true || scenario.opaqueItemIds === true,
      historyInitialization: historyMapperFor(requestIndex, side),
      preserveNickname: scenario.preserveNickname === true,
    })
    let matchedDshIndices
    const canonicalOfficialBodies = []
    const canonicalDshBodies = []
    const canonicalOfficialHeaders = []
    const canonicalDshHeaders = []
    if (scenario.unorderedRequests === true) {
      // Parent and child requests are concurrent, so their arrival order at
      // the gateway is scheduler-dependent. Match each official request to an
      // unused DSH request with an independent placeholder state per request
      // (so arrival order cannot shift shared placeholder numbering), then
      // canonicalize both sides in the matched official order with shared
      // state to preserve cross-request identity correlation.
      const probeOfficial = officialBodies.map((body, index) => canonicalize(
        body,
        {
          side: 'official',
          opaqueItemIds: true,
          historyInitialization: historyMapperFor(index, 'official'),
          preserveNickname: scenario.preserveNickname === true,
        },
        createCanonicalState(),
      ))
      const probeDsh = dshBodies.map((body, index) => canonicalize(
        body,
        {
          side: 'dsh',
          opaqueItemIds: true,
          historyInitialization: historyMapperFor(index, 'dsh'),
          preserveNickname: scenario.preserveNickname === true,
        },
        createCanonicalState(),
      ))
      const used = new Set()
      matchedDshIndices = []
      for (let index = 0; index < probeOfficial.length; index += 1) {
        let matched = -1
        for (let candidate = 0; candidate < probeDsh.length; candidate += 1) {
          if (used.has(candidate)) continue
          const probe = []
          diffValues(probeOfficial[index], probeDsh[candidate], '', probe)
          if (probe.length === 0) { matched = candidate; break }
        }
        if (matched === -1) {
          let best = { candidate: -1, diffs: undefined }
          for (let candidate = 0; candidate < probeDsh.length; candidate += 1) {
            if (used.has(candidate)) continue
            const probe = []
            diffValues(probeOfficial[index], probeDsh[candidate], '', probe)
            if (best.diffs === undefined || probe.length < best.diffs.length) best = { candidate, diffs: probe }
          }
          if (best.candidate === -1) {
            best = {
              candidate: Math.max(0, Math.min(index, probeDsh.length - 1)),
              diffs: [{ path: '<request>', golden: 'official request', actual: '<no unused DSH request>' }],
            }
          }
          totalDiffs += best.diffs.length
          const lines = [`request ${index + 1}/${officialBodies.length} unmatched (${best.diffs.length} differences against DSH request ${best.candidate + 1}):`, ...best.diffs.slice(0, 40).map((d) => `- ${d.path}: ${JSON.stringify(d.golden)} != ${JSON.stringify(d.actual)}`)]
          if (best.diffs.length > 40) lines.push(`... ${best.diffs.length - 40} more`)
          fail(`parity mismatch for ${model}\n${lines.join('\n')}`)
        }
        matchedDshIndices.push(matched)
        used.add(matched)
      }
      for (let index = 0; index < officialBodies.length; index += 1) {
        const dshIndex = matchedDshIndices[index]
        canonicalOfficialBodies[index] = canonicalize(officialBodies[index], canonicalOptionsFor(index, 'official'), officialState)
        canonicalDshBodies[dshIndex] = canonicalize(dshBodies[dshIndex], canonicalOptionsFor(dshIndex, 'dsh'), dshState)
        canonicalOfficialHeaders[index] = canonicalizeHeaderValues(officialHeaders[index], officialState.placeholders, canonicalOptionsFor(index, 'official'))
        canonicalDshHeaders[dshIndex] = canonicalizeHeaderValues(dshHeaders[dshIndex], dshState.placeholders, canonicalOptionsFor(dshIndex, 'dsh'))
      }
    } else {
      for (let index = 0; index < officialBodies.length; index += 1) {
        canonicalOfficialBodies[index] = canonicalize(officialBodies[index], canonicalOptionsFor(index, 'official'), officialState)
        canonicalDshBodies[index] = canonicalize(dshBodies[index], canonicalOptionsFor(index, 'dsh'), dshState)
        canonicalOfficialHeaders[index] = canonicalizeHeaderValues(officialHeaders[index], officialState.placeholders, canonicalOptionsFor(index, 'official'))
        canonicalDshHeaders[index] = canonicalizeHeaderValues(dshHeaders[index], dshState.placeholders, canonicalOptionsFor(index, 'dsh'))
      }
    }
    const orderDiffsFor = (officialIndex, dshIndex) => {
      if (!strictKeyOrder) return []
      const orderDiffs = []
      diffKeyOrder(canonicalOfficialBodies[officialIndex], canonicalDshBodies[dshIndex], '', orderDiffs)
      const officialToken = rawMetadataToken(officialRawBodies[officialIndex] ?? '')
      const dshToken = rawMetadataToken(dshRawBodies[dshIndex] ?? '')
      if (officialToken === undefined || dshToken === undefined) {
        orderDiffs.push({
          path: 'client_metadata.x-codex-turn-metadata (raw)',
          golden: officialToken,
          actual: dshToken,
        })
      } else {
        const expectedToken = normalizeMetadataRawToken(officialToken, { side: 'official', requestIndex: officialIndex, resumeKind })
        const actualToken = normalizeMetadataRawToken(dshToken, { side: 'dsh', requestIndex: dshIndex, resumeKind })
        if (expectedToken !== actualToken) {
          orderDiffs.push({
            path: 'client_metadata.x-codex-turn-metadata (raw)',
            golden: expectedToken,
            actual: actualToken,
          })
        }
      }
      return orderDiffs
    }
    const comparePair = (officialIndex, dshIndex) => {
      if (compareAsyncAnswerTail) {
        if (officialIndex === 0) return { diffs: [], contractErrors: [], orderDiffs: [] }
        const tailOf = (body) => {
          const input = Array.isArray(body?.input) ? body.input : []
          const startIndex = input.findIndex((item) => item?.type === 'function_call' && item?.name === 'request_user_input_async')
          return startIndex === -1 ? undefined : input.slice(startIndex)
        }
        const officialTail = tailOf(officialBodies[officialIndex])
        const dshTail = tailOf(dshBodies[dshIndex])
        if (officialTail === undefined || dshTail === undefined) {
          return {
            diffs: [{ path: 'input', golden: officialTail, actual: dshTail }],
            contractErrors: [],
            orderDiffs: [],
          }
        }
        const golden = canonicalize({ ...officialBodies[officialIndex], input: officialTail }, { side: 'official', opaqueItemIds: true }, createCanonicalState()).input
        const actual = canonicalize({ ...dshBodies[dshIndex], input: dshTail }, { side: 'dsh', opaqueItemIds: true }, createCanonicalState()).input
        const diffs = []
        diffValues(golden, actual, 'input', diffs)
        return { diffs, contractErrors: [], orderDiffs: [] }
      }
      const diffs = []
      diffValues(canonicalOfficialBodies[officialIndex], canonicalDshBodies[dshIndex], '', diffs)
      diffValues(canonicalOfficialHeaders[officialIndex], canonicalDshHeaders[dshIndex], 'headers', diffs)
      const contractErrors = [
        ...validateHeaderFraming(officialHeaders[officialIndex], officialBodies[officialIndex], 'official'),
        ...validateHeaderFraming(dshHeaders[dshIndex], dshBodies[dshIndex], 'dsh'),
        ...validateHeaderRelations(officialHeaders[officialIndex], officialBodies[officialIndex], 'official'),
        ...validateHeaderRelations(dshHeaders[dshIndex], dshBodies[dshIndex], 'dsh'),
      ]
      const orderDiffs = orderDiffsFor(officialIndex, dshIndex)
      return { diffs, contractErrors, orderDiffs }
    }
    if (scenario.unorderedRequests === true) {
      // Parent and child requests are issued concurrently; their arrival order
      // at the gateway is scheduler-dependent on both CLIs. Requests were
      // already matched by body above; compare each official request against
      // its matched DSH request with shared-state canonicalization.
      for (let index = 0; index < officialBodies.length; index += 1) {
        const matched = matchedDshIndices[index]
        const { diffs, contractErrors, orderDiffs } = comparePair(index, matched)
        if (diffs.length > 0 || contractErrors.length > 0 || orderDiffs.length > 0) {
          totalDiffs += diffs.length + contractErrors.length + orderDiffs.length
          const lines = []
          if (contractErrors.length > 0) {
            lines.push(`request ${index + 1}/${officialBodies.length} header contract errors (${contractErrors.length}):`, ...contractErrors.map((error) => `- ${error}`))
          }
          if (orderDiffs.length > 0) {
            lines.push(`request ${index + 1}/${officialBodies.length} key-order/serialization differences (${orderDiffs.length}):`, ...orderDiffs.slice(0, 40).map((d) => `- ${d.path}: ${JSON.stringify(d.golden)} != ${JSON.stringify(d.actual)}`))
          }
          if (diffs.length > 0) {
            lines.push(`request ${index + 1}/${officialBodies.length} differences (${diffs.length}):`, ...diffs.slice(0, 40).map((d) => `- ${d.path}: ${formatDiffValue(d.path, d.golden)} != ${formatDiffValue(d.path, d.actual)}`))
          }
          if (diffs.length > 40) lines.push(`... ${diffs.length - 40} more`)
          fail(`parity mismatch for ${model}\n${lines.join('\n')}`)
        }
      }
    } else {
      for (let index = 0; index < canonicalOfficialBodies.length; index += 1) {
        const { diffs, contractErrors, orderDiffs } = comparePair(index, index)
        if (diffs.length > 0 || contractErrors.length > 0 || orderDiffs.length > 0) {
          totalDiffs += diffs.length + contractErrors.length + orderDiffs.length
          const lines = []
          if (contractErrors.length > 0) {
            lines.push(`request ${index + 1}/${officialBodies.length} header contract errors (${contractErrors.length}):`, ...contractErrors.map((error) => `- ${error}`))
          }
          if (orderDiffs.length > 0) {
            lines.push(`request ${index + 1}/${officialBodies.length} key-order/serialization differences (${orderDiffs.length}):`, ...orderDiffs.slice(0, 40).map((d) => `- ${d.path}: ${JSON.stringify(d.golden)} != ${JSON.stringify(d.actual)}`))
          }
          if (diffs.length > 0) {
            lines.push(`request ${index + 1}/${officialBodies.length} differences (${diffs.length}):`, ...diffs.slice(0, 40).map((d) => `- ${d.path}: ${formatDiffValue(d.path, d.golden)} != ${formatDiffValue(d.path, d.actual)}`))
          }
          if (diffs.length > 40) lines.push(`... ${diffs.length - 40} more`)
          fail(`parity mismatch for ${model}\n${lines.join('\n')}`)
        }
      }
    }
    let compareNote = ''
    if (compareAsyncAnswerTail) {
      compareNote = '; compared request_user_input_async answer-history suffix for requests 2-3 (official app-server entrypoint envelope/headers excluded)'
    }
    let failureNote = ''
    if (expectCommandFailure) {
      const summarize = (results) => {
        const failed = results.filter((result) => result?.failed === true)
        const errorLines = [...new Set(failed
          .flatMap((result) => [result.stdout, result.stderr])
          .flatMap((text) => [...String(text ?? '').matchAll(/^ERROR: (.+)$/gm)].map((match) => match[1].trim())))].filter((line) => !/^Reconnecting\.\.\. \d+\/\d+$/.test(line)).sort()
        const tokens = failed
          .flatMap((result) => [...`${result.stdout ?? ''}\n${result.stderr ?? ''}`.matchAll(/^tokens used\s*\n\s*(\d+)\s*$/gm)].map((match) => Number(match[1])))
        return {
          exitCodes: [...new Set(failed.map((result) => result.code))].sort((a, b) => a - b),
          errorLines,
          tokensUsed: tokens.length === 0 ? undefined : tokens.at(-1),
        }
      }
      const officialFailure = summarize(officialCommandResults)
      const dshFailure = summarize(dshCommandResults)
      if (officialFailure.exitCodes.length === 0 || dshFailure.exitCodes.length === 0) {
        fail(`expected command failure for ${displayName}: official exits=${JSON.stringify(officialFailure.exitCodes)} dsh exits=${JSON.stringify(dshFailure.exitCodes)}`)
      }
      if (JSON.stringify(officialFailure.exitCodes) !== JSON.stringify(dshFailure.exitCodes)) {
        fail(`command failure exit code mismatch for ${displayName}: official=${JSON.stringify(officialFailure.exitCodes)} dsh=${JSON.stringify(dshFailure.exitCodes)}`)
      }
      if (officialFailure.errorLines.length === 0 || JSON.stringify(officialFailure.errorLines) !== JSON.stringify(dshFailure.errorLines)) {
        fail(`command failure error mismatch for ${displayName}: official=${JSON.stringify(officialFailure.errorLines)} dsh=${JSON.stringify(dshFailure.errorLines)}`)
      }
      if (officialFailure.tokensUsed !== dshFailure.tokensUsed) {
        fail(`command failure token usage mismatch for ${displayName}: official=${JSON.stringify(officialFailure.tokensUsed)} dsh=${JSON.stringify(dshFailure.tokensUsed)}`)
      }
      failureNote = `; expected command failure matched (exit ${officialFailure.exitCodes.join(',')}; ${officialFailure.errorLines[0]}; tokens used ${officialFailure.tokensUsed ?? 'n/a'})`
    }
    const resumeNote = resumeKind === 'warm'
      ? '; official cold_resume explicitly mapped to warm DSH follow-up/compaction new'
      : resumeKind === 'cold'
        ? '; both sides cold-resumed'
        : ''
    const exactPhrase = compareAsyncAnswerTail ? 'shared async-answer suffix exact after ID/time canonicalization' : 'body and functional headers exact after ID/time canonicalization'
    process.stdout.write(`codex-official-parity ${displayName}: PASS (${officialBodies.length} request(s), ${exactPhrase}${scenario.unorderedRequests === true ? '; concurrent request arrival order aligned by body' : ''}${resumeNote}${compareNote}${failureNote}${strictKeyOrder && !compareAsyncAnswerTail ? '; key order and turn-metadata serialization exact (client_metadata map order excepted)' : ''}; transport-exempt: ${[...HEADER_TRANSPORT_EXEMPT].join(', ')}; host/content-length framing verified)\n`)
  } finally {
    try {
      await terminateProcessTree(activeChild, 500)
    } catch { /* best effort */ }
    if (gateway !== undefined) await gateway.close()
    if (!keep) await rm(workRoot, { recursive: true, force: true })
    else process.stdout.write(`kept workRoot: ${workRoot}\n`)
    activeResources.child = undefined
    activeResources.gateway = undefined
    activeResources.workRoot = undefined
    activeResources.keep = false
  }
}

function goalLifecycleScenario() {
  return {
    name: 'goal-lifecycle',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Track a goal with token budget.',
    fixture: {
      maxRequests: 12,
      responses: [
        { output: [{ id: 'tsc_goal', type: 'tool_search_call', status: 'completed', call_id: 'call_ts_goal', execution: 'client', arguments: { query: 'goal budget token' } }] },
        { output: [{ id: 'fc_get_0', type: 'function_call', status: 'completed', call_id: 'call_get_0', namespace: 'goals', name: 'get_goal', arguments: '{}' }] },
        { output: [{ id: 'fc_create', type: 'function_call', status: 'completed', call_id: 'call_create', namespace: 'goals', name: 'create_goal', arguments: JSON.stringify({ objective: 'Lifecycle goal', token_budget: 200 }) }] },
        { output: [{ id: 'fc_get_1', type: 'function_call', status: 'completed', call_id: 'call_get_1', namespace: 'goals', name: 'get_goal', arguments: '{}' }] },
        { output: [{ id: 'fc_update', type: 'function_call', status: 'completed', call_id: 'call_update', namespace: 'goals', name: 'update_goal', arguments: JSON.stringify({ status: 'complete' }) }] },
        { output: [{ id: 'fc_get_2', type: 'function_call', status: 'completed', call_id: 'call_get_2', namespace: 'goals', name: 'get_goal', arguments: '{}' }] },
        { output: [messageOutput('msg_done', 'GOAL-DONE')] },
      ],
    },
  }
}

function requestUserInputDefaultScenario() {
  return {
    name: 'request-user-input-default',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Ask the user a question.',
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'fc_rui', type: 'function_call', status: 'completed', call_id: 'call_rui', name: 'request_user_input', arguments: JSON.stringify({ questions: [{ id: 'q1', header: 'Choice', question: 'Pick one?', options: [{ label: 'A (Recommended)', description: 'Pick A' }, { label: 'B', description: 'Pick B' }] }] }) }] },
        { output: [messageOutput('msg_done', 'RUI-DONE')] },
      ],
    },
  }
}

function reviewRequestUserInputScenario() {
  const reviewOutput = JSON.stringify({ findings: [], overall_correctness: 'patch is correct', overall_explanation: 'Differential review fixture.', overall_confidence_score: 0.9 })
  return {
    name: 'review-request-user-input',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    review: true,
    dshPrompt: '/codex-review',
    gitWorkspace: {
      initial: { 'review.txt': 'original line\n' },
      dirty: { 'review.txt': 'changed line\n', 'untracked.txt': 'new file\n' },
    },
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'fc_rui', type: 'function_call', status: 'completed', call_id: 'call_rui', name: 'request_user_input', arguments: JSON.stringify({ questions: [{ id: 'q1', header: 'Choice', question: 'Pick one?', options: [{ label: 'A (Recommended)', description: 'Pick A' }, { label: 'B', description: 'Pick B' }] }] }) }] },
        { output: [messageOutput('msg_review', reviewOutput)] },
      ],
    },
  }
}

function responseIncompleteScenario() {
  const msg = { id: 'msg_partial', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'PARTIAL', annotations: [] }] }
  const response = {
    id: 'resp_inc_1', object: 'response', created_at: 1700000000, status: 'incomplete', error: null,
    incomplete_details: { reason: 'max_output_tokens' }, instructions: null, max_output_tokens: null, model: 'gpt-5.5',
    output: [msg], parallel_tool_calls: true, previous_response_id: null, reasoning: { effort: null, summary: null }, store: false,
    temperature: 1, text: { format: { type: 'text' } }, tool_choice: 'auto', tools: [], top_p: 1, truncation: 'disabled',
    usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 2, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 12 },
  }
  return {
    name: 'response-incomplete',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Reply PARTIAL.',
    expectCommandFailure: true,
    fixture: {
      maxRequests: 8,
      responses: [
        { done: true, sse: [
          { type: 'response.created', response: { ...response, status: 'in_progress', output: [], usage: null } },
          { type: 'response.output_item.added', output_index: 0, item: { ...msg, status: 'in_progress', content: [] } },
          { type: 'response.content_part.added', item_id: msg.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
          { type: 'response.output_text.delta', item_id: msg.id, output_index: 0, content_index: 0, delta: 'PARTIAL' },
          { type: 'response.output_text.done', item_id: msg.id, output_index: 0, content_index: 0, text: 'PARTIAL' },
          { type: 'response.content_part.done', item_id: msg.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: 'PARTIAL', annotations: [] } },
          { type: 'response.output_item.done', output_index: 0, item: msg },
          { type: 'response.incomplete', response },
        ] },
      ],
    },
  }
}

function responseIncompleteContentFilterScenario() {
  const msg = messageOutput('msg_partial_filter', 'PARTIAL')
  const response = {
    id: 'resp_filter', object: 'response', created_at: 1700000000, status: 'incomplete', error: null,
    incomplete_details: { reason: 'content_filter' }, instructions: null, max_output_tokens: null, model: 'gpt-5.5',
    output: [msg], parallel_tool_calls: true, previous_response_id: null, reasoning: { effort: null, summary: null }, store: false,
    temperature: 1, text: { format: { type: 'text' } }, tool_choice: 'auto', tools: [], top_p: 1, truncation: 'disabled',
    usage: { input_tokens: 6, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 7 },
  }
  const attempt = { done: true, sse: [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [], usage: null } },
    { type: 'response.output_item.added', output_index: 0, item: { ...msg, status: 'in_progress', content: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'PARTIAL' },
    { type: 'response.output_item.done', output_index: 0, item: msg },
    { type: 'response.incomplete', response },
  ] }
  return {
    name: 'response-incomplete-content-filter',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Trigger incomplete filter.',
    expectCommandFailure: true,
    fixture: {
      maxRequests: 20,
      responses: Array.from({ length: 12 }, () => attempt),
    },
  }
}

function http500RetryScenario() {
  return {
    name: 'http-500-retry',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Trigger HTTP 500.',
    expectCommandFailure: true,
    fixture: {
      maxRequests: 20,
      responses: Array.from({ length: 12 }, () => ({ status: 'failed', error: { code: 'server_error', message: 'boom' } })),
    },
  }
}

function http429RetryLimitScenario() {
  return {
    name: 'http-429-retry-limit',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Trigger HTTP 429 retry limit.',
    expectCommandFailure: true,
    fixture: {
      maxRequests: 1,
      responses: [
        { status: 'failed', error: { code: 'server_error', message: 'boom' } },
      ],
    },
  }
}

function rliteAsyncPendingScenario() {
  return {
    name: 'rlite-async-pending',
    model: 'gpt-6.3-astra',
    effort: 'low',
    sandbox: 'workspace-write',
    opaqueItemIds: true,
    prompt: 'Ask the user asynchronously, then send an async message, then reply ASYNC-PENDING-DONE.',
    hostEnv: { CODEX_SDK_AUTO_ANSWER_QUESTIONS: 'none' },
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'fc_async_ask', type: 'function_call', status: 'completed', call_id: 'call_async_ask', namespace: 'functions', name: 'request_user_input_async', arguments: JSON.stringify({ questions: [{ title: 'Need input?', options: ['Yes', 'No'] }] }) }] },
        { output: [{ id: 'fc_async_msg', type: 'function_call', status: 'completed', call_id: 'call_async_msg', namespace: 'functions', name: 'send_message_to_user_async', arguments: JSON.stringify({ message: 'Need attention?' }) }] },
        { output: [messageOutput('msg_done', 'ASYNC-PENDING-DONE')] },
      ],
    },
  }
}

function rliteAsyncAnsweredScenario() {
  const answerText = '<send_user_message_question_reply>\n[{"answer":"Yes","question":"Need input?","questionItemId":"[\\"request_user_input_async\\",\\"call_async_ask\\",0]"}]\n</send_user_message_question_reply>'
  return {
    name: 'rlite-async-answered',
    model: 'gpt-6.3-astra',
    effort: 'low',
    sandbox: 'workspace-write',
    opaqueItemIds: true,
    prompt: 'Ask the user asynchronously, keep working while waiting, then report ASYNC-ANSWERED-DONE.',
    hostEnv: {
      CODEX_SDK_AUTO_ANSWER_QUESTIONS: 'first',
      CODEX_SDK_AUTO_ANSWER_DELAY_MS: '1000',
    },
    officialAppServerAsyncAnswer: { answerText, waitForRequests: 2 },
    compareAsyncAnswerTail: true,
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'fc_async_ask', type: 'function_call', status: 'completed', call_id: 'call_async_ask', namespace: 'functions', name: 'request_user_input_async', arguments: JSON.stringify({ questions: [{ title: 'Need input?', options: ['Yes', 'No'] }] }) }] },
        { output: [{ id: 'fc_async_sleep', type: 'function_call', status: 'completed', call_id: 'call_async_sleep', namespace: 'clock', name: 'sleep', arguments: JSON.stringify({ duration_ms: 4000 }) }] },
        { output: [messageOutput('msg_done', 'ASYNC-ANSWERED-DONE')] },
      ],
    },
  }
}

function updatePlanScenario() {
  return {
    name: 'update-plan',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Create a short plan and report.',
    updatePlanEnabled: true,
    officialConfigArgs: ['-c', 'tools.update_plan.enabled=true'],
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'fc_plan1', type: 'function_call', status: 'completed', call_id: 'call_plan1', namespace: 'functions', name: 'update_plan', arguments: JSON.stringify({ explanation: 'start', plan: [{ step: 'One', status: 'in_progress' }, { step: 'Two', status: 'pending' }] }) }] },
        { output: [{ id: 'fc_plan2', type: 'function_call', status: 'completed', call_id: 'call_plan2', namespace: 'functions', name: 'update_plan', arguments: JSON.stringify({ explanation: 'progress', plan: [{ step: 'One', status: 'completed' }, { step: 'Two', status: 'in_progress' }] }) }] },
        { output: [messageOutput('msg_done', 'PLAN-DONE')] },
      ],
    },
  }
}

function imagegenOrderScenario() {
  const igBefore = { id: 'ig_before', type: 'image_generation_call', status: 'completed', revised_prompt: 'before dot', result: 'QkVD' }
  const igNoResult = { id: 'ig_no_result', type: 'image_generation_call', status: 'failed', revised_prompt: 'dropped' }
  const igAfter = { id: 'ig_after', type: 'image_generation_call', status: 'completed', revised_prompt: 'after dot', result: 'QUZU' }
  return {
    name: 'imagegen-order',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Generate images around an assistant message.',
    followup: 'Continue.',
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [igBefore, messageOutput('msg_mid', 'IMAGE-MID'), igNoResult, igAfter] },
        { output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}

function imagegenOnlyScenario() {
  const ig = { id: 'ig_only', type: 'image_generation_call', status: 'completed', revised_prompt: 'only dot', result: 'T05MWQ==' }
  return {
    name: 'imagegen-only',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Generate an image without a message.',
    followup: 'Continue.',
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [ig] },
        { output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}

function websearchActionsScenario() {
  const items = [
    { id: 'ws_search', type: 'web_search_call', status: 'completed', action: { type: 'search', query: 'alpha' } },
    { id: 'ws_queries', type: 'web_search_call', status: 'completed', action: { type: 'search', queries: ['alpha', 'beta'] } },
    { id: 'ws_open', type: 'web_search_call', status: 'completed', action: { type: 'open_page', url: 'https://example.com/page' } },
    { id: 'ws_find', type: 'web_search_call', status: 'completed', action: { type: 'find_in_page', url: 'https://example.com/page', pattern: 'needle' } },
  ]
  return {
    name: 'websearch-actions',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Search, open a page, and find text.',
    followup: 'Continue.',
    fixture: {
      maxRequests: 8,
      responses: [
        { output: [...items, messageOutput('msg_ws', 'SEARCH-DONE')] },
        { output: [messageOutput('msg_done', 'DONE')] },
      ],
    },
  }
}

function goalOpsScenario() {
  return {
    name: 'goal-ops',
    model: 'gpt-5.5',
    opaqueItemIds: true,
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Exercise goal pause, block, complete, and replacement.',
    fixture: {
      maxRequests: 14,
      responses: [
        { output: [{ id: 'tsc_goal', type: 'tool_search_call', status: 'completed', call_id: 'call_ts_goal', execution: 'client', arguments: { query: 'goal budget token' } }] },
        { output: [{ id: 'fc_create1', type: 'function_call', status: 'completed', call_id: 'call_create1', namespace: 'goals', name: 'create_goal', arguments: JSON.stringify({ objective: 'First goal', token_budget: 100 }) }] },
        { output: [{ id: 'fc_pause', type: 'function_call', status: 'completed', call_id: 'call_pause', namespace: 'goals', name: 'update_goal', arguments: JSON.stringify({ status: 'paused' }) }] },
        { output: [{ id: 'fc_get1', type: 'function_call', status: 'completed', call_id: 'call_get1', namespace: 'goals', name: 'get_goal', arguments: '{}' }] },
        { output: [{ id: 'fc_block', type: 'function_call', status: 'completed', call_id: 'call_block', namespace: 'goals', name: 'update_goal', arguments: JSON.stringify({ status: 'blocked' }) }] },
        { output: [{ id: 'fc_get2', type: 'function_call', status: 'completed', call_id: 'call_get2', namespace: 'goals', name: 'get_goal', arguments: '{}' }] },
        { output: [{ id: 'fc_complete1', type: 'function_call', status: 'completed', call_id: 'call_complete1', namespace: 'goals', name: 'update_goal', arguments: JSON.stringify({ status: 'complete' }) }] },
        { output: [{ id: 'fc_get3', type: 'function_call', status: 'completed', call_id: 'call_get3', namespace: 'goals', name: 'get_goal', arguments: '{}' }] },
        { output: [{ id: 'fc_create2', type: 'function_call', status: 'completed', call_id: 'call_create2', namespace: 'goals', name: 'create_goal', arguments: JSON.stringify({ objective: 'Second goal', token_budget: 200 }) }] },
        { output: [{ id: 'fc_complete2', type: 'function_call', status: 'completed', call_id: 'call_complete2', namespace: 'goals', name: 'update_goal', arguments: JSON.stringify({ status: 'complete' }) }] },
        { output: [{ id: 'fc_get4', type: 'function_call', status: 'completed', call_id: 'call_get4', namespace: 'goals', name: 'get_goal', arguments: '{}' }] },
        { output: [messageOutput('msg_done', 'GOAL-OPS-DONE')] },
      ],
    },
  }
}

const args = parseArgs(process.argv.slice(2))
function withOverrides(scenario) {
  return {
    ...scenario,
    ...(args.model ? { model: args.model } : {}),
    ...(args.effort ? { effort: args.effort } : {}),
    ...(args.prompt ? { prompt: args.prompt } : {}),
  }
}
function hooksScenarios() {
  return [
    hooksContextScenario(),
    hooksDenyScenario(),
    hooksRewriteScenario(),
    hooksPostBlockScenario(),
    hooksStopScenario(),
    hooksUntrustedScenario(),
    hooksConfigCompatScenario(),
    hooksRewriteImageScenario(),
    hooksEnvScenario(),
    hooksModelRequestScenario(),
    hooksPermissionScenario('allow'),
    hooksPermissionScenario('deny'),
    hooksMcpToolScenario(),
    hooksTranscriptScenario(),
    hooksTranscriptRichScenario(),
    shadowCompactionAutoScenario(),
    shadowCompactionManualScenario(),
    shadowCompactionTokenBudgetScenario(),
    shadowCompactionPostTurnScenario(),
    shadowCompactionMidTurnScenario(),
    shadowTokenBudgetAutoResetScenario(),
    shadowTokenBudgetToolOutputRolloverScenario(),
    shadowCompactionCompHashChangeScenario(),
    shadowCompactionModelDownshiftScenario(),
    shadowTokenBudgetFallbackReminderScenario(),
    shadowModelSwitchRliteScenario(),
    shadowModelSwitchClassicScenario(),
    hooksEnvExactScenario(),
    hooksTrustConfigScenario(),
    hooksTomlConfigScenario(),
    hooksPluginLayerScenario(),
    hooksPluginMcpScenario(),
    hooksSessionFlagsScenario(),
    hooksProfileConfigScenario(),
    hooksSubagentScenario(),
  ]
}
const scenarios = args.scenario === 'tools'
  ? [classicToolScenario(), rliteToolScenario()]
  : args.scenario === 'review'
    ? (args.model ? [reviewScenario(args.model)] : [
      reviewScenario('gpt-5.5'),
      reviewScenario('gpt-6.3-astra'),
      reviewBaseScenario('gpt-5.5'),
      reviewBaseMissingScenario('gpt-5.5'),
      reviewCommitScenario('gpt-5.5'),
      reviewCommitTitleScenario('gpt-5.5'),
      reviewCustomScenario('gpt-5.5'),
      reviewModelScenario('gpt-5.5', 'gpt-6.3-astra', { omitDshEffort: true }),
      reviewModelScenario('gpt-6.3-astra', 'gpt-5.5', { effort: 'max' }),
      reviewModelScenario('gpt-5.5', 'nonexistent-model', {
        omitDshEffort: true,
        name: 'review-model-unknown-default',
      }),
      reviewModelScenario('gpt-5.5', 'nonexistent-model', {
        effort: 'high',
        name: 'review-model-unknown-high',
      }),
      reviewModelScenario('gpt-5.5', 'openai/gpt-6.3-astra', {
        omitDshEffort: true,
        name: 'review-model-namespaced-astra',
      }),
      reviewModelScenario('gpt-6.3-astra', 'gpt-5.5-extra', {
        effort: 'max',
        name: 'review-model-prefix-gpt55',
      }),
      reviewBaseSpecialScenario('gpt-5.5'),
      reviewCommitTitleSpecialScenario('gpt-5.5'),
      reviewPositionalTitleScenario('gpt-5.5'),
      reviewDashdashPromptScenario('gpt-5.5'),
      reviewModelScenario('gpt-6.3-astra', 'openai/gpt-5.5-extra', {
        effort: 'max',
        name: 'review-model-namespaced-prefix',
      }),
      reviewModelScenario('gpt-5.5', 'a.b/gpt-5.5', {
        omitDshEffort: true,
        name: 'review-model-dotted-ns',
      }),
      reviewModelScenario('gpt-5.5', ' gpt-5.5', {
        omitDshEffort: true,
        name: 'review-model-leading-space',
      }),
      reviewModelScenario('gpt-5.5', 'gpt-5.5 ', {
        omitDshEffort: true,
        name: 'review-model-trailing-space',
      }),
    ])
  : args.scenario === 'model-switch'
    ? [modelSwitchClassicScenario()]
  : args.scenario === 'model-switch-classic'
    ? [modelSwitchClassicScenario()]
  : args.scenario === 'model-switch-rlite'
    ? [modelSwitchRliteScenario()]
  : args.scenario === 'compaction-selected-effort'
    ? [compactionSelectedEffortScenario()]
  : args.scenario === 'compaction-model-switch-effort'
    ? [compactionSwitchEffortScenario()]
  : args.scenario === 'compaction-cross-process-comp-hash'
    ? [compactionCrossProcessCompHashScenario()]
  : args.scenario === 'compaction-body-after-prefix'
    ? [compactionBodyAfterPrefixScenario()]
  : args.scenario === 'compaction-body-after-prefix-below'
    ? [compactionBodyAfterPrefixBelowScenario()]
  : args.scenario === 'token-budget-classic'
    ? [tokenBudgetClassicScenario()]
  : args.scenario === 'token-budget-get-remaining'
    ? [tokenBudgetGetRemainingScenario()]
  : args.scenario === 'token-budget-reminder'
    ? [tokenBudgetReminderScenario()]
  : args.scenario === 'token-budget-fallback'
    ? [tokenBudgetFallbackScenario()]
  : args.scenario === 'token-budget-pre-turn-reset'
    ? [tokenBudgetPreTurnResetScenario()]
  : args.scenario === 'token-budget-new-context'
    ? [tokenBudgetNewContextScenario()]
  : args.scenario === 'token-budget-auto-reset'
    ? [tokenBudgetAutoResetScenario()]
  : args.scenario === 'token-budget-body-after-prefix'
    ? [tokenBudgetBodyAfterPrefixScenario()]
  : args.scenario === 'token-budget-rlite'
    ? [tokenBudgetRliteScenario()]
  : args.scenario === 'token-budget-tool-output'
    ? [tokenBudgetToolOutputScenario()]
  : args.scenario === 'token-budget-model-defaults'
    ? [tokenBudgetModelDefaultsScenario()]
  : args.scenario === 'token-budget-history-notes'
    ? [tokenBudgetHistoryNotesScenario()]
  : args.scenario === 'goal-budget-limit-steering'
    ? [goalBudgetLimitSteeringScenario()]
  : args.scenario === 'goal-lifecycle'
    ? [goalLifecycleScenario()]
  : args.scenario === 'request-user-input-default'
    ? [requestUserInputDefaultScenario()]
  : args.scenario === 'review-request-user-input'
    ? [reviewRequestUserInputScenario()]
  : args.scenario === 'response-incomplete'
    ? [responseIncompleteScenario()]
  : args.scenario === 'http-500-retry'
    ? [http500RetryScenario()]
  : args.scenario === 'response-incomplete-content-filter'
    ? [responseIncompleteContentFilterScenario()]
  : args.scenario === 'http-429-retry-limit'
    ? [http429RetryLimitScenario()]
  : args.scenario === 'rlite-async-pending'
    ? [rliteAsyncPendingScenario()]
  : args.scenario === 'rlite-async-answered'
    ? [rliteAsyncAnsweredScenario()]
  : args.scenario === 'update-plan'
    ? [updatePlanScenario()]
  : args.scenario === 'imagegen-order'
    ? [imagegenOrderScenario()]
  : args.scenario === 'imagegen-only'
    ? [imagegenOnlyScenario()]
  : args.scenario === 'websearch-actions'
    ? [websearchActionsScenario()]
  : args.scenario === 'goal-ops'
    ? [goalOpsScenario()]
  : args.scenario === 'token-budget-rlite-code-mode'
    ? [tokenBudgetRliteCodeModeScenario()]
  : args.scenario === 'token-budget-rlite-new-context'
    ? [tokenBudgetRliteNewContextScenario()]
  : args.scenario === 'token-budget-tool-output-rollover'
    ? [tokenBudgetToolOutputRolloverScenario()]
  : args.scenario === 'token-budget-fallback-reminder'
    ? [tokenBudgetFallbackReminderScenario()]
  : args.scenario === 'token-budget-manual-compaction'
    ? [tokenBudgetManualCompactionScenario()]
  : args.scenario === 'compaction-auto'
    ? [compactionAutoScenario()]
  : args.scenario === 'compaction-manual'
    ? [compactionManualScenario()]
  : args.scenario === 'shadow-compaction-auto'
    ? [shadowCompactionAutoScenario()]
  : args.scenario === 'shadow-compaction-manual'
    ? [shadowCompactionManualScenario()]
  : args.scenario === 'shadow-compaction-token-budget'
    ? [shadowCompactionTokenBudgetScenario()]
  : args.scenario === 'shadow-compaction-post-turn'
    ? [shadowCompactionPostTurnScenario()]
  : args.scenario === 'shadow-compaction-mid-turn'
    ? [shadowCompactionMidTurnScenario()]
  : args.scenario === 'shadow-token-budget-auto-reset'
    ? [shadowTokenBudgetAutoResetScenario()]
  : args.scenario === 'shadow-token-budget-tool-output-rollover'
    ? [shadowTokenBudgetToolOutputRolloverScenario()]
  : args.scenario === 'shadow-compaction-comp-hash-change'
    ? [shadowCompactionCompHashChangeScenario()]
  : args.scenario === 'shadow-compaction-model-downshift'
    ? [shadowCompactionModelDownshiftScenario()]
  : args.scenario === 'shadow-token-budget-fallback-reminder'
    ? [shadowTokenBudgetFallbackReminderScenario()]
  : args.scenario === 'shadow-model-switch-rlite'
    ? [shadowModelSwitchRliteScenario()]
  : args.scenario === 'shadow-model-switch-classic'
    ? [shadowModelSwitchClassicScenario()]
  : args.scenario === 'compaction-mid-turn'
    ? [compactionMidTurnScenario()]
  : args.scenario === 'compaction-post-turn'
    ? [compactionPostTurnScenario()]
  : args.scenario === 'compaction-comp-hash-change'
    ? [compactionCompHashChangeScenario()]
  : args.scenario === 'compaction-model-downshift'
    ? [compactionModelDownshiftScenario()]
  : args.scenario === 'followup'
    ? [followupScenario()]
  : args.scenario === 'cold-resume'
    ? [coldResumeScenario()]
  : args.scenario === 'toolsearch'
    ? [toolSearchScenario()]
  : args.scenario === 'edge'
    ? [edgeCaseScenario()]
  : args.scenario === 'exec-carveout'
    ? [execCarveoutScenario()]
  : args.scenario === 'exec-carveout-readonly'
    ? [execCarveoutReadonlyScenario()]
  : args.scenario === 'exec-carveout-root'
    ? [execCarveoutRootScenario()]
  : args.scenario === 'exec-carveout-symlink'
    ? [execCarveoutSymlinkScenario()]
  : args.scenario === 'image'
    ? [viewImageScenario()]
  : args.scenario === 'userimage'
    ? [userImageScenario()]
  : args.scenario === 'userimage-paths'
    ? [userImagePathsScenario()]
  : args.scenario === 'userimage-mime'
    ? [userImageMimeScenario()]
  : args.scenario === 'userimage-invalid'
    ? [userImageInvalidScenario()]
  : args.scenario === 'userimage-unsupported-mime'
    ? [userImageUnsupportedMimeScenario()]
  : args.scenario === 'userimage-many'
    ? [userImageManyScenario()]
  : args.scenario === 'userimage-history'
    ? [userImageHistoryScenario()]
  : args.scenario === 'userimage-cold-resume'
    ? [userImageColdResumeScenario()]
  : args.scenario === 'userimage-ref-collision'
    ? [userImageRefCollisionScenario()]
  : args.scenario === 'userimage-ref-collision-cold'
    ? [userImageRefCollisionScenario({ coldResume: true })]
  : args.scenario === 'skills'
    ? [skillsScenario()]
  : args.scenario === 'system-skills'
    ? [systemSkillsScenario()]
  : args.scenario === 'repo-skills'
    ? [repoSkillsScenario()]
  : args.scenario === 'skills-discovery'
    ? [skillsDiscoveryScenario()]
  : args.scenario === 'skills-ancestors'
    ? [skillsAncestorsScenario()]
  : args.scenario === 'classic-list-models'
    ? [classicListModelsScenario()]
  : args.scenario === 'rlite-yield'
    ? [rliteYieldScenario()]
  : args.scenario === 'rlite-notify'
    ? [rliteNotifyScenario()]
  : args.scenario === 'rlite-notify-wait'
    ? [rliteNotifyWaitScenario()]
  : args.scenario === 'rlite-error'
    ? [rliteErrorScenario()]
  : args.scenario === 'rlite-store'
    ? [rliteStoreScenario()]
  : args.scenario === 'rlite-store-error'
    ? [rliteStoreErrorScenario()]
  : args.scenario === 'rlite-helper-errors'
    ? [rliteHelperErrorsScenario()]
  : args.scenario === 'rlite-alltools'
    ? [rliteAllToolsScenario()]
  : args.scenario === 'rlite-content-helper'
    ? [rliteContentHelperScenario()]
  : args.scenario === 'rlite-content-helper-extra'
    ? [rliteContentHelperExtraScenario()]
  : args.scenario === 'rlite-exit'
    ? [rliteExitScenario()]
  : args.scenario === 'rlite-settled-helpers'
    ? [rliteSettledHelpersScenario()]
  : args.scenario === 'rlite-timer-errors'
    ? [rliteTimerErrorsScenario()]
  : args.scenario === 'rlite-media-helper-errors'
    ? [rliteMediaHelperErrorsScenario()]
  : args.scenario === 'rlite-alltools-skills'
    ? [rliteAllToolsSkillsScenario()]
  : args.scenario === 'rlite-alltools-skills-structured'
    ? [rliteAllToolsSkillsStructuredScenario()]
  : args.scenario === 'rlite-host-skills'
    ? [rliteHostSkillsScenario()]
  : args.scenario === 'rlite-host-skills-roots'
    ? [rliteHostSkillsRootsScenario()]
  : args.scenario === 'rlite-host-skills-pagination'
    ? [rliteHostSkillsPaginationScenario()]
  : args.scenario === 'rlite-host-skills-plugin'
    ? [rliteHostSkillsPluginScenario()]
  : args.scenario === 'rlite-host-skills-ancestors'
    ? [rliteHostSkillsAncestorsScenario()]
  : args.scenario === 'rlite-host-skills-project-config'
    ? [rliteHostSkillsProjectConfigScenario()]
  : args.scenario === 'rlite-host-skills-plugin-edges'
    ? [rliteHostSkillsPluginEdgesScenario()]
  : args.scenario === 'rlite-host-skills-persisted-trust'
    ? [rliteHostSkillsPersistedTrustScenario()]
  : args.scenario === 'rlite-host-skills-plugin-formats'
    ? [rliteHostSkillsPluginFormatsScenario()]
  : args.scenario === 'rlite-host-skills-classic-direct'
    ? [rliteHostSkillsClassicDirectScenario()]
  : args.scenario === 'classic-multiagent'
    ? [classicMultiAgentScenario()]
  : args.scenario === 'classic-multiagent-lifecycle'
    ? [classicMultiAgentLifecycleScenario()]
  : args.scenario === 'rlite-multiagent'
    ? [rliteMultiAgentScenario()]
  : args.scenario === 'rlite-multiagent-followup'
    ? [rliteMultiAgentFollowupScenario()]
  : args.scenario === 'rlite-multiagent-environment-ids'
    ? [rliteMultiAgentEnvironmentIdsScenario(['missing-environment'])]
  : args.scenario === 'rlite-multiagent-environment-ids-empty'
    ? [rliteMultiAgentEnvironmentIdsScenario([])]
  : args.scenario === 'rlite-multiagent-environment-ids-none-fork'
    ? [rliteMultiAgentEnvironmentIdsScenario([], { forkTurns: 'none' })]
  : args.scenario === 'rlite-multiagent-cold-send'
    ? [rliteMultiAgentColdSendScenario()]
  : args.scenario === 'rlite-multiagent-list'
    ? [rliteMultiAgentListScenario()]
  : args.scenario === 'rlite-multiagent-messages'
    ? [rliteMultiAgentMessagesScenario()]
  : args.scenario === 'rlite-multiagent-messages-plaintext'
    ? [rliteMultiAgentMessagesPlaintextScenario()]
  : args.scenario === 'rlite-multiagent-fork-none'
    ? [rliteMultiAgentForkNoneScenario()]
  : args.scenario === 'rlite-multiagent-interrupt'
    ? [rliteMultiAgentInterruptScenario()]
  : args.scenario === 'rlite-multiagent-interrupt-followup'
    ? [rliteMultiAgentInterruptFollowupScenario()]
  : args.scenario === 'rlite-multiagent-children'
    ? [rliteMultiAgentChildrenScenario()]
  : args.scenario === 'classic-multiagent-resume'
    ? [classicMultiAgentResumeScenario()]
  : args.scenario === 'rlite-multiagent-fork-none-plaintext'
    ? [rliteMultiAgentForkNonePlaintextScenario()]
  : args.scenario === 'rlite-multiagent-config-schema'
    ? [rliteMultiAgentConfigSchemaScenario()]
  : args.scenario === 'classic-multiagent-config-schema'
    ? [classicMultiAgentConfigSchemaScenario()]
  : args.scenario === 'rlite-multiagent-config-role'
    ? [rliteMultiAgentConfigRoleScenario()]
  : args.scenario === 'rlite-multiagent-config-errors'
    ? [rliteMultiAgentConfigErrorsScenario()]
  : args.scenario === 'rlite-multiagent-config-hints'
    ? [rliteMultiAgentConfigHintsScenario()]
  : args.scenario === 'rlite-multiagent-config-wait-timeout'
    ? [rliteMultiAgentConfigWaitTimeoutScenario()]
  : args.scenario === 'rlite-multiagent-config-wait-disabled'
    ? [rliteMultiAgentConfigWaitDisabledScenario()]
  : args.scenario === 'rlite-multiagent-config-namespace'
    ? [rliteMultiAgentConfigNamespaceScenario()]
  : args.scenario === 'rlite-multiagent-config-namespace-call'
    ? [rliteMultiAgentConfigNamespaceCallScenario()]
  : args.scenario === 'rlite-multiagent-config-role-skills'
    ? [rliteMultiAgentConfigRoleSkillsScenario()]
  : args.scenario === 'rlite-multiagent-config-role-fork-all'
    ? [rliteMultiAgentConfigRoleForkAllScenario()]
  : args.scenario === 'rlite-multiagent-config-role-fork-all-restricted'
    ? [rliteMultiAgentConfigRoleForkAllRestrictedScenario()]
  : args.scenario === 'rlite-multiagent-config-role-fork-all-no-preserve'
    ? [rliteMultiAgentConfigRoleForkAllNoPreserveScenario()]
  : args.scenario === 'rlite-multiagent-config-role-fork-all-restricted-no-preserve'
    ? [rliteMultiAgentConfigRoleForkAllRestrictedNoPreserveScenario()]
  : args.scenario === 'rlite-multiagent-config-role-fork-all-skills'
    ? [rliteMultiAgentConfigRoleForkAllSkillsScenario()]
  : args.scenario === 'multiagent'
    ? [
      classicMultiAgentScenario(),
      classicMultiAgentLifecycleScenario(),
      classicMultiAgentResumeScenario(),
      rliteMultiAgentScenario(),
      rliteMultiAgentFollowupScenario(),
      rliteMultiAgentEnvironmentIdsScenario(['missing-environment']),
      rliteMultiAgentEnvironmentIdsScenario([]),
      rliteMultiAgentEnvironmentIdsScenario([], { forkTurns: 'none' }),
      rliteMultiAgentColdSendScenario(),
      rliteMultiAgentListScenario(),
      rliteMultiAgentMessagesScenario(),
      rliteMultiAgentMessagesPlaintextScenario(),
      rliteMultiAgentForkNoneScenario(),
      rliteMultiAgentForkNonePlaintextScenario(),
      rliteMultiAgentInterruptScenario(),
      rliteMultiAgentInterruptFollowupScenario(),
      rliteMultiAgentChildrenScenario(),
      rliteMultiAgentConfigSchemaScenario(),
      classicMultiAgentConfigSchemaScenario(),
      rliteMultiAgentConfigRoleScenario(),
      rliteMultiAgentConfigErrorsScenario(),
      rliteMultiAgentConfigHintsScenario(),
      rliteMultiAgentConfigWaitTimeoutScenario(),
      rliteMultiAgentConfigWaitDisabledScenario(),
      rliteMultiAgentConfigNamespaceScenario(),
      rliteMultiAgentConfigNamespaceCallScenario(),
      rliteMultiAgentConfigRoleSkillsScenario(),
      rliteMultiAgentConfigRoleForkAllScenario(),
      rliteMultiAgentConfigRoleForkAllRestrictedScenario(),
      rliteMultiAgentConfigRoleForkAllNoPreserveScenario(),
      rliteMultiAgentConfigRoleForkAllRestrictedNoPreserveScenario(),
      rliteMultiAgentConfigRoleForkAllSkillsScenario(),
    ]
  : args.scenario === 'tty'
    ? [ttyScenario()]
  : args.scenario === 'tty-env'
    ? [ttyEnvScenario()]
  : args.scenario === 'tty-parallel'
    ? [ttyParallelScenario()]
  : args.scenario === 'tty-shell-env'
    ? [ttyShellEnvScenario()]
  : args.scenario === 'hooks'
    ? hooksScenarios()
  : args.scenario === 'hooks-context'
    ? [hooksContextScenario()]
  : args.scenario === 'hooks-deny'
    ? [hooksDenyScenario()]
  : args.scenario === 'hooks-rewrite'
    ? [hooksRewriteScenario()]
  : args.scenario === 'hooks-postblock'
    ? [hooksPostBlockScenario()]
  : args.scenario === 'hooks-stop'
    ? [hooksStopScenario()]
  : args.scenario === 'hooks-untrusted'
    ? [hooksUntrustedScenario()]
  : args.scenario === 'hooks-config-compat'
    ? [hooksConfigCompatScenario()]
  : args.scenario === 'hooks-rewrite-image'
    ? [hooksRewriteImageScenario()]
  : args.scenario === 'hooks-env'
    ? [hooksEnvScenario()]
  : args.scenario === 'hooks-model-request'
    ? [hooksModelRequestScenario()]
  : args.scenario === 'hooks-permission-allow'
    ? [hooksPermissionScenario('allow')]
  : args.scenario === 'hooks-permission-deny'
    ? [hooksPermissionScenario('deny')]
  : args.scenario === 'hooks-mcp-tool'
    ? [hooksMcpToolScenario()]
  : args.scenario === 'hooks-transcript'
    ? [hooksTranscriptScenario()]
  : args.scenario === 'hooks-transcript-rich'
    ? [hooksTranscriptRichScenario()]
  : args.scenario === 'hooks-env-exact'
    ? [hooksEnvExactScenario()]
  : args.scenario === 'hooks-trust-config'
    ? [hooksTrustConfigScenario()]
  : args.scenario === 'hooks-toml-config'
    ? [hooksTomlConfigScenario()]
  : args.scenario === 'hooks-plugin-layer'
    ? [hooksPluginLayerScenario()]
  : args.scenario === 'hooks-plugin-mcp'
    ? [hooksPluginMcpScenario()]
  : args.scenario === 'hooks-session-flags'
    ? [hooksSessionFlagsScenario()]
  : args.scenario === 'hooks-profile-config'
    ? [hooksProfileConfigScenario()]
  : args.scenario === 'hooks-subagent'
    ? [hooksSubagentScenario()]
  : args.scenario === 'classic-tools'
    ? [classicToolScenario()]
    : args.scenario === 'rlite-tools'
      ? [rliteToolScenario()]
      : args.model
        ? [{ ...baselineScenario(args.model), effort: args.effort, prompt: args.prompt ?? 'Reply with exactly OK.' }]
        : [baselineScenario('gpt-5.5'), baselineScenario('gpt-6.3-astra')]
try {
  for (const scenario of scenarios) await runScenario(withOverrides(scenario), { keep: args.keep, dump: args.dump, rawDump: args.rawDump, strictKeyOrder: args.strictKeyOrder !== false })
} catch (error) {
  if (!signalExitScheduled) throw error
  // The signal handler owns cleanup and the process exit code.
}
