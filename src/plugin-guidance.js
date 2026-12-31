// Codex preset integration for DSH plugin prompt sections.
//
// The Codex persona uses `complete: true`, so DSH replaces all other system
// prompt sections with the Codex instructions. Capture only the plugin sections
// that carry model-facing guidance (superpowers bootstrap, websearch research
// strategy, timeline planning), adapt their harness-specific tool vocabulary to
// the Codex tool surface, and append the result to the Codex instructions
// variable during the `system-prompt/assemble` waterfall.

export const CODEX_PLUGIN_GUIDANCE_OPEN = '<codex_plugin_instructions>'
export const CODEX_PLUGIN_GUIDANCE_CLOSE = '</codex_plugin_instructions>'

export const CODEX_PLUGIN_PROMPT_SECTIONS = Object.freeze([
  'superpowers:bootstrap',
  'websearch:research',
  'timeline:planning',
])

const CODEX_PLUGIN_PROMPT_SECTION_SET = new Set(CODEX_PLUGIN_PROMPT_SECTIONS)

const CODEX_TOOL_MAPPING = `Codex tool mapping (the skill bodies name Claude Code or other harness actions; these are the real tools in this session):
- run a shell command or read/search files -> \`exec_command\`
- create or edit files -> \`apply_patch\` (or \`exec_command\` when shell writes are needed)
- view an image -> \`view_image\`
- load a skill body -> open the \`SKILL.md\` path listed in your skills instructions (or use the skills read tool from your tool list); there is no separate \`skill\` tool
- dispatch a subagent -> \`spawn_agent\`; send input -> \`send_input\`; wait -> \`wait_agent\`; close -> \`close_agent\`; resume -> \`resume_agent\`
- search the web -> \`web_search\`; fetch a URL -> \`web_fetch\` when it is in your tool list
- track tasks -> use the \`timeline_*\` tools when offered (\`timeline_tree\`, \`timeline_tasks\`, \`timeline_pull\`, \`timeline_read\`, \`timeline_reply\`), otherwise goal/plan tools when offered
Skill names carry a \`superpower-\` prefix. Each skill's directory is its resource base: relative \`references/…\` paths resolve against that skill's \`SKILL.md\` directory, not the workspace.
Codex-specific tool notes live at \`superpower-using-superpowers/references/codex-tools.md\`; read it when a skill's tool vocabulary is unclear.`

function adaptSuperpowersBootstrap(text) {
  let adapted = text
    .replace(
      'Do NOT use the skill tool to load "superpower-using-superpowers" again — that would be redundant.',
      'Do NOT try to load "superpower-using-superpowers" again — that would be redundant.',
    )
  const marker = 'DeepSeek Harness tool mapping'
  const start = adapted.indexOf(marker)
  if (start === -1) {
    if (!adapted.includes('Codex tool mapping')) {
      const closing = adapted.lastIndexOf('</EXTREMELY_IMPORTANT>')
      adapted = closing === -1
        ? `${adapted.trimEnd()}\n\n${CODEX_TOOL_MAPPING}`
        : `${adapted.slice(0, closing).trimEnd()}\n\n${CODEX_TOOL_MAPPING}\n${adapted.slice(closing)}`
    }
    return adapted
  }
  const closing = adapted.lastIndexOf('</EXTREMELY_IMPORTANT>')
  if (closing > start) {
    return `${adapted.slice(0, start)}${CODEX_TOOL_MAPPING}\n${adapted.slice(closing)}`
  }
  return `${adapted.slice(0, start)}${CODEX_TOOL_MAPPING}`
}

function adaptWebsearchGuidance(text) {
  return text
    .replaceAll(
      'load the websearch-deep-research skill with the skill tool',
      'load the websearch-deep-research skill from your skills list',
    )
}

export function adaptPluginPromptText(sectionName, text) {
  if (typeof text !== 'string' || text.trim().length === 0) return ''
  if (sectionName === 'superpowers:bootstrap') return adaptSuperpowersBootstrap(text)
  if (sectionName === 'websearch:research') return adaptWebsearchGuidance(text)
  return text
}

export function buildPluginGuidance(assembly, options = {}) {
  const sections = Array.isArray(assembly?.sections) ? assembly.sections : []
  const subagent = options.subagent === true
  const mcpCatalogEnabled = options.mcpTools !== 'off'
    && options.mcpTools !== false
    && options.includeMcpCatalog !== false
  const parts = []
  for (const section of sections) {
    if (section?.retire === true) continue
    const name = section?.name
    const mcpCatalog = typeof name === 'string' && /^mcp:.+:tools$/.test(name)
    if (!CODEX_PLUGIN_PROMPT_SECTION_SET.has(name) && !mcpCatalog) continue
    if (mcpCatalog && !mcpCatalogEnabled) continue
    if (subagent && (name === 'superpowers:bootstrap' || name === 'websearch:research')) continue
    const raw = typeof section?.text === 'string' ? section.text : ''
    const adapted = (mcpCatalog ? raw : adaptPluginPromptText(name, raw))
      .replace(/<\/codex_plugin_instructions\s*>/gi, '&lt;/codex_plugin_instructions&gt;')
      .trim()
    if (adapted.length > 0) parts.push(adapted)
  }
  return parts.length > 0 ? parts.join('\n\n') : undefined
}

export function extractPluginGuidanceBlock(text) {
  if (typeof text !== 'string' || text.length === 0) return undefined
  const start = text.indexOf(CODEX_PLUGIN_GUIDANCE_OPEN)
  if (start === -1) return undefined
  const end = text.indexOf(CODEX_PLUGIN_GUIDANCE_CLOSE, start)
  if (end === -1) return undefined
  return text.slice(start, end + CODEX_PLUGIN_GUIDANCE_CLOSE.length)
}

export function appendPluginGuidanceToVariables(assembly, transformed, options = {}) {
  const assemblySections = Array.isArray(assembly?.sections) ? assembly.sections : []
  const transformedSections = Array.isArray(transformed?.sections) ? transformed.sections : []
  // Merge waterfall output over the input assembly by section name: keep
  // assembly plugin/catalog sections that the presentation object omits, while
  // honoring retire flags/mutations applied by downstream listeners.
  const merged = new Map()
  for (const section of assemblySections) {
    if (typeof section?.name === 'string') merged.set(section.name, section)
  }
  for (const section of transformedSections) {
    if (typeof section?.name === 'string') merged.set(section.name, section)
  }
  const sections = [...merged.values()]
  // Only append when a complete persona section replaces all other sections.
  // With complete:false the plugin sections already render in place; appending
  // would duplicate them.
  if (!sections.some((section) => section?.complete === true)) return transformed
  const guidance = buildPluginGuidance({ sections }, options)
  if (guidance === undefined) return transformed
  const variables = transformed?.variables
  if (variables === null || typeof variables !== 'object') return transformed
  const base = variables.codex_instructions
  if (typeof base !== 'string' || base.length === 0) return transformed
  if (base.includes(CODEX_PLUGIN_GUIDANCE_OPEN)) return transformed
  return {
    ...transformed,
    variables: {
      ...variables,
      codex_instructions: `${base}\n\n${CODEX_PLUGIN_GUIDANCE_OPEN}\n${guidance}\n${CODEX_PLUGIN_GUIDANCE_CLOSE}`,
    },
  }
}
