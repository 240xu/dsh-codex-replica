#!/usr/bin/env node
// Minimal newline-delimited JSON-RPC client for driving the SDK preset test
// profile (`codesdk`). It exists so the Codex replica preset can be exercised
// through a real DSH Agent while keeping the harness dependency-free.
//
// Reliability behavior: the dsh child is spawned detached in its own process
// group on POSIX, child exit immediately rejects all pending requests, stdin
// errors are handled instead of crashing, and shutdown escalates from graceful
// shutdown -> stdin close -> SIGTERM -> SIGKILL with bounded waits. The
// overall timer uses CODEX_SDK_TIMEOUT_MS (default 180000) and SIGKILLs the
// process group before exiting 124, so a stuck child cannot hang the driver.

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { readFile } from 'node:fs/promises'

function positiveNumber(raw, fallback) {
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : fallback
}

const profile = process.env.CODEX_SDK_PROFILE || 'codesdk'
const cwd = process.env.CODEX_SDK_CWD || process.cwd()
const provider = process.env.CODEX_SDK_PROVIDER || 'codex-replica'
const model = process.env.CODEX_SDK_MODEL || 'deepseek-v4.1-flash'
const rawReasoningEffort = process.env.CODEX_SDK_EFFORT
// An explicitly empty CODEX_SDK_EFFORT omits the effort so the adapter's
// profile default applies (an unset variable keeps the historical default).
const reasoningEffort = rawReasoningEffort === undefined ? 'medium' : rawReasoningEffort
const task = process.argv.slice(2).join(' ') || 'Reply with exactly OK.'
const overallTimeoutMs = positiveNumber(process.env.CODEX_SDK_TIMEOUT_MS, 180000)
const shutdownTimeoutMs = positiveNumber(process.env.CODEX_SDK_SHUTDOWN_TIMEOUT_MS, 1500)
const exitGraceMs = positiveNumber(process.env.CODEX_SDK_EXIT_GRACE_MS, 500)
const termGraceMs = positiveNumber(process.env.CODEX_SDK_TERM_GRACE_MS, 500)
const killGraceMs = positiveNumber(process.env.CODEX_SDK_KILL_GRACE_MS, 500)
const isWindows = process.platform === 'win32'

const child = spawn('dsh', ['--profile', profile], {
  cwd,
  env: process.env,
  stdio: ['pipe', 'pipe', 'pipe'],
  detached: !isWindows,
})

const rl = createInterface({ input: child.stdout })
const pending = new Map()
let nextId = 1
const activeSessionId = process.env.CODEX_SDK_SESSION_ID || `codex-${randomUUID()}`
const shouldResume = process.env.CODEX_SDK_RESUME === '1' || process.env.CODEX_SDK_RESUME === 'true'
const usePromptMethod = process.env.CODEX_SDK_USE_PROMPT === '1'
const rawQuestionAnswerMode = process.env.CODEX_SDK_AUTO_ANSWER_QUESTIONS
const questionAnswerMode = (rawQuestionAnswerMode ?? 'first').trim().toLowerCase()
const autoAnswerQuestions = !['none', 'off', '0', 'false', 'disabled'].includes(questionAnswerMode)
const parsedAnswerDelay = Number(process.env.CODEX_SDK_AUTO_ANSWER_DELAY_MS ?? '0')
const autoAnswerDelayMs = Number.isFinite(parsedAnswerDelay) && parsedAnswerDelay > 0 ? parsedAnswerDelay : 0
const pendingQuestionTimers = new Set()
let scriptedQuestionAnswers
if (questionAnswerMode === 'script' || questionAnswerMode === 'scripted' || questionAnswerMode === 'json') {
  try {
    const parsed = JSON.parse(process.env.CODEX_SDK_QUESTION_ANSWERS ?? '{}')
    if (parsed === null || typeof parsed !== 'object') throw new Error('expected a JSON object or array')
    scriptedQuestionAnswers = parsed
  } catch (error) {
    console.error(`sdk-drive failed: invalid CODEX_SDK_QUESTION_ANSWERS: ${error?.message ?? error}`)
    process.exit(1)
  }
}
const events = []
const usageByStep = new Map()
let turnFailure
let exited = false
let exitInfo
let spawnError
let stdinError
let exitResolve
const exitPromise = new Promise((resolve) => { exitResolve = resolve })

function rejectAllPending(error) {
  for (const [id, waiter] of [...pending.entries()]) {
    pending.delete(id)
    waiter.reject(error)
  }
}

function exitDescription() {
  if (spawnError !== undefined) return spawnError.message
  if (exitInfo === undefined) return 'process exited'
  if (exitInfo.error !== undefined) return exitInfo.error.message
  const code = exitInfo.code === null || exitInfo.code === undefined ? 'null' : String(exitInfo.code)
  const signal = exitInfo.signal === null || exitInfo.signal === undefined ? 'none' : String(exitInfo.signal)
  return `code=${code}, signal=${signal}`
}

child.once('error', (error) => {
  spawnError = error
  if (!exited) {
    exited = true
    exitInfo = { error }
    rejectAllPending(new Error(`dsh failed to start: ${error.message}`))
    exitResolve(exitInfo)
  }
})

child.once('exit', (code, signal) => {
  exited = true
  exitInfo = { code, signal }
  rejectAllPending(new Error(`dsh exited before completing request (code=${code}, signal=${signal})`))
  exitResolve(exitInfo)
})

child.stdin.on('error', (error) => {
  stdinError = error
  rejectAllPending(new Error(`sdk-drive stdin error: ${error?.message ?? String(error)}`))
})

function killChild(signal) {
  if (exited || !child.pid) return false
  if (!isWindows) {
    try {
      process.kill(-child.pid, signal)
      return true
    } catch (error) {
      if (error?.code !== 'ESRCH') {
        // Fall back to killing the child itself below.
      }
    }
  }
  try {
    child.kill(signal)
    return true
  } catch {
    return false
  }
}

function destroyStdio() {
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    try { stream?.destroy() } catch { /* ignore */ }
  }
}

function send(message) {
  if (exited || spawnError !== undefined) {
    throw new Error(`dsh is not running${spawnError === undefined ? '' : `: ${spawnError.message}`}`)
  }
  if (child.stdin.destroyed || child.stdin.writableEnded) throw new Error('dsh stdin is closed')
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
}

function request(method, params, timeoutMs) {
  if (exited || spawnError !== undefined) {
    return Promise.reject(new Error(`dsh is not running${spawnError === undefined ? '' : `: ${spawnError.message}`}`))
  }
  const id = nextId++
  return new Promise((resolve, reject) => {
    let timer
    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
    }
    const waiter = {
      resolve(value) {
        cleanup()
        resolve(value)
      },
      reject(error) {
        cleanup()
        reject(error)
      },
    }
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        if (!pending.has(id)) return
        pending.delete(id)
        reject(new Error(`${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref?.()
    }
    pending.set(id, waiter)
    try {
      send({ id, method, params })
    } catch (error) {
      pending.delete(id)
      waiter.reject(error)
    }
  })
}

function reply(message) {
  try {
    send(message)
  } catch {
    // The child may have exited while it was still asking a question.
  }
}

rl.on('line', (line) => {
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
      if (!autoAnswerQuestions) return
      const answers = questions.map((question, index) => {
        let entry
        if (Array.isArray(scriptedQuestionAnswers)) entry = scriptedQuestionAnswers[index]
        else if (scriptedQuestionAnswers !== null && typeof scriptedQuestionAnswers === 'object') {
          if (Object.hasOwn(scriptedQuestionAnswers, question.id)) entry = scriptedQuestionAnswers[question.id]
          else if (Object.hasOwn(scriptedQuestionAnswers, question.title)) entry = scriptedQuestionAnswers[question.title]
          else if (Object.hasOwn(scriptedQuestionAnswers, String(index))) entry = scriptedQuestionAnswers[String(index)]
        }
        let selected
        let custom
        if (Array.isArray(entry)) selected = entry.map(String)
        else if (typeof entry === 'string') { selected = []; custom = entry }
        else if (entry !== null && typeof entry === 'object') {
          selected = Array.isArray(entry.selected) ? entry.selected.map(String) : []
          if (typeof entry.custom === 'string') custom = entry.custom
        }
        if (selected === undefined) selected = question.options?.[0]?.label !== undefined ? [String(question.options[0].label)] : []
        return {
          id: question.id,
          selected,
          ...(custom !== undefined ? { custom } : {}),
        }
      })
      const sendAnswer = () => {
        reply({ id: frame.id, result: { answers } })
      }
      if (autoAnswerDelayMs > 0) {
        const timer = setTimeout(() => {
          pendingQuestionTimers.delete(timer)
          sendAnswer()
        }, autoAnswerDelayMs)
        timer.unref?.()
        pendingQuestionTimers.add(timer)
      } else {
        sendAnswer()
      }
    } else if (frame.method === 'approval/request') {
      reply({ id: frame.id, result: { outcome: 'allowed-once' } })
    } else {
      reply({ id: frame.id, error: { code: -32601, message: `unsupported ${frame.method}` } })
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
      const usage = event.data?.usage
      if (usage !== null && typeof usage === 'object') {
        usageByStep.set(`${event.data?.turn ?? ''}:${event.data?.step ?? ''}`, {
          inputTokens: Number.isFinite(usage.inputTokens) ? usage.inputTokens : 0,
          outputTokens: Number.isFinite(usage.outputTokens) ? usage.outputTokens : 0,
        })
      }
      const message = event.data?.message
      const text = (message?.content ?? [])
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('')
      if (text) process.stdout.write(`[assistant] ${text}\n`)
    } else if (type === 'assistant/attempt') {
      const key = `${event.data?.turn ?? ''}:${event.data?.step ?? ''}`
      if (!usageByStep.has(key) && Array.isArray(event.data?.stream)) {
        for (const entry of event.data.stream) {
          const chunk = entry?.type === 'chunk' ? entry.chunk : entry
          if (chunk?.type !== 'usage' || chunk.usage === null || typeof chunk.usage !== 'object') continue
          usageByStep.set(key, {
            inputTokens: Number.isFinite(chunk.usage.inputTokens) ? chunk.usage.inputTokens : 0,
            outputTokens: Number.isFinite(chunk.usage.outputTokens) ? chunk.usage.outputTokens : 0,
          })
        }
      }
    } else if (type === 'turn/end') {
      const reason = event.data?.reason
      if (reason?.kind === 'error') {
        const failure = reason.error ?? reason.failure
        turnFailure = {
          message: typeof failure?.message === 'string' && failure.message.length > 0 ? failure.message : 'model error',
          code: typeof failure?.code === 'string' ? failure.code : undefined,
        }
      }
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

function waitForExit(timeoutMs) {
  if (exited) return Promise.resolve(true)
  let timer
  return Promise.race([
    exitPromise.then(() => true),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs)
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

async function finish() {
  for (const timer of pendingQuestionTimers) clearTimeout(timer)
  pendingQuestionTimers.clear()
  try {
    await request('shutdown', undefined, shutdownTimeoutMs)
  } catch {
    // shutdown can close stdio before a response is read, or time out.
  }
  try {
    if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end()
  } catch {
    // ignore
  }
  if (await waitForExit(exitGraceMs)) return
  killChild('SIGTERM')
  if (await waitForExit(termGraceMs)) return
  killChild('SIGKILL')
  if (await waitForExit(killGraceMs)) return
  throw new Error(`dsh did not exit after SIGKILL (pid=${child.pid})`)
}


async function contentBlocksFromEnv(task, fileEnv, rawEnv) {
  const file = process.env[fileEnv]
  if (file !== undefined && file !== '') {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    if (!Array.isArray(parsed) || parsed.length === 0) throw new Error(`${fileEnv} must contain a non-empty JSON array`)
    return parsed
  }
  const raw = process.env[rawEnv]
  if (raw !== undefined && raw !== '') {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed) || parsed.length === 0) throw new Error(`${rawEnv} must contain a non-empty JSON array`)
    return parsed
  }
  return undefined
}

async function initialContentBlocks(task) {
  if (shouldResume) {
    const resumed = await contentBlocksFromEnv(
      task,
      'CODEX_SDK_RESUME_CONTENT_BLOCKS_FILE',
      'CODEX_SDK_RESUME_CONTENT_BLOCKS',
    )
    if (resumed !== undefined) return resumed
  }
  return await contentBlocksFromEnv(task, 'CODEX_SDK_CONTENT_BLOCKS_FILE', 'CODEX_SDK_CONTENT_BLOCKS')
    ?? [{ type: 'text', text: task }]
}

async function main() {
  await request('initialize', {
    cwd,
    provider,
    model,
    ...(reasoningEffort === '' ? {} : { reasoningEffort }),
    approvalRequests: true,
    capabilities: { userQuestions: true },
  })
  if (shouldResume) {
    await request('session/resume', { sessionId: activeSessionId })
  }
  // `session/query` dispatches slash commands to the native command registry
  // and ordinary text to the model; `session/prompt` always prompts the model.
  const contentBlocks = await initialContentBlocks(task)
  const dispatch = (blocks) => request(usePromptMethod ? 'session/prompt' : 'session/query', {
    sessionId: activeSessionId,
    contentBlocks: blocks,
  })
  const result = await dispatch(contentBlocks)
  if (result?.kind === 'command') {
    process.stdout.write(`[session] ${activeSessionId} command=${result.execution?.result?.kind}:${result.execution?.result?.text ?? ''}\n`)
  } else {
    process.stdout.write(`[session] ${activeSessionId} message=${result?.messageId}\n`)
  }
  await request('session/wait', { sessionId: activeSessionId })
  const settleMs = Number(process.env.CODEX_SDK_SETTLE_MS || 0)
  if (settleMs > 0) await new Promise((resolve) => setTimeout(resolve, settleMs))
  const followupBlocks = await contentBlocksFromEnv(
    undefined,
    'CODEX_SDK_FOLLOWUP_CONTENT_BLOCKS_FILE',
    'CODEX_SDK_FOLLOWUP_CONTENT_BLOCKS',
  )
  const followups = [
    followupBlocks === undefined ? process.env.CODEX_SDK_FOLLOWUP : undefined,
    process.env.CODEX_SDK_FOLLOWUP2,
  ].filter((text) => text !== undefined && text.length > 0)
  const followupInputs = [
    ...(followupBlocks === undefined ? [] : [followupBlocks]),
    ...followups.map((text) => [{ type: 'text', text }]),
  ]
  for (const blocks of followupInputs) {
    const second = await dispatch(blocks)
    if (second?.kind === 'command') {
      process.stdout.write(`[session] ${activeSessionId} command=${second.execution?.result?.kind}:${second.execution?.result?.text ?? ''}\n`)
    } else {
      process.stdout.write(`[session] ${activeSessionId} message=${second?.messageId}\n`)
    }
    await request('session/wait', { sessionId: activeSessionId })
  }
  if (turnFailure !== undefined) process.stderr.write(`ERROR: ${turnFailure.message}\n`)
  const suppressContentFilterUsage = turnFailure?.code === 'TRANSPORT'
    && /Incomplete response returned, reason: content_filter/.test(turnFailure.message ?? '')
  const totalTokens = [...usageByStep.values()].reduce((sum, usage) => sum + usage.inputTokens + usage.outputTokens, 0)
  if (totalTokens > 0 && !suppressContentFilterUsage) process.stdout.write(`tokens used\n${totalTokens}\n`)
  await finish()
  if (turnFailure !== undefined) process.exitCode = 1
}

const overallTimeout = setTimeout(() => {
  console.error(`sdk-drive timed out after ${overallTimeoutMs}ms`)
  killChild('SIGKILL')
  destroyStdio()
  process.exit(124)
}, overallTimeoutMs)

function onSignal(signal) {
  killChild('SIGKILL')
  destroyStdio()
  process.exit(signal === 'SIGINT' ? 130 : 143)
}
process.once('SIGINT', () => onSignal('SIGINT'))
process.once('SIGTERM', () => onSignal('SIGTERM'))

main()
  .then(() => {
    clearTimeout(overallTimeout)
  })
  .catch((error) => {
    clearTimeout(overallTimeout)
    const detail = stdinError === undefined ? '' : ` (stdin: ${stdinError.message})`
    console.error(`sdk-drive failed: ${error?.message ?? error}${detail}${exitInfo === undefined ? '' : ` [${exitDescription()}]`}`)
    killChild('SIGKILL')
    destroyStdio()
    process.exit(1)
  })
