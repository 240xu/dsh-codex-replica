# Codex Replica for DeepSeek Harness

[English](README.md) · [简体中文](README.zh-CN.md)

`@240xu/dsh-codex-replica` 是一个 [DeepSeek Harness](https://github.com/deepseek-ai/dsh) bundle，提供 **Codex Replica** 智能体预设以及 Codex 形状的 **Responses 供应商桥接**。预设复刻官方 `openai/codex` `rust-v0.179.0` 的模型可见行为，支持经典 `gpt-5.5` 档位以及官方 Responses Lite（`gpt-6.x` / `gpt-5.6`）模型档位；桥接层将 DSH 模型请求整形为 Codex 兼容的 Responses 请求。

## 主要能力

- **按模型匹配的 Codex 预设**：内置 `gpt-5.5` 指令、14 个官方 Responses Lite 模型的独立 GPT-6 指令/角色资产、未知模型的官方 synthetic fallback，以及前缀/namespace 模型 slug 匹配。
- **官方 reasoning levels**：暴露模型 profile 的完整官方 effort 集合，包括 `ultra` 以及带 deadline renewal 与持久 turn anchor 恢复的 `persistent` 长时模式。
- **Codex 上下文**：Codex 风格 `AGENTS.md` 发现（项目 + 全局 `$CODEX_HOME/AGENTS(.override).md`）、官方字段的 `<environment_context>`、由 DSH 沙箱/审批策略实时渲染的权限文案、skills 目录，以及跨 turn、压缩、模型切换和冷恢复的上下文 diff。
- **Codex 工具面**：`exec_command`、`write_stdin`、自定义 Lark `apply_patch`、`view_image`、`list_agent_models`、带延迟命名空间激活的 `tool_search`、hosted `web_search`、`request_user_input`、goals（`get_goal`/`create_goal`/`update_goal`）、多代理 V1/V2 工具、可选 `update_plan`，以及 Responses Lite 的 Code Mode（`exec`、`wait`、可 yield 单元格和异步/协作辅助接口）。
- **官方图片生成**：`image_gen__imagegen`（经典 namespace 与 Code Mode `generatedImage()`），包含官方 schema/描述、通过 ChatGPT 订阅代理调用 Images API、GIF/透明背景/参考图片、`$CODEX_HOME/generated_images` 产物保存，以及图片与 output hint 配对回放。
- **Responses Lite 对齐**：每模型 `additional_tools`、多代理 role/mode 指令、V1 `multi_agent_v1` 与 V2 `collaboration` 工具面、`reasoning.context: "all_turns"`、RLite 请求头，以及每个模型的 reasoning effort 能力（含 persistent/ultra 的 wire 映射）。
- **MCP、Skills 与 Hooks**：DSH MCP 工具作为 Codex namespace/deferred 工具暴露（RLite 下嵌套在 Code Mode `exec` 中），支持 MCP 资源工具、读取 DSH 实时 skills 注册表，以及覆盖 SessionStart/SessionEnd、UserPromptSubmit、PreToolUse/PermissionRequest/PostToolUse、Stop、SubagentStart/SubagentStop、PreCompact/PostCompact、PreModelRequest/PostModelRequest、Interrupt 的 Codex `hooks.json` 桥接。
- **供应商桥接**：Codex 形状的 Responses 传输支持两种路由：
  - **API-key binding**（`codex-replica`）：转发到配置的 OpenAI 兼容端点；
  - **ChatGPT 订阅 binding**（`codex-replica-subscription`）：复用已安装的 `dsh-codex-subscription` 插件提供的账号 vault、登录/设置 UI、模型目录与专用账号代理。
- **设置页**：在「设置 → Codex Replica」管理桥接绑定；订阅登录与代理配置仍在「设置 → Codex 订阅」。

精确的 parity 范围与已知残差见 [docs/PARITY.md](docs/PARITY.md)，订阅路由细节见 [docs/SUBSCRIPTION.md](docs/SUBSCRIPTION.md)。

## 环境要求

- DSH `^0.3.0-rc.3`（`engines.dsh`）
- Node.js `>=22`
- 使用订阅桥接时：需另行安装 `dsh-codex-subscription` 插件，并配置其账号代理（默认 fail-closed）
- 仅运行官方 parity 测试时需要：官方 Codex 0.179.0 二进制（`CODEX_OFFICIAL_BIN` 或 `CODEX_OFFICIAL_ARCHIVE`）

## 安装

通过 DSH 插件管理器安装，建议显式使用官方 npm 源，避免镜像同步滞后：

```bash
# 先确认版本已发布
npm view @240xu/dsh-codex-replica version --registry=https://registry.npmjs.org

dsh plugin --profile web add @240xu/dsh-codex-replica@0.2.1 --registry=https://registry.npmjs.org
```

安装后重启 DSH 进程，让 Host 插件与客户端 bundle 全部加载。

## 快速开始

1. 新建会话并选择 **Codex Replica** 预设（`codex`）。
2. 选择路由：
   - **API-key 桥接**：在「设置 → Codex Replica」新增 binding，配置源 provider、上游 URL、鉴权方式与整形开关；
   - **ChatGPT 订阅**：先在「设置 → Codex 订阅」完成登录，再在模型选择器中选择 **Codex Replica (ChatGPT Subscription)**。
3. 选择模型：`gpt-5.5` 使用经典 Responses 档；`use_responses_lite` 模型（`gpt-6.x`、`gpt-5.6-*`、`gpt-daybreak-*`、`codex-auto-review`）自动使用 Responses Lite 请求形状和对应模型指令；未登记 slug 使用官方 synthetic fallback。

## 配置说明

Codex 预设行支持以下常用选项：

| 选项 | 默认值 | 作用 |
| --- | --- | --- |
| `enableUpdatePlan` | `false` | 暴露 `update_plan` 及其提示词行 |
| `enableExecTool` | `true` | 暴露 RLite/Code Mode 的 `exec`/`wait` 工具 |
| `mcpTools` | `auto` | MCP 工具可见性：`auto` / `off` / `direct` |
| `extraTools` | `[]` | 额外显式启用的 DSH 插件工具名 |
| `includeDshSkills` | `true` | 将 DSH skills 加入 Codex skills 目录 |
| `environmentTimezone` | `auto` | `auto`（按代理出口解析）或静态 IANA 时区 |
| `reviewModel` | — | `/codex-review` 回合使用的模型覆盖 |
| `hooksEnabled` / `hooksBypassTrust` / `hooksTrustProject` | `hooksBypassTrust: false` | Codex hook 桥接控制；默认拒绝未信任 hooks |

桥接 binding 与订阅相关字段见 [docs/SUBSCRIPTION.md](docs/SUBSCRIPTION.md)。

### 环境时区

订阅路由下，`<environment_context>` 的 `<timezone>` 与 `<current_date>` 按当前 `dsh-codex-subscription` 账号实际使用的网络代理出口位置解析。结果按归一化代理 URL 缓存在内存和 `$DSH_HOME/state/codex-replica/proxy-timezones.json`（6 小时 TTL，内部记录 exit IP/区域等来源信息）。桥接子代理会轮转账号的代理候选，并跟随各自分配的代理时区。API-key / stock provider 路由默认使用宿主时区。可将 `environmentTimezone` 设为静态 IANA 时区或 `auto` 覆盖；预置默认值为 `auto`。模型可见的 `<environment_context>` 仍严格保持官方 Codex 字段，只包含 `<timezone>` 和派生的 `<current_date>`。

### Review 命令

`/codex-review` 支持官方 `codex exec review` 目标：`--uncommitted`（默认）、`--base <branch>`、`--commit <sha>`（可带 `--title <title>`）或自定义 review 指令。`reviewModel`（或 `review_model`）在 Responses 桥接与旧版 forward 适配器中都镜像 Codex 的 review 模型覆盖语义。

## 验证

```bash
npm test                  # 824 个单元测试
npm run test:mock         # 4 组确定性 mock gateway E2E（classic、RLite、DSH MCP/skills）
npm run test:parity       # 对照官方 Codex 0.179.0 的 184 个场景全量差分矩阵
npm run test:parity:hooks # 仅 hooks 场景
npm run test:parity:mcp   # 仅 MCP 场景
```

完整 parity 矩阵需要官方二进制；场景覆盖、规范化规则与 `--dump` 用法见 [docs/PARITY.md](docs/PARITY.md)。单元测试与 mock 测试无需外网。

## 限制与数据流

- 订阅桥接依赖另行安装的 `dsh-codex-subscription` 插件及其账号代理存储；代理/时区失败按文档链路 fail-closed 或回退。
- Responses 传输将模型请求发往配置的上游端点（订阅 binding 为 ChatGPT backend，API-key binding 为配置的 OpenAI 兼容端点）；请求抓取文件只在显式启用时写入。
- Code Mode 在隔离子进程/VM 中执行，支持超时、取消与终止，但不是独立 OS 沙箱。Codex 模式不支持按需加载 MCP 工具（请将 MCP server 设为 eager）。部分异步用户问答 UI 流程以及宿主侧 hook/transcript 投影为近似实现；完整残差清单见 [docs/PARITY.md](docs/PARITY.md) 与 [docs/NOTES.md](docs/NOTES.md)。
- 官方模型 profile 支持时，DSH 模型选择器会暴露 `ultra` 与 `persistent` 档位；Transport 映射到官方 wire effort（`ultra` → `xhigh`/`max`，`persistent` → `disabled`）并注入官方 persistent 片段。
- `image_gen__imagegen` 使用当前 ChatGPT 订阅凭据与代理，保存到 `$CODEX_HOME/generated_images`；API-key/WorkBuddy 路由不暴露该工具。
- 对提权终端执行 `write_stdin` 输入或对可写根之外路径执行 `apply_patch` 时，会通过 DSH approval seam 发起官方 PermissionRequest 载荷的审批；bundle 预设默认拒绝未信任的 Codex hooks。
- 包内不包含任何凭据。DSH 凭据保存在 `$DSH_HOME/.credentials.yaml`，运行期状态位于 `$DSH_HOME/state/codex-replica`。

## 开发与发布

本仓库 checkout 的 `package.json` 使用 `@local/dsh-codex-replica`，便于线上 DSH profile 直接 link。`npm run pack:npm` 会生成用于发布的 staging 包，将公共包名改为 `@240xu/dsh-codex-replica` 并同步改写 bundle 内部 specifier；发布的 tarball 自洽，可通过 `dsh plugin add` 安装。也可以直接用 `node scripts/pack-npm.mjs <dir>` 生成 staging 目录。

```bash
npm run sync          # 在固定 Codex 输入可用时重新生成资产
npm test
npm run test:mock
npm run test:parity
```

## 许可证

MIT — 见 [LICENSE](LICENSE)。
