// Timeline report evidence conversion.
//
// DSH timeline reports receive the main conversation prefix, including tool
// calls and tool results. Codex's auxiliary request builder only accepts
// system/developer/user/assistant message roles, so turn those low-trust
// records into clearly delimited textual evidence instead of executable tool
// calls or binary attachment payloads.

const EVIDENCE_OPEN = '<tool_evidence untrusted="true">'
const EVIDENCE_CLOSE = '</tool_evidence>'

function stringValue(value) {
  return typeof value === 'string' ? value : String(value ?? '')
}

function jsonForDelimiter(value) {
  // Escaping angle brackets keeps arbitrary tool text from closing the
  // delimiter while JSON.parse still reconstructs the original data.
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
}

export function reportEvidenceText(payload) {
  return `${EVIDENCE_OPEN}\n${jsonForDelimiter(payload)}\n${EVIDENCE_CLOSE}`
}

function safeImageEvidence(attachment) {
  const ref = attachment !== null && typeof attachment === 'object' ? attachment : {}
  const out = { type: 'image', omitted: 'binary' }
  if (typeof ref.name === 'string' && ref.name.length > 0) out.name = ref.name
  if (typeof ref.mediaType === 'string' && ref.mediaType.length > 0) out.media_type = ref.mediaType
  for (const field of ['bytes', 'width', 'height']) {
    if (Number.isFinite(ref[field])) out[field] = ref[field]
  }
  return out
}

function safeFileEvidence(attachment) {
  const ref = attachment !== null && typeof attachment === 'object' ? attachment : {}
  const out = { type: 'file', omitted: 'binary' }
  if (typeof ref.name === 'string' && ref.name.length > 0) out.name = ref.name
  if (Number.isFinite(ref.bytes)) out.bytes = ref.bytes
  return out
}

function nonTextEvidence(blockType) {
  return {
    type: typeof blockType === 'string' && blockType.length > 0 ? blockType : 'unknown',
    omitted: 'content',
  }
}

function serializeToolContent(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  if (!Array.isArray(content)) return []
  const out = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' || block.type === 'input_text' || block.type === 'output_text') {
      out.push({ type: 'text', text: stringValue(block.text) })
    } else if (block.type === 'image') {
      out.push(safeImageEvidence(block.attachment))
    } else if (block.type === 'file') {
      out.push(safeFileEvidence(block.attachment))
    } else if (block.type === 'reasoning') {
      out.push({ type: 'reasoning', omitted: 'content' })
    } else if (block.type !== 'tool-addition' && block.type !== 'tool-removal') {
      out.push(nonTextEvidence(block.type))
    }
  }
  return out
}

function assistantEvidenceSource(source, fallbackModel = 'assistant') {
  const provider = typeof source?.provider === 'string' && source.provider.length > 0
    ? source.provider
    : 'report-evidence'
  const model = typeof source?.model === 'string' && source.model.length > 0
    ? source.model
    : fallbackModel
  return { kind: 'model', provider, model }
}

function convertAssistantContent(content, callNames) {
  if (!Array.isArray(content)) return { content, changed: false }
  let changed = false
  const out = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') {
      changed = true
      continue
    }
    if (block.type === 'text') {
      out.push(block)
      continue
    }
    if (block.type === 'input_text' || block.type === 'output_text') {
      changed = true
      out.push({ type: 'text', text: stringValue(block.text) })
      continue
    }
    changed = true
    if (block.type === 'tool-call') {
      const callId = stringValue(block.id)
      const name = stringValue(block.name)
      if (callId.length > 0) callNames.set(callId, name)
      out.push({
        type: 'text',
        text: reportEvidenceText({
          kind: 'tool_call',
          call_id: callId,
          name,
          arguments: stringValue(block.arguments),
        }),
      })
    } else if (block.type === 'reasoning') {
      out.push({ type: 'text', text: reportEvidenceText({ kind: 'reasoning', omitted: 'content' }) })
    } else if (block.type === 'image') {
      out.push({ type: 'text', text: reportEvidenceText(safeImageEvidence(block.attachment)) })
    } else if (block.type === 'file') {
      out.push({ type: 'text', text: reportEvidenceText(safeFileEvidence(block.attachment)) })
    } else if (block.type !== 'tool-addition' && block.type !== 'tool-removal') {
      out.push({ type: 'text', text: reportEvidenceText(nonTextEvidence(block.type)) })
    }
  }
  return { content: out, changed }
}

function stripToolSchemaBlocks(content) {
  if (!Array.isArray(content)) return { content, changed: false }
  const filtered = content.filter((block) => block?.type !== 'tool-addition' && block?.type !== 'tool-removal')
  if (filtered.length === content.length) return { content, changed: false }
  return { content: filtered, changed: true }
}

/**
 * Convert timeline-report message evidence into textual assistant records while
 * preserving message order. The transformation is idempotent: converted
 * messages contain only text blocks, and tool results have already moved out of
 * the `tool` role.
 */
export function convertTimelineReportMessages(messages) {
  if (!Array.isArray(messages)) return messages
  const out = []
  const callNames = new Map()
  let lastAssistantProvider
  let lastAssistantModel
  for (const message of messages) {
    if (message === null || typeof message !== 'object') {
      out.push(message)
      continue
    }
    if (message.role === 'assistant') {
      if (typeof message.source?.provider === 'string') lastAssistantProvider = message.source.provider
      if (typeof message.source?.model === 'string') lastAssistantModel = message.source.model
      const converted = convertAssistantContent(message.content, callNames)
      if (!converted.changed) {
        out.push(message)
        continue
      }
      if (converted.content.length === 0) continue
      out.push({
        ...message,
        source: assistantEvidenceSource(message.source),
        content: converted.content,
      })
      continue
    }
    if (message.role === 'tool') {
      const callId = stringValue(message.toolCallId ?? message.source?.callId)
      const payload = {
        kind: 'tool_result',
        call_id: callId,
        ...(callNames.has(callId) ? { name: callNames.get(callId) } : {}),
        is_error: message.isError === true,
        content: serializeToolContent(message.content),
      }
      out.push({
        ...message,
        role: 'assistant',
        source: {
          kind: 'model',
          provider: lastAssistantProvider ?? 'report-evidence',
          model: lastAssistantModel ?? 'tool-result',
        },
        content: [{ type: 'text', text: reportEvidenceText(payload) }],
      })
      continue
    }
    const stripped = stripToolSchemaBlocks(message.content)
    if (!stripped.changed) {
      out.push(message)
      continue
    }
    if (stripped.content.length > 0) out.push({ ...message, content: stripped.content })
  }
  return out
}
