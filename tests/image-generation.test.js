import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, open, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  IMAGEGEN_TOOL_NAME,
  IMAGEGEN_OUTPUT_SCHEMA,
  createImageGenerationTool,
  imageGenerationEligibleForAgent,
  imagegenParameters,
  imagegenToolDescription,
  runImageGeneration,
} from '../src/image-generation.js'
import { createFilteredToolRoot } from '../src/tool-root.js'
import { registerSubscriptionProviderConfig, unregisterSubscriptionProviderConfig } from '../src/preset-config.js'
import { buildResponsesRequest } from '../src/responses-transport.js'

const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const TINY_GIF = 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='

const PATH_ITEM_DESCRIPTION = 'A path that is guaranteed to be absolute and normalized (though it is not guaranteed to be canonicalized or exist on the filesystem).\n\nIMPORTANT: When deserializing an `AbsolutePathBuf`, a base path must be set using [AbsolutePathBufGuard::new]. If no base path is set, the deserialization will fail unless the path being deserialized is already absolute.'

test('official imagegen schema matches classic gpt-5.5 without GIF', () => {
  assert.equal(IMAGEGEN_TOOL_NAME, 'image_gen__imagegen')
  assert.deepEqual(imagegenParameters({ gif: false }), {
    type: 'object',
    properties: {
      num_last_images_to_include: { type: ['integer', 'null'] },
      prompt: { type: 'string' },
      referenced_image_paths: {
        type: ['array', 'null'],
        items: { type: 'string', description: PATH_ITEM_DESCRIPTION },
      },
      transparent_background: {
        type: 'boolean',
        description: 'Whether the output should have a transparent background. Defaults to false.',
      },
    },
    required: ['prompt'],
    additionalProperties: false,
  })
  assert.deepEqual(IMAGEGEN_OUTPUT_SCHEMA, {
    type: 'object',
    properties: {
      image_url: { type: 'string' },
      output_hint: { type: 'string' },
    },
    required: ['image_url'],
    additionalProperties: false,
  })
})

test('official imagegen schema and description include gif only when the animation feature is enabled', () => {
  const withGif = imagegenParameters({ gif: true })
  assert.deepEqual(withGif.properties.gif, {
    type: ['object', 'null'],
    description: 'Set this to create a simple looping GIF with 2–16 frames. Use {} for defaults.',
    properties: {
      frame_count: {
        type: ['integer', 'null'],
        description: 'Number of frames (2–16). Defaults to 9.',
      },
      frame_duration_ms: {
        type: ['integer', 'null'],
        description: 'Duration of each frame in milliseconds (20–2000). Defaults to 200.',
      },
    },
  })
  assert.deepEqual(Object.keys(withGif.properties), [
    'gif', 'num_last_images_to_include', 'prompt', 'referenced_image_paths', 'transparent_background',
  ])
  const baseHash = createHash('sha256').update(imagegenToolDescription({ gif: false })).digest('hex')
  const gifHash = createHash('sha256').update(imagegenToolDescription({ gif: true })).digest('hex')
  assert.equal(baseHash, 'ee89dd3b9df94cc8b42b14e48714c68d11d4cd66113853b42ccf9cbd7858af61')
  assert.equal(gifHash, '297e0cd39b5682ad7a3c708bafae08258862b314902fc1628dd96c786c47eaab')
})

test('imagegen availability follows subscription provider, image modality, and feature config', () => {
  registerSubscriptionProviderConfig('codex-replica-subscription', { auth: 'subscription' })
  try {
    const agent = {
      id: 'img-agent',
      model: { current: () => ({ provider: 'codex-replica-subscription', model: 'gpt-5.5', reasoningEffort: 'medium' }) },
      session: { id: 'img-session' },
    }
    assert.equal(imageGenerationEligibleForAgent({ agent, config: {} }), true)
    assert.equal(imageGenerationEligibleForAgent({ agent, config: { imageGeneration: false } }), false)
    assert.equal(imageGenerationEligibleForAgent({ agent, config: { features: { image_generation: false } } }), false)
    assert.equal(imageGenerationEligibleForAgent({
      agent: { ...agent, model: { current: () => ({ provider: 'codex-replica', model: 'gpt-5.5' }) } },
      config: {},
    }), false)
  } finally {
    unregisterSubscriptionProviderConfig('codex-replica-subscription')
  }
})

test('imagegen tool root admission hides the tool from ineligible agents', () => {
  const root = createFilteredToolRoot({
    admitTool: (name, scope) => name !== IMAGEGEN_TOOL_NAME || scope?.admitImagegen === true,
  })
  const tool = { name: IMAGEGEN_TOOL_NAME, description: 'x', parameters: {} }
  root.register(tool)
  assert.equal(root.getAll({ admitImagegen: true }).some((entry) => entry.name === IMAGEGEN_TOOL_NAME), true)
  assert.equal(root.getAll({ admitImagegen: false }).some((entry) => entry.name === IMAGEGEN_TOOL_NAME), false)
})

test('runImageGeneration generates through the subscription proxy and saves a Codex artifact', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-imagegen-'))
  const calls = []
  const saved = []
  try {
    const result = await runImageGeneration({
      prompt: 'paint a blue whale',
    }, {
      sessionId: 'session/with:odd chars',
      callId: 'call/1',
      turnId: '11111111-1111-4111-8111-111111111111',
      turnMetadata: '{"model":"gpt-5.5"}',
      codexHome: root,
      baseURL: 'https://chatgpt.com/backend-api',
      originator: 'codex_exec',
      auth: { access: 'access-token', accountId: 'acct-1', planType: 'plus' },
      proxy: new URL('http://127.0.0.1:27891'),
      gifEnabled: false,
      signal: new AbortController().signal,
      fetchImpl: async (url, init) => {
        calls.push({ url, init })
        return new Response(JSON.stringify({
          created: 1,
          background: 'opaque',
          data: [{ b64_json: TINY_PNG, generation_id: 'gen-1' }],
        }), { status: 200, headers: { 'content-type': 'application/json', 'x-codex-imagegen-request-id': 'req-1' } })
      },
      saveAttachment: async ({ data, mediaType, name }) => {
        saved.push({ bytes: data.byteLength, mediaType, name })
        return { attachmentId: 'sha256:generated', mediaType, name }
      },
    })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'https://chatgpt.com/backend-api/codex/images/generations')
    assert.equal(calls[0].init.method, 'POST')
    assert.equal(calls[0].init.headers.authorization, 'Bearer access-token')
    assert.equal(calls[0].init.headers['chatgpt-account-id'], 'acct-1')
    assert.equal(calls[0].init.headers['x-codex-image-turn-id'], '11111111-1111-4111-8111-111111111111')
    assert.equal(calls[0].init.headers['x-codex-turn-metadata'], '{"model":"gpt-5.5"}')
    assert.equal(calls[0].init.headers.originator, 'codex_exec')
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      prompt: 'paint a blue whale',
      background: 'opaque',
      model: 'gpt-image-2',
      quality: 'auto',
      size: 'auto',
    })
    assert.deepEqual(saved, [{ bytes: Buffer.from(TINY_PNG, 'base64').byteLength, mediaType: 'image/png', name: 'generated_image.png' }])
    assert.equal(result.value.image_url, `data:image/png;base64,${TINY_PNG}`)
    assert.equal(result.attachment.attachmentId, 'sha256:generated')
    const artifact = join(root, 'generated_images', 'session_with_odd_chars', 'call_1.png')
    assert.equal(existsSync(artifact), true)
    assert.equal((await stat(artifact)).size, Buffer.from(TINY_PNG, 'base64').byteLength)
    assert.equal(result.value.output_hint, `Generated images are saved to ${join(root, 'generated_images', 'session_with_odd_chars')} as ${artifact} by default.\nIf you need to use a generated image at another path, copy it and leave the original in place unless the user explicitly asks you to delete it.\nThe generated image is already displayed to the user. There is no need to render it in the final response as a Markdown image or file link.`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('runImageGeneration edits referenced local images and recent history images', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-imagegen-edit-'))
  const imagePath = join(root, 'attached.png')
  await writeFile(imagePath, Buffer.from(TINY_PNG, 'base64'))
  const calls = []
  const deps = {
    sessionId: 's-edit',
    callId: 'call-edit',
    turnId: '22222222-2222-4222-8222-222222222222',
    codexHome: root,
    baseURL: 'https://chatgpt.com/backend-api',
    originator: 'codex_exec',
    auth: { access: 'access-token', accountId: 'acct-1', planType: 'plus' },
    proxy: new URL('http://127.0.0.1:27891'),
    gifEnabled: false,
    signal: new AbortController().signal,
    historyImages: async () => [
      `data:image/png;base64,${TINY_PNG}`,
      `data:image/png;base64,${TINY_PNG}`,
    ],
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return new Response(JSON.stringify({ created: 1, background: 'transparent', data: [{ b64_json: TINY_PNG }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  }
  try {
    const referenced = await runImageGeneration({
      prompt: 'add a red hat',
      transparent_background: true,
      referenced_image_paths: [imagePath],
    }, deps)
    assert.equal(calls[0].url, 'https://chatgpt.com/backend-api/codex/images/edits')
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      images: [{ image_url: `data:image/png;base64,${TINY_PNG}` }],
      prompt: 'add a red hat',
      background: 'transparent',
      model: 'gpt-image-2',
      quality: 'auto',
      size: 'auto',
    })
    assert.equal(referenced.value.image_url, `data:image/png;base64,${TINY_PNG}`)

    await runImageGeneration({
      prompt: 'change lighting',
      num_last_images_to_include: 1,
    }, { ...deps, callId: 'call-edit-2' })
    assert.deepEqual(JSON.parse(calls[1].init.body).images, [{ image_url: `data:image/png;base64,${TINY_PNG}` }])

    await assert.rejects(
      runImageGeneration({ prompt: 'x', referenced_image_paths: [imagePath], num_last_images_to_include: 1 }, deps),
      /provide only one of `referenced_image_paths` or `num_last_images_to_include`/,
    )
    await assert.rejects(
      runImageGeneration({ prompt: 'x', num_last_images_to_include: 5 }, deps),
      /requested the last 5 conversation images, but only 2 were available/,
    )
    await assert.rejects(
      runImageGeneration({ prompt: 'x', referenced_image_paths: [join(root, 'missing.png')] }, deps),
      /unable to read referenced image at/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('runImageGeneration validates gif availability and emits official gif request fields', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-imagegen-gif-'))
  const calls = []
  const deps = {
    sessionId: 's-gif',
    callId: 'call-gif',
    turnId: '33333333-3333-4333-8333-333333333333',
    codexHome: root,
    baseURL: 'https://chatgpt.com/backend-api',
    originator: 'codex_exec',
    auth: { access: 'access-token', accountId: 'acct-1', planType: 'plus' },
    proxy: new URL('http://127.0.0.1:27891'),
    gifEnabled: false,
    signal: new AbortController().signal,
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return new Response(JSON.stringify({ created: 1, background: 'opaque', data: [{ b64_json: TINY_GIF }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  }
  try {
    await assert.rejects(
      runImageGeneration({ prompt: 'simple gif', gif: {} }, deps),
      /GIF output is unavailable in this session\./,
    )
    const result = await runImageGeneration({ prompt: 'simple gif', gif: { frame_count: 4, frame_duration_ms: 250 } }, {
      ...deps,
      gifEnabled: true,
    })
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      prompt: 'simple gif',
      background: 'opaque',
      model: 'gpt-image-2',
      quality: 'auto',
      size: 'auto',
      output_format: 'gif',
      frame_count: 4,
      frame_duration_ms: 250,
    })
    assert.equal(result.value.image_url, `data:image/gif;base64,${TINY_GIF}`)
    assert.equal(existsSync(join(root, 'generated_images', 's-gif', 'call-gif.gif')), true)
    await assert.rejects(
      runImageGeneration({ prompt: 'x', gif: { frame_count: 1 } }, { ...deps, gifEnabled: true }),
      /Invalid animated GIF options/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('runImageGeneration maps API failures and missing image data to official tool errors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-imagegen-err-'))
  const base = {
    sessionId: 's-err',
    callId: 'call-err',
    turnId: '44444444-4444-4444-8444-444444444444',
    codexHome: root,
    baseURL: 'https://chatgpt.com/backend-api',
    auth: { access: 'access-token', accountId: 'acct-1', planType: 'plus' },
    proxy: new URL('http://127.0.0.1:27891'),
    gifEnabled: false,
    signal: new AbortController().signal,
  }
  try {
    await assert.rejects(
      runImageGeneration({ prompt: 'x' }, {
        ...base,
        fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'nope' } }), {
          status: 400,
          headers: { 'content-type': 'application/json', 'x-codex-imagegen-request-id': 'req-fail' },
        }),
      }),
      /image generation failed:.*req-fail|image generation failed:.*nope/,
    )
    await assert.rejects(
      runImageGeneration({ prompt: 'x' }, {
        ...base,
        fetchImpl: async () => new Response(JSON.stringify({ created: 1, data: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      }),
      /image generation returned no image data/,
    )
    await assert.rejects(
      runImageGeneration({ prompt: 'x', frozen: true }, base),
      /unknown field `frozen`/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('classic request exposes image_gen as the official namespace tool', () => {
  const description = imagegenToolDescription({ gif: false })
  const tool = {
    name: IMAGEGEN_TOOL_NAME,
    description,
    parameters: imagegenParameters({ gif: false }),
    output: { schema: IMAGEGEN_OUTPUT_SCHEMA },
  }
  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    sessionId: 's-imagegen-ns',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'draw' }] }],
    tools: [
      { name: 'list_agent_models', description: 'List models.', parameters: { type: 'object', properties: {} } },
      tool,
    ],
  }, { namespaces: true, skillsInstructions: false, toolsContext: false }, () => undefined)
  const namespaces = body.tools.map((entry) => entry.name)
  assert.equal(namespaces.includes('image_gen'), true)
  assert.deepEqual(body.tools.find((entry) => entry.name === 'image_gen'), {
    type: 'namespace',
    name: 'image_gen',
    description: 'Tools in the image_gen namespace.',
    tools: [{
      type: 'function',
      name: 'imagegen',
      description,
      strict: false,
      parameters: imagegenParameters({ gif: false }),
    }],
  })
  assert.deepEqual(namespaces, ['list_agent_models', 'image_gen'])
})

test('Responses Lite exec declaration and tool result replay match official imagegen shapes', () => {
  const description = imagegenToolDescription({ gif: false })
  const tool = {
    name: IMAGEGEN_TOOL_NAME,
    description,
    parameters: imagegenParameters({ gif: false }),
    output: { schema: IMAGEGEN_OUTPUT_SCHEMA },
  }
  const rlite = buildResponsesRequest({
    model: 'gpt-6.3-astra',
    sessionId: 's-imagegen-rlite',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'draw' }] }],
    tools: [
      { name: 'exec', description: 'Run JavaScript code.', parameters: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'] } },
      { name: 'wait', description: 'Wait on running exec.', parameters: { type: 'object', properties: {} } },
      tool,
    ],
  }, { namespaces: true, skillsInstructions: false, toolsContext: false }, () => undefined)
  const additional = rlite.input.find((item) => item.type === 'additional_tools')
  assert.ok(additional)
  assert.equal(additional.tools.some((namespace) => namespace.name === 'image_gen'), false)
  const exec = additional.tools.find((namespace) => namespace.name === 'functions').tools.find((entry) => entry.name === 'exec')
  assert.ok(exec.description.includes('### `image_gen__imagegen`'))
  assert.ok(exec.description.includes(`declare const tools: { image_gen__imagegen(args: {\n  num_last_images_to_include?: number | null;\n  prompt: string;\n  referenced_image_paths?: Array<string> | null;\n  // Whether the output should have a transparent background. Defaults to false.\n  transparent_background?: boolean;\n}): Promise<{ image_url: string; output_hint?: string; }>; };`))

  const body = buildResponsesRequest({
    model: 'gpt-5.5',
    sessionId: 's-imagegen-replay',
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'draw' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call_img', name: IMAGEGEN_TOOL_NAME, arguments: '{"prompt":"a dot"}' }] },
      {
        role: 'tool',
        toolCallId: 'call_img',
        name: IMAGEGEN_TOOL_NAME,
        content: [
          { type: 'image', dataUrl: `data:image/png;base64,${TINY_PNG}`, detail: 'high' },
          { type: 'text', text: 'saved hint' },
        ],
      },
    ],
    tools: [tool],
  }, { namespaces: true, skillsInstructions: false, toolsContext: false }, () => undefined)
  const call = body.input.find((item) => item.type === 'function_call' && item.call_id === 'call_img')
  assert.equal(call.namespace, 'image_gen')
  assert.equal(call.name, 'imagegen')
  const output = body.input.find((item) => item.type === 'function_call_output' && item.call_id === 'call_img')
  assert.deepEqual(output.output, [
    { type: 'input_image', image_url: `data:image/png;base64,${TINY_PNG}`, detail: 'high' },
    { type: 'input_text', text: 'saved hint' },
  ])
})

test('imagegen tool caches saved attachments across DSH cloned value snapshots', async () => {
  registerSubscriptionProviderConfig('codex-replica-subscription', { auth: 'subscription' })
  try {
    const attachment = { attachmentId: 'sha256:generated-cache', mediaType: 'image/png', name: 'generated_image.png' }
    const tool = createImageGenerationTool({
      get(name) {
        if (name === 'workingDirectory') return { async ensure() { return '/tmp' } }
        return undefined
      },
    }, {}, {
      resolveProxyPlan: async () => ({ candidates: [new URL('http://127.0.0.1:27891')], proxy: new URL('http://127.0.0.1:27891') }),
      resolveAuth: async () => ({ access: 'access-token', accountId: 'acct-1' }),
      resolveProxy: () => new URL('http://127.0.0.1:27891'),
      runImageGeneration: async (args, deps) => {
        assert.equal(args.prompt, 'paint a dot')
        assert.equal(deps.sessionId, 's-cache')
        assert.equal(deps.callId, 'call-cache')
        return {
          value: { image_url: `data:image/png;base64,${TINY_PNG}`, output_hint: 'CACHED-HINT' },
          attachment,
        }
      },
    })
    const agent = {
      id: 'image-agent',
      model: { current: () => ({ provider: 'codex-replica-subscription', model: 'gpt-5.5', reasoningEffort: 'medium' }) },
      session: { id: 's-cache', header: { cwd: '/tmp' }, snapshotEvents: () => [] },
    }
    const value = await tool.execute({ prompt: 'paint a dot' }, { agent, callId: 'call-cache', signal: undefined })
    assert.deepEqual(value, { image_url: `data:image/png;base64,${TINY_PNG}`, output_hint: 'CACHED-HINT' })
    const cloned = JSON.parse(JSON.stringify(value))
    assert.notEqual(cloned, value)
    assert.deepEqual(tool.output.render({}, cloned), [
      { type: 'image', attachment, detail: 'high' },
      { type: 'text', text: 'CACHED-HINT' },
    ])
    assert.equal(tool.output.render({}, value)[0].attachment, attachment)
  } finally {
    unregisterSubscriptionProviderConfig('codex-replica-subscription')
  }
})

test('imagegen tool resolves the fresh subscription account and proxy on every call', async () => {
  registerSubscriptionProviderConfig('codex-replica-subscription', { auth: 'subscription' })
  try {
    let auth = { access: 'token-one', accountId: 'account-one' }
    let proxy = new URL('http://127.0.0.1:31111')
    const seen = []
    const tool = createImageGenerationTool({
      get(name) {
        if (name === 'workingDirectory') return { async ensure() { return '/tmp' } }
        return undefined
      },
    }, {}, {
      resolveProxyPlan: async () => ({ candidates: [proxy], proxy }),
      resolveAuth: async () => auth,
      runImageGeneration: async (args, deps) => {
        seen.push({ auth: deps.auth, proxy: deps.proxy })
        return { value: { image_url: `data:image/png;base64,${TINY_PNG}` } }
      },
    })
    const agent = {
      id: 'image-switch-agent',
      model: { current: () => ({ provider: 'codex-replica-subscription', model: 'gpt-5.5', reasoningEffort: 'medium' }) },
      session: { id: 's-switch', header: { cwd: '/tmp' }, snapshotEvents: () => [] },
    }
    await tool.execute({ prompt: 'first' }, { agent, callId: 'call-switch-1', signal: undefined })
    auth = { access: 'token-two', accountId: 'account-two' }
    proxy = new URL('http://127.0.0.1:32222')
    await tool.execute({ prompt: 'second' }, { agent, callId: 'call-switch-2', signal: undefined })
    assert.equal(seen.length, 2)
    assert.deepEqual(seen[0], { auth: { access: 'token-one', accountId: 'account-one' }, proxy: new URL('http://127.0.0.1:31111') })
    assert.deepEqual(seen[1], { auth: { access: 'token-two', accountId: 'account-two' }, proxy: new URL('http://127.0.0.1:32222') })
  } finally {
    unregisterSubscriptionProviderConfig('codex-replica-subscription')
  }
})

test('imagegen artifact save never overwrites an existing destination or reports a stale hint', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-imagegen-collision-'))
  const base = {
    sessionId: 's-collision',
    callId: 'call-collision',
    turnId: '55555555-5555-4555-8555-555555555555',
    codexHome: root,
    baseURL: 'https://chatgpt.com/backend-api',
    auth: { access: 'access-token', accountId: 'acct-1', planType: 'plus' },
    proxy: new URL('http://127.0.0.1:27891'),
    gifEnabled: false,
    signal: new AbortController().signal,
    fetchImpl: async () => new Response(JSON.stringify({ created: 1, data: [{ b64_json: TINY_PNG }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  }
  try {
    const outputDir = join(root, 'generated_images', 's-collision')
    await mkdir(outputDir, { recursive: true })
    const existing = join(outputDir, 'call-collision.png')
    await writeFile(existing, Buffer.from('OLD'))
    const collision = await runImageGeneration({ prompt: 'x' }, base)
    assert.equal(collision.value.output_hint, undefined)
    assert.equal(collision.value.image_url, `data:image/png;base64,${TINY_PNG}`)
    assert.equal((await readFile(existing, 'utf8')), 'OLD')

    const linkRoot = await mkdtemp(join(tmpdir(), 'codex-imagegen-link-'))
    const outside = await mkdtemp(join(tmpdir(), 'codex-imagegen-link-out-'))
    try {
      await mkdir(join(linkRoot, 'generated_images'), { recursive: true })
      await symlink(outside, join(linkRoot, 'generated_images', 's-link'))
      const linked = await runImageGeneration({ prompt: 'x' }, {
        ...base,
        codexHome: linkRoot,
        sessionId: 's-link',
        callId: 'call-link',
      })
      assert.equal(linked.value.output_hint, undefined)
      assert.equal(existsSync(join(outside, 'call-link.png')), false)
    } finally {
      await rm(linkRoot, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('image generation appends DSH attribution to the default user agent', async () => {
  const calls = []
  const deps = {
    sessionId: 'sess-image-attribution',
    callId: 'call-image-attribution',
    turnId: '22222222-2222-4222-8222-222222222222',
    turnMetadata: '{"model":"gpt-5.5"}',
    baseURL: 'https://chatgpt.com/backend-api',
    originator: 'codex_exec',
    auth: { access: 'access-token', accountId: 'acct-1', planType: 'plus' },
    proxy: new URL('http://127.0.0.1:27891'),
    gifEnabled: false,
    signal: new AbortController().signal,
    __attributionUserAgent: 'deepseek-harness/9.9.9 (+https://example.test)',
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return new Response(JSON.stringify({
        created: 1,
        background: 'opaque',
        data: [{ b64_json: TINY_PNG, generation_id: 'gen-attr' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
    saveAttachment: async ({ data, mediaType, name }) => ({ attachmentId: 'sha256:attr', mediaType, name }),
  }
  await runImageGeneration({ prompt: 'paint' }, deps)
  assert.equal(calls.length, 1)
  assert.match(calls[0].init.headers['user-agent'], /^codex_exec\/0\.179\.0 \(/)
  assert.ok(calls[0].init.headers['user-agent'].endsWith('deepseek-harness/9.9.9 (+https://example.test)'))
})

test('image generation redacts upstream secrets and reports revoked tokens', async () => {
  const revoked = []
  const deps = {
    sessionId: 'sess-image-revoked',
    callId: 'call-image-revoked',
    baseURL: 'https://chatgpt.com/backend-api',
    originator: 'codex_exec',
    auth: { access: 'image-access-token', accountId: 'acct-1', planType: 'plus' },
    proxy: new URL('http://127.0.0.1:27891'),
    signal: new AbortController().signal,
    noteTokenRevoked: (access) => revoked.push(access),
    fetchImpl: async () => new Response(JSON.stringify({
      error: { code: 'token_revoked', message: 'bad key sk-image-SECRET123 and device limit' },
    }), { status: 401, headers: { 'content-type': 'application/json' } }),
  }
  let caught
  try {
    await runImageGeneration({ prompt: 'paint' }, deps)
  } catch (error) {
    caught = error
  }
  assert.ok(caught)
  assert.doesNotMatch(caught.message, /sk-image-SECRET123/)
  assert.match(caught.message, /REDACTED/)
  assert.deepEqual(revoked, ['image-access-token'])
  const { isSubscriptionTokenRevoked } = await import('../src/subscription-auth.js')
  assert.equal(isSubscriptionTokenRevoked(undefined, 'image-access-token'), true)
})

test('imagegen avoids following a symlinked generated_images parent and rejects oversized references before reading', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-imagegen-parent-link-'))
  const outside = await mkdtemp(join(tmpdir(), 'codex-imagegen-parent-out-'))
  const base = {
    sessionId: 's-parent-link',
    callId: 'call-parent-link',
    codexHome: root,
    baseURL: 'https://chatgpt.com/backend-api',
    auth: { access: 'access-token', accountId: 'acct-1', planType: 'plus' },
    proxy: new URL('http://127.0.0.1:27891'),
    signal: new AbortController().signal,
    fetchImpl: async () => new Response(JSON.stringify({ created: 1, data: [{ b64_json: TINY_PNG }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  }
  try {
    await symlink(outside, join(root, 'generated_images'))
    const linked = await runImageGeneration({ prompt: 'x' }, base)
    assert.equal(linked.value.output_hint, undefined)
    assert.equal(existsSync(join(outside, 'call-parent-link.png')), false)

    const huge = join(root, 'huge.png')
    const handle = await open(huge, 'w')
    try { await handle.truncate(33 * 1024 * 1024) } finally { await handle.close() }
    await assert.rejects(
      () => runImageGeneration({ prompt: 'x', referenced_image_paths: [huge] }, base),
      /too large/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})
