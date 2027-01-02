#!/usr/bin/env node
// Differential mock-gateway parity check: runs the official Codex CLI
// (rust-v0.179.0) and the DSH Codex Replica against the same deterministic
// Responses fixture in the same filesystem/home/environment, then compares
// the captured model-visible request bodies with only nondeterministic
// identifiers, timestamps, and environment-specific fixture differences
// canonicalized. Every other key and string is compared verbatim.

import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, readFileSync, readlinkSync, rmSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startMockGateway } from './mock-responses-gateway.js'
import { createIsolatedWorkRoot, prepareProfileDirectory, verifyProfileResolution } from './harness-utils.js'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const sdkDrive = join(root, 'scripts', 'sdk-drive.js')
const mockMcpServer = join(root, 'scripts', 'mock-mcp-server.js')
const mockMcpParityServer = join(root, 'scripts', 'mock-mcp-parity-server.js')
const PACKAGE_SPECIFIER = '@local/dsh-codex-replica'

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

function fail(message) {
  throw new Error(message)
}

function resolveOfficialBinary(workRoot) {
  if (process.env.CODEX_OFFICIAL_BIN) return process.env.CODEX_OFFICIAL_BIN
  const archives = []
  if (process.env.CODEX_OFFICIAL_ARCHIVE) archives.push(resolve(process.env.CODEX_OFFICIAL_ARCHIVE))
  archives.push(join(homedir(), 'codex-docker', 'downloads', 'codex-0.179.0-linux-x64.tgz'))
  const failures = []
  for (const archive of archives) {
    try {
      const target = join(workRoot, 'official')
      mkdirSync(target, { recursive: true })
      execFileSync('tar', ['-xzf', archive, '-C', target, '--strip-components=1'], { stdio: 'ignore' })
      return join(target, 'vendor', 'x86_64-unknown-linux-musl', 'bin', 'codex')
    } catch (error) {
      failures.push(`${archive}: ${error?.message ?? error}`)
      // Try the next candidate.
    }
  }
  fail(`official Codex 0.179.0 binary not found; set CODEX_OFFICIAL_BIN, set CODEX_OFFICIAL_ARCHIVE, or place codex-0.179.0-linux-x64.tgz under ~/codex-docker/downloads/ (${failures.join('; ')})`)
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
    else if (arg === '--official-only') out.officialOnly = true
    else fail(`unknown argument ${arg}`)
  }
  return out
}

function buildBaseEnv({ home, codexHome, dshHome, modal }) {
  const env = {}
  for (const key of SAFE_ENV_KEYS) {
    if (typeof process.env[key] === 'string') env[key] = process.env[key]
  }
  env.HOME = home
  env.CODEX_HOME = codexHome
  env.DSH_HOME = dshHome
  env.TZ = HARNESS_TIME_ZONE
  env.SHELL = '/bin/bash'
  env.NO_PROXY = '127.0.0.1,localhost,::1'
  env.no_proxy = env.NO_PROXY
  env.MOCK_API_KEY = 'mock-key'
  if (modal) env.DSH_PERMISSION_MODE = modal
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

function runCommand(command, args, { cwd, env, timeoutMs, onSpawn }) {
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
      else if (code !== 0) settle(rejectPromise, new Error(`command exited ${code}${signal ? ` (signal ${signal})` : ''}\n${stdout}\n${stderr}`))
      else settle(resolvePromise, { stdout, stderr })
    })
  })
}

function presetOverrideYaml() {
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
  block = block.replace(/^[ \t]*webFetch:[^\n]*(?:\n|$)/m, '')
  return block.replace('includeDshSkills: true', 'includeDshSkills: false\n          webFetch: false')
}


function dshPatch({ gatewayUrl, model, effort, mcpServers = [] }) {
  const mcpRows = mcpServers.length === 0 ? '' : `- insert:
    ${mcpServers.map((server) => `- id: mcp-${server.name}
      name: '@deepseek-ai/dsh-mcp-client'
      ${server.expandTemplates === true ? 'inject: [credentials]\n      ' : ''}config:
        serverName: ${server.name}
        transport: stdio
        command: ${JSON.stringify(server.command)}
        args: [${(server.args ?? []).map((arg) => JSON.stringify(arg)).join(', ')}]${
  server.dshEnv !== undefined || server.env !== undefined
    ? `\n        env:\n${Object.entries(server.dshEnv ?? server.env ?? {}).map(([key, value]) => `          ${key}: ${JSON.stringify(value)}`).join('\n')}`
    : ''
}${server.expandTemplates === true ? '\n        expandTemplates: true' : ''}
        failOnStartupError: true`).join('\n    ')}
`
  return `${mcpRows}${presetOverrideYaml()}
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
          - id: ${model}
            name: ${model}
            contextWindow: 1000000
            maxTokens: 128000
            input:
              - text
              - image
            reasoningEfforts:
              off: none
              low: low
              medium: medium
              high: high
              xhigh: xhigh
              max: max
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: codex-replica
    model: ${model}
    reasoningEffort: ${effort}
- id: codex-replica-bridge
  name: '${PACKAGE_SPECIFIER}/provider'
  config:
    bindings:
      - provider: codex-replica
        upstreamProvider: wbcn
        displayName: Codex Replica (Mock Parity)
        transport: responses
        auth: api-key
        baseURL: ${gatewayUrl}/v1
        apiKeyEnv: MOCK_API_KEY
- id: agent-preset-registry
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

function okResponse(text = 'OK') {
  return {
    output: [{
      id: 'msg_ok', type: 'message', status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text, annotations: [] }],
    }],
  }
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
    fixture: { maxRequests: 12, responses: [okResponse('OK')] },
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

function edgeCaseScenario() {
  return {
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'workspace-write',
    prompt: 'Exercise the requested tools and report the outcome.',
    fixture: {
      maxRequests: 16,
      responses: [
        { output: [{ id: 'fc_pty', type: 'function_call', status: 'completed', call_id: 'call_pty', name: 'exec_command', arguments: JSON.stringify({ cmd: "printf 'PTY-OK'", tty: true, yield_time_ms: 1000 }) }] },
        { output: [{ id: 'fc_unknown', type: 'function_call', status: 'completed', call_id: 'call_unknown', name: 'write_stdin', arguments: JSON.stringify({ session_id: 999999, chars: '', yield_time_ms: 100 }) }] },
        { output: [{ id: 'ctc_badpatch', type: 'custom_tool_call', status: 'completed', call_id: 'call_badpatch', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: missing-here.txt\n@@\n-nope\n+yes\n*** End Patch\n' }] },
        { output: [{ id: 'fc_missing_image', type: 'function_call', status: 'completed', call_id: 'call_missing_image', name: 'view_image', arguments: JSON.stringify({ path: '/nonexistent/codex-parity-image.png' }) }] },
        { output: [{ id: 'fc_sleep', type: 'function_call', status: 'completed', call_id: 'call_sleep_session', name: 'exec_command', arguments: JSON.stringify({ cmd: 'sleep 5', tty: true, yield_time_ms: 100 }) }] },
        okResponse('ALL-DONE'),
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

function followupScenario() {
  return {
    model: 'gpt-5.5',
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Reply with exactly FIRST-REPLY.',
    followup: 'Reply with exactly SECOND-REPLY.',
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


function mcpFlowBase(model) {
  return {
    model,
    effort: model.startsWith('gpt-6') ? 'low' : 'medium',
    sandbox: 'workspace-write',
    mcpServers: [{ name: 'mock', command: process.execPath, args: [mockMcpParityServer] }],
    prompt: 'Exercise the mock MCP server tools and report the results.',
  }
}

function classicMcpFlowScenario() {
  const scenario = mcpFlowBase('gpt-5.5')
  scenario.fixture = {
    maxRequests: 24,
    responses: [
      { output: [
        { id: 'tsc_mcp_1', type: 'tool_search_call', status: 'completed', call_id: 'call_search_mcp', execution: 'client', arguments: { query: 'echo rich kitchen big', limit: 8 } },
      ] },
      { output: [
        { id: 'tsc_mcp_2', type: 'tool_search_call', status: 'completed', call_id: 'call_search_mcp_rich', execution: 'client', arguments: { query: 'rich kitchen big', limit: 8 } },
      ] },
      { output: [
        { id: 'fc_echo', type: 'function_call', status: 'completed', call_id: 'call_mcp_echo', namespace: 'mcp__mock', name: 'echo', arguments: JSON.stringify({ text: 'MCP-PARITY' }) },
      ] },
      { output: [
        { id: 'fc_rich', type: 'function_call', status: 'completed', call_id: 'call_mcp_rich', namespace: 'mcp__mock', name: 'rich', arguments: JSON.stringify({ mode: 'safe', nested: { count: 3, tags: ['a'] }, choice: 7 }) },
      ] },
      { output: [
        { id: 'fc_structured', type: 'function_call', status: 'completed', call_id: 'call_mcp_structured', namespace: 'mcp__mock', name: 'structured', arguments: '{}' },
      ] },
      { output: [
        { id: 'fc_multi', type: 'function_call', status: 'completed', call_id: 'call_mcp_multi', namespace: 'mcp__mock', name: 'multi', arguments: '{}' },
      ] },
      { output: [
        { id: 'fc_fail', type: 'function_call', status: 'completed', call_id: 'call_mcp_fail', namespace: 'mcp__mock', name: 'fail', arguments: '{}' },
      ] },
      { output: [
        { id: 'fc_empty', type: 'function_call', status: 'completed', call_id: 'call_mcp_empty', namespace: 'mcp__mock', name: 'empty', arguments: '{}' },
      ] },
      { output: [
        { id: 'fc_output_schema', type: 'function_call', status: 'completed', call_id: 'call_mcp_output_schema', namespace: 'mcp__mock', name: 'output_schema', arguments: '{}' },
      ] },
      { output: [
        { id: 'fc_rpc_error', type: 'function_call', status: 'completed', call_id: 'call_mcp_rpc_error', namespace: 'mcp__mock', name: 'rpc_error', arguments: '{}' },
      ] },
      okResponse('MCP-CLASSIC-DONE'),
    ],
  }
  return scenario
}

function rliteMcpFlowScenario() {
  const scenario = mcpFlowBase('gpt-6.3-astra')
  const source = [
    'text(JSON.stringify(ALL_TOOLS.filter((t) => t.name.startsWith("mcp__"))))',
    'const echo = await tools.mcp__mock__echo({ text: "RLITE-MCP-PARITY" })',
    'text("ECHO_RESULT=" + JSON.stringify(echo))',
    'const rich = await tools.mcp__mock__rich({ mode: "safe", nested: { count: 2, tags: ["rlite"] }, choice: "x" })',
    'text("RICH_RESULT=" + JSON.stringify(rich))',
    'const structured = await tools.mcp__mock__structured({})',
    'text("STRUCTURED_RESULT=" + JSON.stringify(structured))',
    'const multi = await tools.mcp__mock__multi({})',
    'text("MULTI_RESULT=" + JSON.stringify(multi))',
    'let failed = "none"',
    'try { await tools.mcp__mock__fail({}) } catch (error) { failed = String(error && error.message || error) }',
    'text("FAIL_RESULT=" + failed)',
    'const empty = await tools.mcp__mock__empty({})',
    'text("EMPTY_RESULT=" + JSON.stringify(empty))',
    '',
  ].join('\n')
  scenario.fixture = {
    maxRequests: 12,
    responses: [
      { output: [
        { id: 'ctc_mcp_rlite', type: 'custom_tool_call', status: 'completed', call_id: 'call_rlite_mcp', name: 'exec', input: source },
      ] },
      okResponse('MCP-RLITE-DONE'),
    ],
  }
  return scenario
}


function rliteMcpErrorsScenario() {
  const scenario = mcpFlowBase('gpt-6.3-astra')
  const source = [
    'const out = {}',
    'try { out.fail = await tools.mcp__mock__fail({}) } catch (e) { out.failErr = String((e && e.message) || e) }',
    'try { out.rpc = await tools.mcp__mock__rpc_error({}) } catch (e) { out.rpcErr = String((e && e.message) || e) }',
    'try { out.missing = await tools.mcp__mock__output_schema_missing({}) } catch (e) { out.missingErr = String((e && e.message) || e) }',
    'try { out.schema = await tools.mcp__mock__output_schema({}) } catch (e) { out.schemaErr = String((e && e.message) || e) }',
    'text(JSON.stringify(out))',
    'text("SECOND")',
    '',
  ].join('\n')
  scenario.fixture = {
    maxRequests: 8,
    responses: [
      { output: [{ id: 'ctc_errors', type: 'custom_tool_call', status: 'completed', call_id: 'call_rlite_errors', name: 'exec', input: source }] },
      okResponse('MCP-RLITE-ERRORS-DONE'),
    ],
  }
  return scenario
}


function classicMcpResourcesScenario() {
  const scenario = mcpFlowBase('gpt-5.5')
  const call = (id, callId, name, args) => ({
    id, type: 'function_call', status: 'completed', call_id: callId, name, arguments: JSON.stringify(args),
  })
  scenario.fixture = {
    maxRequests: 12,
    responses: [
      { output: [call('fc_l1', 'call_l1', 'list_mcp_resources', {})] },
      { output: [call('fc_l2', 'call_l2', 'list_mcp_resources', { server: 'mock' })] },
      { output: [call('fc_t1', 'call_t1', 'list_mcp_resource_templates', {})] },
      { output: [call('fc_r1', 'call_r1', 'read_mcp_resource', { server: 'mock', uri: 'mock://greeting' })] },
      { output: [call('fc_l3', 'call_l3', 'list_mcp_resources', { server: 'unknown' })] },
      okResponse('MCP-RESOURCES-DONE'),
    ],
  }
  return scenario
}

function classicMcpErrorsScenario() {
  const scenario = mcpFlowBase('gpt-5.5')
  scenario.fixture = {
    maxRequests: 8,
    responses: [
      { output: [{ id: 'tsc_err', type: 'tool_search_call', status: 'completed', call_id: 'call_search_err', execution: 'client', arguments: { query: 'output_schema_missing', limit: 8 } }] },
      { output: [{ id: 'fc_missing', type: 'function_call', status: 'completed', call_id: 'call_mcp_missing', namespace: 'mcp__mock', name: 'output_schema_missing', arguments: '{}' }] },
      okResponse('MCP-ERRORS-DONE'),
    ],
  }
  return scenario
}

function mcpContentScenario(model) {
  const scenario = mcpFlowBase(model)
  if (model.startsWith('gpt-6')) {
    const source = [
      'const blocks = await tools.mcp__mock__content_blocks({})',
      'text(JSON.stringify(blocks))',
      'const img = await tools.mcp__mock__image_only({})',
      'image(img.content[0])',
      'const aud = await tools.mcp__mock__audio_only({})',
      'audio(aud.content[0])',
      'const link = await tools.mcp__mock__resource_link_only({})',
      'text(JSON.stringify(link))',
      'const minimal = await tools.mcp__mock__minimal_resource_link({})',
      'text(JSON.stringify(minimal))',
      'const structuredBlocks = await tools.mcp__mock__structured_blocks({})',
      'text(JSON.stringify(structuredBlocks))',
      'const structuredEmpty = await tools.mcp__mock__structured_empty({})',
      'text(JSON.stringify(structuredEmpty))',
      'const embedded = await tools.mcp__mock__embedded_resource({})',
      'text(JSON.stringify(embedded))',
      '',
    ].join('\n')
    scenario.fixture = {
      maxRequests: 8,
      responses: [
        { output: [
          { id: 'ctc_mcp_content', type: 'custom_tool_call', status: 'completed', call_id: 'call_rlite_mcp_content', name: 'exec', input: source },
        ] },
        okResponse('MCP-RLITE-CONTENT-DONE'),
      ],
    }
    return scenario
  }
  const call = (id, callId, name, args = {}) => ({
    id, type: 'function_call', status: 'completed', call_id: callId, namespace: 'mcp__mock', name, arguments: JSON.stringify(args),
  })
  scenario.fixture = {
    maxRequests: 24,
    responses: [
      { output: [call('fc_blocks', 'call_blocks', 'content_blocks')] },
      { output: [call('fc_image_only', 'call_image_only', 'image_only')] },
      { output: [call('fc_audio_only', 'call_audio_only', 'audio_only')] },
      { output: [call('fc_link_only', 'call_link_only', 'resource_link_only')] },
      { output: [call('fc_min_link', 'call_min_link', 'minimal_resource_link')] },
      { output: [call('fc_struct_blocks', 'call_struct_blocks', 'structured_blocks')] },
      { output: [call('fc_struct_empty', 'call_struct_empty', 'structured_empty')] },
      { output: [call('fc_embedded', 'call_embedded', 'embedded_resource')] },
      okResponse('MCP-CONTENT-DONE'),
    ],
  }
  return scenario
}

function classicMcpContentScenario() {
  return mcpContentScenario('gpt-5.5')
}

function rliteMcpContentScenario() {
  return mcpContentScenario('gpt-6.3-astra')
}

function mcpHostLimitsScenario(model) {
  const scenario = mcpFlowBase(model)
  if (model.startsWith('gpt-6')) {
    const source = [
      'const results = {}',
      'results.missing = await tools.mcp__mock__output_schema_missing({})',
      'results.invalid = await tools.mcp__mock__output_schema_invalid({})',
      'results.schemaNull = await tools.mcp__mock__output_schema_null({})',
      'results.structuredNull = await tools.mcp__mock__structured_null({})',
      'results.imageDataUrl = await tools.mcp__mock__image_data_url({})',
      'results.audioDataUrl = await tools.mcp__mock__audio_data_url({})',
      'results.iserrorBlocks = await tools.mcp__mock__iserror_blocks({})',
      'results.iserrorStructured = await tools.mcp__mock__iserror_structured({})',
      'for (const [key, value] of Object.entries(results)) text(key + "=" + JSON.stringify(value))',
      '',
    ].join('\n')
    scenario.fixture = {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_host_limits', type: 'custom_tool_call', status: 'completed', call_id: 'call_rlite_host_limits', name: 'exec', input: source }] },
        okResponse('MCP-RLITE-HOST-LIMITS-DONE'),
      ],
    }
    return scenario
  }
  const call = (id, callId, name) => ({
    id, type: 'function_call', status: 'completed', call_id: callId, namespace: 'mcp__mock', name, arguments: '{}',
  })
  scenario.fixture = {
    maxRequests: 16,
    responses: [
      { output: [call('fc_hl_missing', 'call_hl_missing', 'output_schema_missing')] },
      { output: [call('fc_hl_invalid', 'call_hl_invalid', 'output_schema_invalid')] },
      { output: [call('fc_hl_schema_null', 'call_hl_schema_null', 'output_schema_null')] },
      { output: [call('fc_hl_struct_null', 'call_hl_struct_null', 'structured_null')] },
      { output: [call('fc_hl_image_url', 'call_hl_image_url', 'image_data_url')] },
      { output: [call('fc_hl_audio_url', 'call_hl_audio_url', 'audio_data_url')] },
      { output: [call('fc_hl_iserror_blocks', 'call_hl_iserror_blocks', 'iserror_blocks')] },
      { output: [call('fc_hl_iserror_struct', 'call_hl_iserror_struct', 'iserror_structured')] },
      okResponse('MCP-HOST-LIMITS-DONE'),
    ],
  }
  return scenario
}

function classicMcpHostLimitsScenario() {
  return mcpHostLimitsScenario('gpt-5.5')
}

function rliteMcpHostLimitsScenario() {
  return mcpHostLimitsScenario('gpt-6.3-astra')
}

function mcpResidualScenario(model) {
  const scenario = mcpFlowBase(model)
  if (model.startsWith('gpt-6')) {
    const source = [
      'text("uncompilable=" + JSON.stringify(await tools.mcp__mock__output_schema_uncompilable({})))',
      'text("nonstandard=" + JSON.stringify(await tools.mcp__mock__content_blocks_nonstandard({})))',
      'text("structuredOrder=" + JSON.stringify(await tools.mcp__mock__structured_key_order({})))',
      '',
    ].join('\n')
    scenario.fixture = {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_mcp_residual', type: 'custom_tool_call', status: 'completed', call_id: 'call_rlite_mcp_residual', name: 'exec', input: source }] },
        okResponse('MCP-RLITE-RESIDUAL-DONE'),
      ],
    }
    return scenario
  }
  const call = (id, callId, name) => ({
    id, type: 'function_call', status: 'completed', call_id: callId, namespace: 'mcp__mock', name, arguments: '{}',
  })
  scenario.fixture = {
    maxRequests: 12,
    responses: [
      { output: [call('fc_r_uncompilable', 'call_r_uncompilable', 'output_schema_uncompilable')] },
      { output: [call('fc_r_nonstandard', 'call_r_nonstandard', 'content_blocks_nonstandard')] },
      { output: [call('fc_r_structured_order', 'call_r_structured_order', 'structured_key_order')] },
      okResponse('MCP-RESIDUAL-DONE'),
    ],
  }
  return scenario
}

function classicMcpResidualScenario() {
  return mcpResidualScenario('gpt-5.5')
}

function rliteMcpResidualScenario() {
  return mcpResidualScenario('gpt-6.3-astra')
}

const MCP_REDACTION_SECRET = 'mcp parity/secret+9f3a'

function mcpRedactionScenario(model) {
  const scenario = mcpFlowBase(model)
  scenario.mcpServers = [{
    name: 'mock',
    command: process.execPath,
    args: [mockMcpParityServer],
    env: { MCP_PARITY_SECRET: MCP_REDACTION_SECRET },
    dshEnv: { MCP_PARITY_SECRET: '${credential:MCP_PARITY_SECRET}' },
    expandTemplates: true,
  }]
  scenario.dshEnvExtra = { MCP_PARITY_SECRET: MCP_REDACTION_SECRET }
  scenario.redactReplacements = [MCP_REDACTION_SECRET, encodeURIComponent(MCP_REDACTION_SECRET)]
  if (model.startsWith('gpt-6')) {
    const source = [
      'text("blocks=" + JSON.stringify(await tools.mcp__mock__iserror_secret_blocks({})))',
      'text("structured=" + JSON.stringify(await tools.mcp__mock__iserror_secret_structured({})))',
      'text("structuredOnly=" + JSON.stringify(await tools.mcp__mock__iserror_secret_structured_only({})))',
      '',
    ].join('\n')
    scenario.fixture = {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_mcp_redaction', type: 'custom_tool_call', status: 'completed', call_id: 'call_rlite_mcp_redaction', name: 'exec', input: source }] },
        okResponse('MCP-RLITE-REDACTION-DONE'),
      ],
    }
    return scenario
  }
  const call = (id, callId, name) => ({
    id, type: 'function_call', status: 'completed', call_id: callId, namespace: 'mcp__mock', name, arguments: '{}',
  })
  scenario.fixture = {
    maxRequests: 12,
    responses: [
      { output: [call('fc_redact_blocks', 'call_redact_blocks', 'iserror_secret_blocks')] },
      { output: [call('fc_redact_structured', 'call_redact_structured', 'iserror_secret_structured')] },
      { output: [call('fc_redact_structured_only', 'call_redact_structured_only', 'iserror_secret_structured_only')] },
      okResponse('MCP-REDACTION-DONE'),
    ],
  }
  return scenario
}

function classicMcpRedactionScenario() {
  return mcpRedactionScenario('gpt-5.5')
}

function rliteMcpRedactionScenario() {
  return mcpRedactionScenario('gpt-6.3-astra')
}

const MCP_CONTENT_EDGE_TOOLS = [
  'content_extra_fields',
  'invalid_content_blocks',
  'image_no_mime',
  'image_mime_alias',
  'image_payload_edges',
  'audio_no_mime',
  'audio_short',
  'audio_only',
  'audio_bad_base64',
  'audio_unsupported_mime',
  'resource_link_invalid',
  'resource_invalid',
]

function mcpEncryptedContentScenario(model) {
  const scenario = mcpFlowBase(model)
  scenario.prompt = 'Exercise encrypted MCP content blocks and report the results.'
  if (model.startsWith('gpt-6')) {
    const source = [
      'text("encrypted_text=" + JSON.stringify(await tools.mcp__mock__encrypted_text({})))',
      'text("encrypted_structured=" + JSON.stringify(await tools.mcp__mock__encrypted_structured({})))',
      '',
    ].join('\n')
    scenario.fixture = {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_mcp_encrypted', type: 'custom_tool_call', status: 'completed', call_id: 'call_rlite_mcp_encrypted', name: 'exec', input: source }] },
        { output: [{ id: 'fc_rlite_encrypted_text', type: 'function_call', status: 'completed', call_id: 'call_rlite_encrypted_text', namespace: 'mcp__mock', name: 'encrypted_text', arguments: '{}' }] },
        { output: [{ id: 'fc_rlite_encrypted_structured', type: 'function_call', status: 'completed', call_id: 'call_rlite_encrypted_structured', namespace: 'mcp__mock', name: 'encrypted_structured', arguments: '{}' }] },
        okResponse('MCP-RLITE-ENCRYPTED-DONE'),
      ],
    }
    return scenario
  }
  const call = (id, callId, name) => ({
    id, type: 'function_call', status: 'completed', call_id: callId, namespace: 'mcp__mock', name, arguments: '{}',
  })
  scenario.fixture = {
    maxRequests: 8,
    responses: [
      { output: [call('fc_encrypted_text', 'call_encrypted_text', 'encrypted_text')] },
      { output: [call('fc_encrypted_structured', 'call_encrypted_structured', 'encrypted_structured')] },
      okResponse('MCP-ENCRYPTED-DONE'),
    ],
  }
  return scenario
}

function classicMcpEncryptedContentScenario() {
  return mcpEncryptedContentScenario('gpt-5.5')
}

function rliteMcpEncryptedContentScenario() {
  return mcpEncryptedContentScenario('gpt-6.3-astra')
}

function mcpContentEdgesScenario(model) {
  const scenario = mcpFlowBase(model)
  scenario.prompt = 'Exercise MCP content edge cases and audio behavior.'
  if (model.startsWith('gpt-6')) {
    const source = [
      ...MCP_CONTENT_EDGE_TOOLS.map((name) => `text(${JSON.stringify(`${name}=`)} + JSON.stringify(await tools.mcp__mock__${name}({})))`),
      '',
    ].join('\n')
    const directTools = [
      'content_extra_fields',
      'image_payload_edges',
      'audio_short',
      'audio_only',
      'audio_bad_base64',
      'audio_unsupported_mime',
    ]
    scenario.fixture = {
      maxRequests: 12,
      responses: [
        { output: [{ id: 'ctc_mcp_content_edges', type: 'custom_tool_call', status: 'completed', call_id: 'call_rlite_mcp_content_edges', name: 'exec', input: source }] },
        ...directTools.map((name) => ({
          output: [{
            id: `fc_direct_${name}`,
            type: 'function_call',
            status: 'completed',
            call_id: `call_rlite_direct_${name}`,
            namespace: 'mcp__mock',
            name,
            arguments: '{}',
          }],
        })),
        okResponse('MCP-RLITE-CONTENT-EDGES-DONE'),
      ],
    }
    return scenario
  }
  const call = (id, callId, name) => ({
    id, type: 'function_call', status: 'completed', call_id: callId, namespace: 'mcp__mock', name, arguments: '{}',
  })
  scenario.fixture = {
    maxRequests: 16,
    responses: [
      ...MCP_CONTENT_EDGE_TOOLS.map((name) => ({ output: [call(`fc_ce_${name}`, `call_ce_${name}`, name)] })),
      okResponse('MCP-CONTENT-EDGES-DONE'),
    ],
  }
  return scenario
}

function classicMcpContentEdgesScenario() {
  return mcpContentEdgesScenario('gpt-5.5')
}

function rliteMcpContentEdgesScenario() {
  return mcpContentEdgesScenario('gpt-6.3-astra')
}

function rliteMcpAudioUnsupportedScenario() {
  return mcpContentEdgesScenario('gpt-6.2-sol')
}

function mcpAudioBudgetScenario(model) {
  const scenario = mcpFlowBase(model)
  scenario.prompt = 'Exercise MCP audio data URLs and history budgeting.'
  const directTools = [
    'audio_large_unreadable',
    'audio_large_mixed',
    'audio_data_url_edges',
    'audio_duration_boundary',
    'audio_large_invalid',
  ]
  if (model.startsWith('gpt-6')) {
    const source = [
      'const large = await tools.mcp__mock__audio_large_unreadable({})',
      'text("large=" + JSON.stringify({ dataLen: large.content[0].data.length, mime: large.content[0].mimeType, isError: large.isError }))',
      'const mixed = await tools.mcp__mock__audio_large_mixed({})',
      'text("mixed=" + JSON.stringify(mixed.content.map((b) => b.type === "audio" ? { type: b.type, dataLen: b.data.length, mimeType: b.mimeType } : b)))',
      'const edges = await tools.mcp__mock__audio_data_url_edges({})',
      'text("edges=" + JSON.stringify(edges))',
      'const boundary = await tools.mcp__mock__audio_duration_boundary({})',
      'text("boundary=" + JSON.stringify(boundary.content.map((b) => b.type === "audio" ? { type: b.type, dataLen: b.data.length, mimeType: b.mimeType } : b)))',
      'const invalid = await tools.mcp__mock__audio_large_invalid({})',
      'text("invalid=" + JSON.stringify(invalid.content.map((b) => b.type === "audio" ? { type: b.type, dataLen: b.data.length, mimeType: b.mimeType } : b)))',
      '',
    ].join('\n')
    scenario.fixture = {
      maxRequests: 12,
      responses: [
        { output: [{ id: 'ctc_mcp_audio_budget', type: 'custom_tool_call', status: 'completed', call_id: 'call_rlite_mcp_audio_budget', name: 'exec', input: source }] },
        ...directTools.map((name) => ({
          output: [{
            id: `fc_audio_${name}`,
            type: 'function_call',
            status: 'completed',
            call_id: `call_rlite_audio_${name}`,
            namespace: 'mcp__mock',
            name,
            arguments: '{}',
          }],
        })),
        okResponse('MCP-RLITE-AUDIO-BUDGET-DONE'),
      ],
    }
    return scenario
  }
  const call = (id, callId, name) => ({
    id, type: 'function_call', status: 'completed', call_id: callId, namespace: 'mcp__mock', name, arguments: '{}',
  })
  scenario.fixture = {
    maxRequests: 12,
    responses: [
      ...directTools.map((name) => ({ output: [call(`fc_audio_${name}`, `call_audio_${name}`, name)] })),
      okResponse('MCP-AUDIO-BUDGET-DONE'),
    ],
  }
  return scenario
}

function classicMcpAudioBudgetScenario() {
  return mcpAudioBudgetScenario('gpt-5.5')
}

function rliteMcpAudioBudgetScenario() {
  return mcpAudioBudgetScenario('gpt-6.3-astra')
}

function mcpImageEdgesScenario(model) {
  const scenario = mcpFlowBase(model)
  scenario.prompt = 'Exercise MCP image validation and detail edges.'
  const tools = ['image_detail_variants', 'image_data_edges', 'image_formats']
  if (model.startsWith('gpt-6')) {
    const source = [
      ...tools.map((name) => `text(${JSON.stringify(`${name}=`)} + JSON.stringify(await tools.mcp__mock__${name}({})))`),
      '',
    ].join('\n')
    scenario.fixture = {
      maxRequests: 12,
      responses: [
        { output: [{ id: 'ctc_mcp_image_edges', type: 'custom_tool_call', status: 'completed', call_id: 'call_rlite_mcp_image_edges', name: 'exec', input: source }] },
        ...tools.map((name) => ({
          output: [{
            id: `fc_image_direct_${name}`,
            type: 'function_call',
            status: 'completed',
            call_id: `call_rlite_image_${name}`,
            namespace: 'mcp__mock',
            name,
            arguments: '{}',
          }],
        })),
        okResponse('MCP-RLITE-IMAGE-EDGES-DONE'),
      ],
    }
    return scenario
  }
  const call = (id, callId, name) => ({
    id, type: 'function_call', status: 'completed', call_id: callId, namespace: 'mcp__mock', name, arguments: '{}',
  })
  scenario.fixture = {
    maxRequests: 10,
    responses: [
      ...tools.map((name) => ({ output: [call(`fc_image_${name}`, `call_image_${name}`, name)] })),
      okResponse('MCP-IMAGE-EDGES-DONE'),
    ],
  }
  return scenario
}

function classicMcpImageEdgesScenario() {
  return mcpImageEdgesScenario('gpt-5.5')
}

function rliteMcpImageEdgesScenario() {
  return mcpImageEdgesScenario('gpt-6.3-astra')
}

const MCP_TYPED_VALIDATION_VARIANTS = [
  'icons_theme_bogus',
  'icons_theme_dark',
  'icons_sizes_empty',
  'icons_sizes_bad',
  'resource_text_nonstring_blob',
  'resource_meta_bad',
  'top_iserror_string',
  'top_iserror_null',
  'top_iserror_missing',
  'top_meta_string',
  'top_meta_object',
  'top_unknown_field',
  'top_structured_null',
]

function mcpTypedValidationScenario(model) {
  const scenario = mcpFlowBase(model)
  scenario.prompt = 'Exercise MCP typed result validation variants.'
  if (model.startsWith('gpt-6')) {
    const source = [
      ...MCP_TYPED_VALIDATION_VARIANTS.map((variant) => `try { text(${JSON.stringify(`${variant}=`)} + JSON.stringify(await tools.mcp__mock__validation_variant({ variant: ${JSON.stringify(variant)} }))) } catch (e) { text(${JSON.stringify(`${variant}_err=`)} + String((e && e.message) || e)) }`),
      '',
    ].join('\n')
    scenario.fixture = {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_mcp_typed_validation', type: 'custom_tool_call', status: 'completed', call_id: 'call_rlite_mcp_typed_validation', name: 'exec', input: source }] },
        okResponse('MCP-RLITE-TYPED-VALIDATION-DONE'),
      ],
    }
    return scenario
  }
  const call = (id, callId, variant) => ({
    id, type: 'function_call', status: 'completed', call_id: callId, namespace: 'mcp__mock', name: 'validation_variant', arguments: JSON.stringify({ variant }),
  })
  scenario.fixture = {
    maxRequests: 28,
    responses: [
      ...MCP_TYPED_VALIDATION_VARIANTS.map((variant) => ({ output: [call(`fc_tv_${variant}`, `call_tv_${variant}`, variant)] })),
      okResponse('MCP-TYPED-VALIDATION-DONE'),
    ],
  }
  return scenario
}

function classicMcpTypedValidationScenario() {
  return mcpTypedValidationScenario('gpt-5.5')
}

function rliteMcpTypedValidationScenario() {
  return mcpTypedValidationScenario('gpt-6.3-astra')
}

function mcpRichResourcesScenario(model) {
  const scenario = mcpFlowBase(model)
  scenario.prompt = 'Exercise rich MCP resource listing, pagination, and read errors.'
  scenario.mcpServers = [{ name: 'mock', command: process.execPath, args: [mockMcpParityServer, '--paginate', '--rich-resources'] }]
  if (model.startsWith('gpt-6')) {
    const source = [
      'text("all=" + JSON.stringify(await tools.list_mcp_resources({})))',
      'text("server=" + JSON.stringify(await tools.list_mcp_resources({ server: "mock" })))',
      'text("page2=" + JSON.stringify(await tools.list_mcp_resources({ server: "mock", cursor: "res-page-2" })))',
      'text("allTemplates=" + JSON.stringify(await tools.list_mcp_resource_templates({})))',
      'text("templates=" + JSON.stringify(await tools.list_mcp_resource_templates({ server: "mock" })))',
      'text("templatePage2=" + JSON.stringify(await tools.list_mcp_resource_templates({ server: "mock", cursor: "tpl-page-2" })))',
      'text("read=" + JSON.stringify(await tools.read_mcp_resource({ server: "mock", uri: "mock://rich" })))',
      'try { await tools.read_mcp_resource({ server: "mock", uri: "mock://missing" }) } catch (e) { text("missingErr=" + String((e && e.message) || e)) }',
      'try { await tools.list_mcp_resources({ server: "   " }) } catch (e) { text("blankServerErr=" + String((e && e.message) || e)) }',
      'try { await tools.read_mcp_resource({ server: "mock", uri: "   " }) } catch (e) { text("blankUriErr=" + String((e && e.message) || e)) }',
      '',
    ].join('\n')
    scenario.fixture = {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_mcp_rich_resources', type: 'custom_tool_call', status: 'completed', call_id: 'call_rlite_mcp_rich_resources', name: 'exec', input: source }] },
        okResponse('MCP-RLITE-RICH-RESOURCES-DONE'),
      ],
    }
    return scenario
  }
  const call = (id, callId, name, args) => ({
    id, type: 'function_call', status: 'completed', call_id: callId, name, arguments: JSON.stringify(args),
  })
  scenario.fixture = {
    maxRequests: 20,
    responses: [
      { output: [call('fc_rr_all', 'call_rr_all', 'list_mcp_resources', {})] },
      { output: [call('fc_rr_server', 'call_rr_server', 'list_mcp_resources', { server: 'mock' })] },
      { output: [call('fc_rr_page2', 'call_rr_page2', 'list_mcp_resources', { server: 'mock', cursor: 'res-page-2' })] },
      { output: [call('fc_rt_all', 'call_rt_all', 'list_mcp_resource_templates', {})] },
      { output: [call('fc_rt_server', 'call_rt_server', 'list_mcp_resource_templates', { server: 'mock' })] },
      { output: [call('fc_rt_page2', 'call_rt_page2', 'list_mcp_resource_templates', { server: 'mock', cursor: 'tpl-page-2' })] },
      { output: [call('fc_read_rich', 'call_read_rich', 'read_mcp_resource', { server: 'mock', uri: 'mock://rich' })] },
      { output: [call('fc_read_missing', 'call_read_missing', 'read_mcp_resource', { server: 'mock', uri: 'mock://missing' })] },
      { output: [call('fc_blank_server', 'call_blank_server', 'list_mcp_resources', { server: '   ' })] },
      { output: [call('fc_blank_uri', 'call_blank_uri', 'read_mcp_resource', { server: 'mock', uri: '   ' })] },
      okResponse('MCP-RICH-RESOURCES-DONE'),
    ],
  }
  return scenario
}

function classicMcpRichResourcesScenario() {
  return mcpRichResourcesScenario('gpt-5.5')
}

function rliteMcpRichResourcesScenario() {
  return mcpRichResourcesScenario('gpt-6.3-astra')
}

const R8_TYPED_VARIANTS = [
  'annotations_null', 'annotations_last_modified_number', 'annotations_priority_null',
  'annotations_priority_string', 'annotations_audience_null', 'annotations_audience_extra',
  'annotations_extra_only', 'icons_src_empty', 'icons_src_missing', 'icons_src_null',
  'icons_theme_null', 'icons_theme_upper', 'icons_theme_empty', 'icons_sizes_null',
  'icons_mimetype_null', 'icons_not_array', 'resource_link_size_zero',
  'resource_link_size_float', 'resource_link_size_negative', 'resource_link_size_u32',
  'resource_link_uri_null', 'resource_link_missing_name', 'resource_link_meta_array',
  'resource_link_annotations_array', 'resource_text_empty_blob', 'resource_text_null_blob',
  'resource_blob_null_text', 'resource_uri_missing', 'resource_mime_number',
  'resource_resource_null', 'content_null_entry', 'type_missing', 'type_null',
  'type_number', 'text_missing', 'text_number', 'image_mime_empty', 'image_data_empty',
  'top_iserror_number', 'top_meta_array', 'top_content_null',
]

const R8_TYPED_CLASSIC_VARIANTS = [
  'annotations_null', 'annotations_priority_null', 'annotations_extra_only',
  'icons_src_empty', 'icons_theme_upper', 'icons_not_array',
  'resource_link_size_float', 'resource_text_empty_blob', 'resource_text_null_blob',
  'content_null_entry', 'type_missing', 'top_content_null', 'top_iserror_number',
]

function mcpTypedValidationExtendedScenario(model) {
  const scenario = mcpFlowBase(model)
  scenario.prompt = 'Exercise extended MCP typed validation variants.'
  if (model.startsWith('gpt-6')) {
    const source = [
      ...R8_TYPED_VARIANTS.map((variant) => `try { text(${JSON.stringify(`${variant}=`)} + JSON.stringify(await tools.mcp__mock__validation_variant({ variant: ${JSON.stringify(variant)} }))) } catch (e) { text(${JSON.stringify(`${variant}_err=`)} + String((e && e.message) || e)) }`),
      '',
    ].join('\n')
    scenario.fixture = {
      maxRequests: 4,
      responses: [
        { output: [{ id: 'ctc_r8_typed', type: 'custom_tool_call', status: 'completed', call_id: 'call_r8_typed', name: 'exec', input: source }] },
        okResponse('R8-TYPED-DONE'),
      ],
    }
    return scenario
  }
  const call = (id, callId, variant) => ({
    id, type: 'function_call', status: 'completed', call_id: callId, namespace: 'mcp__mock', name: 'validation_variant', arguments: JSON.stringify({ variant }),
  })
  scenario.fixture = {
    maxRequests: 20,
    responses: [
      ...R8_TYPED_CLASSIC_VARIANTS.map((variant) => ({ output: [call(`fc_r8_tv_${variant}`, `call_r8_tv_${variant}`, variant)] })),
      okResponse('R8-TYPED-DONE'),
    ],
  }
  return scenario
}

function classicMcpTypedValidationExtendedScenario() {
  return mcpTypedValidationExtendedScenario('gpt-5.5')
}

function rliteMcpTypedValidationExtendedScenario() {
  return mcpTypedValidationExtendedScenario('gpt-6.3-astra')
}

function mcpResourceEdgeErrorsScenario(model) {
  const scenario = mcpFlowBase(model)
  scenario.prompt = 'Exercise malformed MCP resource results and exact errors.'
  const listVariants = [
    'missing-resources', 'null-resources', 'resources-string', 'item-missing-uri',
    'item-missing-name', 'item-bad-name', 'item-bad-icons', 'item-bad-theme',
    'item-bad-annotations', 'item-extra', 'bad-next-cursor', 'null-next-cursor',
    'empty-next-cursor',
  ]
  const templateVariants = [
    'missing-templates', 'null-templates', 'templates-string', 'item-missing-uri',
    'item-missing-name', 'item-bad-icons', 'item-bad-theme', 'item-extra',
    'bad-next-cursor',
  ]
  const readVariants = [
    'missing-contents', 'null-contents', 'contents-string', 'item-missing-uri',
    'item-missing-text', 'item-text-number', 'item-meta-string', 'result-meta-string',
    'result-extra', 'both-text-blob', 'content-annotations',
  ]
  if (!model.startsWith('gpt-6')) {
    const call = (id, callId, name, args) => ({
      id, type: 'function_call', status: 'completed', call_id: callId, name, arguments: JSON.stringify(args),
    })
    const classicList = ['missing-resources', 'item-missing-uri', 'item-bad-theme', 'item-extra', 'bad-next-cursor', 'null-next-cursor', 'empty-next-cursor']
    const classicTemplates = ['missing-templates', 'item-bad-theme', 'item-extra']
    const classicRead = ['missing-contents', 'item-missing-text', 'result-meta-string', 'result-extra', 'both-text-blob']
    scenario.fixture = {
      maxRequests: 24,
      responses: [
        ...classicList.map((v) => ({ output: [call(`fc_r8_list_${v}`, `call_r8_list_${v}`, 'list_mcp_resources', { server: 'mock', cursor: `malformed:${v}` })] })),
        ...classicTemplates.map((v) => ({ output: [call(`fc_r8_tpl_${v}`, `call_r8_tpl_${v}`, 'list_mcp_resource_templates', { server: 'mock', cursor: `malformed:${v}` })] })),
        ...classicRead.map((v) => ({ output: [call(`fc_r8_read_${v}`, `call_r8_read_${v}`, 'read_mcp_resource', { server: 'mock', uri: `mock://malformed/${v}` })] })),
        okResponse('R8-RESOURCES-DONE'),
      ],
    }
    return scenario
  }
  const source = [
    ...listVariants.map((v) => `try { text(${JSON.stringify(`list:${v}=`)} + JSON.stringify(await tools.list_mcp_resources({ server: "mock", cursor: ${JSON.stringify(`malformed:${v}`)} }))) } catch (e) { text(${JSON.stringify(`list:${v}_err=`)} + String((e && e.message) || e)) }`),
    ...templateVariants.map((v) => `try { text(${JSON.stringify(`tpl:${v}=`)} + JSON.stringify(await tools.list_mcp_resource_templates({ server: "mock", cursor: ${JSON.stringify(`malformed:${v}`)} }))) } catch (e) { text(${JSON.stringify(`tpl:${v}_err=`)} + String((e && e.message) || e)) }`),
    ...readVariants.map((v) => `try { text(${JSON.stringify(`read:${v}=`)} + JSON.stringify(await tools.read_mcp_resource({ server: "mock", uri: ${JSON.stringify(`mock://malformed/${v}`)} }))) } catch (e) { text(${JSON.stringify(`read:${v}_err=`)} + String((e && e.message) || e)) }`),
    '',
  ].join('\n')
  scenario.fixture = {
    maxRequests: 4,
    responses: [
      { output: [{ id: 'ctc_r8_resources', type: 'custom_tool_call', status: 'completed', call_id: 'call_r8_resources', name: 'exec', input: source }] },
      okResponse('R8-RESOURCES-DONE'),
    ],
  }
  return scenario
}

function classicMcpResourceEdgeErrorsScenario() {
  return mcpResourceEdgeErrorsScenario('gpt-5.5')
}

function rliteMcpResourceEdgeErrorsScenario() {
  return mcpResourceEdgeErrorsScenario('gpt-6.3-astra')
}

function mcpImageFormatsScenario(model) {
  const scenario = mcpFlowBase(model)
  scenario.prompt = 'Exercise MCP image metadata preservation and residual formats.'
  if (model.startsWith('gpt-6')) {
    const source = [
      'text("metadata=" + JSON.stringify(await tools.mcp__mock__image_metadata_formats({})))',
      'text("residual=" + JSON.stringify(await tools.mcp__mock__image_residual_formats({})))',
      '',
    ].join('\n')
    scenario.fixture = {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_r8_image_formats', type: 'custom_tool_call', status: 'completed', call_id: 'call_r8_image_formats', name: 'exec', input: source }] },
        {
          output: [{
            id: 'fc_r8_image_metadata',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_r8_image_metadata',
            namespace: 'mcp__mock',
            name: 'image_metadata_formats',
            arguments: '{}',
          }],
        },
        {
          output: [{
            id: 'fc_r8_image_residual',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_r8_image_residual',
            namespace: 'mcp__mock',
            name: 'image_residual_formats',
            arguments: '{}',
          }],
        },
        okResponse('R8-IMAGE-FORMATS-DONE'),
      ],
    }
    return scenario
  }
  const call = (id, callId, name) => ({
    id, type: 'function_call', status: 'completed', call_id: callId, namespace: 'mcp__mock', name, arguments: '{}',
  })
  scenario.fixture = {
    maxRequests: 6,
    responses: [
      { output: [call('fc_r8_image_metadata', 'call_r8_image_metadata', 'image_metadata_formats')] },
      { output: [call('fc_r8_image_residual', 'call_r8_image_residual', 'image_residual_formats')] },
      okResponse('R8-IMAGE-FORMATS-DONE'),
    ],
  }
  return scenario
}

function classicMcpImageFormatsScenario() {
  return mcpImageFormatsScenario('gpt-5.5')
}

function rliteMcpImageFormatsScenario() {
  return mcpImageFormatsScenario('gpt-6.3-astra')
}

function mcpAudioCompressedScenario(model) {
  const scenario = mcpFlowBase(model)
  scenario.prompt = 'Exercise MCP compressed audio duration token budgets.'
  const calls = model.startsWith('gpt-6')
    ? [
      { kind: 'mp3', textBytes: 47_560 },
      { kind: 'mp3', textBytes: 47_561 },
      { kind: 'ogg1199' },
      { kind: 'ogg1200' },
    ]
    : [{ kind: 'mp3', textBytes: 47_560 }, { kind: 'ogg1200' }]
  scenario.fixture = {
    maxRequests: 10,
    responses: [
      ...calls.map((args, index) => ({
        output: [{
          id: `fc_r8_audio_${index}`,
          type: 'function_call',
          status: 'completed',
          call_id: `call_r8_audio_${index}`,
          namespace: 'mcp__mock',
          name: 'audio_compressed',
          arguments: JSON.stringify(args),
        }],
      })),
      okResponse('R8-AUDIO-PROBE-DONE'),
    ],
  }
  return scenario
}

function classicMcpAudioCompressedScenario() {
  return mcpAudioCompressedScenario('gpt-5.5')
}

function rliteMcpAudioCompressedScenario() {
  return mcpAudioCompressedScenario('gpt-6.3-astra')
}

const R9_MALFORMED_ELICITATION_REQUESTS = [
  { kind: 'no-params', method: 'elicitation/create' },
  { kind: 'empty-params', method: 'elicitation/create', params: {} },
  { kind: 'missing-schema', method: 'elicitation/create', params: { message: 'No schema' } },
  { kind: 'bad-property-type', method: 'elicitation/create', params: { message: 'Bad schema', requestedSchema: { type: 'object', properties: { x: { type: 'unknown' } } } } },
  { kind: 'form-extra', method: 'elicitation/create', params: { message: 'M', requestedSchema: { type: 'object', properties: {} }, extra: 'DROP' } },
  { kind: 'form-meta', method: 'elicitation/create', params: { message: 'M', requestedSchema: { type: 'object', properties: {} }, _meta: { trace: '1' } } },
  { kind: 'bad-url', method: 'elicitation/create', params: { mode: 'url', message: 'M', url: 'not a url', elicitationId: 'e1' } },
  { kind: 'number-message', method: 'elicitation/create', params: { message: 123, requestedSchema: { type: 'object', properties: {} } } },
  { kind: 'openai-form', method: 'openai/form', params: { message: 'M', requestedSchema: { type: 'object', properties: {} } } },
  { kind: 'openai-elicit', method: 'openai/elicitation/create', params: { mode: 'form', message: 'M', requestedSchema: { type: 'object', properties: {} } } },
  { kind: 'sampling', method: 'sampling/createMessage', params: { messages: [], maxTokens: 1 } },
  { kind: 'roots', method: 'roots/list', params: {} },
  { kind: 'ping', method: 'ping', params: {} },
  { kind: 'unknown-method', method: 'custom/unknown', params: {} },
  { kind: 'url-missing-id', method: 'elicitation/create', params: { mode: 'url', message: 'M', url: 'https://example.com' } },
  { kind: 'url-missing-url', method: 'elicitation/create', params: { mode: 'url', message: 'M', elicitationId: 'e1' } },
  { kind: 'enum-schema', method: 'elicitation/create', params: { message: 'M', requestedSchema: { type: 'object', properties: { a: { type: 'string', enum: ['x', 'y'] } } } } },
  { kind: 'array-schema', method: 'elicitation/create', params: { message: 'M', requestedSchema: { type: 'array', properties: {} } } },
  { kind: 'mode-other', method: 'elicitation/create', params: { mode: 'other', message: 'M', requestedSchema: { type: 'object', properties: {} } } },
]

function mcpElicitationScenario(model) {
  const scenario = mcpFlowBase(model)
  scenario.prompt = 'Exercise MCP elicitation requests, malformed requests, and unknown server requests.'
  const calls = [
    { mode: 'multi', timeoutMs: 2000 },
    { requests: R9_MALFORMED_ELICITATION_REQUESTS, timeoutMs: 2000 },
  ]
  scenario.fixture = {
    maxRequests: 6,
    responses: [
      ...calls.map((args, index) => ({
        output: [{
          id: `fc_r9_elicit_${index}`,
          type: 'function_call',
          status: 'completed',
          call_id: `call_r9_elicit_${index}`,
          namespace: 'mcp__mock',
          name: 'elicitation_probe',
          arguments: JSON.stringify(args),
        }],
      })),
      okResponse('R9-ELICIT-DONE'),
    ],
  }
  return scenario
}

function classicMcpElicitationScenario() {
  return mcpElicitationScenario('gpt-5.5')
}

function rliteMcpElicitationScenario() {
  return mcpElicitationScenario('gpt-6.3-astra')
}

function mcpResourceEnvArgsScenario(model) {
  const scenario = mcpFlowBase(model)
  scenario.prompt = 'Exercise MCP resource environment_id arguments in a single-environment catalog.'
  const calls = [
    ['list_server_env', 'list_mcp_resources', { server: 'mock', environment_id: 'env-a' }],
    ['list_server_blank_env', 'list_mcp_resources', { server: 'mock', environment_id: '   ' }],
    ['list_all_env', 'list_mcp_resources', { environment_id: 'env-a' }],
    ['templates_server_env', 'list_mcp_resource_templates', { server: 'mock', environment_id: 'env-a' }],
    ['read_env', 'read_mcp_resource', { server: 'mock', uri: 'mock://greeting', environment_id: 'env-a' }],
    ['list_unknown_env', 'list_mcp_resources', { server: 'unknown-env', environment_id: 'env-a' }],
    ['read_unknown_env', 'read_mcp_resource', { server: 'unknown-env', uri: 'mock://greeting', environment_id: 'env-a' }],
  ]
  if (!model.startsWith('gpt-6')) {
    scenario.fixture = {
      maxRequests: 10,
      responses: [
        ...calls.map(([label, name, args]) => ({
          output: [{
            id: `fc_r9_env_${label}`,
            type: 'function_call',
            status: 'completed',
            call_id: `call_r9_env_${label}`,
            name,
            arguments: JSON.stringify(args),
          }],
        })),
        okResponse('R9-RESOURCE-ENV-DONE'),
      ],
    }
    return scenario
  }
  const source = [
    ...calls.map(([label, name, args]) => `try { text(${JSON.stringify(`${label}=`)} + JSON.stringify(await tools.${name}(${JSON.stringify(args)}))) } catch (e) { text(${JSON.stringify(`${label}_err=`)} + String((e && e.message) || e)) }`),
    '',
  ].join('\n')
  scenario.fixture = {
    maxRequests: 4,
    responses: [
      { output: [{ id: 'ctc_r9_resource_env', type: 'custom_tool_call', status: 'completed', call_id: 'call_r9_resource_env', name: 'exec', input: source }] },
      okResponse('R9-RESOURCE-ENV-DONE'),
    ],
  }
  return scenario
}

function classicMcpResourceEnvArgsScenario() {
  return mcpResourceEnvArgsScenario('gpt-5.5')
}

function rliteMcpResourceEnvArgsScenario() {
  return mcpResourceEnvArgsScenario('gpt-6.3-astra')
}

function mcpAudioContainersScenario(model) {
  const scenario = mcpFlowBase(model)
  scenario.prompt = 'Exercise WebM Opus packet and fragmented MP4 AAC audio budgets.'
  const calls = model.startsWith('gpt-6')
    ? [
      { kind: 'webm', textBytes: 47_921 },
      { kind: 'webm', textBytes: 47_925 },
      { kind: 'mp4frag', textBytes: 47_029 },
      { kind: 'mp4frag', textBytes: 47_033 },
    ]
    : [{ kind: 'webm', textBytes: 47_921 }, { kind: 'mp4frag', textBytes: 47_029 }]
  scenario.fixture = {
    maxRequests: 8,
    responses: [
      ...calls.map((args, index) => ({
        output: [{
          id: `fc_r9_audio_${index}`,
          type: 'function_call',
          status: 'completed',
          call_id: `call_r9_audio_${index}`,
          namespace: 'mcp__mock',
          name: 'audio_compressed',
          arguments: JSON.stringify(args),
        }],
      })),
      okResponse('R9-AUDIO-DONE'),
    ],
  }
  return scenario
}

function classicMcpAudioContainersScenario() {
  return mcpAudioContainersScenario('gpt-5.5')
}

function rliteMcpAudioContainersScenario() {
  return mcpAudioContainersScenario('gpt-6.3-astra')
}

function resourcePaginationScenario(model) {
  const scenario = mcpFlowBase(model)
  scenario.mcpServers = [{ name: 'mock', command: process.execPath, args: [mockMcpParityServer, '--paginate'] }]
  if (model.startsWith('gpt-6')) {
    const source = [
      'text("page1=" + JSON.stringify(await tools.list_mcp_resources({ server: "mock" })))',
      'text("page2=" + JSON.stringify(await tools.list_mcp_resources({ server: "mock", cursor: "res-page-2" })))',
      'text("templates1=" + JSON.stringify(await tools.list_mcp_resource_templates({ server: "mock" })))',
      'text("templates2=" + JSON.stringify(await tools.list_mcp_resource_templates({ server: "mock", cursor: "tpl-page-2" })))',
      'try { text("badCursor=" + JSON.stringify(await tools.list_mcp_resources({ cursor: "res-page-2" }))) } catch (e) { text("badCursorErr=" + String((e && e.message) || e)) }',
      'text("all=" + JSON.stringify(await tools.list_mcp_resources({})))',
      'text("allTemplates=" + JSON.stringify(await tools.list_mcp_resource_templates({})))',
      'try { text("invalid=" + JSON.stringify(await tools.list_mcp_resources({ server: "mock", cursor: "bad" }))) } catch (e) { text("invalidErr=" + String((e && e.message) || e)) }',
      'text("read=" + JSON.stringify(await tools.read_mcp_resource({ server: "mock", uri: "mock://page2" })))',
      'try { text("unknown=" + JSON.stringify(await tools.read_mcp_resource({ server: "unknown", uri: "mock://page2" }))) } catch (e) { text("unknownErr=" + String((e && e.message) || e)) }',
      '',
    ].join('\n')
    scenario.fixture = {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_mcp_resources', type: 'custom_tool_call', status: 'completed', call_id: 'call_rlite_mcp_resources', name: 'exec', input: source }] },
        okResponse('MCP-RLITE-RESOURCES-DONE'),
      ],
    }
    return scenario
  }
  const call = (id, callId, name, args) => ({
    id, type: 'function_call', status: 'completed', call_id: callId, name, arguments: JSON.stringify(args),
  })
  scenario.fixture = {
    maxRequests: 16,
    responses: [
      { output: [call('fc_rp1', 'call_rp1', 'list_mcp_resources', { server: 'mock' })] },
      { output: [call('fc_rp2', 'call_rp2', 'list_mcp_resources', { server: 'mock', cursor: 'res-page-2' })] },
      { output: [call('fc_rt1', 'call_rt1', 'list_mcp_resource_templates', { server: 'mock' })] },
      { output: [call('fc_rt2', 'call_rt2', 'list_mcp_resource_templates', { server: 'mock', cursor: 'tpl-page-2' })] },
      { output: [call('fc_rp_badcursor', 'call_rp_badcursor', 'list_mcp_resources', { cursor: 'res-page-2' })] },
      { output: [call('fc_rp_all', 'call_rp_all', 'list_mcp_resources', {})] },
      { output: [call('fc_rt_all', 'call_rt_all', 'list_mcp_resource_templates', {})] },
      { output: [call('fc_rp_invalid', 'call_rp_invalid', 'list_mcp_resources', { server: 'mock', cursor: 'bad' })] },
      { output: [call('fc_read_page2', 'call_read_page2', 'read_mcp_resource', { server: 'mock', uri: 'mock://page2' })] },
      { output: [call('fc_read_unknown', 'call_read_unknown', 'read_mcp_resource', { server: 'unknown', uri: 'mock://page2' })] },
      okResponse('MCP-RESOURCE-PAGINATION-DONE'),
    ],
  }
  return scenario
}

function classicMcpResourcePaginationScenario() {
  return resourcePaginationScenario('gpt-5.5')
}

function rliteMcpResourcePaginationScenario() {
  return resourcePaginationScenario('gpt-6.3-astra')
}

function multiResourceScenario(model) {
  const scenario = mcpFlowBase(model)
  scenario.mcpServers = [
    { name: 'alpha', command: process.execPath, args: [mockMcpParityServer, '--paginate', '--resource-prefix=alpha'] },
    { name: 'beta', command: process.execPath, args: [mockMcpParityServer, '--paginate', '--resource-prefix=beta'] },
  ]
  if (model.startsWith('gpt-6')) {
    const source = [
      'text("resources=" + JSON.stringify(await tools.list_mcp_resources({})))',
      'text("templates=" + JSON.stringify(await tools.list_mcp_resource_templates({})))',
      'text("alpha=" + JSON.stringify(await tools.list_mcp_resources({ server: "alpha" })))',
      'text("betaPage2=" + JSON.stringify(await tools.list_mcp_resources({ server: "beta", cursor: "res-page-2" })))',
      'text("readBeta=" + JSON.stringify(await tools.read_mcp_resource({ server: "beta", uri: "beta://page1" })))',
      '',
    ].join('\n')
    scenario.fixture = {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_multi_resources', type: 'custom_tool_call', status: 'completed', call_id: 'call_rlite_multi_resources', name: 'exec', input: source }] },
        okResponse('MCP-RLITE-MULTI-RESOURCES-DONE'),
      ],
    }
    return scenario
  }
  const call = (id, callId, name, args) => ({
    id, type: 'function_call', status: 'completed', call_id: callId, name, arguments: JSON.stringify(args),
  })
  scenario.fixture = {
    maxRequests: 12,
    responses: [
      { output: [call('fc_mr_all', 'call_mr_all', 'list_mcp_resources', {})] },
      { output: [call('fc_mt_all', 'call_mt_all', 'list_mcp_resource_templates', {})] },
      { output: [call('fc_mr_alpha', 'call_mr_alpha', 'list_mcp_resources', { server: 'alpha' })] },
      { output: [call('fc_mr_beta2', 'call_mr_beta2', 'list_mcp_resources', { server: 'beta', cursor: 'res-page-2' })] },
      { output: [call('fc_mr_read_beta', 'call_mr_read_beta', 'read_mcp_resource', { server: 'beta', uri: 'beta://page1' })] },
      okResponse('MCP-MULTI-RESOURCES-DONE'),
    ],
  }
  return scenario
}

function classicMcpMultiResourceScenario() {
  return multiResourceScenario('gpt-5.5')
}

function rliteMcpMultiResourceScenario() {
  return multiResourceScenario('gpt-6.3-astra')
}

function mcpNoInstructionsScenario(model) {
  const scenario = mcpFlowBase(model)
  scenario.mcpServers = [{ name: 'mock', command: process.execPath, args: [mockMcpParityServer, '--no-instructions'] }]
  scenario.prompt = 'Reply with exactly OK.'
  scenario.fixture = {
    maxRequests: 8,
    responses: [
      { output: [{ id: 'tsc_noinstr', type: 'tool_search_call', status: 'completed', call_id: 'call_search_noinstr', execution: 'client', arguments: { query: 'echo', limit: 8 } }] },
      okResponse('OK'),
    ],
  }
  return scenario
}

function classicMcpNoInstructionsScenario() {
  return mcpNoInstructionsScenario('gpt-5.5')
}

function rliteMcpNoInstructionsScenario() {
  return mcpNoInstructionsScenario('gpt-6.3-astra')
}

function mcpBaselineScenario(model) {
  return {
    model,
    effort: model.startsWith('gpt-6') ? 'low' : 'medium',
    sandbox: 'workspace-write',
    mcpServers: [{ name: 'mock', command: process.execPath, args: [mockMcpServer] }],
    prompt: 'Reply with exactly OK.',
    fixture: { maxRequests: 8, responses: [okResponse('OK')] },
  }
}

function baselineScenario(model) {
  return {
    model,
    effort: model.startsWith('gpt-6') ? 'low' : 'medium',
    prompt: 'Reply with exactly OK.',
    fixture: { maxRequests: 8, responses: [okResponse('OK')] },
  }
}

function placeholderFor(value, placeholders) {
  if (!placeholders.has(value)) placeholders.set(value, `<id:${placeholders.size + 1}>`)
  return placeholders.get(value)
}

function canonicalize(body, options = {}) {
  const placeholders = new Map()
  const clone = JSON.parse(JSON.stringify(body))
  // IDs are opaque, but their references must correlate. installation_id is
  // shared through the same CODEX_HOME and therefore compared verbatim.
  if (typeof clone.prompt_cache_key === 'string') clone.prompt_cache_key = placeholderFor(clone.prompt_cache_key, placeholders)
  const cm = clone.client_metadata
  if (cm && typeof cm === 'object') {
    for (const key of ['session_id', 'thread_id', 'x-codex-window-id', 'root_turn_id', 'turn_id']) {
      if (typeof cm[key] === 'string') cm[key] = placeholderFor(cm[key], placeholders)
    }
    const metaText = cm['x-codex-turn-metadata']
    if (typeof metaText === 'string') {
      try {
        const meta = JSON.parse(metaText)
        for (const key of ['session_id', 'thread_id', 'turn_id', 'window_id', 'context_window_id', 'root_turn_id']) {
          if (typeof meta[key] === 'string') meta[key] = placeholderFor(meta[key], placeholders)
        }
        if (meta.turn_started_at_unix_ms !== undefined) meta.turn_started_at_unix_ms = '<ms>'
        if (options.normalizeColdResume === true && meta.history_initialization === 'cold_resume') {
          meta.history_initialization = 'new'
        }
        cm['x-codex-turn-metadata'] = meta
      } catch { /* leave malformed for diff */ }
    }
  }
  const normalizeGeneratedId = (value) => value.replace(
    /^(msg|at|fc|fco|ctc|ctco|tsc|tso)_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    (match, prefix) => `${prefix}_<id>`,
  )
  const normalizeRuntimeText = (value) => value
    .replace(/Chunk ID: [0-9a-f]+/g, 'Chunk ID: <chunk>')
    .replace(/Wall time: [0-9.]+ seconds/g, 'Wall time: <seconds> seconds')
    .replace(/Wall time [0-9.]+ seconds/g, 'Wall time <seconds> seconds')
    .replace(/Process running with session ID \d+/g, 'Process running with session ID <session>')
    .replace(/<command_sessions>([\s\S]*?)<\/command_sessions>/g, (_match, body) =>
      `<command_sessions>${body.replace(/\b\d+\b/g, '<session>')}</command_sessions>`)
  const normalizeContent = (content) => {
    if (!Array.isArray(content)) return
    for (const part of content) {
      if (part && typeof part.text === 'string') part.text = normalizeRuntimeText(part.text)
    }
  }
  if (Array.isArray(clone.input)) {
    for (const item of clone.input) {
      if (item && typeof item.id === 'string') item.id = normalizeGeneratedId(item.id)
      if (item && typeof item.output === 'string') item.output = normalizeRuntimeText(item.output)
      if (item && Array.isArray(item.output)) {
        for (const part of item.output) {
          if (part && typeof part.text === 'string') part.text = normalizeRuntimeText(part.text)
        }
      }
      if (item && item.content !== undefined) normalizeContent(item.content)
    }
  }
  if (Array.isArray(options.replaceStrings) && options.replaceStrings.length > 0) {
    const replacements = options.replaceStrings.filter((value) => typeof value === 'string' && value.length > 0)
      .sort((left, right) => right.length - left.length)
    const visit = (item) => {
      if (typeof item === 'string') {
        let out = item
        for (const value of replacements) out = out.split(value).join('[redacted]')
        return out
      }
      if (Array.isArray(item)) return item.map(visit)
      if (item !== null && typeof item === 'object') {
        const out = {}
        for (const key of Object.keys(item)) out[key] = visit(item[key])
        return out
      }
      return item
    }
    return visit(clone)
  }
  return clone
}

function diffValues(a, b, path, out) {
  if (a === b) return
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') {
    if (a !== b) out.push({ path, golden: a, actual: b })
    return
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) { out.push({ path, golden: a, actual: b }); return }
    if (a.length !== b.length) out.push({ path: `${path}.length`, golden: a.length, actual: b.length })
    const n = Math.max(a.length, b.length)
    for (let i = 0; i < n; i += 1) diffValues(a[i], b[i], `${path}[${i}]`, out)
    return
  }
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const key of keys) diffValues(a[key], b[key], path ? `${path}.${key}` : key, out)
}

async function runScenario(scenario, { keep, dump, officialOnly } = {}) {
  const { model, effort, prompt, followup, fixture, files, workspaceTextFiles, codexHomeFiles, mcpServers, sandbox = 'read-only', dshEnvExtra, redactReplacements } = scenario
  const workRoot = await createIsolatedWorkRoot('codex-official-parity-')
  activeResources.workRoot = workRoot
  activeResources.keep = keep === true
  let gateway
  try {
    const officialBin = resolveOfficialBinary(workRoot)
    const home = join(workRoot, 'home')
    const codexHome = join(workRoot, 'codex-home')
    const dshHome = join(workRoot, 'dsh-home')
    const workspace = join(workRoot, 'workspace')
    await Promise.all([mkdir(home, { recursive: true }), mkdir(codexHome, { recursive: true }), mkdir(dshHome, { recursive: true }), mkdir(workspace, { recursive: true })])
    await prepareWorkspaceFiles(workspace, files)
    await prepareTextFiles(workspace, workspaceTextFiles)
    await prepareTextFiles(codexHome, codexHomeFiles)

    // 1. Official Codex CLI against the mock gateway. This also installs the
    // official system skills and installation_id into the shared CODEX_HOME.
    gateway = await startMockGateway({ fixture })
    activeResources.gateway = gateway
    const officialEnv = buildBaseEnv({ home, codexHome, dshHome: join(workRoot, 'official-dsh-home'), modal: undefined })
    const providerConfig = [
      '-c', 'model_provider="mock"',
      '-c', 'model_providers.mock.name="Mock"',
      '-c', `model_providers.mock.base_url="${gateway.url}/v1"`,
      '-c', 'model_providers.mock.env_key="MOCK_API_KEY"',
      '-c', 'model_providers.mock.wire_api="responses"',
      ...(effort !== undefined ? ['-c', `model_reasoning_effort="${effort}"`] : []),
      ...(scenario.mcpServers ?? []).flatMap((server) => [
        '-c', `mcp_servers.${server.name}.command=${JSON.stringify(server.command)}`,
        '-c', `mcp_servers.${server.name}.args=[${(server.args ?? []).map((arg) => JSON.stringify(arg)).join(', ')}]`,
        ...Object.entries(server.env ?? {}).flatMap(([key, value]) => [
          '-c', `mcp_servers.${server.name}.env.${key}=${JSON.stringify(value)}`,
        ]),
      ]),
    ]
    const officialArgs = [
      'exec', '--skip-git-repo-check', '-C', workspace, '-m', model, '-s', sandbox,
      ...providerConfig,
      prompt,
    ]
    await runCommand(officialBin, officialArgs, {
      cwd: workspace,
      env: officialEnv,
      timeoutMs: 60000,
    })
    if (followup !== undefined) {
      await runCommand(officialBin, [
        'exec', 'resume', '--last', '--skip-git-repo-check', '-m', model,
        ...providerConfig,
        followup,
      ], {
        cwd: workspace,
        env: officialEnv,
        timeoutMs: 60000,
      })
    }
    const officialBodies = gateway.requests.map((record) => record.body)
    if (officialBodies.length === 0) fail('official CLI produced no captured request')
    await gateway.close()
    gateway = undefined
    activeResources.gateway = undefined
    if (officialOnly) {
      if (dump) {
        for (let i = 0; i < officialBodies.length; i += 1) {
          await writeFile(`${dump}.official.${i + 1}.json`, `${JSON.stringify(officialBodies[i], null, 2)}\n`)
        }
      }
      process.stdout.write(`codex-official-parity-official ${model}: captured ${officialBodies.length} request(s)\n`)
      return
    }
    await rm(workspace, { recursive: true, force: true })
    await mkdir(workspace, { recursive: true })
    await prepareWorkspaceFiles(workspace, files)
    await prepareTextFiles(workspace, workspaceTextFiles)

    // 2. DSH Codex Replica against an identical gateway/fixture/environment.
    const profile = join(dshHome, 'profiles', 'codesdk')
    await prepareProfileDirectory({ profileDir: profile, root })
    await verifyProfileResolution({ profileDir: profile, root })
    gateway = await startMockGateway({ fixture })
    activeResources.gateway = gateway
    await writeFile(join(profile, 'cordis.patch.yml'), dshPatch({ gatewayUrl: gateway.url, model, effort: effort ?? (model.startsWith('gpt-6') ? 'low' : 'medium'), mcpServers: mcpServers ?? [] }))
    const dshEnv = buildBaseEnv({ home, codexHome, dshHome, modal: sandbox })
    Object.assign(dshEnv, dshEnvExtra ?? {})
    dshEnv.CODEX_SDK_PROFILE = 'codesdk'
    dshEnv.CODEX_SDK_CWD = workspace
    dshEnv.CODEX_SDK_PROVIDER = 'codex-replica'
    dshEnv.CODEX_SDK_MODEL = model
    dshEnv.CODEX_SDK_EFFORT = effort ?? (model.startsWith('gpt-6') ? 'low' : 'medium')
    dshEnv.CODEX_SDK_TIMEOUT_MS = '120000'
    dshEnv.CODEX_SDK_SETTLE_MS = '0'
    if (followup !== undefined) dshEnv.CODEX_SDK_FOLLOWUP = followup
    await runCommand(process.execPath, [sdkDrive, prompt], {
      cwd: workspace,
      env: dshEnv,
      timeoutMs: 150000,
    })
    const dshBodies = gateway.requests.map((record) => record.body)
    if (dshBodies.length === 0) fail('DSH replica produced no captured request')
    await gateway.close()
    gateway = undefined
    activeResources.gateway = undefined

    if (dump) {
      for (const [name, bodies] of [['official', officialBodies], ['dsh', dshBodies]]) {
        for (let i = 0; i < bodies.length; i += 1) {
          await writeFile(`${dump}.${name}.${i + 1}.json`, `${JSON.stringify(bodies[i], null, 2)}\n`)
        }
      }
    }

    if (officialBodies.length !== dshBodies.length) {
      fail(`parity request count mismatch for ${model}: official=${officialBodies.length}, dsh=${dshBodies.length}`)
    }
    for (let index = 0; index < officialBodies.length; index += 1) {
      const canonicalOptions = { normalizeColdResume: followup !== undefined, replaceStrings: redactReplacements }
      const canonicalOfficial = canonicalize(officialBodies[index], canonicalOptions)
      const canonicalDsh = canonicalize(dshBodies[index], canonicalOptions)
      const diffs = []
      diffValues(canonicalOfficial, canonicalDsh, '', diffs)
      if (diffs.length > 0) {
        const lines = [`request ${index + 1}/${officialBodies.length} differences (${diffs.length}):`, ...diffs.slice(0, 40).map((d) => `- ${d.path}: ${JSON.stringify(d.golden)} != ${JSON.stringify(d.actual)}`)]
        if (diffs.length > 40) lines.push(`... ${diffs.length - 40} more`)
        fail(`parity mismatch for ${model}\n${lines.join('\n')}`)
      }
    }
    process.stdout.write(`codex-official-parity ${model}: PASS (${officialBodies.length} request(s), exact after ID/time canonicalization${followup !== undefined ? '; resumed-process history_initialization normalized against warm DSH follow-up' : ''})\n`)
  } finally {
    try {
      await terminateProcessTree(activeResources.child, 500)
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

const args = parseArgs(process.argv.slice(2))
function withOverrides(scenario) {
  return {
    ...scenario,
    ...(args.model ? { model: args.model } : {}),
    ...(args.effort ? { effort: args.effort } : {}),
    ...(args.prompt ? { prompt: args.prompt } : {}),
  }
}
const scenarios = args.scenario === 'mcp-baseline'
  ? [mcpBaselineScenario('gpt-5.5'), mcpBaselineScenario('gpt-6.3-astra')]
  : args.scenario === 'classic-mcp-flow'
    ? [classicMcpFlowScenario()]
    : args.scenario === 'rlite-mcp-flow'
      ? [rliteMcpFlowScenario()]
      : args.scenario === 'rlite-mcp-errors'
        ? [rliteMcpErrorsScenario()]
        : args.scenario === 'classic-mcp-resources'
          ? [classicMcpResourcesScenario()]
        : args.scenario === 'classic-mcp-errors'
            ? [classicMcpErrorsScenario()]
            : args.scenario === 'classic-mcp-content'
              ? [classicMcpContentScenario()]
              : args.scenario === 'rlite-mcp-content'
                ? [rliteMcpContentScenario()]
                : args.scenario === 'classic-mcp-resource-pagination'
                  ? [classicMcpResourcePaginationScenario()]
                  : args.scenario === 'rlite-mcp-resource-pagination'
                    ? [rliteMcpResourcePaginationScenario()]
                : args.scenario === 'classic-mcp-multi-resources'
                      ? [classicMcpMultiResourceScenario()]
                      : args.scenario === 'rlite-mcp-multi-resources'
                        ? [rliteMcpMultiResourceScenario()]
                        : args.scenario === 'classic-mcp-host-limits'
                          ? [classicMcpHostLimitsScenario()]
                          : args.scenario === 'rlite-mcp-host-limits'
                            ? [rliteMcpHostLimitsScenario()]
                              : args.scenario === 'classic-mcp-residual'
                                ? [classicMcpResidualScenario()]
                                : args.scenario === 'rlite-mcp-residual'
                                  ? [rliteMcpResidualScenario()]
                                  : args.scenario === 'classic-mcp-redaction'
                                    ? [classicMcpRedactionScenario()]
                                    : args.scenario === 'rlite-mcp-redaction'
                                      ? [rliteMcpRedactionScenario()]
                                      : args.scenario === 'classic-mcp-encrypted-content'
                                        ? [classicMcpEncryptedContentScenario()]
                                        : args.scenario === 'rlite-mcp-encrypted-content'
                                          ? [rliteMcpEncryptedContentScenario()]
                                          : args.scenario === 'classic-mcp-content-edges'
                                            ? [classicMcpContentEdgesScenario()]
                                            : args.scenario === 'rlite-mcp-content-edges'
                                              ? [rliteMcpContentEdgesScenario()]
                                              : args.scenario === 'rlite-mcp-audio-unsupported'
                                                ? [rliteMcpAudioUnsupportedScenario()]
                                                : args.scenario === 'classic-mcp-audio-budget'
                                                  ? [classicMcpAudioBudgetScenario()]
                                                  : args.scenario === 'rlite-mcp-audio-budget'
                                                    ? [rliteMcpAudioBudgetScenario()]
                                                    : args.scenario === 'classic-mcp-image-edges'
                                                      ? [classicMcpImageEdgesScenario()]
                                                      : args.scenario === 'rlite-mcp-image-edges'
                                                        ? [rliteMcpImageEdgesScenario()]
                                                        : args.scenario === 'classic-mcp-typed-validation'
                                                          ? [classicMcpTypedValidationScenario()]
                                                          : args.scenario === 'rlite-mcp-typed-validation'
                                                            ? [rliteMcpTypedValidationScenario()]
                                                            : args.scenario === 'classic-mcp-rich-resources'
                                                              ? [classicMcpRichResourcesScenario()]
                                                              : args.scenario === 'rlite-mcp-rich-resources'
                                                                ? [rliteMcpRichResourcesScenario()]
                                                                : args.scenario === 'classic-mcp-typed-validation-extended'
                                                                  ? [classicMcpTypedValidationExtendedScenario()]
                                                                  : args.scenario === 'rlite-mcp-typed-validation-extended'
                                                                    ? [rliteMcpTypedValidationExtendedScenario()]
                                                                    : args.scenario === 'classic-mcp-resource-edge-errors'
                                                                      ? [classicMcpResourceEdgeErrorsScenario()]
                                                                      : args.scenario === 'rlite-mcp-resource-edge-errors'
                                                                        ? [rliteMcpResourceEdgeErrorsScenario()]
                                                                        : args.scenario === 'classic-mcp-image-formats'
                                                                          ? [classicMcpImageFormatsScenario()]
                                                                          : args.scenario === 'rlite-mcp-image-formats'
                                                                            ? [rliteMcpImageFormatsScenario()]
                                                                            : args.scenario === 'classic-mcp-audio-compressed'
                                                                              ? [classicMcpAudioCompressedScenario()]
                                                                              : args.scenario === 'rlite-mcp-audio-compressed'
                                                                                ? [rliteMcpAudioCompressedScenario()]
                                                                                : args.scenario === 'classic-mcp-elicitation'
                                                                                  ? [classicMcpElicitationScenario()]
                                                                                  : args.scenario === 'rlite-mcp-elicitation'
                                                                                    ? [rliteMcpElicitationScenario()]
                                                                                    : args.scenario === 'classic-mcp-resource-env-args'
                                                                                      ? [classicMcpResourceEnvArgsScenario()]
                                                                                      : args.scenario === 'rlite-mcp-resource-env-args'
                                                                                        ? [rliteMcpResourceEnvArgsScenario()]
                                                                                        : args.scenario === 'classic-mcp-audio-containers'
                                                                                          ? [classicMcpAudioContainersScenario()]
                                                                                          : args.scenario === 'rlite-mcp-audio-containers'
                                                                                            ? [rliteMcpAudioContainersScenario()]
            : args.scenario === 'classic-mcp-no-instructions'
              ? [classicMcpNoInstructionsScenario()]
              : args.scenario === 'rlite-mcp-no-instructions'
                ? [rliteMcpNoInstructionsScenario()]
  : args.scenario === 'classic-mcp-baseline'
    ? [mcpBaselineScenario('gpt-5.5')]
    : args.scenario === 'rlite-mcp-baseline'
      ? [mcpBaselineScenario('gpt-6.3-astra')]
  : args.scenario === 'tools'
  ? [classicToolScenario(), rliteToolScenario()]
  : args.scenario === 'followup'
    ? [followupScenario()]
  : args.scenario === 'edge'
    ? [edgeCaseScenario()]
  : args.scenario === 'image'
    ? [viewImageScenario()]
  : args.scenario === 'skills'
    ? [skillsScenario()]
  : args.scenario === 'repo-skills'
    ? [repoSkillsScenario()]
  : args.scenario === 'classic-list-models'
    ? [classicListModelsScenario()]
  : args.scenario === 'rlite-yield'
    ? [rliteYieldScenario()]
  : args.scenario === 'rlite-notify'
    ? [rliteNotifyScenario()]
  : args.scenario === 'classic-tools'
    ? [classicToolScenario()]
    : args.scenario === 'rlite-tools'
      ? [rliteToolScenario()]
      : args.model
        ? [{ ...baselineScenario(args.model), effort: args.effort, prompt: args.prompt ?? 'Reply with exactly OK.' }]
        : [baselineScenario('gpt-5.5'), baselineScenario('gpt-6.3-astra')]
for (const scenario of scenarios) await runScenario(withOverrides(scenario), { keep: args.keep, dump: args.dump, officialOnly: args.officialOnly })
