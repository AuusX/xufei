# patches/ — 集中管理的本地核心补丁

这里存放**不得不改上游核心文件**时的补丁（git diff 格式，`*.patch`）。

## 为什么需要它

二次开发的第一原则是**不改上游核心文件**，尽量用 `apps/worker/src/custom/`、`apps/web/src/custom/`
这类独立目录 + wrapper/adapter 接入（见 `docs/CUSTOMIZATION.md`）。

但有少数改动无法避免碰核心文件（例如前端路由与导航注册、Worker 路由挂载与 Cron 预算接入、以及自定义目录的守卫豁免）。这类改动被做成**最小补丁**集中存放在这里。

## 当前补丁清单

| 补丁文件 | 涉及核心文件 | 作用 |
|---|---|---|
| `0001-register-carpool-nav.patch` | `apps/web/src/App.tsx`、`apps/web/src/components/header.tsx` | 注册 `/carpool` 懒加载路由与导航栏入口 |
| `0002-mount-carpool-routes.patch` | `apps/worker/src/cron.ts`、`apps/worker/src/index.ts` | 在 `index.ts` 挂载 `/api/custom/carpool/*`、纳入同源 CSRF 校验并从 `workerProductRouteManifest` 排除；在 `cron.ts` 的 `runCronTick` 共享同一 `CronBudget` 接入拼车定时提醒、奇偶分钟轮转、限量孤儿行清理与全 tick `cron_tick_resources` 统计 |
| `0003-exempt-custom-dir-from-product-ui-guards.patch` | `apps/web/scripts/check-form-field-layout.mjs`、`scripts/check-i18n-catalogs.mjs` | 将 `apps/web/src/custom/` 豁免于产品表单布局与 Lingui catalog 守卫 |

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

在核心文件上做完最小改动后，按补丁对应的**完整核心文件集合**生成：

```bash
# 0001：前端路由与导航注册
git diff -- apps/web/src/App.tsx apps/web/src/components/header.tsx > patches/0001-register-carpool-nav.patch

# 0002：Worker 路由挂载与 Cron 预算接入（务必同时包含 cron.ts 与 index.ts）
git diff -- apps/worker/src/cron.ts apps/worker/src/index.ts > patches/0002-mount-carpool-routes.patch

# 0003：custom 目录 UI / i18n 守卫豁免
git diff -- apps/web/scripts/check-form-field-layout.mjs scripts/check-i18n-catalogs.mjs > patches/0003-exempt-custom-dir-from-product-ui-guards.patch
```

> 注意：补丁只应包含**核心文件**的改动；`apps/worker/src/custom/`、`apps/web/src/custom/` 等自定义目录里的文件靠 `.upstream-sync-keep` 保留，不要进补丁。

## 排查补丁冲突

同步失败时，在本地审查分支按锁定版本重放（不要在 `main` 直接操作）：

```bash
git fetch --no-tags upstream v0.3.40
UPSTREAM_COMMIT="$(git rev-parse --verify 'FETCH_HEAD^{commit}')"
# 核对 UPSTREAM_COMMIT 与预期版本 SHA 一致后镜像（保留 .upstream-sync-keep 中全部路径）：
git restore --source "${UPSTREAM_COMMIT}" --staged --worktree -- ':/' ':(exclude).upstream-sync-keep' ':(exclude)apps/web/src/custom' # ……其余 exclude
for p in patches/*.patch; do git apply --3way "$p"; done   # 按序定位冲突补丁
# 手工改好核心文件后，基于目标上游版本重新生成对应补丁（例如 0002 必须包含 cron.ts 和 index.ts）：
git diff "${UPSTREAM_COMMIT}" -- apps/worker/src/cron.ts apps/worker/src/index.ts > patches/0002-mount-carpool-routes.patch
```

更新补丁后，合并到 `main` 前务必完成本地验收（`pnpm check:file-lines`、`pnpm check:route-parity`、`pnpm check:cloudflare`、`pnpm check:deploy`）；若目标上游包含 `_exclusive_` 排他迁移，请先阅读 `docs/CUSTOMIZATION.md` 第 8 节的完整 D1 SQL 导出与禁止单独回退 Worker 要求。
