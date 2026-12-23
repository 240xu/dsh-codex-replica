<p align="center"><img src="icon.svg" width="128" height="128" alt="Codex Replica 图标"></p>

<div align="center">

# Codex Replica for DeepSeek Harness

**简体中文** · [English](README.en.md)

**把官方 Codex 的模型行为带进 DeepSeek Harness**

按官方 Codex v0.179.0 的提示词、工具、上下文、压缩与 Hooks 行为工作；可用 ChatGPT 订阅额度，也可接你自己的 API-key / 兼容网关。普通使用不依赖 Codex CLI。

[![npm](https://img.shields.io/npm/v/@240xu/dsh-codex-replica?logo=npm&label=npm)](https://www.npmjs.com/package/@240xu/dsh-codex-replica)
[![npm 总下载量](https://img.shields.io/npm/dt/@240xu/dsh-codex-replica?logo=npm&label=%E6%80%BB%E4%B8%8B%E8%BD%BD%E9%87%8F)](https://www.npmjs.com/package/@240xu/dsh-codex-replica)
[![MIT](https://img.shields.io/badge/license-MIT-111111.svg)](LICENSE)
[![Star](https://img.shields.io/github/stars/240xu/dsh-codex-replica?style=flat&logo=github&label=Star)](https://github.com/240xu/dsh-codex-replica/stargazers)

[核心功能](#核心功能) · [安装](#安装) · [快速开始](#快速开始) · [全部功能](#全部功能) · [常见问题](#常见问题) · [Agent 参考](#agent-reference)

</div>

> [!NOTE]
> **架构说明**：本插件负责 Codex 的模型行为与 Responses 协议层。ChatGPT 订阅的登录、额度查看、账号切换与专用代理由已安装的 `dsh-codex-subscription` 插件提供；本插件复用它的账号 vault、模型目录和账号代理，不重复实现登录页面。

## 本版更新 · v0.2.2

- 严格 Codex 模型可见面：在真实加载 `dsh-codex-subscription` 时，订阅原生工具、persistent / ultra 提示词 context 与请求侧偏好不会进入 Codex Replica 请求；已知官方模型的 reasoning 档位、顺序、默认值和能力元数据严格以官方 Codex profile 为准。
- 订阅代理读取失败时 fail-closed：账号代理文件损坏、格式非法或账号 URL 非法时直接报错，不再静默回退到默认或 legacy 代理。
- 代理地理 → 时区一致性：会话时区缓存按选中代理记录，账号或代理切换后下一轮刷新 `<timezone>` / `<current_date>` 并输出一次 `<environment_context>` diff；IP / 国家 / 城市等地理元数据只留在内部缓存，不进入模型上下文。
- 统一 `delegationDepth` 子代理判定，context、shadow transcript、transport 与图片生成共用同一套代理选择。
- 文档补充 DSH 预设共享宿主叠加机制与白名单边界说明，以及订阅代理解析顺序、fail-closed 和时区刷新策略。

[详细校验记录](docs/PARITY.md) · [订阅路由说明](docs/SUBSCRIPTION.md)

## 与 dsh-codex-subscription 的特别适配

本插件不是把任意 OpenAI 兼容接口简单转发，而是对 `dsh-codex-subscription` 做了专门接线，当前按 **3.6.0** 的账号与代理格式验证：

- **账号与登录**：直接复用订阅插件写入 DSH credentials 的 `codex-subscription/accounts` 账号 vault（当前 active 账号、access / refresh token 与续期结果）；登录、设备码、账号切换与额度页面仍由订阅插件提供。
- **模型目录**：订阅路由的模型可用性和显示名称来自 `dsh-codex-subscription` / `openai-codex` 来源；模型选择器里的推理档位、顺序、默认值以及影响请求的能力元数据严格按官方 Codex profile 提供，不接受订阅插件运行时偏好的覆盖。
- **专用账号代理**：读取订阅插件 3.6.0 的 `account-proxies.json`（默认代理、账号级主 / 备代理）及 active 账号匹配关系；子代理在候选代理之间轮转，环境时区按当前选中代理的出口动态解析；同时保留旧版 `DSH_CODEX_SUBSCRIPTION_PROXY` / `codex-subscription.proxy` 的兼容回退。账号代理文件损坏或格式非法时 fail-closed 报错，不会静默回退到其他代理。
- **请求协议层**：订阅账号的模型请求复用本插件自己的 Codex Responses 传输整形，而不是走订阅插件的原生聊天请求路径；官方 Codex 提示词、工具、压缩和 hook 行为因此同样作用于订阅额度。
- **图片生成**：`image_gen__imagegen` 使用同一订阅账号与代理调用 Images API，不额外要求 API Key。
- **严格模型可见面隔离**：只复用订阅插件的账号、额度、模型目录和代理；连接器、语音、草图、手机远控、Skydive 等原生工具，以及订阅插件的 persistent / ultra 提示词 context 等原生请求侧内容，都不会进入 Codex Replica 的模型请求。

> **为什么预设里需要过滤 DSH 内容？** DSH 的 agent 预设是在共享宿主上叠加的 scoped 插件集合，不是从空白环境启动的独立应用：profile 根层的核心服务、全局插件、ToolRegistry 和 systemPrompt / runtime-context 仍会被预设继承。本插件不修改 DSH 宿主，只利用公开扩展点做 fail-closed 白名单收口：`persona` 提供完整 Codex 系统提示词并压制 DSH 可选 runtime context，tool root 只暴露官方 Codex 工具 / MCP / 显式 `extraTools`，pre-step 和 Responses transport 再按来源白名单丢弃 DSH 宿主或其他插件注入的消息。DSH 的会话、权限、审批、MCP、附件与工具执行仍由宿主负责。

升级 `dsh-codex-subscription` 后，如果其账号 vault 或代理文件格式发生变化，可能需要同步更新本插件；遇到登录状态或代理读取异常时，请先确认订阅插件自身可正常使用。

## 核心功能

| 你想做什么 | 插件提供什么 |
| --- | --- |
| **像官方 Codex 一样对话和改代码** | 选择 **Codex Replica** 预设，使用官方 v0.179.0 的模型指令、工具面、权限文案、`AGENTS.md`、上下文差异与压缩行为；支持经典 `gpt-5.5` 和官方 Responses Lite（`gpt-6.x` / `gpt-5.6`）模型。 |
| **直接用 ChatGPT 订阅额度** | 复用已安装的 `dsh-codex-subscription` 的账号登录 / 额度 / 模型目录 / 账号代理；模型请求由本插件重新整形为 Codex Responses 请求，并在模型选择器中选择 **Codex Replica (ChatGPT Subscription)**。 |
| **接自己的 API Key 或兼容网关** | 在 **设置 → Codex Replica** 添加绑定：指定来源供应商、桥接路由 ID、上游 Base URL、API Key 引用和 Codex 整形开关。 |
| **生成和编辑图片** | 订阅且模型支持图片输入时，模型可直接调用官方 `image_gen__imagegen` 出图或编辑参考图；结果自动保存到 `$CODEX_HOME/generated_images`。 |
| **使用 MCP、Skills 和 Code Mode** | DSH MCP 工具以 Codex namespace / deferred 工具暴露；DSH skills 进入 Codex skills 目录；Responses Lite 模型使用 Code Mode 的 `exec` / `wait` 单元格。 |
| **运行 Codex Hooks** | 从 `$CODEX_HOME/hooks.json` 和可信项目 `.codex/hooks.json` 读取 hooks，覆盖工具调用、会话、压缩、Stop、子代理和模型请求观察事件。 |
| **代码审查、计划与多代理** | 支持 `/codex-review` 审查命令、可选 `update_plan`、Goals、多代理 V1/V2 工具，以及 `request_user_input`。 |
| **统一管理桥接** | 在 **设置 → Codex Replica** 编辑并保存绑定；订阅登录与代理配置继续在 **设置 → Codex 订阅**。 |

模型、可用推理档位和账号开放情况以你的订阅账号 / 上游网关实际返回为准。[查看完整功能 →](#全部功能)

## 准备 DSH

请使用兼容的[官方 DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/releases) 版本。可安装范围见[插件清单](package.json)中的 `engines.dsh`（当前为 `^0.3.0-rc.3`），Node.js 要求 `>=22`。

- 走 **ChatGPT 订阅路线**：还需要另行安装 `dsh-codex-subscription`，并完成账号登录（以及它要求的专用代理配置）。
- 走 **API-key 路线**：不需要订阅插件，直接在 **设置 → Codex Replica** 添加 API-key binding。
- 只有运行官方差分校验（`npm run test:parity`）才需要官方 Codex 0.179.0 二进制。

<details>
<summary>推荐使用方式</summary>

- **推荐：先装插件，再重启 DSH**。本插件同时包含 Host 侧供应商桥接模块和浏览器设置页；安装或更新插件后重启一次 DSH，可以避免 Host 模块缓存与客户端页面版本不一致。
- **订阅用户**：在同一 DSH profile 中同时安装 `dsh-codex-subscription` 和本插件，先完成订阅登录，再选择 Codex Replica 模型。
- **桌面端、网页版与命令行**：都使用同一套 DSH 插件系统；如果在终端中安装，请确认命令作用在你实际使用的 profile 上。

</details>

## 安装

### 在插件页面安装（推荐）

1. 打开 DSH 的 **插件 → 添加插件**。
2. 在 **包名或地址** 中粘贴带版本号的包名：

   ```text
   @240xu/dsh-codex-replica@0.2.2
   ```

3. 点击 **安装**，等待完成；按页面提示重启 DSH。
4. 打开 **设置 → Codex Replica** 检查或配置桥接；使用订阅路线时，再到 **设置 → Codex 订阅** 完成登录。

<details>
<summary>为什么包名里带版本号？</summary>

DSH 插件页只提供发布满 24 小时的版本。只填包名时，新版本发布后的第一天可能装到旧版；带版本号可直接指定这一版。若插件页提示该版本暂不可用，可以改用下面的终端命令（直接走官方 npm 源）：

```sh
dsh plugin --profile web add @240xu/dsh-codex-replica@0.2.2 --registry=https://registry.npmjs.org
```

</details>

<details>
<summary>终端安装（已能运行 dsh 命令）</summary>

```sh
dsh plugin --profile web add @240xu/dsh-codex-replica@0.2.2 --registry=https://registry.npmjs.org
```

安装完成后重启 DSH。订阅路线需要另装 `dsh-codex-subscription`：

```sh
dsh plugin --profile web add dsh-codex-subscription@3.6.0 --registry=https://registry.npmjs.org
```

插件页面和终端均由 DSH 管理安装。

</details>

## 快速开始

1. 安装本插件（以及订阅路线需要的 `dsh-codex-subscription`）后**重启 DSH**。
2. 新建或切换会话，选择 **Codex Replica** 预设（预设 ID：`codex`）。
3. 选择模型路线：
   - **ChatGPT 订阅**：在 **设置 → Codex 订阅** 登录 ChatGPT；然后在模型选择器中选择 **Codex Replica (ChatGPT Subscription)** 路由。
   - **API Key / 兼容网关**：在 **设置 → Codex Replica** 添加绑定，填写来源供应商、桥接路由 ID（不能是 `openai-codex`）、认证方式、上游 Base URL、API Key 引用，并保存。
4. 选择模型：
   - `gpt-5.5` 使用经典 Responses 档；
   - `gpt-6.x`、`gpt-5.6-*`、`gpt-daybreak-*`、`codex-auto-review` 等官方 `use_responses_lite` 模型自动使用 Responses Lite 请求形状与对应模型指令；
   - 未登记的模型 slug 使用官方 synthetic fallback，而不是随便套用其他模型的提示词。

## 设置与界面

| 设置页 | 在这里做什么 |
| --- | --- |
| **设置 → Codex Replica** | 管理供应商桥接绑定：新增 / 移除绑定、选择来源供应商、设置桥接路由 ID、显示名称、认证方式（API Key / ChatGPT 订阅）、上游 Base URL、API Key 凭证引用，以及 custom `apply_patch`、`tool_search`、`web_search`、延迟工具、工具上下文、skills 指令等整形开关。保存会触发桥接插件重新加载。 |
| **设置 → Codex 订阅** | 订阅账号登录 / 切换、查看额度和重置时间、配置账号级主 / 备代理。本插件只复用账号 vault、模型目录和代理选择，不复制这里的功能页面。 |

订阅桥接只有在 `dsh-codex-subscription` 已登录、且当前路由是 **Codex Replica (ChatGPT Subscription)** 时才会拿到账号与代理。订阅插件自带的连接器、语音、草图、远程控制、Skydive 等原生工具**不会**被暴露到严格 Codex 工具面；本插件只使用它的账号、额度、模型目录和代理。

## 全部功能

<details>
<summary><b>模型、预设与推理等级</b></summary>

- **Codex Replica 预设**：内置 `gpt-5.5` 官方模型指令、14 个官方 Responses Lite 模型的 GPT-6 指令与角色资产，以及未知模型的官方 synthetic fallback。
- **模型 slug 匹配**：支持前缀和 namespace 形式；模型 profile 决定 system prompt、工具面、是否使用 Responses Lite、多代理版本和 reasoning effort 能力。
- **官方推理等级**：暴露各模型官方 profile 的完整 effort 集合，包括 `ultra` 和 `persistent`。
  - `ultra` 映射到官方 wire effort（`xhigh` / `max`），并在适用模型 / 模式下触发官方 proactive / multi-agent 行为。
  - `persistent` 使用时间预算和 `persistent_mode` 指令，按 `refresh_interval_seconds` 续期 deadline；DSH 冷恢复后可从持久 turn 时间重建 anchor。
- **多代理 V1 / V2**：按模型 profile 暴露 V1 `multi_agent_v1` 或多代理 V2 `collaboration` 工具面，并保持角色、mode、`multi_agent_usage_hint` 等官方指令。
- **Review 模型覆盖**：`reviewModel` / `review_model` 可覆盖 `/codex-review` 回合使用的模型。

</details>

<details>
<summary><b>工具与 Code Mode</b></summary>

- **执行与文件工具**：`exec_command`、`write_stdin`、自定义 Lark `apply_patch`、`view_image`。
- **搜索与工具发现**：`tool_search`（延迟 namespace 激活、官方 BM25 排序）、hosted `web_search`、`list_agent_models`。
- **交互与计划**：`request_user_input`、Goals（`get_goal` / `create_goal` / `update_goal`）；`update_plan` 需显式设置 `enableUpdatePlan: true`（默认关闭）。
- **多代理**：`spawn_agent`、`send_input`、`followup_task`、`wait_agent`、`close_agent`、`resume_agent`、`list_agents`、`interrupt_agent` 等按模型版本提供。
- **图片生成**：`image_gen__imagegen`（经典 namespace 与 Code Mode `generatedImage()`），使用当前订阅账号与代理，保存到 `$CODEX_HOME/generated_images`；仅在订阅路由且模型支持图片输入时暴露，默认可在配置中用 `imageGeneration: false` 或 `features.image_generation: false` 关闭；`imageGenerationAnimation: true` / `features.image_generation_animation: true` 开启 GIF 选项。
- **Code Mode**：Responses Lite 模型通过 `exec` / `wait` 在隔离子进程 / VM 中运行 JavaScript，支持可 yield 单元格、异步 / 协作 helper、超时、取消和终止；它不是独立 OS 沙箱。
- **审批边界**：提权终端或策略变化后的 `write_stdin` 输入、可写根之外的 `apply_patch` 写入会通过 DSH approval seam 发起官方 PermissionRequest 载荷审批；受保护 metadata 路径仍直接拒绝。

</details>

<details>
<summary><b>上下文、压缩与 Review</b></summary>

- **Codex 上下文**：按 Codex 规则发现项目 `AGENTS.md` 与全局 `$CODEX_HOME/AGENTS.md` / `AGENTS.override.md`；生成官方字段的 `<environment_context>`（cwd、shell、当前日期、时区、权限 profile），由 DSH 沙箱 / 审批策略实时渲染权限文案，并注入 skills 目录。
- **上下文 diff**：跨 turn、压缩、模型切换与冷恢复时，自动补发 AGENTS.md、环境上下文、模型切换和 mode 变化对应的 World State / developer 指令差异。
- **环境时区**：订阅路由下，`<timezone>` 与 `<current_date>` 按当前订阅账号实际选中的代理出口位置解析，并按代理 URL 缓存（6 小时 TTL）；账号或代理切换导致会话选中代理变化时，下一轮会刷新会话时区并输出一次 `<environment_context>` diff。`exitIp` / 国家 / 城市等地理元数据只保存在内部缓存，不写入模型可见上下文。写静态 IANA 时区或 `auto` 可覆盖；API-key 路由默认使用宿主时区。
- **自动与手工压缩**：对齐官方 compaction prompt、触发策略（pre-turn / mid-turn / 可选 post-turn）、模型切换触发、预算处理和 `/compact` 命令；压缩后会带官方 context、carryover user message、summary 的顺序。
- **Review 命令**：`/codex-review` 支持 `--uncommitted`（默认）、`--base <branch>`、`--commit <sha>` 加可选 `--title <title>`，或自定义 review 指令。
- **持久与冷恢复**：DSH 重启或会话冷恢复后，会从持久会话事件恢复上下文基线、compaction 状态、persistent turn anchor 与 Hook turn id。

</details>

<details>
<summary><b>MCP、Skills 与 Hooks</b></summary>

- **MCP**：DSH MCP 工具作为 Codex namespace / deferred 工具暴露；RLite 下嵌套在 Code Mode `exec` 中；同时提供 MCP resource 工具（`list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource`）。
- **Skills**：读取 DSH 实时 skill 注册表并放入 Codex skills 指令；支持项目 / 全局 `$CODEX_HOME` skills 发现和可选 host skills 读取。
- **Codex Hooks**：支持 `$CODEX_HOME/hooks.json`、可信项目 `.codex/hooks.json` 以及 profile / plugin hooks 配置，覆盖：
  - 生命周期：`SessionStart`、`SessionEnd`、`UserPromptSubmit`、`Stop`、`Interrupt`
  - 工具：`PreToolUse`、`PermissionRequest`、`PostToolUse`
  - 子代理：`SubagentStart`、`SubagentStop`
  - 压缩：`PreCompact`、`PostCompact`
  - 观察：`PreModelRequest`、`PostModelRequest`
- **Hook 信任默认安全**：bundle 预设默认 `hooksBypassTrust: false`，未信任 hooks 不会执行；可在预设配置中显式配置 `hooksTrustProject` / `hookStates` / `hooksBypassTrust`。
- **Hook 类型**：支持 `command` 和 `mcp_tool` 两种处理器（与官方 0.179.0 一致；prompt / agent 类型会被跳过）；`/codex-review` 等辅助请求不触发模型请求 hooks。

</details>

<details>
<summary><b>订阅与 API-key 桥接细节</b></summary>

- **ChatGPT 订阅**：复用 `dsh-codex-subscription` 的账号 vault、登录 / 设置界面、模型目录和账号代理。切换 active 账号后，下一次请求立即使用新账号及其代理候选；模型请求不走订阅插件自带的聊天路径，而是由本插件的 Responses 传输整形并发送。
- **代理**：订阅路由按账号代理文件 / 环境变量 fail-closed 选择代理；账号代理文件损坏或字段非法时直接报错，不会静默回退；子代理会在账号的代理候选中轮转；请求失败不会静默直连或切到其他付费路由，也不做跨候选自动 failover。
- **API-key binding**：将请求发送到配置的 OpenAI 兼容端点，附带 Codex 形状的 system / developer 上下文、工具、reasoning 与 metadata。适合自建网关或其他模型供应商。
- **不使用订阅插件原生工具**：连接器、语音、草图、手机远控、Skydive 等不属于官方 Codex 工具面，因此不会出现在 Codex Replica 的工具列表中。需要这些功能时，请在普通 DSH 预设中使用 `dsh-codex-subscription`。

</details>

<details>
<summary><b>常用配置项</b></summary>

Codex 预设行（`codex-replica`）支持：

| 选项 | 默认值 | 作用 |
| --- | --- | --- |
| `enableUpdatePlan` | `false` | 暴露 `update_plan` 及提示词行 |
| `enableExecTool` | `true` | 暴露 RLite / Code Mode 的 `exec` / `wait` |
| `mcpTools` | `auto` | MCP 工具可见性：`auto` / `off` / `direct` |
| `extraTools` | `[]` | 额外显式启用的 DSH 插件工具名 |
| `includeDshSkills` | `true` | 将 DSH skills 加入 Codex skills 目录 |
| `environmentTimezone` | `auto` | `auto`（按代理出口解析）或静态 IANA 时区 |
| `reviewModel` | — | `/codex-review` 回合使用的模型覆盖 |
| `hooksEnabled` / `hooksBypassTrust` / `hooksTrustProject` | `hooksBypassTrust: false` | Hook 桥接与信任控制；默认拒绝未信任 hooks |
| `imageGeneration` | 开启 | 设为 `false` 关闭 `image_gen__imagegen` |
| `imageGenerationAnimation` | `false` | 开启后 `image_gen__imagegen` 提供 GIF 选项 |
| `tokenBudget` | 关闭 | 显式开启实验性 Token Budget 流程（`new_context` / `get_context_remaining` 等） |

桥接 binding 与订阅字段详见 [docs/SUBSCRIPTION.md](docs/SUBSCRIPTION.md)。

</details>

<details>
<summary><b>已知边界</b></summary>

- 本插件在 bundle 层复刻官方 Codex 的默认模型可见行为；DSH 宿主能力边界仍会留下少量差异，例如 Code Mode 不是独立 OS 沙箱、on-demand MCP loader 不支持、Review 不新开独立 DSH session、浏览器上传图片缺少 sidecar 时无法还原原始绝对路径、zsh/fish shell 快照不支持等。
- 上游默认关闭的实验特性（`CurrentTimeReminder`、`RequestPermissionsTool`、`RolloutBudget`、`ContextManagement`、`AsyncCompaction`、`MemoryTool` 等）保持默认关闭；`TokenBudget` 需显式配置。
- 完整残差清单与验证方式见 [docs/PARITY.md](docs/PARITY.md) 与 [docs/NOTES.md](docs/NOTES.md)。

</details>

## 常见问题

<details>
<summary>需要先安装 Codex CLI 吗？</summary>

不需要。普通对话、工具调用、`/codex-review`、订阅出图都由本插件通过 DSH 和 Responses 协议完成。只有运行官方 parity 校验（`npm run test:parity`）时才需要官方 Codex 0.179.0 二进制。

</details>

<details>
<summary>和 dsh-codex-subscription 是什么关系？</summary>

两者可以同时安装，职责不同：

- `dsh-codex-subscription` 负责 ChatGPT 登录、账号 vault、额度与模型目录、账号专用代理，以及它自己的连接器 / 语音 / 草图等扩展功能；
- 本插件负责 **Codex 模型行为与 Responses 供应商桥接**。订阅路线复用前者的账号和模型目录，但模型请求经过本插件整形，工具面严格按官方 Codex 提供。

订阅账号的登录入口仍在 **设置 → Codex 订阅**；本插件的设置页只负责供应商桥接绑定。

</details>

<details>
<summary>更新后设置页 HTTP 404，或桥接组件显示“未运行”？</summary>

通常是 DSH 还在运行旧进程：本插件的 Host 侧供应商桥接模块和浏览器设置页是分开加载的，更新源码 / 安装新版本后需要重启一次 DSH，让旧的 ESM 模块缓存释放。重启后打开 **设置 → Codex Replica** 即可恢复；这也适用于看到 `@local/dsh-codex-replica/provider` / `codex-replica-bridge` 一直未运行的情况。

</details>

<details>
<summary>设置页显示“ChatGPT 订阅账号未登录”怎么办？</summary>

先到 **设置 → Codex 订阅** 完成登录（或确认账号未过期）。本插件的 **设置 → Codex Replica** 只读取订阅插件里的账号状态；如果桥接接口本身 404，页面也会回退显示未登录，因此先确认插件已运行。

</details>

<details>
<summary>为什么模型选择器里没有 `image_gen__imagegen`？</summary>

需要同时满足：

1. 当前路由是 **Codex Replica (ChatGPT Subscription)**（API-key / WorkBuddy 路由不暴露该工具）；
2. 当前模型支持图片输入；
3. 配置中的 `imageGeneration` 没有被设为 `false`（或 `features.image_generation: false`）；
4. 订阅账号已登录且使用的是付费计划。

生成的图片保存在 `$CODEX_HOME/generated_images/<session>/`；开启 `imageGenerationAnimation` 后工具还会提供 GIF 选项。

</details>

<details>
<summary>为什么 Codex 预设还要过滤 DSH 宿主注入的内容？</summary>

DSH 的 agent 预设是共享宿主上的作用域叠加，不是空白沙箱：根层的全局插件、工具注册表、systemPrompt context 和 runtime-context 会出现在预设的可见层里。本插件不改 DSH 宿主，因此只能在这些公开边界按严格白名单把非官方 Codex 内容挡在模型可见面之外；这不会影响 DSH 继续负责会话、权限、审批、MCP、附件和工具执行。

</details>

<details>
<summary>为什么 hooks 没有触发？</summary>

bundle 预设默认 `hooksBypassTrust: false`，未信任的 hooks 会被拒绝。把 hook 声明放到 `$CODEX_HOME/hooks.json`（或在预设配置中提供信任的 `hookStates` / 显式开启项目信任）后再试；完整信任规则见 [docs/PARITY.md](docs/PARITY.md) 的 Hooks 章节。

</details>

<details>
<summary>可以用哪些模型？</summary>

模型列表与可用推理档位以你的订阅账号返回的模型目录（或你配置的上游网关 / 模型列表）为准。内置模型资产覆盖官方 `gpt-5.5` 经典档和 14 个官方 Responses Lite 模型；目录中没有的新 slug 会使用官方 synthetic fallback。订阅账号、模型目录或网关不支持的能力不会凭空伪造。

</details>

<details>
<summary>凭据和运行状态保存在哪里？</summary>

- 包内不包含任何凭据；
- DSH 凭据保存在 `$DSH_HOME/.credentials.yaml`；
- 订阅账号 vault 与账号代理由 `dsh-codex-subscription` 管理；
- 运行期状态（例如代理时区缓存、压缩指纹等）位于 `$DSH_HOME/state/codex-replica`；
- 生成的图片位于 `$CODEX_HOME/generated_images`。

</details>

<details>
<summary>怎么反馈问题？</summary>

请到 [GitHub Issues](https://github.com/240xu/dsh-codex-replica/issues) 提交，附上：

- DSH 版本与插件版本（`@240xu/dsh-codex-replica`）；
- 使用的路由（订阅 / API key）与模型；
- 复现步骤；
- 相关日志或设置页错误信息（请先脱敏凭据）。

</details>

## 更新与卸载

在 DSH **插件** 页面找到本插件，使用更新或卸载操作，完成后按页面提示重启 DSH。卸载不会删除 `dsh-codex-subscription` 或其他插件。

<details>
<summary>终端方式</summary>

安装或更新到指定版本：

```sh
dsh plugin --profile web add @240xu/dsh-codex-replica@0.2.2 --registry=https://registry.npmjs.org
```

仅卸载本插件：

```sh
dsh plugin --profile web remove @240xu/dsh-codex-replica
```

执行后重启 DSH，让 Host 桥接模块与客户端设置页一起加载。

</details>

<a id="agent-reference"></a>

## 供 Agent 和贡献者参考

本仓库提供 Codex 模型可见契约的复刻实现、订阅 / API-key 供应商桥接及设置页。日常会话、工具审批和工作区权限仍由 DSH 管理；本插件负责 Codex 请求形状、上下文、工具面、压缩、Hooks 和桥接路由。

- 精确的官方 parity 范围与残差：[docs/PARITY.md](docs/PARITY.md)
- 订阅路由与账号代理细节：[docs/SUBSCRIPTION.md](docs/SUBSCRIPTION.md)
- 实现演进与注意事项：[docs/NOTES.md](docs/NOTES.md)
- 本地开发与打包：

```bash
npm test                  # 824 个单元测试
npm run test:mock         # 4 组确定性 mock-gateway E2E
npm run test:parity       # 对照官方 Codex 0.179.0 的 184 场景差分矩阵
npm run pack:npm -- /tmp/codex-replica-stage  # 生成可发布的 @240xu 包
```

- 本 checkout 的 `package.json` 使用 `@local/dsh-codex-replica` 以便本地 profile link；`scripts/pack-npm.mjs` 生成发布包时会改写为公共包名 `@240xu/dsh-codex-replica`。

## 项目与支持

- **只做 Codex 复刻和协议桥接**：不内置任何账号或凭据，不接管 DSH 宿主的登录、额度或模型目录页面；订阅相关功能复用 `dsh-codex-subscription`。
- **失败明确报错**：订阅代理 / 账号失败按文档链路 fail-closed，不静默直连或切到其他付费路由；上游 API 错误原样返回。
- **对官方 Codex 的验证**：资产提取自固定版本的官方 Codex 输入，配套 184 场景官方差分矩阵、824 单元测试和 4 组 mock E2E。
- **社区项目**：与 DeepSeek、OpenAI 无隶属或背书关系；ChatGPT 后端、DSH 与官方 Codex 行为都可能独立变化。

本项目为社区项目，问题反馈请使用 [GitHub Issues](https://github.com/240xu/dsh-codex-replica/issues)；欢迎提交聚焦的修复与兼容性改进。

[MIT](LICENSE)

[![powered by dsh](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
