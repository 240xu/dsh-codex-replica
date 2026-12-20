window.__ModuleLoader__.load({
  id: '@local/dsh-codex-replica',
  factory(require) {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    const React = require('react')
    const h = React.createElement
    const NS = 'codex-replica.settings'
    const zh = {
      nav: 'Codex Replica',
      title: 'Codex Replica 供应商桥接',
      intro: '把来源供应商的模型与账号，交给 Codex Replica 的 Codex Responses 协议层处理。',
      loading: '正在读取配置…',
      unavailable: '设置接口不可用。',
      retry: '重试',
      save: '保存配置',
      saving: '保存中…',
      saved: '配置已保存，桥接插件将重新加载。',
      discard: '重置修改',
      add: '添加绑定',
      remove: '移除',
      noBindings: '尚未配置供应商绑定。',
      readonly: '当前配置层不可写。',
      account: 'ChatGPT 订阅账号',
      signedIn: '已登录',
      signedOut: '未登录，请先在「设置 → Codex 订阅」登录。',
      expires: '有效期至',
      source: '来源供应商',
      sourceHint: '模型目录与认证来源，例如 openai-codex 或 wbcn',
      provider: '桥接路由 ID',
      providerHint: '新 provider id，不能是 openai-codex',
      displayName: '显示名称',
      auth: '认证方式',
      authApiKey: 'API Key',
      authSubscription: 'ChatGPT 订阅',
      baseURL: '上游 Base URL',
      apiKeyEnv: 'API Key 凭证引用',
      shaping: 'Codex 协议整形',
      applyPatch: 'custom apply_patch',
      toolSearch: 'native tool_search',
      webSearch: 'hosted web_search',
      deferTools: '延迟工具',
      toolsContext: '开发者工具上下文',
      skills: 'skills 指令',
      error: '操作失败',
    }
    const en = {
      nav: 'Codex Replica',
      title: 'Codex Replica provider bridge',
      intro: 'Route a source provider model and account through Codex Replica’s Codex Responses protocol layer.',
      loading: 'Loading configuration…',
      unavailable: 'Settings API unavailable.',
      retry: 'Retry',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved. The bridge plugin is reloading.',
      discard: 'Discard',
      add: 'Add binding',
      remove: 'Remove',
      noBindings: 'No provider bindings configured.',
      readonly: 'This configuration layer is read-only.',
      account: 'ChatGPT subscription account',
      signedIn: 'Signed in',
      signedOut: 'Not signed in. Sign in under Settings → Codex subscription.',
      expires: 'Expires',
      source: 'Source provider',
      sourceHint: 'Model catalog and auth source, e.g. openai-codex or wbcn',
      provider: 'Bridge route ID',
      providerHint: 'New provider id; must not be openai-codex',
      displayName: 'Display name',
      auth: 'Authentication',
      authApiKey: 'API key',
      authSubscription: 'ChatGPT subscription',
      baseURL: 'Upstream base URL',
      apiKeyEnv: 'API key credential reference',
      shaping: 'Codex protocol shaping',
      applyPatch: 'custom apply_patch',
      toolSearch: 'native tool_search',
      webSearch: 'hosted web_search',
      deferTools: 'Deferred tools',
      toolsContext: 'Developer tools context',
      skills: 'Skills instructions',
      error: 'Operation failed',
    }
    const css = `
      .crb-page{display:flex;flex-direction:column;gap:16px;max-width:920px}
      .crb-head h2{font-size:18px;font-weight:600;margin:0 0 4px;color:var(--dsw-alias-label-primary)}
      .crb-head p,.crb-muted{font-size:12px;line-height:1.5;margin:0;color:var(--dsw-alias-label-secondary)}
      .crb-card{border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-lg);padding:14px;display:flex;flex-direction:column;gap:12px;background:var(--dsw-alias-bg-module-platform)}
      .crb-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px}
      .crb-field{display:flex;flex-direction:column;gap:3px;min-width:0}
      .crb-label{font-size:12px;font-weight:500;color:var(--dsw-alias-label-primary)}
      .crb-input{box-sizing:border-box;width:100%;height:32px;padding:0 9px;border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px}
      .crb-input:focus{outline:none;border-color:var(--dsw-alias-state-business-primary)}
      .crb-hint{font-size:11px;line-height:1.4;color:var(--dsw-alias-label-tertiary)}
      .crb-checks{display:flex;flex-wrap:wrap;gap:6px}
      .crb-check{display:flex;align-items:center;gap:6px;padding:5px 8px;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);font-size:12px;color:var(--dsw-alias-label-primary)}
      .crb-check input{accent-color:var(--dsw-alias-brand-primary)}
      .crb-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
      .crb-btn{box-sizing:border-box;cursor:pointer;border:none;border-radius:var(--dsw-radius-md);height:32px;padding:0 12px;font:inherit;font-size:13px;background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground)}
      .crb-btn:disabled{opacity:.4;cursor:default}
      .crb-btnGhost{background:0 0;color:var(--dsw-alias-label-primary);border:.5px solid var(--dsw-alias-border-l3)}
      .crb-status{font-size:12px;color:var(--dsw-alias-label-secondary)}
      .crb-error{font-size:12px;color:var(--dsw-alias-state-error-primary)}
    `
    function defaultBinding(existing) {
      const base = 'codex-replica-custom'
      let provider = base
      let suffix = 2
      while ((existing || []).some((binding) => binding.provider === provider)) provider = `${base}-${suffix++}`
      return {
        provider,
        upstreamProvider: 'openai-codex',
        displayName: provider,
        transport: 'responses',
        auth: 'subscription',
        baseURL: 'https://chatgpt.com/backend-api',
        freeformApplyPatch: true,
        namespaces: true,
        toolSearch: true,
        toolSearchCall: true,
        toolSearchOutput: true,
        goalObjectiveContext: true,
        hostedWebSearch: true,
        toolsContext: true,
        skillsInstructions: true,
        deferTools: true,
        enabled: true,
      }
    }
    function sourceOptions(binding, sources) {
      const options = Array.isArray(sources) ? sources.slice() : []
      if (binding.upstreamProvider && !options.some((source) => source.id === binding.upstreamProvider)) {
        options.push({ id: binding.upstreamProvider, name: binding.upstreamProvider })
      }
      return options
    }
    function sourceLabel(source) {
      if (source.name && source.name !== source.id) return `${source.name} (${source.id})`
      return source.id
    }
    function BridgeSection(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => zh[key] ?? key
      const [state, setState] = React.useState({
        loading: true, error: null, saving: false, saved: false, dirty: false,
        writable: false, bindings: [], sources: [], account: null, revision: 0,
      })
      const fetchBridge = React.useCallback(() => {
        return fetch('/api/codex-replica/bridge', { credentials: 'same-origin', headers: { accept: 'application/json' } })
          .then(async (response) => {
            const payload = await response.json().catch(() => ({}))
            if (!response.ok || payload.ok === false) throw new Error(payload.error || `HTTP ${response.status}`)
            return payload
          })
      }, [])
      const load = React.useCallback(() => {
        let cancelled = false
        setState((previous) => ({ ...previous, loading: true, error: null, saved: false, dirty: false }))
        fetchBridge()
          .then((payload) => {
            if (cancelled) return
            setState((previous) => ({
              ...previous,
              loading: false,
              writable: payload.writable === true,
              bindings: Array.isArray(payload.bindings) ? payload.bindings : [],
              sources: Array.isArray(payload.sources) ? payload.sources : [],
              account: payload.account ?? null,
              error: null,
              dirty: false,
              saved: false,
              revision: previous.revision + 1,
            }))
          })
          .catch((error) => {
            if (cancelled) return
            setState((previous) => ({ ...previous, loading: false, error: error.message || String(error) }))
          })
        return () => { cancelled = true }
      }, [fetchBridge])
      React.useEffect(() => load(), [load])
      const update = (index, patch) => {
        setState((previous) => {
          if (!previous.writable || previous.saving) return previous
          const bindings = previous.bindings.map((binding, position) => {
            if (position !== index) return binding
            const next = { ...binding, ...patch }
            for (const key of Object.keys(patch)) {
              if (patch[key] === undefined) delete next[key]
            }
            return next
          })
          return { ...previous, bindings, dirty: true, saved: false, error: null, revision: previous.revision + 1 }
        })
      }
      const updateSource = (index, value) => {
        const patch = { upstreamProvider: value }
        if (value === 'openai-codex') {
          patch.auth = 'subscription'
          patch.baseURL = 'https://chatgpt.com/backend-api'
          patch.apiKeyEnv = undefined
        } else if (value === 'wbcn') {
          patch.auth = 'api-key'
          patch.baseURL = 'https://workbuddy.sepic.space/v1'
          patch.apiKeyEnv = 'WBCN_API_KEY'
        }
        update(index, patch)
      }
      const updateAuth = (index, value) => {
        if (value === 'subscription') {
          update(index, { auth: value, apiKeyEnv: undefined })
          return
        }
        update(index, { auth: value })
      }
      const add = () => {
        setState((previous) => {
          if (!previous.writable || previous.saving) return previous
          return {
            ...previous,
            bindings: [...previous.bindings, defaultBinding(previous.bindings)],
            dirty: true,
            saved: false,
            error: null,
            revision: previous.revision + 1,
          }
        })
      }
      const remove = (index) => {
        setState((previous) => {
          if (!previous.writable || previous.saving) return previous
          return {
            ...previous,
            bindings: previous.bindings.filter((_, position) => position !== index),
            dirty: true,
            saved: false,
            error: null,
            revision: previous.revision + 1,
          }
        })
      }
      const save = async () => {
        if (!state.writable || state.saving) return
        const submitted = state.bindings
        const submittedRevision = state.revision
        setState((previous) => ({ ...previous, saving: true, error: null, saved: false }))
        try {
          const response = await fetch('/api/codex-replica/bridge', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ bindings: submitted }),
          })
          const payload = await response.json().catch(() => ({}))
          if (!response.ok || payload.ok === false) throw new Error(payload.error || `HTTP ${response.status}`)
          let refreshed
          try {
            refreshed = await fetchBridge()
          } catch {
            refreshed = undefined
          }
          setState((previous) => {
            if (previous.revision !== submittedRevision) {
              // Edits arrived while the save was in flight; keep them visible
              // instead of silently replacing them with the server snapshot.
              return { ...previous, saving: false, saved: true, error: null }
            }
            if (refreshed !== undefined) {
              return {
                ...previous,
                saving: false,
                dirty: false,
                saved: true,
                error: null,
                writable: refreshed.writable === true,
                bindings: Array.isArray(refreshed.bindings)
                  ? refreshed.bindings
                  : Array.isArray(payload.bindings) ? payload.bindings : previous.bindings,
                sources: Array.isArray(refreshed.sources) ? refreshed.sources : previous.sources,
                account: refreshed.account !== undefined ? refreshed.account : (previous.account ?? null),
                revision: previous.revision + 1,
              }
            }
            const bindings = Array.isArray(payload.bindings) ? payload.bindings : previous.bindings
            const ownProviders = new Set(bindings.map((binding) => binding.provider))
            return {
              ...previous,
              saving: false,
              dirty: false,
              saved: true,
              bindings,
              sources: previous.sources.filter((source) => !ownProviders.has(source.id)),
              revision: previous.revision + 1,
            }
          })
        } catch (error) {
          setState((previous) => ({ ...previous, saving: false, error: error.message || String(error) }))
        }
      }
      const reset = () => load()
      const accountText = state.account?.signedIn
        ? `${t('signedIn')}${state.account.email ? `: ${state.account.email}` : ''}${state.account.expiresAt ? ` · ${t('expires')} ${new Date(state.account.expiresAt).toLocaleString()}` : ''}`
        : t('signedOut')
      const locked = !state.writable || state.saving
      return h('div', { className: 'crb-page' },
        h('style', null, css),
        h('div', { className: 'crb-head' },
          h('h2', null, t('title')),
          h('p', null, t('intro')),
          h('p', { className: 'crb-muted', style: { marginTop: 6 } }, `${t('account')}: ${accountText}`),
        ),
        state.loading
          ? h('p', { className: 'crb-status', role: 'status' }, t('loading'))
          : state.error && state.bindings.length === 0
            ? h('div', { className: 'crb-row' },
                h('p', { className: 'crb-error', role: 'alert' }, `${t('error')}: ${state.error}`),
                h('button', { className: 'crb-btn crb-btnGhost', type: 'button', onClick: reset }, t('retry')))
            : h(React.Fragment, null,
                !state.writable && h('p', { className: 'crb-error' }, t('readonly')),
                state.bindings.length === 0 && h('p', { className: 'crb-status' }, t('noBindings')),
                state.bindings.map((binding, index) => h('section', { className: 'crb-card', key: index },
                  h('div', { className: 'crb-row', style: { justifyContent: 'space-between' } },
                    h('strong', null, `${binding.displayName || binding.provider || `#${index + 1}`}`),
                    h('button', { className: 'crb-btn crb-btnGhost', type: 'button', disabled: locked, onClick: () => remove(index) }, t('remove'))),
                  h('div', { className: 'crb-grid' },
                    h('label', { className: 'crb-field' },
                      h('span', { className: 'crb-label' }, t('source')),
                      h('select', { className: 'crb-input', value: binding.upstreamProvider ?? '', disabled: locked, onChange: (event) => updateSource(index, event.target.value) },
                        sourceOptions(binding, state.sources).map((source) => h('option', { key: source.id, value: source.id }, sourceLabel(source)))),
                      h('span', { className: 'crb-hint' }, t('sourceHint'))),
                    h('label', { className: 'crb-field' },
                      h('span', { className: 'crb-label' }, t('provider')),
                      h('input', { className: 'crb-input', value: binding.provider ?? '', disabled: locked, onChange: (event) => update(index, { provider: event.target.value }) }),
                      h('span', { className: 'crb-hint' }, t('providerHint'))),
                    h('label', { className: 'crb-field' },
                      h('span', { className: 'crb-label' }, t('displayName')),
                      h('input', { className: 'crb-input', value: binding.displayName ?? '', disabled: locked, onChange: (event) => update(index, { displayName: event.target.value }) })),
                    h('label', { className: 'crb-field' },
                      h('span', { className: 'crb-label' }, t('auth')),
                      h('select', { className: 'crb-input', value: binding.auth ?? 'api-key', disabled: locked, onChange: (event) => updateAuth(index, event.target.value) },
                        h('option', { value: 'subscription' }, t('authSubscription')),
                        h('option', { value: 'api-key' }, t('authApiKey')))),
                    h('label', { className: 'crb-field' },
                      h('span', { className: 'crb-label' }, t('baseURL')),
                      h('input', { className: 'crb-input', value: binding.baseURL ?? '', disabled: locked, onChange: (event) => update(index, { baseURL: event.target.value }) })),
                    (binding.auth ?? 'api-key') === 'api-key' && h('label', { className: 'crb-field' },
                      h('span', { className: 'crb-label' }, t('apiKeyEnv')),
                      h('input', { className: 'crb-input', value: binding.apiKeyEnv ?? '', disabled: locked, onChange: (event) => update(index, { apiKeyEnv: event.target.value }) })),
                  ),
                  h('div', { className: 'crb-field' },
                    h('span', { className: 'crb-label' }, t('shaping')),
                    h('div', { className: 'crb-checks' },
                      [['freeformApplyPatch', 'applyPatch'], ['toolSearch', 'toolSearch'], ['hostedWebSearch', 'webSearch'], ['deferTools', 'deferTools'], ['toolsContext', 'toolsContext'], ['skillsInstructions', 'skills']].map(([field, label]) =>
                        h('label', { className: 'crb-check', key: field },
                          h('input', { type: 'checkbox', checked: binding[field] !== false, disabled: locked, onChange: (event) => update(index, { [field]: event.target.checked }) }),
                          t(label))))
                  )
                )),
                h('div', { className: 'crb-row' },
                  h('button', { className: 'crb-btn crb-btnGhost', type: 'button', disabled: locked, onClick: add }, t('add')),
                  h('button', { className: 'crb-btn', type: 'button', disabled: state.saving || !state.dirty || !state.writable, onClick: save }, state.saving ? t('saving') : t('save')),
                  h('button', { className: 'crb-btn crb-btnGhost', type: 'button', disabled: !state.writable || state.saving || !state.dirty, onClick: reset }, t('discard')),
                  h('span', { className: 'crb-status', role: 'status', 'aria-live': 'polite' },
                    state.saved ? t('saved') : state.error ? `${t('error')}: ${state.error}` : ''))
              )
      )
    }
    const inject = ['slots', 'locale']
    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'codex-replica: settings locale')
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'codex-replica',
        order: 35,
        label: () => ctx.locale.bind(NS)('nav'),
        locale: NS,
      }, BridgeSection))
    }
    exports.inject = inject
    exports.apply = apply
    return module.exports
  },
})
