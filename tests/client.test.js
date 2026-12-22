import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

test('client bundle registers its module and exposes apply/inject without top-level errors', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  let registration
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(value) { registration = value },
      },
    },
    Symbol,
    Object,
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  assert.ok(registration, 'module registration captured')
  assert.equal(registration.id, '@local/dsh-codex-replica')
  const react = {
    createElement(...args) { return { type: 'element', args } },
    Fragment: 'Fragment',
    useState(initial) { return [initial, () => {}] },
    useEffect() {},
    useCallback(fn) { return fn },
  }
  const exports = registration.factory((name) => {
    assert.equal(name, 'react')
    return react
  })
  assert.equal(typeof exports.apply, 'function')
  assert.deepEqual(Array.from(exports.inject), ['slots', 'locale'])
  assert.ok(source.includes("h('select'"), 'source provider uses a native select')
  assert.equal(source.includes('datalist'), false, 'datalist is not used')
})

test('client locks edit controls while read-only or saving and refreshes state after save', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(source, /const locked = !state\.writable \|\| state\.saving/)
  assert.ok((source.match(/disabled: locked/g) ?? []).length >= 9, 'all binding controls are locked')
  assert.match(source, /disabled: state\.saving \|\| !state\.dirty \|\| !state\.writable/)
  assert.match(source, /disabled: !state\.writable \|\| state\.saving \|\| !state\.dirty/)
  assert.ok(source.includes('if (!previous.writable || previous.saving) return previous'))
  assert.match(source, /refreshed = await fetchBridge\(\)/)
  assert.match(source, /if \(previous\.revision !== submittedRevision\)/)
  assert.match(source, /patch\.apiKeyEnv = undefined/)
  assert.ok(source.includes("fetch('/api/codex-replica/bridge', { credentials: 'same-origin'"))
})

test('client settings markup exposes accessible field, card, and error labels', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(source, /h\('label', \{ className: 'crb-label', htmlFor: id \}/)
  assert.match(source, /'aria-describedby': describedBy/)
  assert.match(source, /'aria-labelledby': titleId/)
  assert.match(source, /'aria-label': `\$\{t\('remove'\)\} \$\{title\}`/)
  assert.match(source, /'aria-invalid': invalid \? 'true' : undefined/)
  assert.match(source, /role: 'group', 'aria-labelledby': shapingId/)
  assert.match(source, /role: state\.error \? 'alert' : 'status'/)
  assert.match(source, /function decodeBridgeError\(raw, t, bindings\)/)
  assert.match(source, /error: fieldError === null \? decoded\.message : t\('errorFields'\)/)
})
