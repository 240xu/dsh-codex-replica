// Codex skills-instructions rendering shared by the Responses transport and
// the hook shadow-rollout initial developer context.

import { buildSkillsCatalog, PACKAGE_GUIDANCE } from './skills-discovery.js'

export function dshSkillsFromMessages(messages) {
  let entries = []
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.source?.kind !== 'codex-skills') continue
    const raw = message.source.entries
    if (!Array.isArray(raw)) {
      entries = []
      continue
    }
    const validated = []
    for (const entry of raw) {
      if (entry === null || typeof entry !== 'object') continue
      if (typeof entry.name !== 'string' || entry.name.length === 0) continue
      const description = typeof entry.description === 'string' ? entry.description : ''
      const filePath = typeof entry.filePath === 'string' && entry.filePath.length > 0 ? entry.filePath : undefined
      const source = typeof entry.source === 'string' && entry.source.length > 0 ? entry.source : undefined
      const unmirrored = entry.unmirrored === true
      validated.push({
        name: entry.name,
        description,
        ...(filePath === undefined ? {} : { filePath }),
        ...(source === undefined ? {} : { source }),
        ...(unmirrored ? { unmirrored: true } : {}),
      })
    }
    entries = validated
  }
  return entries
}

export function buildSkillsInstructions(skillRoot, includeUsage = true, dshSkills = [], options = {}) {
  const codexHome = skillRoot
  const cwd = typeof options.cwd === 'string' && options.cwd.length > 0 ? options.cwd : undefined
  const pathlessHostSkills = options.pathlessHostSkills === true
  const { rootLines, available, hasPackages } = buildSkillsCatalog(codexHome, dshSkills, {
    cwd,
    pathlessHostSkills,
    trustProject: options.trustProject === true,
    requirementsLayers: options.requirementsLayers,
    requirementsPath: options.requirementsPath,
    disabledSkillNames: options.disabledSkillNames,
    disabledSkillPaths: options.disabledSkillPaths,
    disableBundledSkills: options.disableBundledSkills,
  })
  const skillRoots = rootLines.join('\n')
  const readTool = typeof options.skillReadTool === 'string' && options.skillReadTool.length > 0
    ? options.skillReadTool
    : 'skills.read'
  const listTool = typeof options.skillListTool === 'string' && options.skillListTool.length > 0
    ? options.skillListTool
    : 'skills.list'
  const packageGuidance = PACKAGE_GUIDANCE
    .replaceAll('skills.read', readTool)
    .replaceAll('skills.list', listTool)
  const packageUsage = hasPackages
    ? `\n${packageGuidance}`
    : ''
  const packageNote = hasPackages && !includeUsage
    ? `${packageGuidance.replace(/^- /u, '')}\n`
    : ''
  const intro = pathlessHostSkills
    ? `A skill is a set of local instructions to follow that is stored in a \`SKILL.md\` file. Below is the list of skills that can be used. Each entry includes a name. Pass the listed name as \`package\` to \`${readTool}\`.`
    : 'A skill is a set of local instructions to follow that is stored in a `SKILL.md` file. Below is the list of skills that can be used. Each entry includes a name and a short path that can be expanded into an absolute path using the skill roots table.'
  const rootsSection = rootLines.length > 0
    ? `### Skill roots\n${skillRoots}\n`
    : ''
  const howToUse = pathlessHostSkills
    ? `### How to use skills
- Discovery: The list above is the skills available in this session (name). Skill bodies live on disk.
- Trigger rules: If the user names a skill (with \`$SkillName\` or plain text) OR the task clearly matches a skill's name shown above, you must use that skill for that turn. Multiple mentions mean use them all. Do not carry skills across turns unless re-mentioned.
- Missing/blocked: If a named skill isn't in the list or its \`SKILL.md\` can't be read, say so briefly and continue with the best fallback.${packageUsage}
- How to use a skill (progressive disclosure):
  1) After deciding to use a skill, the main agent must pass the listed name as \`package\` to \`${readTool}\` and read its \`SKILL.md\` completely before taking task actions. If a read is truncated or paginated, continue until EOF.
  2) When \`SKILL.md\` references relative paths (e.g., \`scripts/foo.py\`), resolve them relative to the directory containing that \`SKILL.md\` first, and only consider other paths if needed.
  3) If \`SKILL.md\` points to extra folders such as \`references/\`, use its routing instructions to identify the files required for the task. The main agent must read each required instruction or reference file itself before acting on it. Do not delegate reading, summarizing, or interpreting skill instructions to a subagent. Subagents may still perform task work when the selected skill allows it.
  4) If \`scripts/\` exist, prefer running or patching them instead of retyping large code blocks.
  5) If \`assets/\` or templates exist, reuse them instead of recreating from scratch.
- Coordination and sequencing:
  - If multiple skills apply, choose the minimal set that covers the request and state the order you'll use them.
  - Announce which skill(s) you're using and why (one short line). If you skip an obvious skill, say why.
- Context hygiene:
  - Progressive disclosure applies to selecting relevant files, not partially reading a selected instruction file. Do not load unrelated references, scripts, or assets.
  - Avoid deep reference-chasing: prefer opening only files directly linked from \`SKILL.md\` unless you're blocked.
  - When variants exist (frameworks, providers, domains), pick only the relevant reference file(s) and note that choice.
- Safety and fallback: If a skill can't be applied cleanly (missing files, unclear instructions), state the issue, pick the next-best approach, and continue.`
    : `### How to use skills
- Discovery: The list above is the skills available in this session (name + short path). Skill bodies live on disk at the listed paths after expanding the matching alias from \`### Skill roots\`.
- Trigger rules: If the user names a skill (with \`$SkillName\` or plain text) OR the task clearly matches a skill's name shown above, you must use that skill for that turn. Multiple mentions mean use them all. Do not carry skills across turns unless re-mentioned.
- Missing/blocked: If a named skill isn't in the list or the path can't be read, say so briefly and continue with the best fallback.${packageUsage}
- How to use a skill (progressive disclosure):
  1) After deciding to use a skill, the main agent must expand the listed short \`path\` with the matching alias from \`### Skill roots\`, then open and read its \`SKILL.md\` completely before taking task actions. If a read is truncated or paginated, continue until EOF.
  2) When \`SKILL.md\` references relative paths (e.g., \`scripts/foo.py\`), resolve them relative to the directory containing that expanded \`SKILL.md\` first, and only consider other paths if needed.
  3) If \`SKILL.md\` points to extra folders such as \`references/\`, use its routing instructions to identify the files required for the task. The main agent must read each required instruction or reference file itself before acting on it. Do not delegate reading, summarizing, or interpreting skill instructions to a subagent. Subagents may still perform task work when the selected skill allows it.
  4) If \`scripts/\` exist, prefer running or patching them instead of retyping large code blocks.
  5) If \`assets/\` or templates exist, reuse them instead of recreating from scratch.
- Coordination and sequencing:
  - If multiple skills apply, choose the minimal set that covers the request and state the order you'll use them.
  - Announce which skill(s) you're using and why (one short line). If you skip an obvious skill, say why.
- Context hygiene:
  - Progressive disclosure applies to selecting relevant files, not partially reading a selected instruction file. Do not load unrelated references, scripts, or assets.
  - Avoid deep reference-chasing: prefer opening only files directly linked from \`SKILL.md\` unless you're blocked.
  - When variants exist (frameworks, providers, domains), pick only the relevant reference file(s) and note that choice.
- Safety and fallback: If a skill can't be applied cleanly (missing files, unclear instructions), state the issue, pick the next-best approach, and continue.`
  const instructions = `<skills_instructions>
## Skills
${intro}
${rootsSection}${packageNote}### Available skills
${available}
${howToUse}
</skills_instructions>`
  if (includeUsage) return instructions
  const usageStart = instructions.indexOf('\n### How to use skills')
  return `${instructions.slice(0, usageStart)}\n</skills_instructions>`
}
