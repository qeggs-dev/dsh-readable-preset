/**
 * Push hub behind the mode switch's live state.
 *
 * The Client used to read `/readable-preset/state` every five seconds because
 * a preset can change without anyone touching the mode switch: the model's
 * `load_agent_preset` / `unload_agent_preset` tools, the platform's own preset
 * selection, and a session being created again all move the same three fields.
 * This hub inverts the direction. A mounted Client holds one Server-Sent Events
 * stream open (the Host route owns that transport), subscribes with a `push`
 * callback and gets a snapshot immediately; after that the Host calls
 * `publish` from lifecycle events. A snapshot is written only when its value
 * changed, so an unrelated `tools/change` burst costs a comparison, not a frame.
 */

/**
 * Coerce a state read into the payload the Client consumes.
 *
 * @param {unknown} value - whatever the state reader returned.
 * @returns {{ ok: true, baseline: string | null, current: string | null, loaded: boolean } | { ok: false, error: string }}
 */
export function normaliseState(value) {
  if (value === null || typeof value !== 'object' || value.ok !== true) {
    const error = value !== null && typeof value === 'object' && typeof value.error === 'string' && value.error.length > 0
      ? value.error
      : 'state was refused'
    return { ok: false, error }
  }
  return {
    ok: true,
    baseline: typeof value.baseline === 'string' ? value.baseline : null,
    current: typeof value.current === 'string' ? value.current : null,
    loaded: value.loaded === true,
    api: typeof value.api === 'string' ? value.api : null,
  }
}

/**
 * Format one snapshot as a Server-Sent Events frame.
 *
 * `JSON.stringify` escapes line breaks, so a payload always stays on one
 * `data:` line and no snapshot can forge an event boundary.
 *
 * @param {object} payload - the frame's JSON payload.
 * @returns {string} one complete SSE frame.
 */
export function stateEventFrame(payload) {
  return `event: state\ndata: ${JSON.stringify(payload)}\n\n`
}

/**
 * Build the per-session push hub.
 *
 * @param {(sessionId: string) => unknown} readState - reads the current state payload for a session.
 * @returns {{ subscribe: (sessionId: string, push: (payload: object) => void) => () => void, publish: (sessionId?: string) => void, subscriberCount: (sessionId?: string) => number }}
 */
export function createStateHub(readState) {
  if (typeof readState !== 'function') throw new TypeError('createStateHub needs a readState(sessionId) function')

  /** One Set of subscribers per session id; deleted when its last subscriber leaves. */
  const channels = new Map()

  /** Read and normalise one session's state; a throwing reader becomes an error payload. */
  function snapshot(sessionId) {
    try {
      return normaliseState(readState(sessionId))
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  /** Push one channel's snapshot to its subscribers when it differs from the last frame. */
  function flush(sessionId) {
    const subscribers = channels.get(sessionId)
    if (subscribers === undefined) return
    const payload = snapshot(sessionId)
    const encoded = JSON.stringify(payload)
    for (const subscriber of [...subscribers]) {
      if (subscriber.last === encoded) continue
      subscriber.last = encoded
      try {
        subscriber.push(payload)
      } catch {
        // A dead response must not break the other subscribers; forget it.
        subscribers.delete(subscriber)
      }
    }
    if (subscribers.size === 0) channels.delete(sessionId)
  }

  return {
    subscribe(sessionId, push) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) throw new TypeError('subscribe needs a session id')
      if (typeof push !== 'function') throw new TypeError('subscribe needs a push(payload) function')
      let subscribers = channels.get(sessionId)
      if (subscribers === undefined) {
        subscribers = new Set()
        channels.set(sessionId, subscribers)
      }
      const subscriber = { push, last: null }
      subscribers.add(subscriber)
      const initial = snapshot(sessionId)
      subscriber.last = JSON.stringify(initial)
      try {
        push(initial)
      } catch (error) {
        subscribers.delete(subscriber)
        if (subscribers.size === 0) channels.delete(sessionId)
        throw error
      }
      let active = true
      return () => {
        if (!active) return
        active = false
        const current = channels.get(sessionId)
        if (current === undefined) return
        current.delete(subscriber)
        if (current.size === 0) channels.delete(sessionId)
      }
    },

    /** Re-read selected sessions (all when omitted) and push only what changed. */
    publish(sessionId) {
      if (sessionId === undefined) {
        for (const id of [...channels.keys()]) flush(id)
        return
      }
      if (typeof sessionId !== 'string' || sessionId.length === 0) return
      flush(sessionId)
    },

    /** Number of live subscriptions, optionally for one session. */
    subscriberCount(sessionId) {
      if (sessionId !== undefined) return channels.get(sessionId)?.size ?? 0
      let total = 0
      for (const subscribers of channels.values()) total += subscribers.size
      return total
    },
  }
}
