import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'

const hooks = registerHooks({
  load(url, context, next) {
    if (!url.endsWith('.tsx')) return next(url, context)
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    })
    return { shortCircuit: true, format: 'module', source: outputText }
  },
})
let shared
try { shared = await import('../src/components/shared.tsx') } finally { hooks.deregister() }

test('keeps blank lines and markdown characters inside a fenced code block', () => {
  const fence = String.fromCharCode(96).repeat(3)
  const content = ['# Report', '', fence + 'yaml', 'first: line', '', '# literal comment', '- literal list', fence, '', 'After'].join('\r\n')
  const html = renderToStaticMarkup(createElement(shared.Markdown, { content }))
  assert.match(html, /<pre><code>first: line\n\n# literal comment\n- literal list<\/code><\/pre><p>After<\/p>/)
})

test('does not serialize raw payloads during initial closed render', () => {
  let serialized = false
  const value = { toJSON() { serialized = true; return {} } }
  assert.match(renderToStaticMarkup(createElement(shared.RawJson, { value })), /<details/)
  assert.equal(serialized, false)
})

test('renders ordered lists, Markdown tables, quotes, and highlighted section headings safely', () => {
  const content = ['## Evidence', '3. Check **KPIs**', '4. Record result', '',
    '| Signal | Value |', '| :--- | ---: |', '| P99 | 45 ms |',
    '', '> Observed <script>alert(1)</script>', '> Second line', '', '- Done'].join('\n')
  const html = renderToStaticMarkup(createElement(shared.Markdown, { content, matchedSection: 'Evidence' }))
  assert.match(html, /class="md-matched">Evidence/)
  assert.match(html, /<ol start="3"><li>Check <strong>KPIs<\/strong><\/li><li>Record result<\/li><\/ol>/)
  assert.match(html, /<th scope="col">Signal<\/th><th scope="col">Value<\/th>/)
  assert.match(html, /<td>P99<\/td><td>45 ms<\/td>/)
  assert.match(html, /<blockquote><p>Observed &lt;script&gt;alert\(1\)&lt;\/script&gt;<\/p><p>Second line<\/p><\/blockquote>/)
  assert.match(html, /<ul><li>Done<\/li><\/ul>/)
})

test('shows reduction percentages only for improved error and P99', () => {
  const html = renderToStaticMarkup(createElement(shared.Deltas, {
    before: { error_rate: .5, p99_latency_ms: 900, memory_mb: 500 },
    after: { error_rate: .005, p99_latency_ms: 1000, memory_mb: 200 }, mttr: 20,
  }))
  assert.match(html, /−99%/)
  assert.equal(html.match(/delta-reduction/g).length, 1)
})
