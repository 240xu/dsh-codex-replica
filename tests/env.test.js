import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applySnapshotEnv,
  isSnapshotEnvKeyAllowed,
  scrubbedChildEnv,
  snapshotCaptureEnv,
  unifiedExecChildEnv,
} from '../src/env.js'

test('scrubbedChildEnv removes credentials and DSH_ variables but keeps PATH/HOME', () => {
  const previous = {
    WBCN_API_KEY: process.env.WBCN_API_KEY,
    DSH_WEB_STATIC_TOKEN: process.env.DSH_WEB_STATIC_TOKEN,
    SOME_PASSWORD: process.env.SOME_PASSWORD,
    MY_TOKEN_VALUE: process.env.MY_TOKEN_VALUE,
    CODEX_SCRUB_EXTRA: process.env.CODEX_SCRUB_EXTRA,
  }
  process.env.WBCN_API_KEY = 'secret-key'
  process.env.DSH_WEB_STATIC_TOKEN = 'secret-token'
  process.env.SOME_PASSWORD = 'secret-password'
  process.env.MY_TOKEN_VALUE = 'secret-value'
  process.env.CODEX_SCRUB_EXTRA = 'keep-me'
  try {
    const env = scrubbedChildEnv({ EXTRA_FLAG: '1' })
    assert.equal(env.WBCN_API_KEY, undefined)
    assert.equal(env.DSH_WEB_STATIC_TOKEN, undefined)
    assert.equal(env.SOME_PASSWORD, undefined)
    assert.equal(env.MY_TOKEN_VALUE, undefined)
    assert.equal(env.CODEX_SCRUB_EXTRA, 'keep-me')
    assert.equal(env.EXTRA_FLAG, '1')
    assert.equal(env.PATH, process.env.PATH)
    assert.equal(env.HOME, process.env.HOME)
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('scrubbedChildEnv removes case-insensitive DSH_ variables', async () => {
  const { scrubbedChildEnv } = await import('../src/env.js')
  const env = scrubbedChildEnv({ dsh_lower: '1', Dsh_Mixed: '2', DSH_UPPER: '3', KEEP: 'ok' })
  assert.equal(env.dsh_lower, undefined)
  assert.equal(env.Dsh_Mixed, undefined)
  assert.equal(env.DSH_UPPER, undefined)
  assert.equal(env.KEEP, 'ok')
})

test('unifiedExecChildEnv applies Codex unified exec defaults and runtime metadata', () => {
  const keys = [
    'NO_COLOR', 'TERM', 'LANG', 'LC_ALL', 'LC_CTYPE', 'COLORTERM', 'PAGER',
    'GIT_PAGER', 'GH_PAGER', 'CODEX_CI', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID',
    'CODEX_TOOL_CALL_ID', 'CODEX_VERSION', 'CODEX_PERMISSION_PROFILE',
    'CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS', 'CODEX_SANDBOX_NETWORK_DISABLED',
    'WBCN_API_KEY',
  ]
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  Object.assign(process.env, {
    NO_COLOR: '0',
    TERM: 'xterm-256color',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    LC_CTYPE: 'en_US.UTF-8',
    COLORTERM: 'truecolor',
    PAGER: 'less',
    GIT_PAGER: 'less',
    GH_PAGER: 'less',
    CODEX_CI: '0',
    CODEX_THREAD_ID: 'stale-thread',
    CODEX_SESSION_ID: 'stale-session',
    CODEX_TOOL_CALL_ID: 'stale-call',
    CODEX_VERSION: '0.0.0',
    CODEX_PERMISSION_PROFILE: 'stale-profile',
    CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS: '0',
    CODEX_SANDBOX_NETWORK_DISABLED: '0',
    WBCN_API_KEY: 'secret-key',
  })
  try {
    const env = unifiedExecChildEnv({
      sessionId: 'codex-session-1',
      toolCallId: 'call_env_1',
      networkDisabled: true,
    })
    assert.equal(env.NO_COLOR, '1')
    assert.equal(env.TERM, 'dumb')
    assert.equal(env.LANG, 'C.UTF-8')
    assert.equal(env.LC_ALL, 'C.UTF-8')
    assert.equal(env.LC_CTYPE, 'C.UTF-8')
    assert.equal(env.COLORTERM, '')
    assert.equal(env.PAGER, 'cat')
    assert.equal(env.GIT_PAGER, 'cat')
    assert.equal(env.GH_PAGER, 'cat')
    assert.equal(env.CODEX_CI, '1')
    assert.equal(env.CODEX_THREAD_ID, 'codex-session-1')
    assert.equal(env.CODEX_SESSION_ID, 'codex-session-1')
    assert.equal(env.CODEX_TOOL_CALL_ID, 'call_env_1')
    assert.equal(env.CODEX_VERSION, '0.179.0')
    assert.equal(env.CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS, '1')
    assert.equal(env.CODEX_PERMISSION_PROFILE, undefined)
    assert.equal(env.CODEX_SANDBOX_NETWORK_DISABLED, '1')
    assert.equal(env.WBCN_API_KEY, undefined)
    assert.equal(env.PATH, process.env.PATH)
    assert.equal(env.HOME, process.env.HOME)
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('unifiedExecChildEnv removes absent runtime metadata and maps an explicit permission profile', () => {
  const previous = {
    CODEX_THREAD_ID: process.env.CODEX_THREAD_ID,
    CODEX_SESSION_ID: process.env.CODEX_SESSION_ID,
    CODEX_TOOL_CALL_ID: process.env.CODEX_TOOL_CALL_ID,
    CODEX_PERMISSION_PROFILE: process.env.CODEX_PERMISSION_PROFILE,
    CODEX_SANDBOX_NETWORK_DISABLED: process.env.CODEX_SANDBOX_NETWORK_DISABLED,
  }
  process.env.CODEX_THREAD_ID = 'stale-thread'
  process.env.CODEX_SESSION_ID = 'stale-session'
  process.env.CODEX_TOOL_CALL_ID = 'stale-call'
  process.env.CODEX_PERMISSION_PROFILE = 'stale-profile'
  process.env.CODEX_SANDBOX_NETWORK_DISABLED = '1'
  try {
    const env = unifiedExecChildEnv()
    assert.equal(env.CODEX_THREAD_ID, undefined)
    assert.equal(env.CODEX_SESSION_ID, undefined)
    assert.equal(env.CODEX_TOOL_CALL_ID, undefined)
    assert.equal(env.CODEX_PERMISSION_PROFILE, undefined)
    assert.equal(env.CODEX_SANDBOX_NETWORK_DISABLED, undefined)
    assert.equal(env.CODEX_VERSION, '0.179.0')

    const mapped = unifiedExecChildEnv({
      sessionId: 'session-2',
      threadId: 'thread-2',
      toolCallId: 'bad\0call',
      permissionProfile: { id: 'current-profile' },
    })
    assert.equal(mapped.CODEX_SESSION_ID, 'session-2')
    assert.equal(mapped.CODEX_THREAD_ID, 'thread-2')
    assert.equal(mapped.CODEX_TOOL_CALL_ID, undefined)
    assert.equal(mapped.CODEX_PERMISSION_PROFILE, 'current-profile')
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('scrubbedChildEnv removes official non-inheritable launch variables', () => {
  const env = scrubbedChildEnv({
    CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN: 'noise',
    NODE_REPL_AUTH_TOKEN: 'repl',
    CODEX_GUARDIAN_DECISIONS_API_KEY: 'guardian',
    OPENAI_FEDERATION_RULE_ID: 'rule',
    OPENAI_IDENTITY_TOKEN_FILE: '/tmp/token-file',
    OPENAI_IDENTITY_TOKEN_SOURCE: 'source',
    OPENAI_SPIFFE_AUDIENCE: 'audience',
    OPENAI_SPIFFE_ID: 'spiffe-id',
    OPENAI_WORKLOAD_IDENTITY_CONTEXT: 'identity-context',
    SPIFFE_ENDPOINT_SOCKET: 'unix:///run/spire.sock',
    KEEP_ME: 'ok',
  })
  for (const key of [
    'CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN',
    'NODE_REPL_AUTH_TOKEN',
    'CODEX_GUARDIAN_DECISIONS_API_KEY',
    'OPENAI_FEDERATION_RULE_ID',
    'OPENAI_IDENTITY_TOKEN_FILE',
    'OPENAI_IDENTITY_TOKEN_SOURCE',
    'OPENAI_SPIFFE_AUDIENCE',
    'OPENAI_SPIFFE_ID',
    'OPENAI_WORKLOAD_IDENTITY_CONTEXT',
  ]) {
    assert.equal(env[key], undefined, key)
  }
  // SPIFFE_ENDPOINT_SOCKET is not in Codex's non-inheritable list.
  assert.equal(env.SPIFFE_ENDPOINT_SOCKET, 'unix:///run/spire.sock')
  assert.equal(env.KEEP_ME, 'ok')
})

test('snapshot env helpers filter credentials, runtime state, and restore precedence', () => {
  const previous = { TERM: process.env.TERM, OPENAI_SPIFFE_ID: process.env.OPENAI_SPIFFE_ID }
  process.env.TERM = 'xterm-256color'
  process.env.OPENAI_SPIFFE_ID = 'launch-context'
  try {
    const captureEnv = snapshotCaptureEnv({ DSH_INTERNAL: '1', CUSTOM: 'ok', PWD: '/stale' })
    assert.equal(captureEnv.TERM, 'xterm-256color')
    assert.equal(captureEnv.CUSTOM, 'ok')
    assert.equal(captureEnv.DSH_INTERNAL, undefined)
    assert.equal(captureEnv.OPENAI_SPIFFE_ID, undefined)
    assert.equal(captureEnv.PWD, undefined)
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }

  assert.equal(isSnapshotEnvKeyAllowed('FROM_BASHRC'), true)
  assert.equal(isSnapshotEnvKeyAllowed('PATH'), true)
  assert.equal(isSnapshotEnvKeyAllowed('PWD'), false)
  assert.equal(isSnapshotEnvKeyAllowed('BAD-NAME'), false)
  assert.equal(isSnapshotEnvKeyAllowed('MOCK_API_KEY'), false)
  assert.equal(isSnapshotEnvKeyAllowed('DSH_SESSION_ID'), false)
  assert.equal(isSnapshotEnvKeyAllowed('OPENAI_SPIFFE_ID'), false)
  assert.equal(isSnapshotEnvKeyAllowed('CODEX_VERSION'), false)
  assert.equal(isSnapshotEnvKeyAllowed('CODEX_PERMISSION_PROFILE'), false)

  const baseEnv = {
    TERM: 'dumb',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    PAGER: 'cat',
    CODEX_VERSION: '0.179.0',
    CUSTOM_CALL: 'base',
  }
  const merged = applySnapshotEnv(baseEnv, {
    TERM: 'xterm-256color',
    LANG: 'en_US.UTF-8',
    FROM_BASHRC: 'yes',
    CODEX_SESSION_ID: 'stale-from-snapshot',
    CODEX_VERSION: '0.0.0',
  }, { extra: { CUSTOM_CALL: 'override' } })
  assert.equal(merged.TERM, 'xterm-256color')
  assert.equal(merged.LANG, 'en_US.UTF-8')
  assert.equal(merged.LC_ALL, 'C.UTF-8')
  assert.equal(merged.FROM_BASHRC, 'yes')
  assert.equal(merged.CODEX_VERSION, '0.179.0')
  assert.equal(merged.CODEX_SESSION_ID, undefined)
  assert.equal(merged.CUSTOM_CALL, 'override')

  const scrubbed = applySnapshotEnv(baseEnv, {}, {
    extra: { MOCK_API_KEY: 'secret', DSH_INTERNAL: '1', CODEX_VERSION: '0.0.0', CUSTOM_CALL: 'override' },
  })
  assert.equal(scrubbed.MOCK_API_KEY, undefined)
  assert.equal(scrubbed.DSH_INTERNAL, undefined)
  assert.equal(scrubbed.CODEX_VERSION, '0.179.0')
  assert.equal(scrubbed.CUSTOM_CALL, 'override')
})
