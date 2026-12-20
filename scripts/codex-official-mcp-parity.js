#!/usr/bin/env node
// Differential mock-gateway parity check: runs the official Codex CLI
// (rust-v0.179.0) and the DSH Codex Replica against the same deterministic
// Responses fixture in the same filesystem/home/environment, then compares
// the captured model-visible request bodies with only nondeterministic
// identifiers, timestamps, and environment-specific fixture differences
// canonicalized. Every other key and string is compared verbatim.

import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startMockGateway } from './mock-responses-gateway.js'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const sourceProfile = resolve(process.env.CODEX_MOCK_PROFILE || join(homedir(), '.dsh', 'profiles', 'codesdk'))
const sdkDrive = join(root, 'scripts', 'sdk-drive.js')
const mockMcpServer = join(root, 'scripts', 'mock-mcp-server.js')
const mockMcpParityServer = join(root, 'scripts', 'mock-mcp-parity-server.js')
const REQUIRED_BUNDLES = [
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-sdk-app',
  '@deepseek-ai/dsh-sdk-preset',
  '@local/dsh-codex-replica',
]
const SAFE_ENV_KEYS = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'SHELL', 'TERM', 'USER', 'LOGNAME', 'COLORTERM', 'NO_COLOR', 'FORCE_COLOR']

function fail(message) {
  throw new Error(message)
}

async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

function resolveOfficialBinary(workRoot) {
  if (process.env.CODEX_OFFICIAL_BIN) return process.env.CODEX_OFFICIAL_BIN
  const candidates = [
    join(homedir(), 'codex-docker', 'downloads', 'codex-0.179.0-linux-x64.tgz'),
    '/home/dsh/codex-docker/downloads/codex-0.179.0-linux-x64.tgz',
  ]
  for (const archive of candidates) {
    try {
      const target = join(workRoot, 'official')
      mkdirSync(target, { recursive: true })
      execFileSync('tar', ['-xzf', archive, '-C', target, '--strip-components=1'], { stdio: 'ignore' })
      return join(target, 'vendor', 'x86_64-unknown-linux-musl', 'bin', 'codex')
    } catch {
      // Try the next candidate.
    }
  }
  const fixed = '/tmp/codex-official-0179/package/vendor/x86_64-unknown-linux-musl/bin/codex'
  if (existsSync(fixed)) return fixed
  fail('official Codex 0.179.0 binary not found; set CODEX_OFFICIAL_BIN or provide /home/dsh/codex-docker/downloads/codex-0.179.0-linux-x64.tgz')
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
  env.TZ = 'Asia/Shanghai'
  env.SHELL = '/bin/bash'
  env.NO_PROXY = '127.0.0.1,localhost,::1'
  env.no_proxy = env.NO_PROXY
  env.MOCK_API_KEY = 'mock-key'
  if (modal) env.DSH_PERMISSION_MODE = modal
  return env
}

function runCommand(command, args, { cwd, env, timeoutMs, onSpawn }) {
  const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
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
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      killTimer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* ignore */ } }, 1000)
      giveUpTimer = setTimeout(() => {
        settle(rejectPromise, new Error(`command timed out after ${timeoutMs}ms\n${stdout}\n${stderr}`))
      }, 3000)
    }, timeoutMs)
    child.once('error', (error) => settle(rejectPromise, new Error(`failed to spawn ${command}: ${error.message}`)))
    child.once('close', (code, signal) => {
      if (timedOut) settle(rejectPromise, new Error(`command timed out after ${timeoutMs}ms (code=${code}, signal=${signal})\n${stdout}\n${stderr}`))
      else if (code !== 0) settle(rejectPromise, new Error(`command exited ${code}${signal ? ` (signal ${signal})` : ''}\n${stdout}\n${stderr}`))
      else settle(resolvePromise, { stdout, stderr })
    })
  })
}

async function prepareProfile(profileDir) {
  const sourceExists = await pathExists(sourceProfile)
  let sourceManifest
  if (sourceExists) {
    await mkdir(dirname(profileDir), { recursive: true })
    await cp(sourceProfile, profileDir, {
      recursive: true,
      filter: (src) => {
        const rel = relative(sourceProfile, src)
        if (rel === '') return true
        const first = rel.split(sep)[0]
        return first !== 'node_modules' && first !== '.plugin-manager' && rel !== 'pnpm-lock.yaml'
      },
    })
    const manifestPath = join(profileDir, 'package.json')
    if (await pathExists(manifestPath)) {
      try { sourceManifest = JSON.parse(await readFile(manifestPath, 'utf8')) } catch { /* ignore */ }
    }
  } else {
    await mkdir(profileDir, { recursive: true })
  }
  const existingBundles = Array.isArray(sourceManifest?.dsh?.profile?.bundles) ? sourceManifest.dsh.profile.bundles : []
  const dependencies = sourceManifest?.dependencies && typeof sourceManifest.dependencies === 'object' ? sourceManifest.dependencies : {}
  const manifest = {
    ...(sourceManifest ?? {}),
    name: 'dsh-profile-codesdk',
    private: true,
    dependencies: { ...dependencies, '@local/dsh-codex-replica': `link:${root}` },
    dsh: {
      ...(sourceManifest?.dsh && typeof sourceManifest.dsh === 'object' ? sourceManifest.dsh : {}),
      profile: {
        ...(sourceManifest?.dsh?.profile && typeof sourceManifest.dsh.profile === 'object' ? sourceManifest.dsh.profile : {}),
        bundles: [...new Set([...existingBundles, ...REQUIRED_BUNDLES])],
      },
    },
  }
  await writeFile(join(profileDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  if (!(await pathExists(join(profileDir, 'pnpm-workspace.yaml')))) {
    await writeFile(join(profileDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n')
  }
  const modulesDir = join(profileDir, 'node_modules')
  const linkPath = join(modulesDir, '@local', 'dsh-codex-replica')
  await mkdir(dirname(linkPath), { recursive: true })
  await rm(linkPath, { recursive: true, force: true })
  await symlink(root, linkPath, 'dir')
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
  const block = lines.slice(start, end).map((line) => (line.startsWith('    ') ? line.slice(4) : line)).join('\n')
  if (!block.includes('includeDshSkills: true')) fail('preset-codex row has no includeDshSkills: true')
  return block.replace('includeDshSkills: true', 'includeDshSkills: false')
}


function dshPatch({ gatewayUrl, model, effort, mcpServers = [] }) {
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

async function runScenario(scenario, { keep, dump } = {}) {
  const { model, effort, prompt, followup, fixture, files, workspaceTextFiles, codexHomeFiles, mcpServers, sandbox = 'read-only' } = scenario
  const workRoot = await mkdtemp(join(tmpdir(), 'codex-official-parity-'))
  let activeChild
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
      onSpawn: (child) => { activeChild = child },
    })
    activeChild = undefined
    if (followup !== undefined) {
      await runCommand(officialBin, [
        'exec', 'resume', '--last', '--skip-git-repo-check', '-m', model,
        ...providerConfig,
        followup,
      ], {
        cwd: workspace,
        env: officialEnv,
        timeoutMs: 60000,
        onSpawn: (child) => { activeChild = child },
      })
      activeChild = undefined
    }
    const officialBodies = gateway.requests.map((record) => record.body)
    if (officialBodies.length === 0) fail('official CLI produced no captured request')
    await gateway.close()
    gateway = undefined
    await rm(workspace, { recursive: true, force: true })
    await mkdir(workspace, { recursive: true })
    await prepareWorkspaceFiles(workspace, files)
    await prepareTextFiles(workspace, workspaceTextFiles)

    // 2. DSH Codex Replica against an identical gateway/fixture/environment.
    const profile = join(dshHome, 'profiles', 'codesdk')
    await prepareProfile(profile)
    gateway = await startMockGateway({ fixture })
    await writeFile(join(profile, 'cordis.patch.yml'), dshPatch({ gatewayUrl: gateway.url, model, effort: effort ?? (model.startsWith('gpt-6') ? 'low' : 'medium'), mcpServers: mcpServers ?? [] }))
    const dshEnv = buildBaseEnv({ home, codexHome, dshHome, modal: sandbox })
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
      onSpawn: (child) => { activeChild = child },
    })
    activeChild = undefined
    const dshBodies = gateway.requests.map((record) => record.body)
    if (dshBodies.length === 0) fail('DSH replica produced no captured request')
    await gateway.close()
    gateway = undefined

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
    let totalDiffs = 0
    for (let index = 0; index < officialBodies.length; index += 1) {
      const canonicalOptions = { normalizeColdResume: followup !== undefined }
      const canonicalOfficial = canonicalize(officialBodies[index], canonicalOptions)
      const canonicalDsh = canonicalize(dshBodies[index], canonicalOptions)
      const diffs = []
      diffValues(canonicalOfficial, canonicalDsh, '', diffs)
      if (diffs.length > 0) {
        totalDiffs += diffs.length
        const lines = [`request ${index + 1}/${officialBodies.length} differences (${diffs.length}):`, ...diffs.slice(0, 40).map((d) => `- ${d.path}: ${JSON.stringify(d.golden)} != ${JSON.stringify(d.actual)}`)]
        if (diffs.length > 40) lines.push(`... ${diffs.length - 40} more`)
        fail(`parity mismatch for ${model}\n${lines.join('\n')}`)
      }
    }
    process.stdout.write(`codex-official-parity ${model}: PASS (${officialBodies.length} request(s), exact after ID/time canonicalization${followup !== undefined ? '; resumed-process history_initialization normalized against warm DSH follow-up' : ''})\n`)
  } finally {
    if (activeChild !== undefined && activeChild.exitCode === null) {
      try { activeChild.kill('SIGKILL') } catch { /* ignore */ }
    }
    if (gateway !== undefined) await gateway.close()
    if (!keep) await rm(workRoot, { recursive: true, force: true })
    else process.stdout.write(`kept workRoot: ${workRoot}\n`)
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
for (const scenario of scenarios) await runScenario(withOverrides(scenario), { keep: args.keep, dump: args.dump })
