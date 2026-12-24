// Bounded TOML scanner for one top-level string setting. It understands the
// TOML string forms and escapes used by Codex config files, skips comments and
// unrelated values (including multiline strings, arrays, and inline tables),
// and stops at the first table header. Malformed or ambiguous input yields
// undefined instead of a guessed value.

function isBareKeyChar(char) {
  return (char >= 'a' && char <= 'z')
    || (char >= 'A' && char <= 'Z')
    || (char >= '0' && char <= '9')
    || char === '_'
    || char === '-'
}

function isSingleLineControl(code) {
  return code <= 0x08 || (code >= 0x0A && code <= 0x1F) || code === 0x7F
}

function isMultilineControl(code) {
  return code <= 0x08
    || code === 0x0B
    || code === 0x0C
    || (code >= 0x0E && code <= 0x1F)
    || code === 0x7F
}

function isHexDigit(char) {
  return (char >= '0' && char <= '9')
    || (char >= 'a' && char <= 'f')
    || (char >= 'A' && char <= 'F')
}

function decodeHexEscape(text, start, digits, max) {
  if (start + digits > text.length) return null
  let hex = ''
  for (let offset = 0; offset < digits; offset += 1) {
    const char = text[start + offset]
    if (!isHexDigit(char)) return null
    hex += char
  }
  const code = Number.parseInt(hex, 16)
  if (code > max) return null
  if (code >= 0xD800 && code <= 0xDFFF) return null
  return { value: String.fromCodePoint(code), end: start + digits }
}

function decodeEscape(text, start) {
  if (start >= text.length) return null
  switch (text[start]) {
    case 'b': return { value: '\b', end: start + 1 }
    case 't': return { value: '\t', end: start + 1 }
    case 'n': return { value: '\n', end: start + 1 }
    case 'f': return { value: '\f', end: start + 1 }
    case 'r': return { value: '\r', end: start + 1 }
    case 'e': return { value: '\u001b', end: start + 1 }
    case '"': return { value: '"', end: start + 1 }
    case '\\': return { value: '\\', end: start + 1 }
    case 'x': return decodeHexEscape(text, start + 1, 2, 0xFF)
    case 'u': return decodeHexEscape(text, start + 1, 4, 0x10FFFF)
    case 'U': return decodeHexEscape(text, start + 1, 8, 0x10FFFF)
    default: return null
  }
}

function scanBasicString(text, start) {
  if (text.startsWith('"""', start)) return scanMultilineBasicString(text, start)
  let index = start + 1
  let value = ''
  while (index < text.length) {
    const char = text[index]
    if (char === '"') return { value, end: index + 1 }
    if (char === '\\') {
      const escaped = decodeEscape(text, index + 1)
      if (escaped === null) return null
      value += escaped.value
      index = escaped.end
      continue
    }
    const code = text.charCodeAt(index)
    if (code === 0x0D || isSingleLineControl(code)) return null
    value += char
    index += 1
  }
  return null
}

function scanLiteralString(text, start) {
  if (text.startsWith("'''", start)) return scanMultilineLiteralString(text, start)
  let index = start + 1
  let value = ''
  while (index < text.length) {
    const char = text[index]
    if (char === "'") return { value, end: index + 1 }
    const code = text.charCodeAt(index)
    if (code === 0x0D || isSingleLineControl(code)) return null
    value += char
    index += 1
  }
  return null
}

function scanMultilineBasicString(text, start) {
  let index = start + 3
  if (text[index] === '\r' && text[index + 1] === '\n') index += 2
  else if (text[index] === '\n') index += 1
  let value = ''
  while (index < text.length) {
    const char = text[index]
    if (char === '"') {
      let run = 0
      while (text[index + run] === '"') run += 1
      if (run >= 3) {
        if (run > 5) return null
        value += '"'.repeat(run - 3)
        return { value, end: index + run }
      }
      value += '"'.repeat(run)
      index += run
      continue
    }
    if (char === '\\') {
      let next = index + 1
      while (text[next] === ' ' || text[next] === '\t') next += 1
      const newlineLength = text[next] === '\n'
        ? 1
        : (text[next] === '\r' && text[next + 1] === '\n' ? 2 : 0)
      if (newlineLength > 0) {
        next += newlineLength
        while (next < text.length) {
          if (text[next] === ' ' || text[next] === '\t' || text[next] === '\n') {
            next += 1
          } else if (text[next] === '\r' && text[next + 1] === '\n') {
            next += 2
          } else {
            break
          }
        }
        index = next
        continue
      }
      const escaped = decodeEscape(text, index + 1)
      if (escaped === null) return null
      value += escaped.value
      index = escaped.end
      continue
    }
    if (char === '\r') {
      if (text[index + 1] === '\n') {
        value += '\n'
        index += 2
        continue
      }
      return null
    }
    if (char === '\n') {
      value += '\n'
      index += 1
      continue
    }
    const code = text.charCodeAt(index)
    if (isMultilineControl(code)) return null
    value += char
    index += 1
  }
  return null
}

function scanMultilineLiteralString(text, start) {
  let index = start + 3
  if (text[index] === '\r' && text[index + 1] === '\n') index += 2
  else if (text[index] === '\n') index += 1
  let value = ''
  while (index < text.length) {
    const char = text[index]
    if (char === "'") {
      let run = 0
      while (text[index + run] === "'") run += 1
      if (run >= 3) {
        if (run > 5) return null
        value += "'".repeat(run - 3)
        return { value, end: index + run }
      }
      value += "'".repeat(run)
      index += run
      continue
    }
    if (char === '\r') {
      if (text[index + 1] === '\n') {
        value += '\n'
        index += 2
        continue
      }
      return null
    }
    if (char === '\n') {
      value += '\n'
      index += 1
      continue
    }
    const code = text.charCodeAt(index)
    if (isMultilineControl(code)) return null
    value += char
    index += 1
  }
  return null
}

function skipInlineSpaces(text, start) {
  let index = start
  while (text[index] === ' ' || text[index] === '\t') index += 1
  return index
}

function skipBalancedValue(text, start, closer) {
  let index = start + 1
  const stack = [closer]
  while (index < text.length) {
    const char = text[index]
    if (char === ' ' || char === '\t' || char === '\n') {
      index += 1
      continue
    }
    if (char === '\r') {
      if (text[index + 1] === '\n') {
        index += 2
        continue
      }
      return null
    }
    if (char === '#') {
      while (index < text.length && text[index] !== '\n' && text[index] !== '\r') index += 1
      continue
    }
    if (char === '"') {
      const scanned = scanBasicString(text, index)
      if (scanned === null) return null
      index = scanned.end
      continue
    }
    if (char === "'") {
      const scanned = scanLiteralString(text, index)
      if (scanned === null) return null
      index = scanned.end
      continue
    }
    if (char === '[') {
      stack.push(']')
      index += 1
      continue
    }
    if (char === '{') {
      stack.push('}')
      index += 1
      continue
    }
    if (char === ']' || char === '}') {
      if (stack[stack.length - 1] !== char) return null
      stack.pop()
      index += 1
      if (stack.length === 0) return index
      continue
    }
    index += 1
  }
  return null
}

function skipTomlValue(text, start) {
  if (start >= text.length) return null
  const char = text[start]
  if (char === '"') {
    const scanned = scanBasicString(text, start)
    return scanned === null ? null : scanned.end
  }
  if (char === "'") {
    const scanned = scanLiteralString(text, start)
    return scanned === null ? null : scanned.end
  }
  if (char === '[') return skipBalancedValue(text, start, ']')
  if (char === '{') return skipBalancedValue(text, start, '}')
  let index = start
  while (index < text.length && text[index] !== '\n' && text[index] !== '\r' && text[index] !== '#') {
    index += 1
  }
  return index === start ? null : index
}

function finishStatement(text, start) {
  let index = skipInlineSpaces(text, start)
  if (text[index] === '#') {
    while (index < text.length && text[index] !== '\n' && text[index] !== '\r') index += 1
  }
  if (index >= text.length) return index
  if (text[index] === '\n') return index + 1
  if (text[index] === '\r' && text[index + 1] === '\n') return index + 2
  return -1
}

function parseKeySegment(text, start) {
  const char = text[start]
  if (char === '"') {
    if (text.startsWith('"""', start)) return null
    const scanned = scanBasicString(text, start)
    return scanned === null ? null : { value: scanned.value, end: scanned.end }
  }
  if (char === "'") {
    if (text.startsWith("'''", start)) return null
    const scanned = scanLiteralString(text, start)
    return scanned === null ? null : { value: scanned.value, end: scanned.end }
  }
  let index = start
  while (index < text.length && isBareKeyChar(text[index])) index += 1
  if (index === start) return null
  return { value: text.slice(start, index), end: index }
}

export function readTopLevelTomlString(text, key) {
  if (typeof text !== 'string' || typeof key !== 'string') return undefined
  // Only a single UTF-8 BOM at the start of the file is skipped; BOMs
  // elsewhere, including inside quoted values, remain part of the content.
  let index = text.charCodeAt(0) === 0xFEFF ? 1 : 0
  let found = false
  let keyHadSubkey = false
  let value
  while (index < text.length) {
    while (index < text.length) {
      const char = text[index]
      if (char === ' ' || char === '\t' || char === '\n') {
        index += 1
        continue
      }
      if (char === '\r') {
        if (text[index + 1] === '\n') {
          index += 2
          continue
        }
        return undefined
      }
      if (char === '#') {
        while (index < text.length && text[index] !== '\n' && text[index] !== '\r') index += 1
        continue
      }
      break
    }
    if (index >= text.length) break
    if (text[index] === '[') break
    const first = parseKeySegment(text, index)
    if (first === null) return undefined
    const segments = [first.value]
    index = first.end
    while (true) {
      index = skipInlineSpaces(text, index)
      if (text[index] !== '.') break
      index += 1
      index = skipInlineSpaces(text, index)
      const segment = parseKeySegment(text, index)
      if (segment === null) return undefined
      segments.push(segment.value)
      index = segment.end
    }
    index = skipInlineSpaces(text, index)
    if (text[index] !== '=') return undefined
    index += 1
    index = skipInlineSpaces(text, index)
    const isSubkey = segments.length > 1 && segments[0] === key
    if (isSubkey) {
      if (found) return undefined
      keyHadSubkey = true
    }
    const isTarget = segments.length === 1 && segments[0] === key
    if (isTarget) {
      if (found || keyHadSubkey) return undefined
      found = true
      let scanned
      if (text[index] === '"') scanned = scanBasicString(text, index)
      else if (text[index] === "'") scanned = scanLiteralString(text, index)
      else return undefined
      if (scanned === null) return undefined
      value = scanned.value
      index = finishStatement(text, scanned.end)
      if (index === -1) return undefined
      continue
    }
    const skipped = skipTomlValue(text, index)
    if (skipped === null) return undefined
    index = finishStatement(text, skipped)
    if (index === -1) return undefined
  }
  return found ? value : undefined
}
