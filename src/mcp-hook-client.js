// Minimal stdio MCP client for plugin MCP hook execution.
//
// DSH's host MCP tools run in a long-lived client connection whose process
// environment is fixed at startup, so a Codex plugin's PLUGIN_ROOT/PLUGIN_DATA
// environment cannot be injected per hook call. For plugin MCP hooks whose
// server is configured in Codex's readable config.toml `[mcp_servers.*]`, the
// bundle spawns a short-lived stdio MCP client with the plugin env overlaid.

import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { isOfficialNonInheritableEnvVar, isScrubbedEnvKey } from './env.js'

const DEFAULT_PROTOCOL_VERSION = '2025-11-25'
const MAX_STDOUT_BYTES = 2_000_000
const MAX_STDERR_BYTES = 200_000

function killTree(child, signal) {
  try {
    if (child?.pid !== undefined) process.kill(-child.pid, signal)
    else child?.kill?.(signal)
  } catch {
    try {
      child?.kill?.(signal)
    } catch {
      // already gone
    }
  }
}

/**
 * Call one MCP tool against a configured stdio server with merged env.
 * Returns the same result shape as the host MCP hook path.
 */
export function callMcpServerTool({
  config,
  server,
  tool,
  input,
  baseEnv = {},
  pluginEnv = {},
  envMode,
  cwd,
  timeoutMs = 600_000,
  signal,
}) {
  return new Promise((resolve) => {
    // baseEnv is already built by hookChildEnv; still strip official
    // non-inheritable names defensively. config.env/pluginEnv are merged
    // afterwards, so they must pass the same filter (scrubbed mode also
    // removes credential/DSH_* names, matching command hooks).
    const env = {}
    const applyEnv = (source, scrub) => {
      if (source === null || source === undefined || typeof source !== 'object') return
      for (const [key, value] of Object.entries(source)) {
        if (value === undefined) continue
        if (isOfficialNonInheritableEnvVar(key)) continue
        if (scrub && isScrubbedEnvKey(key)) continue
        env[key] = value
      }
    }
    applyEnv(baseEnv, false)
    applyEnv(config?.env, envMode === 'scrubbed')
    applyEnv(pluginEnv, envMode === 'scrubbed')
    const args = Array.isArray(config?.args) ? config.args : []
    let child
    try {
      child = spawn(config.command, args, {
        cwd: typeof config.cwd === 'string' && config.cwd.length > 0 ? config.cwd : cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
        windowsHide: true,
      })
    } catch (error) {
      resolve({
        exitCode: undefined,
        stdout: '',
        stderr: '',
        error: `MCP hook tool "${server}/${tool}" is unavailable: ${error?.message ?? String(error)}`,
        structuredContent: undefined,
      })
      return
    }
    const stdoutDecoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')
    let stdoutBuffer = ''
    let stdoutBytes = 0
    let stderr = ''
    let stderrBytes = 0
    let settled = false
    let initialized = false
    let callSent = false
    const pending = new Map()
    let nextId = 1
    let timer
    let killTimer
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(killTimer)
      signal?.removeEventListener('abort', onAbort)
      try { child.stdin?.end() } catch { /* ignore */ }
      killTree(child, 'SIGTERM')
      setTimeout(() => killTree(child, 'SIGKILL'), 100).unref?.()
      resolve(result)
    }
    const fail = (message) => finish({
      exitCode: undefined,
      stdout: '',
      stderr,
      error: message,
      structuredContent: undefined,
    })
    const onAbort = () => fail('hook aborted')
    const timerMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 600_000
    timer = setTimeout(() => fail(`hook timed out after ${timerMs / 1000}s`), timerMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) fail('hook aborted')
    const send = (message) => {
      try {
        child.stdin?.write(`${JSON.stringify(message)}\n`)
      } catch (error) {
        fail(`MCP tool failed: ${error?.message ?? String(error)}`)
      }
    }
    const request = (method, params) => new Promise((resolveRequest, rejectRequest) => {
      const id = nextId
      nextId += 1
      pending.set(id, { resolve: resolveRequest, reject: rejectRequest, method })
      send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })
    })
    const handleMessage = (message) => {
      if (message === null || typeof message !== 'object') return
      if (message.id === undefined) return
      const waiter = pending.get(message.id)
      if (waiter === undefined) return
      pending.delete(message.id)
      if (message.error !== undefined) {
        waiter.reject(new Error(message.error?.message ?? JSON.stringify(message.error)))
        return
      }
      waiter.resolve(message.result)
    }
    const handleLine = (line) => {
      const trimmed = line.trim()
      if (trimmed.length === 0) return
      let message
      try {
        message = JSON.parse(trimmed)
      } catch {
        return
      }
      handleMessage(message)
    }
    child.stdout?.on('data', (chunk) => {
      if (stdoutBytes >= MAX_STDOUT_BYTES) return
      const slice = chunk.length > MAX_STDOUT_BYTES - stdoutBytes ? chunk.subarray(0, MAX_STDOUT_BYTES - stdoutBytes) : chunk
      stdoutBytes += slice.length
      stdoutBuffer += stdoutDecoder.write(slice)
      let newline = stdoutBuffer.indexOf('\n')
      while (newline !== -1) {
        const line = stdoutBuffer.slice(0, newline)
        stdoutBuffer = stdoutBuffer.slice(newline + 1)
        handleLine(line)
        newline = stdoutBuffer.indexOf('\n')
      }
    })
    child.stderr?.on('data', (chunk) => {
      if (stderrBytes >= MAX_STDERR_BYTES) return
      const slice = chunk.length > MAX_STDERR_BYTES - stderrBytes ? chunk.subarray(0, MAX_STDERR_BYTES - stderrBytes) : chunk
      stderrBytes += slice.length
      stderr += stderrDecoder.write(slice)
    })
    child.on('error', (error) => {
      fail(`MCP hook tool "${server}/${tool}" is unavailable: ${error?.message ?? String(error)}`)
    })
    child.on('close', (code) => {
      stdoutBuffer += stdoutDecoder.end()
      if (stdoutBuffer.length > 0) handleLine(stdoutBuffer)
      stderr += stderrDecoder.end()
      if (!settled) {
        if (!initialized || !callSent) {
          fail(`MCP hook tool "${server}/${tool}" is unavailable`)
        } else {
          fail(`MCP tool failed: MCP server exited with code ${code ?? 'unknown'}`)
        }
      }
    })
    ;(async () => {
      try {
        await request('initialize', {
          protocolVersion: DEFAULT_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'codex-hooks-bridge', version: '0.1.0' },
        })
        initialized = true
        send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
        callSent = true
        const result = await request('tools/call', {
          name: tool,
          arguments: input ?? {},
        })
        if (settled) return
        const content = Array.isArray(result?.content) ? result.content : []
        const structuredContent = result?.structuredContent
        const stdout = content
          .filter((block) => block?.type === 'text' && typeof block.text === 'string')
          .map((block) => block.text)
          .join('\n')
        if (result?.isError === true) {
          finish({
            exitCode: undefined,
            stdout: '',
            stderr,
            error: `MCP tool returned an error: ${stdout}`,
            structuredContent,
          })
          return
        }
        finish({ exitCode: 0, stdout, stderr, error: undefined, structuredContent })
      } catch (error) {
        if (!settled) fail(`MCP tool failed: ${error?.message ?? String(error)}`)
      }
    })()
  })
}
