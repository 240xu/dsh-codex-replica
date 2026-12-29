import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { inferenceAccountKey, resolvePinnedSubscriptionAccount } from '../src/inference-account.js'

async function profileWithInferenceDir() {
  const dir = await mkdtemp(join(process.env.DSH_HOME, 'inference-account-'))
  const root = join(dir, 'state', 'codex-subscription', 'inference-accounts')
  await mkdir(root, { recursive: true })
  return { dir, root }
}

test('pinned session account sidecar resolves by session id and header createdAt', async () => {
  const { dir, root } = await profileWithInferenceDir()
  const createdAt = 1_700_000_000_000
  const key = inferenceAccountKey('sess-pinned', createdAt)
  await writeFile(join(root, `${key}.json`), JSON.stringify({ version: 1, account: 'account-B' }))
  const ctx = { get() { return undefined } }
  assert.equal(
    resolvePinnedSubscriptionAccount(ctx, {
      sessionId: 'sess-pinned',
      header: { origin: 'user', createdAt },
      profileDir: dir,
      env: {},
    }),
    'account-B',
  )
  // An explicit empty pin means "follow the global active account".
  await writeFile(join(root, `${key}.json`), JSON.stringify({ version: 1, account: '' }))
  assert.equal(
    resolvePinnedSubscriptionAccount(ctx, {
      sessionId: 'sess-pinned',
      header: { origin: 'user', createdAt },
      profileDir: dir,
      env: {},
    }),
    undefined,
  )
  // Malformed sidecars fail loudly like the native subscription plugin.
  await writeFile(join(root, `${key}.json`), JSON.stringify({ version: 2, account: 'account-B' }))
  assert.throws(
    () => resolvePinnedSubscriptionAccount(ctx, {
      sessionId: 'sess-pinned',
      header: { origin: 'user', createdAt },
      profileDir: dir,
      env: {},
    }),
    /Invalid Codex inference account preference/,
  )
})

test('subagent default account supports direct, global, and inherited children.json modes', async () => {
  const { dir, root } = await profileWithInferenceDir()
  const createdAt = Date.now() + 60_000
  const makeCtx = (sessions) => ({ get(name) { return name === 'sessions' ? { get: (id) => sessions[id] } : undefined } })
  const childHeader = { origin: 'subagent', parentSession: 'parent-1', createdAt: createdAt + 1000 }
  await writeFile(join(root, 'children.json'), JSON.stringify({ version: 1, account: 'account-C' }))
  assert.equal(
    resolvePinnedSubscriptionAccount(makeCtx({}), {
      sessionId: 'child-1', header: childHeader, profileDir: dir, env: {},
    }),
    'account-C',
  )
  await writeFile(join(root, 'children.json'), JSON.stringify({ version: 1, account: 'global' }))
  assert.equal(
    resolvePinnedSubscriptionAccount(makeCtx({}), {
      sessionId: 'child-1', header: childHeader, profileDir: dir, env: {},
    }),
    undefined,
  )
  const parentHeader = { origin: 'user', createdAt }
  const parentKey = inferenceAccountKey('parent-1', createdAt)
  await writeFile(join(root, `${parentKey}.json`), JSON.stringify({ version: 1, account: 'account-B' }))
  await writeFile(join(root, 'children.json'), JSON.stringify({ version: 1, account: 'inherit' }))
  assert.equal(
    resolvePinnedSubscriptionAccount(makeCtx({ 'parent-1': { header: parentHeader } }), {
      sessionId: 'child-1', header: childHeader, profileDir: dir, env: {},
    }),
    'account-B',
  )
})

test('non-subagent sessions ignore children.json and sessions without createdAt ignore pins', async () => {
  const { dir, root } = await profileWithInferenceDir()
  await writeFile(join(root, 'children.json'), JSON.stringify({ version: 1, account: 'account-C' }))
  const ctx = { get() { return undefined } }
  assert.equal(
    resolvePinnedSubscriptionAccount(ctx, {
      sessionId: 'root-1',
      header: { origin: 'user', createdAt: 1_700_000_000_000 },
      profileDir: dir,
      env: {},
    }),
    undefined,
  )
  assert.equal(
    resolvePinnedSubscriptionAccount(ctx, {
      sessionId: 'root-1',
      header: { origin: 'user' },
      profileDir: dir,
      env: {},
    }),
    undefined,
  )
})

test('children inherit falls back to the parent last-used account before the global active account', async () => {
  const { dir, root } = await profileWithInferenceDir()
  const createdAt = Date.now() + 60_000
  await writeFile(join(root, 'children.json'), JSON.stringify({ version: 1, account: 'inherit' }))
  const childHeader = { origin: 'subagent', parentSession: 'parent-last', createdAt: createdAt + 1000 }
  const ctx = {
    get(name) {
      if (name !== 'sessions') return undefined
      return { get: (id) => (id === 'parent-last' ? { header: { origin: 'user', createdAt } } : undefined) }
    },
  }
  assert.equal(
    resolvePinnedSubscriptionAccount(ctx, {
      sessionId: 'child-last',
      header: childHeader,
      profileDir: dir,
      env: {},
      sessionAccountOf: (id) => (id === 'parent-last' ? 'account-last' : undefined),
    }),
    'account-last',
  )
  // An explicit parent pin still wins over the last-used account.
  const parentKey = inferenceAccountKey('parent-last', createdAt)
  await writeFile(join(root, `${parentKey}.json`), JSON.stringify({ version: 1, account: 'account-pinned' }))
  assert.equal(
    resolvePinnedSubscriptionAccount(ctx, {
      sessionId: 'child-last',
      header: childHeader,
      profileDir: dir,
      env: {},
      sessionAccountOf: () => 'account-last',
    }),
    'account-pinned',
  )
})

test('pinned account sidecars match native key hashing when createdAt is absent', async () => {
  const { dir, root } = await profileWithInferenceDir()
  const key = inferenceAccountKey('legacy-session', undefined)
  await writeFile(join(root, `${key}.json`), JSON.stringify({ version: 1, account: 'account-legacy' }))
  const ctx = { get() { return undefined } }
  assert.equal(
    resolvePinnedSubscriptionAccount(ctx, {
      sessionId: 'legacy-session',
      header: { origin: 'user' },
      profileDir: dir,
      env: {},
    }),
    'account-legacy',
  )
})

test('children.json only applies to real subagent sessions, not side or rewind forks', async () => {
  const { dir, root } = await profileWithInferenceDir()
  await writeFile(join(root, 'children.json'), JSON.stringify({ version: 1, account: 'account-C' }))
  const ctx = { get() { return undefined } }
  const recent = Date.now() + 60_000
  for (const origin of ['side', 'rewind', 'user']) {
    assert.equal(resolvePinnedSubscriptionAccount(ctx, {
      sessionId: `fork-${origin}`,
      header: { origin, parentSession: 'parent-1', createdAt: recent },
      profileDir: dir,
      env: {},
    }), undefined, origin)
  }
  assert.equal(resolvePinnedSubscriptionAccount(ctx, {
    sessionId: 'child-real',
    header: { origin: 'subagent', parentSession: 'parent-1', createdAt: recent },
    profileDir: dir,
    env: {},
  }), 'account-C')
})

test('historical subagent sessions do not retroactively inherit children.json', async () => {
  const { dir, root } = await profileWithInferenceDir()
  await writeFile(join(root, 'children.json'), JSON.stringify({ version: 1, account: 'account-C' }))
  const ctx = { get() { return undefined } }
  assert.equal(resolvePinnedSubscriptionAccount(ctx, {
    sessionId: 'historical-child',
    header: { origin: 'subagent', parentSession: 'parent-1', createdAt: 1_700_000_000_000 },
    profileDir: dir,
    env: {},
  }), undefined)
  assert.equal(resolvePinnedSubscriptionAccount(ctx, {
    sessionId: 'new-child',
    header: { origin: 'subagent', parentSession: 'parent-1', createdAt: Date.now() + 60_000 },
    profileDir: dir,
    env: {},
  }), 'account-C')
})
