#!/usr/bin/env node
// End-to-end Codex preset verification against the deterministic local
// Responses gateway. It boots an isolated SDK-profile DSH home, drives two
// turns (exec_command + custom apply_patch) through sdk-drive.js, and checks
// both the tool results and the outbound model-visible request history.

import { rmSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { startMockGateway } from './mock-responses-gateway.js'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const sourceProfile = resolve(process.env.CODEX_MOCK_PROFILE || join(homedir(), '.dsh', 'profiles', 'codesdk'))
const sdkDrive = join(root, 'scripts', 'sdk-drive.js')
const REQUIRED_BUNDLES = [
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-sdk-app',
  '@deepseek-ai/dsh-sdk-preset',
  '@local/dsh-codex-replica',
]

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
      let parsed
      try {
        parsed = JSON.parse(await readFile(manifestPath, 'utf8'))
      } catch (error) {
        fail(`invalid source profile package.json: ${error?.message ?? error}`)
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        fail('invalid source profile package.json: expected an object')
      }
      sourceManifest = parsed
    }
  } else {
    await mkdir(profileDir, { recursive: true })
  }
  const existingBundles = Array.isArray(sourceManifest?.dsh?.profile?.bundles)
    ? sourceManifest.dsh.profile.bundles
    : []
  const dependencies = sourceManifest?.dependencies && typeof sourceManifest.dependencies === 'object' && !Array.isArray(sourceManifest.dependencies)
    ? sourceManifest.dependencies
    : {}
  const manifest = {
    ...(sourceManifest ?? {}),
    name: typeof sourceManifest?.name === 'string' && sourceManifest.name.length > 0 ? sourceManifest.name : 'dsh-profile-codesdk',
    private: true,
    dependencies: {
      ...dependencies,
      '@local/dsh-codex-replica': `link:${root}`,
    },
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
  await writeFile(join(profileDir, 'cordis.patch.yml'), '# replaced after gateway starts\n')

  // Verify the temporary profile actually resolves the current checkout,
  // never a stale link in the source profile or another clone.
  const repoReal = await realpath(root)
  const resolvedLink = await realpath(linkPath)
  if (resolvedLink !== repoReal) fail(`temporary profile resolves @local/dsh-codex-replica to ${resolvedLink}, expected ${repoReal}`)
  const requireFromProfile = createRequire(join(profileDir, 'package.json'))
  let providerEntry
  try {
    providerEntry = requireFromProfile.resolve('@local/dsh-codex-replica/provider')
  } catch (error) {
    fail(`temporary profile cannot resolve @local/dsh-codex-replica/provider: ${error?.message ?? error}`)
  }
  const providerReal = await realpath(providerEntry)
  if (providerReal !== join(repoReal, 'src', 'provider-entry.js')) {
    fail(`temporary profile resolves provider entry to ${providerReal}, expected ${join(repoReal, 'src', 'provider-entry.js')}`)
  }
  let manifestResolved
  try {
    manifestResolved = requireFromProfile.resolve('@local/dsh-codex-replica/package.json')
  } catch (error) {
    fail(`temporary profile cannot resolve @local/dsh-codex-replica/package.json: ${error?.message ?? error}`)
  }
  if (await realpath(manifestResolved) !== join(repoReal, 'package.json')) {
    fail('temporary profile manifest does not resolve to the current checkout')
  }
}

const SAFE_ENV_KEYS = [
  'PATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'SHELL',
  'TERM',
  'USER',
  'LOGNAME',
  'COLORTERM',
  'NO_COLOR',
  'FORCE_COLOR',
]

function buildChildEnvironment(workRoot, home, workspace, overrides) {
  const env = {}
  for (const key of SAFE_ENV_KEYS) {
    if (typeof process.env[key] === 'string') env[key] = process.env[key]
  }
  const userHome = join(workRoot, 'user-home')
  env.HOME = userHome
  env.XDG_CONFIG_HOME = join(userHome, '.config')
  env.XDG_CACHE_HOME = join(userHome, '.cache')
  env.XDG_DATA_HOME = join(userHome, '.local', 'share')
  env.TMPDIR = join(workRoot, 'tmp')
  env.DSH_HOME = home
  env.CODEX_HOME = join(workRoot, 'codex-home')
  env.MOCK_API_KEY = 'mock-key'
  env.NO_PROXY = '127.0.0.1,localhost,::1'
  env.CODEX_SDK_PROFILE = 'codesdk'
  env.CODEX_SDK_CWD = workspace
  env.CODEX_SDK_PROVIDER = 'codex-replica'
  env.CODEX_SDK_MODEL = 'deepseek-v4.1-flash'
  env.CODEX_SDK_EFFORT = 'high'
  env.CODEX_SDK_TIMEOUT_MS = '120000'
  env.CODEX_SDK_SETTLE_MS = '0'
  return { ...env, ...overrides }
}

function runSdkDrive(args, { cwd, env, timeoutMs, onSpawn }) {
  const child = spawn(process.execPath, [sdkDrive, ...args], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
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
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* ignore */ }
      }, 1000)
      giveUpTimer = setTimeout(() => {
        settle(rejectPromise, new Error(`sdk-drive watchdog timed out after ${timeoutMs}ms (SIGKILL did not close the child)\n${stdout}\n${stderr}`))
      }, 3000)
    }, timeoutMs)
    child.once('error', (error) => settle(rejectPromise, new Error(`failed to spawn sdk-drive: ${error.message}`)))
    child.once('close', (code, signal) => {
      if (timedOut) {
        settle(rejectPromise, new Error(`sdk-drive timed out after ${timeoutMs}ms (code=${code}, signal=${signal})\n${stdout}\n${stderr}`))
      } else if (code !== 0) {
        settle(rejectPromise, new Error(`sdk-drive exited ${code}${signal ? ` (signal ${signal})` : ''}\n${stdout}\n${stderr}`))
      } else {
        settle(resolvePromise, { stdout, stderr })
      }
    })
  })
}

function toolNamesFromSearchOutput(tools) {
  const names = []
  for (const tool of tools ?? []) {
    if (tool?.type === 'namespace' && Array.isArray(tool.tools)) {
      names.push(...toolNamesFromSearchOutput(tool.tools))
    } else if (typeof tool?.name === 'string') {
      names.push(tool.name)
    }
  }
  return names
}

async function run() {
  const workRoot = await mkdtemp(join(tmpdir(), 'codex-mock-e2e-'))
  let gateway
  let activeChild
  let handleSigint
  let handleSigterm
  try {
    const onSignal = (signal) => {
      try { activeChild?.kill('SIGTERM') } catch { /* ignore */ }
      try { gateway?.close?.() } catch { /* ignore */ }
      try { rmSync(workRoot, { recursive: true, force: true }) } catch { /* ignore */ }
      setTimeout(() => {
        try { activeChild?.kill('SIGKILL') } catch { /* ignore */ }
        process.exit(signal === 'SIGINT' ? 130 : 143)
      }, 300)
    }
    handleSigint = () => onSignal('SIGINT')
    handleSigterm = () => onSignal('SIGTERM')
    process.on('SIGINT', handleSigint)
    process.on('SIGTERM', handleSigterm)

    const home = join(workRoot, 'home')
    const profile = join(home, 'profiles', 'codesdk')
    const workspace = join(workRoot, 'workspace')
    await Promise.all([
      mkdir(workspace, { recursive: true }),
      mkdir(join(workRoot, 'codex-home'), { recursive: true }),
      mkdir(join(workRoot, 'user-home'), { recursive: true }),
      mkdir(join(workRoot, 'tmp'), { recursive: true }),
    ])
    await prepareProfile(profile)
    const instructions = await readFile(join(root, 'assets', 'gpt-5.5', 'instructions.md'), 'utf8')
    const primaryPrompt = "Use exec_command to run printf 'MOCK-EXEC-OK', then reply with exactly the output."

    const fixture = {
      maxRequests: 12,
      responses: [
        {
          output: [
            { id: 'rs_mock_1', type: 'reasoning', summary: [{ type: 'summary_text', text: 'mock plan' }], encrypted_content: 'ENC-MOCK-1' },
            { id: 'fc_exec_1', type: 'function_call', status: 'completed', call_id: 'call_exec_1', name: 'exec_command', arguments: JSON.stringify({ cmd: "printf 'MOCK-EXEC-OK'" }) },
          ],
        },
        {
          output: [
            { id: 'msg_exec_done', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'MOCK-EXEC-OK', annotations: [] }] },
          ],
        },
        {
          output: [
            { id: 'ctc_patch_1', type: 'custom_tool_call', status: 'completed', call_id: 'call_patch_1', name: 'apply_patch', input: '*** Begin Patch\n*** Add File: mock-e2e.txt\n+MOCK-PATCH-OK\n*** End Patch\n' },
          ],
        },
        {
          output: [
            { id: 'msg_patch_done', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'MOCK-PATCH-OK', annotations: [] }] },
          ],
        },
        {
          output: [
            { id: 'tsc_search_1', type: 'tool_search_call', status: 'completed', call_id: 'call_search_1', execution: 'client', arguments: { query: 'spawn_agent' } },
          ],
        },
        {
          output: [
            { id: 'msg_search_done', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'MOCK-SEARCH-OK', annotations: [] }] },
          ],
        },
      ],
    }
    gateway = await startMockGateway({ fixture, ...(process.env.CODEX_MOCK_CAPTURE ? { captureFile: process.env.CODEX_MOCK_CAPTURE } : {}) })
    const patch = `# Mock-gateway SDK profile for Codex Replica tests.
- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      wbcn:
        displayName: WorkBuddy (Mock)
        apiKeyEnv: MOCK_API_KEY
        api: openai-completions
        baseURL: ${gateway.url}/v1
        reasoning: max
        compat:
          supportsReasoningEffort: true
        models:
          - id: deepseek-v4.1-flash
            name: deepseek-v4.1-flash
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
    model: deepseek-v4.1-flash
    reasoningEffort: high
- id: codex-replica-bridge
  name: '@local/dsh-codex-replica/provider'
  config:
    bindings:
      - provider: codex-replica
        upstreamProvider: wbcn
        displayName: Codex Replica (Mock)
        transport: responses
        auth: api-key
        baseURL: ${gateway.url}/v1
        apiKeyEnv: MOCK_API_KEY
- id: agent-preset-registry
  name: '@deepseek-ai/dsh-agent-preset-registry'
  config:
    default: codex
`
    await writeFile(join(profile, 'cordis.patch.yml'), patch)

    const env = buildChildEnvironment(workRoot, home, workspace, {
      CODEX_SDK_FOLLOWUP: 'Use apply_patch to create mock-e2e.txt containing MOCK-PATCH-OK, then reply with exactly MOCK-PATCH-OK.',
      CODEX_SDK_FOLLOWUP2: 'Use tool_search with query spawn_agent to discover subagent tools, then reply with exactly MOCK-SEARCH-OK.',
    })
    const e2eTimeoutMs = Number(process.env.CODEX_MOCK_E2E_TIMEOUT_MS || 150000)
    const { stdout } = await runSdkDrive([primaryPrompt], {
      cwd: workspace,
      env,
      timeoutMs: Number.isFinite(e2eTimeoutMs) && e2eTimeoutMs > 0 ? e2eTimeoutMs : 150000,
      onSpawn: (child) => { activeChild = child },
    })
    activeChild = undefined

    for (const expected of [
      '[tool_call] exec_command',
      '[tool_result] Chunk ID:',
      'MOCK-EXEC-OK',
      '[tool_call] apply_patch',
      '[assistant] MOCK-PATCH-OK',
      '[tool_call] tool_search',
      '[assistant] MOCK-SEARCH-OK',
    ]) {
      if (!stdout.includes(expected)) fail(`sdk-drive output missing ${expected}\n${stdout}`)
    }
    const patched = await readFile(join(workspace, 'mock-e2e.txt'), 'utf8')
    if (patched !== 'MOCK-PATCH-OK\n') fail(`unexpected mock-e2e.txt: ${JSON.stringify(patched)}`)

    const requests = gateway.requests.map((record) => record.body)
    if (requests.length !== 6) fail(`expected 6 model requests, got ${requests.length}`)
    for (const [index, record] of gateway.requests.entries()) {
      if (record.headers['x-openai-internal-codex-responses-lite'] !== undefined) {
        fail(`classic request ${index + 1} unexpectedly carried the RLite header`)
      }
      if (record.body.model !== 'deepseek-v4.1-flash') fail(`request ${index + 1} unexpected model ${record.body.model}`)
      if (record.body.reasoning?.effort !== 'high') fail(`request ${index + 1} unexpected reasoning effort: ${JSON.stringify(record.body.reasoning)}`)
    }
    const first = requests[0]
    const firstInput = first.input.map((item) => item.role ?? item.type)
    if (first.input.length !== 4) fail(`expected 4 first input items, got ${first.input.length}: ${JSON.stringify(firstInput)}`)
    if (JSON.stringify(firstInput) !== JSON.stringify(['developer', 'developer', 'user', 'user'])) fail(`unexpected first input: ${JSON.stringify(firstInput)}`)
    if (first.input[0].content[0].text !== instructions) fail('base prompt does not exactly match the pinned gpt-5.5 instructions asset')
    const environmentText = first.input[2].content[0].text
    if (!environmentText.startsWith('<environment_context>\n') || !environmentText.includes(`<cwd>${workspace}</cwd>`)) {
      fail(`unexpected environment context tail item: ${JSON.stringify(environmentText)}`)
    }
    if (first.input[3].content[0].text !== primaryPrompt) {
      fail(`unexpected first user prompt tail item: ${JSON.stringify(first.input[3].content[0].text)}`)
    }
    const toolNames = first.tools.map((tool) => tool.name ?? tool.type)
    const expectedTools = ['exec_command', 'write_stdin', 'apply_patch', 'view_image', 'list_agent_models', 'tool_search', 'web_search']
    if (JSON.stringify(toolNames.slice(0, expectedTools.length)) !== JSON.stringify(expectedTools)) {
      fail(`unexpected tool order: ${JSON.stringify(toolNames)}`)
    }
    if (!toolNames.slice(expectedTools.length).every((name) => name === 'skills')) {
      fail(`unexpected dynamic tools in classic surface: ${JSON.stringify(toolNames.slice(expectedTools.length))}`)
    }

    const second = requests[1]
    const replayReasoning = second.input.find((item) => item.type === 'reasoning')
    if (replayReasoning?.encrypted_content !== 'ENC-MOCK-1') fail('reasoning item was not replayed with encrypted_content')
    const execCall = second.input.find((item) => item.type === 'function_call' && item.name === 'exec_command')
    const execOutput = second.input.find((item) => item.type === 'function_call_output' && item.call_id === execCall?.call_id)
    if (!execCall || !execOutput) fail('exec_command call/output history missing')
    if (!String(execOutput.output).includes('MOCK-EXEC-OK')) fail('exec_command output history missing result')

    const fourth = requests[3]
    const patchCall = fourth.input.find((item) => item.type === 'custom_tool_call' && item.name === 'apply_patch')
    const patchOutput = fourth.input.find((item) => item.type === 'custom_tool_call_output' && item.call_id === patchCall?.call_id)
    if (!patchCall || !patchOutput) fail('apply_patch custom call/output history missing')
    if (!String(patchCall.input).includes('*** Begin Patch')) fail('apply_patch history lost the raw patch input')
    if (!String(patchOutput.output).includes('Success. Updated the following files')) fail('apply_patch output history missing success text')

    const sixth = requests[5]
    const searchCall = sixth.input.find((item) => item.type === 'tool_search_call' && item.call_id === 'call_search_1')
    const searchOutput = sixth.input.find((item) => item.type === 'tool_search_output' && item.call_id === 'call_search_1')
    if (!searchCall || !searchOutput) fail('tool_search call/output history missing')
    if (!Array.isArray(searchOutput.tools) || searchOutput.tools.length === 0) fail(`tool_search_output did not expose deferred tools: ${JSON.stringify(searchOutput)}`)
    if (!searchOutput.tools.some((tool) => tool?.type === 'namespace' && tool.name === 'multi_agent_v1')) {
      fail(`tool_search_output missing multi_agent_v1 namespace: ${JSON.stringify(searchOutput.tools)}`)
    }
    const searchToolNames = toolNamesFromSearchOutput(searchOutput.tools)
    if (!searchToolNames.includes('spawn_agent')) fail(`tool_search_output missing spawn_agent: ${JSON.stringify(searchToolNames)}`)

    process.stdout.write('codex-mock-e2e: PASS (exec_command, reasoning replay, custom apply_patch, native tool_search, 6 requests)\n')
  } finally {
    if (handleSigint !== undefined) process.removeListener('SIGINT', handleSigint)
    if (handleSigterm !== undefined) process.removeListener('SIGTERM', handleSigterm)
    try {
      if (activeChild !== undefined && activeChild.exitCode === null) {
        try { activeChild.kill('SIGKILL') } catch { /* ignore */ }
      }
      if (gateway !== undefined) await gateway.close()
    } finally {
      await rm(workRoot, { recursive: true, force: true })
    }
  }
}

run().catch((error) => {
  process.stderr.write(`codex-mock-e2e: FAIL: ${error?.message ?? error}\n`)
  process.exit(1)
})
