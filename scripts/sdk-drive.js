#!/usr/bin/env node
// Minimal newline-delimited JSON-RPC client for driving the SDK preset test
// profile (`codesdk`). It exists so the Codex replica preset can be exercised
// through a real DSH Agent while keeping the harness dependency-free.

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'

const profile = process.env.CODEX_SDK_PROFILE || 'codesdk'
const cwd = process.env.CODEX_SDK_CWD || process.cwd()
const provider = process.env.CODEX_SDK_PROVIDER || 'codex-replica'
const model = process.env.CODEX_SDK_MODEL || 'deepseek-v4.1-flash'
const reasoningEffort = process.env.CODEX_SDK_EFFORT || 'medium'
const task = process.argv.slice(2).join(' ') || 'Reply with exactly OK.'

const child = spawn('dsh', ['--profile', profile], {
  cwd,
  env: process.env,
  stdio: ['pipe', 'pipe', 'pipe'],
})

const rl = createInterface({ input: child.stdout })
const pending = new Map()
let nextId = 1
let activeSessionId = `codex-${randomUUID()}`
let promptSent = false
const events = []

function send(message) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
}

function request(method, params) {
  const id = nextId++
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    send({ id, method, params })
  })
}

rl.on('line', async (line) => {
  let frame
  try {
    frame = JSON.parse(line)
  } catch {
    return
  }
  if (frame.id !== undefined && frame.method !== undefined) {
    // Server -> client request.
    if (frame.method === 'user-question/ask') {
      const questions = frame.params?.questions ?? []
      const answers = questions.map((question) => ({
        id: question.id,
        selected: question.options?.[0] ? [question.options[0].label] : [],
      }))
      send({ id: frame.id, result: { answers } })
    } else if (frame.method === 'approval/request') {
      send({ id: frame.id, result: { outcome: 'allowed-once' } })
    } else {
      send({ id: frame.id, error: { code: -32601, message: `unsupported ${frame.method}` } })
    }
    return
  }
  if (frame.id !== undefined) {
    const waiter = pending.get(frame.id)
    if (waiter) {
      pending.delete(frame.id)
      if (frame.error) waiter.reject(new Error(`${frame.error.code}: ${frame.error.message}`))
      else waiter.resolve(frame.result)
    }
    return
  }
  if (frame.method === 'session.event') {
    const event = frame.params?.event
    events.push(event)
    const type = event?.type
    if (type === 'assistant/message') {
      const message = event.data?.message
      const text = (message?.content ?? [])
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('')
      if (text) process.stdout.write(`[assistant] ${text}\n`)
    } else if (type === 'tool/call') {
      process.stdout.write(`[tool_call] ${event.data?.name} ${String(event.data?.arguments).slice(0, 240)}\n`)
    } else if (type === 'tool/result') {
      const text = (event.data?.message?.content ?? [])
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('')
      process.stdout.write(`[tool_result] ${event.data?.message?.isError ? 'ERROR ' : ''}${text.slice(0, 400).replace(/\n/g, '\\n')}\n`)
    } else if (type === 'session/title') {
      process.stdout.write(`[title] ${event.data?.title ?? ''}\n`)
    }
  } else if (frame.method === 'session.status') {
    // Lifecycle observation only; the explicit session/wait below is the
    // completion barrier, so transient idle transitions cannot shut us down.
  }
})

child.stderr.on('data', (chunk) => {
  process.stderr.write(chunk)
})

async function finish() {
  try {
    await request('shutdown', undefined)
  } catch {
    // shutdown can close stdio before a response is read.
  }
  child.stdin.end()
  setTimeout(() => {
    try {
      child.kill('SIGTERM')
    } catch {
      // ignore
    }
  }, 1000).unref()
}

async function main() {
  await request('initialize', {
    cwd,
    provider,
    model,
    reasoningEffort,
    approvalRequests: true,
    capabilities: { userQuestions: true },
  })
  // `session/query` dispatches slash commands to the native command registry
  // and ordinary text to the model; `session/prompt` always prompts the model.
  const result = await request('session/query', {
    sessionId: activeSessionId,
    contentBlocks: [{ type: 'text', text: task }],
  })
  promptSent = true
  if (result?.kind === 'command') {
    process.stdout.write(`[session] ${activeSessionId} command=${result.execution?.result?.kind}:${result.execution?.result?.text ?? ''}\n`)
  } else {
    process.stdout.write(`[session] ${activeSessionId} message=${result?.messageId}\n`)
  }
  await request('session/wait', { sessionId: activeSessionId })
  const settleMs = Number(process.env.CODEX_SDK_SETTLE_MS || 0)
  if (settleMs > 0) await new Promise((resolve) => setTimeout(resolve, settleMs))
  const followups = [process.env.CODEX_SDK_FOLLOWUP, process.env.CODEX_SDK_FOLLOWUP2]
    .filter((text) => text !== undefined && text.length > 0)
  for (const followup of followups) {
    const second = await request('session/query', {
      sessionId: activeSessionId,
      contentBlocks: [{ type: 'text', text: followup }],
    })
    if (second?.kind === 'command') {
      process.stdout.write(`[session] ${activeSessionId} command=${second.execution?.result?.kind}:${second.execution?.result?.text ?? ''}\n`)
    } else {
      process.stdout.write(`[session] ${activeSessionId} message=${second?.messageId}\n`)
    }
    await request('session/wait', { sessionId: activeSessionId })
  }
  await finish()
}

const timeout = setTimeout(() => {
  console.error('sdk-drive timed out')
  try {
    child.kill('SIGKILL')
  } catch {
    // ignore
  }
  process.exit(124)
}, Number(process.env.CODEX_SDK_TIMEOUT_MS || 180000))

main()
  .then(() => {
    clearTimeout(timeout)
  })
  .catch((error) => {
    clearTimeout(timeout)
    console.error(`sdk-drive failed: ${error?.message ?? error}`)
    try {
      child.kill('SIGKILL')
    } catch {
      // ignore
    }
    process.exit(1)
  })
