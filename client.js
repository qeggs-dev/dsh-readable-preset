/**
 * `@local/dsh-readable-preset` — Client half.
 *
 * One compact mode switch beside the session header's preset label: a `+`
 * button opens the roster, and the preset loaded at runtime shows as a tinted
 * pill to its right. Selecting a preset and pressing the pill call the same
 * Host operations the model's tools call, so both paths agree.
 *
 * The header label keeps reporting the preset the session records; this
 * control reports the composition the session is running now. Loadedness is
 * pushed: a mounted control holds one Server-Sent Events stream open, and the
 * Host sends a fresh snapshot whenever a lifecycle event could have changed
 * it (the model's tool, a platform selection, a re-created session). The Host
 * owns the only truth; the stream just carries it here.
 *
 * The panel is portalled out of the clipped title cluster and styled with a
 * plugin-scoped stylesheet (hover, focus, entry animation), so it looks like a
 * shipped menu rather than a stack of inline styles.
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-readable-preset',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /**
     * Render the roster into the page instead of into the header.
     *
     * The session header sits inside the title cluster, which is clipped
     * (`overflow: clip`) and masked with a horizontal fade so a long title can
     * fade out. A fixed-position panel rendered in place is clipped by that
     * cluster to a sliver under the button — it looks empty while it is in fact
     * fully painted. The platform seeds ReactDOM for every Client half (shipped
     * overlays portal the same way), so the panel is portalled to the body,
     * outside the clipped subtree. A missing seed degrades to in-place.
     */
    let createPortal = null
    try {
      const reactDom = require('react-dom')
      if (typeof reactDom?.createPortal === 'function') createPortal = reactDom.createPortal
    } catch {
      createPortal = null
    }

    /** Dictionary namespace owned by this plugin. */
    const NS = 'readable-preset'

    /** Host endpoints registered by the package's `index.js`. */
    const TOKEN_PATH = '/readable-preset/token'
    const STATE_PATH = '/readable-preset/state'
    const PRESETS_PATH = '/readable-preset/presets'
    const APPLY_PATH = '/readable-preset/apply'

    /** The Host pushes live state over this Server-Sent Events stream. */
    const EVENTS_PATH = '/readable-preset/events'
    /** Reconnect delay after a stream the browser gave up on (readyState CLOSED). */
    const STATE_RETRY_MS = 3000
    /** How long a roster read is reused before opening the menu refreshes it. */
    const ROSTER_TTL_MS = 30000
    /** Panel width, shared by the anchor math and the panel. */
    const MENU_WIDTH = 360
    /** Tallest the panel may grow before the list scrolls. */
    const MENU_MAX_HEIGHT = 420
    /** No Host read may hang the panel: past this it fails with a retry. */
    const REQUEST_TIMEOUT_MS = 15000
    /** Clicks within this window collapse into one change (the last one wins). */
    const CLICK_COALESCE_MS = 120

    /** Plugin-scoped stylesheet; replaced with the real rules below. */
    const PANEL_CSS = `
      .drp-root { display: inline-flex; align-items: center; gap: 6px; flex: none; }

      .drp-add {
        display: inline-flex; align-items: center; justify-content: center;
        width: 22px; height: 22px; padding: 0; border: 0; border-radius: 7px;
        background: var(--dsw-alias-fill-tsp-secondary, rgba(127, 127, 127, 0.10));
        color: var(--dsw-alias-label-tertiary);
        cursor: pointer; font: inherit; flex: none;
        transition: background 140ms ease, color 140ms ease, transform 140ms ease, box-shadow 140ms ease;
      }
      .drp-add:hover {
        background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.16));
        color: var(--dsw-alias-label-secondary);
      }
      .drp-add:active { transform: scale(0.94); }
      .drp-add[data-open="true"] {
        background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.16));
        color: var(--dsw-alias-label-primary);
        box-shadow: inset 0 0 0 1px var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.28));
      }
      .drp-add:focus-visible {
        outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4d7cff));
        outline-offset: 1px;
      }

      .drp-chip {
        display: inline-flex; align-items: center; gap: 6px;
        height: 22px; max-width: 148px; padding: 0 6px 0 3px;
        border: 0; border-radius: 7px;
        background: var(--drp-tint-weak);
        color: var(--dsw-alias-label-secondary);
        font: inherit; font-size: 11.5px; font-weight: 500; line-height: 1;
        cursor: pointer; flex: none;
        transition: background 140ms ease, transform 140ms ease;
      }
      .drp-chip:hover { background: var(--drp-tint-soft); }
      .drp-chip:active { transform: scale(0.97); }
      .drp-chip:focus-visible {
        outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4d7cff));
        outline-offset: 1px;
      }
      .drp-chip-glyph {
        flex: none; display: grid; place-items: center;
        width: 16px; height: 16px; border-radius: 5px;
        background: var(--drp-tint-soft);
        color: var(--drp-tint);
        font-size: 9.5px; font-weight: 700;
      }
      .drp-chip-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .drp-chip-x {
        flex: none; display: grid; place-items: center;
        color: var(--dsw-alias-label-tertiary); opacity: 0.55;
        transition: opacity 140ms ease, color 140ms ease;
      }
      .drp-chip:hover .drp-chip-x { opacity: 1; color: var(--dsw-alias-label-secondary); }

      .drp-panel {
        position: fixed; z-index: 1100; box-sizing: border-box;
        display: flex; flex-direction: column; gap: 2px;
        width: 360px; padding: 8px;
        border: 0; border-radius: 16px;
        background: var(--dsw-specific-menu, rgba(252, 253, 254, 0.72));
        backdrop-filter: var(--dsw-menu-backdrop-filter, blur(40px) saturate(150%));
        -webkit-backdrop-filter: var(--dsw-menu-backdrop-filter, blur(40px) saturate(150%));
        box-shadow: var(--dsw-elevation-panel, 0 0 0 0.5px rgba(127, 127, 127, 0.25), 0 18px 48px rgba(0, 0, 0, 0.18));
        color: var(--dsw-alias-label-secondary);
        font-size: 12px; line-height: 1.45;
        animation: drp-pop 160ms cubic-bezier(0.2, 0.8, 0.2, 1);
        transform-origin: top left;
      }
      @keyframes drp-pop {
        from { opacity: 0; transform: translateY(-6px) scale(0.985); }
        to { opacity: 1; transform: none; }
      }
      @media (prefers-reduced-motion: reduce) { .drp-panel { animation: none; } }

      .drp-head { display: flex; align-items: center; gap: 8px; padding: 4px 8px 2px; }
      .drp-head-icon { color: var(--dsw-alias-label-tertiary); display: grid; place-items: center; }
      .drp-title { font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-primary); }
      .drp-count { font-size: 11px; color: var(--dsw-alias-label-tertiary); }
      .drp-hint { padding: 0 8px 6px; font-size: 11px; color: var(--dsw-alias-label-tertiary); }
      .drp-unload {
        margin-left: auto; flex: none;
        display: inline-flex; align-items: center; gap: 4px;
        padding: 2px 8px; border: 0; border-radius: 7px;
        background: var(--dsw-alias-fill-tsp-secondary, rgba(127, 127, 127, 0.10));
        color: var(--dsw-alias-label-secondary);
        font: inherit; font-size: 11px; cursor: pointer;
        transition: background 140ms ease, color 140ms ease;
      }
      .drp-unload:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.16)); color: var(--dsw-alias-label-primary); }
      .drp-unload:focus-visible {
        outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4d7cff));
        outline-offset: 1px;
      }

      .drp-list { display: flex; flex-direction: column; gap: 1px; overflow-y: auto; overscroll-behavior: contain; padding: 0 2px 2px; }
      .drp-item {
        display: flex; align-items: center; gap: 10px; width: 100%;
        box-sizing: border-box; padding: 7px 8px; border: 0; border-radius: 10px;
        background: transparent; color: inherit; font: inherit; text-align: left;
        cursor: pointer;
        transition: background 120ms ease;
      }
      .drp-item:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.10)); }
      .drp-item[data-active="true"] { background: var(--drp-row-tint); }
      .drp-item[data-active="true"]:hover { background: var(--drp-tint-soft); }
      .drp-item:disabled { cursor: default; opacity: 0.55; }
      .drp-item:focus-visible {
        outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4d7cff));
        outline-offset: -2px;
      }

      .drp-glyph {
        flex: none; display: grid; place-items: center;
        width: 28px; height: 28px; border-radius: 9px;
        background: var(--drp-tint-weak); color: var(--drp-tint);
        box-shadow: inset 0 0 0 1px var(--drp-tint-line);
        font-size: 12px; font-weight: 700;
      }
      .drp-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
      .drp-name-row { display: flex; align-items: center; gap: 6px; min-width: 0; }
      .drp-name { font-size: 12.5px; font-weight: 550; color: var(--dsw-alias-label-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .drp-desc { font-size: 11px; color: var(--dsw-alias-label-tertiary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .drp-meta { flex: none; display: flex; align-items: center; gap: 6px; }
      .drp-pill {
        display: inline-flex; align-items: center;
        padding: 1px 6px; border-radius: 999px;
        background: var(--dsw-alias-fill-tsp-secondary, rgba(127, 127, 127, 0.10));
        color: var(--dsw-alias-label-tertiary);
        font-size: 10.5px; font-weight: 500; white-space: nowrap; font-variant-numeric: tabular-nums;
      }
      .drp-pill[data-kind="active"] { background: var(--drp-tint-weak); color: var(--drp-tint); }
      .drp-check { display: grid; place-items: center; color: var(--drp-tint); }
      .drp-state { padding: 10px 8px; color: var(--dsw-alias-label-tertiary); }
      .drp-error { display: flex; align-items: center; gap: 8px; padding: 8px; color: var(--dsw-alias-state-error-primary, #d9534f); }
      .drp-retry {
        flex: none; padding: 2px 8px; border: 0; border-radius: 7px;
        background: var(--dsw-alias-fill-tsp-secondary, rgba(127, 127, 127, 0.10));
        color: var(--dsw-alias-label-secondary); font: inherit; font-size: 11px; cursor: pointer;
      }
    `

    /** Session whose roster panel is open; survives an entry remount. */
    let openSession = ''

    const zh = {
      open: '加载一个模式的能力到当前会话',
      close: '收起模式列表',
      menuTitle: '模式',
      count: '{count} 个模式',
      menuHint: '能力在轮次边界切换；系统提示词不变，persona 追加到会话尾部。',
      menuHintLoaded: '能力已覆盖：系统提示词未改，persona 已追加到会话尾部。',
      menuHintPending: '已排程：在下一个轮次边界生效。',
      recordedTag: '会话模式',
      pendingTag: '待生效',
      namePtc: '智能体模式',
      nameChat: '聊天模式',
      nameStandard: '传统模式',
      nameMinimal: '极简模式',
      empty: '这个配置里没有可用的模式',
      loading: '加载中…',
      unload: '卸载',
      unloadTitle: '卸载能力覆盖，回到会话记录的模式',
      loadedTag: '已加载',
      defaultTag: '默认',
      tools: '{count} 个工具',
      noTools: '没有工具',
      broken: '不可用',
      failed: '切换失败：{reason}',
      unavailable: '这个会话没有加载到宿主进程里',
      clickToUnload: '已加载：{name}（点击卸载）',
      applying: '正在切换…',
      retry: '重试',
    }
    const en = {
      open: 'Load a mode\'s capabilities into this session',
      close: 'Hide the mode list',
      menuTitle: 'Modes',
      count: '{count} modes',
      menuHint: 'Capabilities switch at turn boundaries; the system prompt stays; the persona joins the conversation tail.',
      menuHintLoaded: 'Capabilities overlaid: system prompt untouched, persona appended to the tail.',
      menuHintPending: 'Scheduled: takes effect at the next turn boundary.',
      recordedTag: 'session mode',
      pendingTag: 'pending',
      namePtc: 'Agent Mode',
      nameChat: 'Chat mode',
      nameStandard: 'Legacy mode',
      nameMinimal: 'Minimal mode',
      empty: 'This composition declares no usable presets',
      loading: 'Loading…',
      unload: 'Unload',
      unloadTitle: 'Unload the capability overlay and go back to the session mode',
      loadedTag: 'loaded',
      defaultTag: 'default',
      tools: '{count} tools',
      noTools: 'no tools',
      broken: 'unavailable',
      failed: 'Switch failed: {reason}',
      unavailable: 'This session is not loaded in the Host process',
      clickToUnload: 'Loaded: {name} (click to unload)',
      applying: 'Switching…',
      retry: 'Retry',
    }

    /**
     * One preset's identity colour, stable across renders.
     *
     * @param {string} id - preset identity.
     * @returns {string} a CSS colour for the glyph.
     */
    const PALETTE = ['#6b8afd', '#e2703a', '#2fa87a', '#b05ad0', '#d1a021', '#3aa8c9']
    function tintOf(id) {
      let hash = 0
      for (let index = 0; index < id.length; index += 1) hash = (hash * 31 + id.charCodeAt(index)) >>> 0
      return PALETTE[hash % PALETTE.length]
    }

    /**
     * Readable display name for a mode row: localized names for the shipped
     * modes, the declaration's own name for a custom mode, or empty when the
     * name is just the id again.
     *
     * @param {object} row - roster row.
     * @param {(key: string) => string} t - locale binder.
     * @returns {string} the display name, possibly empty.
     */
    function modeDisplayName(row, t) {
      const builtin = { ptc: 'namePtc', chat: 'nameChat', standard: 'nameStandard', minimal: 'nameMinimal' }[row.id]
      if (builtin !== undefined) return t(builtin)
      if (typeof row.name === 'string' && row.name.length > 0 && row.name !== row.id) return row.name
      return ''
    }

    /**
     * The menu label for a preset: `id（readable name）` when a readable name
     * exists, otherwise the id.
     *
     * @param {object} row - roster row.
     * @param {(key: string) => string} t - locale binder.
     * @returns {string} the label.
     */
    function modeLabel(row, t) {
      const name = modeDisplayName(row, t)
      return name.length > 0 ? `${row.id}（${name}）` : row.id
    }

    /**
     * Per-row custom properties derived from one identity colour.
     *
     * @param {string} tint - the row's identity colour.
     * @returns {object} inline style with the tint variables.
     */
    function tintVars(tint) {
      return {
        '--drp-tint': tint,
        '--drp-tint-weak': 'color-mix(in srgb, ' + tint + ' 14%, transparent)',
        '--drp-tint-soft': 'color-mix(in srgb, ' + tint + ' 24%, transparent)',
        '--drp-tint-line': 'color-mix(in srgb, ' + tint + ' 36%, transparent)',
        '--drp-row-tint': 'color-mix(in srgb, ' + tint + ' 10%, transparent)',
      }
    }

    /** The first visible character of a name, used as its mode glyph. */
    function glyphOf(name, fallback) {
      const text = typeof name === 'string' && name.length > 0
        ? name
        : typeof fallback === 'string' && fallback.length > 0 ? fallback : '?'
      const characters = Array.from(text)
      return characters.length > 0 ? characters[0].toUpperCase() : '?'
    }

    /** A request signal that fails instead of hanging. */
    function requestSignal() {
      try {
        return typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(REQUEST_TIMEOUT_MS) : undefined
      } catch {
        return undefined
      }
    }

    /** Read the Host's one-time token for write calls. */
    async function fetchToken() {
      const response = await fetch(TOKEN_PATH, { cache: 'no-store', signal: requestSignal() })
      if (!response.ok) throw new Error('token request failed (' + response.status + ')')
      const payload = await response.json()
      if (typeof payload?.token !== 'string' || payload.token.length === 0) {
        throw new Error('token response is malformed')
      }
      return payload.token
    }

    /** Read the cheap live state for one session. */
    async function fetchState(sessionId) {
      const response = await fetch(STATE_PATH + '?sessionId=' + encodeURIComponent(sessionId), {
        cache: 'no-store',
        signal: requestSignal(),
      })
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error('state request failed (' + response.status + ')')
      if (payload?.ok !== true) throw new Error(typeof payload?.error === 'string' ? payload.error : 'state was refused')
      return payload
    }

    /** Read the preset roster. */
    async function fetchRoster() {
      const response = await fetch(PRESETS_PATH, { cache: 'no-store', signal: requestSignal() })
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error('roster request failed (' + response.status + ')')
      if (payload?.ok !== true) throw new Error(typeof payload?.error === 'string' ? payload.error : 'roster was refused')
      return Array.isArray(payload.presets) ? payload.presets : []
    }

    /** Load or unload one mode through the Host. */
    async function applyMode(sessionId, action, id) {
      const token = await fetchToken()
      const response = await fetch(APPLY_PATH, {
        method: 'POST',
        signal: requestSignal(),
        headers: {
          'content-type': 'application/json',
          'x-dsh-readable-preset': token,
        },
        body: JSON.stringify({ sessionId, action, ...(action === 'load' ? { id } : {}) }),
      })
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error('switch request failed (' + response.status + ')')
      if (payload?.ok !== true) throw new Error(typeof payload?.error === 'string' ? payload.error : 'switch was refused')
      return payload
    }

    /** A plus mark: "add a mode". */
    function PlusGlyph() {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: 12, height: 12, 'aria-hidden': true, style: { display: 'block' } },
        h('path', {
          d: 'M8 3.4v9.2M3.4 8h9.2',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
        }),
      )
    }

    /** A small cross: the click-to-unload affordance on the pill. */
    function CloseGlyph() {
      return h(
        'svg',
        { viewBox: '0 0 8 8', width: 7, height: 7, 'aria-hidden': true, style: { display: 'block' } },
        h('path', {
          d: 'M1.4 1.4l5.2 5.2M6.6 1.4L1.4 6.6',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.3,
          strokeLinecap: 'round',
        }),
      )
    }

    /** A check mark: the active row's selection state. */
    function CheckGlyph() {
      return h(
        'svg',
        { viewBox: '0 0 12 12', width: 12, height: 12, 'aria-hidden': true, style: { display: 'block' } },
        h('path', {
          d: 'M2.4 6.3L4.9 8.8 9.7 3.6',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )
    }

    /** A stroke-square "mode document" mark, used at the menu head. */
    function ModeGlyph() {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: 13, height: 13, 'aria-hidden': true, style: { display: 'block' } },
        h('rect', {
          x: 2.4, y: 2.4, width: 11.2, height: 11.2, rx: 3,
          fill: 'none', stroke: 'currentColor', strokeWidth: 1.3,
        }),
        h('path', { d: 'M5.4 6.2h5.2M5.4 8.6h5.2M5.4 11h3', fill: 'none', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round' }),
      )
    }

    /**
     * The mode switch.
     *
     * @param {{ sessionId?: string, t?: (key: string, params?: object) => string }} props - slot props.
     */
    function PresetModes(props) {
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
      const t = typeof props.t === 'function' ? props.t : (key) => key
      const rootRef = React.useRef(null)
      const buttonRef = React.useRef(null)
      const menuRef = React.useRef(null)
      const itemRefs = React.useRef([])
      // Hooks must stay unconditional: these used to sit after the early
      // returns below, so a /state hiccup that flipped `unavailable` changed the
      // hook count and made React throw on the next render ("Rendered more hooks
      // than during the previous render") — which blanked this slot entry.
      const pendingRef = React.useRef(null)
      const drainingRef = React.useRef(false)
      const timerRef = React.useRef(null)

      const [live, setLive] = React.useState({ status: 'idle', baseline: null, current: null, loaded: false, pending: null, error: null, api: null })
      const [roster, setRoster] = React.useState({ status: 'idle', rows: [], at: 0, error: null })
      const [open, setOpen] = React.useState(() => openSession !== '' && openSession === sessionId)
      const [box, setBox] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [failure, setFailure] = React.useState(null)
      const [focusIndex, setFocusIndex] = React.useState(-1)

      const acceptState = React.useCallback((payload) => {
        if (payload?.ok === true) {
          setLive({
            status: 'ready',
            baseline: typeof payload.baseline === 'string' ? payload.baseline : null,
            current: typeof payload.current === 'string' ? payload.current : null,
            loaded: payload.loaded === true,
            pending: typeof payload.pending === 'string' ? payload.pending : null,
            error: null,
            api: typeof payload.api === 'string' ? payload.api : null,
          })
          return
        }
        setLive({
          status: 'unavailable',
          baseline: null,
          current: null,
          loaded: false,
          pending: null,
          error: typeof payload?.error === 'string' ? payload.error : 'state was refused',
          api: null,
        })
      }, [])

      // Live state is pushed: the Host sends a snapshot when the stream opens
      // and another whenever a lifecycle event could have changed it (a load
      // from the model's tool, a platform preset selection, a re-created
      // session). No interval is needed. A dropped stream is retried by the
      // browser, and every reconnect starts with a fresh snapshot.
      React.useEffect(() => {
        if (sessionId.length === 0) return undefined
        const streamUrl = EVENTS_PATH + '?sessionId=' + encodeURIComponent(sessionId)

        if (typeof window.EventSource === 'function') {
          let source = null
          let retry = null
          const connect = () => {
            retry = null
            source = new window.EventSource(streamUrl)
            source.addEventListener('state', (event) => {
              if (typeof event.data !== 'string') return
              let payload
              try {
                payload = JSON.parse(event.data)
              } catch {
                return
              }
              acceptState(payload)
            })
            source.onerror = () => {
              // While CONNECTING the browser retries on its own. A CLOSED
              // stream will not, so reconnect from here — never by polling.
              if (source === null || source.readyState !== 2) return
              source.close()
              source = null
              retry = window.setTimeout(connect, STATE_RETRY_MS)
            }
          }
          connect()
          return () => {
            if (retry !== null) window.clearTimeout(retry)
            if (source !== null) source.close()
            source = null
          }
        }

        // Last resort for a page without EventSource: one read on mount and one
        // more when the tab becomes visible again. Still no interval.
        let active = true
        const refresh = () => fetchState(sessionId).then(
          (payload) => { if (active) acceptState(payload) },
          (error) => {
            if (!active) return
            setLive({
              status: 'unavailable',
              baseline: null,
              current: null,
              loaded: false,
              pending: null,
              error: error instanceof Error ? error.message : String(error),
            })
          },
        )
        refresh()
        const onVisible = () => { if (document.visibilityState === 'visible') refresh() }
        document.addEventListener('visibilitychange', onVisible)
        window.addEventListener('focus', onVisible)
        return () => {
          active = false
          document.removeEventListener('visibilitychange', onVisible)
          window.removeEventListener('focus', onVisible)
        }
      }, [sessionId, acceptState])

      const refreshRoster = React.useCallback(() => {
        setRoster((previous) => ({ ...previous, status: 'loading' }))
        return fetchRoster().then(
          (rows) => setRoster({ status: 'ready', rows, at: Date.now(), error: null }),
          (error) => setRoster({ status: 'error', rows: [], at: Date.now(), error: error instanceof Error ? error.message : String(error) }),
        )
      }, [])

      /** Anchor the panel to the button, flipping above when the viewport is short. */
      const place = React.useCallback(() => {
        const rect = buttonRef.current === null ? null : buttonRef.current.getBoundingClientRect()
        if (rect === null) {
          setBox({ left: 8, top: 8, maxHeight: MENU_MAX_HEIGHT })
          return
        }
        const left = Math.max(8, Math.min(rect.left, window.innerWidth - MENU_WIDTH - 8))
        const below = window.innerHeight - rect.bottom - 12
        const above = rect.top - 12
        const maxHeight = Math.max(120, Math.min(MENU_MAX_HEIGHT, Math.max(below, above)))
        setBox(below >= above
          ? { left, top: rect.bottom + 6, maxHeight }
          : { left, top: Math.max(8, rect.top - 6 - maxHeight), maxHeight })
      }, [])

      /** Close the panel and forget that it was open. */
      const hide = React.useCallback(() => {
        openSession = ''
        setOpen(false)
      }, [])

      // Keep the panel anchored while the page moves under it: the chat scrolls
      // on every tool call, and a menu that dismisses on that scroll is unusable.
      // Only a button that left the viewport closes it.
      React.useEffect(() => {
        if (!open) return undefined
        const onPointerDown = (event) => {
          if (rootRef.current !== null && rootRef.current.contains(event.target)) return
          // The panel is portalled out of the header, so it is not under root.
          if (menuRef.current !== null && menuRef.current.contains(event.target)) return
          hide()
        }
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return
          hide()
          if (buttonRef.current !== null && typeof buttonRef.current.focus === 'function') buttonRef.current.focus()
        }
        const onViewportChange = () => {
          const rect = buttonRef.current === null ? null : buttonRef.current.getBoundingClientRect()
          if (rect === null || rect.bottom < 0 || rect.top > window.innerHeight) {
            hide()
            return
          }
          place()
        }
        const onScroll = (event) => {
          // Scrolling the roster itself must not move or dismiss it.
          if (menuRef.current !== null && event.target instanceof Node && menuRef.current.contains(event.target)) return
          onViewportChange()
        }
        document.addEventListener('mousedown', onPointerDown)
        document.addEventListener('keydown', onKeyDown)
        window.addEventListener('resize', onViewportChange)
        window.addEventListener('scroll', onScroll, true)
        return () => {
          document.removeEventListener('mousedown', onPointerDown)
          document.removeEventListener('keydown', onKeyDown)
          window.removeEventListener('resize', onViewportChange)
          window.removeEventListener('scroll', onScroll, true)
        }
      }, [open, hide, place])

      // A remounted entry reopens the panel it was showing, anchored again.
      React.useEffect(() => {
        if (open && box === null) place()
      }, [open, box, place])

      const rows = roster.rows
      const current = live.current ?? ''
      const activeIndex = rows.findIndex((row) => row.id === current)

      React.useEffect(() => {
        if (!open) {
          setFocusIndex(-1)
          return
        }
        if (rows.length === 0) return
        setFocusIndex((previous) => (previous >= 0 && previous < rows.length ? previous : (activeIndex >= 0 ? activeIndex : 0)))
      }, [open, roster.status, rows.length, activeIndex])

      React.useEffect(() => {
        if (!open || focusIndex < 0) return
        const node = itemRefs.current[focusIndex]
        if (node !== undefined && node !== null && typeof node.focus === 'function') node.focus()
      }, [open, focusIndex, rows.length])

      React.useEffect(() => () => {
        if (timerRef.current !== null) clearTimeout(timerRef.current)
      }, [])

      if (sessionId.length === 0) return null
      if (live.status === 'unavailable') return null

      const loadedRow = rows.find((row) => row.id === current)
      const loadedName = loadedRow === undefined ? current : modeLabel(loadedRow, t)

      const toggle = () => {
        if (open) {
          hide()
          return
        }
        place()
        openSession = sessionId
        setFailure(null)
        setOpen(true)
        if (roster.status !== 'ready' || Date.now() - roster.at > ROSTER_TTL_MS) void refreshRoster()
      }

      // Rapid changes coalesce to the newest one: a click made while a change is
      // in flight replaces whatever was pending, and clicks inside one window
      // collapse into a single request, so the session ends on the last mode
      // picked instead of replaying every intermediate one.
      const applyOne = async (next) => {
        try {
          const payload = await applyMode(sessionId, next.action, next.id)
          setLive({
            status: 'ready',
            baseline: typeof payload.baseline === 'string' ? payload.baseline : null,
            current: typeof payload.current === 'string' ? payload.current : null,
            loaded: payload.loaded === true,
            pending: typeof payload.pending === 'string' ? payload.pending : null,
            error: null,
            api: typeof payload.api === 'string' ? payload.api : null,
          })
        } catch (error) {
          setFailure(error instanceof Error ? error.message : String(error))
        }
      }

      const drain = async () => {
        if (drainingRef.current) return
        drainingRef.current = true
        setBusy(true)
        try {
          while (pendingRef.current !== null) {
            const next = pendingRef.current
            pendingRef.current = null
            await applyOne(next)
          }
        } finally {
          drainingRef.current = false
          setBusy(false)
          hide()
        }
      }

      /** Remember the newest change and send it once the click burst settles. */
      const run = (action, id) => {
        setFailure(null)
        pendingRef.current = { action, id }
        if (timerRef.current !== null) clearTimeout(timerRef.current)
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null
          void drain()
        }, CLICK_COALESCE_MS)
      }

      const onPanelKeyDown = (event) => {
        if (rows.length === 0) return
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return
        event.preventDefault()
        setFocusIndex((previous) => {
          const base = previous < 0 ? 0 : previous
          if (event.key === 'Home') return 0
          if (event.key === 'End') return rows.length - 1
          if (event.key === 'ArrowDown') return Math.min(rows.length - 1, base + 1)
          return Math.max(0, base - 1)
        })
      }

      const style = h('style', { 'data-drp': '' }, PANEL_CSS)

      const addButton = h(
        'button',
        {
          type: 'button',
          ref: buttonRef,
          className: 'drp-add',
          'data-open': open ? 'true' : 'false',
          title: open ? undefined : t('open'),
          'aria-label': t('open'),
          'aria-haspopup': 'menu',
          'aria-expanded': open ? 'true' : 'false',
          onClick: toggle,
        },
        h(PlusGlyph),
      )

      const chip = live.loaded && current.length > 0
        ? h(
          'button',
          {
            type: 'button',
            className: 'drp-chip',
            style: tintVars(tintOf(current)),
            title: t('clickToUnload', { name: loadedName }),
            'aria-label': t('clickToUnload', { name: loadedName }),
            onClick: () => run('unload'),
          },
          h('span', { className: 'drp-chip-glyph' }, glyphOf(loadedName, current)),
          h('span', { className: 'drp-chip-name' }, loadedName),
          h('span', { className: 'drp-chip-x' }, h(CloseGlyph)),
        )
        : null

      const rowNodes = rows.map((row, index) => {
        const active = row.id === current
        const showLoaded = active && live.loaded
        const isRecordedRow = row.id === live.baseline
        const isPendingRow = live.pending === row.id
        const broken = row.broken !== undefined
        const detail = broken
          ? t('broken') + ': ' + String(row.broken).replace(/\n/g, ' ')
          : typeof row.description === 'string' ? row.description : ''
        return h(
          'button',
          {
            key: row.id,
            type: 'button',
            role: 'menuitemradio',
            'aria-checked': active ? 'true' : 'false',
            'data-active': active ? 'true' : 'false',
            className: 'drp-item',
            style: tintVars(tintOf(row.id)),
            disabled: broken,
            title: typeof row.description === 'string' && row.description.length > 0 ? row.description : row.name,
            ref: (node) => { itemRefs.current[index] = node },
            onClick: () => run('load', row.id),
          },
          h('span', { className: 'drp-glyph' }, glyphOf(row.name, row.id)),
          h(
            'span',
            { className: 'drp-body' },
            h(
              'span',
              { className: 'drp-name-row' },
              h('span', { className: 'drp-name' }, modeLabel(row, t)),
              showLoaded ? h('span', { className: 'drp-pill', 'data-kind': 'active' }, t('loadedTag')) : null,
              isRecordedRow && !showLoaded ? h('span', { className: 'drp-pill' }, t('recordedTag')) : null,
              isPendingRow ? h('span', { className: 'drp-pill' }, t('pendingTag')) : null,
              row.isDefault ? h('span', { className: 'drp-pill' }, t('defaultTag')) : null,
            ),
            detail.length > 0 ? h('span', { className: 'drp-desc' }, detail) : null,
          ),
          h(
            'span',
            { className: 'drp-meta' },
            broken ? null : h('span', { className: 'drp-pill' }, String(row.toolCount)),
            active ? h('span', { className: 'drp-check' }, h(CheckGlyph)) : null,
          ),
        )
      })

      const body = roster.status === 'loading' || roster.status === 'idle'
        ? h('div', { className: 'drp-state' }, t('loading'))
        : roster.status === 'error'
          ? h(
            'div',
            { className: 'drp-error' },
            h('span', { style: { minWidth: 0, flex: '1' } }, roster.error),
            h('button', { type: 'button', className: 'drp-retry', onClick: () => void refreshRoster() }, t('retry')),
          )
          : rows.length === 0
            ? h('div', { className: 'drp-state' }, t('empty'))
            : h(
              'div',
              { className: 'drp-list', style: { maxHeight: box === null ? 300 : Math.max(140, box.maxHeight - 104) } },
              rowNodes,
            )

      const menu = open
        ? h(
          'div',
          {
            role: 'menu',
            ref: menuRef,
            className: 'drp-panel',
            'aria-label': t('menuTitle'),
            // Shipped menus tag their surface so the dark theme can pick the
            // matching hairline colour for the elevation stroke.
            'data-menu-material': '',
            onKeyDown: onPanelKeyDown,
            style: {
              left: box === null ? 8 : box.left,
              top: box === null ? 8 : box.top,
              width: MENU_WIDTH,
              maxHeight: box === null ? MENU_MAX_HEIGHT : box.maxHeight,
            },
          },
          h(
            'div',
            { className: 'drp-head' },
            h('span', { className: 'drp-head-icon' }, h(ModeGlyph)),
            h('span', { className: 'drp-title' }, t('menuTitle')),
            h('span', { className: 'drp-count' }, roster.status === 'ready' ? t('count', { count: rows.length }) : ''),
            live.loaded
              ? h(
                'button',
                { type: 'button', className: 'drp-unload', title: t('unloadTitle'), onClick: () => run('unload') },
                t('unload'),
              )
              : null,
          ),
        h('div', { className: 'drp-hint' }, busy
          ? t('applying')
          : typeof live.pending === 'string' ? t('menuHintPending') : live.loaded ? t('menuHintLoaded') : t('menuHint')),
          failure === null
            ? null
            : h('div', { className: 'drp-error', style: { padding: '4px 8px 8px' } }, t('failed', { reason: failure })),
          body,
        )
        : null

      // Portal the panel out of the clipped header subtree; without the seed,
      // fall back to rendering in place (still correct on unclipped hosts).
      const overlay = menu === null || createPortal === null ? menu : createPortal(menu, document.body)

      return h(
        'span',
        { ref: rootRef, className: 'drp-root' },
        style,
        addButton,
        chip,
        overlay,
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'readable-preset: locale')
        const t = ctx.locale.bind(NS)

        ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
          name: 'conversation.session.header.actions',
          id: 'readable-preset',
          order: -9,
          locale: NS,
        }, (props) => h(PresetModes, { ...props, t })))
      },
    }
  },
})
