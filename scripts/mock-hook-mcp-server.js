#!/usr/bin/env node
// Minimal stdio MCP server for hook handler parity tests. It exposes one
// `hook` tool that returns a caller-supplied hook output JSON string and,
// when given a log path, records each call's expanded arguments.

import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const logPath = process.argv[2]
const SUPPORTED = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07'])
const TOOLS = [
  {
    name: 'hook',
    description: 'Return a configured hook output payload.',
    inputSchema: {
      type: 'object',
      properties: {
        output: { type: 'string', description: 'Hook stdout JSON payload.' },
      },
      additionalProperties: true,
    },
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
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'mock-hook-mcp', version: '1.0.0' },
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
    if (params?.name !== 'hook') {
      fail(-32602, `unknown tool: ${String(params?.name)}`)
      return
    }
    const args = params?.arguments !== null && typeof params?.arguments === 'object'
      ? params.arguments
      : {}
    if (typeof logPath === 'string' && logPath.length > 0) {
      appendFileSync(logPath, `${JSON.stringify({ tool: 'hook', arguments: args })}\n`)
    }
    const output = typeof args.output === 'string' ? args.output : '{}'
    reply({
      content: [{ type: 'text', text: output }],
      isError: false,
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
  if (message.id === undefined) return
  handleRequest(message)
})
rl.on('close', () => process.exit(0))
