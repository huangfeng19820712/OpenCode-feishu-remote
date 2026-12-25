---
name: npm 发布检查清单
description: 当推送 tag 之前必看。准备打 tag 或执行 git push --tags 触发 npm 自动发布前，按本清单逐项确认。
---

# npm 发布标准流程与检查清单

发布由 GitHub Actions 的 Trusted Publishing 触发：只有推送 `v*` tag 才会运行 `.github/workflows/publish.yml`。推送 tag 前必须逐项确认下面的检查项，不要先推 tag 再补。

## 发布前检查清单

- [ ] **确认这次要发布的内容都已完成**：目标改动已提交，工作区相关文件干净（`git status --short` 里没有漏提交的发布文件）。
- [ ] **版本号已更新**：`package.json` 的 `version` 改为新版本，遵循语义化版本；不能与已发布的任何版本重复（用 `npm view @huangfeng19820712/opencode-feishu-remote versions --json --registry=https://npm.pkg.github.com` 确认）。**`package.json` 是插件版本号的唯一真相源**：运行日志、状态卡与 `/status` 展示的版本由 `src/version.ts` 直接读取 `package.json`，不要手工修改 `src/version.ts`，也不要新增其他硬编码版本号。
- [ ] **CHANGELOG 已更新**：`CHANGELOG.md` 把 `[Unreleased]` 的内容整理到 `## [X.Y.Z] - YYYY-MM-DD` 标题下；如无变更内容则不要造条目。
- [ ] **三处版本一致**：`package.json` 的 `version`、`CHANGELOG.md` 最新版本号、即将创建的 tag（`vX.Y.Z`）完全一致。workflow 会校验 tag 去掉 `v` 后与 `package.json` 一致，不一致会直接失败。
- [ ] **本地检查通过**：至少跑过 `bun run typecheck` 与 `bun test`。CI 也会跑，但提前发现失败可以避免烧掉一个版本号。
- [ ] **发布文件齐全**：`package.json` 的 `files` 是否覆盖新增的发布所需文件（当前是 `src`、`README.md`、`CHANGELOG.md`，导出为 `.ts` 源码不需要构建步骤）。如有新增入口或文档需要同步调整。
- [ ] **README 已同步**：功能有变化时同步更新 README（以及相关说明文档）。
- [ ] **发布提交已在 main 上并推送**：先 commit 并 `git push origin main`，确保 GitHub 上对应 commit 已经包含最新的 workflow 文件；tag 必须打在包含该发布提交的 commit 上。
- [ ] **tag 名称格式正确**：使用 `vX.Y.Z`（带 `v` 前缀）轻量 tag，例如 `git tag v1.2.1`。不要使用其他前缀，否则 workflow 不会触发。
- [ ] **不要复用已推送过的 tag 或已发布的版本号**：npm 版本不可覆盖；如果某个版本已经推送过并被发布，后续修复只能升版本。不要移动/强推旧 tag。
- [ ] **发布走 GitHub Packages**：`package.json` 的 `name` 为 `@huangfeng19820712/opencode-feishu-remote`，`publishConfig.registry` 为 `https://npm.pkg.github.com`；workflow 保留 `packages: write` 权限并用内置 `GITHUB_TOKEN` 认证，不引入 npm token。
- [ ] **不要在 workflow 里引入 npm token**：发布依赖 OIDC，`permissions` 必须保留 `id-token: write`，不要添加 `NODE_AUTH_TOKEN` / `NPM_TOKEN` secret，也不要在 `setup-node` 里配置 `registry-url`。
- [ ] **不需要也不要本地 `npm publish`**：本地发布会触发交互式 2FA；正常发版统一走推送 tag 的 CI 流程。首次发布新包是唯一例外。

## 标准操作流程

1. 完成功能/修复并更新 README、CHANGELOG、`package.json` 版本号。
2. 本地运行 `bun run typecheck` 和 `bun test`。
3. 检查 `git status --short` 与 `git diff`，提交发布内容：

   ```powershell
   git add <发布相关文件>
   git commit -m "发布 X.Y.Z：<一句话摘要>"
   ```

4. 先推送 main，再打 tag 并推送：

   ```powershell
   git push mine main
   git tag vX.Y.Z
   git push mine vX.Y.Z
   ```

   或合并为 `git push mine main --tags`，但前提是本地 tag 确实指向刚推送的发布提交。（`mine` 是 `git@github.com:huangfeng19820712/OpenCode-feishu-remote.git`；`origin` 指向上游 NGC13009，不要往那里推。）
5. 等待 GitHub Actions 的 `Publish` workflow 完成，确认所有步骤成功。
6. 发布后验证：

   ```powershell
   npm view @huangfeng19820712/opencode-feishu-remote version dist-tags.latest --registry=https://npm.pkg.github.com
   ```

   输出应为新版本。npm 写入与 CDN 有几秒到几分钟延迟，不要仅凭首页徽章判断。
7. 如 workflow 失败：
   - 查看失败步骤日志。
   - 失败发生在 `npm publish` 之前：修复后在 main 上提交，再升一个补丁版本（或确认未发布时按流程重新打 tag，但不要移动已公开且已成功发布的 tag）。
   - 失败发生在 `npm publish` 且版本已存在：该版本不可重发，必须升版本后重新走流程。
   - 认证类错误（`ENEEDAUTH` / `E401`）：检查 workflow 的 `packages: write` 权限与 `~/.npmrc` 里的 `GITHUB_TOKEN` 注入是否还在；GitHub Packages 的 token 就是运行内 `GITHUB_TOKEN`，过期或权限不足都会 401。
