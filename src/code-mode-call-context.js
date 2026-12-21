// Tracks nested Code Mode tool dispatch so adapters can distinguish program
// calls (which receive the tool's full typed response budget) from model-
// direct calls (bounded by the effective model truncation policy).
import { AsyncLocalStorage } from 'node:async_hooks'

const nestedCallStorage = new AsyncLocalStorage()

export function runAsCodeModeNestedCall(fn) {
  return nestedCallStorage.run(true, fn)
}

export function isCodeModeNestedCall() {
  return nestedCallStorage.getStore() === true
}
