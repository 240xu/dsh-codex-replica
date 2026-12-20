// Helpers shared by the V2 multi-agent tools and the Responses transport.
//
// Codex's MultiAgentV2 renders inter-agent deliveries as `agent_message`
// items. Direct tool calls normally carry no `encrypted_function_args` (so the
// delivery uses `encrypted_content`), while a call whose response item carries
// an explicit empty `encrypted_function_args` list uses a plaintext
// `input_text` payload. DSH's subagent service serializes manager deliveries
// through its own agent-message wrapper, so a combined follow-up delivery is
// encoded into one text block with an opaque envelope and expanded back into
// individual `agent_message` items by the transport.

export const V2_DELIVERY_PREFIX = '[[codex-v2-deliveries:'
export const V2_DELIVERY_SUFFIX = ']]'

export function isPlaintextToolCall(item) {
  return Array.isArray(item?.encrypted_function_args) && item.encrypted_function_args.length === 0
}

export function encodeV2Deliveries(deliveries) {
  return `${V2_DELIVERY_PREFIX}${JSON.stringify(deliveries)}${V2_DELIVERY_SUFFIX}`
}

export function parseV2Deliveries(value) {
  if (typeof value !== 'string'
    || !value.startsWith(V2_DELIVERY_PREFIX)
    || !value.endsWith(V2_DELIVERY_SUFFIX)) return undefined
  const encoded = value.slice(V2_DELIVERY_PREFIX.length, value.length - V2_DELIVERY_SUFFIX.length)
  let parsed
  try {
    parsed = JSON.parse(encoded)
  } catch {
    return undefined
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return undefined
  const deliveries = []
  for (const entry of parsed) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return undefined
    if (entry.kind !== 'MESSAGE' && entry.kind !== 'NEW_TASK') return undefined
    if (typeof entry.payload !== 'string') return undefined
    deliveries.push({
      kind: entry.kind,
      payload: entry.payload,
      plaintext: entry.plaintext === true,
    })
  }
  return deliveries
}
