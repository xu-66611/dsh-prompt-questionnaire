/* prompt-questionnaire — Client half.
 *
 * Registers two small surfaces in the conversation:
 *   - conversation.input.left: a compact "Prompt questionnaire" switch in
 *     the composer tool row (next to the access and preset controls);
 *   - conversation.composer.dock: a short on-state notice with a quick
 *     "Turn off" action.
 *
 * The switch reads and writes through this package's own Host routes. The
 * Host routes call the same `/qnaire` command a typed command uses, so the
 * button, the command and the system-prompt policy share one log-derived
 * state. State is cached per session in this module and refreshed by one
 * shared poller per visible session.
 */
window.__ModuleLoader__.load({
  id: '@local/prompt-questionnaire',
  factory(require) {
    var React = require('react')
    var h = React.createElement

    /** Settings namespace / Loader row id. */
    var NS = 'prompt-questionnaire'
    var STATE_ROUTE = '/prompt-questionnaire/state'
    var TOGGLE_ROUTE = '/prompt-questionnaire/toggle'
    var POLL_MS = 2500

    /** Bilingual dictionary for the Client locale service. */
    var DICT = {
      en: {
        'switch.label': 'Prompt questionnaire',
        'switch.on': 'On',
        'switch.off': 'Off',
        'switch.loading': 'Loading',
        'switch.saving': 'Saving…',
        'switch.retry': 'Retry',
        'switch.retryLabel': 'Prompt questionnaire: the state is unavailable. Retry reading it.',
        'switch.titleOn': 'On: your next new production request receives a full requirements questionnaire first, and work starts after you submit your answers. Click to turn off.',
        'switch.titleOff': 'Off: the AI starts right away. Click to make it ask a full requirements questionnaire before making anything.',
        'switch.titleUnavailable': 'The setting for this session could not be read. Click to retry.',
        'switch.saveFailed': 'The Host did not save this change. Please try again.',
        'switch.saveFailedShort': 'Not saved',
        'notice.on': 'Prompt questionnaire is on · new production requests get a requirements questionnaire first; work starts after you submit it.',
        'notice.turnOff': 'Turn off',
        'notice.turnOffTitle': 'Turn prompt questionnaire off for this session',
      },
      zh: {
        'switch.label': '提示词问卷',
        'switch.on': '开',
        'switch.off': '关',
        'switch.loading': '读取中',
        'switch.saving': '保存中…',
        'switch.retry': '重试',
        'switch.retryLabel': '提示词问卷：暂时读不到状态，点击重试。',
        'switch.titleOn': '已开启：下一条新的制作指令会先收到一份需求问卷，提交答案后再开始制作。点击关闭。',
        'switch.titleOff': '已关闭：AI 会直接开始制作。点击开启，让 AI 先发一份需求问卷，再开始制作。',
        'switch.titleUnavailable': '读不到这个会话的设置，点击重试。',
        'switch.saveFailed': 'Host 没有保存这次修改，请重试。',
        'switch.saveFailedShort': '未保存',
        'notice.on': '提示词问卷已开启 · 新的制作指令会先收到需求问卷，提交答案后再开始制作。',
        'notice.turnOff': '关闭',
        'notice.turnOffTitle': '为本会话关闭提示词问卷',
      },
    }

    /** Fallback dictionary used only when the locale service cannot translate. */
    var fallbackDict = String(
      typeof navigator === 'object' && navigator && navigator.language
        ? navigator.language
        : '',
    ).toLowerCase().indexOf('zh') === 0
      ? DICT.zh
      : DICT.en

    /** Replace `{name}` placeholders in a translated template. */
    function format(template, vars) {
      if (!vars) return template
      return template.replace(/\{(\w+)\}/g, function (match, key) {
        return Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match
      })
    }

    /** Build a translate function over a locale seat, with a bundled fallback. */
    function makeT(t) {
      return function (key, vars) {
        var text
        if (typeof t === 'function') {
          try {
            text = t(key, vars)
          } catch (error) {
            text = undefined
          }
        }
        if (typeof text !== 'string' || text === key || text === '') {
          text = Object.prototype.hasOwnProperty.call(fallbackDict, key) ? fallbackDict[key] : key
        }
        return format(text, vars)
      }
    }

    /* ------------------------------------------------------------------ */
    /* Session switch store                                                */
    /* ------------------------------------------------------------------ */

    /** Stable loading snapshot for sessions that have no entry yet. */
    var EMPTY_SNAPSHOT = Object.freeze({ load: 'loading', on: null, busy: false, failure: '' })

    /** sessionId -> { snapshot, listeners:Set, rev:number } */
    var states = new Map()

    /** sessionId -> the one poller shared by every component of that session. */
    var watchers = new Map()

    function stateEntry(sessionId) {
      var entry = states.get(sessionId)
      if (entry === undefined) {
        entry = { snapshot: EMPTY_SNAPSHOT, listeners: new Set(), rev: 0 }
        states.set(sessionId, entry)
      }
      return entry
    }

    function snapshotOf(sessionId) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return EMPTY_SNAPSHOT
      var entry = states.get(sessionId)
      return entry === undefined ? EMPTY_SNAPSHOT : entry.snapshot
    }

    /** Replace the snapshot and notify subscribers; an equal patch is a no-op. */
    function update(sessionId, patch) {
      var entry = stateEntry(sessionId)
      var previous = entry.snapshot
      var changed = false
      var keys = Object.keys(patch)
      for (var index = 0; index < keys.length; index += 1) {
        if (previous[keys[index]] !== patch[keys[index]]) changed = true
      }
      if (!changed) return
      entry.rev += 1
      entry.snapshot = Object.freeze(Object.assign({}, previous, patch))
      var listeners = Array.from(entry.listeners)
      for (var listenerIndex = 0; listenerIndex < listeners.length; listenerIndex += 1) {
        try {
          listeners[listenerIndex]()
        } catch (error) {
          /* one bad subscriber must not break the other views */
        }
      }
    }

    function subscribeSession(sessionId, listener) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        return function () {}
      }
      var entry = stateEntry(sessionId)
      entry.listeners.add(listener)
      return function () {
        entry.listeners.delete(listener)
      }
    }

    /** POST one JSON body and reject with the Host's error code when refused. */
    function postJson(route, payload) {
      return fetch(route, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(payload),
      }).then(function (response) {
        return response.json().catch(function () { return {} }).then(function (data) {
          if (!response.ok || data.ok !== true) {
            throw new Error(typeof data.error === 'string' ? data.error : 'HTTP ' + response.status)
          }
          return data
        })
      })
    }

    /**
     * Read the Host state for one session. A response from before a local
     * toggle is discarded; a busy toggle is never overwritten by a poll.
     */
    function readState(sessionId) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return Promise.resolve()
      var entry = stateEntry(sessionId)
      if (entry.snapshot.busy === true) return Promise.resolve()
      var rev = entry.rev
      return postJson(STATE_ROUTE, { sessionId: sessionId }).then(function (data) {
        if (typeof data.on !== 'boolean') throw new Error('invalid-response')
        if (entry.rev !== rev) return
        // A save failure stays visible until the next user action, so a
        // successful poll of the unchanged Host state cannot erase it.
        var patch = { load: 'ready', on: data.on }
        if (entry.snapshot.failure !== 'save') patch.failure = ''
        update(sessionId, patch)
      }).catch(function () {
        if (entry.rev !== rev) return
        // Keep a known value usable during a transient read failure; only an
        // initial read that has never succeeded becomes "unavailable".
        if (entry.snapshot.on === null) update(sessionId, { load: 'error', failure: 'load' })
      })
    }

    /** Flip one session's switch (or retry when the first read failed). */
    function toggleState(sessionId) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return Promise.resolve()
      var entry = stateEntry(sessionId)
      var snapshot = entry.snapshot
      if (snapshot.busy === true) return Promise.resolve()
      if (snapshot.on === null) return readState(sessionId)
      var target = snapshot.on !== true
      update(sessionId, { busy: true, failure: '' })
      return postJson(TOGGLE_ROUTE, { sessionId: sessionId, on: target }).then(function (data) {
        if (typeof data.on !== 'boolean') throw new Error('invalid-response')
        update(sessionId, { load: 'ready', on: data.on, busy: false, failure: '' })
      }).catch(function () {
        update(sessionId, { busy: false, failure: 'save' })
      })
    }

    /** Stop the poller for one session. */
    function stopWatcher(sessionId) {
      var watcher = watchers.get(sessionId)
      if (watcher === undefined) return
      if (watcher.refs > 0) watcher.refs -= 1
      if (watcher.refs > 0) return
      watcher.stop()
      watchers.delete(sessionId)
    }

    /**
     * Watch one session while at least one component subscribes to it.
     * @returns a ref-counted cleanup function.
     */
    function watchSession(sessionId) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return function () {}
      var existing = watchers.get(sessionId)
      if (existing !== undefined) {
        existing.refs += 1
        return function () { stopWatcher(sessionId) }
      }

      var watcher = { refs: 1, timer: null, onVisible: null, onFocus: null }
      var refresh = function () {
        try {
          if (typeof document !== 'undefined' && document.hidden === true) return
        } catch (error) {
          /* visibility unavailable: go on and read */
        }
        void readState(sessionId)
      }
      watcher.onVisible = function () {
        try {
          if (typeof document !== 'undefined' && document.hidden === true) return
        } catch (error) {
          return
        }
        refresh()
      }
      watcher.onFocus = refresh
      watcher.stop = function () {
        if (watcher.timer !== null) {
          clearInterval(watcher.timer)
          watcher.timer = null
        }
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
          document.removeEventListener('visibilitychange', watcher.onVisible)
        }
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('focus', watcher.onFocus)
        }
      }

      watchers.set(sessionId, watcher)
      refresh()
      watcher.timer = setInterval(refresh, POLL_MS)
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', watcher.onVisible)
      }
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('focus', watcher.onFocus)
      }
      return function () { stopWatcher(sessionId) }
    }

    function stopAllWatchers() {
      watchers.forEach(function (watcher) { watcher.stop() })
      watchers.clear()
    }

    /** Shared React binding for the per-session switch store. */
    function useSwitch(sessionId) {
      var subscribe = React.useCallback(function (listener) {
        return subscribeSession(sessionId, listener)
      }, [sessionId])
      var getSnapshot = React.useCallback(function () {
        return snapshotOf(sessionId)
      }, [sessionId])
      var snapshot = React.useSyncExternalStore(subscribe, getSnapshot)
      React.useEffect(function () {
        return watchSession(sessionId)
      }, [sessionId])
      var toggle = React.useCallback(function () {
        void toggleState(sessionId)
      }, [sessionId])
      var retry = React.useCallback(function () {
        void readState(sessionId)
      }, [sessionId])
      return { snapshot: snapshot, toggle: toggle, retry: retry }
    }

    /* ------------------------------------------------------------------ */
    /* Views                                                               */
    /* ------------------------------------------------------------------ */

    /** A small clipboard-with-checklist glyph drawn in currentColor. */
    function ClipboardGlyph() {
      return h('svg', {
        width: 14,
        height: 14,
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': 'true',
        focusable: 'false',
        style: { display: 'block', flex: 'none' },
      },
        h('path', {
          d: 'M5.8 2.4h4.4c.44 0 .8.36.8.8V4h.6c.99 0 1.8.81 1.8 1.8v7c0 .99-.81 1.8-1.8 1.8H4.4c-.99 0-1.8-.81-1.8-1.8v-7C2.6 4.81 3.41 4 4.4 4H5V3.2c0-.44.36-.8.8-.8Z',
          stroke: 'currentColor',
          strokeWidth: '1.3',
          strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M5.6 7.35 6.65 8.4 8.5 6.5M9.7 7.5h1.3M5.6 10.55 6.65 11.6 8.5 9.7M9.7 10.7h1.3',
          stroke: 'currentColor',
          strokeWidth: '1.3',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )
    }

    /**
     * Compact switch in the composer tool row (`conversation.input.left`).
     * @param props - slot props: `sessionId` (standard) and `t` (injected).
     */
    function ComposerSwitch(props) {
      var t = props.t
      var state = useSwitch(props.sessionId)
      var snapshot = state.snapshot
      var hoverState = React.useState(false)
      var hovered = hoverState[0]
      var setHovered = hoverState[1]
      var focusState = React.useState(false)
      var focused = focusState[0]
      var setFocused = focusState[1]

      var loading = snapshot.on === null && snapshot.load === 'loading'
      var unavailable = snapshot.on === null && snapshot.load === 'error'
      var on = snapshot.on === true
      var busy = snapshot.busy === true
      var disabled = busy || loading

      var stateText
      if (busy) stateText = t('switch.saving')
      else if (loading) stateText = t('switch.loading')
      else if (unavailable) stateText = t('switch.retry')
      else stateText = on ? t('switch.on') : t('switch.off')

      var description
      if (unavailable) description = t('switch.titleUnavailable')
      else if (snapshot.failure === 'save') description = t('switch.saveFailed')
      else description = on ? t('switch.titleOn') : t('switch.titleOff')

      var onClick = function () {
        if (disabled) return
        if (unavailable) state.retry()
        else state.toggle()
      }

      var buttonStyle = {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        boxSizing: 'border-box',
        height: '28px',
        maxWidth: '100%',
        margin: '0 2px',
        padding: '0 8px',
        border: '1px solid ' + (
          on
            ? 'var(--dsw-alias-brand-primary)'
            : unavailable
              ? 'var(--dsw-alias-state-error-primary)'
              : 'var(--dsw-alias-border-l1)'
        ),
        borderRadius: '6px',
        outline: focused ? '2px solid var(--dsw-alias-brand-primary)' : 'none',
        outlineOffset: '1px',
        background: on
          ? 'var(--dsw-alias-bg-layer-2)'
          : hovered && !disabled
            ? 'var(--dsw-alias-bg-layer-2)'
            : 'transparent',
        color: on ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)',
        fontFamily: 'inherit',
        fontSize: '13px',
        fontWeight: '500',
        lineHeight: '20px',
        whiteSpace: 'nowrap',
        cursor: disabled ? 'default' : 'pointer',
        opacity: disabled ? '0.65' : '1',
      }

      var badgeStyle = {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        boxSizing: 'border-box',
        minWidth: '18px',
        height: '18px',
        padding: '0 5px',
        borderRadius: '4px',
        flex: 'none',
        background: on ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-bg-base)',
        color: on
          ? 'var(--dsw-alias-bg-base)'
          : unavailable
            ? 'var(--dsw-alias-state-error-primary)'
            : 'var(--dsw-alias-label-secondary)',
        border: '1px solid ' + (
          on
            ? 'var(--dsw-alias-brand-primary)'
            : unavailable
              ? 'var(--dsw-alias-state-error-primary)'
              : 'var(--dsw-alias-border-l1)'
        ),
        fontSize: '11px',
        fontWeight: '500',
        lineHeight: '16px',
        whiteSpace: 'nowrap',
      }

      var buttonProps = {
        type: 'button',
        title: description,
        style: buttonStyle,
        onPointerEnter: function (event) {
          if (!event || event.pointerType !== 'touch') setHovered(true)
        },
        onPointerLeave: function () { setHovered(false) },
        onFocus: function (event) {
          try {
            if (event.target.matches(':focus-visible')) setFocused(true)
          } catch (error) {
            setFocused(true)
          }
        },
        onBlur: function () { setFocused(false) },
        onClick: onClick,
      }
      if (unavailable) {
        // Not a switch right now: there is no known checked state. A plain
        // button with its own accessible name makes click-to-retry explicit.
        buttonProps['aria-label'] = t('switch.retryLabel')
      } else {
        buttonProps.role = 'switch'
        buttonProps['aria-checked'] = on ? 'true' : 'false'
        buttonProps['aria-label'] = t('switch.label') + ' · ' + stateText
        buttonProps['aria-busy'] = busy || loading ? 'true' : undefined
        buttonProps['aria-disabled'] = disabled ? 'true' : undefined
      }

      return h('span', { style: { display: 'inline-flex', alignItems: 'center', minWidth: 0 } },
        h('button', buttonProps,
          h(ClipboardGlyph),
          h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } }, t('switch.label')),
          h('span', { style: badgeStyle, 'aria-hidden': 'true' }, stateText),
        ),
        snapshot.failure === 'save'
          ? h('span', {
            role: 'status',
            'aria-live': 'polite',
            style: {
              marginLeft: '4px',
              color: 'var(--dsw-alias-state-error-primary)',
              fontSize: '11px',
              lineHeight: '16px',
              whiteSpace: 'nowrap',
            },
          }, t('switch.saveFailedShort'))
          : null,
      )
    }

    /**
     * On-state notice below the composer (`conversation.composer.dock`).
     * Renders nothing while the switch is off, loading, or unavailable.
     */
    function QuestionnaireNotice(props) {
      var t = props.t
      var state = useSwitch(props.sessionId)
      var snapshot = state.snapshot
      if (snapshot.on !== true) return null

      return h('div', {
        role: 'status',
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: '6px',
          flexWrap: 'wrap',
          minWidth: 0,
          fontSize: '12px',
          lineHeight: '18px',
          color: 'var(--dsw-alias-label-secondary)',
        },
      },
        h('span', {
          'aria-hidden': 'true',
          style: {
            width: '6px',
            height: '6px',
            borderRadius: '50%',
            flex: 'none',
            background: 'var(--dsw-alias-brand-primary)',
          },
        }),
        h('span', { style: { minWidth: 0 } }, t('notice.on')),
        h('button', {
          type: 'button',
          disabled: snapshot.busy === true,
          title: t('notice.turnOffTitle'),
          onClick: state.toggle,
          style: {
            padding: '0 2px',
            border: 'none',
            background: 'transparent',
            color: 'var(--dsw-alias-brand-primary)',
            font: 'inherit',
            fontWeight: '500',
            textDecoration: 'underline',
            textUnderlineOffset: '2px',
            cursor: snapshot.busy === true ? 'progress' : 'pointer',
            opacity: snapshot.busy === true ? '0.6' : '1',
          },
        }, t('notice.turnOff')),
      )
    }

    return {
      inject: ['slots', 'locale'],

      apply(ctx) {
        var translate = makeT(undefined)

        try {
          ctx.effect(function () {
            var disposers = []
            try { disposers.push(ctx.locale.register(NS, 'en', DICT.en)) } catch (error) {
              console.error('[prompt-questionnaire] cannot register the English dictionary:', error)
            }
            try { disposers.push(ctx.locale.register(NS, 'zh', DICT.zh)) } catch (error) {
              console.error('[prompt-questionnaire] cannot register the Chinese dictionary:', error)
            }
            return function () {
              for (var index = 0; index < disposers.length; index += 1) {
                try { disposers[index]() } catch (error) { /* already disposed */ }
              }
            }
          }, 'prompt-questionnaire: dictionaries')
          translate = makeT(ctx.locale.bind(NS))
        } catch (error) {
          console.error('[prompt-questionnaire] locale service is unavailable:', error)
        }

        ctx.effect(function () {
          var disposers = []
          function injectShared() {
            return { t: translate }
          }

          disposers.push(ctx.slots.inject('conversation.input.left', function () {
            return ctx.slots.register({
              name: 'conversation.input.left',
              id: 'prompt-questionnaire',
              order: 20,
              locale: NS,
              inject: injectShared,
            }, ComposerSwitch)
          }))

          disposers.push(ctx.slots.inject('conversation.composer.dock', function () {
            return ctx.slots.register({
              name: 'conversation.composer.dock',
              id: 'prompt-questionnaire-notice',
              order: 4,
              locale: NS,
              inject: injectShared,
            }, QuestionnaireNotice)
          }))

          return function () {
            for (var index = 0; index < disposers.length; index += 1) {
              try { disposers[index]() } catch (error) { /* already disposed */ }
            }
            stopAllWatchers()
          }
        }, 'prompt-questionnaire: composer surfaces')
      },
    }
  },
})
