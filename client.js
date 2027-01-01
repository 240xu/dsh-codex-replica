window.__ModuleLoader__.load({
  id: '@local/dsh-codex-replica',
  factory(require) {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    const React = require('react')
    const h = React.createElement
    const NS = 'codex-replica.settings'
    const MAX_BRIDGE_BINDINGS = 32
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
      statusClean: '配置已是最新',
      statusDirty: '有未保存的修改',
      statusSaved: '已保存',
      discard: '放弃修改',
      add: '添加绑定',
      remove: '移除',
      removeConfirm: '确认移除？',
      enabled: '启用绑定',
      disabledTag: '已停用',
      noBindings: '尚未配置供应商绑定。',
      readonly: '当前配置层不可写。',
      account: 'ChatGPT 订阅账号',
      signedIn: '已登录',
      signedOutShort: '未登录',
      signedOut: '仅订阅路由需要登录；请先在「设置 → Codex 订阅」登录。',
      expires: '有效期至',
      source: '来源供应商',
      selectSource: '选择来源供应商…',
      sourceHint: '来源供应商提供模型目录与认证；选择后自动带入路由、认证和端点，按需勾选要接入的模型',
      advanced: '高级设置',
      advancedHint: '通常无需修改；仅在自动带入不完整或需要手动覆盖时展开。',
      advancedShow: '展开高级设置',
      advancedHide: '收起高级设置',
      models: '模型',
      modelsAll: '全部模型',
      modelsAllUnavailable: '全部模型（列表暂不可用）',
      modelsNone: '未选择模型（勾选后接入）',
      modelsSummary: '已选 {selected}/{total}',
      modelsSelectedCount: '已选 {count} 个模型',
      modelsUnavailable: '模型列表暂不可用',
      modelsEmpty: '该供应商未返回模型',
      modelsHint: '只把勾选的模型接入 Codex Replica；勾选模型后自动启用绑定。',
      selectModels: '选择模型',
      hideModels: '收起模型',
      useAllModels: '接入全部模型',
      selectAll: '全选',
      clearAll: '清空',
      provider: '桥接路由 ID',
      providerHint: '唯一的桥接路由 ID，不能是 openai-codex',
      displayName: '显示名称',
      auth: '认证方式',
      authApiKey: 'API Key',
      authSubscription: 'ChatGPT 订阅',
      transport: '传输方式',
      transportResponses: 'Responses 协议整形',
      transportForward: '转发上游适配器（Chat Completions 等）',
      transportHint: 'Responses 整形适用于支持 Responses API 的端点；其他协议（如 openai-completions）自动转发到上游适配器。',
      forwardHint: '转发上游适配器时沿用 DSH 中该来源供应商的端点与认证配置，Base URL、API Key 与凭证方式不生效。',
      credentialMode: '凭证方式',
      credentialModeBearer: 'Bearer（凭据引用 API Key）',
      credentialModeSourceHeaders: '使用来源供应商请求头',
      credentialModeNone: '无认证（本机/免密钥端点）',
      credentialModeHint: 'Bearer 由凭证引用生成 Authorization；来源请求头沿用来源供应商配置的 headers；无认证适用于本地免密钥网关。',
      baseURL: '上游 Base URL',
      baseURLRedactedHint: '该地址来自来源配置，其中敏感参数已脱敏；保存前请用完整地址（含真实凭据）替换 [REDACTED]。',
      apiKeyEnv: 'API Key 凭证引用',
      shaping: 'Codex 协议整形',
      applyPatch: '自定义 apply_patch',
      applyPatchDesc: '以 Codex 自定义语法发送 apply_patch 调用；非 Codex 兼容后端可关闭。',
      toolSearch: '原生 tool_search',
      toolSearchDesc: '以原生 tool_search 形式透传工具搜索调用与结果。',
      webSearch: '托管 web_search',
      webSearchDesc: '向模型声明托管 web_search 工具并转发网页搜索。',
      deferTools: '延迟工具',
      deferToolsDesc: '按需延迟加载工具定义，减少上下文占用。',
      toolsContext: '开发者工具上下文',
      toolsContextDesc: '在开发者消息中注入工具命名空间上下文。',
      skills: 'Skills 指令',
      skillsDesc: '把 Skills 指令注入系统与开发者提示。',
      error: '操作失败',
      errorProviderInvalid: '桥接路由 ID 格式无效：请以字母或数字开头，只能包含字母、数字、点、下划线或连字符（最长 80 个字符）。',
      errorProviderReserved: '不能使用 openai-codex 作为桥接路由 ID，请换一个别名。',
      errorProviderInUse: '该路由 ID 已被其他供应商占用，请换一个别名。',
      errorProviderSame: '桥接路由 ID 不能与来源供应商相同。',
      errorDuplicateProvider: '桥接路由 ID 重复，请为每个绑定使用唯一的路由 ID。',
      errorSourceInvalid: '来源供应商格式无效。',
      errorBaseURLRequired: '上游 Base URL 不能为空。',
      errorBaseURLInvalid: '上游 Base URL 必须是有效的 http(s) 地址。',
      errorBaseURLHTTPS: 'ChatGPT 订阅认证必须使用 https 地址。',
      errorBaseURLCredentials: '上游 Base URL 不能包含用户名或密码，请改用鉴权配置。',
      errorRedactedPlaceholder: '配置中包含已脱敏的凭据占位符；请重新填写对应的 Base URL 或环境变量后再保存。',
      errorBodyTooLarge: '请求体过大（上限 4 MiB），请减小模型目录或绑定配置后再保存。',
      errorFieldInvalid: '绑定字段格式或类型无效，请检查后重试。',
      errorAPIKeyRequired: 'API Key 认证需要填写凭证引用。',
      errorTransportInvalid: '传输方式无效，请选择 Responses 整形或转发上游适配器。',
      errorSubscriptionTransport: '订阅认证只能使用 Responses 协议整形。',
      errorCredentialModeInvalid: '凭证方式无效，请选择 Bearer、来源请求头或无认证。',
      errorFields: '无法保存配置，请检查标出的字段。',
      errorConflict: '配置已被其他页面或外部修改，无法自动合并；请重新加载最新配置后再应用你的更改。',
      errorConflictRebased: '配置已被其他页面或外部修改；已载入最新版本并保留你的新增绑定，请核对后再次保存。',
      errorModelsEmpty: '已启用的绑定至少需要选择一个模型；仅当配置中省略 models 字段时才表示接入全部模型（空模型列表不允许）。',
      errorTooManyBindings: '最多只能保存 32 个绑定。',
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
      statusClean: 'Configuration is up to date',
      statusDirty: 'Unsaved changes',
      statusSaved: 'Saved',
      discard: 'Discard',
      add: 'Add binding',
      remove: 'Remove',
      removeConfirm: 'Confirm remove?',
      enabled: 'Enable binding',
      disabledTag: 'Disabled',
      noBindings: 'No provider bindings configured.',
      readonly: 'This configuration layer is read-only.',
      account: 'ChatGPT subscription account',
      signedIn: 'Signed in',
      signedOutShort: 'Not signed in',
      signedOut: 'Required only for the subscription route. Sign in under Settings → Codex subscription.',
      expires: 'Expires',
      source: 'Source provider',
      selectSource: 'Select a source provider…',
      sourceHint: 'Source provider supplies the model catalog and auth; choosing one fills the route, auth, and endpoint automatically, and lets you pick the models to expose.',
      advanced: 'Advanced settings',
      advancedHint: 'Usually no changes needed. Open only when auto-detection is incomplete or you need to override values.',
      advancedShow: 'Show advanced settings',
      advancedHide: 'Hide advanced settings',
      models: 'Models',
      modelsAll: 'All models',
      modelsAllUnavailable: 'All models (list unavailable)',
      modelsNone: 'No models selected (select to connect)',
      modelsSummary: '{selected}/{total} selected',
      modelsSelectedCount: '{count} models selected',
      modelsUnavailable: 'Model list unavailable',
      modelsEmpty: 'This provider returned no models',
      modelsHint: 'Only checked models are exposed under Codex Replica; checking a model enables the binding.',
      selectModels: 'Select models',
      hideModels: 'Hide models',
      useAllModels: 'Use all models',
      selectAll: 'Select all',
      clearAll: 'Clear',
      provider: 'Bridge route ID',
      providerHint: 'Unique bridge route id; must not be openai-codex',
      displayName: 'Display name',
      auth: 'Authentication',
      authApiKey: 'API key',
      authSubscription: 'ChatGPT subscription',
      transport: 'Transport',
      transportResponses: 'Responses shaping',
      transportForward: 'Forward to upstream adapter (Chat Completions, etc.)',
      transportHint: 'Responses shaping suits endpoints that speak the Responses API; other protocols such as openai-completions forward through the upstream adapter.',
      forwardHint: 'Forwarded bindings use the source provider endpoint and authentication configured in DSH; Base URL, API key reference, and credential mode are not used.',
      credentialMode: 'Credential mode',
      credentialModeBearer: 'Bearer (API key credential reference)',
      credentialModeSourceHeaders: 'Use source provider headers',
      credentialModeNone: 'No auth (local/keyless endpoint)',
      credentialModeHint: 'Bearer generates Authorization from the credential reference; source headers relay the source provider headers; no auth suits local keyless gateways.',
      baseURL: 'Upstream base URL',
      baseURLRedactedHint: 'This address comes from the source profile and sensitive parameters are redacted; replace [REDACTED] with the full address (including the real credential) before saving.',
      apiKeyEnv: 'API key credential reference',
      shaping: 'Codex protocol shaping',
      applyPatch: 'Custom apply_patch',
      applyPatchDesc: 'Send apply_patch calls in Codex custom grammar; disable for non-Codex backends.',
      toolSearch: 'Native tool_search',
      toolSearchDesc: 'Relay native tool_search calls and results to the Codex Responses layer.',
      webSearch: 'Hosted web_search',
      webSearchDesc: 'Advertise the hosted web_search tool and relay web searches.',
      deferTools: 'Deferred tools',
      deferToolsDesc: 'Load tool definitions lazily to reduce context usage.',
      toolsContext: 'Developer tools context',
      toolsContextDesc: 'Inject tool namespace context into developer messages.',
      skills: 'Skills instructions',
      skillsDesc: 'Inject Skills instructions into system and developer prompts.',
      error: 'Operation failed',
      errorProviderInvalid: 'Bridge route id must start with a letter or digit and contain only letters, digits, dots, underscores, or hyphens (up to 80 characters).',
      errorProviderReserved: 'openai-codex is owned by another provider; choose an alias bridge route id.',
      errorProviderInUse: 'This route id is already in use by another provider; choose an alias bridge route id.',
      errorProviderSame: 'Bridge route id must differ from the source provider.',
      errorDuplicateProvider: 'Bridge route ids must be unique.',
      errorSourceInvalid: 'Source provider format is invalid.',
      errorBaseURLRequired: 'Upstream base URL is required.',
      errorBaseURLInvalid: 'Upstream base URL must be a valid http(s) URL.',
      errorBaseURLHTTPS: 'ChatGPT subscription auth requires an https URL.',
      errorBaseURLCredentials: 'Upstream base URL must not contain a username or password; use credential configuration instead.',
      errorRedactedPlaceholder: 'The configuration contains a redacted credential placeholder; re-enter the affected base URL or environment value before saving.',
      errorBodyTooLarge: 'Request body is too large (limit 4 MiB); reduce the model catalog or binding configuration and save again.',
      errorFieldInvalid: 'A binding field has an invalid format or type; check the binding and try again.',
      errorAPIKeyRequired: 'API key auth requires a credential reference.',
      errorTransportInvalid: 'Invalid transport; choose Responses shaping or upstream forwarding.',
      errorSubscriptionTransport: 'Subscription auth requires the Responses shaping transport.',
      errorCredentialModeInvalid: 'Invalid credential mode; choose Bearer, source headers, or no auth.',
      errorFields: 'Could not save. Check the highlighted fields.',
      errorConflict: 'The configuration was changed by another page or externally and could not be merged automatically; reload the latest configuration and reapply your changes.',
      errorConflictRebased: 'The configuration was changed by another page or externally; the latest version has been loaded and your new bindings have been preserved — review and save again.',
      errorModelsEmpty: 'An enabled binding needs at least one model; only omitting the models field in config exposes all models (an empty models list is not allowed).',
      errorTooManyBindings: 'At most 32 bindings can be saved.',
    }
    const css = `
      .crb-page{box-sizing:border-box;display:flex;flex-direction:column;gap:20px;max-width:720px;min-width:0;color:var(--dsw-alias-label-primary)}
      .crb-page *{box-sizing:border-box}
      .crb-head h2{font-size:16px;line-height:24px;font-weight:500;margin:0 0 4px;color:var(--dsw-alias-label-primary)}
      .crb-head p{margin:0;font-size:14px;line-height:22px;color:var(--dsw-alias-label-tertiary)}
      .crb-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
      .crb-list{display:flex;flex-direction:column;gap:16px;min-width:0}
      .crb-card{display:flex;flex-direction:column;gap:14px;min-width:0;padding:16px;border:.5px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1)}
      .crb-cardHead{display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:space-between;gap:10px 12px;min-width:0}
      .crb-cardIdentity{display:flex;flex-direction:column;gap:6px;min-width:0;flex:1 1 200px}
      .crb-cardTitle{font-size:15px;line-height:22px;font-weight:500;margin:0;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
      .crb-tags{display:flex;flex-wrap:wrap;gap:5px;min-width:0}
      .crb-tag{display:inline-block;max-width:100%;padding:1px 7px;border-radius:6px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font-size:11px;line-height:16px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;vertical-align:middle}
      .crb-tagMono{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-weight:400}
      .crb-tagOff{background:var(--dsw-alias-state-warn-tertiary);color:var(--dsw-alias-label-primary)}
      .crb-cardActions{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:8px;min-width:0;margin-left:auto}
      .crb-account{display:flex;flex-direction:column;gap:8px;min-width:0;padding:12px 14px;border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-1)}
      .crb-accountRow{display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px;min-width:0}
      .crb-accountId{display:inline-flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0}
      .crb-accountLabel{font-size:12px;line-height:18px;font-weight:500;color:var(--dsw-alias-label-secondary)}
      .crb-accountDetails{display:inline-flex;flex-wrap:wrap;align-items:center;gap:4px 10px;margin-left:auto;min-width:0}
      .crb-accountEmail{font-size:13px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
      .crb-accountExpiry{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
      .crb-accountNote{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
      .crb-pill{display:inline-flex;align-items:center;gap:5px;flex:none;padding:2px 9px;border-radius:999px;font-size:11px;line-height:16px;font-weight:500;white-space:nowrap}
      .crb-pillDot{width:6px;height:6px;border-radius:50%;flex:none;background:currentColor}
      .crb-pillSuccess{background:var(--dsw-alias-state-success-tertiary);color:var(--dsw-alias-label-primary)}
      .crb-pillSuccess .crb-pillDot{background:var(--dsw-alias-state-success-primary)}
      .crb-pillIdle{background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary)}
      .crb-pillIdle .crb-pillDot{background:var(--dsw-alias-state-idle-primary)}
      .crb-pair{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:12px;align-items:start;min-width:0}
      .crb-field{display:flex;flex-direction:column;gap:6px;min-width:0}
      .crb-label{font-size:12px;line-height:18px;font-weight:500;color:var(--dsw-alias-label-secondary)}
      .crb-input{box-sizing:border-box;width:100%;height:36px;margin:0;padding:0 12px;border:1px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-sm);background-color:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;line-height:22px;text-overflow:ellipsis;transition:border-color 140ms ease,box-shadow 140ms ease}
      .crb-input::placeholder{color:var(--dsw-alias-label-tertiary)}
      .crb-input:hover:not(:disabled){border-color:var(--dsw-alias-border-l4)}
      .crb-input:focus{outline:none;border-color:var(--dsw-alias-state-business-primary)}
      .crb-input:focus-visible{outline:none;border-color:var(--dsw-alias-state-business-primary);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-business-primary) 16%,transparent)}
      .crb-input[aria-invalid='true']{border-color:var(--dsw-alias-state-error-primary)}
      .crb-input:disabled{opacity:.6;cursor:default}
      .crb-select{appearance:none;-webkit-appearance:none;padding-right:34px;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12' fill='none'%3E%3Cpath d='M3 4.5L6 7.5L9 4.5' stroke='%2381858C' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 12px center;background-size:12px 12px;cursor:pointer}
      .crb-select:disabled{cursor:default}
      .crb-hint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
      .crb-modelSection{display:flex;flex-direction:column;gap:8px;min-width:0}
      .crb-modelHead{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;min-width:0}
      .crb-modelSummary{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
      .crb-modelGrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:8px;min-width:0}
      .crb-modelOption{display:flex;align-items:center;gap:8px;min-width:0;padding:8px 10px;border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-1);cursor:pointer}
      @media (hover:hover){.crb-modelOption:hover{border-color:var(--dsw-alias-border-l4)}}
      .crb-modelOptionInput{flex:none;width:16px;height:16px;margin:0;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}
      .crb-modelOptionInput:disabled{cursor:default}
      .crb-modelOptionBody{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1 1 auto}
      .crb-modelName{font-size:13px;line-height:19px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
      .crb-modelId{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
      .crb-modelActions{display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-width:0}
      .crb-miniBtn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;min-height:28px;padding:3px 9px;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap;transition:background-color 140ms ease,border-color 140ms ease,color 140ms ease}
      @media (hover:hover){.crb-miniBtn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l4)}}
      .crb-miniBtn:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}
      .crb-miniBtn:disabled{opacity:.4;cursor:default}
      .crb-advanced{display:flex;flex-direction:column;gap:10px;min-width:0;padding-top:2px;border-top:.5px solid var(--dsw-alias-border-l2)}
      .crb-advancedToggle{box-sizing:border-box;display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;min-height:36px;padding:6px 0;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;line-height:20px;cursor:pointer;text-align:left}
      .crb-advancedToggle:hover{color:var(--dsw-alias-label-primary)}
      .crb-advancedToggle:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));border-radius:var(--dsw-radius-sm)}
      .crb-advancedChevron{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
      .crb-advancedBody{display:flex;flex-direction:column;gap:12px;min-width:0}
      .crb-shapingGrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:10px;min-width:0}
      .crb-option{position:relative;display:flex;align-items:flex-start;gap:10px;min-width:0;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-1);cursor:pointer;transition:border-color 140ms ease,background-color 140ms ease}
      @media (hover:hover){.crb-option:hover{border-color:var(--dsw-alias-border-l4)}}
      .crb-option:has(.crb-optionInput:checked){border-color:var(--dsw-alias-border-l4)}
      .crb-option:has(.crb-optionInput:focus-visible){outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
      .crb-optionInput{position:absolute;width:1px;height:1px;margin:0;opacity:0;pointer-events:none}
      .crb-optionBody{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 auto}
      .crb-optionTitle{font-size:13px;line-height:19px;font-weight:500;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
      .crb-optionCode{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
      .crb-optionDesc{font-size:12px;line-height:17px;margin-top:2px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}
      .crb-option .crb-switchSmall{margin-top:2px}
      .crb-switch{position:relative;display:inline-flex;align-items:center;gap:8px;flex:none;cursor:pointer;-webkit-user-select:none;user-select:none}
      .crb-switchTrack{box-sizing:border-box;position:relative;display:block;flex:none;width:36px;height:20px;padding:2px;border-radius:999px;background:var(--dsw-alias-border-l3);transition:background-color 140ms ease}
      .crb-switchThumb{display:block;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-switch-thumb);transition:transform 140ms ease,background-color 140ms ease}
      .crb-switchInput{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0;cursor:pointer}
      .crb-switchInput:disabled{cursor:default}
      .crb-switchInput:checked + .crb-switchTrack{background:var(--dsw-alias-brand-primary)}
      .crb-switchInput:checked + .crb-switchTrack .crb-switchThumb{transform:translateX(16px);background:var(--dsw-alias-label-primary-foreground)}
      .crb-switchInput:focus-visible + .crb-switchTrack{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
      .crb-switchInput:disabled + .crb-switchTrack{opacity:.5}
      .crb-switchLabel{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
      .crb-switchSmall{display:inline-flex;flex:none}
      .crb-switchSmall .crb-switchTrack{width:32px;height:18px;padding:2px}
      .crb-switchSmall .crb-switchThumb{width:14px;height:14px}
      .crb-optionInput:checked ~ .crb-switchSmall .crb-switchTrack{background:var(--dsw-alias-brand-primary)}
      .crb-optionInput:checked ~ .crb-switchSmall .crb-switchTrack .crb-switchThumb{transform:translateX(14px);background:var(--dsw-alias-label-primary-foreground)}
      .crb-optionInput:disabled ~ .crb-switchSmall .crb-switchTrack{opacity:.5}
      .crb-optionInput:disabled ~ .crb-optionBody{opacity:.6}
      .crb-footer{position:sticky;bottom:0;z-index:2;display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;margin-top:4px;padding:12px 0 10px;border-top:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-settings-card-fill)}
      .crb-footer::after{content:'';position:absolute;top:100%;left:0;right:0;height:100vh;background:inherit;pointer-events:none}
      .crb-footer .crb-status{flex:1 1 200px;min-width:0}
      .crb-footerActions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-left:auto}
      .crb-page :is(input,select,button){scroll-margin-bottom:84px}
      .crb-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:4px;min-height:36px;padding:6px 14px;cursor:pointer;border:0;border-radius:var(--dsw-radius-sm);font:inherit;font-size:14px;line-height:22px;transition:background-color 140ms ease,border-color 140ms ease,color 140ms ease}
      .crb-btn:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}
      .crb-btn:disabled{opacity:.4;cursor:default}
      .crb-btnPrimary{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground);padding-left:16px;padding-right:16px}
      @media (hover:hover){.crb-btnPrimary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover)}}
      .crb-btnSecondary{background:transparent;color:var(--dsw-alias-label-primary);border:.5px solid var(--dsw-alias-border-l3)}
      @media (hover:hover){.crb-btnSecondary:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-solid);border-color:var(--dsw-alias-border-l4)}}
      .crb-btnGhost{background:transparent;color:var(--dsw-alias-label-primary)}
      @media (hover:hover){.crb-btnGhost:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}
      .crb-remove{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;min-height:32px;padding:5px 10px;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap;transition:background-color 140ms ease,border-color 140ms ease,color 140ms ease}
      @media (hover:hover){.crb-remove:hover:not(:disabled){color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 40%,transparent);background:var(--dsw-alias-interactive-bg-hover-danger)}}
      .crb-remove:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}
      .crb-remove:disabled{opacity:.4;cursor:default}
      .crb-removeArmed,.crb-removeArmed:hover:not(:disabled){color:var(--dsw-alias-label-primary-foreground);background:var(--dsw-alias-state-error-primary);border-color:transparent;font-weight:500}
      .crb-add{box-sizing:border-box;display:flex;align-items:center;justify-content:center;gap:6px;width:100%;min-height:42px;padding:8px 14px;border:1px dashed var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:14px;line-height:22px;cursor:pointer;transition:border-color 140ms ease,background-color 140ms ease,color 140ms ease}
      .crb-add::before{content:'+';font-size:16px;line-height:1;font-weight:400}
      @media (hover:hover){.crb-add:hover:not(:disabled){border-color:var(--dsw-alias-label-tertiary);color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}}
      .crb-add:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}
      .crb-add:disabled{opacity:.4;cursor:default}
      .crb-status{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
      .crb-statusDirty{color:color-mix(in srgb,var(--dsw-alias-state-warn-label) 65%,var(--dsw-alias-label-primary))}
      .crb-statusSaved{color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 55%,var(--dsw-alias-label-primary))}
      .crb-statusError{color:var(--dsw-alias-state-error-primary)}
      .crb-notice{font-size:12px;line-height:18px;margin:0;color:var(--dsw-alias-state-warn-label)}
      .crb-error{font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere}
      @media (pointer:coarse){.crb-input{height:42px;font-size:16px}.crb-btn{min-height:44px}.crb-miniBtn{min-height:36px}.crb-remove{min-height:40px}.crb-switch{min-height:40px}.crb-add{min-height:46px}.crb-option{padding:12px 14px}.crb-modelOption{padding:10px 12px}}
      @media (prefers-reduced-motion:reduce){.crb-page *,.crb-page *::before,.crb-page *::after{transition:none!important;animation:none!important}}
    `
    function defaultBinding(existing) {
      const provider = uniqueProviderRoute('codex-replica-custom', existing)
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
        enabled: false,
        models: [],
      }
    }
    function sanitizeRoutePart(value) {
      const cleaned = String(value ?? '')
        .trim()
        .replace(/[^A-Za-z0-9._-]+/g, '-')
        .replace(/^[^A-Za-z0-9]+/, '')
        .replace(/-+$/g, '')
      return cleaned.length > 0 ? cleaned.slice(0, 60) : 'custom'
    }
    function uniqueProviderRoute(base, bindings, skipIndex) {
      const stem = String(base ?? 'codex-replica-custom').slice(0, 80)
      let candidate = stem
      let suffix = 2
      while ((bindings || []).some((binding, position) => position !== skipIndex && binding.provider === candidate)) {
        const tail = `-${suffix++}`
        candidate = `${stem.slice(0, 80 - tail.length)}${tail}`
      }
      return candidate
    }
    function isSubscriptionSource(source, sourceId) {
      return sourceId === 'openai-codex' || source?.auth === 'subscription'
    }
    function sourceNeedsAdvanced(binding, source) {
      if (!binding?.upstreamProvider || isSubscriptionSource(source, binding.upstreamProvider)) return false
      const transport = binding.transport === 'chat-completions' || binding.transport === 'forward'
        || source?.transport === 'chat-completions' || source?.transport === 'forward'
      if (transport) return false
      if (typeof source?.baseURL === 'string' && source.baseURL.includes('[REDACTED]')) return true
      const sourceMode = source?.credentialMode === 'source-headers' || source?.credentialMode === 'none'
        ? source.credentialMode
        : 'bearer'
      return !source?.baseURL || (sourceMode === 'bearer' && !source?.apiKeyEnv)
    }
    function derivedBindingPatch(source, sourceId, bindings, index) {
      const subscription = isSubscriptionSource(source, sourceId)
      const auth = subscription ? 'subscription' : 'api-key'
      const sourceModels = Array.isArray(source?.models) ? source.models : []
      const transport = subscription
        ? 'responses'
        : (source?.transport === 'chat-completions' || source?.transport === 'forward' ? 'chat-completions' : 'responses')
      const forwarded = transport === 'chat-completions'
      const baseURL = forwarded
        ? undefined
        : (typeof source?.baseURL === 'string' && source.baseURL.length > 0
          ? source.baseURL
          : (subscription ? 'https://chatgpt.com/backend-api' : ''))
      const credentialMode = subscription || forwarded
        ? undefined
        : (source?.credentialMode === 'source-headers' || source?.credentialMode === 'none'
          ? source.credentialMode
          : 'bearer')
      const apiKeyEnv = auth === 'api-key' && !forwarded && credentialMode === 'bearer' && typeof source?.apiKeyEnv === 'string'
        ? source.apiKeyEnv
        : undefined
      const sourceName = typeof source?.name === 'string' && source.name.length > 0 ? source.name : sourceId
      const displayName = subscription
        ? 'Codex Replica (ChatGPT Subscription)'
        : `Codex Replica · ${sourceName}`
      const routeBase = subscription
        ? 'codex-replica-subscription'
        : `codex-replica-${sanitizeRoutePart(sourceId)}`
      return {
        upstreamProvider: sourceId,
        provider: uniqueProviderRoute(routeBase, bindings, index),
        displayName,
        transport,
        auth,
        credentialMode,
        baseURL,
        apiKeyEnv,
        endpoint: undefined,
        officialModelProfiles: undefined,
        sendMaxOutputTokens: undefined,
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
        enabled: subscription,
        models: subscription || sourceModels.length === 0 ? undefined : [],
      }
    }
    function modelSummary(t, binding, models) {
      const all = !Array.isArray(binding.models)
      if (models.length === 0) {
        if (all) return t('modelsAllUnavailable')
        if (binding.models.length === 0) return t('modelsNone')
        return t('modelsSelectedCount').replace('{count}', String(binding.models.length))
      }
      if (all) return `${t('modelsAll')} · ${models.length}`
      const known = new Set(models.map((model) => model.id))
      const knownSelected = binding.models.filter((id) => known.has(id)).length
      if (knownSelected === 0) return binding.models.length > 0 ? t('modelsSelectedCount').replace('{count}', String(binding.models.length)) : t('modelsNone')
      if (knownSelected === models.length) return `${t('modelsAll')} · ${models.length}`
      return t('modelsSummary')
        .replace('{selected}', String(knownSelected))
        .replace('{total}', String(models.length))
    }
    function selectedModelsFor(binding, models) {
      if (!Array.isArray(binding.models)) return new Set(models.map((model) => model.id))
      return new Set(binding.models)
    }
    function modelsPatchFor(binding, models, nextSelected, subscription) {
      const knownIds = models.map((model) => model.id)
      const allKnownSelected = knownIds.length > 0 && knownIds.every((id) => nextSelected.has(id))
      if (allKnownSelected && subscription) return undefined
      const ordered = knownIds.filter((id) => nextSelected.has(id))
      const unknown = [...nextSelected].filter((id) => !knownIds.includes(id))
      return [...ordered, ...unknown]
    }
    function applyBindingPatch(binding, patch) {
      const next = { ...binding, ...patch }
      for (const key of Object.keys(patch)) {
        if (patch[key] === undefined) delete next[key]
      }
      return next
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
    function formatDateTime(value) {
      const date = value instanceof Date ? value : new Date(value)
      if (Number.isNaN(date.getTime())) return String(value ?? '')
      try {
        return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date)
      } catch {
        return date.toLocaleString()
      }
    }
    function shiftIndexMap(map, removedIndex) {
      const next = {}
      for (const [key, value] of Object.entries(map ?? {})) {
        const index = Number(key)
        if (!Number.isInteger(index)) continue
        if (index < removedIndex) next[index] = value
        else if (index > removedIndex) next[index - 1] = value
      }
      return next
    }
    let decodeEditedIndex = null
    function decodeBridgeError(raw, t, bindings) {
      const message = typeof raw === 'string' ? raw : String(raw ?? '')
      const editedIndex = decodeEditedIndex
      const fieldError = (index, field, key) => ({
        message: t(key),
        field: { index, field },
      })
      let match = /^bindings\[(\d+)\]\.provider must be a provider id matching /.exec(message)
      if (match) return fieldError(Number(match[1]), 'provider', 'errorProviderInvalid')
      match = /^bindings\[(\d+)\]\.upstreamProvider must be a provider id matching /.exec(message)
      if (match) return fieldError(Number(match[1]), 'source', 'errorSourceInvalid')
      match = /^bindings\[(\d+)\]\.provider "(.+)" is owned by another provider plugin/.exec(message)
      if (match) return fieldError(Number(match[1]), 'provider', match[2] === 'openai-codex' ? 'errorProviderReserved' : 'errorProviderInUse')
      match = /^bindings\[(\d+)\]\.provider must differ from upstreamProvider/.exec(message)
      if (match) return fieldError(Number(match[1]), 'provider', 'errorProviderSame')
      match = /^duplicate bridge provider id "(.+)"$/.exec(message)
      if (match) {
        const indexes = []
        for (let index = 0; index < bindings.length; index += 1) {
          if (bindings[index]?.provider === match[1]) indexes.push(index)
        }
        const index = indexes.includes(editedIndex)
          ? editedIndex
          : (indexes.length > 1 ? indexes[indexes.length - 1] : indexes[0])
        if (index !== undefined) return fieldError(index, 'provider', 'errorDuplicateProvider')
      }
      match = /^bindings\[(\d+)\] contains a redacted credential placeholder/.exec(message)
      if (match) {
        const index = Number(match[1])
        const binding = bindings[index]
        const hasRedactedBase = typeof binding?.baseURL === 'string' && binding.baseURL.includes('[REDACTED]')
        if (hasRedactedBase) return fieldError(index, 'baseURL', 'errorRedactedPlaceholder')
        return { message: t('errorRedactedPlaceholder'), field: null }
      }
      if (/request body exceeds 4 MiB|request body is too large/i.test(message)) {
        return { message: t('errorBodyTooLarge'), field: null }
      }
      match = /^bindings\[(\d+)\]\.baseURL is required$/.exec(message)
      if (match) return fieldError(Number(match[1]), 'baseURL', 'errorBaseURLRequired')
      match = /^bindings\[(\d+)\]\.baseURL must not contain credentials$/.exec(message)
      if (match) return fieldError(Number(match[1]), 'baseURL', 'errorBaseURLCredentials')
      match = /^bindings\[(\d+)\]\.baseURL must not contain whitespace or control characters$/.exec(message)
      if (match) return fieldError(Number(match[1]), 'baseURL', 'errorBaseURLInvalid')
      match = /^bindings\[(\d+)\]\.baseURL must be an absolute URL$/.exec(message)
      if (match) return fieldError(Number(match[1]), 'baseURL', 'errorBaseURLInvalid')
      match = /^bindings\[(\d+)\]\.baseURL must be an http\(s\) URL$/.exec(message)
      if (match) return fieldError(Number(match[1]), 'baseURL', 'errorBaseURLInvalid')
      match = /^bindings\[(\d+)\]\.baseURL must be an https URL for subscription auth$/.exec(message)
      if (match) return fieldError(Number(match[1]), 'baseURL', 'errorBaseURLHTTPS')
      match = /^bindings\[(\d+)\]\.apiKeyEnv is required for api-key auth$/.exec(message)
      if (match) return fieldError(Number(match[1]), 'apiKeyEnv', 'errorAPIKeyRequired')
      match = /^bindings\[(\d+)\]\.transport must be /.exec(message)
      if (match) return fieldError(Number(match[1]), 'transport', 'errorTransportInvalid')
      match = /^bindings\[(\d+)\] with auth "subscription" requires transport "responses"$/.exec(message)
      if (match) return fieldError(Number(match[1]), 'transport', 'errorSubscriptionTransport')
      match = /^bindings\[(\d+)\]\.credentialMode must be /.exec(message)
      if (match) return fieldError(Number(match[1]), 'credentialMode', 'errorCredentialModeInvalid')
      match = /^bindings\[(\d+)\]\.models must not be empty when enabled$/.exec(message)
      if (match) return { message: t('errorModelsEmpty'), field: null }
      match = /^at most \d+ bindings are allowed$/.exec(message)
      if (match) return { message: t('errorTooManyBindings'), field: null }
      match = /^an adapter for provider "(.+)" is already registered$/.exec(message)
      if (match) {
        const index = bindings.findIndex((binding) => binding?.provider === match[1])
        if (index >= 0) return fieldError(index, 'provider', 'errorProviderInUse')
        return { message: t('errorProviderInUse'), field: null }
      }
      match = /^bindings\[(\d+)\]\.([A-Za-z0-9_]+) (?:must|is) /.exec(message)
      if (match) return fieldError(Number(match[1]), match[2], 'errorFieldInvalid')
      match = /^bindings\[(\d+)\] (?:must|is) /.exec(message)
      if (match) return { message: t('errorFieldInvalid'), field: null }
      return { message, field: null }
    }
    function canonicalConflictValue(value) {
      if (Array.isArray(value)) return `[${value.map(canonicalConflictValue).join(',')}]`
      if (value !== null && typeof value === 'object') {
        const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort()
        return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalConflictValue(value[key])}`).join(',')}}`
      }
      return JSON.stringify(value) ?? 'null'
    }
    function mergeConflictBindings(submitted, latest, baselineOrOptions) {
      if (!Array.isArray(submitted) || !Array.isArray(latest)) return { ok: false }
      let baselineRowIds
      let explicitDeletedRowIds
      if (Array.isArray(baselineOrOptions)) {
        baselineRowIds = baselineOrOptions
      } else if (baselineOrOptions !== null && typeof baselineOrOptions === 'object') {
        baselineRowIds = Array.isArray(baselineOrOptions.baselineRowIds) ? baselineOrOptions.baselineRowIds : undefined
        explicitDeletedRowIds = Array.isArray(baselineOrOptions.deletedRowIds) ? baselineOrOptions.deletedRowIds : undefined
      }
      const baselineKnown = Array.isArray(baselineRowIds)
      const latestByRowId = new Map()
      const latestByProvider = new Map()
      const latestProviders = new Set()
      for (const binding of latest) {
        if (binding === null || typeof binding !== 'object' || Array.isArray(binding)) return { ok: false }
        if (typeof binding.rowId === 'string') latestByRowId.set(binding.rowId, binding)
        if (typeof binding.provider === 'string') {
          latestProviders.add(binding.provider)
          latestByProvider.set(binding.provider, latestByProvider.has(binding.provider) ? null : binding)
        }
      }
      const newBindings = []
      const newProviders = new Set()
      const submittedRowIds = new Set()
      const matchedLatestRowIds = new Set()
      const canonicalWithoutRowId = (binding) => {
        const { rowId: _rowId, ...rest } = binding
        return canonicalConflictValue(rest)
      }
      for (const local of submitted) {
        if (local === null || typeof local !== 'object' || Array.isArray(local)) return { ok: false }
        const rowId = typeof local.rowId === 'string' ? local.rowId : undefined
        if (rowId !== undefined) {
          submittedRowIds.add(rowId)
          const server = latestByRowId.get(rowId)
          if (server === undefined || server.provider !== local.provider) return { ok: false }
          // Only merge when the local row is unchanged relative to the latest
          // server row; modified/deleted/renamed rows require an explicit
          // reload so we never overwrite another page's edits with stale data.
          if (canonicalConflictValue(server) !== canonicalConflictValue(local)) return { ok: false }
          matchedLatestRowIds.add(rowId)
          continue
        }
        const provider = local.provider
        if (typeof provider !== 'string' || provider.length === 0) return { ok: false }
        // Tolerate clients/payloads without rowId: an unchanged binding that
        // matches a unique latest row with the same provider is the same row.
        const sameProvider = latestByProvider.get(provider)
        if (sameProvider !== undefined && sameProvider !== null) {
          if (canonicalWithoutRowId(sameProvider) !== canonicalWithoutRowId(local)) return { ok: false }
          if (typeof sameProvider.rowId === 'string') matchedLatestRowIds.add(sameProvider.rowId)
          continue
        }
        if (latestProviders.has(provider) || newProviders.has(provider)) return { ok: false }
        newProviders.add(provider)
        newBindings.push(local)
      }
      const deletedRowIds = new Set(
        Array.isArray(explicitDeletedRowIds)
          ? explicitDeletedRowIds.filter((rowId) => typeof rowId === 'string')
          : [],
      )
      if (baselineKnown) {
        for (const rowId of baselineRowIds) {
          if (typeof rowId !== 'string') continue
          if (!submittedRowIds.has(rowId) && !matchedLatestRowIds.has(rowId)) deletedRowIds.add(rowId)
        }
      }
      for (const rowId of deletedRowIds) {
        if (latestByRowId.has(rowId)) return { ok: false }
      }
      if (!baselineKnown) {
        // Without a GET baseline we cannot distinguish a remote addition from a
        // locally deleted row, so fail closed instead of resurrecting one.
        for (const binding of latest) {
          const rowId = typeof binding.rowId === 'string' ? binding.rowId : undefined
          if (rowId !== undefined && !matchedLatestRowIds.has(rowId) && !submittedRowIds.has(rowId)) return { ok: false }
        }
      }
      return { ok: true, bindings: [...latest, ...newBindings], addedCount: newBindings.length }
    }
    function rowIdsFromBindings(bindings) {
      if (!Array.isArray(bindings)) return []
      return bindings
        .map((binding) => (
          binding !== null && typeof binding === 'object' && !Array.isArray(binding) && typeof binding.rowId === 'string'
            ? binding.rowId
            : null
        ))
        .filter((rowId) => rowId !== null)
    }
    const SHAPING_FIELDS = [
      { key: 'freeformApplyPatch', label: 'applyPatch', desc: 'applyPatchDesc' },
      { key: 'toolSearch', label: 'toolSearch', desc: 'toolSearchDesc' },
      { key: 'hostedWebSearch', label: 'webSearch', desc: 'webSearchDesc' },
      { key: 'deferTools', label: 'deferTools', desc: 'deferToolsDesc' },
      { key: 'toolsContext', label: 'toolsContext', desc: 'toolsContextDesc' },
      { key: 'skillsInstructions', label: 'skills', desc: 'skillsDesc' },
    ]
    let removeConfirmToken = 0
    let saveNoticeToken = 0
    function BridgeSection(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => zh[key] ?? key
      const [state, setState] = React.useState({
        loading: true, error: null, fieldError: null, saving: false, saved: false, dirty: false,
        writable: false, bindings: [], sources: [], account: null, revision: 0, confirmRemove: null,
        advancedOpen: {}, modelsOpen: {}, serverRevision: null, baselineRowIds: null, lastEdited: null,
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
        setState((previous) => ({
          ...previous, loading: true, error: null, fieldError: null, saved: false, dirty: false,
          confirmRemove: null, advancedOpen: {}, modelsOpen: {}, lastEdited: null,
        }))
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
              serverRevision: typeof payload.revision === 'string' ? payload.revision : null,
              baselineRowIds: rowIdsFromBindings(payload.bindings),
              error: null,
              fieldError: null,
              dirty: false,
              saved: false,
              confirmRemove: null,
              lastEdited: null,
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
            return applyBindingPatch(binding, patch)
          })
          return { ...previous, bindings, dirty: true, saved: false, error: null, fieldError: null, confirmRemove: null, lastEdited: index, revision: previous.revision + 1 }
        })
      }
      const updateSource = (index, value) => {
        setState((previous) => {
          if (!previous.writable || previous.saving) return previous
          const source = value ? previous.sources.find((candidate) => candidate.id === value) : undefined
          const bindings = previous.bindings.map((binding, position) => {
            if (position !== index) return binding
            if (!value) {
              return applyBindingPatch(binding, {
                upstreamProvider: '',
                displayName: binding.provider,
                transport: 'responses',
                auth: 'api-key',
                credentialMode: undefined,
                baseURL: '',
                apiKeyEnv: undefined,
                endpoint: undefined,
                officialModelProfiles: undefined,
                sendMaxOutputTokens: undefined,
                enabled: false,
                models: [],
              })
            }
            return applyBindingPatch(binding, derivedBindingPatch(source, value, previous.bindings, index))
          })
          const subscription = isSubscriptionSource(source, value)
          const missingAuto = Boolean(value) && sourceNeedsAdvanced(bindings[index], source)
          return {
            ...previous,
            bindings,
            dirty: true,
            saved: false,
            error: null,
            fieldError: null,
            confirmRemove: null,
            lastEdited: index,
            advancedOpen: { ...previous.advancedOpen, [index]: Boolean(value) && missingAuto },
            modelsOpen: { ...previous.modelsOpen, [index]: Boolean(value) && !subscription },
            revision: previous.revision + 1,
          }
        })
      }
      const toggleModels = (index) => {
        setState((previous) => ({
          ...previous,
          modelsOpen: { ...previous.modelsOpen, [index]: !previous.modelsOpen[index] },
        }))
      }
      const toggleAdvanced = (index) => {
        setState((previous) => {
          const binding = previous.bindings[index]
          const source = previous.sources.find((candidate) => candidate.id === binding?.upstreamProvider)
          const hasFieldError = previous.fieldError !== null && previous.fieldError.index === index
          const missingAuto = sourceNeedsAdvanced(binding, source)
          const currentlyOpen = hasFieldError || missingAuto || previous.advancedOpen[index] === true
          return { ...previous, advancedOpen: { ...previous.advancedOpen, [index]: !currentlyOpen } }
        })
      }
      const updateModelSelection = (index, mutate) => {
        setState((previous) => {
          if (!previous.writable || previous.saving) return previous
          const binding = previous.bindings[index]
          if (binding === undefined) return previous
          const source = previous.sources.find((candidate) => candidate.id === binding.upstreamProvider)
          const models = Array.isArray(source?.models) ? source.models : []
          if (models.length === 0) return previous
          const subscription = isSubscriptionSource(source, binding.upstreamProvider)
          const selected = selectedModelsFor(binding, models)
          const result = mutate(selected, models)
          if (result === null) return previous
          const modelsPatch = result === 'all'
            ? (subscription ? undefined : models.map((model) => model.id))
            : result === 'none'
              ? []
              : modelsPatchFor(binding, models, new Set(result), subscription)
          const previousCount = result === 'all' || result === 'none'
            ? (Array.isArray(binding.models) ? binding.models.length : models.length)
            : selectedModelsFor(binding, models).size
          const nextCount = Array.isArray(modelsPatch)
            ? modelsPatch.length
            : models.length
          const patch = { models: modelsPatch }
          if (result === 'all') patch.enabled = models.length > 0
          else if (result === 'none') patch.enabled = false
          else if (previousCount === 0 && nextCount > 0) patch.enabled = true
          else if (previousCount > 0 && nextCount === 0) patch.enabled = false
          const bindings = previous.bindings.map((item, position) => (
            position === index ? applyBindingPatch(item, patch) : item
          ))
          return {
            ...previous,
            bindings,
            dirty: true,
            saved: false,
            error: null,
            fieldError: null,
            confirmRemove: null,
            lastEdited: index,
            revision: previous.revision + 1,
          }
        })
      }
      const updateAuth = (index, value) => {
        if (value === 'subscription') {
          update(index, { auth: value, transport: 'responses', apiKeyEnv: undefined, credentialMode: undefined })
          return
        }
        update(index, { auth: value })
      }
      const add = () => {
        setState((previous) => {
          if (!previous.writable || previous.saving) return previous
          if (previous.bindings.length >= MAX_BRIDGE_BINDINGS) return previous
          return {
            ...previous,
            bindings: [...previous.bindings, defaultBinding(previous.bindings)],
            dirty: true,
            saved: false,
            error: null,
            fieldError: null,
            confirmRemove: null,
            lastEdited: previous.bindings.length,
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
            advancedOpen: shiftIndexMap(previous.advancedOpen, index),
            modelsOpen: shiftIndexMap(previous.modelsOpen, index),
            dirty: true,
            saved: false,
            error: null,
            fieldError: null,
            confirmRemove: null,
            lastEdited: previous.lastEdited === null || previous.lastEdited === undefined
              ? null
              : previous.lastEdited === index
                ? null
                : (previous.lastEdited > index ? previous.lastEdited - 1 : previous.lastEdited),
            revision: previous.revision + 1,
          }
        })
      }
      const requestRemove = (index) => {
        if (locked) return
        if (state.confirmRemove !== null && state.confirmRemove.index === index) {
          remove(index)
          return
        }
        const token = ++removeConfirmToken
        setState((previous) => {
          if (!previous.writable || previous.saving) return previous
          return { ...previous, confirmRemove: { index, token } }
        })
        const timer = globalThis.setTimeout
        if (typeof timer === 'function') {
          timer(() => {
            setState((previous) => {
              if (previous.confirmRemove === null || previous.confirmRemove.token !== token) return previous
              return { ...previous, confirmRemove: null }
            })
          }, 3000)
        }
      }
      const save = async () => {
        if (!state.writable || state.saving) return
        const submitted = state.bindings
        const submittedRevision = state.revision
        const expectedRevision = typeof state.serverRevision === 'string' ? state.serverRevision : undefined
        const baselineRowIds = Array.isArray(state.baselineRowIds) ? state.baselineRowIds : undefined
        const noticeToken = ++saveNoticeToken
        setState((previous) => ({ ...previous, saving: true, error: null, fieldError: null, saved: false }))
        try {
          const requestBody = { bindings: submitted }
          if (expectedRevision !== undefined) requestBody.expectedRevision = expectedRevision
          const response = await fetch('/api/codex-replica/bridge', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify(requestBody),
          })
          const payload = await response.json().catch(() => ({}))
          if (!response.ok || payload.ok === false) {
            const requestError = new Error(payload.error || `HTTP ${response.status}`)
            requestError.status = response.status
            requestError.code = payload.code
            requestError.revision = typeof payload.revision === 'string' ? payload.revision : undefined
            throw requestError
          }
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
              const bindings = Array.isArray(refreshed.bindings)
                ? refreshed.bindings
                : Array.isArray(payload.bindings) ? payload.bindings : previous.bindings
              return {
                ...previous,
                saving: false,
                dirty: false,
                saved: true,
                error: null,
                writable: refreshed.writable === true,
                bindings,
                baselineRowIds: rowIdsFromBindings(bindings),
                sources: Array.isArray(refreshed.sources) ? refreshed.sources : previous.sources,
                account: refreshed.account !== undefined ? refreshed.account : (previous.account ?? null),
                serverRevision: typeof refreshed.revision === 'string'
                  ? refreshed.revision
                  : (typeof payload.revision === 'string' ? payload.revision : previous.serverRevision),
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
              baselineRowIds: rowIdsFromBindings(bindings),
              sources: previous.sources.filter((source) => !ownProviders.has(source.id)),
              serverRevision: typeof payload.revision === 'string' ? payload.revision : previous.serverRevision,
              revision: previous.revision + 1,
            }
          })
          const timer = globalThis.setTimeout
          if (typeof timer === 'function') {
            timer(() => {
              setState((previous) => {
                if (!previous.saved || saveNoticeToken !== noticeToken) return previous
                return { ...previous, saved: false }
              })
            }, 4000)
          }
        } catch (error) {
          const adapterCollision = error?.code === 'DUPLICATE_ADAPTER'
            || /an adapter for provider .* is already registered/i.test(String(error?.message ?? ''))
          if (!adapterCollision && (error?.status === 409 || error?.code === 'CONFLICT')) {
            // Never blindly advance serverRevision and let the next save
            // overwrite concurrent changes. Fetch the latest snapshot and only
            // auto-merge when every existing local row is unchanged and all
            // local additions are new provider ids; otherwise require reload.
            let latest
            try {
              latest = await fetchBridge()
            } catch {
              latest = undefined
            }
            const merged = latest !== undefined
              && latest.ok !== false
              && Array.isArray(latest.bindings)
              && typeof latest.revision === 'string'
              ? mergeConflictBindings(submitted, latest.bindings, baselineRowIds)
              : { ok: false }
            if (merged.ok) {
              const ownProviders = new Set(merged.bindings.map((binding) => binding?.provider))
              setState((previous) => {
                if (previous.revision !== submittedRevision) {
                  return { ...previous, saving: false, error: t('errorConflict'), fieldError: null }
                }
                return {
                  ...previous,
                  saving: false,
                  ...(latest.writable === undefined ? {} : { writable: latest.writable === true }),
                  bindings: merged.bindings,
                  sources: Array.isArray(latest.sources)
                    ? latest.sources.filter((source) => !ownProviders.has(source?.id))
                    : previous.sources,
                  account: latest.account !== undefined ? latest.account : previous.account,
                  serverRevision: latest.revision,
                  baselineRowIds: rowIdsFromBindings(latest.bindings),
                  error: t('errorConflictRebased'),
                  fieldError: null,
                  dirty: true,
                  saved: false,
                  revision: previous.revision + 1,
                }
              })
              return
            }
            setState((previous) => ({
              ...previous,
              saving: false,
              error: t('errorConflict'),
              fieldError: null,
            }))
            return
          }
          const raw = error.message || String(error)
          decodeEditedIndex = state.lastEdited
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
      const locked = !state.writable || state.saving
      const account = state.account
      const signedIn = account?.signedIn === true
      const accountEmail = typeof account?.email === 'string' ? account.email.trim() : ''
      const expiresValue = account?.expiresAt
      const expiresDate = expiresValue ? new Date(expiresValue) : null
      const expiresValid = expiresDate !== null && !Number.isNaN(expiresDate.getTime())
      const statusClass = state.error ? 'crb-statusError' : state.dirty ? 'crb-statusDirty' : state.saved ? 'crb-statusSaved' : ''
      const statusText = state.saved
        ? t('statusSaved')
        : state.error
          ? `${t('error')}: ${state.error}`
          : state.dirty
            ? t('statusDirty')
            : t('statusClean')
      return h('div', { className: 'crb-page', 'aria-busy': state.loading },
        h('style', null, css),
        h('div', { className: 'crb-head' },
          h('h2', null, t('title')),
          h('p', null, t('intro'))),
        state.loading
          ? h('p', { className: 'crb-status', role: 'status' }, t('loading'))
          : state.error && state.bindings.length === 0
            ? h('div', { className: 'crb-row' },
                h('p', { className: 'crb-error', role: 'alert' }, `${t('error')}: ${state.error}`),
                h('button', { className: 'crb-btn crb-btnSecondary', type: 'button', onClick: reset }, t('retry')))
            : h(React.Fragment, null,
                !state.writable && h('p', { className: 'crb-notice' }, t('readonly')),
                state.bindings.length === 0 && h('p', { className: 'crb-status' }, t('noBindings')),
                subscriptionEnabled && h('section', { className: 'crb-account', 'aria-label': t('account') },
                  h('div', { className: 'crb-accountRow' },
                    h('span', { className: 'crb-accountId' },
                      h('span', { className: `crb-pill ${signedIn ? 'crb-pillSuccess' : 'crb-pillIdle'}` },
                        h('span', { className: 'crb-pillDot', 'aria-hidden': 'true' }),
                        signedIn ? t('signedIn') : t('signedOutShort')),
                      h('span', { className: 'crb-accountLabel' }, t('account'))),
                    signedIn
                      ? h('span', { className: 'crb-accountDetails' },
                          accountEmail ? h('span', { className: 'crb-accountEmail' }, accountEmail) : null,
                          expiresValue
                            ? h('span', { className: 'crb-accountExpiry' },
                                `${t('expires')} `,
                                expiresValid
                                  ? h('time', { dateTime: expiresDate.toISOString() }, formatDateTime(expiresDate))
                                  : String(expiresValue))
                            : null)
                      : null),
                  signedIn ? null : h('p', { className: 'crb-accountNote' }, t('signedOut'))),
                h('div', { className: 'crb-list' },
                  state.bindings.map((binding, index) => {
                    const title = `${binding.displayName || binding.provider || `#${index + 1}`}`
                    const titleId = `crb-${index}-title`
                    const shapingId = `crb-${index}-shaping`
                    const auth = binding.auth ?? 'api-key'
                    const armed = state.confirmRemove !== null && state.confirmRemove.index === index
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
                    const source = state.sources.find((candidate) => candidate.id === binding.upstreamProvider)
                    const models = Array.isArray(source?.models) ? source.models : []
                    const subscriptionSource = isSubscriptionSource(source, binding.upstreamProvider)
                    const modelSelected = selectedModelsFor(binding, models)
                    const modelOpen = state.modelsOpen[index] === true
                    const hasCardError = state.fieldError !== null && state.fieldError.index === index
                    const missingAuto = sourceNeedsAdvanced(binding, source)
                    const forwarded = binding.transport === 'chat-completions' || binding.transport === 'forward'
                    const redactedBaseURL = typeof binding.baseURL === 'string' && binding.baseURL.includes('[REDACTED]')
                    const advancedOpen = hasCardError || missingAuto || state.advancedOpen[index] === true
                    return h('section', { className: 'crb-card', key: index, 'aria-labelledby': titleId },
                      h('div', { className: 'crb-cardHead' },
                        h('div', { className: 'crb-cardIdentity' },
                          h('h3', { className: 'crb-cardTitle', id: titleId }, title),
                          h('div', { className: 'crb-tags' },
                            h('span', { className: 'crb-tag crb-tagMono', title: t('provider') }, binding.provider || `#${index + 1}`),
                            h('span', { className: 'crb-tag' }, auth === 'subscription' ? t('authSubscription') : t('authApiKey')),
                            binding.enabled === false && h('span', { className: 'crb-tag crb-tagOff' }, t('disabledTag')))),
                        h('div', { className: 'crb-cardActions' },
                          h('label', { className: 'crb-switch' },
                            h('input', {
                              id: `crb-${index}-enabled`,
                              className: 'crb-switchInput',
                              type: 'checkbox',
                              checked: binding.enabled !== false,
                              disabled: locked,
                              onChange: (event) => update(index, { enabled: event.target.checked }),
                            }),
                            h('span', { className: 'crb-switchTrack', 'aria-hidden': 'true' }, h('span', { className: 'crb-switchThumb' })),
                            h('span', { className: 'crb-switchLabel' }, t('enabled'))),
                          h('button', {
                            className: armed ? 'crb-remove crb-removeArmed' : 'crb-remove',
                            type: 'button',
                            disabled: locked,
                            ...(armed ? { 'aria-label': `${t('removeConfirm')} ${title}` } : { 'aria-label': `${t('remove')} ${title}` }),
                            onClick: () => requestRemove(index),
                          }, armed ? t('removeConfirm') : t('remove')))),
                      field('source', 'source', (id, describedBy, invalid) => h('select', {
                        id,
                        className: 'crb-input crb-select',
                        value: binding.upstreamProvider ?? '',
                        disabled: locked,
                        'aria-describedby': describedBy,
                        'aria-invalid': invalid ? 'true' : undefined,
                        onChange: (event) => updateSource(index, event.target.value),
                      },
                      h('option', { value: '' }, t('selectSource')),
                      sourceOptions(binding, state.sources).map((source) => h('option', { key: source.id, value: source.id }, sourceLabel(source)))), 'sourceHint'),
                      binding.upstreamProvider !== '' && h('div', {
                        className: 'crb-modelSection',
                        role: 'group',
                        'aria-labelledby': `crb-${index}-models`,
                      },
                      h('div', { className: 'crb-modelHead' },
                        h('span', { className: 'crb-label', id: `crb-${index}-models` }, t('models')),
                        h('div', { className: 'crb-modelActions' },
                          h('span', { className: 'crb-modelSummary', id: `crb-${index}-models-summary` }, modelSummary(t, binding, models)),
                          models.length > 0 && h('button', {
                            className: 'crb-miniBtn',
                            type: 'button',
                            'aria-expanded': modelOpen,
                            'aria-controls': `crb-${index}-models-panel`,
                            onClick: () => toggleModels(index),
                          }, modelOpen ? t('hideModels') : t('selectModels')),
                          Array.isArray(binding.models) && models.length === 0 && h('button', {
                            className: 'crb-miniBtn',
                            type: 'button',
                            disabled: locked,
                            onClick: () => update(index, { models: undefined }),
                          }, t('useAllModels')))),
                      modelOpen && h('div', { className: 'crb-modelSection', id: `crb-${index}-models-panel` },
                        models.length === 0
                          ? h('span', { className: 'crb-hint' }, source === undefined ? t('modelsUnavailable') : t('modelsEmpty'))
                          : h(React.Fragment, null,
                              h('div', { className: 'crb-modelActions' },
                                h('button', {
                                  className: 'crb-miniBtn',
                                  type: 'button',
                                  disabled: locked,
                                  onClick: () => updateModelSelection(index, () => 'all'),
                                }, t('selectAll')),
                                h('button', {
                                  className: 'crb-miniBtn',
                                  type: 'button',
                                  disabled: locked,
                                  onClick: () => updateModelSelection(index, () => 'none'),
                                }, t('clearAll'))),
                              h('div', { className: 'crb-modelGrid' },
                                models.map((model) => {
                                  const modelLabel = model.name && model.name !== model.id ? `${model.name} (${model.id})` : model.id
                                  return h('label', { className: 'crb-modelOption', key: model.id },
                                    h('input', {
                                      className: 'crb-modelOptionInput',
                                      type: 'checkbox',
                                      checked: modelSelected.has(model.id),
                                      disabled: locked,
                                      'aria-label': modelLabel,
                                      onChange: (event) => updateModelSelection(index, (selected) => {
                                        if (event.target.checked) selected.add(model.id)
                                        else selected.delete(model.id)
                                        return [...selected]
                                      }),
                                    }),
                                    h('span', { className: 'crb-modelOptionBody' },
                                      h('span', { className: 'crb-modelName' }, model.name || model.id),
                                      model.name && model.name !== model.id ? h('code', { className: 'crb-modelId' }, model.id) : null
                                    )
                                  )
                                })
                              ),
                              h('span', { className: 'crb-hint' }, t('modelsHint'))))),
                      h('div', { className: 'crb-advanced' },
                        h('button', {
                          className: 'crb-advancedToggle',
                          type: 'button',
                          'aria-expanded': advancedOpen,
                          'aria-controls': `crb-${index}-advanced`,
                          onClick: () => toggleAdvanced(index),
                        },
                        h('span', null, t('advanced')),
                        h('span', { className: 'crb-advancedChevron', 'aria-hidden': 'true' }, advancedOpen ? '▴' : '▾')),
                        advancedOpen && h('div', { className: 'crb-advancedBody', id: `crb-${index}-advanced` },
                          h('span', { className: 'crb-hint' }, t('advancedHint')),
                          h('div', { className: 'crb-pair' },
                        field('provider', 'provider', (id, describedBy, invalid) => h('input', {
                          id,
                          className: 'crb-input',
                          value: binding.provider ?? '',
                          disabled: locked,
                          'aria-describedby': describedBy,
                          'aria-invalid': invalid ? 'true' : undefined,
                          onChange: (event) => update(index, { provider: event.target.value }),
                        }), 'providerHint'),
                        field('auth', 'auth', (id, describedBy, invalid) => h('select', {
                          id,
                          className: 'crb-input crb-select',
                          value: binding.auth ?? 'api-key',
                          disabled: locked,
                          'aria-describedby': describedBy,
                          'aria-invalid': invalid ? 'true' : undefined,
                          onChange: (event) => updateAuth(index, event.target.value),
                        },
                        h('option', { value: 'subscription' }, t('authSubscription')),
                        h('option', { value: 'api-key' }, t('authApiKey'))))),
                      field('transport', 'transport', (id, describedBy, invalid) => h('select', {
                        id,
                        className: 'crb-input crb-select',
                        value: binding.transport === 'chat-completions' || binding.transport === 'forward' ? 'chat-completions' : 'responses',
                        disabled: locked || binding.auth === 'subscription',
                        'aria-describedby': describedBy,
                        'aria-invalid': invalid ? 'true' : undefined,
                        onChange: (event) => update(index, { transport: event.target.value }),
                      },
                      h('option', { value: 'responses' }, t('transportResponses')),
                      h('option', { value: 'chat-completions' }, t('transportForward'))), 'transportHint'),
                      !forwarded && auth === 'api-key' && field('credentialMode', 'credentialMode', (id, describedBy, invalid) => h('select', {
                        id,
                        className: 'crb-input crb-select',
                        value: binding.credentialMode === 'source-headers' || binding.credentialMode === 'none'
                          ? binding.credentialMode
                          : 'bearer',
                        disabled: locked,
                        'aria-describedby': describedBy,
                        'aria-invalid': invalid ? 'true' : undefined,
                        onChange: (event) => update(index, {
                          credentialMode: event.target.value,
                          apiKeyEnv: undefined,
                        }),
                      },
                      h('option', { value: 'bearer' }, t('credentialModeBearer')),
                      h('option', { value: 'source-headers' }, t('credentialModeSourceHeaders')),
                      h('option', { value: 'none' }, t('credentialModeNone'))), 'credentialModeHint'),
                      forwarded && h('span', { className: 'crb-hint' }, t('forwardHint')),
                      field('displayName', 'displayName', (id, describedBy, invalid) => h('input', {
                        id,
                        className: 'crb-input',
                        value: binding.displayName ?? '',
                        disabled: locked,
                        'aria-describedby': describedBy,
                        'aria-invalid': invalid ? 'true' : undefined,
                        onChange: (event) => update(index, { displayName: event.target.value }),
                      })),
                      !forwarded && field('baseURL', 'baseURL', (id, describedBy, invalid) => h('input', {
                        id,
                        className: 'crb-input',
                        value: binding.baseURL ?? '',
                        disabled: locked,
                        'aria-describedby': describedBy,
                        'aria-invalid': invalid ? 'true' : undefined,
                        onChange: (event) => update(index, { baseURL: event.target.value }),
                      }), redactedBaseURL ? 'baseURLRedactedHint' : undefined),
                      !forwarded && auth === 'api-key' && (binding.credentialMode ?? 'bearer') === 'bearer'
                        && field('apiKeyEnv', 'apiKeyEnv', (id, describedBy, invalid) => h('input', {
                        id,
                        className: 'crb-input',
                        value: binding.apiKeyEnv ?? '',
                        disabled: locked,
                        'aria-describedby': describedBy,
                        'aria-invalid': invalid ? 'true' : undefined,
                        onChange: (event) => update(index, { apiKeyEnv: event.target.value }),
                      })),
                      h('div', { className: 'crb-field', role: 'group', 'aria-labelledby': shapingId },
                        h('span', { className: 'crb-label', id: shapingId }, t('shaping')),
                        h('div', { className: 'crb-shapingGrid' },
                          SHAPING_FIELDS.map((option) => {
                            const checked = binding[option.key] !== false
                            return h('label', { className: 'crb-option', key: option.key },
                              h('input', {
                                className: 'crb-optionInput',
                                type: 'checkbox',
                                checked,
                                disabled: locked,
                                'aria-label': t(option.label),
                                onChange: (event) => update(index, { [option.key]: event.target.checked }),
                              }),
                              h('span', { className: 'crb-optionBody' },
                                h('span', { className: 'crb-optionTitle' }, t(option.label)),
                                h('code', { className: 'crb-optionCode' }, option.key),
                                h('span', { className: 'crb-optionDesc' }, t(option.desc))),
                              h('span', { className: 'crb-switchSmall', 'aria-hidden': 'true' },
                                h('span', { className: 'crb-switchTrack' }, h('span', { className: 'crb-switchThumb' }))))
                          }))
                        )
                      )
                    )
                  )
                }),
                  h('button', { className: 'crb-add', type: 'button', disabled: locked || state.bindings.length >= MAX_BRIDGE_BINDINGS, onClick: add }, t('add'))),
                h('div', { className: 'crb-footer' },
                  h('span', { className: `crb-status ${statusClass}`.trim(), role: state.error ? 'alert' : 'status', 'aria-live': state.error ? 'assertive' : 'polite' }, statusText),
                  h('div', { className: 'crb-footerActions' },
                    h('button', { className: 'crb-btn crb-btnSecondary', type: 'button', disabled: !state.writable || state.saving || !state.dirty, onClick: reset }, t('discard')),
                    h('button', { className: 'crb-btn crb-btnPrimary', type: 'button', disabled: state.saving || !state.dirty || !state.writable, onClick: save }, state.saving ? t('saving') : t('save'))))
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
