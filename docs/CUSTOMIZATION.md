# 二次开发指南（Renewlet fork · 拼车 / AI 中心）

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
| `apps/worker/` | Cloudflare Worker（Hono，入口见 `wrangler.jsonc` 的 `main`） | 只加 `custom/` + 极小入口/Cron 补丁 |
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
清单里的路径（含整棵子目录与定制测试/配置，如 `e2e/cloudflare-check/carpool.spec.ts`、`e2e/cloudflare-check/playwright.carpool.config.ts`、`e2e/cloudflare-check/ai-center.spec.ts`、`e2e/cloudflare-check/playwright.ai-center.config.ts`、`scripts/sync-renewlet-upstream-replay.test.mjs`）在镜像时用 `git pathspec :(exclude)` 跳过，**永不被上游覆盖/删除**。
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

自定义逻辑放 `apps/worker/src/custom/`，导出路由注册与（可选）定时任务入口，再用**最小补丁**接入上游核心文件（和前端注册栏目同一套 `patches/` 机制）：

- 在 `custom/<feature>/routes.ts` 导出 `registerXxxRoutes(app)`，用 `app.get/post/...` 把接口挂到上游传入的 Hono `app` 上；接口一律用 **`/api/custom/*`** 前缀（天然落在 wrangler 的 `run_worker_first: /api/*`，无需改路由配置）。
- 上游 `apps/worker/src/index.ts` 的最小改动包括：import + `registerXxxRoutes(app)`、把 `/api/custom/<feature>/` 纳入全局同源 CSRF 校验（`requireSameOriginUnsafe`），以及在 `workerProductRouteManifest()` 中排除该前缀（避免 `pnpm check:route-parity` 将仅 Worker 侧接口误报为 Go 端缺失）。
- 若需后台定时任务，不要在 `scheduled` 另起无界循环，而是像拼车提醒一样在 `apps/worker/src/cron.ts` 的 `runCronTick` 中复用同一 `CronBudget` 接入，并将 `cron.ts` 与 `index.ts` 的改动一起收进补丁（见 `patches/0002-mount-carpool-routes.patch`）。
- 复用上游 `requireAuth(request, env)` 鉴权、`http.ts` 响应助手、全局 locale middleware 与 `onError`。
- 自定义数据表与索引在 `apps/worker/src/custom/carpool/schema.ts` 与 `apps/worker/src/custom/ai-center/schema.ts` 用运行时 `CREATE TABLE IF NOT EXISTS` / 幂等 `ALTER TABLE` 懒建与补列（`ensureCarpoolSchema` / `ensureCarpoolCronSchema` / `ensureAiCenterSchema`），不占用上游迁移编号、不依赖 `wrangler d1 migrations apply` 流水线。

> 除补丁中登记的最小接入点外，只**引用（import）**上游函数、不散改上游文件。上游若改了被引用的签名或核心文件上下文，`pnpm check:cloudflare` / 同步时的 `git apply` 会直接报错，不会静默出错。

## 6. 如何加一个前端栏目

- 页面与组件全部放 `apps/web/src/custom/<feature>/`（已被排除保护）。
- 只有极少核心接入点需要动，且做成补丁：
  - `apps/web/src/App.tsx`：加懒加载 `<Route>`（`/carpool`、`/ai-center`）。
  - `apps/web/src/components/header.tsx`：加导航项（其中 `/ai-center` 仅在 Cloudflare 运行面显示）。
  - `apps/web/src/pages/subscriptions.tsx`：消费 `?aiSubscriptionId=<id>` 深链参数自动打开订阅详情弹窗。
- **保留客户端包体预算不放宽**：新增导航项不能破坏上游 `apps/web/scripts/check-client-bundle-budget.mjs` 压缩预算；本仓库通过 `patches/0004-client-lazy-loading.patch` 将 `SystemUpdateDialog` 与 `AddToCalendarDialog` 两个弹窗正文拆分为按需加载（配套新增 2 份 loader 单测及适配 4 份既有单测）来维持预算余量。
- 生成补丁时须显式指定锁定上游基线 `"${UPSTREAM_COMMIT}"`（且全部目标文件含新增文件已跟踪或先 `git add -N`），切勿直接运行无基线 `git diff` 覆盖补丁：
  `git diff "${UPSTREAM_COMMIT}" -- apps/web/src/App.tsx apps/web/src/components/header.tsx apps/web/src/pages/subscriptions.tsx > patches/0001-register-carpool-nav.patch`（完整 6 份补丁的生成命令见 `patches/README.md`；其中 `0006-go-security.patch` 为临时安全补丁，上游已修复时须移除以免降级）。

---

## 7. 本仓库的自定义功能：拼车

拼车 = 系统自带**家庭共享（cost-sharing）**的增强视图。二者**共用同一份订阅事实**（订阅上的 `cost_sharing_json`：成员与付款金额，并发写入走乐观锁与原子派生状态同步），因此双向同步；拼车独有数据存在 **7 张自定义表**中——其中**旧库已有 6 张拼车表**，本次升级新增**第 7 张**定时提醒调度进度表 `carpool_reminder_progress`（并对旧表 `carpool_notification_log` 幂等补 `kind` 列，共维护 4 个索引，均由 `apps/worker/src/custom/carpool/schema.ts` 懒建/幂等补列）：

| 自定义表 | 来源 | 用途 |
|---|---|---|
| `carpool_member_meta` | 旧库已有（6 表之一） | 车友上车/到期日、状态、计费周期、自定义天数、自动算到期、提醒天数、微信/邮箱、人民币实付 `amount_cny`、`reminded_for` 去重标记 |
| `carpool_subscription_meta` | 旧库已有（6 表之一） | 拼车订阅扩展信息（账号、卡尾号 `card_last4`） |
| `carpool_plan` | 旧库已有（6 表之一） | 拼车计划（分组） |
| `carpool_plan_subscription` | 旧库已有（6 表之一） | 拼车计划与订阅的多对一关联 |
| `carpool_notification` | 旧库已有（6 表之一） | 拼车专属 webhook 配置（独立于系统订阅通知） |
| `carpool_notification_log` | 旧库已有（6 表之一；升级补 `kind` 列） | 拼车通知日志（`kind` 区分 `reminder` 与 `test`，测试日志不污染定时冷却） |
| `carpool_reminder_progress` | **升级新增（第 7 张）** | 拼车定时提醒持久化进度、15 分钟并发租约、分页游标、轮转时间戳与 30 分钟失败冷却 |

代码与补丁映射：

| 部件 | 位置 |
|---|---|
| 拼车 API（`/api/custom/carpool/*`） | `apps/worker/src/custom/carpool/routes.ts`（读写与原子写入见 `store.ts`、`subscription-write.ts`、`notification-store.ts`） |
| 自定义表与懒迁移 | `apps/worker/src/custom/carpool/schema.ts`（含 Cron 低开销 `sqlite_master` 探测，以及旧库 6 表升级补齐第 7 张 `carpool_reminder_progress`、`kind` 列与索引） |
| 拼车定时提醒与预算调度 | `apps/worker/src/custom/carpool/reminders.ts`、`apps/worker/src/custom/carpool/reminder-progress.ts` |
| Worker 路由 + Cron 接入补丁 | `patches/0002-mount-carpool-routes.patch`（`apps/worker/src/index.ts` 同时挂载 `/api/custom/carpool/*` 与 `/api/custom/ai-center/state`，纳入同源 CSRF 并排除路由对等清单；`apps/worker/src/cron.ts` 接入拼车定时提醒） |
| 前端栏目 | `apps/web/src/custom/carpool/`、`apps/web/src/custom/ai-center/` |
| 路由/导航/深链注册补丁 | `patches/0001-register-carpool-nav.patch`（`App.tsx`、`header.tsx`、`pages/subscriptions.tsx`） |
| UI / i18n 守卫排除补丁 | `patches/0003-exempt-custom-dir-from-product-ui-guards.patch`（`check-form-field-layout.mjs`、`check-i18n-catalogs.mjs`） |
| 客户端预算与弹窗按需加载补丁 | `patches/0004-client-lazy-loading.patch`（保留客户端包体预算，按需加载 `SystemUpdateDialog` 与 `AddToCalendarDialog` 两个弹窗正文；含 4 个新增正文/loader 单测文件与 4 份既有单测适配，共 10 个文件） |
| 已过期订阅红色提示补丁 | `patches/0005-expired-subscription-colors.patch`（`subscription-status-badge.tsx`、`subscription-card.tsx` 及 `subscription-card.test.tsx`，恢复仅 `expired` 订阅的红色标签、相对日期提示与卡片边框） |
| Docker 端 Go / `x/net` 临时安全补丁 | `patches/0006-go-security.patch`（`Dockerfile`、`apps/docker-server/go.mod`、`apps/docker-server/go.sum`，对齐 Go `1.27.5` 与 `golang.org/x/net v0.64.0`；上游已修复时须移除该临时补丁以免同步降级） |

数据流：

```
家庭共享 UI ─┐                                   ┌─ 拼车 UI
            ├─►  subscriptions.cost_sharing_json ◄┤   （写这里 = 两边同步）
成员/金额 ───┘                                   └─ 扩展/计划/通知/进度 ─► 6 张旧拼车表 + 第 7 张调度进度表
```

### 拼车金额、提醒与通知行为说明

- **自定义分摊实付优先**：自定义分摊（`custom`）模式下，成员已存的人民币实付（`carpool_member_meta.amount_cny`，含 `0`）优先按月均额用于拼车应收与统计；家庭共享侧仅修改 `cost_sharing_json` 中的外币金额时**不会**清除该实付，如需变更或清除人民币实付须在拼车页编辑该成员金额。
- **均摊忽略历史实付**：均摊（`equal`）模式下，应收与统计统一按订阅币种与月均平分额计算，忽略历史已存人民币实付（库中 `amount_cny` 原值保留，切回自定义时可找回）。
- **关闭拼车联动关闭家庭收款提醒**：在拼车页关闭订阅拼车并保存时，会保留车友信息、不再计入应收与「进行中的拼车」，同时关闭该订阅已开启的家庭收款提醒（保留提前天数）；后续重新开启拼车**不会**自动恢复家庭收款提醒，需前往订阅页手动打开。
- **外发 Webhook 响应丢失重试**：定时提醒在收到对端 HTTP 2xx 响应后才提交 `reminded_for`、日志与游标；若对端已收到请求但响应超时或网络中断丢失，Worker 会记失败并进入 30 分钟冷却，窗口内冷却结束后的重试**可能重复发送**。

### 拼车 Cron 调度契约

- **统一预算与资源日志**：`apps/worker/src/cron.ts` 的 `runCronTick` 在共享同一 `CronBudget`（单 tick 上限 50 SQL / 50 外发请求）下执行上游任务与拼车提醒，并在每次 tick 结束时统一输出全 tick 资源日志 `cron_tick_resources`（同时保留上游 `cron_resources`）。
- **奇偶分钟防饥饿**：偶数分钟上游优先、奇数分钟拼车优先；任一侧故障相互隔离。
- **维护模式与未启用库**：`RENEWLET_MAINTENANCE_MODE === "true"` 时不调度、不外发、不写 D1；全新库未建拼车表时仅做 1 次 `sqlite_master` 探测即返回 `uninitialized`（不写 DDL）；旧库已有 6 张拼车表升级后首次 Cron 触发时按预算自动补齐第 7 张 `carpool_reminder_progress`、`carpool_notification_log.kind` 与索引。
- **窗口、批量、幂等与清理**：仅在用户本地 `09:00–09:59` 窗口提醒，按最久未服务公平轮转，单 tick 至多处理 1 位用户 1 批（≤ 20 人），发前硬性预留提交 SQL 与外发额度；发送成功后同一 D1 原子批次提交租约守卫、乐观并发 `reminded_for`、日志与游标，失败仅写 `kind='reminder'` 失败日志并进入 30 分钟冷却（保留窗口内游标）；剩余预算充足时限量回收孤儿行（每表每 tick ≤ 50 行）。

---

## 7.5 本仓库的自定义功能：AI 中心（Cloudflare 专用）

AI 中心提供多平台 AI 账号归档、作用域搜索与信用卡反查、套餐筛选/标价排序、有效到期与拼车费用核算视图，**仅在 Cloudflare Worker 运行面启用**：前端 `/ai-center` 导航入口通过 `isCloudflareRuntime` 控制显示，后端仅提供 `GET /api/custom/ai-center/state` 与 `PUT /api/custom/ai-center/state`（由 `patches/0002-mount-carpool-routes.patch` 在 `apps/worker/src/index.ts` 挂载、纳入同源 CSRF 校验并从 `workerProductRouteManifest` 排除；前端路由、导航与 `/subscriptions?aiSubscriptionId=` 详情深链由 `patches/0001-register-carpool-nav.patch` 接入 `App.tsx`、`header.tsx`、`pages/subscriptions.tsx`）。

### 核心语义与边界

- **AI 关联不改原数据**：关联、编辑元数据、配置套餐标价或移出 AI 中心仅原子写入 4 张 `ai_center_*` 表（受 `revision` 乐观锁与 `subscriptions.user_id` 归属守卫保护），**绝不修改或删除**上游 `subscriptions`、家庭共享 `cost_sharing_json` 或 `carpool_*` 表中的任何数据。可选覆盖字段留空时实时跟随拼车/订阅自动提取值，不固化覆盖。
- **搜索作用域、筛选与排序**：
  - **搜索范围**：平台视图与快捷栏目（如拼车、即将到期、已过期）下的手动搜索**仅限当前栏目范围**；**全部账号**视图下手动搜索为**全局**范围；点击信用卡触发的反查为**跨平台**检索。
  - **筛选方式**：平台内按**实际套餐精确筛选**；平台外视图（全部账号及拼车、即将到期、已过期等快捷栏目）按**美元月标价分档**筛选：`$10–20`（`$10.00–$20.00`）、`$100`（`$99.00–$100.00` 归 `$100`）、`$200`（`$199.00–$200.00` 归 `$200`），其他具体金额（如 `$4.99`、`$8`、`$40`、`$500`）按实际金额单独列出（并非单一「其他」选项），以及`未定价`。
  - **排序规则**：**已过期及 7 日内临期**账号优先展示；其余正常账号默认按美元月标价**降序**排列，可切换为**升序**。
- **套餐美元月标价规则**：
  - **仅用于筛选排序，不换算实付成本**：标价仅作为展示档位与排序依据，不换算也不替代实付成本；例如 Gemini Pro 实付 `720 JPY` 仍归 `$20` 档，统计汇总与拼车金额口径不变。
  - **共享、匹配与覆盖**：同用户、同平台 ID、同套餐名共享同一条标价，按规范化名称匹配；**手动覆盖优先**，留空即恢复本地预设；未知套餐或多档歧义套餐需手动指定（未指定前归入「未定价」）。
- **状态接口扩展**：`GET /api/custom/ai-center/state` 新增 `planPrices` 数组（元素结构 `{ platformId, plan, usdCents }`）；`PUT /api/custom/ai-center/state` 中 `planPrices` 为可选字段，不传时保留未删除平台的自定义配置，显式传入 `[]` 时清空全部自定义标价。
- **无额度管理与敏感凭据拦截**：AI 中心**不管理** API 额度/用量配额，也不保存密码、CVV、完整银行卡号或 API Key/Token（前后端契约拒绝完整卡号与明文凭据；前端隐私模式在视图层严格脱敏邮箱、卡名、尾号、原始订阅名与拼车成员名）。
- **拼车只读与金额语义**：AI 中心对拼车数据为**只读聚合**（成员微信/邮箱/备注不透传，仅提供前往 `/carpool?planId=...&subscriptionId=...` 与 `/subscriptions?aiSubscriptionId=...` 的跳转）。仅当订阅挂靠至少一个拼车计划且 `enabled=true` 时计为拼车；月均费用、**拼车月均应收（预计应收，非已收）**与预计个人承担均按 `subscriptionId` 去重计算一次（同时挂靠多个计划不重复计费），复用 `carpool-amounts` 口径，排除已过期/暂停/取消与一次性买断，缺失汇率时明确提示暂不可计算，绝不按 1:1 折算。

### 本地公开月价参考（2026-12-13 核对，非实时请求）

本地预设为静态参考表，运行时**不发实时请求**，常见整数档价（如 `$10`、`$20`、`$100`、`$200`）与保留实际美元小数及其他具体金额（如 Gemini Plus `$4.99`、ChatGPT Go `$8`、OpenCode Go Plus `$40`、ChatGPT Pro 500 `$500`）并存；官方调价、未知套餐或多档歧义（如裸 Gemini Ultra、裸 ChatGPT Pro）时可手动覆盖：

| 平台 | 参考套餐 / 档价 | 官方来源链接 |
|---|---|---|
| Gemini | Plus `$4.99`、Pro `$20`、Ultra 5x `$100`、Ultra 20x `$200` | <https://gemini.google/subscriptions/> |
| Claude | Pro `$20`、Max / Max 5x `$100`、Max 20x / Ultra `$200` | <https://claude.com/pricing> |
| ChatGPT | Go `$8`、Plus `$20`、Pro 100（5x）`$100`、Pro 200（20x）`$200`、Pro 500 `$500` | <https://openai.com/index/introducing-chatgpt-go/>、<https://help.openai.com/en/articles/6950777-what-is-chatgpt-plus>、<https://help.openai.com/en/articles/9793128-what-is-chatgpt-pro> |
| OpenCode | Go `$10`、Go Plus `$40` | <https://opencode.ai/go> |

### 自定义表（4 张 `ai_center_*` 表）

均在 `apps/worker/src/custom/ai-center/schema.ts` 通过 `ensureAiCenterSchema` 运行时幂等**增量懒建**（保留原有 3 张表并新增第 4 张 `ai_center_plan_price`，**无上游编号迁移**；共维护 4 个索引：原有排序索引 `idx_ai_center_platform_user_order`、`idx_ai_center_link_user_order`，订阅索引 `idx_ai_center_link_subscription`，以及新增标价排序索引 `idx_ai_center_plan_price_user_order`）：

| 自定义表 | 用途 |
|---|---|
| `ai_center_state` | 原有（3 表之一）：按 `user_id` 保存乐观锁版本号 `revision` 与创建/更新时间 |
| `ai_center_platform` | 原有（3 表之一）：用户级 AI 平台列表（内置默认平台与自定义平台）、置顶标记与展示顺序 |
| `ai_center_link` | 原有（3 表之一）：订阅与 AI 平台的关联记录及可选覆盖元数据（别名、邮箱、卡名、4 位卡尾号、套餐、登录方式、用途、账号状态） |
| `ai_center_plan_price` | **新增（第 4 张）**：按用户、平台 ID 与规范化套餐名保存自定义美元月标价（`usdCents`），供同套餐共享覆盖与筛选排序 |

---

## 8. xufei 专用验收与备份恢复注意事项

### 合并前本地验收（离线，不触碰远端 D1 / 不发真实通知）

以下为合并前待执行的本地离线检查入口（实际结果以合并前实测为准）：

- **守卫检查**：`pnpm check:file-lines`（手写文件 ≤ 800 行）、`pnpm check:route-parity`、`pnpm check:deploy`（含离线同步回放 `scripts/sync-renewlet-upstream-replay.test.mjs`）。
- **Cloudflare 类型与 Worker 真实单测**：`pnpm check:cloudflare`（包含 `@renewlet/cloudflare` 非性能单测，覆盖普通订阅与续订、0040→0048 本地合成迁移演练 `upgrade-migration.test.ts`、拼车路由/并发写入/定时提醒与全 tick 资源计数 `reminders*.test.ts`，以及 AI 中心本地识别、4 表懒建与 `planPrices` 存储/路由单测 `custom/ai-center/*.test.ts`）。
- **Web 与共享包单测**：`pnpm --filter @renewlet/shared test:run`、`pnpm --filter @renewlet/client test:run`（覆盖拼车前端与深链单测、AI 中心作用域搜索/套餐标价筛选排序/页面单测及 2 个按需加载弹窗 loader 单测）。
- **Cloudflare 离线构建与预算校验（不部署）**：`pnpm build:cloudflare`（执行前端构建、CSP 与 `check-client-bundle-budget.mjs` 压缩预算校验，并对 Worker 运行 `wrangler deploy --dry-run`，不会部署到远端）。
- **本地隔离独立 Playwright E2E（如需跑浏览器验收）**：仅使用独立配置指向本地回环 HTTP 站点，严禁指向生产或远端 Cloudflare 站点（均不污染线上巡检套件 `playwright.cloudflare-check.config.ts`）：
  - 类型检查：`pnpm typecheck:e2e`
  - 拼车用例发现（零凭据依赖）：`pnpm exec playwright test -c e2e/cloudflare-check/playwright.carpool.config.ts --list`
  - 拼车本地隔离执行：`RENEWLET_E2E_BASE_URL=http://127.0.0.1:8787 RENEWLET_E2E_EMAIL=<local-test-email> RENEWLET_E2E_PASSWORD=<local-test-password> pnpm exec playwright test -c e2e/cloudflare-check/playwright.carpool.config.ts`（可选 `RENEWLET_E2E_WRITE_SCOPE=readonly` 跳过合成写删用例）。
  - AI 中心用例发现（零凭据依赖）：`pnpm exec playwright test -c e2e/cloudflare-check/playwright.ai-center.config.ts --list`
  - AI 中心本地隔离执行（写入用例须显式开启 `RENEWLET_E2E_WRITE_SCOPE=temporary-write-delete` 且仅允许在隔离空合成用户上运行，未设置时仅跑只读导航/刷新/溢出校验）：`RENEWLET_E2E_BASE_URL=http://127.0.0.1:18795 RENEWLET_E2E_EMAIL=<isolated-empty-user-email> RENEWLET_E2E_PASSWORD=<isolated-empty-user-password> RENEWLET_E2E_WRITE_SCOPE=temporary-write-delete pnpm exec playwright test -c e2e/cloudflare-check/playwright.ai-center.config.ts`

### 备份、升级与回退红线

- **仅全量 D1 备份包含自定义数据（普通导出 / 云备份不含自定义表）**：Renewlet 的浏览器导入/导出与 WebDAV/S3 云备份（`renewlet-export` v1）仅导出上游表数据（`subscriptions` 及其基础 `cost_sharing_json`、`settings`、`customConfig`、`exchangeRateSnapshots`、私有图标资产），**不包含**任何 `carpool_*`（7 张表）或 `ai_center_*`（4 张表，含 `ai_center_plan_price`）自定义表；**只有全量 D1 备份/导出才包含全部自定义数据**。
- **升级前必须先做完整 D1 SQL 导出**：任何远端升级或排他迁移前，先按 `docs/cloudflare-workers-deploy.zh-CN.md` 执行 `wrangler d1 export` 导出完整 D1（涵盖上游表、全部 `carpool_*` 表及 4 张 `ai_center_*` 表），并妥善保存部署编排器记录的 D1 Time Travel `bookmark` 与旧 Worker `version-id`。
- **排他迁移后禁止单独回退 Worker**：包含 `_exclusive_` 排他迁移（如 0041/0044/0045/0046）或派生状态回填（v5）的升级落库后，**严禁**在 Cloudflare 控制台或 CLI 中单独回滚 Worker 版本而不恢复 D1；如需回退，必须先审查 checkpoint 之后的所有写入，再使用统一的 `pnpm cloudflare:deploy:recover`（先切维护模式并排空后台任务，D1 restore 成功后才回滚 Worker 与触发器；或用升级前完整 SQL 导出重建替代 D1 后按同一维护优先流程切换）。

---

## 9. 约定与坑

- **不要**把密钥写进 `wrangler.jsonc` 的 `vars`（`check:deploy` 守卫会拦）；密钥用 Cloudflare Secrets。
- **不要**改上游的 i18n `.po` 目录（有 `i18n:check` 守卫）；自定义栏目的文案先用内置字符串。
- 自定义接口务必按 `user_id` 隔离数据（复用 `requireAuth` 拿到的 `auth.user.id`）。
- 新增自定义目录 → 记得加进 `.upstream-sync-keep`。
- 改了上游核心文件 → 记得更新对应 `patches/*.patch`。
