import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { ExecSessionManager, commandSessionsSnapshot } from '../src/exec-sessions.js'
import { protocolUuid } from '../src/protocol-ids.js'
import { waitForCondition } from './helpers/async.js'

test('exec_command formats a finished command like Codex', async () => {
  const manager = new ExecSessionManager()
  try {
    const result = await manager.execCommand({ cmd: 'printf hi' }, '/tmp')
    assert.match(result, /^Chunk ID: [0-9a-f]+\nWall time: \d+\.\d{4} seconds\nProcess exited with code 0\nOriginal token count: 1\nOutput:\nhi$/)
  } finally {
    manager.dispose()
  }
})

test('exec_command child processes do not inherit credentials or DSH_ variables', async () => {
  const previousKey = process.env.WBCN_API_KEY
  const previousToken = process.env.DSH_WEB_STATIC_TOKEN
  process.env.WBCN_API_KEY = 'secret-key'
  process.env.DSH_WEB_STATIC_TOKEN = 'secret-token'
  const manager = new ExecSessionManager()
  try {
    const script = 'node -e "console.log(JSON.stringify({key:process.env.WBCN_API_KEY??null,token:process.env.DSH_WEB_STATIC_TOKEN??null,path:Boolean(process.env.PATH)}))"'
    const result = await manager.execCommand({ cmd: script, login: false }, '/tmp')
    const output = result.slice(result.indexOf('Output:\n') + 'Output:\n'.length).trim()
    assert.deepEqual(JSON.parse(output), { key: null, token: null, path: true })
  } finally {
    manager.dispose()
    if (previousKey === undefined) delete process.env.WBCN_API_KEY
    else process.env.WBCN_API_KEY = previousKey
    if (previousToken === undefined) delete process.env.DSH_WEB_STATIC_TOKEN
    else process.env.DSH_WEB_STATIC_TOKEN = previousToken
  }
})

test('exec_command injects Codex unified exec env and per-call metadata', async () => {
  const previous = {
    TERM: process.env.TERM,
    LANG: process.env.LANG,
    NO_COLOR: process.env.NO_COLOR,
    CODEX_THREAD_ID: process.env.CODEX_THREAD_ID,
    CODEX_SESSION_ID: process.env.CODEX_SESSION_ID,
    CODEX_TOOL_CALL_ID: process.env.CODEX_TOOL_CALL_ID,
    CODEX_PERMISSION_PROFILE: process.env.CODEX_PERMISSION_PROFILE,
    CODEX_SANDBOX_NETWORK_DISABLED: process.env.CODEX_SANDBOX_NETWORK_DISABLED,
  }
  Object.assign(process.env, {
    TERM: 'xterm-256color',
    LANG: 'en_US.UTF-8',
    NO_COLOR: '0',
    CODEX_THREAD_ID: 'stale-thread',
    CODEX_SESSION_ID: 'stale-session',
    CODEX_TOOL_CALL_ID: 'stale-call',
    CODEX_PERMISSION_PROFILE: 'stale-profile',
    CODEX_SANDBOX_NETWORK_DISABLED: '1',
  })
  const manager = new ExecSessionManager()
  try {
    const script = 'node -e "console.log(JSON.stringify({term:process.env.TERM,lang:process.env.LANG,lcAll:process.env.LC_ALL,lcCtype:process.env.LC_CTYPE,colorterm:process.env.COLORTERM,noColor:process.env.NO_COLOR,pager:process.env.PAGER,gitPager:process.env.GIT_PAGER,ghPager:process.env.GH_PAGER,ci:process.env.CODEX_CI,thread:process.env.CODEX_THREAD_ID,session:process.env.CODEX_SESSION_ID,call:process.env.CODEX_TOOL_CALL_ID,version:process.env.CODEX_VERSION,profile:process.env.CODEX_PERMISSION_PROFILE??null,applyPatch:process.env.CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS,network:process.env.CODEX_SANDBOX_NETWORK_DISABLED??null}))"'
    const result = await manager.execCommand({ cmd: script, login: false }, '/tmp', undefined, 'sess-env', {
      policy: { mode: 'danger-full-access' },
      origin: { callId: 'call-env-1', toolName: 'exec_command' },
    })
    const output = result.slice(result.indexOf('Output:\n') + 'Output:\n'.length).trim()
    assert.deepEqual(JSON.parse(output), {
      term: 'dumb',
      lang: 'C.UTF-8',
      lcAll: 'C.UTF-8',
      lcCtype: 'C.UTF-8',
      colorterm: '',
      noColor: '1',
      pager: 'cat',
      gitPager: 'cat',
      ghPager: 'cat',
      ci: '1',
      thread: 'sess-env',
      session: 'sess-env',
      call: 'call-env-1',
      version: '0.179.0',
      profile: null,
      applyPatch: '1',
      network: null,
    })
  } finally {
    manager.dispose()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('exec_command maps legacy codex-<uuidv4> session ids to protocol UUIDv7 in child env', async () => {
  const raw = 'codex-c83bcae1-419d-4e99-a477-eb4aa7a1823d'
  const expected = protocolUuid(raw)
  const manager = new ExecSessionManager()
  try {
    const script = 'node -e "console.log(JSON.stringify({thread:process.env.CODEX_THREAD_ID,session:process.env.CODEX_SESSION_ID}))"'
    const result = await manager.execCommand({ cmd: script, login: false }, '/tmp', undefined, raw, {
      policy: { mode: 'danger-full-access' },
      origin: { callId: 'call-env-id', toolName: 'exec_command' },
    })
    const output = result.slice(result.indexOf('Output:\n') + 'Output:\n'.length).trim()
    assert.deepEqual(JSON.parse(output), { thread: expected, session: expected })
  } finally {
    manager.dispose()
  }
})

test('confined workspace-write exec_command sets CODEX_SANDBOX_NETWORK_DISABLED', async () => {
  const manager = new ExecSessionManager()
  const sandbox = {
    async confine(argv) {
      return { argv }
    },
  }
  try {
    const result = await manager.execCommand(
      { cmd: 'node -e "console.log(process.env.CODEX_SANDBOX_NETWORK_DISABLED??null)"', login: false },
      '/tmp',
      undefined,
      'sess-net',
      { policy: { mode: 'workspace-write', workspaceRoot: '/tmp' }, sandbox },
    )
    assert.match(result, /Output:\n1/)
  } finally {
    manager.dispose()
  }
})

test('tty exec_command uses TERM=dumb instead of overriding it with xterm', async (t) => {
  const { execFileSync } = await import('node:child_process')
  try { execFileSync('sh', ['-c', 'command -v script'], { stdio: 'ignore' }) } catch { t.skip('script utility unavailable'); return }
  const manager = new ExecSessionManager()
  try {
    const result = await manager.execCommand(
      { cmd: 'printf "%s|%s|%s" "$TERM" "$CODEX_CI" "$CODEX_THREAD_ID"', tty: true, login: false, yield_time_ms: 10_000 },
      '/tmp',
      undefined,
      'sess-tty-env',
      { policy: { mode: 'danger-full-access' }, origin: { callId: 'call-tty-env' } },
    )
    assert.match(result, /Process exited with code 0/)
    assert.match(result, /dumb\|1\|sess-tty-env/)
  } finally {
    manager.dispose()
  }
})

test('exec session ids are random in the Codex range and avoid retained sessions', async () => {
  const calls = []
  const values = [4242, 5000, 1000]
  const manager = new ExecSessionManager({
    randomInt(min, max) {
      calls.push([min, max])
      return values.shift()
    },
  })
  try {
    manager.sessions.set(4242, { id: 4242, sessionId: 'existing', exited: false, inUse: false })
    const first = await manager.execCommand(
      { cmd: 'sleep 5', tty: false, yield_time_ms: 100 },
      '/tmp',
      undefined,
      'sess-random',
    )
    assert.match(first, /Process running with session ID 5000/)
    assert.equal(manager.sessions.get(4242).sessionId, 'existing')
    const second = await manager.execCommand(
      { cmd: 'sleep 5', tty: false, yield_time_ms: 100 },
      '/tmp',
      undefined,
      'sess-random',
    )
    assert.match(second, /Process running with session ID 1000/)
    assert.deepEqual(calls, [[1000, 100000], [1000, 100000], [1000, 100000]])
    assert.deepEqual(
      commandSessionsSnapshot('sess-random').map((entry) => entry.sessionId),
      [1000, 5000],
    )
  } finally {
    manager.dispose()
  }
})

test('production exec session ids are unique integers in 1000..99999', async () => {
  const manager = new ExecSessionManager()
  try {
    const first = await manager.execCommand({ cmd: 'sleep 5', tty: false, yield_time_ms: 100 }, '/tmp')
    const second = await manager.execCommand({ cmd: 'sleep 5', tty: false, yield_time_ms: 100 }, '/tmp')
    const ids = [first, second].map((text) => Number(/Process running with session ID (\d+)/.exec(text)[1]))
    for (const id of ids) {
      assert.ok(Number.isInteger(id))
      assert.ok(id >= 1000 && id <= 99999, `session id ${id} out of range`)
    }
    assert.notEqual(ids[0], ids[1])
  } finally {
    manager.dispose()
  }
})

test('confined exec_command fails closed without a sandbox and uses confined argv when present', async () => {
  const manager = new ExecSessionManager()
  try {
    await assert.rejects(
      () => manager.execCommand({ cmd: 'printf hi' }, '/tmp', undefined, undefined, {
        policy: { mode: 'workspace-write', workspaceRoot: '/tmp' },
      }),
      /SANDBOX_UNAVAILABLE/,
    )
    const seen = []
    const sandbox = {
      async confine(argv, policy) {
        seen.push({ argv, policy })
        return { argv: ['/bin/bash', '-c', `printf 'confined:'; ${argv[2]}`], enforcement: 'full', denialSignatures: [], runnerFailureRules: [] }
      },
    }
    const result = await manager.execCommand({ cmd: 'printf hi', login: false }, '/tmp', undefined, undefined, {
      policy: { mode: 'workspace-write', workspaceRoot: '/tmp' },
      sandbox,
    })
    assert.equal(seen.length, 1)
    assert.deepEqual(seen[0].argv, ['/bin/bash', '-c', 'printf hi'])
    assert.match(result, /Output:\nconfined:hi/)
  } finally {
    manager.dispose()
  }
})

test('exec_command uses six-hex chunk ids and decodes UTF-8 across chunk boundaries', async () => {
  const manager = new ExecSessionManager()
  try {
    const plain = await manager.execCommand({ cmd: 'printf hi' }, '/tmp')
    assert.match(plain, /^Chunk ID: [0-9a-f]{6}\n/)
    const script = 'node -e "process.stdout.write(Buffer.from([0xe4,0xbd])); setTimeout(() => process.stdout.write(Buffer.from([0xa0])), 20)"'
    const result = await manager.execCommand({ cmd: script, login: false, yield_time_ms: 10_000 }, '/tmp')
    assert.match(result, /Output:\n你\n?$/)
    assert.equal(result.includes('\uFFFD'), false)
  } finally {
    manager.dispose()
  }
})

test('exec_command reports spawn failures as failure text and abort text like Codex', async () => {
  const manager = new ExecSessionManager()
  try {
    const failed = await manager.execCommand({ cmd: 'printf hi', shell: '/nonexistent-shell-xyz', login: false }, '/tmp')
    assert.match(failed, /^exec_command failed: /)
    assert.equal(/Chunk ID:/.test(failed), false)
    assert.ok(Buffer.byteLength(failed, 'utf8') <= 900)
    const controller = new AbortController()
    const promise = manager.execCommand({ cmd: 'sleep 5', yield_time_ms: 1000 }, '/tmp', controller.signal)
    setTimeout(() => controller.abort(), 50)
    const aborted = await promise
    assert.match(aborted, /^Wall time: \d+\.\d seconds\naborted by user$/)
  } finally {
    manager.dispose()
  }
})

test('exec sessions are bounded to 64 active sessions and snapshots to 16 with omitted count', async () => {
  const manager = new ExecSessionManager()
  try {
    for (let index = 0; index < 64; index++) {
      manager.sessions.set(1000 + index, { id: 1000 + index, sessionId: 'sess-cap', exited: false, inUse: false })
    }
    const refused = await manager.execCommand({ cmd: 'printf hi' }, '/tmp')
    assert.match(refused, /^exec_command failed: too many active sessions/)
    manager.sessions.clear()
    for (let index = 0; index < 20; index++) {
      manager.sessions.set(2000 + index, { id: 2000 + index, sessionId: 'sess-snap', exited: index % 2 === 1, inUse: index === 0 })
    }
    const snapshot = commandSessionsSnapshot('sess-snap')
    assert.equal(snapshot.length, 16)
    assert.equal(snapshot.omitted, 4)
    assert.equal(snapshot[0].sessionId, 2000)
    assert.equal(snapshot[0].inUse, true)
  } finally {
    manager.dispose()
  }
})

test('write_stdin rejects another session and marks the session in use while waiting', async () => {
  const manager = new ExecSessionManager()
  try {
    const started = await manager.execCommand(
      { cmd: 'cat', tty: true, yield_time_ms: 100 },
      '/tmp',
      undefined,
      'sess-owner',
    )
    const id = Number(/session ID (\d+)/.exec(started)[1])
    const wrong = await manager.writeStdin({ session_id: id, chars: 'x\n', yield_time_ms: 100 }, undefined, 'sess-other')
    assert.equal(wrong, `write_stdin failed: Unknown process id ${id}`)
    const pending = manager.writeStdin({ session_id: id, chars: 'hello\n', yield_time_ms: 250 }, undefined, 'sess-owner')
    const inUse = await waitForCondition(
      () => commandSessionsSnapshot('sess-owner').find((entry) => entry.sessionId === id && entry.inUse === true),
      { timeoutMs: 5000, message: 'write_stdin did not mark its session in use' },
    )
    assert.equal(inUse.inUse, true)
    const finished = await pending
    assert.match(finished, /Process running with session ID|Process exited/)
    const snapshot = commandSessionsSnapshot('sess-owner')
    assert.equal(snapshot.find((entry) => entry.sessionId === id)?.inUse ?? false, false)
    const controller = new AbortController()
    const abortPending = manager.writeStdin({ session_id: id, chars: 'x\n', yield_time_ms: 1000 }, controller.signal, 'sess-owner')
    setTimeout(() => controller.abort(), 30)
    const aborted = await abortPending
    assert.match(aborted, /^aborted by user after \d+\.\d+s$/)
  } finally {
    manager.dispose()
  }
})

test('exec_command collects delayed close output before reporting the exit', async () => {
  const manager = new ExecSessionManager()
  try {
    const result = await manager.execCommand(
      { cmd: 'node -e "setTimeout(() => console.log(\'late\'), 40)"', login: false, yield_time_ms: 10_000 },
      '/tmp',
    )
    assert.match(result, /Process exited with code 0/)
    assert.match(result, /late/)
  } finally {
    manager.dispose()
  }
})

test('exec_command and write_stdin share a running session', async () => {
  const manager = new ExecSessionManager()
  const started = await manager.execCommand(
    { cmd: 'read x; printf "got:%s" "$x"', yield_time_ms: 300, login: false, tty: true },
    '/tmp',
  )
  assert.match(started, /Process running with session ID (\d+)/)
  const id = Number(/session ID (\d+)/.exec(started)[1])
  const finished = await manager.writeStdin({ session_id: id, chars: 'hello\n', yield_time_ms: 10_000 })
  assert.match(finished, /Process exited with code 0/)
  assert.match(finished, /got:hello/)
  manager.dispose()
})


test('exec_command truncates large output with Codex warning and token marker', async () => {
  const manager = new ExecSessionManager()
  const result = await manager.execCommand({ cmd: 'seq 1 100000' }, '/tmp', undefined)
  manager.dispose()
  assert.match(result, /^Chunk ID: [0-9a-f]+\nWall time: [0-9.]+ seconds\nProcess exited with code 0\nOriginal token count: \d+\nOutput:\nWarning: truncated output \(original token count: \d+\)\nTotal output lines: 100000\n\n1\n2\n3\n/)
  assert.match(result, /…\d+ tokens truncated…/)
  assert.match(result, /99999\n100000\n$/)
})


test('non-tty exec_command closes stdin and reports Codex StdinClosed', async () => {
  const manager = new ExecSessionManager()
  const started = await manager.execCommand(
    { cmd: 'sleep 5', yield_time_ms: 300 },
    '/tmp',
  )
  assert.match(started, /Process running with session ID (\d+)/)
  const id = Number(/session ID (\d+)/.exec(started)[1])
  const closed = await manager.writeStdin({ session_id: id, chars: 'x\n', yield_time_ms: 300 })
  assert.equal(closed, 'write_stdin failed: stdin is closed for this session; rerun exec_command with tty=true to keep stdin open')
  const missing = await manager.writeStdin({ session_id: 0, chars: 'x\n', yield_time_ms: 300 })
  assert.equal(missing, 'write_stdin failed: Unknown process id 0')
  manager.dispose()
})

test('tty exec_command accepts input and Ctrl+C exits with code 1', async (t) => {
  const { execFileSync } = await import('node:child_process')
  try { execFileSync('sh', ['-c', 'command -v script'], { stdio: 'ignore' }) } catch { t.skip('script utility unavailable'); return }
  const manager = new ExecSessionManager()
  const started = await manager.execCommand(
    { cmd: 'read x; echo GOT:$x', tty: true, yield_time_ms: 300 },
    '/tmp',
  )
  assert.match(started, /Process running with session ID (\d+)/)
  const id = Number(/session ID (\d+)/.exec(started)[1])
  const finished = await manager.writeStdin({ session_id: id, chars: 'hello\n', yield_time_ms: 10_000 })
  assert.match(finished, /Process exited with code 0/)
  assert.match(finished, /hello\r\nGOT:hello\r\n/)
  const sleeper = await manager.execCommand({ cmd: 'sleep 30', tty: true, yield_time_ms: 300 }, '/tmp')
  const sleeperId = Number(/session ID (\d+)/.exec(sleeper)[1])
  const interrupted = await manager.writeStdin({ session_id: sleeperId, chars: '\u0003', yield_time_ms: 10_000 })
  assert.match(interrupted, /Process exited with code 1/)
  assert.match(interrupted, /\^C/)
  manager.dispose()
})

test('dispose kills a child spawned during the initial exec yield window', async () => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'codex-exec-dispose-'))
  const manager = new ExecSessionManager()
  try {
    const running = manager.execCommand({ cmd: 'sleep 0.8; echo alive > marker', tty: false, yield_time_ms: 5000 }, dir)
    await new Promise((resolve) => setTimeout(resolve, 120))
    manager.dispose()
    await running
    await new Promise((resolve) => setTimeout(resolve, 1000))
    let text = ''
    try { text = await readFile(join(dir, 'marker'), 'utf8') } catch { /* never created */ }
    assert.equal(text, '')
  } finally {
    manager.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('concurrent write_stdin calls are serialized and inUse stays true while one waits', async (t) => {
  const { execFileSync } = await import('node:child_process')
  try { execFileSync('sh', ['-c', 'command -v script'], { stdio: 'ignore' }) } catch { t.skip('script utility unavailable'); return }
  const manager = new ExecSessionManager()
  try {
    const started = await manager.execCommand({ cmd: 'cat', tty: true, yield_time_ms: 150 }, '/tmp')
    const id = Number(/session ID (\d+)/.exec(started)[1])
    let firstResolved = false
    const first = manager.writeStdin({ session_id: id, chars: 'a\n', yield_time_ms: 250 })
      .then((value) => {
        firstResolved = true
        return value
      })
    const second = manager.writeStdin({ session_id: id, chars: 'b\n', yield_time_ms: 2000 })
    const current = await waitForCondition(
      () => {
        if (!firstResolved) return false
        return commandSessionsSnapshot().find((entry) => entry.sessionId === id && entry.inUse === true)
      },
      { timeoutMs: 10_000, message: 'second write_stdin did not acquire the session while waiting' },
    )
    assert.equal(current?.inUse, true)
    const firstText = await first
    const secondText = await second
    assert.match(firstText, /a/)
    assert.match(secondText, /b/)
    assert.doesNotMatch(firstText, /b\r\n/)
  } finally {
    manager.dispose()
  }
})

test('exec output retention trims on UTF-8 boundaries for multibyte output', async () => {
  const manager = new ExecSessionManager()
  try {
    const result = await manager.execCommand({
      cmd: `node -e "process.stdout.write('😀'.repeat(300000))"`,
      login: false,
      max_output_tokens: 10000,
    }, '/tmp')
    assert.equal(result.includes('\uFFFD'), false)
    assert.match(result, /Process exited with code 0/)
  } finally {
    manager.dispose()
  }
})

function makeFakeSignal() {
  return {
    aborted: false,
    listeners: new Set(),
    added: 0,
    removed: 0,
    addEventListener(type, listener) {
      if (type !== 'abort') return
      this.added += 1
      this.listeners.add(listener)
    },
    removeEventListener(type, listener) {
      if (type !== 'abort') return
      if (this.listeners.delete(listener)) this.removed += 1
    },
    abort() {
      if (this.aborted) return
      this.aborted = true
      for (const listener of [...this.listeners]) listener({ type: 'abort' })
    },
  }
}

test('exec_command removes abort listeners after close, error and abort', async () => {
  const manager = new ExecSessionManager()
  try {
    const completedSignal = makeFakeSignal()
    const completed = await manager.execCommand({ cmd: 'printf hi' }, '/tmp', completedSignal)
    assert.match(completed, /Process exited with code 0/)
    assert.equal(completedSignal.listeners.size, 0)
    assert.ok(completedSignal.added > 0)
    assert.equal(completedSignal.added, completedSignal.removed)

    const erroredSignal = makeFakeSignal()
    const failed = await manager.execCommand(
      { cmd: 'printf hi', shell: '/nonexistent-shell-xyz', login: false },
      '/tmp',
      erroredSignal,
    )
    assert.match(failed, /^exec_command failed: /)
    assert.equal(erroredSignal.listeners.size, 0)
    assert.equal(erroredSignal.added, erroredSignal.removed)

    const yieldedSignal = makeFakeSignal()
    const started = await manager.execCommand(
      { cmd: 'sleep 0.35', login: false, yield_time_ms: 250 },
      '/tmp',
      yieldedSignal,
    )
    assert.match(started, /Process running with session ID/)
    assert.equal(yieldedSignal.listeners.size, 1)
    await waitForCondition(
      () => yieldedSignal.listeners.size === 0,
      { timeoutMs: 5000, message: 'exec_command did not remove its abort listener after exit' },
    )
    assert.equal(yieldedSignal.added, yieldedSignal.removed)

    const abortedSignal = makeFakeSignal()
    const pending = manager.execCommand({ cmd: 'sleep 5', yield_time_ms: 1000 }, '/tmp', abortedSignal)
    setTimeout(() => abortedSignal.abort(), 50)
    const aborted = await pending
    assert.match(aborted, /^Wall time: \d+\.\d seconds\naborted by user$/)
    await waitForCondition(
      () => abortedSignal.listeners.size === 0,
      { timeoutMs: 5000, message: 'exec_command did not remove its abort listener after abort' },
    )
    assert.equal(abortedSignal.added, abortedSignal.removed)
  } finally {
    manager.dispose()
  }
})

test('exec sessions enforce per-session quotas without evicting another session', async () => {
  const manager = new ExecSessionManager()
  try {
    for (let index = 0; index < 16; index++) {
      manager.sessions.set(3000 + index, {
        id: 3000 + index,
        sessionId: 'sess-a',
        exited: false,
        inUse: false,
      })
    }
    const refused = await manager.execCommand({ cmd: 'printf hi' }, '/tmp', undefined, 'sess-a')
    assert.match(refused, /^exec_command failed: too many active sessions for this session \(16\)/)
    const other = await manager.execCommand({ cmd: 'printf ok' }, '/tmp', undefined, 'sess-b')
    assert.match(other, /Output:\nok/)
    assert.equal(manager.sessions.size, 16)

    // A full quota can reclaim the owner's own exited session, but never
    // another session's uncollected output.
    manager.sessions.clear()
    for (let index = 0; index < 15; index++) {
      manager.sessions.set(4000 + index, {
        id: 4000 + index,
        sessionId: 'sess-a',
        exited: false,
        inUse: false,
      })
    }
    manager.sessions.set(4100, { id: 4100, sessionId: 'sess-a', exited: true, inUse: false })
    const reclaimed = await manager.execCommand({ cmd: 'printf reclaimed' }, '/tmp', undefined, 'sess-a')
    assert.match(reclaimed, /Output:\nreclaimed/)
    assert.equal(manager.sessions.has(4100), false)

    manager.sessions.clear()
    for (let index = 0; index < 63; index++) {
      manager.sessions.set(5000 + index, {
        id: 5000 + index,
        sessionId: 'sess-a',
        exited: false,
        inUse: false,
      })
    }
    manager.sessions.set(6000, { id: 6000, sessionId: 'sess-victim', exited: true, inUse: false })
    const blocked = await manager.execCommand({ cmd: 'printf hi' }, '/tmp', undefined, 'sess-b')
    assert.match(blocked, /^exec_command failed: too many active sessions \(64\)/)
    assert.equal(manager.sessions.has(6000), true)
  } finally {
    manager.dispose()
  }
})
