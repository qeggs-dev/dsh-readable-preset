/**
 * `@local/dsh-readable-preset` — Client half.
 *
 * One compact mode switch beside the session header's preset label: a `+`
 * button opens the roster, and the preset loaded at runtime shows as an icon
 * to its right. Selecting a preset and pressing the icon call the same Host
 * operations the model's tools call, so both paths agree.
 *
 * The header label keeps reporting the preset the session started with; this
 * control reports the composition the session is running now. Loadedness is
 * polled cheaply because a load can also come from the model's tool, and the
 * Host owns the only truth.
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

    /** How often the cheap loaded-state read runs while the control is mounted. */
    const STATE_INTERVAL_MS = 5000
    /** How long a roster read is reused before opening the menu refreshes it. */
    const ROSTER_TTL_MS = 30000
    /** Menu width, shared by the anchor math and the panel. */
    const MENU_WIDTH = 320
    /** Tallest the panel may grow before it scrolls. */
    const MENU_MAX_HEIGHT = 380
    /** No Host read may hang the panel: past this it fails with a retry. */
    const REQUEST_TIMEOUT_MS = 15000

    /** A request signal that fails instead of hanging. */
    function requestSignal() {
      try {
        return typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(REQUEST_TIMEOUT_MS) : undefined
      } catch {
        return undefined
      }
    }

    const zh = {
      label: '模式',
      open: '加载一个模式到当前会话',
      close: '收起模式列表',
      menuTitle: '加载模式',
      menuHint: '把某个 AgentPreset 加载进当前会话：工具随之开关，提示词交给模型。',
      empty: '这个配置里没有可用的模式',
      loading: '加载中…',
      unload: '卸载',
      unloadTitle: '卸载当前加载的模式，回到会话开始时的预设',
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
      label: 'Mode',
      open: 'Load a mode into this session',
      close: 'Hide the mode list',
      menuTitle: 'Load a mode',
      menuHint: 'Load an AgentPreset into this session: its tools switch, and its prompt reaches the model.',
      empty: 'This composition declares no usable presets',
      loading: 'Loading…',
      unload: 'Unload',
      unloadTitle: 'Unload the runtime preset and go back to the session\'s starting preset',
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

    /** The first visible character of a name, used as its mode glyph. */
    function glyphOf(name, fallback) {
      const characters = Array.from(name.length > 0 ? name : fallback)
      return characters.length > 0 ? characters[0].toUpperCase() : '?'
    }

    /** Read the Host's one-time token for write calls. */
    async function fetchToken() {
      const response = await fetch(TOKEN_PATH, { cache: 'no-store', signal: requestSignal() })
      if (!response.ok) throw new Error(`token request failed (${response.status})`)
      const payload = await response.json()
      if (typeof payload?.token !== 'string' || payload.token.length === 0) {
        throw new Error('token response is malformed')
      }
      return payload.token
    }

    /** Read the cheap live state for one session. */
    async function fetchState(sessionId) {
      const response = await fetch(`${STATE_PATH}?sessionId=${encodeURIComponent(sessionId)}`, {
        cache: 'no-store',
        signal: requestSignal(),
      })
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(`state request failed (${response.status})`)
      if (payload?.ok !== true) throw new Error(typeof payload?.error === 'string' ? payload.error : 'state was refused')
      return payload
    }

    /** Read the preset roster. */
    async function fetchRoster() {
      const response = await fetch(PRESETS_PATH, { cache: 'no-store', signal: requestSignal() })
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(`roster request failed (${response.status})`)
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
        body: JSON.stringify({ sessionId, action, ...action === 'load' ? { id } : {} }),
      })
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(`switch request failed (${response.status})`)
      if (payload?.ok !== true) throw new Error(typeof payload?.error === 'string' ? payload.error : 'switch was refused')
      return payload
    }

    /** A plus mark: "add a mode". */
    function PlusGlyph() {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: 13, height: 13, 'aria-hidden': true, style: { display: 'block' } },
        h('path', {
          d: 'M8 3.2v9.6M3.2 8h9.6',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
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

      const [live, setLive] = React.useState({ status: 'idle', baseline: null, current: null, loaded: false, error: null })
      const [roster, setRoster] = React.useState({ status: 'idle', rows: [], at: 0, error: null })
      const [open, setOpen] = React.useState(false)
      const [box, setBox] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [failure, setFailure] = React.useState(null)

      const refreshState = React.useCallback(() => {
        if (sessionId.length === 0) return
        fetchState(sessionId).then(
          (payload) => setLive({
            status: 'ready',
            baseline: typeof payload.baseline === 'string' ? payload.baseline : null,
            current: typeof payload.current === 'string' ? payload.current : null,
            loaded: payload.loaded === true,
            error: null,
          }),
          (error) => setLive({ status: 'unavailable', baseline: null, current: null, loaded: false, error: error instanceof Error ? error.message : String(error) }),
        )
      }, [sessionId])

      React.useEffect(() => {
        if (sessionId.length === 0) return undefined
        refreshState()
        const timer = setInterval(refreshState, STATE_INTERVAL_MS)
        return () => clearInterval(timer)
      }, [sessionId, refreshState])

      const refreshRoster = React.useCallback(() => {
        setRoster((previous) => ({ ...previous, status: 'loading' }))
        return fetchRoster().then(
          (rows) => setRoster({ status: 'ready', rows, at: Date.now(), error: null }),
          (error) => setRoster({ status: 'error', rows: [], at: Date.now(), error: error instanceof Error ? error.message : String(error) }),
        )
      }, [])

      React.useEffect(() => {
        if (!open) return undefined
        const onPointerDown = (event) => {
          if (rootRef.current !== null && rootRef.current.contains(event.target)) return
          // The panel is portalled out of the header, so it is not under root.
          if (menuRef.current !== null && menuRef.current.contains(event.target)) return
          setOpen(false)
        }
        const onKeyDown = (event) => {
          if (event.key === 'Escape') setOpen(false)
        }
        const onResize = () => setOpen(false)
        const onScroll = (event) => {
          // Scrolling the roster itself must not dismiss it.
          if (menuRef.current !== null && event.target instanceof Node && menuRef.current.contains(event.target)) return
          setOpen(false)
        }
        document.addEventListener('mousedown', onPointerDown)
        document.addEventListener('keydown', onKeyDown)
        window.addEventListener('resize', onResize)
        window.addEventListener('scroll', onScroll, true)
        return () => {
          document.removeEventListener('mousedown', onPointerDown)
          document.removeEventListener('keydown', onKeyDown)
          window.removeEventListener('resize', onResize)
          window.removeEventListener('scroll', onScroll, true)
        }
      }, [open])

      if (sessionId.length === 0) return null
      if (live.status === 'unavailable') return null

      const current = live.current ?? ''
      const loadedRow = roster.rows.find((row) => row.id === current)
      const loadedName = loadedRow?.name ?? current
      const glyph = glyphOf(loadedName, current)

      const toggle = () => {
        if (open) {
          setOpen(false)
          return
        }
        const rect = buttonRef.current === null ? null : buttonRef.current.getBoundingClientRect()
        if (rect === null) {
          setBox({ left: 8, top: 8, maxHeight: MENU_MAX_HEIGHT })
        } else {
          const left = Math.max(8, Math.min(rect.left, window.innerWidth - MENU_WIDTH - 8))
          const below = window.innerHeight - rect.bottom - 12
          const above = rect.top - 12
          const maxHeight = Math.max(80, Math.min(MENU_MAX_HEIGHT, Math.max(below, above)))
          // Flip above the button when the viewport leaves more room there.
          setBox(below >= above
            ? { left, top: rect.bottom + 6, maxHeight }
            : { left, top: Math.max(8, rect.top - 6 - maxHeight), maxHeight })
        }
        setFailure(null)
        setOpen(true)
        if (roster.status !== 'ready' || Date.now() - roster.at > ROSTER_TTL_MS) void refreshRoster()
      }

      const run = (action, id) => {
        if (busy) return
        setBusy(true)
        setFailure(null)
        applyMode(sessionId, action, id).then(
          (payload) => {
            setLive({
              status: 'ready',
              baseline: typeof payload.baseline === 'string' ? payload.baseline : null,
              current: typeof payload.current === 'string' ? payload.current : null,
              loaded: payload.loaded === true,
              error: null,
            })
            setOpen(false)
          },
          (error) => setFailure(error instanceof Error ? error.message : String(error)),
        ).finally(() => setBusy(false))
      }

      const iconButton = h(
        'button',
        {
          type: 'button',
          title: open ? t('close') : t('open'),
          'aria-label': t('open'),
          'aria-haspopup': 'menu',
          'aria-expanded': open ? 'true' : 'false',
          ref: buttonRef,
          onClick: toggle,
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: 20,
            height: 20,
            padding: 0,
            border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.28))',
            borderRadius: 6,
            background: open ? 'var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.14))' : 'transparent',
            color: 'var(--dsw-alias-label-tertiary)',
            cursor: 'pointer',
            flex: 'none',
            font: 'inherit',
          },
        },
        h(PlusGlyph),
      )

      const loadedChip = live.loaded && current.length > 0
        ? h(
          'button',
          {
            type: 'button',
            title: t('clickToUnload', { name: loadedName }),
            'aria-label': t('clickToUnload', { name: loadedName }),
            disabled: busy,
            onClick: () => run('unload'),
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 20,
              height: 20,
              padding: 0,
              border: `1px solid ${tintOf(current)}`,
              borderRadius: 6,
              background: `${tintOf(current)}22`,
              color: tintOf(current),
              font: 'inherit',
              fontSize: 11,
              fontWeight: 600,
              lineHeight: 1,
              cursor: busy ? 'default' : 'pointer',
              flex: 'none',
              opacity: busy ? 0.6 : 1,
            },
          },
          glyph,
        )
        : null

      /** The shipped frosted menu surface: translucent fill + backdrop blur. */
      const menuMaterial = 'var(--dsw-menu-backdrop-filter, blur(40px) saturate(150%))'

      const menu = open
        ? h(
          'div',
          {
            role: 'menu',
            'aria-label': t('menuTitle'),
            ref: menuRef,
            // Shipped menus tag their surface so the dark theme can pick the
            // matching hairline colour for the elevation stroke.
            'data-menu-material': '',
            style: {
              position: 'fixed',
              left: box === null ? 8 : box.left,
              top: box === null ? 8 : box.top,
              width: MENU_WIDTH,
              maxHeight: box === null ? MENU_MAX_HEIGHT : box.maxHeight,
              overflowY: 'auto',
              zIndex: 1100,
              boxSizing: 'border-box',
              padding: 6,
              borderRadius: 12,
              border: 0,
              // `--dsw-specific-menu` is a translucent colour (`#fcfdfeb3` light,
              // `#303136a3` dark); the frosted look is the backdrop blur on top.
              background: 'var(--dsw-specific-menu, var(--dsw-menu-surface-fill, rgba(252,253,254,0.7)))',
              backdropFilter: menuMaterial,
              WebkitBackdropFilter: menuMaterial,
              boxShadow: 'var(--dsw-elevation-panel, 0 0 0 0.5px rgba(127,127,127,0.25), 0 12px 32px rgba(0,0,0,0.18))',
              color: 'var(--dsw-alias-label-secondary)',
              fontSize: 12,
              lineHeight: 1.45,
            },
          },
          h(
            'div',
            {
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                padding: '4px 6px 6px',
                color: 'var(--dsw-alias-label-tertiary)',
              },
            },
            h(ModeGlyph),
            h('span', { style: { fontWeight: 500, color: 'var(--dsw-alias-label-primary)' } }, t('menuTitle')),
            live.loaded
              ? h(
                'button',
                {
                  type: 'button',
                  title: t('unloadTitle'),
                  disabled: busy,
                  onClick: () => run('unload'),
                  style: {
                    marginLeft: 'auto',
                    padding: '1px 7px',
                    border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.28))',
                    borderRadius: 6,
                    background: 'transparent',
                    color: 'var(--dsw-alias-label-secondary)',
                    font: 'inherit',
                    fontSize: 11,
                    cursor: busy ? 'default' : 'pointer',
                  },
                },
                t('unload'),
              )
              : null,
          ),
          h(
            'div',
            { style: { padding: '0 6px 6px', color: 'var(--dsw-alias-label-tertiary)' } },
            t('menuHint'),
          ),
          failure === null
            ? null
            : h(
              'div',
              { style: { padding: '0 6px 6px', color: 'var(--dsw-alias-state-error-primary)' } },
              t('failed', { reason: failure }),
            ),
          roster.status === 'loading' || roster.status === 'idle'
            ? h('div', { style: { padding: '6px' } }, t('loading'))
            : roster.status === 'error'
              ? h(
                'div',
                {
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    padding: '6px',
                    color: 'var(--dsw-alias-state-error-primary)',
                  },
                },
                h('span', { style: { minWidth: 0, flex: '1' } }, roster.error),
                h(
                  'button',
                  {
                    type: 'button',
                    onClick: () => void refreshRoster(),
                    style: {
                      flex: 'none',
                      padding: '1px 8px',
                      border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.28))',
                      borderRadius: 6,
                      background: 'transparent',
                      color: 'var(--dsw-alias-label-secondary)',
                      font: 'inherit',
                      fontSize: 11,
                      cursor: 'pointer',
                    },
                  },
                  t('retry'),
                ),
              )
              : roster.rows.length === 0
                ? h('div', { style: { padding: '6px' } }, t('empty'))
                : roster.rows.map((row) => {
                  const active = row.id === current
                  const tint = tintOf(row.id)
                  return h(
                    'button',
                    {
                      type: 'button',
                      key: row.id,
                      role: 'menuitem',
                      disabled: busy || row.broken !== undefined,
                      title: row.description,
                      onClick: () => run('load', row.id),
                      style: {
                        display: 'flex',
                        alignItems: 'flex-start',
                        gap: 8,
                        width: '100%',
                        boxSizing: 'border-box',
                        padding: '6px 8px',
                        border: 0,
                        borderRadius: 8,
                        background: active ? 'var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.12))' : 'transparent',
                        color: row.broken === undefined ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-label-caption)',
                        font: 'inherit',
                        fontSize: 12,
                        lineHeight: 1.45,
                        textAlign: 'left',
                        cursor: busy || row.broken !== undefined ? 'default' : 'pointer',
                        opacity: row.broken === undefined ? 1 : 0.7,
                      },
                    },
                    h(
                      'span',
                      {
                        style: {
                          flex: 'none',
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          width: 20,
                          height: 20,
                          marginTop: 1,
                          borderRadius: 6,
                          background: `${tint}22`,
                          border: `1px solid ${tint}66`,
                          color: tint,
                          fontSize: 11,
                          fontWeight: 600,
                        },
                      },
                      glyphOf(row.name, row.id),
                    ),
                    h(
                      'span',
                      { style: { display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0, flex: '1' } },
                      h(
                        'span',
                        { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
                        h(
                          'span',
                          {
                            style: {
                              color: 'var(--dsw-alias-label-primary)',
                              fontWeight: 500,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            },
                          },
                          row.name,
                        ),
                        active
                          ? h('span', { style: { color: tint, fontSize: 11 } }, t('loadedTag'))
                          : null,
                        row.isDefault && !active
                          ? h('span', { style: { color: 'var(--dsw-alias-label-caption)', fontSize: 11 } }, t('defaultTag'))
                          : null,
                      ),
                      h(
                        'span',
                        { style: { color: 'var(--dsw-alias-label-tertiary)', fontSize: 11 } },
                        row.broken === undefined
                          ? row.toolCount === 0 ? t('noTools') : t('tools', { count: row.toolCount })
                          : `${t('broken')}: ${String(row.broken).replaceAll('\n', ' ')}`,
                      ),
                      row.description.length > 0
                        ? h(
                          'span',
                          {
                            style: {
                              color: 'var(--dsw-alias-label-tertiary)',
                              fontSize: 11,
                              display: '-webkit-box',
                              WebkitLineClamp: 2,
                              WebkitBoxOrient: 'vertical',
                              overflow: 'hidden',
                            },
                          },
                          row.description,
                        )
                        : null,
                    ),
                  )
                }),
        )
        : null

      // Portal the panel out of the clipped header subtree; without the seed,
      // fall back to rendering in place (still correct on unclipped hosts).
      const overlay = menu === null || createPortal === null ? menu : createPortal(menu, document.body)

      return h(
        'span',
        {
          ref: rootRef,
          style: { display: 'inline-flex', alignItems: 'center', gap: 4, flex: 'none' },
        },
        iconButton,
        loadedChip,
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
