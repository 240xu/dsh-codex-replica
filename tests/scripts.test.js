import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

function runPython(script, args) {
  try {
    return { status: 0, output: execFileSync('python3', [join(root, 'scripts', script), ...args], { cwd: root, encoding: 'utf8' }) }
  } catch (error) {
    return { status: error.status ?? 1, output: `${error.stdout ?? ''}${error.stderr ?? ''}` }
  }
}

test('diff-requests strict accepts known baseline differences and rejects real ones', async () => {
  const baseline = runPython('diff-requests.py', ['--golden', 'docs/evidence/codex-golden-requests.jsonl', '--dsh', 'captures/codesdk-requests.jsonl', '--strict', '--json'])
  assert.equal(baseline.status, 0)
  const report = JSON.parse(baseline.output)
  assert.equal(report.ok, true)
  assert.ok(report.knownDifferences.some((line) => line.includes('skills block')))
  const dir = await mkdtemp(join(tmpdir(), 'codex-diff-'))
  try {
    const body = JSON.parse((await readFile(join(root, 'captures/codesdk-requests.jsonl'), 'utf8')).split('\n')[0])
    const dsh = body.body ?? body
    dsh.input[0].content[0].text += 'DRIFT'
    const capture = join(dir, 'dsh.jsonl')
    await writeFile(capture, `${JSON.stringify({ body: dsh })}\n`, 'utf8')
    const drifted = runPython('diff-requests.py', ['--golden', 'docs/evidence/codex-golden-requests.jsonl', '--dsh', capture, '--strict'])
    assert.notEqual(drifted.status, 0)
    assert.match(drifted.output, /base instructions differ/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('codex-recorder rejects missing flag values and non-positive max requests', () => {
  assert.throws(() => execFileSync('node', [join(root, 'scripts/codex-recorder.js'), '--fixture'], { cwd: root, stdio: 'pipe' }))
  assert.throws(() => execFileSync('node', [join(root, 'scripts/codex-recorder.js'), '--max-requests', 'abc'], { cwd: root, stdio: 'pipe' }))
})

test('evidence README classifies fixture markers and hashes every golden file', async () => {
  const { createHash } = await import('node:crypto')
  const { readdir } = await import('node:fs/promises')
  const readme = await readFile(join(root, 'docs/evidence/README.md'), 'utf8')
  const files = (await readdir(join(root, 'docs/evidence'))).filter((name) => name.endsWith('.jsonl')).sort()
  assert.equal(files.length, 16)
  for (const file of files) {
    const data = await readFile(join(root, 'docs/evidence', file))
    const hash = createHash('sha256').update(data).digest('hex')
    assert.ok(readme.includes(`\`${hash}\``), `${file} sha256 listed`)
    assert.ok(readme.includes(`\`${file}\``), `${file} listed`)
  }
  assert.match(readme, /`codex-golden-compact-requests\.jsonl` \| 3 \| scripted-fixture/)
  assert.match(readme, /`codex-golden-viewimage-requests\.jsonl` \| 2 \| scripted-fixture/)
  const rows = new Map()
  for (const line of readme.split('\n')) {
    const match = /^\| `([^`]+\.jsonl)` \| (\d+) \| (official-cli|scripted-fixture) \| `([0-9a-f]{64})` \|/.exec(line)
    if (match !== null) rows.set(match[1], { count: Number(match[2]), clazz: match[3], sha: match[4] })
  }
  assert.equal(rows.size, files.length)
  const scriptedMarkers = [/msg_rec/, /call_vi/, /call_ts_1/, /call_recorder_1/, /call_goal_1/, /call_spawn_1/, /call_1/, /FIRST-REPLY/, /SUMMARY-OF-EARLIER-CONTEXT/]
  for (const file of files) {
    const data = await readFile(join(root, 'docs/evidence', file))
    const row = rows.get(file)
    assert.ok(row !== undefined, `${file} table row`)
    const lines = data.toString('utf8').split('\n').filter((line) => line.trim().length > 0)
    assert.equal(row.count, lines.length, `${file} request count`)
    const hash = createHash('sha256').update(data).digest('hex')
    assert.equal(row.sha, hash, `${file} row sha256`)
    const hasScriptedMarker = scriptedMarkers.some((pattern) => pattern.test(data.toString('utf8')))
    assert.equal(row.clazz, hasScriptedMarker ? 'scripted-fixture' : 'official-cli', `${file} provenance class`)
  }
})

test('codex-monitor reports provider/layout gaps on an openai-codex live-style session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-monitor-'))
  try {
    const instructions = await readFile(join(root, 'assets/gpt-5.5/instructions.md'), 'utf8')
    const toolNames = [
      'apply_patch', 'close_agent', 'create_goal', 'exec_command', 'get_goal',
      'list_agent_models', 'request_user_input', 'resume_agent', 'send_input',
      'spawn_agent', 'tool_search', 'update_goal', 'view_image', 'wait_agent',
      'web_search', 'write_stdin',
    ]
    const tools = toolNames.map((name) => ({
      name,
      description: name,
      parameters: name === 'apply_patch' ? { type: 'object', properties: { input: { type: 'string' } } } : { type: 'object', properties: {} },
    }))
    const sessionPath = join(dir, 'session.jsonl')
    const events = [
      { type: 'session', id: 'session-monitor-test', agentPreset: 'ptc', cwd: '/tmp/work' },
      { type: 'agent-preset/selected', data: { agentPreset: 'codex' } },
      { type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: instructions.slice(0, -1) }] } } },
      { type: 'user/message', data: { source: { kind: 'codex-context' }, role: 'user', content: [{ type: 'text', text: '<environment_context>\n  <cwd>/tmp/work</cwd>\n</environment_context>' }] } },
      { type: 'user/message', data: { source: { kind: 'user' }, role: 'user', content: [{ type: 'text', text: 'do the task' }] } },
      { type: 'request/header', data: { header: { config: { provider: 'openai-codex', model: 'gpt-5.5' }, tools } } },
      { type: 'assistant/message', data: { message: { source: { kind: 'model', provider: 'openai-codex', model: 'gpt-5.5', replayState: { response: { kind: 'pi-ai', version: 2 } } }, content: [{ type: 'text', text: 'done' }] } } },
    ]
    await writeFile(sessionPath, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8')
    const result = runPython('codex-monitor.py', ['--session', sessionPath, '--json', '--strict'])
    assert.equal(result.status, 1)
    const report = JSON.parse(result.output)
    assert.equal(report.summary.nonCompliant, 1)
    assert.equal(report.sessions[0].effectivePreset, 'codex')
    assert.equal(report.sessions[0].provider, 'openai-codex')
    assert.equal(report.sessions[0].systemPrompt.matchesPinnedPrompt, true)
    assert.equal(report.sessions[0].context.environmentPresent, true)
    for (const code of ['provider-route', 'tools-layout', 'deferred-tools', 'apply-patch', 'tool-search', 'web-search', 'developer-context']) {
      assert.ok(report.summary.failingCodes.includes(code), `reports ${code}`)
    }
    assert.equal(report.sessions[0].messages.assistantWithReplayState, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('codex-monitor treats codex-replica canonical sessions as awaiting transport capture', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-monitor-'))
  try {
    const instructions = await readFile(join(root, 'assets/gpt-5.5/instructions.md'), 'utf8')
    const toolNames = [
      'apply_patch', 'close_agent', 'create_goal', 'exec_command', 'get_goal',
      'list_agent_models', 'request_user_input', 'resume_agent', 'send_input',
      'spawn_agent', 'tool_search', 'update_goal', 'view_image', 'wait_agent',
      'web_search', 'write_stdin',
    ]
    const sessionPath = join(dir, 'session.jsonl')
    const events = [
      { type: 'session', id: 'session-monitor-custom', agentPreset: 'codex', cwd: '/tmp/work' },
      { type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: instructions }] } } },
      { type: 'user/message', data: { source: { kind: 'codex-context' }, role: 'user', content: [{ type: 'text', text: '<environment_context>\n  <cwd>/tmp/work</cwd>\n</environment_context>' }] } },
      { type: 'user/message', data: { source: { kind: 'user' }, role: 'user', content: [{ type: 'text', text: 'do the task' }] } },
      { type: 'request/header', data: { header: { config: { provider: 'codex-replica', model: 'gpt-5.5' }, tools: toolNames.map((name) => ({ name, description: name, parameters: { type: 'object', properties: {} } })) } } },
    ]
    await writeFile(sessionPath, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8')
    const result = runPython('codex-monitor.py', ['--session', sessionPath, '--json', '--strict'])
    assert.equal(result.status, 0)
    const report = JSON.parse(result.output)
    assert.equal(report.sessions[0].status, 'degraded')
    assert.ok(report.summary.warningCodes.includes('transport-capture'))
    assert.equal(report.summary.nonCompliant, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('codex-monitor allows dynamic MCP/skills catalog tools and codex-skills sources on custom transport', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-monitor-'))
  try {
    const instructions = await readFile(join(root, 'assets/gpt-5.5/instructions.md'), 'utf8')
    const toolNames = [
      'apply_patch', 'close_agent', 'create_goal', 'exec_command', 'get_goal',
      'list_agent_models', 'request_user_input', 'resume_agent', 'send_input',
      'spawn_agent', 'tool_search', 'update_goal', 'view_image', 'wait_agent',
      'web_search', 'write_stdin',
      'mcp__mock__echo', 'list_mcp_resources', 'skills__list', 'skills__read',
    ]
    const sessionPath = join(dir, 'session.jsonl')
    const events = [
      { type: 'session', id: 'session-monitor-dynamic', agentPreset: 'codex', cwd: '/tmp/work' },
      { type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: instructions }] } } },
      { type: 'user/message', data: { source: { kind: 'codex-context' }, role: 'user', content: [{ type: 'text', text: '<environment_context><cwd>/tmp/work</cwd></environment_context>' }] } },
      { type: 'user/message', data: { source: { kind: 'codex-skills' }, role: 'user', content: [{ type: 'text', text: '<codex_skills_catalog>\n- mock: (file: /tmp/mock/SKILL.md)\n</codex_skills_catalog>' }] } },
      { type: 'user/message', data: { source: { kind: 'user' }, role: 'user', content: [{ type: 'text', text: 'go' }] } },
      { type: 'request/header', data: { header: { config: { provider: 'codex-replica', model: 'gpt-5.5' }, tools: toolNames.map((name) => ({ name, description: name, parameters: { type: 'object', properties: {} } })) } } },
    ]
    await writeFile(sessionPath, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8')
    const result = runPython('codex-monitor.py', ['--session', sessionPath, '--json', '--strict'])
    assert.equal(result.status, 0)
    const report = JSON.parse(result.output)
    assert.equal(report.summary.nonCompliant, 0)
    assert.equal(report.summary.warningCodes.includes('transport-capture'), true)
    assert.equal(report.summary.warningCodes.includes('host-injection'), false)
    assert.equal(report.summary.failingCodes.includes('tools-catalog'), false)
    assert.deepEqual(report.sessions[0].tools.dynamicCatalog, ['list_mcp_resources', 'mcp__mock__echo', 'skills__list', 'skills__read'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('codex-monitor accepts the codex-replica-subscription transport route as custom', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-monitor-'))
  try {
    const instructions = await readFile(join(root, 'assets/gpt-5.5/instructions.md'), 'utf8')
    const sessionPath = join(dir, 'session.jsonl')
    const events = [
      { type: 'session', id: 'session-monitor-subscription', agentPreset: 'codex', cwd: '/tmp/work' },
      { type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: instructions }] } } },
      { type: 'user/message', data: { source: { kind: 'codex-context' }, role: 'user', content: [{ type: 'text', text: '<environment_context><cwd>/tmp/work</cwd></environment_context>' }] } },
      { type: 'user/message', data: { source: { kind: 'user' }, role: 'user', content: [{ type: 'text', text: 'go' }] } },
      { type: 'request/header', data: { header: { config: { provider: 'codex-replica-subscription', model: 'gpt-6.3-astra' }, tools: ['apply_patch', 'close_agent', 'create_goal', 'exec_command', 'exec', 'followup_task', 'get_goal', 'interrupt_agent', 'list_agent_models', 'list_agents', 'request_user_input', 'request_user_input_async', 'resume_agent', 'send_input', 'send_message', 'send_message_to_user_async', 'sleep', 'spawn_agent', 'tool_search', 'update_goal', 'view_image', 'wait', 'wait_agent', 'web_search', 'write_stdin'].map((name) => ({ name })) } } },
    ]
    await writeFile(sessionPath, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8')
    const result = runPython('codex-monitor.py', ['--session', sessionPath, '--json', '--strict'])
    assert.equal(result.status, 0)
    const report = JSON.parse(result.output)
    assert.equal(report.sessions[0].status, 'degraded')
    assert.ok(report.summary.warningCodes.includes('transport-capture'))
    assert.ok(!report.summary.failingCodes.includes('provider-route'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
