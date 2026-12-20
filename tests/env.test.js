import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { scrubbedChildEnv } from '../src/env.js'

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
