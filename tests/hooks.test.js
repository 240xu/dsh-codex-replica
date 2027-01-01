import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { waitForCondition } from './helpers/async.js'
import {
  discoverHookFiles,
  discoverHooks,
  hookInputForTool,
  hookMatcherMatches,
  hookToolName,
  loadHooksConfig,
  markCompactionHooksHandled,
  consumeHookInputRewrite,
  parseHooksConfig,
  registerHooks,
  runHookEvent,
  runModelRequestHook,
  modelRequestHookCharge,
  parseOfficialHookStatesToml,
} from '../src/hooks.js'
import {
  clearCompactionResponseIds,
  compactionResponseIdFor,
  ensureShadowTranscript,
  hookTurnUuid,
  rememberCompactionResponseId,
} from '../src/hook-rollout.js'
import {
  legacyPluginTrustPath,
  parseHooksTomlDocument,
  pluginContentHash,
} from '../src/hook-config.js'
import {
  buildInitialShadowContext,
  shadowAgentsMd,
  shadowBaseInstructions,
  shadowCompHash,
  shadowFragmentHash,
  shadowModelCatalogHashes,
  shadowSummaryMessage,
} from '../src/shadow-context.js'
import { topLevelToolsHashes } from '../src/rlite-tools.js'
import { resetCustomModelCatalogCache } from '../src/model-catalog.js'
import { deferredToolNamesFromSearchOutput, toolSearchOutputPayload } from '../src/tool-search-output.js'
import { hookChildEnv } from '../src/env.js'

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

test('Codex hook matcher supports exact alternation and regex', () => {
  assert.equal(hookMatcherMatches(undefined, 'Bash'), true)
  assert.equal(hookMatcherMatches('Bash|apply_patch', 'Bash'), true)
  assert.equal(hookMatcherMatches('Bash|apply_patch', 'view_image'), false)
  assert.equal(hookMatcherMatches('^exec_.*', 'exec_command'), true)
  assert.equal(hookMatcherMatches('[', 'Bash'), false)
})

test('hook tool names map exec_command/write_stdin to Bash and apply_patch stays apply_patch', () => {
  assert.equal(hookToolName('exec_command'), 'Bash')
  assert.equal(hookToolName('write_stdin'), 'Bash')
  assert.equal(hookToolName('apply_patch'), 'apply_patch')
  assert.equal(hookToolName('spawn_agent'), 'spawn_agent')
  assert.deepEqual(hookInputForTool('exec_command', { cmd: 'ls' }), { command: 'ls' })
  assert.deepEqual(hookInputForTool('apply_patch', { input: '*** Begin Patch' }), { command: '*** Begin Patch' })
})

test('hooks.json parser supports Codex events and records async/onFailure fields', () => {
  const parsed = parseHooksConfig({
    hooks: {
      PreToolUse: [
        { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo deny', timeout: 5 }] },
        { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo async', async: true, onFailure: 'block' }] },
        { matcher: 'Bash', hooks: [{ type: 'prompt' }] },
      ],
      SessionStart: [{ hooks: [{ type: 'command', command: 'echo context' }] }],
      Stop: [{ matcher: 'ignored', hooks: [{ type: 'command', command: 'echo stop' }] }],
      PreCompact: [{ hooks: [{ type: 'command', command: 'echo compact' }] }],
      PostToolUse: [{ matcher: 'apply_patch', hooks: [{ type: 'command', command: 'echo post', onFailure: 'block', includeWorkspaceRoots: true }] }],
    },
  })
  assert.deepEqual(Object.keys(parsed).sort(), ['PostToolUse', 'PreCompact', 'PreToolUse', 'SessionStart', 'Stop'])
  assert.equal(parsed.PreToolUse.length, 2)
  assert.equal(parsed.PreToolUse[0].hooks[0].command, 'echo deny')
  assert.equal(parsed.PreToolUse[0].hooks[0].timeoutSec, 5)
  assert.equal(parsed.PreToolUse[1].hooks[0].async, true)
  assert.equal(parsed.PreToolUse[1].hooks[0].onFailure, 'block')
  assert.equal(parsed.PostToolUse[0].hooks[0].includeWorkspaceRoots, true)
  assert.equal(parsed.Stop[0].matcher, undefined)
})

test('discoverHookFiles finds CODEX_HOME and requires project trust opt-in', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-'))
  const previous = process.env.CODEX_HOME
  const previousTrust = process.env.CODEX_REPLICA_TRUST_PROJECT_HOOKS
  try {
    await mkdir(join(dir, '.git'))
    await mkdir(join(dir, '.codex'))
    await writeFile(join(dir, '.codex', 'hooks.json'), JSON.stringify({ hooks: {} }), 'utf8')
    const home = join(dir, 'home')
    await mkdir(home)
    await writeFile(join(home, 'hooks.json'), JSON.stringify({ hooks: {} }), 'utf8')
    process.env.CODEX_HOME = home
    delete process.env.CODEX_REPLICA_TRUST_PROJECT_HOOKS
    assert.deepEqual(discoverHookFiles(join(dir, 'sub')), [join(home, 'hooks.json')])
    assert.deepEqual(discoverHookFiles(join(dir, 'sub'), { trustProject: true }), [
      join(home, 'hooks.json'),
      join(dir, '.codex', 'hooks.json'),
    ])
    process.env.CODEX_REPLICA_TRUST_PROJECT_HOOKS = '1'
    assert.deepEqual(discoverHookFiles(join(dir, 'sub')), [
      join(home, 'hooks.json'),
      join(dir, '.codex', 'hooks.json'),
    ])
    assert.deepEqual(loadHooksConfig(join(dir, 'sub')), {})
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    if (previousTrust === undefined) delete process.env.CODEX_REPLICA_TRUST_PROJECT_HOOKS
    else process.env.CODEX_REPLICA_TRUST_PROJECT_HOOKS = previousTrust
    await rm(dir, { recursive: true, force: true })
  }
})

test('hook child processes receive scrubbed environment', async () => {
  const { runHookEvent } = await import('../src/hooks.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-'))
  const previousKey = process.env.WBCN_API_KEY
  process.env.WBCN_API_KEY = 'secret-key'
  try {
    const config = parseHooksConfig({
      hooks: {
        SessionStart: [{
          hooks: [{
            type: 'command',
            command: 'node -e "if (process.env.WBCN_API_KEY) process.exit(3); console.log(process.env.CODEX_HOOK_KEEP || \'clean\')"',
          }],
        }],
      },
    })
    const outcome = await runHookEvent(config, 'SessionStart', { hook_event_name: 'SessionStart' }, { cwd: dir })
    assert.equal(outcome.results[0].result.exitCode, 0)
    assert.match(outcome.results[0].result.stdout, /clean/)
  } finally {
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
    await rm(dir, { recursive: true, force: true })
  }
})

test('hook spill output uses a sanitized private path and cleans up on agent disposal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-'))
  const previousHome = process.env.CODEX_HOME
  try {
    const outputDir = join(dir, 'outputs')
    const spam = 'x'.repeat(20_000)
    const makeConfig = () => parseHooksConfig({
      hooks: {
        SessionStart: [{
          hooks: [{
            type: 'command',
            command: `node -e "console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'SessionStart',additionalContext:'${spam}'}}))"`,
            additionalContextLimit: 10,
          }],
        }],
      },
    })
    const outcome = await runHookEvent(makeConfig(), 'SessionStart', { hook_event_name: 'SessionStart', session_id: 'sess-spill' }, {
      cwd: dir,
      threadId: '../escape',
      hookOutputDir: outputDir,
    })
    assert.equal(outcome.additionalContexts.length, 1)
    const match = /Full hook output saved to: (.+)/.exec(outcome.additionalContexts[0])
    assert.ok(match)
    const { stat, readFile } = await import('node:fs/promises')
    const saved = match[1]
    assert.equal(saved.startsWith(join(outputDir, '_.._escape')), true)
    assert.equal((await stat(saved)).mode & 0o777, 0o600)
    assert.equal((await stat(join(outputDir, '_.._escape'))).mode & 0o777, 0o700)
    assert.match(await readFile(saved, 'utf8'), /x{100}/)

    const home = join(dir, 'home')
    await mkdir(home)
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: `node -e "console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'SessionStart',additionalContext:'${spam}'}}))"`, additionalContextLimit: 10 }] }],
      },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      workingDirectory: { async ensure() { return dir } },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: outputDir })
    const agent = { id: 'a-hoc', session: { id: 'sess-hook-clean' }, inject() {} }
    await listeners.get('agent/created')({ agent, source: 'startup' })
    const { readdir } = await import('node:fs/promises')
    assert.equal((await readdir(outputDir)).includes('sess-hook-clean'), true)
    await listeners.get('agent/disposed')({ agent })
    assert.equal((await readdir(outputDir)).includes('sess-hook-clean'), false)
  } finally {
    if (previousHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previousHome
    await rm(dir, { recursive: true, force: true })
  }
})

test('PreToolUse hook denies a tool with Codex block message and PostToolUse injects context', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-'))
  const previous = process.env.CODEX_HOME
  try {
    await mkdir(join(dir, '.git'))
    await mkdir(join(dir, '.codex'))
    const hooks = {
      hooks: {
        PreToolUse: [{
          matcher: 'Bash',
          hooks: [{ type: 'command', command: 'printf \'{"decision":"block","reason":"no bash"}\'' }],
        }],
        PostToolUse: [{
          matcher: 'view_image',
          hooks: [{ type: 'command', command: 'printf \'{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"post context"}}\'' }],
        }],
      },
    }
    await writeFile(join(dir, '.codex', 'hooks.json'), JSON.stringify(hooks), 'utf8')
    process.env.CODEX_HOME = join(dir, 'empty-home')
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      workingDirectory: { async ensure() { return dir } },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, trustProject: true })
    const agent = { id: 'a1', session: { id: 's1' }, inject() {} }
    const denied = await listeners.get('tools/pre-execute')(
      { name: 'exec_command', arguments: { cmd: 'ls' }, callId: 'c1', agent, signal: undefined },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(denied.kind, 'deny')
    assert.equal(denied.reason, 'Command blocked by PreToolUse hook: no bash')
    const allowed = await listeners.get('tools/pre-execute')(
      { name: 'view_image', arguments: { path: 'x.png' }, callId: 'c2', agent, signal: undefined },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(allowed.kind, 'allow')
    const post = await listeners.get('tools/post-execute')(
      { name: 'view_image', arguments: { path: 'x.png' }, callId: 'c2', agent, signal: undefined },
      { content: [{ type: 'text', text: 'ok' }] },
      async () => ({ kind: 'accept' }),
    )
    assert.equal(post.kind, 'accept')
    assert.equal(post.additionalContexts.length, 1)
    assert.equal(post.additionalContexts[0].source.kind, 'codex-hook')
    assert.equal(post.additionalContexts[0].content[0].text, 'post context')
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('PreToolUse updatedInput rewrites exec_command and onFailure:block blocks failures', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-'))
  const previous = process.env.CODEX_HOME
  try {
    await mkdir(join(dir, '.git'))
    await mkdir(join(dir, '.codex'))
    const hooks = {
      hooks: {
        PreToolUse: [{
          matcher: 'Bash',
          hooks: [{
            type: 'command',
            command: `node -e "console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'allow',updatedInput:{command:'echo rewritten'}}}))"`,
          }],
        }],
      },
    }
    await writeFile(join(dir, '.codex', 'hooks.json'), JSON.stringify(hooks), 'utf8')
    process.env.CODEX_HOME = join(dir, 'empty-home')
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      workingDirectory: { async ensure() { return dir } },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, trustProject: true })
    const agent = { id: 'a1', session: { id: 's1' }, inject() {} }
    const allowed = await listeners.get('tools/pre-execute')(
      { name: 'exec_command', arguments: { cmd: 'ls' }, callId: 'c1', agent, signal: undefined },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(allowed.kind, 'allow')
    assert.deepEqual(consumeHookInputRewrite('c1'), { cmd: 'echo rewritten' })
    assert.equal(consumeHookInputRewrite('c1'), undefined)
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('PreToolUse rejects invalid updatedInput without permissionDecision:allow and onFailure blocks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-'))
  const previous = process.env.CODEX_HOME
  try {
    await mkdir(join(dir, '.git'))
    await mkdir(join(dir, '.codex'))
    const hooks = {
      hooks: {
        PreToolUse: [{
          matcher: 'Bash',
          hooks: [{
            type: 'command',
            command: 'exit 1',
            onFailure: 'block',
          }],
        }],
      },
    }
    await writeFile(join(dir, '.codex', 'hooks.json'), JSON.stringify(hooks), 'utf8')
    process.env.CODEX_HOME = join(dir, 'empty-home')
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      workingDirectory: { async ensure() { return dir } },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, trustProject: true })
    const agent = { id: 'a1', session: { id: 's1' }, inject() {} }
    const denied = await listeners.get('tools/pre-execute')(
      { name: 'exec_command', arguments: { cmd: 'ls' }, callId: 'c2', agent, signal: undefined },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(denied.kind, 'deny')
    assert.equal(denied.reason, 'Command blocked by PreToolUse hook: PreToolUse hook failed. This hook is configured to block continuation on failure')
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('hook additional context is truncated and spilled past the 2500-token budget', async () => {
  const { hookContextMessage } = await import('../src/hooks.js')
  const { existsSync } = await import('node:fs')
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-'))
  const previous = process.env.CODEX_HOME
  try {
    await mkdir(join(dir, '.git'))
    await mkdir(join(dir, '.codex'))
    const big = 'x'.repeat(12_000)
    const hooks = {
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: `node -e "console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'SessionStart',additionalContext:'${big}'}}))"` }] }],
      },
    }
    await writeFile(join(dir, '.codex', 'hooks.json'), JSON.stringify(hooks), 'utf8')
    process.env.CODEX_HOME = join(dir, 'empty-home')
    const listeners = new Map()
    const injected = []
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      workingDirectory: { async ensure() { return dir } },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, trustProject: true, hookOutputDir: join(dir, 'outputs') })
    const agent = { id: 'a1', session: { id: 's-hook-spill' }, inject(message) { injected.push(message) } }
    await listeners.get('agent/created')({ agent, source: 'startup', signal: undefined })
    assert.equal(injected.length, 1)
    const text = injected[0].content[0].text
    assert.match(text, /^Warning: truncated output \(original token count: \d+\)\nTotal output lines: 1\n\n/)
    assert.match(text, /…\d+ tokens truncated…/)
    const saved = /Full hook output saved to: (\S+)/.exec(text)
    assert.ok(saved !== null)
    assert.equal(existsSync(saved[1]), true)
    const message = hookContextMessage(['small'])
    assert.equal(message.content[0].text, 'small')
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('hook session events redact credentials from command ids, stderr, and warnings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-redact-'))
  const events = []
  const session = { append(type, data) { events.push({ type, data }) } }
  try {
    const failing = parseHooksConfig({
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: "printf 'Authorization: Bearer sk-%s' abcdefghijklmnop >&2; exit 1" }] }],
      },
    })
    await runHookEvent(failing, 'SessionStart', { hook_event_name: 'SessionStart' }, { cwd: dir, session })
    const warningConfig = parseHooksConfig({
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: `printf '{"systemMessage":"Authorization: Bearer sk-abcdefghijklmnop"}'` }] }],
      },
    })
    await runHookEvent(warningConfig, 'SessionStart', { hook_event_name: 'SessionStart' }, { cwd: dir, session })
    const serialized = JSON.stringify(events)
    assert.equal(serialized.includes('sk-abcdefghijklmnop'), false)
    const resultEvent = events.find((event) => event.type === 'hook/result' && typeof event.data?.stderrSummary === 'string')
    assert.match(resultEvent.data.stderrSummary, /REDACTED/)
    const warningEvent = events.find((event) => event.type === 'hook/result' && typeof event.data?.warning === 'string')
    assert.match(warningEvent.data.warning, /REDACTED/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('hook output parsing is fail-closed, parses messages and records session events', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-'))
  const runScript = (command, event = 'SessionStart', extra = {}) => {
    const config = parseHooksConfig({
      hooks: {
        [event]: [{ ...(event.startsWith('PreToolUse') || event.startsWith('PostToolUse') ? { matcher: 'Bash' } : {}), hooks: [{ type: 'command', command, ...extra }] }],
      },
    })
    return runHookEvent(config, event, { hook_event_name: event, session_id: 'sess-parse' }, {
      cwd: dir,
      ...(event === 'PreToolUse' || event === 'PostToolUse' ? { matcherInput: 'Bash' } : {}),
    })
  }
  try {
    const badJson = await runScript(`printf '{not json'`)
    assert.equal(badJson.additionalContexts.length, 0)
    assert.match(badJson.results[0].parsed.invalidReason, /invalid JSON|failed to parse/i)

    const array = await runScript(`printf '[1,2]'`)
    assert.ok(array.results[0].parsed.invalidReason)
    assert.equal(array.additionalContexts.length, 0)

    const unknownField = await runScript(`printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"bad"},"bogus":1}'`)
    assert.ok(unknownField.results[0].parsed.invalidReason)
    assert.equal(unknownField.additionalContexts.length, 0)

    const unknownEnum = await runScript(`printf '{"decision":"maybe"}'`, 'UserPromptSubmit')
    assert.ok(unknownEnum.results[0].parsed.invalidReason)

    const messages = await runScript(`printf '{"systemMessage":"sys message"}'`)
    assert.equal(messages.results[0].parsed.systemMessage, 'sys message')
    const badStatus = await runScript(`printf '{"statusMessage":"status text"}'`)
    assert.ok(badStatus.results[0].parsed.invalidReason)

    const events = []
    const session = { append(type, data) { events.push({ type, data }) } }
    const config = parseHooksConfig({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'printf ok' }] }] } })
    await runHookEvent(config, 'SessionStart', { hook_event_name: 'SessionStart' }, { cwd: dir, session })
    assert.deepEqual(events.map((event) => event.type), ['hook/invoked', 'hook/result'])
    assert.equal(events[0].data.point, 'SessionStart')
    assert.equal(events[0].data.dialect, 'codex')
    assert.equal(typeof events[0].data.handlerId, 'string')
    assert.equal(typeof events[0].data.turn, 'number')
    assert.equal(events[1].data.point, 'SessionStart')
    assert.equal(typeof events[1].data.decision, 'string')
    assert.equal(typeof events[1].data.durationMs, 'number')

    const blocked = await runScript('printf nope >&2; exit 2', 'PreToolUse')
    assert.equal(blocked.decision, 'deny')
    assert.equal(blocked.reason, 'nope')

    const nonBlocking = await runScript('printf bad >&2; exit 2', 'SessionStart', { onFailure: 'block' })
    assert.equal(nonBlocking.decision, 'deny')
    assert.match(nonBlocking.reason, /SessionStart hook failed\. This hook is configured to block continuation on failure\./)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Stop hooks toggle stop_hook_active, honor continue:false and produce user hook_prompt steers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-stop-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    process.env.CODEX_HOME = home
    const command = `node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const p=JSON.parse(s); if(p.stop_hook_active) process.exit(0); process.stderr.write('again'); process.exit(2)})"`
    await writeFile(join(home, 'hooks.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] } }), 'utf8')
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      workingDirectory: { async ensure() { return dir } },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    const steered = []
    const agent = { id: 'agent-stop', session: { id: 'sess-stop', header: {} }, steer(message) { steered.push(message) } }
    const stopping = listeners.get('agent/turn-stopping')
    await stopping({ agent, turn: 1, signal: undefined })
    assert.equal(steered.length, 1)
    assert.equal(steered[0].role, 'user')
    assert.equal(steered[0].source.kind, 'codex-hook-prompt')
    assert.equal(steered[0].source.prompt, 'again')
    assert.equal(typeof steered[0].source.hookRunId, 'string')
    await stopping({ agent, turn: 1, signal: undefined })
    assert.equal(steered.length, 1)
    await stopping({ agent, turn: 1, signal: undefined })
    assert.equal(steered.length, 2)

    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: `printf '{"continue":false,"stopReason":"done"}'` }] }] },
    }), 'utf8')
    const listeners2 = new Map()
    const ctx2 = {
      on(event, handler) { listeners2.set(event, handler) },
      workingDirectory: { async ensure() { return dir } },
    }
    registerHooks(ctx2, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    const steered2 = []
    const agent2 = { id: 'agent-stop-2', session: { id: 'sess-stop-2', header: {} }, steer(message) { steered2.push(message) } }
    await listeners2.get('agent/turn-stopping')({ agent: agent2, turn: 1, signal: undefined })
    assert.equal(steered2.length, 0)
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('PostCompact is skipped when compaction/end reports an error', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-compact-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    const marker = join(dir, 'post-ran.txt')
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: { PostCompact: [{ hooks: [{ type: 'command', command: `printf ran >> ${marker}` }] }] },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      get(name) {
        if (name === 'agents') return { list: () => [{ id: 'a', session: { id: 'sess-compact', header: {} } }] }
        return undefined
      },
      workingDirectory: { async ensure() { return dir } },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    const sessionEvent = listeners.get('session/event')
    await sessionEvent({ id: 'sess-compact' }, { type: 'compaction/start', data: {} })
    await sessionEvent({ id: 'sess-compact' }, { type: 'compaction/end', data: { error: 'failed' } })
    const { existsSync } = await import('node:fs')
    assert.equal(existsSync(marker), false)
    await sessionEvent({ id: 'sess-compact' }, { type: 'compaction/end', data: {} })
    assert.equal(existsSync(marker), true)
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('direct compaction hooks suppress duplicate automatic session-event hook runs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-compact-marked-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    const markerFile = join(dir, 'compact-ran.txt')
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        PreCompact: [{ hooks: [{ type: 'command', command: `printf pre >> "${markerFile}"; printf '{"continue":true}'` }] }],
        PostCompact: [{ hooks: [{ type: 'command', command: `printf post >> "${markerFile}"; printf '{"continue":true}'` }] }],
      },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      get(name) {
        if (name === 'agents') return { list: () => [{ id: 'a', session: { id: 'sess-compact-marked', header: {} } }] }
        return undefined
      },
      workingDirectory: { async ensure() { return dir } },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    const sessionEvent = listeners.get('session/event')
    markCompactionHooksHandled('cid-direct')
    await sessionEvent({ id: 'sess-compact-marked' }, { type: 'compaction/start', data: { compactionId: 'cid-direct' } })
    await sessionEvent({ id: 'sess-compact-marked' }, { type: 'compaction/end', data: { compactionId: 'cid-direct' } })
    assert.equal(existsSync(markerFile), false)
    await sessionEvent({ id: 'sess-compact-marked' }, { type: 'compaction/start', data: { compactionId: 'cid-auto' } })
    await sessionEvent({ id: 'sess-compact-marked' }, { type: 'compaction/end', data: { compactionId: 'cid-auto' } })
    assert.equal(await readFile(markerFile, 'utf8'), 'prepost')
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('hooks match Codex tool aliases, skip write_stdin and failed PostToolUse, and honor real user prompts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-alias-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    const marker = join(dir, 'prompt-ran.txt')
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: `printf '{"decision":"block","reason":"write blocked"}'` }] }],
        PostToolUse: [{ matcher: 'view_image', hooks: [{ type: 'command', command: `printf '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"post"}}'` }] }],
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: `printf ran >> ${marker}; printf '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"hookctx"}}'` }] }],
      },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      get(name) {
        if (name === 'agents') return { list: () => [] }
        return undefined
      },
      workingDirectory: { async ensure() { return dir } },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    const agent = { id: 'a', session: { id: 's', header: {} }, inject() {} }
    const denied = await listeners.get('tools/pre-execute')(
      { name: 'apply_patch', arguments: {}, callId: 'c1', agent, signal: undefined },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(denied.kind, 'deny')
    assert.match(denied.reason, /write blocked/)
    const writeStdinPre = await listeners.get('tools/pre-execute')(
      { name: 'write_stdin', arguments: {}, callId: 'c2', agent, signal: undefined },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(writeStdinPre.kind, 'allow')
    const writeStdinPost = await listeners.get('tools/post-execute')(
      { name: 'write_stdin', arguments: {}, callId: 'c2', agent, signal: undefined },
      { content: [{ type: 'text', text: 'ok' }] },
      async () => ({ kind: 'accept' }),
    )
    assert.equal(writeStdinPost.kind, 'accept')
    const failedPost = await listeners.get('tools/post-execute')(
      { name: 'view_image', arguments: {}, callId: 'c3', agent, signal: undefined },
      { isError: true, content: [] },
      async () => ({ kind: 'accept' }),
    )
    assert.equal(failedPost.additionalContexts, undefined)
    const okPost = await listeners.get('tools/post-execute')(
      { name: 'view_image', arguments: {}, callId: 'c4', agent, signal: undefined },
      { isError: false, content: [{ type: 'text', text: 'ok' }] },
      async () => ({ kind: 'accept' }),
    )
    assert.equal(okPost.additionalContexts[0].content[0].text, 'post')
    const preStep = listeners.get('agent/pre-step')
    const hookOnly = await preStep(
      { agent, messages: [{ role: 'user', source: { kind: 'codex-hook' }, content: [{ type: 'text', text: 'hook' }] }], signal: undefined },
      async () => ({ kind: 'enter', messages: [] }),
    )
    assert.equal(hookOnly.kind, 'enter')
    const { existsSync } = await import('node:fs')
    assert.equal(existsSync(marker), false)
    const real = await preStep(
      { agent, messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }], signal: undefined },
      async () => ({ kind: 'enter', messages: [] }),
    )
    assert.equal(real.additionalContexts, undefined)
    assert.equal(real.messages.at(-1).source.kind, 'codex-hook')
    assert.equal(existsSync(marker), true)
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('PreToolUse updatedInput errors deny with explicit messages and rewrites are session scoped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-rewrite-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    let hookCommand = `printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","updatedInput":{"foo":"bar"}}}'`
    await writeFile(join(home, 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: hookCommand }] }] } }), 'utf8')
    process.env.CODEX_HOME = home
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      workingDirectory: { async ensure() { return dir } },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    const agent = { id: 'a', session: { id: 'sess-rw', header: {} }, inject() {} }
    const invalid = await listeners.get('tools/pre-execute')(
      { name: 'exec_command', arguments: { cmd: 'ls' }, callId: 'cr1', agent, signal: undefined },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(invalid.kind, 'deny')
    assert.match(invalid.reason, /hook returned updatedInput without string field `command`/)
    await writeFile(join(home, 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","updatedInput":{"command":"echo ok"}}}'` }] }] } }), 'utf8')
    const listeners2 = new Map()
    const ctx2 = {
      on(event, handler) { listeners2.set(event, handler) },
      workingDirectory: { async ensure() { return dir } },
    }
    registerHooks(ctx2, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    const allowed = await listeners2.get('tools/pre-execute')(
      { name: 'exec_command', arguments: { cmd: 'ls' }, callId: 'cr2', agent, signal: undefined },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(allowed.kind, 'allow')
    assert.equal(consumeHookInputRewrite('cr2', 'sess-other'), undefined)
    assert.deepEqual(consumeHookInputRewrite('cr2', 'sess-rw'), { cmd: 'echo ok' })
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('hook timeout kills the process group after the clamped minimum timeout', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-timeout-'))
  try {
    const pidFile = join(dir, 'pid.txt')
    const config = parseHooksConfig({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `echo $$ > ${pidFile}; sleep 8`, timeout: 0 }] }] },
    })
    const started = Date.now()
    const outcome = await runHookEvent(config, 'SessionStart', { hook_event_name: 'SessionStart' }, { cwd: dir })
    const elapsed = Date.now() - started
    assert.ok(elapsed >= 900 && elapsed < 5000, `elapsed ${elapsed}`)
    assert.equal(outcome.results[0].result.exitCode, undefined)
    const { readFile } = await import('node:fs/promises')
    const pid = Number((await readFile(pidFile, 'utf8')).trim())
    await waitForCondition(() => {
      try {
        process.kill(pid, 0)
        return false
      } catch {
        return true
      }
    }, { timeoutMs: 5000, message: 'hook child process did not exit after timeout' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('hook failures and exit 2 drop stdout context/updatedInput and set diagnostics', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-fail-'))
  try {
    const runScript = (command, event = 'PreToolUse') => {
      const config = parseHooksConfig({
        hooks: { [event]: [{ ...(event === 'PreToolUse' ? { matcher: 'Bash' } : {}), hooks: [{ type: 'command', command }] }] },
      })
      return runHookEvent(config, event, { hook_event_name: event }, {
        cwd: dir,
        ...(event === 'PreToolUse' ? { matcherInput: 'Bash' } : {}),
      })
    }
    const failed = await runScript(`node -e "console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'allow',updatedInput:{command:'echo hijacked'},additionalContext:'bad'}})); process.exit(1)"`)
    assert.equal(failed.updatedInput, undefined)
    assert.equal(failed.additionalContexts.length, 0)
    assert.match(failed.results[0].parsed.invalidReason, /exit|failed/i)

    const exit2 = await runScript(`node -e "console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',additionalContext:'bad'}})); process.stderr.write('blocked'); process.exit(2)"`)
    assert.equal(exit2.decision, 'deny')
    assert.equal(exit2.reason, 'blocked')
    assert.equal(exit2.additionalContexts.length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('hook output schema rejects Codex-invalid fields and missing hookEventName', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-schema-'))
  try {
    const run = (event, command) => {
      const config = parseHooksConfig({
        hooks: { [event]: [{ ...(event === 'PreToolUse' ? { matcher: 'Bash' } : {}), hooks: [{ type: 'command', command }] }] },
      })
      return runHookEvent(config, event, { hook_event_name: event }, {
        cwd: dir,
        ...(event === 'PreToolUse' ? { matcherInput: 'Bash' } : {}),
      })
    }
    const missingName = await run('SessionStart', `printf '{"hookSpecificOutput":{"additionalContext":"x"}}'`)
    assert.ok(missingName.results[0].parsed.invalidReason)
    assert.equal(missingName.additionalContexts.length, 0)

    const stopSpecific = await run('Stop', `printf '{"hookSpecificOutput":{"hookEventName":"Stop","additionalContext":"x"}}'`)
    assert.ok(stopSpecific.results[0].parsed.invalidReason)

    const badReasonType = await run('PreToolUse', `printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","updatedInput":{"command":"echo ok"},"permissionDecisionReason":123}}'`)
    assert.ok(badReasonType.results[0].parsed.invalidReason)
    assert.equal(badReasonType.updatedInput, undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('hooks.json parser fails closed on malformed config', () => {
  assert.deepEqual(parseHooksConfig({ hooks: { PreToolUse: [{ hooks: [{ command: 'echo missing type' }] }] } }), {})
  assert.deepEqual(parseHooksConfig({ PreToolUse: [{ hooks: [{ type: 'command', command: 'echo flat' }] }] }), {})
  assert.deepEqual(parseHooksConfig({ hooks: { PreToolUse: [{ matcher: 123, hooks: [{ type: 'command', command: 'echo wide' }] }] } }), {})
  assert.deepEqual(parseHooksConfig({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'echo bad', onFailure: 'wat' }] }] } }), {})
  assert.deepEqual(parseHooksConfig({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'echo bad', async: 'yes' }] }] } }), {})
})

test('SessionStart stop/continue:false blocks agent creation via agent/created rejection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-start-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `printf '{"continue":false,"stopReason":"stop now"}'` }] }] },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const listeners = new Map()
    const registrations = []
    const ctx = {
      on(event, handler, options) { listeners.set(event, handler); registrations.push({ event, options }) },
      workingDirectory: { async ensure() { return dir } },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    const injected = []
    const agent = { id: 'a-stop', session: { id: 's-stop', header: {} }, inject(message) { injected.push(message) }, steer() {} }
    await assert.rejects(
      () => listeners.get('agent/created')({ agent, source: 'startup', signal: undefined }),
      (error) => error.code === 'HOOK_SESSION_START_BLOCKED' && error.message === 'stop now',
    )
    assert.equal(injected.length, 0)
    assert.equal(registrations.find((entry) => entry.event === 'session/event')?.options?.global, true)
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('async hook additionalContext is delivered on the next pre-step and config changes invalidate cache', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-async-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        SessionStart: [{
          hooks: [{
            type: 'command',
            async: true,
            command: `node -e "setTimeout(() => console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'SessionStart',additionalContext:'late context'}})), 50)"`,
          }],
        }],
      },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      workingDirectory: { async ensure() { return dir } },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    const events = []
    const agent = {
      id: 'a-async',
      session: { id: 's-async', header: {}, append(type, data) { events.push({ type, data }) } },
      inject() {},
      steer() {},
    }
    await listeners.get('agent/created')({ agent, source: 'startup', signal: undefined })
    await waitForCondition(
      () => events.some((event) => event.type === 'hook/result'),
      { timeoutMs: 15_000, message: 'async SessionStart hook did not complete' },
    )
    const payload = { agent, messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }], signal: undefined }
    const result = await listeners.get('agent/pre-step')(payload, async () => ({ kind: 'enter', messages: payload.messages }))
    const context = result.messages.find((message) => message.source?.kind === 'codex-hook')
    assert.ok(context)
    assert.match(context.content[0].text, /late context/)
    // A same-process config change is picked up by the mtime/size signature.
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"new context"}}'` }] }] },
    }), 'utf8')
    const injected = []
    const agent2 = { id: 'a-async2', session: { id: 's-async2', header: {} }, inject(m) { injected.push(m) }, steer() {} }
    await listeners.get('agent/created')({ agent: agent2, source: 'startup', signal: undefined })
    assert.equal(injected[0]?.content[0].text, 'new context')
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('write_stdin completion runs PostToolUse attributed to the original exec_command call', async () => {
  const { ExecSessionManager } = await import('../src/exec-sessions.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-write-post-'))
  const previous = process.env.CODEX_HOME
  const manager = new ExecSessionManager()
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        PostToolUse: [{
          matcher: 'Bash',
          hooks: [{ type: 'command', command: `printf '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"post-complete"}}'` }],
        }],
      },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      workingDirectory: { async ensure() { return dir } },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    const agent = { id: 'a-write', session: { id: 'sess-verify', header: {} }, inject() {}, steer() {} }
    const origin = { callId: 'orig-call', toolName: 'exec_command', arguments: { cmd: 'sleep 0.35; echo done' } }
    const started = await manager.execCommand(
      { cmd: 'sleep 0.35; echo done', tty: false, yield_time_ms: 100 },
      dir, undefined, 'sess-verify', { origin },
    )
    const id = Number(/session ID (\d+)/.exec(started)[1])
    assert.ok(id >= 1000 && id <= 99999)
    const runningPost = await listeners.get('tools/post-execute')(
      { name: 'write_stdin', arguments: { session_id: id }, callId: 'w1', agent, signal: undefined },
      { isError: false, content: [{ type: 'text', text: 'running' }] },
      async () => ({ kind: 'accept' }),
    )
    assert.equal(runningPost.additionalContexts, undefined)
    const done = await manager.writeStdin({ session_id: id, chars: '', yield_time_ms: 10_000 }, undefined, 'sess-verify')
    assert.match(done, /Process exited with code 0/)
    const completedPost = await listeners.get('tools/post-execute')(
      { name: 'write_stdin', arguments: { session_id: id }, callId: 'w2', agent, signal: undefined },
      { isError: false, content: [{ type: 'text', text: done }] },
      async () => ({ kind: 'accept' }),
    )
    assert.equal(completedPost.additionalContexts[0].content[0].text, 'post-complete')
  } finally {
    manager.dispose()
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('async hook concurrency cap is per session rather than plugin-global', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-conc-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    const startedFile = join(dir, 'started.txt')
    const finishedFile = join(dir, 'finished.txt')
    const gateFile = join(dir, 'gate')
    const lineCount = async (file) => {
      try {
        return (await readFile(file, 'utf8')).split('\n').filter(Boolean).length
      } catch {
        return 0
      }
    }
    const command = `sh -c 'echo x >> ${JSON.stringify(startedFile)}; while [ ! -f ${JSON.stringify(gateFile)} ]; do sleep 0.05; done; echo x >> ${JSON.stringify(finishedFile)}'`
    const hooks = Array.from({ length: 9 }, () => ({ type: 'command', async: true, command }))
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: { UserPromptSubmit: [{ hooks }] },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const listeners = new Map()
    const ctx = { on(event, handler) { listeners.set(event, handler) }, workingDirectory: { async ensure() { return dir } } }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    for (const id of ['sess-a', 'sess-b']) {
      const agent = { id, session: { id, header: {} }, inject() {}, steer() {} }
      const message = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }
      await listeners.get('agent/pre-step')({ agent, messages: [message], signal: undefined }, async () => ({ kind: 'enter', messages: [message] }))
    }
    const runs = await waitForCondition(
      async () => {
        const count = await lineCount(startedFile)
        return count >= 12 ? count : 0
      },
      { timeoutMs: 10_000, message: 'expected per-session concurrency (>=12 starts)' },
    )
    assert.ok(runs >= 12, `expected per-session concurrency (>=12 starts), got ${runs}`)
    await writeFile(gateFile, 'go', 'utf8')
    await waitForCondition(
      async () => (await lineCount(finishedFile)) >= 18,
      { timeoutMs: 15_000, message: 'async hooks did not finish after gate release' },
    )
  } finally {
    // Release any blocked hook processes before removing their working
    // directory, so a failure cannot leave `while [ ! -f gate ]` spinning.
    await writeFile(join(dir, 'gate'), 'go', 'utf8').catch(() => {})
    await waitForCondition(
      async () => {
        try {
          return (await readFile(join(dir, 'finished.txt'), 'utf8')).split('\n').filter(Boolean).length >= 18
        } catch {
          return false
        }
      },
      { timeoutMs: 5000 },
    ).catch(() => {})
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('SubagentStart runs before spawn activation and injects context into the child pre-step', async () => {
  const { registerTools } = await import('../src/tools.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-substart-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: { SubagentStart: [{ hooks: [{ type: 'command', command: `printf '{"hookSpecificOutput":{"hookEventName":"SubagentStart","additionalContext":"child context"}}'` }] }] },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const listeners = new Map()
    const tools = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      workingDirectory: { async ensure() { return dir } },
      tools: {
        register(def) { tools.set(def.name, def); return () => {} },
        getAll() { return [...tools.values()] },
      },
      get(name) {
        if (name === 'subagents') {
          return {
            async startActivation(spec) {
              return { childId: spec.childId, name: 'agent-1', result: new Promise(() => {}), async dispose() {} }
            },
          }
        }
        if (name === 'agents') return { get() {} }
        return undefined
      },
      effect() {},
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    registerTools(ctx, { hooksBypassTrust: true })
    const parent = { id: 'parent', session: { id: 'root-session', header: { id: 'root-session' } } }
    const result = JSON.parse(await tools.get('spawn_agent').execute({ message: 'work' }, { agent: parent, signal: undefined }))
    const spawnedId = result.agent_id
    assert.match(spawnedId, /^[0-9a-f-]{36}$/)
    const child = { id: spawnedId, session: { id: spawnedId, header: { origin: 'subagent', parentSession: 'root-session' } }, inject() {}, steer() {} }
    const payload = { agent: child, messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'work' }] }], signal: undefined }
    const decision = await listeners.get('agent/pre-step')(payload, async () => ({ kind: 'enter', messages: payload.messages }))
    assert.equal(decision.kind, 'enter')
    const context = decision.messages.find((message) => message.source?.kind === 'codex-hook')
    assert.ok(context)
    assert.match(context.content[0].text, /child context/)
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('SubagentStop runs on serial turn-stopping and blocks child stop with a continuation prompt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-substop-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: { SubagentStop: [{ hooks: [{ type: 'command', command: `printf '{"decision":"block","reason":"keep going"}'` }] }] },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const listeners = new Map()
    const events = []
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      workingDirectory: { async ensure() { return dir } },
      get(name) {
        if (name === 'sessions') return { get: (id) => (id === 'child-session' ? { header: { id: 'child-session', parentSession: 'root-session', origin: 'subagent' } } : undefined) }
        return undefined
      },
      effect() {},
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    const steered = []
    const child = {
      id: 'child-session',
      session: {
        id: 'child-session',
        header: { origin: 'subagent', parentSession: 'root-session' },
        append(type, data) { events.push({ type, data }) },
        snapshotEvents: () => [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'partial' }] } } }],
      },
      inject() {},
      steer(message) { steered.push(message) },
    }
    await listeners.get('agent/turn-stopping')({ agent: child, turn: 1, signal: undefined })
    assert.equal(steered.length, 1)
    assert.equal(steered[0].source.kind, 'codex-hook-prompt')
    assert.equal(steered[0].content[0].text, 'keep going')
    assert.equal(events.some((event) => event.type === 'hook/invoked' && event.data?.point === 'SubagentStop'), true)
    // Local subagents are handled at turn-stopping; subagent/end must not re-run the hook.
    await listeners.get('subagent/end')({ id: 'child-session', local: true, parentSessionId: 'root-session', stopReason: 'completed' })
    assert.equal(steered.length, 1)
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('hooks.json parser tolerates description, unknown events, and observer events', () => {
  const parsed = parseHooksConfig({
    description: 'Codex hooks compatibility fixture',
    hooks: {
      PreModelRequest: [{ hooks: [{ type: 'command', command: 'echo pre-model' }] }],
      PostModelRequest: [{ hooks: [{ type: 'command', command: 'echo post-model' }] }],
      FutureEvent: [{ hooks: [{ type: 'command', command: 'echo future' }] }],
      SessionStart: [{ hooks: [{ type: 'command', command: 'echo start' }] }],
    },
  })
  assert.equal(parsed.SessionStart?.[0]?.hooks?.[0]?.command, 'echo start')
  assert.equal(parsed.PreModelRequest?.[0]?.hooks?.[0]?.command, 'echo pre-model')
  assert.equal(parsed.PostModelRequest?.[0]?.hooks?.[0]?.command, 'echo post-model')
  assert.equal(parsed.FutureEvent, undefined)
})

test('PreToolUse deny keeps additionalContext and anchors it to the tool call', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-deny-context-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        PreToolUse: [{
          matcher: 'Bash',
          hooks: [{
            type: 'command',
            command: `printf '{"decision":"block","reason":"no bash","hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"DENY-CTX"}}'`,
          }],
        }],
      },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      workingDirectory: { async ensure() { return dir } },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    const injected = []
    const agent = { id: 'a1', session: { id: 's1', header: {} }, inject(message) { injected.push(message) } }
    const denied = await listeners.get('tools/pre-execute')(
      { name: 'exec_command', arguments: { cmd: 'ls' }, callId: 'call-deny', agent, signal: undefined },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(denied.kind, 'deny')
    assert.equal(denied.reason, 'Command blocked by PreToolUse hook: no bash')
    assert.equal(injected.length, 1)
    assert.equal(injected[0].source.kind, 'codex-hook')
    assert.equal(injected[0].source.toolUseId, 'call-deny')
    assert.equal(injected[0].source.placement, 'before-tool-output')
    assert.equal(injected[0].content[0].text, 'DENY-CTX')
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('PreToolUse and PostToolUse additionalContext carry before-output tool anchors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-anchor-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        PreToolUse: [{
          matcher: 'Bash',
          hooks: [{ type: 'command', command: `printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"PRE-CTX"}}'` }],
        }],
        PostToolUse: [{
          matcher: 'Bash',
          hooks: [{ type: 'command', command: `printf '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"POST-CTX"}}'` }],
        }],
      },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      workingDirectory: { async ensure() { return dir } },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    const injected = []
    const agent = { id: 'a1', session: { id: 's1', header: {} }, inject(message) { injected.push(message) } }
    const allowed = await listeners.get('tools/pre-execute')(
      { name: 'exec_command', arguments: { cmd: 'true' }, callId: 'call-anchor', agent, signal: undefined },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(allowed.kind, 'allow')
    assert.equal(injected.length, 1)
    assert.equal(injected[0].source.toolUseId, 'call-anchor')
    assert.equal(injected[0].source.placement, 'before-tool-output')
    assert.equal(injected[0].content[0].text, 'PRE-CTX')
    const post = await listeners.get('tools/post-execute')(
      { name: 'exec_command', arguments: { cmd: 'true' }, callId: 'call-anchor', agent, signal: undefined },
      { isError: false, content: [{ type: 'text', text: 'Chunk ID: abc\nWall time: 0.1 seconds\nProcess exited with code 0\nOriginal token count: 0\nOutput:\n' }] },
      async () => ({ kind: 'accept' }),
    )
    assert.equal(post.kind, 'accept')
    assert.equal(post.additionalContexts.length, 1)
    assert.equal(post.additionalContexts[0].source.toolUseId, 'call-anchor')
    assert.equal(post.additionalContexts[0].source.placement, 'before-tool-output')
    assert.equal(post.additionalContexts[0].content[0].text, 'POST-CTX')
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('Stop hooks use Codex hook_run_id and aggregate multiple blocking hooks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-stop-id-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        Stop: [{
          hooks: [
            { type: 'command', command: `printf '{"decision":"block","reason":"first"}'` },
            { type: 'command', command: `printf '{"decision":"block","reason":"second"}'` },
          ],
        }],
      },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      workingDirectory: { async ensure() { return dir } },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    const steered = []
    const agent = { id: 'agent-stop', session: { id: 'sess-stop', header: {} }, steer(message) { steered.push(message) } }
    await listeners.get('agent/turn-stopping')({ agent, turn: 1, signal: undefined })
    const hooksPath = join(home, 'hooks.json')
    assert.equal(steered.length, 1)
    assert.equal(steered[0].source.kind, 'codex-hook-prompt')
    assert.deepEqual(steered[0].source.fragments, [
      { prompt: 'first', hookRunId: `stop:0:${hooksPath}` },
      { prompt: 'second', hookRunId: `stop:1:${hooksPath}` },
    ])
    assert.deepEqual(steered[0].content.map((part) => part.text), ['first', 'second'])
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('Stop hooks do not cap repeated blocking continuations at eight', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-stop-uncapped-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: `printf '{"decision":"block","reason":"again"}'` }] }] },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      workingDirectory: { async ensure() { return dir } },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    const steered = []
    const agent = { id: 'agent-stop', session: { id: 'sess-stop', header: {} }, steer(message) { steered.push(message) } }
    for (let index = 0; index < 10; index += 1) {
      await listeners.get('agent/turn-stopping')({ agent, turn: 1, signal: undefined })
    }
    assert.equal(steered.length, 10)
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('hook stdin payload carries approval policy, current model, turn id, transcript path, workdir cwd, and raw output', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-payload-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    const preLog = join(dir, 'pre.jsonl')
    const postLog = join(dir, 'post.jsonl')
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        PreToolUse: [{
          matcher: 'Bash',
          hooks: [{ type: 'command', command: `cat >> ${JSON.stringify(preLog)}; echo >> ${JSON.stringify(preLog)}; printf '{}'` }],
        }],
        PostToolUse: [{
          matcher: 'Bash',
          hooks: [{ type: 'command', command: `cat >> ${JSON.stringify(postLog)}; echo >> ${JSON.stringify(postLog)}; printf '{}'` }],
        }],
      },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const transcriptPath = join(dir, 'sessions', 'sess-payload.jsonl')
    const transcriptBySession = new Map([['sess-payload', transcriptPath]])
    let approvalPolicy = 'never'
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      workingDirectory: { async ensure() { return dir } },
      get(name) {
        if (name === 'approval') return { effectivePolicy: () => approvalPolicy }
        if (name === 'sessionPersistence') {
          return { stat: async (id) => ({ location: { path: transcriptBySession.get(String(id)) } }) }
        }
        return undefined
      },
    }
    registerHooks(ctx, { model: 'fallback-model', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    const session = {
      id: 'sess-payload',
      header: { cwd: dir },
      snapshotEvents: () => [{ type: 'turn/start', data: { turn: 4 } }],
      requestContext: () => ({ model: 'gpt-5.5-current' }),
    }
    const agent = { id: 'agent-payload', session, model: { current: () => ({ model: 'gpt-5.5-current' }) }, inject() {}, steer() {} }
    const pre = await listeners.get('tools/pre-execute')(
      { name: 'exec_command', arguments: { cmd: 'pwd', workdir: 'sub' }, callId: 'call-1', agent, signal: undefined },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(pre.kind, 'allow')
    const prePayload = JSON.parse((await readFile(preLog, 'utf8')).trim().split('\n').at(-1))
    const expectedTurnId = hookTurnUuid('sess-payload', 4)
    assert.equal(prePayload.permission_mode, 'bypassPermissions')
    assert.equal(prePayload.model, 'gpt-5.5-current')
    assert.equal(prePayload.turn_id, expectedTurnId)
    assert.match(
      prePayload.transcript_path,
      new RegExp(`${join(dir, 'outputs', 'sess-payload', 'sessions').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/\\d{4}/\\d{2}/\\d{2}/rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-sess-payload\\.jsonl$`),
    )
    assert.notEqual(prePayload.transcript_path, transcriptPath)
    assert.equal(existsSync(prePayload.transcript_path), true)
    assert.equal((await stat(prePayload.transcript_path)).mode & 0o777, 0o600)
    const preRollout = (await readFile(prePayload.transcript_path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(preRollout[0].type, 'session_meta')
    assert.equal(preRollout[0].payload.id, 'sess-payload')
    assert.equal(preRollout[0].payload.cwd, dir)
    assert.equal(preRollout.find((entry) => entry.type === 'turn_context').payload.turn_id, expectedTurnId)
    assert.equal(preRollout.some((entry) => entry.type === 'response_item' && entry.payload.role === 'user'), true)
    assert.equal(prePayload.cwd, join(dir, 'sub'))
    assert.equal(prePayload.tool_use_id, 'call-1')
    assert.deepEqual(prePayload.tool_input, { command: 'pwd' })
    approvalPolicy = 'ask'
    await listeners.get('tools/pre-execute')(
      { name: 'exec_command', arguments: { cmd: 'pwd', workdir: 'sub' }, callId: 'call-2', agent, signal: undefined },
      async () => ({ kind: 'allow' }),
    )
    const secondPre = JSON.parse((await readFile(preLog, 'utf8')).trim().split('\n').at(-1))
    assert.equal(secondPre.permission_mode, 'default')

    const formatted = 'Chunk ID: abc123\nWall time: 0.1234 seconds\nProcess exited with code 0\nOriginal token count: 2\nOutput:\nRAW-OUT\n'
    const post = await listeners.get('tools/post-execute')(
      { name: 'exec_command', arguments: { cmd: 'pwd', workdir: 'sub' }, callId: 'call-1', agent, signal: undefined },
      { isError: false, content: [{ type: 'text', text: formatted }] },
      async () => ({ kind: 'accept' }),
    )
    assert.equal(post.kind, 'accept')
    const postPayload = JSON.parse((await readFile(postLog, 'utf8')).trim().split('\n').at(-1))
    assert.equal(postPayload.tool_response, 'RAW-OUT\n')
    assert.equal(postPayload.cwd, join(dir, 'sub'))
    assert.equal(postPayload.permission_mode, 'default')
    assert.equal(postPayload.turn_id, expectedTurnId)
    assert.equal(postPayload.transcript_path, prePayload.transcript_path)
    assert.equal(postPayload.tool_use_id, 'call-1')

    const running = 'Chunk ID: def456\nWall time: 0.1234 seconds\nProcess running with session ID 42\nOriginal token count: 2\nOutput:\nrun\n'
    await listeners.get('tools/post-execute')(
      { name: 'exec_command', arguments: { cmd: 'sleep 1', workdir: 'sub' }, callId: 'call-running', agent, signal: undefined },
      { isError: false, content: [{ type: 'text', text: running }] },
      async () => ({ kind: 'accept' }),
    )
    const runningPayload = JSON.parse((await readFile(postLog, 'utf8')).trim().split('\n').at(-1))
    assert.equal(runningPayload.tool_response, running)
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('SubagentStart continue:false stays non-blocking and SubagentStart/Stop use Codex payload fields', async () => {
  const { runSubagentStartHook } = await import('../src/hooks.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-sub-fields-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    const log = join(dir, 'subagent.jsonl')
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        SubagentStart: [{
          matcher: 'default',
          hooks: [{
            type: 'command',
            command: `cat >> ${JSON.stringify(log)}; echo >> ${JSON.stringify(log)}; printf '{"continue":false,"stopReason":"skip child","hookSpecificOutput":{"hookEventName":"SubagentStart","additionalContext":"child context"}}'`,
          }],
        }],
        SubagentStop: [{
          matcher: 'default',
          hooks: [{
            type: 'command',
            command: `cat >> ${JSON.stringify(log)}; echo >> ${JSON.stringify(log)}; printf '{}'`,
          }],
        }],
      },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const rootTranscript = join(dir, 'sessions', 'root-session.jsonl')
    const childTranscript = join(dir, 'sessions', 'child-session.jsonl')
    const transcriptBySession = new Map([['root-session', rootTranscript], ['child-session', childTranscript]])
    const headers = new Map([
      ['root-session', { id: 'root-session', cwd: dir }],
      ['child-session', { id: 'child-session', parentSession: 'root-session', origin: 'subagent', cwd: dir }],
    ])
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      workingDirectory: { async ensure() { return dir } },
      get(name) {
        if (name === 'sessions') {
          return {
            get: (id) => (headers.has(String(id)) ? { id, header: headers.get(String(id)) } : undefined),
          }
        }
        if (name === 'sessionPersistence') {
          return { stat: async (id) => ({ location: { path: transcriptBySession.get(String(id)) } }) }
        }
        if (name === 'approval') return { effectivePolicy: () => 'ask' }
        return undefined
      },
    }
    registerHooks(ctx, { model: 'fallback-model', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    const parent = {
      id: 'root-session',
      session: {
        id: 'root-session',
        header: { id: 'root-session', cwd: dir },
        snapshotEvents: () => [{ type: 'turn/start', data: { turn: 2 } }],
        requestContext: () => ({ model: 'gpt-5.5-parent' }),
      },
      model: { current: () => ({ model: 'gpt-5.5-parent' }) },
      inject() {},
      steer() {},
    }
    const started = await runSubagentStartHook(ctx, parent, 'child-session', dir, undefined, {
      model: 'fallback-model',
      bypassHookTrust: true,
      hookOutputDir: join(dir, 'outputs'),
    })
    assert.equal(started.outcome.stop, false)
    assert.equal(started.outcome.decision, undefined)
    assert.ok(started.context)
    assert.equal(started.context.content[0].text, 'child context')
    const startPayload = JSON.parse((await readFile(log, 'utf8')).trim().split('\n')[0])
    assert.equal(startPayload.hook_event_name, 'SubagentStart')
    assert.equal(startPayload.session_id, 'root-session')
    assert.equal(startPayload.agent_id, 'child-session')
    assert.equal(startPayload.agent_type, 'default')
    assert.equal(startPayload.cwd, dir)
    assert.equal(startPayload.permission_mode, 'default')
    assert.equal(startPayload.turn_id, hookTurnUuid('child-session', 1))
    assert.match(startPayload.transcript_path, /outputs[/\\]child-session[/\\]sessions[/\\]\d{4}[/\\]\d{2}[/\\]\d{2}[/\\]rollout-.*-child-session\.jsonl$/)
    assert.equal(existsSync(startPayload.transcript_path), true)
    const startRollout = (await readFile(startPayload.transcript_path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(startRollout[0].type, 'session_meta')
    assert.equal(startRollout[0].payload.id, 'child-session')
    assert.equal(startRollout[0].payload.cwd, dir)

    const child = {
      id: 'child-session',
      session: {
        id: 'child-session',
        header: headers.get('child-session'),
        snapshotEvents: () => [
          { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'partial work' }] } } },
        ],
        requestContext: () => ({ model: 'gpt-5.5-child' }),
      },
      model: { current: () => ({ model: 'gpt-5.5-child' }) },
      inject(message) { this.injected = message },
      steer() {},
    }
    const preStep = await listeners.get('agent/pre-step')(
      { agent: child, messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'work' }] }], signal: undefined },
      async () => ({ kind: 'enter', messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'work' }] }] }),
    )
    assert.equal(preStep.kind, 'enter')
    assert.equal(preStep.messages.at(-1).content[0].text, 'child context')

    await listeners.get('agent/turn-stopping')({ agent: child, turn: 2, signal: undefined })
    const lines = (await readFile(log, 'utf8')).trim().split('\n')
    const stopPayload = JSON.parse(lines.at(-1))
    assert.equal(stopPayload.hook_event_name, 'SubagentStop')
    assert.equal(stopPayload.session_id, 'root-session')
    assert.equal(stopPayload.agent_id, 'child-session')
    assert.equal(stopPayload.agent_type, 'default')
    assert.equal(stopPayload.turn_id, hookTurnUuid('child-session', 2))
    assert.match(stopPayload.transcript_path, /outputs[/\\]root-session[/\\]sessions[/\\].*rollout-.*-root-session\.jsonl$/)
    assert.match(stopPayload.agent_transcript_path, /outputs[/\\]child-session[/\\]sessions[/\\].*rollout-.*-child-session\.jsonl$/)
    assert.equal(existsSync(stopPayload.transcript_path), true)
    assert.equal(existsSync(stopPayload.agent_transcript_path), true)
    const agentRollout = (await readFile(stopPayload.agent_transcript_path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    const childAssistant = agentRollout.find((entry) => entry.type === 'response_item' && entry.payload.type === 'message' && entry.payload.role === 'assistant')
    assert.equal(childAssistant?.payload.content?.[0]?.text, 'partial work')
    const rootRollout = (await readFile(stopPayload.transcript_path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(rootRollout[0].payload.id, 'root-session')
    assert.equal(stopPayload.last_assistant_message, 'partial work')
    assert.equal(stopPayload.permission_mode, 'default')
    assert.equal(stopPayload.model, 'gpt-5.5-child')
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('async hook systemMessage stays out of model-visible hook context', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-async-warning-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        SessionStart: [{
          hooks: [{
            type: 'command',
            async: true,
            command: `node -e "setTimeout(() => console.log(JSON.stringify({systemMessage:'async warning',hookSpecificOutput:{hookEventName:'SessionStart',additionalContext:'async context'}})), 20)"`,
          }],
        }],
      },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      workingDirectory: { async ensure() { return dir } },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    const events = []
    const agent = {
      id: 'a-async-warning',
      session: { id: 's-async-warning', header: {}, append(type, data) { events.push({ type, data }) } },
      inject() {},
      steer() {},
    }
    await listeners.get('agent/created')({ agent, source: 'startup', signal: undefined })
    await waitForCondition(
      () => events.some((event) => event.type === 'hook/result'),
      { timeoutMs: 15_000, message: 'async hook did not complete' },
    )
    const messages = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }]
    const result = await listeners.get('agent/pre-step')({ agent, messages, signal: undefined }, async () => ({ kind: 'enter', messages }))
    const context = result.messages.find((message) => message.source?.kind === 'codex-hook')
    assert.ok(context)
    assert.match(context.content[0].text, /async context/)
    assert.doesNotMatch(context.content[0].text, /async warning/)
    const resultEvent = events.find((event) => event.type === 'hook/result')
    assert.equal(resultEvent.data.warning, 'async warning')
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('PostToolUse continue:false uses reason, stopReason, and Codex fallback wording', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-post-stop-'))
  try {
    const run = async (command) => {
      const config = parseHooksConfig({
        hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }] },
      })
      return runHookEvent(config, 'PostToolUse', { hook_event_name: 'PostToolUse' }, { cwd: dir, matcherInput: 'Bash' })
    }
    const withReason = await run(`printf '{"continue":false,"stopReason":"STOP-REASON","reason":"REASON"}'`)
    assert.equal(withReason.stop, true)
    assert.equal(withReason.reason, 'REASON')
    const withStopReason = await run(`printf '{"continue":false,"stopReason":"STOP-REASON"}'`)
    assert.equal(withStopReason.stop, true)
    assert.equal(withStopReason.reason, 'STOP-REASON')
    const bare = await run(`printf '{"continue":false}'`)
    assert.equal(bare.stop, true)
    assert.equal(bare.reason, 'PostToolUse hook stopped execution')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('compaction hooks use trigger matcher and omit permission_mode from stdin', async () => {
  const { runCompactionHook } = await import('../src/hooks.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-compact-payload-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    const log = join(dir, 'compact.jsonl')
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        PreCompact: [{
          matcher: 'manual',
          hooks: [{ type: 'command', command: `cat >> ${JSON.stringify(log)}; echo >> ${JSON.stringify(log)}; printf '{}'` }],
        }],
        PostCompact: [{
          hooks: [{ type: 'command', command: `cat >> ${JSON.stringify(log)}; echo >> ${JSON.stringify(log)}; printf '{}'` }],
        }],
      },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const agent = {
      id: 'a-compact',
      session: {
        id: 'sess-compact',
        header: { cwd: dir },
        snapshotEvents: () => [{ type: 'turn/start', data: { turn: 3 } }],
        requestContext: () => ({ model: 'gpt-5.5-compact' }),
      },
      model: { current: () => ({ model: 'gpt-5.5-compact' }) },
      inject() {},
      steer() {},
    }
    const auto = await runCompactionHook(agent, 'PreCompact', 'auto', { cwd: dir, bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    assert.equal(auto.results.length, 0)
    const manual = await runCompactionHook(agent, 'PreCompact', 'manual', { cwd: dir, bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    assert.equal(manual.results.length, 1)
    const post = await runCompactionHook(agent, 'PostCompact', 'auto', { cwd: dir, bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    assert.equal(post.results.length, 1)
    const lines = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(lines.length, 2)
    assert.equal(lines[0].hook_event_name, 'PreCompact')
    assert.equal(lines[0].trigger, 'manual')
    assert.equal(lines[0].turn_id, hookTurnUuid('sess-compact', 3))
    assert.equal(lines[0].model, 'gpt-5.5-compact')
    assert.equal(Object.hasOwn(lines[0], 'permission_mode'), false)
    assert.equal(lines[1].hook_event_name, 'PostCompact')
    assert.equal(lines[1].trigger, 'auto')
    assert.equal(Object.hasOwn(lines[1], 'permission_mode'), false)
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('PreToolUse updatedInput covers view_image/generic tools and preserves environment selectors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-updated-generic-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    const listenersFor = (homeDir) => {
      const listeners = new Map()
      const ctx = {
        on(event, handler) { listeners.set(event, handler) },
        workingDirectory: { async ensure() { return dir } },
      }
      registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
      return listeners
    }
    process.env.CODEX_HOME = home
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        PreToolUse: [{
          hooks: [{ type: 'command', command: `printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","updatedInput":{"path":"image.png"}}}'` }],
        }],
      },
    }), 'utf8')
    let listeners = listenersFor(home)
    const agent = { id: 'a', session: { id: 'sess', header: {} }, inject() {}, steer() {} }
    const view = await listeners.get('tools/pre-execute')(
      { name: 'view_image', arguments: { path: 'other.png' }, callId: 'call-view', agent, signal: undefined },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(view.kind, 'allow')
    assert.deepEqual(consumeHookInputRewrite('call-view', 'sess'), { path: 'image.png' })

    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        PreToolUse: [{
          hooks: [{ type: 'command', command: `printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","updatedInput":{"foo":"bar","environment_id":"same"}}}'` }],
        }],
      },
    }), 'utf8')
    listeners = listenersFor(home)
    const generic = await listeners.get('tools/pre-execute')(
      { name: 'custom_tool', arguments: { foo: 'old', environment_id: 'same' }, callId: 'call-generic', agent, signal: undefined },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(generic.kind, 'allow')
    assert.deepEqual(consumeHookInputRewrite('call-generic', 'sess'), { foo: 'bar', environment_id: 'same' })

    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        PreToolUse: [{
          hooks: [{ type: 'command', command: `printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","updatedInput":{"foo":"bar","environment_id":"other"}}}'` }],
        }],
      },
    }), 'utf8')
    listeners = listenersFor(home)
    const denied = await listeners.get('tools/pre-execute')(
      { name: 'custom_tool', arguments: { foo: 'old', environment_id: 'same' }, callId: 'call-generic-2', agent, signal: undefined },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(denied.kind, 'deny')
    assert.match(denied.reason, /cannot change the tool environment/)
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('hooks trust gating matches official bypass/trusted_hash semantics', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-trust-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: `printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"TRUSTED-CTX"}}'` }] }],
      },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const cwd = join(dir, 'workspace')
    await mkdir(cwd)
    const trusted = loadHooksConfig(cwd, { bypassHookTrust: true })
    const hook = trusted.SessionStart[0].hooks[0]
    assert.match(hook.key, /^file:.*:session_start:0:0$/)
    assert.match(hook.hash, /^sha256:[0-9a-f]{64}$/)
    assert.deepEqual(loadHooksConfig(cwd, { bypassHookTrust: false }), {})
    assert.equal(
      loadHooksConfig(cwd, { bypassHookTrust: false, hookStates: { [hook.key]: { trustedHash: hook.hash } } }).SessionStart?.[0]?.hooks?.[0]?.command,
      hook.command,
    )
    assert.deepEqual(loadHooksConfig(cwd, {
      bypassHookTrust: false,
      hookStates: { [hook.key]: { enabled: false, trustedHash: hook.hash } },
    }), {})

    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      workingDirectory: { async ensure() { return cwd } },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: false, hookOutputDir: join(dir, 'outputs') })
    const injected = []
    const agent = { id: 'a-trust', session: { id: 's-trust', header: {} }, inject(message) { injected.push(message) } }
    await listeners.get('agent/created')({ agent, source: 'startup', signal: undefined })
    assert.equal(injected.length, 0)
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('registerHooks enforces trusted hookStates for SessionStart context and PreToolUse rewrites', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-trusted-state-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: `printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"TRUSTED-STATE-CTX"}}'` }] }],
        PreToolUse: [{
          matcher: 'Bash',
          hooks: [{ type: 'command', command: `printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","updatedInput":{"command":"printf TRUSTED"}}}'` }],
        }],
      },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const cwd = join(dir, 'workspace')
    await mkdir(cwd)
    const loaded = loadHooksConfig(cwd, { bypassHookTrust: true })
    const sessionHook = loaded.SessionStart[0].hooks[0]
    const preHook = loaded.PreToolUse[0].hooks[0]
    const register = (hookStates) => {
      const listeners = new Map()
      registerHooks({
        on(event, handler) { listeners.set(event, handler) },
        workingDirectory: { async ensure() { return cwd } },
      }, { model: 'gpt-5.5', bypassHookTrust: false, hookStates, hookOutputDir: join(dir, 'outputs') })
      return listeners
    }

    const injected = []
    const listeners = register({
      [sessionHook.key]: { trustedHash: sessionHook.hash },
      [preHook.key]: preHook.hash,
    })
    const agent = { id: 'a-trusted', session: { id: 's-trusted', header: {} }, inject(message) { injected.push(message) } }
    await listeners.get('agent/created')({ agent, source: 'startup', signal: undefined })
    assert.equal(injected.length, 1)
    assert.equal(injected[0].content[0].text, 'TRUSTED-STATE-CTX')
    const allowed = await listeners.get('tools/pre-execute')(
      { name: 'exec_command', arguments: { cmd: 'printf UNTRUSTED' }, callId: 'call-trusted', agent, signal: undefined },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(allowed.kind, 'allow')
    assert.deepEqual(consumeHookInputRewrite('call-trusted', 's-trusted'), { cmd: 'printf TRUSTED' })

    for (const [label, hookStates] of [
      ['stale hash', {
        [sessionHook.key]: { trustedHash: 'sha256:stale' },
        [preHook.key]: { trustedHash: 'sha256:stale' },
      }],
      ['disabled', {
        [sessionHook.key]: { enabled: false, trustedHash: sessionHook.hash },
        [preHook.key]: { enabled: false, trustedHash: preHook.hash },
      }],
    ]) {
      const blockedInjected = []
      const other = register(hookStates)
      const otherAgent = { id: `a-${label}`, session: { id: `s-${label}`, header: {} }, inject(message) { blockedInjected.push(message) } }
      await other.get('agent/created')({ agent: otherAgent, source: 'startup', signal: undefined })
      assert.equal(blockedInjected.length, 0, `${label}: untrusted SessionStart must not inject`)
      const outcome = await other.get('tools/pre-execute')(
        { name: 'exec_command', arguments: { cmd: 'printf UNTRUSTED' }, callId: `call-${label}`, agent: otherAgent, signal: undefined },
        async () => ({ kind: 'allow' }),
      )
      assert.equal(outcome.kind, 'allow', `${label}: untrusted PreToolUse must not deny`)
      assert.equal(consumeHookInputRewrite(`call-${label}`, `s-${label}`), undefined, `${label}: untrusted PreToolUse must not rewrite`)
    }
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

function shellQuote(value) {
  return `"${String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

function nodeScriptCommand(scriptPath, ...args) {
  return [shellQuote(process.execPath), shellQuote(scriptPath), ...args.map(shellQuote)].join(' ')
}

async function writeHookHome(dir, hooks, files = {}) {
  const home = join(dir, 'home')
  await mkdir(home, { recursive: true })
  for (const [relativePath, content] of Object.entries(files)) {
    const target = join(home, relativePath)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, content, 'utf8')
  }
  await writeFile(join(home, 'hooks.json'), JSON.stringify({ hooks }, null, 2), 'utf8')
  return home
}

async function readJsonl(path) {
  const raw = await readFile(path, 'utf8')
  return raw.split('\n').filter((line) => line.length > 0).map((line) => JSON.parse(line))
}

test('hooks.json parser accepts mcp_tool handlers, skips prompt/agent handlers, and fails closed on invalid mcp_tool config', () => {
  const parsed = parseHooksConfig({
    hooks: {
      UserPromptSubmit: [{
        hooks: [
          {
            type: 'mcp_tool',
            server: 'hookmock',
            tool: 'hook',
            input: { output: '${prompt}' },
            timeout: 5,
            onFailure: 'block',
            includeWorkspaceRoots: true,
            additionalContextLimit: 100,
            statusMessage: 'running mcp hook',
          },
          { type: 'prompt' },
          { type: 'agent' },
        ],
      }],
    },
  })
  assert.equal(parsed.UserPromptSubmit.length, 1)
  assert.equal(parsed.UserPromptSubmit[0].hooks.length, 1)
  const hook = parsed.UserPromptSubmit[0].hooks[0]
  assert.equal(hook.type, 'mcp_tool')
  assert.equal(hook.server, 'hookmock')
  assert.equal(hook.tool, 'hook')
  assert.deepEqual(hook.input, { output: '${prompt}' })
  assert.equal(hook.timeoutSec, 5)
  assert.equal(hook.async, false)
  assert.equal(hook.onFailure, 'block')
  assert.equal(hook.includeWorkspaceRoots, true)
  assert.equal(hook.additionalContextLimit, 100)
  assert.equal(hook.statusMessage, 'running mcp hook')
  for (const bad of [
    { type: 'mcp_tool', server: '', tool: 'hook' },
    { type: 'mcp_tool', server: 'hookmock', tool: '' },
    { type: 'mcp_tool', server: 'hookmock', tool: 'hook', input: [] },
    { type: 'mcp_tool', server: 'hookmock', tool: 'hook', async: true },
    { type: 'mcp_tool', server: 'hookmock', tool: 'hook', timeout: -1 },
  ]) {
    assert.deepEqual(parseHooksConfig({ hooks: { PreToolUse: [{ hooks: [bad] }] } }), {})
  }
})

test('mcp_tool handlers participate in trusted hookStates hash gating', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-mcp-trust-'))
  const previous = process.env.CODEX_HOME
  try {
    process.env.CODEX_HOME = await writeHookHome(dir, {
      UserPromptSubmit: [{
        hooks: [{ type: 'mcp_tool', server: 'srv', tool: 'hook', input: { output: '${prompt}' } }],
      }],
    })
    assert.deepEqual(loadHooksConfig(dir, { bypassHookTrust: false, hookStates: {} }), {})
    const bypassed = loadHooksConfig(dir, { bypassHookTrust: true })
    const hook = bypassed.UserPromptSubmit[0].hooks[0]
    assert.equal(hook.type, 'mcp_tool')
    assert.match(hook.hash, /^sha256:/)
    const trusted = loadHooksConfig(dir, {
      bypassHookTrust: false,
      hookStates: { [hook.key]: { trustedHash: hook.hash } },
    })
    assert.equal(trusted.UserPromptSubmit[0].hooks[0].server, 'srv')
    assert.deepEqual(loadHooksConfig(dir, {
      bypassHookTrust: false,
      hookStates: { [hook.key]: { trustedHash: 'sha256:stale' } },
    }), {})
    assert.deepEqual(loadHooksConfig(dir, {
      bypassHookTrust: false,
      hookStates: { [hook.key]: { enabled: false, trustedHash: hook.hash } },
    }), {})
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('mcp_tool hooks expand ${path} placeholders, call ctx.tools directly, and surface MCP errors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-mcp-'))
  try {
    const calls = []
    const execCalls = []
    const tool = {
      name: 'mcp__srv__hook',
      async execute(args, exec) {
        execCalls.push({ args, exec })
        return {
          content: [{ type: 'text', text: args.output }],
          structuredContent: { price: 7 },
          isError: false,
        }
      },
    }
    const agent = { id: 'agent-mcp', session: { id: 'sess-mcp' } }
    const ctx = {
      tools: {
        get(name, requestedAgent) {
          calls.push({ name, requestedAgent })
          return name === 'mcp__srv__hook' ? tool : undefined
        },
      },
    }
    const payload = {
      hook_event_name: 'UserPromptSubmit',
      prompt: 'hello world',
      tool_input: { command: 'ls -la' },
    }
    const config = parseHooksConfig({
      hooks: {
        UserPromptSubmit: [{
          hooks: [{
            type: 'mcp_tool',
            server: 'srv',
            tool: 'hook',
            input: {
              output: '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"MCP ${prompt}"}}',
              whole: '${prompt}',
              embedded: 'x ${tool_input.command}',
              object: '${tool_input}',
              list: ['${prompt}'],
            },
          }],
        }],
      },
    })
    const outcome = await runHookEvent(config, 'UserPromptSubmit', payload, { cwd: dir, ctx, agent })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].name, 'mcp__srv__hook')
    assert.equal(calls[0].requestedAgent, agent)
    assert.equal(execCalls[0].exec.agent, agent)
    assert.equal(execCalls[0].args.output, '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"MCP hello world"}}')
    assert.equal(execCalls[0].args.whole, 'hello world')
    assert.equal(execCalls[0].args.embedded, 'x ls -la')
    assert.deepEqual(execCalls[0].args.object, { command: 'ls -la' })
    assert.deepEqual(execCalls[0].args.list, ['hello world'])
    assert.equal(outcome.results[0].parsed.invalidReason, undefined)
    assert.deepEqual(outcome.results[0].result.structuredContent, { price: 7 })
    assert.equal(outcome.additionalContexts.length, 1)
    assert.equal(outcome.additionalContexts[0], 'MCP hello world')

    const unavailable = parseHooksConfig({
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: 'mcp_tool', server: 'missing', tool: 'hook', input: {} }] }],
      },
    })
    const unavailableOutcome = await runHookEvent(unavailable, 'UserPromptSubmit', payload, { cwd: dir, ctx, agent })
    assert.match(unavailableOutcome.results[0].parsed.invalidReason, /MCP hook tool "missing\/hook" is unavailable/)

    const failingCtx = {
      tools: {
        get() {
          return { execute: async () => ({ content: [{ type: 'text', text: 'mcp failed' }], isError: true }) }
        },
      },
    }
    const failingConfig = parseHooksConfig({
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: 'mcp_tool', server: 'srv', tool: 'hook', input: {}, onFailure: 'block' }] }],
      },
    })
    const failingOutcome = await runHookEvent(failingConfig, 'UserPromptSubmit', payload, { cwd: dir, ctx: failingCtx, agent })
    assert.equal(failingOutcome.results[0].parsed.invalidReason, 'MCP tool returned an error: mcp failed')
    assert.equal(failingOutcome.decision, 'deny')
    assert.match(failingOutcome.reason, /UserPromptSubmit hook failed/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('PreModelRequest/PostModelRequest hooks are observers: payloads match Codex and control output is ignored', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-model-'))
  const previous = process.env.CODEX_HOME
  try {
    const log = join(dir, 'model-log.jsonl')
    const script = `import { appendFileSync, readFileSync } from 'node:fs'
const [logPath] = process.argv.slice(2)
const payload = JSON.parse(readFileSync(0, 'utf8'))
appendFileSync(logPath, JSON.stringify(payload) + String.fromCharCode(10))
process.stdout.write(JSON.stringify({
  continue: false,
  decision: 'block',
  reason: 'IGNORED-CONTROL',
  hookSpecificOutput: { hookEventName: payload.hook_event_name, additionalContext: 'SHOULD-NOT-APPEAR' },
}))
`
    const scriptPath = join(dir, 'model-hook.mjs')
    await writeFile(scriptPath, script, 'utf8')
    const command = nodeScriptCommand(scriptPath, log)
    process.env.CODEX_HOME = await writeHookHome(dir, {
      PreModelRequest: [{ hooks: [{ type: 'command', command }] }],
      PostModelRequest: [{ hooks: [{ type: 'command', command }] }],
    })
    const base = {
      kind: 'sampling',
      requestId: 'req-1',
      attemptNumber: 1,
      sessionId: 'sess-1',
      threadId: 'thread-1',
      turnId: 'turn-1',
      cwd: dir,
      transcriptPath: null,
      model: 'gpt-5.5',
    }
    const pre = await runModelRequestHook({}, { ...base, event: 'PreModelRequest' }, { enabled: true, bypassHookTrust: true, cwd: dir })
    assert.equal(pre.decision, undefined)
    assert.equal(pre.stop, false)
    assert.equal(pre.invalidReason, undefined)
    assert.deepEqual(pre.additionalContexts, [])
    const post = await runModelRequestHook({}, {
      ...base,
      event: 'PostModelRequest',
      status: 'completed',
      error: null,
      tokenUsage: {
        input_tokens: 10,
        cached_input_tokens: 0,
        cache_write_input_tokens: 0,
        output_tokens: 2,
        reasoning_output_tokens: 0,
        total_tokens: 12,
      },
      responseId: 'resp_1',
    }, { enabled: true, bypassHookTrust: true, cwd: dir })
    assert.equal(post.decision, undefined)
    assert.equal(post.stop, false)
    assert.equal(post.invalidReason, undefined)
    assert.deepEqual(post.additionalContexts, [])
    const entries = await readJsonl(log)
    assert.equal(entries.length, 2)
    assert.deepEqual(Object.keys(entries[0]), [
      'kind', 'request_id', 'attempt_number', 'session_id', 'thread_id', 'turn_id',
      'cwd', 'transcript_path', 'model', 'hook_event_name',
    ])
    assert.deepEqual(Object.keys(entries[1]), [
      'kind', 'request_id', 'attempt_number', 'session_id', 'thread_id', 'turn_id',
      'cwd', 'transcript_path', 'model', 'hook_event_name', 'status', 'error', 'token_usage', 'response_id',
    ])
    assert.equal(entries[0].hook_event_name, 'PreModelRequest')
    assert.equal(entries[1].hook_event_name, 'PostModelRequest')
    assert.equal(entries[1].status, 'completed')
    assert.equal(entries[1].error, null)
    assert.equal(entries[1].response_id, 'resp_1')
    assert.equal(entries[1].token_usage.total_tokens, 12)

    // A failing observer is recorded but still cannot veto the model request.
    const failCommand = nodeScriptCommand(join(dir, 'missing-script.mjs'))
    process.env.CODEX_HOME = await writeHookHome(join(dir, 'fail-home'), {
      PostModelRequest: [{ hooks: [{ type: 'command', command: failCommand }] }],
    })
    const failed = await runModelRequestHook({}, { ...base, event: 'PostModelRequest', status: 'failed', error: 'boom' }, { enabled: true, bypassHookTrust: true, cwd: dir })
    assert.equal(failed.decision, undefined)
    assert.equal(failed.stop, false)
    assert.ok(failed.results[0].parsed.invalidReason)
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('PermissionRequest output parsing accepts allow/deny and fails closed on unsupported decisions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-perm-parse-'))
  const previous = process.env.CODEX_HOME
  try {
    const script = `import { readFileSync } from 'node:fs'
const mode = process.argv[2]
if (mode === 'exit2stderr') { process.stderr.write('exit2 reason'); process.exit(2) }
if (mode === 'exit2nostderr') process.exit(2)
const outputs = {
  allow: { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } },
  deny: { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'PERM DENIED: nope' } } },
  denymsgless: { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny' } } },
  updated: { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: { command: 'x' } } } },
  perms: { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedPermissions: [] } } },
  interrupt: { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', interrupt: true } } },
  continue: { continue: false, hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } },
  stopreason: { stopReason: 'x', hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } },
  suppress: { suppressOutput: true, hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } },
  empty: {},
  plain: 'hello',
  interruptextra: { systemMessage: 'WARN', continue: false },
  interruptok: { systemMessage: 'WARN' },
  pretoolask: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' } },
  postmcp: { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedMCPToolOutput: {} } },
}
const output = outputs[mode]
process.stdout.write(typeof output === 'string' ? output : JSON.stringify(output))
`
    const scriptPath = join(dir, 'hook.mjs')
    await writeFile(scriptPath, script, 'utf8')
    process.env.CODEX_HOME = await writeHookHome(join(dir, 'empty-home'), {})
    // Interrupt hooks default to a 1 s timeout (official Codex caps them at
    // 3 s). Spawning Node can exceed 1 s on a loaded host, so the Interrupt
    // output-parsing cases use shell-builtin one-liners and the maximum
    // explicit budget; otherwise a slow Node startup is reported as
    // "hook timed out" instead of exercising the parser.
    const fastInterruptCommands = process.platform === 'win32'
      ? {}
      : {
          plain: 'printf hello',
          interruptextra: `printf '{"systemMessage":"WARN","continue":false}'`,
          interruptok: `printf '{"systemMessage":"WARN"}'`,
        }
    const interruptCommand = (mode) => fastInterruptCommands[mode] ?? nodeScriptCommand(scriptPath, mode)
    const runPermission = async (mode, event = 'PermissionRequest') => {
      const command = event === 'Interrupt' ? interruptCommand(mode) : nodeScriptCommand(scriptPath, mode)
      const config = parseHooksConfig({
        hooks: {
          [event]: [{
            hooks: [{
              type: 'command',
              command,
              ...(event === 'Interrupt' ? { timeout: 3 } : {}),
            }],
          }],
        },
      })
      return runHookEvent(config, event, { hook_event_name: event, tool_name: 'Bash', tool_input: { command: 'ls' } }, { cwd: dir })
    }
    assert.equal((await runPermission('allow')).decision, 'allow')
    const denied = await runPermission('deny')
    assert.equal(denied.decision, 'deny')
    assert.equal(denied.reason, 'PERM DENIED: nope')
    assert.equal((await runPermission('denymsgless')).reason, 'PermissionRequest hook denied approval')
    const exit2 = await runPermission('exit2stderr')
    assert.equal(exit2.decision, 'deny')
    assert.equal(exit2.reason, 'exit2 reason')
    const exit2NoStderr = await runPermission('exit2nostderr')
    assert.equal(exit2NoStderr.decision, undefined)
    assert.equal(exit2NoStderr.results[0].parsed.invalidReason, 'PermissionRequest hook exited with code 2 but did not write a denial reason to stderr')
    assert.equal((await runPermission('updated')).results[0].parsed.invalidReason, 'PermissionRequest hook returned unsupported updatedInput')
    assert.equal((await runPermission('perms')).results[0].parsed.invalidReason, 'PermissionRequest hook returned unsupported updatedPermissions')
    assert.equal((await runPermission('interrupt')).results[0].parsed.invalidReason, 'PermissionRequest hook returned unsupported interrupt:true')
    assert.equal((await runPermission('continue')).results[0].parsed.invalidReason, 'PermissionRequest hook returned unsupported continue:false')
    assert.equal((await runPermission('stopreason')).results[0].parsed.invalidReason, 'PermissionRequest hook returned unsupported stopReason')
    assert.equal((await runPermission('suppress')).results[0].parsed.invalidReason, 'PermissionRequest hook returned unsupported suppressOutput')
    const empty = await runPermission('empty')
    assert.equal(empty.decision, undefined)
    assert.equal(empty.results[0].parsed.invalidReason, undefined)

    const allowCommand = nodeScriptCommand(scriptPath, 'allow')
    const denyCommand = nodeScriptCommand(scriptPath, 'deny')
    const multi = parseHooksConfig({
      hooks: {
        PermissionRequest: [{
          hooks: [
            { type: 'command', command: allowCommand },
            { type: 'command', command: denyCommand },
          ],
        }],
      },
    })
    const multiOutcome = await runHookEvent(multi, 'PermissionRequest', { hook_event_name: 'PermissionRequest' }, { cwd: dir })
    assert.equal(multiOutcome.decision, 'deny')
    assert.equal(multiOutcome.reason, 'PERM DENIED: nope')

    const plainInterrupt = await runPermission('plain', 'Interrupt')
    assert.equal(plainInterrupt.results[0].parsed.invalidReason, 'Interrupt hook returned non-JSON stdout')
    const extraInterrupt = await runPermission('interruptextra', 'Interrupt')
    assert.equal(extraInterrupt.results[0].parsed.invalidReason, 'hook returned unsupported field: continue')
    const okInterrupt = await runPermission('interruptok', 'Interrupt')
    assert.equal(okInterrupt.results[0].parsed.invalidReason, undefined)
    assert.equal(okInterrupt.systemMessage, 'WARN')
    const blockingInterrupt = parseHooksConfig({
      hooks: {
        Interrupt: [{
          hooks: [{ type: 'command', command: interruptCommand('plain'), timeout: 3, onFailure: 'block' }],
        }],
      },
    })
    const blockingOutcome = await runHookEvent(blockingInterrupt, 'Interrupt', { hook_event_name: 'Interrupt' }, { cwd: dir })
    assert.equal(blockingOutcome.decision, 'deny')
    assert.match(blockingOutcome.reason, /Interrupt hook failed/)
    assert.equal((await runPermission('pretoolask', 'PreToolUse')).results[0].parsed.invalidReason, 'PreToolUse hook returned unsupported permissionDecision:ask')
    assert.equal((await runPermission('postmcp', 'PostToolUse')).results[0].parsed.invalidReason, 'PostToolUse hook returned unsupported updatedMCPToolOutput')
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('approval/request listener dispatches PermissionRequest hooks with prepend and deny message propagation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-perm-listener-'))
  const previous = process.env.CODEX_HOME
  try {
    const log = join(dir, 'permission-log.jsonl')
    const modePath = join(dir, 'mode.txt')
    await writeFile(modePath, 'allow', 'utf8')
    const script = `import { appendFileSync, readFileSync } from 'node:fs'
const [modePath, logPath] = process.argv.slice(2)
const payload = JSON.parse(readFileSync(0, 'utf8'))
appendFileSync(logPath, JSON.stringify(payload) + String.fromCharCode(10))
const mode = readFileSync(modePath, 'utf8').trim()
if (mode === 'allow') {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } }))
} else if (mode === 'deny') {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'PERM DENIED: nope' } } }))
} else {
  process.stdout.write('{}')
}
`
    const scriptPath = join(dir, 'permission-hook.mjs')
    await writeFile(scriptPath, script, 'utf8')
    const command = nodeScriptCommand(scriptPath, modePath, log)
    process.env.CODEX_HOME = await writeHookHome(dir, {
      PermissionRequest: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }],
    })
    const listeners = new Map()
    const agent = { id: 'agent-perm', session: { id: 'sess-perm', header: { cwd: dir, agentPreset: 'codex' } }, inject() {} }
    const ctx = {
      on(event, handler, opts) { listeners.set(event, { handler, opts }) },
      get(name) {
        if (name === 'agents') return { list: () => [agent], get: (id) => (id === agent.id ? agent : undefined) }
        return undefined
      },
      workingDirectory: { async ensure() { return dir } },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    const approval = listeners.get('approval/request')
    assert.equal(approval.opts?.prepend, true)
    await listeners.get('tools/pre-execute').handler(
      {
        name: 'exec_command',
        arguments: { cmd: 'ls', justification: 'run ls', sandbox_permissions: 'require_escalated' },
        callId: 'call-perm-1',
        agent,
        signal: undefined,
      },
      async () => ({ kind: 'allow' }),
    )
    const allowedRequest = { agent, toolName: 'exec_command', callId: 'call-perm-1', reason: 'escalate' }
    assert.equal(await approval.handler(allowedRequest, async () => 'unavailable'), 'allowed-once')
    const entries = await readJsonl(log)
    assert.equal(entries.length, 1)
    assert.equal(entries[0].hook_event_name, 'PermissionRequest')
    assert.equal(entries[0].tool_name, 'Bash')
    assert.deepEqual(entries[0].tool_input, {
      command: 'ls',
      description: 'run ls',
      sandbox_permissions: 'require_escalated',
    })
    assert.equal(entries[0].permission_mode, 'default')
    assert.equal(Object.hasOwn(entries[0], 'tool_use_id'), false)
    assert.equal(entries[0].session_id, 'sess-perm')

    await writeFile(modePath, 'deny', 'utf8')
    await listeners.get('tools/pre-execute').handler(
      {
        name: 'exec_command',
        arguments: { cmd: 'ls', justification: 'run ls', sandbox_permissions: 'require_escalated' },
        callId: 'call-perm-2',
        agent,
        signal: undefined,
      },
      async () => ({ kind: 'allow' }),
    )
    const deniedRequest = { agent, toolName: 'exec_command', callId: 'call-perm-2', reason: 'escalate' }
    assert.equal(await approval.handler(deniedRequest, async () => 'unavailable'), 'rejected')
    assert.equal(deniedRequest.__codexHookDenied?.message, 'PERM DENIED: nope')

    const { requestToolEscalation } = await import('../src/policy.js')
    const policyCtx = {
      get(name) {
        if (name === 'agents') return ctx.get('agents')
        if (name === 'approval') {
          return { request: (request) => approval.handler(request, async () => 'unavailable') }
        }
        return undefined
      },
      workingDirectory: ctx.workingDirectory,
    }
    await assert.rejects(
      () => requestToolEscalation(
        policyCtx,
        { agent, callId: 'call-perm-3', signal: undefined },
        { mode: 'workspace-write' },
        {
          requestedMode: 'danger-full-access',
          justification: 'run ls',
          toolName: 'exec_command',
          hookToolName: 'Bash',
          hookToolInput: { command: 'ls', description: 'run ls', sandbox_permissions: 'require_escalated' },
          hookCwd: dir,
        },
      ),
      (error) => {
        assert.equal(error.message, 'exec_command failed: CreateProcess { message: "Rejected(\\"PERM DENIED: nope\\")" }')
        return true
      },
    )

    await writeFile(modePath, 'empty', 'utf8')
    const fallback = await approval.handler(
      { agent, toolName: 'exec_command', callId: 'call-perm-4', hookToolName: 'Bash', hookToolInput: { command: 'ls' } },
      async () => 'next-outcome',
    )
    assert.equal(fallback, 'next-outcome')
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('PermissionRequest matches apply_patch through Write/Edit matcher aliases and maps its payload', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-perm-alias-'))
  const previous = process.env.CODEX_HOME
  try {
    const log = join(dir, 'permission-log.jsonl')
    const script = `import { appendFileSync, readFileSync } from 'node:fs'
const [logPath] = process.argv.slice(2)
const payload = JSON.parse(readFileSync(0, 'utf8'))
appendFileSync(logPath, JSON.stringify(payload) + String.fromCharCode(10))
process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } }))
`
    const scriptPath = join(dir, 'permission-hook.mjs')
    await writeFile(scriptPath, script, 'utf8')
    const command = nodeScriptCommand(scriptPath, log)
    process.env.CODEX_HOME = await writeHookHome(dir, {
      PermissionRequest: [{ matcher: 'Write', hooks: [{ type: 'command', command }] }],
    })
    const listeners = new Map()
    const agent = { id: 'agent-patch', session: { id: 'sess-patch', header: { cwd: dir, agentPreset: 'codex' } }, inject() {} }
    const ctx = {
      on(event, handler, opts) { listeners.set(event, { handler, opts }) },
      get(name) {
        if (name === 'agents') return { list: () => [agent], get: (id) => (id === agent.id ? agent : undefined) }
        return undefined
      },
      workingDirectory: { async ensure() { return dir } },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    const patch = '*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch'
    await listeners.get('tools/pre-execute').handler(
      { name: 'apply_patch', arguments: { input: patch }, callId: 'call-patch-1', agent, signal: undefined },
      async () => ({ kind: 'allow' }),
    )
    const result = await listeners.get('approval/request').handler(
      { agent, toolName: 'apply_patch', callId: 'call-patch-1', reason: 'write outside workspace' },
      async () => 'unavailable',
    )
    assert.equal(result, 'allowed-once')
    const entries = await readJsonl(log)
    assert.equal(entries.length, 1)
    assert.equal(entries[0].tool_name, 'apply_patch')
    assert.deepEqual(entries[0].tool_input, { command: patch })
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('Interrupt hook runs on root user turn aborts, skips subagents and non-user aborts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-interrupt-'))
  const previous = process.env.CODEX_HOME
  try {
    const log = join(dir, 'interrupt-log.jsonl')
    const script = `import { appendFileSync, readFileSync } from 'node:fs'
const [logPath] = process.argv.slice(2)
const payload = JSON.parse(readFileSync(0, 'utf8'))
appendFileSync(logPath, JSON.stringify(payload) + String.fromCharCode(10))
process.stdout.write(JSON.stringify({ systemMessage: 'INTERRUPT-WARN' }))
`
    const scriptPath = join(dir, 'interrupt-hook.mjs')
    await writeFile(scriptPath, script, 'utf8')
    // Interrupt hooks default to 1 s and cap at 3 s. Keep the hook spawn out
    // of Node's startup path (and use the maximum explicit budget) so host
    // load cannot turn this payload-mapping check into a timeout failure.
    const command = process.platform === 'win32'
      ? nodeScriptCommand(scriptPath, log)
      : `cat >> ${shellQuote(log)}; printf '\\n' >> ${shellQuote(log)}; printf '{"systemMessage":"INTERRUPT-WARN"}'`
    process.env.CODEX_HOME = await writeHookHome(dir, {
      Interrupt: [{ hooks: [{ type: 'command', command, timeout: 3 }] }],
    })
    const listeners = new Map()
    const turnTime = Date.now() - 1000
    const agent = {
      id: 'agent-int',
      session: {
        id: 'sess-int',
        header: { cwd: dir, agentPreset: 'codex' },
        snapshotEvents: () => [
          { seq: 0, time: turnTime, type: 'turn/start', data: { turn: 2 } },
          { seq: 1, time: Date.now() - 900, type: 'user/message', data: { id: 'u-int', role: 'user', content: [{ type: 'text', text: 'stop me' }] } },
          { seq: 2, time: Date.now() - 800, type: 'assistant/message', data: { message: { id: 'a-int', content: [{ type: 'text', text: 'working' }] } } },
        ],
      },
      inject() {},
    }
    const ctx = {
      on(event, handler, opts) { listeners.set(event, { handler, opts }) },
      get(name) {
        if (name === 'agents') return { list: () => [agent], get: (id) => (id === agent.id ? agent : undefined) }
        return undefined
      },
      workingDirectory: { async ensure() { return dir } },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    const sessionEvent = listeners.get('session/event').handler
    await sessionEvent(agent.session, {
      type: 'turn/end',
      data: { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } },
    })
    const entries = await readJsonl(log)
    assert.equal(entries.length, 1)
    assert.equal(entries[0].hook_event_name, 'Interrupt')
    assert.equal(entries[0].session_id, 'sess-int')
    assert.equal(entries[0].turn_id, hookTurnUuid('sess-int', 2, turnTime))
    assert.equal(entries[0].cwd, dir)
    assert.equal(entries[0].model, 'gpt-5.5')
    assert.equal(entries[0].permission_mode, 'default')
    assert.equal(Object.hasOwn(entries[0], 'last_assistant_message'), false)
    assert.equal(Object.hasOwn(entries[0], 'tool_name'), false)
    assert.equal(existsSync(entries[0].transcript_path), true)
    assert.match(entries[0].transcript_path, /outputs[/\\]sess-int[/\\]sessions[/\\].*rollout-.*-sess-int\.jsonl$/)
    const rollout = (await readFile(entries[0].transcript_path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(rollout[0].payload.id, 'sess-int')
    assert.equal(rollout.find((entry) => entry.type === 'turn_context').payload.turn_id, hookTurnUuid('sess-int', 2, turnTime))
    assert.equal(rollout.some((entry) => entry.type === 'response_item' && entry.payload.role === 'user'), true)
    assert.equal(rollout.some((entry) => entry.type === 'response_item' && entry.payload.role === 'assistant'), true)

    const subagentSession = { id: 'sess-sub', header: { cwd: dir, agentPreset: 'codex', origin: 'subagent' } }
    await sessionEvent(subagentSession, {
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } },
    })
    await sessionEvent(agent.session, {
      type: 'turn/end',
      data: { turn: 3, reason: { kind: 'aborted', reason: { kind: 'disposed' } } },
    })
    assert.equal((await readJsonl(log)).length, 1)
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('Responses transport dispatches model request observers and reuses request_id across retries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-transport-'))
  const previousHome = process.env.CODEX_HOME
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  try {
    const preLog = join(dir, 'pre.jsonl')
    const postLog = join(dir, 'post.jsonl')
    const script = `import { appendFileSync, readFileSync } from 'node:fs'
const [logPath] = process.argv.slice(2)
const payload = JSON.parse(readFileSync(0, 'utf8'))
appendFileSync(logPath, JSON.stringify(payload) + String.fromCharCode(10))
process.stdout.write(JSON.stringify({
  continue: false,
  decision: 'block',
  reason: 'IGNORED-MODEL-HOOK',
  hookSpecificOutput: { hookEventName: payload.hook_event_name, additionalContext: 'SHOULD-NOT-APPEAR' },
}))
`
    const scriptPath = join(dir, 'model-hook.mjs')
    await writeFile(scriptPath, script, 'utf8')
    process.env.CODEX_HOME = await writeHookHome(dir, {
      PreModelRequest: [{ hooks: [{ type: 'command', command: nodeScriptCommand(scriptPath, preLog) }] }],
      PostModelRequest: [{ hooks: [{ type: 'command', command: nodeScriptCommand(scriptPath, postLog) }] }],
    })
    process.env.WBCN_API_KEY = 'test-key'
    const { streamResponses } = await import('../src/responses-transport.js')
    const state = { sessions: new Map() }
    const ctx = {
      get(name) {
        if (name === 'sessions') return { get: () => undefined }
        return undefined
      },
    }
    const options = {
      model: 'gpt-5.5',
      sessionId: 'sess-model-transport',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    }
    const sse = (events) => new Response(
      events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )
    const completed = (responseId, usage) => sse([
      { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', content: [] } },
      { type: 'response.output_text.delta', output_index: 0, delta: 'ok' },
      { type: 'response.output_item.done', output_index: 0, item: { id: 'msg_1', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] } },
      { type: 'response.completed', response: { id: responseId, status: 'completed', output: [], usage } },
    ])
    const bodies = []
    const run = async (responseFactory) => {
      globalThis.fetch = async (_url, init) => {
        bodies.push(JSON.parse(init.body))
        return responseFactory()
      }
      for await (const _chunk of streamResponses(ctx, options, {
        __state: state,
        hooksEnabled: true,
        hooksBypassTrust: true,
        hookModel: 'gpt-5.5',
        hookOutputDir: join(dir, 'outputs'),
        baseURL: 'http://mock.invalid/v1',
        apiKeyEnv: 'WBCN_API_KEY',
      })) {
        // drain
      }
    }
    const usage = {
      input_tokens: 3,
      input_tokens_details: { cached_tokens: 1 },
      output_tokens: 4,
      output_tokens_details: { reasoning_tokens: 2 },
      total_tokens: 7,
    }
    await run(() => completed('resp_unit_1', usage))
    await run(() => sse([{ type: 'response.failed', response: { id: 'resp_fail', status: 'failed', error: { message: 'boom' } } }]))
    await run(() => completed('resp_unit_2', usage))
    const pre = await readJsonl(preLog)
    const post = await readJsonl(postLog)
    assert.equal(pre.length, 3)
    assert.equal(post.length, 3)
    assert.equal(pre[0].hook_event_name, 'PreModelRequest')
    assert.equal(pre[0].kind, 'sampling')
    assert.equal(pre[0].attempt_number, 1)
    assert.equal(pre[0].request_id, post[0].request_id)
    assert.equal(post[0].status, 'completed')
    assert.equal(post[0].error, null)
    assert.equal(post[0].response_id, 'resp_unit_1')
    assert.deepEqual(post[0].token_usage, {
      input_tokens: 3,
      cached_input_tokens: 1,
      cache_write_input_tokens: 0,
      output_tokens: 4,
      reasoning_output_tokens: 2,
      total_tokens: 7,
    })
    assert.equal(pre[1].attempt_number, 1)
    assert.equal(pre[1].request_id, post[1].request_id)
    assert.equal(post[1].status, 'failed')
    assert.equal(post[1].error, 'stream disconnected before completion: boom')
    assert.equal(post[1].token_usage, null)
    assert.equal(post[1].response_id, null)
    assert.equal(pre[2].attempt_number, 2)
    assert.equal(pre[2].request_id, pre[1].request_id)
    assert.equal(post[2].status, 'completed')
    assert.equal(post[2].response_id, 'resp_unit_2')
    assert.equal(post[2].token_usage.total_tokens, 7)
    assert.notEqual(pre[0].request_id, pre[1].request_id)
    const expectedTurnId = hookTurnUuid('sess-model-transport', 1)
    assert.equal(pre[0].turn_id, expectedTurnId)
    assert.equal(pre[1].turn_id, expectedTurnId)
    assert.equal(pre[2].turn_id, expectedTurnId)
    assert.equal(pre[0].transcript_path, pre[1].transcript_path)
    assert.equal(existsSync(pre[0].transcript_path), true)
    const serializedBodies = JSON.stringify(bodies)
    assert.equal(serializedBodies.includes('IGNORED-MODEL-HOOK'), false)
    assert.equal(serializedBodies.includes('SHOULD-NOT-APPEAR'), false)
  } finally {
    globalThis.fetch = previousFetch
    if (previousHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previousHome
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
    await rm(dir, { recursive: true, force: true })
  }
})

test('shadow rollout transcript maps DSH session events to official response items and cleans up', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-rollout-'))
  try {
    const t0 = Date.now() - 5000
    const events = [
      { seq: 0, time: t0, type: 'system/message', data: { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'SYS-PROMPT' }] } } },
      { seq: 1, time: t0 + 10, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, time: t0 + 20, type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hello shadow' }] } },
      {
        seq: 3,
        time: t0 + 30,
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          message: {
            id: 'a1',
            content: [
              { type: 'reasoning', text: 'think' },
              { type: 'text', text: 'running' },
              { type: 'tool-call', id: 'call_1', name: 'exec_command', arguments: '{"cmd":"echo hi"}' },
              { type: 'tool-call', id: 'call_2', name: 'apply_patch', arguments: JSON.stringify({ input: '*** Begin Patch\n*** End Patch' }) },
            ],
          },
          usage: { inputTokens: 10, cacheReadTokens: 1, outputTokens: 2, reasoningTokens: 1, totalTokens: 12 },
        },
      },
      { seq: 4, time: t0 + 40, type: 'tool/call', data: { turn: 1, step: 1, callId: 'call_1', name: 'exec_command', arguments: '{"cmd":"echo hi"}' } },
      { seq: 5, time: t0 + 50, type: 'tool/result', data: { turn: 1, step: 1, message: { id: 't1', role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'OUT1' }] } } },
      { seq: 6, time: t0 + 60, type: 'tool/call', data: { turn: 1, step: 1, callId: 'call_2', name: 'apply_patch', arguments: JSON.stringify({ input: '*** Begin Patch\n*** End Patch' }) } },
      { seq: 7, time: t0 + 70, type: 'tool/result', data: { turn: 1, step: 1, message: { id: 't2', role: 'tool', toolCallId: 'call_2', content: [{ type: 'text', text: 'PATCHED' }] } } },
      { seq: 8, time: t0 + 80, type: 'assistant/message', data: { turn: 1, step: 2, message: { id: 'a2', content: [{ type: 'text', text: 'done shadow' }] } } },
      { seq: 9, time: t0 + 90, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    const session = {
      id: 'sess-shadow',
      header: { id: 'sess-shadow', cwd: dir },
      requestContext: () => ({ model: 'gpt-5.5', provider: 'mock' }),
      snapshotEvents: () => events,
    }
    const outputs = join(dir, 'outputs')
    const path = ensureShadowTranscript(session, { hookOutputDir: outputs, cwd: dir, model: 'gpt-5.5' })
    assert.match(path, /outputs[/\\]sess-shadow[/\\]sessions[/\\]\d{4}[/\\]\d{2}[/\\]\d{2}[/\\]rollout-.*-sess-shadow\.jsonl$/)
    assert.equal((await stat(path)).mode & 0o777, 0o600)
    assert.equal((await stat(dirname(path))).mode & 0o077, 0)
    const entries = (await readFile(path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    const meta = entries.find((entry) => entry.type === 'session_meta')
    assert.equal(meta.payload.id, 'sess-shadow')
    assert.equal(meta.payload.cwd, dir)
    assert.equal(meta.payload.model_provider, 'mock')
    assert.equal(meta.payload.base_instructions.text.startsWith('You are Codex'), true)
    assert.deepEqual(meta.payload.base_instructions.provenance, { type: 'model', model: 'gpt-5.5' })
    const turnContext = entries.find((entry) => entry.type === 'turn_context')
    assert.equal(turnContext.payload.turn_id, hookTurnUuid('sess-shadow', 1))
    const items = entries.filter((entry) => entry.type === 'response_item').map((entry) => entry.payload)
    const user = items.find((item) => item.type === 'message' && item.role === 'user' && item.content?.[0]?.text === 'hello shadow')
    assert.equal(user.content[0].text, 'hello shadow')
    const assistantTexts = items
      .filter((item) => item.type === 'message' && item.role === 'assistant')
      .map((item) => item.content[0].text)
    assert.deepEqual(assistantTexts, ['running', 'done shadow'])
    assert.equal(items.filter((item) => item.type === 'reasoning').length, 1)
    assert.equal(items.find((item) => item.type === 'reasoning').summary[0].text, 'think')
    const functionCalls = items.filter((item) => item.type === 'function_call')
    assert.equal(functionCalls.length, 1)
    assert.equal(functionCalls[0].call_id, 'call_1')
    assert.equal(functionCalls[0].arguments, '{"cmd":"echo hi"}')
    const customCalls = items.filter((item) => item.type === 'custom_tool_call')
    assert.equal(customCalls.length, 1)
    assert.equal(customCalls[0].call_id, 'call_2')
    assert.equal(customCalls[0].input, '*** Begin Patch\n*** End Patch')
    assert.equal(items.find((item) => item.type === 'function_call_output').output, 'OUT1')
    assert.equal(items.find((item) => item.type === 'custom_tool_call_output').output, 'PATCHED')
    const usage = entries.find((entry) => entry.type === 'token_usage_record')
    assert.equal(usage.payload.usage.total_tokens, 12)
    assert.equal(usage.payload.turn_token_usage.input_tokens, 10)
    assert.equal(entries.at(-1).type, 'event_msg')
    assert.equal(entries.at(-1).payload.type, 'task_complete')

    const pending = ensureShadowTranscript(session, {
      hookOutputDir: outputs,
      cwd: dir,
      model: 'gpt-5.5',
      pendingResponseItems: [
        { type: 'message', id: 'pending_msg', role: 'assistant', content: [{ type: 'output_text', text: 'PENDING-TEXT' }] },
        { type: 'custom_tool_call', id: 'ctc_p', call_id: 'call_p', name: 'apply_patch', input: 'PATCH-PENDING' },
      ],
    })
    assert.equal(pending, path)
    const pendingItems = (await readFile(path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
      .filter((entry) => entry.type === 'response_item').map((entry) => entry.payload)
    assert.equal(pendingItems.some((item) => item.type === 'message' && item.content?.[0]?.text === 'PENDING-TEXT'), true)
    assert.equal(pendingItems.some((item) => item.type === 'custom_tool_call' && item.input === 'PATCH-PENDING'), true)
    ensureShadowTranscript(session, { hookOutputDir: outputs, cwd: dir, model: 'gpt-5.5' })
    assert.equal((await readFile(path, 'utf8')).includes('PENDING-TEXT'), false)

    const listeners = new Map()
    const agent = { id: 'a-shadow', session, inject() {} }
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      get(name) {
        if (name === 'sessions') return { get: (id) => (id === 'sess-shadow' ? session : undefined) }
        if (name === 'agents') return { list: () => [agent], get: () => agent }
        return undefined
      },
      workingDirectory: { async ensure() { return dir } },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: outputs })
    ensureShadowTranscript(session, { hookOutputDir: outputs, cwd: dir, model: 'gpt-5.5' })
    assert.equal(existsSync(path), true)
    await listeners.get('agent/disposed')({ agent })
    assert.equal(existsSync(path), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('hook child env keeps DSH scrubbing by default and reproduces the official snapshot when configured', async () => {
  const snapshot = {
    PATH: '/bin',
    HOME: '/home/h',
    CODEX_HOME: '/codex-home',
    CODEX_THREAD_ID: 'thread-1',
    MOCK_API_KEY: 'mock-secret',
    WBCN_API_KEY: 'wbcn-secret',
    DSH_HOME: '/dsh-home',
    DSH_CUSTOM: 'dsh-custom',
    CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN: 'noise-secret',
    R4_CUSTOM: 'r4-value',
  }
  const scrubbed = hookChildEnv({ snapshot, mode: 'scrubbed' })
  assert.equal(scrubbed.PATH, '/bin')
  assert.equal(scrubbed.HOME, '/home/h')
  assert.equal(scrubbed.CODEX_HOME, '/codex-home')
  assert.equal(scrubbed.CODEX_THREAD_ID, 'thread-1')
  assert.equal(scrubbed.R4_CUSTOM, 'r4-value')
  assert.equal(scrubbed.MOCK_API_KEY, undefined)
  assert.equal(scrubbed.WBCN_API_KEY, undefined)
  assert.equal(scrubbed.DSH_HOME, undefined)
  assert.equal(scrubbed.DSH_CUSTOM, undefined)
  assert.equal(scrubbed.CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN, undefined)
  const official = hookChildEnv({ snapshot, mode: 'official' })
  assert.equal(official.MOCK_API_KEY, 'mock-secret')
  assert.equal(official.WBCN_API_KEY, 'wbcn-secret')
  assert.equal(official.DSH_HOME, '/dsh-home')
  assert.equal(official.DSH_CUSTOM, 'dsh-custom')
  assert.equal(official.CODEX_THREAD_ID, 'thread-1')
  assert.equal(official.CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN, undefined)

  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-env-mode-'))
  const previous = process.env.CODEX_HOME
  try {
    const log = join(dir, 'env.json')
    const script = `import { writeFileSync, readFileSync } from 'node:fs'
const [logPath] = process.argv.slice(2)
JSON.parse(readFileSync(0, 'utf8'))
writeFileSync(logPath, JSON.stringify({
  MOCK_API_KEY: process.env.MOCK_API_KEY ?? null,
  DSH_HOME: process.env.DSH_HOME ?? null,
  CODEX_HOME: process.env.CODEX_HOME ?? null,
  CODEX_THREAD_ID: process.env.CODEX_THREAD_ID ?? null,
  NOISE: process.env.CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN ?? null,
  SNAPSHOT: process.env.CODEX_HOOK_SNAPSHOT ?? null,
}))
process.stdout.write('{}')
`
    const scriptPath = join(dir, 'env-hook.mjs')
    await writeFile(scriptPath, script, 'utf8')
    const config = parseHooksConfig({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: nodeScriptCommand(scriptPath, log) }] }] },
    })
    await runHookEvent(config, 'SessionStart', { hook_event_name: 'SessionStart' }, {
      cwd: dir,
      hookOutputDir: join(dir, 'outputs'),
      envSnapshot: snapshot,
      envMode: 'scrubbed',
    })
    const scrubbedEnv = JSON.parse(await readFile(log, 'utf8'))
    assert.deepEqual(scrubbedEnv, {
      MOCK_API_KEY: null,
      DSH_HOME: null,
      CODEX_HOME: '/codex-home',
      CODEX_THREAD_ID: 'thread-1',
      NOISE: null,
      SNAPSHOT: null,
    })
    await runHookEvent(config, 'SessionStart', { hook_event_name: 'SessionStart' }, {
      cwd: dir,
      hookOutputDir: join(dir, 'outputs'),
      envSnapshot: snapshot,
      envMode: 'official',
    })
    const officialEnv = JSON.parse(await readFile(log, 'utf8'))
    assert.deepEqual(officialEnv, {
      MOCK_API_KEY: 'mock-secret',
      DSH_HOME: '/dsh-home',
      CODEX_HOME: '/codex-home',
      CODEX_THREAD_ID: 'thread-1',
      NOISE: null,
      SNAPSHOT: null,
    })

    // registerHooks captures a session-start environment snapshot like Codex.
    const home = await writeHookHome(dir, {
      PreToolUse: [{
        matcher: 'Bash',
        hooks: [{
          type: 'command',
          command: nodeScriptCommand(scriptPath, join(dir, 'snapshot-env.json')),
        }],
      }],
    })
    process.env.CODEX_HOME = home
    const previousSnapshot = process.env.CODEX_HOOK_SNAPSHOT
    const previousMockKey = process.env.MOCK_API_KEY
    const previousDshHome = process.env.DSH_HOME
    const previousThreadId = process.env.CODEX_THREAD_ID
    process.env.MOCK_API_KEY = 'mock-secret'
    process.env.DSH_HOME = '/dsh-home'
    process.env.CODEX_THREAD_ID = 'thread-1'
    process.env.CODEX_HOOK_SNAPSHOT = 'before'
    const listeners = new Map()
    const agent = { id: 'a-env', session: { id: 's-env', header: { cwd: dir } }, inject() {} }
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      get(name) {
        if (name === 'agents') return { list: () => [agent], get: () => agent }
        return undefined
      },
      workingDirectory: { async ensure() { return dir } },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs'), hooksEnvMode: 'official' })
    process.env.CODEX_HOOK_SNAPSHOT = 'after'
    await listeners.get('tools/pre-execute')(
      { name: 'exec_command', arguments: { cmd: 'ls' }, callId: 'call-env', agent, signal: undefined },
      async () => ({ kind: 'allow' }),
    )
    const snapshotEnv = JSON.parse(await readFile(join(dir, 'snapshot-env.json'), 'utf8'))
    assert.equal(snapshotEnv.MOCK_API_KEY, snapshot.MOCK_API_KEY)
    assert.equal(snapshotEnv.SNAPSHOT, 'before')
    assert.equal(snapshotEnv.DSH_HOME, snapshot.DSH_HOME)
    if (previousMockKey === undefined) delete process.env.MOCK_API_KEY
    else process.env.MOCK_API_KEY = previousMockKey
    if (previousDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousDshHome
    if (previousThreadId === undefined) delete process.env.CODEX_THREAD_ID
    else process.env.CODEX_THREAD_ID = previousThreadId
    if (previousSnapshot === undefined) delete process.env.CODEX_HOOK_SNAPSHOT
    else process.env.CODEX_HOOK_SNAPSHOT = previousSnapshot
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('official hook hash and config.toml [hooks.state] trusted_hash are compatible', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-state-toml-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home, { recursive: true })
    const workspace = join(dir, 'workspace')
    await mkdir(workspace, { recursive: true })
    const hooks = {
      hooks: {
        SessionStart: [{
          matcher: 'startup',
          hooks: [{ type: 'command', command: `printf '{}'`, timeout: 5, statusMessage: 'st', onFailure: 'block', includeWorkspaceRoots: true, additionalContextLimit: 100 }],
        }],
        PreToolUse: [{
          matcher: 'Bash',
          hooks: [{ type: 'mcp_tool', server: 'srv', tool: 'hook', input: { output: 'x' }, timeout: 7, statusMessage: 'st2', onFailure: 'block', includeWorkspaceRoots: true, additionalContextLimit: 0 }],
        }],
        PreModelRequest: [{ hooks: [{ type: 'command', command: `printf '{}'`, additionalContextLimit: 100 }] }],
        SessionEnd: [{ hooks: [{ type: 'command', command: `printf '{}'` }] }],
        Stop: [{ matcher: 'ignored', hooks: [{ type: 'command', command: `printf '{}'`, async: true }] }],
      },
    }
    await writeFile(join(home, 'hooks.json'), JSON.stringify(hooks, null, 2), 'utf8')
    process.env.CODEX_HOME = home
    const bypassed = loadHooksConfig(workspace, { bypassHookTrust: true })
    assert.equal(bypassed.SessionStart[0].hooks[0].hash, 'sha256:0e0da279c3ddc42a153ab9a5659f82b2fecdb7c7b58c4b198be49b559dcc8579')
    assert.equal(bypassed.PreToolUse[0].hooks[0].hash, 'sha256:475217a8add59fd7690df1e9b28360c1bc4d4fa4fcae6069e496d8164c2e5bb0')
    assert.equal(bypassed.PreModelRequest[0].hooks[0].hash, 'sha256:320af301a2b9e3790f656e8ac3724d06d1353bc8e736627c83c6b6cf4ba0052b')
    assert.equal(bypassed.SessionEnd[0].hooks[0].hash, 'sha256:8b7777022032d193e0bfde8ab6a686e180f9ec9ba12c00c202aad8d0433777e9')
    assert.equal(bypassed.Stop[0].hooks[0].hash, 'sha256:540dd857fa1fb2d666027424f3ec625fab5a5c3d4c646253b810656e6301e2e5')
    const sessionStart = bypassed.SessionStart[0].hooks[0]
    const preToolUse = bypassed.PreToolUse[0].hooks[0]
    const preModelRequest = bypassed.PreModelRequest[0].hooks[0]
    const sessionEnd = bypassed.SessionEnd[0].hooks[0]
    const stop = bypassed.Stop[0].hooks[0]
    assert.equal(sessionEnd.officialKey, `${join(home, 'hooks.json')}:session_end:0:0`)
    await writeFile(join(home, 'config.toml'), [
      `[hooks.state.${JSON.stringify(sessionStart.officialKey)}]`,
      'enabled = true',
      `trusted_hash = ${JSON.stringify(sessionStart.hash)}`,
      '',
      `[hooks.state.${JSON.stringify(preToolUse.officialKey)}]`,
      `trusted_hash = ${JSON.stringify(preToolUse.hash)}`,
      '',
      `[hooks.state.${JSON.stringify(sessionEnd.officialKey)}]`,
      `trusted_hash = ${JSON.stringify(sessionEnd.hash)}`,
      '',
      `[hooks.state.${JSON.stringify(stop.officialKey)}]`,
      'enabled = false',
      `trusted_hash = ${JSON.stringify(stop.hash)}`,
      '',
      `[hooks.state.${JSON.stringify(preModelRequest.officialKey)}]`,
      'trusted_hash = "sha256:stale"',
      'unknown_field = true',
      '',
    ].join('\n'), 'utf8')
    const trusted = loadHooksConfig(workspace, { bypassHookTrust: false })
    assert.equal(trusted.SessionStart?.[0]?.hooks?.[0]?.command, `printf '{}'`)
    assert.equal(trusted.PreToolUse?.[0]?.hooks?.[0]?.server, 'srv')
    assert.equal(trusted.SessionEnd?.[0]?.hooks?.[0]?.command, `printf '{}'`)
    assert.equal(trusted.PreModelRequest, undefined)
    assert.equal(trusted.Stop, undefined)
    // enabled=false disables the handler even with bypass trust.
    assert.equal(loadHooksConfig(workspace, { bypassHookTrust: true }).Stop, undefined)
    // Legacy DSH hookStates keys and the previous JSON hash remain accepted.
    assert.equal(
      loadHooksConfig(workspace, { bypassHookTrust: false, hookStates: { [sessionEnd.key]: { trustedHash: sessionEnd.legacyHash } } }).SessionEnd?.[0]?.hooks?.[0]?.command,
      `printf '{}'`,
    )
    // Inline [hooks.state] tables are accepted too.
    await writeFile(join(home, 'config.toml'), [
      '[hooks.state]',
      `${JSON.stringify(sessionEnd.officialKey)} = { enabled = true, trusted_hash = ${JSON.stringify(sessionEnd.hash)} }`,
      '',
    ].join('\n'), 'utf8')
    const inlineTrusted = loadHooksConfig(workspace, { bypassHookTrust: false })
    assert.equal(inlineTrusted.SessionEnd?.[0]?.hooks?.[0]?.command, `printf '{}'`)
    assert.equal(inlineTrusted.SessionStart, undefined)
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('PostModelRequest MCP hook budget units follow official validation rules', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-charge-'))
  const previous = process.env.CODEX_HOME
  try {
    process.env.CODEX_HOME = await writeHookHome(dir, {
      PostModelRequest: [{ hooks: [{ type: 'mcp_tool', server: 'srv', tool: 'hook', input: {} }] }],
    })
    const run = async (structuredContent) => {
      const ctx = {
        tools: {
          get() {
            return { execute: async () => ({ content: [], structuredContent, isError: false }) }
          },
        },
      }
      return runModelRequestHook(ctx, {
        event: 'PostModelRequest',
        kind: 'sampling',
        requestId: 'req-charge',
        attemptNumber: 1,
        sessionId: 'sess-charge',
        threadId: 'sess-charge',
        turnId: 'turn-charge',
        cwd: dir,
        transcriptPath: null,
        model: 'gpt-5.5',
        status: 'completed',
        error: null,
        tokenUsage: { input_tokens: 1, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: 2 },
        responseId: 'resp-charge',
      }, { enabled: true, bypassHookTrust: true, cwd: dir, hookOutputDir: join(dir, 'outputs') })
    }
    const valid = await run({ extra_codex_rollout_budget_units: 3 })
    assert.deepEqual(valid.hookCharge, { billable: true, charge: { units: 3 }, invalidPrice: null })
    const negative = await run({ extra_codex_rollout_budget_units: -1 })
    assert.equal(negative.hookCharge.invalidPrice, 'hook extra_codex_rollout_budget_units must be finite and nonnegative')
    const nonNumber = await run({ extra_codex_rollout_budget_units: '3' })
    assert.equal(nonNumber.hookCharge.invalidPrice, 'invalid post-hook structuredContent.extra_codex_rollout_budget_units')
    const nonObject = await run(['not', 'an', 'object'])
    assert.equal(nonObject.hookCharge.invalidPrice, 'post-hook structuredContent must be an object or null')
    const failedInput = modelRequestHookCharge(
      { results: [{ parsed: {}, result: { exitCode: 0, structuredContent: { extra_codex_rollout_budget_units: 99 } } }] },
      { event: 'PostModelRequest', status: 'failed', tokenUsage: null },
    )
    assert.deepEqual(failedInput, { billable: false, charge: { units: 0 }, invalidPrice: null })
    const failedBillable = modelRequestHookCharge(
      { results: [{ parsed: {}, result: { exitCode: 0, structuredContent: { extra_codex_rollout_budget_units: 4 } } }] },
      { event: 'PostModelRequest', status: 'failed', tokenUsage: { total_tokens: 1 } },
    )
    assert.deepEqual(failedBillable, { billable: true, charge: { units: 4 }, invalidPrice: null })
    const failedHookIgnored = modelRequestHookCharge(
      { results: [{ parsed: { invalidReason: 'boom' }, result: { exitCode: 0, structuredContent: { extra_codex_rollout_budget_units: 99 } } }] },
      { event: 'PostModelRequest', status: 'completed', tokenUsage: { total_tokens: 1 } },
    )
    assert.deepEqual(failedHookIgnored, { billable: true, charge: { units: 0 }, invalidPrice: null })
    const overflow = modelRequestHookCharge(
      { results: [
        { parsed: {}, result: { exitCode: 0, structuredContent: { extra_codex_rollout_budget_units: 1e308 } } },
        { parsed: {}, result: { exitCode: 0, structuredContent: { extra_codex_rollout_budget_units: 1e308 } } },
      ] },
      { event: 'PostModelRequest', status: 'completed', tokenUsage: { total_tokens: 1 } },
    )
    assert.equal(overflow.charge, 'overflow')
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('TOML hook declarations, config layers, and origin metadata match official Codex', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-toml-layers-'))
  try {
    const home = join(dir, 'home')
    const workspace = join(dir, 'workspace')
    const projectFolder = join(workspace, '.codex')
    await mkdir(home, { recursive: true })
    await mkdir(join(workspace, '.git'), { recursive: true })
    await mkdir(projectFolder, { recursive: true })
    const isolate = {
      codexHome: home,
      systemConfigPath: join(dir, 'no-system.toml'),
      requirementsPath: join(dir, 'no-requirements.toml'),
      legacyManagedConfigPath: join(dir, 'no-legacy.toml'),
    }
    const userToml = [
      '[[hooks.SessionStart]]',
      'matcher = "startup"',
      '[[hooks.SessionStart.hooks]]',
      'type = "command"',
      `command = ${JSON.stringify(`printf '{}'`)}`,
      'timeout = 5',
      'statusMessage = "st"',
      'onFailure = "block"',
      'includeWorkspaceRoots = true',
      'additionalContextLimit = 100',
      '',
      '[[hooks.PreToolUse]]',
      '[[hooks.PreToolUse.hooks]]',
      'type = "mcp_tool"',
      'server = "srv"',
      'tool = "hook"',
      'input = { output = "x" }',
      'timeout = 7',
      'statusMessage = "st2"',
      'onFailure = "block"',
      'includeWorkspaceRoots = true',
      'additionalContextLimit = 0',
      '',
    ].join('\n')
    const userConfigPath = join(home, 'config.toml')
    await writeFile(userConfigPath, userToml, 'utf8')
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: `printf '{}'` }] }] },
    }), 'utf8')
    const projectTomlPath = join(projectFolder, 'config.toml')
    await writeFile(projectTomlPath, [
      '[[hooks.UserPromptSubmit]]',
      '[[hooks.UserPromptSubmit.hooks]]',
      'type = "command"',
      `command = ${JSON.stringify(`printf '{}'`)}`,
      '',
    ].join('\n'), 'utf8')
    const parsedToml = parseHooksTomlDocument(userToml)
    assert.equal(parsedToml.hookEventsValid, true)
    assert.equal(parsedToml.hookEvents.SessionStart[0].matcher, 'startup')
    assert.deepEqual(parsedToml.hookEvents.PreToolUse[0].hooks[0].input, { output: 'x' })

    const discovered = discoverHooks(workspace, { ...isolate, bypassHookTrust: true })
    assert.equal(discovered.sources.some((source) => source.kind === 'toml' && source.layerId === 'user'), true)
    assert.equal(discovered.sources.some((source) => source.kind === 'json' && source.layerId === 'user'), true)
    const byEvent = (event) => discovered.hooks.find((entry) => entry.eventName === event && entry.layerId === 'user')
    const pre = byEvent('PreToolUse')
    const sessionStart = byEvent('SessionStart')
    const sessionEnd = byEvent('SessionEnd')
    assert.equal(pre.hook.officialKey, `${userConfigPath}:pre_tool_use:0:0`)
    assert.equal(pre.hook.hash, 'sha256:8bab8e8e806085fb72fb85ecac2acba7c3b16960538c94a04f9b7eb9ac61bf68')
    assert.equal(sessionStart.hook.officialKey, `${userConfigPath}:session_start:0:0`)
    assert.equal(sessionStart.hook.hash, 'sha256:0e0da279c3ddc42a153ab9a5659f82b2fecdb7c7b58c4b198be49b559dcc8579')
    assert.equal(sessionEnd.hook.officialKey, `${join(home, 'hooks.json')}:session_end:0:0`)
    assert.equal(pre.hook.hookSource, 'user')
    assert.equal(pre.hook.isManaged, false)
    assert.deepEqual(pre.hook.origin, {
      layer: 'user',
      source: 'user',
      sourcePath: userConfigPath,
      isManaged: false,
    })
    // hooks.json is processed before TOML within one config layer.
    assert.equal(sessionEnd.hook.displayOrder, 0)
    assert.equal(pre.hook.displayOrder, 1)
    assert.equal(sessionStart.hook.displayOrder, 2)
    assert.equal(pre.hook.trustStatus, 'untrusted')

    // Project TOML hooks load only with explicit project trust.
    const untrustedProject = loadHooksConfig(workspace, { ...isolate, bypassHookTrust: true })
    assert.equal(untrustedProject.UserPromptSubmit, undefined)
    const trustedProject = loadHooksConfig(workspace, { ...isolate, bypassHookTrust: true, trustProject: true })
    assert.equal(trustedProject.UserPromptSubmit[0].hooks[0].command, `printf '{}'`)
    const projectDiscovered = discoverHooks(workspace, { ...isolate, bypassHookTrust: true, trustProject: true })
    const projectEntry = projectDiscovered.hooks.find((entry) => entry.eventName === 'UserPromptSubmit')
    assert.equal(projectEntry.hook.officialKey, `${projectTomlPath}:user_prompt_submit:0:0`)
    assert.equal(projectEntry.hook.hookSource, 'project')
    assert.equal(projectEntry.hook.origin.layer, 'project')
    assert.equal(projectEntry.hook.isManaged, false)

    // TOML hooks are gated by config.toml [hooks.state] like official Codex.
    const stateToml = [
      `[hooks.state.${JSON.stringify(sessionStart.hook.officialKey)}]`,
      `trusted_hash = ${JSON.stringify(sessionStart.hook.hash)}`,
      '',
      `[hooks.state.${JSON.stringify(pre.hook.officialKey)}]`,
      'enabled = false',
      `trusted_hash = ${JSON.stringify(pre.hook.hash)}`,
      'trusted_content_hash = "sha256:content"',
      '',
    ].join('\n')
    await writeFile(userConfigPath, `${userToml}\n${stateToml}`, 'utf8')
    const trusted = loadHooksConfig(workspace, { ...isolate, bypassHookTrust: false })
    assert.equal(trusted.SessionStart?.[0]?.hooks?.[0]?.command, `printf '{}'`)
    assert.equal(trusted.PreToolUse, undefined)
    assert.equal(trusted.SessionEnd, undefined)
    const parsedStates = parseOfficialHookStatesToml(stateToml)
    assert.equal(parsedStates[pre.hook.officialKey].enabled, false)
    assert.equal(parsedStates[pre.hook.officialKey].trustedContentHash, 'sha256:content')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('managed requirements, system, and legacy managed hook layers follow official trust semantics', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-managed-layers-'))
  try {
    const home = join(dir, 'home')
    const workspace = join(dir, 'workspace')
    const managedDir = join(dir, 'managed-hooks')
    const systemDir = join(dir, 'system')
    const systemConfigPath = join(systemDir, 'config.toml')
    const requirementsPath = join(dir, 'requirements.toml')
    const legacyManagedConfigPath = join(dir, 'legacy-managed.toml')
    await mkdir(home, { recursive: true })
    await mkdir(workspace, { recursive: true })
    await mkdir(managedDir, { recursive: true })
    await mkdir(systemDir, { recursive: true })
    const pluginRoot = join(home, 'plugins', 'cache', 'test', 'sample', 'local')
    await mkdir(join(pluginRoot, '.codex-plugin'), { recursive: true })
    await mkdir(join(pluginRoot, 'hooks'), { recursive: true })
    await writeFile(join(pluginRoot, '.codex-plugin', 'plugin.json'), JSON.stringify({
      name: 'sample',
      hooks: './hooks/hooks.json',
    }), 'utf8')
    await writeFile(join(pluginRoot, 'hooks', 'hooks.json'), JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `printf '{}'` }] }] },
    }), 'utf8')
    const managedCommand = `printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"MANAGED-CTX"}}'`
    const managedKey = `${managedDir}:session_start:0:0`
    await writeFile(join(home, 'config.toml'), [
      '[plugins."sample@test"]',
      'enabled = true',
      '',
      `[hooks.state.${JSON.stringify(managedKey)}]`,
      'enabled = false',
      '',
    ].join('\n'), 'utf8')
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `printf '{}'` }] }] },
    }), 'utf8')
    await writeFile(systemConfigPath, [
      '[[hooks.SessionEnd]]',
      '[[hooks.SessionEnd.hooks]]',
      'type = "command"',
      `command = ${JSON.stringify(`printf '{}'`)}`,
      '',
    ].join('\n'), 'utf8')
    await writeFile(requirementsPath, [
      'allow_managed_hooks_only = true',
      '[hooks]',
      `managed_dir = ${JSON.stringify(managedDir)}`,
      '[[hooks.SessionStart]]',
      '[[hooks.SessionStart.hooks]]',
      'type = "command"',
      `command = ${JSON.stringify(managedCommand)}`,
      '',
    ].join('\n'), 'utf8')
    const isolate = {
      codexHome: home,
      systemConfigPath,
      requirementsPath,
      legacyManagedConfigPath,
    }
    const discovered = discoverHooks(workspace, { ...isolate, bypassHookTrust: false })
    assert.equal(discovered.allowManagedHooksOnly, true)
    const managed = discovered.hooks.find((entry) => entry.hook.officialKey === managedKey)
    assert.equal(managed.hook.hookSource, 'system')
    assert.equal(managed.hook.isManaged, true)
    assert.equal(managed.hook.origin.layer, 'managed-requirements')
    assert.equal(managed.hook.origin.source, 'system')
    assert.equal(managed.hook.trustStatus, 'managed')
    assert.equal(managed.hook.state.enabled, false)
    // Managed hooks cannot be disabled by user hook state and bypass trust.
    assert.equal(managed.enabled, true)
    assert.equal(managed.allowed, true)
    const system = discovered.hooks.find((entry) => entry.hook.officialKey === `${systemConfigPath}:session_end:0:0`)
    assert.equal(system.hook.hookSource, 'system')
    assert.equal(system.hook.isManaged, true)
    assert.equal(system.hook.origin.layer, 'system')
    assert.equal(system.hook.trustStatus, 'managed')
    assert.equal(system.allowed, true)
    // allow_managed_hooks_only skips user/project/plugin layers.
    assert.equal(discovered.hooks.some((entry) => entry.layerId === 'user'), false)
    assert.equal(discovered.hooks.some((entry) => entry.layerId === 'plugin'), false)
    const unrestricted = discoverHooks(workspace, {
      ...isolate,
      requirementsPath: join(dir, 'missing-requirements.toml'),
      bypassHookTrust: true,
    })
    assert.equal(unrestricted.hooks.some((entry) => entry.layerId === 'plugin'), true)
    const config = loadHooksConfig(workspace, { ...isolate, bypassHookTrust: false })
    assert.equal(config.SessionStart?.[0]?.hooks?.[0]?.command, managedCommand)
    assert.equal(config.SessionEnd?.[0]?.hooks?.[0]?.command, `printf '{}'`)
    assert.equal(config.SessionStart?.length, 1)

    // Legacy managed_config.toml is a managed config layer.
    await writeFile(legacyManagedConfigPath, [
      '[[hooks.SessionStart]]',
      '[[hooks.SessionStart.hooks]]',
      'type = "command"',
      `command = ${JSON.stringify(`printf '{}'`)}`,
      '',
    ].join('\n'), 'utf8')
    const legacyDiscovered = discoverHooks(workspace, {
      ...isolate,
      requirementsPath: join(dir, 'missing-requirements.toml'),
      bypassHookTrust: false,
    })
    const legacy = legacyDiscovered.hooks.find((entry) => entry.layerId === 'legacy-managed')
    assert.equal(legacy.hook.hookSource, 'legacy_managed_config_file')
    assert.equal(legacy.hook.isManaged, true)
    assert.equal(legacy.hook.trustStatus, 'managed')
    assert.equal(legacy.allowed, true)
    assert.equal(legacy.hook.officialKey, `${legacyManagedConfigPath}:session_start:0:0`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('plugin hook layer matches official keys, hashes, content trust, and plugin env', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-plugin-layer-'))
  try {
    const home = join(dir, 'home')
    const workspace = join(dir, 'workspace')
    const log = join(dir, 'plugin-log.json')
    const pluginRoot = join(home, 'plugins', 'cache', 'test', 'sample', 'local')
    await mkdir(home, { recursive: true })
    await mkdir(workspace, { recursive: true })
    await mkdir(join(pluginRoot, '.codex-plugin'), { recursive: true })
    await mkdir(join(pluginRoot, 'hooks'), { recursive: true })
    const script = `import { writeFileSync, readFileSync } from 'node:fs'
const [logPath] = process.argv.slice(2)
JSON.parse(readFileSync(0, 'utf8'))
writeFileSync(logPath, JSON.stringify({
  pluginRoot: process.env.PLUGIN_ROOT ?? null,
  claudeRoot: process.env.CLAUDE_PLUGIN_ROOT ?? null,
  pluginData: process.env.PLUGIN_DATA ?? null,
  claudeData: process.env.CLAUDE_PLUGIN_DATA ?? null,
  mockKey: process.env.MOCK_API_KEY ?? null,
}))
process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'PLUGIN-UNIT-CTX' } }))
`
    const command = `"${process.execPath}" "\${PLUGIN_ROOT}/hooks/hook.mjs" "${log}"`
    await writeFile(join(pluginRoot, 'hooks', 'hook.mjs'), script, 'utf8')
    await writeFile(join(pluginRoot, 'hooks', 'hooks.json'), JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command }] }] },
    }), 'utf8')
    await writeFile(join(pluginRoot, '.codex-plugin', 'plugin.json'), JSON.stringify({
      name: 'sample',
      hooks: './hooks/hooks.json',
    }), 'utf8')
    const userConfigPath = join(home, 'config.toml')
    const isolate = {
      codexHome: home,
      systemConfigPath: join(dir, 'no-system.toml'),
      requirementsPath: join(dir, 'no-requirements.toml'),
      legacyManagedConfigPath: join(dir, 'no-legacy.toml'),
    }
    await writeFile(userConfigPath, '[plugins."sample@test"]\nenabled = true\n', 'utf8')
    const discovered = discoverHooks(workspace, { ...isolate, bypassHookTrust: true })
    const plugin = discovered.hooks.find((entry) => entry.layerId === 'plugin')
    assert.equal(plugin.hook.officialKey, 'sample@test:hooks/hooks.json:session_start:0:0')
    assert.equal(plugin.hook.sourcePath, join(pluginRoot, 'hooks', 'hooks.json'))
    assert.equal(plugin.hook.hookSource, 'plugin')
    assert.equal(plugin.hook.isManaged, false)
    assert.equal(plugin.hook.origin.layer, 'plugin')
    assert.equal(plugin.hook.origin.pluginId, 'sample@test')
    assert.equal(plugin.hook.pluginId, 'sample@test')
    assert.equal(plugin.hook.pluginRoot, pluginRoot)
    assert.equal(plugin.hook.pluginDataRoot, join(home, 'plugins', 'data', 'sample-test'))
    assert.equal(plugin.hook.env.PLUGIN_ROOT, pluginRoot)
    assert.equal(plugin.hook.env.CLAUDE_PLUGIN_DATA, join(home, 'plugins', 'data', 'sample-test'))
    const contentHash = pluginContentHash(pluginRoot)
    assert.equal(plugin.hook.contentHash, contentHash)
    assert.equal(plugin.hook.currentHash, `${plugin.hook.hash}/${contentHash}`)
    assert.equal(plugin.hook.trustStatus, 'untrusted')

    const config = loadHooksConfig(workspace, { ...isolate, bypassHookTrust: true })
    const outcome = await runHookEvent(config, 'SessionStart', { hook_event_name: 'SessionStart' }, {
      cwd: workspace,
      hookOutputDir: join(dir, 'outputs'),
      envSnapshot: { PATH: process.env.PATH ?? '/usr/bin', MOCK_API_KEY: 'mock-key' },
      envMode: 'scrubbed',
    })
    assert.equal(outcome.additionalContexts.includes('PLUGIN-UNIT-CTX'), true)
    const pluginEnv = JSON.parse(await readFile(log, 'utf8'))
    assert.deepEqual(pluginEnv, {
      pluginRoot,
      claudeRoot: pluginRoot,
      pluginData: join(home, 'plugins', 'data', 'sample-test'),
      claudeData: join(home, 'plugins', 'data', 'sample-test'),
      mockKey: null,
    })

    const pluginKey = 'sample@test:hooks/hooks.json:session_start:0:0'
    // Legacy declaration-only approval migrates a content baseline on first load.
    await writeFile(userConfigPath, [
      '[plugins."sample@test"]',
      'enabled = true',
      '',
      `[hooks.state.${JSON.stringify(pluginKey)}]`,
      `trusted_hash = ${JSON.stringify(plugin.hook.hash)}`,
      '',
    ].join('\n'), 'utf8')
    const baselinePath = legacyPluginTrustPath(userConfigPath, 'sample@test')
    assert.equal(existsSync(baselinePath), false)
    const legacyTrusted = loadHooksConfig(workspace, { ...isolate, bypassHookTrust: false })
    const expandedCommand = command.replaceAll('${PLUGIN_ROOT}', pluginRoot)
    assert.equal(legacyTrusted.SessionStart?.[0]?.hooks?.[0]?.command, expandedCommand)
    assert.equal(await readFile(baselinePath, 'utf8'), contentHash)
    // Content changes invalidate legacy trust until a modern trusted_content_hash matches.
    await writeFile(join(pluginRoot, 'hooks', 'hook.mjs'), `${script}\n// modified\n`, 'utf8')
    const modifiedHash = pluginContentHash(pluginRoot)
    assert.notEqual(modifiedHash, contentHash)
    assert.deepEqual(loadHooksConfig(workspace, { ...isolate, bypassHookTrust: false }), {})
    const modifiedDiscovery = discoverHooks(workspace, { ...isolate, bypassHookTrust: false })
    assert.equal(modifiedDiscovery.hooks.find((entry) => entry.layerId === 'plugin').hook.trustStatus, 'modified')
    await writeFile(userConfigPath, [
      '[plugins."sample@test"]',
      'enabled = true',
      '',
      `[hooks.state.${JSON.stringify(pluginKey)}]`,
      `trusted_hash = ${JSON.stringify(plugin.hook.hash)}`,
      `trusted_content_hash = ${JSON.stringify(modifiedHash)}`,
      '',
    ].join('\n'), 'utf8')
    assert.equal(loadHooksConfig(workspace, { ...isolate, bypassHookTrust: false }).SessionStart?.[0]?.hooks?.[0]?.command, expandedCommand)
    await writeFile(join(pluginRoot, 'hooks', 'hook.mjs'), `${script}\n// modified again\n`, 'utf8')
    assert.deepEqual(loadHooksConfig(workspace, { ...isolate, bypassHookTrust: false }), {})
    // enabled=false disables a plugin hook even under bypass trust.
    await writeFile(userConfigPath, [
      '[plugins."sample@test"]',
      'enabled = true',
      '',
      `[hooks.state.${JSON.stringify(pluginKey)}]`,
      'enabled = false',
      '',
    ].join('\n'), 'utf8')
    assert.deepEqual(loadHooksConfig(workspace, { ...isolate, bypassHookTrust: true }), {})

    // Inline manifest hooks use the official plugin.json#hooks[0] key source.
    const inlineRoot = join(home, 'plugins', 'cache', 'test', 'inline', 'local')
    await mkdir(join(inlineRoot, '.codex-plugin'), { recursive: true })
    await writeFile(join(inlineRoot, '.codex-plugin', 'plugin.json'), JSON.stringify({
      name: 'inline',
      hooks: { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `printf '{}'` }] }] } },
    }), 'utf8')
    await writeFile(userConfigPath, [
      '[plugins."sample@test"]',
      'enabled = true',
      '',
      '[plugins."inline@test"]',
      'enabled = true',
      '',
    ].join('\n'), 'utf8')
    const inlineDiscovery = discoverHooks(workspace, { ...isolate, bypassHookTrust: true })
    const inline = inlineDiscovery.hooks.find((entry) => entry.hook.pluginId === 'inline@test')
    assert.equal(inline.hook.officialKey, 'inline@test:plugin.json#hooks[0]:session_start:0:0')
    assert.equal(inline.hook.sourcePath, join(inlineRoot, '.codex-plugin', 'plugin.json'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('shadow transcript unwraps agent messages, maps tool_search items, and retains response IDs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-shadow-align-'))
  try {
    const guidance = 'Your final answer is delivered automatically if your parent is still online. Include the result and relevant evidence in that answer; the parent does not receive your full transcript, tool output, or reasoning. If your last action is a message to your parent, the completion notice omits your final answer; include the result and relevant evidence in that message.'
    const t0 = Date.now() - 5000
    const events = [
      { seq: 0, time: t0, type: 'turn/start', data: { turn: 1 } },
      {
        seq: 1,
        time: t0 + 10,
        type: 'user/message',
        data: {
          id: 'u-agent',
          role: 'user',
          source: { kind: 'agent-message', form: 'relay', senderSessionId: 'parent' },
          content: [
            { type: 'text', text: 'Agent lead sent a message: ' },
            { type: 'text', text: 'Do the delegated task' },
            { type: 'text', text: guidance },
          ],
        },
      },
    ]
    const session = {
      id: 'sess-align',
      header: { id: 'sess-align', cwd: dir },
      requestContext: () => ({ model: 'gpt-5.5', provider: 'mock' }),
      snapshotEvents: () => events,
    }
    const outputs = join(dir, 'outputs')
    const shadowPath = ensureShadowTranscript(session, {
      hookOutputDir: outputs,
      cwd: dir,
      model: 'gpt-5.5',
      responseId: 'resp-1',
      pendingResponseItems: [{
        type: 'tool_search_call',
        id: 'tsc_1',
        call_id: 'call_ts_1',
        status: 'completed',
        execution: 'client',
        arguments: { query: 'spawn_agent' },
      }],
    })
    let entries = (await readFile(shadowPath, 'utf8'))
      .trim().split('\n').map((line) => JSON.parse(line))
    let items = entries.filter((entry) => entry.type === 'response_item').map((entry) => entry.payload)
    assert.equal(items.find((item) => item.type === 'message' && item.role === 'user' && item.content?.[0]?.text === 'Do the delegated task').content[0].text, 'Do the delegated task')
    assert.equal(JSON.stringify(entries).includes('Agent lead sent a message'), false)
    assert.equal(JSON.stringify(entries).includes('Your final answer is delivered automatically'), false)
    assert.equal(items.filter((item) => item.type === 'tool_search_call').length, 1)
    assert.deepEqual(items.find((item) => item.type === 'tool_search_call').arguments, { query: 'spawn_agent' })

    events.push({
      seq: 2,
      time: t0 + 20,
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: {
          id: 'a1',
          content: [{ type: 'tool-call', id: 'call_ts_1', name: 'tool_search', arguments: '{"query":"spawn_agent"}' }],
        },
        usage: { inputTokens: 5, cacheReadTokens: 0, outputTokens: 1, reasoningTokens: 0, totalTokens: 6 },
      },
    })
    events.push({
      seq: 3,
      time: t0 + 30,
      type: 'tool/result',
      data: { turn: 1, step: 1, message: { id: 't1', role: 'tool', toolCallId: 'call_ts_1', content: [{ type: 'text', text: 'Available deferred tools: spawn_agent' }] } },
    })
    ensureShadowTranscript(session, { hookOutputDir: outputs, cwd: dir, model: 'gpt-5.5' })
    entries = (await readFile(shadowPath, 'utf8'))
      .trim().split('\n').map((line) => JSON.parse(line))
    items = entries.filter((entry) => entry.type === 'response_item').map((entry) => entry.payload)
    assert.equal(items.filter((item) => item.type === 'function_call' && item.name === 'tool_search').length, 0)
    assert.equal(items.filter((item) => item.type === 'tool_search_call').length, 1)
    assert.equal(items.filter((item) => item.type === 'tool_search_output').length, 1)
    assert.equal(items.find((item) => item.type === 'tool_search_output').call_id, 'call_ts_1')
    assert.equal(entries.find((entry) => entry.type === 'token_usage_record').payload.response_id, 'resp-1')

    ensureShadowTranscript(session, {
      hookOutputDir: outputs,
      cwd: dir,
      model: 'gpt-5.5',
      responseId: 'resp-2',
      pendingResponseItems: [{
        type: 'message',
        id: 'msg_2',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'ALIGN-DONE', annotations: [] }],
      }],
    })
    events.push({
      seq: 4,
      time: t0 + 40,
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 2,
        message: { id: 'a2', content: [{ type: 'text', text: 'ALIGN-DONE' }] },
        usage: { inputTokens: 7, cacheReadTokens: 0, outputTokens: 2, reasoningTokens: 0, totalTokens: 9 },
      },
    })
    events.push({ seq: 5, time: t0 + 50, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    ensureShadowTranscript(session, { hookOutputDir: outputs, cwd: dir, model: 'gpt-5.5' })
    entries = (await readFile(shadowPath, 'utf8'))
      .trim().split('\n').map((line) => JSON.parse(line))
    assert.deepEqual(
      entries.filter((entry) => entry.type === 'token_usage_record').map((entry) => entry.payload.response_id),
      ['resp-1', 'resp-2'],
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('plugin content fingerprint and declaration hash match official Codex hooks/list', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-plugin-hash-'))
  try {
    const home = join(dir, 'home')
    const workspace = join(dir, 'workspace')
    const pluginRoot = join(home, 'plugins', 'cache', 'test', 'hashprobe', 'local')
    await mkdir(join(pluginRoot, '.codex-plugin'), { recursive: true })
    await mkdir(join(pluginRoot, 'hooks'), { recursive: true })
    await mkdir(join(pluginRoot, '__pycache__'), { recursive: true })
    await mkdir(join(pluginRoot, '.venv'), { recursive: true })
    await mkdir(join(pluginRoot, 'pkg.egg-info'), { recursive: true })
    await mkdir(workspace, { recursive: true })
    await writeFile(join(pluginRoot, '.codex-plugin', 'plugin.json'), '{"name":"hashprobe","hooks":"./hooks/hooks.json"}', 'utf8')
    await writeFile(join(pluginRoot, 'hooks', 'hooks.json'), '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"printf \'{}\'"}]}]}}', 'utf8')
    await writeFile(join(pluginRoot, 'extra.txt'), 'hello\n', 'utf8')
    await writeFile(join(pluginRoot, '__pycache__', 'ignored.pyc'), 'ignored', 'utf8')
    await writeFile(join(pluginRoot, '.venv', 'ignored.txt'), 'ignored', 'utf8')
    await writeFile(join(pluginRoot, 'pkg.egg-info', 'ignored'), 'ignored', 'utf8')
    await writeFile(join(pluginRoot, 'x.pyc'), 'ignored', 'utf8')
    await writeFile(join(home, 'config.toml'), '[plugins."hashprobe@test"]\nenabled = true\n', 'utf8')
    const expectedContent = 'sha256:f841fe8b5c478176bd3f4d62cd6056e05f78d007f01f522690d07d3c4bbf5f94'
    const expectedDeclaration = 'sha256:dfd3f9107106bc8e43ce4329ab64c7f73241ec4cca1e65c965211a4753a00d7f'
    assert.equal(pluginContentHash(pluginRoot), expectedContent)
    const discovered = discoverHooks(workspace, {
      codexHome: home,
      bypassHookTrust: true,
      systemConfigPath: join(dir, 'no-system.toml'),
      requirementsPath: join(dir, 'no-requirements.toml'),
      legacyManagedConfigPath: join(dir, 'no-legacy.toml'),
    })
    const plugin = discovered.hooks.find((entry) => entry.layerId === 'plugin').hook
    assert.equal(plugin.hash, expectedDeclaration)
    assert.equal(plugin.currentHash, `${expectedDeclaration}/${expectedContent}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('shadow rollout emits official initial developer context, world_state, and compacted records', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-shadow-context-'))
  try {
    const home = join(dir, 'codex-home')
    await mkdir(join(home, 'skills', '.system', 'demo'), { recursive: true })
    await writeFile(join(home, 'skills', '.system', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: Demo skill\n---\nBody\n', 'utf8')
    const t0 = Date.now() - 5000
    const events = [
      { seq: 0, time: t0, type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'BASE-SYSTEM' }] } } },
      { seq: 1, time: t0 + 10, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, time: t0 + 20, type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'real prompt' }] } },
      {
        seq: 3,
        time: t0 + 30,
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          message: { id: 'a1', content: [{ type: 'text', text: 'answer' }] },
          usage: { inputTokens: 10, cacheReadTokens: 0, outputTokens: 2, reasoningTokens: 0, totalTokens: 12 },
        },
      },
      { seq: 4, time: t0 + 40, type: 'compaction/start', data: {} },
      {
        seq: 5,
        time: t0 + 50,
        type: 'compaction/summary',
        data: {
          compactionId: 'comp-1',
          summary: 'SUMMARY-X',
          usage: { inputTokens: 20, outputTokens: 5 },
          model: 'gpt-5.5',
        },
      },
      {
        seq: 6,
        time: t0 + 60,
        type: 'user/message',
        data: {
          id: 'checkpoint-1',
          role: 'user',
          source: { kind: 'compact-checkpoint' },
          content: [{ type: 'text', text: 'PREAMBLE\nSUMMARY-X' }],
        },
      },
      { seq: 7, time: t0 + 70, type: 'compaction/end', data: { compactionId: 'comp-1' } },
      { seq: 8, time: t0 + 80, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    const session = {
      id: 'sess-context',
      header: { id: 'sess-context', cwd: dir },
      requestContext: () => ({ model: 'gpt-5.5', provider: 'mock' }),
      snapshotEvents: () => events,
    }
    const outputs = join(dir, 'outputs')
    rememberCompactionResponseId('sess-context', 'resp-compaction-1', { hookOutputDir: outputs })
    const path = ensureShadowTranscript(session, {
      hookOutputDir: outputs,
      cwd: dir,
      model: 'gpt-5.5',
      codexHome: home,
      policy: { mode: 'workspace-write', workspaceRoot: dir, approval: 'ask' },
      responseId: 'resp-context-1',
    })
    const entries = (await readFile(path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    assert.deepEqual(entries.slice(0, 7).map((entry) => entry.type === 'event_msg' ? `event_msg:${entry.payload.type}` : entry.type === 'response_item' ? `response_item:${entry.payload.type}:${entry.payload.role}` : entry.type), [
      'session_meta',
      'event_msg:task_started',
      'response_item:message:developer',
      'response_item:message:user',
      'world_state',
      'turn_context',
      'event_msg:thread_settings_applied',
    ])
    const developer = entries[2].payload
    assert.equal(developer.role, 'developer')
    assert.equal(developer.content.length, 3)
    assert.equal(developer.content[0].text.startsWith('<skills_instructions>'), true)
    assert.equal(developer.content[0].text.includes('demo'), true)
    assert.equal(developer.content[1].text.startsWith('<permissions instructions>'), true)
    assert.equal(developer.content[1].text.includes('workspace-write'), true)
    assert.equal(developer.content[2].text, '<tools>\nDeferred tool namespaces:\n- goals: Tools in the goals namespace.\n- message_user: Ask the user questions.\n- multi_agent_v1: Tools for spawning and managing sub-agents.\n</tools>')
    const envMessage = entries[3].payload
    assert.equal(envMessage.content[0].text.startsWith('<environment_context>'), true)
    assert.equal(envMessage.content[0].text.includes(`<cwd>${dir}</cwd>`), true)
    assert.equal(envMessage.content[0].text.includes('<current_date>'), true)
    const worldState = entries[4].payload.state
    assert.equal(entries[4].payload.full, true)
    assert.equal(worldState.model, 'gpt-5.5')
    assert.equal(worldState.collaboration_mode.instructions, 'dfd53114f5f6f9f5fd7816370d0bf2847806246d')
    assert.equal(worldState.permissions.instructions, shadowFragmentHash('developer', developer.content[1].text))
    assert.deepEqual(worldState.tools, {
      goals: 'Tools in the goals namespace.',
      message_user: 'Ask the user questions.',
      multi_agent_v1: 'Tools for spawning and managing sub-agents.',
    })
    assert.equal(worldState.environments.environments.local.cwd, dir)
    assert.equal(worldState.environments.environments.local.shell, basename(process.env.SHELL || 'bash'))
    assert.equal(worldState.host_skills.body, developer.content[0].text.slice('<skills_instructions>'.length, -'</skills_instructions>'.length))
    assert.equal(worldState.skills.includeInstructions, true)
    assert.equal(worldState.model_catalog, 'ea1a55de2973a50e2e404222c5499c24df5591ed')
    assert.equal(worldState.model_catalog_change, '1249afa31bb6ca3f3209d8debe2bd75f03e223a0')
    const compacted = entries.find((entry) => entry.type === 'compacted')
    assert.ok(compacted)
    assert.deepEqual(Object.keys(compacted.payload).sort(), [
      'compaction_response_id',
      'first_window_id',
      'latest_token_usage_record',
      'message',
      'previous_window_id',
      'replacement_history',
      'replacement_history_metadata',
      'resume_metadata',
      'retained_context',
      'window_id',
      'window_number',
    ])
    assert.equal(compacted.payload.message, shadowSummaryMessage('SUMMARY-X'))
    assert.equal(compacted.payload.latest_token_usage_record.response_id, 'resp-compaction-1')
    assert.equal(compacted.payload.latest_token_usage_record.usage.total_tokens, 25)
    assert.equal(Array.isArray(compacted.payload.replacement_history), true)
    assert.equal(compacted.payload.window_number, 1)
    assert.equal(compacted.payload.first_window_id, compacted.payload.previous_window_id)
    assert.notEqual(compacted.payload.window_id, compacted.payload.first_window_id)
    assert.equal(Array.isArray(compacted.payload.replacement_history_metadata), true)
    assert.equal(compacted.payload.retained_context.user_messages[0].text, 'real prompt')
    const responseItems = entries.filter((entry) => entry.type === 'response_item').map((entry) => entry.payload)
    assert.equal(responseItems.some((item) => item.type === 'message' && item.role === 'user' && item.content?.[0]?.text === 'PREAMBLE\nSUMMARY-X'), false)
    assert.equal(responseItems.filter((item) => item.type === 'message' && item.role === 'user').length, 2)
  } finally {
    clearCompactionResponseIds('sess-context')
    await rm(dir, { recursive: true, force: true })
  }
})

test('plugin MCP hooks spawn configured Codex MCP servers with plugin env', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-plugin-mcp-'))
  try {
    const home = join(dir, 'home')
    const workspace = join(dir, 'workspace')
    const log = join(dir, 'mcp-call.jsonl')
    const pluginRoot = join(home, 'plugins', 'cache', 'test', 'sample', 'local')
    await mkdir(join(pluginRoot, '.codex-plugin'), { recursive: true })
    await mkdir(join(pluginRoot, 'hooks'), { recursive: true })
    await mkdir(workspace, { recursive: true })
    const serverScript = join(home, 'mock-mcp-logger.mjs')
    await writeFile(serverScript, `#!/usr/bin/env node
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
    reply({ protocolVersion: '2025-11-25', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'mock-logger', version: '1' } })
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
`, 'utf8')
    const output = JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'PLUGIN-MCP-UNIT' } })
    await writeFile(join(pluginRoot, 'hooks', 'hooks.json'), JSON.stringify({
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
    }), 'utf8')
    await writeFile(join(pluginRoot, '.codex-plugin', 'plugin.json'), JSON.stringify({
      name: 'sample',
      hooks: './hooks/hooks.json',
    }), 'utf8')
    const configToml = [
      '[plugins."sample@test"]',
      'enabled = true',
      '',
      '[mcp_servers.hookmock]',
      `command = ${JSON.stringify(process.execPath)}`,
      `args = [${JSON.stringify(serverScript)}, ${JSON.stringify(log)}]`,
      'env = { MCP_FIXTURE_FLAG = "flag-value" }',
      '',
    ].join('\n')
    await writeFile(join(home, 'config.toml'), configToml, 'utf8')
    const parsed = parseHooksTomlDocument(configToml)
    assert.equal(parsed.mcpServers.hookmock.command, process.execPath)
    assert.deepEqual(parsed.mcpServers.hookmock.args, [serverScript, log])
    assert.deepEqual(parsed.mcpServers.hookmock.env, { MCP_FIXTURE_FLAG: 'flag-value' })
    const isolate = {
      codexHome: home,
      systemConfigPath: join(dir, 'no-system.toml'),
      requirementsPath: join(dir, 'no-requirements.toml'),
      legacyManagedConfigPath: join(dir, 'no-legacy.toml'),
    }
    const config = loadHooksConfig(workspace, { ...isolate, bypassHookTrust: true })
    const hook = config.SessionStart?.[0]?.hooks?.[0]
    assert.equal(hook.mcpServerConfig.command, process.execPath)
    const outcome = await runHookEvent(config, 'SessionStart', { hook_event_name: 'SessionStart' }, {
      cwd: workspace,
      hookOutputDir: join(dir, 'outputs'),
      envSnapshot: { PATH: process.env.PATH ?? '/usr/bin' },
      envMode: 'scrubbed',
    })
    assert.equal(outcome.additionalContexts.includes('PLUGIN-MCP-UNIT'), true)
    const call = JSON.parse((await readFile(log, 'utf8')).trim().split('\n').at(-1))
    assert.deepEqual(call.args, { output })
    assert.deepEqual(call.env, {
      pluginRoot,
      claudeRoot: pluginRoot,
      pluginData: join(home, 'plugins', 'data', 'sample-test'),
      claudeData: join(home, 'plugins', 'data', 'sample-test'),
      configured: 'flag-value',
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('session-flag TOML hooks, profile-specific user config layers, and origin tracking', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-layers-extra-'))
  try {
    const home = join(dir, 'home')
    const workspace = join(dir, 'workspace')
    const projectFolder = join(workspace, '.codex')
    await mkdir(home, { recursive: true })
    await mkdir(join(workspace, '.git'), { recursive: true })
    await mkdir(projectFolder, { recursive: true })
    const isolate = {
      codexHome: home,
      systemConfigPath: join(dir, 'no-system.toml'),
      requirementsPath: join(dir, 'no-requirements.toml'),
      legacyManagedConfigPath: join(dir, 'no-legacy.toml'),
    }
    const baseCommand = `printf '{}'`
    const profileCommand = `printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"PROFILE"}}'`
    const baseHash = officialCommandHookHash('session_start', baseCommand)
    const profileHash = officialCommandHookHash('session_start', profileCommand)
    const userConfigPath = join(home, 'config.toml')
    await writeFile(userConfigPath, [
      '[[hooks.SessionStart]]',
      '[[hooks.SessionStart.hooks]]',
      'type = "command"',
      `command = ${JSON.stringify(baseCommand)}`,
      '',
      `[hooks.state."${userConfigPath}:session_start:0:0"]`,
      `trusted_hash = ${JSON.stringify(baseHash)}`,
      '',
    ].join('\n'), 'utf8')
    const profilePath = join(home, 'work.config.toml')
    await writeFile(profilePath, [
      '[[hooks.SessionStart]]',
      '[[hooks.SessionStart.hooks]]',
      'type = "command"',
      `command = ${JSON.stringify(profileCommand)}`,
      '',
      `[hooks.state."${profilePath}:session_start:0:0"]`,
      `trusted_hash = ${JSON.stringify(profileHash)}`,
      '',
    ].join('\n'), 'utf8')
    await writeFile(join(projectFolder, 'config.toml'), [
      '[[hooks.UserPromptSubmit]]',
      '[[hooks.UserPromptSubmit.hooks]]',
      'type = "command"',
      'command = "printf \'{}\'"',
      '',
    ].join('\n'), 'utf8')

    // Present but unselected profile config is tracked as disabled.
    const unselected = discoverHooks(workspace, { ...isolate, bypassHookTrust: false })
    const unselectedProfileLayer = unselected.layers.find((layer) => layer.layerId === 'user-profile')
    assert.equal(unselectedProfileLayer.enabled, false)
    assert.equal(unselectedProfileLayer.disabledReason, 'profile_not_selected')
    assert.equal(unselectedProfileLayer.configPath, profilePath)
    assert.equal(unselected.hooks.some((entry) => entry.layerId === 'user-profile'), false)

    // Untrusted project layer is tracked with disabled_reason.
    const untrusted = discoverHooks(workspace, { ...isolate, bypassHookTrust: false, codexProfile: 'work' })
    const projectLayer = untrusted.layers.find((layer) => layer.layerId === 'project')
    assert.equal(projectLayer.enabled, false)
    assert.equal(projectLayer.disabledReason, 'project_not_trusted')
    const userEntries = untrusted.hooks.filter((entry) => entry.eventName === 'SessionStart')
    assert.equal(userEntries.length, 2)
    assert.deepEqual(userEntries.map((entry) => entry.layerId), ['user', 'user-profile'])
    const profileEntry = userEntries.find((entry) => entry.layerId === 'user-profile')
    assert.equal(profileEntry.hook.officialKey, `${profilePath}:session_start:0:0`)
    assert.equal(profileEntry.hook.hookSource, 'user')
    assert.equal(profileEntry.hook.origin.layer, 'user-profile')
    assert.equal(profileEntry.hook.trustStatus, 'trusted')
    assert.equal(profileEntry.hook.stateOrigins.trustedHash, 'user-profile')
    assert.equal(profileEntry.hook.allowed, true)
    const profileLayerRecord = untrusted.layers.find((layer) => layer.layerId === 'user-profile')
    assert.equal(profileLayerRecord.enabled, true)
    assert.equal(profileLayerRecord.origin, 'config-user-profile')
    assert.equal(profileLayerRecord.order > untrusted.layers.find((layer) => layer.layerId === 'user').order, true)
    assert.equal(profileLayerRecord.order > untrusted.layers.find((layer) => layer.layerId === 'managed-requirements').order, true)

    // Missing selected profile is surfaced as disabled.
    const missingProfile = discoverHooks(workspace, { ...isolate, bypassHookTrust: true, codexProfile: 'missing' })
    const missingLayer = missingProfile.layers.find((layer) => layer.layerId === 'user-profile')
    assert.equal(missingLayer.disabledReason, 'missing_profile_config')

    // Trusted project layer becomes active in precedence order.
    const trustedProject = discoverHooks(workspace, { ...isolate, bypassHookTrust: true, trustProject: true, codexProfile: 'work' })
    const activeProject = trustedProject.layers.find((layer) => layer.layerId === 'project')
    assert.equal(activeProject.enabled, true)
    assert.equal(activeProject.disabledReason, undefined)
    const projectEntry = trustedProject.hooks.find((entry) => entry.eventName === 'UserPromptSubmit')
    assert.equal(projectEntry.layerId, 'project')

    // Session-flag TOML hooks use official synthetic key/source and hash.
    const sessionFlagsToml = [
      '[[hooks.PreToolUse]]',
      '[[hooks.PreToolUse.hooks]]',
      'type = "command"',
      `command = ${JSON.stringify(baseCommand)}`,
      '',
      '[hooks.state."/<session-flags>/config.toml:pre_tool_use:0:0"]',
      'enabled = true',
      'trusted_hash = "sha256:unused"',
      '',
    ].join('\n')
    const flagged = discoverHooks(workspace, {
      ...isolate,
      bypassHookTrust: false,
      sessionFlagsToml,
    })
    const sessionEntry = flagged.hooks.find((entry) => entry.eventName === 'PreToolUse')
    assert.ok(sessionEntry)
    assert.equal(sessionEntry.layerId, 'session-flags')
    assert.equal(sessionEntry.hook.sourcePath, '/<session-flags>/config.toml')
    assert.equal(sessionEntry.hook.officialKey, '/<session-flags>/config.toml:pre_tool_use:0:0')
    assert.equal(sessionEntry.hook.hookSource, 'session_flags')
    assert.equal(sessionEntry.hook.hash, 'sha256:3d5c2bc0fbf828a81019a65e4b2e9cf1145f5d6e5f1975724e6eab5c5442215a')
    assert.equal(sessionEntry.hook.stateOrigins.enabled, 'session-flags')
    assert.equal(sessionEntry.hook.stateOrigins.trustedHash, 'session-flags')
    assert.equal(sessionEntry.hook.trustStatus, 'modified')
    // Session-layer options override session-flag state field-wise.
    const flaggedOverride = discoverHooks(workspace, {
      ...isolate,
      bypassHookTrust: true,
      sessionFlagsToml,
      hookStates: {
        '/<session-flags>/config.toml:pre_tool_use:0:0': {
          enabled: false,
          trustedHash: sessionEntry.hook.hash,
        },
      },
    })
    const overridden = flaggedOverride.hooks.find((entry) => entry.eventName === 'PreToolUse')
    assert.equal(overridden.hook.enabled, false)
    assert.equal(overridden.hook.allowed, false)
    assert.equal(overridden.hook.stateOrigins.enabled, 'session-overrides')
    assert.equal(overridden.hook.stateOrigins.trustedHash, 'session-overrides')
    assert.equal(overridden.hook.trustStatus, 'trusted')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('requirements layer composition merges hooks high-priority-first and fails closed on managed_dir conflicts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-requirements-'))
  try {
    const home = join(dir, 'home')
    const workspace = join(dir, 'workspace')
    await mkdir(home, { recursive: true })
    await mkdir(workspace, { recursive: true })
    const isolate = {
      codexHome: home,
      systemConfigPath: join(dir, 'no-system.toml'),
      requirementsPath: join(dir, 'no-requirements.toml'),
      legacyManagedConfigPath: join(dir, 'no-legacy.toml'),
    }
    const lowLayer = {
      source: 'system',
      path: join(dir, 'low-requirements.toml'),
      text: [
        'allow_managed_hooks_only = true',
        '',
        '[[hooks.SessionStart]]',
        '[[hooks.SessionStart.hooks]]',
        'type = "command"',
        'command = "printf \'low\'"',
        '',
      ].join('\n'),
    }
    const highLayer = {
      source: 'cloud',
      path: join(dir, 'high-requirements.toml'),
      text: [
        'allow_managed_hooks_only = false',
        '',
        '[[hooks.SessionStart]]',
        '[[hooks.SessionStart.hooks]]',
        'type = "command"',
        'command = "printf \'high\'"',
        '',
      ].join('\n'),
    }
    const composed = discoverHooks(workspace, {
      ...isolate,
      bypassHookTrust: false,
      requirementsLayers: [
        { ...lowLayer, managedDir: '/managed/shared' },
        { ...highLayer, managedDir: '/managed/shared' },
      ],
    })
    assert.equal(composed.allowManagedHooksOnly, false)
    const managedHooks = composed.hooks.filter((entry) => entry.layerId === 'managed-requirements')
    assert.equal(managedHooks.length, 2)
    // Requirements hook groups append high-priority-first.
    assert.equal(managedHooks[0].hook.command, `printf 'high'`)
    assert.equal(managedHooks[1].hook.command, `printf 'low'`)
    assert.equal(managedHooks[0].hook.sourcePath, '/managed/shared')
    assert.equal(managedHooks[0].hook.officialKey, '/managed/shared:session_start:0:0')
    assert.equal(managedHooks[0].hook.hookSource, 'cloud_requirements')
    assert.equal(managedHooks[0].hook.isManaged, true)
    assert.equal(managedHooks[0].hook.trustStatus, 'managed')
    const managedLayer = composed.layers.find((layer) => layer.layerId === 'managed-requirements')
    assert.equal(managedLayer.requirementSource, 'cloud')

    // Scalar allow_managed_hooks_only follows higher-precedence layer.
    const composedTrue = discoverHooks(workspace, {
      ...isolate,
      bypassHookTrust: true,
      requirementsLayers: [
        { ...lowLayer, allowManagedHooksOnly: true, managedDir: '/managed/shared' },
        { ...highLayer, allowManagedHooksOnly: false, managedDir: '/managed/shared' },
      ],
    })
    assert.equal(composedTrue.allowManagedHooksOnly, false)
    assert.equal(composedTrue.layers.some((layer) => layer.layerId === 'user'), true)

    // Conflicting active managed_dir fails closed: no managed hooks are loaded.
    const conflicted = discoverHooks(workspace, {
      ...isolate,
      bypassHookTrust: true,
      requirementsLayers: [
        { ...lowLayer, managedDir: '/managed/a' },
        { ...highLayer, managedDir: '/managed/b' },
      ],
    })
    assert.equal(conflicted.hooks.some((entry) => entry.layerId === 'managed-requirements'), false)
    assert.equal(conflicted.warnings.some((warning) => warning.includes('managed_dir')), true)
    const conflictedLayer = conflicted.layers.find((layer) => layer.layerId === 'managed-requirements')
    assert.equal(conflictedLayer.enabled, false)
    assert.equal(conflictedLayer.disabledReason, 'managed_dir_conflict')

    // allow_managed_hooks_only hides non-managed layers but keeps managed hooks.
    const managedOnly = discoverHooks(workspace, {
      ...isolate,
      bypassHookTrust: true,
      requirementsLayers: [
        { ...lowLayer, allowManagedHooksOnly: true, managedDir: '/managed/shared' },
      ],
    })
    assert.equal(managedOnly.allowManagedHooksOnly, true)
    assert.equal(managedOnly.hooks.every((entry) => entry.layerId === 'managed-requirements'), true)
    const userLayer = managedOnly.layers.find((layer) => layer.layerId === 'user')
    assert.equal(userLayer.enabled, false)
    assert.equal(userLayer.disabledReason, 'disabled_by_allow_managed_hooks_only')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Round 7 shadow context hashes, RLite world state, AGENTS.md, and tool search payloads match official', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-round7-'))
  try {
    await writeFile(join(dir, 'AGENTS.md'), 'Use concise answers.\n', 'utf8')
    assert.deepEqual(shadowModelCatalogHashes(), {
      modelCatalog: 'ea1a55de2973a50e2e404222c5499c24df5591ed',
      modelCatalogChange: '1249afa31bb6ca3f3209d8debe2bd75f03e223a0',
    })
    assert.equal(shadowBaseInstructions('gpt-5.5').length, 21459)
    assert.equal(shadowBaseInstructions('gpt-6.2-sol').length, 25933)
    const agents = shadowAgentsMd(dir)
    assert.equal(agents.snapshot.directory, dir)
    assert.equal(agents.snapshot.text, 'Use concise answers.\n')
    assert.match(agents.userMessageText, /^# AGENTS\.md instructions for /)
    const withAgents = buildInitialShadowContext({
      sessionId: 'round7-agents',
      cwd: dir,
      model: 'gpt-5.5',
      policy: { mode: 'read-only', workspaceRoot: dir, approval: 'ask' },
    })
    assert.equal(withAgents.worldStateWithoutInput.state.agents_md, undefined)
    assert.equal(withAgents.worldStateWithoutInput.state.environments, undefined)
    assert.equal(withAgents.agentsWorldStatePatch.full, false)
    assert.equal(withAgents.agentsWorldStatePatch.state.agents_md.text, 'Use concise answers.\n')
    assert.equal(withAgents.agentsUserMessage.content.length, 2)
    const rlite = buildInitialShadowContext({
      sessionId: 'round7-rlite',
      cwd: dir,
      model: 'gpt-6.2-sol',
      policy: { mode: 'read-only', workspaceRoot: dir, approval: 'ask' },
    })
    assert.deepEqual(rlite.worldState.state.model, {
      model: 'gpt-6.2-sol',
      instructions: '440b3749b9afb75ffe5450aa278279d15894564e',
    })
    assert.deepEqual(rlite.worldState.state.multi_agent_mode, {
      mode: 'explicitRequestOnly',
      usage_hint_hash: '288fbaaba4ce0b63e4443b2df37dce92bfe45839',
    })
    assert.equal(rlite.worldState.state.multi_agent_usage_hint, '288fbaaba4ce0b63e4443b2df37dce92bfe45839')
    assert.deepEqual(deferredToolNamesFromSearchOutput('Available deferred tools: spawn_agent'), ['spawn_agent'])
    const payload = toolSearchOutputPayload(['spawn_agent'], new Map([
      ['spawn_agent', { type: 'function', name: 'spawn_agent', description: 'Spawn a child agent.', parameters: { type: 'object' } }],
    ]), {})
    assert.equal(payload.length, 1)
    assert.equal(payload[0].type, 'namespace')
    assert.equal(payload[0].name, 'multi_agent_v1')
    assert.equal(payload[0].tools[0].name, 'spawn_agent')
    assert.equal(payload[0].tools[0].type, 'function')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Round 8 RLite initial items, custom model catalog, and compaction sidecar persistence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-round8-'))
  const previousCodexHome = process.env.CODEX_HOME
  try {
    const codexHome = join(dir, 'codex-home')
    await mkdir(codexHome, { recursive: true })
    const template = await readFile(new URL('../assets/gpt-5.5/instructions.md', import.meta.url), 'utf8')
    const fixture = JSON.parse(await readFile(new URL('../scripts/fixtures/models-catalog-gpt-5.5.json', import.meta.url), 'utf8'))
    fixture.models[0].comp_hash = '2911'
    fixture.models[0].model_messages = { instructions_template: template }
    const catalogPath = join(codexHome, 'models-catalog.json')
    await writeFile(catalogPath, JSON.stringify(fixture), 'utf8')
    await writeFile(join(codexHome, 'config.toml'), `model_catalog_json = ${JSON.stringify(catalogPath)}\n`, 'utf8')
    resetCustomModelCatalogCache()
    assert.equal(shadowBaseInstructions('gpt-5.5-alt', { codexHome }).length, 21299)
    assert.equal(shadowCompHash('gpt-5.5-alt', { codexHome }), '2911')
    assert.deepEqual(shadowModelCatalogHashes({ codexHome }), {
      modelCatalog: 'ea1a55de2973a50e2e404222c5499c24df5591ed',
      modelCatalogChange: 'ac203c904e8ea2b62419de56ecd37acd45a7eeaa',
    })
    resetCustomModelCatalogCache()

    const rlite = buildInitialShadowContext({
      sessionId: 'round8-rlite',
      cwd: dir,
      model: 'gpt-6.2-sol',
      policy: { mode: 'read-only', workspaceRoot: dir, approval: 'ask' },
      turnId: '11111111-1111-4111-8111-111111111111',
      time: 1700000000.5,
    })
    assert.equal(rlite.worldState.state.top_level_tools !== undefined, true)
    assert.equal(rlite.worldState.state.skills.includeInstructions, true)
    assert.equal(rlite.developerMessage.content[0].text.includes('### How to use skills'), false)
    assert.deepEqual(rlite.initialResponseItems.map((item) => item.type), ['message', 'message', 'message', 'message'])
    assert.equal(rlite.initialResponseItems[0].internal_chat_message_metadata_passthrough.content_item_kinds[0], 'model.base_instructions')
    assert.equal(rlite.initialResponseItems[1].internal_chat_message_metadata_passthrough.content_item_kinds[0], 'host_skills.instructions')
    assert.equal(rlite.initialResponseItems[2].internal_chat_message_metadata_passthrough.content_item_kinds[0], 'multi_agent.role_instructions')
    assert.equal(rlite.initialResponseItems[3].internal_chat_message_metadata_passthrough.content_item_kinds[0], 'multi_agent.mode_instructions')
    const classic = buildInitialShadowContext({
      sessionId: 'round8-classic',
      cwd: dir,
      model: 'gpt-5.5',
      policy: { mode: 'read-only', workspaceRoot: dir, approval: 'ask' },
    })
    assert.equal(classic.developerMessage.content[0].text.includes('### How to use skills'), true)
    assert.equal(classic.worldState.state.top_level_tools, undefined)

    const sortDeep = (value) => {
      if (Array.isArray(value)) return value.map(sortDeep)
      if (value !== null && typeof value === 'object') {
        return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortDeep(value[key])]))
      }
      return value
    }
    const sample = {
      type: 'namespace',
      name: 'ns',
      description: '',
      tools: [{ type: 'function', name: 't', description: 'd', parameters: { type: 'object', properties: {} } }],
    }
    const hashes = topLevelToolsHashes([sample])
    assert.deepEqual(Object.keys(hashes), ['ns', 'ns.t'])
    assert.equal(hashes.ns, createHash('sha1').update(JSON.stringify(sortDeep({ type: 'namespace', name: 'ns', description: '' }))).digest('hex'))
    assert.equal(hashes['ns.t'], createHash('sha1').update(JSON.stringify(sortDeep(sample.tools[0]))).digest('hex'))

    const outputs = join(dir, 'outputs')
    rememberCompactionResponseId('sess-round8-cold', 'resp-cold-1', { hookOutputDir: outputs })
    const sidecar = join(outputs, '.state', 'compaction-response-ids', 'sess-round8-cold.json')
    assert.equal((await stat(sidecar)).mode & 0o777, 0o600)
    assert.equal((await stat(dirname(sidecar))).mode & 0o777, 0o700)
    clearCompactionResponseIds('sess-round8-cold')
    assert.equal(compactionResponseIdFor('sess-round8-cold', 0, { hookOutputDir: outputs }), 'resp-cold-1')
    rememberCompactionResponseId('sess-round8-cold', 'resp-cold-2', { hookOutputDir: outputs })
    clearCompactionResponseIds('sess-round8-cold')
    assert.equal(compactionResponseIdFor('sess-round8-cold', 1, { hookOutputDir: outputs }), 'resp-cold-2')
    clearCompactionResponseIds('sess-round8-cold')
  } finally {
    resetCustomModelCatalogCache()
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previousCodexHome
    await rm(dir, { recursive: true, force: true })
  }
})

test('Round 9 compaction sidecar cold-resumes/recovers and token-budget initial context matches official', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-round9-'))
  try {
    const outputs = join(dir, 'outputs')
    rememberCompactionResponseId('sess-r9-multi', 'resp-a', { hookOutputDir: outputs })
    clearCompactionResponseIds('sess-r9-multi')
    rememberCompactionResponseId('sess-r9-multi', 'resp-b', { hookOutputDir: outputs })
    const sidecar = join(outputs, '.state', 'compaction-response-ids', 'sess-r9-multi.json')
    assert.deepEqual(JSON.parse(await readFile(sidecar, 'utf8')), {
      version: 1,
      responseIds: ['resp-a', 'resp-b'],
    })
    clearCompactionResponseIds('sess-r9-multi')
    assert.equal(compactionResponseIdFor('sess-r9-multi', 0, { hookOutputDir: outputs }), 'resp-a')
    assert.equal(compactionResponseIdFor('sess-r9-multi', 1, { hookOutputDir: outputs }), 'resp-b')
    assert.equal(compactionResponseIdFor('sess-r9-multi', 2, { hookOutputDir: outputs }), null)
    const sidecarDir = dirname(sidecar)
    const { readdir } = await import('node:fs/promises')
    assert.equal((await readdir(sidecarDir)).some((name) => name.includes('.tmp-')), false)

    const corruptSidecar = join(outputs, '.state', 'compaction-response-ids', 'sess-r9-corrupt.json')
    await mkdir(dirname(corruptSidecar), { recursive: true, mode: 0o700 })
    await writeFile(corruptSidecar, '{bad json', 'utf8')
    clearCompactionResponseIds('sess-r9-corrupt')
    assert.equal(compactionResponseIdFor('sess-r9-corrupt', 0, { hookOutputDir: outputs }), null)
    rememberCompactionResponseId('sess-r9-corrupt', 'resp-c', { hookOutputDir: outputs })
    clearCompactionResponseIds('sess-r9-corrupt')
    assert.equal(compactionResponseIdFor('sess-r9-corrupt', 0, { hookOutputDir: outputs }), 'resp-c')
    assert.deepEqual(JSON.parse(await readFile(corruptSidecar, 'utf8')).responseIds, ['resp-c'])

    const { resetTokenBudgetRuntime, setTokenBudgetRuntimeConfig } = await import('../src/token-budget-runtime.js')
    setTokenBudgetRuntimeConfig({ enabled: true, contextWindowAsToolOutput: true })
    try {
      const context = buildInitialShadowContext({
        sessionId: 'sess-r9-tb',
        cwd: dir,
        model: 'gpt-5.5',
        policy: { mode: 'read-only', workspaceRoot: dir, approval: 'ask' },
        turnId: '11111111-1111-4111-8111-111111111111',
        time: 1700000000.5,
      })
      assert.equal(context.worldState.state.context_window, '/root')
      const last = context.initialResponseItems.at(-1)
      assert.equal(last.type, 'function_call_output')
      assert.equal(last.name, 'thread_hint')
      assert.equal(last.namespace, 'agent')
      assert.match(last.output, /^Agent name: \/root\nFirst context window id: /)
      assert.equal(last.internal_chat_message_metadata_passthrough.turn_id, '11111111-1111-4111-8111-111111111111')
      assert.equal(last.internal_chat_message_metadata_passthrough.create_time, 1700000000.5)
      assert.equal(context.initialTokenBudgetItem, last)
    } finally {
      resetTokenBudgetRuntime()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('shadow AGENTS.md matches context global precedence and project-doc separators', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-shadow-agents-'))
  const codexHome = await mkdtemp(join(tmpdir(), 'codex-hooks-shadow-agents-home-'))
  const emptyDir = await mkdtemp(join(tmpdir(), 'codex-hooks-shadow-agents-empty-'))
  try {
    await mkdir(join(dir, '.git'))
    await mkdir(join(dir, 'sub'), { recursive: true })
    await writeFile(join(dir, 'AGENTS.md'), 'project root', 'utf8')
    await writeFile(join(dir, 'sub', 'AGENTS.md'), 'project sub', 'utf8')
    await writeFile(join(codexHome, 'AGENTS.md'), 'global default', 'utf8')
    await writeFile(join(codexHome, 'AGENTS.override.md'), 'global override', 'utf8')
    const sub = join(dir, 'sub')
    const agents = shadowAgentsMd(sub, { codexHome })
    assert.equal(agents.snapshot.directory, sub)
    assert.equal(agents.snapshot.text, 'global override\n\n--- project-doc ---\n\nproject root\n\nproject sub')
    assert.equal(
      agents.userMessageText,
      `# AGENTS.md instructions for ${sub}\n\n<INSTRUCTIONS>\nglobal override\n\n--- project-doc ---\n\nproject root\n\nproject sub\n</INSTRUCTIONS>`,
    )
    const globalOnly = shadowAgentsMd(emptyDir, { codexHome })
    assert.equal(globalOnly.snapshot.directory, undefined)
    assert.equal(globalOnly.snapshot.text, 'global override')
    assert.equal(
      globalOnly.userMessageText,
      '# AGENTS.md instructions\n\n<INSTRUCTIONS>\nglobal override\n</INSTRUCTIONS>',
    )
    const seeded = buildInitialShadowContext({
      sessionId: 'round-shadow-global',
      cwd: sub,
      model: 'gpt-5.5',
      policy: { mode: 'read-only', workspaceRoot: sub, approval: 'ask' },
      codexHome,
    })
    assert.equal(
      seeded.agentsWorldStatePatch.state.agents_md.text,
      'global override\n\n--- project-doc ---\n\nproject root\n\nproject sub',
    )
    assert.equal(
      seeded.agentsUserMessage.content[0].text,
      `# AGENTS.md instructions for ${sub}\n\n<INSTRUCTIONS>\nglobal override\n\n--- project-doc ---\n\nproject root\n\nproject sub\n</INSTRUCTIONS>`,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(codexHome, { recursive: true, force: true })
    await rm(emptyDir, { recursive: true, force: true })
  }
})

test('shadow environment context and world state include subagents and handle no-env sessions', async () => {
  const { rememberSubagentPath, resetSubagentPaths } = await import('../src/subagent-paths.js')
  resetSubagentPaths()
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-shadow-subagents-'))
  try {
    await writeFile(join(dir, 'AGENTS.md'), 'shadow project', 'utf8')
    rememberSubagentPath('shadow-root', { taskPath: '/root', rootId: 'shadow-root', name: 'root' })
    rememberSubagentPath('shadow-child', {
      taskPath: '/root/worker',
      parentPath: '/root',
      rootId: 'shadow-root',
      name: 'worker',
      nickname: 'Atlas',
      reference: 'child-1',
    })
    const rootCtx = buildInitialShadowContext({
      sessionId: 'shadow-root',
      cwd: dir,
      model: 'gpt-6.3-astra',
      policy: { mode: 'read-only', workspaceRoot: dir, approval: 'ask' },
    })
    assert.match(
      rootCtx.envContextText,
      /  <subagents>\n    <agent name="\/root\/worker" \/>\n  <\/subagents>\n<\/environment_context>$/,
    )
    assert.equal(rootCtx.worldState.state.environments.subagents, '<agent name="/root/worker" />')
    assert.equal(rootCtx.worldState.state.environments.environments.local.cwd, dir)

    rememberSubagentPath('shadow-noenv', {
      taskPath: '/root',
      rootId: 'shadow-noenv',
      name: 'root',
      environmentIds: [],
    })
    rememberSubagentPath('shadow-noenv-child', {
      taskPath: '/root/helper',
      parentPath: '/root',
      rootId: 'shadow-noenv',
      name: 'helper',
      reference: 'child-2',
    })
    const noEnv = buildInitialShadowContext({
      sessionId: 'shadow-noenv',
      cwd: dir,
      model: 'gpt-6.3-astra',
      policy: { mode: 'workspace-write', workspaceRoot: dir, approval: 'ask' },
    })
    assert.match(
      noEnv.envContextText,
      /^<environment_context>\n  <current_date>\d{4}-\d{2}-\d{2}<\/current_date>\n  <timezone>[^<]+<\/timezone>\n  <subagents>\n    <agent name="\/root\/helper" \/>\n  <\/subagents>\n<\/environment_context>$/,
    )
    assert.doesNotMatch(noEnv.envContextText, /<cwd>|<shell>|<filesystem>/)
    assert.deepEqual(noEnv.worldState.state.environments.environments, {})
    assert.equal(noEnv.worldState.state.environments.filesystem, undefined)
    assert.equal(noEnv.worldState.state.environments.subagents, '<agent name="/root/helper" />')
    assert.deepEqual(noEnv.agentsWorldStatePatch.state.environments, noEnv.worldState.state.environments)

    const childNoEnv = buildInitialShadowContext({
      sessionId: 'shadow-child-noenv-session',
      agentId: 'shadow-child',
      cwd: dir,
      model: 'gpt-6.2-sol',
      policy: { mode: 'read-only', workspaceRoot: dir, approval: 'ask' },
      environmentIds: [],
    })
    assert.match(childNoEnv.envContextText, /<current_date>/)
    assert.doesNotMatch(childNoEnv.envContextText, /<cwd>|<filesystem>|<subagents>/)
    assert.deepEqual(childNoEnv.worldState.state.environments.environments, {})
  } finally {
    resetSubagentPaths()
    await rm(dir, { recursive: true, force: true })
  }
})

test('shadow environment timezone honors session cache and configured static zones instead of host time', async () => {
  const previousTz = process.env.TZ
  process.env.TZ = 'Asia/Shanghai'
  const {
    resetPresetTransportConfig,
    registerBridgeEnvironmentTimezone,
  } = await import('../src/preset-config.js')
  const { rememberSessionEnvironmentTimezone } = await import('../src/proxy-timezone.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-shadow-tz-'))
  try {
    resetPresetTransportConfig()
    rememberSessionEnvironmentTimezone('shadow-tz-session', 'America/New_York')
    const policy = { mode: 'read-only', workspaceRoot: dir, approval: 'ask' }
    const cached = buildInitialShadowContext({
      sessionId: 'shadow-tz-session',
      cwd: dir,
      model: 'gpt-5.5',
      policy,
    })
    assert.match(cached.envContextText, /<timezone>America\/New_York<\/timezone>/)
    const dispose = registerBridgeEnvironmentTimezone('codex-replica', 'Europe/Berlin')
    try {
      const staticZone = buildInitialShadowContext({
        sessionId: 'shadow-tz-static',
        cwd: dir,
        model: 'gpt-5.5',
        policy,
      })
      assert.match(staticZone.envContextText, /<timezone>Europe\/Berlin<\/timezone>/)
      assert.doesNotMatch(staticZone.envContextText, /<timezone>Asia\/Shanghai<\/timezone>/)
    } finally {
      dispose()
    }
    const explicit = buildInitialShadowContext({
      sessionId: 'shadow-tz-explicit',
      cwd: dir,
      model: 'gpt-5.5',
      policy,
      environmentTimezone: 'America/Chicago',
    })
    assert.match(explicit.envContextText, /<timezone>America\/Chicago<\/timezone>/)
  } finally {
    resetPresetTransportConfig()
    if (previousTz === undefined) delete process.env.TZ
    else process.env.TZ = previousTz
    await rm(dir, { recursive: true, force: true })
  }
})

test('SessionStart sources map startup/resume/clear/fork and pending compact runs at the next turn', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-session-start-sources-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home, { recursive: true })
    const logs = {
      startup: join(dir, 'startup.jsonl'),
      resume: join(dir, 'resume.jsonl'),
      clear: join(dir, 'clear.jsonl'),
      fork: join(dir, 'fork.jsonl'),
      compact: join(dir, 'compact.jsonl'),
    }
    const logCommand = (log, output = '{}') =>
      `cat >> ${JSON.stringify(log)}; printf '\\n' >> ${JSON.stringify(log)}; printf ${JSON.stringify(output)}`
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        SessionStart: [
          { matcher: 'startup', hooks: [{ type: 'command', command: logCommand(logs.startup) }] },
          { matcher: 'resume', hooks: [{ type: 'command', command: logCommand(logs.resume) }] },
          { matcher: 'clear', hooks: [{ type: 'command', command: logCommand(logs.clear) }] },
          { matcher: 'fork', hooks: [{ type: 'command', command: logCommand(logs.fork, JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'fork-context' } })) }] },
          { matcher: 'compact', hooks: [{ type: 'command', command: logCommand(logs.compact, JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'compact-context' } })) }] },
        ],
      },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      workingDirectory: { async ensure() { return dir } },
      get() { return undefined },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    const lineCount = async (path) => {
      try {
        return (await readFile(path, 'utf8')).split('\n').filter(Boolean).length
      } catch {
        return 0
      }
    }
    const readLast = async (path) => {
      const lines = (await readFile(path, 'utf8')).trim().split('\n')
      return JSON.parse(lines.at(-1))
    }
    const injected = []
    const makeAgent = (id, header = {}) => ({
      id,
      session: {
        id,
        header: { id, ...header },
        snapshotEvents: () => [],
        requestHeader: () => ({ config: { provider: 'codex-replica', model: 'gpt-5.5' } }),
        append() {},
      },
      model: { current: () => ({ provider: 'codex-replica', model: 'gpt-5.5' }) },
      inject(message) { injected.push({ id, message }) },
      steer() {},
    })
    await listeners.get('agent/created')({ agent: makeAgent('sess-startup'), source: 'startup', signal: undefined })
    assert.equal((await readLast(logs.startup)).source, 'startup')
    await listeners.get('agent/created')({ agent: makeAgent('sess-resume'), source: 'resume', signal: undefined })
    assert.equal((await readLast(logs.resume)).source, 'resume')
    await listeners.get('agent/created')({ agent: makeAgent('sess-clear'), source: 'clear', signal: undefined })
    assert.equal((await readLast(logs.clear)).source, 'clear')
    await listeners.get('agent/created')({ agent: makeAgent('sess-fork', { isSeeded: true }), source: 'startup', signal: undefined })
    assert.equal((await readLast(logs.fork)).source, 'fork')
    assert.equal((await lineCount(logs.startup)), 1)
    assert.equal(injected.some((entry) => entry.id === 'sess-fork' && entry.message.content[0].text === 'fork-context'), true)
    await listeners.get('agent/created')({ agent: makeAgent('sess-fork-parent', { parentSession: 'parent-sess' }), source: 'startup', signal: undefined })
    assert.equal((await lineCount(logs.fork)), 2)
    assert.equal((await readLast(logs.fork)).source, 'fork')

    const compactSession = { id: 'sess-compact-after', header: { id: 'sess-compact-after' } }
    await listeners.get('session/event')(compactSession, { type: 'compaction/start', data: {} })
    await listeners.get('session/event')(compactSession, { type: 'compaction/end', data: {} })
    assert.equal(await lineCount(logs.compact), 0)
    const compactAgent = makeAgent('sess-compact-after')
    const message = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'continue' }] }
    const result = await listeners.get('agent/pre-step')(
      { agent: compactAgent, messages: [message], signal: undefined },
      async () => ({ kind: 'enter', messages: [message] }),
    )
    assert.equal(result.kind, 'enter')
    const context = result.messages.find((item) => item.source?.kind === 'codex-hook')
    assert.ok(context)
    assert.match(context.content[0].text, /compact-context/)
    const compactPayload = await readLast(logs.compact)
    assert.equal(compactPayload.hook_event_name, 'SessionStart')
    assert.equal(compactPayload.source, 'compact')
    assert.equal(await lineCount(logs.compact), 1)
    // A second step does not re-run the consumed source.
    await listeners.get('agent/pre-step')(
      { agent: compactAgent, messages: [message], signal: undefined },
      async () => ({ kind: 'enter', messages: [message] }),
    )
    assert.equal(await lineCount(logs.compact), 1)
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('token-budget reset completion queues SessionStart compact for the next pre-step', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-tb-compact-source-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home, { recursive: true })
    const compactLog = join(dir, 'compact.jsonl')
    const command = `cat >> ${JSON.stringify(compactLog)}; printf '\\n' >> ${JSON.stringify(compactLog)}; printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"tb-compact-context"}}'`
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        SessionStart: [{ matcher: 'compact', hooks: [{ type: 'command', command }] }],
      },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const { performTokenBudgetReset } = await import('../src/context.js')
    const { normalizeTokenBudgetConfig } = await import('../src/token-budget.js')
    const { resetTokenBudgetRuntime } = await import('../src/token-budget-runtime.js')
    const listeners = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      workingDirectory: { async ensure() { return dir } },
      get() { return undefined },
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    resetTokenBudgetRuntime()
    try {
      const appended = []
      const agent = {
        id: 'sess-tb-compact-source',
        model: { current: () => ({ provider: 'codex-replica', model: 'gpt-5.5' }) },
        session: {
          id: 'sess-tb-compact-source',
          header: { id: 'sess-tb-compact-source', cwd: dir },
          snapshotEvents: () => appended.slice(),
          surface: { nodes: [] },
          eventAt: () => undefined,
          requestHeader: () => ({ config: { provider: 'codex-replica', model: 'gpt-5.5' } }),
          append(type, data, options = {}) {
            const event = { type, data, seq: appended.length, ...options }
            appended.push(event)
            return event
          },
        },
        inject() {},
        steer() {},
      }
      const reset = await performTokenBudgetReset(agent, ctx, {
        trigger: 'manual',
        sourceCommandId: 'cmd-tb',
        tokenBudget: normalizeTokenBudgetConfig({ enabled: true }),
        hookOptions: { enabled: false },
        model: 'gpt-5.5',
        rawConfig: { environmentTimezone: 'UTC', env: process.env },
      })
      assert.ok(reset)
      assert.equal(existsSync(compactLog), false)
      const message = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'after reset' }] }
      const result = await listeners.get('agent/pre-step')(
        { agent, messages: [message], signal: undefined },
        async () => ({ kind: 'enter', messages: [message] }),
      )
      assert.equal(result.kind, 'enter')
      const context = result.messages.find((item) => item.source?.kind === 'codex-hook')
      assert.ok(context)
      assert.match(context.content[0].text, /tb-compact-context/)
      const payloads = (await readFile(compactLog, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
      assert.equal(payloads.length, 1)
      assert.equal(payloads[0].hook_event_name, 'SessionStart')
      assert.equal(payloads[0].source, 'compact')
    } finally {
      resetTokenBudgetRuntime()
    }
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('subagent role propagates to SubagentStart/Stop matchers, payloads, tool hooks, and ModelRequest hooks', async () => {
  const { registerTools } = await import('../src/tools.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-subagent-role-'))
  const previous = process.env.CODEX_HOME
  try {
    const home = join(dir, 'home')
    await mkdir(home, { recursive: true })
    const logs = {
      startExplorer: join(dir, 'start-explorer.jsonl'),
      startDefault: join(dir, 'start-default.jsonl'),
      stopExplorer: join(dir, 'stop-explorer.jsonl'),
      stopDefault: join(dir, 'stop-default.jsonl'),
      preTool: join(dir, 'pre-tool.jsonl'),
      modelRequest: join(dir, 'model-request.jsonl'),
    }
    const logCommand = (log, output = '{}') =>
      `cat >> ${JSON.stringify(log)}; printf '\\n' >> ${JSON.stringify(log)}; printf ${JSON.stringify(output)}`
    await writeFile(join(home, 'hooks.json'), JSON.stringify({
      hooks: {
        SubagentStart: [
          { matcher: 'explorer', hooks: [{ type: 'command', command: logCommand(logs.startExplorer, JSON.stringify({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: 'explorer-start' } })) }] },
          { matcher: 'default', hooks: [{ type: 'command', command: logCommand(logs.startDefault) }] },
        ],
        SubagentStop: [
          { matcher: 'explorer', hooks: [{ type: 'command', command: logCommand(logs.stopExplorer) }] },
          { matcher: 'default', hooks: [{ type: 'command', command: logCommand(logs.stopDefault) }] },
        ],
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: logCommand(logs.preTool) }] },
        ],
        PreModelRequest: [
          { hooks: [{ type: 'command', command: logCommand(logs.modelRequest) }] },
        ],
      },
    }), 'utf8')
    process.env.CODEX_HOME = home
    const listeners = new Map()
    const tools = new Map()
    const childSessions = new Map()
    const ctx = {
      on(event, handler) { listeners.set(event, handler) },
      workingDirectory: { async ensure() { return dir } },
      tools: {
        register(def) { tools.set(def.name, def); return () => {} },
        getAll() { return [...tools.values()] },
      },
      get(name) {
        if (name === 'subagents') {
          return {
            async startActivation(spec) {
              return { childId: spec.childId, name: 'agent-1', result: new Promise(() => {}), async dispose() {} }
            },
          }
        }
        if (name === 'agents') return { get(id) { return childSessions.get(String(id)) } }
        if (name === 'sessions') return { get(id) { return childSessions.get(String(id))?.session } }
        return undefined
      },
      effect() {},
    }
    registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: join(dir, 'outputs') })
    registerTools(ctx, { hooksBypassTrust: true })
    const parent = {
      id: 'parent-role',
      model: { current: () => ({ provider: 'codex-replica', model: 'gpt-5.5' }) },
      session: {
        id: 'parent-role',
        header: { id: 'parent-role', cwd: dir, origin: 'user' },
        snapshotEvents: () => [{ type: 'turn/start', data: { turn: 1 } }],
        requestHeader: () => ({ config: { provider: 'codex-replica', model: 'gpt-5.5' } }),
      },
      inject() {},
      steer() {},
    }
    const spawned = JSON.parse(await tools.get('spawn_agent').execute(
      { message: 'work', agent_type: 'explorer' },
      { agent: parent, signal: undefined },
    ))
    const childId = spawned.agent_id
    const startPayload = JSON.parse((await readFile(logs.startExplorer, 'utf8')).trim().split('\n').at(-1))
    assert.equal(startPayload.hook_event_name, 'SubagentStart')
    assert.equal(startPayload.agent_type, 'explorer')
    assert.equal(startPayload.agent_id, childId)
    assert.equal(existsSync(logs.startDefault), false)
    const childHeader = { id: childId, origin: 'subagent', parentSession: 'parent-role', delegatingDepth: undefined, cwd: dir }
    const child = {
      id: childId,
      model: { current: () => ({ provider: 'codex-replica', model: 'gpt-6.3-astra' }) },
      session: {
        id: childId,
        header: childHeader,
        snapshotEvents: () => [{ type: 'turn/start', data: { turn: 1 } }],
        requestHeader: () => ({ config: { provider: 'codex-replica', model: 'gpt-6.3-astra' } }),
      },
      inject() {},
      steer() {},
    }
    childSessions.set(childId, child)
    childSessions.set('parent-role', parent)
    await listeners.get('tools/pre-execute')(
      { name: 'exec_command', arguments: { cmd: 'pwd' }, callId: 'call-role', agent: child, signal: undefined },
      async () => ({ kind: 'allow' }),
    )
    const preToolPayload = JSON.parse((await readFile(logs.preTool, 'utf8')).trim().split('\n').at(-1))
    assert.equal(preToolPayload.agent_type, 'explorer')
    assert.equal(preToolPayload.agent_id, childId)
    await runModelRequestHook(ctx, {
      kind: 'sampling',
      requestId: 'req-role',
      attemptNumber: 1,
      sessionId: 'parent-role',
      threadId: childId,
      turnId: 'turn-role',
      cwd: dir,
      transcriptPath: null,
      model: 'gpt-6.3-astra',
      event: 'PreModelRequest',
      agentId: childId,
      agentType: 'default',
    }, { enabled: true, bypassHookTrust: true, cwd: dir, hookOutputDir: join(dir, 'outputs'), agent: child, session: child.session })
    const modelPayload = JSON.parse((await readFile(logs.modelRequest, 'utf8')).trim().split('\n').at(-1))
    assert.equal(modelPayload.agent_id, childId)
    assert.equal(modelPayload.agent_type, 'explorer')
    await listeners.get('agent/turn-stopping')({ agent: child, turn: 1, signal: undefined })
    const stopPayload = JSON.parse((await readFile(logs.stopExplorer, 'utf8')).trim().split('\n').at(-1))
    assert.equal(stopPayload.hook_event_name, 'SubagentStop')
    assert.equal(stopPayload.agent_type, 'explorer')
    assert.equal(stopPayload.agent_id, childId)
    assert.equal(stopPayload.session_id, 'parent-role')
    assert.equal(existsSync(logs.stopDefault), false)
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('shadow base instructions use the synthetic prompt for unmatched models and keep classic/RLite assets', async () => {
  const {
    classicInstructionsText,
    loadGpt6Assets,
    syntheticInstructionsText,
  } = await import('../src/model-profiles.js')
  assert.equal(shadowBaseInstructions('gpt-5.5').length, 21459)
  assert.equal(shadowBaseInstructions('gpt-5.5'), classicInstructionsText(true))
  assert.equal(shadowBaseInstructions('unknown-model'), syntheticInstructionsText(false))
  assert.notEqual(shadowBaseInstructions('unknown-model'), classicInstructionsText(true))
  assert.equal(
    shadowBaseInstructions('unknown-model', { updatePlanEnabled: true }),
    syntheticInstructionsText(true),
  )
  assert.equal(shadowBaseInstructions('deepseek-v4.1-flash'), syntheticInstructionsText(false))
  assert.equal(
    shadowBaseInstructions('openai-codex/gpt-6-luna'),
    loadGpt6Assets('gpt-6-luna').instructions,
  )
  assert.equal(
    shadowBaseInstructions('custom/gpt-6.2-sol'),
    loadGpt6Assets('gpt-6.2-sol').instructions,
  )
})

test('shadow persistent effort injects persistent_mode and deadline budget with world_state hashes', async () => {
  const { createHash } = await import('node:crypto')
  const {
    persistentTurnBudgetForModel,
    renderPersistentModeInstructions,
  } = await import('../src/model-profiles.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-shadow-persistent-'))
  try {
    const turnId = '11111111-1111-4111-8111-111111111111'
    const turnTimeSeconds = Date.UTC(2026, 5, 17, 17, 34, 15) / 1000
    const policy = { mode: 'read-only', workspaceRoot: dir, approval: 'ask' }
    const context = buildInitialShadowContext({
      sessionId: 'shadow-persistent',
      cwd: dir,
      model: 'gpt-6.3-astra',
      effort: 'persistent',
      turnId,
      time: turnTimeSeconds,
      policy,
    })
    const instructions = renderPersistentModeInstructions('gpt-6.3-astra')
    const persistentModeText = `<persistent_mode>\n${instructions}\n</persistent_mode>`
    const contentTexts = context.developerMessage.content.map((part) => part.text)
    const permissionsIndex = contentTexts.findIndex((text) => text.startsWith('<permissions instructions>'))
    const persistentIndex = contentTexts.indexOf(persistentModeText)
    const toolsIndex = contentTexts.findIndex((text) => text.startsWith('<tools>'))
    assert.ok(permissionsIndex >= 0)
    assert.ok(toolsIndex > permissionsIndex)
    assert.ok(persistentIndex > permissionsIndex && persistentIndex < toolsIndex)
    const kinds = context.developerMessage.internal_chat_message_metadata_passthrough.content_item_kinds
    assert.equal(kinds[persistentIndex], 'persistent_mode.instructions')

    const budget = persistentTurnBudgetForModel('gpt-6.3-astra')
    assert.ok(budget)
    const deadlineMessage = budget.deadlineTemplate.replace('{{ deadline }}', '2026-06-18 17:34:15 UTC')
    const budgetText = `<developer_instructions>${budget.instructions}</developer_instructions>\n\n${deadlineMessage}`
    const budgetItem = context.initialResponseItems.find((item) =>
      item.role === 'developer'
      && item.content?.length === 1
      && item.content[0].text === budgetText)
    assert.ok(budgetItem)
    assert.deepEqual(
      budgetItem.internal_chat_message_metadata_passthrough.content_item_kinds,
      ['persistent_mode.turn_budget'],
    )
    assert.deepEqual(context.worldState.state.persistent_mode, {
      instructions: shadowFragmentHash('developer', persistentModeText),
    })
    const expectedInstructionsHash = createHash('sha1')
      .update(JSON.stringify([turnId, budget.instructions]), 'utf8')
      .digest('hex')
    const expectedDeadlineHash = createHash('sha1')
      .update(deadlineMessage, 'utf8')
      .digest('hex')
    assert.deepEqual(context.worldState.state.persistent_turn_budget, {
      instructions: expectedInstructionsHash,
      deadline: expectedDeadlineHash,
    })

    // Non-persistent effort keeps the long-lived world_state section inactive
    // and omits the turn budget section entirely.
    const plain = buildInitialShadowContext({
      sessionId: 'shadow-nonpersistent',
      cwd: dir,
      model: 'gpt-6.3-astra',
      effort: 'medium',
      turnId,
      time: turnTimeSeconds,
      policy,
    })
    assert.deepEqual(plain.worldState.state.persistent_mode, {})
    assert.equal(plain.worldState.state.persistent_turn_budget, undefined)
    assert.equal(plain.developerMessage.content.some((part) => part.text?.startsWith('<persistent_mode>')), false)
    assert.equal(plain.initialResponseItems.some((item) =>
      item.content?.some?.((part) => part.text?.startsWith('<developer_instructions>'))), false)

    // A persistent model without a turn budget emits only persistent_mode.
    const sol = buildInitialShadowContext({
      sessionId: 'shadow-persistent-sol',
      cwd: dir,
      model: 'gpt-5.6-sol',
      effort: 'persistent',
      turnId,
      time: turnTimeSeconds,
      policy,
    })
    assert.ok(sol.developerMessage.content.some((part) => part.text?.startsWith('<persistent_mode>')))
    assert.equal(sol.worldState.state.persistent_turn_budget, undefined)
    assert.equal(sol.initialResponseItems.some((item) =>
      item.content?.some?.((part) => part.text?.startsWith('<developer_instructions>'))), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('shadow and context profile helpers receive codexHome/modelCatalogJson/codexProfile options', async () => {
  const { resetCustomModelCatalogCache } = await import('../src/model-catalog.js')
  const dir = await mkdtemp(join(tmpdir(), 'codex-hooks-shadow-catalog-options-'))
  try {
    const catalog = {
      models: [{
        slug: 'custom-persistent',
        use_responses_lite: false,
        multi_agent_version: 'v1',
        supported_reasoning_levels: [
          { effort: 'low', description: 'Low' },
          { effort: 'persistent', description: 'Persistent' },
        ],
        default_reasoning_level: 'low',
        model_messages: {
          instructions_template: 'CUSTOM CATALOG BASE INSTRUCTIONS',
          persistent_instructions: 'CUSTOM PERSISTENT {{ async_message_tool }}',
          persistent_turn_budget: {
            instructions: 'CUSTOM BUDGET INSTRUCTIONS',
            deadline_template: 'Finish custom by {{ deadline }}.',
            budget_seconds: 3600,
          },
        },
      }],
    }
    resetCustomModelCatalogCache()
    assert.equal(
      shadowBaseInstructions('custom-persistent', { modelCatalogJson: catalog }),
      'CUSTOM CATALOG BASE INSTRUCTIONS',
    )
    const context = buildInitialShadowContext({
      sessionId: 'shadow-custom-options',
      cwd: dir,
      model: 'custom-persistent',
      effort: 'persistent',
      turnId: '22222222-2222-4222-8222-222222222222',
      time: Date.UTC(2026, 5, 17, 17, 34, 15) / 1000,
      modelCatalogJson: catalog,
      policy: { mode: 'read-only', workspaceRoot: dir, approval: 'ask' },
    })
    const texts = context.developerMessage.content.map((part) => part.text)
    const { renderPersistentModeInstructions } = await import('../src/model-profiles.js')
    const customInstructions = renderPersistentModeInstructions('custom-persistent', { modelCatalogJson: catalog })
    const customModeText = `<persistent_mode>\n${customInstructions}\n</persistent_mode>`
    assert.ok(texts.includes(customModeText))
    assert.ok(context.initialResponseItems.some((item) => item.content?.length === 1
      && item.content[0].text === '<developer_instructions>CUSTOM BUDGET INSTRUCTIONS</developer_instructions>\n\nFinish custom by 2026-06-17 18:34:15 UTC.'))
    assert.deepEqual(context.worldState.state.persistent_mode, {
      instructions: shadowFragmentHash('developer', customModeText),
    })
  } finally {
    resetCustomModelCatalogCache()
    await rm(dir, { recursive: true, force: true })
  }
})
