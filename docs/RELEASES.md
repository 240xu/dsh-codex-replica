# 版本、Tag 与 GitHub Release 规则

本仓库使用 **main + 插件版本 tag + Codex 版本别名 tag + GitHub Release** 管理发布。

## 规则

- **`main`**：始终指向最新源码（可能包含最新发布后的文档/工具提交）。
- **插件版本 tag `vX.Y.Z`**：每个已发布插件版本一个带注释 tag，指向该版本的 release 提交；对应一个 GitHub Release。
- **Codex 版本别名 tag `codex-vA.B.C`**：指向某个 Codex CLI 基线当前**最新兼容**的插件发布提交。同一 Codex 基线可以有多个插件修复版本，插件版本仍用 `vX.Y.Z` 表示；未来支持新 Codex 基线时新增 `codex-v<新版本>` tag。
- **GitHub Release 内容**：
  - 版本描述：该版本的更新说明（来源顺序见下）、Codex 基线、DSH/Node 兼容范围、提交、npm 版本与 tarball SHA1；
  - 源码：GitHub 为 tag 自动生成的 **Source code (zip)** / **Source code (tar.gz)**；
  - npm tarball 链接与安装命令。
- **版本说明来源（按顺序）**：
  1. `README.md` 的 `## 本版更新 · vX.Y.Z` 小节（仅旧 tag 兼容，新版本不再写入 README）；
  2. `docs/NOTES.md` 的 `## 版本更新记录` 下 `### vX.Y.Z` 小节（当前约定）；
  3. 该 tag 的 `git log` 提交摘要（回退）。
  README 只保留用户/贡献者指南与版本入口，不再包含逐版本更新块。
- **npm 发布**：`@240xu/dsh-codex-replica@<version>`，registry `latest` 始终指向最新插件版本；release 描述里的 tarball URL 与 SHA1 来自 npm registry。

## 当前 Codex 基线映射

- **Codex CLI v0.179.0**（`rust-v0.179.0`）
  - 别名 tag：`codex-v0.179.0` → 最新插件发布 **v0.2.26**（`bc5e604193eb0cb7662bd99f24645617bf6041e0`）
  - 推荐安装：`dsh plugin --profile web add @240xu/dsh-codex-replica@0.2.26 --registry=https://registry.npmjs.org`
  - 兼容的插件发布：`v0.1.0`、`v0.2.0` … `v0.2.26`（见下表）
  - 说明：`v0.0.0-stage` 曾发布到 npm，但历史中无对应 git 提交/版本记录，不创建 tag 或 GitHub Release。

## 版本 — Tag — 提交 — npm 映射

| 插件版本 | Tag | 提交 | 发布日期 | npm SHA1 | DSH 兼容 | Codex 基线 | Release |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `0.1.0` | `v0.1.0` | `5b03f418` | 2026-12-22 | `7c1a1c58c25ae03ee88821bd9f33508ddf1195fe` | `>=0.3.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.1.0) |
| `0.2.0` | `v0.2.0` | `ac4d475d` | 2026-12-22 | `bab265ceafc9c624200c21c22518011bd745f97a` | `^0.3.0-rc.3` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.0) |
| `0.2.1` | `v0.2.1` | `358f3bc0` | 2026-12-22 | `d27891c9ad702151937760e2020908627952f0f2` | `^0.3.0-rc.3` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.1) |
| `0.2.2` | `v0.2.2` | `9c7e93fc` | 2026-12-24 | `2d2c2ee1cb1cacfa9f74ba2eaaa53b2bfe5fe307` | `^0.3.0-rc.3` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.2) |
| `0.2.3` | `v0.2.3` | `dc51e671` | 2026-12-27 | `0bf6ccbc444f0dca5d79a243b4c0fd9e89263614` | `^0.3.0-rc.3` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.3) |
| `0.2.4` | `v0.2.4` | `132b5f6c` | 2026-12-27 | `907bff2588f57fdc22b3626e520777662ec2b5b1` | `^0.3.0-rc.3` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.4) |
| `0.2.5` | `v0.2.5` | `7c2e3a81` | 2026-12-28 | `53a0ddf63a71e9980fa34e734c4f37f8dd0cb9e3` | `^0.3.0-rc.3 \|\| ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.5) |
| `0.2.6` | `v0.2.6` | `7001a2b6` | 2026-12-28 | `ff61dfb5efe9f258da9c2a5bef4c38806d37fed6` | `^0.3.0-rc.3 \|\| ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.6) |
| `0.2.7` | `v0.2.7` | `73a4a990` | 2026-12-28 | `261d5c73d60d97be5909fd4e76414e9cd3372d4c` | `^0.3.0-rc.3 \|\| ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.7) |
| `0.2.8` | `v0.2.8` | `999d5fb7` | 2026-12-28 | `8055a195ec9acbc396b0983d03b21b6fd4a3cff7` | `^0.3.0-rc.3 \|\| ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.8) |
| `0.2.9` | `v0.2.9` | `3f2ec08e` | 2026-12-28 | `e1dfa359b16671c67bb6ec4c6e6c01fddede787b` | `^0.3.0-rc.3 \|\| ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.9) |
| `0.2.10` | `v0.2.10` | `9eebea25` | 2026-12-29 | `d05439ccf2787f28754974abec244b0dbc8ceed2` | `^0.3.0-rc.3 \|\| ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.10) |
| `0.2.11` | `v0.2.11` | `b205e74f` | 2026-12-29 | `f436bad1c520cbdc4be0caa5101c15918caf6ad4` | `^0.3.0-rc.3 \|\| ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.11) |
| `0.2.12` | `v0.2.12` | `d92b7445` | 2026-12-29 | `4671782cbfd69096f60934eb52f9bb7d39b5e1c7` | `^0.3.0-rc.3 \|\| ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.12) |
| `0.2.13` | `v0.2.13` | `b7e2a58e` | 2026-12-29 | `fa6e45075c55315cad10f7bd5115a4a8af04bb52` | `^0.3.0-rc.3 \|\| ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.13) |
| `0.2.14` | `v0.2.14` | `728ed256` | 2026-12-30 | `c7739223ea329d83371caa71dfa85533e14f73cf` | `^0.3.0-rc.3 \|\| ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.14) |
| `0.2.15` | `v0.2.15` | `6d38cf9d` | 2026-12-30 | `9c80fdae9f1d2aa054f484e2bf3aaf50be57fb28` | `^0.3.0-rc.3 \|\| ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.15) |
| `0.2.16` | `v0.2.16` | `69567ce1` | 2026-12-30 | `e5e6647e924da159ff26431eb920bb3c190a5f8f` | `^0.3.0-rc.3 \|\| ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.16) |
| `0.2.17` | `v0.2.17` | `581b56cd` | 2026-12-31 | `a60f9d7ace7e6cc97fa31b571c9d17bfc1a53ca2` | `^0.3.0-rc.3 \|\| ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.17) |
| `0.2.18` | `v0.2.18` | `3e9f91b3` | 2026-12-31 | `ae362ed0d1afcbf1b1c2c484015d68c7819bc2ae` | `^0.3.0-rc.3 \|\| ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.18) |
| `0.2.19` | `v0.2.19` | `16bc4e33` | 2026-12-31 | `b990ee39addd5c553e4c9123e4d6896e9eb91e5d` | `^0.3.0-rc.3 \|\| ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.19) |
| `0.2.20` | `v0.2.20` | `4e23858d` | 2026-12-31 | `5a8560024be79928c449066935385c5fb1c0a1e4` | `^0.3.0-rc.3 \|\| ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.20) |
| `0.2.21` | `v0.2.21` | `daafd4a2` | 2027-01-01 | `f39b47ce1b05271b4199bd73338d39ef79c44eaa` | `^0.3.0-rc.3 \|\| ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.21) |
| `0.2.22` | `v0.2.22` | `f5d633ca` | 2027-01-01 | `39f883def849a313eeaa83f448e210af6b9eb98c` | `^0.3.0-rc.3 \|\| ^0.4.0-rc.1 \|\| ^0.4.1-alpha.2` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.22) |
| `0.2.23` | `v0.2.23` | `fc5aaf94` | 2027-01-01 | `0d5cd13e00096301345c68029f818e7e0a12396e` | `^0.3.0-rc.3 \|\| ^0.4.0-rc.1 \|\| ^0.4.1-alpha.2` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.23) |
| `0.2.24` | `v0.2.24` | `63210652` | 2027-01-02 | `454278a555d15db943ad6638cdf7551506841d80` | `^0.3.0-rc.3 \|\| ^0.4.0-rc.1 \|\| ^0.4.1-alpha.2` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.24) |
| `0.2.25` | `v0.2.25` | `8acb5263` | 2027-01-02 | `9f6fd230b83cc545f88bac64284a2e2febddcc63` | `^0.3.0-rc.3 \|\| ^0.4.0-rc.1 \|\| ^0.4.1-alpha.2` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.25) |
| `0.2.26` | `v0.2.26` | `bc5e6041` | 2027-01-02 | `2d66102c370e7c47a222ba9ef880f1244df4d646` | `^0.3.0-rc.3 \|\| ^0.4.0-rc.1 \|\| ^0.4.1-alpha.2` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.26) |

## 以后如何发布新版本

发布脚本为 `scripts/release-github.mjs`：默认 **dry-run**，只有显式 `--execute` 才会创建/推送 tag、创建/更新 GitHub Release 或写入文件。版本 tag 不可覆盖；只有显式 `--move-alias` 时才会用 `--force-with-lease` 移动 Codex 别名 tag。

### 发布前准备（人工）

1. 更新 `package.json` 版本；在 `docs/NOTES.md` 的 `## 版本更新记录` 顶部新增 `### vX.Y.Z` 小节（版本说明与验证结果）；同步 README/README.en/README.zh-CN 的安装版本号与兼容范围（README 不放逐版本更新块），以及 `docs/PARITY.md` 等；
2. 跑双宿主/打包/发布前验证，提交 `release: x.y.z ...` 到 `main`（脚本要求工作区完全干净）；
3. 发布 npm 包：`npm run pack:npm -- <全新暂存目录>`（推荐 `mktemp -d`；脚本拒绝 symlink/仓库内路径，只清理带 `@240xu/dsh-codex-replica` staging marker 的目录或显式 `--force`），再从暂存目录执行 `npm publish --registry=https://registry.npmjs.org`。`scripts/release-github.mjs` 会自动从 npm registry 读取 `dist.shasum` 与 `dist.tarball` 写入 Release 说明和下方映射表；若 npm 尚未发布，可显式传 `--npm-sha1 <40-hex>` 与可选的 `--npm-tarball <url>`，或传 `--no-npm` 先写占位 `—`（npm 发布后带 `--npm-sha1` / `--update-release` 重跑即可补全）。

### 一条命令发布

先预览（默认 dry-run，不修改本地 tag/文件、不推送、不调用 GitHub 写接口）：

```sh
node scripts/release-github.mjs X.Y.Z --move-alias
```

按预览执行；若同一 Codex 基线已有别名 tag 且需要移动，必须带 `--move-alias`（新基线首次创建别名不需要）：

```sh
node scripts/release-github.mjs X.Y.Z --move-alias --execute
```

脚本按顺序完成并在修改前做完全部只读预检：

1. 校验工作区干净、`package.json` 版本与参数一致（省略参数时取 `package.json` 版本），并校验本地/远端 `vX.Y.Z` 不指向其他提交；版本 tag 冲突直接失败，不会覆盖或 force push；
2. 生成 Release 说明（复用 `scripts/release-notes.mjs`，读取该发布提交的 `package.json`、版本说明与 npm 元数据；版本说明按 **README.md `## 本版更新 · vX.Y.Z`（旧 tag 兼容）→ `docs/NOTES.md` 的 `### vX.Y.Z` → `git log` 回退** 的顺序提取；`release-notes.mjs` CLI 默认离线，`release-github.mjs` 自动查询 npm registry）；
3. 仅在缺失时创建带注释 tag `vX.Y.Z` 并推送到 `origin`；
4. 创建 GitHub Release `vX.Y.Z` 并标记 **Latest**（标题 `vX.Y.Z — Codex Replica (Codex CLI v<CodexVersion>)`）；已存在则跳过，`--update-release` 可重写已有版本 Release 的标题与说明；
5. 更新/移动 `codex-v<CodexVersion>` 别名 tag：目标始终为本次发布提交；同基线移动已有别名需要 `--move-alias`，本地用 `git tag -f`、远端用 `--force-with-lease` 推送；新基线则新建别名 tag 并普通推送；
6. 创建或更新 `codex-v<CodexVersion>` 的 GitHub Release 标题与正文（不设为 Latest；正文列出该 Codex 基线的兼容插件版本与推荐安装版本），必要时才调用 `gh release edit`；
7. 更新本文件的“当前 Codex 基线映射”和映射表：新版本追加一行（保留已有行顺序；若行已存在则更新提交/SHA1/DSH 兼容/Release 链接并保留原发布日期）；`--execute` 默认把该改动提交为独立提交 `docs: update release mapping for vX.Y.Z`，`--no-commit-docs` 可只保留工作区改动（需自行提交后才能重跑），`--push-main` 会在提交后把当前 `HEAD` 推送到 `origin main`；
8. 相同命令可重复执行：已存在且匹配的 tag/Release/文档会输出 `[skip]`，不会重复创建、强制推送或产生空提交；别名已指向目标时重跑不需要再次传 `--move-alias`。

常用选项：

- `--dry-run`：显式预览（默认行为）；
- `--codex <version>`：覆盖从 `package.json` 描述解析出的 Codex 基线版本；
- `--npm-sha1 <sha1>` / `--npm-tarball <url>` / `--no-npm`：npm 元数据来源（`release-github.mjs` 在不传 `--npm-sha1` / `--no-npm` 时自动查询 npm registry；`--no-npm` 跳过查询，重跑已发布版本时不会覆盖已有 npm SHA1 或 Release 说明中的 SHA1，仅在首次无记录时写占位 `—`）；
- 安全限制：`--move-alias` 只允许把别名 tag 前进到同版本后代或更高插件版本，拒绝回退到旧版本/非后代提交；版本 tag 不可覆盖；
- `--no-docs` / `--no-commit-docs` / `--push-main`：文档更新、提交与推送控制；
- `--update-release`：重写已存在的版本 Release 说明（例如补全 npm SHA1 后）；
- `--date YYYY-MM-DD`：新映射行的发布日期（默认当天 UTC）。

完整参数见 `node scripts/release-github.mjs --help`。

限制与约束：

- 脚本**不发布 npm 包**，也不会创建/上传 Release 附件（源码 zip/tar.gz 由 GitHub 按 tag 生成）；
- `--execute` 需要已登录且有仓库写权限的 `gh`，以及可推送的 `git` `origin`；执行前需要安装/配置 `git` 与 `gh`；
- 已存在的 GitHub Release 为 draft 时直接失败，需人工发布或删除；
- `--no-commit-docs` 会留下未提交的 `docs/RELEASES.md`，重跑前需先提交工作区改动（脚本要求干净的 git 工作区）；
- 移动别名 tag 是唯一使用 `--force-with-lease` 的地方，且必须显式 `--move-alias`；版本 tag 永不 force。

## 脚本

- `scripts/release-notes.mjs <version|tag> [--out file] [--ref ref] [--npm-sha1 sha1] [--npm-tarball url] [--no-npm]`：根据 git 中该 tag/ref 的 `package.json`、版本说明与（可选）npm 元数据生成 Release 说明（版本元数据、更新说明、npm 页面/tarball/SHA1 与安装命令）；版本说明按 **README.md `## 本版更新 · vX.Y.Z`（旧 tag 兼容）→ `docs/NOTES.md` 的 `### vX.Y.Z` → `git log` 回退** 的顺序提取；CLI 默认离线、不访问 npm registry，需要包含 npm tarball/SHA1 时传 `--npm-sha1` / `--npm-tarball`（`--no-npm` 为兼容保留）。
- `scripts/release-github.mjs [version] [options]`：一条命令完成版本校验、tag 推送、GitHub Release + Latest、Codex 别名 tag/Release 更新与 `docs/RELEASES.md` 映射表更新；默认 dry-run，`--execute` 执行；自动查询 npm registry（可用 `--npm-sha1` / `--no-npm` 跳过）。
