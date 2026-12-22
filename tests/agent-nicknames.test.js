import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'

test('default agent nickname candidates mirror the official Codex 0.179 list', async () => {
  const { defaultAgentNicknameCandidates } = await import('../src/agent-nicknames.js')
  const names = defaultAgentNicknameCandidates()
  assert.equal(names.length, 101)
  assert.equal(names[0], 'Euclid')
  assert.equal(names.at(-1), 'Jason')
})

test('nickname ordinal suffixes match the official reset counter', async () => {
  const { formatAgentNickname } = await import('../src/agent-nicknames.js')
  assert.equal(formatAgentNickname('Plato', 0), 'Plato')
  assert.equal(formatAgentNickname('Plato', 1), 'Plato the 2nd')
  assert.equal(formatAgentNickname('Plato', 2), 'Plato the 3rd')
  assert.equal(formatAgentNickname('Plato', 3), 'Plato the 4th')
  assert.equal(formatAgentNickname('Plato', 10), 'Plato the 11th')
  assert.equal(formatAgentNickname('Plato', 11), 'Plato the 12th')
  assert.equal(formatAgentNickname('Plato', 12), 'Plato the 13th')
  assert.equal(formatAgentNickname('Plato', 20), 'Plato the 21st')
})

test('nickname pool skips used candidates and resets with an ordinal suffix', async () => {
  const { createAgentNicknamePool, reserveAgentNickname } = await import('../src/agent-nicknames.js')
  const pool = createAgentNicknamePool()
  const picks = [0, 0, 0, 0]
  const random = (max) => {
    const value = picks.shift() ?? 0
    assert.ok(value < max)
    return value
  }
  assert.equal(reserveAgentNickname(pool, ['alpha', 'beta'], { random }), 'alpha')
  assert.equal(reserveAgentNickname(pool, ['alpha', 'beta'], { random }), 'beta')
  assert.equal(reserveAgentNickname(pool, ['alpha', 'beta'], { random }), 'alpha the 2nd')
  assert.equal(reserveAgentNickname(pool, ['alpha', 'beta'], { random }), 'beta the 2nd')
  assert.throws(() => reserveAgentNickname(createAgentNicknamePool(), []), /no available agent nicknames/)
})
