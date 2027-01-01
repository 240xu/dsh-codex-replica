import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { registerTools } from '../src/tools.js'

const AGENT = {
  id: 'agent-1',
  model: { current: () => ({ provider: 'p1' }) },
  session: { requestContext: () => ({ provider: 'p1' }) },
}

function replicaHarness({ fetch } = {}) {
  const tools = new Map()
  const web = {
    async fetch(request) {
      if (fetch) return fetch(request)
      return { url: request.url, statusCode: 200, body: { kind: 'html', content: '' }, truncated: false }
    },
    async search() {
      return { content: 'ok', sources: [] }
    },
  }
  const ctx = {
    tools: {
      register(definition) {
        if (tools.has(definition.name)) throw new Error(`tool "${definition.name}" is already registered in this scope`)
        tools.set(definition.name, definition)
        return () => { tools.delete(definition.name) }
      },
      getAll() { return [...tools.values()] },
      get(name) { return tools.get(name) },
    },
    get(name) { return name === 'web' ? web : undefined },
    effect() {},
  }
  registerTools(ctx, {})
  return { tools }
}

async function fetchHtml(html) {
  const { tools } = replicaHarness({
    fetch: async (request) => ({
      url: request.url,
      statusCode: 200,
      body: { kind: 'html', content: html },
      truncated: false,
    }),
  })
  return await tools.get('web_fetch').execute({ url: 'https://example.test/page' }, { agent: AGENT, signal: undefined })
}

const SECRET = 'K9QZ'

test('r12 B-WEB-1 self-closing svg/math roots are honored for following HTML drop/rawtext content', async () => {
  const leakCases = [
    `<svg/><script>${SECRET}</script>AFTER`,
    `<svg/><style>${SECRET}</style>AFTER`,
    `<svg/><template>${SECRET}</template>AFTER`,
    `<math/><iframe>${SECRET}</iframe>AFTER`,
    `<svg/><noscript>${SECRET}</noscript>AFTER`,
    `<svg/><object>${SECRET}</object>AFTER`,
    `<SVG/><script>${SECRET}</script>AFTER`,
    `<svg viewBox="0 0 1 1"/><script>${SECRET}</script>AFTER`,
    `<svg/><script>${SECRET}</script><style>CSSZ</style>AFTER`,
    `<svg/><math/><script>${SECRET}</script>AFTER`,
    `<svg><foreignObject><svg/><script>${SECRET}</script></foreignObject></svg>AFTER`,
    `<math><mi><math/><script>${SECRET}</script></mi></math>AFTER`,
    `<table><tr><td><svg/><script>${SECRET}</script></td></tr></table>AFTER`,
    `<select><svg/><script>${SECRET}</script></select>AFTER`,
    `<svg/><![CDATA[${SECRET}]]>AFTER`,
  ]
  for (const html of leakCases) {
    const output = await fetchHtml(html)
    assert.equal(output.includes(SECRET), false, html)
    assert.ok(output.includes('AFTER'), html)
  }

  // A hidden self-closing foreign root has no children and must not hide the
  // text that follows it.
  for (const html of [
    `<svg hidden/>${SECRET}`,
    `<math hidden/>${SECRET}`,
    `<svg aria-hidden="true"/>${SECRET}`,
    `<svg style="display:none"/>${SECRET}`,
    `<SVG HIDDEN/>${SECRET}`,
  ]) {
    const output = await fetchHtml(html)
    assert.ok(output.includes(SECRET), html)
  }

  // Explicitly closed roots, visible following content, and nested foreign
  // rawtext-named children keep their existing host-parity behavior.
  const closedScript = await fetchHtml(`<svg></svg><script>${SECRET}</script>AFTER`)
  assert.equal(closedScript.includes(SECRET), false)
  assert.ok(closedScript.includes('AFTER'))
  assert.ok((await fetchHtml('<svg/><p>VISIBLE</p>')).includes('VISIBLE'))
  const nested = await fetchHtml(`<svg><script>${SECRET}</script></svg>AFTER`)
  assert.ok(nested.includes(SECRET))
  assert.ok(nested.includes('AFTER'))
  const nestedSelfClose = await fetchHtml(`<svg><g/><script>${SECRET}</script></svg>AFTER`)
  assert.ok(nestedSelfClose.includes(SECRET))
  assert.ok(nestedSelfClose.includes('AFTER'))
  assert.ok((await fetchHtml(`<svg hidden>X</svg>${SECRET}`)).includes(SECRET))
  const hiddenAfter = await fetchHtml(`<svg/><p hidden>${SECRET}</p>AFTER`)
  assert.equal(hiddenAfter.includes(SECRET), false)
  assert.ok(hiddenAfter.includes('AFTER'))
})

test('r12 B-WEB-2 table markers mask and restore active hidden formatting', async () => {
  const cases = [
    [`<div><b hidden>X</div><table><tr><td>VISIN</td></tr></table>LEAKOUT`, ['VISIN'], ['LEAKOUT']],
    [`<div><b hidden>X</div><table><caption>VISIN</caption></table>LEAKOUT`, ['VISIN'], ['LEAKOUT']],
    [`<div><b hidden>X</div><table><tr><th>VISIN</th></tr></table>LEAKOUT`, ['VISIN'], ['LEAKOUT']],
    [`<div><i hidden>X</div><table><tr><td>VISIN</td></tr></table>LEAKOUT`, ['VISIN'], ['LEAKOUT']],
    [`<div><em hidden>X</div><table><tr><td>VISIN</td></tr></table>LEAKOUT`, ['VISIN'], ['LEAKOUT']],
    [`<div><a hidden>X</div><table><tr><td>VISIN</td></tr></table>LEAKOUT`, ['VISIN'], ['LEAKOUT']],
    [`<div><b style="display:none">X</div><table><tr><td>VISIN</td></tr></table>LEAKOUT`, ['VISIN'], ['LEAKOUT']],
    [`<div><b aria-hidden="true">X</div><table><tr><td>VISIN</td></tr></table>LEAKOUT`, ['VISIN'], ['LEAKOUT']],
    [`<div><b hidden>X</div><table><tr><td>VISIN</table>LEAKOUT`, ['VISIN'], ['LEAKOUT']],
    [`<div><b hidden>X</div><table><tr><td>VISA</td><td>VISB</td></tr></table>LEAKOUT`, ['VISA', 'VISB'], ['LEAKOUT']],
    [`<div><b hidden><i hidden>X</div><table><tr><td>VISIN</td></tr></table>LEAKOUT`, ['VISIN'], ['LEAKOUT']],
    [`<div><b hidden>X</div><table><tr><td><table><tr><td>VISIN</td></tr></table></td></tr></table>LEAKOUT`, ['VISIN'], ['LEAKOUT']],
    [`<div><b hidden>X</div><table><tr><td>VISIN</b></td></tr></table>LEAKOUT`, ['VISIN'], ['LEAKOUT']],
    [`<div><b hidden>X</div><table><thead><tr><th>VISIN</th></tr></thead><tbody><tr><td>VISB</td></tr></tbody></table>LEAKOUT`, ['VISIN', 'VISB'], ['LEAKOUT']],
  ]
  for (const [html, present, absent] of cases) {
    const output = await fetchHtml(html)
    for (const token of present) assert.ok(output.includes(token), `${html} should include ${token}`)
    for (const token of absent) assert.equal(output.includes(token), false, `${html} should not include ${token}`)
  }

  // A hidden formatting element opened inside a cell is cleared by the cell
  // marker when the cell closes, so text after the table stays visible.
  const inCellHidden = await fetchHtml('<table><tr><td><b hidden>INCELL</td></tr></table>LEAKOUT')
  assert.equal(inCellHidden.includes('INCELL'), false)
  assert.ok(inCellHidden.includes('LEAKOUT'))

  // Existing r11 F5 constraints remain: hidden formatting is masked inside a
  // cell/caption but still suppresses text directly inside the table.
  assert.ok((await fetchHtml('<div><b hidden>X</div><table><tr><td>VISIN</td></tr></table>')).includes('VISIN'))
  assert.ok((await fetchHtml('<div><b hidden>X</div><table><caption>VISIN</caption></table>')).includes('VISIN'))
  assert.equal((await fetchHtml('<div><b hidden>X</div><table>HIDTBL</table>')).includes('HIDTBL'), false)
  assert.ok((await fetchHtml(`<div><b hidden>X</div></b>${SECRET}`)).includes(SECRET))
  const noHidden = await fetchHtml('<table><tr><td>VISIN</td></tr></table>LEAKOUT')
  assert.ok(noHidden.includes('VISIN'))
  assert.ok(noHidden.includes('LEAKOUT'))
})

test('r12 B-WEB-2 phrasing/formatting wrappers keep reconstructed hidden suppression across tables', async () => {
  for (const tag of [
    'span', 'em', 'strong', 'i', 'u', 'code', 'small', 'a', 'label', 'button',
    'custom-el', 'font', 'nobr', 'select',
  ]) {
    const html = `<div><b hidden>X</div><${tag}><table><tr><td>VISIN</td></tr></table>LEAKOUT</${tag}>AFTER`
    const output = await fetchHtml(html)
    assert.equal(output.includes('VISIN'), false, html)
    assert.equal(output.includes('LEAKOUT'), false, html)
    assert.equal(output.includes('AFTER'), false, html)
  }

  // Block wrappers do not reconstruct the active hidden formatting, so the
  // table cell remains visible while post-table text stays hidden.
  const block = await fetchHtml('<div><b hidden>X</div><div><table><tr><td>VISIN</td></tr></table>LEAKOUT</div>AFTER')
  assert.ok(block.includes('VISIN'))
  assert.equal(block.includes('LEAKOUT'), false)
  assert.equal(block.includes('AFTER'), false)

  // A table cell marker masks pre-marker formatting, so a wrapper inside the
  // cell does not turn the cell content hidden.
  const inCellWrapper = await fetchHtml('<div><b hidden>X</div><table><tr><td><span>VISIN</span></td></tr></table>LEAKOUT')
  assert.ok(inCellWrapper.includes('VISIN'))
  assert.equal(inCellWrapper.includes('LEAKOUT'), false)

  // HTML select also reconstructs active hidden formatting before a table.
  const selectTable = await fetchHtml('<div><b hidden>X</div><select><option>Y</b></select><table><tr><td>VISIN</td></tr></table>LEAKOUT')
  assert.equal(selectTable.includes('VISIN'), false)
  assert.equal(selectTable.includes('LEAKOUT'), false)

  // Foreign roots reconstruct active hidden formatting too, so HTML tables
  // nested in integration points (or after a closed foreign root) stay hidden.
  for (const html of [
    '<div><b hidden>X</div><svg></svg><table><tr><td>VISIN</td></tr></table>LEAKOUT',
    '<div><b hidden>X</div><svg><foreignObject><table><tr><td>VISIN</td></tr></table>LEAKOUT</foreignObject></svg>AFTER',
    '<div><b hidden>X</div><math><mtext><table><tr><td>VISIN</td></tr></table>LEAKOUT</mtext></math>AFTER',
  ]) {
    const output = await fetchHtml(html)
    assert.equal(output.includes('VISIN'), false, html)
    assert.equal(output.includes('LEAKOUT'), false, html)
  }

  // A formatting end tag crossed by a foreign integration point stays blocked
  // (fail closed), while plain foreign content closes up to the matched name.
  const titleEnd = await fetchHtml('<div><b hidden>X</div><svg><title>Y</b>HIDZ</title></svg>AFTER')
  assert.equal(titleEnd.includes('HIDZ'), false)
  assert.equal(titleEnd.includes('AFTER'), false)
})

test('r12 B-WEB-3 off-stack formatting end tags inside HTML select do not clear suppression', async () => {
  for (const html of [
    `<div><b hidden>X</div><select><option>Y</b></select>LEAKOUT`,
    `<div><i hidden>X</div><select><option>Y</i></select>LEAKOUT`,
    `<div><b hidden>X</div><select><optgroup><option>Y</b></optgroup></select>LEAKOUT`,
    `<div><b hidden>X</div><select>Y</b></select>LEAKOUT`,
    `<div><b hidden>X</div><select><option>Y</option></b></select>LEAKOUT`,
    `<div><b hidden>X</div><select><option>Y</b></select><p>LEAKOUT</p>`,
    `<div><b hidden>X</div><select><option><div>Y</b></div></select>LEAKOUT`,
  ]) {
    const output = await fetchHtml(html)
    assert.equal(output.includes('LEAKOUT'), false, html)
  }

  // Foreign select end-tag matching follows foreign rules: the stray HTML
  // formatting end tag still closes the hidden formatting element.
  for (const html of [
    '<div><b hidden>X</div><svg><select><option>Y</b></select>Z</svg>AFTER',
    '<div><b hidden>X</div><math><select><option>Y</b></select>Z</math>AFTER',
  ]) {
    const output = await fetchHtml(html)
    assert.ok(output.includes('Z'), html)
    assert.ok(output.includes('AFTER'), html)
  }

  // An HTML select inside an integration point is still an HTML select.
  const foreignObjectSelect = await fetchHtml('<div><b hidden>X</div><svg><foreignObject><select><option>Y</b></select>Z</foreignObject></svg>AFTER')
  assert.equal(foreignObjectSelect.includes('Z'), false)
  assert.equal(foreignObjectSelect.includes('AFTER'), false)

  // Controls: a closed select and an off-stack end tag outside select.
  assert.equal((await fetchHtml('<div><b hidden>X</div><select><option>Y</option></select>LEAKOUT')).includes('LEAKOUT'), false)
  assert.ok((await fetchHtml(`<div><b hidden>X</div></b>${SECRET}`)).includes(SECRET))
})

test('r12 B-TOOLS-1 V1 subagent guard blocks RLite collaboration handlers while V2 contracts stay intact', async () => {
  const { resetSpawnedAgentSettingsForTest, spawnedAgentSettings } = await import('../src/multi-agent-runtime.js')
  const { resetSubagentPaths } = await import('../src/subagent-paths.js')
  resetSpawnedAgentSettingsForTest()
  resetSubagentPaths()
  const home = mkdtempSync(join(process.env.TMPDIR ?? '/var/tmp', 'r12-tools-'))
  try {
    const side = { interrupts: [], sends: [], turns: [], managerSends: [], activations: [] }
    const registry = new Map()
    const children = new Map()
    let rootAgent
    const contentText = (message) => {
      const content = message?.content
      if (Array.isArray(content)) return content.map((part) => part?.text ?? '').join('|')
      return String(message ?? '')
    }
    const makeAgent = (id, opts = {}) => {
      const model = opts.model ?? 'gpt-5.5'
      return {
        id,
        name: opts.name ?? id,
        status: opts.status ?? 'running',
        session: {
          id,
          header: { id, config: { model }, ...(opts.header ?? {}) },
          snapshotEvents: () => [],
          requestContext: () => ({ provider: 'codex-replica', model }),
        },
        model: { current: () => ({ provider: 'codex-replica', model }) },
        send(message, mode) { side.sends.push({ target: id, mode, text: contentText(message) }); return true },
        inbox: { append(mode, message) { side.sends.push({ target: id, mode: `inbox:${mode}`, text: contentText(message) }) } },
        followup(message) { side.turns.push({ target: id, kind: 'followup', text: contentText(message) }) },
        steer(message) { side.turns.push({ target: id, kind: 'steer', text: contentText(message) }) },
        inject(message) { side.sends.push({ target: id, mode: 'inject', text: contentText(message) }) },
      }
    }
    const manager = {
      rootOf() { return rootAgent },
      async startActivation(spec) {
        const count = side.activations.length + 1
        const name = spec.name ?? `agent-${count}`
        const id = String(spec.childId)
        const child = makeAgent(id, {
          name,
          model: spec.agentOptions?.model ?? rootAgent.model.current().model,
          header: {
            origin: 'subagent',
            delegationDepth: 1,
            parentSession: rootAgent.id,
            parentSessionId: rootAgent.id,
            label: spec.label,
          },
        })
        children.set(id, child)
        side.activations.push({ id, name, model: child.model.current().model })
        return {
          childId: id,
          sessionId: id,
          childSessionId: id,
          name,
          result: new Promise(() => {}),
          async dispose() {},
          handle: { agent: child },
        }
      },
      async resolveName(_agent, target) { return String(target) },
      async sendMessage(caller, targetId, content) {
        side.managerSends.push({ caller: caller?.id, targetId, text: contentText(content?.[0]) })
      },
      async listDescendants() { return [] },
      interrupt(targetId, options) {
        side.interrupts.push({ targetId, kind: options?.kind, by: options?.agent?.id })
      },
    }
    const root = makeAgent('root-v1', { name: 'root', model: 'gpt-5.5', status: 'idle' })
    rootAgent = root
    const agentsService = {
      get: (id) => (id === rootAgent.id ? rootAgent : children.get(id)),
      list: () => [rootAgent, ...children.values()],
    }
    const ctx = {
      tools: {
        register(definition) { registry.set(definition.name, definition); return () => {} },
        getAll() { return [...registry.values()] },
        get(name) { return registry.get(name) },
      },
      get(name) {
        if (name === 'subagents') return manager
        if (name === 'sessions') return { get: () => undefined }
        if (name === 'agents') return agentsService
        if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'danger-full-access', approval: 'never', workspaceRoot: '/tmp' }) }
        if (name === 'workingDirectory') return { async ensure() { return '/tmp' } }
        return undefined
      },
      workingDirectory: { async ensure() { return '/tmp' } },
      on() { return () => {} },
    }
    const dispose = registerTools(ctx, { enableExecTool: true, imageGeneration: false, codexHome: home })
    const call = async (name, args, agent) => {
      try {
        const value = await registry.get(name).execute(args, { agent, callId: 'r12-call', signal: undefined })
        return { ok: true, value: typeof value === 'string' ? value : JSON.stringify(value) }
      } catch (error) {
        return { ok: false, error: String(error?.message ?? error) }
      }
    }

    const spawned = await call('spawn_agent', { message: 'first v1 task', fork_context: false }, root)
    assert.equal(spawned.ok, true, spawned.error)
    const childId = JSON.parse(spawned.value).agent_id
    const child = children.get(childId)
    assert.ok(child !== undefined)
    assert.equal(spawnedAgentSettings(childId)?.multiAgentVersion, 'v1')

    // V1 children must not be able to invoke V2-only collaboration handlers
    // directly, even though those tools are hidden from their request surface.
    for (const [name, args] of [
      ['list_agents', {}],
      ['send_message', { target: '/root', message: 'hello root from v1 child' }],
      ['interrupt_agent', { target: 'agent-2' }],
      ['followup_task', { target: 'agent-2', message: 'new turn for sibling' }],
      ['send_input', { target: '/root', message: 'x' }],
      ['spawn_agent', { message: 'nested', fork_context: false }],
      ['wait_agent', { targets: ['not-a-uuid'] }],
      ['list_agent_models', {}],
    ]) {
      const result = await call(name, args, child)
      assert.equal(result.ok, false, `${name} should be blocked for V1 child: ${result.value}`)
      assert.match(result.error, new RegExp(`${name} is not available in this agent context`))
    }
    assert.deepEqual(side.sends, [])
    assert.deepEqual(side.interrupts, [])
    assert.deepEqual(side.turns, [])
    assert.deepEqual(side.managerSends, [])

    // Async user tools are not part of the V1 child block list.
    const asyncUserResult = await call('request_user_input_async', { questions: [{ title: 'q?' }] }, child)
    assert.equal(asyncUserResult.ok, false)
    assert.doesNotMatch(asyncUserResult.error, /not available in this agent context/)

    // V2 control: collaboration tools remain allowed for V2 children while
    // V1-only delegation handlers and non-fork async user tools stay blocked.
    const rootV2 = makeAgent('root-v2', { name: 'root', model: 'gpt-6.3-astra', status: 'idle' })
    rootAgent = rootV2
    const spawnedV2 = await call('spawn_agent', {
      task_name: 'v2_control', fork_turns: 'none', message: 'v2 task', agent_type: 'default',
    }, rootV2)
    assert.equal(spawnedV2.ok, true, spawnedV2.error)
    const v2ChildId = [...children.keys()].at(-1)
    const v2Child = children.get(v2ChildId)
    assert.ok(v2Child !== undefined)
    assert.equal(spawnedAgentSettings(v2ChildId)?.multiAgentVersion, 'v2')
    const listV2 = await call('list_agents', {}, v2Child)
    assert.equal(listV2.ok, true, listV2.error)
    assert.ok(listV2.value.includes('/root'))
    const sendV2 = await call('send_message', { target: '/root', message: 'v2 msg' }, v2Child)
    assert.equal(sendV2.ok, true, sendV2.error)
    for (const [name, args] of [
      ['send_input', { target: '/root', message: 'x' }],
      ['close_agent', { target: '/root' }],
      ['resume_agent', { id: '/root' }],
      ['request_user_input_async', { questions: [{ title: 'q?' }] }],
    ]) {
      const result = await call(name, args, v2Child)
      assert.equal(result.ok, false, `${name} should stay blocked for V2 non-fork child`)
      assert.match(result.error, new RegExp(`${name} is not available in this agent context`))
    }
    await dispose()
  } finally {
    resetSpawnedAgentSettingsForTest()
    resetSubagentPaths()
    rmSync(home, { recursive: true, force: true })
  }
})
