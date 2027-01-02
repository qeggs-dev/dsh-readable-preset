/**
 * `@local/dsh-readable-preset` — Client half (session-mode edition).
 *
 * DSH 0.4.1 turns an AgentPreset into a session mode: the choice is recorded
 * in the session log and a turn started under the recorded mode fixes it for
 * the rest of the session. The platform's own mode picker covers the offered
 * modes; this client adds a header control that also lists the declared modes
 * hidden from that picker (with tool counts) and, in the new paradigm, treats
 * "a different mode" as a new task:
 *
 * - While the session is still selectable (`agentPresetSelectable === true`),
 *   picking a mode applies it to this session through the platform's own
 *   `agentPresets.select` Remote.
 * - Once the session's mode is fixed (`started`), picking a mode starts a new
 *   task with that mode through `uiWorkspace.startSession({ agentPreset })`.
 *
 * Nothing is polled: the session summary (recorded mode + selectability) comes
 * from the platform's session store, and the roster is a read-only GET from
 * the Host half when the menu opens. There is no runtime overlay, no chip, and
 * no writable Host channel owned by this plugin.
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-readable-preset',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Portal the panel out of the clipped header subtree when ReactDOM is seeded. */
    let createPortal = null
    try {
      const reactDom = require('react-dom')
      if (typeof reactDom?.createPortal === 'function') createPortal = reactDom.createPortal
    } catch {
      createPortal = null
    }

    /** Dictionary namespace owned by this plugin. */
    const NS = 'readable-preset'
    /** Read-only roster endpoint registered by the Host half. */
    const PRESETS_PATH = '/readable-preset/presets'
    /** Roster request budget; a menu that cannot load shows a retry. */
    const REQUEST_TIMEOUT_MS = 15000
    const MENU_WIDTH = 360
    const MENU_MAX_HEIGHT = 420

    const zh = {
      addTitle: '会话模式',
      menuTitle: '会话模式',
      count: '{count} 个模式',
      hintApply: '选择一个模式用于当前会话；首轮开始后模式固定。',
      hintNewTask: '当前会话的模式已固定；选择模式会新建任务并使用该模式。',
      current: '当前：{name}',
      currentTag: '当前',
      defaultTag: '默认',
      applying: '正在切换模式…',
      starting: '正在新建任务…',
      loadAction: '应用',
      newTaskAction: '新建任务',
      loading: '加载中…',
      retry: '重试',
      empty: '没有声明的模式',
      failed: '失败：{reason}',
      refused: '选择被拒绝',
      noSelectApi: '当前环境没有提供 agentPresets.select()',
      noStartApi: '当前环境没有提供 uiWorkspace.startSession()',
    }

    const en = {
      addTitle: 'Session modes',
      menuTitle: 'Session modes',
      count: '{count} modes',
      hintApply: 'Choose a mode for this session. The first turn fixes it.',
      hintNewTask: "This session's mode is fixed. Choosing a mode starts a new task with it.",
      current: 'Current: {name}',
      currentTag: 'current',
      defaultTag: 'default',
      applying: 'Switching mode…',
      starting: 'Starting a new task…',
      loadAction: 'use',
      newTaskAction: 'new task',
      loading: 'Loading…',
      retry: 'Retry',
      empty: 'No modes declared',
      failed: 'Failed: {reason}',
      refused: 'The selection was refused',
      noSelectApi: 'This environment does not expose agentPresets.select()',
      noStartApi: 'This environment does not expose uiWorkspace.startSession()',
    }

    /** Plugin-scoped stylesheet; the panel copies the shipped menu material. */
    const PANEL_CSS = `
      .drp-root { display: inline-flex; align-items: center; gap: 4px; flex: none; }
      .drp-add {
        display: inline-flex; align-items: center; justify-content: center;
        width: 22px; height: 22px; padding: 0; border: 0; border-radius: 7px;
        background: var(--dsw-alias-fill-tsp-secondary, rgba(127, 127, 127, 0.10));
        color: var(--dsw-alias-label-tertiary);
        cursor: pointer; font: inherit; font-size: 15px; line-height: 1; flex: none;
        transition: background 140ms ease, color 140ms ease, transform 140ms ease, box-shadow 140ms ease;
      }
      .drp-add:hover {
        background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.16));
        color: var(--dsw-alias-label-secondary);
      }
      .drp-add:active { transform: scale(0.94); }
      .drp-add[aria-expanded="true"] {
        background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.16));
        color: var(--dsw-alias-label-primary);
        box-shadow: inset 0 0 0 1px var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.28));
      }
      .drp-add:focus-visible {
        outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4d7cff));
        outline-offset: 1px;
      }
      .drp-panel {
        display: flex; flex-direction: column; gap: 2px;
        padding: 6px; border-radius: 14px;
        background: var(--dsw-specific-menu, rgba(252, 253, 254, 0.78));
        backdrop-filter: var(--dsw-menu-backdrop-filter, blur(40px) saturate(150%));
        -webkit-backdrop-filter: var(--dsw-menu-backdrop-filter, blur(40px) saturate(150%));
        box-shadow: var(--dsw-elevation-panel, 0 12px 32px rgba(0, 0, 0, 0.16));
        color: var(--dsw-alias-label-primary, #111);
        font-size: 12.5px;
        animation: drp-in 120ms ease both;
      }
      @keyframes drp-in { from { opacity: 0; transform: translateY(-3px); } to { opacity: 1; transform: none; } }
      @media (prefers-reduced-motion: reduce) { .drp-panel { animation: none; } }
      .drp-head { display: flex; align-items: center; gap: 6px; padding: 4px 8px 2px; }
      .drp-title { font-weight: 600; font-size: 12px; }
      .drp-count { margin-left: auto; font-size: 11px; color: var(--dsw-alias-label-tertiary); }
      .drp-hint { padding: 0 8px 4px; font-size: 11px; line-height: 1.45; color: var(--dsw-alias-label-tertiary); }
      .drp-current { padding: 0 8px 6px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
      .drp-list { display: flex; flex-direction: column; gap: 1px; overflow-y: auto; overscroll-behavior: contain; padding: 0 2px 2px; }
      .drp-item {
        display: flex; align-items: center; gap: 8px; width: 100%;
        border: 0; border-radius: 8px; padding: 6px 8px;
        background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer;
      }
      .drp-item:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.16)); }
      .drp-item[data-active="true"] { background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.10)); }
      .drp-item:disabled { cursor: default; opacity: 0.55; }
      .drp-item:focus-visible {
        outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4d7cff));
        outline-offset: 1px;
      }
      .drp-glyph {
        flex: none; display: grid; place-items: center; width: 18px; height: 18px;
        border-radius: 5px; background: var(--dsw-alias-fill-tsp-secondary, rgba(127, 127, 127, 0.10));
        font-size: 11px; font-weight: 600; color: var(--dsw-alias-label-secondary);
      }
      .drp-item-body { display: flex; flex-direction: column; gap: 1px; min-width: 0; flex: 1; }
      .drp-name-row { display: flex; align-items: center; gap: 5px; min-width: 0; }
      .drp-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
      .drp-desc {
        font-size: 11px; line-height: 1.4; color: var(--dsw-alias-label-tertiary);
        overflow: hidden; text-overflow: ellipsis; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
      }
      .drp-broken { color: var(--dsw-alias-state-danger-primary, #d43f3f); }
      .drp-item-meta { display: flex; align-items: center; gap: 4px; flex: none; }
      .drp-pill {
        display: inline-flex; align-items: center; height: 16px; padding: 0 5px; border-radius: 999px;
        font-size: 10px; line-height: 1; background: var(--dsw-alias-fill-tsp-secondary, rgba(127, 127, 127, 0.12));
        color: var(--dsw-alias-label-tertiary);
      }
      .drp-pill-current {
        background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4d7cff) 16%, transparent);
        color: var(--dsw-alias-state-business-primary, #4d7cff);
      }
      .drp-action { font-size: 10.5px; color: var(--dsw-alias-label-tertiary); }
      .drp-state { padding: 12px 8px; text-align: center; font-size: 11.5px; color: var(--dsw-alias-label-tertiary); }
      .drp-error { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding: 6px 8px; font-size: 11.5px; color: var(--dsw-alias-state-danger-primary, #d43f3f); }
      .drp-error-text { flex: 1; min-width: 0; }
      .drp-retry {
        border: 0; border-radius: 6px; padding: 2px 8px; font: inherit;
        background: var(--dsw-alias-fill-tsp-secondary, rgba(127, 127, 127, 0.12)); color: inherit; cursor: pointer;
      }
    `

    /**
     * Read the platform session summary for one session (recorded mode and
     * selectability live in its `projectionValues`).
     *
     * @param {object} ctx - the Client plugin context.
     * @param {string} sessionId - the session shown in the header.
     * @returns {object | undefined} the summary, when the store has it.
     */
    function readSummary(ctx, sessionId) {
      try {
        const snapshot = ctx?.sessions?.list?.getSnapshot?.()
        const summary = snapshot?.byId?.[sessionId]
        return summary === undefined || summary === null ? undefined : summary
      } catch {
        return undefined
      }
    }

    /**
     * Render the header mode control.
     *
     * @param {object} props - slot props plus `t` and the plugin `pluginCtx`.
     * @returns {object | null} the control.
     */
    function PresetModes(props) {
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
      const ctx = props.pluginCtx
      const t = typeof props.t === 'function' ? props.t : (key) => key
      const rootRef = React.useRef(null)
      const buttonRef = React.useRef(null)
      const menuRef = React.useRef(null)

      const [open, setOpen] = React.useState(false)
      const [reloadKey, setReloadKey] = React.useState(0)
      const [roster, setRoster] = React.useState({ status: 'idle', rows: [], error: null })
      const [summary, setSummary] = React.useState(() => readSummary(ctx, sessionId))
      const [composed, setComposed] = React.useState({ sessionId: '', id: null })
      const [busyId, setBusyId] = React.useState(null)
      const [failure, setFailure] = React.useState(null)
      const [box, setBox] = React.useState(null)

      // The platform session store carries the recorded mode and
      // `agentPresetSelectable` (a wire-view boolean: false once fixed).
      React.useEffect(() => {
        if (sessionId.length === 0) return undefined
        const list = ctx?.sessions?.list
        if (list === undefined || typeof list.subscribe !== 'function') {
          setSummary(readSummary(ctx, sessionId))
          return undefined
        }
        const read = () => { setSummary(readSummary(ctx, sessionId)) }
        read()
        return list.subscribe(read)
      }, [ctx, sessionId])

      // An unrecorded session (e.g. imported history) has no `agentPreset`
      // projection yet; its Agent's composition is the current mode.
      React.useEffect(() => {
        if (sessionId.length === 0 || recordedId(summary) !== undefined) return undefined
        const api = ctx?.remote?.agentPresets
        if (api === undefined || typeof api.composed !== 'function') return undefined
        let alive = true
        Promise.resolve(api.composed(sessionId)).then((result) => {
          if (!alive) return
          const value = result !== null && typeof result === 'object' && result.ok === true ? result.value : null
          setComposed({ sessionId, id: typeof value === 'string' && value.length > 0 ? value : null })
        }, () => { /* The menu still works without a composed label. */ })
        return () => { alive = false }
      }, [ctx, sessionId, summary])

      // Fetch the read-only roster each time the menu opens (and on Retry).
      React.useEffect(() => {
        if (!open) return undefined
        let alive = true
        setRoster((previous) => ({ ...previous, status: 'loading', error: null }))
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        const timer = controller === null ? null : setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
        Promise.resolve()
          .then(() => fetch(PRESETS_PATH, controller === null ? { cache: 'no-store' } : { cache: 'no-store', signal: controller.signal }))
          .then((response) => response.json().catch(() => ({})).then((payload) => ({ response, payload })))
          .then(({ response, payload }) => {
            if (!alive) return
            if (payload === null || typeof payload !== 'object' || payload.ok !== true) {
              const reason = payload !== null && typeof payload === 'object' && typeof payload.error === 'string'
                ? payload.error
                : `HTTP ${String(response.status)}`
              throw new Error(reason)
            }
            setRoster({ status: 'ready', rows: Array.isArray(payload.presets) ? payload.presets : [], error: null })
          })
          .catch((error) => {
            if (alive) setRoster({ status: 'error', rows: [], error: String(error?.message ?? error) })
          })
          .finally(() => { if (timer !== null) clearTimeout(timer) })
        return () => {
          alive = false
          if (timer !== null) clearTimeout(timer)
          controller?.abort()
        }
      }, [open, reloadKey])

      // Keep the portalled panel under its button while the page scrolls.
      const place = React.useCallback(() => {
        try {
          const rect = buttonRef.current?.getBoundingClientRect?.()
          if (rect === undefined || rect === null) return
          const viewportWidth = typeof window !== 'undefined' && typeof window.innerWidth === 'number' ? window.innerWidth : 1200
          const viewportHeight = typeof window !== 'undefined' && typeof window.innerHeight === 'number' ? window.innerHeight : 800
          const width = Math.min(MENU_WIDTH, Math.max(220, viewportWidth - 24))
          const top = Math.min(Math.max(8, rect.bottom + 6), Math.max(8, viewportHeight - 160))
          const right = Math.max(8, viewportWidth - rect.right)
          const maxHeight = Math.max(120, Math.min(MENU_MAX_HEIGHT, viewportHeight - top - 12))
          setBox({ top, right, width, maxHeight })
        } catch {
          // Positioning is best effort; the panel still renders at its default spot.
        }
      }, [])

      React.useEffect(() => {
        if (!open) return undefined
        place()
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
        const on = () => place()
        window.addEventListener('resize', on)
        window.addEventListener('scroll', on, true)
        return () => { window.removeEventListener('resize', on); window.removeEventListener('scroll', on, true) }
      }, [open, place])

      // Outside click / Escape close. The panel lives in a portal, so both the
      // button element and the panel element count as inside.
      React.useEffect(() => {
        if (!open) return undefined
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
        const onDown = (event) => {
          const target = event?.target
          const root = rootRef.current
          const menu = menuRef.current
          if (target !== undefined && target !== null) {
            if (root !== null && typeof root.contains === 'function' && root.contains(target)) return
            if (menu !== null && typeof menu.contains === 'function' && menu.contains(target)) return
          }
          setOpen(false)
        }
        const onKey = (event) => { if (event?.key === 'Escape') setOpen(false) }
        document.addEventListener('mousedown', onDown, true)
        document.addEventListener('keydown', onKey, true)
        return () => {
          document.removeEventListener('mousedown', onDown, true)
          document.removeEventListener('keydown', onKey, true)
        }
      }, [open])

      if (sessionId.length === 0) return null

      const projections = summary?.projectionValues ?? {}
      const recorded = recordedId(summary)
      const known = summary !== undefined
      const selectable = known && projections.agentPresetSelectable === true
      const rows = roster.rows
      const currentId = canonicalCurrentId(rows, recorded, composed.sessionId === sessionId ? composed.id : null)
      const currentRow = rows.find((row) => row.id === currentId)
      const currentName = currentRow?.name ?? currentId ?? '…'

      /**
       * Apply the mode to this session when it is still selectable; otherwise
       * open a new task in that mode (the new paradigm for a fixed mode).
       *
       * @param {object} row - roster row.
       * @returns {Promise<void>} after the attempt settles.
       */
      const choose = async (row) => {
        if (busyId !== null || row === null || row === undefined || row.broken !== undefined) return
        if (!known) return
        setFailure(null)
        setBusyId(row.id)
        try {
          if (selectable) {
            const api = ctx?.remote?.agentPresets
            if (api === undefined || typeof api.select !== 'function') throw new Error(t('noSelectApi'))
            const result = await api.select(sessionId, row.id)
            if (result === null || typeof result !== 'object' || result.ok !== true) {
              const error = result !== null && typeof result === 'object' ? result.error : undefined
              const detail = error !== null && typeof error === 'object' && error.details !== null && typeof error.details === 'object'
                && typeof error.details.reason === 'string' && error.details.reason.length > 0
                ? error.details.reason
                : undefined
              setFailure(detail ?? (typeof error?.message === 'string' ? error.message : t('refused')))
              return
            }
            setOpen(false)
            return
          }
          const workspace = ctx?.uiWorkspace
          if (workspace === undefined || typeof workspace.startSession !== 'function') throw new Error(t('noStartApi'))
          workspace.startSession(undefined, { agentPreset: row.id })
          setOpen(false)
        } catch (error) {
          setFailure(String(error?.message ?? error))
        } finally {
          setBusyId(null)
        }
      }

      const busy = busyId !== null
      const rowNodes = rows.map((row) => {
        const isCurrent = row.id === currentId
        const broken = row.broken !== undefined
        const disabled = broken || busy || !known || (selectable && isCurrent)
        const description = typeof row.description === 'string' ? row.description : ''
        return h(
          'button',
          {
            key: row.id,
            type: 'button',
            role: 'menuitemradio',
            'aria-checked': isCurrent ? 'true' : 'false',
            'data-active': isCurrent ? 'true' : 'false',
            className: 'drp-item',
            disabled,
            title: description.length > 0 ? description : row.name,
            onClick: () => { void choose(row) },
          },
          h('span', { className: 'drp-glyph' }, String(row.name ?? row.id).slice(0, 1).toUpperCase()),
          h(
            'span',
            { className: 'drp-item-body' },
            h(
              'span',
              { className: 'drp-name-row' },
              h('span', { className: 'drp-name' }, row.name ?? row.id),
              isCurrent ? h('span', { className: 'drp-pill drp-pill-current' }, t('currentTag')) : null,
              row.isDefault ? h('span', { className: 'drp-pill' }, t('defaultTag')) : null,
            ),
            description.length > 0 ? h('span', { className: 'drp-desc' }, description) : null,
            broken ? h('span', { className: 'drp-desc drp-broken' }, String(row.broken).replace(/\n/g, ' ')) : null,
          ),
          h(
            'span',
            { className: 'drp-item-meta' },
            broken ? null : h('span', { className: 'drp-pill' }, String(row.toolCount)),
            h('span', { className: 'drp-action' }, selectable ? t('loadAction') : t('newTaskAction')),
          ),
        )
      })

      let body
      if (roster.status === 'loading' || roster.status === 'idle') {
        body = h('div', { className: 'drp-state' }, t('loading'))
      } else if (roster.status === 'error') {
        body = h(
          'div',
          { className: 'drp-error' },
          h('span', { className: 'drp-error-text' }, t('failed', { reason: roster.error })),
          h('button', { type: 'button', className: 'drp-retry', onClick: () => setReloadKey((value) => value + 1) }, t('retry')),
        )
      } else if (rows.length === 0) {
        body = h('div', { className: 'drp-state' }, t('empty'))
      } else {
        body = h('div', { className: 'drp-list', style: { maxHeight: Math.max(120, (box?.maxHeight ?? 300) - 96) } }, rowNodes)
      }

      const hint = !known
        ? t('loading')
        : busy
          ? (selectable ? t('applying') : t('starting'))
          : (selectable ? t('hintApply') : t('hintNewTask'))

      const menu = open
        ? h(
          'div',
          {
            ref: menuRef,
            className: 'drp-panel',
            role: 'menu',
            style: {
              position: 'fixed',
              top: box?.top ?? 64,
              right: box?.right ?? 16,
              width: box?.width ?? MENU_WIDTH,
              zIndex: 2147483000,
            },
          },
          h(
            'div',
            { className: 'drp-head' },
            h('span', { className: 'drp-title' }, t('menuTitle')),
            h('span', { className: 'drp-count' }, roster.status === 'ready' ? t('count', { count: rows.length }) : ''),
          ),
          h('div', { className: 'drp-hint' }, hint),
          known ? h('div', { className: 'drp-current' }, t('current', { name: currentName })) : null,
          failure === null ? null : h('div', { className: 'drp-error drp-error-inline' }, t('failed', { reason: failure })),
          body,
        )
        : null

      const overlay = menu === null || createPortal === null || typeof document === 'undefined'
        ? menu
        : createPortal(menu, document.body)

      return h(
        'span',
        { ref: rootRef, className: 'drp-root' },
        h('style', null, PANEL_CSS),
        h(
          'button',
          {
            ref: buttonRef,
            type: 'button',
            className: 'drp-add',
            'aria-label': t('addTitle'),
            title: t('addTitle'),
            'aria-haspopup': 'menu',
            'aria-expanded': open ? 'true' : 'false',
            onClick: () => { setFailure(null); setOpen((value) => !value) },
          },
          '+',
        ),
        overlay,
      )
    }

    /**
     * Read the recorded mode from a session summary.
     *
     * @param {object | undefined} summary - platform session summary.
     * @returns {string | undefined} the recorded preset id.
     */
    function recordedId(summary) {
      const value = summary?.projectionValues?.agentPreset
      return typeof value === 'string' && value.length > 0 ? value : undefined
    }

    /**
     * Match a session's recorded / composed id to a roster row.
     *
     * The Session projection keeps the original header id (`cordis` on old
     * sessions), while the registry resolves that built-in alias to `standard`
     * whenever no explicit `cordis` declaration exists. Mirror that rule so the
     * current row and its name are not lost for legacy sessions.
     *
     * @param {object[]} rows - roster rows.
     * @param {string | undefined} recorded - recorded id from the session summary.
     * @param {string | null} composed - composed id for an unrecorded session.
     * @returns {string | null} the roster id of the current mode.
     */
    function canonicalCurrentId(rows, recorded, composed) {
      const id = recorded ?? composed
      if (typeof id !== 'string' || id.length === 0) return null
      if (rows.some((row) => row.id === id)) return id
      if (id === 'cordis' && rows.some((row) => row.id === 'standard')) return 'standard'
      return id
    }

    return {
      inject: ['slots', 'locale', 'sessions', 'remote', 'remote:agentPresets', 'uiWorkspace'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'readable-preset: locale')
        const t = ctx.locale.bind(NS)
        ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
          name: 'conversation.session.header.actions',
          id: 'readable-preset',
          order: -9,
          locale: NS,
        }, (props) => h(PresetModes, { ...props, t, pluginCtx: ctx })))
      },
    }
  },
})
