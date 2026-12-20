#!/usr/bin/env node
// End-to-end verification of DSH MCP and skills integration in Codex mode.
// Boots isolated SDK profiles with a real stdio MCP server and a project
// .dsh/skills fixture, then drives both the classic gpt-5.5 surface and the
// gpt-6.3-astra Responses Lite surface through sdk-drive.js.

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
const mockMcpServer = join(root, 'scripts', 'mock-mcp-server.js')
const REQUIRED_BUNDLES = [
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-sdk-app',
  '@deepseek-ai/dsh-sdk-preset',
  '@local/dsh-codex-replica',
]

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


function profilePatch(gatewayUrl, model) {
  return `# Mock-gateway SDK profile for DSH MCP/skills integration.
- insert:
    - id: mcp-mock
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: mock
        transport: stdio
        command: ${JSON.stringify(process.execPath)}
        args: [${JSON.stringify(mockMcpServer)}]
        failOnStartupError: true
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
    reasoningEffort: high
- id: codex-replica-bridge
  name: '@local/dsh-codex-replica/provider'
  config:
    bindings:
      - provider: codex-replica
        upstreamProvider: wbcn
        displayName: Codex Replica (Mock DSH)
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

async function prepareWorkspace(workRoot, profile) {
  const home = join(workRoot, 'home')
  const workspace = join(workRoot, 'workspace')
  await Promise.all([
    mkdir(workspace, { recursive: true }),
    mkdir(join(workRoot, 'codex-home'), { recursive: true }),
    mkdir(join(workRoot, 'user-home'), { recursive: true }),
    mkdir(join(workRoot, 'tmp'), { recursive: true }),
    mkdir(join(workspace, '.dsh', 'skills', 'mock-skill'), { recursive: true }),
  ])
  await prepareProfile(profile)
  await writeFile(
    join(workspace, '.dsh', 'skills', 'mock-skill', 'SKILL.md'),
    '---\nname: mock-skill\ndescription: Mock project skill\n---\n\nMOCK-SKILL-BODY\n',
    'utf8',
  )
  return { home, workspace }
}

function findToolsText(body) {
  for (const item of body.input ?? []) {
    if (item?.role !== 'developer' || !Array.isArray(item.content)) continue
    for (const part of item.content) {
      if (typeof part?.text === 'string' && part.text.startsWith('<tools>')) return part.text
    }
  }
  return undefined
}

function findSkillsText(body) {
  for (const item of body.input ?? []) {
    if (item?.role !== 'developer' || !Array.isArray(item.content)) continue
    for (const part of item.content) {
      if (typeof part?.text === 'string' && part.text.startsWith('<skills_instructions>')) return part.text
    }
  }
  return undefined
}

function skillAlias(skillsText, root) {
  const match = new RegExp(`- \\\`(r\\d+)\\\` = \\\`${root.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}\\\``).exec(String(skillsText))
  return match?.[1]
}

async function runClassicScenario() {
  const workRoot = await mkdtemp(join(tmpdir(), 'codex-mock-dsh-classic-'))
  let gateway
  let activeChild
  try {
    const profile = join(workRoot, 'home', 'profiles', 'codesdk')
    const { home, workspace } = await prepareWorkspace(workRoot, profile)
    const fixture = {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'tsc_dsh_1', type: 'tool_search_call', status: 'completed', call_id: 'call_search_dsh', execution: 'client', arguments: { query: 'echo' } }] },
        { output: [{ id: 'fc_dsh_echo', type: 'function_call', status: 'completed', call_id: 'call_mcp_echo', namespace: 'mcp__mock', name: 'echo', arguments: JSON.stringify({ text: 'MOCK-MCP-OK' }) }] },
        { output: [{ id: 'fc_dsh_skill', type: 'function_call', status: 'completed', call_id: 'call_skill_read', namespace: 'skills', name: 'read', arguments: JSON.stringify({ package: 'official-plugins' }) }] },
        { output: [{ id: 'msg_dsh_ok', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'MOCK-DSH-OK', annotations: [] }] }] },
      ],
    }
    gateway = await startMockGateway({ fixture })
    await writeFile(join(profile, 'cordis.patch.yml'), profilePatch(gateway.url, 'deepseek-v4.1-flash'))
    const env = buildChildEnvironment(workRoot, home, workspace, {
      CODEX_SDK_MODEL: 'deepseek-v4.1-flash',
    })
    const prompt = "Use tool_search to find the mock echo MCP tool, call it with MOCK-MCP-OK, then reply MOCK-DSH-OK."
    const e2eTimeoutMs = Number(process.env.CODEX_MOCK_E2E_TIMEOUT_MS || 150000)
    const { stdout } = await runSdkDrive([prompt], {
      cwd: workspace,
      env,
      timeoutMs: Number.isFinite(e2eTimeoutMs) && e2eTimeoutMs > 0 ? e2eTimeoutMs : 150000,
      onSpawn: (child) => { activeChild = child },
    })
    activeChild = undefined
    for (const expected of ['[tool_call] tool_search', '[tool_call] mcp__mock__echo', 'ECHO:MOCK-MCP-OK', '[tool_call] skills__read', '[assistant] MOCK-DSH-OK']) {
      if (!stdout.includes(expected)) fail(`classic DSH sdk-drive output missing ${expected}\n${stdout}`)
    }
    const requests = gateway.requests.map((record) => record.body)
    if (requests.length !== 4) fail(`classic DSH expected 4 model requests, got ${requests.length}`)
    const first = requests[0]
    const toolNames = first.tools.map((tool) => tool.name ?? tool.type)
    for (const expected of ['exec_command', 'tool_search']) {
      if (!toolNames.includes(expected)) fail(`classic DSH tools missing ${expected}: ${JSON.stringify(toolNames)}`)
    }
    if (toolNames.some((name) => name.startsWith('mcp__'))) fail(`classic deferred MCP tool leaked to top-level tools: ${JSON.stringify(toolNames)}`)
    if (first.tools.some((tool) => tool.type === 'namespace' && tool.name === 'mcp__mock')) fail('classic deferred MCP namespace leaked to top-level tools')
    const skillsNamespace = first.tools.find((tool) => tool.type === 'namespace' && tool.name === 'skills')
    if (!skillsNamespace || JSON.stringify(skillsNamespace.tools.map((tool) => tool.name)) !== JSON.stringify(['list', 'read'])) {
      fail(`classic top-level tools missing skills namespace: ${JSON.stringify(first.tools)}`)
    }
    const toolsText = findToolsText(first)
    if (!String(toolsText).includes('- mcp__mock: Mock MCP server for Codex Replica integration tests.')) fail(`classic deferred context missing MCP namespace: ${JSON.stringify(toolsText)}`)
    const skillsText = findSkillsText(first)
    const skillRoot = join(workspace, '.dsh', 'skills', 'mock-skill')
    const alias = skillAlias(skillsText, skillRoot)
    if (!alias) fail(`classic skills roots missing project skill root: ${JSON.stringify(skillsText)}`)
    if (!String(skillsText).includes(`- mock-skill: (file: ${alias}/SKILL.md)`)) fail(`classic skills catalog missing mock-skill: ${JSON.stringify(skillsText)}`)
    if (!String(skillsText).includes('- official-plugins: (package: official-plugins)')) fail(`classic skills catalog missing pathless host skill: ${JSON.stringify(skillsText)}`)
    if (JSON.stringify(first).includes('codex_skills_catalog')) fail('classic request leaked the internal codex-skills catalog message')
    if (first.input.some((item) => item.role === 'user' && String(item.content?.[0]?.text).includes('codex_skills_catalog'))) fail('classic request leaked codex-skills as user input')

    const second = requests[1]
    const searchOutput = second.input.find((item) => item.type === 'tool_search_output' && item.call_id === 'call_search_dsh')
    if (!searchOutput) fail('classic tool_search_output missing for MCP query')
    const mcpNamespace = searchOutput.tools.find((tool) => tool?.type === 'namespace' && tool.name === 'mcp__mock')
    if (!mcpNamespace || !mcpNamespace.tools.some((tool) => tool.name === 'echo')) fail(`classic tool_search_output missing mcp__mock.echo: ${JSON.stringify(searchOutput.tools)}`)

    const third = requests[2]
    const echoCall = third.input.find((item) => item.type === 'function_call' && item.call_id === 'call_mcp_echo')
    if (!echoCall || echoCall.namespace !== 'mcp__mock' || echoCall.name !== 'echo') fail(`classic MCP function_call history missing namespace/member: ${JSON.stringify(echoCall)}`)
    const echoOutput = third.input.find((item) => item.type === 'function_call_output' && item.call_id === 'call_mcp_echo')
    if (!echoOutput || !JSON.stringify(echoOutput.output).includes('ECHO:MOCK-MCP-OK')) fail(`classic MCP tool result missing: ${JSON.stringify(echoOutput)}`)

    const fourth = requests[3]
    const skillCall = fourth.input.find((item) => item.type === 'function_call' && item.call_id === 'call_skill_read')
    if (!skillCall || skillCall.namespace !== 'skills' || skillCall.name !== 'read') fail(`classic skills.read history missing namespace/member: ${JSON.stringify(skillCall)}`)
    const skillOutput = fourth.input.find((item) => item.type === 'function_call_output' && item.call_id === 'call_skill_read')
    if (!skillOutput || !String(skillOutput.output).includes('"resource":"SKILL.md"') || !String(skillOutput.output).includes('"contents"')) {
      fail(`classic skills.read tool result missing: ${JSON.stringify(skillOutput)}`)
    }
    process.stdout.write('codex-mock-e2e-dsh classic: PASS (MCP deferred tool_search/namespace call, skills catalog + pathless read, 4 requests)\n')
  } finally {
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

async function runRliteScenario() {
  const workRoot = await mkdtemp(join(tmpdir(), 'codex-mock-dsh-rlite-'))
  let gateway
  let activeChild
  try {
    const profile = join(workRoot, 'home', 'profiles', 'codesdk')
    const { home, workspace } = await prepareWorkspace(workRoot, profile)
    const skillRoot = join(workspace, '.dsh', 'skills', 'mock-skill')
    const execSource = `const mcp = await tools.mcp__mock__echo({ text: 'MOCK-RLITE-MCP' })\ntext('MCP_RESULT=' + JSON.stringify(mcp))\nconst skill = await tools.exec_command({ cmd: ${JSON.stringify(`cat '${join(skillRoot, 'SKILL.md')}'`)} })\ntext('SKILL_RESULT=' + skill.output)\nconst listed = await tools.skills__list({})\ntext('SKILLS_RESULT=' + JSON.stringify(listed))\n`
    const fixture = {
      maxRequests: 8,
      responses: [
        { output: [{ id: 'ctc_dsh_rlite', type: 'custom_tool_call', status: 'completed', call_id: 'call_dsh_rlite', name: 'exec', input: execSource }] },
        { output: [{ id: 'msg_dsh_rlite', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'MOCK-RLITE-DSH-OK', annotations: [] }] }] },
      ],
    }
    gateway = await startMockGateway({ fixture })
    await writeFile(join(profile, 'cordis.patch.yml'), profilePatch(gateway.url, 'gpt-6.3-astra'))
    const env = buildChildEnvironment(workRoot, home, workspace, {
      CODEX_SDK_MODEL: 'gpt-6.3-astra',
    })
    const prompt = "Use code mode to call the mock MCP echo tool and read mock-skill, then reply MOCK-RLITE-DSH-OK."
    const e2eTimeoutMs = Number(process.env.CODEX_MOCK_E2E_TIMEOUT_MS || 150000)
    const { stdout } = await runSdkDrive([prompt], {
      cwd: workspace,
      env,
      timeoutMs: Number.isFinite(e2eTimeoutMs) && e2eTimeoutMs > 0 ? e2eTimeoutMs : 150000,
      onSpawn: (child) => { activeChild = child },
    })
    activeChild = undefined
    for (const expected of ['[tool_call] exec', 'ECHO:MOCK-RLITE-MCP', 'MOCK-SKILL-BODY', 'SKILLS_RESULT=', '[assistant] MOCK-RLITE-DSH-OK']) {
      if (!stdout.includes(expected)) fail(`RLite DSH sdk-drive output missing ${expected}\n${stdout}`)
    }
    const requests = gateway.requests.map((record) => record.body)
    if (requests.length !== 2) fail(`RLite DSH expected 2 model requests, got ${requests.length}`)
    const first = requests[0]
    if (first.tools !== undefined) fail('RLite DSH request must not carry top-level tools')
    const additional = first.input.find((item) => item.type === 'additional_tools')
    if (!additional) fail('RLite DSH additional_tools missing')
    const functionNames = additional.tools.find((namespace) => namespace.name === 'functions')?.tools.map((tool) => tool.name) ?? []
    if (functionNames.some((name) => name.startsWith('mcp__'))) fail(`RLite MCP tool leaked into additional_tools: ${JSON.stringify(functionNames)}`)
    const rliteSkills = additional.tools.find((namespace) => namespace.name === 'skills')
    if (!rliteSkills || JSON.stringify(rliteSkills.tools.map((tool) => tool.name)) !== JSON.stringify(['list', 'read'])) {
      fail(`RLite additional_tools missing skills namespace: ${JSON.stringify(additional.tools.map((namespace) => namespace.name))}`)
    }
    const toolsText = findToolsText(first)
    if (!String(toolsText).includes('- mcp__mock: Mock MCP server for Codex Replica integration tests.')) fail(`RLite deferred context missing MCP namespace: ${JSON.stringify(toolsText)}`)
    const skillsText = findSkillsText(first)
    const alias = skillAlias(skillsText, skillRoot)
    if (!alias) fail(`RLite skills roots missing project skill root: ${JSON.stringify(skillsText)}`)
    if (!String(skillsText).includes(`- mock-skill: (file: ${alias}/SKILL.md)`)) fail(`RLite skills catalog missing mock-skill: ${JSON.stringify(skillsText)}`)
    if (!String(skillsText).includes('- official-plugins: (package: official-plugins)')) fail(`RLite skills catalog missing pathless host skill: ${JSON.stringify(skillsText)}`)
    if (first.input.length !== 7) fail(`RLite DSH expected 7 first input items, got ${first.input.length}: ${JSON.stringify(first.input.map((item) => item.role ?? item.type))}`)

    const second = requests[1]
    const execCall = second.input.find((item) => item.type === 'custom_tool_call' && item.call_id === 'call_dsh_rlite')
    const execOutput = second.input.find((item) => item.type === 'custom_tool_call_output' && item.call_id === 'call_dsh_rlite')
    if (!execCall || !execOutput) fail('RLite exec custom call/output history missing')
    const execOutputText = outputText(execOutput.output)
    if (!execOutputText.includes('MCP_RESULT=') || !execOutputText.includes('ECHO:MOCK-RLITE-MCP')) fail(`RLite nested MCP tool result missing: ${JSON.stringify(execOutput)}`)
    if (!execOutputText.includes('MOCK-SKILL-BODY')) fail(`RLite nested skill read missing: ${JSON.stringify(execOutput)}`)
    if (!execOutputText.includes('official-plugins')) fail(`RLite skills.list output missing host skill: ${JSON.stringify(execOutput)}`)
    process.stdout.write('codex-mock-e2e-dsh rlite: PASS (nested MCP tool, skills catalog/file read, 2 requests)\n')
  } finally {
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

async function run() {
  await runClassicScenario()
  await runRliteScenario()
}

run().catch((error) => {
  process.stderr.write(`codex-mock-e2e-dsh: FAIL: ${error?.message ?? error}\n`)
  process.exit(1)
})
