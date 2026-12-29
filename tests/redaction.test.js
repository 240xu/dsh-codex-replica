import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { redactSecrets } from '../src/redaction.js'

test('redactSecrets removes common credential shapes from upstream error text', () => {
  const cases = [
    ['Incorrect API key provided: sk-live-ABC123SECRET', /ABC123SECRET/, /REDACTED/],
    ['invalid Authorization: Bearer super-secret-token', /super-secret-token/, /REDACTED/],
    ['authorization: Basic dXNlcjpwYXNz', /dXNlcjpwYXNz/, /REDACTED/],
    ['proxy returned x-api-key: XKEY-SECRET and cookie: session=ABC', /XKEY-SECRET|session=ABC/, /REDACTED/],
    ['{"error":{"message":"bad key","api_key":"KEY-123456","access_token":"ACCESS-999","refresh_token":"REFRESH-888"}}', /KEY-123456|ACCESS-999|REFRESH-888/, /REDACTED/],
    ['connect via http://user:PASS-SECRET@proxy.test:8080/path failed', /PASS-SECRET/, /\[REDACTED\]@/],
    ['jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturevalue leaked', /eyJhbGciOiJIUzI1NiJ9/, /REDACTED/],
    ['token ghp_ABCDEFGH12345678 and npm_ABCDEFGH12345678', /ghp_|npm_/, /REDACTED/],
  ]
  for (const [input, secret, expected] of cases) {
    const output = redactSecrets(input)
    assert.doesNotMatch(output, secret, `leaked secret in: ${output}`)
    assert.match(output, expected)
  }
})

test('redactSecrets keeps ordinary diagnostic text intact', () => {
  assert.equal(redactSecrets('Responses error 429: too many requests'), 'Responses error 429: too many requests')
  assert.equal(redactSecrets('model gpt-5.5 not allowed'), 'model gpt-5.5 not allowed')
  assert.equal(redactSecrets('upstream exploded'), 'upstream exploded')
})

test('redactSecrets does not rewrite ordinary prose that starts with auth scheme words', () => {
  for (const text of [
    'Basic plan limit reached; retry later',
    'Token bucket exhausted',
    'Digest algorithm mismatch',
    'Bearer rotation failed',
    'ApiKey quota exceeded',
  ]) {
    assert.equal(redactSecrets(text), text)
  }
})
