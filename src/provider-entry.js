// Host-level bundle row that registers Codex Replica provider bridge routes.
//
// The row accepts either a `bindings` array (the settings-managed form) or a
// legacy single-provider config object; each binding registers one DSH LLM
// adapter whose requests are shaped by this bundle's Codex Responses transport.

import { normalizeBindings } from './bridge-config.js'
import { registerBridgeSettingsRoutes } from './bridge-settings.js'
import { registerCodexProvider } from './provider.js'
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
  const bindings = normalizeBindings(config)
  const disposers = []
  const disposeAll = () => {
    while (disposers.length > 0) {
      const dispose = disposers.pop()
      try {
        if (typeof dispose === 'function') dispose()
      } catch {
        // Disposal is best effort during reload or rollback.
      }
    }
  }
  try {
    for (const binding of bindings) {
      if (binding.enabled === false) continue
      const transport = resolveTransport(binding)
      if (transport === 'responses') {
        const adapter = createCodexResponsesAdapter(ctx, { ...binding, provider: binding.provider })
        disposers.push(ctx.llm.registerAdapter([binding.provider], adapter))
      } else {
        disposers.push(registerCodexProvider(ctx, { ...binding, provider: binding.provider }))
      }
    }
  } catch (error) {
    disposeAll()
    throw error
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => disposeAll, 'codex-replica: provider adapters')
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (webCtx) => {
      webCtx.effect(() => registerBridgeSettingsRoutes(webCtx.webServer, {
        ctx,
        getConfig: () => ctx.fiber?.entry?.options?.config ?? config,
        getEntry: () => ctx.fiber?.entry,
      }), 'codex-replica: bridge settings routes')
    })
  }
}
