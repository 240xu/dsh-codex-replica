<p align="center">
  <img src="docs/brand/banner-zh.webp" alt="Codex Replica for DeepSeek Harness" width="100%">
</p>

<div align="center">

# Codex Replica for DeepSeek Harness

**简体中文** · [English](README.en.md) · [GitHub](https://github.com/240xu/dsh-codex-replica)

<img src="icon.png" width="64" height="64" alt="Codex Replica 鲸鱼娘图标"><br>
**在 DeepSeek Harness 里使用 Codex 预设和工具**

Codex Replica 以 Codex CLI **v0.179.0** 为参照，在 DSH 中组装模型指令、工具和上下文，处理长对话压缩与 Hooks。你可以使用 ChatGPT 订阅，也可以接入自己的 Responses 兼容网关。日常使用无需安装 Codex CLI。

[![npm](https://img.shields.io/npm/v/@240xu/dsh-codex-replica?logo=npm&label=npm)](https://www.npmjs.com/package/@240xu/dsh-codex-replica)
[![GitHub release](https://img.shields.io/github/v/release/240xu/dsh-codex-replica?label=release)](https://github.com/240xu/dsh-codex-replica/releases)
[![npm 总下载量](https://img.shields.io/npm/dt/@240xu/dsh-codex-replica?logo=npm&label=%E6%80%BB%E4%B8%8B%E8%BD%BD%E9%87%8F)](https://www.npmjs.com/package/@240xu/dsh-codex-replica)
[![MIT](https://img.shields.io/badge/license-MIT-111111.svg)](LICENSE)
[![Star](https://img.shields.io/github/stars/240xu/dsh-codex-replica?style=flat&logo=github&label=Star)](https://github.com/240xu/dsh-codex-replica/stargazers)

[核心功能](#核心功能) · [安装](#安装) · [快速开始](#快速开始) · [全部功能](#全部功能) · [常见问题](#常见问题) · [Agent 参考](#agent-reference)

</div>

> [!NOTE]
> **第一次使用？** 新建会话时先选 **Codex Replica** 预设，再选模型路由。用订阅时，请选 **Codex Replica (ChatGPT Subscription)**，而不是订阅插件原生的 `openai-codex`。用 API Key 时，在 **设置 → Codex Replica** 添加绑定即可，无需安装订阅插件。

## 本版更新 · v0.2.22

DSH 最新版适配工程 + 发布流程自动化 + 0.2.21 残余修复：

- **DSH 0.4.1-alpha.2（Cordis 4.3.1-alpha.3）适配。** Cordis 现在只有 class 插件会被构造；普通函数 `apply()` 的返回值作为 effect 校验。主插件 `apply()` 原先返回 MCP bridge 预加载的 `Promise<object>`，在 0.4.1-alpha.2 触发 `TypeError('Invalid effect')` 使 Codex 预设主 fiber FAILED。现已保留异步预加载但不返回该 Promise（`void hostMcpBridgeReady`），并新增真实 Cordis 4.3.1 加载回归测试。`engines.dsh` 更新为 `^0.3.0-rc.3 || ^0.4.0-rc.1 || ^0.4.1-alpha.2`；审计全部 0.4.1 alpha 升级指南（`ctx.get` 可见性、fiber thenable/settle/snapshot、`fiber.setInject`、`FiberError`、bail false、symbol hosts、agentPresets.select、web search、MCP instructions 截断等），其余插件路径兼容。
- **DSH 0.4.0-rc.2 兼容。** 审查 release 与 `new-text-file-permissions` 指南，0.4.0-rc.2 无破坏性变更，插件在 rc.2 宿主通过验证。
- **一键发布自动化。** 新增 `scripts/release-github.mjs`（默认 dry-run，需 `--execute`）：预检工作树/tag/Release、生成 notes、创建并推送 `vX.Y.Z` tag、创建 GitHub Release + Latest、移动 `codex-v0.179.0` 别名 tag 与 Release、更新 `docs/RELEASES.md` 映射表；支持 `--npm-sha1/--npm-tarball/--no-npm/--move-alias/--push-main` 等。`scripts/release-notes.mjs` 导出可复用函数并补充 npm tarball/SHA1。
- **0.2.21 残余修复。** B-MCP-3：shadow `tool_search_output` 保留 `knownMcpServers`、`__` server 与 MCP instructions；B-SKILLS-2：bridge/stock 多旧 catalog 清理为单一可见 `codex-skills` catalog（旧副本 tombstone，保留用户/助手消息）；B-CTX-2：token-budget reset 后重新注入 `<persistent_mode>`/deadline 预算且不重复 codex-context；B-CTX-1：catalog-only `token_budget` 注册 `new_context`/`get_context_remaining`，并按执行 provider 解析 catalog options。
- **验证。** 三宿主（DSH 0.3.0-rc.3 / 0.4.0-rc.2 / 0.4.1-alpha.2）单测均 **1855/1855 PASS**（含 Cordis 4.3.1 真加载回归与 r13 新测试）；宿主矩阵均 90/90 + 1/1；mock E2E 3/3（4 条流程）；官方 parity（gpt-5.5）与 MCP parity（`mcp-baseline`、`classic-mcp-redaction`）PASS；隔离 profile 真实 DSH 启动验证通过。
- **已知限制。** DSH 0.4.1-alpha.2 的 `web_search` 新增图像搜索参数未在 Codex 预设 fallback 中暴露；插件仍向 `web.search()` 传旧宿主使用的 `llmProvider`（新宿主忽略，为兼容 0.3 保留）；CUA 工具在 0.4.1-alpha.2 需要预设显式添加 `tool-cua`（本预设原本未挂载）；永久删除会话时插件自有的 durable sidecar 清理钩子尚未接入；B-CTX-3 旧 partial system-prompt 残留仍为文档化残余。

## 本版更新 · v0.2.21

第七轮 bug-hunt swarm（16 路 hunter → 46 候选 → 14 路 R2 独立复核 → 12 组 R3 对抗交叉验证；每个进入修复的 bug 均经过 R1/R2/R3 三轮）：

- **修复 28 个确认 bug（37 个去重后问题中）**：
  - 流式：重复 `output_item.done` 幂等（不再重复块/重复执行工具调用）；`web_search_call` 复用索引不再覆盖消息文本；completed 输出顺序保留 image/message 交错；MCP 碰撞歧义 fail-closed（声明优先查找，不再合成隐藏 raw 名）。
  - Web/工具/MCP：`<svg/>`/`<math/>` 自闭合修复隐藏脚本泄漏；table 标记不再清除隐藏格式化（重构隐藏 formatting）；HTML select 中 off-stack 格式化结束标签保护；V1 子代理阻断 V2-only collab 工具；MCP HMR compat fallback 与真实 0.2.20 行为一致（role tool 消息、loader 识别/哈希、inferLoadedFromScope）。
  - 桥接：409 rebase 不再复活本地删除的 binding；Cookie/Authorization/Digest 等脱敏补全；bridge-settings 经 bridge-compat 引入新 helper 修复 HMR 链接崩溃；compat fallback 改用与真实实现一致的 allowlist。
  - 模型/角色/上下文：model-switch compaction 透传 catalogOptions；list_agent_models/shadow 使用有效 multi-agent 版本；file-backed catalog replace 语义贯通 profile/instructions/assets/compaction/token-budget；role TOML 多行字符串与 `[[skills.config]]` 数组表；catalog token-budget 配套修复。
  - 安全/锁/状态：apply_patch/policy 保护 `/tmp`/tmpdir 嵌套仓库与 gitdir、large/deep 扫描 fail-closed；exec-carveout lexical+canonical ro-bind；三处 FIFO/symlink-FIFO stale 锁不再同步挂死；fork hydration 可重试；goal active 时间在 edit/resume 后正确增长；短 `expires_in` 不再被 clamp 到 10 分钟发送过期 token。
  - Hooks/技能：非 Codex preset + custom catalog 不再物化 shadow transcript；hook 插件版本按 semver 选择（1.10.0 > 1.2.0，忽略杂项文件）；root dispose 后同进程 cold resume 在 `agent/created` 恢复角色设置。
- **R1→R2→R3 三轮验证**：46 候选去重为 37 个问题；28 个修复（全部 TDD 回归测试）；8 个确认但保留为文档化残余；1 个（Windows `.. ` 尾随空格路径穿越）被 R3 推翻。逐条验证矩阵见 [docs/BUG-VERIFICATION-0.2.21.md](docs/BUG-VERIFICATION-0.2.21.md)。
- **验证**：双宿主（0.3.0-rc.3 / 0.4.0-rc.1）单测均 **1821/1821 PASS**，mock E2E 3/3（4 条流程），宿主矩阵 90/90+1/1，主官方 parity（gpt-5.5）PASS，MCP parity（`mcp-baseline`、`classic-mcp-redaction`）PASS。

## 本版更新 · v0.2.20

第六轮 24 路低内存 swarm 审计与修复：

- **执行/补丁安全。** `exec_command` 硬链接扫描支持 `.git` 目录与 `.git` 文件的 `commondir`（linked worktree），外部 gitdir/commondir 不可读/非 regular/空/超限/dangling 时 fail-closed，writable file bind 直指受保护元数据也 ro-bind，symlinked-parent workspace canonical 对齐；`apply_patch`/policy 同步保护 `.git` 目录/file commondir、嵌套 `.git`、/tmp 等临时可写根与 gitdir 目标，相对 gitdir 按 worktree `.git` 目录解析，修复 BOM 首行、`.GIT` Linux 误报、ENAMETOOLONG 被误分类；非 Linux fallback 增加父目录 inode 重验（微窗口残余）。
- **工具面 / 多代理 / MCP。** V2 子代理保留递归 `spawn_agent`/`wait_agent`/`list_agent_models` 但屏蔽 `send_input`/`close_agent`/`resume_agent` 与 async 用户工具，review 阻断 V1 collab；role 设置持久化锁支持 FIFO/损坏锁/超时 release 修复/跨进程刷新，system-skills 锁支持纯数字 PID/oversized live-pid/目录数据保护，mirror FIFO SKILL.md 不阻塞；MCP 修复 `mcpTools:'off'` 下 loader/catalog 泄漏、loader 成功激活（classic/RLite/hashed/`__`）、`__` server 解析/namespace 回放、名称碰撞 fail-closed、eager loader 后缀误判、scoped 空快照不回退 global；新增 HMR 安全 compat 层避免热加载旧缓存模块失败。
- **Web / 桥接 / 模型 / 状态 / 订阅。** Web HTML5 修复 foreign breakout、foreign rawtext/CDATA/table-part/void、active formatting 恢复、noscript、tag-name，搜索 citation 保留；桥接限制 extraTools 危险名与 mcpTools off、过滤 binding 运行时控制字段（防 hook/trust 注入）、URL raw `@`/复数敏感键/脱敏形态/同形数组/路径 env/409 rebase 自动合并防丢数据/枚举校验；模型 pre-step/per-binding catalog compaction/token-budget、hooks shadow binding catalog/catalogPath、null options、tokenBudgetDefaultsFor、stat 缓存快路径；sidecar 字节即时 prune/64MiB 原图、fork 持久化恢复与 LRU、goalOwners 同步淘汰；订阅 expires_in skew clamp、JSON 错误净化、account-proxy 错误脱敏、refreshTimeoutMs 透传；流式 done 无形状项不关文本块。
- **验证。** 双宿主（0.3.0-rc.3 / 0.4.0-rc.1）单测均 **1760/1760 PASS**，mock E2E 3/3（4 条流程），宿主矩阵 90/90+1/1，主官方 parity（gpt-5.5）PASS，MCP parity（`mcp-baseline`、`classic-mcp-redaction`）PASS。

## 本版更新 · v0.2.19

第五轮 36 路高并发 swarm 审计与修复（宿主内存压力导致一次重启后，按低并发恢复并完成关键修复）：

- **执行与安全。** `exec_command` 受保护硬链接扫描补齐 linked-worktree `commondir`、外部 gitdir（follow symlink）、Landlock 额外可写目录/文件、writable file bind 覆盖，修复 `gitdir: .` 误保护/DoS；`MultiAgentV2` 子代理工具 guard 修正（V2 保留递归委派/模型列表，非 fork 子代理屏蔽 async 用户工具；review 增加 collab 工具阻断与 handler/tool_search 一致性）；role 设置持久化到 `DSH_HOME` 并支持冷恢复/resume，修复 dispose 丢失；spawn 路径覆盖/roster/env grant、config-layer role merge、forward route 角色限制、V1 roster XML 转义与 stale-lock `.steal` 互斥。
- **流式与 SSE。** 修复 `output_item.done` 复用分支 `const` 赋值异常与 identity 冲突串项；SSE 改为 chunk-array 增量扫描（8 MiB 注释行 4 KiB chunks 10.3s→67ms，峰值内存减半），line/event cap 对齐、空 chunk CRLF、bounded 64KiB 非 2xx 错误体 + abort/idle 竞态、reader.cancel 不阻塞结束。
- **Hooks/状态/打包。** 模型请求在 resolve transcript 前按 Codex preset + Pre/PostModelRequest 存在性 gating（300 turns 零 hook 938ms→2.9ms 且不写 shadow）；`configFor` 缓存包含 MCP runtime/env 字段；dispose 清理 sweep owner 与 SubagentStart spill；MCP hook env 过滤不可继承变量；compaction hook preset gate；sidecar 原子写 mkdir 移入 try、单文件/目录字节上限、fork snapshot 共享/8MiB 预算、goal LRU 上限；pack-npm 重写拆分 `@local` specifier 并修复安装后 harness-utils 解析。
- **Web/桥接/技能/图像/订阅。** Web HTML5 完整命名/无分号数字实体、barrier/formatting/script double-escape/foreign CDATA、注释线性化、搜索 source 超长保留 citation；桥接恢复按 rowId+provider 匹配（删除/互换 fail-closed）、敏感 key/DSN/多 URL/空值脱敏、legacy 清理、revision 规范化、409 rebase/重复 adapter 文案与类型校验；技能系统锁 FIFO/损坏/live-pid 抢占/所有权释放/过期 stage 清理、mirror 权限与 legacy 迁移；图片附件 wrapper 按 enabled binding + Codex preset/session 作用域，history active surface/sidecar 原图、binding catalog/review/Free plan 准入、codexHome symlink/嵌套；订阅错误脱敏/限长、JSON 错误净化、abort 保 AbortError、expires_in 校验、Proxy 稳定锁、Content-Encoding 层数/1xx 累计头、尾点 SNI、request-id Unicode 清理；模型请求 hint 零 hook 快路径与 HMR 兼容 fallback。
- **验证。** 双宿主（0.3.0-rc.3 / 0.4.0-rc.1）单测均 **1664/1664 PASS**，mock E2E 3/3（4 条流程），宿主矩阵 90/90+1/1，主官方 parity（gpt-5.5）PASS，MCP parity（`mcp-baseline`、`classic-mcp-redaction`）PASS。

## 本版更新 · v0.2.18

第四轮 40 路并行专家审计、对抗验证与修复（含 0.2.17 回归修正、实时线上桥接恢复与高负载优化）：

- **实时热重载修复与线上桥接恢复。** 移除 provider 链对新增 `mcp-tools.js` 导出 `parseMcpLoaderName` 的静态 import（改本地 fallback），修复 0.2.17 在宿主进程已缓存旧模块时热重载失败、`codex-replica-bridge` 失活（bridge 404、provider 缺失）的问题；线上 0.2.18 可热加载恢复，无需重启 dsh-web。
- **安全与隔离。** `exec_command` 在 workspace-write 下增加受保护元数据/gitdir 硬链接别名扫描并在 bwrap 中对别名加只读绑定（含 Landlock fallback、fail-closed，保留普通/pnpm 硬链接可写）；`apply_patch` 增加物理父目录校验、approval 重试继续保护元数据并走安全写入、macOS `/dev/fd` 不可遍历回退、`.git` gitdir `.` 保护修正；默认 `web_fetch` 私网/loopback URL 策略补齐尾点、IPv4-translated/NAT64/6to4 等；review/subagent/role 工具限制增加集中 handler 级 guard（`create_goal`/`update_goal`/`spawn_agent`/`web_search` 等直接调用拒绝，`request_user_input` 保留官方错误），`tool_search` 不再返回被阻断工具。
- **流式与响应契约。** 修复 0.2.17 新引入的 completed 项丢失 reasoning encrypted_content/tool 元数据、added/done 身份字段不一致重复块、直接 `output_index` 覆盖已知 item 身份、复用 `output_index` 串块、message/web_search  completed 对齐串项；refusal 内容/增量保留；空/非字符串 delta、数字 id/name、null arguments 归一化；SSE 长行改增量扫描消除二次复杂度，per-event 上限按事件而非整个 buffer/chunk 计算。
- **web 工具与桥接设置。** HTML tokenizer 修复非 void `/>`、raw/RCDATA/iframe/template/select/table 隐藏绕过、重复属性、实体解码、注释 `<!-->`、surrogate 切片、实体扫描线性化、搜索长内容保留 Sources/citation、abort 竞态与 readiness provider 选择/重试；桥接设置修复删除+重命名时按位置错配恢复他人密钥、env/扩展 URL 与 fragment 敏感参数脱敏、敏感 key 匹配与 legacy 清理、provider 冲突豁免收窄、legacy `models:[]` 可解除、413 keepalive、source profile providers/header 校验一致。
- **Skills/MCP/状态/Hooks/模型目录。** 技能句柄唯一分配避免 entity 名与 qualified locator 碰撞/遮蔽，role skills 限制在 `skills__list`/`skills__read` 生效，bidi/控制字符转义；MCP scoped instructions 严格 fallback（legacy seed 与 assembly 区分）、Code Mode/tool_search 注入 scoped、`agent/disposed` 清理、plugin guidance 闭合标签转义；per-session 状态在 `agent/disposed` 清理、goal cleared 集合 LRU、sidecar TTL/容量/原子写/temp 清理、token-budget 4096 双代保留、fork 内存上限；hooks 零 hook 事件级短路（PostToolUse/Stop/compaction/SessionEnd/SubagentStart）、plugin hash/stat 缓存、preset 增量缓存、spill/sidecar 清理与 `/tmp/hook_outputs` TTL/quota sweep；模型目录 verbosity/自定义 compaction/token_budget/listing helper 接线、picker 按 visibility 派生；compaction carryover 仍保留残余（见 PARITY）。
- **验证。** 双宿主（0.3.0-rc.3 / 0.4.0-rc.1）单测均 **1561/1561 PASS**，mock E2E 3/3（4 条流程），宿主矩阵 90/90+1/1，主官方 parity（gpt-5.5）PASS，MCP parity（`mcp-baseline`、`classic-mcp-redaction`）PASS。

## 本版更新 · v0.2.17

第三轮 30 路并行专家审计、对抗验证与修复：

- **流式/响应契约回归修复。** 修复 0.2.16 引入的多 item 缺 `output_index` 覆盖已关闭块、completed 项按位置重复块/工具调用、空字符串 completed 字段覆盖已累积 delta、字符串 reasoning 不回放、call_id-only 工具不进 replayState、数字字符串 output_index 等问题；`response.failed` 仅把 100–599 整数写入 `failure.status`，避免真实 DSH `LlmError` 因字符串 `"failed"` 抛错；补充持久化 system prompt 去重、旧 model-switch 通知过滤。
- **apply_patch 安全与跨平台。** 写入/删除使用父目录 fd（Linux `/proc/self/fd`、macOS `/dev/fd`）+ 临时文件原子 rename，阻断父目录符号链接竞态；受保护元数据硬链接扫描 fail-closed、解析 `.git` gitdir 指针、approval 重试不再绕过保护；修复 POSIX 反斜杠文件名逃逸、Move 到自身别名删除文件、UTF-8 BOM 丢失、长文件名临时名失败。
- **Skills/MCP。** 混合 host/service 同名技能读取优先按 list 的 service 语义、隐藏 host 不再抢先；技能目录名/路径可逆转义并支持 read 解码；pathless 目录按边界过滤；技能 TOML 解析拒绝 `__proto__` 等原型污染；MCP on-demand catalog 进入插件指引、RLite/Code Mode 暴露 loader、loader 成功加载的工具激活 deferred MCP、按 session 的 MCP instructions 传入 Code Mode/tool_search；系统技能与技能镜像改为加锁/原子发布，修复并发安装不完整、清理误删与并发创建失败；stock provider 旧 catalog 原位 replace 并透传 subagent role 技能限制/cwd 服务。
- **Hooks/状态/订阅/桥接/Web/模型目录。** Hooks 预设判定改为 `agent-preset/selected` 事件优先并覆盖 SessionEnd/SubagentStart/ModelRequest，hook state TOML 拒绝不安全键；subagent-proxy/proxy-timezone/subagent-paths 锁改为 owner-token、fail-closed、锁内重载合并，native 时区缓存绑定账号/代理并随切换失效，fork-history TTL/负缓存；订阅鉴权修复 IP 证书身份、响应体/refresh 超时、chunked 大 chunk、imagegen request-id 脱敏、注入 fetchImpl 不强依赖代理、凭据 refresh 锁隔离；桥接设置修复 URL 凭据/query 密钥脱敏、`*_KEY`/复数 token 过滤、legacy 清理、4MiB 限制、revision 并发保存、空 models 校验与类型校验；Web 工具增加 readiness 门控、线性 HTML tokenizer（隐藏/脚本/iframe/template 清理）、严格 200k 上限、查询校验/并发 abort 与默认私网/loopback URL 拒绝；自定义模型目录支持 preset/binding `codexProfile` 优先级、`support_verbosity`/`default_verbosity` 字段、默认 `web_search_tool_type:'text'`、null catalog/template、内容指纹缓存；文档与打包同步修正（README/PARITY/SUBSCRIPTION/NOTES/MONITORING，发布包移除私密 docs/captures）。
- **验证。** 双宿主（0.3.0-rc.3 / 0.4.0-rc.1）单测均 **1478/1478 PASS**，mock E2E 3/3（4 条流程），宿主矩阵 90/90+1/1，主官方 parity（gpt-5.5）PASS，MCP parity（`mcp-baseline`、`classic-mcp-redaction`）PASS。

## 本版更新 · v0.2.16

第二轮残余审计、对抗验证与修复：

- **Responses 流式解析修复。** 处理 `response.completed.output` 时按 item id/call_id/output_index 与已流式块对齐，补齐未关闭或未流出的文本/推理/工具调用；修复缺失 `output_index` 的 delta 重复建块、`content`/`summary` 为字符串时抛错、done-only 项被忽略、纯参数 delta 工具调用 finish 原因错为 `stop`、点号 `image_gen.imagegen` 未归一化、`response.failed.status` 字符串丢失以及 `tools:[null]` 导致请求构造崩溃。
- **apply_patch 安全加固。** 每个操作在写入/删除前重新执行路径策略检查，写入使用 `O_NOFOLLOW` 防最终路径符号链接替换；workspace-write 下拒绝通过硬链接指向受保护元数据（如 `.git/config`）的 inode。原 TOCTOU 与硬链接复现均被阻断。
- **Stock provider 兼容修复。** 技能 instructions 优先使用当前 workingDirectory（而非会话初始 header.cwd）；透传配置层 `requirementsLayers`/`requirementsPath`；`includeDshSkills:false` 仅排除 DSH 条目，仍按 bridge 语义保留实际存在的 `$CODEX_HOME`/项目宿主技能。
- **TOML 与 Hooks 安全。** 两个 TOML 解析器拒绝 `__proto__`/`constructor`/`prototype` 路径键，阻断配置加载期原型污染；hook 子进程环境过滤全部 9 个官方不可继承启动变量（official 与 scrubbed 均生效）；SessionStart/UserPromptSubmit/PreToolUse/PostToolUse/Stop/PermissionRequest 等 hooks 仅在 Codex 预设会话运行，标准预设不再触发。
- **MCP 与性能/平台。** 过滤后的工具根接纳 `mcp__<server>__load_tools` 按需 MCP loader（`mcpTools:'off'` 仍关闭）；无 UserPromptSubmit/PreToolUse 配置时跳过对应的 shadow transcript 物化（PostToolUse/Stop 仍保持测试要求的 shadow 语义）；修复 Windows 盘符根路径 canonical 化与大小写不敏感包含判断；旧单 provider 清理名单补齐 `client_secret`/`access_token`/`refresh_token`/`sourceHeaders`。
- **验证。** 双宿主（0.3.0-rc.3 / 0.4.0-rc.1）单测均 **1380/1380 PASS**，mock E2E 3/3（4 条流程），宿主矩阵 90/90+1/1，主官方 parity（gpt-5.5）PASS，MCP parity（`mcp-baseline`、`classic-mcp-redaction`）PASS。

## 本版更新 · v0.2.15

基于 50 路并行专家审计与对抗验证的 0.2.15 修复版：

- **插件指引在所有模型路由生效。** 修正 Responses Lite、自定义 `instructions_template` 与 token-window 基础 prompt 整段替换导致的插件指引丢失：`superpowers:bootstrap`、`websearch:research`、`timeline:planning` 现统一以带标记的块保留在所有基础 prompt 之上；`complete:false` 时不再重复追加；子代理仅保留 Timeline 规划指引；Timeline 的 `state`/`maintenance` 与订阅插件的 `persistent` 必需运行时上下文重新进入桥接请求。
- **MCP 与上下文隔离。** MCP server instructions 改为按会话 key 隔离，修复并发会话互相覆盖/清空；跳过 `mcp:<server>:tools` 按需工具目录被误当服务器指令；MCP 指令、namespaces 摘要与技能目录路径统一转义闭合标签；forward 路由补充 `<mcp_server_instructions>`。
- **Forward 路由修复。** skills/permissions/tools 上下文不再以会被 DSH 投影剥离的 `developer` 消息发送，改为追加到领先 system 消息；review/subagent 回合按官方阻断表过滤工具并同步过滤 `toolHistory`；辅助请求不再透出 `time-context`/`tool-jobs` 等内部上下文；forward 不再宣称不存在的 deferred namespace。
- **Web 工具安全加固。** `web_fetch`/`web_search` 增加 30 秒超时、200k 输出上限、外部内容不可信声明、`web_fetch` HTML 清理与凭据 URL 拒绝；`web_search` 并发执行查询、最多 10 个来源、摘要 800 字、回传 `llmProvider` 与 `publishedAt`。
- **工具面与镜像修复。** `codex_image_generate` 去重改为检查 `image_gen__imagegen` 是否真正准入（非订阅路由不再两者同时消失）；绑定级 `extraTools` 按 provider 隔离并修复旧 disposer 误删新注册；技能镜像拒绝符号链接根、按类型前缀+内容/真实目录哈希隔离、解析真实路径与相对路径、清理临时文件；技能目录中的路径转义 `<`/`>`。
- **状态与兼容修复。** 冷恢复 compaction carryover 只取最新 checkpoint 遮蔽范围并排除已被替换消息；原生时区解析增加会话/失败负缓存并按代理变更失效；自定义模型目录支持 profile 配置、显式 env 不再泄漏宿主 `CODEX_HOME`、空 `instructions_template` 生效、自定义目录技能指引默认值与官方一致；RLite 嵌套运行时遵循 subagent 工具限制与 `shell_tool:false`；桥接设置脱敏覆盖嵌套 env API key 后缀。
- **测试与发布基线。** 修复 MCP parity 未设置 `webFetch:false` 导致的工具面偏差；`pack-npm` 显式 staging 目录先清理防残留；`CODEX_TEST_TMPDIR` 显式设置不再被 `.git` 祖先启发式忽略；新增 0.2.15 回归测试；同步清理文档中与 0.2.14 实现冲突的 MCP/插件工具/技能目录描述与历史计数。
- **验证。** 双宿主（0.3.0-rc.3 / 0.4.0-rc.1）单测均 **1371/1371 PASS**，mock E2E 3/3（4 条流程），宿主矩阵 90/90+1/1，主官方 parity PASS，MCP parity（`classic-mcp-redaction`、`mcp-baseline`）PASS。

## 本版更新 · v0.2.14

插件提示词与 websearch 工具链完全对齐：

- **插件系统段恢复。** `complete: true` 的 Codex persona 不再静默吞掉关键插件指引：在 `system-prompt/assemble` 阶段捕获 `superpowers:bootstrap`、`websearch:research`、`timeline:planning`，改写为 Codex 工具词汇后追加到 `codex_instructions`。Superpowers 的 DSH 工具映射替换为 `exec_command`/`apply_patch`/`spawn_agent`/`wait_agent`/`send_input`/`close_agent`/`resume_agent`/`web_search`/`web_fetch`/`timeline_*`，并指向随技能附带的 `references/codex-tools.md`；Websearch 调研指引改为从 skills 列表加载 `websearch-deep-research`；Timeline 规划指引恢复可见。
- **`web_fetch` 默认可用。** 当 DSH web 服务注册了 fetch provider 时，Codex 预设默认暴露宿主 `web.fetch` 驱动的 `web_fetch` 工具，无需手动配置 `extraTools`；新增预设开关 `webFetch: true`（设为 `false` 可隐藏，显式 `extraTools: ["web_fetch"]` 仍可强制启用）。工具描述标明抓取内容是不可信数据。
- **`web_search` 多查询兼容。** 兼容工具同时接受 `query`（单查询旧形式）与 `queries: string[]`（1–10 条，按序合并并去重来源），与 `websearch-deep-research` 技能和调研指引一致。
- **测试面同步。** mock E2E 预期工具面新增 `web_fetch`，RLite `functions.exec` 嵌套说明允许并验证 `web_fetch` 小节；官方 parity 场景在测试 profile 中显式设置 `webFetch: false`，用于对齐官方 Codex 核心工具面。
- **验证。** 双宿主（0.3.0-rc.3 / 0.4.0-rc.1）单测均 **1366/1366 PASS**，mock E2E 3/3，宿主矩阵 90/90+1/1，官方 parity PASS。

## 本版更新 · v0.2.13

兼容性与回归修复：

- **Skills 注入边界。** 修复 stock provider 在 DSH 技能快照为空、仅有 `$CODEX_HOME/skills` 宿主技能时不发布 `<skills_instructions>` 的问题；宿主技能增删后目录会自动刷新；`includeDshSkills:false` 或组合缺少 `skills` 服务时仍会投递 `<mcp_server_instructions>`；bridge → stock provider 切换会升级为完整 instructions 而不是保留旧 `<codex_skills_catalog>`。
- **技能工具名按路由对齐。** stock provider、forwarding bridge、`namespaces:false` 的 Responses 路由统一使用实际扁平工具名 `skills__read` / `skills__list`；仅 namespaced 路由使用 `skills.read` / `skills.list`。
- **镜像隔离与清理。** 文件型技能镜像目录按来源真实目录哈希隔离，避免共享 `CODEX_HOME` 下不同项目同名技能互相覆盖；清理会移除目标已丢失 `SKILL.md` 的符号链接。共享会话/项目镜像不再因空快照被误删。
- **MCP 指令状态。** 每次 system-prompt assembly 原子替换 MCP server instructions；已移除或 retire 的服务器不再泄漏到后续 stock 会话或 bridge namespace 描述。
- **插件工具与绑定配置。** 插件工具准入改为精确名单（不再用前缀匹配），移除默认放行的 DSH 原生 worktree 工具；当 Replica 的 `image_gen__imagegen` 可用时隐藏重叠的 `codex_image_generate`；`web_fetch` 等绑定级 `extraTools` 现在真正生效并与预设级 `extraTools` 合并。
- **第三方模型兼容。** `officialModelProfiles: false` 现在对未知第三方 model slug 同样保留 `apply_patch` 与 `tool_search`，不再被合成模型画像剥离。
- **验证。** 双宿主（0.3.0-rc.3 / 0.4.0-rc.1）单测均 **1361/1361 PASS**，mock E2E 3/3，宿主矩阵 90/90+1/1，官方 parity PASS。

## 本版更新 · v0.2.12

DSH Skills/MCP/插件在 Codex 预设中的可访问性与 Codex 环境对齐：

- **技能对所有 Codex 预设 provider 生效。** 修复 `isBridgeSkillsProvider` 门控导致原生/第三方 provider（`openai-codex`、`zhengnb`、`tokenrouter` 等）在 Codex 预设中丢失 `<codex_skills_catalog>` 的问题；现在所有 Codex 预设会话都会收到完整 Codex 风格 `<skills_instructions>`（含 `## Skills` / `### Available skills` 与触发规则，压缩/重置/切换 provider 后自动重注入），bridge provider 仍由 Responses transport 合并为 developer instructions。预设判断改为 `agent-preset/selected` 事件优先于初始 header。
- **技能路径与镜像修复。** 过期宿主安装路径（如 `/opt/dsh-0300rc/node_modules/...`）自动映射到当前宿主包位置；共享 `CODEX_HOME` 下 `.dsh-skills` 不再因某会话技能快照为空/不同而删除其它会话的技能，仅清理悬空链接/缺失 `SKILL.md` 的损坏条目；镜像失败的条目回退为 package 技能工具而不是暴露失效宿主路径。
- **MCP 指令与模型环境。** 非 bridge provider 的 Codex 预设通过技能上下文附带 `<mcp_server_instructions>`（来自 DSH `mcp:*` 系统段），bridge 路径继续使用 MCP namespace 描述；修复 direct namespace 路径丢失 `mcpServerInstructions` 的问题；MCP 服务断开/retire 时清理旧指令缓存。
- **DSH 插件工具可访问。** Codex 预设工具根默认接纳用户配置的 DSH 插件模型工具（`timeline_*`、`sidebar_open`、`codex_subscription_preferences`、`codex_image_generate`、`codex_sketch`、`chatgpt_connector*`、`message_ops`、`enter_worktree`/`exit_worktree`），解决 Timeline 注入提示要求调用 `timeline_pull` 但工具被过滤的问题；DSH 原生编排工具（`subagent`、`plugin_manager`、`team_task_list`、`bash` 等）仍保持隔离。新增 `web_fetch` 兼容工具（基于宿主 `web.fetch`），默认不在 Codex 工具面暴露以保持官方工具对齐，可通过绑定 `extraTools: ["web_fetch"]` 启用。
- **验证。** 双宿主（0.3.0-rc.3 / 0.4.0-rc.1）单测均 **1353/1353 PASS**，mock E2E 3/3，宿主矩阵 90/90+1/1，官方 parity 场景 PASS。

## 本版更新 · v0.2.11

三轮子系统深度审计修复：

- **MCP 作用域隔离。** 修复 MCP 传输层 `onmessage` 包装永久劫持宿主连接的问题：仅在 Codex Replica 的 scoped 调用期间临时接管服务器请求（ping / roots/list / elicitation / 不支持方法）并在调用结束（含异常）后恢复原始 handler；宿主原生 MCP 连接不再在后续调用中被自动应答。legacy initialize 握手参数仍按 Codex 协议全局对齐（共享连接架构限制，详见 docs/MCP-PARITY.md）。
- **Hooks 凭据脱敏。** `hook/invoked` 的 handlerId（展开后的插件命令）、`hook/result` 的 stderrSummary 与 systemMessage warning 统一经 `redactSecrets` 与插件 secret env 值脱敏后写入持久会话日志。
- **工具权限与参数校验。** `close_agent` 拒绝 `/root` / 根会话目标（与 `interrupt_agent` 一致），并在关闭时清理子代理路径表的全部别名（含保留 child id）；`spawn_agent` 激活失败时回滚预留路径与设置；`exec_command` 对缺失/错误类型的 `cmd`、workdir/shell/数值/布尔/prefix_rule 及非法 `sandbox_permissions` 做严格参数校验；`request_user_input` 校验非空问题数组、问题字段与选项对象。
- **图片生成加固。** 引用图片先 `stat` 检查大小再读取，避免超大文件先读入内存；生成图片目录逐级检查真实目录（拒绝 `generated_images` 父级符号链接），写入不会逃逸到链接目标。
- **状态有界。** Token Budget 运行时会话状态 Map 改为 4096 条 LRU，防止长期宿主内存增长。
- **验证。** 双宿主（0.3.0-rc.3 / 0.4.0-rc.1）单测均 **1345/1345 PASS**，mock E2E 3/3，宿主矩阵 90/90+1/1，官方 parity 场景 PASS；0.2.10 已在干净 0.3/0.4 profile 从 npm tarball 完成真实启动与 bridge 路由验收。

## 本版更新 · v0.2.10

二轮回归与残留缺陷修复：

- **网络与协议边界。** 修复非法 `Content-Length`（非数字/负数/重复值）被当作 close-delimited 放行的校验漏洞；`HEAD` 响应不再期待/等待 body；IP 字面量目标（IPv4/IPv6）不再发送非法 TLS SNI；多层 `Content-Encoding` 含未知编码时完整透传原始字节；`URLSearchParams` 请求体自动补全表单 `Content-Type`；保留 CONNECT 响应后的 `head` 预读字节；状态行仅接受 HTTP/1.0/1.1。
- **SSE 与诊断。** 修复仅 CR 换行的 SSE 事件在 chunk 边界等待下一字节导致终端事件延迟到 idle timeout 的问题（CRLF 跨 chunk 仍正确合并）；新增单事件 32 MiB 上限，防止恶意上游无限增长内存；收紧凭据脱敏正则，不再误改 `Basic plan`、`Token bucket`、`Digest algorithm` 等普通诊断文案。
- **配置、来源与设置页。** 补齐新增字段错误的 zh/en 文案（`errorTransportInvalid`、`errorSubscriptionTransport`、`errorCredentialModeInvalid`）；来源扁平配置只接受 pi-ai provider 行，避免无关行的 `provider`/headers 覆盖真实来源；跳过 `disabled` 表达式求值异常的行；来源元数据只接受 http(s) baseURL；转发来源不再暴露不会被转发的 header 名称/credentialMode；保存设置时清理旧版单 provider 顶层字段与残留内联密钥。
- **并发、状态与安全。** `subagent-proxies.json` 与 `proxy-timezones.json` 增加跨进程文件锁 + 锁内重载/合并，修复并发分配丢记录与缓存互相覆盖；时区缓存加载时裁剪到上限并实行 LRU 刷新；`sessionAccounts` 与 subagent 分配表有界；`children.json` 只对新创建的 subagent 会话生效（历史会话不再追溯）；legacy 凭据读取错误传播而非静默回退；账号 vault 读取失败时代理规划 fail-closed；无 scheme 代理地址与原生一致自动补 `http://`；直接调用 `runImageGeneration` 的 401 `token_revoked` 也会标记撤销；白名单拒绝附带 `UNKNOWN_MODEL` 结构化 failure；`captureFile` 拒绝符号链接并使用 `O_NOFOLLOW`；`listModels` 与 `resolveModel` 同样应用绑定 `reasoningEffort`；宿主归因模块加载期异常不再被静默吞掉。
- **验证。** 双宿主（0.3.0-rc.3 / 0.4.0-rc.1）单测均 **1339/1339 PASS**，mock E2E 3/3，宿主矩阵 90/90+1/1，官方 parity 场景 PASS。

## 本版更新 · v0.2.9

多项交叉验证（红队式）修复真实缺陷：

- **网络与代理健壮性。** 新增 CONNECT/TLS 握手（15s）与响应头（60s）超时，代理挂死时能够触发主备 failover 而不再永久等待；响应文本上限提升到 64 MiB 并正确取消/清理流（修复 >4 MiB 图片与 JSON 被截断及 socket 泄漏）；修复 TLS 握手失败时的 Abort 监听器泄漏；严格校验 `Content-Length` 截断、chunked 分帧、1xx 中间响应与 128 KiB 响应头上限；支持 `Content-Encoding` 多层编码、`Content-Length: 0`/204 无体响应、IPv6 代理地址、ArrayBuffer/URLSearchParams 请求体并拒绝大小写重复请求头；SSE 解析支持仅 CR 换行并在首个终态事件后停止处理同块后续事件；修复非 200 错误体超时被吞、空 `Retry-After` 被当作 0 的问题。
- **安全脱敏。** 集中化 `redactSecrets`：覆盖 Authorization/Bearer/Basic、`x-api-key`、`api_key`、access/refresh token、Cookie、URL userinfo、JWT、`sk-`/`ghp_`/`npm_` 等形态，并接入模型错误、图片错误与 OAuth 刷新错误；绑定递归剥离扩展到深度与常见变体键名（含 URL userinfo 脱敏）；拒绝含控制字符/内嵌 userinfo 的 baseURL 与 endpoint；来源 provider headers 禁止覆盖 `x-codex-*`/`x-openai-*`/`Originator`/`Session-Id` 等桥接控制头，API-key fetch 禁止跟随重定向以免泄露来源认证头；API Key 拒绝控制字符。
- **配置与设置页。** 修复订阅绑定经 `...rest` 泄漏 API-key 专属字段；转发（chat-completions/forward）绑定不再要求/使用 baseURL、apiKeyEnv、credentialMode，设置页隐藏这些无效字段；未声明 `api` 的来源默认按转发处理；来源 provider 配置按最后声明生效并跳过 disabled 行；来源元数据只暴露实际可转发的非敏感 header 名称；订阅账号状态与运行时使用同一严格 vault 校验；设置页修复 keyless 绑定高级面板误展开、字段错误被折叠隐藏、新字段错误映射、幽灵模型 ID 摘要错误、切换来源残留 endpoint/模型覆盖字段、非 bearer 模式残留 apiKeyEnv 等问题；订阅绑定支持省略 upstreamProvider 时默认 `openai-codex`，并拒绝相互循环的绑定。
- **订阅与 Codex 官方对齐。** 修复 Cordis `ctx.get()` 每次返回新 Proxy 导致 `token_revoked` 强制续期与刷新锁在真实运行中失效的问题；`token_revoked` 识别严格对齐 3.6.5（`error.code ?? code`、忽略 `error.type` 单独出现、账号限制文案优先）；图片生成 401 同样标记撤销 token；side/rewind/fork 会话不再被误判为子代理（不套用 `children.json` 与代理轮转）；subagent 状态校验版本/数组形状；时区缓存校验非法时区并按容量/时效裁剪；OAuth 刷新成功时以新 JWT 的 accountId/email 为准；固定账号 vault label 校验对齐。
- **Codex 官方 429 行为。** 订阅路由的 `usage_limit_reached` / `usage_not_included` 使用官方固定文案且不重试（不携带 Retry-After）；其余 429 保持官方 retry-limit 文案与重试；第三方 API-key 路由仍保留上游用量文案。
- **DSH 归因与 0.4.0-rc.1。** 归因 User-Agent 通过 realpath 与 `DSH_INSTALL_DIR` 解析，符号链接启动也能正确追加，且显式 `userAgent` 覆盖也不能抑制归因；官方 parity 比较忽略 DSH 归因附加段；`officialModelProfiles: false` 不再套用官方 default effort/clamp/RLite 工具形态/verbosity，并应用绑定的 reasoningEffort；`reviewModel` 同样受 `models` 白名单约束。

## 本版更新 · v0.2.8

- **DSH 0.4.0-rc.1 严格兼容修复。** 将 `translation` 辅助请求纳入 auxiliary（不再注入 Codex 角色、工具与上下文）；桥接适配器监听 `llm/adapters-updated`，在上游注册或策略变化后重新同步 `retryPolicy`，修复注册顺序造成的策略丢失。
- **第三方 API 桥接增强。** API-key Responses 路由支持来源供应商 `headers` 透传与 `credentialMode`（`bearer` / `source-headers` / `none`，支持本机免密钥网关）；支持显式 `endpoint` 并避免 `/responses` 重复拼接；新增 `officialModelProfiles: false` 保留上游模型能力与档位；`models` 白名单在 `resolveModel` / `stream` 强制执行；出站请求追加 DSH 归因 User-Agent；修正 Responses 协议族（`*-responses`）推导与仅含 `headers` 的平铺 provider 行识别；设置页新增凭证方式选择，订阅认证强制 Responses 传输。
- **订阅桥接增强与安全加固。** 主备代理在传输错误时按候选顺序故障转移（已收到 HTTP 响应或中止时不重试，保留子代理轮转与 fail-closed）；401 `token_revoked` 标记并在下次请求前强制续期；429 用量/额度错误保留上游文案；`children.json = inherit` 回退父会话最近使用账号；绑定配置递归剥离嵌套内联密钥，并拒绝订阅 + 非 Responses 传输组合。

## 本版更新 · v0.2.7

- **深化 `dsh-codex-subscription` 3.6.5 兼容。** 支持会话级固定推理账号与子任务默认账号（读取 `state/codex-subscription/inference-accounts/` 与 `children.json`），固定账号刷新只更新该账号且不改变全局 active 账号；账号 vault 校验与 3.6.5 对齐（拒绝重复账号 id 与悬空 `legacyAccountId`）。
- **第三方 API 桥接增强。** 设置页按来源供应商 `api` 自动推导传输方式（`openai-completions` 等自动转发上游适配器，`openai-responses` 保持 Responses 整形），高级设置里可手动切换；支持平铺 `pi-ai` provider 行配置推导；桥接适配器继承上游 provider 的 `retryPolicy`。
- **内联密钥脱敏。** 桥接绑定会剥离 `apiKey` 等内联敏感字段，设置接口读取与保存均不再回显明文密钥。

## 本版更新 · v0.2.6

- **全新的 Codex 云朵图标与组件图标。** 主插件图标改为 Q 版鲸鱼娘怀抱 Codex 渐变云朵 `>_` 徽标的纯白底构图；`preset-codex` 与 `codex-replica-bridge` 组件新增独立图标和本地化标题/描述（新增 `./preset/icon`、`./provider/icon` 导出），插件详情页「包含的组件」全部显示专属图标。
- **保留 0.2.5 的双宿主兼容与设置页简化。** 同时兼容 DSH 0.3.0 与 0.4.0（`^0.3.0-rc.3 || ^0.4.0-rc.1`）；保留简化设置页（只选来源供应商和勾选模型，其余自动推导收进高级设置）以及严格协议与 Hooks 对齐。

## 本版更新 · v0.2.5

- **同时兼容 DSH 0.3.0 与 0.4.0。** `engines.dsh` 更新为 `^0.3.0-rc.3 || ^0.4.0-rc.1`；修复 DSH 0.4 下手动 `/compact` 因 `inputTokens` 缺失导致 `maxTokens: NaN` 崩溃、自动/轮后/回合中压缩后检查点前导混入后续请求、远端执行主机 Skill 根混用这三处兼容问题。
- **保留 0.2.4 的设置页简化。** 只需选择来源供应商并勾选模型；路由 ID、显示名称、认证方式、Base URL、凭证引用与协议整形开关自动推导并收进「高级设置」。只有 ChatGPT Subscription 默认全选并接入，其他来源默认不选模型且不启用，勾选后自动启用、清空后自动停用。
- **保留严格协议与 Hooks 对齐。** 包括协议 UUIDv7、Hooks 事件顺序与 stdin、影子 transcript、Code Mode 与并行工具修复等；已知残差与验证记录见 [docs/PARITY.md](docs/PARITY.md)。

**离线验证：** 1241 项离线测试通过（全部离线隔离运行）。在 DSH **0.3.0-rc.3 与 0.4.0-rc.1** 双宿主上用模拟订阅响应各核对了 15 个内置模型的 90 组目录与绑定配置（90/90）和预设切换回归（1/1），双版本下 3 个确定性 mock E2E 与压缩相关官方差分场景均通过。另使用官方 Codex CLI v0.179.0 在模拟网关下跑差分校验：核心模型请求体、Hooks stdin 事件（含子代理/压缩/token-budget）、Hooks 事件顺序与影子 transcript 结构对齐；剩余残差（API-key fetch 传输头、确定性 UUIDv7 非时间有序、hook session_id 前缀、随机 nickname、token 估算与 provider 命名、运行期动态值，以及官方异步写盘造成的偶发快照时序竞态等）及验证记录见 [docs/PARITY.md](docs/PARITY.md)；以上不代表真实账号联调结果。

[详细校验记录](docs/PARITY.md) · [订阅路由说明](docs/SUBSCRIPTION.md)

## 与 dsh-codex-subscription 的特别适配

<p align="center">
  <img src="docs/brand/bridge-diagram.webp" alt="Codex Replica 桥接转换示意" width="85%">
</p>

> 一句话理解分工：**订阅插件（或 API Key 网关）提供账号、额度、模型目录和代理；Codex Replica 是中间的“协议与上下文转换层”，让模型在 DSH 里拿到官方 Codex 的工具、指令、上下文压缩与 Hooks 行为。** 复用已有能力，不重复造登录与代理轮子。

本插件专门对接 `dsh-codex-subscription`，账号代理格式已对照 **3.6.5** 源码和离线样例核验：

- **账号与登录**：直接复用订阅插件写入 DSH credentials 的 `codex-subscription/accounts` 账号 vault（当前 active 账号、会话固定账号、access / refresh token 与续期结果）；登录、设备码、账号切换与额度页面仍由订阅插件提供。
- **模型目录**：上游提供可用性、名称和宿主更新策略。已知模型按 Codex 目录提供档位和能力，支持明确的目录覆盖和合法的绑定默认档位；未知模型保留上游推理选项。
- **专用账号代理**：环境变量 `DSH_CODEX_SUBSCRIPTION_PROXY` 优先，其后依次为 `account-proxies.json` 的账号主备、默认代理和旧版 `codex-subscription.proxy`。桥接使用 HTTP 代理，子代理按候选轮转，主备代理在传输错误时按候选顺序故障转移，时区按所选代理缓存；401 `token_revoked` 会在下次请求前强制续期。会话级固定推理账号（`inference-accounts/`）及子任务默认账号（`children.json`）会覆盖 vault 的全局 active 账号。配置非法或选中不支持的协议时明确报错，不直连。
- **请求协议层**：订阅账号的模型请求复用本插件自己的 Codex Responses 传输整形，而不是走订阅插件的原生聊天请求路径；官方 Codex 提示词、工具、压缩和 hook 行为因此同样作用于订阅额度。
- **图片生成**：`image_gen__imagegen` 使用同一订阅账号与代理调用 Images API，不额外要求 API Key。
- **严格模型可见面隔离**：只复用订阅插件的账号、额度、模型目录和代理；订阅插件的模型请求侧上下文以及未列入白名单的原生工具不会进入 Codex Replica 的模型请求。工具根本身通过精确名单（`src/tool-root.js` 的 `CONFIGURED_DSH_PLUGIN_TOOLS`）接纳订阅插件的模型可见工具：`codex_subscription_preferences`、`codex_image_generate`（仅当官方 `image_gen__imagegen` 未准入时）、`codex_sketch` 与 `chatgpt_connectors_search/describe/call`；语音（`codex_voice`）、Skydive（`codex_skydive`）和 DSH 原生 worktree 工具保持隐藏，除非通过 `extraTools` 显式启用。

升级 `dsh-codex-subscription` 后，如果其账号 vault 或代理文件格式发生变化，可能需要同步更新本插件；遇到登录状态或代理读取异常时，请先确认订阅插件自身可正常使用。

## 核心功能

| 你想做什么 | 插件提供什么 |
| --- | --- |
| **像官方 Codex 一样对话和改代码** | 选择 **Codex Replica** 预设，使用官方 v0.179.0 的模型指令、工具面、权限文案、`AGENTS.md`、上下文差异与压缩行为；支持经典 `gpt-5.5` 和官方 Responses Lite（`gpt-6.x` / `gpt-5.6`）模型。 |
| **直接用 ChatGPT 订阅额度** | 复用已安装的 `dsh-codex-subscription` 的账号登录 / 额度 / 模型目录 / 账号代理；模型请求由本插件重新整形为 Codex Responses 请求，并在模型选择器中选择 **Codex Replica (ChatGPT Subscription)**。 |
| **接自己的 API Key 或兼容网关** | 在 **设置 → Codex Replica** 添加绑定：选择来源供应商并勾选要接入的模型，路由、认证、Base URL 与凭证引用会自动带入（高级设置可覆盖传输方式、凭证方式（含使用来源供应商请求头）、Base URL、API Key 凭证引用及整形开关；`endpoint`、`officialModelProfiles` 等字段仅支持编辑配置文件）。 |
| **生成和编辑图片** | 订阅且模型支持图片输入时，模型可直接调用官方 `image_gen__imagegen` 出图或编辑参考图；结果自动保存到 `$CODEX_HOME/generated_images`。 |
| **使用 MCP、Skills 和 Code Mode** | DSH MCP 工具以 Codex namespace / deferred 工具暴露；DSH skills 进入 Codex skills 目录；Responses Lite 模型使用 Code Mode 的 `exec` / `wait` 单元格。 |
| **运行 Codex Hooks** | 从 `$CODEX_HOME/hooks.json` 和可信项目 `.codex/hooks.json` 读取 hooks，覆盖工具调用、会话、压缩、Stop、子代理和模型请求观察事件。 |
| **代码审查、计划与多代理** | 支持 `/codex-review` 审查命令、可选 `update_plan`、Goals、多代理 V1/V2 工具，以及 `request_user_input`。 |
| **统一管理桥接** | 在 **设置 → Codex Replica** 编辑并保存绑定；订阅登录与代理配置继续在 **设置 → Codex 订阅**。 |

账号或网关决定你能调用哪些模型。已知模型的推理档位和能力由 Codex 目录决定。[查看完整功能 →](#全部功能)

| 长对话不丢上下文 | 官方工具面与 Code Mode |
| :---: | :---: |
| ![上下文压缩与重建](docs/brand/feat-compaction.webp) | ![工具搜索与 Code Mode](docs/brand/feat-toolsearch.webp) |
| **上下文压缩**：官方压缩提示与触发策略，AGENTS / 环境 / 技能完整重建 | **工具与 Code Mode**：BM25 `tool_search` 按需发现工具，RLite 模型使用 `exec` / `wait` |

| 原生 Hooks 生命周期 | 多代理与子智能体 |
| :---: | :---: |
| ![Codex Hooks 桥接](docs/brand/feat-hooks.webp) | ![多代理与子智能体](docs/brand/feat-multiagent.webp) |
| **Hooks 桥接**：支持 `hooks.json` 命令与 MCP 钩子，覆盖工具、会话、压缩事件 | **多代理协作**：对齐 V1 / V2 多代理工具与角色指令，子代理继承上下文与代理 |

## 准备 DSH

请使用兼容的[官方 DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/releases) 版本。可安装范围见[插件清单](package.json)中的 `engines.dsh`（当前为 `^0.3.0-rc.3 || ^0.4.0-rc.1 || ^0.4.1-alpha.2`，已验证 `0.3.0-rc.3`、`0.4.0-rc.2` 与 `0.4.1-alpha.2`），Node.js 要求 `>=22`（DSH 0.4.0 官方要求 `^24.22.3 || >=26.13.1`）。

- 走 **ChatGPT 订阅路线**：还需要另行安装 `dsh-codex-subscription`，并完成账号登录（以及它要求的专用代理配置）。
- 走 **API-key 路线**：不需要订阅插件，直接在 **设置 → Codex Replica** 添加 API-key binding。
- 仅运行官方差分校验时需要 Codex 0.179.0。可用 `CODEX_OFFICIAL_BIN` 指向可执行文件；主矩阵还支持 `CODEX_OFFICIAL_ARCHIVE`，MCP 矩阵不读取此变量。

<details>
<summary>推荐使用方式</summary>

- **推荐：先装插件，再重启 DSH**。本插件同时包含 Host 侧供应商桥接模块和浏览器设置页；安装或更新插件后重启一次 DSH，可以避免 Host 模块缓存与客户端页面版本不一致。
- **订阅用户**：在同一 DSH profile 中同时安装 `dsh-codex-subscription` 和本插件，先完成订阅登录，再选择 Codex Replica 模型。
- **桌面端、网页版与命令行**：都使用同一套 DSH 插件系统；如果在终端中安装，请确认命令作用在你实际使用的 profile 上。

</details>

## 安装

历史版本的版本说明与源码归档见 [GitHub Releases](https://github.com/240xu/dsh-codex-replica/releases)，tag/Codex 版本映射规则见 [docs/RELEASES.md](docs/RELEASES.md)。

### 在插件页面安装（推荐）

1. 打开 DSH 的 **插件 → 添加插件**。
2. 在 **包名或地址** 中粘贴带版本号的包名：

   ```text
   @240xu/dsh-codex-replica@0.2.22
   ```

3. 点击 **安装**，等待完成；按页面提示重启 DSH。
4. 打开 **设置 → Codex Replica** 检查或配置桥接；使用订阅路线时，再到 **设置 → Codex 订阅** 完成登录。

<details>
<summary>为什么包名里带版本号？</summary>

如果插件页或镜像还没有显示新版本，可以在终端指定版本号并使用官方 npm 源：

```sh
dsh plugin --profile web add @240xu/dsh-codex-replica@0.2.22 --registry=https://registry.npmjs.org
```

</details>

<details>
<summary>终端安装（已能运行 dsh 命令）</summary>

```sh
dsh plugin --profile web add @240xu/dsh-codex-replica@0.2.22 --registry=https://registry.npmjs.org
```

安装完成后重启 DSH。订阅路线需要另装 `dsh-codex-subscription`：

```sh
dsh plugin --profile web add dsh-codex-subscription@3.6.5 --registry=https://registry.npmjs.org
```

插件页面和终端均由 DSH 管理安装。

</details>

## 快速开始

1. 安装本插件（以及订阅路线需要的 `dsh-codex-subscription`）后**重启 DSH**。
2. 新建或切换会话，选择 **Codex Replica** 预设（预设 ID：`codex`）。
3. 选择模型路线：
   - **ChatGPT 订阅**：在 **设置 → Codex 订阅** 登录 ChatGPT；然后在模型选择器中选择 **Codex Replica (ChatGPT Subscription)** 路由。
   - **API Key / 兼容网关**：在 **设置 → Codex Replica** 添加绑定。选择 DSH 中已配置的来源供应商，路由 ID、显示名称、认证方式、上游 Base URL 和 API Key 凭证引用会自动带入；再勾选要接入的模型（其他来源供应商默认不选模型、不启用），保存后在模型选择器里选新路由，而不是来源供应商。需要覆盖自动推导值时再展开「高级设置」。
4. 选择模型：
   - `gpt-5.5` 使用经典 Responses 档；
   - `gpt-6.x`、`gpt-5.6-*`、`gpt-daybreak-*`、`codex-auto-review` 等官方 `use_responses_lite` 模型自动使用 Responses Lite 请求形状与对应模型指令；
   - 未登记的模型 slug 使用官方 synthetic fallback，而不是随便套用其他模型的提示词。

## 设置与界面

| 设置页 | 在这里做什么 |
| --- | --- |
| **设置 → Codex Replica** | 管理供应商桥接绑定：新增 / 移除绑定、选择来源供应商、按需勾选要接入的模型。ChatGPT Subscription 默认全选并启用；其他来源默认不选模型、不启用。路由 ID、显示名称、认证方式、Base URL、API Key 凭证引用及 custom `apply_patch`、`tool_search`、`web_search`、延迟工具、工具上下文、skills 指令等整形开关会自动推导，并收在可折叠的「高级设置」中。保存会触发桥接插件重新加载。 |
| **设置 → Codex 订阅** | 订阅账号登录 / 切换、查看额度和重置时间、配置账号级主 / 备代理。本插件只复用账号 vault、模型目录和代理选择，不复制这里的功能页面。 |

订阅桥接只有在 `dsh-codex-subscription` 已登录、且当前路由是 **Codex Replica (ChatGPT Subscription)** 时才会拿到账号与代理。订阅插件自带的原生工具仅按精确白名单进入 Codex 工具面（`codex_subscription_preferences`、`codex_image_generate`（官方图片工具未准入时）、`codex_sketch`、`chatgpt_connectors_search/describe/call`）；语音、远程控制 / Skydive 等未列入白名单的工具保持隐藏。本插件不复制订阅插件的登录、额度与设置页面。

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
- **环境时区**：`environmentTimezone: auto` 时，订阅桥接按选中代理的出口解析时区，API Key 路由使用宿主时区。切换代理 URL 后，下一轮重新解析。查询失败时只复用同一代理的缓存，没有匹配项就用宿主时区。查询缓存有效期为 6 小时，但同一会话可以继续复用同一 URL 的时区。模型不会收到查询返回的 IP、国家或城市。需要固定时区时，可填写 IANA 名称，如 `Asia/Shanghai`。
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
- **代理**：订阅路由按账号代理文件 / 环境变量 fail-closed 选择代理；账号代理文件损坏或字段非法时直接报错，不会静默回退；子代理会在账号的代理候选中轮转；请求失败不会静默直连或切到其他付费路由。仅在收到任何 HTTP 响应或中止之前的传输 / CONNECT / TLS 错误时，按账号候选顺序尝试主备代理 failover（不做 cooldown，不自动切换账号）。
- **API-key binding**：将请求发送到配置的 OpenAI 兼容端点，附带 Codex 形状的 system / developer 上下文、工具、reasoning 与 metadata。适合自建网关或其他模型供应商。
- **订阅插件原生工具的边界**：连接器、草图、订阅偏好与图片生成等工具只有在订阅插件注册且名称在 `CONFIGURED_DSH_PLUGIN_TOOLS` 精确白名单中时才会出现在 Codex Replica 工具列表；语音、手机远控、Skydive 等其他原生工具不在白名单中，保持隐藏。需要完整原生扩展时，请在普通 DSH 预设中使用 `dsh-codex-subscription`。

</details>

<details>
<summary><b>常用配置项</b></summary>

Codex 预设行（`codex-replica`）支持：

| 选项 | 随包预设值 | 作用 |
| --- | --- | --- |
| `enableUpdatePlan` | `false` | 暴露 `update_plan` 及提示词行 |
| `enableExecTool` | `true` | 暴露 RLite / Code Mode 的 `exec` / `wait` |
| `mcpTools` | `auto` | MCP 工具可见性：`auto` / `off` / `direct` |
| `extraTools` | `[]` | 额外显式启用的 DSH 插件工具名 |
| `webFetch` | `true` | 配置了 DSH fetch provider 时暴露 `web_fetch`（`false` 隐藏；显式 `extraTools` 仍可启用） |
| `includeDshSkills` | `true` | 将 DSH skills 加入 Codex skills 目录 |
| `environmentTimezone` | `auto` | `auto`（按代理出口解析）或静态 IANA 时区 |
| `reviewModel` | — | `/codex-review` 回合使用的模型覆盖 |
| `hooks` / `hooksEnabled` | 开启 | 任一设为 `false` 即关闭预设的 Hook 桥接 |
| `hooksBypassTrust` / `hooksTrustProject` | 均为 `false` | 分别控制是否跳过信任检查、是否加载项目级 Hook；加载不等于授权执行 |
| `imageGeneration` | 开启 | 设为 `false` 关闭 `image_gen__imagegen` |
| `imageGenerationAnimation` | `false` | 开启后 `image_gen__imagegen` 提供 GIF 选项 |
| `tokenBudget` | 关闭 | 显式开启实验性 Token Budget 流程（`new_context` / `get_context_remaining` 等） |

桥接 binding 与订阅字段详见 [docs/SUBSCRIPTION.md](docs/SUBSCRIPTION.md)。

</details>

<details>
<summary><b>已知边界</b></summary>

- 本插件在 bundle 层复刻官方 Codex 的默认模型可见行为；DSH 宿主能力边界仍会留下少量差异，例如 Code Mode 不是独立 OS 沙箱、on-demand MCP loader 工具虽已准入（`mcpTools:'off'` 仍关闭）但服务端按需加载的端到端行为尚未完全验证、Review 不新开独立 DSH session、浏览器上传图片缺少 sidecar 时无法还原原始绝对路径、zsh/fish shell 快照不支持等。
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

DSH 分别加载供应商桥接模块和浏览器设置页。请先确认插件装在当前使用的 profile 中，再重启 DSH 并刷新 **设置 → Codex Replica**。如果 `codex-replica-bridge` 仍未运行，请检查插件页的加载错误和 DSH 版本是否兼容。

</details>

<details>
<summary>设置页显示“ChatGPT 订阅账号未登录”怎么办？</summary>

如果只使用 API Key，无需登录。可以在 **设置 → Codex Replica** 取消订阅路由的 **启用绑定** 并保存；没有启用的订阅绑定时，页面会隐藏账号状态。

使用订阅时，请先确认订阅插件正在运行，再到 **设置 → Codex 订阅** 登录或更新已过期的账号。若设置页返回 404，请先检查桥接插件是否加载成功。

</details>

<details>
<summary>为什么看不到图片生成工具，或者调用时提示需要付费计划？</summary>

`image_gen__imagegen` 是会话工具，不是可选模型。请使用订阅路由和支持图片输入的模型，并确认没有通过 `imageGeneration: false` 或 `features.image_generation: false` 关闭图片生成。

工具是否可见与能否调用是两件事。调用时才检查账号和计划；免费计划也可能看见工具，但不能使用它生成图片。

生成的图片保存在 `$CODEX_HOME/generated_images/<session>/`；开启 `imageGenerationAnimation` 后工具还会提供 GIF 选项。

</details>

<details>
<summary>为什么 Codex 预设还要过滤 DSH 宿主注入的内容？</summary>

DSH 的 agent 预设是共享宿主上的作用域叠加，不是空白沙箱：根层的全局插件、工具注册表、systemPrompt context 和 runtime-context 会出现在预设的可见层里。本插件不改 DSH 宿主，因此只能在这些公开边界按严格白名单把非官方 Codex 内容挡在模型可见面之外；工具根按精确白名单接纳官方 Codex 工具、MCP（含按需 loader 工具）、`web_fetch`、显式 `extraTools` 及已配置插件的模型工具，其余宿主 / 插件工具保持隐藏。这不会影响 DSH 继续负责会话、权限、审批、MCP、附件和工具执行。

</details>

<details>
<summary>为什么 hooks 没有触发？</summary>

先检查 `hooks` 和 `hooksEnabled` 是否被设成 `false`。随包预设不会跳过信任检查；仅把声明放进 `$CODEX_HOME/hooks.json` 不代表已授权。请先审阅 Hook 的命令，再核对 `hookStates` 中的 `trustedHash` 是否与当前内容匹配。修改命令后需要重新确认信任。详见 [Hooks 信任规则](docs/PARITY.md)。

</details>

<details>
<summary>可以用哪些模型？</summary>

内置目录覆盖经典 Responses 模型 `gpt-5.5` 和 14 个 Responses Lite 模型。账号或网关必须开放相应模型才能请求。未匹配到目录的模型使用通用指令，保留上游提供的推理选项。

</details>

<details>
<summary>自定义目录后，为什么旧会话提示推理档位不受支持？</summary>

在 `modelCatalogJson` 中，省略 `supported_reasoning_levels` 会保留已知模型的内置档位，写成 `[]` 则明确取消所有可选档位。此时如果旧会话仍指定 `high`，DSH 会在发送前拒绝普通对话请求。请清除旧选择，或在目录中列出模型确实支持的档位。绑定自己的目录优先于预设目录；绑定默认档位也必须在可选列表内。

</details>

<details>
<summary>订阅已登录，为什么仍提示 No proxy available？</summary>

先检查 `DSH_CODEX_SUBSCRIPTION_PROXY`：如果要使用账号代理，请取消设置该变量，而不是留空。再检查账号代理文件中的所有条目，包括未选中的账号。桥接需要 **HTTP 代理**（例如 `http://127.0.0.1:8080`）通过 CONNECT 访问 HTTPS 目标。若代理本身只支持 HTTPS，请改用支持 HTTP CONNECT 的代理，不要只改 URL 前缀。[查看代理选择顺序与校验规则](docs/SUBSCRIPTION.md#proxy-resolution-and-fail-closed-rules)

如果看到 `ChatGPT subscription account changed during request`，说明选定代理后检测到活动账号变化。请确认当前账号和代理匹配，再重试该请求。

</details>

<details>
<summary>凭据和运行状态保存在哪里？</summary>

- 包内不包含任何凭据；
- DSH 凭据保存在 `$DSH_HOME/.credentials.yaml`；
- 订阅账号 vault 与账号代理由 `dsh-codex-subscription` 管理；
- 代理时区缓存和子代理分配记录位于 `$DSH_HOME/state/codex-replica/`，压缩指纹另存于 `$DSH_HOME/state/codex-replica-compaction/fingerprints/`；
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
dsh plugin --profile web add @240xu/dsh-codex-replica@0.2.22 --registry=https://registry.npmjs.org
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
npm test                  # 单元测试
npm run test:mock         # 3 个脚本 / 4 条流程的确定性 mock-gateway E2E
npm run test:parity       # Codex 0.179.0 主矩阵（136 项，不含独立 MCP 矩阵）
npm run pack:npm -- /tmp/codex-replica-stage  # 生成可发布的 @240xu 包
npm run release:github -- 0.2.22 --move-alias  # 发布预演（默认 dry-run；加 --execute 执行，详见 docs/RELEASES.md）
```

- 在源码仓库复跑 90 组离线验证：把示例路径替换为本机 DSH 安装中 `@deepseek-ai/dsh-llm` 的入口绝对路径。脚本加载宿主运行时，但用模拟响应代替真实订阅请求。

```bash
env -i PATH="$PATH" HOME="$(mktemp -d)" node tests/verify-host-matrix.mjs /path/to/node_modules/@deepseek-ai/dsh-llm/lib/index.js
```

- 源码仓库使用私有包名，方便本地 profile 链接。请用 `pack:npm` 在全新的暂存目录生成公共包 `@240xu/dsh-codex-replica`，不要从源码目录直接发布。
- 仅源码仓库包含 `tests/`、`deploy/` 与 `captures/` 等开发文件；npm 发布包不包含它们。在发布包内运行 `npm test` 会明确失败并提示仅源码仓库可用。

## 项目与支持

> **形象说明**：README 与图标中的鲸鱼娘角色为社区二创形象（原型：上善无形「溟月」 / ZipZipPipe 女仆鲸鱼娘二创设定，CC BY-NC-SA），仅作项目非商业宣传与标识用途，与 DeepSeek 官方吉祥物无关。

- **只做 Codex 复刻和协议桥接**：不内置任何账号或凭据，不接管 DSH 宿主的登录、额度或模型目录页面；订阅相关功能复用 `dsh-codex-subscription`。
- **失败明确报错**：订阅代理 / 账号失败按文档链路 fail-closed，不静默直连或切到其他付费路由；上游 API 错误原样返回。
- **对官方 Codex 的验证**：资产提取自固定版本的官方 Codex 输入，配套差分测试、单元测试和 3 个 mock 脚本（4 条流程）。全部 `test:parity*` 脚本按命令去重共 184 项。
- **社区项目**：与 DeepSeek、OpenAI 无隶属或背书关系；ChatGPT 后端、DSH 与官方 Codex 行为都可能独立变化。

本项目为社区项目，问题反馈请使用 [GitHub Issues](https://github.com/240xu/dsh-codex-replica/issues)；欢迎提交聚焦的修复与兼容性改进。

[MIT](LICENSE)

[![powered by dsh](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
