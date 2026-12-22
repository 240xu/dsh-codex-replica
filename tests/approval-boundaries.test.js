import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { registerTools } from '../src/tools.js'
import { writeStdinApprovalRequirement } from '../src/exec-sessions.js'

function makeToolHarness({ cwd, policy, approval, config = {} }) {
  const tools = new Map()
  const services = {
    workingDirectory: { async ensure() { return cwd } },
    sandboxPolicy: { resolve: () => policy },
    ...(approval === undefined ? {} : { approval }),
  }
  const ctx = {
    tools: {
      register(definition) { tools.set(definition.name, definition); return () => tools.delete(definition.name) },
      getAll() { return [...tools.values()] },
    },
    get(name) { return services[name] },
    workingDirectory: services.workingDirectory,
    on() { return () => {} },
  }
  const dispose = registerTools(ctx, { enableExecTool: true, imageGeneration: false, ...config })
  return { ctx, tools, dispose }
}

const BYPASS_REASON = 'Send input to an existing terminal. This terminal was launched outside the sandbox, bypassing any managed network proxy. The cwd is its launch directory; the terminal\'s current directory and state may have changed.'
const DRIFT_REASON = 'Send input to an existing terminal. This terminal retains sandbox or network settings that differ from the current permissions. The cwd is its launch directory; the terminal\'s current directory and state may have changed.'

test('writeStdinApprovalRequirement classifies launch escalation, policy drift, empty input, interrupts, and NUL bytes', () => {
  const normalPolicy = { mode: 'workspace-write', workspaceRoot: '/work', approval: 'ask' }
  const baseSession = {
    tty: true,
    launchPolicy: normalPolicy,
    launchSandboxPermissions: 'use_default',
    launchCwd: '/work',
  }
  assert.equal(writeStdinApprovalRequirement(baseSession, normalPolicy, ''), undefined)
  assert.equal(writeStdinApprovalRequirement(baseSession, normalPolicy, '\u0003'), undefined)
  assert.equal(writeStdinApprovalRequirement({ ...baseSession, tty: false }, normalPolicy, '\u0003'), undefined)
  assert.equal(writeStdinApprovalRequirement(baseSession, normalPolicy, 'ls\n'), undefined)
  assert.deepEqual(
    writeStdinApprovalRequirement({ ...baseSession, launchSandboxPermissions: 'require_escalated' }, normalPolicy, 'ls\n'),
    { reason: BYPASS_REASON, sandboxPermissions: 'require_escalated' },
  )
  assert.deepEqual(
    writeStdinApprovalRequirement(baseSession, { ...normalPolicy, workspaceRoot: '/other' }, 'ls\n'),
    { reason: DRIFT_REASON, sandboxPermissions: 'require_escalated' },
  )
  assert.deepEqual(
    writeStdinApprovalRequirement(baseSession, { ...normalPolicy, networkAccess: 'enabled' }, 'ls\n'),
    { reason: DRIFT_REASON, sandboxPermissions: 'require_escalated' },
  )
  assert.deepEqual(
    writeStdinApprovalRequirement({ ...baseSession, launchSandboxPermissions: 'require_escalated' }, normalPolicy, 'bad\0input'),
    { error: 'terminal input contains a NUL byte and cannot be reviewed safely' },
  )
})

test('write_stdin on an escalated terminal requests approval with the official PermissionRequest payload', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-approval-stdin-'))
  const approvalCalls = []
  let outcome = 'allowed-once'
  const policy = { mode: 'workspace-write', workspaceRoot: dir, approval: 'ask' }
  const approval = {
    effectivePolicy: () => 'ask',
    async request(request) {
      approvalCalls.push(request)
      return typeof outcome === 'function' ? outcome(request) : outcome
    },
  }
  const { tools, dispose } = makeToolHarness({ cwd: dir, policy, approval })
  try {
    const exec = tools.get('exec_command')
    const write = tools.get('write_stdin')
    const started = await exec.execute({
      cmd: 'cat',
      tty: true,
      yield_time_ms: 250,
      sandbox_permissions: 'require_escalated',
      justification: 'approval boundary test',
    }, { agent: { id: 'a1', session: { id: 's1' } }, callId: 'call-exec-1', signal: undefined })
    const sessionId = /Process running with session ID (\d+)/.exec(started)?.[1]
    assert.ok(sessionId)
    assert.equal(approvalCalls.length, 1)
    assert.equal(approvalCalls[0].toolName, 'exec_command')

    const wrote = await write.execute({ session_id: Number(sessionId), chars: 'HELLO\n', yield_time_ms: 500 }, {
      agent: { id: 'a1', session: { id: 's1' } },
      callId: 'call-write-1',
      signal: undefined,
    })
    assert.match(wrote, /HELLO/)
    assert.equal(approvalCalls.length, 2)
    const request = approvalCalls[1]
    assert.equal(request.toolName, 'write_stdin')
    assert.equal(request.callId, 'call-write-1')
    assert.equal(request.reason, BYPASS_REASON)
    assert.equal(request.hookToolName, 'write_stdin')
    assert.equal(request.hookCwd, dir)
    assert.deepEqual(request.hookToolInput, {
      session_id: Number(sessionId),
      chars: 'HELLO\n',
      parent_call_id: 'call-exec-1',
      approval_id: 'call-write-1',
      environment_id: 'local',
      cwd: dir,
      tty: true,
      sandbox_permissions: 'require_escalated',
    })

    outcome = 'rejected'
    await assert.rejects(
      write.execute({ session_id: Number(sessionId), chars: 'DENIED\n', yield_time_ms: 500 }, {
        agent: { id: 'a1', session: { id: 's1' } },
        callId: 'call-write-2',
        signal: undefined,
      }),
      /write_stdin rejected: .*(approved|granted|rejected)/i,
    )
    assert.equal(approvalCalls.length, 3)

    outcome = 'allowed-once'
    await assert.rejects(
      write.execute({ session_id: Number(sessionId), chars: 'bad\0', yield_time_ms: 500 }, {
        agent: { id: 'a1', session: { id: 's1' } },
        callId: 'call-write-3',
        signal: undefined,
      }),
      /write_stdin rejected: terminal input contains a NUL byte and cannot be reviewed safely/,
    )
    assert.equal(approvalCalls.length, 3)
  } finally {
    dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('write_stdin approval uses hook denial wording and can be disabled by feature config', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-approval-stdin-hook-'))
  const approvalCalls = []
  let lastRequest
  const policy = { mode: 'workspace-write', workspaceRoot: dir, approval: 'ask' }
  const approval = {
    effectivePolicy: () => 'ask',
    async request(request) {
      approvalCalls.push(request)
      lastRequest = request
      if (approvalCalls.length === 1) return 'allowed-once'
      request.__codexHookDenied = { message: 'blocked by permission hook' }
      return 'rejected'
    },
  }
  const { tools, dispose } = makeToolHarness({ cwd: dir, policy, approval })
  try {
    const started = await tools.get('exec_command').execute({
      cmd: 'cat',
      tty: true,
      yield_time_ms: 250,
      sandbox_permissions: 'require_escalated',
      justification: 'hook denial test',
    }, { agent: { id: 'a2', session: { id: 's2' } }, callId: 'call-exec-2', signal: undefined })
    const sessionId = Number(/Process running with session ID (\d+)/.exec(started)?.[1])
    assert.ok(Number.isInteger(sessionId))
    await assert.rejects(
      tools.get('write_stdin').execute({ session_id: sessionId, chars: 'x\n', yield_time_ms: 500 }, {
        agent: { id: 'a2', session: { id: 's2' } },
        callId: 'call-write-hook',
        signal: undefined,
      }),
      /write_stdin rejected: blocked by permission hook/,
    )
    assert.ok(lastRequest)
    lastRequest = undefined
  } finally {
    dispose()
    await rm(dir, { recursive: true, force: true })
  }

  const dir2 = await mkdtemp(join(tmpdir(), 'codex-approval-stdin-off-'))
  const callsOff = []
  const { tools: toolsOff, dispose: disposeOff } = makeToolHarness({
    cwd: dir2,
    policy: { mode: 'workspace-write', workspaceRoot: dir2, approval: 'ask' },
    approval: {
      effectivePolicy: () => 'ask',
      async request(request) { callsOff.push(request); return 'allowed-once' },
    },
    config: { features: { write_stdin_approval: false } },
  })
  try {
    const started = await toolsOff.get('exec_command').execute({
      cmd: 'cat',
      tty: true,
      yield_time_ms: 250,
      sandbox_permissions: 'require_escalated',
      justification: 'disabled approval feature test',
    }, { agent: { id: 'a3', session: { id: 's3' } }, callId: 'call-exec-3', signal: undefined })
    const sessionId = Number(/Process running with session ID (\d+)/.exec(started)?.[1])
    assert.ok(Number.isInteger(sessionId))
    const count = callsOff.length
    const result = await toolsOff.get('write_stdin').execute({ session_id: sessionId, chars: 'OK\n', yield_time_ms: 500 }, {
      agent: { id: 'a3', session: { id: 's3' } },
      callId: 'call-write-off',
      signal: undefined,
    })
    assert.match(result, /OK/)
    assert.equal(callsOff.length, count)
  } finally {
    disposeOff()
    await rm(dir2, { recursive: true, force: true })
  }
})

test('apply_patch outside writable roots requests approval using the official hook payload', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-approval-patch-'))
  const outside = await mkdtemp(join(process.env.HOME || '/home/dsh', '.codex-approval-outside-'))
  const target = join(outside, 'created.txt')
  const approvalCalls = []
  let outcome = 'allowed-once'
  const policy = { mode: 'workspace-write', workspaceRoot: dir, approval: 'ask' }
  const approval = {
    effectivePolicy: () => 'ask',
    async request(request) {
      approvalCalls.push(request)
      return outcome
    },
  }
  const { tools, dispose } = makeToolHarness({ cwd: dir, policy, approval })
  try {
    const patch = `*** Begin Patch\n*** Add File: ${target}\n+HELLO\n*** End Patch\n`
    const result = await tools.get('apply_patch').execute({ input: patch }, {
      agent: { id: 'p1', session: { id: 'ps1' } },
      callId: 'call-patch-1',
      signal: undefined,
    })
    assert.match(result, /Success/)
    assert.equal(await readFile(target, 'utf8'), 'HELLO\n')
    assert.equal(approvalCalls.length, 1)
    assert.equal(approvalCalls[0].toolName, 'apply_patch')
    assert.equal(approvalCalls[0].callId, 'call-patch-1')
    assert.equal(approvalCalls[0].hookToolName, 'apply_patch')
    assert.deepEqual(approvalCalls[0].hookToolInput, { command: patch })
    assert.equal(typeof approvalCalls[0].reason, 'string')
    assert.ok(approvalCalls[0].reason.length > 0)

    const target2 = join(outside, 'denied.txt')
    const patch2 = `*** Begin Patch\n*** Add File: ${target2}\n+DENIED\n*** End Patch\n`
    outcome = 'rejected'
    const callsBefore = approvalCalls.length
    await assert.rejects(
      tools.get('apply_patch').execute({ input: patch2 }, {
        agent: { id: 'p1', session: { id: 'ps1' } },
        callId: 'call-patch-2',
        signal: undefined,
      }),
      /patch rejected by user/,
    )
    assert.equal(existsSync(target2), false)
    assert.equal(approvalCalls.length, callsBefore + 1)

    outcome = 'allowed-once'
    const protectedPath = join(dir, '.git', 'blocked.txt')
    await assert.rejects(
      tools.get('apply_patch').execute({
        input: `*** Begin Patch\n*** Add File: ${protectedPath}\n+NO\n*** End Patch\n`,
      }, { agent: { id: 'p1', session: { id: 'ps1' } }, callId: 'call-patch-3', signal: undefined }),
      /patch rejected: writing outside of the project; rejected by user approval settings/,
    )
    assert.equal(existsSync(protectedPath), false)
    assert.equal(approvalCalls.length, callsBefore + 1)
  } finally {
    dispose()
    await rm(dir, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('apply_patch does not request approval when approval policy is never', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-approval-patch-never-'))
  const outside = await mkdtemp(join(process.env.HOME || '/home/dsh', '.codex-approval-patch-never-out-'))
  const target = join(outside, 'never.txt')
  const approvalCalls = []
  const policy = { mode: 'workspace-write', workspaceRoot: dir, approval: 'never' }
  const approval = {
    effectivePolicy: () => 'never',
    async request(request) { approvalCalls.push(request); return 'allowed-once' },
  }
  const { tools, dispose } = makeToolHarness({ cwd: dir, policy, approval })
  try {
    await assert.rejects(
      tools.get('apply_patch').execute({
        input: `*** Begin Patch\n*** Add File: ${target}\n+NO\n*** End Patch\n`,
      }, { agent: { id: 'p2', session: { id: 'ps2' } }, callId: 'call-patch-never', signal: undefined }),
      /patch rejected: writing outside of the project; rejected by user approval settings/,
    )
    assert.equal(existsSync(target), false)
    assert.equal(approvalCalls.length, 0)
  } finally {
    dispose()
    await rm(dir, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('apply_patch read-only approval-never rejection uses the official read-only reason', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-approval-patch-ro-'))
  const policy = { mode: 'read-only', workspaceRoot: dir, approval: 'never' }
  const { tools, dispose } = makeToolHarness({
    cwd: dir,
    policy,
    approval: { effectivePolicy: () => 'never', async request() { throw new Error('must not ask') } },
  })
  try {
    await assert.rejects(
      tools.get('apply_patch').execute({
        input: `*** Begin Patch\n*** Add File: ${join(dir, 'blocked.txt')}\n+NO\n*** End Patch\n`,
      }, { agent: { id: 'ro', session: { id: 'ro-s' } }, callId: 'call-patch-ro', signal: undefined }),
      /patch rejected: writing is blocked by read-only sandbox; rejected by user approval settings/,
    )
    assert.equal(existsSync(join(dir, 'blocked.txt')), false)
  } finally {
    dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('Code Mode legacy fallback routes escalated exec and write_stdin through approval', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-approval-codemode-'))
  const approvalCalls = []
  const policy = { mode: 'workspace-write', workspaceRoot: dir, approval: 'ask' }
  const approval = {
    effectivePolicy: () => 'ask',
    async request(request) {
      approvalCalls.push(request)
      return 'allowed-once'
    },
  }
  const { tools, dispose } = makeToolHarness({ cwd: dir, policy, approval })
  try {
    const result = await tools.get('exec').execute({
      input: `const started = await tools.exec_command({ cmd: "cat", tty: true, yield_time_ms: 250, sandbox_permissions: "require_escalated", justification: "code mode approval" });
const id = started.session_id;
const wrote = await tools.write_stdin({ session_id: Number(id), chars: "CODEOK\\n", yield_time_ms: 500 });
text(wrote.output);`,
    }, { agent: { id: 'cm', session: { id: 'cm-s' } }, callId: 'call-code-mode-approval', signal: undefined })
    assert.match(result, /CODEOK/)
    assert.equal(approvalCalls.length, 2)
    assert.equal(approvalCalls[0].toolName, 'exec_command')
    assert.equal(approvalCalls[1].toolName, 'write_stdin')
    assert.equal(approvalCalls[1].hookToolInput.sandbox_permissions, 'require_escalated')
    assert.equal(approvalCalls[1].hookToolInput.parent_call_id, 'call-code-mode-approval:exec:1')
    assert.equal(approvalCalls[1].hookToolInput.approval_id, 'call-code-mode-approval:exec:2')
    assert.equal(approvalCalls[1].reason, BYPASS_REASON)
  } finally {
    dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('write_stdin does not re-request approval when the current policy already grants full access', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-approval-stdin-full-'))
  const approvalCalls = []
  const policy = { mode: 'danger-full-access', workspaceRoot: dir, approval: 'ask' }
  const approval = {
    effectivePolicy: () => 'ask',
    async request(request) { approvalCalls.push(request); return 'allowed-once' },
  }
  const { tools, dispose } = makeToolHarness({ cwd: dir, policy, approval })
  try {
    const started = await tools.get('exec_command').execute({
      cmd: 'cat',
      tty: true,
      yield_time_ms: 250,
      sandbox_permissions: 'require_escalated',
      justification: 'already full access',
    }, { agent: { id: 'a4', session: { id: 's4' } }, callId: 'call-exec-4', signal: undefined })
    const sessionId = Number(/Process running with session ID (\d+)/.exec(started)?.[1])
    assert.ok(Number.isInteger(sessionId))
    assert.equal(approvalCalls.length, 0)
    const wrote = await tools.get('write_stdin').execute({ session_id: sessionId, chars: 'FULL\n', yield_time_ms: 500 }, {
      agent: { id: 'a4', session: { id: 's4' } },
      callId: 'call-write-4',
      signal: undefined,
    })
    assert.match(wrote, /FULL/)
    assert.equal(approvalCalls.length, 0)
  } finally {
    dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('write_stdin rejects oversized approval reviews before prompting', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-approval-stdin-large-'))
  const approvalCalls = []
  let outcome = 'allowed-once'
  const policy = { mode: 'workspace-write', workspaceRoot: dir, approval: 'ask' }
  const approval = {
    effectivePolicy: () => 'ask',
    async request(request) { approvalCalls.push(request); return outcome },
  }
  const { tools, dispose } = makeToolHarness({ cwd: dir, policy, approval })
  try {
    const started = await tools.get('exec_command').execute({
      cmd: 'cat',
      tty: true,
      yield_time_ms: 250,
      sandbox_permissions: 'require_escalated',
      justification: 'size cap test',
    }, { agent: { id: 'a5', session: { id: 's5' } }, callId: 'call-exec-5', signal: undefined })
    const sessionId = Number(/Process running with session ID (\d+)/.exec(started)?.[1])
    assert.ok(Number.isInteger(sessionId))
    outcome = 'allowed-once'
    const before = approvalCalls.length
    await assert.rejects(
      tools.get('write_stdin').execute({
        session_id: sessionId,
        chars: `${'X'.repeat(9000)}\n`,
        yield_time_ms: 500,
      }, {
        agent: { id: 'a5', session: { id: 's5' } },
        callId: 'call-write-5',
        signal: undefined,
      }),
      /write_stdin rejected: terminal input and permission details are too large to review safely; use a smaller input or start a new terminal with fewer grants/,
    )
    assert.equal(approvalCalls.length, before)
  } finally {
    dispose()
    await rm(dir, { recursive: true, force: true })
  }
})
