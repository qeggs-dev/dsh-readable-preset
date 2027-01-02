import assert from 'node:assert/strict'
import test from 'node:test'

const { apply } = await import('../index.js')

/** A minimal Host around a fake AgentPreset registry and a fake tool registry. */
function createHost({
  declared = [
    { id: 'ptc', name: 'Agent Mode', description: 'Programmatic tool calling' },
    { id: 'standard', name: 'Legacy', description: 'Every tool directly' },
    { id: 'minimal', name: 'Minimal', description: 'Fewer tools' },
    { id: 'chat', name: 'Chat', description: '' },
  ],
  defaultId = 'ptc',
  recorded = 'standard',
  composed = 'standard',
  tools = { ptc: ['run_code'], standard: ['read', 'write'], minimal: ['read'], chat: [] },
} = {}) {
  const registeredTools = new Map()
  const routes = []
  const state = { recorded, composed }
  const agent = { session: { marker: 'session' }, ctx: { marker: 'ctx' } }
  const agentPresets = {
    async list() { return declared },
    async resolve(id) {
      if (id === undefined) return { id: defaultId }
      const found = declared.find((row) => row.id === id)
      if (found === undefined) throw new Error('Unknown agent preset: ' + String(id))
      return { id: id }
    },
    acquireScope: async (id) => ({ key: id, [Symbol.asyncDispose]: async () => {} }),
    presetForSession(session) {
      if (session !== agent.session) return null
      return state.recorded
    },
    composedPreset(agentCtx) {
      if (agentCtx !== agent.ctx) return undefined
      return state.composed
    },
  }
  const ctx = {
    effect(fn) { const off = fn(); if (typeof off === 'function') this._offs.push(off) },
    _offs: [],
    tools: {
      register(def) { registeredTools.set(def.name, def); return () => registeredTools.delete(def.name) },
      getAll(scope) { return (tools[scope] ?? []).map((name) => ({ name })) },
    },
    agentPresets,
    webServer: {
      register(route) { routes.push(route); return () => {} },
    },
  }
  apply(ctx)
  return {
    ctx, agent, state, registeredTools, routes,
    async list() {
      return registeredTools.get('list_agent_presets').execute({ description: 'test roster' }, { agent })
    },
    dispose() { for (const off of ctx._offs.splice(0)) off() },
  }
}

/** Run one roster route request and resolve with the captured response. */
function request(routes, method = 'GET') {
  const route = routes.find((entry) => entry.path === '/readable-preset/presets')
  assert.ok(route, 'the read-only roster route is registered')
  return new Promise((resolve) => {
    let ended = false
    const res = {
      status: 0,
      headers: undefined,
      body: undefined,
      writeHead(status, headers) { this.status = status; this.headers = headers; return this },
      end(body) {
        if (ended) return
        ended = true
        if (body !== undefined) this.body = body
        resolve({ status: this.status, headers: this.headers, body: this.body })
      },
    }
    route.handler({ method }, res)
  })
}

test('apply registers only the read-only mode roster tool and one GET roster route', async () => {
  const h = createHost()
  try {
    assert.deepEqual([...h.registeredTools.keys()], ['list_agent_presets'])
    assert.equal(h.registeredTools.has('load_agent_preset'), false)
    assert.equal(h.registeredTools.has('unload_agent_preset'), false)
    assert.deepEqual(h.routes.map((route) => [route.kind, route.path]), [['exact', '/readable-preset/presets']])
    const refusals = await request(h.routes, 'POST')
    assert.equal(refusals.status, 405)
  } finally { h.dispose() }
})

test('list_agent_presets lists every declared mode with its tools and the recorded session mode', async () => {
  const h = createHost()
  try {
    const out = await h.list()
    assert.match(out.text, /^Purpose: test roster/)
    assert.match(out.text, /Agent modes declared in this profile: 4\./)
    assert.match(out.text, /This session's mode is "standard"\./)
    assert.match(out.text, /- ptc — Agent Mode \[default\]: 1 tools/)
    assert.match(out.text, /- standard — Legacy \[current\]: 2 tools/)
    assert.match(out.text, /  read, write/)
    assert.match(out.text, /- minimal — Minimal: 1 tools/)
    assert.match(out.text, /- chat — Chat: 0 tools/)
    assert.match(out.text, /\(no tools\)/)
    assert.match(out.text, /agent-preset\/locked/)
    assert.match(out.text, /This tool only reads/)
    assert.match(out.text, /new task/)
  } finally { h.dispose() }
})

test('list_agent_presets reads the live composition when the session records no mode', async () => {
  const h = createHost({ recorded: null, composed: 'minimal' })
  try {
    const out = await h.list()
    assert.match(out.text, /composed under "minimal", but its log records no mode yet/)
    assert.match(out.text, /- minimal — Minimal \[current\]: 1 tools/)
    assert.match(out.text, /- standard — Legacy: 2 tools/)
  } finally { h.dispose() }
})

test('list_agent_presets marks a broken mode unavailable and tolerates no readable mode', async () => {
  const declared = [
    { id: 'ptc', name: 'Agent Mode' },
    { id: 'bad', name: 'Bad', broken: 'activation failed\nline two' },
  ]
  const h = createHost({ declared, recorded: null, composed: null, tools: { ptc: ['run_code'] } })
  try {
    const out = await h.list()
    assert.match(out.text, /- bad — Bad: UNAVAILABLE \(activation failed line two\)/)
    assert.match(out.text, /This session runs no recorded or composed mode\./)
  } finally { h.dispose() }
})

test('list_agent_presets requires a description and an owning session', async () => {
  const h = createHost()
  try {
    const render = h.registeredTools.get('list_agent_presets').output.render
    assert.deepEqual(render({}, { text: 'hello' }), [{ type: 'text', text: 'hello' }])
    await assert.rejects(
      () => h.registeredTools.get('list_agent_presets').execute({}, { agent: h.agent }),
      /`description` is required/,
    )
    await assert.rejects(
      () => h.registeredTools.get('list_agent_presets').execute({ description: 'x' }, {}),
      /needs an owning agent session/,
    )
  } finally { h.dispose() }
})

test('the roster route returns every declared mode with toolCount and the default marker', async () => {
  const h = createHost()
  try {
    const response = await request(h.routes)
    assert.equal(response.status, 200)
    assert.match(response.headers['content-type'], /application\/json/)
    const payload = JSON.parse(response.body)
    assert.equal(payload.ok, true)
    assert.deepEqual(payload.presets.map((row) => row.id), ['ptc', 'standard', 'minimal', 'chat'])
    assert.deepEqual(payload.presets.map((row) => row.toolCount), [1, 2, 1, 0])
    assert.equal(payload.presets[0].isDefault, true)
    assert.equal(payload.presets[1].isDefault, false)
    assert.equal(payload.presets[2].name, 'Minimal')
  } finally { h.dispose() }
})
