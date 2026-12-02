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
