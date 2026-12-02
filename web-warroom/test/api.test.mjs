import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { ApiError, resolveApiBase } from '../src/services/api.ts'

test('formats FastAPI strings, Pydantic validation arrays, and nested structured details', () => {
  assert.equal(new ApiError(404, { detail: '  Ticket not found  ' }).message, 'Ticket not found')
  const validation = new ApiError(422, { detail: [
    { loc: ['body', 'operator'], msg: 'Field required', input: {} },
    { loc: ['body', 'args', 0], msg: 'Input should be a string' },
  ] })
  assert.equal(validation.status, 422)
  assert.equal(validation.detail, 'body.operator · Field required；body.args.0 · Input should be a string')
  const conflict = new ApiError(409, { detail: { code: 'processed', reason: 'Already decided', message: { message: 'Refresh the incident' } } })
  assert.equal(conflict.code, 'processed')
  assert.equal(conflict.message, 'Already decided · Refresh the incident')
  assert.match(new ApiError(502, null).message, /HTTP 502/)
})

test('uses same-origin paths for an empty Vite base and passes resume headers', async (t) => {
  assert.equal(resolveApiBase(undefined), 'http://127.0.0.1:8000')
  assert.equal(resolveApiBase(' https://bff.example.test/// '), 'https://bff.example.test')
  assert.equal(resolveApiBase(''), '')
  const hook = registerHooks({
    load(url, context, next) {
      const result = next(url, context)
      if (!url.endsWith('api.ts?same-origin')) return result
      return { ...result, source: 'import.meta.env = { VITE_API_BASE_URL: "" };\n' + result.source.toString() }
    },
  })
  let api
  try { api = await import('../src/services/api.ts?same-origin') } finally { hook.deregister() }
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push([url, init])
    if (url.includes('/events?')) return new Response(': keepalive\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
    if (url.includes('/approvals/')) return Response.json({ detail: { reason: 'Ticket expired', code: 'expired' } }, { status: 410 })
    return Response.json({ status: 'ok' })
  })
  let activity = false
  await api.probeHealth()
  await api.remote.snapshot()
  await Array.fromAsync(api.remote.events('inc/test', true, undefined, { lastEventId: '19', onActivity: () => { activity = true } }))
  await assert.rejects(api.remote.decide('ticket', { decision: 'approve', operator: 'operator', comment: '' }),
    (error) => error instanceof api.ApiError && error.status === 410 && error.message === 'Ticket expired' && error.code === 'expired')
  assert.deepEqual(calls.map(([url]) => url), ['/health', '/api/v1/warroom/snapshot',
    '/api/v1/warroom/incidents/inc%2Ftest/events?follow=true', '/api/v1/warroom/approvals/ticket/decision'])
  assert.equal(calls[2][1].headers['Last-Event-ID'], '19')
  assert.equal(activity, true)
})

test('trims the configured War Room token and omits the header for empty tokens', async (t) => {
  const cases = new Map([
    ['configured', '  test-warroom-token  '],
    ['empty', ''],
    ['whitespace', '  '],
    ['unset', undefined],
  ])
  const hook = registerHooks({
    load(url, context, next) {
      const result = next(url, context)
      const match = /api\.ts\?token=(\w+)$/.exec(url)
      if (!match) return result
      const env = { VITE_API_BASE_URL: '', VITE_WARROOM_API_TOKEN: cases.get(match[1]) }
      return { ...result, source: 'import.meta.env = ' + JSON.stringify(env) + ';\n' + result.source.toString() }
    },
  })
  t.after(() => hook.deregister())
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }))
  for (const name of cases.keys()) {
    const { remote } = await import('../src/services/api.ts?token=' + name)
    await remote.reset()
    const [url, init] = fetch.mock.calls.at(-1).arguments
    assert.equal(url, '/api/v1/warroom/chaos/reset')
    assert.equal(init.method, 'POST')
    if (name === 'configured') {
      assert.equal(init.headers['X-Warroom-Token'], 'test-warroom-token')
    } else {
      assert.equal(Object.hasOwn(init.headers, 'X-Warroom-Token'), false, name)
    }
  }
})
