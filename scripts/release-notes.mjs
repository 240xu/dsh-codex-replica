#!/usr/bin/env node
// Generate GitHub Release notes for a Codex Replica version/tag from git data.
// Usage: node scripts/release-notes.mjs <version|tag> [--out <file>]
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'

const args = process.argv.slice(2)
const outIndex = args.indexOf('--out')
const outFile = outIndex >= 0 ? args[outIndex + 1] : undefined
const input = args.find((arg, index) => !arg.startsWith('--') && !(outIndex >= 0 && index === outIndex + 1))
if (!input) {
  console.error('usage: node scripts/release-notes.mjs <version|tag> [--out <file>]')
  process.exit(2)
}
const version = input.startsWith('v') ? input.slice(1) : input
const tag = `v${version}`
const git = (...gitArgs) => execFileSync('git', gitArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
const commit = git('rev-list', '-n', '1', tag)
const date = git('show', '-s', '--format=%aI', `${tag}^{commit}`)
const pkg = JSON.parse(git('show', `${tag}:package.json`))
const engines = pkg.engines ?? {}
const codexMatch = /Codex (?:CLI )?v?([0-9]+\.[0-9]+\.[0-9]+)/.exec(pkg.description ?? '')
const codex = codexMatch?.[1] ?? '0.179.0'
let section = ''
try {
  const readme = git('show', `${tag}:README.md`)
  const heading = new RegExp(`^## 本版更新 · v${version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'm').exec(readme)
  if (heading) {
    const rest = readme.slice(heading.index + heading[0].length)
    const next = /^## /m.exec(rest.trimStart())
    section = (next ? rest.trimStart().slice(0, next.index) : rest).trim()
  }
} catch { /* README missing at tag */ }
if (!section) {
  try {
    const log = git('log', '--reverse', '--format=- %s', '--no-merges', tag).split('\n').slice(-15)
    section = log.join('\n')
  } catch {
    section = `- Release ${tag}`
  }
}
const lines = [
  `# Codex Replica ${tag}`,
  '',
  `- **Codex 基线**：Codex CLI v${codex}`,
  `- **DSH 兼容**：\`${engines.dsh ?? ''}\` · **Node**：\`${engines.node ?? ''}\``,
  `- **提交**：\`${commit}\` · **发布**：${date}`,
  `- **npm**：\`@240xu/dsh-codex-replica@${version}\` · [npm 页面](https://www.npmjs.com/package/@240xu/dsh-codex-replica/v/${version})`,
  '',
  '## 版本说明',
  '',
  section,
  '',
  '## 获取代码与安装',
  '',
  '- GitHub Release 页面附带的 **Source code (zip)** / **Source code (tar.gz)** 即该 tag 的完整源码快照。',
  `- 安装：\`dsh plugin --profile web add @240xu/dsh-codex-replica@${version} --registry=https://registry.npmjs.org\``,
  '',
]
const text = lines.join('\n')
if (outFile) {
  writeFileSync(outFile, text)
  console.log(`wrote ${outFile} (${tag})`)
} else {
  process.stdout.write(text)
}
