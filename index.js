/**
 * `@local/dsh-readable-preset` — Host half (capability-overlay edition).
 *
 * DSH 0.4.1 fixes a session's recorded preset once a turn has started under
 * it. Rewriting that preset would replace the system prompt and lose the
 * cached prompt prefix. This plugin therefore treats a loaded preset as a
 * tools-only capability overlay:
 *
 * - The target preset's tool set replaces the session's tool set at the next
 *   STEP BOUNDARY (between model steps; never inside a running step, whose
 *   tool set was already captured). The Agent's own scope receives the target
 *   preset's own tool definitions (a name the base mode already offers keeps
 *   the base implementation, which is bound to the Agent's base scope) and
 *   hides the base mode's tools the target lacks; the base mode's tool-guidance
 *   prompt sections are kept verbatim and the target tools' guidance is not
 *   injected, so the system prompt stays byte-for-byte the base mode's.
 * - The target preset's persona prompt is appended to the conversation TAIL as
 *   a new user context message: it is queued at the step boundary and added to
 *   the next step's `agent/pre-step` decision messages (persisted as a
 *   `user/message` before the request is built), never spliced into the system
 *   prompt. Prefix caching stays intact.
 * - The session's recorded mode and its platform label never change. The
 *   overlay target is remembered per session and re-applied on `agent/created`
 *   (resume/restart); fork and child sessions do not inherit it.
 *
 * The overlay cannot change the tool ROOT: switching between direct (native)
 * tools and the programmatic PTC/PPTC root is refused with an explanation.
 *
 * @module @local/dsh-readable-preset
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { scopedToolNames } from './lib/tool-names.js'
import { createStateHub, stateEventFrame } from './lib/state-hub.js'
import {
  applyCapability,
  capabilityDiff,
  captureBase,
  disposeCapability,
  disposePlan,
  prepareCapability,
} from './lib/capability.js'

/** Cordis plugin name. */
export const name = 'readable-preset'

/** Host services this package needs. */
export const inject = ['tools', 'agentPresets', 'agents', 'sessionProjections', 'systemPrompt', 'webServer']

/** Token endpoint the Client reads before it may call the write endpoint. */
const TOKEN_PATH = '/readable-preset/token'
/** Cheap live state: the session's recorded mode and capability overlay. */
const STATE_PATH = '/readable-preset/state'
/** Server-Sent Events stream that pushes the state when it changes. */
const EVENTS_PATH = '/readable-preset/events'
/** Comment heartbeat on an idle event stream, keeping proxies from closing it. */
const HEARTBEAT_MS = 25000
/** The preset roster, with each preset's composed tool names. */
const PRESETS_PATH = '/readable-preset/presets'
/** Write endpoint shared by the Client menu and (through the same helpers) the model tools. */
const APPLY_PATH = '/readable-preset/apply'
/** Source kind of the context messages this plugin appends to the tail. */
const NOTICE_KIND = 'readable-preset'
/** Safety net against a runaway persona being pasted into the context. */
const MAX_PROMPT_CHARS = 60000
/** Upper bound on the compliance `description` argument. */
const MAX_DESCRIPTION_CHARS = 500

/** One model-facing text block array. */
function textBlock(text) {
  return [{ type: 'text', text }]
}

/** Report one thrown value as a single line. */
function reasonOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Minimal user message accepted as a pre-step decision message. */
function createUserMessage(input) {
  return { id: randomUUID(), role: 'user', content: input.content, source: input.source }
}

/**
 * Read the compliance description every model-facing tool in this profile must
 * carry: why this call is being made.
 *
 * @param args - tool arguments.
 * @returns the trimmed description.
 * @throws when it is missing, empty, control-bearing, or too long.
 */
function requireDescription(args) {
  const value = args?.description
  if (typeof value !== 'string') {
    throw new Error('`description` is required: one sentence saying why this call is made.')
  }
  const text = value.trim()
  if (text.length === 0) throw new Error('`description` must not be empty.')
  if (text.length > MAX_DESCRIPTION_CHARS) {
    throw new Error(`\`description\` must be at most ${String(MAX_DESCRIPTION_CHARS)} characters.`)
  }
  if (/[\u0000-\u001f\u007f]/.test(text)) {
    throw new Error('`description` must not contain control characters or line breaks.')
  }
  return text
}

/**
 * Read the preset a session is *recorded* as running.
 *
 * @param ctx - Host context with the preset registry / projection registry.
 * @param agent - the calling agent.
 * @returns its recorded preset id, or undefined for a preset-free composition.
 */
function recordedPreset(ctx, agent) {
  try {
    if (typeof ctx.agentPresets?.presetForSession === 'function') {
      const value = ctx.agentPresets.presetForSession(agent.session)
      if (value === null) return undefined
      if (typeof value === 'string' && value.length > 0) return value
    }
  } catch {
    // Fall through to the projection face.
  }
  try {
    const value = ctx.sessionProjections.stateOf(agent.session, 'agentPreset')
    if (value === null) return undefined
    if (typeof value === 'string' && value.length > 0) return value
  } catch {
    // The projection key is absent; fall back to the immutable header.
  }
  const value = agent?.session?.header?.agentPreset
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * The base mode of a session: its recorded preset, or the composition its
 * Agent is currently bound to for a session that records none.
 *
 * @param ctx - Host context with the preset registry.
 * @param agent - the target agent.
 * @returns a preset id or undefined.
 */
function basePreset(ctx, agent) {
  const recorded = recordedPreset(ctx, agent)
  if (recorded !== undefined) return recorded
  try {
    const composed = ctx.agentPresets.composedPreset?.(agent.ctx)
    if (typeof composed === 'string' && composed.length > 0) return composed
  } catch {
    // No composition is readable.
  }
  return undefined
}

/** Absolute path of the plugin's durable overlay store. */
function overlayFile() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.length > 0
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'plugin-data', 'dsh-readable-preset.json')
}

/** Session id → preset id overlays, loaded once and kept warm. */
let overlays

/**
 * Read the version-2 overlay store. A version-1 store (the old runtime-overlay
 * era) is deliberately ignored: those records cannot be honoured by the
 * capability overlay and must not be resurrected on resume.
 *
 * @returns {Map<string, string>} the overlay map.
 */
function overlayStore() {
  if (overlays !== undefined) return overlays
  overlays = new Map()
  try {
    const parsed = JSON.parse(readFileSync(overlayFile(), 'utf8'))
    if (parsed?.version !== 2) return overlays
    const sessions = parsed?.sessions
    if (sessions !== null && typeof sessions === 'object') {
      for (const [sessionId, preset] of Object.entries(sessions)) {
        if (typeof preset === 'string' && preset.length > 0) overlays.set(sessionId, preset)
      }
    }
  } catch {
    // No store yet, or it is unreadable: start empty rather than fail a load.
  }
  return overlays
}

/** Write the overlay store atomically; a failure is reported, never thrown. */
function saveOverlays() {
  try {
    const file = overlayFile()
    mkdirSync(dirname(file), { recursive: true })
    const temporary = `${file}.${String(process.pid)}.tmp`
    const body = { version: 2, sessions: Object.fromEntries(overlayStore()) }
    writeFileSync(temporary, `${JSON.stringify(body, null, 2)}\n`, 'utf8')
    renameSync(temporary, file)
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: reasonOf(error) }
  }
}

/**
 * Remember that one session overlays its tool set with a target preset.
 *
 * @param sessionId - session identity.
 * @param preset - target preset id.
 * @returns whether the store was written.
 */
function rememberOverlay(sessionId, preset) {
  overlayStore().set(sessionId, preset)
  return saveOverlays()
}

/**
 * Drop the overlay record of one session.
 *
 * @param sessionId - session identity.
 * @returns whether the store was written.
 */
function forgetOverlay(sessionId) {
  const changed = overlayStore().delete(sessionId)
  return changed ? saveOverlays() : { ok: true }
}

/**
 * Read the tool names one preset composes.
 *
 * @param ctx - Host context with the preset and tool registries.
 * @param id - preset identity.
 * @returns the visible tool names, sorted.
 */
async function presetTools(ctx, id) {
  const lease = await ctx.agentPresets.acquireScope(id)
  try {
    return scopedToolNames(ctx.tools, lease.key)
  } finally {
    const dispose = lease?.[Symbol.asyncDispose]
    if (typeof dispose === 'function') await dispose.call(lease)
  }
}

/**
 * Read the whole roster: metadata, the default marker, activation diagnostics,
 * and each preset's tool names.
 *
 * @param ctx - Host context with the preset registry.
 * @returns one row per declared preset, in roster order.
 */
async function readRoster(ctx) {
  let defaultId
  try {
    defaultId = (await ctx.agentPresets.resolve()).id
  } catch {
    defaultId = undefined
  }
  const declared = await ctx.agentPresets.list()
  const rows = []
  for (const preset of declared) {
    let broken = preset.broken
    let tools = []
    if (broken === undefined) {
      try {
        tools = await presetTools(ctx, preset.id)
      } catch (error) {
        broken = reasonOf(error)
      }
    }
    rows.push({
      id: preset.id,
      name: preset.name ?? preset.id,
      description: preset.description ?? '',
      ...preset.order === undefined ? {} : { order: preset.order },
      isDefault: preset.id === defaultId,
      ...broken === undefined ? {} : { broken },
      tools,
    })
  }
  return rows
}

/**
 * Live state for one session.
 *
 * @param ctx - Host context.
 * @param agent - the target agent.
 * @param runtime - plugin runtime holding applied overlays and pending plans.
 * @returns the state snapshot the Client and roster text consume.
 */
function liveState(ctx, agent, runtime) {
  const base = basePreset(ctx, agent) ?? null
  const overlay = runtime.applied.get(agent.id)
  const pending = runtime.pending.get(agent.id)
  const pendingTarget = pending === undefined
    ? null
    : pending.plan.kind === 'unload' ? 'unload' : pending.plan.targetId
  return {
    baseline: base,
    current: overlay?.targetId ?? base,
    loaded: overlay !== undefined,
    pending: pendingTarget,
    api: 'overlay',
  }
}

/**
 * Whether a capability change may be applied right now: between model steps.
 *
 * The agent loop captures the tool set when a step starts (`ToolStep.capture`
 * in its pre-step). A change is therefore safe while no turn is open, or
 * between two steps of a running turn — the latest step boundary is an end.
 * Inside a running step (latest boundary is a start) it must wait for
 * `step/end`.
 *
 * @param ctx - Host context with the agents service.
 * @param agent - the target agent.
 * @returns true when the next model step can already capture the new set.
 */
function atBoundary(ctx, agent) {
  try {
    const boundary = ctx.agents?.turnBoundaryOf?.(agent.session)
    if (boundary !== undefined && boundary !== null) {
      if (boundary.openTurnStartSeq === null) return true
      return boundary.lastStepBoundary?.kind === 'end'
    }
  } catch {
    // Fall back to the lifecycle status.
  }
  return agent?.status !== 'running'
}

/** Trim a long name list for context text. */
function nameList(names, limit = 40) {
  const list = names.slice(0, limit).join(', ')
  return names.length > limit ? `${list}, …(+${String(names.length - limit)})` : list
}

/**
 * Render the context message appended at the step boundary after a capability
 * overlay is applied. It never claims the system prompt changed.
 *
 * @param overlay - applied overlay.
 * @param diff - added/removed tool names.
 * @returns the notice text.
 */
function renderPromptNotice(overlay, diff) {
  const name = overlay.document?.name ?? overlay.targetId
  const lines = []
  lines.push(
    `[${NOTICE_KIND}] At this step boundary, the capability set of Agent preset "${overlay.targetId}" (${name}) was ` +
      'loaded into this session: its tool set replaces the session\'s previous tool set from this step on. ' +
      'The session\'s recorded mode and its system prompt (persona and tool guidance) were NOT changed — only the ' +
      'tool declarations changed, so the cached prompt prefix stays intact.',
  )
  lines.push(`Tools added (${String(diff.added.length)}): ${diff.added.length > 0 ? nameList(diff.added) : '(none)'}`)
  lines.push(`Tools removed (${String(diff.removed.length)}): ${diff.removed.length > 0 ? nameList(diff.removed) : '(none)'}`)
  if (overlay.persona.length > 0) {
    const capped = overlay.persona.length > MAX_PROMPT_CHARS
      ? `${overlay.persona.slice(0, MAX_PROMPT_CHARS)}\n…(prompt truncated at ${String(MAX_PROMPT_CHARS)} characters)`
      : overlay.persona
    lines.push(
      '',
      `The persona prompt of preset "${overlay.targetId}" is delivered below as new conversation content (not as a ` +
        'system-prompt edit). Adopt this framing from your next message on; it supersedes earlier persona framing ' +
        'delivered as context.',
      '',
      '<persona-prompt>',
      capped,
      '</persona-prompt>',
    )
  } else {
    lines.push('', 'This preset declares no persona prompt of its own; no persona text is appended.')
  }
  return lines.join('\n')
}

/**
 * Render the context message appended when an overlay is removed.
 *
 * @param targetId - preset whose capabilities are removed.
 * @param baseId - session's recorded mode.
 * @returns the notice text.
 */
function renderUnloadNotice(targetId, baseId) {
  return [
    `[${NOTICE_KIND}] At this step boundary, the capability overlay from Agent preset "${targetId}" was removed: the ` +
      `session's own mode "${baseId}" tool set is active again. The session's recorded mode and its system prompt ` +
      'were never changed. The persona framing delivered earlier as context is withdrawn; follow the session\'s own ' +
      'mode from now on.',
  ].join('\n')
}

/**
 * Render one load result for the model.
 *
 * @param result - result of {@link loadPreset}.
 * @param state - live state after the attempt.
 * @returns the report text.
 */
function renderLoaded(result, state) {
  if (result.status === 'already') {
    return `Agent preset "${result.targetId}" is already in effect for this session's capabilities; nothing changed.`
  }
  const plan = result.plan
  const document = plan.document ?? { agentPreset: plan.targetId, content: '' }
  const name = document.name ?? plan.targetId
  const diff = result.diff ?? { added: [], removed: [] }
  const when = result.status === 'applied'
    ? 'applied at this step boundary'
    : 'scheduled for the next step boundary (the current step keeps its current tool set)'
  const lines = []
  lines.push(`Agent preset "${plan.targetId}" — ${name}: its capability set was ${when}.`)
  lines.push(
    'This is a tools-only overlay: the target preset\'s tools replace this session\'s tool set from the next step on, ' +
      'while the session\'s recorded mode and its system prompt (persona and tool guidance) stay unchanged. A tool name ' +
      'the session already offers keeps its current (base-mode) implementation.',
  )
  lines.push(`Tools added (${String(diff.added.length)}): ${diff.added.length > 0 ? diff.added.join(', ') : '(none)'}`)
  lines.push(`Tools removed (${String(diff.removed.length)}): ${diff.removed.length > 0 ? diff.removed.join(', ') : '(none)'}`)
  lines.push(`Tools offered by the target (${String(plan.nameList.length)}): ${plan.nameList.length > 0 ? plan.nameList.join(', ') : '(none)'}`)
  if (result.status === 'applied') {
    const injection = result.overlay?.injection
    lines.push(
      injection?.ok
        ? 'The persona prompt is queued as new conversation content and is added to the conversation tail when the next step starts.'
        : `The persona context was not delivered (${injection?.reason ?? 'unknown reason'}).`,
    )
    const remembered = result.overlay?.remembered
    if (remembered !== undefined) {
      lines.push(
        remembered.ok
          ? 'The overlay is remembered for this session and re-applied when the session is created again.'
          : `The overlay could not be remembered (${remembered.reason}); a restart returns to the recorded mode.`,
      )
    }
  } else {
    lines.push(
      plan.persona.length > 0
        ? 'The persona prompt will be appended as new conversation content when the next step starts.'
        : 'This preset declares no persona prompt; no persona text will be appended.',
    )
  }
  lines.push('The session\'s recorded mode does not change; fork/child sessions do not inherit the overlay. Use list_agent_presets to see the current tool roster.')
  lines.push('')
  lines.push(`The declaration below defines the preset whose capability set is overlaid (it does NOT replace the session's system prompt):`)
  lines.push('')
  lines.push(`<agent-preset id="${plan.targetId}" name="${name}">`)
  lines.push(String(document.content ?? '').trimEnd())
  lines.push('</agent-preset>')
  return lines.join('\n')
}

/**
 * Render the roster for the model.
 *
 * @param rows - rows from {@link readRoster}.
 * @param state - live state.
 * @returns the report text.
 */
function renderRoster(rows, state) {
  const lines = []
  const base = state.baseline ?? 'a preset-free composition'
  lines.push(`Agent presets: ${String(rows.length)} declared in this profile.`)
  if (state.loaded) {
    lines.push(
      `This session's recorded mode is "${base}"; its tool set is currently overlaid with the capabilities of ` +
        `"${state.current}". The recorded mode and system prompt are unchanged.`,
    )
  } else {
    lines.push(`This session's mode is "${state.current ?? base}". Its tool set is the mode's own.`)
  }
  if (state.pending !== null) {
    if (state.pending === 'unload') lines.push('A pending request will remove the capability overlay at the next step boundary.')
    else lines.push(`A pending request will overlay the capabilities of "${state.pending}" at the next step boundary.`)
  }
  lines.push(
    'This plugin loads a preset as a tools-only overlay at a step boundary: the target preset\'s tool set replaces ' +
      'this session\'s tool set from the next model step on, while the system prompt (persona and tool guidance) is ' +
      'left unchanged and the target\'s persona prompt is appended to the conversation tail as new context. A tool ' +
      'name the session already offers keeps its current base-mode implementation. The recorded ' +
      'mode does not change; the overlay is remembered and re-applied when the session is created again; fork/child ' +
      'sessions do not inherit it. The overlay cannot change between direct (native) tools and the programmatic ' +
      'PTC/PPTC tool root.',
  )
  lines.push('')
  for (const row of rows) {
    const tags = []
    if (row.isDefault) tags.push('default')
    if (state.loaded && row.id === state.current) tags.push('loaded')
    if (row.id === state.baseline) tags.push('recorded')
    if (state.pending === row.id) tags.push('pending')
    const suffix = tags.length > 0 ? ` [${tags.join(', ')}]` : ''
    if (row.broken !== undefined) {
      lines.push(`- ${row.id} — ${row.name}${suffix}: UNAVAILABLE (${row.broken.replaceAll('\n', ' ')})`)
      continue
    }
    lines.push(`- ${row.id} — ${row.name}${suffix}: ${String(row.tools.length)} tools`)
    if (row.description.length > 0) lines.push(`  ${row.description.replaceAll('\n', ' ')}`)
    lines.push(`  ${row.tools.length > 0 ? row.tools.join(', ') : '(no tools)'}`)
  }
  lines.push('')
  lines.push(
    'Load capabilities with load_agent_preset; remove them with unload_agent_preset. A model tool call made during a ' +
      'step takes effect at the end of that step, so the very next step already declares the new tool set (the current ' +
      'step keeps its current tool set). The system prompt is never rewritten by this plugin.',
  )
  return lines.join('\n')
}

/**
 * Cancel a pending plan, releasing its target scope lease when it was a load.
 *
 * @param runtime - plugin runtime.
 * @param sessionId - session identity.
 */
function cancelPending(runtime, sessionId) {
  const entry = runtime.pending.get(sessionId)
  if (entry === undefined) return
  runtime.pending.delete(sessionId)
  if (entry.plan.kind === 'load') disposePlan(entry.plan)
}

/**
 * Queue one plugin notice for the Agent's next accepted model step.
 *
 * The `step/end` listener runs inside DSH's SessionStore append publication,
 * where a reentrant `Session.append` is refused (so `agent.inject()` cannot be
 * called there). It would also be too late after the append: the agent loop
 * continues in the same async frame and its next `preStep()` synchronously
 * claims the `next-step` inbox before its first `await`, so a deferred
 * `inject()` would only reach the step after that.
 *
 * Instead the notice is appended to the `agent/pre-step` waterfall decision's
 * `messages` by the plugin's pre-step listener. The agent loop persists every decision
 * message as a durable `user/message` at the start of that next step, before
 * building the request — the same hook the platform's plan-mode uses to
 * narrate a change at a step boundary. The latest notice replaces an
 * undelivered one, so the model never sees a stale loaded/withdrawal pair.
 *
 * @param runtime - plugin runtime holding the per-agent notice queue.
 * @param agentId - owning agent session id.
 * @param message - the user context message to queue.
 */
function queueNotice(runtime, agentId, message) {
  runtime.notices.set(agentId, [message])
}

/**
 * Apply whichever plan is pending for one Agent, synchronously. Called at a
 * step boundary (step/end, with step/start and turn/end as fallbacks, or while
 * between steps / idle when the request itself arrives at a boundary).
 *
 * @param ctx - Host context.
 * @param agent - the target agent.
 * @param runtime - plugin runtime.
 */
function applyPending(ctx, agent, runtime) {
  const entry = runtime.pending.get(agent.id)
  if (entry === undefined) return
  runtime.pending.delete(agent.id)
  const { plan } = entry

  if (plan.kind === 'unload') {
    const previous = runtime.applied.get(agent.id)
    if (previous === undefined) {
      runtime.publish(agent.id)
      return
    }
    runtime.applied.delete(agent.id)
    disposeCapability(previous)
    const forgotten = forgetOverlay(agent.id)
    if (!forgotten.ok) ctx.logger?.warn?.(`readable-preset: could not forget the overlay for "${agent.id}": ${forgotten.reason}`)
    const baseId = basePreset(ctx, agent) ?? plan.base?.presetId ?? 'the recorded mode'
    queueNotice(runtime, agent.id, createUserMessage({
      content: textBlock(renderUnloadNotice(previous.targetId, baseId)),
      source: { kind: NOTICE_KIND, form: 'notice', summary: `Agent preset "${previous.targetId}" capabilities unloaded` },
    }))
    runtime.publish(agent.id)
    return
  }

  const previous = runtime.applied.get(agent.id)
  if (previous !== undefined) {
    runtime.applied.delete(agent.id)
    disposeCapability(previous)
  }
  let overlay
  try {
    overlay = applyCapability(agent.ctx, plan)
  } catch (error) {
    disposePlan(plan)
    ctx.logger?.warn?.(`readable-preset: could not apply the capability overlay for "${agent.id}": ${reasonOf(error)}`)
    runtime.publish(agent.id)
    return
  }
  overlay.remembered = rememberOverlay(agent.id, overlay.targetId)
  overlay.diff = capabilityDiff(overlay.base, overlay)
  queueNotice(runtime, agent.id, createUserMessage({
    content: textBlock(renderPromptNotice(overlay, overlay.diff)),
    source: { kind: NOTICE_KIND, form: 'notice', summary: `Agent preset "${overlay.targetId}" capabilities loaded` },
  }))
  overlay.injection = { ok: true, via: 'agent/pre-step' }
  runtime.applied.set(agent.id, overlay)
  runtime.publish(agent.id)
}

/**
 * Prepare and schedule a capability load. The async preparation (target tool
 * definitions, persona prompt, base guidance snapshot) happens now; the actual
 * overlay application happens synchronously at the next step boundary.
 *
 * @param ctx - Host context.
 * @param agent - the target agent.
 * @param id - requested preset identity.
 * @param runtime - plugin runtime.
 * @returns the outcome description.
 */
async function loadPreset(ctx, agent, id, runtime) {
  const trimmed = typeof id === 'string' ? id.trim() : ''
  if (trimmed.length === 0) throw new Error('`id` must name a preset from list_agent_presets.')
  let resolved
  try {
    resolved = await ctx.agentPresets.resolve(trimmed)
  } catch (error) {
    throw new Error(`Unknown agent preset "${trimmed}": ${reasonOf(error)}`)
  }
  if (resolved.broken !== undefined) throw new Error(`Agent preset "${trimmed}" cannot run: ${resolved.broken}`)
  const targetId = resolved.id
  const baseId = basePreset(ctx, agent)
  const existing = runtime.applied.get(agent.id)
  const pending = runtime.pending.get(agent.id)

  if (pending === undefined && existing?.targetId === targetId) {
    return { status: 'already', targetId, state: liveState(ctx, agent, runtime) }
  }
  if (pending === undefined && existing === undefined && baseId === targetId) {
    return { status: 'already', targetId, state: liveState(ctx, agent, runtime) }
  }

  const base = existing?.base ?? pending?.plan.base ?? await captureBase(ctx, agent, baseId)
  cancelPending(runtime, agent.id)

  if (targetId === baseId) {
    if (existing === undefined) {
      // No overlay to remove (a pending load, if any, was just cancelled):
      // the session already runs the requested mode's own capabilities.
      runtime.publish(agent.id)
      return { status: 'already', targetId, state: liveState(ctx, agent, runtime) }
    }
    runtime.pending.set(agent.id, { plan: { kind: 'unload', base }, requestedAt: Date.now() })
    const applied = atBoundary(ctx, agent)
    if (applied) applyPending(ctx, agent, runtime)
    runtime.publish(agent.id)
    return {
      status: applied ? 'applied' : 'scheduled',
      kind: 'unload',
      targetId,
      base: baseId,
      previousTargetId: existing.targetId,
      state: liveState(ctx, agent, runtime),
    }
  }

  const plan = await prepareCapability(ctx, agent, targetId, base)
  runtime.pending.set(agent.id, { plan, requestedAt: Date.now() })
  const diff = capabilityDiff(base, plan)
  const boundary = atBoundary(ctx, agent)
  if (boundary) applyPending(ctx, agent, runtime)
  const overlay = runtime.applied.get(agent.id)
  runtime.publish(agent.id)
  return {
    status: boundary ? 'applied' : 'scheduled',
    kind: 'load',
    targetId: plan.targetId,
    plan,
    diff,
    overlay: boundary ? overlay : undefined,
    state: liveState(ctx, agent, runtime),
  }
}

/**
 * Prepare and schedule the removal of the capability overlay.
 *
 * @param ctx - Host context.
 * @param agent - the target agent.
 * @param runtime - plugin runtime.
 * @returns the outcome description.
 */
async function unloadPreset(ctx, agent, runtime) {
  const existing = runtime.applied.get(agent.id)
  const pending = runtime.pending.get(agent.id)
  if (existing === undefined && pending === undefined) {
    return { status: 'nothing', state: liveState(ctx, agent, runtime) }
  }
  const baseId = basePreset(ctx, agent)
  const base = existing?.base ?? pending?.plan.base ?? await captureBase(ctx, agent, baseId)
  cancelPending(runtime, agent.id)
  runtime.pending.set(agent.id, { plan: { kind: 'unload', base }, requestedAt: Date.now() })
  const boundary = atBoundary(ctx, agent)
  if (boundary) applyPending(ctx, agent, runtime)
  runtime.publish(agent.id)
  return {
    status: boundary ? 'applied' : 'scheduled',
    base: baseId,
    previousTargetId: existing?.targetId ?? pending?.plan?.targetId,
    state: liveState(ctx, agent, runtime),
  }
}

/**
 * Render one unload result for the model.
 *
 * @param result - result of {@link unloadPreset}.
 * @returns the report text.
 */
function renderUnloaded(result) {
  if (result.status === 'nothing') {
    return `No capability overlay is active: this session already uses its own mode "${result.state.current ?? result.state.baseline}". Nothing changed.`
  }
  const when = result.status === 'applied'
    ? 'were removed at this step boundary'
    : 'will be removed at the next step boundary (the current step keeps its current tool set)'
  const removed = result.previousTargetId === undefined ? 'the overlaid capabilities' : `the capabilities from "${result.previousTargetId}"`
  return [
    `${removed[0].toUpperCase()}${removed.slice(1)} ${when}.`,
    `The session returns to its recorded mode "${result.base ?? result.state.baseline}" and its own tool set; its system prompt was never changed.`,
    result.status === 'applied'
      ? 'A withdrawal notice is queued as new conversation content and is added when the next step starts.'
      : 'A withdrawal notice will be appended as new conversation content when that following step starts.',
  ].join(' ')
}

/** Send one JSON response. */
function sendJson(res, status, payload) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(payload))
}

/** Read a bounded request body. */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 65536) {
        reject(new Error('request body is too large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/**
 * Register the tools, the shared capability operations' HTTP entry points, and
 * the live state they read.
 *
 * @param ctx - Host context.
 */
export function apply(ctx) {
  const token = randomUUID()
  const origin = (() => {
    try {
      return ctx.webServer.getOrigin()
    } catch {
      return undefined
    }
  })()

  const agentOf = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
    return ctx.agents.get(sessionId)
  }

  /** Applied overlays, pending plans and undelivered context notices, keyed by session id. */
  const runtime = { applied: new Map(), pending: new Map(), notices: new Map() }

  // Live state is pushed over /events only when a lifecycle event says it may
  // have changed. The snapshot a subscriber gets on connect is the same
  // payload /state answers with (that one-shot read stays as the fallback).
  const hub = createStateHub((sessionId) => {
    const agent = agentOf(sessionId)
    if (agent === undefined) return { ok: false, error: 'This session is not loaded in the Host process.' }
    return { ok: true, ...liveState(ctx, agent, runtime) }
  })
  runtime.publish = (sessionId) => hub.publish(sessionId)

  // `tools/change` can be emitted by any tool registration or by the platform's
  // own preset selection; push the state so the Client re-reads it.
  ctx.effect(() => ctx.on('tools/change', () => hub.publish()), 'readable-preset: push state on tools/change')
  ctx.effect(() => ctx.on('agent/disposed', ({ agent }) => {
    const id = agent?.id
    if (id === undefined) return
    const overlay = runtime.applied.get(id)
    if (overlay !== undefined) {
      runtime.applied.delete(id)
      disposeCapability(overlay)
    }
    cancelPending(runtime, id)
    runtime.notices.delete(id)
  }), 'readable-preset: release overlays on agent disposal')

  // Deliver queued notices on the Agent's next accepted model step. The
  // waterfall runs inside the agent loop's next pre-step, after it captured the
  // new tool set and before step() persists every decision message as a
  // durable `user/message` and builds the request. Returning the notice in
  // decision.messages therefore puts persona/withdrawal context in the very
  // step that first sees the new tool set. A rejected or aborted pre-step
  // keeps the notice queued for a later accepted step.
  ctx.effect(() => ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || payload?.signal?.aborted === true) return decision
    const id = payload?.agent?.id
    const queued = runtime.notices.get(id)
    if (queued === undefined || queued.length === 0) return decision
    runtime.notices.delete(id)
    return { ...decision, messages: [...decision.messages, ...queued] }
  }), 'readable-preset: deliver context notices at the next pre-step')

  // Step boundaries: apply a pending capability change at step/end so the next
  // pre-step captures the new tool set. The persona or withdrawal notice is
  // only queued here (see queueNotice); the pre-step listener above adds it to the
  // next step's messages, so tools and context reach the same following step.
  // step/start, turn/start and turn/end stay as fallbacks so a queued plan can never be
  // missed. The step that just ended keeps the tool set it captured. A platform
  // preset selection supersedes the overlay (the platform recorded a new mode).
  ctx.effect(() => ctx.on('session/event', (session, event) => {
    const id = session?.id
    if (typeof id !== 'string' || event === null || typeof event !== 'object') return
    if (event.type === 'step/end' || event.type === 'step/start' || event.type === 'turn/end' || event.type === 'turn/start') {
      const agent = agentOf(id)
      if (agent !== undefined) applyPending(ctx, agent, runtime)
      return
    }
    if (event.type === 'agent-preset/selected') {
      const agent = agentOf(id)
      const overlay = runtime.applied.get(id)
      if (overlay !== undefined) {
        runtime.applied.delete(id)
        disposeCapability(overlay)
        forgetOverlay(id)
        ctx.logger?.warn?.(`readable-preset: dropped the capability overlay for "${id}" because the platform recorded a new mode`)
      }
      cancelPending(runtime, id)
      runtime.notices.delete(id)
      if (agent !== undefined) runtime.publish(id)
    }
  }, { global: true }), 'readable-preset: apply at step boundaries')

  /** Open SSE responses, so unloading the plugin ends them instead of leaking them. */
  const streams = new Set()
  ctx.effect(() => () => {
    for (const stop of [...streams]) stop()
    for (const overlay of runtime.applied.values()) disposeCapability(overlay)
    runtime.applied.clear()
    for (const entry of runtime.pending.values()) {
      if (entry.plan.kind === 'load') disposePlan(entry.plan)
    }
    runtime.pending.clear()
    runtime.notices.clear()
  }, 'readable-preset: close state streams and release overlays')

  // Re-apply a remembered overlay when a session is created again — a resume
  // after a restart included. The persona context appended at the original
  // boundary is already in the session log, so only the tool overlay is restored.
  ctx.effect(() => ctx.on('agent/created', async ({ agent }) => {
    try {
      const wanted = overlayStore().get(agent.id)
      if (wanted === undefined) return
      const baseId = basePreset(ctx, agent)
      if (wanted === baseId) {
        forgetOverlay(agent.id)
        return
      }
      const base = await captureBase(ctx, agent, baseId)
      const plan = await prepareCapability(ctx, agent, wanted, base)
      const overlay = applyCapability(agent.ctx, plan)
      overlay.remembered = { ok: true }
      overlay.diff = capabilityDiff(overlay.base, overlay)
      overlay.injection = { ok: false, reason: 'the persona context was appended when the overlay was first applied' }
      runtime.applied.set(agent.id, overlay)
    } catch (error) {
      try {
        forgetOverlay(agent.id)
      } catch {
        // Best effort: the failing re-apply is the reported problem.
      }
      ctx.logger?.warn?.(`readable-preset: could not re-apply the capability overlay for "${agent.id}": ${reasonOf(error)}`)
    } finally {
      hub.publish(agent.id)
    }
  }), 'readable-preset: re-apply capability overlay')

  // Serialize capability operations per session (tool calls and the Client menu
  // can arrive together). Every task sees the state left by the previous one.
  const queues = new Map()
  const enqueue = (sessionId, task) => {
    const previous = queues.get(sessionId) ?? Promise.resolve()
    const next = previous.then(task, task)
    queues.set(sessionId, next.then(() => undefined, () => undefined))
    return next
  }

  ctx.effect(() => ctx.tools.register({
    name: 'list_agent_presets',
    description:
      'List every AgentPreset declared in this profile together with the tools each one composes, its description, ' +
      'whether it is the default, whether it is the session\'s recorded mode, and whether its capabilities are ' +
      'currently overlaid. This plugin loads a preset as a tools-only overlay at a step boundary: the target tool ' +
      'set replaces the session\'s tools from the next model step on while the system prompt (persona and tool ' +
      'guidance) is left unchanged, and the target\'s persona prompt is appended to the conversation tail as new ' +
      'context. A tool name the session already offers keeps its current base-mode implementation. The ' +
      'recorded mode does not change. This tool is global, so it works even when the session has no other tools.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['description'],
      properties: {
        description: {
          type: 'string',
          description: 'Why this listing is needed, in one sentence, for the compliance log (max 500 characters).',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: { text: { type: 'string' } },
      },
      render: (_args, value) => textBlock(value.text),
    },
    async execute(args, exec) {
      const purpose = requireDescription(args)
      if (exec.agent === undefined) throw new Error('list_agent_presets needs an owning agent session.')
      const rows = await readRoster(ctx)
      return { text: `Purpose: ${purpose}\n\n${renderRoster(rows, liveState(ctx, exec.agent, runtime))}` }
    },
  }), 'readable-preset: list tool')

  ctx.effect(() => ctx.tools.register({
    name: 'load_agent_preset',
    description:
      'Load the capabilities of an AgentPreset onto this session as a tools-only overlay: the preset\'s declaration ' +
      '(persona prompt and plugin rows) is returned as this tool\'s result, its tool set replaces the session\'s ' +
      'tools from the next model step on, and its persona prompt is appended to the conversation tail as new context. ' +
      'The capability change takes effect at the next STEP BOUNDARY: the current step keeps the tool set it already ' +
      'declared, and the step that follows this one sees the new set. Names the session already offers keep their ' +
      'current base-mode implementation; only added/removed tool names change. The session\'s recorded mode and its ' +
      'system prompt (persona and tool guidance) are NOT changed, so the cached prompt prefix stays intact. The overlay ' +
      'is remembered per session and re-applied on resume; fork/child ' +
      'sessions do not inherit it. It cannot change between direct (native) tools and the programmatic PTC/PPTC tool ' +
      'root. Use unload_agent_preset to remove the overlay. This is a capability switch, not just a suggestion.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'description'],
      properties: {
        id: {
          type: 'string',
          description: 'Exact preset id from list_agent_presets, for example "minimal".',
        },
        description: {
          type: 'string',
          description: 'Why this preset is being loaded, in one sentence, for the compliance log (max 500 characters).',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: { text: { type: 'string' } },
      },
      render: (_args, value) => textBlock(value.text),
    },
    async execute(args, exec) {
      const purpose = requireDescription(args)
      if (exec.agent === undefined) throw new Error('load_agent_preset needs an owning agent session.')
      const id = typeof args?.id === 'string' ? args.id.trim() : ''
      if (id.length === 0) throw new Error('`id` must name a preset from list_agent_presets.')
      let result
      try {
        result = await enqueue(exec.agent.id, () => loadPreset(ctx, exec.agent, id, runtime))
      } finally {
        hub.publish(exec.agent.id)
      }
      const state = liveState(ctx, exec.agent, runtime)
      const report = result.kind === 'unload' ? renderUnloaded(result) : renderLoaded(result, state)
      return { text: `Purpose: ${purpose}\n\n${report}` }
    },
  }), 'readable-preset: load tool')

  ctx.effect(() => ctx.tools.register({
    name: 'unload_agent_preset',
    description:
      'Remove the capability overlay loaded with load_agent_preset at the next STEP BOUNDARY (the end of the current ' +
      'step; the following step already sees the restored tool set). The session returns ' +
      'to the tool set of its recorded mode; the recorded mode and system prompt were never changed anyway. A ' +
      'withdrawal notice is appended as new conversation content at that boundary. Fails as a no-op when no ' +
      'capability overlay is active. The persona prompt already appended as history cannot be deleted; the newer ' +
      'notice withdraws its framing.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['description'],
      properties: {
        description: {
          type: 'string',
          description: 'Why the capability overlay is being unloaded, in one sentence, for the compliance log (max 500 characters).',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: { text: { type: 'string' } },
      },
      render: (_args, value) => textBlock(value.text),
    },
    async execute(args, exec) {
      const purpose = requireDescription(args)
      if (exec.agent === undefined) throw new Error('unload_agent_preset needs an owning agent session.')
      let result
      try {
        result = await enqueue(exec.agent.id, () => unloadPreset(ctx, exec.agent, runtime))
      } finally {
        hub.publish(exec.agent.id)
      }
      return { text: `Purpose: ${purpose}\n\n${renderUnloaded(result)}` }
    },
  }), 'readable-preset: unload tool')

  const route = (path, handler) => ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path, handler }),
    `readable-preset: ${path}`,
  )

  route(TOKEN_PATH, (req, res) => {
    if (req.method !== 'GET') {
      res.writeHead(405).end()
      return
    }
    sendJson(res, 200, { token })
  })

  route(STATE_PATH, (req, res) => {
    if (req.method !== 'GET') {
      res.writeHead(405).end()
      return
    }
    const url = new URL(req.url ?? '/', 'http://localhost')
    const agent = agentOf(url.searchParams.get('sessionId') ?? '')
    if (agent === undefined) {
      sendJson(res, 200, { ok: false, error: 'This session is not loaded in the Host process.' })
      return
    }
    sendJson(res, 200, { ok: true, ...liveState(ctx, agent, runtime) })
  })

  // Server-Sent Events: the Client keeps one stream per mounted control and
  // receives a snapshot on connect and whenever the state above changes.
  route(EVENTS_PATH, (req, res) => {
    if (req.method !== 'GET') {
      res.writeHead(405).end()
      return
    }
    const url = new URL(req.url ?? '/', 'http://localhost')
    const sessionId = url.searchParams.get('sessionId') ?? ''
    if (sessionId.length === 0) {
      sendJson(res, 400, { ok: false, error: '`sessionId` is required.' })
      return
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.flushHeaders?.()
    res.write('retry: 3000\n\n')

    let closed = false
    let unsubscribe = () => {}
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(': heartbeat\n\n')
    }, HEARTBEAT_MS)
    const stop = () => {
      if (closed) return
      closed = true
      clearInterval(heartbeat)
      unsubscribe()
      streams.delete(dispose)
    }
    const dispose = () => {
      stop()
      if (!res.writableEnded) res.end()
    }
    unsubscribe = hub.subscribe(sessionId, (payload) => {
      if (res.writableEnded || res.destroyed === true) return
      res.write(stateEventFrame(payload))
    })
    streams.add(dispose)
    req.on('close', stop)
    res.on('close', stop)
  })

  route(PRESETS_PATH, (req, res) => {
    if (req.method !== 'GET') {
      res.writeHead(405).end()
      return
    }
    readRoster(ctx).then(
      (rows) => sendJson(res, 200, {
        ok: true,
        presets: rows.map((row) => ({
          id: row.id,
          name: row.name,
          description: row.description,
          isDefault: row.isDefault,
          ...row.broken === undefined ? {} : { broken: row.broken },
          toolCount: row.tools.length,
        })),
      }),
      (error) => sendJson(res, 200, { ok: false, error: reasonOf(error) }),
    )
  })

  route(APPLY_PATH, (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end()
      return
    }
    const requestOrigin = req.headers.origin
    if (requestOrigin !== undefined && requestOrigin !== origin && requestOrigin !== 'dsh-app://app') {
      res.writeHead(403).end()
      return
    }
    if (req.headers['x-dsh-readable-preset'] !== token) {
      res.writeHead(403).end()
      return
    }
    readBody(req).then(
      (body) => {
        let payload
        try {
          payload = JSON.parse(body.length === 0 ? '{}' : body)
        } catch {
          sendJson(res, 400, { ok: false, error: 'request body is not valid JSON' })
          return
        }
        const agent = agentOf(typeof payload?.sessionId === 'string' ? payload.sessionId : '')
        if (agent === undefined) {
          sendJson(res, 200, { ok: false, error: 'This session is not loaded in the Host process.' })
          return
        }
        const action = payload?.action
        const task = enqueue(agent.id, () => (action === 'unload'
          ? unloadPreset(ctx, agent, runtime)
          : loadPreset(ctx, agent, typeof payload?.id === 'string' ? payload.id.trim() : '', runtime)))
        Promise.resolve(task).then(
          (result) => { hub.publish(agent.id); sendJson(res, 200, { ok: true, result, ...liveState(ctx, agent, runtime) }) },
          (error) => { hub.publish(agent.id); sendJson(res, 200, { ok: false, error: reasonOf(error) }) },
        )
      },
      (error) => sendJson(res, 400, { ok: false, error: reasonOf(error) }),
    )
  })
}
