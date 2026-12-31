import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { apply as applyHostPlugin } from '../index.js'
import { registerTools } from '../src/tools.js'
import {
  getMcpServerInstructions,
  mcpStateKeysForContext,
  replaceMcpServerInstructions,
  resetMcpServerInstructions,
  setMcpServerInstructions,
  snapshotMcpServerInstructions,
} from '../src/mcp-state.js'
import { presetConfigOverrides, resetPresetTransportConfig } from '../src/preset-config.js'

function tempDir(prefix) {
  const root = mkdtempSync(join('/var/tmp', prefix))
  try { rmSync(root, { recursive: true, force: true }) } catch {}
  mkdirSync(root, { mode: 0o700 })
  return root
}

function hostContext(services = {}) {
  const listeners = new Map()
  const registered = new Map()
  const ctx = {
    tools: {
      register(definition) { registered.set(definition.name, definition); return () => {} },
      getAll() { return [...registered.values()] },
    },
    effect(callback) { return callback() },
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(handler)
      return () => {}
    },
    get(name) { return services[name] },
    workingDirectory: { async ensure() { return services.cwd ?? process.cwd() }, host() { return undefined } },
  }
  return { ctx, listeners, registered }
}

test('scoped MCP state derives keys from context.scope and never leaks unscoped assemblies to explicit sessions', async () => {
  resetMcpServerInstructions()
  resetPresetTransportConfig()
  const dir = tempDir('r9-mcp-scope-')
  try {
    assert.deepEqual(
      mcpStateKeysForContext({ scope: { id: 'cua-agent', session: { id: 'cua-session' } } }),
      ['cua-session', 'cua-agent'],
    )
    const { ctx, listeners } = hostContext({ cwd: dir })
    await applyHostPlugin(ctx, { codexHome: dir, hooks: false, hooksEnabled: false, environmentTimezone: 'UTC', includeDshSkills: false })
    const assemble = listeners.get('system-prompt/assemble')[0]
    assert.ok(assemble)
    const run = (sections, context) => assemble(
      { sections, contexts: [], variables: {} },
      context,
      async () => ({ sections, contexts: [], variables: { codex_instructions: 'BASE' } }),
    )

    // CUA-shaped keyless-to-session context writes only the scoped map.
    const cua = { id: 'cua-agent', session: { id: 'cua-session' } }
    await run([{ name: 'mcp:alpha', text: '### MCP server: alpha\n\nCUA_ALPHA' }], { scope: cua })
    assert.deepEqual(snapshotMcpServerInstructions('cua-session'), { alpha: 'CUA_ALPHA' })
    assert.deepEqual(snapshotMcpServerInstructions('other-session'), {})
    assert.equal(getMcpServerInstructions('alpha', 'other-session'), undefined)
    assert.equal(getMcpServerInstructions('alpha'), undefined)

    // An unscoped assembly writes the global map but explicit sessions stay strict.
    await run([{ name: 'mcp:alpha', text: '### MCP server: alpha\n\nUNSCOPED_ALPHA' }], {})
    assert.deepEqual(snapshotMcpServerInstructions(), { alpha: 'UNSCOPED_ALPHA' })
    assert.deepEqual(snapshotMcpServerInstructions('never-assembled'), {})
    assert.equal(getMcpServerInstructions('alpha', 'never-assembled'), undefined)
    assert.equal(presetConfigOverrides({}, 'never-assembled').mcpServerInstructions, undefined)

    // A scoped assembly overrides any unscoped snapshot.
    const scoped = { id: 'scoped-1', session: { id: 'scoped-1' } }
    await run([{ name: 'mcp:alpha', text: '### MCP server: alpha\n\nSCOPED_ALPHA' }], { agent: scoped, session: scoped.session, scope: scoped })
    assert.deepEqual(snapshotMcpServerInstructions('scoped-1'), { alpha: 'SCOPED_ALPHA' })
    assert.equal(getMcpServerInstructions('alpha', 'scoped-1'), 'SCOPED_ALPHA')
    assert.equal(presetConfigOverrides({}, 'scoped-1').mcpServerInstructions.alpha, 'SCOPED_ALPHA')
  } finally {
    resetMcpServerInstructions()
    resetPresetTransportConfig()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('direct legacy seed remains a deterministic fallback for explicit sessions and is cleared by unscoped assembly', async () => {
  resetMcpServerInstructions()
  try {
    setMcpServerInstructions('alpha', 'LEGACY_ALPHA')
    // Legacy direct seed fallback does not change after unrelated scoped writes.
    replaceMcpServerInstructions({ beta: 'BETA' }, ['sess-b'])
    assert.equal(getMcpServerInstructions('alpha', 'sess-never'), 'LEGACY_ALPHA')
    assert.deepEqual(snapshotMcpServerInstructions('sess-never'), { alpha: 'LEGACY_ALPHA' })
    // A scoped map still wins over the legacy seed.
    replaceMcpServerInstructions({ alpha: 'SCOPED_ALPHA' }, ['sess-a'])
    assert.equal(getMcpServerInstructions('alpha', 'sess-a'), 'SCOPED_ALPHA')
    // Unscoped assembly replaces the legacy seed and drops the fallback.
    replaceMcpServerInstructions({ alpha: 'UNSCOPED_ALPHA' }, ['global'])
    assert.equal(getMcpServerInstructions('alpha'), 'UNSCOPED_ALPHA')
    assert.equal(getMcpServerInstructions('alpha', 'sess-never'), undefined)
    assert.deepEqual(snapshotMcpServerInstructions('sess-never'), {})
  } finally {
    resetMcpServerInstructions()
  }
})

test('Code Mode ALL_TOOLS uses the calling agent scoped MCP instructions', async () => {
  resetMcpServerInstructions()
  const dir = tempDir('r9-mcp-code-')
  const { ctx, registered } = hostContext({ sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) }, cwd: dir })
  let dispose
  try {
    setMcpServerInstructions('alpha', 'LEGACY_ALPHA')
    replaceMcpServerInstructions({ alpha: 'SCOPED_ALPHA_TERM' }, ['sess-code'])
    registered.set('mcp__alpha__lookup', {
      name: 'mcp__alpha__lookup',
      description: 'Lookup records',
      parameters: { type: 'object', properties: {} },
      execute: async () => 'ok',
    })
    dispose = registerTools(ctx, { enableExecTool: true })
    const agent = { id: 'sess-code', session: { id: 'sess-code' } }
    const result = await registered.get('exec').execute({
      input: 'text(JSON.stringify(ALL_TOOLS))',
    }, { agent, callId: 'call-code-meta', signal: undefined })
    const match = /Output:\n(\[.*\])/.exec(result)
    assert.ok(match, 'exec output should contain ALL_TOOLS JSON')
    const entries = JSON.parse(match[1])
    const description = entries.find((entry) => entry.name === 'mcp__alpha__lookup')?.description
    assert.ok(description, 'MCP nested tool should be present')
    assert.match(description, /SCOPED_ALPHA_TERM/)
    assert.doesNotMatch(description, /LEGACY_ALPHA/)
  } finally {
    if (typeof dispose === 'function') dispose()
    resetMcpServerInstructions()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('concurrent scoped assemblies stay isolated and same-session writes settle to the last assembly', async () => {
  resetMcpServerInstructions()
  const dir = tempDir('r9-mcp-conc-')
  try {
    const { ctx, listeners } = hostContext({ cwd: dir })
    await applyHostPlugin(ctx, { codexHome: dir, hooks: false, hooksEnabled: false, environmentTimezone: 'UTC', includeDshSkills: false })
    const assemble = listeners.get('system-prompt/assemble')[0]
    const run = (server, text, agent) => assemble(
      { sections: [{ name: `mcp:${server}`, text: `### MCP server: ${server}\n\n${text}` }], contexts: [], variables: {} },
      { agent, session: agent.session, scope: agent },
      async () => ({ sections: [], contexts: [], variables: { codex_instructions: 'BASE' } }),
    )
    const a = { id: 'conc-a', session: { id: 'conc-a' } }
    const b = { id: 'conc-b', session: { id: 'conc-b' } }
    await Promise.all([run('alpha', 'A', a), run('beta', 'B', b)])
    assert.deepEqual(snapshotMcpServerInstructions('conc-a'), { alpha: 'A' })
    assert.deepEqual(snapshotMcpServerInstructions('conc-b'), { beta: 'B' })
    const c = { id: 'conc-same', session: { id: 'conc-same' } }
    await Promise.all([run('alpha', 'FIRST', c), run('beta', 'SECOND', c)])
    assert.deepEqual(snapshotMcpServerInstructions('conc-same'), { beta: 'SECOND' })
  } finally {
    resetMcpServerInstructions()
    rmSync(dir, { recursive: true, force: true })
  }
})
