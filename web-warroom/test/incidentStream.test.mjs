import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'
import { streamIncident, createCursor, incidentOutcome, terminalStatuses } from '../src/services/incidentStream.ts'
import { requestSignal } from '../src/services/abort.ts'
import { readEventStream } from '../src/services/sse.ts'

const encoder = new TextEncoder()
const delta = (id) => encoder.encode('id: ' + id + '\nevent: thought_delta\ndata: {"stage":"rca","text":"evidence"}\n\n')
const completed = async () => false

for (const status of ['BLOCKED', 'COMPLETED', 'FAILED', 'EXPIRED', 'RESET']) {
  test(status + ' closes the stream without reconnecting', async () => {
    let opens = 0
    const result = await streamIncident({
      follow: async function* () { opens++ },
      signal: new AbortController().signal, cursor: createCursor(),
      onEvent: () => false, flush: () => {},
      completed: async () => terminalStatuses.has(status), retries: 0,
    })
    assert.equal(result, false)
    assert.equal(opens, 1)
  })
}

test('combined request signal preserves cancellation reasons and supplies a timeout', async () => {
  const parent = new AbortController()
  const active = requestSignal([parent.signal], 100)
  const reason = new Error('operator stop')
  parent.abort(reason)
  assert.equal(active.signal.reason, reason)
  active.dispose()
  assert.equal(requestSignal([parent.signal]).signal.reason, reason)
  const timeout = requestSignal([], 1)
  await once(timeout.signal, 'abort')
  assert.equal(timeout.signal.reason.name, 'TimeoutError')
})

test('replay preserves rejection and unsuccessful outcomes while recovered traces can use MCP evidence', () => {
  for (const status of ['REMEDIATION_FAILED', 'REJECTED', 'FAILED', 'EXPIRED']) {
    assert.deepEqual(incidentOutcome(status, 'apr-1'), { ok: status === 'REJECTED', status, approval_id: 'apr-1' })
  }
  assert.equal(incidentOutcome('RESOLVED'), null)
  assert.equal(incidentOutcome('BLOCKED'), null)
})

test('aborts an inactive connection and reconnects from the last sequence without duplicating events', async () => {
  const received = []
  let flushed = 0
  const reconnected = await streamIncident({
    initial: (signal, { onActivity }) => readEventStream(new ReadableStream({
      start(controller) { controller.enqueue(delta('7')) },
    }), { signal, onActivity }),
    follow: (signal, { lastEventId, onActivity }) => {
      assert.equal(lastEventId, '7')
      return readEventStream(new ReadableStream({
        start(controller) { controller.enqueue(delta('7')); controller.enqueue(delta('8')); controller.close() },
      }), { signal, onActivity })
    },
    signal: new AbortController().signal,
    cursor: createCursor(),
    onEvent: (event) => { received.push(event.id); return event.id === '8' },
    flush: () => flushed++,
    completed,
    idleMs: 10,
    retries: 1,
  })
  assert.equal(reconnected, true)
  assert.deepEqual(received, ['7', '8'])
  assert.equal(flushed, 2)
})

test('operator cancellation interrupts a blocked read without reconnecting', async () => {
  const abort = new AbortController()
  let opens = 0
  const work = streamIncident({
    follow: async function* (signal) {
      opens++
      setImmediate(() => abort.abort())
      await once(signal, 'abort')
      signal.throwIfAborted()
    },
    signal: abort.signal,
    cursor: createCursor(),
    onEvent: () => false,
    flush: () => {},
    completed,
  })
  await assert.rejects(work, { name: 'AbortError' })
  assert.equal(opens, 1)
})
