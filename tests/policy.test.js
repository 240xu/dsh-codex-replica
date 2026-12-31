import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import {
  assertPathAllowed,
  environmentPermissionParts,
  permissionTextFor,
  resolvePolicy,
  resolveToolPolicy,
} from '../src/policy.js'

test('permissionTextFor renders Codex sandbox and approval templates per mode', () => {
  const full = permissionTextFor({ mode: 'danger-full-access', approval: 'never' })
  assert.equal(
    full,
    'Filesystem sandboxing defines which files can be read or written. `sandbox_mode` is `danger-full-access`: No filesystem sandboxing - all commands are permitted. Network access is enabled.\nApproval policy is currently never.',
  )
  const workspace = permissionTextFor({ mode: 'workspace-write', approval: 'ask' })
  assert.match(workspace, /`sandbox_mode` is `workspace-write`/)
  assert.match(workspace, /Network access is restricted\.\n# Escalation Requests/)
  const workspaceWithRoots = permissionTextFor({ mode: 'workspace-write', approval: 'ask', workspaceRoot: '/work' })
  // permissionTextFor always advertises /tmp plus the platform tmpdir and
  // workspace roots. Keep the expectation independent of TMPDIR placement.
  const roots = [...new Set(['/tmp', tmpdir(), '/work'])].sort()
  assert.ok(workspaceWithRoots.endsWith(`\n The writable roots are ${roots.map((root) => `\`${root}\``).join(', ')}.`))
  const readOnly = permissionTextFor({ mode: 'read-only', approval: 'never' })
  assert.match(readOnly, /`sandbox_mode` is `read-only`/)
  assert.match(readOnly, /Network access is restricted\./)
  assert.match(readOnly, /Approval policy is currently never\. Do not provide the `sandbox_permissions`/)
})

test('environmentPermissionParts switches the permission profile for confined modes', () => {
  assert.equal(
    environmentPermissionParts({ mode: 'danger-full-access' }),
    '<permission_profile type="disabled"><file_system type="unrestricted" /></permission_profile>',
  )
  assert.equal(
    environmentPermissionParts({ mode: 'read-only' }),
    '<permission_profile type="managed"><file_system type="restricted"><entry access="read"><special>:root</special></entry></file_system></permission_profile>',
  )
  assert.equal(
    environmentPermissionParts({ mode: 'workspace-write', workspaceRoot: '/work' }),
    '<permission_profile type="managed"><file_system type="restricted">'
      + '<entry access="read"><special>:root</special></entry>'
      + '<entry access="write"><path>/work</path></entry>'
      + '<entry access="write"><special>:slash_tmp</special></entry>'
      + '<entry access="write"><special>:tmpdir</special></entry>'
      + '<entry access="read"><path>/work/.git</path></entry>'
      + '<entry access="read"><path>/work/.agents</path></entry>'
      + '<entry access="read"><path>/work/.codex</path></entry>'
      + '<entry access="read"><path>/work/.aws</path></entry>'
      + '</file_system></permission_profile>',
  )
  assert.equal(
    environmentPermissionParts({ mode: 'workspace-write', workspaceRoot: '/work', additionalWritableRoots: ['/extra'] }),
    '<permission_profile type="managed"><file_system type="restricted">'
      + '<entry access="read"><special>:root</special></entry>'
      + '<entry access="write"><path>/work</path></entry>'
      + '<entry access="write"><path>/extra</path></entry>'
      + '<entry access="write"><special>:slash_tmp</special></entry>'
      + '<entry access="write"><special>:tmpdir</special></entry>'
      + '<entry access="read"><path>/work/.git</path></entry>'
      + '<entry access="read"><path>/extra/.git</path></entry>'
      + '<entry access="read"><path>/work/.agents</path></entry>'
      + '<entry access="read"><path>/extra/.agents</path></entry>'
      + '<entry access="read"><path>/work/.codex</path></entry>'
      + '<entry access="read"><path>/extra/.codex</path></entry>'
      + '<entry access="read"><path>/work/.aws</path></entry>'
      + '<entry access="read"><path>/extra/.aws</path></entry>'
      + '</file_system></permission_profile>',
  )
})

test('resolvePolicy reads DSH sandboxPolicy and approval services with safe defaults', () => {
  const session = { id: 's1' }
  const ctx = {
    get(name) {
      if (name === 'sandboxPolicy') {
        return { resolve: ({ session: got }) => ({ mode: 'workspace-write', workspaceRoot: '/work', additionalWritableRoots: ['/extra'], sessionId: got?.id }) }
      }
      if (name === 'approval') return { effectivePolicy: () => 'ask' }
      return undefined
    },
  }
  assert.deepEqual(resolvePolicy(ctx, session, '/fallback'), {
    mode: 'workspace-write',
    workspaceRoot: '/work',
    additionalWritableRoots: ['/extra'],
    sessionId: 's1',
    approval: 'ask',
  })
  const bare = {}
  assert.deepEqual(resolvePolicy(bare, session, '/fallback'), {
    mode: 'read-only',
    workspaceRoot: '/fallback',
    approval: 'ask',
  })
  const failing = {
    get(name) {
      if (name === 'sandboxPolicy') return { resolve: () => { throw new Error('SANDBOX_INVALID_ROOT') } }
      return undefined
    },
  }
  assert.deepEqual(resolvePolicy(failing, session, '/fallback'), {
    mode: 'read-only',
    workspaceRoot: '/fallback',
    approval: 'ask',
  })
  const invalidMode = {
    get(name) {
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'some-future-mode', workspaceRoot: '/work' }) }
      return undefined
    },
  }
  assert.equal(resolvePolicy(invalidMode, session, '/fallback').mode, 'read-only')
  assert.equal(resolveToolPolicy(ctx, { agent: { session } }, '/fallback').mode, 'workspace-write')
})

test('assertPathAllowed enforces read-only, workspace-write and symlink boundaries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-policy-'))
  try {
    await mkdir(join(root, 'sub'))
    await writeFile(join(root, 'file.txt'), 'ok')
    await symlink('/etc', join(root, 'link'))
    const full = { mode: 'danger-full-access', workspaceRoot: root, approval: 'never' }
    await assertPathAllowed(full, '/etc/hosts')
    await assert.rejects(() => assertPathAllowed({ mode: 'read-only', workspaceRoot: root, approval: 'never' }, join(root, 'file.txt')), /sandbox: file access denied under read-only mode/)
    const workspace = { mode: 'workspace-write', workspaceRoot: root, approval: 'never' }
    await assertPathAllowed(workspace, join(root, 'file.txt'))
    await assertPathAllowed(workspace, join(root, 'sub', 'new.txt'))
    await assertPathAllowed(workspace, join(tmpdir(), 'allowed-temp.txt'))
    await assert.rejects(() => assertPathAllowed(workspace, '/etc/hosts'), /sandbox: file access denied under workspace-write mode/)
    await assert.rejects(() => assertPathAllowed(workspace, join(root, 'link', 'hosts')), /sandbox: file access denied under workspace-write mode/)
    await symlink('/etc/codex-policy-pwned', join(root, 'dangling.txt'))
    await assert.rejects(() => assertPathAllowed(workspace, join(root, 'dangling.txt')), /sandbox: file access denied under workspace-write mode/)
    await assertPathAllowed({ mode: 'read-only', workspaceRoot: root, approval: 'never' }, '/etc/hosts', { write: false })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})


test('permissionTextFor uses never_full_access only for full access with enabled network', () => {
  const enabled = permissionTextFor({ mode: 'danger-full-access', approval: 'never', networkAccess: 'enabled' })
  assert.match(enabled, /Network access is enabled\./)
  assert.ok(enabled.endsWith('Approval policy is currently never.'))
  assert.doesNotMatch(enabled, /Do not provide the `sandbox_permissions`/)

  const restricted = permissionTextFor({ mode: 'danger-full-access', approval: 'never', networkAccess: 'restricted' })
  assert.match(restricted, /Network access is restricted\./)
  assert.match(restricted, /Approval policy is currently never\. Do not provide the `sandbox_permissions`/)
  assert.doesNotMatch(restricted, /Network access is enabled\./)

  const workspaceNever = permissionTextFor({ mode: 'workspace-write', approval: 'never' })
  assert.match(workspaceNever, /Network access is restricted\./)
  assert.match(workspaceNever, /Approval policy is currently never\. Do not provide the `sandbox_permissions`/)
})

test('resolvePolicy passes through official networkAccess values and permissionTextFor consumes restricted', () => {
  const session = { id: 's-net' }
  const makeCtx = (networkAccess) => ({
    get(name) {
      if (name === 'sandboxPolicy') {
        return { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: '/work', networkAccess }) }
      }
      if (name === 'approval') return { effectivePolicy: () => 'never' }
      return undefined
    },
  })
  const restricted = resolvePolicy(makeCtx('restricted'), session, '/fallback')
  assert.deepEqual(restricted, {
    mode: 'danger-full-access',
    workspaceRoot: '/work',
    networkAccess: 'restricted',
    approval: 'never',
  })
  const text = permissionTextFor(restricted)
  assert.match(text, /Network access is restricted\./)
  assert.match(text, /Do not provide the `sandbox_permissions`/)
  const enabled = resolvePolicy(makeCtx('enabled'), session, '/fallback')
  assert.equal(enabled.networkAccess, 'enabled')
  assert.ok(permissionTextFor(enabled).endsWith('Approval policy is currently never.'))
})

test('policy writable roots normalize and dedupe across rendering and enforcement', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-policy-roots-'))
  try {
    await mkdir(join(root, 'sub'))
    const physicalRoot = realpathSync(root)
    const physicalSub = realpathSync(join(root, 'sub'))
    const physicalTemp = realpathSync(tmpdir())
    const policy = {
      mode: 'workspace-write',
      workspaceRoot: root,
      additionalWritableRoots: [
        `${root}/`,
        join(root, 'sub'),
        `${join(root, 'sub')}/`,
        '/tmp',
        tmpdir(),
        `${root}/../${basename(root)}/`,
      ],
      approval: 'never',
    }
    const expected = [...new Set([physicalRoot, physicalSub, '/tmp', physicalTemp])].sort()
    const text = permissionTextFor(policy)
    assert.ok(text.endsWith(`\n The writable roots are ${expected.map((value) => `\`${value}\``).join(', ')}.`))
    const xml = environmentPermissionParts(policy, root)
    for (const value of expected) {
      const count = xml.split(`<entry access="write"><path>${value}</path></entry>`).length - 1
      assert.equal(count, 1, `expected one write entry for ${value}`)
    }
    const projectRoots = [...new Set([physicalRoot, physicalSub, '/tmp', physicalTemp])]
    for (const name of ['.git', '.agents', '.codex', '.aws']) {
      for (const projectRoot of projectRoots) {
        assert.equal(xml.split(`<entry access="read"><path>${join(projectRoot, name)}</path></entry>`).length - 1, 1)
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('workspace-write rejects canonical writes into protected metadata paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-policy-meta-'))
  const extra = await mkdtemp(join(tmpdir(), 'codex-policy-extra-'))
  try {
    await mkdir(join(root, '.git', 'hooks'), { recursive: true })
    await mkdir(join(root, '.agents'), { recursive: true })
    await mkdir(join(root, '.codex'), { recursive: true })
    await mkdir(join(root, '.aws'), { recursive: true })
    await mkdir(join(root, '.GIT', 'hooks'), { recursive: true })
    await mkdir(join(root, 'sub'), { recursive: true })
    await mkdir(join(extra, '.git'), { recursive: true })
    await writeFile(join(root, '.git', 'config'), '[core]\n')
    await writeFile(join(root, '.gitignore'), 'ignored\n')
    await writeFile(join(root, 'a.txt'), 'alpha\n')
    await symlink('.git', join(root, '.linkgit'))
    await symlink('.git/newfile', join(root, '.dangling'))
    await symlink('.git/config', join(root, '.linkdelete'))
    const workspace = { mode: 'workspace-write', workspaceRoot: root, approval: 'never' }
    await assertPathAllowed(workspace, join(root, 'a.txt'))
    await assertPathAllowed(workspace, join(root, '.gitignore'))
    await assertPathAllowed(workspace, join(root, 'sub', 'new.txt'))
    await assertPathAllowed(workspace, join(root, '.git', 'config'), { write: false })
    const denied = /sandbox: file access denied under workspace-write mode/
    const caseInsensitiveMetadata = process.platform === 'win32' || process.platform === 'darwin'
    for (const target of [
      join(root, '.git', 'config'),
      join(root, '.git', 'hooks', 'evil.sh'),
      join(root, '.agents', 'x'),
      join(root, '.codex', 'config.toml'),
      join(root, '.aws', 'credentials'),
      ...(caseInsensitiveMetadata ? [join(root, '.GIT', 'hooks', 'evil.sh')] : []),
      join(root, 'sub', '..', '.git', 'hooks', 'evil.sh'),
      join(root, '.linkgit', 'x'),
      join(root, '.dangling'),
      join(root, '.linkdelete'),
      join(root, '.linkgit', 'config'),
    ]) {
      await assert.rejects(() => assertPathAllowed(workspace, target), denied, target)
    }
    if (!caseInsensitiveMetadata) {
      await assertPathAllowed(workspace, join(root, '.GIT', 'hooks', 'evil.sh'))
    }
    await assert.rejects(() => assertPathAllowed(workspace, '.git/hooks/evil.sh'), denied)
    await assert.rejects(() => assertPathAllowed(workspace, 'sub/../.git/hooks/evil.sh'), denied)
    const withExtra = { mode: 'workspace-write', workspaceRoot: root, additionalWritableRoots: [extra], approval: 'never' }
    await assert.rejects(() => assertPathAllowed(withExtra, join(extra, '.git', 'config')), denied)
    await assertPathAllowed({ mode: 'danger-full-access', workspaceRoot: root, approval: 'never' }, join(root, '.git', 'config'))
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(extra, { recursive: true, force: true })
  }
})

test('workspace-write rejects protected metadata when the metadata parent is a file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-policy-meta-file-'))
  try {
    await writeFile(join(root, '.git'), 'not a directory\n')
    await writeFile(join(root, 'blocker.txt'), 'not a directory\n')
    const workspace = { mode: 'workspace-write', workspaceRoot: root, approval: 'never' }
    await assert.rejects(
      () => assertPathAllowed(workspace, join(root, '.git', 'hooks', 'evil.sh')),
      /sandbox: file access denied under workspace-write mode/,
    )
    await assertPathAllowed(workspace, join(root, 'blocker.txt', 'child'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
