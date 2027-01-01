# 版本、Tag 与 GitHub Release 规则

本仓库使用 **main + 插件版本 tag + Codex 版本别名 tag + GitHub Release** 管理发布。

## 规则

- **`main`**：始终指向最新源码（可能包含最新发布后的文档/工具提交）。
- **插件版本 tag `vX.Y.Z`**：每个已发布插件版本一个带注释 tag，指向该版本的 release 提交；对应一个 GitHub Release。
- **Codex 版本别名 tag `codex-vA.B.C`**：指向某个 Codex CLI 基线当前**最新兼容**的插件发布提交。同一 Codex 基线可以有多个插件修复版本，插件版本仍用 `vX.Y.Z` 表示；未来支持新 Codex 基线时新增 `codex-v<新版本>` tag。
- **GitHub Release 内容**：
  - 版本描述：变更摘要、Codex 基线、DSH/Node 兼容范围、提交、npm 版本与 tarball SHA1；
  - 源码：GitHub 为 tag 自动生成的 **Source code (zip)** / **Source code (tar.gz)**；
  - npm tarball 链接与安装命令。
- **npm 发布**：`@240xu/dsh-codex-replica@<version>`，registry `latest` 始终指向最新插件版本；release 描述里的 tarball URL 与 SHA1 来自 npm registry。

## 当前 Codex 基线映射

- **Codex CLI v0.179.0**（`rust-v0.179.0`）
  - 别名 tag：`codex-v0.179.0` → 最新插件发布 **v0.2.21**（`daafd4a293647d3e2328be7d3f2e0614073fd5ad`）
  - 推荐安装：`dsh plugin --profile web add @240xu/dsh-codex-replica@0.2.21 --registry=https://registry.npmjs.org`
  - 兼容的插件发布：`v0.1.0`、`v0.2.0` … `v0.2.21`（见下表）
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
| `0.2.5` | `v0.2.5` | `7c2e3a81` | 2026-12-28 | `53a0ddf63a71e9980fa34e734c4f37f8dd0cb9e3` | `^0.3.0-rc.3 || ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.5) |
| `0.2.6` | `v0.2.6` | `7001a2b6` | 2026-12-28 | `ff61dfb5efe9f258da9c2a5bef4c38806d37fed6` | `^0.3.0-rc.3 || ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.6) |
| `0.2.7` | `v0.2.7` | `73a4a990` | 2026-12-28 | `261d5c73d60d97be5909fd4e76414e9cd3372d4c` | `^0.3.0-rc.3 || ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.7) |
| `0.2.8` | `v0.2.8` | `999d5fb7` | 2026-12-28 | `8055a195ec9acbc396b0983d03b21b6fd4a3cff7` | `^0.3.0-rc.3 || ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.8) |
| `0.2.9` | `v0.2.9` | `3f2ec08e` | 2026-12-28 | `e1dfa359b16671c67bb6ec4c6e6c01fddede787b` | `^0.3.0-rc.3 || ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.9) |
| `0.2.10` | `v0.2.10` | `9eebea25` | 2026-12-29 | `d05439ccf2787f28754974abec244b0dbc8ceed2` | `^0.3.0-rc.3 || ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.10) |
| `0.2.11` | `v0.2.11` | `b205e74f` | 2026-12-29 | `f436bad1c520cbdc4be0caa5101c15918caf6ad4` | `^0.3.0-rc.3 || ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.11) |
| `0.2.12` | `v0.2.12` | `d92b7445` | 2026-12-29 | `4671782cbfd69096f60934eb52f9bb7d39b5e1c7` | `^0.3.0-rc.3 || ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.12) |
| `0.2.13` | `v0.2.13` | `b7e2a58e` | 2026-12-29 | `fa6e45075c55315cad10f7bd5115a4a8af04bb52` | `^0.3.0-rc.3 || ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.13) |
| `0.2.14` | `v0.2.14` | `728ed256` | 2026-12-30 | `c7739223ea329d83371caa71dfa85533e14f73cf` | `^0.3.0-rc.3 || ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.14) |
| `0.2.15` | `v0.2.15` | `6d38cf9d` | 2026-12-30 | `9c80fdae9f1d2aa054f484e2bf3aaf50be57fb28` | `^0.3.0-rc.3 || ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.15) |
| `0.2.16` | `v0.2.16` | `69567ce1` | 2026-12-30 | `e5e6647e924da159ff26431eb920bb3c190a5f8f` | `^0.3.0-rc.3 || ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.16) |
| `0.2.17` | `v0.2.17` | `581b56cd` | 2026-12-31 | `a60f9d7ace7e6cc97fa31b571c9d17bfc1a53ca2` | `^0.3.0-rc.3 || ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.17) |
| `0.2.18` | `v0.2.18` | `3e9f91b3` | 2026-12-31 | `ae362ed0d1afcbf1b1c2c484015d68c7819bc2ae` | `^0.3.0-rc.3 || ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.18) |
| `0.2.19` | `v0.2.19` | `16bc4e33` | 2026-12-31 | `b990ee39addd5c553e4c9123e4d6896e9eb91e5d` | `^0.3.0-rc.3 || ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.19) |
| `0.2.20` | `v0.2.20` | `4e23858d` | 2026-12-31 | `5a8560024be79928c449066935385c5fb1c0a1e4` | `^0.3.0-rc.3 || ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.20) |
| `0.2.21` | `v0.2.21` | `daafd4a2` | 2027-01-01 | `f39b47ce1b05271b4199bd73338d39ef79c44eaa` | `^0.3.0-rc.3 || ^0.4.0-rc.1` | Codex CLI v0.179.0 | [Release](https://github.com/240xu/dsh-codex-replica/releases/tag/v0.2.21) |

## 以后如何发布新版本

1. 更新 `package.json` 版本、README/README.en/README.zh-CN 的版本说明与验证结果、`docs/PARITY.md` 等；
2. 跑双宿主/打包/发布前验证，提交 `release: x.y.z ...`；
3. 创建并推送带注释 tag：`git tag -a vX.Y.Z -m "Codex Replica vX.Y.Z (Codex CLI v0.179.0 baseline)"`、`git push origin main --tags`；
4. 生成说明并创建 Release：
   ```sh
   node scripts/release-notes.mjs X.Y.Z --out /tmp/release-notes.md
   gh release create vX.Y.Z --verify-tag --title "vX.Y.Z — Codex Replica (Codex CLI v0.179.0)" --notes-file /tmp/release-notes.md
   ```
5. 若该版本是当前 Codex 基线的最新兼容发布，更新别名 tag（移动 tag 需 force push）：
   ```sh
   git tag -f -a codex-v0.179.0 -m "Codex CLI v0.179.0 compatibility baseline" vX.Y.Z
   git push -f origin codex-v0.179.0
   ```
   并同步更新本文件的映射表与 Codex 别名 Release 说明；
6. 发布 npm 包并将 Release 设为 Latest（`gh release edit vX.Y.Z --latest`）。

## 脚本

- `scripts/release-notes.mjs <version|tag> [--out file]`：根据 git 中该 tag 的 `package.json` 与 `README.md` 生成 Release 说明草稿（版本元数据、更新说明、源码/npm 链接与安装命令）。
