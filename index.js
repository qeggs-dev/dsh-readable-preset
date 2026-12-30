/**
 * `@local/dsh-readable-preset` — read, load, and unload AgentPresets from a
 * session that is already running.
 *
 * DSH composes a session's preset once, before its first turn: after that the
 * shipped surface refuses a switch, and every other preset stays a YAML
 * declaration in a profile patch. This package turns those declarations into
 * something a model can actually use:
 *
 * - `list_agent_presets` reads every declared preset, its state, and the tools
 *   each one composes. It is available even in a composition that has no other
 *   tools, so a bare session can bootstrap itself into any mode.
 * - `load_agent_preset` rebinds the calling session to another preset
 *   generation (tools and persona swap at the next step) and returns that
 *   preset's declaration — persona prompt included — as the tool result, the
 *   way reading a file returns its text. It also splices the preset's persona
 *   prompt into the session as a user-role context message (`agent.inject`),
 *   so the instruction arrives as context that survives pruning and replay
 *   instead of only as tool output.
 * - `unload_agent_preset` rebinds the session to the preset it started with.
 *   The loaded prompt stays in the conversation; only the capability is
 *   removed.
 *
 * The same three operations back the Client half's mode switch, through the
 * HTTP entry points below, so the button and the tools never disagree.
 *
 * Loadedness is derived, never stored in the session log: a load is a runtime
 * overlay on top of the preset the session records, and the main preset is
 * never rewritten. The overlay itself is remembered in a small plugin-owned
 * store under `$DSH_HOME/plugin-data` and re-applied on `agent/created`, so a
 * restart resumes the loaded mode while the session's label keeps its own.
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
  PRESET_API_RECOMPOSE,
  PRESET_API_SELECT,
  detectPresetApi,
  isPresetLocked,
  isPresetNotFound,
  switchAgentPreset,
} from './lib/preset-api.js'

/** Cordis plugin name. */
export const name = 'readable-preset'

/** Host services this package needs. */
export const inject = ['tools', 'agentPresets', 'agents', 'sessionProjections', 'systemPrompt', 'webServer']

/** Token endpoint the Client reads before it may call the write endpoint. */
const TOKEN_PATH = '/readable-preset/token'
/** Cheap live state: the session's recorded and running preset. */
const STATE_PATH = '/readable-preset/state'
/** Server-Sent Events stream that pushes the state when it changes. */
const EVENTS_PATH = '/readable-preset/events'
/** Comment heartbeat on an idle event stream, keeping proxies from closing it. */
const HEARTBEAT_MS = 25000
/** The preset roster, with each preset's composed tool names. */
const PRESETS_PATH = '/readable-preset/presets'
/** Load / unload entry point shared with the mode switch. */
const APPLY_PATH = '/readable-preset/apply'
/** Upper bound on one request body; the payload is a session id and a mode. */
const MAX_BODY_BYTES = 8192

/** Source kind on the injected context message, so it reads as a plugin notice. */
const NOTICE_KIND = 'readable-preset'
/** The persona row this plugin reads its prompt from. */
const PERSONA_PLUGIN = '@deepseek-ai/dsh-persona'
/** Prompt section names the persona row registers (stable host contract). */
const PERSONA_PREFIX_SECTION = 'deployment:persona-prefix'
const PERSONA_SUFFIX_SECTION = 'deployment:persona-suffix'
/** Safety net against a runaway persona being pasted into the context. */
const MAX_PROMPT_CHARS = 60000
/** Upper bound on the compliance `description` argument. */
const MAX_DESCRIPTION_CHARS = 500

/** One model-facing text block. */
function textBlock(text) {
  return [{ type: 'text', text }]
}

/** Report one thrown value as a single line. */
function reasonOf(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Build one identified user-role message for the session inbox.
 *
 * Equivalent to `createUserMessage` from `@deepseek-ai/dsh-llm`, which only
 * stamps a fresh id and freezes the object; a bundle linked into the profile
 * cannot import that package, so the shape is built here.
 *
 * @param {{ content: object[], source: object }} input - message body.
 * @returns {object} the user message.
 */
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
 * Interpolate `{{variable}}` references the way the prompt renderer does, and
 * leave an unknown reference untouched rather than failing the load.
 *
 * @param text - section text.
 * @param variables - assembly variables.
 * @returns the interpolated text.
 */
function interpolate(text, variables) {
  return text.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (match, name) => {
    const value = variables?.[name]
    return typeof value === 'string' && value.length > 0 ? value : match
  })
}

/**
 * Whether a preset declares its own persona row.
 *
 * The deployment registers a global persona too, so a preset without one still
 * assembles a persona section — carrying the host's text, which must not be
 * injected as "this preset's prompt". The declaration's rows are the only way
 * to tell the two apart.
 *
 * @param ctx - Host context with the preset registry.
 * @param id - preset identity.
 * @returns true when the preset mounts `dsh-persona` itself.
 */
async function presetDeclaresPersona(ctx, id) {
  try {
    const inventory = await ctx.agentPresets.compositionInventory()
    const entry = inventory.find((row) => row.id === id)
    return (entry?.rows ?? []).some((row) => row.moduleName === PERSONA_PLUGIN && row.enabled === true)
  } catch {
    return false
  }
}

/**
 * Read the persona prompt of the preset the agent now runs.
 *
 * Assembly is the host's own read path: after the rebind the agent's scope
 * resolves the new preset's persona sections, which shadow the deployment
 * ones by name. Reading through it avoids reparsing the declaration YAML and
 * returns exactly the text the next system prompt will carry.
 *
 * @param ctx - Host context with the prompt registry.
 * @param agent - the target agent.
 * @returns the prefix and suffix texts, joined; empty when none is declared.
 */
async function readPresetPrompt(ctx, agent) {
  const assembly = await ctx.systemPrompt.assemble({ agent, scope: agent })
  const parts = []
  for (const name of [PERSONA_PREFIX_SECTION, PERSONA_SUFFIX_SECTION]) {
    const section = assembly.sections.find((entry) => entry.name === name)
    if (section === undefined || typeof section.text !== 'string') continue
    const text = interpolate(section.text, assembly.variables).trim()
    if (text.length > 0) parts.push(text)
  }
  return parts.join('\n\n')
}

/**
 * Render the context notice that carries the preset's prompt.
 *
 * @param document - the loaded declaration.
 * @param prompt - the persona prompt text.
 * @returns the notice text.
 */
function renderPromptNotice(document, prompt) {
  const name = document.name ?? document.agentPreset
  return [
    `[${NOTICE_KIND}] Agent preset "${document.agentPreset}" (${name}) was loaded into this session, and its persona`,
    'prompt is delivered here as context. Read it as the mode you now run: it is the authoritative framing of this',
    'conversation from your next message on, and it supersedes the framing you had before the switch.',
    '',
    '<persona-prompt>',
    prompt,
    '</persona-prompt>',
  ].join('\n')
}

/**
 * Render the context notice that announces an unload.
 *
 * A load hands over the prompt of the mode it brings; an unload has no such
 * prompt of its own, so the notice names the preset that is in effect again and
 * carries that preset's persona when it declares one, which is what the model
 * must follow instead of the mode being removed.
 *
 * @param loaded - the preset that was removed.
 * @param baseline - the preset the session records as its own.
 * @param prompt - the restored persona prompt, or an empty string when absent.
 * @returns the notice text.
 */
function renderUnloadNotice(loaded, baseline, prompt) {
  const lines = [
    `[${NOTICE_KIND}] Agent preset "${loaded}" was unloaded from this session. Its tools and persona are no longer`,
    `in effect; the session is back on "${baseline}".`,
  ]
  if (prompt.length > 0) {
    lines.push(
      'The persona prompt below is the one in effect now: follow it from your next message on, and stop following the',
      "unloaded mode's framing.",
      '',
      '<persona-prompt>',
      prompt,
      '</persona-prompt>',
    )
  } else {
    lines.push('That preset declares no persona prompt of its own, so no preset persona leads the system prompt now.')
  }
  return lines.join('\n')
}

/**
 * Splice the restored preset's persona into the session as context on unload.
 *
 * Delivery failure is reported, never thrown: the composition already changed
 * and the tool result still tells the model what it runs now.
 *
 * @param ctx - Host context with the prompt registry.
 * @param agent - the target agent.
 * @param loaded - the preset that was removed.
 * @param baseline - the preset now in effect.
 * @returns whether the notice reached the inbox, and why not when it did not.
 */
async function deliverUnloadNotice(ctx, agent, loaded, baseline) {
  let prompt = ''
  try {
    if (await presetDeclaresPersona(ctx, baseline)) prompt = await readPresetPrompt(ctx, agent)
  } catch (error) {
    return { ok: false, reason: `the restored prompt could not be read (${reasonOf(error)})` }
  }
  const capped = prompt.length > MAX_PROMPT_CHARS
    ? `${prompt.slice(0, MAX_PROMPT_CHARS)}\n…(prompt truncated at ${String(MAX_PROMPT_CHARS)} characters)`
    : prompt
  try {
    agent.inject(createUserMessage({
      content: textBlock(renderUnloadNotice(loaded, baseline, capped)),
      source: {
        kind: NOTICE_KIND,
        form: 'notice',
        summary: `Agent preset "${loaded}" unloaded`,
      },
    }))
  } catch (error) {
    return { ok: false, reason: `delivery to the session inbox failed (${reasonOf(error)})` }
  }
  return { ok: true, chars: capped.length, persona: capped.length > 0 }
}

/**
 * Splice the loaded preset's persona prompt into the session as context.
 *
 * Delivery failure is reported, never thrown: the switch already happened and
 * the declaration still reaches the model through the tool result.
 *
 * @param ctx - Host context with the prompt registry.
 * @param agent - the target agent.
 * @param document - the loaded declaration.
 * @returns whether the notice reached the inbox, and why not when it did not.
 */
async function deliverPrompt(ctx, agent, document) {
  if (!(await presetDeclaresPersona(ctx, document.agentPreset))) {
    return { ok: false, reason: 'the preset declares no persona prompt of its own' }
  }
  let prompt
  try {
    prompt = await readPresetPrompt(ctx, agent)
  } catch (error) {
    return { ok: false, reason: `the prompt could not be read (${reasonOf(error)})` }
  }
  if (prompt.length === 0) {
    return { ok: false, reason: 'the preset declares a persona row whose prompt is empty' }
  }
  const capped = prompt.length > MAX_PROMPT_CHARS
    ? `${prompt.slice(0, MAX_PROMPT_CHARS)}\n…(prompt truncated at ${String(MAX_PROMPT_CHARS)} characters)`
    : prompt
  try {
    agent.inject(createUserMessage({
      content: textBlock(renderPromptNotice(document, capped)),
      source: {
        kind: NOTICE_KIND,
        form: 'notice',
        summary: `Agent preset "${document.agentPreset}" loaded`,
      },
    }))
  } catch (error) {
    return { ok: false, reason: `delivery to the session inbox failed (${reasonOf(error)})` }
  }
  return { ok: true, chars: capped.length }
}

/**
 * Read the preset a session is *recorded* as running.
 *
 * The `agentPreset` projection is the durable answer: it starts from the
 * immutable header and advances with every sanctioned selection, so a switch
 * made on the new-session screen is remembered while a runtime load — which
 * writes no event — is not. The header alone is wrong here, because it keeps
 * the preset the session was created with even after a legitimate switch.
 *
 * @param ctx - Host context with the projection registry.
 * @param agent - the calling agent.
 * @returns its recorded preset id, or undefined for a preset-free composition.
 */
function recordedPreset(ctx, agent) {
  // Both registry generations expose the owning domain reader; it already reads
  // the agentPreset projection (and, on 0.4.1+, canonicalises legacy aliases).
  try {
    if (typeof ctx.agentPresets?.presetForSession === 'function') {
      const value = ctx.agentPresets.presetForSession(agent.session)
      if (value === null) return undefined
      if (typeof value === 'string' && value.length > 0) return value
    }
  } catch {
    // Fall through to the projection face the older registry exposed directly.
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

/** Absolute path of the plugin's durable overlay store. */
function overlayFile() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.length > 0
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'plugin-data', 'dsh-readable-preset.json')
}

/** Session id → preset id overlays, loaded once and kept warm. */
let overlays

/** Read the overlay store, creating the in-memory map on first use. */
function overlayStore() {
  if (overlays !== undefined) return overlays
  overlays = new Map()
  try {
    const parsed = JSON.parse(readFileSync(overlayFile(), 'utf8'))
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
    const body = { version: 1, sessions: Object.fromEntries(overlayStore()) }
    writeFileSync(temporary, `${JSON.stringify(body, null, 2)}\n`, 'utf8')
    renameSync(temporary, file)
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: reasonOf(error) }
  }
}

/**
 * Remember that one session runs a preset as a runtime overlay.
 *
 * The session log is deliberately untouched: its `agentPreset` projection is
 * the session's own preset, and a load must not rewrite it. This store is the
 * plugin-owned cache that lets the overlay be re-applied when the session is
 * created again, including after a restart.
 *
 * @param sessionId - session identity.
 * @param preset - preset id the session should run as an overlay.
 * @returns whether the store was written.
 */
function rememberOverlay(sessionId, preset) {
  overlayStore().set(sessionId, preset)
  return saveOverlays()
}

/**
 * Forget one session's overlay.
 *
 * @param sessionId - session identity.
 * @returns whether the store changed.
 */
function forgetOverlay(sessionId) {
  if (!overlayStore().delete(sessionId)) return { ok: true, already: true }
  return saveOverlays()
}

/** One composition change runs at a time per session; later requests wait. */
const applyChains = new Map()

/**
 * Queue one composition change behind the session's previous one.
 *
 * Two concurrent requests would interleave inside the registry's asynchronous
 * rebind and the overlay write, and one of them would be lost. Serializing them
 * keeps the final state deterministic (the last request that ran wins); the
 * caller still receives its own result or failure.
 *
 * @param sessionId - the session whose composition changes.
 * @param task - the change to run once earlier changes settled.
 * @returns that change's own result.
 */
function serializeApply(sessionId, task) {
  const previous = applyChains.get(sessionId) ?? Promise.resolve()
  const settled = previous.then(() => undefined, () => undefined)
  const run = settled.then(task)
  const tail = run.then(() => undefined, () => undefined)
  applyChains.set(sessionId, tail)
  void tail.then(() => {
    if (applyChains.get(sessionId) === tail) applyChains.delete(sessionId)
  })
  return run
}

/**
 * Read the preset a session's live composition is bound to.
 *
 * @param ctx - Host context with the preset registry.
 * @param agent - the calling agent.
 * @returns the running preset id, or undefined when the agent joined none.
 */
function runningPreset(ctx, agent) {
  try {
    return ctx.agentPresets.composedPreset(agent.ctx)
  } catch {
    return undefined
  }
}

/**
 * List one preset's model-visible tool names.
 *
 * A lease keeps the preset's revision alive for the read without mounting an
 * Agent; the returned scope sees the global layer plus that preset's rows,
 * which is the set a session running the preset would be offered.
 *
 * @param ctx - Host context with the tool registry.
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
 * Read the live state of one session.
 *
 * @param ctx - Host context with the preset registry.
 * @param agent - the target agent.
 * @returns the starting preset, the running preset, and whether they differ.
 */
function liveState(ctx, agent) {
  const baseline = recordedPreset(ctx, agent) ?? null
  const current = runningPreset(ctx, agent) ?? null
  return {
    baseline,
    current,
    loaded: baseline !== null && current !== null && current !== baseline,
    api: detectPresetApi(ctx.agentPresets),
  }
}

/**
 * Turn a preset-switch rejection into a message a model or the UI can act on.
 *
 * DSH 0.4.1 replaced the runtime-only recompose with a recorded selection:
 * agentPresets.select() throws agent-preset/locked once a turn has started
 * under the recorded preset (or while one runs). That restriction is the
 * platform contract, not a transient failure; say so plainly instead of
 * retrying.
 *
 * @param {unknown} error - the value select() rejected with.
 * @param {string} id - the preset identity requested.
 * @returns {Error} an error carrying the actionable message.
 */
function presetSwitchError(error, id) {
  if (isPresetLocked(error)) {
    return new Error(
      `Cannot switch this session to agent preset "${id}": DSH refused with agent-preset/locked. On DSH 0.4.1+ a ` +
        'preset selection is recorded in the session log (agent-preset/selected) and is allowed only before the ' +
        'first turn starts under the recorded preset, and never while a turn is running. This DSH version no longer ' +
        'has the runtime-overlay switch of older versions. Start a new session with the desired preset instead.',
    )
  }
  if (isPresetNotFound(error)) return new Error(`Unknown agent preset "${id}": ${reasonOf(error)}`)
  return error instanceof Error ? error : new Error(String(error))
}

/**
 * Switch one live session onto another preset revision.
 *
 * Two public registry generations exist:
 *
 * - DSH <= 0.4.0 exposes `recompose(ctx, id)`: a runtime-only rebind that
 *   records nothing. This package uses it deliberately as a runtime overlay —
 *   the session's recorded preset stays what it was, and the loaded preset is
 *   re-applied when the session is created again.
 * - DSH 0.4.1 removed `recompose`. Its public replacement, `select(agent, id)`,
 *   records `agent-preset/selected` and refuses with `agent-preset/locked`
 *   once a turn has started under the recorded preset (or while one runs).
 *   On that runtime a load is a main-preset selection that works only before
 *   the first turn; the refusal is surfaced as-is (see {@link presetSwitchError}).
 *
 * `switchAgentPreset` owns the version probe so the rest of the function has
 * one code path.
 *
 * @param ctx - Host context with the preset registry.
 * @param agent - the target agent.
 * @param id - preset identity to load.
 * @returns the loaded declaration, the tools it composes, the swap result,
 *   whether the selection was recorded, and whether the persona prompt reached
 *   the session as context.
 */
async function loadPreset(ctx, agent, id) {
  let resolved
  try {
    resolved = await ctx.agentPresets.resolve(id)
  } catch (error) {
    throw new Error(`Unknown agent preset "${id}": ${reasonOf(error)}`)
  }
  if (resolved.broken !== undefined) {
    throw new Error(`Agent preset "${id}" cannot run: ${resolved.broken}`)
  }
  // Resolve aliases (DSH 0.4.1 maps the removed built-in "cordis" to "standard").
  const targetId = typeof resolved.id === 'string' && resolved.id.length > 0 ? resolved.id : id
  const api = detectPresetApi(ctx.agentPresets)
  const previous = runningPreset(ctx, agent) ?? null
  const recorded = recordedPreset(ctx, agent) ?? null
  const changed = previous !== targetId || (api === PRESET_API_SELECT && recorded !== targetId)
  const document = await ctx.agentPresets.readDocument(targetId)
  if (changed) {
    try {
      await switchAgentPreset(ctx.agentPresets, agent, targetId)
    } catch (error) {
      throw presetSwitchError(error, targetId)
    }
  }
  // Only the runtime-overlay path needs the plugin's durable record: a
  // recorded select survives in the session log by itself.
  const remembered = api === PRESET_API_RECOMPOSE
    ? changed ? rememberOverlay(agent.id, targetId) : { ok: true, already: true }
    : { ok: true }
  let tools = []
  try {
    tools = await presetTools(ctx, targetId)
  } catch (error) {
    tools = [`(tool list unavailable: ${reasonOf(error)})`]
  }
  const injection = changed
    ? await deliverPrompt(ctx, agent, document)
    : { ok: false, reason: 'the preset was already running, so nothing was injected' }
  return { changed, previous, document, tools, injection, remembered, api }
}

/**
 * Restore the preset the session records as its own.
 *
 * The prompt is deliberately not touched: a loaded persona already lives in
 * the conversation history, and only the capability is removed here. The
 * overlay record is dropped, so a restart will not re-apply the load.
 *
 * @param ctx - Host context with the preset registry.
 * @param agent - the target agent.
 * @returns the restored identity, whether anything changed, and whether the
 *   overlay record was dropped.
 */
async function unloadPreset(ctx, agent) {
  if (detectPresetApi(ctx.agentPresets) === PRESET_API_SELECT) {
    throw new Error(
      'unload_agent_preset is not available on DSH 0.4.1+: the preset registry removed the runtime-overlay switch. ' +
        "A preset chosen with load_agent_preset is recorded as the session's own preset (agent-preset/selected), so " +
        'there is no temporary overlay to remove. Before the first turn you can pick a different preset from the ' +
        'session header menu; once a turn has started under a recorded preset, the selection is locked by the registry.',
    )
  }
  const baseline = recordedPreset(ctx, agent)
  if (baseline === undefined) {
    throw new Error(
      'This session records no starting preset, so there is nothing to unload to. Load a preset first, or start a ' +
        'session from a preset.',
    )
  }
  const current = runningPreset(ctx, agent) ?? null
  if (current === baseline) {
    return { changed: false, baseline, current, forgotten: forgetOverlay(agent.id) }
  }
  await switchAgentPreset(ctx.agentPresets, agent, baseline)
  const forgotten = forgetOverlay(agent.id)
  const injection = await deliverUnloadNotice(ctx, agent, current ?? 'the runtime preset', baseline)
  return { changed: true, baseline, current: baseline, forgotten, injection }
}

/**
 * Render the roster for the model.
 *
 * @param rows - rows from {@link readRoster}.
 * @param state - the calling session's live state.
 * @returns the report text.
 */
function renderRoster(rows, state) {
  const lines = []
  const running = state.current ?? 'a preset-free composition'
  lines.push(`Agent presets: ${String(rows.length)} declared in this profile.`)
  lines.push(
    state.baseline === null
      ? `This session started without a recorded preset and currently runs ${running}.`
      : state.loaded
        ? `This session started as "${state.baseline}" and currently runs "${state.current}" (a preset loaded at runtime).`
        : `This session currently runs "${state.current}".`,
  )
  if (state.api === PRESET_API_SELECT) {
    lines.push(
      "On this DSH version load_agent_preset uses agentPresets.select(): it records the preset as the session's own " +
        'main preset (not a runtime overlay). The registry allows it only before the first turn starts under the ' +
        'recorded preset (and never while a turn runs); after that it rejects with agent-preset/locked. ' +
        'unload_agent_preset is not available on this version.',
    )
  }
  lines.push('')
  for (const row of rows) {
    const tags = []
    if (row.isDefault) tags.push('default')
    if (row.id === state.current) tags.push('running')
    if (row.id === state.baseline) tags.push('started as')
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
    state.api === PRESET_API_SELECT
      ? 'On this DSH version the session header menu selects a preset before the first turn; model tools run inside a ' +
          'turn, so a session that records a preset is already locked here (agent-preset/locked).'
      : 'Load one with load_agent_preset; unload the loaded one with unload_agent_preset.',
  )
  return lines.join('\n')
}

/**
 * Render one loaded preset for the model: the declaration is handed over as
 * the loaded file, and its prompt is therefore part of the tool result.
 *
 * @param loaded - result of {@link loadPreset}.
 * @param state - the session's live state after the swap.
 * @returns the report text.
 */
function renderLoaded(loaded, state) {
  const { document, tools, previous, changed, injection, remembered, api } = loaded
  const name = document.name ?? document.agentPreset
  const lines = []
  lines.push(
    changed
      ? `Loaded agent preset "${document.agentPreset}" — ${name}. The session's composition switched from ` +
        `"${previous ?? 'a preset-free composition'}" to this preset: its tools replaced the previous set and its ` +
        'persona now leads the system prompt.'
      : `Agent preset "${document.agentPreset}" — ${name} was already the running composition; nothing was rebound.`,
  )
  lines.push(
    `Tools now composed (${String(tools.length)}): ${tools.length > 0 ? tools.join(', ') : '(none beyond the global tools)'}`,
  )
  lines.push(
    injection.ok
      ? `Its persona prompt (${String(injection.chars)} characters) was spliced into this session as a context ` +
          'message and enters your context at the next step; that copy is the one to follow.'
      : `No persona prompt was injected as context: ${injection.reason}. The declaration below still carries it.`,
  )
  if (api === PRESET_API_SELECT) {
    lines.push(
      'On this DSH version the switch went through agentPresets.select(): the session records this preset as its own ' +
        '(agent-preset/selected), so this is a main-preset selection rather than a runtime overlay and ' +
        'unload_agent_preset has nothing to restore. The registry allows another selection only before the first turn ' +
        'starts under the recorded preset, and never while a turn is running; after that it is locked with ' +
        'agent-preset/locked.',
    )
  } else {
    lines.push(
      remembered.ok
        ? 'The load is remembered by this plugin and re-applied when the session is created again, so a restart keeps ' +
            "this mode. The session's own preset is untouched: this is an overlay, and the session label still reports " +
            'the preset the session records.'
        : `The load is live but could not be remembered (${remembered.reason}); a restart returns to the session preset.`,
    )
    if (state.baseline !== null) {
      lines.push(`This session started as "${state.baseline}"; unload_agent_preset returns to it.`)
    } else {
      lines.push('This session started without a recorded preset, so unload_agent_preset cannot restore one.')
    }
  }
  lines.push('')
  lines.push(
    'The declaration below is the authoritative definition of the mode. Its persona prompt is binding: adopt it ' +
      'from your next message on, and treat the plugin rows as the exact capability set you now have.',
  )
  lines.push('')
  lines.push(`<agent-preset id="${document.agentPreset}" name="${name}">`)
  lines.push(document.content.trimEnd())
  lines.push('</agent-preset>')
  return lines.join('\n')
}
/** Send one JSON response. */
function sendJson(res, status, payload) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(payload))
}

/** Read a bounded request body as UTF-8 text. */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body is too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/**
 * Register the three tools, the shared operations' HTTP entry points, and the
 * mode-switch state they read.
 *
 * @param ctx - Host context.
 */
export function apply(ctx) {
  const token = randomUUID()
  const presetApi = detectPresetApi(ctx.agentPresets)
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

  // Live state is pushed over /events only when a lifecycle event says it may
  // have changed. The snapshot a subscriber gets on connect is the same
  // payload /state answers with (that one-shot read stays as the fallback).
  const hub = createStateHub((sessionId) => {
    const agent = agentOf(sessionId)
    if (agent === undefined) return { ok: false, error: 'This session is not loaded in the Host process.' }
    return { ok: true, ...liveState(ctx, agent) }
  })

  // `tools/change` is emitted by the preset registry after every preset rebind
  // (recompose on <=0.4.0, select on 0.4.1+), whoever called it: our tools, the
  // HTTP apply route, or the platform's own picker.
  ctx.effect(() => ctx.on('tools/change', () => hub.publish()), 'readable-preset: push state on tools/change')
  ctx.effect(() => ctx.on('agent-preset/selected', (sessionId) => hub.publish(sessionId)), 'readable-preset: push state on preset selection')
  ctx.effect(() => ctx.on('agent/disposed', ({ agent }) => hub.publish(agent?.id)), 'readable-preset: push state on agent disposal')

  /** Open SSE responses, so unloading the plugin ends them instead of leaking them. */
  const streams = new Set()
  ctx.effect(() => () => { for (const stop of [...streams]) stop() }, 'readable-preset: close state streams')

  // Re-apply a remembered overlay when a session is created again — a resume
  // after a restart included. `agent/created` is serial and awaited before
  // creation resolves, so the overlay is in place before the first step.
  ctx.effect(() => ctx.on('agent/created', async ({ agent }) => {
    try {
      const wanted = overlayStore().get(agent.id)
      if (wanted === undefined) return
      if (presetApi === PRESET_API_SELECT) {
        // DSH 0.4.1+ records the preset in the session log and has no runtime
        // overlay API; a record left by the old runtime cannot be honoured.
        forgetOverlay(agent.id)
        ctx.logger?.warn?.(
          `readable-preset: dropped the legacy runtime-overlay record for "${agent.id}": this DSH version records preset ` +
            'selection in the session log and no longer supports a runtime overlay.',
        )
        return
      }
      if (recordedPreset(ctx, agent) === wanted) {
        forgetOverlay(agent.id)
        return
      }
      await switchAgentPreset(ctx.agentPresets, agent, wanted)
    } catch (error) {
      try {
        forgetOverlay(agent.id)
      } catch {
        // Best effort: the failing rebind is the reported problem.
      }
      ctx.logger?.warn?.(`readable-preset: could not re-apply the overlay for "${agent.id}": ${reasonOf(error)}`)
    } finally {
      hub.publish(agent.id)
    }
  }), 'readable-preset: re-apply overlay')

  ctx.effect(() => ctx.tools.register({
    name: 'list_agent_presets',
    description:
      'List every AgentPreset declared in this profile together with the tools each one composes, its description, ' +
      'whether it is the default, and whether it currently runs in this session. This tool is global, so it works ' +
      'even when the session has no other tools. Use it before load_agent_preset to pick a mode by what it can do. ' +
      (presetApi === PRESET_API_SELECT
        ? 'On this DSH version selecting a preset is recorded in the session log and is allowed only before the first turn starts under the recorded preset (agent-preset/locked after that). The title-bar menu is the pre-first-turn selection path; model tools run only inside a turn, so a session that records a preset is already locked when one calls load_agent_preset or switch_agent_preset.'
        : ''),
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
      return { text: `Purpose: ${purpose}\n\n${renderRoster(rows, liveState(ctx, exec.agent))}` }
    },
  }), 'readable-preset: list tool')

  ctx.effect(() => ctx.tools.register({
    name: 'load_agent_preset',
    description:
      'Load an AgentPreset into the running session the way a file is loaded: the preset\'s declaration — its ' +
      'persona prompt and plugin rows — is returned as this tool\'s result, its persona prompt is also spliced into ' +
      'this session as a context message, and the session\'s composition switches to that preset immediately. Tools ' +
      'the preset composes are enabled, tools it lacks are turned off, and its persona leads the system prompt from ' +
      'the next step. ' +
      (presetApi === PRESET_API_SELECT
        ? 'On this DSH version the switch calls agentPresets.select(): the session records this preset as its own main preset (not a runtime overlay), and the registry refuses with agent-preset/locked once a turn has started under the recorded preset or while a turn is running. A model tool executes inside a turn, so for a session that records a preset this tool is already locked when called; pick the preset from the session header menu before the first turn, or start a new session with the desired preset instead. Only a session that records no preset stays selectable in a turn. That refusal is final for this session. unload_agent_preset is not available on this DSH version. '
        : 'The load is a runtime overlay: the session\'s own preset is not rewritten, and this plugin re-applies the load when the session is created again, so a restart keeps this mode. Use unload_agent_preset to return to the preset the session records. ') +
      'This is a real mode switch, not a suggestion. Unknown or broken presets fail with the reason.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'description'],
      properties: {
        id: {
          type: 'string',
          description: 'Exact preset id from list_agent_presets, for example "investigate".',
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
      let loaded
      try {
        loaded = await serializeApply(exec.agent.id, () => loadPreset(ctx, exec.agent, id))
      } finally {
        hub.publish(exec.agent.id)
      }
      return { text: `Purpose: ${purpose}\n\n${renderLoaded(loaded, liveState(ctx, exec.agent))}` }
    },
  }), 'readable-preset: load tool')

  ctx.effect(() => ctx.tools.register({
    name: 'unload_agent_preset',
    description:
      presetApi === PRESET_API_SELECT
        ? 'Not available on DSH 0.4.1+: this registry generation removed the runtime-overlay switch. A preset chosen with load_agent_preset is recorded as the session\'s own preset (agent-preset/selected), so there is no temporary overlay to unload. Pick another preset from the session header menu before the first turn, or start a new session.'
        : 'Restore the preset this session records as its own, removing whatever preset was loaded at runtime. The tool set ' +
          'and the system prompt persona go back to the recorded mode, and the overlay record is dropped so a restart will ' +
          'not re-apply the load. A context message announcing the unload is spliced into this session, carrying the ' +
          "restored preset's persona prompt when it declares one, so the mode that was just removed stops framing you. " +
          'The loaded prompt itself stays in the conversation as history. Fails when this session records no preset or ' +
          'when nothing is loaded.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['description'],
      properties: {
        description: {
          type: 'string',
          description: 'Why the preset is being unloaded, in one sentence, for the compliance log (max 500 characters).',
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
        result = await serializeApply(exec.agent.id, () => unloadPreset(ctx, exec.agent))
      } finally {
        hub.publish(exec.agent.id)
      }
      const state = liveState(ctx, exec.agent)
      const text = result.changed
        ? `Unloaded the runtime preset. This session is back on "${result.baseline}"; its tools and persona are ` +
          `restored and the loaded prompt remains only as conversation history.`
        : `No preset is loaded: this session already runs its starting preset "${state.current}".`
      const recorded = result.forgotten.ok
        ? ' The overlay record is dropped, so a restart will not re-apply the load.'
        : ` The overlay record could not be dropped (${result.forgotten.reason}); a restart may re-apply the load.`
      const injection = result.injection === undefined
        ? ''
        : result.injection.ok
          ? result.injection.persona === true
            ? ` The restored persona prompt was delivered into this session as context (${String(result.injection.chars)} characters).`
            : ' A context notice announcing the unload was delivered into this session.'
          : ` The context notice was not delivered (${result.injection.reason}).`
      return { text: `Purpose: ${purpose}\n\n${text}${recorded}${injection}` }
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
    sendJson(res, 200, { ok: true, ...liveState(ctx, agent) })
  })

  // Server-Sent Events: the Client keeps one stream per mounted control and
  // receives a snapshot on connect and whenever a lifecycle event above says
  // the state changed. The response stays open until the Client leaves.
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
        const task = serializeApply(agent.id, () => (action === 'unload'
          ? unloadPreset(ctx, agent)
          : loadPreset(ctx, agent, typeof payload?.id === 'string' ? payload.id.trim() : '')))
        Promise.resolve(task).then(
          () => { hub.publish(agent.id); sendJson(res, 200, { ok: true, ...liveState(ctx, agent) }) },
          (error) => { hub.publish(agent.id); sendJson(res, 200, { ok: false, error: reasonOf(error) }) },
        )
      },
      (error) => sendJson(res, 400, { ok: false, error: reasonOf(error) }),
    )
  })
}
