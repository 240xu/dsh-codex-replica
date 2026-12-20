// Minimal, dependency-free YAML subset used by Codex skill metadata.
//
// Official Codex parses SKILL.md frontmatter and agents/openai.yaml with
// serde_yaml. The replica only needs mappings/sequences/scalars for those two
// files, so this module implements the relevant YAML 1.2 core-schema subset:
// block and flow collections, quoted/plain/block scalars, comments, anchors,
// aliases, document markers, and strict type classification. Unsupported or
// malformed input throws so callers can apply the same fail-open/skip rules as
// official Codex.

export class YamlScalar {
  constructor(kind, raw, value) {
    this.kind = kind
    this.raw = raw
    this.value = value
  }
}

export function isYamlScalar(value) {
  return value instanceof YamlScalar
}

export function scalarText(value) {
  if (!(value instanceof YamlScalar)) return undefined
  if (value.kind === 'null') return undefined
  return value.raw
}

export function scalarBoolean(value) {
  if (!(value instanceof YamlScalar)) return { ok: false }
  if (value.kind === 'bool') return { ok: true, value: value.value }
  if (value.kind === 'null') return { ok: true, value: null }
  return { ok: false }
}

function nullScalar() {
  return new YamlScalar('null', '', null)
}

function classifyPlainScalar(raw) {
  if (raw === '' || raw === '~' || raw === 'null' || raw === 'Null' || raw === 'NULL') {
    return new YamlScalar('null', raw, null)
  }
  if (raw === 'true' || raw === 'True' || raw === 'TRUE') {
    return new YamlScalar('bool', raw, true)
  }
  if (raw === 'false' || raw === 'False' || raw === 'FALSE') {
    return new YamlScalar('bool', raw, false)
  }
  if (/^[-+]?(?:0|[1-9][0-9_]*)$/.test(raw)
    || /^[-+]?(?:[0-9][0-9_]*)?\.[0-9_]+(?:[eE][-+]?[0-9]+)?$/.test(raw)
    || /^[-+]?[0-9][0-9_]*[eE][-+]?[0-9]+$/.test(raw)
    || /^0x[0-9a-fA-F_]+$/.test(raw)
    || /^0o[0-7_]+$/.test(raw)) {
    const normalized = raw.replaceAll('_', '')
    const value = Number(normalized)
    return new YamlScalar('number', raw, Number.isNaN(value) ? raw : value)
  }
  return new YamlScalar('string', raw, raw)
}

function isWhitespaceChar(ch) {
  return /\s/u.test(ch)
}

function trimUnicode(value) {
  return value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '')
}

function stripComment(raw) {
  let quote = undefined
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (quote !== undefined) {
      if (quote === '"' && ch === '\\') { i += 1; continue }
      if (ch === quote) {
        if (quote === "'" && raw[i + 1] === "'") { i += 1; continue }
        quote = undefined
      }
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '#' && (i === 0 || isWhitespaceChar(raw[i - 1]))) {
      return raw.slice(0, i)
    }
  }
  return raw
}

function leadingSpaces(line) {
  let i = 0
  while (i < line.length && line[i] === ' ') i += 1
  if (line[i] === '\t') {
    throw new Error('tab indentation is not allowed in YAML')
  }
  return i
}

function isBlankOrComment(line) {
  const trimmed = line.trimStart()
  return trimmed === '' || trimmed.startsWith('#')
}

function splitLines(text) {
  const lines = String(text).split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].endsWith('\r')) lines[i] = lines[i].slice(0, -1)
  }
  return lines
}

function findMappingColon(text) {
  let quote
  let bracketDepth = 0
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote !== undefined) {
      if (quote === '"' && ch === '\\') { i += 1; continue }
      if (ch === quote) {
        if (quote === "'" && text[i + 1] === "'") { i += 1; continue }
        quote = undefined
      }
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '[' || ch === '{') { bracketDepth += 1; continue }
    if (ch === ']' || ch === '}') { bracketDepth = Math.max(0, bracketDepth - 1); continue }
    if (ch === ':' && bracketDepth === 0) {
      const next = text[i + 1]
      if (next === undefined || isWhitespaceChar(next)) return i
    }
  }
  return -1
}

function unquoteKey(text) {
  const trimmed = trimUnicode(text)
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return parseDoubleQuoted(trimmed).value
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return parseSingleQuoted(trimmed).value
  }
  return trimmed
}

function parseDoubleQuoted(text, start = 0) {
  if (text[start] !== '"') throw new Error('expected double-quoted scalar')
  let value = ''
  let i = start + 1
  while (i < text.length) {
    const ch = text[i]
    if (ch === '"') return { value, end: i + 1 }
    if (ch === '\\') {
      i += 1
      if (i >= text.length) throw new Error('unterminated escape in double-quoted scalar')
      const esc = text[i]
      switch (esc) {
        case '0': value += '\0'; break
        case 'a': value += '\x07'; break
        case 'b': value += '\b'; break
        case 't': value += '\t'; break
        case 'n': value += '\n'; break
        case 'v': value += '\v'; break
        case 'f': value += '\f'; break
        case 'r': value += '\r'; break
        case 'e': value += '\x1b'; break
        case ' ': value += ' '; break
        case '"': value += '"'; break
        case '/': value += '/'; break
        case '\\': value += '\\'; break
        case 'N': value += '\u0085'; break
        case '_': value += '\u00a0'; break
        case 'L': value += '\u2028'; break
        case 'P': value += '\u2029'; break
        case 'x': {
          const hex = text.slice(i + 1, i + 3)
          if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new Error('invalid \\x escape')
          value += String.fromCharCode(parseInt(hex, 16))
          i += 2
          break
        }
        case 'u': {
          const hex = text.slice(i + 1, i + 5)
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new Error('invalid \\u escape')
          value += String.fromCharCode(parseInt(hex, 16))
          i += 4
          break
        }
        case 'U': {
          const hex = text.slice(i + 1, i + 9)
          if (!/^[0-9a-fA-F]{8}$/.test(hex)) throw new Error('invalid \\U escape')
          value += String.fromCodePoint(parseInt(hex, 16))
          i += 8
          break
        }
        default:
          throw new Error(`unknown escape \\${esc}`)
      }
      i += 1
      continue
    }
    value += ch
    i += 1
  }
  throw new Error('unterminated double-quoted scalar')
}

function parseSingleQuoted(text, start = 0) {
  if (text[start] !== "'") throw new Error('expected single-quoted scalar')
  let value = ''
  let i = start + 1
  while (i < text.length) {
    const ch = text[i]
    if (ch === "'") {
      if (text[i + 1] === "'") {
        value += "'"
        i += 2
        continue
      }
      return { value, end: i + 1 }
    }
    value += ch
    i += 1
  }
  throw new Error('unterminated single-quoted scalar')
}

function parseQuotedAt(text, start) {
  if (text[start] === '"') return parseDoubleQuoted(text, start)
  if (text[start] === "'") return parseSingleQuoted(text, start)
  throw new Error('expected quoted scalar')
}

class FlowParser {
  constructor(text, anchors) {
    this.text = text
    this.pos = 0
    this.anchors = anchors
  }

  skipWhitespaceAndComments() {
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos]
      if (/\s/u.test(ch)) { this.pos += 1; continue }
      if (ch === '#' && (this.pos === 0 || /\s/u.test(this.text[this.pos - 1]))) {
        while (this.pos < this.text.length && this.text[this.pos] !== '\n') this.pos += 1
        continue
      }
      break
    }
  }

  parseValue() {
    this.skipWhitespaceAndComments()
    if (this.pos >= this.text.length) throw new Error('unexpected end of YAML flow value')
    const ch = this.text[this.pos]
    if (ch === '[') return this.parseSequence()
    if (ch === '{') return this.parseMapping()
    if (ch === '"' || ch === "'") {
      const quoted = parseQuotedAt(this.text, this.pos)
      this.pos = quoted.end
      return new YamlScalar('string', quoted.value, quoted.value)
    }
    if (ch === '*') {
      this.pos += 1
      const start = this.pos
      while (this.pos < this.text.length && !/[\s,\]}]/.test(this.text[this.pos])) this.pos += 1
      const name = this.text.slice(start, this.pos)
      if (!Object.hasOwn(this.anchors, name)) throw new Error(`unknown YAML alias *${name}`)
      return this.anchors[name]
    }
    if (ch === '&') {
      this.pos += 1
      const start = this.pos
      while (this.pos < this.text.length && !/\s/.test(this.text[this.pos])) this.pos += 1
      const name = this.text.slice(start, this.pos)
      const value = this.parseValue()
      this.anchors[name] = value
      return value
    }
    return this.parsePlain()
  }

  parsePlain() {
    const start = this.pos
    let value = ''
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos]
      if (ch === ',' || ch === ']' || ch === '}') break
      if (ch === ':' && (this.pos + 1 >= this.text.length || /[\s,\]}]/.test(this.text[this.pos + 1]))) break
      if (ch === '#' && this.pos > start && /\s/.test(this.text[this.pos - 1])) break
      value += ch
      this.pos += 1
    }
    const raw = value.trimEnd()
    if (raw.length === 0) throw new Error('empty YAML flow scalar')
    if (raw.includes(': ')) throw new Error('mapping values are not allowed in this context')
    return classifyPlainScalar(raw)
  }

  parseSequence() {
    this.pos += 1
    const items = []
    this.skipWhitespaceAndComments()
    if (this.text[this.pos] === ']') { this.pos += 1; return items }
    while (true) {
      this.skipWhitespaceAndComments()
      if (this.text[this.pos] === ']') { this.pos += 1; return items }
      items.push(this.parseValue())
      this.skipWhitespaceAndComments()
      if (this.text[this.pos] === ',') { this.pos += 1; continue }
      if (this.text[this.pos] === ']') { this.pos += 1; return items }
      throw new Error('expected "," or "]" in YAML flow sequence')
    }
  }

  parseMapping() {
    this.pos += 1
    const map = Object.create(null)
    this.skipWhitespaceAndComments()
    if (this.text[this.pos] === '}') { this.pos += 1; return map }
    while (true) {
      this.skipWhitespaceAndComments()
      if (this.text[this.pos] === '}') { this.pos += 1; return map }
      let key
      if (this.text[this.pos] === '"' || this.text[this.pos] === "'") {
        const quoted = parseQuotedAt(this.text, this.pos)
        this.pos = quoted.end
        key = quoted.value
      } else {
        const start = this.pos
        while (this.pos < this.text.length) {
          const ch = this.text[this.pos]
          if (ch === ':' || ch === ',' || ch === '}' || ch === '{' || ch === '[' || ch === ']') break
          this.pos += 1
        }
        key = this.text.slice(start, this.pos).trimEnd()
      }
      if (key.length === 0) throw new Error('empty YAML mapping key')
      if (Object.hasOwn(map, key)) throw new Error(`duplicate YAML key "${key}"`)
      this.skipWhitespaceAndComments()
      if (this.text[this.pos] !== ':') throw new Error('expected ":" in YAML flow mapping')
      this.pos += 1
      this.skipWhitespaceAndComments()
      if (this.text[this.pos] === ',' || this.text[this.pos] === '}') {
        map[key] = nullScalar()
      } else {
        map[key] = this.parseValue()
      }
      this.skipWhitespaceAndComments()
      if (this.text[this.pos] === ',') { this.pos += 1; continue }
      if (this.text[this.pos] === '}') { this.pos += 1; return map }
      throw new Error('expected "," or "}" in YAML flow mapping')
    }
  }
}

export function parseYamlValue(text) {
  const parser = new FlowParser(String(text), {})
  const value = parser.parseValue()
  parser.skipWhitespaceAndComments()
  if (parser.pos < parser.text.length) throw new Error('unexpected trailing YAML content')
  return value
}

class BlockParser {
  constructor(text) {
    this.lines = splitLines(text)
    this.anchors = {}
  }

  nextSignificant(index) {
    while (index < this.lines.length && isBlankOrComment(this.lines[index])) index += 1
    return index
  }

  parse() {
    let index = 0
    // Skip leading comments/blank lines and an optional document start marker.
    while (index < this.lines.length && isBlankOrComment(this.lines[index])) index += 1
    if (index >= this.lines.length) return nullScalar()
    if (trimUnicode(this.lines[index]) === '---') index += 1
    index = this.nextSignificant(index)
    if (index >= this.lines.length) return nullScalar()
    if (this.lines[index].trimStart().startsWith('...')) {
      const rest = this.nextSignificant(index + 1)
      if (rest < this.lines.length) throw new Error('unexpected content after YAML document end')
      return nullScalar()
    }
    const rootIndent = leadingSpaces(this.lines[index])
    const parsed = this.parseBlock(index, rootIndent)
    let rest = this.nextSignificant(parsed.nextIndex)
    if (rest < this.lines.length) {
      const trimmed = this.lines[rest].trimStart()
      if (trimmed === '...') {
        const after = this.nextSignificant(rest + 1)
        if (after < this.lines.length) throw new Error('unexpected content after YAML document end')
        return parsed.value
      }
      if (trimmed === '---') throw new Error('multiple YAML documents are not supported')
      throw new Error('unexpected trailing YAML content')
    }
    return parsed.value
  }

  parseBlock(index, indent) {
    const line = this.lines[index]
    const content = line.slice(indent)
    if (/^-($|\s)/.test(content)) return this.parseSequence(index, indent)
    return this.parseMapping(index, indent)
  }

  parseMapping(index, indent) {
    const map = Object.create(null)
    let current = index
    while (true) {
      current = this.nextSignificant(current)
      if (current >= this.lines.length) break
      const line = this.lines[current]
      const trimmedStart = line.trimStart()
      if (trimmedStart.startsWith('...') && leadingSpaces(line) === 0) break
      if (trimmedStart.startsWith('---') && leadingSpaces(line) === 0) break
      const lineIndent = leadingSpaces(line)
      if (lineIndent < indent) break
      if (lineIndent > indent) throw new Error('unexpected indentation in YAML mapping')
      const content = line.slice(indent)
      if (/^-($|\s)/.test(content)) break
      const colon = findMappingColon(content)
      if (colon === -1) throw new Error('expected a YAML mapping entry')
      const keyRaw = content.slice(0, colon)
      const key = unquoteKey(keyRaw)
      if (key.length === 0) throw new Error('empty YAML mapping key')
      if (Object.hasOwn(map, key)) throw new Error(`duplicate YAML key "${key}"`)
      const rest = content.slice(colon + 1)
      const parsed = this.parseValueAfterColon(rest, current, indent)
      map[key] = parsed.value
      current = parsed.nextIndex
      const next = this.nextSignificant(current)
      if (next < this.lines.length) {
        const nextLine = this.lines[next]
        const nextIndent = leadingSpaces(nextLine)
        const nextTrimmed = nextLine.trimStart()
        const atDocBoundary = nextIndent === 0 && (nextTrimmed.startsWith('---') || nextTrimmed.startsWith('...'))
        if (nextIndent > indent && !atDocBoundary) throw new Error('unexpected indentation in YAML mapping')
      }
    }
    return { value: map, nextIndex: current }
  }

  parseSequence(index, indent) {
    const items = []
    let current = index
    while (true) {
      current = this.nextSignificant(current)
      if (current >= this.lines.length) break
      const line = this.lines[current]
      const lineIndent = leadingSpaces(line)
      if (lineIndent < indent) break
      if (lineIndent > indent) throw new Error('unexpected indentation in YAML sequence')
      const content = line.slice(indent)
      if (!/^-($|\s)/.test(content)) break
      const afterDash = content.slice(1)
      if (afterDash.trim() === '' || afterDash.trimStart().startsWith('#')) {
        const next = this.nextSignificant(current + 1)
        if (next < this.lines.length && leadingSpaces(this.lines[next]) > indent) {
          const childIndent = leadingSpaces(this.lines[next])
          const child = this.parseBlock(next, childIndent)
          items.push(child.value)
          current = child.nextIndex
        } else {
          items.push(nullScalar())
          current += 1
        }
        continue
      }
      const itemText = afterDash.trimStart()
      const colon = findMappingColon(itemText)
      if (colon !== -1) {
        // Sequence item that begins an inline mapping entry; nested entries use
        // the conventional indent of the text after "- ".
        const map = Object.create(null)
        const key = unquoteKey(itemText.slice(0, colon))
        if (key.length === 0) throw new Error('empty YAML mapping key')
        const rest = itemText.slice(colon + 1)
        const valueIndent = indent + (content.length - afterDash.trimStart().length)
        const parsedValue = this.parseValueAfterColon(rest, current, indent)
        map[key] = parsedValue.value
        let next = this.nextSignificant(parsedValue.nextIndex)
        while (next < this.lines.length) {
          const nextLine = this.lines[next]
          const nextIndent = leadingSpaces(nextLine)
          if (nextIndent <= indent) break
          if (nextIndent !== valueIndent) throw new Error('unexpected indentation in YAML sequence mapping')
          const nextContent = nextLine.slice(nextIndent)
          const nextColon = findMappingColon(nextContent)
          if (nextColon === -1) throw new Error('expected a YAML mapping entry')
          const nextKey = unquoteKey(nextContent.slice(0, nextColon))
          if (Object.hasOwn(map, nextKey)) throw new Error(`duplicate YAML key "${nextKey}"`)
          const nextParsed = this.parseValueAfterColon(nextContent.slice(nextColon + 1), next, nextIndent)
          map[nextKey] = nextParsed.value
          next = this.nextSignificant(nextParsed.nextIndex)
        }
        items.push(map)
        current = next
        continue
      }
      const parsed = this.parseScalarText(itemText, current, indent, true)
      items.push(parsed.value)
      current = parsed.nextIndex
    }
    return { value: items, nextIndex: current }
  }

  parseValueAfterColon(rawRest, lineIndex, parentIndent) {
    const rest = rawRest.trimStart()
    if (rest === '' || rest.startsWith('#')) {
      const next = this.nextSignificant(lineIndex + 1)
      if (next < this.lines.length) {
        const nextLine = this.lines[next]
        const nextIndent = leadingSpaces(nextLine)
        const nextContent = nextLine.slice(nextIndent)
        if (nextIndent > parentIndent) {
          const child = this.parseBlock(next, nextIndent)
          return { value: child.value, nextIndex: child.nextIndex }
        }
        if (nextIndent === parentIndent && /^-($|\s)/.test(nextContent)) {
          const child = this.parseSequence(next, nextIndent)
          return { value: child.value, nextIndex: child.nextIndex }
        }
      }
      return { value: nullScalar(), nextIndex: lineIndex + 1 }
    }
    return this.parseScalarText(rawRest, lineIndex, parentIndent, false)
  }

  parseScalarText(rawRest, lineIndex, parentIndent, inSequenceItem) {
    const rest = rawRest.trimStart()
    if (rest.startsWith('|') || rest.startsWith('>')) {
      return this.parseBlockScalar(rest, lineIndex, parentIndent)
    }
    if (rest.startsWith('[') || rest.startsWith('{')) {
      return this.parseFlowFromLines(rest, lineIndex)
    }
    if (rest.startsWith('"') || rest.startsWith("'")) {
      const quoted = parseQuotedAt(rest, 0)
      const trailing = stripComment(rest.slice(quoted.end)).trim()
      if (trailing.length > 0) throw new Error('unexpected content after quoted YAML scalar')
      const next = this.nextSignificant(lineIndex + 1)
      if (next < this.lines.length && leadingSpaces(this.lines[next]) > parentIndent) {
        throw new Error('unexpected indentation after quoted YAML scalar')
      }
      return {
        value: new YamlScalar('string', quoted.value, quoted.value),
        nextIndex: lineIndex + 1,
      }
    }
    let scalar = stripComment(rest).trimEnd()
    if (scalar.startsWith('&')) {
      const match = /^&([^\s]+)(?:\s+(.*))?$/.exec(scalar)
      if (match === null) throw new Error('invalid YAML anchor')
      const anchorName = match[1]
      const remainder = match[2] ?? ''
      if (remainder.length === 0) {
        const next = this.nextSignificant(lineIndex + 1)
        if (next < this.lines.length && leadingSpaces(this.lines[next]) > parentIndent) {
          const child = this.parseBlock(next, leadingSpaces(this.lines[next]))
          this.anchors[anchorName] = child.value
          return { value: child.value, nextIndex: child.nextIndex }
        }
        const value = nullScalar()
        this.anchors[anchorName] = value
        return { value, nextIndex: lineIndex + 1 }
      }
      const parsed = this.parseScalarText(remainder, lineIndex, parentIndent, inSequenceItem)
      this.anchors[anchorName] = parsed.value
      return parsed
    }
    if (scalar.startsWith('*')) {
      const name = scalar.slice(1).trim()
      if (!Object.hasOwn(this.anchors, name)) throw new Error(`unknown YAML alias *${name}`)
      return { value: this.anchors[name], nextIndex: lineIndex + 1 }
    }
    if (scalar.includes(': ')) throw new Error('mapping values are not allowed in this context')
    let value = classifyPlainScalar(scalar)
    let nextIndex = lineIndex + 1
    // Fold valid multiline plain scalar continuation lines. A continuation
    // containing ": " is invalid YAML and must throw (e.g. bad indentation).
    while (true) {
      const next = this.nextSignificant(nextIndex)
      if (next >= this.lines.length) break
      const nextLine = this.lines[next]
      const nextIndent = leadingSpaces(nextLine)
      if (nextIndent <= parentIndent) break
      const continuation = stripComment(nextLine.trimStart()).trimEnd()
      if (continuation.includes(': ')) throw new Error('mapping values are not allowed in this context')
      if (continuation.length === 0) { nextIndex = next + 1; continue }
      const joined = `${value.raw} ${continuation}`
      value = classifyPlainScalar(joined)
      nextIndex = next + 1
    }
    return { value, nextIndex }
  }

  parseFlowFromLines(rest, lineIndex) {
    let text = rest
    let index = lineIndex + 1
    while (!flowBalanced(text)) {
      if (index >= this.lines.length) throw new Error('unterminated YAML flow collection')
      text += `\n${this.lines[index]}`
      index += 1
    }
    const parser = new FlowParser(text, this.anchors)
    const value = parser.parseValue()
    parser.skipWhitespaceAndComments()
    if (parser.pos < parser.text.length) throw new Error('unexpected trailing YAML flow content')
    const next = this.nextSignificant(index)
    if (next < this.lines.length && leadingSpaces(this.lines[next]) > leadingSpaces(this.lines[lineIndex])) {
      throw new Error('unexpected indentation after YAML flow collection')
    }
    return { value, nextIndex: index }
  }

  parseBlockScalar(rest, lineIndex, parentIndent) {
    const header = stripComment(rest).trim()
    const match = /^([|>])([+-]?)([1-9]?)$/.exec(header)
    if (match === null) throw new Error('invalid YAML block scalar header')
    const [, style, chomp, explicitIndent] = match
    const collected = []
    let index = lineIndex + 1
    let contentIndent
    while (index < this.lines.length) {
      const line = this.lines[index]
      if (line.trim() === '') {
        collected.push('')
        index += 1
        continue
      }
      const indent = leadingSpaces(line)
      if (indent <= parentIndent) break
      if (contentIndent === undefined) {
        contentIndent = explicitIndent
          ? parentIndent + Number(explicitIndent)
          : indent
      }
      if (indent < contentIndent) throw new Error('invalid indentation in YAML block scalar')
      collected.push(line.slice(contentIndent))
      index += 1
    }
    while (collected.length > 0 && collected[collected.length - 1] === '') collected.pop()
    let value
    if (style === '|') {
      value = collected.join('\n')
    } else {
      let out = ''
      for (let i = 0; i < collected.length; i += 1) {
        const line = collected[i]
        if (i === 0) out = line
        else if (line === '') out += '\n'
        else if (collected[i - 1] === '') out += line
        else out += ` ${line}`
      }
      value = out
    }
    if (chomp === '-') {
      value = value.replace(/\n+$/u, '')
    } else if (chomp !== '+') {
      value = value.replace(/\n+$/u, '')
      if (value.length > 0) value += '\n'
    }
    return {
      value: new YamlScalar('string', value, value),
      nextIndex: index,
    }
  }
}

function flowBalanced(text) {
  let quote
  let depth = 0
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote !== undefined) {
      if (quote === '"' && ch === '\\') { i += 1; continue }
      if (ch === quote) {
        if (quote === "'" && text[i + 1] === "'") { i += 1; continue }
        quote = undefined
      }
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '#') {
      if (i === 0 || /\s/.test(text[i - 1])) {
        while (i < text.length && text[i] !== '\n') i += 1
      }
      continue
    }
    if (ch === '[' || ch === '{') depth += 1
    else if (ch === ']' || ch === '}') {
      depth -= 1
      if (depth < 0) return true
    }
  }
  return quote === undefined && depth === 0
}

export function parseYamlDocument(text) {
  return new BlockParser(String(text)).parse()
}

export function yamlTrim(value) {
  return trimUnicode(value)
}
