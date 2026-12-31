// Deterministic deferred-tool search shared by the tool_search compat tool and
// the Responses transport's deferred-tool activation. Keeping one scoring
// implementation guarantees the names promised in a tool_search result match
// the deferred tools exposed on the next request (including `limit`).


function pushSearchPart(parts, part) {
  if (typeof part !== 'string') return
  const trimmed = part.trim()
  if (trimmed.length > 0) parts.push(trimmed)
}

function appendSchemaSearchText(schema, parts) {
  if (schema === null || typeof schema !== 'object') return
  if (schema.description !== undefined) pushSearchPart(parts, String(schema.description))
  if (schema.properties !== null && typeof schema.properties === 'object') {
    for (const [name, child] of Object.entries(schema.properties)) {
      pushSearchPart(parts, name)
      appendSchemaSearchText(child, parts)
    }
  }
  if (Array.isArray(schema.items)) {
    for (const item of schema.items) appendSchemaSearchText(item, parts)
  } else if (schema.items !== undefined) {
    appendSchemaSearchText(schema.items, parts)
  }
  if (Array.isArray(schema.anyOf)) {
    for (const variant of schema.anyOf) appendSchemaSearchText(variant, parts)
  }
  if (Array.isArray(schema.any_of)) {
    for (const variant of schema.any_of) appendSchemaSearchText(variant, parts)
  }
}

// Mirrors codex-rs/tools/src/tool_search.rs default_tool_search_text for
// function tools: name, name with underscores as spaces, description, then
// schema descriptions/properties recursively.
export function toolSearchText(tool) {
  const parts = []
  const name = typeof tool?.name === 'string' ? tool.name : ''
  pushSearchPart(parts, name)
  pushSearchPart(parts, name.replaceAll('_', ' '))
  pushSearchPart(parts, typeof tool?.description === 'string' ? tool.description : '')
  appendSchemaSearchText(tool?.parameters, parts)
  return parts.join(' ')
}

export const DEFERRED_TOOL_ORDER = [
  'spawn_agent',
  'resume_agent',
  'close_agent',
  'wait_agent',
  'send_input',
  'request_user_input',
  'get_goal',
  'create_goal',
  'update_goal',
]

export const DEFERRED_TOOL_NAMES = new Set(DEFERRED_TOOL_ORDER)

// Tools exposed in a named Responses API namespace use the namespace's name
// and description as the leading default_tool_search_text parts upstream.
export const BUILTIN_TOOL_NAMESPACES = new Map([
  ['request_user_input', { name: 'message_user', description: 'Ask the user questions.' }],
  ['get_goal', { name: 'goals', description: 'Tools in the goals namespace.' }],
  ['create_goal', { name: 'goals', description: 'Tools in the goals namespace.' }],
  ['update_goal', { name: 'goals', description: 'Tools in the goals namespace.' }],
])

// Custom search_text values from upstream
// codex-rs/core/src/tools/handlers/multi_agents/*.rs search_info().
export const CUSTOM_TOOL_SEARCH_TEXTS = Object.freeze({
  spawn_agent: 'spawn_agent spawn agent subagent sub-agent delegate delegation parallel work worker explorer no-apps fork model reasoning',
  close_agent: 'close_agent close shutdown stop agent subagent thread status target',
  resume_agent: 'resume_agent resume reopen closed agent subagent thread id target',
  send_input: 'send_input send message existing agent subagent follow up interrupt redirect queue target',
  wait_agent: 'wait_agent wait agent subagent status final result complete timeout targets',
})


import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import {
  mcpToolSearchText,
} from './mcp-tools.js'
import {
  isMcpToolDefinition,
  mcpKnownServersFromConfig,
  mcpToolCollisionInfo,
} from './mcp-compat.js'

const require = createRequire(import.meta.url)
const snowballStemmer = require('../vendor/snowball-stemmers.cjs').newStemmer('english')

const ENGLISH_STOPWORDS = new Set([
  "i",
  "me",
  "my",
  "myself",
  "we",
  "our",
  "ours",
  "ourselves",
  "you",
  "you're",
  "you've",
  "you'll",
  "you'd",
  "your",
  "yours",
  "yourself",
  "yourselves",
  "he",
  "him",
  "his",
  "himself",
  "she",
  "she's",
  "her",
  "hers",
  "herself",
  "it",
  "it's",
  "its",
  "itself",
  "they",
  "them",
  "their",
  "theirs",
  "themselves",
  "what",
  "which",
  "who",
  "whom",
  "this",
  "that",
  "that'll",
  "these",
  "those",
  "am",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "have",
  "has",
  "had",
  "having",
  "do",
  "does",
  "did",
  "doing",
  "a",
  "an",
  "the",
  "and",
  "but",
  "if",
  "or",
  "because",
  "as",
  "until",
  "while",
  "of",
  "at",
  "by",
  "for",
  "with",
  "about",
  "against",
  "between",
  "into",
  "through",
  "during",
  "before",
  "after",
  "above",
  "below",
  "to",
  "from",
  "up",
  "down",
  "in",
  "out",
  "on",
  "off",
  "over",
  "under",
  "again",
  "further",
  "then",
  "once",
  "here",
  "there",
  "when",
  "where",
  "why",
  "how",
  "all",
  "any",
  "both",
  "each",
  "few",
  "more",
  "most",
  "other",
  "some",
  "such",
  "no",
  "nor",
  "not",
  "only",
  "own",
  "same",
  "so",
  "than",
  "too",
  "very",
  "s",
  "t",
  "can",
  "will",
  "just",
  "don",
  "don't",
  "should",
  "should've",
  "now",
  "d",
  "ll",
  "m",
  "o",
  "re",
  "ve",
  "y",
  "ain",
  "aren",
  "aren't",
  "couldn",
  "couldn't",
  "didn",
  "didn't",
  "doesn",
  "doesn't",
  "hadn",
  "hadn't",
  "hasn",
  "hasn't",
  "haven",
  "haven't",
  "isn",
  "isn't",
  "ma",
  "mightn",
  "mightn't",
  "mustn",
  "mustn't",
  "needn",
  "needn't",
  "shan",
  "shan't",
  "shouldn",
  "shouldn't",
  "wasn",
  "wasn't",
  "weren",
  "weren't",
  "won",
  "won't",
  "wouldn",
  "wouldn't",
])

function stemEnglish(word) {
  return snowballStemmer.stem(word)
}

const DEUNICODE_MAPPING = readFileSync(fileURLToPath(new URL('../vendor/deunicode-mapping.txt', import.meta.url)))
const DEUNICODE_POINTERS = readFileSync(fileURLToPath(new URL('../vendor/deunicode-pointers.bin', import.meta.url)))

// Port of deunicode 1.6.2 deunicode_with_tofu_cow (src/lib.rs:106-136,152-170).
function deunicodeWithTofu(text) {
  const input = String(text ?? '')
  let out = ''
  for (const ch of input) {
    const cp = ch.codePointAt(0)
    if (cp < 0x7f) {
      out += ch
      continue
    }
    const base = cp * 3
    if (base + 3 > DEUNICODE_POINTERS.length) {
      out += '[?]'
      continue
    }
    const len = DEUNICODE_POINTERS[base + 2]
    if (len <= 2) {
      out += DEUNICODE_POINTERS.subarray(base, base + len).toString('ascii')
    } else {
      const offset = DEUNICODE_POINTERS[base] | (DEUNICODE_POINTERS[base + 1] << 8)
      if (offset + len > DEUNICODE_MAPPING.length) out += '[?]'
      else out += DEUNICODE_MAPPING.subarray(offset, offset + len).toString('ascii')
    }
  }
  return out
}

function normalizeForSearch(text) {
  return deunicodeWithTofu(text)
}

const wordSegmenter = new Intl.Segmenter(undefined, { granularity: 'word' })

export function tokenizeSearchText(text) {
  const lower = normalizeForSearch(text).toLowerCase()
  const out = []
  for (const segment of wordSegmenter.segment(lower)) {
    if (segment.isWordLike !== true) continue
    const word = segment.segment
    if (ENGLISH_STOPWORDS.has(word)) continue
    const stemmed = stemEnglish(word)
    if (stemmed.length > 0) out.push(stemmed)
  }
  return out
}

export function bm25SearchTexts(texts, query) {
  const docs = (Array.isArray(texts) ? texts : []).map((text) => tokenizeSearchText(text))
  const queryTokens = tokenizeSearchText(query)
  if (docs.length === 0 || queryTokens.length === 0) return []
  const avgdl = docs.reduce((sum, tokens) => sum + tokens.length, 0) / docs.length
  const effectiveAvgdl = avgdl > 0 ? avgdl : 256
  const k1 = 1.2
  const b = 0.75
  const df = new Map()
  const docValues = docs.map((tokens) => {
    const counts = new Map()
    for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1)
    const values = new Map()
    for (const [token, tf] of counts) {
      df.set(token, (df.get(token) ?? 0) + 1)
      const value = (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (tokens.length / effectiveAvgdl)))
      values.set(token, value)
    }
    return values
  })
  const N = docs.length
  const scored = []
  for (let index = 0; index < docs.length; index += 1) {
    let score = 0
    for (const token of queryTokens) {
      const tokenDf = df.get(token) ?? 0
      if (tokenDf === 0) continue
      const idf = Math.log(1 + (N - tokenDf + 0.5) / (tokenDf + 0.5))
      score += idf * (docValues[index].get(token) ?? 0)
    }
    if (score > 0) scored.push({ index, score })
  }
  scored.sort((left, right) => right.score - left.score || left.index - right.index)
  return scored
}

export function searchDeferredTools(tools, query, limit = 8, options = {}) {
  const lower = String(query ?? '').trim().toLowerCase()
  if (lower.length === 0) return []
  const list = Array.isArray(tools) ? tools : []
  const registered = new Map(list.map((tool) => [tool?.name, tool]))
  const knownServers = mcpKnownServersFromConfig(options, list)
  const collision = mcpToolCollisionInfo(list, knownServers)
  const names = DEFERRED_TOOL_ORDER.filter((name) => registered.has(name))
  const mcpNames = []
  for (const tool of list) {
    const name = tool?.name
    if (typeof name !== 'string' || !name.startsWith('mcp__')) continue
    if (!isMcpToolDefinition(tool, knownServers)) continue
    if (collision.excluded.has(name)) continue
    if (!registered.has(name) || mcpNames.includes(name)) continue
    mcpNames.push(name)
  }
  const deferred = [...names, ...mcpNames]
  if (deferred.length === 0) return []
  const texts = deferred.map((name) => {
    if (CUSTOM_TOOL_SEARCH_TEXTS[name] !== undefined) return CUSTOM_TOOL_SEARCH_TEXTS[name]
    if (name.startsWith('mcp__')) return mcpToolSearchText(registered.get(name), knownServers, options)
    const namespace = BUILTIN_TOOL_NAMESPACES.get(name)
    const text = toolSearchText(registered.get(name))
    return namespace === undefined ? text : `${namespace.name} ${namespace.description} ${text}`
  })
  const matches = bm25SearchTexts(texts, lower)
  const ranked = matches.length > 0
    ? matches.map((entry) => deferred[entry.index])
    : (() => {
        // Fallback for queries whose tokens all stem/stopword away: preserve
        // substring matching on deferred tool names like Codex's names list.
        const scored = []
        for (const name of deferred) {
          const nameLower = name.toLowerCase()
          let score = 0
          if (nameLower === lower) score += 100
          else if (nameLower.includes(lower)) score += 20
          if (score > 0) scored.push({ name, score })
        }
        return scored.sort((left, right) => right.score - left.score).map((entry) => entry.name)
      })()
  return ranked.slice(0, limit)
}
