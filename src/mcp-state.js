// Runtime MCP server metadata captured from DSH system-prompt sections.
// The DSH MCP client publishes literal server instructions under the
// `mcp:<server>` section; Codex uses those instructions as the MCP namespace
// description, so the replica snapshots them for the Responses transport and
// Code Mode nested-tool catalog.

const instructionsByServer = new Map()

export function setMcpServerInstructions(server, instructions) {
  if (typeof server !== 'string' || server.length === 0) return
  if (typeof instructions !== 'string') return
  instructionsByServer.set(server, instructions)
}

export function getMcpServerInstructions(server) {
  return typeof server === 'string' ? instructionsByServer.get(server) : undefined
}

export function clearMcpServerInstructions(server) {
  if (typeof server !== 'string' || server.length === 0) return
  instructionsByServer.delete(server)
}

export function snapshotMcpServerInstructions() {
  return Object.fromEntries(instructionsByServer)
}

export function replaceMcpServerInstructions(instructions = {}) {
  instructionsByServer.clear()
  if (instructions === null || typeof instructions !== 'object' || Array.isArray(instructions)) return
  for (const [server, text] of Object.entries(instructions)) {
    if (typeof server === 'string' && server.length > 0 && typeof text === 'string') {
      instructionsByServer.set(server, text)
    }
  }
}

export function resetMcpServerInstructions() {
  instructionsByServer.clear()
}
