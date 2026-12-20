import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ExecSessionManager } from '../src/exec-sessions.js'
import { isSnapshotEnvKeyAllowed } from '../src/env.js'
import {
  SNAPSHOT_ENV_BEGIN,
  parseSnapshotEnvOutput,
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

test('snapshot capture script sources bashrc only when BASH_ENV is unset', () => {
  const script = snapshotCaptureScript()
  assert.match(script, /\[ -z "\$\{BASH_ENV-\}" \]/)
  assert.match(script, /\. "\$HOME\/\.bashrc"/)
  assert.match(script, /compgen -e/)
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
