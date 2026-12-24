// Shared single-line TOML comment scanner for config.toml readers. A `#`
// starts a comment only outside quoted strings; double-quoted basic strings
// honor backslash escapes while single-quoted literal strings do not.

export function stripTomlComment(line) {
  let quote = null
  let escaped = false
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (quote !== null) {
      if (escaped) escaped = false
      else if (char === '\\' && quote === '"') escaped = true
      else if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '#') return line.slice(0, index)
  }
  return line
}
