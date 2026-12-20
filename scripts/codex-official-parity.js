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


function dshPatch({ gatewayUrl, model, effort }) {
  return `${presetOverrideYaml()}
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

function canonicalize(body) {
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
  if (Array.isArray(clone.input)) {
    for (const item of clone.input) {
      if (item && typeof item.id === 'string') item.id = normalizeGeneratedId(item.id)
      if (item && typeof item.output === 'string') item.output = normalizeRuntimeText(item.output)
      if (item && Array.isArray(item.output)) {
        for (const part of item.output) {
          if (part && typeof part.text === 'string') part.text = normalizeRuntimeText(part.text)
        }
      }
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
  const { model, effort, prompt, fixture, sandbox = 'read-only' } = scenario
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

    // 1. Official Codex CLI against the mock gateway. This also installs the
    // official system skills and installation_id into the shared CODEX_HOME.
    gateway = await startMockGateway({ fixture })
    const officialEnv = buildBaseEnv({ home, codexHome, dshHome: join(workRoot, 'official-dsh-home'), modal: undefined })
    const officialArgs = [
      'exec', '--skip-git-repo-check', '-C', workspace, '-m', model, '-s', sandbox,
      '-c', 'model_provider="mock"',
      '-c', 'model_providers.mock.name="Mock"',
      '-c', `model_providers.mock.base_url="${gateway.url}/v1"`,
      '-c', 'model_providers.mock.env_key="MOCK_API_KEY"',
      '-c', 'model_providers.mock.wire_api="responses"',
      prompt,
    ]
    if (effort !== undefined) officialArgs.splice(8, 0, '-c', `model_reasoning_effort="${effort}"`)
    await runCommand(officialBin, officialArgs, {
      cwd: workspace,
      env: officialEnv,
      timeoutMs: 60000,
      onSpawn: (child) => { activeChild = child },
    })
    activeChild = undefined
    const officialBodies = gateway.requests.map((record) => record.body)
    if (officialBodies.length === 0) fail('official CLI produced no captured request')
    await gateway.close()
    gateway = undefined
    await rm(workspace, { recursive: true, force: true })
    await mkdir(workspace, { recursive: true })

    // 2. DSH Codex Replica against an identical gateway/fixture/environment.
    const profile = join(dshHome, 'profiles', 'codesdk')
    await prepareProfile(profile)
    gateway = await startMockGateway({ fixture })
    await writeFile(join(profile, 'cordis.patch.yml'), dshPatch({ gatewayUrl: gateway.url, model, effort: effort ?? (model.startsWith('gpt-6') ? 'low' : 'medium') }))
    const dshEnv = buildBaseEnv({ home, codexHome, dshHome, modal: sandbox })
    dshEnv.CODEX_SDK_PROFILE = 'codesdk'
    dshEnv.CODEX_SDK_CWD = workspace
    dshEnv.CODEX_SDK_PROVIDER = 'codex-replica'
    dshEnv.CODEX_SDK_MODEL = model
    dshEnv.CODEX_SDK_EFFORT = effort ?? (model.startsWith('gpt-6') ? 'low' : 'medium')
    dshEnv.CODEX_SDK_TIMEOUT_MS = '120000'
    dshEnv.CODEX_SDK_SETTLE_MS = '0'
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
      const canonicalOfficial = canonicalize(officialBodies[index])
      const canonicalDsh = canonicalize(dshBodies[index])
      const diffs = []
      diffValues(canonicalOfficial, canonicalDsh, '', diffs)
      if (diffs.length > 0) {
        totalDiffs += diffs.length
        const lines = [`request ${index + 1}/${officialBodies.length} differences (${diffs.length}):`, ...diffs.slice(0, 40).map((d) => `- ${d.path}: ${JSON.stringify(d.golden)} != ${JSON.stringify(d.actual)}`)]
        if (diffs.length > 40) lines.push(`... ${diffs.length - 40} more`)
        fail(`parity mismatch for ${model}\n${lines.join('\n')}`)
      }
    }
    process.stdout.write(`codex-official-parity ${model}: PASS (${officialBodies.length} request(s), exact after ID/time canonicalization)\n`)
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
const scenarios = args.scenario === 'tools'
  ? [classicToolScenario(), rliteToolScenario()]
  : args.scenario === 'classic-tools'
    ? [classicToolScenario()]
    : args.scenario === 'rlite-tools'
      ? [rliteToolScenario()]
      : args.model
        ? [{ ...baselineScenario(args.model), effort: args.effort, prompt: args.prompt ?? 'Reply with exactly OK.' }]
        : [baselineScenario('gpt-5.5'), baselineScenario('gpt-6.3-astra')]
for (const scenario of scenarios) await runScenario(withOverrides(scenario), { keep: args.keep, dump: args.dump })
