import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerTools } from '../src/tools.js'
import { registerHooks } from '../src/hooks.js'
import { ToolBatchCoordinator, toolBatchCoordinatorFor } from '../src/tool-batch-state.js'

function parallelEvents(calls, extra = []) {
  const events = [
    { seq: 1, time: 1000, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, time: 1100, type: 'user/message', data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'two tools' }] } },
    {
      seq: 3,
      time: 1200,
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: {
          id: 'a1',
          content: calls.map((call) => ({
            type: 'tool-call',
            id: call.callId,
            name: call.name,
            arguments: JSON.stringify(call.args ?? {}),
          })),
        },
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      },
    },
    ...extra,
  ]
  return events
}

function makeExec(call, session, extra = {}) {
  return {
    callId: call.callId,
    name: call.name,
    arguments: call.args ?? {},
    agent: { id: session.id, session },
    signal: new AbortController().signal,
    ...extra,
  }
}

function makeSession(id, cwd, events) {
  return {
    id,
    header: { id, cwd, model: 'gpt-5.5' },
    requestContext: () => ({ model: 'gpt-5.5', provider: 'mock' }),
    requestHeader: () => ({ config: { provider: 'mock', model: 'gpt-5.5', reasoningEffort: 'medium' }, tools: [] }),
    snapshotEvents: () => events,
  }
}

function makeToolsContext(cwd) {
  const tools = new Map()
  const listeners = new Map()
  const services = {
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) },
    workingDirectory: { async ensure() { return cwd } },
    agents: { list: () => [], get: () => undefined },
    sessions: { get: () => undefined },
  }
  const ctx = {
    tools: {
      register(definition) { tools.set(definition.name, definition); return () => {} },
      getAll() { return [...tools.values()] },
    },
    get(name) { return services[name] },
    workingDirectory: { async ensure() { return cwd } },
    on(event, listener) {
      const set = listeners.get(event) ?? new Set()
      set.add(listener)
      listeners.set(event, set)
      return () => set.delete(listener)
    },
  }
  return { ctx, tools, listeners }
}

async function listRollouts(dir) {
  const found = []
  async function visit(current) {
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) await visit(path)
      else if (entry.name.endsWith('.jsonl')) found.push(path)
    }
  }
  await visit(dir)
  return found
}

function readEntries(text) {
  return text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

test('batch coordinator waits for sibling resolution, orders results, and degrades on failure/timeout', async () => {
  const coordinator = new ToolBatchCoordinator({ waitTimeoutMs: 40 })
  const toolA = { name: 'tool_a', isConcurrencySafe: () => true, output: { render: (_args, value) => [{ type: 'text', text: String(value) }] } }
  const toolB = { name: 'tool_b', isConcurrencySafe: () => true, output: { render: (_args, value) => [{ type: 'text', text: String(value) }] } }
  const toolExclusive = { name: 'tool_exclusive', isConcurrencySafe: () => false }
  coordinator.registerDefinition(toolA)
  coordinator.registerDefinition(toolB)
  coordinator.registerDefinition(toolExclusive)
  const session = makeSession('sess-unit', '/tmp', parallelEvents([
    { callId: 'call_a', name: 'tool_a' },
    { callId: 'call_b', name: 'tool_b' },
  ]))
  const execA = makeExec({ callId: 'call_a', name: 'tool_a' }, session)
  const execB = makeExec({ callId: 'call_b', name: 'tool_b' }, session)
  const handleA = coordinator.beginExecution(toolA, {}, execA)
  const handleB = coordinator.beginExecution(toolB, {}, execB)
  assert.ok(handleA)
  assert.ok(handleB)
  handleA.complete('A-OUT')
  const waiting = coordinator.collectPendingResults(execA, {
    callId: 'call_a', name: 'tool_a', arguments: {}, output: 'A-OUT',
  })
  setTimeout(() => handleB.complete('B-OUT'), 10)
  const batch = await waiting
  assert.deepEqual(batch.results.map((entry) => [entry.callId, entry.output]), [
    ['call_a', 'A-OUT'],
    ['call_b', 'B-OUT'],
  ])
  batch.release()
  const batchB = await coordinator.collectPendingResults(execB, {
    callId: 'call_b', name: 'tool_b', arguments: {}, output: 'B-OUT',
  })
  batchB.release()
  assert.equal(coordinator.batches.size, 0)

  // A failing sibling wakes the waiter and degrades to the current result.
  const failSession = makeSession('sess-fail', '/tmp', parallelEvents([
    { callId: 'call_c', name: 'tool_a' },
    { callId: 'call_d', name: 'tool_b' },
  ]))
  const execC = makeExec({ callId: 'call_c', name: 'tool_a' }, failSession)
  const execD = makeExec({ callId: 'call_d', name: 'tool_b' }, failSession)
  const handleC = coordinator.beginExecution(toolA, {}, execC)
  const handleD = coordinator.beginExecution(toolB, {}, execD)
  handleC.complete('C-OUT')
  const failWait = coordinator.collectPendingResults(execC, {
    callId: 'call_c', name: 'tool_a', arguments: {}, output: 'C-OUT',
  })
  handleD.fail(new Error('boom'))
  const failed = await failWait
  assert.equal(failed.results, null)
  failed.release()
  assert.equal(coordinator.batches.size, 0)

  // A stuck sibling is bounded by the timeout and degrades to the current result.
  const timeoutSession = makeSession('sess-timeout', '/tmp', parallelEvents([
    { callId: 'call_e', name: 'tool_a' },
    { callId: 'call_f', name: 'tool_b' },
  ]))
  const execE = makeExec({ callId: 'call_e', name: 'tool_a' }, timeoutSession)
  const execF = makeExec({ callId: 'call_f', name: 'tool_b' }, timeoutSession)
  const handleE = coordinator.beginExecution(toolA, {}, execE)
  coordinator.beginExecution(toolB, {}, execF)
  handleE.complete('E-OUT')
  const startedAt = Date.now()
  const timedOut = await coordinator.collectPendingResults(execE, {
    callId: 'call_e', name: 'tool_a', arguments: {}, output: 'E-OUT',
  })
  assert.equal(timedOut.results, null)
  assert.ok(Date.now() - startedAt >= 20)
  assert.ok(Date.now() - startedAt < 1000)
  coordinator.dispose()

  // An exclusive or unknown sibling disables batching and never waits.
  const exclusiveSession = makeSession('sess-exclusive', '/tmp', parallelEvents([
    { callId: 'call_g', name: 'tool_a' },
    { callId: 'call_h', name: 'tool_exclusive' },
  ]))
  assert.equal(coordinator.beginExecution(toolA, {}, makeExec({ callId: 'call_g', name: 'tool_a' }, exclusiveSession)), undefined)
  const unknownSession = makeSession('sess-unknown', '/tmp', parallelEvents([
    { callId: 'call_i', name: 'tool_a' },
    { callId: 'call_j', name: 'foreign_tool' },
  ]))
  assert.equal(coordinator.beginExecution(toolA, {}, makeExec({ callId: 'call_i', name: 'tool_a' }, unknownSession)), undefined)
})

test('batch coordinator does not wait for siblings that were denied or never started', async () => {
  const coordinator = new ToolBatchCoordinator({ waitTimeoutMs: 500 })
  const toolA = { name: 'tool_a', isConcurrencySafe: () => true, output: { render: (_args, value) => [{ type: 'text', text: String(value) }] } }
  const toolB = { name: 'tool_b', isConcurrencySafe: () => true, output: { render: (_args, value) => [{ type: 'text', text: String(value) }] } }
  coordinator.registerDefinition(toolA)
  coordinator.registerDefinition(toolB)
  const session = makeSession('sess-denied', '/tmp', parallelEvents([
    { callId: 'call_denied', name: 'tool_a' },
    { callId: 'call_ok', name: 'tool_b' },
  ]))
  const execOk = makeExec({ callId: 'call_ok', name: 'tool_b' }, session)
  const handleOk = coordinator.beginExecution(toolB, {}, execOk)
  handleOk.complete('OK-OUT')
  const startedAt = Date.now()
  const batch = await coordinator.collectPendingResults(execOk, {
    callId: 'call_ok', name: 'tool_b', arguments: {}, output: 'OK-OUT',
  })
  assert.ok(Date.now() - startedAt < 200)
  assert.deepEqual(batch.results.map((entry) => [entry.callId, entry.output]), [['call_ok', 'OK-OUT']])
  batch.release()

  // A queued sibling that starts only after the first tool completes does not
  // keep the first tool waiting, and gets its own single-result batch state.
  const sequentialSession = makeSession('sess-sequential', '/tmp', parallelEvents([
    { callId: 'call_first', name: 'tool_a' },
    { callId: 'call_second', name: 'tool_b' },
  ]))
  const execFirst = makeExec({ callId: 'call_first', name: 'tool_a' }, sequentialSession)
  const handleFirst = coordinator.beginExecution(toolA, {}, execFirst)
  handleFirst.complete('FIRST')
  const firstBatch = await coordinator.collectPendingResults(execFirst, {
    callId: 'call_first', name: 'tool_a', arguments: {}, output: 'FIRST',
  })
  assert.deepEqual(firstBatch.results.map((entry) => entry.output), ['FIRST'])
  firstBatch.release()
  const execSecond = makeExec({ callId: 'call_second', name: 'tool_b' }, sequentialSession)
  const handleSecond = coordinator.beginExecution(toolB, {}, execSecond)
  handleSecond.complete('SECOND')
  const secondBatch = await coordinator.collectPendingResults(execSecond, {
    callId: 'call_second', name: 'tool_b', arguments: {}, output: 'SECOND',
  })
  assert.deepEqual(secondBatch.results.map((entry) => entry.output), ['SECOND'])
  secondBatch.release()
  coordinator.dispose()
})

test('wrapped parallel tools collect sibling exec_command results before hooks resume', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-tool-batch-'))
  const { ctx, tools } = makeToolsContext(dir)
  const dispose = registerTools(ctx, {})
  try {
    const tool = tools.get('exec_command')
    assert.ok(tool)
    const calls = [
      { callId: 'call_echo_1', name: 'exec_command', args: { cmd: 'echo hello', tty: false, yield_time_ms: 10000 } },
      { callId: 'call_err_1', name: 'exec_command', args: { cmd: "sh -c 'sleep 0.15; echo boom >&2; exit 3'", tty: false, yield_time_ms: 10000 } },
    ]
    const events = parallelEvents(calls)
    const session = makeSession('sess-exec', dir, events)
    const execEcho = makeExec(calls[0], session)
    const execErr = makeExec(calls[1], session)
    const echoPromise = tool.execute(execEcho.arguments, execEcho)
    const errPromise = tool.execute(execErr.arguments, execErr)
    const echoResult = await echoPromise
    assert.match(String(echoResult), /hello/)
    const coordinator = toolBatchCoordinatorFor(ctx)
    const waiting = coordinator.collectPendingResults(execEcho, {
      callId: 'call_echo_1', name: 'exec_command', arguments: execEcho.arguments, output: String(echoResult),
    })
    const errResult = await errPromise
    assert.match(String(errResult), /boom/)
    const batch = await waiting
    assert.deepEqual(batch.results.map((entry) => entry.callId), ['call_echo_1', 'call_err_1'])
    assert.match(batch.results[0].output, /hello/)
    assert.match(batch.results[1].output, /boom/)
    batch.release()
    const finalBatch = toolBatchCoordinatorFor(ctx).collectPendingResults(execErr, {
      callId: 'call_err_1', name: 'exec_command', arguments: execErr.arguments, output: String(errResult),
    })
    const final = await finalBatch
    final.release()
    assert.equal(coordinator.batches.size, 0)

    // A lone tool call stays on the single-result path.
    const singleCalls = [{ callId: 'call_single', name: 'exec_command', args: { cmd: 'echo one', tty: false, yield_time_ms: 10000 } }]
    const singleSession = makeSession('sess-single', dir, parallelEvents(singleCalls))
    const singleExec = makeExec(singleCalls[0], singleSession)
    await tool.execute(singleExec.arguments, singleExec)
    assert.equal(coordinator.batches.size, 0)
  } finally {
    await dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('PostToolUse waits for parallel siblings and passes pendingToolResults to the shadow transcript', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-hook-batch-'))
  const outputs = join(dir, 'outputs')
  const { ctx, tools, listeners } = makeToolsContext(dir)
  const dispose = registerTools(ctx, {})
  // Shadow transcripts are materialized only when a hook needs them; this
  // test exercises the batch-aware PostToolUse/Stop rollout path.
  const script = join(dir, 'noop-hook.mjs')
  await writeFile(script, "process.stdout.write('{}')")
  const hookCommand = `"${process.execPath}" "${script}"`
  await writeFile(join(dir, 'hooks.json'), JSON.stringify({
    hooks: {
      PostToolUse: [{ hooks: [{ type: 'command', command: hookCommand }] }],
      Stop: [{ hooks: [{ type: 'command', command: hookCommand }] }],
    },
  }))
  registerHooks(ctx, { model: 'gpt-5.5', bypassHookTrust: true, hookOutputDir: outputs, codexHome: dir })
  try {
    const postToolUse = [...(listeners.get('tools/post-execute') ?? [])][0]
    assert.equal(typeof postToolUse, 'function')
    const calls = [
      { callId: 'call_echo_1', name: 'exec_command', args: { cmd: 'echo hello', tty: false, yield_time_ms: 10000 } },
      { callId: 'call_err_1', name: 'exec_command', args: { cmd: "sh -c 'sleep 0.15; echo boom >&2; exit 3'", tty: false, yield_time_ms: 10000 } },
    ]
    const events = parallelEvents(calls)
    const session = makeSession('sess-hook-batch', dir, events)
    const tool = tools.get('exec_command')
    const execEcho = makeExec(calls[0], session)
    const execErr = makeExec(calls[1], session)
    const echoPromise = tool.execute(execEcho.arguments, execEcho)
    const errPromise = tool.execute(execErr.arguments, execErr)
    const echoResult = await echoPromise
    const startedAt = Date.now()
    const echoNext = postToolUse(execEcho, {
      isError: false,
      content: [{ type: 'text', text: String(echoResult) }],
    }, async () => ({ kind: 'allow' }))
    const errResult = await errPromise
    await echoNext
    assert.ok(Date.now() - startedAt >= 100, 'PostToolUse must wait for the sibling tool body')

    const paths = await listRollouts(outputs)
    assert.equal(paths.length, 1)
    const firstEntries = readEntries(await readFile(paths[0], 'utf8'))
    const firstCompleted = firstEntries.filter((entry) =>
      entry.type === 'event_msg' && entry.payload?.type === 'item_completed'
      && entry.payload?.item?.type === 'CommandExecution')
    assert.deepEqual(firstCompleted.map((entry) => entry.payload.item.id), ['call_echo_1', 'call_err_1'])
    assert.equal(firstEntries.some((entry) =>
      entry.type === 'response_item' && entry.payload?.type === 'function_call_output'), false)

    // Simulate the host committing the first result before the second PostToolUse.
    events.push({
      seq: 4,
      time: 1300,
      type: 'tool/result',
      data: {
        turn: 1,
        step: 1,
        message: { id: 't-echo', role: 'tool', toolCallId: 'call_echo_1', content: [{ type: 'text', text: String(echoResult) }] },
      },
    })
    events.push(
      { seq: 5, time: 1310, type: 'hook/invoked', data: { point: 'PostToolUse' } },
      { seq: 6, time: 1320, type: 'hook/result', data: { point: 'PostToolUse' } },
    )
    await postToolUse(execErr, {
      isError: false,
      content: [{ type: 'text', text: String(errResult) }],
    }, async () => ({ kind: 'allow' }))
    const secondEntries = readEntries(await readFile(paths[0], 'utf8'))
    const secondCompleted = secondEntries.filter((entry) =>
      entry.type === 'event_msg' && entry.payload?.type === 'item_completed'
      && entry.payload?.item?.type === 'CommandExecution')
    assert.deepEqual(secondCompleted.map((entry) => entry.payload.item.id), ['call_echo_1', 'call_err_1'])
    assert.deepEqual(secondEntries
      .filter((entry) => entry.type === 'response_item' && entry.payload?.type === 'function_call_output')
      .map((entry) => entry.payload.call_id), ['call_echo_1'])

    // After both durable results exist, Stop keeps the batch ordering:
    // item(echo), item(err), output(echo), output(err).
    events.push({
      seq: 7,
      time: 1400,
      type: 'tool/result',
      data: {
        turn: 1,
        step: 1,
        message: { id: 't-err', role: 'tool', toolCallId: 'call_err_1', content: [{ type: 'text', text: String(errResult) }] },
      },
    })
    const stopHandlers = listeners.get('agent/turn-stopping')
    assert.ok(stopHandlers && stopHandlers.size > 0)
    for (const handler of stopHandlers) {
      await handler({ agent: execEcho.agent, turn: 1, signal: new AbortController().signal })
    }
    const stopEntries = readEntries(await readFile(paths[0], 'utf8'))
    const sequence = stopEntries
      .filter((entry) =>
        (entry.type === 'event_msg' && entry.payload?.type === 'item_completed'
          && entry.payload?.item?.type === 'CommandExecution')
        || (entry.type === 'response_item' && entry.payload?.type === 'function_call_output'))
      .map((entry) => entry.type === 'event_msg'
        ? `complete:${entry.payload.item.id}`
        : `output:${entry.payload.call_id}`)
    assert.deepEqual(sequence.slice(0, 4), [
      'complete:call_echo_1',
      'complete:call_err_1',
      'output:call_echo_1',
      'output:call_err_1',
    ])
    assert.equal(toolBatchCoordinatorFor(ctx).batches.size, 0)
  } finally {
    await dispose()
    await rm(dir, { recursive: true, force: true })
  }
})
