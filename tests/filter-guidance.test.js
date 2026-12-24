import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { streamResponses } from '../src/responses-transport.js'
import { getModelProfile } from '../src/model-profiles.js'
import { resetCustomModelCatalogCache } from '../src/model-catalog.js'

const API_KEY_ENV = 'CODEX_REPLICA_FILTER_GUIDANCE_KEY'
const DEFAULT_GUIDANCE = 'Your previous response was blocked by a content filter. Do not treat this as a transient failure or try to reproduce or work around the blocked content through repeated attempts, altered formatting, splitting, encoding, tools, subagents, or later wakes. Briefly explain the limitation and offer a permitted alternative. Continue unrelated authorized work.'

function guidanceMessage(text) {
  return `<content_filter_guidance>\n${text}\n</content_filter_guidance>`
}

function sseResponse(events, status = 200) {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } })
}

function incompleteEvents(partialText) {
  const events = [{ type: 'response.created', response: { id: 'r-incomplete', status: 'in_progress', output: [] } }]
  const output = []
  if (partialText !== undefined) {
    const item = {
      id: 'msg_partial',
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: partialText, annotations: [] }],
    }
    events.push({
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...item, status: 'in_progress', content: [] },
    })
    events.push({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: partialText })
    events.push({ type: 'response.output_item.done', output_index: 0, item })
    output.push(item)
  }
  events.push({
    type: 'response.incomplete',
    response: {
      id: 'r-incomplete',
      status: 'incomplete',
      incomplete_details: { reason: 'content_filter' },
      output,
      usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
    },
  })
  return events
}

function createSession() {
  const appended = []
  const session = {
    id: 'session',
    header: {},
    snapshotEvents() {
      return [{ type: 'step/start', data: { turn: 7, step: 3 } }]
    },
    append(type, data, options) {
      appended.push({ type, data, options })
    },
  }
  return { session, appended }
}

function createCtx(session) {
  return {
    get(service) {
      if (service === 'sessions') {
        return {
          get(id) {
            return String(id) === 'session' ? session : undefined
          },
        }
      }
      return undefined
    },
  }
}

async function runIncomplete({
  model = 'gpt-5.5',
  catalogOptions = {},
  purpose,
  partialText = 'PARTIAL',
  duringFetch,
} = {}) {
  const previousKey = process.env[API_KEY_ENV]
  const previousFetch = globalThis.fetch
  const { session, appended } = createSession()
  const requests = []
  globalThis.fetch = async (url, init) => {
    requests.push({
      url: String(url),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body,
    })
    if (duringFetch !== undefined) await duringFetch({ url, init, requests })
    return sseResponse(incompleteEvents(partialText))
  }
  process.env[API_KEY_ENV] = 'test-key'
  const chunks = []
  try {
    const options = {
      model,
      sessionId: 'session',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }],
      ...(purpose === undefined ? {} : { purpose }),
    }
    for await (const chunk of streamResponses(createCtx(session), options, {
      baseURL: 'http://mock.invalid/v1',
      apiKeyEnv: API_KEY_ENV,
      ...catalogOptions,
    })) {
      chunks.push(chunk)
    }
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env[API_KEY_ENV]
    else process.env[API_KEY_ENV] = previousKey
  }
  return { chunks, appended, requests }
}

function appendedGuidance(appended) {
  return appended
    .filter((entry) => entry.type === 'user/message' && entry.data?.source?.kind === 'codex-content-filter')
    .map((entry) => entry.data.content?.[0]?.text)
}

function assertContentFilterFailure(chunks) {
  const finishes = chunks.filter((chunk) => chunk.type === 'finish')
  assert.equal(finishes.length, 1)
  assert.equal(finishes[0].reason?.kind, 'error')
  assert.equal(finishes[0].reason?.failure?.code, 'TRANSPORT')
  assert.equal(
    finishes[0].reason?.failure?.message,
    'stream disconnected before completion: Incomplete response returned, reason: content_filter',
  )
}

function catalogWithGuidance(slug, value) {
  return {
    models: [{
      slug,
      model_messages: { content_filter_guidance: value },
    }],
  }
}

test('unconfigured model keeps the built-in guidance wrapper', async () => {
  const result = await runIncomplete({ model: 'gpt-5.5' })
  assertContentFilterFailure(result.chunks)
  assert.deepEqual(result.appended.map((entry) => entry.type), ['assistant/message', 'user/message'])
  assert.equal(result.appended[0].data.turn, 7)
  assert.equal(result.appended[0].data.step, 3)
  assert.equal(result.appended[0].data.message.content[0].text, 'PARTIAL')
  assert.deepEqual(appendedGuidance(result.appended), [guidanceMessage(DEFAULT_GUIDANCE)])

  const catalogWithoutField = await runIncomplete({
    model: 'empty-model',
    catalogOptions: { modelCatalogJson: { models: [{ slug: 'empty-model', model_messages: {} }] } },
  })
  assertContentFilterFailure(catalogWithoutField.chunks)
  assert.deepEqual(appendedGuidance(catalogWithoutField.appended), [guidanceMessage(DEFAULT_GUIDANCE)])
})

test('custom guidance at exactly 512 UTF-8 bytes is used verbatim', async () => {
  for (const value of ['a'.repeat(512), 'é'.repeat(256)]) {
    assert.equal(Buffer.byteLength(value, 'utf8'), 512)
    const result = await runIncomplete({
      model: 'custom-512',
      catalogOptions: { modelCatalogJson: catalogWithGuidance('custom-512', value) },
    })
    assertContentFilterFailure(result.chunks)
    assert.deepEqual(result.appended.map((entry) => entry.type), ['assistant/message', 'user/message'])
    assert.equal(result.appended[0].data.message.content[0].text, 'PARTIAL')
    assert.deepEqual(appendedGuidance(result.appended), [guidanceMessage(value)])
  }
})

test('custom guidance preserves the original string including whitespace', async () => {
  const value = '  custom guidance\nsecond line  \n\t'
  const doc = catalogWithGuidance('custom-preserved', value)
  assert.equal(getModelProfile('custom-preserved', { modelCatalogJson: doc })?.contentFilterGuidance, value)
  const result = await runIncomplete({
    model: 'custom-preserved',
    catalogOptions: { modelCatalogJson: doc },
  })
  assertContentFilterFailure(result.chunks)
  assert.deepEqual(appendedGuidance(result.appended), [guidanceMessage(value)])
})

test('guidance over 512 UTF-8 bytes falls back without truncating', async () => {
  for (const value of ['a'.repeat(513), 'é'.repeat(256) + 'a', 'é'.repeat(300)]) {
    assert.ok(Buffer.byteLength(value, 'utf8') > 512)
    const result = await runIncomplete({
      model: 'custom-513',
      catalogOptions: { modelCatalogJson: catalogWithGuidance('custom-513', value) },
    })
    assertContentFilterFailure(result.chunks)
    assert.deepEqual(appendedGuidance(result.appended), [guidanceMessage(DEFAULT_GUIDANCE)])
  }
})

test('blank guidance falls back using Unicode White_Space semantics', async () => {
  const blankValues = [
    '',
    ' \t\n\r',
    '\u0085',
    '\u0085\u00a0\u1680\u2000\u2028\u2029\u202f\u205f\u3000',
  ]
  for (const value of blankValues) {
    const result = await runIncomplete({
      model: 'empty-custom',
      catalogOptions: { modelCatalogJson: catalogWithGuidance('empty-custom', value) },
    })
    assertContentFilterFailure(result.chunks)
    assert.deepEqual(appendedGuidance(result.appended), [guidanceMessage(DEFAULT_GUIDANCE)])
  }

  // U+FEFF is stripped by JS String.prototype.trim but is not Unicode White_Space.
  const bom = '\uFEFF'
  assert.equal(bom.trim(), '')
  const bomResult = await runIncomplete({
    model: 'bom-custom',
    catalogOptions: { modelCatalogJson: catalogWithGuidance('bom-custom', bom) },
  })
  assertContentFilterFailure(bomResult.chunks)
  assert.deepEqual(appendedGuidance(bomResult.appended), [guidanceMessage(bom)])
})

test('non-string guidance falls back to the built-in text', async () => {
  for (const value of [null, 42, true, [], { text: 'nested' }]) {
    const result = await runIncomplete({
      model: 'non-string-custom',
      catalogOptions: { modelCatalogJson: catalogWithGuidance('non-string-custom', value) },
    })
    assertContentFilterFailure(result.chunks)
    assert.deepEqual(appendedGuidance(result.appended), [guidanceMessage(DEFAULT_GUIDANCE)])
  }
})

test('longest catalog prefix and provider namespace select each model guidance', async () => {
  const doc = {
    models: [
      { slug: 'fam', model_messages: { content_filter_guidance: 'GUIDANCE FAM' } },
      { slug: 'fam-pro', model_messages: { content_filter_guidance: 'GUIDANCE FAM PRO' } },
      { slug: 'fam-pro-max', model_messages: { content_filter_guidance: 'GUIDANCE FAM PRO MAX' } },
    ],
  }
  const cases = [
    ['fam-preview', 'GUIDANCE FAM'],
    ['fam-pro-preview', 'GUIDANCE FAM PRO'],
    ['fam-pro-max-preview', 'GUIDANCE FAM PRO MAX'],
    ['provider/fam-preview', 'GUIDANCE FAM'],
    ['provider/fam-pro-preview', 'GUIDANCE FAM PRO'],
    ['provider/fam-pro-max-preview', 'GUIDANCE FAM PRO MAX'],
    ['provider/unknown/fam', DEFAULT_GUIDANCE],
  ]
  for (const [model, expected] of cases) {
    assert.equal(
      getModelProfile(model, { modelCatalogJson: doc })?.contentFilterGuidance,
      expected === DEFAULT_GUIDANCE ? undefined : expected,
      `${model}: profile guidance`,
    )
    const result = await runIncomplete({
      model,
      catalogOptions: { modelCatalogJson: doc },
    })
    assertContentFilterFailure(result.chunks)
    assert.deepEqual(
      appendedGuidance(result.appended),
      [guidanceMessage(expected)],
      `${model}: appended guidance`,
    )
  }
})

test('custom catalog overlay supplies contentFilterGuidance for an existing model', async () => {
  const doc = {
    models: [{
      slug: 'gpt-5.5',
      model_messages: { content_filter_guidance: 'OVERLAY GUIDANCE' },
    }],
  }
  const profile = getModelProfile('gpt-5.5', { modelCatalogJson: doc })
  assert.equal(profile?.contentFilterGuidance, 'OVERLAY GUIDANCE')
  assert.equal(profile?.contextWindow, getModelProfile('gpt-5.5')?.contextWindow)
  const result = await runIncomplete({
    model: 'gpt-5.5',
    catalogOptions: { modelCatalogJson: doc },
  })
  assertContentFilterFailure(result.chunks)
  assert.deepEqual(appendedGuidance(result.appended), [guidanceMessage('OVERLAY GUIDANCE')])

  const camelDoc = {
    models: [{
      slug: 'gpt-6.3-astra',
      model_messages: { contentFilterGuidance: 'CAMEL OVERLAY' },
    }],
  }
  assert.equal(
    getModelProfile('gpt-6.3-astra', { modelCatalogJson: camelDoc })?.contentFilterGuidance,
    'CAMEL OVERLAY',
  )
  const camelResult = await runIncomplete({
    model: 'gpt-6.3-astra',
    catalogOptions: { modelCatalogJson: camelDoc },
  })
  assertContentFilterFailure(camelResult.chunks)
  assert.deepEqual(appendedGuidance(camelResult.appended), [guidanceMessage('CAMEL OVERLAY')])
})

test('catalog replacement while streaming keeps the request-time snapshot', async () => {
  const root = await mkdtemp(join(tmpdir(), 'filter-guidance-snapshot-'))
  try {
    const catalogPath = join(root, 'models.json')
    await writeFile(
      catalogPath,
      JSON.stringify(catalogWithGuidance('stream-model', 'BEFORE REPLACEMENT')),
      'utf8',
    )
    await writeFile(
      join(root, 'config.toml'),
      `model_catalog_json = ${JSON.stringify(catalogPath)}\n`,
      'utf8',
    )
    resetCustomModelCatalogCache()
    const result = await runIncomplete({
      model: 'stream-model',
      catalogOptions: { codexHome: root },
      duringFetch: async () => {
        await writeFile(
          catalogPath,
          JSON.stringify(catalogWithGuidance('stream-model', 'AFTER REPLACEMENT')),
          'utf8',
        )
        resetCustomModelCatalogCache()
      },
    })
    assertContentFilterFailure(result.chunks)
    assert.deepEqual(appendedGuidance(result.appended), [guidanceMessage('BEFORE REPLACEMENT')])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('compaction and auxiliary requests never append custom guidance history', async () => {
  const doc = catalogWithGuidance('custom-aux', 'CUSTOM AUX GUIDANCE')
  for (const purpose of ['compaction', 'session-title', 'auto-review', 'timeline-report']) {
    const result = await runIncomplete({
      model: 'custom-aux',
      catalogOptions: { modelCatalogJson: doc },
      purpose,
    })
    assert.equal(result.requests.length, 1, `${purpose}: upstream request count`)
    assertContentFilterFailure(result.chunks)
    assert.deepEqual(result.appended, [], `${purpose}: must not append session history`)
  }

  const sampling = await runIncomplete({
    model: 'custom-aux',
    catalogOptions: { modelCatalogJson: doc },
  })
  assertContentFilterFailure(sampling.chunks)
  assert.deepEqual(sampling.appended.map((entry) => entry.type), ['assistant/message', 'user/message'])
  assert.deepEqual(appendedGuidance(sampling.appended), [guidanceMessage('CUSTOM AUX GUIDANCE')])
})
