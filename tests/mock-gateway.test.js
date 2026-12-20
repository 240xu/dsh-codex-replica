import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startMockGateway } from '../scripts/mock-responses-gateway.js'

const titleBody = {
  model: 'gpt-6.3-astra',
  stream: true,
  input: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Create a concise title for an AI coding-assistant session from the supplied human messages.' }] }],
}

test('mock gateway matches title and sequential fixtures and records requests', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mock-gateway-'))
  const capture = join(dir, 'capture.jsonl')
  const gateway = await startMockGateway({
    captureFile: capture,
    detailed: true,
    fixture: {
      responses: [
        { when: { title: true }, output: [{ id: 'msg_title', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'Mock title', annotations: [] }] }] },
        { output: [{ id: 'msg_one', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'ONE', annotations: [] }] }] },
        { output: [{ id: 'msg_two', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'TWO', annotations: [] }] }] },
      ],
    },
  })
  try {
    const post = async (body) => {
      const response = await fetch(`${gateway.url}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      assert.equal(response.status, 200)
      return await response.text()
    }
    const first = await post({ model: 'gpt-6.3-astra', stream: true, input: [] })
    assert.match(first, /ONE/)
    const title = await post(titleBody)
    assert.match(title, /Mock title/)
    const third = await post({ model: 'gpt-6.3-astra', stream: true, input: [] })
    assert.match(third, /TWO/)
    assert.equal(gateway.requests.length, 3)
    assert.equal(gateway.requests[1].body.input[0].role, 'developer')
    const lines = (await readFile(capture, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(lines.length, 3)
    assert.equal(lines[1].path, '/v1/responses')
    assert.equal(lines[1].body.input[0].role, 'developer')
    assert.ok(lines[1].headers['content-type'])
  } finally {
    await gateway.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('mock gateway rejects exhausted fixtures and enforces maxRequests', async () => {
  const gateway = await startMockGateway({
    fixture: { maxRequests: 1, responses: [{ output: [] }] },
  })
  try {
    const first = await fetch(`${gateway.url}/v1/responses`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-5.5', stream: true, input: [] }),
    })
    assert.equal(first.status, 200)
    const second = await fetch(`${gateway.url}/v1/responses`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-5.5', stream: true, input: [] }),
    })
    assert.equal(second.status, 429)
  } finally {
    await gateway.close()
  }
})

test('mock gateway streams tool-call and reasoning output items', async () => {
  const gateway = await startMockGateway({
    fixture: {
      responses: [{
        output: [
          { id: 'rs_1', type: 'reasoning', summary: [{ type: 'summary_text', text: 'plan' }], encrypted_content: 'ENC1' },
          { id: 'fc_1', type: 'function_call', status: 'completed', call_id: 'call_1', name: 'exec_command', arguments: '{"cmd":"printf OK"}' },
        ],
      }],
    },
  })
  try {
    const response = await fetch(`${gateway.url}/backend-api/codex/responses`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-5.5', stream: true, input: [] }),
    })
    const text = await response.text()
    assert.match(text, /response\.output_item\.done/)
    assert.match(text, /ENC1/)
    assert.match(text, /"call_1"/)
    assert.match(text, /response\.completed/)
  } finally {
    await gateway.close()
  }
})
