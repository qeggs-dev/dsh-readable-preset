/**
 * Read the tool names one scope sees, across DSH tool-registry generations.
 *
 * DSH 0.2 exposed `tools.schemas(scope)`; 0.3 removed it (together with
 * `definitions()` and `executable()`) in favour of `tools.getAll(scope)`,
 * which returns the definitions themselves. Both shapes carry `name`, so one
 * projection reads either. Detection is by capability, not by version: a build
 * that still has `schemas` keeps using it, and one that dropped it falls back.
 *
 * @param {object} tools - the tool registry (`ctx.tools`).
 * @param {unknown} scope - the scope key to read.
 * @returns {string[]} the visible tool names, deduplicated and sorted.
 * @throws {Error} when the registry exposes neither reader.
 */
export function scopedToolNames(tools, scope) {
  if (tools === null || typeof tools !== 'object') {
    throw new Error('the tool registry is unavailable')
  }
  let read
  if (typeof tools.schemas === 'function') read = () => tools.schemas(scope)
  else if (typeof tools.getAll === 'function') read = () => tools.getAll(scope)
  else {
    throw new Error(
      'this DSH build exposes neither tools.schemas() nor tools.getAll(), so the tool list cannot be read',
    )
  }
  const listed = read()
  if (!Array.isArray(listed)) return []
  const names = []
  for (const entry of listed) {
    const name = typeof entry === 'string' ? entry : entry?.name
    if (typeof name === 'string' && name.length > 0) names.push(name)
  }
  return [...new Set(names)].sort()
}
