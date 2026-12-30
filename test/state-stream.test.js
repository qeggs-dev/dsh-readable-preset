import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// Keep the overlay store away from the real profile: apply() reads it when an
// agent is created. This test does not create an agent.
process.env.DSH_HOME = join(tmpdir(), 'readable-preset-state-stream-test')

const { apply } = await import('../index.js')

function createHarness() {
  const state = { recorded: 'chat', running: 'chat', present: true }
  const agent = { id: 's1', ctx: {}, session: {} }
  const routes = new Map()
  const listeners = new Map()
  const disposers = []
  const ctx = {
    webServer: {
      getOrigin: () => 'http://127.0.0.1:5474',
      register(route) { routes.set(route.path, route); return () => routes.delete(route.path) },
    },
    effect(fn) { const off = fn(); if (typeof off === 'function') disposers.push(off); return off },
    on(name, listener) {
      let set = listeners.get(name)
      if (set === undefined) { set = new Set(); listeners.set(name, set) }
      set.add(listener)
      return () => set.delete(listener)
    },
    emit(name, ...args) { for (const listener of [...(listeners.get(name) ?? [])]) listener(...args) },
    tools: { register() { return () => {} } },
    agentPresets: { composedPreset: (agentCtx) => (agentCtx === agent.ctx ? state.running : undefined), recompose() {} },
    agents: { get: (id) => (state.present && id === agent.id ? agent : undefined) },
    sessionProjections: { stateOf: (session, key) => (session === agent.session && key === 'agentPreset' ? state.recorded : undefined) },
    systemPrompt: {},
    logger: { warn() {} },
  }
  apply(ctx)
  return { ctx, state, agent, routes, dispose() { for (const off of disposers.splice(0)) off() } }
}

function fakeResponse() {
  const res = new EventEmitter()
  res.chunks = []
  res.statusCode = null
  res.headers = null
  res.writableEnded = false
  res.destroyed = false
  res.writeHead = (status, headers) => { res.statusCode = status; res.headers = headers ?? {}; return res }
  res.flushHeaders = () => {}
  res.write = (chunk) => { res.chunks.push(String(chunk)); return true }
  res.end = (chunk) => {
    if (chunk !== undefined) res.chunks.push(String(chunk))
    res.writableEnded = true
    res.emit('close')
    return res
  }
  return res
}

function connect(harness, sessionId = 's1') {
  const route = harness.routes.get('/readable-preset/events')
  assert.ok(route, 'the events route is registered')
  const req = new EventEmitter()
  req.method = 'GET'
  req.url = '/readable-preset/events?sessionId=' + encodeURIComponent(sessionId)
  const res = fakeResponse()
  route.handler(req, res)
  return { req, res }
}

/** The JSON payloads of every `event: state` frame written so far. */
function snapshots(res) {
  return res.chunks.join('').split('\n\n')
    .filter((block) => block.includes('data: '))
    .map((block) => JSON.parse(block.split('\n').find((line) => line.startsWith('data: ')).slice(6)))
}

test('GET /events streams the initial snapshot and pushes only real state changes', () => {
  const h = createHarness()
  try {
    const { req, res } = connect(h)
    assert.equal(res.statusCode, 200)
    assert.match(String(res.headers['content-type']), /^text\/event-stream/)
    assert.equal(res.headers['cache-control'], 'no-store, no-transform')
    assert.deepEqual(snapshots(res), [{ ok: true, baseline: 'chat', current: 'chat', loaded: false, api: 'recompose' }])

    h.state.running = 'investigate'
    h.ctx.emit('tools/change')
    assert.deepEqual(snapshots(res).at(-1), { ok: true, baseline: 'chat', current: 'investigate', loaded: true, api: 'recompose' })
    assert.equal(snapshots(res).length, 2)

    // Another recompose that ends in the same place must not write a frame.
    h.ctx.emit('tools/change')
    h.ctx.emit('tools/change')
    assert.equal(snapshots(res).length, 2)

    // The recorded preset can move too (the platform's own selection).
    h.state.recorded = 'review'
    h.ctx.emit('agent-preset/selected', 's1', 'review')
    assert.deepEqual(snapshots(res).at(-1), { ok: true, baseline: 'review', current: 'investigate', loaded: true, api: 'recompose' })
    assert.equal(snapshots(res).length, 3)
    req.emit('close')
  } finally {
    h.dispose()
  }
})

test('a closed request stops the stream from being written; plugin disposal ends it', () => {
  const h = createHarness()
  const { req, res } = connect(h)
  req.emit('close')
  const seen = snapshots(res).length
  h.state.running = 'investigate'
  h.ctx.emit('tools/change')
  assert.equal(snapshots(res).length, seen, 'a disconnected stream is no longer pushed to')
  h.dispose()

  const second = createHarness()
  const stream = connect(second)
  second.dispose()
  assert.equal(stream.res.writableEnded, true, 'unloading the plugin ends the open response')
  const after = snapshots(stream.res).length
  second.state.running = 'investigate'
  second.ctx.emit('tools/change')
  assert.equal(snapshots(stream.res).length, after)
})

test('a session missing at connect stays subscribed and turns ready on a later event', () => {
  const h = createHarness()
  try {
    h.state.present = false
    const { req, res } = connect(h)
    assert.deepEqual(snapshots(res), [{ ok: false, error: 'This session is not loaded in the Host process.' }])

    h.state.present = true
    h.ctx.emit('tools/change')
    assert.deepEqual(snapshots(res).at(-1), { ok: true, baseline: 'chat', current: 'chat', loaded: false, api: 'recompose' })

    h.state.present = false
    h.ctx.emit('agent/disposed', { agent: h.agent })
    assert.deepEqual(snapshots(res).at(-1), { ok: false, error: 'This session is not loaded in the Host process.' })
    req.emit('close')
  } finally {
    h.dispose()
  }
})

test('the events route rejects a missing session id and non-GET methods', () => {
  const h = createHarness()
  try {
    const route = h.routes.get('/readable-preset/events')
    const missing = new EventEmitter()
    missing.method = 'GET'
    missing.url = '/readable-preset/events'
    const missingRes = fakeResponse()
    route.handler(missing, missingRes)
    assert.equal(missingRes.statusCode, 400)
    assert.deepEqual(JSON.parse(missingRes.chunks.join('')), { ok: false, error: '`sessionId` is required.' })

    const posted = new EventEmitter()
    posted.method = 'POST'
    posted.url = '/readable-preset/events?sessionId=s1'
    const postedRes = fakeResponse()
    route.handler(posted, postedRes)
    assert.equal(postedRes.statusCode, 405)
  } finally {
    h.dispose()
  }
})

test('an idle stream gets a comment heartbeat that stops with the connection', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const h = createHarness()
  try {
    const { req, res } = connect(h)
    t.mock.timers.tick(25000)
    assert.match(res.chunks.join(''), /: heartbeat\n\n/)
    req.emit('close')
    const before = res.chunks.length
    t.mock.timers.tick(100000)
    assert.equal(res.chunks.length, before, 'the heartbeat interval was cleared on close')
  } finally {
    h.dispose()
    t.mock.timers.reset()
  }
})

test('the events route streams over a real HTTP response', { timeout: 5000 }, async () => {
  const h = createHarness()
  const server = http.createServer((req, res) => { h.routes.get('/readable-preset/events').handler(req, res) })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address()
    const response = await fetch('http://127.0.0.1:' + port + '/readable-preset/events?sessionId=s1')
    assert.equal(response.status, 200)
    assert.match(String(response.headers.get('content-type')), /^text\/event-stream/)
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let text = ''
    const frames = () => text.split('data: ').length - 1
    while (frames() < 1) { const { value, done } = await reader.read(); assert.equal(done, false); text += decoder.decode(value, { stream: true }) }
    assert.match(text, /"current":"chat"/)

    h.state.running = 'investigate'
    h.ctx.emit('tools/change')
    while (frames() < 2) { const { value, done } = await reader.read(); assert.equal(done, false); text += decoder.decode(value, { stream: true }) }
    assert.match(text, /"loaded":true/)
    await reader.cancel()
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    h.dispose()
  }
})
