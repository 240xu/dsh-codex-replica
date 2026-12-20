#!/usr/bin/env node
// Minimal stdio MCP server used by the DSH Codex integration E2E tests.
// Speaks newline-delimited JSON-RPC 2.0 (MCP stdio transport) and exposes one
// `echo` tool plus one static resource so MCP namespace and resource tool
// admission can be verified through a real DSH Agent.

import { createInterface } from 'node:readline'

const SUPPORTED = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07'])
const TOOLS = [
  {
    name: 'echo',
    description: 'Echo text back with an ECHO prefix',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    },
  },
]
const RESOURCES = [
  {
    uri: 'mock://greeting',
    name: 'greeting',
    description: 'Greeting resource',
    mimeType: 'text/plain',
  },
]

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function handleRequest(message) {
  const { id, method, params } = message
  const reply = (result) => send({ jsonrpc: '2.0', id, result })
  const fail = (code, msg) => send({ jsonrpc: '2.0', id, error: { code, message: msg } })
  if (method === 'initialize') {
    const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : undefined
    const protocolVersion = requested !== undefined && SUPPORTED.has(requested) ? requested : '2025-11-25'
    reply({
      protocolVersion,
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false },
      },
      serverInfo: { name: 'mock-mcp', version: '1.0.0' },
      instructions: 'Mock MCP server for Codex Replica integration tests.',
    })
    return
  }
  if (method === 'ping') {
    reply({})
    return
  }
  if (method === 'tools/list') {
    reply({ tools: TOOLS })
    return
  }
  if (method === 'tools/call') {
    const name = params?.name
    if (name !== 'echo') {
      fail(-32602, `unknown tool: ${String(name)}`)
      return
    }
    const text = typeof params?.arguments?.text === 'string' ? params.arguments.text : ''
    reply({
      content: [{ type: 'text', text: `ECHO:${text}` }],
      isError: false,
    })
    return
  }
  if (method === 'resources/list') {
    reply({ resources: RESOURCES })
    return
  }
  if (method === 'resources/templates/list') {
    reply({ resourceTemplates: [] })
    return
  }
  if (method === 'resources/read') {
    if (params?.uri !== 'mock://greeting') {
      fail(-32002, `resource not found: ${String(params?.uri)}`)
      return
    }
    reply({
      contents: [{ uri: 'mock://greeting', mimeType: 'text/plain', text: 'MOCK-RESOURCE' }],
    })
    return
  }
  fail(-32601, `method not found: ${String(method)}`)
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (trimmed.length === 0) return
  let message
  try {
    message = JSON.parse(trimmed)
  } catch {
    return
  }
  if (message === null || typeof message !== 'object') return
  if (message.id === undefined) {
    // Notification (for example notifications/initialized); no response.
    return
  }
  handleRequest(message)
})
rl.on('close', () => process.exit(0))
