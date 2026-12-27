import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerTools } from '../src/tools.js'
import { streamResponses } from '../src/responses-transport.js'

function makeExecHarness() {
  const tools = new Map()
  const listeners = new Map()
  const services = {
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) },
    workingDirectory: { async ensure() { return process.cwd() } },
  }
  const ctx = {
    tools: {
      register(definition) { tools.set(definition.name, definition); return () => {} },
      getAll() { return [...tools.values()] },
    },
    get(name) { return services[name] },
    workingDirectory: { async ensure() { return process.cwd() } },
    on(event, listener) {
      const set = listeners.get(event) ?? new Set()
      set.add(listener)
      listeners.set(event, set)
      return () => set.delete(listener)
    },
  }
  const dispose = registerTools(ctx, { enableExecTool: true })
  return { ctx, tools, dispose }
}

function sseResponse(events, status = 200) {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } })
}

test('parseStrictToolArguments reports serde_json errors with line and column', async () => {
  const meta = await import('../src/code-mode-meta.js')
  assert.equal(typeof meta.parseStrictToolArguments, 'function')
  assert.deepEqual(meta.parseStrictToolArguments('{"cmd": "echo hi", }'), {
    ok: false,
    error: 'failed to parse function arguments: trailing comma at line 1 column 20',
  })
  assert.deepEqual(meta.parseStrictToolArguments(''), {
    ok: false,
    error: 'failed to parse function arguments: EOF while parsing a value at line 1 column 0',
  })
  assert.deepEqual(meta.parseStrictToolArguments('{"cmd":"ok"}'), {
    ok: true,
    value: { cmd: 'ok' },
  })
})

test('synchronous yield_control suspends the script until wait resumes the cell', async () => {
  const { tools, dispose } = makeExecHarness()
  const agent = { id: 'sync-yield-agent', session: { id: 'sync-yield-session' } }
  try {
    const first = await tools.get('exec').execute({
      input: 'text("BEFORE")\nyield_control()\ntext("AFTER")\n',
    }, { agent, callId: 'call-sync-yield', signal: undefined })
    assert.match(first, /^Script running with cell ID 1\nWall time [\d.]+ seconds\nOutput:\nBEFORE$/)
    assert.doesNotMatch(first, /AFTER/)

    const resumed = await tools.get('wait').execute({ cell_id: '1', yield_time_ms: 5000 }, {
      agent,
      callId: 'call-sync-wait',
      signal: undefined,
    })
    assert.match(resumed, /^Script completed\nWall time [\d.]+ seconds\nOutput:\nAFTER$/)
    assert.doesNotMatch(resumed, /BEFORE/)
  } finally {
    await dispose()
  }
})

test('await yield_control and repeated yields suspend at each yield point', async () => {
  const { tools, dispose } = makeExecHarness()
  const agent = { id: 'await-yield-agent', session: { id: 'await-yield-session' } }
  try {
    const first = await tools.get('exec').execute({
      input: 'text("BEFORE")\nawait yield_control()\ntext("AFTER")\n',
    }, { agent, callId: 'call-await-yield', signal: undefined })
    assert.match(first, /Script running with cell ID 1/)
    assert.match(first, /Output:\nBEFORE$/)
    assert.doesNotMatch(first, /AFTER/)
    const resumed = await tools.get('wait').execute({ cell_id: '1', yield_time_ms: 5000 }, {
      agent,
      callId: 'call-await-wait',
      signal: undefined,
    })
    assert.match(resumed, /Script completed/)
    assert.match(resumed, /Output:\nAFTER$/)

    const multi = await tools.get('exec').execute({
      input: 'text("A")\nyield_control()\ntext("B")\nyield_control()\ntext("C")\n',
    }, { agent, callId: 'call-multi-yield', signal: undefined })
    assert.match(multi, /Script running with cell ID 2/)
    assert.match(multi, /Output:\nA$/)
    assert.doesNotMatch(multi, /[BC]/)

    const second = await tools.get('wait').execute({ cell_id: '2', yield_time_ms: 5000 }, {
      agent,
      callId: 'call-multi-wait-1',
      signal: undefined,
    })
    assert.match(second, /Script running with cell ID 2/)
    assert.match(second, /Output:\nB$/)
    assert.doesNotMatch(second, /[AC]/)

    const third = await tools.get('wait').execute({ cell_id: '2', yield_time_ms: 5000 }, {
      agent,
      callId: 'call-multi-wait-2',
      signal: undefined,
    })
    assert.match(third, /Script completed/)
    assert.match(third, /Output:\nC$/)
  } finally {
    await dispose()
  }
})

test('nested Code Mode tool arguments validate like Codex and throw strings', async () => {
  const { tools, dispose } = makeExecHarness()
  const agent = { id: 'nested-agent', session: { id: 'nested-session' } }
  const source = `const out = {};
async function probe(name, fn) {
  try {
    const value = await fn();
    out[name] = { ok: true, value };
  } catch (e) {
    out[name] = {
      ok: false,
      isError: e instanceof Error,
      ctor: e && e.constructor && e.constructor.name,
      string: String(e),
      json: JSON.stringify(e),
    };
  }
}
await probe("wrongTypeCmd", () => tools.exec_command({ cmd: 123 }));
await probe("missingRequired", () => tools.exec_command({}));
await probe("unknownProp", () => tools.exec_command({ cmd: "true", extra: 1 }));
await probe("badApplyPatch", () => tools.apply_patch(123));
await probe("badClockArgs", () => tools.clock__curr_time({ extra: 1 }));
text(JSON.stringify(out));
`
  try {
    const result = await tools.get('exec').execute({ input: source }, {
      agent,
      callId: 'call-nested-probe',
      signal: undefined,
    })
    assert.match(result, /Script completed/)
    const out = JSON.parse(/Output:\n([\s\S]*)$/.exec(result)[1])
    assert.deepEqual(out.wrongTypeCmd, {
      ok: false,
      isError: false,
      ctor: 'String',
      string: 'failed to parse function arguments: invalid type: integer `123`, expected a string at line 1 column 10',
      json: JSON.stringify('failed to parse function arguments: invalid type: integer `123`, expected a string at line 1 column 10'),
    })
    assert.deepEqual(out.missingRequired, {
      ok: false,
      isError: false,
      ctor: 'String',
      string: 'failed to parse function arguments: missing field `cmd` at line 1 column 2',
      json: JSON.stringify('failed to parse function arguments: missing field `cmd` at line 1 column 2'),
    })
    assert.equal(out.unknownProp.ok, true)
    assert.equal(out.unknownProp.value.exit_code, 0)
    assert.equal(out.unknownProp.value.output, '')
    assert.deepEqual(Object.keys(out.unknownProp.value), [
      'chunk_id',
      'wall_time_seconds',
      'exit_code',
      'original_token_count',
      'output',
    ])
    assert.equal(out.unknownProp.value.original_token_count, 0)
    assert.deepEqual(out.badApplyPatch, {
      ok: false,
      isError: false,
      ctor: 'String',
      string: 'tool `apply_patch` expects a string input',
      json: JSON.stringify('tool `apply_patch` expects a string input'),
    })
    assert.equal(out.badClockArgs.ok, true)
    assert.match(out.badClockArgs.value.current_time, /UTC$/)

    const uncaught = await tools.get('exec').execute({
      input: 'await tools.exec_command({ cmd: 123 })\n',
    }, { agent, callId: 'call-nested-uncaught', signal: undefined })
    const blocks = tools.get('exec').output.render({}, uncaught)
    assert.equal(blocks.length, 2)
    assert.match(blocks[0].text, /^Script failed\nWall time [\d.]+ seconds\nOutput:\n$/)
    assert.equal(blocks[1].text, 'Script error:\nfailed to parse function arguments: invalid type: integer `123`, expected a string at line 1 column 10')
  } finally {
    await dispose()
  }
})

test('uncaught Code Mode errors expose only model stack frames', async () => {
  const { tools, dispose } = makeExecHarness()
  const agent = { id: 'stack-agent', session: { id: 'stack-session' } }
  try {
    const failed = await tools.get('exec').execute({
      input: 'tools.nonexistent_tool()\n',
    }, { agent, callId: 'call-stack-missing', signal: undefined })
    const blocks = tools.get('exec').output.render({}, failed)
    assert.equal(blocks.length, 2)
    assert.match(blocks[0].text, /^Script failed\nWall time [\d.]+ seconds\nOutput:\n$/)
    assert.equal(blocks[1].text, 'Script error:\nTypeError: tools.nonexistent_tool is not a function\n    at exec_main.mjs:1:7')

    const afterYield = await tools.get('exec').execute({
      input: 'text("BEFORE")\nyield_control()\nthrow new Error("AFTER-ERR")\n',
    }, { agent, callId: 'call-stack-yield', signal: undefined })
    assert.match(afterYield, /Script running with cell ID (\S+)/)
    const cellId = /Script running with cell ID (\S+)/.exec(afterYield)[1]
    const resumed = await tools.get('wait').execute({ cell_id: cellId, yield_time_ms: 5000 }, {
      agent,
      callId: 'call-stack-wait',
      signal: undefined,
    })
    const resumedBlocks = tools.get('exec').output.render({}, resumed)
    assert.equal(resumedBlocks.length, 2)
    assert.match(resumedBlocks[1].text, /Script error:\nError: AFTER-ERR\n    at exec_main\.mjs:3:\d+$/)
    assert.doesNotMatch(resumedBlocks[1].text, /exec_main\.mjs:4:/)
  } finally {
    await dispose()
  }
})

test('top-level malformed and empty function arguments fail before tool execution', async () => {
  const { tools, dispose } = makeExecHarness()
  const previousKey = process.env.WBCN_API_KEY
  const previousFetch = globalThis.fetch
  process.env.WBCN_API_KEY = 'test-key'
  const agent = { id: 'top-args-agent', session: { id: 'top-args-session' } }
  const sse = (callId, args) => sseResponse([
    { type: 'response.output_item.added', output_index: 0, item: { id: `fc_${callId}`, type: 'function_call', status: 'in_progress', call_id: callId, name: 'exec_command', arguments: '' } },
    { type: 'response.output_item.done', output_index: 0, item: { id: `fc_${callId}`, type: 'function_call', status: 'completed', call_id: callId, name: 'exec_command', arguments: args } },
    { type: 'response.completed', response: { id: 'r_args', status: 'completed', output: [] } },
  ])
  try {
    globalThis.fetch = async () => sse('call_edge_badargs', '{"cmd": "echo hi", }')
    const malformedChunks = []
    for await (const chunk of streamResponses({ get() { return undefined } }, {
      model: 'm',
      sessionId: 'top-args-session',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }],
    }, { baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) malformedChunks.push(chunk)
    const malformedBlock = malformedChunks.find((chunk) => chunk.type === 'block-end' && chunk.block?.type === 'tool-call')?.block
    assert.equal(malformedBlock?.arguments, '{"cmd": "echo hi", }')
    await assert.rejects(
      async () => tools.get('exec_command').execute('{"cmd": "echo hi", }', {
        agent,
        callId: 'call_edge_badargs',
        signal: undefined,
      }),
      (error) => error.message === 'failed to parse function arguments: trailing comma at line 1 column 20',
    )

    globalThis.fetch = async () => sse('call_edge_emptyargs', '')
    for await (const _chunk of streamResponses({ get() { return undefined } }, {
      model: 'm',
      sessionId: 'top-args-session',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }],
    }, { baseURL: 'http://mock.invalid/v1', apiKeyEnv: 'WBCN_API_KEY' })) { /* drain */ }
    await assert.rejects(
      async () => tools.get('exec_command').execute({}, {
        agent,
        callId: 'call_edge_emptyargs',
        signal: undefined,
      }),
      (error) => error.message === 'failed to parse function arguments: EOF while parsing a value at line 1 column 0',
    )
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
    await dispose()
  }
})
