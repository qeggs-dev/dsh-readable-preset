/**
 * `@local/dsh-readable-preset` — Host half (session-mode edition).
 *
 * In DSH 0.4.1 an AgentPreset is a session mode: the registry binds one
 * composition to a Session, records the choice as `agent-preset/selected`,
 * and refuses further selection with `agent-preset/locked` once a turn has
 * started under the recorded mode. There is no runtime overlay to load or
 * unload any more.
 *
 * This half therefore only READS:
 *
 * - `list_agent_presets` gives the model every declared mode, the tools each
 *   one composes, and the mode this session runs.
 * - `GET /readable-preset/presets` gives the Client menu the same roster
 *   (including modes hidden from the shipped picker) with tool counts.
 *
 * Choosing a mode for a still-selectable session, or starting a new task in a
 * mode, is done by the Client through the platform's own
 * `agentPresets.select` / `uiWorkspace.startSession` — not here.
 */
import { scopedToolNames } from './lib/tool-names.js'

/** Cordis plugin name. */
export const name = 'readable-preset'

/** Services this Host half needs. */
export const inject = ['tools', 'agentPresets', 'webServer']

/** Read-only roster endpoint the Client menu fetches. */
const PRESETS_PATH = '/readable-preset/presets'

/**
 * Wrap text in the tool-result content shape the Harness renders.
 *
 * @param {string} text - the result text.
 * @returns {{ type: 'text', text: string }[]} one text content block.
 */
function textBlock(text) {
  return [{ type: 'text', text }]
}

/**
 * Turn an error value into a message for a tool result or HTTP payload.
 *
 * @param {unknown} error - the thrown value.
 * @returns {string} its message.
 */
function reasonOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Read the mandatory `description` argument.
 *
 * @param {unknown} args - tool arguments.
 * @returns {string} the non-empty description.
 */
function requireDescription(args) {
  const value = typeof args?.description === 'string' ? args.description.trim() : ''
  if (value.length === 0) {
    throw new Error('`description` is required: say in one sentence why the mode roster is needed.')
  }
  return value
}

/**
 * Read the tool names one preset composes.
 *
 * @param {object} ctx - Host context with the preset and tool registries.
 * @param {string} id - preset identity.
 * @returns {Promise<string[]>} the visible tool names, sorted.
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
 * Read the whole mode roster: metadata, the default marker, activation
 * diagnostics, and each mode's tool names.
 *
 * `agentPresets.list()` returns every declared mode, hidden and legacy ones
 * included; the plugin deliberately shows the full declaration roster.
 *
 * @param {object} ctx - Host context with the preset registry.
 * @returns {Promise<object[]>} one row per declared preset, in roster order.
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
 * Read the mode this session runs: the recorded preset when the log has one,
 * otherwise the composition its Agent currently carries.
 *
 * @param {object} ctx - Host context with the preset registry.
 * @param {object} agent - the calling agent.
 * @returns {{ id: string, recorded: boolean } | undefined} the mode, and
 *   whether the session log records it.
 */
function currentMode(ctx, agent) {
  try {
    const recorded = ctx.agentPresets.presetForSession?.(agent.session)
    if (typeof recorded === 'string' && recorded.length > 0) return { id: recorded, recorded: true }
  } catch {
    // Fall through to the live composition.
  }
  try {
    const composed = ctx.agentPresets.composedPreset?.(agent.ctx)
    if (typeof composed === 'string' && composed.length > 0) return { id: composed, recorded: false }
  } catch {
    // No composition is readable.
  }
  return undefined
}

/**
 * Render the roster for the model.
 *
 * @param {object[]} rows - rows from {@link readRoster}.
 * @param {{ id: string, recorded: boolean } | undefined} state - the calling
 *   session's mode.
 * @returns {string} the report text.
 */
function renderRoster(rows, state) {
  const lines = []
  lines.push(`Agent modes declared in this profile: ${String(rows.length)}.`)
  if (state === undefined) {
    lines.push('This session runs no recorded or composed mode.')
  } else if (state.recorded) {
    lines.push(`This session's mode is "${state.id}".`)
  } else {
    lines.push(`This session's Agent is currently composed under "${state.id}", but its log records no mode yet.`)
  }
  lines.push(
    "A mode is the AgentPreset a task runs. It is chosen before the session's first turn; a turn started under a " +
      'recorded mode fixes it for the rest of the session, and the registry then refuses a switch with ' +
      'agent-preset/locked. This tool only reads. To use a different mode, the user picks it from the session ' +
      'header mode menu (or the session-mode picker): a session whose mode is not fixed yet takes the choice, and ' +
      'a started session gets a new task in that mode.',
  )
  lines.push('')
  for (const row of rows) {
    const tags = []
    if (row.isDefault) tags.push('default')
    if (state !== undefined && row.id === state.id) tags.push('current')
    const suffix = tags.length > 0 ? ` [${tags.join(', ')}]` : ''
    if (row.broken !== undefined) {
      lines.push(`- ${row.id} — ${row.name}${suffix}: UNAVAILABLE (${row.broken.replaceAll('\n', ' ')})`)
      continue
    }
    lines.push(`- ${row.id} — ${row.name}${suffix}: ${String(row.tools.length)} tools`)
    if (row.description.length > 0) lines.push(`  ${row.description.replaceAll('\n', ' ')}`)
    lines.push(`  ${row.tools.length > 0 ? row.tools.join(', ') : '(no tools)'}`)
  }
  return lines.join('\n')
}

/**
 * JSON response helper for the roster endpoint.
 *
 * @param {object} res - HTTP response.
 * @param {number} status - status code.
 * @param {unknown} payload - JSON payload.
 * @returns {void}
 */
function sendJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(payload))
}

/**
 * Register the read-only Host surfaces.
 *
 * @param {object} ctx - Host context.
 */
export function apply(ctx) {
  ctx.effect(() => ctx.tools.register({
    name: 'list_agent_presets',
    description:
      'List every Agent mode (AgentPreset) declared in this profile together with the tools each mode composes, its ' +
      'description, whether it is the default, and the mode this session runs. A mode is chosen before a session\'s ' +
      'first turn; a turn started under a recorded mode fixes it for the session (further selection is refused ' +
      'with agent-preset/locked). This tool is read-only: it cannot change the mode. A different mode means a new ' +
      'task, picked by the user from the session header mode menu or the session-mode picker. The tool is global, ' +
      'so it works even when the session has no other tools.',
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
      const state = currentMode(ctx, exec.agent)
      return { text: `Purpose: ${purpose}\n\n${renderRoster(rows, state)}` }
    },
  }), 'readable-preset: list mode tool')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PRESETS_PATH,
    handler(req, res) {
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
    },
  }), `readable-preset: ${PRESETS_PATH}`)
}
