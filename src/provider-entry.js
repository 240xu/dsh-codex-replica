// Host-level bundle row that registers the `codex-replica` model route.

import { createCodexForwardingAdapter, registerCodexProvider } from './provider.js'
import { createCodexResponsesAdapter } from './responses-transport.js'

export const name = 'codex-replica-provider'
export const inject = ['llm']

export function resolveTransport(config = {}) {
  const transport = config.transport ?? 'responses'
  if (transport === 'responses') return 'responses'
  if (transport === 'chat-completions' || transport === 'forward') return 'chat-completions'
  throw new Error(`codex-replica: unsupported transport "${String(transport)}" (expected responses, chat-completions, or forward)`)
}

export function apply(ctx, config = {}) {
  if (resolveTransport(config) === 'responses') {
    const provider = config.provider || 'codex-replica'
    const adapter = createCodexResponsesAdapter(ctx, { ...config, provider })
    ctx.llm.registerAdapter([provider], adapter)
    return
  }
  registerCodexProvider(ctx, config)
}
