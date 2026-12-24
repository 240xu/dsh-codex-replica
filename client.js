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
      discard: '放弃修改',
      add: '添加绑定',
      remove: '移除',
      enabled: '启用绑定',
      noBindings: '尚未配置供应商绑定。',
      readonly: '当前配置层不可写。',
      account: 'ChatGPT 订阅账号',
      signedIn: '已登录',
      signedOut: '仅订阅路由需要登录；请先在「设置 → Codex 订阅」登录。',
      expires: '有效期至',
      source: '来源供应商',
      selectSource: '选择来源供应商…',
      sourceHint: '来源供应商提供模型目录与认证；从已注册的 DSH 供应商选择',
      provider: '桥接路由 ID',
      providerHint: '唯一的桥接路由 ID，不能是 openai-codex',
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
      errorProviderInvalid: '桥接路由 ID 格式无效：请以字母或数字开头，只能包含字母、数字、点、下划线或连字符（最长 80 个字符）。',
      errorProviderReserved: '不能使用 openai-codex 作为桥接路由 ID，请换一个别名。',
      errorProviderSame: '桥接路由 ID 不能与来源供应商相同。',
      errorDuplicateProvider: '桥接路由 ID 重复，请为每个绑定使用唯一的路由 ID。',
      errorSourceInvalid: '来源供应商格式无效。',
      errorBaseURLRequired: '上游 Base URL 不能为空。',
      errorBaseURLInvalid: '上游 Base URL 必须是有效的 http(s) 地址。',
      errorBaseURLHTTPS: 'ChatGPT 订阅认证必须使用 https 地址。',
      errorAPIKeyRequired: 'API Key 认证需要填写凭证引用。',
      errorFields: '无法保存配置，请检查标出的字段。',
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
      enabled: 'Enable binding',
      noBindings: 'No provider bindings configured.',
      readonly: 'This configuration layer is read-only.',
      account: 'ChatGPT subscription account',
      signedIn: 'Signed in',
      signedOut: 'Required only for the subscription route. Sign in under Settings → Codex subscription.',
      expires: 'Expires',
      source: 'Source provider',
      selectSource: 'Select a source provider…',
      sourceHint: 'Source provider supplies the model catalog and auth from registered DSH providers',
      provider: 'Bridge route ID',
      providerHint: 'Unique bridge route id; must not be openai-codex',
      displayName: 'Display name',
      auth: 'Authentication',
      authApiKey: 'API key',
      authSubscription: 'ChatGPT subscription',
      baseURL: 'Upstream base URL',
      apiKeyEnv: 'API key credential reference',
      shaping: 'Codex protocol shaping',
      applyPatch: 'Custom apply_patch',
      toolSearch: 'Native tool_search',
      webSearch: 'Hosted web_search',
      deferTools: 'Deferred tools',
      toolsContext: 'Developer tools context',
      skills: 'Skills instructions',
      error: 'Operation failed',
      errorProviderInvalid: 'Bridge route id must start with a letter or digit and contain only letters, digits, dots, underscores, or hyphens (up to 80 characters).',
      errorProviderReserved: 'openai-codex is owned by another provider; choose an alias bridge route id.',
      errorProviderSame: 'Bridge route id must differ from the source provider.',
      errorDuplicateProvider: 'Bridge route ids must be unique.',
      errorSourceInvalid: 'Source provider format is invalid.',
      errorBaseURLRequired: 'Upstream base URL is required.',
      errorBaseURLInvalid: 'Upstream base URL must be a valid http(s) URL.',
      errorBaseURLHTTPS: 'ChatGPT subscription auth requires an https URL.',
      errorAPIKeyRequired: 'API key auth requires a credential reference.',
      errorFields: 'Could not save. Check the highlighted fields.',
    }
    const css = `
      .crb-page{display:flex;flex-direction:column;gap:24px;max-width:720px}
      .crb-head h2{font-size:16px;line-height:24px;font-weight:500;margin:0 0 4px;color:var(--dsw-alias-label-primary)}
      .crb-head p{margin:0;font-size:14px;line-height:22px;color:var(--dsw-alias-label-tertiary)}
      .crb-head .crb-muted{margin-top:6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
      .crb-card{border:0;border-radius:var(--dsw-radius-lg);padding:14px 16px;display:flex;flex-direction:column;gap:14px;background:var(--dsw-alias-bg-module-platform)}
      .crb-cardTitle{font-size:14px;line-height:22px;font-weight:500;margin:0;color:var(--dsw-alias-label-primary)}
      .crb-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;align-items:start}
      .crb-field{display:flex;flex-direction:column;gap:6px;min-width:0}
      .crb-label{font-size:12px;line-height:18px;font-weight:500;color:var(--dsw-alias-label-secondary)}
      .crb-input{box-sizing:border-box;width:100%;height:32px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;line-height:22px}
      .crb-input:focus{outline:none;border-color:var(--dsw-alias-state-business-primary)}
      .crb-input[aria-invalid='true']{border-color:var(--dsw-alias-state-error-primary)}
      .crb-input:disabled{opacity:.6;cursor:default}
      .crb-hint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
      .crb-checks{display:flex;flex-wrap:wrap;gap:8px}
      .crb-check{display:flex;align-items:center;gap:8px;padding:5px 8px;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary)}
      .crb-check input{width:16px;height:16px;margin:0;accent-color:var(--dsw-alias-button-primary-fill)}
      .crb-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
      .crb-footer{position:sticky;bottom:0;z-index:2;gap:8px 12px;margin-top:4px;padding:12px 0 10px;border-top:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-settings-card-fill)}
      .crb-footer::after{content:'';position:absolute;top:100%;left:0;right:0;height:100vh;background:inherit;pointer-events:none}
      .crb-footer .crb-status{flex:1 1 200px;min-width:0}
      .crb-page :is(input,select,button){scroll-margin-bottom:84px}
      .crb-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:4px;cursor:pointer;border:none;border-radius:var(--dsw-radius-md);height:36px;padding:0 14px;font:inherit;font-size:14px;line-height:22px;background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground)}
      @media (hover:hover){.crb-btn:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover)}}
      .crb-btn:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}
      .crb-btn:disabled{opacity:.4;cursor:default}
      .crb-btnGhost{background:0 0;color:var(--dsw-alias-label-primary);border:.5px solid var(--dsw-alias-border-l3)}
      @media (hover:hover){.crb-btnGhost:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}
      .crb-btnSmall{height:28px;padding:0 10px;border-radius:var(--dsw-radius-sm);font-size:12px;line-height:18px}
      .crb-btnDanger{color:var(--dsw-alias-state-error-primary)}
      @media (hover:hover){.crb-btnDanger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger)}}
      .crb-status{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
      .crb-notice{font-size:12px;line-height:18px;margin:0;color:var(--dsw-alias-state-warn-label)}
      .crb-error{font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}
    `
    function defaultBinding(existing) {
      const base = 'codex-replica-custom'
      let provider = base
      let suffix = 2
      while ((existing || []).some((binding) => binding.provider === provider)) provider = `${base}-${suffix++}`
      return {
        provider,
        upstreamProvider: '',
        displayName: provider,
        transport: 'responses',
        auth: 'api-key',
        baseURL: '',
        apiKeyEnv: '',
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
    function decodeBridgeError(raw, t, bindings) {
      const message = typeof raw === 'string' ? raw : String(raw ?? '')
      const fieldError = (index, field, key) => ({
        message: t(key),
        field: { index, field },
      })
      let match = /^bindings\[(\d+)\]\.provider must be a provider id matching /.exec(message)
      if (match) return fieldError(Number(match[1]), 'provider', 'errorProviderInvalid')
      match = /^bindings\[(\d+)\]\.upstreamProvider must be a provider id matching /.exec(message)
      if (match) return fieldError(Number(match[1]), 'source', 'errorSourceInvalid')
      match = /^bindings\[(\d+)\]\.provider "(.+)" is owned by another provider plugin/.exec(message)
      if (match) return fieldError(Number(match[1]), 'provider', 'errorProviderReserved')
      match = /^bindings\[(\d+)\]\.provider must differ from upstreamProvider/.exec(message)
      if (match) return fieldError(Number(match[1]), 'provider', 'errorProviderSame')
      match = /^duplicate bridge provider id "(.+)"$/.exec(message)
      if (match) {
        const indexes = []
        for (let index = 0; index < bindings.length; index += 1) {
          if (bindings[index]?.provider === match[1]) indexes.push(index)
        }
        const index = indexes.length > 1 ? indexes[1] : indexes[0]
        if (index !== undefined) return fieldError(index, 'provider', 'errorDuplicateProvider')
      }
      match = /^bindings\[(\d+)\]\.baseURL is required$/.exec(message)
      if (match) return fieldError(Number(match[1]), 'baseURL', 'errorBaseURLRequired')
      match = /^bindings\[(\d+)\]\.baseURL must be an absolute URL$/.exec(message)
      if (match) return fieldError(Number(match[1]), 'baseURL', 'errorBaseURLInvalid')
      match = /^bindings\[(\d+)\]\.baseURL must be an http\(s\) URL$/.exec(message)
      if (match) return fieldError(Number(match[1]), 'baseURL', 'errorBaseURLInvalid')
      match = /^bindings\[(\d+)\]\.baseURL must be an https URL for subscription auth$/.exec(message)
      if (match) return fieldError(Number(match[1]), 'baseURL', 'errorBaseURLHTTPS')
      match = /^bindings\[(\d+)\]\.apiKeyEnv is required for api-key auth$/.exec(message)
      if (match) return fieldError(Number(match[1]), 'apiKeyEnv', 'errorAPIKeyRequired')
      return { message, field: null }
    }
    function BridgeSection(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => zh[key] ?? key
      const [state, setState] = React.useState({
        loading: true, error: null, fieldError: null, saving: false, saved: false, dirty: false,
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
        setState((previous) => ({ ...previous, loading: true, error: null, fieldError: null, saved: false, dirty: false }))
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
              fieldError: null,
              dirty: false,
              saved: false,
              revision: previous.revision + 1,
            }))
          })
          .catch((error) => {
            if (cancelled) return
            setState((previous) => ({ ...previous, loading: false, error: error.message || String(error), fieldError: null }))
          })
        return () => { cancelled = true }
      }, [fetchBridge])
      React.useEffect(() => load(), [load])
      React.useEffect(() => {
        if (state.fieldError === null) return
        const node = globalThis.document?.getElementById(`crb-${state.fieldError.index}-${state.fieldError.field}`)
        if (typeof node?.focus !== 'function') return
        node.focus()
        if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'center' })
      }, [state.fieldError])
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
          return { ...previous, bindings, dirty: true, saved: false, error: null, fieldError: null, revision: previous.revision + 1 }
        })
      }
      const updateSource = (index, value) => {
        const patch = { upstreamProvider: value }
        if (value === 'openai-codex') {
          patch.auth = 'subscription'
          patch.baseURL = 'https://chatgpt.com/backend-api'
          patch.apiKeyEnv = undefined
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
            fieldError: null,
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
            fieldError: null,
            revision: previous.revision + 1,
          }
        })
      }
      const save = async () => {
        if (!state.writable || state.saving) return
        const submitted = state.bindings
        const submittedRevision = state.revision
        setState((previous) => ({ ...previous, saving: true, error: null, fieldError: null, saved: false }))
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
          const raw = error.message || String(error)
          const decoded = decodeBridgeError(raw, t, submitted)
          const fieldError = decoded.field === null
            ? null
            : { ...decoded.field, message: decoded.message }
          setState((previous) => ({
            ...previous,
            saving: false,
            error: fieldError === null ? decoded.message : t('errorFields'),
            fieldError,
          }))
        }
      }
      const reset = () => load()
      const subscriptionEnabled = state.bindings.some((binding) => (binding.auth ?? 'api-key') === 'subscription' && binding.enabled !== false)
      const accountText = state.account?.signedIn
        ? `${t('signedIn')}${state.account.email ? `: ${state.account.email}` : ''}${state.account.expiresAt ? ` · ${t('expires')} ${new Date(state.account.expiresAt).toLocaleString()}` : ''}`
        : t('signedOut')
      const locked = !state.writable || state.saving
      return h('div', { className: 'crb-page', 'aria-busy': state.loading },
        h('style', null, css),
        h('div', { className: 'crb-head' },
          h('h2', null, t('title')),
          h('p', null, t('intro')),
          subscriptionEnabled && h('p', { className: 'crb-muted', style: { marginTop: 6 } }, `${t('account')}: ${accountText}`),
        ),
        state.loading
          ? h('p', { className: 'crb-status', role: 'status' }, t('loading'))
          : state.error && state.bindings.length === 0
            ? h('div', { className: 'crb-row' },
                h('p', { className: 'crb-error', role: 'alert' }, `${t('error')}: ${state.error}`),
                h('button', { className: 'crb-btn crb-btnGhost', type: 'button', onClick: reset }, t('retry')))
            : h(React.Fragment, null,
                !state.writable && h('p', { className: 'crb-notice' }, t('readonly')),
                state.bindings.length === 0 && h('p', { className: 'crb-status' }, t('noBindings')),
                state.bindings.map((binding, index) => {
                  const title = `${binding.displayName || binding.provider || `#${index + 1}`}`
                  const titleId = `crb-${index}-title`
                  const shapingId = `crb-${index}-shaping`
                  const field = (name, label, control, hint) => {
                    const id = `crb-${index}-${name}`
                    const hintId = `${id}-hint`
                    const errorId = `${id}-error`
                    const fieldError = state.fieldError !== null
                      && state.fieldError.index === index
                      && state.fieldError.field === name
                      ? state.fieldError.message
                      : undefined
                    const describedBy = [
                      hint === undefined ? undefined : hintId,
                      fieldError === undefined ? undefined : errorId,
                    ].filter(Boolean).join(' ') || undefined
                    return h('div', { className: 'crb-field' },
                      h('label', { className: 'crb-label', htmlFor: id }, t(label)),
                      control(id, describedBy, fieldError !== undefined),
                      hint === undefined ? null : h('span', { className: 'crb-hint', id: hintId }, t(hint)),
                      fieldError === undefined ? null : h('span', { className: 'crb-error', id: errorId }, fieldError))
                  }
                  return h('section', { className: 'crb-card', key: index, 'aria-labelledby': titleId },
                    h('div', { className: 'crb-row', style: { justifyContent: 'space-between' } },
                      h('h3', { className: 'crb-cardTitle', id: titleId }, title),
                      h('div', { className: 'crb-row' },
                        h('label', { className: 'crb-check' },
                          h('input', {
                            id: `crb-${index}-enabled`,
                            type: 'checkbox',
                            checked: binding.enabled !== false,
                            disabled: locked,
                            onChange: (event) => update(index, { enabled: event.target.checked }),
                          }),
                          t('enabled')),
                        h('button', { className: 'crb-btn crb-btnGhost crb-btnSmall crb-btnDanger', type: 'button', disabled: locked, 'aria-label': `${t('remove')} ${title}`, onClick: () => remove(index) }, t('remove')))),
                    h('div', { className: 'crb-grid' },
                      field('source', 'source', (id, describedBy, invalid) => h('select', {
                        id,
                        className: 'crb-input',
                        value: binding.upstreamProvider ?? '',
                        disabled: locked,
                        'aria-describedby': describedBy,
                        'aria-invalid': invalid ? 'true' : undefined,
                        onChange: (event) => updateSource(index, event.target.value),
                      },
                      h('option', { value: '' }, t('selectSource')),
                      sourceOptions(binding, state.sources).map((source) => h('option', { key: source.id, value: source.id }, sourceLabel(source)))), 'sourceHint'),
                      field('provider', 'provider', (id, describedBy, invalid) => h('input', {
                        id,
                        className: 'crb-input',
                        value: binding.provider ?? '',
                        disabled: locked,
                        'aria-describedby': describedBy,
                        'aria-invalid': invalid ? 'true' : undefined,
                        onChange: (event) => update(index, { provider: event.target.value }),
                      }), 'providerHint'),
                      field('displayName', 'displayName', (id, _describedBy, invalid) => h('input', {
                        id,
                        className: 'crb-input',
                        value: binding.displayName ?? '',
                        disabled: locked,
                        'aria-invalid': invalid ? 'true' : undefined,
                        onChange: (event) => update(index, { displayName: event.target.value }),
                      })),
                      field('auth', 'auth', (id, _describedBy, invalid) => h('select', {
                        id,
                        className: 'crb-input',
                        value: binding.auth ?? 'api-key',
                        disabled: locked,
                        'aria-invalid': invalid ? 'true' : undefined,
                        onChange: (event) => updateAuth(index, event.target.value),
                      },
                      h('option', { value: 'subscription' }, t('authSubscription')),
                      h('option', { value: 'api-key' }, t('authApiKey')))),
                      field('baseURL', 'baseURL', (id, _describedBy, invalid) => h('input', {
                        id,
                        className: 'crb-input',
                        value: binding.baseURL ?? '',
                        disabled: locked,
                        'aria-invalid': invalid ? 'true' : undefined,
                        onChange: (event) => update(index, { baseURL: event.target.value }),
                      })),
                      (binding.auth ?? 'api-key') === 'api-key' && field('apiKeyEnv', 'apiKeyEnv', (id, _describedBy, invalid) => h('input', {
                        id,
                        className: 'crb-input',
                        value: binding.apiKeyEnv ?? '',
                        disabled: locked,
                        'aria-invalid': invalid ? 'true' : undefined,
                        onChange: (event) => update(index, { apiKeyEnv: event.target.value }),
                      })),
                    ),
                    h('div', { className: 'crb-field', role: 'group', 'aria-labelledby': shapingId },
                      h('span', { className: 'crb-label', id: shapingId }, t('shaping')),
                      h('div', { className: 'crb-checks' },
                        [['freeformApplyPatch', 'applyPatch'], ['toolSearch', 'toolSearch'], ['hostedWebSearch', 'webSearch'], ['deferTools', 'deferTools'], ['toolsContext', 'toolsContext'], ['skillsInstructions', 'skills']].map(([fieldName, label]) =>
                          h('label', { className: 'crb-check', key: fieldName },
                            h('input', { type: 'checkbox', checked: binding[fieldName] !== false, disabled: locked, onChange: (event) => update(index, { [fieldName]: event.target.checked }) }),
                            t(label))))
                    )
                  )
                }),
                h('div', { className: 'crb-row crb-footer' },
                  h('button', { className: 'crb-btn crb-btnGhost', type: 'button', disabled: locked, onClick: add }, t('add')),
                  h('span', { className: 'crb-status', role: state.error ? 'alert' : 'status', 'aria-live': state.error ? 'assertive' : 'polite' },
                    state.saved ? t('saved') : state.error ? `${t('error')}: ${state.error}` : ''),
                  h('button', { className: 'crb-btn crb-btnGhost', type: 'button', disabled: !state.writable || state.saving || !state.dirty, onClick: reset }, t('discard')),
                  h('button', { className: 'crb-btn', type: 'button', disabled: state.saving || !state.dirty || !state.writable, onClick: save }, state.saving ? t('saving') : t('save')))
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
