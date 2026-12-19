import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

function runPython(script, args) {
  try {
    return { status: 0, output: execFileSync('python3', [join(root, 'scripts', script), ...args], { cwd: root, encoding: 'utf8' }) }
  } catch (error) {
    return { status: error.status ?? 1, output: `${error.stdout ?? ''}${error.stderr ?? ''}` }
  }
}

test('diff-requests strict accepts known baseline differences and rejects real ones', async () => {
  const baseline = runPython('diff-requests.py', ['--golden', 'docs/evidence/codex-golden-requests.jsonl', '--dsh', 'captures/codesdk-requests.jsonl', '--strict', '--json'])
  assert.equal(baseline.status, 0)
  const report = JSON.parse(baseline.output)
  assert.equal(report.ok, true)
  assert.ok(report.knownDifferences.some((line) => line.includes('skills block')))
  const dir = await mkdtemp(join(tmpdir(), 'codex-diff-'))
  try {
    const body = JSON.parse((await readFile(join(root, 'captures/codesdk-requests.jsonl'), 'utf8')).split('\n')[0])
    const dsh = body.body ?? body
    dsh.input[0].content[0].text += 'DRIFT'
    const capture = join(dir, 'dsh.jsonl')
    await writeFile(capture, `${JSON.stringify({ body: dsh })}\n`, 'utf8')
    const drifted = runPython('diff-requests.py', ['--golden', 'docs/evidence/codex-golden-requests.jsonl', '--dsh', capture, '--strict'])
    assert.notEqual(drifted.status, 0)
    assert.match(drifted.output, /base instructions differ/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('codex-recorder rejects missing flag values and non-positive max requests', () => {
  assert.throws(() => execFileSync('node', [join(root, 'scripts/codex-recorder.js'), '--fixture'], { cwd: root, stdio: 'pipe' }))
  assert.throws(() => execFileSync('node', [join(root, 'scripts/codex-recorder.js'), '--max-requests', 'abc'], { cwd: root, stdio: 'pipe' }))
})

test('evidence README classifies fixture markers and hashes every golden file', async () => {
  const { createHash } = await import('node:crypto')
  const { readdir } = await import('node:fs/promises')
  const readme = await readFile(join(root, 'docs/evidence/README.md'), 'utf8')
  const files = (await readdir(join(root, 'docs/evidence'))).filter((name) => name.endsWith('.jsonl')).sort()
  assert.equal(files.length, 15)
  for (const file of files) {
    const data = await readFile(join(root, 'docs/evidence', file))
    const hash = createHash('sha256').update(data).digest('hex')
    assert.ok(readme.includes(`\`${hash}\``), `${file} sha256 listed`)
    assert.ok(readme.includes(`\`${file}\``), `${file} listed`)
  }
  assert.match(readme, /`codex-golden-compact-requests\.jsonl` \| 3 \| scripted-fixture/)
  assert.match(readme, /`codex-golden-viewimage-requests\.jsonl` \| 2 \| scripted-fixture/)
})
