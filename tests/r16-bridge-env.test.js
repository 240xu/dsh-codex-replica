import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { SETTINGS_BLOCKED_ENV_KEYS } from '../src/bridge-config.js'

test('bridge-settings HMR fallback env key set matches canonical bridge-config set', () => {
  const source = readFileSync(new URL('../src/bridge-settings.js', import.meta.url), 'utf8')
  const match = /SETTINGS_BLOCKED_ENV_KEYS = bridgeCompatModule\.SETTINGS_BLOCKED_ENV_KEYS instanceof Set\s*\? bridgeCompatModule\.SETTINGS_BLOCKED_ENV_KEYS\s*:\s*new Set\(\[([\s\S]*?)\]\)/.exec(source)
  assert.ok(match, 'fallback SETTINGS_BLOCKED_ENV_KEYS literal not found')
  const fallback = new Set([...match[1].matchAll(/'([A-Z0-9_]+)'/g)].map((m) => m[1]))
  assert.deepEqual([...fallback].sort(), [...SETTINGS_BLOCKED_ENV_KEYS].sort())
})
