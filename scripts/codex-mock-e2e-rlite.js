#!/usr/bin/env node
// End-to-end verification for a gpt-6 Responses Lite / Code Mode model through
// the Codex preset and the deterministic local Responses gateway.

import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { startMockGateway } from './mock-responses-gateway.js'
import { loadGpt6Assets } from '../src/model-profiles.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const sourceProfile = process.env.CODEX_MOCK_PROFILE || join(homedir(), '.dsh', 'profiles', 'codesdk')
const sdkDrive = join(root, 'scripts', 'sdk-drive.js')

function fail(message) {
  throw new Error(message)
}

async function run() {
  const workRoot = await mkdtemp(join(tmpdir(), 'codex-mock-rlite-'))
  const home = join(workRoot, 'home')
  const profile = join(home, 'profiles', 'codesdk')
  const workspace = join(workRoot, 'workspace')
  await mkdir(workspace, { recursive: true })
  await cp(sourceProfile, profile, { recursive: true, filter: (src) => !src.endsWith('/node_modules') })
  await symlink(join(sourceProfile, 'node_modules'), join(profile, 'node_modules'), 'dir')
  await writeFile(join(profile, 'cordis.patch.yml'), '# replaced after gateway starts\n')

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
  const gateway = await startMockGateway({ fixture })
  try {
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

    const child = spawn(process.execPath, [sdkDrive, "Use code mode to run printf 'RLITE-EXEC-OK' in the shell, then reply with exactly the output."], {
      cwd: workspace,
      env: {
        ...process.env,
        DSH_HOME: home,
        MOCK_API_KEY: 'mock-key',
        CODEX_HOME: process.env.CODEX_HOME || join(homedir(), '.codex'),
        CODEX_SDK_CWD: workspace,
        CODEX_SDK_PROVIDER: 'codex-replica',
        CODEX_SDK_MODEL: 'gpt-6.3-astra',
        CODEX_SDK_EFFORT: 'high',
        CODEX_SDK_TIMEOUT_MS: '120000',
        CODEX_SDK_FOLLOWUP: "Use code mode and tools.apply_patch to create rlite.txt containing RLITE-PATCH-OK, then reply with exactly RLITE-PATCH-APPLIED.",
        CODEX_SDK_FOLLOWUP2: "Call list_agent_models, then sleep 10 milliseconds, then reply with exactly RLITE-ALIAS-OK.",
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    const exitCode = await new Promise((resolve) => child.on('close', resolve))
    if (exitCode !== 0) fail(`sdk-drive exited ${exitCode}\n${stdout}\n${stderr}`)

    for (const expected of ['[tool_call] exec', '[assistant] RLITE-EXEC-OK', '[assistant] RLITE-PATCH-APPLIED', '[tool_call] list_agent_models', '[tool_call] sleep', '[assistant] RLITE-ALIAS-OK']) {
      if (!stdout.includes(expected)) fail(`sdk-drive output missing ${expected}\n${stdout}\n${stderr}`)
    }
    const patched = await readFile(join(workspace, 'rlite.txt'), 'utf8')
    if (patched !== 'RLITE-PATCH-OK\n') fail(`unexpected rlite.txt: ${JSON.stringify(patched)}`)

    const requests = gateway.requests.map((record) => record.body)
    if (requests.length !== 7) fail(`expected 7 RLite model requests, got ${requests.length}`)
    const first = requests[0]
    const assets = loadGpt6Assets()
    if (first.tools !== undefined) fail('RLite request must not carry top-level tools')
    if (first.parallel_tool_calls !== false) fail('RLite parallel_tool_calls must be false')
    if (first.tool_choice !== 'auto') fail('RLite tool_choice must be auto')
    if (JSON.stringify(first.reasoning) !== JSON.stringify({ effort: 'high', context: 'all_turns' })) fail(`unexpected reasoning: ${JSON.stringify(first.reasoning)}`)
    if (JSON.stringify(first.text) !== JSON.stringify({ verbosity: 'low' })) fail(`unexpected text: ${JSON.stringify(first.text)}`)
    if (first.input[0]?.type !== 'additional_tools') fail('additional_tools must be the first input item')
    if (JSON.stringify(first.input[0].tools) !== JSON.stringify(assets.additionalTools)) fail('additional_tools do not match the pinned GPT-6 asset')
    if (first.input[1]?.content?.[0]?.text !== assets.instructions) fail('GPT-6 base instructions were not used')
    if (first.input[2]?.content?.some((part) => String(part.text).startsWith('<permissions instructions>')) !== true) fail('permissions developer block missing')
    if (first.input[3]?.content?.[0]?.text !== assets.multiAgentRole) fail('multi_agent_role block missing')
    if (first.input[4]?.content?.[0]?.text !== assets.multiAgentMode) fail('multi_agent_mode block missing')
    if (gateway.requests[0].headers['x-openai-internal-codex-responses-lite'] !== 'true') fail('RLite request header missing')
    if (JSON.stringify(first).includes('You are Codex, a coding agent based on GPT-5.')) fail('RLite request leaked the gpt-5.5 base prompt')

    const second = requests[1]
    const replayReasoning = second.input.find((item) => item.type === 'reasoning')
    if (replayReasoning?.encrypted_content !== 'ENC-RLITE-1') fail('RLite reasoning item was not replayed')
    const firstCall = second.input.find((item) => item.type === 'custom_tool_call' && item.name === 'exec' && item.call_id === 'call_rlite_1')
    const firstOutput = second.input.find((item) => item.type === 'custom_tool_call_output' && item.call_id === 'call_rlite_1')
    if (!firstCall || !firstOutput) fail('exec custom call/output history missing after nested exec_command')
    if (!String(firstOutput.output).includes('RLITE-EXEC-OK')) fail('nested exec_command output missing')

    const fourth = requests[3]
    const secondOutput = fourth.input.find((item) => item.type === 'custom_tool_call_output' && item.call_id === 'call_rlite_2')
    if (!secondOutput || !String(secondOutput.output).includes('RLITE-PATCH-APPLIED')) fail('nested apply_patch exec output missing')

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
    await gateway.close()
    await rm(workRoot, { recursive: true, force: true })
  }
}

run().catch((error) => {
  process.stderr.write(`codex-mock-e2e-rlite: FAIL: ${error?.message ?? error}\n`)
  process.exit(1)
})
