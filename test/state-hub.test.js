import assert from 'node:assert/strict'
import test from 'node:test'

import { createStateHub, normaliseState, stateEventFrame } from '../lib/state-hub.js'

const idle = { ok: true, baseline: 'chat', current: 'chat', loaded: false, api: 'recompose' }
const loaded = { ok: true, baseline: 'chat', current: 'investigate', loaded: true, api: 'recompose' }

test('a subscriber gets the snapshot on connect and then only when the value changed', () => {
  let state = idle
  let reads = 0
  const hub = createStateHub(() => { reads += 1; return state })
  const got = []
  const stop = hub.subscribe('s1', (payload) => got.push(payload))

  assert.deepEqual(got, [idle])
  assert.equal(reads, 1)

  hub.publish('s1')
  assert.equal(got.length, 1, 'an unchanged snapshot is not sent again')

  state = loaded
  hub.publish('s1')
  assert.equal(got.length, 2)
  assert.deepEqual(got[1], loaded)

  hub.publish('s1')
  assert.equal(got.length, 2, 'a repeated read of the same state stays silent')
  stop()
  assert.equal(hub.subscriberCount(), 0)
})

test('publish() warms every channel but a named publish only touches its own session', () => {
  const states = { a: idle, b: loaded }
  const hub = createStateHub((id) => states[id])
  const a = []
  const b = []
  hub.subscribe('a', (payload) => a.push(payload))
  hub.subscribe('b', (payload) => b.push(payload))

  states.a = loaded
  hub.publish('a')
  assert.equal(a.length, 2)
  assert.equal(b.length, 1, 'the other session was not read')

  states.b = idle
  hub.publish()
  assert.equal(b.length, 2)

  states.a = idle
  states.b = loaded
  hub.publish()
  assert.equal(a.length, 3)
  assert.equal(b.length, 3)
})

test('unsubscribing works per subscriber and is idempotent', () => {
  let state = idle
  const hub = createStateHub(() => state)
  const first = []
  const second = []
  const stopFirst = hub.subscribe('s1', (payload) => first.push(payload))
  hub.subscribe('s1', (payload) => second.push(payload))

  stopFirst()
  stopFirst()
  state = loaded
  hub.publish('s1')
  assert.equal(first.length, 1)
  assert.equal(second.length, 2)
  assert.equal(hub.subscriberCount('s1'), 1)
  assert.equal(hub.subscriberCount(), 1)
})

test('a subscriber whose push throws is dropped and does not starve the others', () => {
  let state = idle
  const hub = createStateHub(() => state)
  const healthy = []
  hub.subscribe('s1', (payload) => {
    if (payload.loaded) throw new Error('connection is gone')
  })
  hub.subscribe('s1', (payload) => healthy.push(payload))

  state = loaded
  hub.publish('s1')
  assert.deepEqual(healthy[1], loaded)
  assert.equal(hub.subscriberCount('s1'), 1, 'the throwing subscriber was removed')
  state = idle
  hub.publish('s1')
  assert.equal(healthy.length, 3, 'the remaining subscriber keeps receiving')
})

test('a throwing state read becomes an error snapshot instead of escaping', () => {
  const hub = createStateHub(() => { throw new Error('no such agent') })
  const got = []
  hub.subscribe('s1', (payload) => got.push(payload))
  assert.deepEqual(got, [{ ok: false, error: 'no such agent' }])
})

test('normaliseState keeps the shape the Client reads, including the preset API kind', () => {
  assert.deepEqual(normaliseState({ ok: true, baseline: 'chat', current: 'investigate', loaded: true, api: 'recompose' }), loaded)
  assert.deepEqual(normaliseState({ ok: true, baseline: 7, current: undefined, loaded: 'yes' }), { ok: true, baseline: null, current: null, loaded: false, api: null })
  assert.deepEqual(normaliseState({ ok: false, error: 'This session is not loaded' }), { ok: false, error: 'This session is not loaded' })
  assert.deepEqual(normaliseState(null), { ok: false, error: 'state was refused' })
  assert.deepEqual(normaliseState({ ok: true, baseline: 'x', current: 'x', loaded: false, extra: true, api: 'select' }), { ok: true, baseline: 'x', current: 'x', loaded: false, api: 'select' })
})

test('stateEventFrame writes one data line and escapes line breaks', () => {
  const frame = stateEventFrame({ ok: false, error: 'line one\nline two' })
  assert.equal(frame.endsWith('\n\n'), true)
  const data = frame.split('\n').find((line) => line.startsWith('data: '))
  assert.ok(data)
  assert.deepEqual(JSON.parse(data.slice('data: '.length)), { ok: false, error: 'line one\nline two' })
  assert.equal(frame.split('\n').filter((line) => line.startsWith('data: ')).length, 1, 'a payload cannot forge a second data line')
})

test('subscribe rejects a missing session id or push callback', () => {
  const hub = createStateHub(() => idle)
  assert.throws(() => hub.subscribe('', () => {}), /session id/)
  assert.throws(() => hub.subscribe('s1', null), /push/)
  assert.throws(() => createStateHub(null), /readState/)
})
