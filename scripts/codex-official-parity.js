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
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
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
    else if (arg === '--raw-dump') out.rawDump = argv[++i]
    else if (arg === '--strict-key-order') out.strictKeyOrder = true
    else if (arg === '--no-strict-key-order') out.strictKeyOrder = false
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

function presetOverrideYaml(compactionConfig) {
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
  block = block.replace('includeDshSkills: true', 'includeDshSkills: false')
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
  return block
}


function dshPatch({ gatewayUrl, model, effort, compactionConfig, modelConfig }) {
  const contextWindow = modelConfig?.contextWindow ?? 1000000
  const maxTokens = modelConfig?.maxTokens ?? 128000
  return `${presetOverrideYaml(compactionConfig)}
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
            contextWindow: ${contextWindow}
            maxTokens: ${maxTokens}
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
  execFileSync('git', args, {
    cwd,
    stdio: 'ignore',
    env: {
      ...process.env,
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    },
  })
}

async function prepareGitWorkspace(workspace, spec, home) {
  if (spec === undefined) return
  await prepareTextFiles(workspace, spec.initial)
  runGit(['init', '-q'], workspace, home)
  runGit(['config', 'user.email', 'parity@example.invalid'], workspace, home)
  runGit(['config', 'user.name', 'Codex Parity'], workspace, home)
  runGit(['add', '-A'], workspace, home)
  runGit(['commit', '-qm', spec.commitMessage ?? 'initial commit', '--no-gpg-sign'], workspace, home)
  await prepareTextFiles(workspace, spec.dirty)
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

function baselineScenario(model) {
  return {
    model,
    effort: model.startsWith('gpt-6') ? 'low' : 'medium',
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
    effort: 'medium',
    sandbox: 'read-only',
    prompt: 'Reply with a long sentence.',
    followup: 'Now reply DONE.',
    normalizeColdResume: true,
    officialConfigArgs: ['-c', 'model_auto_compact_token_limit=10000'],
    compactionConfig: { thresholdRatio: 0.25, headroomTokens: 1000, retainRatio: 0.1 },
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

function compactionManualScenario() {
  return {
    name: 'compaction-manual',
    model: 'gpt-5.5',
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

function placeholderFor(value, placeholders) {
  if (!placeholders.has(value)) placeholders.set(value, `<id:${placeholders.size + 1}>`)
  return placeholders.get(value)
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

function canonicalizeTurnMetadata(meta, placeholders, options = {}) {
  for (const key of ['session_id', 'thread_id', 'turn_id', 'window_id', 'context_window_id', 'root_turn_id', 'parent_thread_id', 'parent_turn_id']) {
    if (typeof meta[key] === 'string') meta[key] = placeholderFor(meta[key], placeholders)
  }
  if (meta.turn_started_at_unix_ms !== undefined) meta.turn_started_at_unix_ms = '<ms>'
  if (options.normalizeColdResume === true && meta.history_initialization === 'cold_resume') {
    meta.history_initialization = 'new'
  }
  return meta
}

const MULTI_AGENT_TOOL_NAMES = new Set([
  'spawn_agent', 'send_input', 'wait_agent', 'close_agent', 'resume_agent',
  'send_message', 'followup_task', 'interrupt_agent', 'list_agents',
])

function normalizeMultiAgentJson(value, state, options = {}) {
  const placeholders = state.placeholders
  if (Array.isArray(value)) return value.map((entry) => normalizeMultiAgentJson(entry, state, options))
  if (value === null || typeof value !== 'object') return value
  const out = {}
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'agent_id' && typeof entry === 'string') {
      out[key] = placeholderFor(entry, placeholders)
      continue
    }
    if (key === 'agent_path' && typeof entry === 'string') {
      out[key] = placeholderFor(entry, placeholders)
      continue
    }
    if (key === 'nickname' && typeof entry === 'string') {
      out[key] = '<nickname>'
      continue
    }
    if (key === 'submission_id' && typeof entry === 'string') {
      out[key] = '<submission_id>'
      continue
    }
    if (key === 'targets' && Array.isArray(entry)) {
      out[key] = entry.map((target) => typeof target === 'string' ? placeholderFor(target, placeholders) : target)
      continue
    }
    if (options.agentTargets === true && (key === 'target' || key === 'id') && typeof entry === 'string') {
      out[key] = placeholderFor(entry, placeholders)
      continue
    }
    if (key === 'status' && entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
      const status = {}
      for (const [id, statusValue] of Object.entries(entry)) {
        status[placeholderFor(id, placeholders)] = normalizeMultiAgentJson(statusValue, state, options)
      }
      out[key] = status
      continue
    }
    out[key] = normalizeMultiAgentJson(entry, state, options)
  }
  return out
}

function normalizeMultiAgentOutput(output, state) {
  if (typeof output !== 'string') return output
  const notification = /^<subagent_notification>\n([\s\S]*)\n<\/subagent_notification>$/.exec(output)
  if (notification !== null) {
    try {
      const parsed = JSON.parse(notification[1])
      return `<subagent_notification>\n${JSON.stringify(normalizeMultiAgentJson(parsed, state))}\n</subagent_notification>`
    } catch { /* leave malformed */ }
  }
  const trimmed = output.trimStart()
  if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && output.length < 200000) {
    try {
      const parsed = JSON.parse(output)
      return JSON.stringify(normalizeMultiAgentJson(parsed, state))
    } catch { /* plain text output */ }
  }
  return output
}

function canonicalize(body, options = {}, state = undefined) {
  if (state === undefined || !(state.placeholders instanceof Map)) state = { placeholders: new Map() }
  const placeholders = state.placeholders
  if (!(state.sessions instanceof Map)) state.sessions = new Map()
  const sessionMap = state.sessions
  const clone = JSON.parse(JSON.stringify(body))
  // IDs are opaque, but their references must correlate across requests in a
  // run (multi-agent parent/child/tool-result traffic shares thread ids).
  // installation_id is shared through the same CODEX_HOME and compared verbatim.
  if (typeof clone.prompt_cache_key === 'string') clone.prompt_cache_key = placeholderFor(clone.prompt_cache_key, placeholders)
  const cm = clone.client_metadata
  if (cm && typeof cm === 'object') {
    for (const key of ['session_id', 'thread_id', 'x-codex-window-id', 'root_turn_id', 'turn_id', 'x-codex-parent-thread-id', 'parent_turn_id']) {
      if (typeof cm[key] === 'string') cm[key] = placeholderFor(cm[key], placeholders)
    }
    const metaText = cm['x-codex-turn-metadata']
    if (typeof metaText === 'string') {
      try {
        const meta = JSON.parse(metaText)
        cm['x-codex-turn-metadata'] = canonicalizeTurnMetadata(meta, placeholders, options)
      } catch { /* leave malformed for diff */ }
    }
  }
  const normalizeGeneratedId = (value) => value.replace(
    /^(msg|at|fc|fco|ctc|ctco|tsc|tso|amsg)_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    (match, prefix) => `${prefix}_<id>`,
  )
  const registerSessions = (texts) => {
    for (const text of texts) {
      if (typeof text !== 'string') continue
      for (const match of text.matchAll(/Process running with session ID (\d+)/g)) {
        const id = Number(match[1])
        if (!sessionMap.has(id)) sessionMap.set(id, `<session:${sessionMap.size + 1}>`)
      }
    }
  }
  const sessionToken = (digits) => {
    const id = Number(digits)
    return sessionMap.has(id) ? sessionMap.get(id) : digits
  }
  const normalizeRuntimeText = (value) => {
    const normalized = value
      .replace(/Chunk ID: [0-9a-f]+/g, 'Chunk ID: <chunk>')
      .replace(/Wall time: [0-9.]+ seconds/g, 'Wall time: <seconds> seconds')
      .replace(/Wall time [0-9.]+ seconds/g, 'Wall time <seconds> seconds')
      .replace(/CODEX_THREAD_ID=([^\s|"\\]+)/g, (_match, id) => `CODEX_THREAD_ID=${placeholders.get(id) ?? id}`)
      .replace(/CODEX_SESSION_ID=([^\s|"\\]+)/g, (_match, id) => `CODEX_SESSION_ID=${placeholders.get(id) ?? id}`)
      .replace(/Process running with session ID (\d+)/g, (_match, id) => `Process running with session ID ${sessionToken(id)}`)
      .replace(/<command_sessions>([\s\S]*?)<\/command_sessions>/g, (_match, body) => {
        const normalized = body.replace(/\b\d+\b/g, (digits) => sessionToken(digits))
        // Numeric session ordering is nondeterministic across runs because the
        // official IDs are random. Verify numeric ascending order in
        // assertRuntimeFormats and compare the sets in canonical creation order.
        const sortedSegments = normalized.split(' | ').map((segment) => {
          for (const prefix of ['running ', 'exited; poll to collect ']) {
            if (!segment.startsWith(prefix)) continue
            const tokens = segment.slice(prefix.length).split(' ').filter(Boolean)
            tokens.sort()
            return `${prefix}${tokens.join(' ')}`
          }
          return segment
        })
        return `<command_sessions>${sortedSegments.join(' | ')}</command_sessions>`
      })
      .replace(/write_stdin failed: Unknown process id (\d+)/g, (match, id) => (
        sessionMap.has(Number(id)) ? `write_stdin failed: Unknown process id ${sessionToken(id)}` : match
      ))
    // Official session/thread ids are 36-char UUIDs while DSH uses its own
    // session-id shape, so a probe that prints them can legitimately report a
    // different raw token count. Only relax the count when those ids appear.
    if (/CODEX_(?:THREAD|SESSION)_ID=/.test(value)) {
      return normalized.replace(/Original token count: \d+/g, 'Original token count: <tokens>')
    }
    return normalized
  }
  const normalizeContent = (content) => {
    if (!Array.isArray(content)) return
    for (const part of content) {
      if (part && typeof part.text === 'string') part.text = normalizeRuntimeText(part.text)
    }
  }
  if (Array.isArray(clone.input)) {
    registerSessions(clone.input.flatMap((item) => {
      if (item && typeof item.output === 'string') return [item.output]
      if (item && Array.isArray(item.output)) {
        return item.output
          .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
          .filter((text) => text.length > 0)
      }
      if (item && Array.isArray(item.content)) {
        return item.content
          .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
          .filter((text) => text.length > 0)
      }
      return []
    }))
    const callNames = new Map()
    for (const item of clone.input) {
      if (item && typeof item.id === 'string') item.id = normalizeGeneratedId(item.id)
      if (item && (item.type === 'function_call' || item.type === 'custom_tool_call' || item.type === 'tool_search_call')) {
        const callName = typeof item.name === 'string' ? item.name : undefined
        if (typeof item.call_id === 'string' && callName !== undefined) callNames.set(item.call_id, callName)
        if (item.type === 'function_call' && typeof item.arguments === 'string' && callName !== undefined && MULTI_AGENT_TOOL_NAMES.has(callName)) {
          try {
            item.arguments = JSON.stringify(normalizeMultiAgentJson(JSON.parse(item.arguments), state, { agentTargets: true }))
          } catch { /* leave malformed arguments */ }
        }
      }
      if (item && typeof item.output === 'string') {
        const callName = typeof item.call_id === 'string' ? callNames.get(item.call_id) : undefined
        if (callName !== undefined && MULTI_AGENT_TOOL_NAMES.has(callName)) {
          item.output = normalizeMultiAgentOutput(item.output, state)
        } else {
          item.output = normalizeRuntimeText(item.output)
          if (item.output.includes('<subagent_notification>')) item.output = normalizeMultiAgentOutput(item.output, state)
        }
      }
      if (item && Array.isArray(item.output)) {
        for (const part of item.output) {
          if (part && typeof part.text === 'string') part.text = normalizeRuntimeText(part.text)
        }
      }
      if (item && item.content !== undefined) normalizeContent(item.content)
      if (item && typeof item.arguments === 'string') {
        try {
          const parsed = JSON.parse(item.arguments)
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            && typeof parsed.session_id === 'number' && sessionMap.has(parsed.session_id)) {
            parsed.session_id = sessionMap.get(parsed.session_id)
            item.arguments = JSON.stringify(parsed)
          }
        } catch {
          // Leave malformed or non-JSON arguments for the diff.
        }
      }
      if (item && item.role === 'user' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part && typeof part.text === 'string' && part.text.includes('<subagent_notification>')) {
            part.text = normalizeMultiAgentOutput(part.text, state)
          }
        }
      }
    }
  }
  return clone
}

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
      try {
        const meta = JSON.parse(value)
        if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
          value = canonicalizeTurnMetadata(meta, placeholders, options)
        }
      } catch { /* leave malformed for diff */ }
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

function normalizeMetadataRawToken(token, normalizeColdResume) {
  if (typeof token !== 'string') return token
  let normalized = token
    .replace(/codex-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/turn_started_at_unix_ms\\":\d+/g, 'turn_started_at_unix_ms\\":<ms>')
  if (normalizeColdResume) {
    normalized = normalized.replace(
      /history_initialization\\":\\"(?:cold_resume|new)\\"/g,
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
        if (parsed.session_id !== 0 && !runningIds.includes(parsed.session_id)) {
          fail(`${label} request ${requestIndex + 1}: write_stdin targets ${parsed.session_id} without a prior running output (${runningIds.join(',')})`)
        }
      }
    }
  }
}

async function runOfficialManualCompaction({ officialBin, workspace, env, providerConfig, model, prompt, followup, timeoutMs, onSpawn }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(officialBin, ['app-server', '--stdio', ...providerConfig], {
      cwd: workspace,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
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
      try { child.kill('SIGKILL') } catch { /* ignore */ }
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

async function runScenario(scenario, { keep, dump, rawDump, strictKeyOrder } = {}) {
  const {
    name: scenarioName,
    model,
    effort,
    prompt,
    followup,
    fixture,
    files,
    images,
    workspaceTextFiles,
    codexHomeFiles,
    directories,
    modes,
    symlinks,
    gitInit,
    sandbox = 'read-only',
    gitWorkspace,
    compactionConfig,
    modelConfig,
    officialConfigArgs,
    review,
    manualCompaction,
    dshPrompt,
    dshFollowups,
    normalizeColdResume,
  } = scenario
  const scenarioCwd = scenario.cwd
  const workRoot = await mkdtemp(join(tmpdir(), 'codex-official-parity-'))
  let activeChild
  let gateway
  try {
    const officialBin = resolveOfficialBinary(workRoot)
    const home = join(workRoot, 'home')
    const codexHome = join(workRoot, 'codex-home')
    const dshHome = join(workRoot, 'dsh-home')
    const workspace = join(workRoot, 'workspace')
    const runCwd = scenarioCwd === undefined ? workspace : join(workspace, scenarioCwd)
    await Promise.all([mkdir(home, { recursive: true }), mkdir(codexHome, { recursive: true }), mkdir(dshHome, { recursive: true }), mkdir(workspace, { recursive: true }), mkdir(runCwd, { recursive: true })])
    await prepareWorkspace(workspace, { files, workspaceTextFiles, directories, modes, symlinks, gitInit, home })
    await prepareTextFiles(codexHome, codexHomeFiles)
    await prepareGitWorkspace(workspace, gitWorkspace, home)

    // 1. Official Codex CLI against the mock gateway. This also installs the
    // official system skills and installation_id into the shared CODEX_HOME.
    gateway = await startMockGateway({ fixture, includeRaw: rawDump !== undefined || strictKeyOrder === true })
    const officialEnv = buildBaseEnv({ home, codexHome, dshHome: join(workRoot, 'official-dsh-home'), modal: undefined })
    const providerConfig = [
      '-c', 'features.plugins=false',
      '-c', 'model_provider="mock"',
      '-c', 'model_providers.mock.name="Mock"',
      '-c', `model_providers.mock.base_url="${gateway.url}/v1"`,
      '-c', 'model_providers.mock.env_key="MOCK_API_KEY"',
      '-c', 'model_providers.mock.wire_api="responses"',
      ...(effort !== undefined ? ['-c', `model_reasoning_effort="${effort}"`] : []),
      ...(Array.isArray(officialConfigArgs) ? officialConfigArgs : []),
    ]
    if (manualCompaction) {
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
      const officialArgs = [
        'exec', 'review', '--uncommitted', '--skip-git-repo-check', '-m', model,
        ...providerConfig,
      ]
      await runCommand(officialBin, officialArgs, {
        cwd: runCwd,
        env: officialEnv,
        timeoutMs: 120000,
        onSpawn: (child) => { activeChild = child },
      })
      activeChild = undefined
    } else {
      const officialImageArgs = (images ?? []).flatMap((image) => ['-i', image])
      const officialArgs = [
        'exec', '--skip-git-repo-check', '-C', runCwd, '-m', model, '-s', sandbox,
        ...providerConfig,
        ...officialImageArgs,
        ...(officialImageArgs.length > 0 ? ['--'] : []),
        prompt,
      ]
      await runCommand(officialBin, officialArgs, {
        cwd: runCwd,
        env: officialEnv,
        timeoutMs: 120000,
        onSpawn: (child) => { activeChild = child },
      })
      activeChild = undefined
      if (followup !== undefined) {
        await runCommand(officialBin, [
          'exec', 'resume', '--last', '--skip-git-repo-check', '-m', model,
          ...providerConfig,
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
    await gateway.close()
    gateway = undefined
    if (gitWorkspace !== undefined) {
      await resetGitWorkspace(workspace, gitWorkspace, home, { files, workspaceTextFiles, directories, modes, symlinks, gitInit })
      await mkdir(runCwd, { recursive: true })
    } else {
      await rm(workspace, { recursive: true, force: true })
      await mkdir(workspace, { recursive: true })
      await mkdir(runCwd, { recursive: true })
      await prepareWorkspace(workspace, { files, workspaceTextFiles, directories, modes, symlinks, gitInit, home })
    }

    // 2. DSH Codex Replica against an identical gateway/fixture/environment.
    const profile = join(dshHome, 'profiles', 'codesdk')
    await prepareProfile(profile)
    gateway = await startMockGateway({ fixture, includeRaw: rawDump !== undefined || strictKeyOrder === true })
    await writeFile(join(profile, 'cordis.patch.yml'), dshPatch({
      gatewayUrl: gateway.url,
      model,
      effort: effort ?? (model.startsWith('gpt-6') ? 'low' : 'medium'),
      compactionConfig,
      modelConfig,
    }))
    const dshEnv = buildBaseEnv({ home, codexHome, dshHome, modal: sandbox })
    dshEnv.CODEX_SDK_PROFILE = 'codesdk'
    dshEnv.CODEX_SDK_CWD = runCwd
    dshEnv.CODEX_SDK_PROVIDER = 'codex-replica'
    dshEnv.CODEX_SDK_MODEL = model
    dshEnv.CODEX_SDK_EFFORT = effort ?? (model.startsWith('gpt-6') ? 'low' : 'medium')
    dshEnv.CODEX_SDK_TIMEOUT_MS = '120000'
    dshEnv.CODEX_SDK_SETTLE_MS = '0'
    const resolvedDshFollowups = dshFollowups ?? (followup !== undefined ? [followup] : [])
    if (resolvedDshFollowups[0] !== undefined) dshEnv.CODEX_SDK_FOLLOWUP = resolvedDshFollowups[0]
    if (resolvedDshFollowups[1] !== undefined) dshEnv.CODEX_SDK_FOLLOWUP2 = resolvedDshFollowups[1]
    if (Array.isArray(images) && images.length > 0) {
      const contentBlocks = []
      for (const image of images) {
        const bytes = await readFile(join(workspace, image))
        contentBlocks.push({
          type: 'image',
          data: bytes.toString('base64'),
          mimeType: imageMimeType(bytes),
          name: basename(image),
        })
      }
      contentBlocks.push({ type: 'text', text: prompt })
      const blocksFile = join(workRoot, 'sdk-content-blocks.json')
      await writeFile(blocksFile, JSON.stringify(contentBlocks))
      dshEnv.CODEX_SDK_CONTENT_BLOCKS_FILE = blocksFile
    }
    const dshInput = dshPrompt ?? prompt
    await runCommand(process.execPath, [sdkDrive, dshInput], {
      cwd: runCwd,
      env: dshEnv,
      timeoutMs: 150000,
      onSpawn: (child) => { activeChild = child },
    })
    activeChild = undefined
    const dshRequests = gateway.requests.map((record) => ({ headers: record.headers, body: record.body, rawBody: record.rawBody }))
    const dshBodies = dshRequests.map((record) => record.body)
    const dshHeaders = dshRequests.map((record) => record.headers)
    const dshRawBodies = dshRequests.map((record) => record.rawBody)
    if (dshBodies.length === 0) fail('DSH replica produced no captured request')
    await gateway.close()
    gateway = undefined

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
      for (const [name, requests] of [['official', officialRequests], ['dsh', dshRequests]]) {
        for (let i = 0; i < requests.length; i += 1) {
          await writeFile(`${dump}.${name}.${i + 1}.json`, `${JSON.stringify(requests[i].body, null, 2)}\n`)
          await writeFile(`${dump}.${name}.${i + 1}.headers.json`, `${JSON.stringify(redactHeadersForDump(requests[i].headers), null, 2)}\n`)
        }
      }
    }

    const displayName = scenarioName ? `${model} (${scenarioName})` : model
    if (officialBodies.length !== dshBodies.length) {
      fail(`parity request count mismatch for ${displayName}: official=${officialBodies.length}, dsh=${dshBodies.length}`)
    }
    assertRuntimeFormats(officialBodies, 'official')
    assertRuntimeFormats(dshBodies, 'dsh')
    let totalDiffs = 0
    const officialState = { placeholders: new Map() }
    const dshState = { placeholders: new Map() }
    const canonicalOptions = {
      normalizeColdResume: normalizeColdResume === true || (followup !== undefined && manualCompaction !== true),
    }
    const canonicalOfficialBodies = officialBodies.map((body) => canonicalize(body, canonicalOptions, officialState))
    const canonicalDshBodies = dshBodies.map((body) => canonicalize(body, canonicalOptions, dshState))
    const canonicalOfficialHeaders = officialHeaders.map((headers) => canonicalizeHeaderValues(headers, officialState.placeholders, canonicalOptions))
    const canonicalDshHeaders = dshHeaders.map((headers) => canonicalizeHeaderValues(headers, dshState.placeholders, canonicalOptions))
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
        const expectedToken = normalizeMetadataRawToken(officialToken, canonicalOptions.normalizeColdResume)
        const actualToken = normalizeMetadataRawToken(dshToken, canonicalOptions.normalizeColdResume)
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
      // at the gateway is scheduler-dependent on both CLIs. Match every
      // official request to an unused DSH request verbatim instead of assuming
      // identical arrival order, while still failing on any body/header difference.
      const used = new Set()
      for (let index = 0; index < canonicalOfficialBodies.length; index += 1) {
        let matched = -1
        for (let candidate = 0; candidate < canonicalDshBodies.length; candidate += 1) {
          if (used.has(candidate)) continue
          const probe = []
          diffValues(canonicalOfficialBodies[index], canonicalDshBodies[candidate], '', probe)
          if (probe.length === 0) { matched = candidate; break }
        }
        if (matched !== -1) {
          used.add(matched)
          const { contractErrors, orderDiffs } = comparePair(index, matched)
          if (contractErrors.length > 0 || orderDiffs.length > 0) {
            const lines = []
            if (contractErrors.length > 0) lines.push(...contractErrors.map((error) => `- ${error}`))
            if (orderDiffs.length > 0) lines.push(...orderDiffs.slice(0, 40).map((d) => `- ${d.path}: ${JSON.stringify(d.golden)} != ${JSON.stringify(d.actual)}`))
            fail(`parity header/order contract errors for ${model}\n${lines.join('\n')}`)
          }
          continue
        }
        let best = { candidate: -1, diffs: undefined }
        for (let candidate = 0; candidate < canonicalDshBodies.length; candidate += 1) {
          if (used.has(candidate)) continue
          const probe = []
          diffValues(canonicalOfficialBodies[index], canonicalDshBodies[candidate], '', probe)
          if (best.diffs === undefined || probe.length < best.diffs.length) best = { candidate, diffs: probe }
        }
        if (best.candidate === -1) {
          best = { candidate: index, diffs: [] }
          diffValues(canonicalOfficialBodies[index], canonicalDshBodies[index], '', best.diffs)
        }
        totalDiffs += best.diffs.length
        const lines = [`request ${index + 1}/${officialBodies.length} unmatched (${best.diffs.length} differences against DSH request ${best.candidate + 1}):`, ...best.diffs.slice(0, 40).map((d) => `- ${d.path}: ${JSON.stringify(d.golden)} != ${JSON.stringify(d.actual)}`)]
        if (best.diffs.length > 40) lines.push(`... ${best.diffs.length - 40} more`)
        fail(`parity mismatch for ${model}\n${lines.join('\n')}`)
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
    process.stdout.write(`codex-official-parity ${displayName}: PASS (${officialBodies.length} request(s), body and functional headers exact after ID/time canonicalization${scenario.unorderedRequests === true ? '; concurrent request arrival order aligned by body' : ''}${canonicalOptions.normalizeColdResume ? '; resumed-process history_initialization normalized against warm DSH follow-up/compaction' : ''}${strictKeyOrder ? '; key order and turn-metadata serialization exact (client_metadata map order excepted)' : ''}; transport-exempt: ${[...HEADER_TRANSPORT_EXEMPT].join(', ')}; host/content-length framing verified)\n`)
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
  : args.scenario === 'review'
    ? (args.model ? [reviewScenario(args.model)] : [reviewScenario('gpt-5.5'), reviewScenario('gpt-6.3-astra')])
  : args.scenario === 'compaction-auto'
    ? [compactionAutoScenario()]
  : args.scenario === 'compaction-manual'
    ? [compactionManualScenario()]
  : args.scenario === 'followup'
    ? [followupScenario()]
  : args.scenario === 'edge'
    ? [edgeCaseScenario()]
  : args.scenario === 'image'
    ? [viewImageScenario()]
  : args.scenario === 'userimage'
    ? [userImageScenario()]
  : args.scenario === 'skills'
    ? [skillsScenario()]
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
  : args.scenario === 'classic-multiagent'
    ? [classicMultiAgentScenario()]
  : args.scenario === 'classic-multiagent-lifecycle'
    ? [classicMultiAgentLifecycleScenario()]
  : args.scenario === 'rlite-multiagent'
    ? [rliteMultiAgentScenario()]
  : args.scenario === 'multiagent'
    ? [classicMultiAgentScenario(), classicMultiAgentLifecycleScenario(), rliteMultiAgentScenario()]
  : args.scenario === 'tty'
    ? [ttyScenario()]
  : args.scenario === 'tty-env'
    ? [ttyEnvScenario()]
  : args.scenario === 'tty-parallel'
    ? [ttyParallelScenario()]
  : args.scenario === 'classic-tools'
    ? [classicToolScenario()]
    : args.scenario === 'rlite-tools'
      ? [rliteToolScenario()]
      : args.model
        ? [{ ...baselineScenario(args.model), effort: args.effort, prompt: args.prompt ?? 'Reply with exactly OK.' }]
        : [baselineScenario('gpt-5.5'), baselineScenario('gpt-6.3-astra')]
for (const scenario of scenarios) await runScenario(withOverrides(scenario), { keep: args.keep, dump: args.dump, rawDump: args.rawDump, strictKeyOrder: args.strictKeyOrder !== false })
