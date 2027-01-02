# Implementation notes and roadmap

This file records the current parity status, design decisions, and the ordered
plan for the remaining bundle-only work. It is updated as implementation lands.
Chinese per-version release notes live under `## 版本更新记录`; release mapping
and tag rules are in [RELEASES.md](RELEASES.md).

## 版本更新记录

各版本中文更新说明（最新在前）。源码归档与发布页见 [GitHub Releases](https://github.com/240xu/dsh-codex-replica/releases)，tag/Codex 版本映射见 [RELEASES.md](RELEASES.md)。

### v0.2.26

第 17 轮：DSH 0.4.1-alpha.2 文档合规复查修复：

- **客户端 manifest 修复。** 删除 `package.json` 的 `dsh.client.inject` 中已不存在的 `@deepseek-ai/dsh-client-runtime`（在 DSH 0.4.1-alpha.2 及 0.4.0-rc.1 中均无此包；此前被 `dsh-client-modules` 静默忽略，但属陈旧声明）。保留实际依赖的 `@deepseek-ai/dsh-client-locale` 与 `@deepseek-ai/dsh-client-ui-settings`。新增 `tests/r17-client-manifest.test.js` 防回归，覆盖 inject 目标存在性检查。
- **README / 订阅文档同步。** README/README.en/README.zh-CN 的已验证宿主补上 `0.4.0-rc.1`；订阅插件参考版本与安装示例从 3.6.5 更新为当前 live 的 3.7.4（账号 vault/账号代理/推理账号格式沿用 3.6.5 契约，3.7.4 源码中 `account-proxies.json` 仍为 `version:1`、最多 64 个账号、URL 512 字符上限）；docs/SUBSCRIPTION.md 同步 3.7.4 契约说明。
- **DSH 0.4.1-alpha.2 文档复核结论。** 运行时通过 `cordis_inspect Runtime.getVersion` 确认为 0.4.1-alpha.2；`engines.dsh`、`cordis.patch.yml`（`!!js` 仅用于配置）、Host 插件 `ctx.effect`/`ctx.on` 生命周期、事件契约（`workspace/session-deleted`、`system-prompt/assemble`、`agent/created`、`llm/adapters-updated`）、locale/图标（<=256 KiB）与配置持久化（`configEditor`）均符合 dsh-doc 文档要求；Host 两行未导出 `Config` 属可选能力，已记录为观察项。
- **验证。** DSH 0.4.1-alpha.2 单测 **1970/1970 PASS**；DSH 0.4.0-rc.1 / 0.4.0-rc.2 均 **1969 pass + 1 explicit skip**；三宿主矩阵 90/90 + 1/1；0.4.1-alpha.2 mock E2E 3/3（4 流程）；官方 parity（gpt-5.5）与 MCP parity（`mcp-baseline`、`classic-mcp-redaction`）PASS。（0.3.0-rc.3 运行时已随宿主升级移除，0.2.25 及之前版本曾验证；本轮只改 manifest/文档，无运行时逻辑改动。）

### v0.2.25

第 16 轮：修复系统性代码审查发现并验证：

- **流式/协议修复。** `responses-transport.js` 的 `finalizeOpenBlocks` 补齐 added-only `tool-call` 收尾（`function_call`/`custom_tool_call`/`tool_search_call`，保留流式参数并发出可执行 `block-end`）；修复关闭索引 `identityRelation` 判反：匿名 `done` 后的带身份 `done` 会正常产出块，带身份块后的匿名 `done` 作为幂等重复不再重复输出。
- **Web 工具安全/可用性。** `web_search` 的 `image.source` URL 复用 `webUrlRejectionReason` 私网/loopback/link-local/metadata/.internal/.local 门禁；对话图片查找兼容 Codex 包装标签的 `clientPath`/`name`/`imageHostPath`/只读路径；修复 image-only 结果 `### undefined` 标题与 `image: null` 误判为图片。
- **会话清理/运行时。** `index.js` stale sidecar lock 抢占加入 `.steal` 守卫 + 二次 inode/dev/stale 复核；`workspace/session-deleted` 新增 `clearForkHistoryForSessions` 清理 fork-history 内存缓存；`subagent-proxies.json` 清理上限提升到 4 MiB（支持 writer 的 4096 assignments，保留未知字段）；主插件 `await hostMcpBridgeReady` 加 catch 防止 MCP 预加载失败拖垮 apply；bridge-settings HMR 回退环境变量键集合与 canonical 集合一致。
- **安全策略/图片解析。** `policy.js` 嵌套 git 扫描支持可写根内的目录 symlink（canonical 环检测 + 原深度/预算限制），并补充临时根 sibling worktree `.git` 指针扫描（workspace 内 gitdir 目标）；外部 symlink 采用有界 direct/nearby 扫描、不因大外部目录耗尽 workspace 预算导致整个工作区只读；修复 symlinked repo/temp worktree gitfile gitdir 元数据绕过；`image-history.js` PNG 校验限制尺寸/像素/IDAT 与 `inflateSync` 的 `maxOutputLength`（含 Adam7 交错 raw 大小计算），避免解压炸弹 OOM。
- **发布/工具链。** `pack-npm.mjs` 拒绝 symlink、拒绝仓库/home/cwd 及祖先路径，只清理带 staging marker 的目录或 `--force`；`release-github.mjs` 别名移动同时校验 local 与 origin 两个目标，拒绝任何回退/同版本非后代；`codex-official-mcp-parity.js` 改用 `harness-utils` 隔离临时 profile/work root、detached 进程组与信号清理，去除硬编码 `/home/dsh`、`/tmp` 回退，支持 `CODEX_OFFICIAL_ARCHIVE`。
- **验证。** 四宿主单测：0.3.0-rc.3 / 0.4.0-rc.1 / 0.4.0-rc.2 均 **1967 pass + 1 explicit skip**，0.4.1-alpha.2 **1968/1968 PASS**；四宿主矩阵均 90/90 + 1/1；四宿主 mock E2E 均 3/3（4 条流程）；官方 parity（gpt-5.5）与 MCP parity（`mcp-baseline`、`classic-mcp-redaction`）PASS。
- **仍保留的已知项。** 前轮残余继续保留（ `web_search` 图像结果仅文本呈现、CUA 需显式预设行、弃用 session API 迁移暂缓、0.3 无永久删除事件、hooks/compaction response sidecar 冷删除依赖 TTL/容量等）；本轮审查 Minor 中未处理的项包括 completed-before-done idless imagegen 重复、匿名 image 乱序配对、部分旧测试写真实 `$HOME`、release `compareSemver` prerelease 排序、`--push-main` 分支校验、redaction 扩展形态、`exec-carveout` 注册目录属主校验等。

### v0.2.24

第 15 轮目标模式细节打磨：

- **B-IMG-1 混合 roster 图片准入修复。** `provider-entry` 为 `sessionController.prompt`（`request.sessionId`）与 `subagents.prompt`（`request.childSessionId`）提供 async-local 会话作用域，准入时解析预设，使 codex+standard/chat/无预设混合 roster 下 Codex 内联编码图片仍走 Codex 准入（坏图占位、>20 张分块、MIME 校正、保留 `codexClientPath`/`codexImageKey`）；标准会话继续使用宿主限制；工具路径 `saveImage`/`saveImages` 通过 `agents.currentInitiator()` 归属；显式 session scope 优先于 `hasCodexImageRef`；包装恢复/幂等保持。真实宿主 `AttachmentStore` 探针在 0.3.0-rc.3/0.4.0-rc.2/0.4.1-alpha.2 通过。
- **永久删除会话的 sidecar 清理。** 监听 `workspace/session-deleted`（0.4.0-rc.1+/0.4.1-alpha.2；0.3 无此事件，保持可选兼容），清理进程内状态与 durable sidecar：context/compaction/goal/code-mode/MCP 状态、subagent paths/settings（含跨进程磁盘条目刷新合并）、fork snapshot/alias、subagent-proxies（共享锁 + 原子写保留未知字段）；支持 subagent/fork 别名扩展并保护存活 root/子会话；`agent/disposed` 同时释放 `lastImagePlanRefresh` 节流表。不使用 `api-session/removed`（0.3/0.4.0 每次 dispose 都会发、alpha 还用于 client 释放，非永久删除信号）。
- **DSH 0.4.1-alpha.2 web_search 图像搜索对齐。** 按能力门控（`typeof web.searchImages === 'function'`）：旧宿主保持原 `{query,queries}` schema 并明确报 `WEB_IMAGE_SEARCH_UNSUPPORTED`；alpha 宿主支持 `type:'web'|'image'`、`image.source`（http(s) URL 或对话图片 id/只读路径）与 `image.region`，实现以文搜图、以图搜图、结果去重/合并与图像结果/引用文案；保留旧 `llmProvider` 字段兼容 0.3（alpha 忽略）并注释说明。
- **发布脚本与测试健壮性。** `release-github.mjs` 的 docs 写入/提交失败会自动恢复 `docs/RELEASES.md` 并清理暂存（提交实际落地则保留），help 示例改为通用 `X.Y.Z`；`release-notes` 版本说明提取（README 旧版→`docs/NOTES.md` 围栏感知且锚定版本更新记录）、GFM 表格转义、`--no-npm` 保留 SHA1、别名回退保护均已就绪；测试改用 `CODEX_TEST_TMPDIR`/临时目录、轮询 fiber 状态并按 Cordis 版本显式跳过旧宿主；发布测试 26 项。
- **代码清理。** `hooks.js`/`skills-discovery.js` 复用共享 `src/toml-comment.js` 的 `stripTomlComment`；移除零引用的 `discoverCodexHomeSkills`、`getAnyResolvedEnvironmentTimezone`、`resolveHostMcpModuleUrl`；新增 `tests/r15-cleanup.test.js` 防回归。
- **评估后暂缓项。** DSH 弃用的 `session.snapshotEvents()/eventAt()`（13 文件 61 行/约 45 调用、196 处测试 mock）本轮不迁移，已梳理可用替代 API（`readEvents`/`deriveMessages`/`surface.nodes`/`presetForSession`/`turnBoundaryOf` 等）并约定不再新增调用；CUA 需在预设显式加 `tool-cua`，仅 0.4.1-alpha.2 存在该包且会破坏其余三宿主预设挂载，暂不加入，留给独立 alpha 范围改动。
- **验证。** 四宿主单测：0.3.0-rc.3 / 0.4.0-rc.1 / 0.4.0-rc.2 均 **1929 pass + 1 explicit skip**（Cordis <4.3.1 的旧宿主兼容测试显式跳过），0.4.1-alpha.2 **1930/1930 PASS**；四宿主矩阵均 90/90 + 1/1；四宿主 mock E2E 均 3/3（4 条流程）；官方 parity（gpt-5.5）与 MCP parity（`mcp-baseline`、`classic-mcp-redaction`）PASS。
- **仍保留的已知限制。** 0.3.0-rc.3 无永久删除事件（仅 live agent dispose 清理，其余 sidecar 依赖 TTL/容量）；hook shadow transcript/compaction response sidecar 及 code-mode cache 的冷删除清理仍依赖 TTL/容量；迁移弃用 session API 与 CUA 支持暂缓（见上）；`web_search` 图像结果仅文本呈现（不接入宿主 UI 卡片/结构化 schema）；truly unattributed 直接 `admitPromptContent` 与冷子代理 prompt 在混合 roster 仍走宿主限制。

### v0.2.23

第 14 轮专家子代理并行精细打磨：

- **README 与发布归档瘦身。** README/README.en/README.zh-CN 移除全部逐版本更新日志（v0.2.5–v0.2.22 共 18 段），保留精简的使用/贡献指南与当前版本提示；版本更新记录统一迁入 `docs/NOTES.md` 的“版本更新记录”。GitHub Release 继续保存版本说明与 GitHub 自动生成的源码归档（Source code zip/tar.gz）。
- **发布自动化打磨。** `release-notes.mjs` 支持 README 旧版小节 → `docs/NOTES.md`（锚定 `## 版本更新记录`，围栏感知，`### vX.Y.Z`）→ git log 兜底；CLI 默认离线（`--npm-sha1`/`--npm-tarball` 可选）；移除死参数 `--npm-lookup`。`release-github.mjs` 增加 GFM 表格管道转义、围栏感知说明提取、`--no-npm` 重跑保留已有 SHA1/Release 正文、拒绝别名 tag 回退，并改进 dry-run 预检错误提示。发布测试 25 项。
- **DSH 最新版适配残余。** `index.js` 主 `apply()` 改为 `async` 并在返回 `undefined` 前等待 MCP bridge 预加载（保持启动顺序且兼容 Cordis 4.2.1/4.3.1）；`provider-entry` 修复 Cordis traceable Proxy 下 attachments/fileUploads 包装的卸载/HMR 恢复与幂等（不再叠加包装）；`apply_patch` 新文件权限对齐 DSH 0.4.0-rc.2+/0.4.1-alpha.2 的 `0644`（受 umask 限制，保留已有文件权限）。
- **上下文/工具/流式/图像残余。** B-CTX-1 工具注册随 `llm/adapters-updated` 动态同步，显式 `tokenBudget:false` 压过全局 runtime 配置，per-exec binding 禁用预算时 `get_context_remaining` 返回 `tokens_left: null`；B-SKILLS-2 边缘修复（`existing !== undefined` 双 catalog、非数组 `surface.nodes` fallback、替换/退休后 surface 校验与失败回退）；B-CTX-3 清理 partial `system-prompt` 旧 section body（complete/reset 整条丢弃，partial 仅保留最新 active section）；B-IMG-2 id-less imagegen 指纹/槽位去重与顺序、B-IMG-3 added-only reasoning/imagegen 跟踪、B-STREAM-2 匿名词条复用。
- **测试与设置页打磨。** 修复 hooks `Interrupt` 输出解析测试在高负载下误用慢 Node 子进程触发 1 秒默认超时的偶发失败（改 POSIX 内建并显式 3 秒 timeout，同等并发负载 3/3 通过）；设置页空模型错误文案与后端 `models: []` 拒绝语义一致；README/文档计数与链接一致性修正。
- **验证。** 四宿主（DSH 0.3.0-rc.3 / 0.4.0-rc.1 / 0.4.0-rc.2 / 0.4.1-alpha.2）单测均 **1901/1901 PASS**；四宿主矩阵均 90/90 + 1/1；mock E2E 3/3（4 条流程）；官方 parity（gpt-5.5）与 MCP parity（`mcp-baseline`、`classic-mcp-redaction`）PASS；隔离真实 DSH 启动验证（0.4.0-rc.2 / 0.4.1-alpha.2）bridge 200、Codex 预设无 broken。
- **仍保留的已知限制。** DSH 0.4.1-alpha.2 的 `web_search` 图像搜索参数未在 Codex 预设 fallback 暴露；仍向 `web.search()` 传旧 `llmProvider`（兼容 0.3，新宿主忽略）；CUA 工具需预设显式添加 `tool-cua`；永久删除会话的 durable sidecar 清理钩子未接入；B-IMG-1 混合 roster 准入退化仍为文档化残余；DSH 弃用的 `session.snapshotEvents()`/`eventAt()` 仍在使用（三版本宿主可用，后续 alpha 需迁移）。

### v0.2.22

DSH 最新版适配工程 + 发布流程自动化 + 0.2.21 残余修复：

- **DSH 0.4.1-alpha.2（Cordis 4.3.1-alpha.3）适配。** Cordis 现在只有 class 插件会被构造；普通函数 `apply()` 的返回值作为 effect 校验。主插件 `apply()` 原先返回 MCP bridge 预加载的 `Promise<object>`，在 0.4.1-alpha.2 触发 `TypeError('Invalid effect')` 使 Codex 预设主 fiber FAILED。现已保留异步预加载但不返回该 Promise（`void hostMcpBridgeReady`），并新增真实 Cordis 4.3.1 加载回归测试。`engines.dsh` 更新为 `^0.3.0-rc.3 || ^0.4.0-rc.1 || ^0.4.1-alpha.2`；审计全部 0.4.1 alpha 升级指南（`ctx.get` 可见性、fiber thenable/settle/snapshot、`fiber.setInject`、`FiberError`、bail false、symbol hosts、agentPresets.select、web search、MCP instructions 截断等），其余插件路径兼容。
- **DSH 0.4.0-rc.2 兼容。** 审查 release 与 `new-text-file-permissions` 指南，0.4.0-rc.2 无破坏性变更，插件在 rc.2 宿主通过验证。
- **一键发布自动化。** 新增 `scripts/release-github.mjs`（默认 dry-run，需 `--execute`）：预检工作树/tag/Release、生成 notes、创建并推送 `vX.Y.Z` tag、创建 GitHub Release + Latest、移动 `codex-v0.179.0` 别名 tag 与 Release、更新 `docs/RELEASES.md` 映射表；支持 `--npm-sha1/--npm-tarball/--no-npm/--move-alias/--push-main` 等。`scripts/release-notes.mjs` 导出可复用函数并补充 npm tarball/SHA1。
- **0.2.21 残余修复。** B-MCP-3：shadow `tool_search_output` 保留 `knownMcpServers`、`__` server 与 MCP instructions；B-SKILLS-2：bridge/stock 多旧 catalog 清理为单一可见 `codex-skills` catalog（旧副本 tombstone，保留用户/助手消息）；B-CTX-2：token-budget reset 后重新注入 `<persistent_mode>`/deadline 预算且不重复 codex-context；B-CTX-1：catalog-only `token_budget` 注册 `new_context`/`get_context_remaining`，并按执行 provider 解析 catalog options。
- **验证。** 三宿主（DSH 0.3.0-rc.3 / 0.4.0-rc.2 / 0.4.1-alpha.2）单测均 **1855/1855 PASS**（含 Cordis 4.3.1 真加载回归与 r13 新测试）；宿主矩阵均 90/90 + 1/1；mock E2E 3/3（4 条流程）；官方 parity（gpt-5.5）与 MCP parity（`mcp-baseline`、`classic-mcp-redaction`）PASS；隔离 profile 真实 DSH 启动验证通过。
- **已知限制。** DSH 0.4.1-alpha.2 的 `web_search` 新增图像搜索参数未在 Codex 预设 fallback 中暴露；插件仍向 `web.search()` 传旧宿主使用的 `llmProvider`（新宿主忽略，为兼容 0.3 保留）；CUA 工具在 0.4.1-alpha.2 需要预设显式添加 `tool-cua`（本预设原本未挂载）；永久删除会话时插件自有的 durable sidecar 清理钩子尚未接入；B-CTX-3 旧 partial system-prompt 残留仍为文档化残余。

### v0.2.21

第七轮 bug-hunt swarm（16 路 hunter → 46 候选 → 14 路 R2 独立复核 → 12 组 R3 对抗交叉验证；每个进入修复的 bug 均经过 R1/R2/R3 三轮）：

- **修复 28 个确认 bug（37 个去重后问题中）**：
  - 流式：重复 `output_item.done` 幂等（不再重复块/重复执行工具调用）；`web_search_call` 复用索引不再覆盖消息文本；completed 输出顺序保留 image/message 交错；MCP 碰撞歧义 fail-closed（声明优先查找，不再合成隐藏 raw 名）。
  - Web/工具/MCP：`<svg/>`/`<math/>` 自闭合修复隐藏脚本泄漏；table 标记不再清除隐藏格式化（重构隐藏 formatting）；HTML select 中 off-stack 格式化结束标签保护；V1 子代理阻断 V2-only collab 工具；MCP HMR compat fallback 与真实 0.2.20 行为一致（role tool 消息、loader 识别/哈希、inferLoadedFromScope）。
  - 桥接：409 rebase 不再复活本地删除的 binding；Cookie/Authorization/Digest 等脱敏补全；bridge-settings 经 bridge-compat 引入新 helper 修复 HMR 链接崩溃；compat fallback 改用与真实实现一致的 allowlist。
  - 模型/角色/上下文：model-switch compaction 透传 catalogOptions；list_agent_models/shadow 使用有效 multi-agent 版本；file-backed catalog replace 语义贯通 profile/instructions/assets/compaction/token-budget；role TOML 多行字符串与 `[[skills.config]]` 数组表；catalog token-budget 配套修复。
  - 安全/锁/状态：apply_patch/policy 保护 `/tmp`/tmpdir 嵌套仓库与 gitdir、large/deep 扫描 fail-closed；exec-carveout lexical+canonical ro-bind；三处 FIFO/symlink-FIFO stale 锁不再同步挂死；fork hydration 可重试；goal active 时间在 edit/resume 后正确增长；短 `expires_in` 不再被 clamp 到 10 分钟发送过期 token。
  - Hooks/技能：非 Codex preset + custom catalog 不再物化 shadow transcript；hook 插件版本按 semver 选择（1.10.0 > 1.2.0，忽略杂项文件）；root dispose 后同进程 cold resume 在 `agent/created` 恢复角色设置。
- **R1→R2→R3 三轮验证**：46 候选去重为 37 个问题；28 个修复（全部 TDD 回归测试）；8 个确认但保留为文档化残余；1 个（Windows `.. ` 尾随空格路径穿越）被 R3 推翻。逐条验证矩阵见 [docs/BUG-VERIFICATION-0.2.21.md](BUG-VERIFICATION-0.2.21.md)。
- **验证**：双宿主（0.3.0-rc.3 / 0.4.0-rc.1）单测均 **1821/1821 PASS**，mock E2E 3/3（4 条流程），宿主矩阵 90/90+1/1，主官方 parity（gpt-5.5）PASS，MCP parity（`mcp-baseline`、`classic-mcp-redaction`）PASS。

### v0.2.20

第六轮 24 路低内存 swarm 审计与修复：

- **执行/补丁安全。** `exec_command` 硬链接扫描支持 `.git` 目录与 `.git` 文件的 `commondir`（linked worktree），外部 gitdir/commondir 不可读/非 regular/空/超限/dangling 时 fail-closed，writable file bind 直指受保护元数据也 ro-bind，symlinked-parent workspace canonical 对齐；`apply_patch`/policy 同步保护 `.git` 目录/file commondir、嵌套 `.git`、/tmp 等临时可写根与 gitdir 目标，相对 gitdir 按 worktree `.git` 目录解析，修复 BOM 首行、`.GIT` Linux 误报、ENAMETOOLONG 被误分类；非 Linux fallback 增加父目录 inode 重验（微窗口残余）。
- **工具面 / 多代理 / MCP。** V2 子代理保留递归 `spawn_agent`/`wait_agent`/`list_agent_models` 但屏蔽 `send_input`/`close_agent`/`resume_agent` 与 async 用户工具，review 阻断 V1 collab；role 设置持久化锁支持 FIFO/损坏锁/超时 release 修复/跨进程刷新，system-skills 锁支持纯数字 PID/oversized live-pid/目录数据保护，mirror FIFO SKILL.md 不阻塞；MCP 修复 `mcpTools:'off'` 下 loader/catalog 泄漏、loader 成功激活（classic/RLite/hashed/`__`）、`__` server 解析/namespace 回放、名称碰撞 fail-closed、eager loader 后缀误判、scoped 空快照不回退 global；新增 HMR 安全 compat 层避免热加载旧缓存模块失败。
- **Web / 桥接 / 模型 / 状态 / 订阅。** Web HTML5 修复 foreign breakout、foreign rawtext/CDATA/table-part/void、active formatting 恢复、noscript、tag-name，搜索 citation 保留；桥接限制 extraTools 危险名与 mcpTools off、过滤 binding 运行时控制字段（防 hook/trust 注入）、URL raw `@`/复数敏感键/脱敏形态/同形数组/路径 env/409 rebase 自动合并防丢数据/枚举校验；模型 pre-step/per-binding catalog compaction/token-budget、hooks shadow binding catalog/catalogPath、null options、tokenBudgetDefaultsFor、stat 缓存快路径；sidecar 字节即时 prune/64MiB 原图、fork 持久化恢复与 LRU、goalOwners 同步淘汰；订阅 expires_in skew clamp、JSON 错误净化、account-proxy 错误脱敏、refreshTimeoutMs 透传；流式 done 无形状项不关文本块。
- **验证。** 双宿主（0.3.0-rc.3 / 0.4.0-rc.1）单测均 **1760/1760 PASS**，mock E2E 3/3（4 条流程），宿主矩阵 90/90+1/1，主官方 parity（gpt-5.5）PASS，MCP parity（`mcp-baseline`、`classic-mcp-redaction`）PASS。

### v0.2.19

第五轮 36 路高并发 swarm 审计与修复（宿主内存压力导致一次重启后，按低并发恢复并完成关键修复）：

- **执行与安全。** `exec_command` 受保护硬链接扫描补齐 linked-worktree `commondir`、外部 gitdir（follow symlink）、Landlock 额外可写目录/文件、writable file bind 覆盖，修复 `gitdir: .` 误保护/DoS；`MultiAgentV2` 子代理工具 guard 修正（V2 保留递归委派/模型列表，非 fork 子代理屏蔽 async 用户工具；review 增加 collab 工具阻断与 handler/tool_search 一致性）；role 设置持久化到 `DSH_HOME` 并支持冷恢复/resume，修复 dispose 丢失；spawn 路径覆盖/roster/env grant、config-layer role merge、forward route 角色限制、V1 roster XML 转义与 stale-lock `.steal` 互斥。
- **流式与 SSE。** 修复 `output_item.done` 复用分支 `const` 赋值异常与 identity 冲突串项；SSE 改为 chunk-array 增量扫描（8 MiB 注释行 4 KiB chunks 10.3s→67ms，峰值内存减半），line/event cap 对齐、空 chunk CRLF、bounded 64KiB 非 2xx 错误体 + abort/idle 竞态、reader.cancel 不阻塞结束。
- **Hooks/状态/打包。** 模型请求在 resolve transcript 前按 Codex preset + Pre/PostModelRequest 存在性 gating（300 turns 零 hook 938ms→2.9ms 且不写 shadow）；`configFor` 缓存包含 MCP runtime/env 字段；dispose 清理 sweep owner 与 SubagentStart spill；MCP hook env 过滤不可继承变量；compaction hook preset gate；sidecar 原子写 mkdir 移入 try、单文件/目录字节上限、fork snapshot 共享/8MiB 预算、goal LRU 上限；pack-npm 重写拆分 `@local` specifier 并修复安装后 harness-utils 解析。
- **Web/桥接/技能/图像/订阅。** Web HTML5 完整命名/无分号数字实体、barrier/formatting/script double-escape/foreign CDATA、注释线性化、搜索 source 超长保留 citation；桥接恢复按 rowId+provider 匹配（删除/互换 fail-closed）、敏感 key/DSN/多 URL/空值脱敏、legacy 清理、revision 规范化、409 rebase/重复 adapter 文案与类型校验；技能系统锁 FIFO/损坏/live-pid 抢占/所有权释放/过期 stage 清理、mirror 权限与 legacy 迁移；图片附件 wrapper 按 enabled binding + Codex preset/session 作用域，history active surface/sidecar 原图、binding catalog/review/Free plan 准入、codexHome symlink/嵌套；订阅错误脱敏/限长、JSON 错误净化、abort 保 AbortError、expires_in 校验、Proxy 稳定锁、Content-Encoding 层数/1xx 累计头、尾点 SNI、request-id Unicode 清理；模型请求 hint 零 hook 快路径与 HMR 兼容 fallback。
- **验证。** 双宿主（0.3.0-rc.3 / 0.4.0-rc.1）单测均 **1664/1664 PASS**，mock E2E 3/3（4 条流程），宿主矩阵 90/90+1/1，主官方 parity（gpt-5.5）PASS，MCP parity（`mcp-baseline`、`classic-mcp-redaction`）PASS。

### v0.2.18

第四轮 40 路并行专家审计、对抗验证与修复（含 0.2.17 回归修正、实时线上桥接恢复与高负载优化）：

- **实时热重载修复与线上桥接恢复。** 移除 provider 链对新增 `mcp-tools.js` 导出 `parseMcpLoaderName` 的静态 import（改本地 fallback），修复 0.2.17 在宿主进程已缓存旧模块时热重载失败、`codex-replica-bridge` 失活（bridge 404、provider 缺失）的问题；线上 0.2.18 可热加载恢复，无需重启 dsh-web。
- **安全与隔离。** `exec_command` 在 workspace-write 下增加受保护元数据/gitdir 硬链接别名扫描并在 bwrap 中对别名加只读绑定（含 Landlock fallback、fail-closed，保留普通/pnpm 硬链接可写）；`apply_patch` 增加物理父目录校验、approval 重试继续保护元数据并走安全写入、macOS `/dev/fd` 不可遍历回退、`.git` gitdir `.` 保护修正；默认 `web_fetch` 私网/loopback URL 策略补齐尾点、IPv4-translated/NAT64/6to4 等；review/subagent/role 工具限制增加集中 handler 级 guard（`create_goal`/`update_goal`/`spawn_agent`/`web_search` 等直接调用拒绝，`request_user_input` 保留官方错误），`tool_search` 不再返回被阻断工具。
- **流式与响应契约。** 修复 0.2.17 新引入的 completed 项丢失 reasoning encrypted_content/tool 元数据、added/done 身份字段不一致重复块、直接 `output_index` 覆盖已知 item 身份、复用 `output_index` 串块、message/web_search  completed 对齐串项；refusal 内容/增量保留；空/非字符串 delta、数字 id/name、null arguments 归一化；SSE 长行改增量扫描消除二次复杂度，per-event 上限按事件而非整个 buffer/chunk 计算。
- **web 工具与桥接设置。** HTML tokenizer 修复非 void `/>`、raw/RCDATA/iframe/template/select/table 隐藏绕过、重复属性、实体解码、注释 `<!-->`、surrogate 切片、实体扫描线性化、搜索长内容保留 Sources/citation、abort 竞态与 readiness provider 选择/重试；桥接设置修复删除+重命名时按位置错配恢复他人密钥、env/扩展 URL 与 fragment 敏感参数脱敏、敏感 key 匹配与 legacy 清理、provider 冲突豁免收窄、legacy `models:[]` 可解除、413 keepalive、source profile providers/header 校验一致。
- **Skills/MCP/状态/Hooks/模型目录。** 技能句柄唯一分配避免 entity 名与 qualified locator 碰撞/遮蔽，role skills 限制在 `skills__list`/`skills__read` 生效，bidi/控制字符转义；MCP scoped instructions 严格 fallback（legacy seed 与 assembly 区分）、Code Mode/tool_search 注入 scoped、`agent/disposed` 清理、plugin guidance 闭合标签转义；per-session 状态在 `agent/disposed` 清理、goal cleared 集合 LRU、sidecar TTL/容量/原子写/temp 清理、token-budget 4096 双代保留、fork 内存上限；hooks 零 hook 事件级短路（PostToolUse/Stop/compaction/SessionEnd/SubagentStart）、plugin hash/stat 缓存、preset 增量缓存、spill/sidecar 清理与 `/tmp/hook_outputs` TTL/quota sweep；模型目录 verbosity/自定义 compaction/token_budget/listing helper 接线、picker 按 visibility 派生；compaction carryover 仍保留残余（见 PARITY）。
- **验证。** 双宿主（0.3.0-rc.3 / 0.4.0-rc.1）单测均 **1561/1561 PASS**，mock E2E 3/3（4 条流程），宿主矩阵 90/90+1/1，主官方 parity（gpt-5.5）PASS，MCP parity（`mcp-baseline`、`classic-mcp-redaction`）PASS。

### v0.2.17

第三轮 30 路并行专家审计、对抗验证与修复：

- **流式/响应契约回归修复。** 修复 0.2.16 引入的多 item 缺 `output_index` 覆盖已关闭块、completed 项按位置重复块/工具调用、空字符串 completed 字段覆盖已累积 delta、字符串 reasoning 不回放、call_id-only 工具不进 replayState、数字字符串 output_index 等问题；`response.failed` 仅把 100–599 整数写入 `failure.status`，避免真实 DSH `LlmError` 因字符串 `"failed"` 抛错；补充持久化 system prompt 去重、旧 model-switch 通知过滤。
- **apply_patch 安全与跨平台。** 写入/删除使用父目录 fd（Linux `/proc/self/fd`、macOS `/dev/fd`）+ 临时文件原子 rename，阻断父目录符号链接竞态；受保护元数据硬链接扫描 fail-closed、解析 `.git` gitdir 指针、approval 重试不再绕过保护；修复 POSIX 反斜杠文件名逃逸、Move 到自身别名删除文件、UTF-8 BOM 丢失、长文件名临时名失败。
- **Skills/MCP。** 混合 host/service 同名技能读取优先按 list 的 service 语义、隐藏 host 不再抢先；技能目录名/路径可逆转义并支持 read 解码；pathless 目录按边界过滤；技能 TOML 解析拒绝 `__proto__` 等原型污染；MCP on-demand catalog 进入插件指引、RLite/Code Mode 暴露 loader、loader 成功加载的工具激活 deferred MCP、按 session 的 MCP instructions 传入 Code Mode/tool_search；系统技能与技能镜像改为加锁/原子发布，修复并发安装不完整、清理误删与并发创建失败；stock provider 旧 catalog 原位 replace 并透传 subagent role 技能限制/cwd 服务。
- **Hooks/状态/订阅/桥接/Web/模型目录。** Hooks 预设判定改为 `agent-preset/selected` 事件优先并覆盖 SessionEnd/SubagentStart/ModelRequest，hook state TOML 拒绝不安全键；subagent-proxy/proxy-timezone/subagent-paths 锁改为 owner-token、fail-closed、锁内重载合并，native 时区缓存绑定账号/代理并随切换失效，fork-history TTL/负缓存；订阅鉴权修复 IP 证书身份、响应体/refresh 超时、chunked 大 chunk、imagegen request-id 脱敏、注入 fetchImpl 不强依赖代理、凭据 refresh 锁隔离；桥接设置修复 URL 凭据/query 密钥脱敏、`*_KEY`/复数 token 过滤、legacy 清理、4MiB 限制、revision 并发保存、空 models 校验与类型校验；Web 工具增加 readiness 门控、线性 HTML tokenizer（隐藏/脚本/iframe/template 清理）、严格 200k 上限、查询校验/并发 abort 与默认私网/loopback URL 拒绝；自定义模型目录支持 preset/binding `codexProfile` 优先级、`support_verbosity`/`default_verbosity` 字段、默认 `web_search_tool_type:'text'`、null catalog/template、内容指纹缓存；文档与打包同步修正（README/PARITY/SUBSCRIPTION/NOTES/MONITORING，发布包移除私密 docs/captures）。
- **验证。** 双宿主（0.3.0-rc.3 / 0.4.0-rc.1）单测均 **1478/1478 PASS**，mock E2E 3/3（4 条流程），宿主矩阵 90/90+1/1，主官方 parity（gpt-5.5）PASS，MCP parity（`mcp-baseline`、`classic-mcp-redaction`）PASS。

### v0.2.16

第二轮残余审计、对抗验证与修复：

- **Responses 流式解析修复。** 处理 `response.completed.output` 时按 item id/call_id/output_index 与已流式块对齐，补齐未关闭或未流出的文本/推理/工具调用；修复缺失 `output_index` 的 delta 重复建块、`content`/`summary` 为字符串时抛错、done-only 项被忽略、纯参数 delta 工具调用 finish 原因错为 `stop`、点号 `image_gen.imagegen` 未归一化、`response.failed.status` 字符串丢失以及 `tools:[null]` 导致请求构造崩溃。
- **apply_patch 安全加固。** 每个操作在写入/删除前重新执行路径策略检查，写入使用 `O_NOFOLLOW` 防最终路径符号链接替换；workspace-write 下拒绝通过硬链接指向受保护元数据（如 `.git/config`）的 inode。原 TOCTOU 与硬链接复现均被阻断。
- **Stock provider 兼容修复。** 技能 instructions 优先使用当前 workingDirectory（而非会话初始 header.cwd）；透传配置层 `requirementsLayers`/`requirementsPath`；`includeDshSkills:false` 仅排除 DSH 条目，仍按 bridge 语义保留实际存在的 `$CODEX_HOME`/项目宿主技能。
- **TOML 与 Hooks 安全。** 两个 TOML 解析器拒绝 `__proto__`/`constructor`/`prototype` 路径键，阻断配置加载期原型污染；hook 子进程环境过滤全部 9 个官方不可继承启动变量（official 与 scrubbed 均生效）；SessionStart/UserPromptSubmit/PreToolUse/PostToolUse/Stop/PermissionRequest 等 hooks 仅在 Codex 预设会话运行，标准预设不再触发。
- **MCP 与性能/平台。** 过滤后的工具根接纳 `mcp__<server>__load_tools` 按需 MCP loader（`mcpTools:'off'` 仍关闭）；无 UserPromptSubmit/PreToolUse 配置时跳过对应的 shadow transcript 物化（PostToolUse/Stop 仍保持测试要求的 shadow 语义）；修复 Windows 盘符根路径 canonical 化与大小写不敏感包含判断；旧单 provider 清理名单补齐 `client_secret`/`access_token`/`refresh_token`/`sourceHeaders`。
- **验证。** 双宿主（0.3.0-rc.3 / 0.4.0-rc.1）单测均 **1380/1380 PASS**，mock E2E 3/3（4 条流程），宿主矩阵 90/90+1/1，主官方 parity（gpt-5.5）PASS，MCP parity（`mcp-baseline`、`classic-mcp-redaction`）PASS。

### v0.2.15

基于 50 路并行专家审计与对抗验证的 0.2.15 修复版：

- **插件指引在所有模型路由生效。** 修正 Responses Lite、自定义 `instructions_template` 与 token-window 基础 prompt 整段替换导致的插件指引丢失：`superpowers:bootstrap`、`websearch:research`、`timeline:planning` 现统一以带标记的块保留在所有基础 prompt 之上；`complete:false` 时不再重复追加；子代理仅保留 Timeline 规划指引；Timeline 的 `state`/`maintenance` 与订阅插件的 `persistent` 必需运行时上下文重新进入桥接请求。
- **MCP 与上下文隔离。** MCP server instructions 改为按会话 key 隔离，修复并发会话互相覆盖/清空；跳过 `mcp:<server>:tools` 按需工具目录被误当服务器指令；MCP 指令、namespaces 摘要与技能目录路径统一转义闭合标签；forward 路由补充 `<mcp_server_instructions>`。
- **Forward 路由修复。** skills/permissions/tools 上下文不再以会被 DSH 投影剥离的 `developer` 消息发送，改为追加到领先 system 消息；review/subagent 回合按官方阻断表过滤工具并同步过滤 `toolHistory`；辅助请求不再透出 `time-context`/`tool-jobs` 等内部上下文；forward 不再宣称不存在的 deferred namespace。
- **Web 工具安全加固。** `web_fetch`/`web_search` 增加 30 秒超时、200k 输出上限、外部内容不可信声明、`web_fetch` HTML 清理与凭据 URL 拒绝；`web_search` 并发执行查询、最多 10 个来源、摘要 800 字、回传 `llmProvider` 与 `publishedAt`。
- **工具面与镜像修复。** `codex_image_generate` 去重改为检查 `image_gen__imagegen` 是否真正准入（非订阅路由不再两者同时消失）；绑定级 `extraTools` 按 provider 隔离并修复旧 disposer 误删新注册；技能镜像拒绝符号链接根、按类型前缀+内容/真实目录哈希隔离、解析真实路径与相对路径、清理临时文件；技能目录中的路径转义 `<`/`>`。
- **状态与兼容修复。** 冷恢复 compaction carryover 只取最新 checkpoint 遮蔽范围并排除已被替换消息；原生时区解析增加会话/失败负缓存并按代理变更失效；自定义模型目录支持 profile 配置、显式 env 不再泄漏宿主 `CODEX_HOME`、空 `instructions_template` 生效、自定义目录技能指引默认值与官方一致；RLite 嵌套运行时遵循 subagent 工具限制与 `shell_tool:false`；桥接设置脱敏覆盖嵌套 env API key 后缀。
- **测试与发布基线。** 修复 MCP parity 未设置 `webFetch:false` 导致的工具面偏差；`pack-npm` 显式 staging 目录先清理防残留；`CODEX_TEST_TMPDIR` 显式设置不再被 `.git` 祖先启发式忽略；新增 0.2.15 回归测试；同步清理文档中与 0.2.14 实现冲突的 MCP/插件工具/技能目录描述与历史计数。
- **验证。** 双宿主（0.3.0-rc.3 / 0.4.0-rc.1）单测均 **1371/1371 PASS**，mock E2E 3/3（4 条流程），宿主矩阵 90/90+1/1，主官方 parity PASS，MCP parity（`classic-mcp-redaction`、`mcp-baseline`）PASS。

### v0.2.14

插件提示词与 websearch 工具链完全对齐：

- **插件系统段恢复。** `complete: true` 的 Codex persona 不再静默吞掉关键插件指引：在 `system-prompt/assemble` 阶段捕获 `superpowers:bootstrap`、`websearch:research`、`timeline:planning`，改写为 Codex 工具词汇后追加到 `codex_instructions`。Superpowers 的 DSH 工具映射替换为 `exec_command`/`apply_patch`/`spawn_agent`/`wait_agent`/`send_input`/`close_agent`/`resume_agent`/`web_search`/`web_fetch`/`timeline_*`，并指向随技能附带的 `references/codex-tools.md`；Websearch 调研指引改为从 skills 列表加载 `websearch-deep-research`；Timeline 规划指引恢复可见。
- **`web_fetch` 默认可用。** 当 DSH web 服务注册了 fetch provider 时，Codex 预设默认暴露宿主 `web.fetch` 驱动的 `web_fetch` 工具，无需手动配置 `extraTools`；新增预设开关 `webFetch: true`（设为 `false` 可隐藏，显式 `extraTools: ["web_fetch"]` 仍可强制启用）。工具描述标明抓取内容是不可信数据。
- **`web_search` 多查询兼容。** 兼容工具同时接受 `query`（单查询旧形式）与 `queries: string[]`（1–10 条，按序合并并去重来源），与 `websearch-deep-research` 技能和调研指引一致。
- **测试面同步。** mock E2E 预期工具面新增 `web_fetch`，RLite `functions.exec` 嵌套说明允许并验证 `web_fetch` 小节；官方 parity 场景在测试 profile 中显式设置 `webFetch: false`，用于对齐官方 Codex 核心工具面。
- **验证。** 双宿主（0.3.0-rc.3 / 0.4.0-rc.1）单测均 **1366/1366 PASS**，mock E2E 3/3，宿主矩阵 90/90+1/1，官方 parity PASS。

### v0.2.13

兼容性与回归修复：

- **Skills 注入边界。** 修复 stock provider 在 DSH 技能快照为空、仅有 `$CODEX_HOME/skills` 宿主技能时不发布 `<skills_instructions>` 的问题；宿主技能增删后目录会自动刷新；`includeDshSkills:false` 或组合缺少 `skills` 服务时仍会投递 `<mcp_server_instructions>`；bridge → stock provider 切换会升级为完整 instructions 而不是保留旧 `<codex_skills_catalog>`。
- **技能工具名按路由对齐。** stock provider、forwarding bridge、`namespaces:false` 的 Responses 路由统一使用实际扁平工具名 `skills__read` / `skills__list`；仅 namespaced 路由使用 `skills.read` / `skills.list`。
- **镜像隔离与清理。** 文件型技能镜像目录按来源真实目录哈希隔离，避免共享 `CODEX_HOME` 下不同项目同名技能互相覆盖；清理会移除目标已丢失 `SKILL.md` 的符号链接。共享会话/项目镜像不再因空快照被误删。
- **MCP 指令状态。** 每次 system-prompt assembly 原子替换 MCP server instructions；已移除或 retire 的服务器不再泄漏到后续 stock 会话或 bridge namespace 描述。
- **插件工具与绑定配置。** 插件工具准入改为精确名单（不再用前缀匹配），移除默认放行的 DSH 原生 worktree 工具；当 Replica 的 `image_gen__imagegen` 可用时隐藏重叠的 `codex_image_generate`；`web_fetch` 等绑定级 `extraTools` 现在真正生效并与预设级 `extraTools` 合并。
- **第三方模型兼容。** `officialModelProfiles: false` 现在对未知第三方 model slug 同样保留 `apply_patch` 与 `tool_search`，不再被合成模型画像剥离。
- **验证。** 双宿主（0.3.0-rc.3 / 0.4.0-rc.1）单测均 **1361/1361 PASS**，mock E2E 3/3，宿主矩阵 90/90+1/1，官方 parity PASS。

### v0.2.12

DSH Skills/MCP/插件在 Codex 预设中的可访问性与 Codex 环境对齐：

- **技能对所有 Codex 预设 provider 生效。** 修复 `isBridgeSkillsProvider` 门控导致原生/第三方 provider（`openai-codex`、`zhengnb`、`tokenrouter` 等）在 Codex 预设中丢失 `<codex_skills_catalog>` 的问题；现在所有 Codex 预设会话都会收到完整 Codex 风格 `<skills_instructions>`（含 `## Skills` / `### Available skills` 与触发规则，压缩/重置/切换 provider 后自动重注入），bridge provider 仍由 Responses transport 合并为 developer instructions。预设判断改为 `agent-preset/selected` 事件优先于初始 header。
- **技能路径与镜像修复。** 过期宿主安装路径（如 `/opt/dsh-0300rc/node_modules/...`）自动映射到当前宿主包位置；共享 `CODEX_HOME` 下 `.dsh-skills` 不再因某会话技能快照为空/不同而删除其它会话的技能，仅清理悬空链接/缺失 `SKILL.md` 的损坏条目；镜像失败的条目回退为 package 技能工具而不是暴露失效宿主路径。
- **MCP 指令与模型环境。** 非 bridge provider 的 Codex 预设通过技能上下文附带 `<mcp_server_instructions>`（来自 DSH `mcp:*` 系统段），bridge 路径继续使用 MCP namespace 描述；修复 direct namespace 路径丢失 `mcpServerInstructions` 的问题；MCP 服务断开/retire 时清理旧指令缓存。
- **DSH 插件工具可访问。** Codex 预设工具根默认接纳用户配置的 DSH 插件模型工具（`timeline_*`、`sidebar_open`、`codex_subscription_preferences`、`codex_image_generate`、`codex_sketch`、`chatgpt_connector*`、`message_ops`、`enter_worktree`/`exit_worktree`），解决 Timeline 注入提示要求调用 `timeline_pull` 但工具被过滤的问题；DSH 原生编排工具（`subagent`、`plugin_manager`、`team_task_list`、`bash` 等）仍保持隔离。新增 `web_fetch` 兼容工具（基于宿主 `web.fetch`），默认不在 Codex 工具面暴露以保持官方工具对齐，可通过绑定 `extraTools: ["web_fetch"]` 启用。
- **验证。** 双宿主（0.3.0-rc.3 / 0.4.0-rc.1）单测均 **1353/1353 PASS**，mock E2E 3/3，宿主矩阵 90/90+1/1，官方 parity 场景 PASS。

### v0.2.11

三轮子系统深度审计修复：

- **MCP 作用域隔离。** 修复 MCP 传输层 `onmessage` 包装永久劫持宿主连接的问题：仅在 Codex Replica 的 scoped 调用期间临时接管服务器请求（ping / roots/list / elicitation / 不支持方法）并在调用结束（含异常）后恢复原始 handler；宿主原生 MCP 连接不再在后续调用中被自动应答。legacy initialize 握手参数仍按 Codex 协议全局对齐（共享连接架构限制，详见 docs/MCP-PARITY.md）。
- **Hooks 凭据脱敏。** `hook/invoked` 的 handlerId（展开后的插件命令）、`hook/result` 的 stderrSummary 与 systemMessage warning 统一经 `redactSecrets` 与插件 secret env 值脱敏后写入持久会话日志。
- **工具权限与参数校验。** `close_agent` 拒绝 `/root` / 根会话目标（与 `interrupt_agent` 一致），并在关闭时清理子代理路径表的全部别名（含保留 child id）；`spawn_agent` 激活失败时回滚预留路径与设置；`exec_command` 对缺失/错误类型的 `cmd`、workdir/shell/数值/布尔/prefix_rule 及非法 `sandbox_permissions` 做严格参数校验；`request_user_input` 校验非空问题数组、问题字段与选项对象。
- **图片生成加固。** 引用图片先 `stat` 检查大小再读取，避免超大文件先读入内存；生成图片目录逐级检查真实目录（拒绝 `generated_images` 父级符号链接），写入不会逃逸到链接目标。
- **状态有界。** Token Budget 运行时会话状态 Map 改为 4096 条 LRU，防止长期宿主内存增长。
- **验证。** 双宿主（0.3.0-rc.3 / 0.4.0-rc.1）单测均 **1345/1345 PASS**，mock E2E 3/3，宿主矩阵 90/90+1/1，官方 parity 场景 PASS；0.2.10 已在干净 0.3/0.4 profile 从 npm tarball 完成真实启动与 bridge 路由验收。

### v0.2.10

二轮回归与残留缺陷修复：

- **网络与协议边界。** 修复非法 `Content-Length`（非数字/负数/重复值）被当作 close-delimited 放行的校验漏洞；`HEAD` 响应不再期待/等待 body；IP 字面量目标（IPv4/IPv6）不再发送非法 TLS SNI；多层 `Content-Encoding` 含未知编码时完整透传原始字节；`URLSearchParams` 请求体自动补全表单 `Content-Type`；保留 CONNECT 响应后的 `head` 预读字节；状态行仅接受 HTTP/1.0/1.1。
- **SSE 与诊断。** 修复仅 CR 换行的 SSE 事件在 chunk 边界等待下一字节导致终端事件延迟到 idle timeout 的问题（CRLF 跨 chunk 仍正确合并）；新增单事件 32 MiB 上限，防止恶意上游无限增长内存；收紧凭据脱敏正则，不再误改 `Basic plan`、`Token bucket`、`Digest algorithm` 等普通诊断文案。
- **配置、来源与设置页。** 补齐新增字段错误的 zh/en 文案（`errorTransportInvalid`、`errorSubscriptionTransport`、`errorCredentialModeInvalid`）；来源扁平配置只接受 pi-ai provider 行，避免无关行的 `provider`/headers 覆盖真实来源；跳过 `disabled` 表达式求值异常的行；来源元数据只接受 http(s) baseURL；转发来源不再暴露不会被转发的 header 名称/credentialMode；保存设置时清理旧版单 provider 顶层字段与残留内联密钥。
- **并发、状态与安全。** `subagent-proxies.json` 与 `proxy-timezones.json` 增加跨进程文件锁 + 锁内重载/合并，修复并发分配丢记录与缓存互相覆盖；时区缓存加载时裁剪到上限并实行 LRU 刷新；`sessionAccounts` 与 subagent 分配表有界；`children.json` 只对新创建的 subagent 会话生效（历史会话不再追溯）；legacy 凭据读取错误传播而非静默回退；账号 vault 读取失败时代理规划 fail-closed；无 scheme 代理地址与原生一致自动补 `http://`；直接调用 `runImageGeneration` 的 401 `token_revoked` 也会标记撤销；白名单拒绝附带 `UNKNOWN_MODEL` 结构化 failure；`captureFile` 拒绝符号链接并使用 `O_NOFOLLOW`；`listModels` 与 `resolveModel` 同样应用绑定 `reasoningEffort`；宿主归因模块加载期异常不再被静默吞掉。
- **验证。** 双宿主（0.3.0-rc.3 / 0.4.0-rc.1）单测均 **1339/1339 PASS**，mock E2E 3/3，宿主矩阵 90/90+1/1，官方 parity 场景 PASS。

### v0.2.9

多项交叉验证（红队式）修复真实缺陷：

- **网络与代理健壮性。** 新增 CONNECT/TLS 握手（15s）与响应头（60s）超时，代理挂死时能够触发主备 failover 而不再永久等待；响应文本上限提升到 64 MiB 并正确取消/清理流（修复 >4 MiB 图片与 JSON 被截断及 socket 泄漏）；修复 TLS 握手失败时的 Abort 监听器泄漏；严格校验 `Content-Length` 截断、chunked 分帧、1xx 中间响应与 128 KiB 响应头上限；支持 `Content-Encoding` 多层编码、`Content-Length: 0`/204 无体响应、IPv6 代理地址、ArrayBuffer/URLSearchParams 请求体并拒绝大小写重复请求头；SSE 解析支持仅 CR 换行并在首个终态事件后停止处理同块后续事件；修复非 200 错误体超时被吞、空 `Retry-After` 被当作 0 的问题。
- **安全脱敏。** 集中化 `redactSecrets`：覆盖 Authorization/Bearer/Basic、`x-api-key`、`api_key`、access/refresh token、Cookie、URL userinfo、JWT、`sk-`/`ghp_`/`npm_` 等形态，并接入模型错误、图片错误与 OAuth 刷新错误；绑定递归剥离扩展到深度与常见变体键名（含 URL userinfo 脱敏）；拒绝含控制字符/内嵌 userinfo 的 baseURL 与 endpoint；来源 provider headers 禁止覆盖 `x-codex-*`/`x-openai-*`/`Originator`/`Session-Id` 等桥接控制头，API-key fetch 禁止跟随重定向以免泄露来源认证头；API Key 拒绝控制字符。
- **配置与设置页。** 修复订阅绑定经 `...rest` 泄漏 API-key 专属字段；转发（chat-completions/forward）绑定不再要求/使用 baseURL、apiKeyEnv、credentialMode，设置页隐藏这些无效字段；未声明 `api` 的来源默认按转发处理；来源 provider 配置按最后声明生效并跳过 disabled 行；来源元数据只暴露实际可转发的非敏感 header 名称；订阅账号状态与运行时使用同一严格 vault 校验；设置页修复 keyless 绑定高级面板误展开、字段错误被折叠隐藏、新字段错误映射、幽灵模型 ID 摘要错误、切换来源残留 endpoint/模型覆盖字段、非 bearer 模式残留 apiKeyEnv 等问题；订阅绑定支持省略 upstreamProvider 时默认 `openai-codex`，并拒绝相互循环的绑定。
- **订阅与 Codex 官方对齐。** 修复 Cordis `ctx.get()` 每次返回新 Proxy 导致 `token_revoked` 强制续期与刷新锁在真实运行中失效的问题；`token_revoked` 识别严格对齐 3.6.5（`error.code ?? code`、忽略 `error.type` 单独出现、账号限制文案优先）；图片生成 401 同样标记撤销 token；side/rewind/fork 会话不再被误判为子代理（不套用 `children.json` 与代理轮转）；subagent 状态校验版本/数组形状；时区缓存校验非法时区并按容量/时效裁剪；OAuth 刷新成功时以新 JWT 的 accountId/email 为准；固定账号 vault label 校验对齐。
- **Codex 官方 429 行为。** 订阅路由的 `usage_limit_reached` / `usage_not_included` 使用官方固定文案且不重试（不携带 Retry-After）；其余 429 保持官方 retry-limit 文案与重试；第三方 API-key 路由仍保留上游用量文案。
- **DSH 归因与 0.4.0-rc.1。** 归因 User-Agent 通过 realpath 与 `DSH_INSTALL_DIR` 解析，符号链接启动也能正确追加，且显式 `userAgent` 覆盖也不能抑制归因；官方 parity 比较忽略 DSH 归因附加段；`officialModelProfiles: false` 不再套用官方 default effort/clamp/RLite 工具形态/verbosity，并应用绑定的 reasoningEffort；`reviewModel` 同样受 `models` 白名单约束。

### v0.2.8

- **DSH 0.4.0-rc.1 严格兼容修复。** 将 `translation` 辅助请求纳入 auxiliary（不再注入 Codex 角色、工具与上下文）；桥接适配器监听 `llm/adapters-updated`，在上游注册或策略变化后重新同步 `retryPolicy`，修复注册顺序造成的策略丢失。
- **第三方 API 桥接增强。** API-key Responses 路由支持来源供应商 `headers` 透传与 `credentialMode`（`bearer` / `source-headers` / `none`，支持本机免密钥网关）；支持显式 `endpoint` 并避免 `/responses` 重复拼接；新增 `officialModelProfiles: false` 保留上游模型能力与档位；`models` 白名单在 `resolveModel` / `stream` 强制执行；出站请求追加 DSH 归因 User-Agent；修正 Responses 协议族（`*-responses`）推导与仅含 `headers` 的平铺 provider 行识别；设置页新增凭证方式选择，订阅认证强制 Responses 传输。
- **订阅桥接增强与安全加固。** 主备代理在传输错误时按候选顺序故障转移（已收到 HTTP 响应或中止时不重试，保留子代理轮转与 fail-closed）；401 `token_revoked` 标记并在下次请求前强制续期；429 用量/额度错误保留上游文案；`children.json = inherit` 回退父会话最近使用账号；绑定配置递归剥离嵌套内联密钥，并拒绝订阅 + 非 Responses 传输组合。

### v0.2.7

- **深化 `dsh-codex-subscription` 3.6.5 兼容。** 支持会话级固定推理账号与子任务默认账号（读取 `state/codex-subscription/inference-accounts/` 与 `children.json`），固定账号刷新只更新该账号且不改变全局 active 账号；账号 vault 校验与 3.6.5 对齐（拒绝重复账号 id 与悬空 `legacyAccountId`）。
- **第三方 API 桥接增强。** 设置页按来源供应商 `api` 自动推导传输方式（`openai-completions` 等自动转发上游适配器，`openai-responses` 保持 Responses 整形），高级设置里可手动切换；支持平铺 `pi-ai` provider 行配置推导；桥接适配器继承上游 provider 的 `retryPolicy`。
- **内联密钥脱敏。** 桥接绑定会剥离 `apiKey` 等内联敏感字段，设置接口读取与保存均不再回显明文密钥。

### v0.2.6

- **全新的 Codex 云朵图标与组件图标。** 主插件图标改为 Q 版鲸鱼娘怀抱 Codex 渐变云朵 `>_` 徽标的纯白底构图；`preset-codex` 与 `codex-replica-bridge` 组件新增独立图标和本地化标题/描述（新增 `./preset/icon`、`./provider/icon` 导出），插件详情页「包含的组件」全部显示专属图标。
- **保留 0.2.5 的双宿主兼容与设置页简化。** 同时兼容 DSH 0.3.0 与 0.4.0（`^0.3.0-rc.3 || ^0.4.0-rc.1`）；保留简化设置页（只选来源供应商和勾选模型，其余自动推导收进高级设置）以及严格协议与 Hooks 对齐。

### v0.2.5

- **同时兼容 DSH 0.3.0 与 0.4.0。** `engines.dsh` 更新为 `^0.3.0-rc.3 || ^0.4.0-rc.1`；修复 DSH 0.4 下手动 `/compact` 因 `inputTokens` 缺失导致 `maxTokens: NaN` 崩溃、自动/轮后/回合中压缩后检查点前导混入后续请求、远端执行主机 Skill 根混用这三处兼容问题。
- **保留 0.2.4 的设置页简化。** 只需选择来源供应商并勾选模型；路由 ID、显示名称、认证方式、Base URL、凭证引用与协议整形开关自动推导并收进「高级设置」。只有 ChatGPT Subscription 默认全选并接入，其他来源默认不选模型且不启用，勾选后自动启用、清空后自动停用。
- **保留严格协议与 Hooks 对齐。** 包括协议 UUIDv7、Hooks 事件顺序与 stdin、影子 transcript、Code Mode 与并行工具修复等；已知残差与验证记录见 [docs/PARITY.md](PARITY.md)。

**离线验证：** 1241 项离线测试通过（全部离线隔离运行）。在 DSH **0.3.0-rc.3 与 0.4.0-rc.1** 双宿主上用模拟订阅响应各核对了 15 个内置模型的 90 组目录与绑定配置（90/90）和预设切换回归（1/1），双版本下 3 个确定性 mock E2E 与压缩相关官方差分场景均通过。另使用官方 Codex CLI v0.179.0 在模拟网关下跑差分校验：核心模型请求体、Hooks stdin 事件（含子代理/压缩/token-budget）、Hooks 事件顺序与影子 transcript 结构对齐；剩余残差（API-key fetch 传输头、确定性 UUIDv7 非时间有序、hook session_id 前缀、随机 nickname、token 估算与 provider 命名、运行期动态值，以及官方异步写盘造成的偶发快照时序竞态等）及验证记录见 [docs/PARITY.md](PARITY.md)；以上不代表真实账号联调结果。

[详细校验记录](PARITY.md) · [订阅路由说明](SUBSCRIPTION.md)

## Scope and invariants

- Goal: make the codex preset's agent-loop environment match `openai/codex`
  `rust-v0.179.0` (`gpt-5.5` profile). Codex functional HTTP request headers
  are aligned (see `docs/PARITY.md`); auth/OAuth/subscription account
  integration remains intentionally untouched.
- The default model route is the Codex-shaped Responses transport. Legacy Chat
  Completions forwarding remains only as an explicit opt-in.
- Do not modify `/opt/dsh-0300rc` or the user profile. Remaining host-only
  limitations are documented in `docs/PARITY.md`.
- No runtime `@deepseek-ai/*` imports in this bundle; vendored JS/tables live in
  `vendor/`.

## Current verification

- `npm test` — 1970 unit tests (0.4.1-alpha.2: 1970 pass; 0.4.0-rc.1/rc.2 hosts: 1969 pass + 1 explicit skip for the Cordis 4.3.1+ guard) (the suite includes timing-sensitive async tests; run on an unloaded host for stable results).
- `npm run test:parity:token-budget` — 17 deterministic differential scenarios
  covering classic/RLite token-budget context/tools/guidance, model-owned
  defaults, history-ingest metadata, `get_context_remaining` (including Code
  Mode `{tokens_left}`), reminder/fallback ordering, pre-turn/new_context/
  auto/manual window resets, `body_after_prefix`, `context_window_as_tool_output`
  rollover, and RLite resets; `npm run test:parity:goal-budget` covers goal
  budget_limit steering (both also appended to `test:parity`).
- `npm run test:mock` — deterministic local mock-gateway E2E for both profiles plus DSH integration: classic gpt-5.5 (`exec_command`, reasoning replay, custom `apply_patch`, native `tool_search`, 6 requests), gpt-6 Responses Lite (`additional_tools`, GPT-6 prompt, `exec` code mode with nested `exec_command`/`apply_patch`, top-level `list_agent_models`/`sleep` aliases with namespace replay, reasoning replay, 7 requests), and `codex-mock-e2e-dsh.js` with a real stdio MCP server + project `.dsh/skills` fixture (classic deferred `tool_search` → MCP namespace call → `skills.read`, RLite nested MCP call + skills catalog/`skills.list`, 4 + 2 requests). Work roots use a `.git`-free temp base with isolated `TMPDIR`/`XDG_*`; profiles are minimal unless `CODEX_MOCK_PROFILE` explicitly supplies one.
- `npm run test:parity` — differential mock-gateway verification against the
  official Codex 0.179.0 CLI (`scripts/codex-official-parity.js`) with
  `features.plugins=false` (offline) and process-group cleanup. It compares
  parsed body values, functional HTTP headers (transport framing verified,
  DSH fetch-layer extras exempted), and strict JSON key-order/raw
  `x-codex-turn-metadata` serialization (`client_metadata` map order excepted;
  disable with `--no-strict-key-order`). Generated item IDs, session/thread/
  turn/window IDs (shape/derived-window validated and correlated across
  requests), numeric `turn_started_at_unix_ms`, runtime tool-output Chunk
  ID/Wall time/`Process running with session ID`/`<command_sessions>`
  session-ID tokens, and multi-agent opaque JSON fields are canonicalized;
  omitted counts, cell IDs, and everything else are compared verbatim. The
  warm follow-up and auto-compaction scenarios explicitly map official
  `cold_resume` to DSH warm `new`; the separate cold-resume scenario resumes
  DSH in a new process and requires `cold_resume` on both sides. Scenarios cover
  baselines, classic/RLite tool chains, review, follow-up/cold-resume turns,
  error paths, view_image/user images, skills roots/discovery/ancestors, Code
  Mode yield/notify, classic `list_agent_models`, multi-agent flows,
  auto/manual compaction, a deterministic multi-query `tool_search` chain, and
  exec-environment PTY scenarios (`tty`, `tty-env`, `tty-parallel`,
  `tty-shell-env`; dynamic session IDs and `{{match.N}}` fixture matching;
  `tty-shell-env` exercises non-fixed locale login-shell snapshot env
  restoration, requested `sh`/`dash` command shells (`sh -c` inner execution and
  POSIX ENV handling), and selection-cwd fallback), plus the hooks scenarios
  (`--scenario hooks`, or individually `hooks-context`, `hooks-deny`,
  `hooks-rewrite`, `hooks-postblock`, `hooks-stop`, `hooks-untrusted`,
  `hooks-config-compat`, `hooks-rewrite-image`, `hooks-env`,
  `hooks-model-request`, `hooks-permission-allow`, `hooks-permission-deny`,
  `hooks-mcp-tool`, `hooks-transcript`, `hooks-env-exact`,
  `hooks-trust-config`, `hooks-toml-config`, `hooks-plugin-layer`,
  `hooks-plugin-mcp`, `hooks-session-flags`, `hooks-profile-config`,
  `hooks-subagent`) covering
  model-visible hook context/deny/`updatedInput`/post-block/Stop-continuation
  behavior, config compatibility, hook cwd/environment logs, Pre/PostModelRequest
  observer payloads, PermissionRequest allow/deny, `mcp_tool` handlers with
  placeholder expansion, shadow rollout transcript semantics/timing/turn IDs,
  official-mode hook environment replay, and `config.toml` `[hooks.state]`
  trusted-hash execution, TOML hook declarations, Codex plugin hook bundles
  with plugin env, plugin MCP hooks with plugin/config env, session-flag TOML
  hooks, profile-specific user config layers, strict shadow initial
  developer/environment/world_state context, and SubagentStart/SubagentStop
  parent/child shadow transcripts. Hook scenarios
  pass official `--dangerously-bypass-hook-trust` for trusted fixtures and wire
  the replica preset's `hooksBypassTrust`/`hookStates`; `hooks-untrusted` sets
  `hooksBypassTrust: false` so both sides skip untrusted hooks. Captured
  `hook-log.jsonl` event sequences and `stop-count` are validated on every run,
  and `--dump` writes request/header dumps plus captured hook files; the
  remaining hook residuals (model-catalog world-state hashes, optional
  compacted fields, host-configured MCP server plugin env, default env
  scrubbing vs opt-in official mode, rollout-budget host accounting, and
  `background_compaction`) are documented in `docs/PARITY.md`. `--dump` names include the
  model so multi-model runs do not overwrite each other. The official binary
  must be Codex 0.179.0 (verified via `--version`);
  profiles are hermetic by default.
- `scripts/codex-official-parity.js` also preserves original user/view_image
  bytes, raw upload paths, unprocessable-image markers, and Code Mode notify
  outputs via `DSH_HOME/cache` sidecars for replay. User-image scenarios cover
  paths, MIME sniffing, invalid placeholders, unsupported declared MIME,
  21-image batches, warm history replay, cold resume, and ref-identity
  collisions (same bytes/path collisions plus distinct originals normalizing to
  one attachment id; `npm run test:parity:userimage`; see
  `docs/USERIMAGE-PARITY.md`).
- `python3 scripts/diff-requests.py --strict` — exit 0 (historical baseline
  capture and documented differences only).
- `python3 scripts/parity-check.py codex-6beeedbf-d30f-4868-83a9-d5e9b0ad2a14 --strict` — exit 0.
- `assets/gpt-5.5/provenance.json` — 20/20 sha256 entries verified.
- `assets/gpt-6/provenance.json` — 59/59 asset sha256 entries verified (15 official model profiles, per-model GPT-6 instructions/roles, pinned gpt-6.3-astra tools/role/mode).

## Settled design decisions

1. **Codex-native defaults** (`src/responses-transport.js`,
   `CODEX_TRANSPORT_DEFAULTS`): custom Lark `apply_patch`, namespaces, native
   `tool_search` plus `tool_search_call`/`tool_search_output`, hosted
   `web_search`, `goal_objective` agent output, deferred tools, skills/tools
   context. `false` flags are compatibility opt-outs only.
2. **Deferred tools**: in native tool_search mode, activated deferred tools are
   exposed only through `tool_search_output` history, never added back to the
   request-level tool list.
3. **tool_search**: JS BM25 modeled on Rust `bm25` 2.3.2, upstream
   `default_tool_search_text` plus custom multi-agent `search_info` strings,
   exact `stop-words` 0.9.0 NLTK list, vendored Snowball stemmer, and an exact
   JS port of `deunicode` 1.6.2 tables. All four official golden queries match.
4. **Subagents**: `resume_agent` uses Plan A through public
   `ctx.agents.resume` + `ctx.sessionQuery.readSession`, restoring the preset
   and delegation context without injecting a synthetic wake message; handles
   are tracked by the plugin for wait/send/close. `send_input` uses the public
   Agent queue/steer APIs for live targets and falls back to DSH `sendMessage`
   only for cold targets when restore-only services are absent.
5. **No host changes**: host-only residuals are documented in
   `docs/PARITY.md`; model-visible gaps are implemented in the bundle.
6. **DSH MCP / skills / plugin integration**: the preset uses a bundle-local
   filtered `ToolRegistry` root via `ctx.tools.setRoot()` (replacing the static
   `dsh-tool-registry-native` allow list). It admits the fixed Codex tools,
   `mcp__*` tools and on-demand `mcp__<server>__load_tools` loader tools
   (unless `mcpTools:'off'`), MCP resource tools,
   `skills__list`/`skills__read`, `web_fetch` when a DSH fetch provider is
   available (`webFetch:false` hides it), configured plugin tools from the
   exact `CONFIGURED_DSH_PLUGIN_TOOLS` allowlist, and explicit `extraTools`
   opt-ins. `dsh-skill-filesystem` is mounted in the preset; `ctx.skills`
   snapshots are published as a durable digest-tracked `codex-skills` catalog
   and merged into `<skills_instructions>`. Eager MCP tools are deferred
   through `tool_search` on classic and nested under Code Mode `exec` on RLite,
   with bidirectional namespace/member mapping. The `complete: true` persona
   suppresses generic host prompt sections, but plugin guidance sections
   (`superpowers:bootstrap`, `websearch:research`, `timeline:planning`) are
   captured and appended to `codex_instructions` on `system-prompt/assemble`,
   and MCP server instructions are captured per session and injected into
   bridge namespace descriptions / stock `<mcp_server_instructions>` blocks.
   On-demand loader tools are admitted, but server-side on-demand loading E2E
   behavior is not fully verified.

## Ordered implementation plan (bundle-only)

1. [x] **SubagentStart/SubagentStop hooks** — implemented bundle-only:
   - `spawn_agent` reserves a `childId`, runs `SubagentStart` before activation,
     and queues hook context / stop decision for the child's first pre-step;
   - local `SubagentStop` runs on serial `agent/turn-stopping` and steers a
     `<hook_prompt>` continuation when blocked (external subagents still use
     observe-only `subagent/end`);
   - regression tests added for both paths; hooks suite initially 38/38
     passing (current suite 56/56; see item 18).
2. [x] **PreCompact/PostCompact + compaction selection/carryover**:
   - [x] PreCompact/PostCompact hooks via a bundle plugin loaded inside the
     preset's isolated `compaction` group (`src/compaction-entry.js`): wraps the
     live engine's public `compactIfNeeded`/`compactRegion`/`compactNow`
     methods, runs hooks before/after, and turns automatic hook stops into a
     pending-turn rejection through a later `agent/pre-step` listener. Manual
     hook stops raise command errors.
   - [x] Automatic compaction selection expands to the full non-system
     surface so the summary input includes the complete prefix (fallback to the
     DSH range when the expanded edge is unbalanced); the wrapper records the
     newest real user messages under Codex's 20k-token budget (ceil UTF-8
     bytes/4, text parts only, head/tail truncation notice) and the transport
     replays them after post-compaction context and before the summary.
   - [x] Manual `/compact` runs a bundle-side full-prefix transaction via
     public session APIs (`compaction/start`/`summary`/`end` + `user/message`
     surface replace) with carryover capture; it resolves `tokenMeter` and
     `sessions` through `ctx.get` so it works under DSH 0.3.0-rc.3 without
     requiring additional plugin injection, and allocates the fresh standalone
     compaction turn id/root turn id Codex uses. Residual: manual errors are
     generic `Error` with a `code` field (cannot construct DSH's
     `ManualCompactionError` without importing `@deepseek-ai/*`), and
     media-only carryover is reduced to the text fallback.
2b. [x] **Official auto-compaction trigger policy (bundle-only)**:
   - [x] `src/compaction-policy.js` ports Codex 0.179.0's local trigger math
     (`model_auto_compact_token_limit` = min(config, 90% context window),
     usable context window = 95%, `model_post_turn_compact_threshold_percent`
     default 0, `comp_hash_changed` only when both hashes exist and differ,
     `model_downshift` only when the new model is smaller and active tokens
     exceed its new limit/window). Config accepts Codex snake_case and
     camelCase keys, plus optional per-model profile overrides.
   - [x] `src/compaction-entry.js` intercepts the host engine's
     `compactIfNeeded('pressure')` (pre-turn/mid-turn via tokenMeter usage and
     turn phase), `compactPressure` (model-switch path, previous model
     summarizes), and `agent/turn-stopping` (post-turn compaction when the
     explicit percent is non-zero). Trigger metadata is shared through
     `compaction-state.js` into the transport so `reason`/`phase`/turn-id
     allocation match official (only `pre_turn` opens a fresh turn; `mid_turn`
     and `post_turn` stay in the current turn; model-switch metadata node_repl
     flags use the incoming turn model).
   - [x] Deterministic parity scenarios added: `compaction-mid-turn`,
     `compaction-post-turn`, `compaction-comp-hash-change`,
     `compaction-model-downshift`, `compaction-selected-effort`,
     `compaction-model-switch-effort`, `compaction-cross-process-comp-hash`,
     `compaction-body-after-prefix`, `compaction-body-after-prefix-below`,
     `model-switch-classic`, and `model-switch-rlite` (cold-resume model switch
     via `CODEX_SDK_MODEL`; `compaction-auto` now passes the official limit
     config to the bundle). RLite compaction requests keep `additional_tools`
     and role/mode context without a top-level `tools` field; classic -> RLite
     model switches emulate the session-pinned V1 `multi_agent_v1` surface and
     non-Astra GPT-6 role assets compose Codex's runtime usage hints.
   - [x] Non-compacting model switches (`src/model-switch.js` +
     `src/context.js` + `src/responses-transport.js`): persisted
     `codex-model-switch` world-state messages render the classic
     `<model_switch>` developer fragment or the RLite `<model_instructions>`
     + changed `<multi_agent_role>`/`<multi_agent_mode>` fragments; the
     transport preserves the window's original base instructions/role/mode and
     converts the persisted messages into developer items.
   - [x] Compaction summarization effort: `compaction-state.js` carries the
     selected effort into the transport; model-switch compaction computes
     Codex's `turn_context.with_model(previous_model)` adjustment (keep a
     supported selected effort, otherwise the previous model's middle
     supported level).
   - [x] Cross-process same-slug `comp_hash`: per-session fingerprint sidecar
     under `DSH_HOME/state/codex-replica-compaction/fingerprints` (written by
     the pre-step fingerprint recorder and loaded lazily by
     `rememberedProfile`), so a restarted process compares the previous
     catalog hash against the new catalog and emits `comp_hash_changed`.
   - [x] `body_after_prefix` compaction scope: counts tokens after the window
     prefill baseline (restored-history estimate on cold resume, otherwise the
     window's first server prompt size) and applies the same full-context
     hard cap/post-turn percent rules.
   - [x] Live experimental token-budget flow (explicit config only, off by
     default like upstream): preset `tokenBudget`/`features.token_budget`
     config drives `src/token-budget.js` (config/prompt/status math) and
     `src/token-budget-runtime.js` (deterministic window IDs, per-window
     one-shot claims, `body_after_prefix` scope, last-usage + unreported-item
     active tokens). Classic tool order exposes `new_context` and
     `get_context_remaining`; RLite injects `new_context` into `functions`
     additional_tools and `get_context_remaining` into the Code Mode nested
     catalog. Full contexts inject `<context_window>` (developer blocks or
     `context_window_as_tool_output` `agent.thread_hint` FunctionCallOutput)
     plus optional guidance; reminders and fallback prompts emit one-shot
     before the next model step; `new_context`, buffered auto-limit rollover,
     cold-resume pre-turn rollover, and manual `/compact` install a fresh
     window without summarization with PreCompact/PostCompact hooks (direct
     hook runs are marked so the automatic session-event listener does not
     duplicate them; hook fixtures cover PreCompact stop and PostCompact stop)
     and correlated `window_number`/`context_window_id` metadata.
     Model-owned `models.json` defaults are extracted to
     `assets/token-budget-defaults.json`: activation-only feature config on
     gpt-6.x inherits the official guidance/reminder/fallback strings and
     threshold/buffer, explicit settings override them, and invalid defaults
     fall back to configured settings; `use_history_notes_extension` emits
     `history_ingest_requested: true` in turn metadata. Goal token-budget
     automatic budget-limit steering is covered by unit tests and the
     deterministic `goal-budget-limit-steering` differential scenario; 17
     token-budget scenarios pass strict body/header/key-order diffing.
   - [x] Residuals kept documented rather than faked: async/remote
     `remote_compaction_v2` (requires a backend supporting remote compaction;
     local mock/official path stays synchronous), native notes/history
     extension tools and the legacy notes MCP `thread_hint` bridge (the
     official 0.179 CLI parity environment exposes no notes/history tools with
     plugins disabled; the bundle emits the metadata and has no notes bridge),
     per-model guidance replacement diffs when custom model defaults differ,
     DSH tokenMeter heuristic deltas near exact thresholds, and host compaction
     lock/error semantics (post-turn failures log and preserve the completed
     turn). Context-window token-budget automatic rollover is implemented; the
     remaining goal residual is only DSH's host durable `budget_limited`
     phase/UI enum (bundle simulates the status).
     `compaction-basic`'s automatic listener still drives pre-step cadence, so
     the model-switch path relies on the current host's `compactPressure`
     method; if a future host removes it, unknown/unsupported policy cases fall
     back to host behavior.
3. [x] **Reasoning replay** — capture reasoning output items (id, summary,
   content, encrypted_content) from the SSE stream into DSH's first-class
   assistant `source.replayState` finish envelope; DSH persists them durably, and
   `buildResponsesRequest` replays them before the matching assistant message.
4. [x] **Collab audio** — `audio`/`local_audio` accepted; local files are read
   with Codex's format/size rules and tags; a private text sentinel is mapped by
   the Responses transport to `{type:"input_audio", audio_url}`.
5. [x] **Goal/context persistence caches**:
   - [x] synchronous `goal/changed` uses `goalTokensUsedCached`, a per-goal cache
     of the last persisted descendant token contribution computed by async
     `goalTokensUsedIncludingPersisted` reads;
   - [x] world-state snapshots rebuild on resume from the durable transcript's
     codex-context messages (no sidecar needed), so AGENTS/environment changes
     across process restarts still produce Codex diffs.
6. [x] **Image path/detail/admission parity** — `buildResponsesRequest` accepts
   label/path resolvers; the Responses adapter prefers the sidecar raw upload
   path, then display name, then `attachments.imageHostPath(ref)`. Model
   profiles carry official `supportsImageDetailOriginal` and longest-prefix /
   single-namespace matching; RLite omits `detail`, false profiles downgrade
   `original` to `high`. The provider wrapper chunks >20 image batches, corrects
   sniffed MIME, captures raw paths, and turns unprocessable images into the
   official tagged placeholder. Wrapper refs carry bundle `codexClientPath` /
   `codexImageKey` metadata (sidecar keyed by `codexImageKey`) so colliding
   attachment ids keep distinct paths/originals through warm/cold replay;
   `admitPromptContent` is wrapped for mixed stored+encoded and 21+ stored
   prompts, and `fileUploads.uploadImageStream` is wrapped for unsupported
   declared MIME over the HTTP upload route. DSH refs still lack a first-class
   original-path field, and large-image/GIF re-encoding plus pre-wrapper
   client/base64/schema limits remain documented residuals in
   `docs/USERIMAGE-PARITY.md`.
7. [x] **Remaining Codex loop features** — verified against upstream defaults:
   - [x] tool-output pruning: gpt-5.5 `truncation_policy` = 10,000 tokens;
     live history applies the 1.2 serialization allowance = 12,000 tokens
     (48,000 bytes). The transport already truncates function/custom tool
     outputs at 12,000 tokens with Codex's head/tail marker; the test asserts
     the 48 KB bound.
   - [x] skills/apps/plugins world-state: skills instructions are implemented;
     Codex apps/plugins sections are conditional on Codex apps/plugins config
     and absent from all default golden requests (0 occurrences in
     `docs/evidence/*.jsonl`); DSH exposes no Codex apps/plugins data.
   - [x] token-budget helpers / request_permissions: upstream experimental
     features are default-disabled (`codex-rs/features/src/lib.rs:2576-2581`,
     `1740-1745`; token budget additionally requires an eligible ChatGPT plan +
     Codex backend routes in `session/token_budget.rs:15-42`;
     request_permissions is only registered under its feature in
     `codex-rs/core/src/tools/spec_plan.rs:1704-1710` and depends on the Codex
     app-server grant protocol), so emitting them by default would break
     default gpt-5.5 parity. The live token-budget flow (tools,
     context/guidance/reminder/fallback injection, model-owned defaults and
     history-ingest metadata, `new_context`/auto/manual fresh window resets,
     and `body_after_prefix`) is implemented and tested while remaining off by
     default; apps/plugins sections, native notes/history extension tools, and
     `request_permissions` remain upstream-gated / host-protocol work rather
     than default-on bundle behavior.
8. [x] **Final verification and documentation** — full tests and strict
   diff/parity (exit 0), provenance (20/20), and docs truth pass completed;
   current test count is recorded under "Current verification".
9. [x] **ChatGPT subscription bridge** — `src/subscription-auth.js` and the
   `codex-replica-subscription` provider route keep the WSL043 plugin's account
   vault/login/settings/model catalog and dedicated proxy, but send requests
   through our Codex Responses transport (`buildResponsesRequest` + our SSE
   parser), never through pi-ai's openai-codex request serialization. Verified
   with unit tests and a real ChatGPT backend turn (`OK`, tools accepted).
   See `docs/SUBSCRIPTION.md`.
10. [x] **Live monitoring** — `scripts/codex-monitor.py` audits real DSH Codex
   sessions (system prompt, context, message sources, tool layout, provider
   boundaries, developer context, reasoning replay, preset health) and writes
   privacy-preserving JSON reports/history; see `docs/MONITORING.md` and
   `deploy/codex-replica-monitor.{service,timer}`. The installed timer runs every
   30 seconds as `dsh`.
11. [x] **Settings-managed bridge bindings** — the single `codex-replica-bridge`
    host row accepts a `bindings` table; each binding registers a Codex
    Responses adapter under its own provider id (legacy single-provider configs
    still normalize). A `codex-replica` settings section (client bundle +
    host-level `codex-replica-ui` carrier row + `/api/codex-replica/bridge`
    GET/POST using `configEditor`) manages source provider, auth, endpoint and
    shaping toggles; tests cover normalization, rollback, read-only and write
    validation. See `docs/SUBSCRIPTION.md`.


12. [x] **Bundle metadata compliance** — localized `meta.description` now covers
    bridge/settings usage and limitations, `meta.detail` was removed for the
    README fallback (the old multi-section `docs/DETAIL.md` was deleted), the
    icon was redrawn as a self-contained 36x36 mark, and `engines.dsh` now
    matches the running `0.3.0-rc.3` prerelease (`^0.3.0-rc.3`). Tests cover the
    manifest/icon/locale rules.

13. [x] **Mock gateway, auxiliary request shaping, and optional-service registration** —
    added `scripts/mock-responses-gateway.js` (fixture/predicate/sequential
    responses, detailed capture, tool/reasoning SSE) and `scripts/codex-mock-e2e.js`
    (`npm run test:mock`) which boots an isolated SDK-profile DSH home and verifies
    `exec_command`, reasoning replay with `encrypted_content`, custom `apply_patch`,
    and native `tool_search` request history without external network access.
    Fixed `session-title` auxiliary requests (they now keep their own system/user
    messages and skip Codex developer/tool shaping instead of being filtered by
    `filterCodexMessages`), and made subagent/goal/web tools register reactively
    through `ctx.inject` when their optional services activate later.

14. [x] **Model profiles and Responses Lite/Code Mode** — completed and
    hardened after the 2026-12-20 expert audit:
    - `assets/model-profiles.json` covers all 15 official models (14
      `use_responses_lite: true` + classic `gpt-5.5`), with per-model GPT-6
      instructions and v2 role/subagent bases extracted by
      `scripts/extract-gpt6-assets.py`; `assets/gpt-6/provenance.json` records
      hashes (59 entries). `loadGpt6Assets(model)` exposes identity assets.
    - The transport builds RLite `additional_tools` dynamically from the
      actually available RLite tool names (review/subagent/compaction/empty
      sets prune namespaces), only injects multi-agent role/mode for v2
      non-review non-compaction requests (subagent role / ultra proactive mode
      included), generates the deferred `<tools>` context from present
      namespaces, replays `functions`/`clock`/`collaboration`/goals/message_user
      namespaces (including `exec` custom-tool namespace), and emits profile
      `node_repl_auto_review_required` metadata.
    - `exec` Code Mode runs in an isolated child process
      (`src/code-mode-child.js`) with a `DONT_CONTEXTIFY` VM, disabled code
      generation, JSON-only bridge wrappers, per-session `store/load`, hard
      timeout/abort killing, output-budget truncation, and nested tools routed
      through `ctx.tools.execute` (PreToolUse/rewrite/guards/approval/restrict).
    - Multi-agent target resolution checks the caller root tree and rejects
      cross-session access; `multiAgents`/Code Mode state is cleaned on agent
      disposal. RLite aliases implement `wait_agent({})`/timeout V2 shape,
      `send_message` queue-only vs `followup_task` trigger-turn, `spawn_agent`
      `task_name`/`fork_turns` validation and canonical mapping, root-tree
      `list_agents`, `sleep` official text/early interrupt, and fail-closed
      async user-question/message delivery via DSH `userQuestions.askTimed`.
    - Auxiliary purposes `session-title`/`auto-review`/`timeline-report` keep
      their own system/messages and skip Codex shaping/RLite header/turn state.
      Classic transport fixes include `tool_search_output` scope filtering,
      hosted `web_search` injection when the local web tool is absent,
      `[DONE]` replayState, `response.completed.response.output` fallback,
      pre-turn compaction turn reuse, `command_sessions` outside
      `clientMetadata`, and `reasoningTokens` usage.
    - Known residuals: eager MCP nested tools inside Code Mode are supported
      (the on-demand loader tool is admitted, but server-side on-demand loading
      E2E is not fully verified); Code Mode custom tool outputs carry the
      official content-item array shape (header + output, all indexed by the
      provider item id in replay); Code Mode yielded cells are supported
      (`yield_time_ms` / `yield_control()` return `Script running with cell
      ID ...`, and `wait` returns new output, completion, or termination),
      `notify()` emits a separate `custom_tool_call_output` item and cell IDs
      use the official numeric per-session format; `send_message_to_user_async`
      uses `userQuestions.askTimed` as the available UI channel; async tool
      result shapes may differ from official V2 in edge cases; Codex
      `agent_type` roles, `service_tier`, and `environment_ids` are not
      implemented; the Code Mode child is not a separate OS sandbox; and
      `enableExecTool: true` is required (production preset sets it) for
      RLite `exec`/async tools to exist.

15. [x] **DSH MCP / skills / plugin tools and V2 subagent parity** —
    implemented bundle-only with unit tests and the dedicated DSH mock E2E:
    - preset filtered tool root (`src/tool-root.js`) + MCP namespace mapping
      (`src/mcp-tools.js`), classic deferred `tool_search` / namespace replay,
      RLite nested MCP tools and JS identifier normalization;
    - durable `codex-skills` catalog injection in `src/context.js`,
      transport merge into Codex skills instructions, and `skills__list`/
      `skills__read` adapter (`src/skills-tools.js`) for pathless skills;
    - V2 recursive spawn (`maxDepth` omitted), numeric/case-insensitive
      `fork_turns`, official `list_agent_models` output, canonical V2
      `FINAL_ANSWER`/`MESSAGE`/`NEW_TASK` path formatting
      (`src/subagent-paths.js`), and V2 `wait_agent` timeout clamp/wake fixes;
    - V2 multi-agent model-visible protocol parity: plaintext vs encrypted
      `agent_message` payloads (`encrypted_function_args: []`), queue-only
      `send_message` pending delivery and combined `followup_task`
      MESSAGE+NEW_TASK envelopes, `/root` + relative target resolution,
      `interrupt_agent` root/self errors and interrupted-turn suppression,
      aborted tool output + developer `<turn_aborted>` marker, sorted live
      `list_agents`/`path_prefix`, non-fork child tool pruning, explicit
      classic `resume_agent` `pending_init`/cold-resume/completion-notice
      behavior, and order-independent unordered parity matching.

16. [x] **Round 3 hook event/handler parity** — implemented bundle-only with
    unit tests and deterministic parity scenarios:
    - `PreModelRequest`/`PostModelRequest` observers dispatched by the
      Responses transport around sampling/foreground-compaction requests
      (request/attempt/response/usage/status payloads, failed-retry
      `request_id` reuse, observer stdout ignored, auxiliary requests skipped);
    - `PermissionRequest` via a prepended `approval/request` listener with
      Codex payload mapping, allow/deny/multi-handler semantics, exit-2 and
      unsupported-output fail-closed parsing, and exact `exec_command`
      escalation-denial error text;
    - `Interrupt` observer on root user `turn/end` aborts with strict
      `systemMessage` output and 1 s/3 s timeout limits;
    - `mcp_tool` handlers with `${path}` placeholder expansion, direct
      `ctx.tools` MCP execution (no recursive hooks/approval), preserved
      `structuredContent`, and MCP error/tool-unavailable failure handling;
    - `updatedMCPToolOutput` and `permissionDecision:"ask"` remain rejected by
      both official Codex and the replica, with regression tests;
    - new parity scenarios `hooks-model-request`, `hooks-permission-allow`,
      `hooks-permission-deny`, and `hooks-mcp-tool` plus `hooks-config-compat`
      now expecting the executed PreModelRequest observer; hooks unit suite is
      was 47/47 passing at that step (current suite 56/56; see item 18). Residuals (Interrupt timing/cancel harness,
      background_compaction, rollout budget pricing, hidden MCP servers,
      non-exec approval error text, legacy forwarding transport) are documented
      in `docs/PARITY.md`.

17. [x] **Round 4 hook residual convergence** — implemented bundle-only with
    unit tests and deterministic parity scenarios:
    - official-shaped shadow rollout JSONL transcripts (`src/hook-rollout.js`)
      for `transcript_path`/`agent_transcript_path`, rebuilt from DSH session
      events plus pending PostModelRequest response items, stored privately
      under the hook output root (`sessions/YYYY/MM/DD/rollout-...jsonl`,
      mode 0600), and cleaned on agent disposal/plugin dispose;
    - deterministic per-(session, turn) UUID `turn_id` shared between
      lifecycle/tool/model-request hooks, the transcript `turn_context`, and
      the Responses transport's turn metadata (including pre-turn compaction);
    - session-snapshot hook environments with default DSH scrubbing plus
      `hooksEnvMode: "official"` for exact official replay (official
      non-inheritable filtering applied);
    - official trust `key`/`hash` compatibility (`<path>:<event>:<group>:<handler>`
      and sorted-JSON/Toml-version SHA-256 identity validated against official
      `app-server` `hooks/list`), `$CODEX_HOME/config.toml` `[hooks.state]`
      `enabled`/`trusted_hash` reading (nested and inline tables), while
      retaining legacy `file:` keys and previous hashes;
    - PostModelRequest MCP `structuredContent.extra_codex_rollout_budget_units`
      validation/summing (`modelRequestHookCharge`) mirroring Codex's billable/
      invalid/overflow rules; host rollout-budget accounting remains a DSH
      residual, as does `background_compaction`;
    - new parity scenarios `hooks-transcript`, `hooks-env-exact`, and
      `hooks-trust-config`; hooks unit suite was 51/51 passing at that step. Existing 13
      hooks scenarios remain covered and strict headers/key-order/body checks
      are unchanged.

18. [x] **Round 5 hook layer/transcript residual convergence** — implemented
    bundle-only with official CLI/source probes, unit tests, and parity:
    - TOML hook declarations and readable config-layer discovery: system
      `/etc/codex/config.toml` (managed), user `$CODEX_HOME/config.toml`,
      project `.codex/config.toml` (under `hooksTrustProject`), legacy
      `/etc/codex/managed_config.toml` (managed), managed
      `/etc/codex/requirements.toml` `[hooks] managed_dir` + events with
      `allow_managed_hooks_only`, JSON hooks processed before TOML hooks per
      layer, official display order/key source, and per-handler origin metadata
      (`discoverHooks`: `hookSource`, `isManaged`, `origin`, `trustStatus`,
      `enabled`, `allowed`);
    - enabled Codex plugin hook bundles from `$CODEX_HOME/plugins/cache`
      (`[plugins."<id>"] enabled=true`, file/inline manifest hooks), official
      plugin key/declaration hash/content fingerprint (verified byte-for-byte
      against official `app-server hooks/list`: deterministic fixture
      `sha256:f841fe...`/`sha256:dfd3f9...` and probe fixtures), legacy
      `.hook-trust` baseline migration, `trusted_content_hash`, plugin
      `PLUGIN_ROOT`/`CLAUDE_PLUGIN_ROOT`/`PLUGIN_DATA`/`CLAUDE_PLUGIN_DATA`
      env and `${PLUGIN_ROOT}` command expansion;
    - shadow transcript alignment: DSH relay `agent-message` prompts unwrapped
      to Codex payload, native `tool_search_call`/`tool_search_output` items
      mapped (tools array simplified to `[]`), completed response IDs retained
      per turn for `token_usage_record.response_id`, and `SubagentStart`
      `turn_id` fixed to the child's first-turn UUID matching its transcript
      `turn_context`;
    - new parity scenarios `hooks-toml-config`, `hooks-plugin-layer`, and
      `hooks-subagent` (SubagentStart/Stop parent/child shadow transcript
      parity with 0600 privacy, turn-id/transcript agreement, filtered
      response items, and `CHILD-OK`); hooks unit suite now 56/56, full unit
      suite 591/591 passing; the existing 16 hooks scenarios remain covered
      (19 total in `--scenario hooks`);
    - investigated host-only residuals: `Feature::RolloutBudget` and
      `Feature::AsyncCompaction` are both `under development`/default false;
      rollout budget requires shared host accounting of provider
      `codex_rollout_budget_units` + weighted hook units, developer
      `<rollout_budget>` reminders, turn admission, tool-start denial, and
      compaction/guardian gating (not expressible as a hooks bridge feature),
      and DSH's synchronous compaction pipeline does not emit background
      consolidation requests; both documented in `docs/PARITY.md`.

19. [x] **Round 6 shadow rollout initial context, plugin MCP env, config
    layers, and standalone compaction turn IDs** — implemented bundle-only
    from official source/probes, with unit tests and strict hooks parity:
    - Shadow rollout initial context now matches official Codex: `session_meta`,
      `task_started`, initial developer message with the exact
      `<skills_instructions>` / `<permissions instructions>` / `<tools>`
      deferred namespace parts, full `<environment_context>` user message,
      `world_state` snapshot (deterministic `WorldStateHash` fragment hashes
      verified against official probe values such as
      `collaboration_mode.instructions = dfd53114...`, permissions hash from
      `<permissions instructions>`, `host_skills.body`, environments, tools),
      `turn_context`, and `thread_settings_applied`. `hooks-transcript` now
      asserts exact equality of these initial fields/keys/order between official
      and DSH (only official model-catalog hashes are excluded).
    - DSH compaction checkpoint/summary events map to official `compacted`
      records (`message` from checkpoint/summary, `latest_token_usage_record`,
      official key set with optional fields null); compact-checkpoint user
      messages are no longer emitted as ordinary response items.
    - Plugin MCP hooks: `src/mcp-hook-client.js` spawns the readable Codex
      `[mcp_servers.*]` stdio server with config env plus
      `PLUGIN_ROOT`/`CLAUDE_PLUGIN_ROOT`/`PLUGIN_DATA`/`CLAUDE_PLUGIN_DATA`
      overlaid; host MCP tool execution remains the fallback. New parity
      scenario `hooks-plugin-mcp` verifies official's server call/config env,
      the identical model-visible hook context, and DSH's plugin env injection
      (official probe confirmed official Codex does not pass plugin handler env
      into MCP server processes and rejects `${PLUGIN_ROOT}` in MCP argument
      templates).
    - Config/trust layers: `sessionFlagsToml` / `sessionFlags` TOML hooks use
      official synthetic key/source `/<session-flags>/config.toml` and source
      `session_flags` (hash verified against official `hooks/list`
      `sha256:3d5c2b...`); `codexProfile` loads
      `$CODEX_HOME/<profile>.config.toml` as a user-profile layer with its
      `[hooks.state]` merged above base user state; `discoverHooks` now exposes
      `layers` with `enabled`/`disabledReason`/order, `hook.layerOrder`, and
      `hook.stateOrigins`; explicit `requirementsLayers` stacks compose hooks
      high-priority-first, apply scalar `allow_managed_hooks_only` precedence,
      and fail closed on conflicting active `managed_dir` (with warning).
      New parity scenarios `hooks-session-flags` (`-c hooks...` vs
      `sessionFlagsToml`) and `hooks-profile-config` (`--profile work` vs
      `codexProfile: "work"`, profile trusted hash without bypass) pass.
    - Standalone manual compaction now allocates one fresh UUID bound before
      PreCompact, passed to PreCompact/PostCompact hooks, used by the compaction
      model request (turn metadata + Pre/PostModelRequest hooks), and reflected
      as a synthetic shadow `turn_context`; multiple manual compactions retain
      ordered synthetic turn contexts. Added unit tests in
      `tests/compaction.test.js` and `tests/responses-transport.test.js`.
    - Test results: hooks unit suite 60/60, full unit suite 591/591 passing;
      hooks parity now has 22 scenarios (added `hooks-plugin-mcp`,
      `hooks-session-flags`, `hooks-profile-config`) with all prior scenarios
      kept strict.
    - Residuals documented in `docs/PARITY.md`: official
      `world_state.model_catalog`/`model_catalog_change` hashes are null in DSH
      shadow snapshots; optional `compacted` fields
      (`replacement_history`/metadata, `retained_context`, window IDs/number,
      `compaction_response_id`, `resume_metadata`) are null; shadow
      `agents_md` stays `{}`; cloud/enterprise/MDM requirements sources remain
      unreadable so multi-layer composition is options-driven; plugin MCP hooks
      whose servers are only configured in DSH host MCP rows fall back to the
      host tool connection without per-call plugin env; Interrupt remains
      unit-tested (no clean one-shot parity seam).

20. [x] **Round 7 shadow transcript completion (base instructions, world_state
    hashes/AGENTS.md, tool_search payload, compacted records, model switch,
    subagent shadow assertions)** — implemented from official source/probes:
    - `session_meta.base_instructions` now uses the official model instruction
      text (`classicInstructionsText(true)` / RLite model assets) with
      `provenance: {type:"model", model}` instead of an empty value or a DSH
      `system/message` override; official gpt-5.5 length 21459 verified.
    - `world_state.model_catalog` / `model_catalog_change` now match official
      default hashes (`ea1a55de2973a50e2e404222c5499c24df5591ed` /
      `1249afa31bb6ca3f3209d8debe2bd75f03e223a0`, rebuilt from
      `assets/model-profiles.json` without service tiers); `agents_md` follows
      official AGENTS.md discovery (`{directory,text}` or `{}`), with official
      initial grouping (first full snapshot excludes `agents_md`/`environments`;
      combined AGENTS.md+environment user message and `world_state` patch at
      the pre-model boundary). `hooks-transcript` and new
      `hooks-transcript-rich` (AGENTS.md + tool_search) pass strict initial
      fields/keys/order and full `tool_search_output.tools` namespace payload
      equality (shared `src/tool-search-output.js` builder).
    - DSH `compaction/{start,summary,end}` now emit complete official 11-field
      `compacted` records for manual, auto, and token-budget rollover:
      `replacement_history` + aligned metadata (retained_source/revision/order
      links), `retained_context`, `window_number`, deterministic window IDs,
      `compaction_response_id`, full `latest_token_usage_record`, and
      `resume_metadata`; summary compaction records the compaction summary
      assistant response item and token usage record, and compaction marker
      hooks are deduplicated (direct wrapper hooks no longer double-fire with
      the automatic marker listener). New parity scenarios
      `shadow-compaction-auto`, `shadow-compaction-manual`, and
      `shadow-compaction-token-budget` pass strict canonical compacted-record
      and PreCompact/PostCompact response-item assertions.
    - Model-switch shadow tracking uses DSH `model/selection` events: initial
      model/base instructions/world_state stay anchored to the initial turn
      across cold resume; per-turn `turn_context` carries `model` and
      `comp_hash`; RLite `world_state` uses the official `{model,instructions}`
      hash object plus `multi_agent_mode`/`multi_agent_usage_hint`, and model
      switches emit the official world_state patch. New parity scenario
      `shadow-model-switch-rlite` passes strict initial/patch world_state,
      final `turn_context` history, response items, and base-instruction
      provenance assertions across cold resume.
    - `hooks-subagent` shadow assertions were strengthened to compare
      parent/child base-instruction provenance/initial world_state
      model/catalog/agents_md alongside response items and turn IDs.
    - Residuals: RLite `world_state.top_level_tools` declaration hash map and
      RLite separate initial developer response items (model instructions/
      multi_agent_role/multi_agent_mode) are not materialized in shadow; custom
      official `model_catalog_json` instructions templates are not reflected;
      compaction response IDs are tracked in-process and can be absent after
      cold resume; official 0.179.0 has no top-level
      `compacted.context_window_id` (window identity is in
      `first/previous/window_id` and token-budget context messages); shadow
      remains schema/conversation-equivalent, not byte-identical.

21. [x] **Round 8 RLite initial items/top_level_tools, custom model_catalog_json,
    compaction response sidecar, token metadata, and additional compacted variants**
    — implemented from official 0.179.0 probes/source:
    - RLite initial transcript now materializes the official response items in
      order: `additional_tools` (digest `e1258cfb…`, functions/clock/
      collaboration namespaces), `model.base_instructions`, developer
      skills/permissions/tools (skills usage instructions gated by the model
      profile; gpt-6.2-sol 595-char body), `multi_agent_role` (2400),
      `multi_agent_mode` (271), environment context — with
      `internal_chat_message_metadata_passthrough` kinds/provenance; initial
      `world_state` includes `top_level_tools` with the exact 15 SHA-1
      declaration hashes (21 total keys). Shared `src/rlite-tools.js` now backs
      both transport request shaping and shadow materialization.
    - `src/model-catalog.js` reads official `model_catalog_json` from
      `$CODEX_HOME/config.toml` (relative/absolute, cached by mtime) or preset
      options, normalizes entries (instructions_template, comp_hash,
      multi_agent_version, skills flag, context window, picker metadata), and
      feeds `profileFor`, shadow `base_instructions`, catalog change hash, and
      transport base instructions. New strict scenario
      `shadow-model-switch-classic` passes (21299 template, catalog change
      `ac203c90…`, classic world_state/patch, model_switch item/metadata).
    - `compaction_response_id` (and `latest_token_usage_record.response_id`) is
      persisted atomically (0600 file, 0700 dir) under
      `hook_outputs/.state/compaction-response-ids/<session>.json`, outside the
      SessionEnd-cleaned session directory, and hydrated by cold-resumed
      processes. New strict scenario `shadow-compaction-post-turn` passes
      cold-resume response IDs and verifies post-turn compaction omits the
      summary assistant response item (unlike auto/manual/mid-turn).
    - Added message/item metadata passthrough for user/assistant/developer/
      model-switch/compaction summary/token-budget items; `token_count` now
      emits official `rate_limits` shape and `model_context_window`
      (profile contextWindow × 0.95); token-budget tool-output rollover emits
      `function_call_output` (`thread_hint`/namespace `agent`) with `turn_id`
      metadata in rollout and replacement history; token-budget notices are
      excluded from shadow response items. New strict scenarios
      `shadow-compaction-mid-turn`, `shadow-token-budget-auto-reset`, and
      `shadow-token-budget-tool-output-rollover` pass; hook unit suite now
      63 tests.
    - Residuals: official post-turn/mid-turn line-level `item_completed` events
      are not emitted by shadow; RLite cold-resume compaction
      `replacement_history` after classic→RLite / RLite→RLite model switches
      still uses the classic developer replacement shape; token-budget
      reminder/fallback notice scenarios have no official compacted record and
      remain covered by request-body parity rather than shadow compacted
      assertions; official 0.179.0 still has no top-level
      `compacted.context_window_id`.

22. [x] **Round 9 shadow residual convergence (resumed model-switch items,
    RLite compaction replacement history, item_completed rows, token-budget
    notices/context, compaction response-ID retries)** — implemented from
    official 0.179.0 cold-resume probes:
    - RLite resumed model switches now materialize the official SessionStart
      sequence (`thread_settings_applied`, `task_started`, separate developer
      items `model.instructions` 18288 / `multi_agent.role_instructions` 2160 /
      `multi_agent.mode_instructions` 271, `world_state` patch, `turn_context`);
      classic resumed `<model_switch>` also appears at SessionStart. The
      pending pre-model `codex-model-switch` message is suppressed when the
      synthetic items were already emitted, and classic/RLite model-switch
      strict scenarios compare per-snapshot line sequences, developer
      items/metadata, item_completed, and response items.
    - RLite cold-resume compaction (`shadow-compaction-comp-hash-change`
      classic→RLite and `shadow-compaction-model-downshift` RLite→RLite) builds
      the official developer replacement shape: legacy vs full RLite
      `additional_tools`, `model.base_instructions`, skills/permissions/tools
      using the session tools map, role/mode only for v2 sessions,
      environment, retained user and summary, with official history-sequence
      base and RLite post-compaction `world_state` (including
      `top_level_tools` and legacy `multi_agent_mode: {}`), and
      `latest_token_usage_record.model` following the active compaction model.
      Both scenarios pass strict compacted-record comparison.
    - Shadow now emits official line-level `item_completed` rows: UserMessage
      after user messages, AgentMessage before assistant text items,
      CommandExecution parsed from exec tool output (command/cwd/parsed_cmd/
      exit_code/aggregated_output/source/duration), and ContextCompaction after
      compaction context (including token-budget rollovers); item
      payloads/order are compared in strict scenarios, including post-turn and
      mid-turn transcripts.
    - Token-budget context/notice alignment: `world_state.context_window`
      (`/root`), initial `function_call_output` (`thread_hint`/agent) synthesis
      for `context_window_as_tool_output`, repeated environment_context
      suppression after compaction, reminder/fallback developer notices with
      `token_budget.reminder`/`compaction.auto_fallback_prompt` kinds relocated
      to the prior turn end in final transcripts, and `shadow-token-budget-
      fallback-reminder` strict verifier (no compacted record; initial/final
      line-for-line, intermediate stable fields; notice timing remains a
      documented cold-resume residual).
    - Compaction response IDs: transport records at most one ID/window advance
      per stream even when both `response.completed` and `response.done`/`[DONE]`
      arrive; sidecar writes use temp+rename atomic replacement, retain index
      alignment across multiple cold resumes, and recover from malformed files.
      Added unit tests for multi-compaction/corruption sidecar behavior,
      token-budget initial context, and duplicate completion events (unit suite
      667 tests). Hook parity suite now 35 strict scenarios including the three
      new Round 9 scenarios.
    - Residuals: token_count row placement during compaction/tool-result
      streams still differs; token-budget reminder/fallback notices appear only
      after DSH's next pre-step, so intermediate cold-resume snapshots lack
      notices that final rebuilt transcripts match; manual warm-followup final
      hook snapshot event differs (official SessionStart vs DSH SessionEnd) while
      compacted records/PostCompact items match; official 0.179.0 still has no
      top-level `compacted.context_window_id`.
23. [x] **Account-proxy timezone injection and per-subagent proxy assignment**
    — subscription bindings now resolve the `<environment_context>` timezone
    (and matching `current_date`, plus hook shadow context) from the active
    account proxy's exit location instead of a hardcoded zone. Proxy
    candidates follow the native account-proxy store order (env override →
    account primary/backup → plugin default → legacy dedicated file). Each
    subagent spawned by `spawn_agent` receives its own proxy assignment from
    that candidate rotation (main sessions use candidate 0; children use
    successive candidates, persisted under
    `$DSH_HOME/state/codex-replica/subagent-proxies.json` and matched across
    aliases/restarts), and its model requests and environment timezone use the
    assigned proxy. Proxy timezones are looked up through the proxy itself
    (`ipwho.is` with `api.ip.sb` fallback), cached per proxy URL in memory and
    a hashed disk cache under `$DSH_HOME/state/codex-replica/proxy-timezones.json`,
    with stale-cache/host fallback. `environmentTimezone` accepts a static
    override or `auto`; API-key bindings keep host timezone. Added unit tests
    for candidate precedence, subagent rotation/aliases, cached lookup/stale
    fallback, and per-subagent proxy timezone selection (unit suite 683 tests).
24. [x] **Round 10 multi-agent config surface (spawn schema, roles, service
    tier)** — Codex Replica now reads the config.toml subset that shapes
    multi-agent spawn: `[features.multi_agent_v2]` (`hide_spawn_agent_metadata`,
    `expose_spawn_agent_model_overrides`, `expose_spawn_agent_service_tier`,
    `expose_spawn_agent_environment_ids`) and `[agents.<role>]`
    (`description`, `config_file`, `nickname_candidates`), plus role config
    files (`model`, `model_reasoning_effort`, `service_tier`,
    `developer_instructions` parsed). The RLite V2 `spawn_agent` function tool
    and classic V1 spawn tool schema now dynamically mirror official
    `create_spawn_agent_tool_v2`/`v1` (agent_type description with user +
    built-in `default`/`explorer`/`worker` roles and locked model/effort notes,
    environment_ids, service_tier, model-override removal, V1 metadata hiding).
    `spawn_agent` validates `environment_ids is disabled`, `unknown
    agent_type`, unavailable role config files, V1 full-history fork role
    overrides, and exposed service-tier availability; role model/effort and
    service tier overrides propagate to the child (including the child request
    `service_tier` field in official key order and hidden/visible nickname
    results). Added 4 parity scenarios (`classic-multiagent-config-schema`,
    `rlite-multiagent-config-schema`, `rlite-multiagent-config-role`,
    `rlite-multiagent-config-errors`) and unit tests (suite 689). Residuals:
    role `developer_instructions`, feature/skills restrictions, nickname
    candidates, enabled `environment_ids` execution filtering, and other
    `[features.multi_agent_v2]` values beyond the documented flags.
25. [x] **Round 11 multi-agent role instructions and V2 config flags** —
    Role config `developer_instructions` now enter the child's combined
    skills/permissions developer message ahead of the skills block, and
    `subagent_developer_instructions` provide the fallback when a role has no
    developer instructions. Configured `root_agent_usage_hint_text`,
    `subagent_usage_hint_text`, and `multi_agent_mode_hint_text` replace the
    wrapped role/mode developer blocks in requests and shadow context.
    `[features.multi_agent_v2]` wait timeout values now drive the V2
    `wait_agent` schema parameter description and runtime default/min/max
    clamping; `wait_agent_enabled = false` removes `wait_agent`;
    `expose_spawn_agent_model_overrides = false` removes `list_agent_models`
    plus the model-override fork wording; `max_concurrent_threads_per_session`
    updates the role text concurrency slot count. Added parity scenarios
    `rlite-multiagent-config-hints`,
    `rlite-multiagent-config-wait-timeout`, and
    `rlite-multiagent-config-wait-disabled` (the last also covering slot count,
    model-override removal, and wait-disabled role text); extended
    `rlite-multiagent-config-role` with role developer instructions (unit suite
    691 tests).
26. [x] **Round 12 role feature restrictions and spawn usage hint** — Role
    config `features.shell_tool = false` now filters `exec_command` and
    `write_stdin` from child requests (classic top-level tools and the RLite
    Code Mode nested-tool catalog/sections), with role feature flags stored
    per spawned child session. `[features.multi_agent_v2] usage_hint_text`
    appends the configured hint to the V2 `spawn_agent` description using the
    official leading-whitespace/newline format. Extended
    `rlite-multiagent-config-role` with role shell-tool restriction and
    `rlite-multiagent-config-hints` with `usage_hint_text`; verified classic
    V1 wait timeout schema keeps its fixed defaults even when V2 wait timeout
    config is present. Added unit tests for role feature propagation and
    Code Mode section stripping (unit suite 693 tests).
27. [x] **Round 13 role skills instructions, direct-message hiding, and tool
    namespace** — Role config `skills.include_instructions = false` now
    suppresses the child `<skills_instructions>` block while keeping role
    developer instructions and permissions; role skill config entries and
    bundled flags are parsed into spawned child settings. Multi-agent V2
    `disable_direct_message = true` removes `send_message`/`followup_task`
    from the RLite collaboration tool list. `tool_namespace` renames the RLite
    collaboration namespace in `additional_tools` (role text matches official
    under the custom namespace in the new parity scenario). Extended
    `rlite-multiagent-config-role` with skills.include_instructions and
    `rlite-multiagent-config-wait-disabled` with disable_direct_message; added
    `rlite-multiagent-config-namespace` parity scenario and unit tests (suite
    694 tests). Remaining: execution-environment
    filtering when environment_ids is enabled.
28. [x] **Round 14 custom namespace replay and role skill catalog filtering** —
    Custom `tool_namespace` tool calls now have a parity scenario
    (`rlite-multiagent-config-namespace-call`) proving the request/response
    history replays under the configured namespace. Role `skills.config`
    disable-by-name entries and `skills.bundled.enabled = false` now filter
    host/DSH skill catalog rows and system skill roots in child requests; the
    new `rlite-multiagent-config-role-skills` scenario covers both while the
    root keeps the full catalog. Added a skills-instructions unit test (suite
    695 tests). Remaining: role skill path selectors, execution-environment
    filtering when environment_ids is enabled.
29. [x] **Round 15 explicit service tier emission and full-history fork role
    instructions** — Fixed a Round 10 regression where `spawn_agent`'s
    `service_tier` was computed into `requestFields` but dropped when the
    final response body was assembled; explicit tiers now appear after
    `stream` in the official key position, and role config `service_tier`
    no longer leaks into requests without an explicit spawn argument (matching
    official). Full-history forks now inherit the parent request prefix
    verbatim (including the parent's original `additional_tools` item) instead
    of rebuilding child initial context, and role `developer_instructions` are
    emitted as a separate developer message after the child preface and before
    the subagent role hint. Extended `rlite-multiagent-config-role` with an
    explicit `service_tier` argument and added
    `rlite-multiagent-config-role-fork-all`; added a top-level service tier
    body unit test (suite 696 tests). Remaining: role feature/skill
    restrictions with full-history forks (incremental tools/skills update
    messages), role skill path selectors, environment filtering.
30. [x] **Round 16 full-history fork role restrictions** — Full-history forks
    with role feature/skill restrictions now match official incremental
    updates: changed tool declarations emit the official incremental-tools
    update developer message followed by a delta `additional_tools` item
    containing only changed namespace/tool entries; the removed-tools message
    then follows; role `skills.include_instructions = false` emits the two
    official Host skills/Skills update blocks, while role `skills.config`
    name-disables and `skills.bundled.enabled = false` emit the full filtered
    skills catalog; both skills forms are merged into the child mode-hint
    developer message before the NEW_TASK agent message. Added parity
    scenarios `rlite-multiagent-config-role-fork-all-restricted` and
    `rlite-multiagent-config-role-fork-all-skills`; fork-all role and existing
    fork-none/multiagent scenarios remain green (unit suite 696 tests).
    Remaining: role skill path selectors, nickname candidates, environment
    filtering with environment_ids, queue-only cold send_message.
31. [x] **Round 18 classic V1 usage hint, preserve_fork_prefix, and role skill
    path selectors** — Classic V1 `spawn_agent` descriptions now apply
    `[features.multi_agent_v2] usage_hint_text` by replacing the long guidance
    suffix with the configured hint (official whitespace preserved). Full-history
    forks honor `preserve_fork_prefix = false`: inherited parent
    role/mode blocks, the interrupted spawn call/output, and the child preface
    are omitted while context baselines, environment, user prompt, child role
    instructions, subagent role hint, removed-tools notice, and mode hint remain
    (verified with and without role restrictions via new parity scenarios
    `rlite-multiagent-config-role-fork-all-no-preserve` and
    `rlite-multiagent-config-role-fork-all-restricted-no-preserve`). Role
    `skills.config` path selectors (`{ path = "...", enabled = false }`) now
    filter catalog rows by canonical skill path and are covered by the skills
    instructions unit test. Extended `classic-multiagent-config-schema` with
    `usage_hint_text` (unit suite 696 tests). Parity harnesses now derive the
    pinned `TZ` from `/etc/localtime` (fallback env/Intl) so official Codex and
    DSH stay aligned after host timezone changes. Remaining: nickname candidates,
    environment filtering with environment_ids, queue-only cold send_message.
32. [x] **Round 19 native `openai-codex` subscription timezone default** —
    Selecting the native `openai-codex` provider from `dsh-codex-subscription`
    directly (instead of the `codex-replica-subscription` bridge binding) left
    `getConfiguredEnvironmentTimezone` undefined, so `<environment_context>`
    fell back to the host timezone cached by the long-running dsh-web process
    (e.g. `Asia/Shanghai`) instead of the account proxy's geography. The native
    provider now defaults to `auto` in `getConfiguredEnvironmentTimezone`, so
    both direct and bridged subscription sessions resolve the proxy timezone
    (with explicit IANA overrides still winning and API-key bindings keeping
    host timezone). Added `tests/native-subscription-timezone.test.js`
    reproducing the cached host-timezone fallback (unit suite 697 tests).
    Remaining: environment filtering with environment_ids, queue-only cold
    send_message.
33. [x] **Round 20 role nickname candidates and official AGENT_NAMES pool** —
    `spawn_agent` now reserves model-visible nicknames like official Codex
    0.179: role `[agents.<name>] nickname_candidates` override the bundled
    101-name `assets/agent/agent_names.txt` pool, used names are retried
    without replacement until exhaustion, and pool resets apply the official
    `"Name the Nth"` ordinal suffix (`src/agent-nicknames.js`). The
    `rlite-multiagent-config-role` scenario now sets a single role candidate
    (`nickname_candidates = ["Atlas"]`) and the parity canonicalizer preserves
    nicknames only for `preserveNickname` scenarios, so the spawn result is
    compared strictly (`Atlas`) instead of masked. Added nickname helper and
    spawn unit tests (unit suite 701 tests); role, classic/rlite multi-agent,
    resume, and config-error parity scenarios pass. Remaining: environment
    filtering with environment_ids, queue-only cold send_message.
34. [x] **Round 21 environment_context `<subagents>` block and multi-agent
    follow-up parity** — The shared subagent path registry now carries each
    child's nickname/reference, and environment context renders direct
    children like official Codex: V2 uses sorted/deduped
    `<agent name="/root/..." />` lines (8-agent/1024-byte budget) while V1
    uses legacy `- <reference>: <nickname>` lines. The block is attached to
    initial, full, and diff environment contexts when emitted, but subagent-only
    changes do not trigger an environment diff and are excluded from the
    fingerprint, matching official `turn_context_values_changed`. Added
    `tests/subagent-environment.test.js` covering V2/V1 rendering and diff
    trigger behavior (unit suite 704 tests). Added the
    `rlite-multiagent-followup` parity scenario (with `followupRequestFrom`
    history normalization and probe-time history mapping) verifying a
    multi-turn parent/child flow. Remaining: environment filtering with
    environment_ids, queue-only cold send_message.
35. [x] **Round 22 MultiAgentV2 environment_ids filtering** — `spawn_agent`
    now validates explicit `environment_ids` against the ready local
    environment (`local`), returning the official
    `unknown turn environment id \`<id>\`` error for unknown IDs and rejecting
    non-array values. Empty grants propagate through spawned settings and the
    shared subagent path registry to descendants. Children with an empty grant
    render official no-environment contexts: full-history fork children append
    a no-root permissions developer message plus the
    `<environments><environment id="local" status="unavailable" /></environments>`
    context before role/mode/task blocks; non-fork children render only
    current_date/timezone and use the no-workspace-root permission text in their
    base developer block. Added unit tests (suite 706 tests) and parity
    scenarios `rlite-multiagent-environment-ids` (invalid grant),
    `rlite-multiagent-environment-ids-empty` (full-history fork), and
    `rlite-multiagent-environment-ids-none-fork`; all pass along with role and
    followup scenarios. Remaining: queue-only cold send_message.
36. [x] **Round 23 queue-only cold send_message and durable subagent paths** —
    V2 `send_message` now cold-loads an unloaded target through public
    `agents.resume` semantics (with the persisted canonical task path) and
    queues the message with `next-step`/no-turn delivery, leaving the target
    listed as `pending_init` like official Codex; `followup_task` clears that
    state when it wakes the target. The shared subagent path registry now
    persists to `$DSH_HOME/state/codex-replica/subagent-paths.json` and keeps
    root entries across cold resume, so replayed V2 `FINAL_ANSWER` sender paths
    and post-resume target resolution use `/root/...` names instead of raw
    session ids. Added the `rlite-multiagent-cold-send` parity scenario
    (spawn/wait in one process, cold-resume root, queue-only send_message,
    list_agents) and a cold-load unit test (suite 707 tests); mock E2E remains
    green. Remaining: full parity rerun for final strict-diff evidence.
37. [x] **Round 24 V1 child self-subagent regression fix and full parity
    verification** — The new `<subagents>` environment block incorrectly
    listed a V1 child (or its siblings) under the root path because V1 has no
    task paths; V1 child agents now render no legacy subagent list (matching
    `agent_max_depth=1`) and self/sibling aliases are excluded. Full parity
    rerun completed: 136/136 scenarios pass (135 in the parallel run, and the
    `hooks` scenario passed on sequential rerun; its parallel failure was a
    shared transcript-log JSON race, not a protocol diff). Unit suite 707
    tests pass, mock E2E 4/4 pass. All known model-visible parity residuals are
    closed; only the documented host-change-only residuals remain.
38. [x] **UI verification and settings-page polish** — Tested the plugin UI in
    an isolated DSH Web 0.3.0-rc.3 instance (separate `DSH_HOME`, mock gateway)
    in Chinese and English, light and dark themes, at 1280 px and 390 px:
    Settings → Codex Replica and the Plugins-page configuration entry both
    render; load/edit/add/remove, source auto-fill, validation errors,
    Discard, Save (configEditor persistence plus reload), and a post-save
    model request all work with no console errors. The settings section now
    uses host-aligned typography/borderless module cards, a sticky footer with
    Discard before Save, hover/focus-visible/disabled control states, labelled
    field/card/group semantics, binding-specific Remove names, and localized
    per-field validation errors (focus moves to the invalid field). English
    shaping labels follow sentence case, zh discard reads 放弃修改, and the
    provider-id hint no longer says “新”. Unit suite 708 tests pass; mock E2E
    4/4 pass.
39. [x] **Live Host HMR stale-namespace recovery** — A long-lived `dsh-web`
    process started before `multi-agent-config.js` gained
    `applyRoleTextConfig` kept the older cached namespace. After HMR
    re-imported `responses-transport.js`, the bridge row failed to link
    (`does not provide an export named 'applyRoleTextConfig'`), showed 未运行,
    and made `/api/codex-replica/bridge` return 404 in the live UI.
    `responses-transport.js` and `shadow-context.js` now use HMR-safe namespace
    imports with an identity fallback for older cached namespaces (matching
    the existing `exec-sessions` pattern); recomposing the live profile
    restored the bridge row to `active` and the live settings API/UI to 200
    without restarting `dsh-web`. Unit suite 708 tests pass; mock E2E 4/4
    pass.
40. [x] **Model-specific DSH system prompt via prompt variable** — The Codex
    preset's complete persona prefix now resolves `{{codex_instructions}}`
    through DSH's `systemPrompt.variable` API, driven by the step's
    `AssembleContext.modelSelection`. Classic `gpt-5.5` gets the pinned GPT-5.5
    base prompt, while GPT-6/Responses Lite models (for example `gpt-6-luna`)
    get the pinned per-model GPT-6 prompt; custom model-catalog instruction
    templates still take precedence. This fixes the DSH session
    `system/message` for native `openai-codex`/stock provider routes, which
    previously always carried the GPT-5.5 prompt even when a GPT-6 model was
    selected. Verified in an isolated SDK run (`gpt-6-luna` system prompt starts
    `You are Codex, an agent based on GPT-6.`, `gpt-5.5` stays GPT-5.5);
    unit suite 709 tests pass, mock E2E 4/4 pass, and
    `model-switch-rlite`/`model-switch-classic`/`rlite-yield` parity scenarios
    pass.
41. [x] **Real live-instance verification and dedicated prompt row** — After
    HMR applied the new persona template, the long-running live `dsh-web`
    process still had the old cached main preset module and failed assembly
    with `unknown prompt variable "{{codex_instructions}}"`.
    Variable registration now lives in a dedicated preset row module,
    `@local/dsh-codex-replica/prompt-instructions`
    (`src/prompt-instructions-entry.js`, export `./prompt-instructions`), so a
    recomposition can load it as a fresh module specifier without evicting the
    main bundle. Live recomposition was triggered and a real DSH Web session
    (`preset=codex`, native `openai-codex/gpt-6-luna`, cwd `/home/dsh/codex`)
    was created and sent "hi"; its durable `system/message` starts
    `You are Codex, an agent based on GPT-6.` and the model replied normally.
    The temporary live session was deleted afterward. Unit suite 710 tests
    pass; mock E2E 4/4 pass.
42. [x] **Preset default proxy timezone and live timezone verification** —
    The preset's `codex-replica` row now defaults
    `environmentTimezone: auto`, so `<timezone>`/`<current_date>` resolve from
    the subscription account proxy (including on a long-lived Host still
    holding older cached context modules). Verified in the real live
    `dsh-web` instance by creating a Codex Replica + native
    `openai-codex/gpt-6-luna` session: its durable
    `<environment_context>` carried `<current_date>2026-12-21</current_date>`
    and `<timezone>America/Los_Angeles</timezone>` (US05 proxy), matching the
    prior GPT-6 system prompt fix. The temporary live session was deleted
    afterward. Unit suite 711 tests pass; mock E2E 4/4 pass.
43. [x] **Align proxy geography with the active subscription account proxy** —
    Auto environment timezone now resolves only for subscription routes:
    native `openai-codex` follows the active `codex-subscription/accounts`
    vault account and its candidate order (primary → backup, no subagent proxy
    rotation), bridge subscription transport keeps the actual selected
    session/subagent proxy, and API-key/stock providers stay on host time.
    Removed cross-provider resolved-timezone fallback. The internal
    `proxy-timezones.json` cache now records exit IP/countryCode/region/city/
    source alongside timezone/checkedAt (old `{timezone, checkedAt}` entries
    remain readable); model-visible `environment_context` still contains only
    `<timezone>` and derived `<current_date>`. Unit suite 714 tests pass, mock
    E2E 4/4 pass, and live-instance verification was repeated afterward.
44. [x] **Runtime parity repair wave (secondary-verification net P1/P2)** —
    Implemented the approved repair plan across model profiles, context, tools,
    and transport:
    - model assets resolve by matched slug (prefix/namespace); official
      synthetic profile/prompt for unknown slugs; per-model
      `experimental_supported_tools` / `multi_agent_version` / default V2 roles /
      `multi_agent_reasoning_effort` / persistent instructions+budget extracted
      into assets and consumed by RLite and classic paths; V1 RLite
      `multi_agent_v1` surface; persistent/ultra wire mapping
      (`persistent→disabled`, `ultra→xhigh/max`) and `<persistent_mode>` /
      deadline world-state; custom model catalog options delivered through
      transport/context/shadow/prompt row.
    - context runtime: real DSH `AgentModel` model extraction so V2
      `<subagents>` renders; rootId-scoped subagent paths; shadow `<subagents>`
      and unavailable/no-env environment; AGENTS project separation + global
      `$CODEX_HOME/AGENTS(.override).md`; per-step world-state refresh and
      cold-resume diff; manual token-budget reset proxy timezone; hook shadow
      async timezone; effort-only `<multi_agent_mode>` update; SessionStart
      source queue (`compact`/`fork`/`clear`) and role `agent_type` in hooks;
      official additional-writable-root metadata ordering; bridge-only
      `<codex_skills_catalog>` catalog injection.
    - tools/loop: official MCP JSON-schema sanitize (const→enum, empty
      properties, $defs, compression, namespace duplicate-key fix);
      `[agents].enabled`/`features.multi_agent`/`multi_agent_v2` and
      `default_subagent_model`/effort; official parallel-safe tool set; goal
      `budgetLimited` cold recovery + `[goals].max_goal_token_budget`; V1
      wait_agent UUID validation; request_user_input error ordering; view_image
      modality/detail; expose_spawn_agent_service_tier/service_tier_enabled.
    - protocol: subscription `x-codex-routing-hint` and same-turn
      `x-codex-turn-state` replay, HTTP `OpenAI-Beta` removed; interrupted
      incomplete as normal completion; 8096-byte turn metadata bounding and
      SanitizedGitUrl SCP/helper handling; mid-conversation system updates no
      longer dropped; parity harness profile-driven effort and single-source
      update-plan config.
    Verification: unit suite 789 pass; mock E2E 4/4 pass; official parity
    passes for gpt-5.5, gpt-6.3-astra, gpt-6-astra, gpt-5.6-sol, gpt-5.6-luna,
    openai-codex/gpt-6-luna, unknown-model-xyz, update-plan, hooks-context,
    model-switch-classic/rlite. Live `dsh-web` restarted at 04:13 PST with
    current working tree; a real post-restart bridge session
    (`provider=codex-replica-subscription`, `gpt-6-luna`) verified the GPT-6
    system prompt (17,792 chars), `America/Los_Angeles` environment_context,
    and a normal assistant reply. The temporary session was cleaned afterward.
45. [x] **Full official parity audit and residual fixes** — Ran all 184
    commands from the `test:parity*` script matrix against official Codex
    0.179.0 (137 main parity + 47 MCP parity). Three real mismatches were found
    and fixed: (a) goal budget steering now tracks the durable
    `codex-goal-budget` notice per goal instead of using the reconstructed
    budgetLimited marker as the injection guard (cold-reconstructed goals still
    emit the `<codex_internal_context source="goal">` budget_limit steering
    fragment once); (b) restored official workspace permission ordering — all
    workspace-root write grants (primary + additional roots), then
    `:slash_tmp`/`:tmpdir`, then protected metadata reads in name-major order
    across workspace roots; (c) Code Mode
    TS declarations no longer apply MCP root `properties:{}` insertion to
    recursive schema nodes, preserving `anyOf` unions and `unknown` fields.
    Review/hooks long scenarios were rerun with an extended timeout and pass;
    `hooks-subagent` also passed repeatedly in isolation. Final verification:
    unit suite 790 pass, mock E2E 4/4, full parity matrix 184/184 (including
    review and hooks).
46. [x] **Strict Codex 0.179 parity wave** — Implemented remaining
    default-on model-visible/enforcement gaps while keeping subscription quota
    auth/vault/proxy/model-catalog reuse:
    - `resolveModel` now preserves the complete official reasoning effort list
      including `ultra` and `persistent`; persistent turns renew their deadline
      after `refresh_interval_seconds` and reconstruct the durable turn/start
      anchor on cold resume.
    - Added the official `image_gen__imagegen` tool (classic namespace and
      Code Mode `generatedImage()`), with exact official descriptions/schema
      (including GIF when `image_generation_animation` is enabled), ChatGPT
      Images generation/edit requests through the subscription proxy,
      `$CODEX_HOME/generated_images` artifacts, 32 MiB limits, and high-detail
      image + output-hint replay. Tool-root admission limits it to
      subscription-backed image-capable routes.
    - `write_stdin` now requests approval for elevated terminals or changed
      terminal policies using official bypass/drift reasons and the official
      PermissionRequest payload; `apply_patch` requests approval for writes
      outside writable roots while preserving protected-metadata denial.
    - Hook turn ids are time-ordered UUIDv7 values derived from durable
      `turn/start` timestamps (stable across resume), and the bundled preset
      defaults `hooksBypassTrust: false` (official default-deny).
    - Resumed child agents stay tracked across DSH `agent/disposed` and release
      their session-event listener on close/plugin dispose.
    - Review/known residuals retained: DSH host-only background compaction,
      Guardian checkpoints, network confinement, token-budget rollover
      no-summary snapshot ordering/notice timing, and upstream default-off
      experimental features.
    Verification: unit suite 824 pass, mock E2E 4/4; full parity matrix
    unchanged at 184/184 plus new strict unit/integration coverage.
47. [x] **Experimental feature feasibility ruling (continued strict wave)** —
    Re-audited every upstream default-disabled feature against the bundle
    boundary. The bundle keeps the default-off gpt-5.5 shape unchanged:
    - `TokenBudget` remains implemented behind explicit config (already covered
      by token-budget unit/parity tests); no default change.
    - `CurrentTimeReminder` (under development), `RequestPermissionsTool`
      (client permission-grant protocol), `RolloutBudget` (shared host account),
      `ContextManagement`, `AsyncCompaction` (host background sampler),
      `MemoryTool`, notes/history extensions, and `SuppressModelChangeAnnouncements`
      are not faked in the bundle: they require host clocks/config, stateful
      app-server/client grant protocols, shared budget accounting, background
      sampling, or host storage that DSH does not expose. Implementing only the
      model-visible fragment without those state machines would diverge from
      official behavior once enabled, so they remain documented host-gated
      residuals.
    - `Apps`/plugins remain default-on but emit nothing unless configured; DSH
      has no Codex apps/plugins source to mirror, and default golden requests
      carry no apps/plugins sections.
    - Added default-off assertions through the existing baseline parity and
      request-permission/tool gating tests; no new fake experimental tool was
      registered.
48. [x] **Subscription active-account switch hardening (continued strict
    wave)** — `resolveSubscriptionProxyPlan` now resolves the current active
    vault account before a session's remembered account id, so switching the
    active account in `dsh-codex-subscription` immediately routes the next
    auth refresh/proxy selection and model/imagegen request through the new
    account's proxy candidates. Added regression coverage for active-vault
    credential switching, stale session-cache proxy precedence, end-to-end
    `streamResponses` header/token switching, and per-call imagegen auth/proxy
    resolution. The transport now carries the vault account id separately
    from the OpenAI JWT `chatgpt-account-id` (`auth.vaultAccountId`) when
    selecting account proxies and populating the session cache, and an
    explicit/proxy-id namespace miss falls back to the active vault account
    entry instead of silently using the default proxy.

## Strict preset boundary and proxy-timezone consistency (2026-12-23)

- Codex Replica preset runs as a DSH scoped overlay on the shared host; the
  bundle does not modify DSH or the profile, so strict model-visible isolation
  is enforced at public extension points: tool-root allowlist, persona complete
  prompt with runtime-context suppression, pre-step source allowlist, and a
  second source filter in the Responses transport. Subscription-native
  model-facing tools are limited to the exact `CONFIGURED_DSH_PLUGIN_TOOLS`
  allowlist (`codex_subscription_preferences`, `codex_image_generate` while the
  official image tool is not admitted, connectors, sketch); voice, Skydive, and
  worktree tools remain hidden unless explicitly opted in. Required plugin
  runtime context (`dsh-codex-subscription:persistent`, `timeline:state` /
  `timeline:maintenance`) is preserved; unrelated host/plugin request-side
  context is dropped.
  Pre-step filtering drops DSH `runtime-context` and unrelated host injections
  while preserving explicit user actions (`user-question-reply`,
  `session-reference`, `plugin-reference`, `skill-invocation`); normal bridge
  turns and explicit legacy forwarding repeat source filtering (forwarding
  requires an explicit `upstreamProvider`; there is no implicit `wbcn` fallback).
  Auxiliary requests omit executable tools and keep their task messages:
  auto-review drops runtime-context messages and fact envelopes;
  timeline-report drops runtime-context messages, strips tool-registry
  tool-add/remove schema blocks (dropping messages left empty), and converts
  host tool-call/tool-result evidence (including error, non-text and mixed
  assistant blocks) into ordered, clearly delimited
  `<tool_evidence untrusted="true">` JSON text. Tool names/arguments, linked
  result names/call ids/error flags and text are preserved, binary image/file
  payloads are reduced to metadata, and conversion is idempotent; session-title
  and auto-review are not report-converted.
- `resolveModel` / `listModels` share model-catalog normalization: known
  official models take reasoning efforts/order/defaults and request capability
  fields where defined from the effective profile, while upstream
  `openai-codex` supplies availability, display names, and host update
  policies. Synthetic/unknown models keep upstream selectable levels as
  documented. Sparse custom overrides of shipped models inherit omitted fields
  (including nested multi-agent role/mode/hint and capabilities); invalid
  nonpositive or fractional context windows are ignored; standalone custom
  entries default `supportsImageDetailOriginal` to false unless explicitly set;
  duplicate reasoning levels collapse to the first entry. An explicit effort
  list replaces both the selectable levels and its default, and a default absent
  from the selectable levels yields no effective default; an omitted list
  inherits. Empty lists expose no levels/default and DSH rejects explicit or
  previously saved efforts before dispatch. Wire requests omit `effort` when
  neither a turn choice nor catalog default exists (Lite still sends
  `context: "all_turns"`), and a supported binding `reasoningEffort` may
  override the profile default. Auxiliary requests use the official known-model
  effort wire mapping without inventing defaults; compaction drops a stale
  session/header effort unsupported by the effective catalog and falls back
  only to a valid catalog default; unknown models keep requested efforts.
  Review model lookup and effort adjustment use the effective catalog
  (including custom Lite entries and sparse overrides) while unmatched review
  models stay synthetic. The effective catalog is snapshotted before admission
  and shared across prepared calls/hook shadow, so later disk or preset changes
  affect only subsequent calls; a binding `modelCatalogJson` overrides the
  preset catalog.
- A corrupted or structurally invalid `account-proxies.json` fails closed with
  `No proxy available: ...`; validation mirrors the 3.6.2 parser (`version: 1`,
  every account entry, `defaultProxy`), and a missing state file still permits
  legacy proxy fallback. The auth/refresh stage checks the same plan error
  before any refresh request and uses the selected `plan.proxy` for subagents.
  Proxy plans pin the selected account across credential and refresh reads
  (`plan.accountId` checked as the expected vault account; `null` means an
  explicitly absent account). If the active vault account changes after
  planning, resolution fails before any refresh request or dispatch with an
  account-changed error that contains no proxy URLs or tokens. An explicitly
  chosen account never falls back to another active account's proxy entries,
  and invalid persisted subagent proxy indices are ignored.
  `isSubagentHeader` unifies origin/parentSession/delegationDepth checks for
  proxy selection across context, shadow transcript, transport, and image
  generation; model-facing subagent classification deliberately keeps its
  stricter origin/delegationDepth rule so user side/rewind forks with
  `parentSession` are not misclassified.
- Bridge session timezone cache tracks `{ timezone, proxy }`; when the selected
  proxy changes after account/proxy updates, the next pre-step and shadow
  resolution refresh the zone (or fall back to the host zone when the new proxy
  cannot be resolved) and emit one `<environment_context>` diff. On failed
  resolution for a selected subscription proxy, only cached data stored for
  that same normalized proxy URL is reused; otherwise resolution uses the host
  zone. A cached zone from another proxy, session, sibling/parent agent, or
  provider is never reused, so warm and cold processes agree. Known
  non-subscription routes use their static override or host time; existing
  unknown-provider recovery is unchanged. The
  internal proxy cache keeps `exitIp`/country/region/city metadata but only
  official `<timezone>` / `<current_date>` fields are model-visible. Native
  `openai-codex` route keeps non-rotating candidate order as best-effort because
  Replica does not own that route's egress, and native resolution clears any
  stale bridge proxy binding from the session cache. Request-level proxy
  candidate failover is implemented for pre-response transport/CONNECT/TLS
  errors only; proxy cooldown and automatic account switching remain out of
  scope.
- Public package defaults: the generated and distributed patch ship only the
  standard subscription binding `codex-replica-subscription` (upstream
  `openai-codex`, auth `subscription`, ChatGPT backend default). No preloaded
  WorkBuddy/API-key binding, proprietary gateway URL, or implicit key-reference
  name is bundled, and `client.js` carries no implicit gateway/key values.
  API-key bindings and dispatch require an explicit upstream provider, base URL,
  and `apiKeyEnv` credential reference; existing explicit gateway bindings
  remain valid. The settings UI shows subscription account status only while
  an enabled subscription binding exists; API-only users can add a blank
  API-key binding (`Add binding`) and disable the subscription binding without
  signing in.
  Preset `hooks: false` or `hooksEnabled: false` disables the hook bridge;
  entry-level trust bypass happens only for literal `hooksBypassTrust: true`
  (the explicit `CODEX_REPLICA_BYPASS_HOOK_TRUST=1` environment opt-in remains),
  otherwise matching trusted-hash state is required. The distributed preset
  keeps `enableExecTool: true` and `hooksBypassTrust: false`. Persisted bindings
  drop internal `__`-prefixed transport fields, and npm staging excludes
  `docs/superpowers` and `.superpowers`.

Focused suites added in this wave: `tests/catalog-integrity.test.js`,
`tests/account-egress.test.js`, `tests/timezone-fallback.test.js`,
`tests/auxiliary-evidence.test.js`, `tests/public-defaults.test.js`, and
`tests/request-lifetime.test.js`.

## Host-change-only residuals (not required for model-perceived correctness)

- Goal durable `budget_limited` phase/UI enum (model-facing responses are
  simulated in bundle).
- Original absolute path in user image `<image path="...">` when no sidecar
  metadata exists (DSH attachment ref stores only display metadata; the bundle
  sidecar recovers raw names passed through its admission wrapper, but browser
  uploads expose only basenames and pre-existing refs/other admission paths
  cannot recover paths).
- `close_agent` dispose-by-id after plugin reload / for unregistered live
  children (plugin-tracked handles are disposed recursively).
- DSH `request_user_input` UI projection (protocol/response shape aligned).
- Filtering DSH runtime context when using a stock provider route instead of
  `codex-replica`.
