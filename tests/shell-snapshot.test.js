import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { ExecSessionManager } from '../src/exec-sessions.js'
import { isSnapshotEnvKeyAllowed, snapshotCaptureEnv } from '../src/env.js'
import {
  SNAPSHOT_ENV_BEGIN,
  captureLoginShellEnv,
  parseSnapshotEnvOutput,
  shellSnapshotKind,
  snapshotCaptureScript,
} from '../src/shell-snapshot.js'
import { isolatedTestEnv } from './helpers/isolated-env.js'

function execOutput(result) {
  const marker = 'Output:\n'
  const index = result.indexOf(marker)
  assert.notEqual(index, -1, result)
  return result.slice(index + marker.length).trim()
}

function parseProbe(line) {
  return Object.fromEntries(line.split('|').map((part) => {
    const equals = part.indexOf('=')
    return [part.slice(0, equals), part.slice(equals + 1)]
  }))
}

function snapshotEnvKeys() {
  return [
    'HOME', 'TERM', 'LANG', 'LC_ALL', 'LC_CTYPE', 'COLORTERM', 'NO_COLOR', 'PAGER',
    'GIT_PAGER', 'GH_PAGER', 'CUSTOM_HOST', 'ENV', 'BASH_ENV', 'MOCK_API_KEY',
    'OPENAI_SPIFFE_ID', 'OPENAI_FEDERATION_RULE_ID', 'DSH_TEST_VAR',
    'CODEX_PERMISSION_PROFILE', 'CODEX_VERSION',
  ]
}

function saveEnv(keys) {
  return Object.fromEntries(keys.map((key) => [key, process.env[key]]))
}

function restoreEnv(previous) {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

function configureSnapshotHostEnv(home, { ENV, BASH_ENV } = {}) {
  process.env.HOME = home
  process.env.TERM = 'xterm-256color'
  process.env.LANG = 'en_US.UTF-8'
  delete process.env.LC_ALL
  delete process.env.LC_CTYPE
  process.env.COLORTERM = 'truecolor'
  process.env.NO_COLOR = '0'
  process.env.PAGER = 'less'
  process.env.GIT_PAGER = 'less'
  process.env.GH_PAGER = 'less'
  process.env.CUSTOM_HOST = 'host value'
  delete process.env.ENV
  delete process.env.BASH_ENV
  if (ENV !== undefined) process.env.ENV = ENV
  if (BASH_ENV !== undefined) process.env.BASH_ENV = BASH_ENV
  process.env.MOCK_API_KEY = 'host-secret'
  process.env.OPENAI_SPIFFE_ID = 'host-spiffe'
  process.env.OPENAI_FEDERATION_RULE_ID = 'host-rule'
  process.env.DSH_TEST_VAR = 'internal'
  process.env.CODEX_PERMISSION_PROFILE = 'stale-profile'
  process.env.CODEX_VERSION = '0.0.0'
}

const posixProbe = "arg1=$(tr '\\0' '\\n' < /proc/$$/cmdline | sed -n '2p'); printf 'ARG1=%s|TERM=%s|LANG=%s|LC_ALL=%s|LC_CTYPE=%s|COLORTERM=%s|NO_COLOR=%s|PAGER=%s|GIT_PAGER=%s|GH_PAGER=%s|FROM_PROFILE=%s|FROM_BASHRC=%s|FROM_ENV=%s|SHARED=%s|CUSTOM_HOST=%s|MOCK_API_KEY=%s|OPENAI_FEDERATION_RULE_ID=%s|OPENAI_SPIFFE_ID=%s|DSH_TEST_VAR=%s|CODEX_VERSION=%s|CODEX_PERMISSION_PROFILE=%s|CODEX_SANDBOX_NETWORK_DISABLED=%s' \"$arg1\" \"$TERM\" \"$LANG\" \"$LC_ALL\" \"$LC_CTYPE\" \"$COLORTERM\" \"$NO_COLOR\" \"$PAGER\" \"$GIT_PAGER\" \"$GH_PAGER\" \"${FROM_PROFILE-unset}\" \"${FROM_BASHRC-unset}\" \"${FROM_ENV-unset}\" \"${SHARED-unset}\" \"$CUSTOM_HOST\" \"${MOCK_API_KEY-unset}\" \"${OPENAI_FEDERATION_RULE_ID-unset}\" \"${OPENAI_SPIFFE_ID-unset}\" \"${DSH_TEST_VAR-unset}\" \"$CODEX_VERSION\" \"${CODEX_PERMISSION_PROFILE-unset}\" \"${CODEX_SANDBOX_NETWORK_DISABLED-unset}\""

test('snapshot capture script sources bashrc only when BASH_ENV is unset', () => {
  const script = snapshotCaptureScript()
  assert.match(script, /\[ -z "\$\{BASH_ENV-\}" \]/)
  assert.match(script, /\. "\$HOME\/\.bashrc"/)
  assert.match(script, /compgen -e/)
})

test('sh snapshot capture script handles ENV, not BASH_ENV, and exposes shell kinds', () => {
  assert.equal(shellSnapshotKind('/bin/bash'), 'bash')
  assert.equal(shellSnapshotKind('/bin/sh'), 'sh')
  assert.equal(shellSnapshotKind('/bin/dash'), 'sh')
  assert.equal(shellSnapshotKind('/bin/zsh'), null)
  const script = snapshotCaptureScript('sh')
  assert.match(script, /__dsh_snapshot_expand_env/)
  assert.match(script, /\$\{ENV-\}/)
  assert.match(script, /env -0/)
  assert.equal(script.includes('.bashrc'), false)
  assert.equal(script.includes('BASH_ENV'), false)
})

test('parseSnapshotEnvOutput ignores startup noise and filters restricted names', () => {
  const output = Buffer.concat([
    Buffer.from('profile said hello\n'),
    Buffer.from(SNAPSHOT_ENV_BEGIN, 'utf8'),
    Buffer.from([
      'A=one',
      'B=two words',
      'C=line1\nline2',
      'EMPTY=',
      'PWD=/stale',
      'MOCK_API_KEY=secret',
      'DSH_SESSION_ID=internal',
      'OPENAI_SPIFFE_ID=spiffe',
      'CODEX_VERSION=0.0.0',
      'CODEX_PERMISSION_PROFILE=stale',
    ].join('\0') + '\0', 'utf8'),
  ])
  assert.deepEqual(parseSnapshotEnvOutput(output, isSnapshotEnvKeyAllowed), {
    A: 'one',
    B: 'two words',
    C: 'line1\nline2',
    EMPTY: '',
  })
  assert.equal(parseSnapshotEnvOutput(Buffer.from('no marker here'), isSnapshotEnvKeyAllowed), undefined)
})

test('login:true restores login-shell snapshot env and selection-cwd fallback matches Codex', async () => {
  const root = await mkdtemp(join(isolatedTestEnv.temp, 'shell-snapshot-'))
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  const sub = join(workspace, 'sub')
  const marker = join(root, 'profile-marker')
  await Promise.all([mkdir(home), mkdir(sub, { recursive: true })])
  await writeFile(join(home, '.profile'), `export FROM_PROFILE=yes\nexport SHARED=profile-value\necho profile >> '${marker}'\n`)
  await writeFile(join(home, '.bashrc'), 'export FROM_BASHRC=yes\nexport SHARED=bashrc-value\n')
  const keys = [
    'HOME', 'TERM', 'LANG', 'LC_ALL', 'LC_CTYPE', 'COLORTERM', 'NO_COLOR', 'PAGER',
    'GIT_PAGER', 'GH_PAGER', 'CUSTOM_HOST', 'BASH_ENV', 'MOCK_API_KEY',
    'OPENAI_SPIFFE_ID', 'DSH_TEST_VAR', 'CODEX_PERMISSION_PROFILE', 'CODEX_VERSION',
  ]
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  process.env.HOME = home
  process.env.TERM = 'xterm-256color'
  process.env.LANG = 'en_US.UTF-8'
  delete process.env.LC_ALL
  delete process.env.LC_CTYPE
  process.env.COLORTERM = 'truecolor'
  process.env.NO_COLOR = '0'
  process.env.PAGER = 'less'
  process.env.GIT_PAGER = 'less'
  process.env.GH_PAGER = 'less'
  process.env.CUSTOM_HOST = 'host value'
  delete process.env.BASH_ENV
  process.env.MOCK_API_KEY = 'secret-key'
  process.env.OPENAI_SPIFFE_ID = 'spiffe-id'
  process.env.DSH_TEST_VAR = 'internal'
  process.env.CODEX_PERMISSION_PROFILE = 'stale-profile'
  process.env.CODEX_VERSION = '0.0.0'
  const manager = new ExecSessionManager()
  const probe = "printf 'login=%s|TERM=%s|LANG=%s|LC_ALL=%s|LC_CTYPE=%s|COLORTERM=%s|NO_COLOR=%s|PAGER=%s|GIT_PAGER=%s|GH_PAGER=%s|FROM_PROFILE=%s|FROM_BASHRC=%s|SHARED=%s|CUSTOM_HOST=%s|MOCK_API_KEY=%s|OPENAI_SPIFFE_ID=%s|DSH_TEST_VAR=%s|CODEX_VERSION=%s|CODEX_PERMISSION_PROFILE=%s' \"$(shopt -q login_shell && echo yes || echo no)\" \"$TERM\" \"$LANG\" \"$LC_ALL\" \"$LC_CTYPE\" \"$COLORTERM\" \"$NO_COLOR\" \"$PAGER\" \"$GIT_PAGER\" \"$GH_PAGER\" \"${FROM_PROFILE-unset}\" \"${FROM_BASHRC-unset}\" \"${SHARED-unset}\" \"$CUSTOM_HOST\" \"${MOCK_API_KEY-unset}\" \"${OPENAI_SPIFFE_ID-unset}\" \"${DSH_TEST_VAR-unset}\" \"$CODEX_VERSION\" \"${CODEX_PERMISSION_PROFILE-unset}\""
  try {
    const first = await manager.execCommand({ cmd: probe, yield_time_ms: 10000 }, workspace, undefined, 'sess-snapshot', {
      policy: { mode: 'danger-full-access' },
    })
    const snapshotEnv = parseProbe(execOutput(first))
    assert.equal(snapshotEnv.login, 'no')
    assert.equal(snapshotEnv.TERM, 'xterm-256color')
    assert.equal(snapshotEnv.LANG, 'en_US.UTF-8')
    assert.equal(snapshotEnv.LC_ALL, 'C.UTF-8')
    assert.equal(snapshotEnv.LC_CTYPE, 'C.UTF-8')
    assert.equal(snapshotEnv.COLORTERM, 'truecolor')
    assert.equal(snapshotEnv.NO_COLOR, '0')
    assert.equal(snapshotEnv.PAGER, 'less')
    assert.equal(snapshotEnv.GIT_PAGER, 'less')
    assert.equal(snapshotEnv.GH_PAGER, 'less')
    assert.equal(snapshotEnv.FROM_PROFILE, 'yes')
    assert.equal(snapshotEnv.FROM_BASHRC, 'yes')
    assert.equal(snapshotEnv.SHARED, 'bashrc-value')
    assert.equal(snapshotEnv.CUSTOM_HOST, 'host value')
    assert.equal(snapshotEnv.MOCK_API_KEY, 'unset')
    assert.equal(snapshotEnv.OPENAI_SPIFFE_ID, 'unset')
    assert.equal(snapshotEnv.DSH_TEST_VAR, 'unset')
    assert.equal(snapshotEnv.CODEX_VERSION, '0.179.0')
    assert.equal(snapshotEnv.CODEX_PERMISSION_PROFILE, 'unset')

    const cached = await manager.execCommand({ cmd: probe, yield_time_ms: 10000 }, workspace, undefined, 'sess-snapshot', {
      policy: { mode: 'danger-full-access' },
    })
    assert.equal(parseProbe(execOutput(cached)).TERM, 'xterm-256color')
    assert.equal((await readFile(marker, 'utf8')).trim().split('\n').length, 1)

    const subdir = await manager.execCommand({ cmd: probe, yield_time_ms: 10000 }, sub, undefined, 'sess-snapshot', {
      policy: { mode: 'danger-full-access' },
      selectionCwd: workspace,
    })
    const subdirEnv = parseProbe(execOutput(subdir))
    assert.equal(subdirEnv.login, 'yes')
    assert.equal(subdirEnv.TERM, 'dumb')
    assert.equal(subdirEnv.LANG, 'C.UTF-8')
    assert.equal(subdirEnv.LC_ALL, 'C.UTF-8')
    assert.equal(subdirEnv.LC_CTYPE, 'C.UTF-8')
    assert.equal(subdirEnv.PAGER, 'cat')
    assert.equal(subdirEnv.FROM_PROFILE, 'yes')
    assert.equal(subdirEnv.FROM_BASHRC, 'unset')
    assert.equal(subdirEnv.SHARED, 'profile-value')
    assert.equal(subdirEnv.CUSTOM_HOST, 'host value')

    const noLogin = await manager.execCommand({ cmd: probe, login: false, yield_time_ms: 10000 }, workspace, undefined, 'sess-nologin', {
      policy: { mode: 'danger-full-access' },
    })
    const noLoginEnv = parseProbe(execOutput(noLogin))
    assert.equal(noLoginEnv.login, 'no')
    assert.equal(noLoginEnv.TERM, 'dumb')
    assert.equal(noLoginEnv.LANG, 'C.UTF-8')
    assert.equal(noLoginEnv.LC_ALL, 'C.UTF-8')
    assert.equal(noLoginEnv.LC_CTYPE, 'C.UTF-8')
    assert.equal(noLoginEnv.COLORTERM, '')
    assert.equal(noLoginEnv.NO_COLOR, '1')
    assert.equal(noLoginEnv.PAGER, 'cat')
    assert.equal(noLoginEnv.FROM_PROFILE, 'unset')
    assert.equal(noLoginEnv.FROM_BASHRC, 'unset')
    assert.equal(noLoginEnv.SHARED, 'unset')
    assert.equal(noLoginEnv.CUSTOM_HOST, 'host value')
  } finally {
    manager.dispose()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(root, { recursive: true, force: true })
  }
})

test('sh/dash login snapshots source profile and ENV, ignore BASH_ENV, and filter secrets', async () => {
  const root = await mkdtemp(join(isolatedTestEnv.temp, 'shell-snapshot-sh-'))
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  const sub = join(workspace, 'sub')
  await Promise.all([mkdir(home), mkdir(sub, { recursive: true })])
  await writeFile(join(home, '.profile'), 'export FROM_PROFILE=yes\nexport SHARED=profile-value\n')
  await writeFile(join(home, '.bashrc'), 'export FROM_BASHRC=yes\nexport SHARED=bashrc-value\n')
  const shrc = join(home, '.shrc')
  await writeFile(shrc, [
    'export FROM_ENV=yes',
    'export SHARED=shrc-value',
    'export MOCK_API_KEY=shrc-secret',
    'export OPENAI_FEDERATION_RULE_ID=shrc-rule',
    'export DSH_SECRET=shrc-dsh',
    'export CODEX_VERSION=0.0.0',
    'export CODEX_PERMISSION_PROFILE=shrc-profile',
    '',
  ].join('\n'))
  const previous = saveEnv(snapshotEnvKeys())
  configureSnapshotHostEnv(home, { ENV: '$HOME/.shrc' })
  const manager = new ExecSessionManager({ defaultShell: '/bin/sh' })
  const dashManager = new ExecSessionManager({ defaultShell: '/bin/dash' })
  const bashEnvManager = new ExecSessionManager({ defaultShell: '/bin/sh' })
  try {
    const login = await manager.execCommand({ cmd: posixProbe, yield_time_ms: 10000 }, workspace, undefined, 'sess-sh', {
      policy: { mode: 'danger-full-access' },
    })
    const loginEnv = parseProbe(execOutput(login))
    assert.equal(loginEnv.ARG1, '-c')
    assert.equal(loginEnv.TERM, 'xterm-256color')
    assert.equal(loginEnv.LANG, 'en_US.UTF-8')
    assert.equal(loginEnv.LC_ALL, 'C.UTF-8')
    assert.equal(loginEnv.LC_CTYPE, 'C.UTF-8')
    assert.equal(loginEnv.COLORTERM, 'truecolor')
    assert.equal(loginEnv.NO_COLOR, '0')
    assert.equal(loginEnv.PAGER, 'less')
    assert.equal(loginEnv.GIT_PAGER, 'less')
    assert.equal(loginEnv.GH_PAGER, 'less')
    assert.equal(loginEnv.FROM_PROFILE, 'yes')
    assert.equal(loginEnv.FROM_BASHRC, 'unset')
    assert.equal(loginEnv.FROM_ENV, 'yes')
    assert.equal(loginEnv.SHARED, 'shrc-value')
    assert.equal(loginEnv.CUSTOM_HOST, 'host value')
    assert.equal(loginEnv.MOCK_API_KEY, 'unset')
    assert.equal(loginEnv.OPENAI_FEDERATION_RULE_ID, 'unset')
    assert.equal(loginEnv.OPENAI_SPIFFE_ID, 'unset')
    assert.equal(loginEnv.DSH_TEST_VAR, 'unset')
    assert.equal(loginEnv.CODEX_VERSION, '0.179.0')
    assert.equal(loginEnv.CODEX_PERMISSION_PROFILE, 'unset')
    assert.equal(loginEnv.CODEX_SANDBOX_NETWORK_DISABLED, 'unset')

    const requestedBash = await manager.execCommand({ cmd: posixProbe, shell: '/bin/bash', yield_time_ms: 10000 }, workspace, undefined, 'sess-sh', {
      policy: { mode: 'danger-full-access' },
    })
    const requestedBashEnv = parseProbe(execOutput(requestedBash))
    assert.equal(requestedBashEnv.ARG1, '-c')
    assert.equal(requestedBashEnv.FROM_PROFILE, 'yes')
    assert.equal(requestedBashEnv.FROM_BASHRC, 'unset')
    assert.equal(requestedBashEnv.FROM_ENV, 'yes')
    assert.equal(requestedBashEnv.SHARED, 'shrc-value')

    const subdir = await manager.execCommand({ cmd: posixProbe, yield_time_ms: 10000 }, sub, undefined, 'sess-sh', {
      policy: { mode: 'danger-full-access' },
      selectionCwd: workspace,
    })
    const subdirEnv = parseProbe(execOutput(subdir))
    assert.equal(subdirEnv.ARG1, '-lc')
    assert.equal(subdirEnv.TERM, 'dumb')
    assert.equal(subdirEnv.LANG, 'C.UTF-8')
    assert.equal(subdirEnv.LC_ALL, 'C.UTF-8')
    assert.equal(subdirEnv.LC_CTYPE, 'C.UTF-8')
    assert.equal(subdirEnv.COLORTERM, '')
    assert.equal(subdirEnv.NO_COLOR, '1')
    assert.equal(subdirEnv.PAGER, 'cat')
    assert.equal(subdirEnv.FROM_PROFILE, 'yes')
    assert.equal(subdirEnv.FROM_BASHRC, 'unset')
    assert.equal(subdirEnv.FROM_ENV, 'unset')
    assert.equal(subdirEnv.SHARED, 'profile-value')
    assert.equal(subdirEnv.CUSTOM_HOST, 'host value')

    const noLogin = await manager.execCommand({ cmd: posixProbe, login: false, yield_time_ms: 10000 }, workspace, undefined, 'sess-sh-nologin', {
      policy: { mode: 'danger-full-access' },
    })
    const noLoginEnv = parseProbe(execOutput(noLogin))
    assert.equal(noLoginEnv.ARG1, '-c')
    assert.equal(noLoginEnv.TERM, 'dumb')
    assert.equal(noLoginEnv.LANG, 'C.UTF-8')
    assert.equal(noLoginEnv.PAGER, 'cat')
    assert.equal(noLoginEnv.FROM_PROFILE, 'unset')
    assert.equal(noLoginEnv.FROM_BASHRC, 'unset')
    assert.equal(noLoginEnv.FROM_ENV, 'unset')
    assert.equal(noLoginEnv.SHARED, 'unset')

    const dash = await dashManager.execCommand({ cmd: posixProbe, yield_time_ms: 10000 }, workspace, undefined, 'sess-dash', {
      policy: { mode: 'danger-full-access' },
    })
    const dashEnv = parseProbe(execOutput(dash))
    assert.equal(dashEnv.ARG1, '-c')
    assert.equal(dashEnv.FROM_PROFILE, 'yes')
    assert.equal(dashEnv.FROM_BASHRC, 'unset')
    assert.equal(dashEnv.FROM_ENV, 'yes')
    assert.equal(dashEnv.SHARED, 'shrc-value')

    delete process.env.ENV
    process.env.BASH_ENV = shrc
    const bashEnvOnly = await bashEnvManager.execCommand({ cmd: posixProbe, yield_time_ms: 10000 }, workspace, undefined, 'sess-sh-bashenv', {
      policy: { mode: 'danger-full-access' },
    })
    const bashEnvOnlyEnv = parseProbe(execOutput(bashEnvOnly))
    assert.equal(bashEnvOnlyEnv.ARG1, '-c')
    assert.equal(bashEnvOnlyEnv.FROM_PROFILE, 'yes')
    assert.equal(bashEnvOnlyEnv.FROM_BASHRC, 'unset')
    assert.equal(bashEnvOnlyEnv.FROM_ENV, 'unset')
    assert.equal(bashEnvOnlyEnv.SHARED, 'profile-value')

    process.env.ENV = '$HOME/.shrc'
    delete process.env.BASH_ENV
    const confinedCalls = []
    const sandbox = {
      async confine(argv) {
        confinedCalls.push(argv)
        return { argv }
      },
    }
    const confined = await manager.execCommand({ cmd: posixProbe, yield_time_ms: 10000 }, workspace, undefined, 'sess-sh-sandbox', {
      policy: { mode: 'workspace-write', workspaceRoot: workspace },
      sandbox,
    })
    const confinedEnv = parseProbe(execOutput(confined))
    assert.equal(confinedEnv.ARG1, '-c')
    assert.equal(confinedEnv.FROM_PROFILE, 'yes')
    assert.equal(confinedEnv.FROM_ENV, 'yes')
    assert.equal(confinedEnv.SHARED, 'shrc-value')
    assert.equal(confinedEnv.CODEX_SANDBOX_NETWORK_DISABLED, '1')
    assert.equal(confinedCalls.length, 2)
  } finally {
    manager.dispose()
    dashManager.dispose()
    bashEnvManager.dispose()
    restoreEnv(previous)
    await rm(root, { recursive: true, force: true })
  }
})

test('requested sh/dash uses the session snapshot and inner sh -c; bash BASH_ENV is captured', async () => {
  const root = await mkdtemp(join(isolatedTestEnv.temp, 'shell-snapshot-requested-'))
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  const sub = join(workspace, 'sub')
  await Promise.all([mkdir(home), mkdir(sub, { recursive: true })])
  await writeFile(join(home, '.profile'), 'export FROM_PROFILE=yes\nexport SHARED=profile-value\n')
  await writeFile(join(home, '.bashrc'), 'export FROM_BASHRC=yes\nexport SHARED=bashrc-value\n')
  const shrc = join(home, '.shrc')
  await writeFile(shrc, 'export FROM_ENV=yes\nexport SHARED=shrc-value\n')
  const previous = saveEnv(snapshotEnvKeys())
  configureSnapshotHostEnv(home, { ENV: '$HOME/.shrc' })
  const manager = new ExecSessionManager({ defaultShell: '/bin/bash' })
  const bashEnvManager = new ExecSessionManager({ defaultShell: '/bin/bash' })
  try {
    for (const shell of ['/bin/sh', '/bin/dash']) {
      const result = await manager.execCommand({ cmd: posixProbe, shell, yield_time_ms: 10000 }, workspace, undefined, 'sess-requested', {
        policy: { mode: 'danger-full-access' },
      })
      const env = parseProbe(execOutput(result))
      assert.equal(env.ARG1, '-c', shell)
      assert.equal(env.TERM, 'xterm-256color', shell)
      assert.equal(env.LANG, 'en_US.UTF-8', shell)
      assert.equal(env.LC_ALL, 'C.UTF-8', shell)
      assert.equal(env.LC_CTYPE, 'C.UTF-8', shell)
      assert.equal(env.COLORTERM, 'truecolor', shell)
      assert.equal(env.NO_COLOR, '0', shell)
      assert.equal(env.PAGER, 'less', shell)
      assert.equal(env.FROM_PROFILE, 'yes', shell)
      assert.equal(env.FROM_BASHRC, 'yes', shell)
      assert.equal(env.FROM_ENV, 'unset', shell)
      assert.equal(env.SHARED, 'bashrc-value', shell)
    }

    const subdir = await manager.execCommand({ cmd: posixProbe, shell: '/bin/sh', yield_time_ms: 10000 }, sub, undefined, 'sess-requested-sub', {
      policy: { mode: 'danger-full-access' },
      selectionCwd: workspace,
    })
    const subdirEnv = parseProbe(execOutput(subdir))
    assert.equal(subdirEnv.ARG1, '-lc')
    assert.equal(subdirEnv.TERM, 'dumb')
    assert.equal(subdirEnv.LANG, 'C.UTF-8')
    assert.equal(subdirEnv.PAGER, 'cat')
    assert.equal(subdirEnv.FROM_PROFILE, 'yes')
    assert.equal(subdirEnv.FROM_BASHRC, 'unset')
    assert.equal(subdirEnv.FROM_ENV, 'unset')
    assert.equal(subdirEnv.SHARED, 'profile-value')

    const noLogin = await manager.execCommand({ cmd: posixProbe, shell: '/bin/sh', login: false, yield_time_ms: 10000 }, workspace, undefined, 'sess-requested-nologin', {
      policy: { mode: 'danger-full-access' },
    })
    const noLoginEnv = parseProbe(execOutput(noLogin))
    assert.equal(noLoginEnv.ARG1, '-c')
    assert.equal(noLoginEnv.TERM, 'dumb')
    assert.equal(noLoginEnv.FROM_PROFILE, 'unset')
    assert.equal(noLoginEnv.FROM_BASHRC, 'unset')
    assert.equal(noLoginEnv.FROM_ENV, 'unset')
    assert.equal(noLoginEnv.SHARED, 'unset')

    delete process.env.ENV
    process.env.BASH_ENV = shrc
    const bashEnvResult = await bashEnvManager.execCommand({ cmd: posixProbe, yield_time_ms: 10000 }, workspace, undefined, 'sess-bashenv', {
      policy: { mode: 'danger-full-access' },
    })
    const bashEnv = parseProbe(execOutput(bashEnvResult))
    assert.equal(bashEnv.ARG1, '-c')
    assert.equal(bashEnv.TERM, 'xterm-256color')
    assert.equal(bashEnv.FROM_PROFILE, 'yes')
    assert.equal(bashEnv.FROM_BASHRC, 'unset')
    assert.equal(bashEnv.FROM_ENV, 'yes')
    assert.equal(bashEnv.SHARED, 'shrc-value')
  } finally {
    manager.dispose()
    bashEnvManager.dispose()
    restoreEnv(previous)
    await rm(root, { recursive: true, force: true })
  }
})

test('sh snapshot expands supported ENV forms and never evaluates shell expressions', async () => {
  const root = await mkdtemp(join(isolatedTestEnv.temp, 'shell-snapshot-env-'))
  const home = join(root, 'home')
  await mkdir(home)
  await writeFile(join(home, '.shrc'), 'export FROM_ENV=yes\nexport SHARED=shrc-value\n')
  const marker = join(root, 'should-not-exist')
  const baseEnv = snapshotCaptureEnv({
    HOME: home,
    PATH: '/usr/local/bin:/usr/bin:/bin',
    TERM: 'xterm-256color',
  })
  try {
    for (const ENV of ['~/.shrc', '$HOME/.shrc', '${HOME}/.shrc', '${DSH_MISSING:-$HOME}/.shrc']) {
      const captured = await captureLoginShellEnv({
        shell: '/bin/sh',
        cwd: root,
        env: { ...baseEnv, ENV },
        isAllowedKey: isSnapshotEnvKeyAllowed,
      })
      assert.equal(captured?.FROM_ENV, 'yes', ENV)
      assert.equal(captured?.SHARED, 'shrc-value', ENV)
    }
    const malicious = await captureLoginShellEnv({
      shell: '/bin/sh',
      cwd: root,
      env: { ...baseEnv, ENV: `$(touch ${marker})` },
      isAllowedKey: isSnapshotEnvKeyAllowed,
    })
    assert.equal(malicious?.FROM_ENV, undefined)
    assert.equal(await readFile(marker, 'utf8').catch(() => undefined), undefined)

    await writeFile(join(home, '.profile'), 'export ENV="$HOME/.shrc"\nexport FROM_PROFILE=yes\n')
    const profileEnv = await captureLoginShellEnv({
      shell: '/bin/sh',
      cwd: root,
      env: baseEnv,
      isAllowedKey: isSnapshotEnvKeyAllowed,
    })
    assert.equal(profileEnv?.FROM_PROFILE, 'yes')
    assert.equal(profileEnv?.FROM_ENV, 'yes')
    assert.equal(profileEnv?.SHARED, 'shrc-value')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('tty sh session login snapshot uses a PTY with inner sh -c', async (t) => {
  const { execFileSync } = await import('node:child_process')
  try { execFileSync('sh', ['-c', 'command -v script'], { stdio: 'ignore' }) } catch { t.skip('script utility unavailable'); return }
  const root = await mkdtemp(join(isolatedTestEnv.temp, 'shell-snapshot-sh-tty-'))
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  await Promise.all([mkdir(home), mkdir(workspace)])
  await writeFile(join(home, '.profile'), 'export FROM_PROFILE=yes\nexport SHARED=profile-value\n')
  await writeFile(join(home, '.bashrc'), 'export FROM_BASHRC=yes\nexport SHARED=bashrc-value\n')
  await writeFile(join(home, '.shrc'), 'export FROM_ENV=yes\nexport SHARED=shrc-value\n')
  const previous = saveEnv(snapshotEnvKeys())
  configureSnapshotHostEnv(home, { ENV: '$HOME/.shrc' })
  const manager = new ExecSessionManager({ defaultShell: '/bin/sh' })
  try {
    const result = await manager.execCommand({ cmd: posixProbe, tty: true, yield_time_ms: 10000 }, workspace, undefined, 'sess-sh-tty', {
      policy: { mode: 'danger-full-access' },
    })
    const env = parseProbe(execOutput(result))
    assert.equal(env.ARG1, '-c')
    assert.equal(env.TERM, 'xterm-256color')
    assert.equal(env.LANG, 'en_US.UTF-8')
    assert.equal(env.FROM_PROFILE, 'yes')
    assert.equal(env.FROM_BASHRC, 'unset')
    assert.equal(env.FROM_ENV, 'yes')
    assert.equal(env.SHARED, 'shrc-value')
    assert.equal(env.CODEX_VERSION, '0.179.0')
  } finally {
    manager.dispose()
    restoreEnv(previous)
    await rm(root, { recursive: true, force: true })
  }
})

test('default session shell follows the passwd shell rather than SHELL env', () => {
  const previousShell = process.env.SHELL
  process.env.SHELL = '/bin/sh'
  const manager = new ExecSessionManager()
  const override = new ExecSessionManager({ defaultShell: '/bin/sh' })
  try {
    const passwdShell = userInfo().shell
    if (
      typeof passwdShell === 'string'
      && passwdShell.length > 0
      && existsSync(passwdShell)
      && shellSnapshotKind(passwdShell) !== null
    ) {
      assert.equal(manager.defaultShell, passwdShell)
    } else {
      assert.ok(['/bin/bash', '/usr/bin/bash', '/bin/sh'].includes(manager.defaultShell))
    }
    assert.equal(override.defaultShell, '/bin/sh')
  } finally {
    manager.dispose()
    override.dispose()
    if (previousShell === undefined) delete process.env.SHELL
    else process.env.SHELL = previousShell
  }
})

test('dispose aborts an in-flight login snapshot capture and prevents command spawn', async () => {
  const root = await mkdtemp(join(isolatedTestEnv.temp, 'shell-snapshot-dispose-'))
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  const marker = join(root, 'marker')
  await Promise.all([mkdir(home), mkdir(workspace)])
  await writeFile(join(home, '.profile'), 'sleep 0.5\nexport SLOW_PROFILE=yes\n')
  const previous = saveEnv(['HOME', 'PATH', 'TERM', 'SHELL'])
  process.env.HOME = home
  process.env.PATH = '/usr/local/bin:/usr/bin:/bin'
  process.env.TERM = 'xterm-256color'
  const manager = new ExecSessionManager({ defaultShell: '/bin/bash' })
  try {
    const running = manager.execCommand(
      { cmd: `printf alive > '${marker}'`, yield_time_ms: 5000 },
      workspace,
      undefined,
      'sess-dispose-snapshot',
      { policy: { mode: 'danger-full-access' } },
    )
    await new Promise((resolve) => setTimeout(resolve, 80))
    manager.dispose()
    const result = await running
    assert.match(result, /^exec_command failed: /)
    await new Promise((resolve) => setTimeout(resolve, 1000))
    assert.equal(await readFile(marker, 'utf8').catch(() => undefined), undefined)
  } finally {
    manager.dispose()
    restoreEnv(previous)
    await rm(root, { recursive: true, force: true })
  }
})
