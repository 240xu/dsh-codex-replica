import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerTools } from '../src/tools.js'

const AGENT = {
  id: 'agent-1',
  model: { current: () => ({ provider: 'p1' }) },
  session: { requestContext: () => ({ provider: 'p1' }) },
}

function replicaHarness({ fetch, search } = {}) {
  const tools = new Map()
  const web = {
    async fetch(request, signal) {
      if (fetch) return fetch(request, signal)
      return { url: request.url, statusCode: 200, body: { kind: 'html', content: '' }, truncated: false }
    },
    async search(request, signal) {
      if (search) return search(request, signal)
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
  return { tools, web }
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

async function searchOutput(search) {
  const { tools } = replicaHarness({ search })
  return await tools.get('web_search').execute({ query: 'q' }, { agent: AGENT, signal: undefined })
}

const SECRET = 'K9QZ'

test('r10 F1 named HTML entities decode before hidden checks and in visible text', async () => {
  const hiddenCases = [
    '<div style="display&colon;none">K9QZ</div><p>after</p>',
    '<div style="display&NewLine;:none">K9QZ</div><p>after</p>',
    '<div style="display&Tab;:none">K9QZ</div><p>after</p>',
    '<div style="visibility&colon;hidden">K9QZ</div><p>after</p>',
    '<div style="visibility&colon;collapse">K9QZ</div><p>after</p>',
    '<div style="display&ensp;:none">K9QZ</div><p>after</p>',
    '<div style="display&emsp;:none">K9QZ</div><p>after</p>',
    '<div style="display&thinsp;:none">K9QZ</div><p>after</p>',
    // Legacy named reference without ';' is decoded in an attribute when not
    // followed by '=' or an ASCII alphanumeric.
    '<div style="display&nbsp:none">K9QZ</div><p>after</p>',
  ]
  for (const html of hiddenCases) {
    const output = await fetchHtml(html)
    assert.equal(output.includes(SECRET), false, html)
    assert.ok(output.includes('after'), html)
  }

  // In an attribute, a semicolonless legacy reference followed by an ASCII
  // alphanumeric must remain literal.
  const attrLiteral = await fetchHtml('<div style="display&nbspx:none">K9QZ</div><p>after</p>')
  assert.ok(attrLiteral.includes(SECRET))

  const visible = await fetchHtml('<p>&eacute; &colon; &copy; &mdash; &AMP; &LT; &NotEqualTilde; &nbsp; end</p>')
  assert.ok(visible.includes('é : © — & < ≂̸ \u00a0 end'), JSON.stringify(visible.slice(-120)))

  const legacyText = await fetchHtml('<p>&amp &lt &notit; &ampx</p>')
  assert.ok(legacyText.includes('& < ¬it; &x'), JSON.stringify(legacyText.slice(-80)))

  const rcdata = await fetchHtml('<textarea>&eacute; &colon; &copy;</textarea><title>&mdash; &eacute;</title>')
  assert.ok(rcdata.includes('é : ©'))
  assert.ok(rcdata.includes('— é'))
})

test('r10 F1 semicolonless and error-handling numeric character references decode', async () => {
  const hiddenCases = [
    '<div style="display&#58 none">K9QZ</div><p>after</p>',
    '<div style="display&#x3a none">K9QZ</div><p>after</p>',
    '<div style="display&#58none">K9QZ</div><p>after</p>',
    '<div style="display&#x3anone">K9QZ</div><p>after</p>',
    '<div aria-hidden="&#116rue">K9QZ</div><p>after</p>',
    '<div aria-hidden="&#116r&#117;e">K9QZ</div><p>after</p>',
  ]
  for (const html of hiddenCases) {
    const output = await fetchHtml(html)
    assert.equal(output.includes(SECRET), false, html)
    assert.ok(output.includes('after'), html)
  }

  const mapped = await fetchHtml('<p>&#0; &#128; &#133; &#159; &#xD800; &#x110000; &#x10FFFF; &#; &#x; &#58 &#58x &#x3a;</p>')
  assert.ok(mapped.includes('\uFFFD € … Ÿ \uFFFD \uFFFD \u{10FFFF} &#; &#x; : :x :'), JSON.stringify(mapped.slice(-160)))

  const eofNoSemi = await fetchHtml('<p>&#58')
  assert.ok(eofNoSemi.endsWith(':'))
})

test('r10 F2 closing tags across HTML special/scope elements do not pop hidden ancestors', async () => {
  const hiddenCases = [
    '<span hidden><p>X</span>K9QZ',
    '<span hidden><div>X</span>K9QZ',
    '<label hidden><div>X</label>K9QZ',
    '<span hidden><li>X</span>K9QZ',
    '<span hidden><h1>X</span>K9QZ',
    '<span hidden><button>X</span>K9QZ',
    '<span hidden><form>X</span>K9QZ',
    '<span hidden><pre>X</span>K9QZ',
    '<span hidden><section>X</span>K9QZ',
    '<span hidden><ul>X</span>K9QZ',
    '<div hidden><applet></div>K9QZ',
    '<div hidden><marquee></div>K9QZ',
    '<div hidden><object></div>K9QZ',
    '<div hidden><svg><foreignObject></div>K9QZ',
    '<div hidden><svg><desc></div>K9QZ',
    '<div hidden><math><mi></div>K9QZ',
    '<div hidden><math><mo></div>K9QZ',
    '<div hidden><math><mn></div>K9QZ',
    '<div hidden><math><ms></div>K9QZ',
    '<div hidden><math><mtext></div>K9QZ',
    '<div hidden><math><annotation-xml></div>K9QZ',
    '<div hidden><math><annotation-xml encoding="text/html"></div>K9QZ',
    '<p hidden><button></p>K9QZ',
    '<p hidden><object></p>K9QZ',
    '<p hidden><marquee></p>K9QZ',
    '<p hidden><applet></p>K9QZ',
    '<p hidden><svg><foreignObject></p>K9QZ',
    '<p hidden><math><mi></p>K9QZ',
    '<h1 hidden><applet></h1>K9QZ',
    '<h1 hidden><object></h1>K9QZ',
    '<form hidden><div></form>K9QZ',
    '<button hidden><applet></button>K9QZ',
    '<ul><li hidden><ol></li>K9QZ</ul>',
    '<li hidden><ul></li>K9QZ',
    '<div hidden><span><object></div>K9QZ',
    '<svg><desc><span hidden><nav></desc>K9QZAFTER',
    '<svg><desc><span hidden>&amp;</desc>K9QZ',
    '<math><mi hidden><optgroup style="display:none">X</mi>K9QZ',
  ]
  for (const html of hiddenCases) {
    const output = await fetchHtml(html)
    assert.equal(output.includes(SECRET), false, html)
  }
})

test('r10 F2/F7 barriers keep well-formed content visible and do not over-hide malformed tables/selects', async () => {
  const visibleCases = [
    ['<div hidden><p>SECRET</div>AFTER', ['AFTER'], ['SECRET']],
    ['<span hidden><p>X</p></span>AFTER', ['AFTER'], []],
    ['<div hidden><span></div>K9QZ', ['K9QZ'], []],
    ['<p hidden><span></p>K9QZ', ['K9QZ'], []],
    ['<span hidden><option>X</span>K9QZ', ['K9QZ'], []],
    ['<span hidden><td>K9QZ</span>AFTER', ['AFTER'], ['K9QZ']],
    ['<span hidden><caption>K9QZ</span>AFTER', ['AFTER'], ['K9QZ']],
    ['<div style="display:none"><table><tr><td>nav</table></div><p>ARTICLE</p>', ['ARTICLE'], ['nav']],
    ['<table hidden><tr><td>nav</table><p>ARTICLE</p>', ['ARTICLE'], ['nav']],
    ['<select hidden><option>nav</select><p>ARTICLE</p>', ['ARTICLE'], ['nav']],
    ['<div hidden><table><tr><td>K9QZ</table></div>AFTER', ['AFTER'], ['K9QZ']],
    ['<div hidden><table><tbody><tr><td>K9QZ</td></tr></table></div>AFTER', ['AFTER'], ['K9QZ']],
    ['<div hidden><table><tr><td><table><tr><td>K9QZ</table></td></tr></table></div>AFTER', ['AFTER'], ['K9QZ']],
    ['<table hidden><tbody><tr><td>K9QZ</td></tr></table>AFTER', ['AFTER'], ['K9QZ']],
  ]
  for (const [html, present, absent] of visibleCases) {
    const output = await fetchHtml(html)
    for (const token of present) assert.ok(output.includes(token), `${html} should include ${token}`)
    for (const token of absent) assert.equal(output.includes(token), false, `${html} should not include ${token}`)
  }
})

test('r10 F3 active formatting reconstruction keeps hidden formatting elements suppressing following content', async () => {
  const hiddenCases = [
    '<div><b hidden>X</div>K9QZ',
    '<div><b aria-hidden="true">X</div>K9QZ',
    '<div><i style="display:none">X</div>K9QZ',
    '<div><font hidden>X</div>K9QZ',
    '<div><strong hidden>X</div>K9QZ',
    '<div><code hidden>X</div>K9QZ',
    '<div><b hidden></div>K9QZ',
    '<span><b hidden></span>K9QZ',
    '<div><b hidden>X</div><b>Y</b>K9QZ',
    '<div><b hidden>X</div><div>Y</div>K9QZ',
  ]
  for (const html of hiddenCases) {
    const output = await fetchHtml(html)
    assert.equal(output.includes(SECRET), false, html)
  }

  // Properly closed formatting elements and non-formatting hidden spans do
  // not reconstruct.
  for (const html of [
    '<div><b hidden>X</b></div>K9QZ',
    '<div><span hidden>X</div>K9QZ',
    '<div hidden><b hidden>X</b></div>K9QZ',
  ]) {
    const output = await fetchHtml(html)
    assert.ok(output.includes(SECRET), html)
  }
  assert.ok((await fetchHtml('<div><b>X</div>AFTER')).includes('AFTER'))
})

test('r10 F4 script double-escaped raw text state', async () => {
  const hiddenCases = [
    '<script><!--<script></script>K9QZ',
    '<script><!--<script></script>K9QZ</script>-->AFTER',
    '<SCRIPT><!--<SCRIPT></SCRIPT>K9QZ',
  ]
  for (const html of hiddenCases) {
    const output = await fetchHtml(html)
    assert.equal(output.includes(SECRET), false, html)
  }
  assert.ok((await fetchHtml('<script><!--<script></script>K9QZ</script>-->AFTER')).includes('AFTER'))

  const visibleCases = [
    '<script><!--<script></script></script>K9QZ',
    '<script><!--</script>K9QZ</script>',
    '<script><script></script>K9QZ',
    '<script><!--<script>--></script>K9QZ',
  ]
  for (const html of visibleCases) {
    const output = await fetchHtml(html)
    assert.ok(output.includes(SECRET), html)
  }
})

test('r10 F5 foreign CDATA sections are text, not markup', async () => {
  const hiddenCases = [
    '<div hidden><svg><![CDATA[x></div>]]>K9QZ',
    '<div hidden><math><![CDATA[x></div>]]>K9QZ',
    '<span hidden><svg><![CDATA[x></span>]]>K9QZ',
    '<div hidden><svg><![CDATA[<script></div>]]>K9QZ',
    '<svg><desc><span hidden><![CDATA[x><p>]]></div></span>K9QZAFTER',
  ]
  for (const html of hiddenCases) {
    const output = await fetchHtml(html)
    assert.equal(output.includes(SECRET), false, html)
  }

  const svgVisible = await fetchHtml('<svg><![CDATA[VISIBLE_CDATA]]></svg>AFTER')
  assert.ok(svgVisible.includes('VISIBLE_CDATA'))
  assert.ok(svgVisible.includes('AFTER'))
  const mathVisible = await fetchHtml('<math><![CDATA[MATH_CDATA_1]]></math>')
  assert.ok(mathVisible.includes('MATH_CDATA_1'))
  // Character references are not decoded inside a CDATA section.
  const literal = await fetchHtml('<svg><![CDATA[&amp;]]></svg>')
  assert.ok(literal.includes('&amp;'))
})

test('r10 F6 comment scanning is linear in the number of comments', async () => {
  const html = '<!-- -->'.repeat(16000) + 'K9QZ'
  const start = performance.now()
  const output = await fetchHtml(html)
  const elapsed = performance.now() - start
  assert.ok(output.includes(SECRET))
  assert.ok(elapsed < 1500, `16000 small comments took ${Math.round(elapsed)}ms`)

  const bang = await fetchHtml('A<!--COMMENTBODY--!>VISIBLE_B')
  assert.ok(bang.includes('A'))
  assert.ok(bang.includes('VISIBLE_B'))
  assert.equal(bang.includes('COMMENTBODY'), false)
})

test('r10 F8 search output fallback keeps citation and answer with oversized source metadata', async () => {
  const hugeSource = (index) => ({
    url: `https://src.test/${index}/` + 'u'.repeat(12000),
    title: `T${index}` + 't'.repeat(12000),
    summary: 's'.repeat(800),
  })

  const sourcesOnly = await searchOutput(async () => ({
    content: '',
    sources: Array.from({ length: 10 }, (_, index) => hugeSource(index)),
  }))
  assert.ok(sourcesOnly.length <= 200_000, `length ${sourcesOnly.length}`)
  assert.ok(sourcesOnly.endsWith('\n\n[results truncated]'))
  assert.ok(sourcesOnly.includes('Cite the relevant URLs above as markdown links in your answer.'))
  assert.ok(sourcesOnly.includes('Sources:'))

  const withAnswer = await searchOutput(async () => ({
    content: 'ANSWER_BODY',
    sources: Array.from({ length: 10 }, (_, index) => hugeSource(index)),
  }))
  assert.ok(withAnswer.length <= 200_000, `length ${withAnswer.length}`)
  assert.ok(withAnswer.endsWith('\n\n[results truncated]'))
  assert.ok(withAnswer.includes('ANSWER_BODY'))
  assert.ok(withAnswer.includes('Cite the relevant URLs above as markdown links in your answer.'))

  const hugeBoth = await searchOutput(async () => ({
    content: 'ANSWER_START_' + 'A'.repeat(250_000),
    sources: Array.from({ length: 10 }, (_, index) => hugeSource(index)),
  }))
  assert.ok(hugeBoth.length <= 200_000, `length ${hugeBoth.length}`)
  assert.ok(hugeBoth.endsWith('\n\n[results truncated]'))
  assert.ok(hugeBoth.includes('ANSWER_START_'))
  assert.ok(hugeBoth.includes('Cite the relevant URLs above as markdown links in your answer.'))

  const emptyTruncated = await searchOutput(async () => ({
    content: '',
    sources: [],
    truncated: true,
  }))
  assert.ok(emptyTruncated.length <= 200_000)
  assert.ok(emptyTruncated.endsWith('\n\n[results truncated]'))
  assert.ok(emptyTruncated.includes('No results found.'))
  assert.ok(emptyTruncated.includes('Cite the relevant URLs above as markdown links in your answer.'))
})
