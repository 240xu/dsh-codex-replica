import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import * as codexHeaders from '../src/codex-headers.js'
import { subscriptionHeaders } from '../src/subscription-auth.js'

const auth = { access: 'token-1', accountId: 'acct_1' }

test('subscription headers emit x-codex-routing-hint and omit HTTP OpenAI-Beta', () => {
  const config = { baseURL: 'https://chatgpt.com/backend-api' }
  const url = 'https://chatgpt.com/backend-api/codex/responses'
  const body = { model: 'gpt-6.3-astra' }
  const headers = subscriptionHeaders(auth, { sessionId: 'sess-hint', model: 'gpt-6.3-astra' }, config, { body, url })
  assert.equal(headers['x-codex-routing-hint'], 'model=gpt-6.3-astra')
  assert.equal(headers['OpenAI-Beta'], undefined)

  const priority = subscriptionHeaders(auth, { sessionId: 'sess-hint', model: 'gpt-6.3-astra' }, config, {
    body: { ...body, service_tier: 'priority' },
    url,
  })
  assert.equal(priority['x-codex-routing-hint'], 'model=gpt-6.3-astra;tier=priority')

  const explicitDefault = subscriptionHeaders(auth, { sessionId: 'sess-hint', model: 'gpt-6.3-astra' }, config, {
    body: { ...body, service_tier: 'default' },
    url,
  })
  assert.equal(explicitDefault['x-codex-routing-hint'], 'model=gpt-6.3-astra')

  const fromOptions = subscriptionHeaders(auth, { sessionId: 'sess-hint', model: 'gpt-5.5' }, config)
  assert.equal(fromOptions['x-codex-routing-hint'], 'model=gpt-5.5')

  const noModel = subscriptionHeaders(auth, { sessionId: 'sess-hint' }, config)
  assert.equal(noModel['x-codex-routing-hint'], undefined)

  assert.throws(
    () => subscriptionHeaders(auth, { sessionId: 'sess-hint' }, config, {
      body: { model: 'gpt-6.3-astra\r\nX-Evil: 1' },
    }),
    /invalid HTTP header value/,
  )
})

test('buildCodexRoutingHintHeader matches the official model and optional tier shape', () => {
  assert.equal(typeof codexHeaders.buildCodexRoutingHintHeader, 'function')
  assert.equal(codexHeaders.buildCodexRoutingHintHeader({ model: 'gpt-6.3-astra' }), 'model=gpt-6.3-astra')
  assert.equal(codexHeaders.buildCodexRoutingHintHeader({ model: 'gpt-6.3-astra', serviceTier: 'priority' }), 'model=gpt-6.3-astra;tier=priority')
  assert.equal(codexHeaders.buildCodexRoutingHintHeader({ model: 'gpt-6.3-astra', serviceTier: '' }), 'model=gpt-6.3-astra')
  assert.equal(codexHeaders.buildCodexRoutingHintHeader({ serviceTier: 'priority' }), undefined)
})

test('Codex response headers and subscription headers replay x-codex-turn-state when supplied', () => {
  const config = { baseURL: 'https://chatgpt.com/backend-api' }
  const body = {
    model: 'gpt-5.5',
    client_metadata: {
      originator: 'codex_exec',
      session_id: 'sess-state',
      thread_id: 'sess-state',
    },
  }
  const withState = codexHeaders.buildCodexResponseHeaders({
    body,
    options: { sessionId: 'sess-state' },
    config,
    url: 'https://chatgpt.com/backend-api/codex/responses',
    turnState: 'ts-1',
  })
  assert.equal(withState['x-codex-turn-state'], 'ts-1')
  assert.equal(withState['x-codex-routing-hint'], undefined)
  const withoutState = codexHeaders.buildCodexResponseHeaders({
    body,
    options: { sessionId: 'sess-state' },
    config,
    url: 'https://chatgpt.com/backend-api/codex/responses',
  })
  assert.equal(withoutState['x-codex-turn-state'], undefined)

  const subscription = subscriptionHeaders(auth, { sessionId: 'sess-state', model: 'gpt-5.5' }, config, {
    body,
    url: 'https://chatgpt.com/backend-api/codex/responses',
    turnState: 'ts-2',
  })
  assert.equal(subscription['x-codex-turn-state'], 'ts-2')
  const noTurnState = subscriptionHeaders(auth, { sessionId: 'sess-state', model: 'gpt-5.5' }, config, {
    body,
    url: 'https://chatgpt.com/backend-api/codex/responses',
  })
  assert.equal(noTurnState['x-codex-turn-state'], undefined)
})

test('subscription headers derive Responses Lite from binding-level model catalog config', () => {
  const modelCatalogJson = {
    models: [
      {
        slug: 'custom-sol',
        use_responses_lite: true,
        multi_agent_version: 'v2',
        supported_reasoning_levels: [{ effort: 'low' }],
        default_reasoning_level: 'low',
      },
    ],
  }
  const config = {
    baseURL: 'https://chatgpt.com/backend-api',
    modelCatalogJson,
  }
  const url = 'https://chatgpt.com/backend-api/codex/responses'
  const headers = subscriptionHeaders(
    auth,
    { sessionId: 'sess-custom', model: 'custom-sol' },
    config,
    { body: { model: 'custom-sol' }, url },
  )
  assert.equal(headers['x-openai-internal-codex-responses-lite'], 'true')
})
