/**
 * Which public AgentPreset switching API the running DSH exposes.
 *
 * DSH up to 0.4.0: `agentPresets.recompose(ctx, id)` — a runtime-only rebind
 * that records nothing and checks no selection lock. DSH 0.4.1 removes it;
 * `agentPresets.select(agent, id)` replaces it, records `agent-preset/selected`
 * in the session log, and refuses with `agent-preset/locked` when a turn is
 * running or a turn has started under the recorded preset.
 *
 * The version-specific call lives here so call sites stay on one code path
 * and the old runtime keeps working until the app is upgraded.
 */

/** `agentPresets.select(agent, id)`: recorded selection (DSH 0.4.1+). */
export const PRESET_API_SELECT = 'select'
/** `agentPresets.recompose(ctx, id)`: runtime-only overlay (DSH <= 0.4.0). */
export const PRESET_API_RECOMPOSE = 'recompose'
/** Neither switching method exists on this registry. */
export const PRESET_API_NONE = 'none'

/**
 * Detect which switching API this build of the preset registry exposes.
 *
 * @param {object | undefined} agentPresets - the Host agentPresets service.
 * @returns {'select' | 'recompose' | 'none'} the API kind.
 */
export function detectPresetApi(agentPresets) {
  if (typeof agentPresets?.select === 'function') return PRESET_API_SELECT
  if (typeof agentPresets?.recompose === 'function') return PRESET_API_RECOMPOSE
  return PRESET_API_NONE
}

/**
 * Read the stable failure code carried by a registry rejection.
 *
 * RemoteError exposes `.code`; tests and plain errors may only carry the code
 * in their message, which the predicates below also accept.
 *
 * @param {unknown} error - a caught value.
 * @returns {string | undefined} the code, when present.
 */
export function presetErrorCode(error) {
  if (error === null || typeof error !== 'object') return undefined
  return typeof error.code === 'string' && error.code.length > 0 ? error.code : undefined
}

/**
 * Whether a preset rejection is the registry's selection lock.
 *
 * @param {unknown} error - a caught value.
 * @returns {boolean} true for agent-preset/locked.
 */
export function isPresetLocked(error) {
  if (presetErrorCode(error) === 'agent-preset/locked') return true
  const message = error instanceof Error ? error.message : String(error ?? '')
  return message.includes('agent-preset/locked')
}

/**
 * Whether a preset rejection is the registry's unknown-preset error.
 *
 * @param {unknown} error - a caught value.
 * @returns {boolean} true for agent-preset/not-found.
 */
export function isPresetNotFound(error) {
  if (presetErrorCode(error) === 'agent-preset/not-found') return true
  const message = error instanceof Error ? error.message : String(error ?? '')
  return message.includes('agent-preset/not-found') || message.startsWith('Unknown agent preset')
}

/**
 * Apply one preset change through whichever public API this DSH exposes.
 *
 * Callers must have validated the target and must have handled `locked`
 * before treating a rejection as transient: on DSH 0.4.1+ it is a permanent
 * property of the session (the recorded preset is fixed after its first turn).
 *
 * @param {object} agentPresets - the Host agentPresets service.
 * @param {object} agent - the target agent (DSH 0.4.1+ select takes the agent).
 * @param {string} id - resolved preset identity.
 * @returns {Promise<'select' | 'recompose'>} which API performed the change.
 */
export async function switchAgentPreset(agentPresets, agent, id) {
  const api = detectPresetApi(agentPresets)
  if (api === PRESET_API_SELECT) {
    await agentPresets.select(agent, id)
    return PRESET_API_SELECT
  }
  if (api === PRESET_API_RECOMPOSE) {
    await agentPresets.recompose(agent.ctx, id)
    return PRESET_API_RECOMPOSE
  }
  throw new Error('This DSH build exposes neither agentPresets.select() nor agentPresets.recompose(); cannot switch an agent preset.')
}
