/**
 * local-now-desktop — browser half.
 *
 * A dock entry in `conversation.input.dock` (the strip above the composer,
 * shared with the todo and goal cards): one pill that asks the Host what is
 * happening in this turn, then shows the narration and the turn/step/tool
 * facts inline. The Host half owns both the fold and the model call; this
 * module only dispatches `/now` and renders its settled result.
 */

window.__ModuleLoader__.load({
  id: 'local-now-desktop',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Dictionary namespace owned by this plugin. */
    const NS = 'local-now-desktop'

    const ZH = {
      'action.label': '现在在干嘛',
      'state.loading': '正在读这一轮…',
      'action.again': '再看一次',
      'action.retry': '重试',
      'action.close': '收起',
      'state.failed': '这次没看成。',
      'state.aria': 'agent 这一轮的旁白',
    }
    const EN = {
      'action.label': 'What now',
      'state.loading': 'Reading this turn…',
      'action.again': 'Look again',
      'action.retry': 'Try again',
      'action.close': 'Dismiss',
      'state.failed': 'Could not read this turn.',
      'state.aria': 'Narration of this turn',
    }

    /** Component-local styles: theme tokens only, removed with the component. */
    const CSS = [
      // Same horizontal geometry as the composer card (InputBar `.root`):
      // full-bleed row, side clearance as padding, card cap as max-width, so
      // the pill's left edge lands exactly on the input box's left edge.
      '.dsh-ln-dock{box-sizing:border-box;margin:0 auto;display:flex;justify-content:flex-start;width:100%;',
      'max-width:calc(var(--dsh-composer-card-max-width) + var(--dsh-composer-side-clearance) + var(--dsh-composer-side-clearance));',
      'padding:0 var(--dsh-composer-side-clearance);}',
      '.dsh-ln-pill{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 12px;',
      'border:1px solid var(--dsw-alias-border-l1);border-radius:999px;',
      'background:var(--dsw-specific-menu);color:var(--dsw-alias-label-secondary);',
      'font-family:inherit;font-size:12px;line-height:1;cursor:pointer;box-shadow:var(--dsw-elevation-panel);}',
      '.dsh-ln-pill:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);}',
      '.dsh-ln-pill:disabled{cursor:default;opacity:.8;}',
      '.dsh-ln-card{box-sizing:border-box;width:100%;display:flex;flex-direction:column;gap:6px;',
      'padding:10px 12px;border-radius:var(--dsw-radius-lg);background:var(--dsw-specific-menu);',
      'box-shadow:var(--dsw-elevation-panel);}',
      '.dsh-ln-text{font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);white-space:pre-wrap;}',
      '.dsh-ln-error{font-size:13px;line-height:20px;color:var(--dsw-alias-state-error-primary);}',
      '.dsh-ln-row{display:flex;align-items:center;gap:8px;min-width:0;font-size:12px;line-height:16px;color:var(--dsw-alias-label-tertiary);}',
      '.dsh-ln-meta{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.dsh-ln-act{flex:none;padding:2px 6px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);',
      'font-family:inherit;font-size:12px;line-height:16px;cursor:pointer;}',
      '.dsh-ln-act:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);}',
      '.dsh-ln-act:disabled{opacity:.5;cursor:default;background:transparent;color:var(--dsw-alias-label-tertiary);}',
      '.dsh-ln-spin{flex:none;width:10px;height:10px;border:1.5px solid currentColor;border-top-color:transparent;',
      'border-radius:50%;animation:dsh-ln-spin .9s linear infinite;}',
      '@keyframes dsh-ln-spin{to{transform:rotate(360deg)}}',
      '.dsh-ln-glyph{flex:none;display:inline-flex;color:var(--dsw-alias-label-tertiary);}',
      '.dsh-ln-pill:hover .dsh-ln-glyph{color:var(--dsw-alias-label-secondary);}',
    ].join('')

    /** Same eye mark as the plugin icon, at control size. */
    function EyeGlyph() {
      return h('svg', {
        viewBox: '0 0 16 16', width: 13, height: 13, 'aria-hidden': true, className: 'dsh-ln-glyph',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinejoin: 'round',
      },
      h('path', { d: 'M1.6 8C3 5.2 5.3 3.6 8 3.6S13 5.2 14.4 8C13 10.8 10.7 12.4 8 12.4S3 10.8 1.6 8Z' }),
      h('circle', { cx: 8, cy: 8, r: 1.9, fill: 'currentColor', stroke: 'none' }))
    }

    /**
     * Diff one settled command result into the narration and its fact line.
     * @param result - The command's normalized outcome.
     */
    function splitResult(result) {
      const text = String(result?.text ?? '')
      const cut = text.indexOf('\n\n')
      const body = cut >= 0 ? text.slice(0, cut) : text
      const rest = cut >= 0 ? text.slice(cut + 2) : ''
      return { body: body.trim(), meta: rest.split('\n').filter(Boolean).join(' · ') }
    }

    function NowDock(props) {
      const t = props.t
      const ask = props.ask
      const [phase, setPhase] = React.useState('idle')
      const [body, setBody] = React.useState('')
      const [meta, setMeta] = React.useState('')
      const [failure, setFailure] = React.useState('')
      const alive = React.useRef(true)
      const running = React.useRef(false)

      React.useEffect(() => {
        alive.current = true
        return () => { alive.current = false }
      }, [])

      const execute = React.useCallback(async () => {
        if (running.current) return
        running.current = true
        setPhase('loading')
        setFailure('')
        try {
          const outcome = await ask()
          if (!alive.current) return
          if (!outcome || outcome.ok !== true || outcome.value === undefined) {
            const reason = outcome && outcome.ok === false ? String(outcome.error?.message ?? '') : ''
            setFailure(reason || t('state.failed'))
            setPhase('error')
            return
          }
          const result = outcome.value.result
          if (!result || result.kind !== 'success') {
            setFailure(String(result?.text ?? '') || t('state.failed'))
            setPhase('error')
            return
          }
          const split = splitResult(result)
          setBody(split.body)
          setMeta(split.meta)
          setPhase('done')
        } catch (error) {
          if (!alive.current) return
          const reason = String(error && error.message ? error.message : error)
          setFailure(reason || t('state.failed'))
          setPhase('error')
        } finally {
          running.current = false
        }
      }, [ask, t])

      const reset = React.useCallback(() => {
        setPhase('idle')
        setFailure('')
      }, [])

      const style = h('style', null, CSS)

      // First read: the pill itself reports progress. A refresh instead keeps
      // the open card (same narration) and moves progress into its fact line.
      if (phase === 'idle' || (phase === 'loading' && body === '')) {
        return h('div', { className: 'dsh-ln-dock' }, style, h(
          'button',
          {
            type: 'button',
            className: 'dsh-ln-pill',
            disabled: phase === 'loading',
            title: t('action.label'),
            onClick: () => { void execute() },
          },
          phase === 'loading' ? h('span', { className: 'dsh-ln-spin' }) : h(EyeGlyph),
          h('span', null, phase === 'loading' ? t('state.loading') : t('action.label')),
        ))
      }

      const failed = phase === 'error'
      const refreshing = phase === 'loading'
      return h('div', { className: 'dsh-ln-dock' }, style, h(
        'div',
        { className: 'dsh-ln-card', role: 'status', 'aria-live': 'polite', 'aria-label': t('state.aria') },
        h('div', { className: failed ? 'dsh-ln-error' : 'dsh-ln-text' }, failed ? failure : body),
        h(
          'div',
          { className: 'dsh-ln-row' },
          refreshing
            ? h('span', { className: 'dsh-ln-spin' })
            : null,
          h('span', { className: 'dsh-ln-meta' }, failed ? '' : (refreshing ? t('state.loading') : meta)),
          h('button', {
            type: 'button',
            className: 'dsh-ln-act',
            disabled: refreshing,
            onClick: () => { void execute() },
          }, failed ? t('action.retry') : t('action.again')),
          h('button', {
            type: 'button',
            className: 'dsh-ln-act',
            title: t('action.close'),
            'aria-label': t('action.close'),
            onClick: reset,
          }, '×'),
        ),
      ))
    }

    const plugin = {
      // Cordis refuses a service proxy property the plugin did not inject, so
      // the remote namespace must be named exactly as it is read below.
      inject: ['slots', 'locale', 'remote', 'remote.commands'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), 'local-now-desktop: dictionaries')

        /** The active UI language decides which language the narrator answers in. */
        const language = () => {
          try {
            const active = ctx.locale.getLocale?.()?.active
            return /^en\b/iu.test(String(active ?? '')) ? 'en' : 'zh'
          } catch {
            return 'zh'
          }
        }

        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock',
          id: 'local-now',
          order: 20,
          locale: NS,
          inject: (sessionId) => ({
            sessionId,
            ask: async () => {
              if (!sessionId) return { ok: false, error: { code: 'no-session', message: 'no chat' } }
              const commands = ctx.remote?.commands
              if (!commands || typeof commands.execute !== 'function') {
                return { ok: false, error: { code: 'no-commands', message: 'command service unavailable' } }
              }
              return await commands.execute(sessionId, `/now ${language()}`, [])
            },
          }),
        }, NowDock))
      },
    }

    return plugin
  },
})
