# patches/ — 集中管理的本地核心补丁

这里存放**不得不改上游核心文件**时的补丁（git diff 格式，`*.patch`）。

## 为什么需要它

二次开发的第一原则是**不改上游核心文件**，尽量用 `apps/worker/src/custom/`、`apps/web/src/custom/`
这类独立目录 + wrapper/adapter 接入（见 `docs/CUSTOMIZATION.md`）。

但有少数改动无法避免碰核心文件（例如前端路由与导航注册、Worker 路由挂载与 Cron 预算接入、自定义目录守卫豁免、保持客户端首屏/路由包体预算的弹窗按需加载拆分、已过期订阅红色视觉提示恢复，以及上游发版前的 Docker 端 Go / `x/net` 临时安全升级）。这类改动被做成**最小补丁**集中存放在这里。

## 当前补丁清单

| 补丁文件 | 涉及核心文件 | 作用 |
|---|---|---|
| `0001-register-carpool-nav.patch` | `apps/web/src/App.tsx`、`apps/web/src/components/header.tsx`、`apps/web/src/pages/subscriptions.tsx`（共 3 个文件） | 注册 `/carpool` 与 Cloudflare 专用 `/ai-center` 懒加载路由及导航栏入口（非 Cloudflare 运行面隐藏 AI 中心入口），并在 `subscriptions.tsx` 消费 `?aiSubscriptionId=` 深链参数打开原订阅详情弹窗 |
| `0002-mount-carpool-routes.patch` | `apps/worker/src/cron.ts`、`apps/worker/src/index.ts` | 在 `index.ts` 挂载 `/api/custom/carpool/*` 与 `/api/custom/ai-center/state`（`GET`/`PUT`）、纳入同源 CSRF 校验并从 `workerProductRouteManifest` 排除；在 `cron.ts` 的 `runCronTick` 共享同一 `CronBudget` 接入拼车定时提醒、奇偶分钟轮转、限量孤儿行清理与全 tick `cron_tick_resources` 统计 |
| `0003-exempt-custom-dir-from-product-ui-guards.patch` | `apps/web/scripts/check-form-field-layout.mjs`、`scripts/check-i18n-catalogs.mjs` | 将 `apps/web/src/custom/` 豁免于产品表单布局与 Lingui catalog 守卫 |
| `0004-client-lazy-loading.patch` | 弹窗外壳 2 个：`apps/web/src/components/add-to-calendar-dialog.tsx`、`apps/web/src/components/system-update-dialog.tsx`；<br>新增按需正文 2 个：`apps/web/src/components/add-to-calendar-dialog-content.tsx`、`apps/web/src/components/system-update-dialog-content.tsx`；<br>新增 loader 单测 2 个：`apps/web/src/components/add-to-calendar-dialog-loader.test.tsx`、`apps/web/src/components/system-update-dialog-loader.test.tsx`；<br>既有单测适配 4 个：`apps/web/src/components/add-to-calendar-dialog.test.tsx`、`apps/web/src/components/system-update-dialog.test.tsx`、`apps/web/src/components/header.test.tsx`、`apps/web/src/components/subscription-calendar-dialog-accessibility.test.tsx`（共 10 个文件） | 保留上游 `apps/web/scripts/check-client-bundle-budget.mjs` 压缩预算不放宽，将「系统更新」与「添加到日历」两个弹窗正文拆分按需加载（壳层、焦点与骨架屏同步渲染），并配套新增 2 份 loader 单测及适配 4 份既有单测 |
| `0005-expired-subscription-colors.patch` | `apps/web/src/components/subscription-status-badge.tsx`、`apps/web/src/components/subscription-card.tsx`、`apps/web/src/components/subscription-card.test.tsx`（共 3 个文件） | 仅对已过期（`expired`）订阅恢复红色状态标签、相对日期提示与卡片边框（保持暂停/取消灰色、临期黄色及选中卡面高优先级不变），并更新对应单测断言 |
| `0006-go-security.patch` | `Dockerfile`、`apps/docker-server/go.mod`、`apps/docker-server/go.sum`（共 3 个文件） | 临时将 Docker 端 Go builder 与模块版本对齐至 `1.27.5`（保留 `alpine3.24`）并将 `golang.org/x/net` 升级至 `v0.64.0`（连带必要传递依赖）以修复 `govulncheck` 安全告警；**上游已修复时须移除该临时补丁以免同步降级或冲突** |

## 同步时如何工作

`Sync Renewlet Upstream` 仅允许在**审查分支**（`upstream-sync`、`upstream-sync/*`、`upgrade/*`、`sync/*`、`review/*`）手动触发，并直接拒绝 `main`、`dev`（亦触发 Cloudflare 部署）、`release/*` 与 Git tag；同时接受锁定的上游版本 `upstream_ref`（如 `v0.3.40`）与可选 `expected_sha` 校验。
在把仓库镜像成目标上游版本、还原 `.github/workflows/`、以保留注释/格式的字段级 JSONC 补丁写回并断言 `wrangler.jsonc` 保留字段（含 `name`、`main` 与 D1/R2/Queue/vars）之后，会执行：

```bash
for patch_file in patches/*.patch; do
  git apply --3way "${patch_file}" || { echo "::error::补丁冲突"; exit 1; }
done
```

- 补丁**成功** → 你的核心改动被重新打上，功能照常。
- 补丁**冲突**（上游把被补丁的文件改动过大）→ workflow **报错中止，什么都不 push**，
  提示你人工处理。这满足“冲突不静默覆盖、优先保留自定义、需人工介入”的要求。

## 如何生成 / 更新补丁

必须**显式指定上游基线提交**（`UPSTREAM_COMMIT`）并列出补丁对应的**完整目标文件集**来生成；**不要**直接执行无基线的 `git diff -- <files> > patches/*.patch`（工作树干净或改动已提交时会输出空文件，静默清空原补丁）。

前提：**全部目标文件须已被 Git 跟踪或暂存**。尤其是 `0004-client-lazy-loading.patch` 中的 4 个新增文件（`add-to-calendar-dialog-content.tsx`、`add-to-calendar-dialog-loader.test.tsx`、`system-update-dialog-content.tsx`、`system-update-dialog-loader.test.tsx`），若尚未提交过，须先用 `git add -N`（或 `git add`）纳入索引，否则 `git diff "${UPSTREAM_COMMIT}" -- ...` 不会带入未跟踪的新文件。

```bash
# 1. 解析锁定的上游基线提交（优先使用 fetch 后的 FETCH_HEAD，或本地已核对的锁定 tag，如 v0.3.40）
UPSTREAM_COMMIT="$(git rev-parse --verify 'v0.3.40^{commit}')"

# 2. 若 0004 的 4 个新增文件尚未跟踪，先标记 intent-to-add（已跟踪/已提交时可跳过）
git add -N -- \
  apps/web/src/components/add-to-calendar-dialog-content.tsx \
  apps/web/src/components/add-to-calendar-dialog-loader.test.tsx \
  apps/web/src/components/system-update-dialog-content.tsx \
  apps/web/src/components/system-update-dialog-loader.test.tsx

# 3. 基于显式上游基线，按各自完整目标文件集重新生成（如需严格按已提交 HEAD 生成，可将 "${UPSTREAM_COMMIT}" -- 改为 "${UPSTREAM_COMMIT}" HEAD --）
# 0001：前端路由、导航与 AI 中心订阅详情深链注册（务必包含 subscriptions.tsx）
git diff "${UPSTREAM_COMMIT}" -- \
  apps/web/src/App.tsx \
  apps/web/src/components/header.tsx \
  apps/web/src/pages/subscriptions.tsx \
  > patches/0001-register-carpool-nav.patch

# 0002：Worker 拼车/AI 中心路由挂载与 Cron 预算接入（务必同时包含 cron.ts 与 index.ts）
git diff "${UPSTREAM_COMMIT}" -- \
  apps/worker/src/cron.ts \
  apps/worker/src/index.ts \
  > patches/0002-mount-carpool-routes.patch

# 0003：custom 目录 UI / i18n 守卫豁免
git diff "${UPSTREAM_COMMIT}" -- \
  apps/web/scripts/check-form-field-layout.mjs \
  scripts/check-i18n-catalogs.mjs \
  > patches/0003-exempt-custom-dir-from-product-ui-guards.patch

# 0004：保留客户端包体预算的弹窗按需加载拆分（务必包含全部 10 个文件，含 4 个新增文件）
git diff --full-index "${UPSTREAM_COMMIT}" -- \
  apps/web/src/components/add-to-calendar-dialog-content.tsx \
  apps/web/src/components/add-to-calendar-dialog-loader.test.tsx \
  apps/web/src/components/add-to-calendar-dialog.test.tsx \
  apps/web/src/components/add-to-calendar-dialog.tsx \
  apps/web/src/components/header.test.tsx \
  apps/web/src/components/subscription-calendar-dialog-accessibility.test.tsx \
  apps/web/src/components/system-update-dialog-content.tsx \
  apps/web/src/components/system-update-dialog-loader.test.tsx \
  apps/web/src/components/system-update-dialog.test.tsx \
  apps/web/src/components/system-update-dialog.tsx \
  > patches/0004-client-lazy-loading.patch

# 0005：已过期订阅红色视觉提示恢复（两个组件及对应单测）
git diff "${UPSTREAM_COMMIT}" -- \
  apps/web/src/components/subscription-card.test.tsx \
  apps/web/src/components/subscription-card.tsx \
  apps/web/src/components/subscription-status-badge.tsx \
  > patches/0005-expired-subscription-colors.patch

# 0006：Docker 端 Go 1.27.5 与 x/net v0.64.0 临时安全补丁（上游已修复时须移除该临时补丁，避免同步降级）
git diff "${UPSTREAM_COMMIT}" -- \
  Dockerfile \
  apps/docker-server/go.mod \
  apps/docker-server/go.sum \
  > patches/0006-go-security.patch
```

> 注意：补丁只应包含上游核心文件及其配套拆出的核心目录文件/单测；`apps/worker/src/custom/`、`apps/web/src/custom/` 等自定义目录靠 `.upstream-sync-keep` 保留，不要进补丁。其中 `0006-go-security.patch` 为临时安全补丁，上游已包含 Go `1.27.5+` 与 `x/net v0.64.0+` 修复时务必先移除该补丁，以免重放时降级。更新后请通过离线同步回放（`pnpm check:deploy` 中的 `scripts/sync-renewlet-upstream-replay.test.mjs`）或将 6 份补丁按序应用到 `"${UPSTREAM_COMMIT}"` 核验还原结果与 `HEAD` 一致。

## 排查补丁冲突

同步失败时，在本地审查分支按锁定版本重放（不要在 `main` 直接操作）：

```bash
git fetch --no-tags upstream v0.3.40
UPSTREAM_COMMIT="$(git rev-parse --verify 'FETCH_HEAD^{commit}')"
# 核对 UPSTREAM_COMMIT 与预期版本 SHA 一致后镜像（保留 .upstream-sync-keep 中全部路径）：
git restore --source "${UPSTREAM_COMMIT}" --staged --worktree -- ':/' ':(exclude).upstream-sync-keep' ':(exclude)apps/web/src/custom' # ……其余 exclude
for p in patches/*.patch; do git apply --3way "$p"; done   # 按序定位冲突补丁
# 手工改好核心文件后（若涉及 0004 的 4 个新增文件，先确保已跟踪或 git add -N），基于 "${UPSTREAM_COMMIT}" 按完整目标文件集重新生成对应补丁，例如 0002：
git diff "${UPSTREAM_COMMIT}" -- apps/worker/src/cron.ts apps/worker/src/index.ts > patches/0002-mount-carpool-routes.patch
```

更新补丁后，合并到 `main` 前务必完成本地验收（`pnpm check:file-lines`、`pnpm check:route-parity`、`pnpm check:deploy`、`pnpm check:cloudflare`、`pnpm --filter @renewlet/shared test:run`、`pnpm --filter @renewlet/client test:run`、`pnpm build:cloudflare`、`pnpm typecheck:e2e` 及按需的独立本地 Playwright 回归 `playwright.carpool.config.ts` / `playwright.ai-center.config.ts`，详见 `docs/CUSTOMIZATION.md` 第 8 节）；若目标上游包含 `_exclusive_` 排他迁移，请先阅读第 8 节的完整 D1 SQL 导出与禁止单独回退 Worker 要求。
