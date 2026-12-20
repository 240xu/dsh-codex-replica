import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { waitForCondition } from './helpers/async.js'
import {
  discoverHookFiles,
  hookInputForTool,
  hookMatcherMatches,
  hookToolName,
  loadHooksConfig,
  consumeHookInputRewrite,
  parseHooksConfig,
  registerHooks,
  runHookEvent,
} from '../src/hooks.js'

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
    registerHooks(ctx, { model: 'gpt-5.5', hookOutputDir: outputDir })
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
    registerHooks(ctx, { model: 'gpt-5.5', trustProject: true })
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
    registerHooks(ctx, { model: 'gpt-5.5', trustProject: true })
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
    registerHooks(ctx, { model: 'gpt-5.5', trustProject: true })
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
    registerHooks(ctx, { model: 'gpt-5.5', trustProject: true, hookOutputDir: join(dir, 'outputs') })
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
    registerHooks(ctx, { model: 'gpt-5.5', hookOutputDir: join(dir, 'outputs') })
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
    registerHooks(ctx2, { model: 'gpt-5.5', hookOutputDir: join(dir, 'outputs') })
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
    registerHooks(ctx, { model: 'gpt-5.5', hookOutputDir: join(dir, 'outputs') })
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
    registerHooks(ctx, { model: 'gpt-5.5', hookOutputDir: join(dir, 'outputs') })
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
    registerHooks(ctx, { model: 'gpt-5.5', hookOutputDir: join(dir, 'outputs') })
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
    registerHooks(ctx2, { model: 'gpt-5.5', hookOutputDir: join(dir, 'outputs') })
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
    registerHooks(ctx, { model: 'gpt-5.5', hookOutputDir: join(dir, 'outputs') })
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
    registerHooks(ctx, { model: 'gpt-5.5', hookOutputDir: join(dir, 'outputs') })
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
    registerHooks(ctx, { model: 'gpt-5.5', hookOutputDir: join(dir, 'outputs') })
    const agent = { id: 'a-write', session: { id: 'sess-verify', header: {} }, inject() {}, steer() {} }
    const origin = { callId: 'orig-call', toolName: 'exec_command', arguments: { cmd: 'sleep 0.35; echo done' } }
    const started = await manager.execCommand(
      { cmd: 'sleep 0.35; echo done', tty: false, yield_time_ms: 100 },
      dir, undefined, 'sess-verify', { origin },
    )
    const id = Number(/session ID (\d+)/.exec(started)[1])
    assert.ok(id >= 1000)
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
    registerHooks(ctx, { model: 'gpt-5.5', hookOutputDir: join(dir, 'outputs') })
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
    registerHooks(ctx, { model: 'gpt-5.5', hookOutputDir: join(dir, 'outputs') })
    registerTools(ctx, {})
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
    registerHooks(ctx, { model: 'gpt-5.5', hookOutputDir: join(dir, 'outputs') })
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
