import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  appendPluginGuidanceToVariables,
  buildPluginGuidance,
  CODEX_PLUGIN_GUIDANCE_CLOSE,
  CODEX_PLUGIN_GUIDANCE_OPEN,
  CODEX_PLUGIN_PROMPT_SECTIONS,
} from '../src/plugin-guidance.js'
import { apply as applyHostPlugin } from '../index.js'
import { resetPresetTransportConfig } from '../src/preset-config.js'

const BOOTSTRAP = `<EXTREMELY_IMPORTANT>
You have superpowers.

**IMPORTANT: The superpower-using-superpowers skill content is included below. It is ALREADY LOADED — you are currently following it. Do NOT use the skill tool to load "superpower-using-superpowers" again — that would be redundant.**

## The Rule
Invoke relevant skills before any response.

DeepSeek Harness tool mapping (the skill bodies name Claude Code actions; these are the real tools):
- run a shell command -> \`bash\`
- invoke a skill -> \`skill\` with the bare name
- dispatch a subagent -> \`subagent\`
The full mapping lives at \`superpower-using-superpowers/references/dsh-tools.md\`.
</EXTREMELY_IMPORTANT>`

test('plugin guidance captures only Codex-relevant plugin sections and adapts harness tool names', () => {
  assert.deepEqual(CODEX_PLUGIN_PROMPT_SECTIONS, ['superpowers:bootstrap', 'websearch:research', 'timeline:planning'])
  const guidance = buildPluginGuidance({
    sections: [
      { name: 'tool:web_search', text: 'TOOL SECTION MUST NOT LEAK' },
      { name: 'superpowers:bootstrap', text: BOOTSTRAP },
      { name: 'websearch:research', text: 'Deep research: load the websearch-deep-research skill with the skill tool before starting.' },
      { name: 'timeline:planning', text: '## Task planning with Timeline\nUse timeline_tree first.' },
      { name: 'other:secret', text: 'OTHER SECTION MUST NOT LEAK' },
      { name: 'timeline:planning', retire: true, text: 'RETIRED PLANNING MUST NOT LEAK' },
    ],
  })
  assert.ok(guidance)
  assert.equal(guidance.includes('TOOL SECTION MUST NOT LEAK'), false)
  assert.equal(guidance.includes('OTHER SECTION MUST NOT LEAK'), false)
  assert.equal(guidance.includes('RETIRED PLANNING MUST NOT LEAK'), false)
  assert.match(guidance, /You have superpowers\./)
  assert.equal(guidance.includes('DeepSeek Harness tool mapping'), false)
  assert.equal(guidance.includes('superpower-using-superpowers/references/dsh-tools.md'), false)
  assert.match(guidance, /Codex tool mapping/)
  assert.match(guidance, /run a shell command or read\/search files -> `exec_command`/)
  assert.match(guidance, /dispatch a subagent -> `spawn_agent`/)
  assert.match(guidance, /references\/codex-tools\.md/)
  assert.equal(guidance.includes('Do NOT use the skill tool to load'), false)
  assert.equal(guidance.includes('load the websearch-deep-research skill with the skill tool'), false)
  assert.match(guidance, /load the websearch-deep-research skill from your skills list/)
  assert.match(guidance, /## Task planning with Timeline/)
  assert.ok(guidance.indexOf('You have superpowers.') < guidance.indexOf('load the websearch-deep-research skill'))
  assert.ok(guidance.indexOf('load the websearch-deep-research skill') < guidance.indexOf('## Task planning with Timeline'))
})

test('appendPluginGuidanceToVariables appends to codex_instructions without mutating the transformed assembly', () => {
  const transformed = { variables: { codex_instructions: 'BASE INSTRUCTIONS', other: 'keep' }, contexts: [] }
  const assembly = {
    sections: [
      { name: 'persona-prefix', complete: true, text: '{{codex_instructions}}' },
      { name: 'timeline:planning', text: '## Task planning with Timeline' },
    ],
  }
  const result = appendPluginGuidanceToVariables(assembly, transformed)
  assert.equal(result.variables.codex_instructions, `BASE INSTRUCTIONS\n\n${CODEX_PLUGIN_GUIDANCE_OPEN}\n## Task planning with Timeline\n${CODEX_PLUGIN_GUIDANCE_CLOSE}`)
  assert.equal(result.variables.other, 'keep')
  assert.equal(transformed.variables.codex_instructions, 'BASE INSTRUCTIONS')
  assert.deepEqual(result.contexts, [])
  const untouched = { variables: { codex_instructions: 'BASE' } }
  assert.equal(appendPluginGuidanceToVariables({ sections: [] }, untouched), untouched)
  const noBase = { variables: {} }
  assert.equal(appendPluginGuidanceToVariables(assembly, noBase), noBase)
  const nonComplete = { sections: [{ name: 'timeline:planning', text: 'GUIDE' }] }
  const duplicateCheck = { variables: { codex_instructions: 'BASE' } }
  assert.equal(appendPluginGuidanceToVariables(nonComplete, duplicateCheck), duplicateCheck)
  const subagentResult = appendPluginGuidanceToVariables({
    sections: [
      { name: 'persona-prefix', complete: true, text: '{{codex_instructions}}' },
      { name: 'superpowers:bootstrap', text: BOOTSTRAP },
      { name: 'timeline:planning', text: '## Task planning with Timeline' },
    ],
  }, transformed, { subagent: true })
  assert.equal(subagentResult.variables.codex_instructions.includes('You have superpowers.'), false)
  assert.match(subagentResult.variables.codex_instructions, /## Task planning with Timeline/)
})

test('host plugin assembly hook appends adapted plugin guidance to the Codex instructions variable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-plugin-guidance-'))
  resetPresetTransportConfig()
  try {
    const listeners = new Map()
    const ctx = {
      tools: { register() { return () => {} } },
      effect(callback) { return callback() },
      on(event, handler) {
        if (!listeners.has(event)) listeners.set(event, [])
        listeners.get(event).push(handler)
        return () => {}
      },
      get() { return undefined },
      workingDirectory: { async ensure() { return dir } },
    }
    await applyHostPlugin(ctx, { codexHome: dir, hooks: false })
    const assemble = listeners.get('system-prompt/assemble')?.[0]
    assert.ok(assemble, 'host plugin must register a system-prompt/assemble waterfall listener')
    const transformed = await assemble({
      sections: [
        { name: 'persona-prefix', complete: true, text: '{{codex_instructions}}' },
        { name: 'superpowers:bootstrap', text: BOOTSTRAP },
        { name: 'websearch:research', text: 'Deep research: load the websearch-deep-research skill with the skill tool before starting.' },
      ],
    }, {}, async () => ({ variables: { codex_instructions: 'BASE SYSTEM PROMPT' } }))
    assert.ok(transformed.variables.codex_instructions.startsWith('BASE SYSTEM PROMPT\n\n'))
    assert.match(transformed.variables.codex_instructions, /Codex tool mapping/)
    assert.match(transformed.variables.codex_instructions, /load the websearch-deep-research skill from your skills list/)
  } finally {
    resetPresetTransportConfig()
    await rm(dir, { recursive: true, force: true })
  }
})
