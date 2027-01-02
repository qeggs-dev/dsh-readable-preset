/**
 * Tools-only capability overlay for one live Agent.
 *
 * The platform's recorded preset owns the system prompt; switching it would
 * replace the persona and tool-guidance prompt sections and lose the cached
 * prompt prefix. This module instead overlays only the tool set of another
 * preset on the Agent's own scope:
 *
 * 1. capture the base (recorded) mode's visible tools and its tool-guidance
 *    prompt section texts;
 * 2. register the target preset's visible tool definitions on the Agent's
 *    scope WITHOUT their `guidance` (so no new system-prompt section appears);
 * 3. restrict the inherited base tools that the target does not offer;
 * 4. re-register the base mode's guidance sections verbatim on the Agent's
 *    scope so hiding/overriding tools cannot retire or rewrite them.
 *
 * The system prompt therefore stays byte-for-byte the base mode's: only the
 * model-facing tool declarations change. The target preset's persona prompt is
 * read separately (from its scope's assembled prompt sections) and appended to
 * the conversation tail by the caller as new context.
 *
 * Both the base and the target must use the native tool root. The programmatic
 * (PTC/PPTC) root exposes `run_code` and binds program tools separately; that
 * root transition is outside what a tool-set overlay can do and is refused.
 *
 * @module @local/dsh-readable-preset/lib/capability
 */

/** System prompt section carrying a preset persona prefix. */
export const PERSONA_PREFIX_SECTION = 'deployment:persona-prefix'
/** System prompt section carrying a preset persona suffix. */
export const PERSONA_SUFFIX_SECTION = 'deployment:persona-suffix'

/** Reserved entry of the programmatic tool root. */
const PROGRAM_ROOT_TOOL = 'run_code'

/**
 * Standalone dynamic guidance sections that are not attached to a tool
 * definition through `guidance` but still change with tool visibility.
 *
 * The built-in CUA plugin registers `computer-use:dsh-cua` on the preset scope
 * with a text provider that switches between the short "call the skill"
 * pointer and the full instructions depending on whether `cua_run_code` /
 * `skill` are visible. Restricting `cua_run_code` in an overlay would make the
 * platform emit a "replaces earlier instructions" system message and change
 * the prompt. Capturing this section like tool guidance and re-mounting its
 * base text keeps the base prompt (and its cached prefix) intact. Absent
 * sections are simply skipped, so profiles without CUA are unaffected.
 */
const STANDALONE_GUIDANCE_SECTIONS = ['computer-use:dsh-cua']

/**
 * Turn a thrown value into a message.
 *
 * @param {unknown} error - the thrown value.
 * @returns {string} its message.
 */
function reasonOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Interpolate `{{variable}}` references the way the prompt renderer does,
 * leaving unknown references untouched.
 *
 * @param {string} text - section text.
 * @param {Record<string, string | undefined>} variables - assembly variables.
 * @returns {string} the interpolated text.
 */
export function interpolate(text, variables) {
  return text.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (match, name) => {
    const value = variables?.[name]
    return typeof value === 'string' && value.length > 0 ? value : match
  })
}

/**
 * Read the persona prefix/suffix of one assembled prompt.
 *
 * @param {object} assembly - result of systemPrompt.assemble().
 * @returns {string} the prefix and suffix joined; empty when absent.
 */
export function readPersonaFromAssembly(assembly) {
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
 * Names of a list of tool definitions.
 *
 * @param {readonly object[]} definitions - tool definitions.
 * @returns {string[]} names in declaration order.
 */
export function toolNamesOf(definitions) {
  return definitions.map((definition) => definition.name)
}

/**
 * The base mode's tool guidance sections, captured before any overlay exists.
 *
 * Guidance is a system-prompt section registered with a tool and rendered only
 * while the viewing scope resolves that exact tool. Capturing the rendered
 * text now lets us keep the section verbatim while tools are overlaid.
 * Standalone dynamic guidance sections (see
 * {@link STANDALONE_GUIDANCE_SECTIONS}) are captured the same way even though
 * no tool definition carries their `guidance`.
 *
 * @param {object} ctx - Host context with the prompt registry.
 * @param {object} assembly - the base scope's assembled prompt.
 * @param {readonly object[]} definitions - the base scope's visible tools.
 * @returns {{ name: string, order?: number, text: string }[]} sections.
 */
export function guidanceSectionsOf(ctx, assembly, definitions) {
  const sections = []
  const seen = new Set()
  for (const definition of definitions) {
    const guidance = definition.guidance
    if (guidance === undefined) continue
    const name = guidance.section ?? `tool:${definition.name}`
    if (seen.has(name)) continue
    const section = assembly.sections.find((entry) => entry.name === name)
    if (section === undefined || typeof section.text !== 'string' || section.text.length === 0) continue
    let order
    try {
      order = typeof ctx.systemPrompt.getSectionOrder === 'function'
        ? ctx.systemPrompt.getSectionOrder(guidance.order)
        : undefined
    } catch {
      order = undefined
    }
    seen.add(name)
    sections.push({
      name,
      ...order === undefined ? {} : { order },
      text: section.text,
    })
  }
  for (const name of STANDALONE_GUIDANCE_SECTIONS) {
    if (seen.has(name)) continue
    const section = assembly.sections.find((entry) => entry.name === name)
    if (section === undefined || typeof section.text !== 'string' || section.text.length === 0) continue
    if (section.state !== undefined && section.state !== 'active') continue
    let order = typeof section.order === 'number' ? section.order : undefined
    if (order === undefined) {
      try {
        order = typeof ctx.systemPrompt.getSectionOrder === 'function'
          ? ctx.systemPrompt.getSectionOrder('TOOL_COMPUTER_USE')
          : undefined
      } catch {
        order = undefined
      }
    }
    seen.add(name)
    sections.push({ name, ...order === undefined ? {} : { order }, text: section.text })
  }
  return sections
}

/**
 * Remove a tool's guidance so registering it does not add a prompt section.
 *
 * @param {object} definition - a ToolDefinition.
 * @returns {object} a shallow copy without `guidance`.
 */
export function stripGuidance(definition) {
  const { guidance: _guidance, ...rest } = definition
  return rest
}

/**
 * Capture the base mode's visible tools and guidance texts.
 *
 * @param {object} ctx - Host context with tools and systemPrompt registries.
 * @param {object} agent - the target agent.
 * @param {string | undefined} baseId - the session's recorded preset id.
 * @returns {Promise<{ presetId: string | undefined, names: string[], guidance: object[] }>} base snapshot.
 */
export async function captureBase(ctx, agent, baseId) {
  const definitions = ctx.tools.getAll(agent)
  // Pass the agent so prompt-variable providers reading `context.agent` (such
  // as the model/provider variables) resolve the same way the agent loop does.
  const assembly = await ctx.systemPrompt.assemble({ agent, session: agent.session, scope: agent })
  return {
    presetId: baseId,
    names: toolNamesOf(definitions),
    guidance: guidanceSectionsOf(ctx, assembly, definitions),
  }
}

/**
 * Prepare the target preset's tool definitions and persona prompt.
 *
 * Preparation is asynchronous and done while the current step is still
 * running; the returned plan is applied synchronously at a step boundary.
 *
 * @param {object} ctx - Host context.
 * @param {object} agent - the target agent.
 * @param {string} targetId - requested preset identity.
 * @param {object} base - snapshot from {@link captureBase}.
 * @returns {Promise<object>} the prepared plan (holds the target scope lease).
 */
export async function prepareCapability(ctx, agent, targetId, base) {
  let resolved
  try {
    resolved = await ctx.agentPresets.resolve(targetId)
  } catch (error) {
    throw new Error(`Unknown agent preset "${targetId}": ${reasonOf(error)}`)
  }
  if (resolved.broken !== undefined) {
    throw new Error(`Agent preset "${targetId}" cannot run: ${resolved.broken}`)
  }
  const id = typeof resolved.id === 'string' && resolved.id.length > 0 ? resolved.id : targetId
  if (base.names.includes(PROGRAM_ROOT_TOOL)) {
    throw new Error(
      'This session uses the programmatic (PTC/PPTC) tool root. The capability overlay cannot change that root: ' +
        'its tools are bound inside programs, not in the direct tool list. Start a new task for that mode.',
    )
  }
  const lease = await ctx.agentPresets.acquireScope(id)
  try {
    const definitions = ctx.tools.getAll(lease.key)
    const names = toolNamesOf(definitions)
    if (names.includes(PROGRAM_ROOT_TOOL)) {
      throw new Error(
        `Agent preset "${id}" uses the programmatic (PTC/PPTC) tool root. The capability overlay only switches ` +
          'direct (native) tool sets; start a new task for this mode.',
      )
    }
    // The target scope's persona may reference {{model}} / {{provider}}; those
    // providers read `context.agent` when no modelSelection is supplied.
    const assembly = await ctx.systemPrompt.assemble({ agent, session: agent.session, scope: lease.key })
    const persona = readPersonaFromAssembly(assembly)
    let document
    try {
      document = await ctx.agentPresets.readDocument(id)
    } catch {
      document = { agentPreset: id, content: '' }
    }
    const targetNames = new Set(names)
    return {
      kind: 'load',
      targetId: id,
      definitions,
      names: targetNames,
      nameList: names,
      persona,
      document,
      base,
      lease,
    }
  } catch (error) {
    try {
      const dispose = lease?.[Symbol.asyncDispose]
      if (typeof dispose === 'function') await dispose.call(lease)
    } catch {
      // The preparation error is the one to report.
    }
    throw error
  }
}

/**
 * Apply a prepared plan synchronously on the Agent's own scope.
 *
 * @param {object} agentCtx - the Agent's Cordis context.
 * @param {object} plan - result of {@link prepareCapability}.
 * @returns {object} applied overlay resources (dispose with {@link disposeCapability}).
 */
export function applyCapability(agentCtx, plan) {
  const toolDisposers = []
  let restrictionDispose
  const shadowDisposers = []
  try {
    for (const definition of plan.definitions) {
      // Keep the base implementation for a name the session already offers: a
      // target definition can depend on services scoped to the target preset
      // (for example the persistent-shell pwsh), which the Agent's base scope
      // lacks. The visible name set still matches the target through the
      // restriction below.
      if (plan.base.names.includes(definition.name)) continue
      toolDisposers.push(agentCtx.tools.register(stripGuidance(definition)))
    }
    const deny = plan.base.names.filter((name) => !plan.names.has(name))
    if (deny.length > 0) restrictionDispose = agentCtx.tools.restrict({ deny })
    for (const guidance of plan.base.guidance) {
      shadowDisposers.push(agentCtx.systemPrompt.section({
        name: guidance.name,
        ...guidance.order === undefined ? {} : { order: guidance.order },
        interpolate: false,
        text: guidance.text,
      }))
    }
    return {
      targetId: plan.targetId,
      lease: plan.lease,
      base: plan.base,
      nameList: plan.nameList,
      persona: plan.persona,
      document: plan.document,
      toolDisposers,
      restrictionDispose,
      shadowDisposers,
    }
  } catch (error) {
    for (const dispose of [...toolDisposers].reverse()) { try { dispose() } catch {} }
    if (restrictionDispose !== undefined) { try { restrictionDispose() } catch {} }
    for (const dispose of [...shadowDisposers].reverse()) { try { dispose() } catch {} }
    throw error
  }
}

/**
 * Remove every tool/restriction/prompt-shadow of one applied overlay and
 * release its target scope lease.
 *
 * @param {object} overlay - result of {@link applyCapability}.
 * @returns {Promise<void> | undefined} lease disposal completion, when any.
 */
export function disposeCapability(overlay) {
  if (overlay === null || overlay === undefined) return undefined
  for (const dispose of [...overlay.toolDisposers ?? []].reverse()) { try { dispose() } catch {} }
  if (overlay.restrictionDispose !== undefined) { try { overlay.restrictionDispose() } catch {} }
  for (const dispose of [...overlay.shadowDisposers ?? []].reverse()) { try { dispose() } catch {} }
  overlay.toolDisposers = []
  overlay.shadowDisposers = []
  overlay.restrictionDispose = undefined
  const lease = overlay.lease
  overlay.lease = undefined
  if (lease !== undefined) {
    try {
      const dispose = lease[Symbol.asyncDispose]
      if (typeof dispose === 'function') return Promise.resolve(dispose.call(lease)).catch(() => {})
    } catch {
      // Best effort: the overlay resources are already gone.
    }
  }
  return undefined
}

/**
 * Release the lease of a prepared plan that was superseded before applying.
 *
 * @param {object} plan - an unapplied plan.
 * @returns {Promise<void> | undefined} lease disposal completion, when any.
 */
export function disposePlan(plan) {
  const lease = plan?.lease
  if (lease === undefined) return undefined
  plan.lease = undefined
  try {
    const dispose = lease[Symbol.asyncDispose]
    if (typeof dispose === 'function') return Promise.resolve(dispose.call(lease)).catch(() => {})
  } catch {
    // Best effort.
  }
  return undefined
}

/**
 * Tools added and removed between the base mode and a plan/target.
 *
 * @param {object} base - base snapshot with `names`.
 * @param {{ nameList: string[] }} target - plan or applied overlay.
 * @returns {{ added: string[], removed: string[] }} sorted differences.
 */
export function capabilityDiff(base, target) {
  const baseSet = new Set(base.names)
  const targetSet = new Set(target.nameList)
  const added = target.nameList.filter((name) => !baseSet.has(name)).sort()
  const removed = base.names.filter((name) => !targetSet.has(name)).sort()
  return { added, removed }
}
