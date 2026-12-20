#!/usr/bin/env node
// End-to-end Codex preset verification against the deterministic local
// Responses gateway. It boots an isolated SDK-profile DSH home, drives two
// turns (exec_command + custom apply_patch) through sdk-drive.js, and checks
// both the tool results and the outbound model-visible request history.

import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { startMockGateway } from './mock-responses-gateway.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const sourceProfile = process.env.CODEX_MOCK_PROFILE || join(homedir(), '.dsh', 'profiles', 'codesdk')
const sdkDrive = join(root, 'scripts', 'sdk-drive.js')

function fail(message) {
  throw new Error(message)
}

async function run() {
  const workRoot = await mkdtemp(join(tmpdir(), 'codex-mock-e2e-'))
  const home = join(workRoot, 'home')
  const profile = join(home, 'profiles', 'codesdk')
  const workspace = join(workRoot, 'workspace')
  await mkdir(workspace, { recursive: true })
  await cp(sourceProfile, profile, { recursive: true, filter: (src) => !src.endsWith('/node_modules') })
  await symlink(join(sourceProfile, 'node_modules'), join(profile, 'node_modules'), 'dir')
  await writeFile(join(profile, 'cordis.patch.yml'), '# replaced after gateway starts\n')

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
  const gateway = await startMockGateway({ fixture })
  try {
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

    const env = {
      ...process.env,
      DSH_HOME: home,
      MOCK_API_KEY: 'mock-key',
      CODEX_HOME: process.env.CODEX_HOME || join(homedir(), '.codex'),
      CODEX_SDK_CWD: workspace,
      CODEX_SDK_PROVIDER: 'codex-replica',
      CODEX_SDK_MODEL: 'deepseek-v4.1-flash',
      CODEX_SDK_EFFORT: 'high',
      CODEX_SDK_TIMEOUT_MS: '120000',
      CODEX_SDK_FOLLOWUP: "Use apply_patch to create mock-e2e.txt containing MOCK-PATCH-OK, then reply with exactly MOCK-PATCH-OK.",
      CODEX_SDK_FOLLOWUP2: "Use tool_search with query spawn_agent to discover subagent tools, then reply with exactly MOCK-SEARCH-OK.",
    }
    const child = spawn(process.execPath, [sdkDrive, "Use exec_command to run printf 'MOCK-EXEC-OK', then reply with exactly the output."], {
      cwd: workspace,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    const exitCode = await new Promise((resolve) => child.on('close', resolve))
    if (exitCode !== 0) fail(`sdk-drive exited ${exitCode}\n${stdout}\n${stderr}`)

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
    const first = requests[0]
    if (first.model !== 'deepseek-v4.1-flash') fail(`unexpected model ${first.model}`)
    const toolNames = first.tools.map((tool) => tool.name ?? tool.type)
    const expectedTools = ['exec_command', 'write_stdin', 'apply_patch', 'view_image', 'list_agent_models', 'tool_search', 'web_search']
    if (JSON.stringify(toolNames) !== JSON.stringify(expectedTools)) fail(`unexpected tool order: ${JSON.stringify(toolNames)}`)
    const firstInput = first.input.map((item) => item.role ?? item.type)
    if (JSON.stringify(firstInput) !== JSON.stringify(['developer', 'developer', 'user', 'user'])) fail(`unexpected first input: ${JSON.stringify(firstInput)}`)
    if (!first.input[0].content[0].text.startsWith('You are Codex')) fail('base prompt is not Codex')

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

    process.stdout.write('codex-mock-e2e: PASS (exec_command, reasoning replay, custom apply_patch, native tool_search, 6 requests)\n')
  } finally {
    await gateway.close()
    await rm(workRoot, { recursive: true, force: true })
  }
}

run().catch((error) => {
  process.stderr.write(`codex-mock-e2e: FAIL: ${error?.message ?? error}\n`)
  process.exit(1)
})
