import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerTools } from '../src/tools.js'

const AGENT = {
  id: 'agent-1',
  model: { current: () => ({ provider: 'p1' }) },
  session: { requestContext: () => ({ provider: 'p1' }) },
}

function replicaHarness({ fetch } = {}) {
  const tools = new Map()
  const web = {
    async fetch(request) {
      if (fetch) return fetch(request)
      return { url: request.url, statusCode: 200, body: { kind: 'html', content: '' }, truncated: false }
    },
    async search() {
      return { content: 'ok', sources: [] }
    },
  }
  const ctx = {
    tools: {
      register(definition) {
        if (tools.has(definition.name)) throw new Error(`tool "${definition.name}" is already registered in this scope`)
        tools.set(definition.name, definition)
        return () => { tools.delete(definition.name) }
      },
      getAll() { return [...tools.values()] },
      get(name) { return tools.get(name) },
    },
    get(name) { return name === 'web' ? web : undefined },
    effect() {},
  }
  registerTools(ctx, {})
  return { tools }
}

async function fetchHtml(html) {
  const { tools } = replicaHarness({
    fetch: async (request) => ({
      url: request.url,
      statusCode: 200,
      body: { kind: 'html', content: html },
      truncated: false,
    }),
  })
  return await tools.get('web_fetch').execute({ url: 'https://example.test/page' }, { agent: AGENT, signal: undefined })
}

const SECRET = 'K9QZ'

test('r11 F1 foreign breakout tags exit foreign content so hidden HTML elements stay closed past </svg>', async () => {
  const hiddenCases = [
    `<svg><span hidden>X</svg>${SECRET}`,
    `<svg><span style="display:none">X</svg>${SECRET}`,
    `<math><sup hidden>X</math>${SECRET}`,
    `<svg><sub hidden>X</svg>${SECRET}`,
    `<svg><var hidden>X</svg>${SECRET}`,
    `<svg><ruby hidden>X</svg>${SECRET}`,
    `<svg><font color="red" hidden>X</svg>${SECRET}`,
  ]
  for (const html of hiddenCases) {
    const output = await fetchHtml(html)
    assert.equal(output.includes(SECRET), false, html)
  }

  // A self-closing slash is ignored on HTML breakout elements; the hidden
  // element therefore stays open through </svg> and past the trailing text.
  const selfClose = await fetchHtml(`<svg><span hidden/>${SECRET}</svg>AFTER`)
  assert.equal(selfClose.includes(SECRET), false)

  // Closing the hidden breakout element normally keeps following text visible.
  const closed = await fetchHtml(`<svg><span hidden>X</span></svg>${SECRET}`)
  assert.ok(closed.includes(SECRET))

  // Foreign-only formatting elements (a/font without breakout attributes) are
  // popped by </svg> without entering the HTML active formatting list.
  for (const html of [`<svg><a hidden>X</svg>${SECRET}`, `<svg><font hidden>X</svg>${SECRET}`]) {
    const output = await fetchHtml(html)
    assert.ok(output.includes(SECRET), html)
  }
})

test('r11 F2 foreign content does not use HTML rawtext/RCDATA/script/plaintext or DROP rules', async () => {
  // Host parses foreign elements in the data state, so <!-- --> is a comment
  // and the comment body must not be emitted.
  const commentHidden = [
    `<svg><title><!--${SECRET}--></title></svg>AFTER`,
    `<svg><textarea><!--${SECRET}--></textarea></svg>AFTER`,
    `<svg><xmp><!--${SECRET}--></xmp></svg>AFTER`,
    `<svg><noembed><!--${SECRET}--></noembed></svg>AFTER`,
    `<svg><noframes><!--${SECRET}--></noframes></svg>AFTER`,
    `<math><title><!--${SECRET}--></title></math>AFTER`,
    `<svg><script><!--</script>${SECRET}--></script></svg>AFTER`,
  ]
  for (const html of commentHidden) {
    const output = await fetchHtml(html)
    assert.equal(output.includes(SECRET), false, html)
    assert.ok(output.includes('AFTER'), html)
  }

  // Foreign script/style/template/iframe/noscript are ordinary foreign
  // elements, not HTML DROP or rawtext elements; host renders their text.
  for (const tag of ['script', 'style', 'template', 'iframe', 'noscript']) {
    const html = `<svg><${tag}>${SECRET}</${tag}></svg>AFTER`
    const output = await fetchHtml(html)
    assert.ok(output.includes(SECRET), html)
    assert.ok(output.includes('AFTER'), html)
  }

  // Foreign self-closing rawtext-named elements must close immediately and
  // not emit literal closing tags.
  for (const tag of ['title', 'textarea']) {
    const html = `<svg><${tag}/>${SECRET}</svg>AFTER`
    const output = await fetchHtml(html)
    assert.ok(output.includes(SECRET), html)
    assert.equal(output.includes('</svg>'), false, html)
  }

  // Inside SVG title (an HTML integration point) child SVG/HTML script rules
  // apply again in the HTML namespace.
  const titleScript = await fetchHtml(`<svg><title><script>${SECRET}</script></title></svg>AFTER`)
  assert.equal(titleScript.includes(SECRET), false)
  assert.ok(titleScript.includes('AFTER'))

  // MathML title is not an HTML integration point: its script child stays a
  // foreign element in the data state (comment runs to EOF, no text leaks).
  const mathTitle = await fetchHtml(`<math><title><script><!--</script>${SECRET}`)
  assert.equal(mathTitle.includes(SECRET), false)
  const mathTitleClosed = await fetchHtml(`<math><title><script>x</script>${SECRET}</title></math>AFTER`)
  assert.ok(mathTitleClosed.includes(SECRET))
  assert.ok(mathTitleClosed.includes('AFTER'))
})

test('r11 F3 foreign table-part and void elements carry hidden suppression', async () => {
  const hiddenCases = [
    `<svg><tbody hidden>${SECRET}</tbody></svg>AFTER`,
    `<math><caption hidden>${SECRET}</caption></math>AFTER`,
    `<svg><colgroup hidden>${SECRET}</colgroup></svg>AFTER`,
    `<svg><tfoot hidden>${SECRET}</tfoot></svg>AFTER`,
    `<svg><thead hidden>${SECRET}</thead></svg>AFTER`,
    `<svg><tr hidden>${SECRET}</tr></svg>AFTER`,
    `<svg><input hidden>${SECRET}</svg>AFTER`,
    `<math><wbr hidden>${SECRET}</math>AFTER`,
    `<svg><link hidden>${SECRET}</svg>AFTER`,
    `<svg><area hidden>${SECRET}</svg>AFTER`,
    `<svg><col hidden>${SECRET}</svg>AFTER`,
  ]
  for (const html of hiddenCases) {
    const output = await fetchHtml(html)
    assert.equal(output.includes(SECRET), false, html)
    assert.ok(output.includes('AFTER'), html)
  }

  // Self-closing hidden foreign elements have no children and must not hide
  // following text.
  const selfClose = await fetchHtml(`<svg><g hidden/>${SECRET}</svg>AFTER`)
  assert.ok(selfClose.includes(SECRET))
  assert.ok(selfClose.includes('AFTER'))
})

test('r11 F4 CDATA directly inside SVG/MathML integration points stays visible', async () => {
  for (const html of [
    `<svg><foreignObject><![CDATA[${SECRET}]]></foreignObject></svg>AFTER`,
    `<svg><desc><![CDATA[${SECRET}]]></desc></svg>AFTER`,
    `<svg><title><![CDATA[${SECRET}]]></title></svg>AFTER`,
    `<svg><mi><![CDATA[${SECRET}]]></mi></svg>AFTER`,
    `<svg><annotation-xml encoding="text/html"><![CDATA[${SECRET}]]></annotation-xml></svg>AFTER`,
    `<math><mi><![CDATA[${SECRET}]]></mi></math>AFTER`,
    `<math><foreignObject><![CDATA[${SECRET}]]></foreignObject></math>AFTER`,
    `<math><annotation-xml encoding="text/html"><![CDATA[${SECRET}]]></annotation-xml></math>AFTER`,
  ]) {
    const output = await fetchHtml(html)
    assert.ok(output.includes(SECRET), html)
    assert.ok(output.includes('AFTER'), html)
  }

  // Inside an HTML child of an integration point the adjusted current node is
  // HTML again, so CDATA is a bogus comment (host parity).
  const nested = await fetchHtml(`<svg><foreignObject><div><![CDATA[${SECRET}]]></div></foreignObject></svg>AFTER`)
  assert.equal(nested.includes(SECRET), false)
  assert.ok(nested.includes('AFTER'))
})

test('r11 F5 matching formatting end tags and table markers clear hidden formatting suppression', async () => {
  const visibleCases = [
    `<div><b hidden>X</div></b>${SECRET}`,
    `<div><b hidden>X</div><i>Y</i></b>${SECRET}`,
    `<div><b hidden><b hidden>X</div></b></b>${SECRET}`,
    `<div><b hidden>X</div><table><tr><td>${SECRET}</td></tr></table>`,
    `<div><b hidden>X</div><table><caption>${SECRET}</caption></table>`,
  ]
  for (const html of visibleCases) {
    const output = await fetchHtml(html)
    assert.ok(output.includes(SECRET), html)
  }

  const hiddenCases = [
    `<div><b hidden>X</div>${SECRET}`,
    `<div><b hidden>X</div><b>Y</b>${SECRET}`,
    `<div><b hidden>X</div><i>${SECRET}`,
    `<div><b hidden><b hidden>X</div></b>${SECRET}`,
    `<div><b hidden>X</div><applet>${SECRET}</applet>`,
    `<div><b hidden>X</div><table>${SECRET}</table>`,
  ]
  for (const html of hiddenCases) {
    const output = await fetchHtml(html)
    assert.equal(output.includes(SECRET), false, html)
  }
})

test('r11 F6 noscript children are parsed as markup like host (scripting-flag parity)', async () => {
  const hiddenCases = [
    `<noscript>${SECRET}</noscript>AFTER`,
    `<noscript><div>${SECRET}</div></noscript>AFTER`,
    `<noscript><t</noscript>${SECRET}`,
    `<noscript><div></noscript>${SECRET}`,
  ]
  for (const html of hiddenCases) {
    const output = await fetchHtml(html)
    assert.equal(output.includes(SECRET), false, html)
  }

  // The malformed </div> closes the hidden ancestor across noscript.
  const closed = await fetchHtml(`<div hidden><noscript></div>${SECRET}</noscript>AFTER`)
  assert.ok(closed.includes(SECRET))
  assert.ok(closed.includes('AFTER'))

  const span = await fetchHtml(`<noscript><span></noscript>${SECRET}`)
  assert.ok(span.includes(SECRET))
})

test('r11 F7 HTML5 tag-name characters are consumed through the tag name (host parity)', async () => {
  for (const html of [
    `<script<script>${SECRET}</div>AFTER`,
    `<style<style/>${SECRET}</style>AFTER`,
    `<div=hidden>${SECRET}</div>AFTER`,
  ]) {
    const output = await fetchHtml(html)
    assert.ok(output.includes(SECRET), html)
    assert.ok(output.includes('AFTER'), html)
  }

  // Normal tags still behave as before.
  const hidden = await fetchHtml(`<div hidden>${SECRET}</div>AFTER`)
  assert.equal(hidden.includes(SECRET), false)
  assert.ok(hidden.includes('AFTER'))
  const script = await fetchHtml(`<script>${SECRET}</script>AFTER`)
  assert.equal(script.includes(SECRET), false)
  assert.ok(script.includes('AFTER'))
})

test('r11 minor parity: aria-hidden is compared without trimming', async () => {
  const output = await fetchHtml(`<div aria-hidden=" true ">${SECRET}</div>AFTER`)
  assert.ok(output.includes(SECRET))
  assert.ok(output.includes('AFTER'))
})
