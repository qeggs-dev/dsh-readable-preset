import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const dshHome = join(tmpdir(), 'readable-preset-capability-test-' + String(process.pid))
rmSync(dshHome, { recursive: true, force: true })
mkdirSync(dshHome, { recursive: true })
process.env.DSH_HOME = dshHome

const { apply } = await import('../index.js')

let counter = 0

/** A minimal Host with a fake Agent, tools registry, prompt registry and preset registry. */
function createHost() {
  const sessionId = 'sess-capability-' + String(++counter)
  // `appending` mirrors DSH's SessionStore guard: appending to the session
  // from inside a session/event listener is refused as reentrant publication.
  const state = { recorded: 'standard', boundary: null, step: null, appending: false }
  const baseDefs = [
    { name: 'read', description: 'base read', execute() {}, guidance: { section: 'tool:read', order: 'TOOL_GUIDANCE', text: 'READ GUIDANCE' } },
    { name: 'bash', description: 'base bash', execute() {}, guidance: { section: 'tool:bash', order: 'TOOL_GUIDANCE', text: 'BASH GUIDANCE' } },
  ]
  const targetDefs = [
    { name: 'read', description: 'target read', execute() {} },
    { name: 'edit', description: 'target edit', execute() {}, guidance: { section: 'tool:edit', order: 'TOOL_GUIDANCE', text: 'EDIT GUIDANCE' } },
  ]
  const baseAssembly = {
    variables: {},
    sections: [
      { name: 'tool:read', text: 'READ GUIDANCE' },
      { name: 'tool:bash', text: 'BASH GUIDANCE' },
      { name: 'deployment:persona-prefix', text: 'BASE PERSONA' },
    ],
  }
  const targetAssembly = {
    variables: { model: 'DEMO' },
    sections: [{ name: 'deployment:persona-prefix', text: 'MINIMAL PERSONA {{model}}' }],
  }
  const injections = []
  const routes = []
  const handlers = new Map()
  const warnings = []
  const leases = []
  const pluginTools = new Map()
  const agentRegistered = new Map()
  const restrictions = []
  const shadows = []
  let agent
  const agentCtx = {
    tools: {
      register(definition) {
        agentRegistered.set(definition.name, definition)
        return () => { agentRegistered.delete(definition.name) }
      },
      restrict(filter) {
        restrictions.push(filter)
        return () => {
          const index = restrictions.indexOf(filter)
          if (index >= 0) restrictions.splice(index, 1)
        }
      },
    },
    systemPrompt: {
      section(section) {
        shadows.push(section)
        return () => {
          const index = shadows.indexOf(section)
          if (index >= 0) shadows.splice(index, 1)
        }
      },
    },
  }
  agent = {
    id: sessionId,
    ctx: agentCtx,
    session: { id: sessionId },
    status: 'idle',
    inject(message) {
      if (state.appending) throw new Error('session append cannot reenter while another append is being published')
      injections.push(message)
    },
  }
  const ctx = {
    effect(fn) { const off = fn(); if (typeof off === 'function') this._offs.push(off); return off },
    _offs: [],
    on(event, handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => { const next = (handlers.get(event) ?? []).filter((fn) => fn !== handler); handlers.set(event, next) }
    },
    logger: { warn: (message) => warnings.push(String(message)) },
    agents: {
      get: (id) => (id === sessionId ? agent : undefined),
      turnBoundaryOf: (session) => {
        assert.equal(session, agent.session)
        return {
          openTurnStartSeq: state.boundary,
          lastStepBoundary: state.step === null ? null : { kind: state.step, seq: 99 },
        }
      },
    },
    agentPresets: {
      list: async () => [{ id: 'standard', name: 'standard' }, { id: 'minimal', name: 'minimal' }],
      resolve: async (id) => {
        if (id === undefined || id === 'standard') return { id: 'standard' }
        if (id === 'minimal') return { id: 'minimal' }
        throw new Error('Unknown agent preset: ' + String(id))
      },
      acquireScope: async (id) => {
        const lease = { id, key: 'scope:' + id, disposed: false, async [Symbol.asyncDispose]() { lease.disposed = true } }
        leases.push(lease)
        return lease
      },
      presetForSession: (session) => (session === agent.session ? state.recorded : null),
      composedPreset: () => state.recorded,
      readDocument: async (id) => ({ agentPreset: id, name: id, content: 'plugins:\n  - name: demo' }),
    },
    sessionProjections: { stateOf: (_session, key) => (key === 'agentPreset' ? state.recorded : undefined) },
    tools: {
      register(definition) {
        pluginTools.set(definition.name, definition)
        return () => { pluginTools.delete(definition.name) }
      },
      getAll(scope) {
        if (scope === 'scope:minimal') return targetDefs
        if (scope === 'scope:standard') return baseDefs
        if (scope === agent) return baseDefs
        return []
      },
    },
    systemPrompt: {
      assemble: async ({ scope }) => (scope === 'scope:minimal' ? targetAssembly : baseAssembly),
      getSectionOrder: () => 10,
    },
    webServer: {
      getOrigin: () => 'http://127.0.0.1:1',
      register(route) { routes.push(route); return () => {} },
    },
  }
  apply(ctx)
  return {
    ctx, agent, state, sessionId, injections, warnings, pluginTools, leases, routes,
    agentRegistered, restrictions, shadows,
    async load(id) {
      return pluginTools.get('load_agent_preset').execute({ id, description: 'test load' }, { agent })
    },
    async unload() {
      return pluginTools.get('unload_agent_preset').execute({ description: 'test unload' }, { agent })
    },
    async list() {
      return pluginTools.get('list_agent_presets').execute({ description: 'test list' }, { agent })
    },
    emit(event, ...args) {
      if (event !== 'session/event') {
        for (const handler of handlers.get(event) ?? []) handler(...args)
        return
      }
      state.appending = true
      try {
        for (const handler of handlers.get(event) ?? []) handler(...args)
      } finally {
        state.appending = false
      }
    },
    dispose() { for (const off of this.ctx._offs.splice(0).reverse()) off() },
  }
}

const settle = () => new Promise((resolve) => setImmediate(resolve))
const overlayFile = () => join(dshHome, 'plugin-data', 'dsh-readable-preset.json')
function overlaySessions() {
  if (!existsSync(overlayFile())) return {}
  const parsed = JSON.parse(readFileSync(overlayFile(), 'utf8'))
  return parsed.version === 2 ? parsed.sessions : {}
}

test('loading between steps overlays tools only, keeps guidance sections, and appends the persona to the tail', async () => {
  const h = createHost()
  try {
    assert.deepEqual([...h.pluginTools.keys()].sort(), ['list_agent_presets', 'load_agent_preset', 'unload_agent_preset'])

    const result = await h.load('minimal')
    assert.equal(h.state.boundary, null)
    assert.match(result.text, /applied at this step boundary/)
    assert.match(result.text, /Tools added \(1\): edit/)
    assert.match(result.text, /Tools removed \(1\): bash/)
    assert.match(result.text, /tools-only overlay/)
    assert.match(result.text, /<agent-preset id="minimal"/)

    // Only a tool the base mode does not already offer is registered, without
    // its guidance. The colliding name 'read' keeps the base implementation:
    // the target preset's definition can depend on services scoped to the
    // target preset, which the Agent's base scope does not mount. The base
    // mode's tools that the target lacks are hidden through restrict.
    assert.deepEqual([...h.agentRegistered.keys()].sort(), ['edit'])
    assert.equal(h.agentRegistered.get('edit').description, 'target edit')
    assert.equal('guidance' in h.agentRegistered.get('edit'), false)
    assert.deepEqual(h.restrictions, [{ deny: ['bash'] }])

    // The base mode's tool-guidance prompt sections are kept verbatim (no
    // retirement) and the target's guidance is not added.
    assert.deepEqual(h.shadows.map((section) => section.name).sort(), ['tool:bash', 'tool:read'])
    assert.equal(h.shadows.find((section) => section.name === 'tool:read').text, 'READ GUIDANCE')
    assert.equal(h.shadows.find((section) => section.name === 'tool:bash').text, 'BASH GUIDANCE')
    assert.equal(h.shadows.every((section) => section.interpolate === false), true)
    assert.equal(h.shadows.every((section) => section.order === 10), true)

    // Persona is appended as new conversation content (a user message), not
    // written into any system prompt section.
    assert.equal(h.injections.length, 1)
    const notice = h.injections[0]
    assert.equal(notice.role, 'user')
    assert.equal(notice.source.kind, 'readable-preset')
    assert.equal(notice.source.form, 'notice')
    assert.match(notice.content[0].text, /system prompt \(persona and tool guidance\) were NOT changed/)
    assert.match(notice.content[0].text, /MINIMAL PERSONA DEMO/)
    assert.match(notice.content[0].text, /<persona-prompt>/)

    const activeLease = h.leases.filter((entry) => entry.id === 'minimal' && !entry.disposed).at(-1)
    assert.ok(activeLease, 'the target scope lease is held while the overlay is applied')
    assert.equal(overlaySessions()[h.sessionId], 'minimal')

    const listed = await h.list()
    assert.match(listed.text, /overlaid with the capabilities of "minimal"/)
    assert.match(listed.text, /- minimal — minimal \[loaded\]: 2 tools/)
    assert.match(listed.text, /- standard — standard \[default, recorded\]: 2 tools/)
    assert.match(listed.text, /tools-only overlay at a step boundary/)
  } finally {
    h.dispose()
  }
})

test('a change requested inside a running step waits for step/end, then applies before the next step', async () => {
  const h = createHost()
  try {
    // An open turn whose latest step boundary is a start: a model step is
    // running and already captured its tool set.
    h.state.boundary = 5
    h.state.step = 'start'
    h.agent.status = 'running'
    const scheduled = await h.load('minimal')
    assert.match(scheduled.text, /scheduled for the next step boundary \(the current step keeps its current tool set\)/)
    assert.equal(h.agentRegistered.size, 0, 'no tool is changed inside the running step')
    assert.equal(h.restrictions.length, 0)
    assert.equal(h.shadows.length, 0)
    assert.equal(h.injections.length, 0, 'the persona is not appended inside the running step')
    assert.equal(overlaySessions()[h.sessionId], undefined)
    const pendingList = await h.list()
    assert.match(pendingList.text, /pending request will overlay the capabilities of "minimal" at the next step boundary/)
    assert.match(pendingList.text, /step takes effect at the end of that step, so the very next step/)

    // The open turn continues: its next step boundary is step/end, not turn/end.
    h.state.step = 'end'
    h.emit('session/event', h.agent.session, { type: 'step/end', turn: 1, step: 1 })
    assert.equal(h.injections.length, 0, 'inject is deferred out of the step/end append publication')
    await settle()
    assert.deepEqual([...h.agentRegistered.keys()].sort(), ['edit'])
    assert.deepEqual(h.restrictions, [{ deny: ['bash'] }])
    assert.equal(h.shadows.length, 2)
    assert.equal(h.injections.length, 1)
    assert.match(h.injections[0].content[0].text, /At this step boundary, the capability set of Agent preset "minimal"/)
    assert.match(h.injections[0].content[0].text, /MINIMAL PERSONA DEMO/)
    assert.equal(overlaySessions()[h.sessionId], 'minimal')

    // The next step of the SAME turn is already running: unload is scheduled
    // and applied only at that step's end, not at the end of the turn.
    h.state.boundary = 5
    h.state.step = 'start'
    const unload = await h.unload()
    assert.match(unload.text, /will be removed at the next step boundary \(the current step keeps its current tool set\)/)
    assert.equal(h.agentRegistered.size, 1, 'the overlay is still applied during the running step')
    assert.equal(h.restrictions.length, 1)
    assert.equal(h.injections.length, 1)
    const pendingUnload = await h.list()
    assert.match(pendingUnload.text, /pending request will remove the capability overlay at the next step boundary/)

    h.state.step = 'end'
    h.emit('session/event', h.agent.session, { type: 'step/end', turn: 1, step: 2 })
    assert.equal(h.injections.length, 1, 'the previous notice was delivered; the new withdrawal notice is deferred')
    await settle()
    assert.equal(h.agentRegistered.size, 0)
    assert.equal(h.restrictions.length, 0)
    assert.equal(h.shadows.length, 0)
    assert.equal(h.injections.length, 2)
    assert.match(h.injections[1].content[0].text, /At this step boundary, the capability overlay from Agent preset "minimal" was removed/)
    assert.match(h.injections[1].content[0].text, /system prompt were never changed/)
    assert.equal(overlaySessions()[h.sessionId], undefined)
    assert.equal(h.leases.filter((entry) => entry.id === 'minimal' && !entry.disposed).length, 0)
  } finally {
    h.dispose()
  }
})

test('a request arriving between two steps of a running turn applies immediately for the next step', async () => {
  const h = createHost()
  try {
    // The turn is still open, but its latest step boundary is an end: the
    // next pre-step has not captured its tool set yet.
    h.state.boundary = 5
    h.state.step = 'end'
    h.agent.status = 'running'
    const result = await h.load('minimal')
    assert.match(result.text, /applied at this step boundary/)
    assert.deepEqual([...h.agentRegistered.keys()].sort(), ['edit'])
    assert.equal(h.injections.length, 1)
    assert.equal(overlaySessions()[h.sessionId], 'minimal')
  } finally {
    h.dispose()
  }
})

test('step/start is a fallback that still applies a queued plan for a following step', async () => {
  const h = createHost()
  try {
    h.state.boundary = 5
    h.state.step = 'start'
    h.agent.status = 'running'
    const scheduled = await h.load('minimal')
    assert.match(scheduled.text, /scheduled for the next step boundary/)
    assert.equal(h.agentRegistered.size, 0)

    // If a plan is still queued when another step starts, it is applied then;
    // the already-captured current step keeps its set and the next one sees it.
    h.emit('session/event', h.agent.session, { type: 'step/start', turn: 1, step: 2 })
    assert.equal(h.injections.length, 0, 'inject is deferred out of the step/start append publication')
    await settle()
    assert.deepEqual([...h.agentRegistered.keys()].sort(), ['edit'])
    assert.equal(h.injections.length, 1)
    assert.equal(overlaySessions()[h.sessionId], 'minimal')
  } finally {
    h.dispose()
  }
})

test('a platform preset selection supersedes an applied capability overlay', async () => {
  const h = createHost()
  try {
    await h.load('minimal')
    assert.equal(h.agentRegistered.size, 1)
    assert.equal(overlaySessions()[h.sessionId], 'minimal')
    assert.equal(h.injections.length, 1)

    h.emit('session/event', h.agent.session, { type: 'agent-preset/selected' })
    await settle()
    assert.equal(h.agentRegistered.size, 0)
    assert.equal(h.restrictions.length, 0)
    assert.equal(h.shadows.length, 0)
    assert.equal(overlaySessions()[h.sessionId], undefined)
    assert.equal(h.injections.length, 1, 'the platform selection itself appends no plugin notice')
    assert.match(h.warnings.at(-1) ?? '', /dropped the capability overlay/)
  } finally {
    h.dispose()
  }
})

test('loading the recorded mode while an overlay is applied removes the overlay instead of crashing', async () => {
  const h = createHost()
  try {
    await h.load('minimal')
    assert.equal(h.agentRegistered.size, 1)
    const result = await h.load('standard')
    assert.match(result.text, /Overlaid capabilities from Agent preset "minimal"|capabilities from "minimal"/)
    assert.match(result.text, /removed at this step boundary/)
    assert.equal(h.agentRegistered.size, 0)
    assert.equal(h.restrictions.length, 0)
    assert.equal(h.shadows.length, 0)
    assert.equal(h.injections.length, 2)
    assert.match(h.injections[1].content[0].text, /capability overlay from Agent preset "minimal" was removed/)
    assert.equal(overlaySessions()[h.sessionId], undefined)
  } finally {
    h.dispose()
  }
})
