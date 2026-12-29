import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const moduleUrl = pathToFileURL(new URL('../src/subagent-proxy.js', import.meta.url).pathname).href

function runWorker({ home, id, ready, barrier }) {
  const script = `
    import { existsSync, writeFileSync } from 'node:fs'
    import { beginSubagentProxyAssignment, subagentProxyIndexForSession } from ${JSON.stringify(moduleUrl)}
    const sleep = new Int32Array(new SharedArrayBuffer(4))
    // Warm the module cache before the barrier so both processes hold stale empty state.
    subagentProxyIndexForSession('warm-${id}')
    writeFileSync(${JSON.stringify(ready)}, 'ready')
    while (!existsSync(${JSON.stringify(barrier)})) Atomics.wait(sleep, 0, 0, 5)
    const index = beginSubagentProxyAssignment(${JSON.stringify(id)}, { rootId: 'shared-root' })
    process.stdout.write(JSON.stringify({ index }))
  `
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, DSH_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`worker ${id} failed (${code}): ${stderr}`))
      else resolve(JSON.parse(stdout))
    })
  })
}

test('concurrent processes allocate distinct persisted subagent proxy assignments', async () => {
  const home = await mkdtemp(join(tmpdir(), 'codex-subagent-proxy-race-'))
  const readyA = join(home, 'ready-a')
  const readyB = join(home, 'ready-b')
  const barrier = join(home, 'go')
  const first = runWorker({ home, id: 'child-a', ready: readyA, barrier })
  const second = runWorker({ home, id: 'child-b', ready: readyB, barrier })
  while (!existsSync(readyA) || !existsSync(readyB)) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  await writeFile(barrier, 'go')
  const [a, b] = await Promise.all([first, second])
  assert.deepEqual([a.index, b.index].sort(), [1, 2])
  const state = JSON.parse(await readFile(join(home, 'state', 'codex-replica', 'subagent-proxies.json'), 'utf8'))
  assert.equal(state.version, 1)
  assert.equal(state.assignments['child-a'], a.index)
  assert.equal(state.assignments['child-b'], b.index)
})
