import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  assert.match(workspace, /Network access is enabled\.\n# Escalation Requests/)
  const readOnly = permissionTextFor({ mode: 'read-only', approval: 'never' })
  assert.match(readOnly, /`sandbox_mode` is `read-only`/)
  assert.match(readOnly, /Approval policy is currently never\. Do not provide the `sandbox_permissions`/)
})

test('environmentPermissionParts switches the permission profile for confined modes', () => {
  assert.match(environmentPermissionParts({ mode: 'danger-full-access' }), /permission_profile type="disabled"><file_system type="unrestricted"/)
  assert.match(environmentPermissionParts({ mode: 'workspace-write' }), /permission_profile type="managed"><file_system type="restricted"/)
  assert.match(environmentPermissionParts({ mode: 'read-only' }), /permission_profile type="managed"><file_system type="restricted"/)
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
