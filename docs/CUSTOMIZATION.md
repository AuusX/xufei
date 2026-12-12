# 二次开发指南（Renewlet fork · 拼车）

本仓库基于上游 [zhiyingzzhou/renewlet](https://github.com/zhiyingzzhou/renewlet)，通过 **Cloudflare Builds** 连接
GitHub 自动部署。本文档说明**如何在跟随上游更新的同时，安全地开发自己的功能而不被同步覆盖**。

> TL;DR：自己的代码放进 `apps/worker/src/custom/`、`apps/web/src/custom/`；把这些目录写进
> `.upstream-sync-keep`；不得已要改上游核心文件时，改动做成 `patches/*.patch`。之后照常跑
> `Sync Renewlet Upstream` 即可。

---

## 1. 仓库形态

pnpm monorepo：

| 目录 | 作用 | 你会不会碰 |
|---|---|---|
| `apps/worker/` | Cloudflare Worker（Hono，入口见 `wrangler.jsonc` 的 `main`） | 只加 `custom/`，不改上游 `.ts` |
| `apps/web/` | React 前端（构建到 `apps/web/dist`，由 Worker 的 `ASSETS` 托管） | 只加 `custom/` + 极小注册补丁 |
| `apps/website/` `apps/docker-server/` | 官网 / Docker 部署线 | 一般不碰 |
| `packages/shared/` | 前后端共享库 | 只读引用 |

部署事实源是仓库根的 **`wrangler.jsonc`**（Cloudflare Builds 直接读它）。

---

## 2. 上游同步为什么会“吃掉”你的改动

`Sync Renewlet Upstream`（`.github/workflows/sync-renewlet-upstream.yml`）不是历史合并
（本仓库与上游**没有共同历史**，是 Deploy Button 快照，无法正常 merge），而是按**锁定版本（tag / commit）**做**整树镜像**：

```bash
git restore --source "${upstream_commit}" --staged --worktree -- ':/' "${exclude_args[@]}"
```

它会把除排除清单外的工作树**整体还原成目标上游版本**：上游没有的文件被**删除**，你改过的上游文件被**还原**。
所以任何“散落在上游目录里”的自定义改动，下次同步都会消失。

---

## 3. 三层保护（本仓库已改造）

### Layer 1 — 排除层：`.upstream-sync-keep`
清单里的路径（含整棵子目录与定制测试文件，如 `e2e/cloudflare-check/carpool.spec.ts`、`scripts/sync-renewlet-upstream-replay.test.mjs`）在镜像时用 `git pathspec :(exclude)` 跳过，**永不被上游覆盖/删除**。
新增自定义目录或独立定制测试文件时，务必同步登记到这个文件。

### Layer 2 — Cloudflare 配置字段级保留（保留 JSONC 注释与格式）
`wrangler.jsonc` **不**放进排除清单（否则收不到上游对兼容日期 / `upload_source_maps` / `alias` / `observability` / `assets` 等改进），
而是由 workflow 在镜像后通过 **纯 Node JSONC span 补丁** 只替换值发生变化的字段或追加缺失的自定义键，**完整保留上游注释、空行与行内数组格式**（重复同步同一 tag 不会产生纯格式 diff），并在写回后重新解析校验一致性：

- `name`（Worker 名）
- `main`（Worker 入口；同步前后均断言非空且与原配置一致，防止被上游入口变更静默覆盖）
- D1 `database_name` / `database_id`（同步前后均断言非空且不为上游占位 UUID `00000000-0000-0000-0000-000000000000`）
- R2 `bucket_name`
- Queue `MEDIA_ICON_INDEX_REFRESH_QUEUE` 队列名及对应 consumer 的 `dead_letter_queue`
- `vars`（你的值优先，上游新增的默认 var 会并入）

> 需要保留更多 wrangler 字段（如自定义 `routes`）时，改 workflow 里两处 node 块的 `preserved` 对象即可。

### Layer 3 — 补丁层：`patches/*.patch`
不得不改上游核心文件时（典型：前端注册新栏目），改动做成补丁放 `patches/`。
镜像后 workflow 用 `git apply --3way` 重新打上；**冲突则报错中止、不 push**，提示人工处理。
详见 `patches/README.md`。

---

## 4. 一次上游同步会发生什么（锁定版本 + 审查分支）

1. 在 GitHub Actions 选择**专用审查分支**（允许 `upstream-sync`、`upstream-sync/*`、`upgrade/*`、`sync/*`、`review/*`）手动触发 `Sync Renewlet Upstream`。
   - **部署分支与 Tag 保护**：如果在 `main`、`dev`（同样会触发 `.github/workflows/cloudflare-worker.yml` 部署）、`release/*`、任意 Git tag（`refs/tags/*`）或非审查分支上触发，workflow 会立即报错退出，禁止直接写回部署分支或发布标记。
   - **锁定版本与 SHA 核对**：填写目标上游版本 `upstream_ref`（如 `v0.3.40`），建议同时填写 40 位完整 `expected_sha`；解析出的 commit SHA 不匹配时立即中止。
2. 备份 `.github/workflows/`，读取并校验 `wrangler.jsonc` 的保留字段（含 `name`、`main` 与非占位 D1 `database_id`）。
3. `git fetch --no-tags upstream "${upstream_ref}"` 并校验 commit SHA。
4. 镜像目标上游版本的文件树，但用 `:(exclude)` 跳过 `.upstream-sync-keep` 里的全部路径。
5. 还原 `.github/workflows/`、以**保留注释和格式的 JSONC 字段级补丁**写回并断言 `wrangler.jsonc` 保留字段（重复同步同一 tag 零 diff 幂等退出）。
6. 按序重新应用 `patches/*.patch`（任一失败即中止，不 commit、不 push）。
7. commit 并 push 到当前审查分支；经差异审查与校验（含 `pnpm check:deploy` 中的离线同步回放测试 `scripts/sync-renewlet-upstream-replay.test.mjs`）后再通过 PR 合并到 `main` 触发部署。

### 标准审核式同步流程

```bash
# 一次性建审查分支（或按版本建 upgrade/renewlet-vX.Y.Z）
git switch -c upstream-sync && git push -u origin upstream-sync
```

在 GitHub Actions 里**选择该审查分支**运行 `Sync Renewlet Upstream`，指定 `upstream_ref`（如 `v0.3.40`）与 `expected_sha`；
workflow 会把结果 push 到该审查分支。核对差异、补丁、配置与测试无误后再开 PR 合并到 `main`。

---

## 5. 如何加一个后端功能

自定义逻辑放 `apps/worker/src/custom/`，导出一个 `registerXxxRoutes(app)`，再用一处**最小补丁**
让上游 `index.ts` 调用它（和前端注册栏目同一套 `patches/` 机制）：

- 在 `custom/<feature>/routes.ts` 导出 `registerXxxRoutes(app)`，用 `app.get/post/...` 把接口挂到上游
  传入的 Hono `app` 上；接口一律用 **`/api/custom/*`** 前缀（天然落在 wrangler 的
  `run_worker_first: /api/*`，无需改路由配置）。
- `index.ts` 里加两行（import + `registerXxxRoutes(app);`），做成 `patches/000X-*.patch`，同步后自动重打。
- 复用上游 `requireAuth(request, env)` 鉴权、`http.ts` 响应助手、全局 locale middleware 与 `onError`。
- 自定义数据表用运行时 `CREATE TABLE IF NOT EXISTS` **懒建**（见 `apps/worker/src/custom/carpool/store.ts`），
  不占用上游迁移编号、不依赖 `wrangler d1 migrations apply` 流水线。

> 除 `index.ts` 那处两行补丁外，只**引用（import）**上游函数、不修改上游文件。上游若改了被引用的签名，
> 或改动 `index.ts` 导致补丁冲突，`check:cloudflare` typecheck / 同步时的 `git apply` 会报错，不会静默出错。

## 6. 如何加一个前端栏目

- 页面与组件全部放 `apps/web/src/custom/<feature>/`（已被排除保护）。
- 只有**两处**核心注册需要动，且做成补丁：
  - `apps/web/src/App.tsx`：加一条 `<Route>`。
  - `apps/web/src/components/header.tsx`：加一个导航项。
- 生成补丁：`git diff -- apps/web/src/App.tsx apps/web/src/components/header.tsx > patches/0001-register-carpool-nav.patch`

---

## 7. 本仓库的自定义功能：拼车

拼车 = 系统自带**家庭共享（cost-sharing）**的增强视图。二者**共用同一份数据**
（订阅上的 `cost_sharing_json`：成员 + 付款金额），因此天然双向同步；拼车独有的
**上车时间 / 按成员到期时间**存在自定义 overlay 表 `carpool_member_meta`。

| 部件 | 位置 |
|---|---|
| 拼车 API（`/api/custom/carpool/*`） | `apps/worker/src/custom/carpool/routes.ts` |
| Worker 路由挂载补丁 | `patches/0002-mount-carpool-routes.patch`（`index.ts`：路由挂载、拼车路径同源校验与产品路由对等排除；定时任务统一走新版 `runCronTick` 预算接入） |
| overlay 表（懒建） | `apps/worker/src/custom/carpool/store.ts` |
| 前端栏目 | `apps/web/src/custom/carpool/` |
| 路由/导航注册补丁 | `patches/0001-register-carpool-nav.patch` |
| UI / i18n 守卫排除补丁 | `patches/0003-exempt-custom-dir-from-product-ui-guards.patch` |

数据流：

```
家庭共享 UI ─┐                                   ┌─ 拼车 UI
            ├─►  subscriptions.cost_sharing_json ◄┤   （写这里 = 两边同步）
成员/金额 ───┘                                   └─ 上车/到期时间 ─► carpool_member_meta（自定义表）
```

---

## 8. 约定与坑

- **不要**把密钥写进 `wrangler.jsonc` 的 `vars`（`check:deploy` 守卫会拦）；密钥用 Cloudflare Secrets。
- **不要**改上游的 i18n `.po` 目录（有 `i18n:check` 守卫）；自定义栏目的文案先用内置字符串。
- 自定义接口务必按 `user_id` 隔离数据（复用 `requireAuth` 拿到的 `auth.user.id`）。
- 新增自定义目录 → 记得加进 `.upstream-sync-keep`。
- 改了上游核心文件 → 记得更新对应 `patches/*.patch`。
