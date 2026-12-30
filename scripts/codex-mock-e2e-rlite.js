#!/usr/bin/env node
// End-to-end verification for a gpt-6 Responses Lite / Code Mode model through
// the Codex preset and the deterministic local Responses gateway.

import { rmSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { startMockGateway } from './mock-responses-gateway.js'
import { createIsolatedWorkRoot, prepareProfileDirectory, verifyProfileResolution } from './harness-utils.js'
import { loadGpt6Assets } from '../src/model-profiles.js'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const sdkDrive = join(root, 'scripts', 'sdk-drive.js')

function fail(message) {
  throw new Error(message)
}

function outputText(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join('')
  }
  return String(value ?? '')
}

async function prepareProfile(profileDir) {
  await prepareProfileDirectory({ profileDir, root })
  await verifyProfileResolution({ profileDir, root })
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
  env.CODEX_SDK_MODEL = 'gpt-6.3-astra'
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

async function run() {
  const workRoot = await createIsolatedWorkRoot('codex-mock-rlite-')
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

    const execCommandSource = "text((await tools.exec_command({ cmd: \"printf 'RLITE-EXEC-OK'\" })).output)\n"
    const execPatchSource = 'await tools.apply_patch("*** Begin Patch\\n*** Add File: rlite.txt\\n+RLITE-PATCH-OK\\n*** End Patch\\n"); text("RLITE-PATCH-APPLIED")\n'
    const fixture = {
      maxRequests: 12,
      responses: [
        {
          output: [
            { id: 'rs_rlite_1', type: 'reasoning', summary: [{ type: 'summary_text', text: 'rlite plan' }], encrypted_content: 'ENC-RLITE-1' },
            { id: 'ctc_rlite_1', type: 'custom_tool_call', status: 'completed', call_id: 'call_rlite_1', name: 'exec', input: execCommandSource },
          ],
        },
        { output: [{ id: 'msg_rlite_1', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'RLITE-EXEC-OK', annotations: [] }] }] },
        { output: [{ id: 'ctc_rlite_2', type: 'custom_tool_call', status: 'completed', call_id: 'call_rlite_2', name: 'exec', input: execPatchSource }] },
        { output: [{ id: 'msg_rlite_2', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'RLITE-PATCH-APPLIED', annotations: [] }] }] },
        { output: [{ id: 'fc_models_1', type: 'function_call', status: 'completed', call_id: 'call_models_1', namespace: 'functions', name: 'list_agent_models', arguments: '{}' }] },
        { output: [{ id: 'fc_sleep_1', type: 'function_call', status: 'completed', call_id: 'call_sleep_1', namespace: 'clock', name: 'sleep', arguments: '{"duration_ms":10}' }] },
        { output: [{ id: 'msg_alias_done', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'RLITE-ALIAS-OK', annotations: [] }] }] },
      ],
    }
    gateway = await startMockGateway({ fixture, ...(process.env.CODEX_MOCK_CAPTURE ? { captureFile: process.env.CODEX_MOCK_CAPTURE } : {}) })
    await writeFile(join(profile, 'cordis.patch.yml'), `# Mock-gateway RLite SDK profile.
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
          - id: gpt-6.3-astra
            name: GPT-6.3 Astra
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
    model: gpt-6.3-astra
    reasoningEffort: high
- id: codex-replica-bridge
  name: '@local/dsh-codex-replica/provider'
  config:
    bindings:
      - provider: codex-replica
        upstreamProvider: wbcn
        displayName: Codex Replica (Mock RLite)
        transport: responses
        auth: api-key
        baseURL: ${gateway.url}/v1
        apiKeyEnv: MOCK_API_KEY
- id: agent-preset-registry
  name: '@deepseek-ai/dsh-agent-preset-registry'
  config:
    default: codex
`)

    const primaryPrompt = "Use code mode to run printf 'RLITE-EXEC-OK' in the shell, then reply with exactly the output."
    const env = buildChildEnvironment(workRoot, home, workspace, {
      CODEX_SDK_FOLLOWUP: 'Use code mode and tools.apply_patch to create rlite.txt containing RLITE-PATCH-OK, then reply with exactly RLITE-PATCH-APPLIED.',
      CODEX_SDK_FOLLOWUP2: 'Call list_agent_models, then sleep 10 milliseconds, then reply with exactly RLITE-ALIAS-OK.',
    })
    const e2eTimeoutMs = Number(process.env.CODEX_MOCK_E2E_TIMEOUT_MS || 150000)
    const { stdout } = await runSdkDrive([primaryPrompt], {
      cwd: workspace,
      env,
      timeoutMs: Number.isFinite(e2eTimeoutMs) && e2eTimeoutMs > 0 ? e2eTimeoutMs : 150000,
      onSpawn: (child) => { activeChild = child },
    })
    activeChild = undefined

    for (const expected of ['[tool_call] exec', '[assistant] RLITE-EXEC-OK', '[assistant] RLITE-PATCH-APPLIED', '[tool_call] list_agent_models', '[tool_call] sleep', '[assistant] RLITE-ALIAS-OK']) {
      if (!stdout.includes(expected)) fail(`sdk-drive output missing ${expected}\n${stdout}`)
    }
    const patched = await readFile(join(workspace, 'rlite.txt'), 'utf8')
    if (patched !== 'RLITE-PATCH-OK\n') fail(`unexpected rlite.txt: ${JSON.stringify(patched)}`)

    const requests = gateway.requests.map((record) => record.body)
    if (requests.length !== 7) fail(`expected 7 RLite model requests, got ${requests.length}`)
    for (const [index, record] of gateway.requests.entries()) {
      const body = record.body
      if (body.model !== 'gpt-6.3-astra') fail(`RLite request ${index + 1} unexpected model ${JSON.stringify(body.model)}`)
      if (record.headers['x-openai-internal-codex-responses-lite'] !== 'true') fail(`RLite request ${index + 1} header missing`)
      if (body.tools !== undefined) fail(`RLite request ${index + 1} must not carry top-level tools`)
      if (body.parallel_tool_calls !== false) fail(`RLite request ${index + 1} parallel_tool_calls must be false`)
      if (body.tool_choice !== 'auto') fail(`RLite request ${index + 1} tool_choice must be auto`)
      if (JSON.stringify(body.reasoning) !== JSON.stringify({ effort: 'high', context: 'all_turns' })) {
        fail(`RLite request ${index + 1} unexpected reasoning: ${JSON.stringify(body.reasoning)}`)
      }
      if (JSON.stringify(body.text) !== JSON.stringify({ verbosity: 'low' })) {
        fail(`RLite request ${index + 1} unexpected text: ${JSON.stringify(body.text)}`)
      }
    }
    const first = requests[0]
    const assets = loadGpt6Assets()
    if (first.input.length !== 7) fail(`expected 7 first RLite input items, got ${first.input.length}: ${JSON.stringify(first.input.map((item) => item.role ?? item.type))}`)
    if (first.input[0]?.type !== 'additional_tools') fail('additional_tools must be the first input item')
    const assetNamespaces = new Set(assets.additionalTools.map((namespace) => namespace.name))
    const assetPart = first.input[0].tools.filter((namespace) => assetNamespaces.has(namespace.name))
    const assetExec = assets.additionalTools.find((namespace) => namespace.name === 'functions')?.tools?.find((tool) => tool.name === 'exec')?.description
    const actualFunctions = assetPart.find((namespace) => namespace.name === 'functions')
    const actualExec = actualFunctions?.tools?.find((tool) => tool.name === 'exec')?.description
    if (assetExec === undefined || actualExec === undefined) {
      fail('functions exec description does not start from the pinned GPT-6 asset')
    }
    const actualWithoutWebFetch = String(actualExec).replace(/\n### `web_fetch`[\s\S]*?(?=\n### `|\n## |$)/u, '')
    if (actualWithoutWebFetch !== String(assetExec)) {
      fail('functions exec description does not start from the pinned GPT-6 asset')
    }
    if (String(actualExec) !== String(assetExec)
      && !String(actualExec).includes('### `web_fetch`\nFetch the content of a specific HTTP(S) URL')) {
      fail('functions exec description must only add the DSH web_fetch section for file-backed skills')
    }
    const normalizedAssetPart = JSON.parse(JSON.stringify(assetPart))
    const normalizedFunctions = normalizedAssetPart.find((namespace) => namespace.name === 'functions')
    const normalizedExec = normalizedFunctions?.tools?.find((tool) => tool.name === 'exec')
    if (normalizedExec !== undefined) normalizedExec.description = assetExec
    if (JSON.stringify(normalizedAssetPart) !== JSON.stringify(assets.additionalTools)) fail('additional_tools do not match the pinned GPT-6 asset')
    const dynamicNamespaces = first.input[0].tools.filter((entry) => !assetNamespaces.has(entry.name))
    if (dynamicNamespaces.length > 0) fail(`unexpected dynamic additional_tools namespaces: ${JSON.stringify(dynamicNamespaces.map((namespace) => namespace.name))}`)
    if (first.input[1]?.content?.[0]?.text !== assets.instructions) fail('GPT-6 base instructions were not used')
    if (first.input[2]?.content?.some((part) => String(part.text).startsWith('<permissions instructions>')) !== true) fail('permissions developer block missing')
    if (first.input[3]?.content?.[0]?.text !== assets.multiAgentRole) fail('multi_agent_role block missing')
    if (first.input[4]?.content?.[0]?.text !== assets.multiAgentMode) fail('multi_agent_mode block missing')
    const environmentText = first.input[5]?.content?.[0]?.text
    if (first.input[5]?.role !== 'user' || !String(environmentText).startsWith('<environment_context>\n') || !String(environmentText).includes(`<cwd>${workspace}</cwd>`)) {
      fail(`unexpected RLite environment context tail item: ${JSON.stringify(first.input[5])}`)
    }
    if (first.input[6]?.role !== 'user' || first.input[6]?.content?.[0]?.text !== primaryPrompt) {
      fail(`unexpected RLite user prompt tail item: ${JSON.stringify(first.input[6])}`)
    }
    if (JSON.stringify(first).includes('You are Codex, a coding agent based on GPT-5.')) fail('RLite request leaked the gpt-5.5 base prompt')

    const second = requests[1]
    const replayReasoning = second.input.find((item) => item.type === 'reasoning')
    if (replayReasoning?.encrypted_content !== 'ENC-RLITE-1') fail('RLite reasoning item was not replayed')
    const firstCall = second.input.find((item) => item.type === 'custom_tool_call' && item.name === 'exec' && item.call_id === 'call_rlite_1')
    const firstOutput = second.input.find((item) => item.type === 'custom_tool_call_output' && item.call_id === 'call_rlite_1')
    if (!firstCall || !firstOutput) fail('exec custom call/output history missing after nested exec_command')
    if (!outputText(firstOutput.output).includes('RLITE-EXEC-OK')) fail('nested exec_command output missing')

    const fourth = requests[3]
    const secondOutput = fourth.input.find((item) => item.type === 'custom_tool_call_output' && item.call_id === 'call_rlite_2')
    if (!secondOutput || !outputText(secondOutput.output).includes('RLITE-PATCH-APPLIED')) fail('nested apply_patch exec output missing')

    const sixth = requests[5]
    const modelsCall = sixth.input.find((item) => item.type === 'function_call' && item.name === 'list_agent_models')
    const modelsOutput = sixth.input.find((item) => item.type === 'function_call_output' && item.call_id === 'call_models_1')
    if (!modelsCall || modelsCall.namespace !== 'functions' || !modelsOutput) fail('RLite list_agent_models call/output history missing or namespace lost')
    const seventh = requests[6]
    const sleepCall = seventh.input.find((item) => item.type === 'function_call' && item.name === 'sleep' && item.call_id === 'call_sleep_1')
    const sleepOutput = seventh.input.find((item) => item.type === 'function_call_output' && item.call_id === 'call_sleep_1')
    if (!sleepCall || sleepCall.namespace !== 'clock' || !sleepOutput) fail('RLite sleep call/output history missing or namespace lost')

    process.stdout.write('codex-mock-e2e-rlite: PASS (RLite envelope, GPT-6 prompt, custom exec, nested exec_command/apply_patch, top-level list_agent_models/sleep aliases, reasoning replay, 7 requests)\n')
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
  process.stderr.write(`codex-mock-e2e-rlite: FAIL: ${error?.message ?? error}\n`)
  process.exit(1)
})
