import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, symlinkSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { waitForCondition } from './helpers/async.js'
import {
  applyHookInputRewrite,
  consumeHookInputRewrite,
  drainAsyncHookResults,
  markCompactionHooksHandled,
  markCompactionHooksHandledForSession,
  parseHooksConfig,
  queueSessionStartSource,
  registerHooks,
  runCompactSessionStartHook,
  runSubagentStartHook,
  takePendingSessionStartSources,
} from '../src/hooks.js'

function makeInstance(dir) {
  const listeners = new Map()
  const disposers = []
  const ctx = {
    on(event, handler) {
      listeners.set(event, handler)
    },
    get(name) {
      if (name === 'sessions') return { get: () => undefined }
      if (name === 'agents') return { list: () => [], get: () => undefined }
      return undefined
    },
    effect(callback) {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    workingDirectory: { async ensure() { return dir } },
  }
  return {
    ctx,
    listeners,
    dispose() {
      for (const dispose of disposers.splice(0).reverse()) dispose()
    },
  }
}

function makeAgent(id) {
  const events = []
  const agent = {
    id,
    events,
    injected: [],
    session: {
      id,
      header: { id },
      append(type, data) {
        events.push({ type, data })
      },
      snapshotEvents: () => [],
    },
    inject(message) {
      agent.injected.push(message)
    },
    steer() {},
  }
  return agent
}

async function writeHooksHome(root, name, hooks) {
  const home = join(root, name)
  await mkdir(home, { recursive: true })
  await writeFile(join(home, 'hooks.json'), JSON.stringify({ hooks }), 'utf8')
  return home
}

function userMessage(text = 'hi') {
  return { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
}

async function runPreStep(listener, agent) {
  const messages = [userMessage()]
  return listener(
    { agent, messages, signal: undefined },
    async () => ({ kind: 'enter', messages }),
  )
}

function preStepHookTexts(decision) {
  return (decision.messages ?? [])
    .filter((message) => message?.source?.kind === 'codex-hook')
    .flatMap((message) => (message.content ?? []).map((part) => part?.text ?? ''))
    .join('\n')
}

async function countLines(path) {
  try {
    return (await readFile(path, 'utf8')).split('\n').filter(Boolean).length
  } catch {
    return 0
  }
}

function hookOutput(event, additionalContext) {
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: event, additionalContext },
  })
}

test('disposing an older hook instance keeps the newer instance environment snapshot and hooks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hooklife-env-'))
  const previousMark = process.env.PROBE_MARK
  const older = makeInstance(dir)
  const newer = makeInstance(dir)
  try {
    const script = (label) => `printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"SYNC:${label}:%s"}}' "$PROBE_MARK"`
    const homeA = await writeHooksHome(dir, 'home-a', {
      SessionStart: [{ hooks: [{ type: 'command', command: script('A') }] }],
    })
    const homeB = await writeHooksHome(dir, 'home-b', {
      SessionStart: [{ hooks: [{ type: 'command', command: script('B') }] }],
    })
    process.env.PROBE_MARK = 'A'
    registerHooks(older.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: homeA,
      hookOutputDir: join(dir, 'out-a'),
    })
    process.env.PROBE_MARK = 'B'
    registerHooks(newer.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: homeB,
      hookOutputDir: join(dir, 'out-b'),
    })
    process.env.PROBE_MARK = 'LIVE'

    older.dispose()

    const agentB = makeAgent('sess-env-b')
    await newer.listeners.get('agent/created')({ agent: agentB, source: 'startup', signal: undefined })
    assert.equal(agentB.injected.length, 1)
    assert.equal(agentB.injected[0].content[0].text, 'SYNC:B:B')
  } finally {
    older.dispose()
    newer.dispose()
    if (previousMark === undefined) delete process.env.PROBE_MARK
    else process.env.PROBE_MARK = previousMark
    await rm(dir, { recursive: true, force: true })
  }
})

test('disposing an older hook instance keeps the newer instance child process and async result alive', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hooklife-process-'))
  const older = makeInstance(dir)
  const newer = makeInstance(dir)
  try {
    const homeA = await writeHooksHome(dir, 'home-a', {})
    const pidFile = join(dir, 'newer-hook.pid')
    const markerFile = join(dir, 'newer-hook.done')
    const command = `echo $$ > ${JSON.stringify(pidFile)}; sleep 0.4; echo done > ${JSON.stringify(markerFile)}; printf '%s' ${JSON.stringify(hookOutput('SessionStart', 'ASYNC:B'))}`
    const homeB = await writeHooksHome(dir, 'home-b', {
      SessionStart: [{ hooks: [{ type: 'command', command, async: true }] }],
    })
    registerHooks(older.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: homeA,
      hookOutputDir: join(dir, 'out-a'),
    })
    registerHooks(newer.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: homeB,
      hookOutputDir: join(dir, 'out-b'),
    })
    const agentB = makeAgent('sess-process-b')
    await newer.listeners.get('agent/created')({ agent: agentB, source: 'startup', signal: undefined })
    await waitForCondition(() => existsSync(pidFile), {
      timeoutMs: 5000,
      message: 'newer instance async hook did not start',
    })

    older.dispose()

    await waitForCondition(() => existsSync(markerFile), {
      timeoutMs: 5000,
      message: 'older instance disposal killed the newer instance hook child',
    })
    await waitForCondition(() => agentB.events.some((event) => event.type === 'hook/result'), {
      timeoutMs: 5000,
      message: 'newer instance async hook result was not recorded',
    })
    const decision = await runPreStep(newer.listeners.get('agent/pre-step'), agentB)
    assert.match(preStepHookTexts(decision), /ASYNC:B/)
  } finally {
    older.dispose()
    newer.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('disposing an older hook instance does not drop the newer instance queued async hooks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hooklife-queue-'))
  const older = makeInstance(dir)
  const newer = makeInstance(dir)
  const gate = join(dir, 'gate')
  try {
    const homeA = await writeHooksHome(dir, 'home-a', {})
    const started = join(dir, 'started.txt')
    const finished = join(dir, 'finished.txt')
    const command = `echo x >> ${JSON.stringify(started)}; while [ ! -f ${JSON.stringify(gate)} ]; do sleep 0.05; done; echo x >> ${JSON.stringify(finished)}`
    const homeB = await writeHooksHome(dir, 'home-b', {
      UserPromptSubmit: [{
        hooks: Array.from({ length: 9 }, () => ({ type: 'command', command, async: true })),
      }],
    })
    registerHooks(older.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: homeA,
      hookOutputDir: join(dir, 'out-a'),
    })
    registerHooks(newer.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: homeB,
      hookOutputDir: join(dir, 'out-b'),
    })
    const agentB = makeAgent('sess-queue-b')
    await newer.listeners.get('agent/created')({ agent: agentB, source: 'startup', signal: undefined })
    const messages = [userMessage()]
    await newer.listeners.get('agent/pre-step')(
      { agent: agentB, messages, signal: undefined },
      async () => ({ kind: 'enter', messages }),
    )
    await waitForCondition(async () => (await countLines(started)) >= 8, {
      timeoutMs: 8000,
      message: 'async hooks did not fill the per-session concurrency cap',
    })

    older.dispose()
    await writeFile(gate, 'go', 'utf8')

    await waitForCondition(async () => (await countLines(finished)) >= 9, {
      timeoutMs: 8000,
      message: 'older instance disposal dropped the queued async hooks of the newer instance',
    })
    assert.ok((await countLines(started)) >= 9)
  } finally {
    await writeFile(gate, 'go', 'utf8').catch(() => {})
    older.dispose()
    newer.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('async hook results stay scoped to their own instance even for the same session id', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hooklife-results-'))
  const older = makeInstance(dir)
  const newer = makeInstance(dir)
  try {
    const delayed = (label) => `sleep 0.15; printf '%s' ${JSON.stringify(hookOutput('SessionStart', `FROM_${label}`))}`
    const homeA = await writeHooksHome(dir, 'home-a', {
      SessionStart: [{ hooks: [{ type: 'command', command: delayed('A'), async: true }] }],
    })
    const homeB = await writeHooksHome(dir, 'home-b', {
      SessionStart: [{ hooks: [{ type: 'command', command: delayed('B'), async: true }] }],
    })
    registerHooks(older.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: homeA,
      hookOutputDir: join(dir, 'out-a'),
    })
    registerHooks(newer.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: homeB,
      hookOutputDir: join(dir, 'out-b'),
    })
    const agentA = makeAgent('shared-session')
    const agentB = makeAgent('shared-session')
    await older.listeners.get('agent/created')({ agent: agentA, source: 'startup', signal: undefined })
    await newer.listeners.get('agent/created')({ agent: agentB, source: 'startup', signal: undefined })
    await waitForCondition(() => agentA.events.some((event) => event.type === 'hook/result'), {
      timeoutMs: 5000,
      message: 'older instance async hook did not complete',
    })
    await waitForCondition(() => agentB.events.some((event) => event.type === 'hook/result'), {
      timeoutMs: 5000,
      message: 'newer instance async hook did not complete',
    })

    const decisionB = await runPreStep(newer.listeners.get('agent/pre-step'), agentB)
    const textB = preStepHookTexts(decisionB)
    assert.match(textB, /FROM_B/)
    assert.doesNotMatch(textB, /FROM_A/)

    const decisionA = await runPreStep(older.listeners.get('agent/pre-step'), agentA)
    const textA = preStepHookTexts(decisionA)
    assert.match(textA, /FROM_A/)
    assert.doesNotMatch(textA, /FROM_B/)
  } finally {
    older.dispose()
    newer.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('agent disposal in one instance keeps another instance pending async result for the same session id', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hooklife-delete-'))
  const older = makeInstance(dir)
  const newer = makeInstance(dir)
  try {
    const delayed = (label) => `sleep 0.1; printf '%s' ${JSON.stringify(hookOutput('SessionStart', `KEEP_${label}`))}`
    const homeA = await writeHooksHome(dir, 'home-a', {
      SessionStart: [{ hooks: [{ type: 'command', command: delayed('A'), async: true }] }],
    })
    const homeB = await writeHooksHome(dir, 'home-b', {
      SessionStart: [{ hooks: [{ type: 'command', command: delayed('B'), async: true }] }],
    })
    registerHooks(older.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: homeA,
      hookOutputDir: join(dir, 'out-a'),
    })
    registerHooks(newer.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: homeB,
      hookOutputDir: join(dir, 'out-b'),
    })
    const agentA = makeAgent('shared-session-delete')
    const agentB = makeAgent('shared-session-delete')
    await older.listeners.get('agent/created')({ agent: agentA, source: 'startup', signal: undefined })
    await newer.listeners.get('agent/created')({ agent: agentB, source: 'startup', signal: undefined })
    await waitForCondition(() => agentA.events.some((event) => event.type === 'hook/result'), {
      timeoutMs: 5000,
      message: 'older instance async hook did not complete',
    })
    await waitForCondition(() => agentB.events.some((event) => event.type === 'hook/result'), {
      timeoutMs: 5000,
      message: 'newer instance async hook did not complete',
    })

    await older.listeners.get('agent/disposed')({ agent: agentA })

    const decisionB = await runPreStep(newer.listeners.get('agent/pre-step'), agentB)
    const textB = preStepHookTexts(decisionB)
    assert.match(textB, /KEEP_B/)
    assert.doesNotMatch(textB, /KEEP_A/)
  } finally {
    older.dispose()
    newer.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('disposing a single instance cleans its hook processes, env and scheduling while pending results stay handoff-ready', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hooklife-single-'))
  const previousMark = process.env.PROBE_MARK
  const instance = makeInstance(dir)
  try {
    const pidFile = join(dir, 'single-hook.pid')
    const afterFile = join(dir, 'scheduled-after.txt')
    const quick = `printf '%s' ${JSON.stringify(hookOutput('SessionStart', 'PENDING'))}`
    const blocking = `echo $$ > ${JSON.stringify(pidFile)}; sleep 5`
    const home = await writeHooksHome(dir, 'home', {
      SessionStart: [{
        hooks: [
          { type: 'command', command: quick, async: true },
          { type: 'command', command: blocking, async: true },
        ],
      }],
    })
    process.env.PROBE_MARK = 'SINGLE'
    registerHooks(instance.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: home,
      hookOutputDir: join(dir, 'out'),
    })
    process.env.PROBE_MARK = 'LIVE'

    const envConfig = parseHooksConfig({
      hooks: {
        SessionStart: [{
          hooks: [{
            type: 'command',
            command: `printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"ENV:%s"}}' "$PROBE_MARK"`,
          }],
        }],
      },
    })
    const beforeDispose = await runHookEventForTest(envConfig, 's-single-env-before', dir, instance.ctx)
    assert.deepEqual(beforeDispose.additionalContexts, ['ENV:SINGLE'])

    const agent = makeAgent('s-single')
    await instance.listeners.get('agent/created')({ agent, source: 'startup', signal: undefined })
    await waitForCondition(() => existsSync(pidFile), {
      timeoutMs: 5000,
      message: 'single instance blocking async hook did not start',
    })
    await waitForCondition(() => agent.events.some((event) => event.type === 'hook/result'), {
      timeoutMs: 5000,
      message: 'single instance async hook did not record a result',
    })
    const pid = Number((await readFile(pidFile, 'utf8')).trim())
    assert.ok(Number.isSafeInteger(pid) && pid > 0)

    instance.dispose()

    await waitForCondition(() => {
      try {
        process.kill(pid, 0)
        return false
      } catch {
        return true
      }
    }, { timeoutMs: 5000, message: 'single instance disposal did not kill its hook child' })
    assert.deepEqual(drainAsyncHookResults('s-single'), ['PENDING'])

    const afterDispose = await runHookEventForTest(envConfig, 's-single-env-after', dir, instance.ctx)
    assert.deepEqual(afterDispose.additionalContexts, ['ENV:LIVE'])

    const postConfig = parseHooksConfig({
      hooks: {
        SessionStart: [{
          hooks: [{
            type: 'command',
            command: `echo x >> ${JSON.stringify(afterFile)}; printf '{}'`,
            async: true,
          }],
        }],
      },
    })
    await runHookEventForTest(postConfig, 's-single-after', dir, instance.ctx)
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(existsSync(afterFile), false)
  } finally {
    instance.dispose()
    if (previousMark === undefined) delete process.env.PROBE_MARK
    else process.env.PROBE_MARK = previousMark
    await rm(dir, { recursive: true, force: true })
  }
})

async function runHookEventForTest(config, threadId, cwd, ctx) {
  const { runHookEvent } = await import('../src/hooks.js')
  return runHookEvent(config, 'SessionStart', {
    hook_event_name: 'SessionStart',
    session_id: threadId,
  }, { cwd, ctx, threadId })
}

test('no-context hook state exports keep single-instance behavior with isolated runtimes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hooklife-compat-'))
  const instance = makeInstance(dir)
  try {
    const compactMarker = join(dir, 'compact-ran.txt')
    const home = await writeHooksHome(dir, 'home', {
      PreCompact: [{ hooks: [{ type: 'command', command: `printf pre >> ${JSON.stringify(compactMarker)}; printf '{}'` }] }],
      PostCompact: [{ hooks: [{ type: 'command', command: `printf post >> ${JSON.stringify(compactMarker)}; printf '{}'` }] }],
      PreToolUse: [{
        matcher: 'Bash',
        hooks: [{
          type: 'command',
          command: `printf '%s' ${JSON.stringify(JSON.stringify({
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'allow',
              updatedInput: { command: 'echo compat-rewritten' },
            },
          }))}`,
        }],
      }],
      SessionStart: [{
        hooks: [{
          type: 'command',
          command: `sleep 0.05; printf '%s' ${JSON.stringify(hookOutput('SessionStart', 'DRAIN-COMPAT'))}`,
          async: true,
        }],
      }],
    })
    registerHooks(instance.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: home,
      hookOutputDir: join(dir, 'out'),
    })

    queueSessionStartSource('sess-compat', 'compact')
    queueSessionStartSource('sess-compat', 'compact')
    assert.deepEqual(takePendingSessionStartSources('sess-compat'), ['compact'])
    assert.deepEqual(takePendingSessionStartSources('sess-compat'), [])

    const sessionEvent = instance.listeners.get('session/event')
    const session = { id: 'sess-compat', header: {} }
    markCompactionHooksHandled('cid-compat')
    await sessionEvent(session, { type: 'compaction/start', data: { compactionId: 'cid-compat' } })
    await sessionEvent(session, { type: 'compaction/end', data: { compactionId: 'cid-compat' } })
    assert.equal(existsSync(compactMarker), false)
    markCompactionHooksHandledForSession('sess-compat')
    await sessionEvent(session, { type: 'compaction/start', data: { compactionId: 'cid-skip' } })
    await sessionEvent(session, { type: 'compaction/end', data: { compactionId: 'cid-skip' } })
    assert.equal(existsSync(compactMarker), false)
    await sessionEvent(session, { type: 'compaction/start', data: { compactionId: 'cid-auto' } })
    await sessionEvent(session, { type: 'compaction/end', data: { compactionId: 'cid-auto' } })
    assert.equal(await readFile(compactMarker, 'utf8'), 'prepost')

    const agent = makeAgent('sess-compat')
    const allowed = await instance.listeners.get('tools/pre-execute')(
      { name: 'exec_command', arguments: { cmd: 'echo old' }, callId: 'call-compat', agent, signal: undefined },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(allowed.kind, 'allow')
    const rewrite = consumeHookInputRewrite('call-compat', 'sess-compat')
    assert.deepEqual(rewrite, { cmd: 'echo compat-rewritten' })
    assert.equal(consumeHookInputRewrite('call-compat', 'sess-compat'), undefined)
    assert.deepEqual(
      applyHookInputRewrite('exec_command', { cmd: 'echo old', extra: 1 }, rewrite),
      { cmd: 'echo compat-rewritten', extra: 1 },
    )

    const drainAgent = makeAgent('sess-drain')
    await instance.listeners.get('agent/created')({ agent: drainAgent, source: 'startup', signal: undefined })
    await waitForCondition(() => drainAgent.events.some((event) => event.type === 'hook/result'), {
      timeoutMs: 5000,
      message: 'async drain hook did not complete',
    })
    assert.deepEqual(drainAsyncHookResults('sess-drain'), ['DRAIN-COMPAT'])
    assert.deepEqual(drainAsyncHookResults('sess-drain'), [])
  } finally {
    instance.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('markCompactionHooksHandled coordinates duplicate suppression across active instances', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hooklife-compact-cross-'))
  const older = makeInstance(dir)
  const newer = makeInstance(dir)
  try {
    const markerA = join(dir, 'marker-a.txt')
    const markerB = join(dir, 'marker-b.txt')
    const hookDefs = (marker) => ({
      PreCompact: [{ hooks: [{ type: 'command', command: `printf pre >> ${JSON.stringify(marker)}; printf '{}'` }] }],
      PostCompact: [{ hooks: [{ type: 'command', command: `printf post >> ${JSON.stringify(marker)}; printf '{}'` }] }],
    })
    const homeA = await writeHooksHome(dir, 'home-a', hookDefs(markerA))
    const homeB = await writeHooksHome(dir, 'home-b', hookDefs(markerB))
    registerHooks(older.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: homeA,
      hookOutputDir: join(dir, 'out-a'),
    })
    registerHooks(newer.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: homeB,
      hookOutputDir: join(dir, 'out-b'),
    })
    const session = { id: 'sess-compact-cross', header: {} }
    markCompactionHooksHandled('cid-cross')
    await older.listeners.get('session/event')(session, { type: 'compaction/start', data: { compactionId: 'cid-cross' } })
    await older.listeners.get('session/event')(session, { type: 'compaction/end', data: { compactionId: 'cid-cross' } })
    assert.equal(existsSync(markerA), false)
    await newer.listeners.get('session/event')(session, { type: 'compaction/start', data: { compactionId: 'cid-cross' } })
    await newer.listeners.get('session/event')(session, { type: 'compaction/end', data: { compactionId: 'cid-cross' } })
    assert.equal(existsSync(markerB), false)

    await older.listeners.get('session/event')(session, { type: 'compaction/start', data: { compactionId: 'cid-auto-cross' } })
    await older.listeners.get('session/event')(session, { type: 'compaction/end', data: { compactionId: 'cid-auto-cross' } })
    assert.equal(await readFile(markerA, 'utf8'), 'prepost')
  } finally {
    older.dispose()
    newer.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('pending async hook results are handed to a runtime registered after disposal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hooklife-handoff-late-'))
  const older = makeInstance(dir)
  const newer = makeInstance(dir)
  try {
    const homeA = await writeHooksHome(dir, 'home-a', {
      SessionStart: [{
        hooks: [{
          type: 'command',
          command: `sleep 0.05; printf '%s' ${JSON.stringify(hookOutput('SessionStart', 'HANDOFF_LATE'))}`,
          async: true,
        }],
      }],
    })
    const homeB = await writeHooksHome(dir, 'home-b', {})
    registerHooks(older.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: homeA,
      hookOutputDir: join(dir, 'out-a'),
    })
    const agentA = makeAgent('sess-handoff-late')
    await older.listeners.get('agent/created')({ agent: agentA, source: 'startup', signal: undefined })
    await waitForCondition(() => agentA.events.some((event) => event.type === 'hook/result'), {
      timeoutMs: 5000,
      message: 'older instance async hook did not complete',
    })
    older.dispose()
    registerHooks(newer.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: homeB,
      hookOutputDir: join(dir, 'out-b'),
    })
    const agentB = makeAgent('sess-handoff-late')
    const decision = await runPreStep(newer.listeners.get('agent/pre-step'), agentB)
    assert.match(preStepHookTexts(decision), /HANDOFF_LATE/)
  } finally {
    older.dispose()
    newer.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('pending async hook results are handed to an already active newer runtime on disposal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hooklife-handoff-active-'))
  const older = makeInstance(dir)
  const newer = makeInstance(dir)
  try {
    const homeA = await writeHooksHome(dir, 'home-a', {
      SessionStart: [{
        hooks: [{
          type: 'command',
          command: `sleep 0.05; printf '%s' ${JSON.stringify(hookOutput('SessionStart', 'HANDOFF_ACTIVE'))}`,
          async: true,
        }],
      }],
    })
    const homeB = await writeHooksHome(dir, 'home-b', {})
    registerHooks(older.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: homeA,
      hookOutputDir: join(dir, 'out-a'),
    })
    registerHooks(newer.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: homeB,
      hookOutputDir: join(dir, 'out-b'),
    })
    const agentA = makeAgent('sess-handoff-active')
    await older.listeners.get('agent/created')({ agent: agentA, source: 'startup', signal: undefined })
    await waitForCondition(() => agentA.events.some((event) => event.type === 'hook/result'), {
      timeoutMs: 5000,
      message: 'older instance async hook did not complete',
    })
    older.dispose()
    const agentB = makeAgent('sess-handoff-active')
    const decision = await runPreStep(newer.listeners.get('agent/pre-step'), agentB)
    assert.match(preStepHookTexts(decision), /HANDOFF_ACTIVE/)
  } finally {
    older.dispose()
    newer.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('pending SessionStart sources are handed to a runtime registered after disposal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hooklife-handoff-source-'))
  const older = makeInstance(dir)
  const newer = makeInstance(dir)
  try {
    const logB = join(dir, 'session-start-b.jsonl')
    const homeA = await writeHooksHome(dir, 'home-a', {})
    const homeB = await writeHooksHome(dir, 'home-b', {
      SessionStart: [{
        hooks: [{
          type: 'command',
          command: `cat >> ${JSON.stringify(logB)}; echo >> ${JSON.stringify(logB)}; printf '%s' ${JSON.stringify(hookOutput('SessionStart', 'COMPACT_HANDOFF'))}`,
        }],
      }],
    })
    registerHooks(older.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: homeA,
      hookOutputDir: join(dir, 'out-a'),
    })
    queueSessionStartSource('sess-handoff-compact', 'compact')
    older.dispose()
    registerHooks(newer.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: homeB,
      hookOutputDir: join(dir, 'out-b'),
    })
    const agentB = makeAgent('sess-handoff-compact')
    const decision = await runPreStep(newer.listeners.get('agent/pre-step'), agentB)
    assert.equal(existsSync(logB), true)
    const entries = (await readFile(logB, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(entries.length, 1)
    assert.equal(entries[0].hook_event_name, 'SessionStart')
    assert.equal(entries[0].source, 'compact')
    assert.match(preStepHookTexts(decision), /COMPACT_HANDOFF/)
  } finally {
    older.dispose()
    newer.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('hook input rewrites are handed across instance disposal in both HMR orders', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hooklife-handoff-rewrite-'))
  const first = makeInstance(dir)
  const late = makeInstance(dir)
  const second = makeInstance(dir)
  const active = makeInstance(dir)
  try {
    const homeA = await writeHooksHome(dir, 'home-a', {
      PreToolUse: [{
        matcher: 'Bash',
        hooks: [{
          type: 'command',
          command: `printf '%s' ${JSON.stringify(JSON.stringify({
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'allow',
              updatedInput: { command: 'echo handed' },
            },
          }))}`,
        }],
      }],
    })
    const homeB = await writeHooksHome(dir, 'home-b', {})
    const register = (instance, home, suffix) => registerHooks(instance.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: home,
      hookOutputDir: join(dir, `out-${suffix}`),
    })
    const preExecute = async (instance, agent, callId) => {
      const result = await instance.listeners.get('tools/pre-execute')(
        { name: 'exec_command', arguments: { cmd: 'echo old' }, callId, agent, signal: undefined },
        async () => ({ kind: 'allow' }),
      )
      assert.equal(result.kind, 'allow')
    }

    register(first, homeA, 'a1')
    await preExecute(first, makeAgent('sess-handoff-rw-late'), 'call-handoff-rw-late')
    first.dispose()
    register(late, homeB, 'b1')
    assert.deepEqual(
      consumeHookInputRewrite('call-handoff-rw-late', 'sess-handoff-rw-late'),
      { cmd: 'echo handed' },
    )
    assert.equal(consumeHookInputRewrite('call-handoff-rw-late', 'sess-handoff-rw-late'), undefined)

    register(second, homeA, 'a2')
    await preExecute(second, makeAgent('sess-handoff-rw-active'), 'call-handoff-rw-active')
    register(active, homeB, 'b2')
    second.dispose()
    assert.deepEqual(
      consumeHookInputRewrite('call-handoff-rw-active', 'sess-handoff-rw-active'),
      { cmd: 'echo handed' },
    )
  } finally {
    first.dispose()
    late.dispose()
    second.dispose()
    active.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('subagent start context is handed to a runtime registered after disposal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hooklife-handoff-subagent-'))
  const older = makeInstance(dir)
  const newer = makeInstance(dir)
  try {
    const homeA = await writeHooksHome(dir, 'home-a', {
      SubagentStart: [{
        hooks: [{
          type: 'command',
          command: `printf '%s' ${JSON.stringify(hookOutput('SubagentStart', 'SUBAGENT_HANDOFF'))}`,
        }],
      }],
    })
    const homeB = await writeHooksHome(dir, 'home-b', {})
    registerHooks(older.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: homeA,
      hookOutputDir: join(dir, 'out-a'),
    })
    const parent = { id: 'parent-handoff', session: { id: 'parent-handoff', header: { cwd: dir } } }
    const started = await runSubagentStartHook(older.ctx, parent, 'child-handoff', dir, undefined, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: homeA,
      hookOutputDir: join(dir, 'out-a'),
    })
    assert.ok(started.context)
    older.dispose()
    registerHooks(newer.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: homeB,
      hookOutputDir: join(dir, 'out-b'),
    })
    const child = makeAgent('child-handoff')
    child.session.header = { id: 'child-handoff', origin: 'subagent', parentSession: 'parent-handoff', cwd: dir }
    const decision = await runPreStep(newer.listeners.get('agent/pre-step'), child)
    assert.match(preStepHookTexts(decision), /SUBAGENT_HANDOFF/)
  } finally {
    older.dispose()
    newer.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('disposing one instance removes only its own shadow transcripts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hooklife-shadow-'))
  const older = makeInstance(dir)
  const newer = makeInstance(dir)
  try {
    const outA = join(dir, 'out-a')
    const outB = join(dir, 'out-b')
    const logA = join(dir, 'pre-a.jsonl')
    const logB = join(dir, 'pre-b.jsonl')
    const hookDefs = (log) => ({
      PreToolUse: [{
        matcher: 'Bash',
        hooks: [{
          type: 'command',
          command: `cat >> ${JSON.stringify(log)}; echo >> ${JSON.stringify(log)}; printf '{}'`,
        }],
      }],
    })
    const homeA = await writeHooksHome(dir, 'home-a', hookDefs(logA))
    const homeB = await writeHooksHome(dir, 'home-b', hookDefs(logB))
    registerHooks(older.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: homeA,
      hookOutputDir: outA,
    })
    registerHooks(newer.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: homeB,
      hookOutputDir: outB,
    })
    const agentA = makeAgent('sess-shadow-a')
    const agentB = makeAgent('sess-shadow-b')
    const runPreTool = async (instance, agent, callId, cmd) => {
      const result = await instance.listeners.get('tools/pre-execute')(
        { name: 'exec_command', arguments: { cmd }, callId, agent, signal: undefined },
        async () => ({ kind: 'allow' }),
      )
      assert.equal(result.kind, 'allow')
    }
    await runPreTool(older, agentA, 'shadow-a', 'echo a')
    await runPreTool(newer, agentB, 'shadow-b', 'echo b')
    const payloadA = JSON.parse((await readFile(logA, 'utf8')).trim().split('\n').at(-1))
    const payloadB = JSON.parse((await readFile(logB, 'utf8')).trim().split('\n').at(-1))
    const transcriptA = payloadA.transcript_path
    const transcriptB = payloadB.transcript_path
    assert.ok(typeof transcriptA === 'string' && transcriptA.startsWith(outA))
    assert.ok(typeof transcriptB === 'string' && transcriptB.startsWith(outB))
    assert.equal(existsSync(transcriptA), true)
    assert.equal(existsSync(transcriptB), true)
    const contentB = await readFile(transcriptB, 'utf8')

    older.dispose()

    assert.equal(existsSync(transcriptA), false)
    assert.equal(existsSync(join(outA, 'sess-shadow-a', 'sessions')), false)
    assert.equal(existsSync(transcriptB), true)
    assert.equal(await readFile(transcriptB, 'utf8'), contentB)
    await runPreTool(newer, agentB, 'shadow-b2', 'echo b2')
    const payloadB2 = JSON.parse((await readFile(logB, 'utf8')).trim().split('\n').at(-1))
    assert.equal(payloadB2.transcript_path, transcriptB)
    assert.equal(existsSync(transcriptB), true)

    newer.dispose()
    assert.equal(existsSync(transcriptB), false)
  } finally {
    older.dispose()
    newer.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('SessionStart(compact) runs once across multiple hook instances for the same compaction event', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hooklife-compact-once-'))
  const older = makeInstance(dir)
  const newer = makeInstance(dir)
  try {
    const log = join(dir, 'compact-once.jsonl')
    const home = await writeHooksHome(dir, 'home-compact-once', {
      SessionStart: [{
        matcher: 'compact',
        hooks: [{
          type: 'command',
          command: `cat >> ${JSON.stringify(log)}; echo >> ${JSON.stringify(log)}; printf '%s' ${JSON.stringify(hookOutput('SessionStart', 'COMPACT_ONCE_CTX'))}`,
        }],
      }],
    })
    registerHooks(older.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: home,
      hookOutputDir: join(dir, 'out-a'),
    })
    registerHooks(newer.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: home,
      hookOutputDir: join(dir, 'out-b'),
    })
    const sessionId = 'sess-compact-once'
    const session = { id: sessionId, header: { id: sessionId, cwd: dir } }
    const event = { seq: 50, type: 'compaction/end', data: {} }
    await newer.listeners.get('session/event')(session, event)
    await older.listeners.get('session/event')(session, event)
    assert.equal(await countLines(log), 0, 'compaction/end only queues the compact SessionStart source')

    const compactAgent = makeAgent(sessionId)
    const injected = await runCompactSessionStartHook(compactAgent, older.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: home,
      hookOutputDir: join(dir, 'out-a'),
      cwd: dir,
    })
    assert.ok(injected)
    assert.equal(await countLines(log), 1)

    const decisionA = await runPreStep(older.listeners.get('agent/pre-step'), makeAgent(sessionId))
    const decisionB = await runPreStep(newer.listeners.get('agent/pre-step'), makeAgent(sessionId))
    assert.equal(await countLines(log), 1, 'no instance reruns SessionStart(compact)')
    const appendedContexts = compactAgent.events
      .filter((entry) => entry.type === 'user/message' && entry.data?.source?.kind === 'codex-hook')
      .length
    const preStepContexts = [decisionA, decisionB]
      .flatMap((decision) => (decision.messages ?? []).filter((message) => message?.source?.kind === 'codex-hook'))
      .length
    assert.ok(appendedContexts + preStepContexts <= 1, 'compact context is injected at most once')
  } finally {
    older.dispose()
    newer.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('SessionStart(compact) stop expires so a later prompt is not rejected', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hooklife-compact-stop-ttl-'))
  const instance = makeInstance(dir)
  const realNow = Date.now
  let fakeNow = realNow()
  try {
    const home = await writeHooksHome(dir, 'home-compact-stop-ttl', {
      SessionStart: [{
        matcher: 'compact',
        hooks: [{
          type: 'command',
          command: `printf '%s' ${JSON.stringify(JSON.stringify({ continue: false, stopReason: 'compact-stop' }))}`,
        }],
      }],
    })
    const registerOptions = {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: home,
      hookOutputDir: join(dir, 'out'),
      cwd: dir,
    }
    registerHooks(instance.ctx, registerOptions)
    Date.now = () => fakeNow

    const sessionId = 'sess-compact-stop-ttl'
    await instance.listeners.get('session/event')(
      { id: sessionId, header: { id: sessionId, cwd: dir } },
      { seq: 60, type: 'compaction/end', data: {} },
    )
    assert.equal(
      await runCompactSessionStartHook(makeAgent(sessionId), instance.ctx, registerOptions),
      undefined,
    )
    fakeNow += 16_000
    const expiredDecision = await runPreStep(instance.listeners.get('agent/pre-step'), makeAgent(sessionId))
    assert.equal(expiredDecision.kind, 'enter', 'expired compact stop must not reject a later prompt')

    const immediateSessionId = 'sess-compact-stop-ttl-immediate'
    await instance.listeners.get('session/event')(
      { id: immediateSessionId, header: { id: immediateSessionId, cwd: dir } },
      { seq: 61, type: 'compaction/end', data: {} },
    )
    fakeNow += 500
    assert.equal(
      await runCompactSessionStartHook(makeAgent(immediateSessionId), instance.ctx, registerOptions),
      undefined,
    )
    fakeNow += 5_000
    const immediateDecision = await runPreStep(
      instance.listeners.get('agent/pre-step'),
      makeAgent(immediateSessionId),
    )
    assert.equal(immediateDecision.kind, 'reject')
    assert.equal(immediateDecision.reason, 'compact-stop')
  } finally {
    Date.now = realNow
    instance.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('disposing a hook instance does not follow a symlinked session directory during shadow cleanup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hooklife-shadow-symlink-'))
  const instance = makeInstance(dir)
  try {
    const out = join(dir, 'out')
    const external = join(dir, 'external')
    await mkdir(out, { recursive: true })
    await mkdir(join(external, 'sessions'), { recursive: true })
    await writeFile(join(external, 'sessions', 'secret.txt'), 'EXTERNAL-SECRET', 'utf8')
    const log = join(dir, 'pre.jsonl')
    const home = await writeHooksHome(dir, 'home-shadow-symlink', {
      PreToolUse: [{
        matcher: 'Bash',
        hooks: [{
          type: 'command',
          command: `cat >> ${JSON.stringify(log)}; echo >> ${JSON.stringify(log)}; printf '{}'`,
        }],
      }],
    })
    registerHooks(instance.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: home,
      hookOutputDir: out,
    })
    const sessionId = 'sess-shadow-link'
    symlinkSync(external, join(out, sessionId), 'dir')
    const agent = makeAgent(sessionId)
    const result = await instance.listeners.get('tools/pre-execute')(
      { name: 'exec_command', arguments: { cmd: 'echo hi' }, callId: 'call-shadow-link', agent, signal: undefined },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(result.kind, 'allow')
    const payload = JSON.parse((await readFile(log, 'utf8')).trim().split('\n').at(-1))
    const transcriptPath = payload.transcript_path
    assert.ok(typeof transcriptPath === 'string' && transcriptPath.startsWith(join(out, sessionId)))
    assert.equal(existsSync(transcriptPath), true)
    assert.equal(lstatSync(join(out, sessionId)).isSymbolicLink(), true)

    instance.dispose()

    assert.equal(existsSync(transcriptPath), false)
    assert.equal(existsSync(join(external, 'sessions', 'secret.txt')), true)
    assert.equal(existsSync(join(external, 'sessions')), true)
  } finally {
    instance.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('agent disposal removes only recorded spill files and keeps untracked files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hooklife-spill-exact-'))
  const instance = makeInstance(dir)
  try {
    const out = join(dir, 'out')
    const sessionId = 'sess-spill-exact'
    await mkdir(join(out, sessionId), { recursive: true })
    await writeFile(join(out, sessionId, 'secret.txt'), 'KEEP-ME', 'utf8')
    const spam = 'x'.repeat(20_000)
    const home = await writeHooksHome(dir, 'home-spill-exact', {
      SessionStart: [{
        hooks: [{
          type: 'command',
          command: `node -e "console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'SessionStart',additionalContext:'${spam}'}}))"`,
          additionalContextLimit: 10,
        }],
      }],
    })
    registerHooks(instance.ctx, {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: home,
      hookOutputDir: out,
    })
    const agent = makeAgent(sessionId)
    await instance.listeners.get('agent/created')({ agent, source: 'startup', signal: undefined })
    const injectedText = agent.injected
      .flatMap((message) => (message.content ?? []).map((part) => part?.text ?? ''))
      .join('\n')
    const match = /Full hook output saved to: (.+)/.exec(injectedText)
    assert.ok(match, 'hook context should spill to a file')
    const saved = match[1].trim()
    assert.equal(saved.startsWith(join(out, sessionId)), true)
    assert.equal(existsSync(saved), true)

    await instance.listeners.get('agent/disposed')({ agent })

    assert.equal(existsSync(saved), false)
    assert.equal(existsSync(join(out, sessionId, 'secret.txt')), true)
  } finally {
    instance.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('compaction/end dedup keys on compactionId so a reused seq is not swallowed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hooklife-compact-dedup-id-'))
  const instance = makeInstance(dir)
  try {
    const log = join(dir, 'compact-dedup.jsonl')
    const home = await writeHooksHome(dir, 'home-compact-dedup', {
      SessionStart: [{
        matcher: 'compact',
        hooks: [{
          type: 'command',
          command: `cat >> ${JSON.stringify(log)}; echo >> ${JSON.stringify(log)}; printf '%s' ${JSON.stringify(hookOutput('SessionStart', 'COMPACT_DEDUP_CTX'))}`,
        }],
      }],
    })
    const options = {
      model: 'gpt-5.5',
      bypassHookTrust: true,
      codexHome: home,
      hookOutputDir: join(dir, 'out'),
      cwd: dir,
    }
    registerHooks(instance.ctx, options)
    const sessionId = 'sess-compact-dedup-id'
    const session = { id: sessionId, header: { id: sessionId, cwd: dir } }
    await instance.listeners.get('session/event')(
      session,
      { seq: 50, type: 'compaction/end', data: { compactionId: 'cid-a' } },
    )
    assert.ok(await runCompactSessionStartHook(makeAgent(sessionId), instance.ctx, options))
    assert.equal(await countLines(log), 1)

    await instance.listeners.get('session/event')(
      session,
      { seq: 50, type: 'compaction/end', data: { compactionId: 'cid-b' } },
    )
    assert.ok(await runCompactSessionStartHook(makeAgent(sessionId), instance.ctx, options))
    assert.equal(await countLines(log), 2)

    const repeatedEvent = { seq: 50, type: 'compaction/end', data: { compactionId: 'cid-c' } }
    await instance.listeners.get('session/event')(session, repeatedEvent)
    await instance.listeners.get('session/event')(session, repeatedEvent)
    assert.ok(await runCompactSessionStartHook(makeAgent(sessionId), instance.ctx, options))
    assert.equal(await countLines(log), 3)
  } finally {
    instance.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})
