import './helpers/isolated-env.js'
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
      + '<entry access="read"><path>/work/.agents</path></entry>'
      + '<entry access="read"><path>/work/.codex</path></entry>'
      + '<entry access="read"><path>/work/.aws</path></entry>'
      + '<entry access="read"><path>/extra/.git</path></entry>'
      + '<entry access="read"><path>/extra/.agents</path></entry>'
      + '<entry access="read"><path>/extra/.codex</path></entry>'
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
