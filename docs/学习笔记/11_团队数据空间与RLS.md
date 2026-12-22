# 11 团队数据空间：RLS、SECURITY DEFINER 和 Actor

对应实现：EA-02a（2026-12-22），设计见 [ADR 0014](../adr/0014-团队数据空间与成员权限.md)。本笔记只解释实际代码里的做法，不另写一套示例逻辑。

## 1. 一条请求如何知道“我是哪个团队的谁”

1. FastAPI 依赖 `current_user` 用 Supabase Auth 验证 token，得到 `Principal(user_id)`（[dependencies.py](../../backend/src/app/presentation/dependencies.py)）。
2. 每个短事务开头执行 `set_config('app.user_id', ..., true)`，再调用数据库函数 `app.load_actor()`（[identity/infrastructure/repository.py](../../backend/src/app/modules/identity/infrastructure/repository.py) 的 `begin_actor`）。
3. `load_actor()` 对本人的有效成员行加 `FOR SHARE` 锁，返回 `active/removed/none`；Python 侧变成 `Actor(user_id, team_id, role, membership_epoch, display_name)`（[identity/domain/actor.py](../../backend/src/app/modules/identity/domain/actor.py)）。
4. 仓储从 Actor 注入 `:team`、`:me`，SQL 显式写 `team_id = :team`（为了走索引）；RLS 策略再用 `app.current_team_id()` 限定一次（为了安全）。

.NET 类比：Actor 像经过授权中间件后的 `ClaimsPrincipal`。差异是它不来自 JWT 声明，而是每个事务查数据库并加锁，所以管理员移除成员后，下一条语句就生效，不用等 token 过期。

## 2. 两类表，两种写法

| | 身份表（teams、team_members、team_invites、profiles） | 业务表（展会、客户、记录、草稿……） |
|---|---|---|
| RLS | ENABLE，不 FORCE | ENABLE 且 FORCE |
| app_runtime | 只有 SELECT | 逐表逐命令授权，UPDATE 只授列级 |
| 写入 | 只经 SECURITY DEFINER 函数 | app_runtime 在 RLS 下直接写 |

**SECURITY DEFINER** 函数以函数 owner（执行迁移的角色）的身份运行，类似 SQL Server 存储过程的 `EXECUTE AS OWNER`。身份表不 FORCE，所以 owner 身份的函数可以读写它们；但函数体只做白名单里规定的事（建团队、改角色、移除……），并且固定 `search_path = app, pg_temp`，防止调用方用同名对象劫持。白名单由 `tests/test_team_structure.py` 断言。

**FORCE** 让表 owner 也受策略约束。业务表 FORCE 之后，只有外键动作（级联删除、置空）还能绕过：PostgreSQL 执行参照完整性动作时不应用 RLS，测试 `test_fk_cascades_bypass_force_rls` 实测了这一点。

## 3. 为什么策略里写 `(SELECT app.current_team_id())`

直接写 `team_id = app.current_team_id()` 时，PostgreSQL 可能对每一行调用一次函数。包一层 `SELECT` 后，它被规划成 **InitPlan**：每条语句只算一次，结果当作常量。`test_current_team_id_is_an_initplan` 用 `EXPLAIN (VERBOSE)` 核对，计划里是 `One-Time Filter: ((InitPlan 1).col1 = ...)`，并且仍走 `leads_by_exhibition` 索引。

## 4. 列级授权和“为什么改归属列会报错”

`messages` 只授权 `UPDATE (resolution, routed_message_id, conversation_id, notes_holder_id, sequence)`。应用永远改不了 `team_id`、`created_by`，试图修改会得到 `42501 permission denied`，而不是悄悄成功。矩阵写在 [t0003 迁移](../../backend/alembic/versions/t0003_rls_grants_triggers.py) 的 `GRANT_MATRIX`，结构元测试逐项比对数据库实际授权。

## 5. 触发器把关确认

- 草稿触发器：只有 `pending` 草稿能改；编辑或确认要求确认人本人或管理员；确认时写 `confirmed_at = now()`。唯一例外是删除触发记录时外键把两列置空（app_runtime 没有这两列的 UPDATE 权限，只有外键动作能走到）。
- 客户触发器：版本必须正好加 1，`confirmed_draft_id` 必须指向本事务刚确认的草稿，`confirmed_data` 必须和草稿逐字相同。所以仓储 `confirm()` 先确认草稿、再用 `UPDATE ... FROM lead_drafts` 把草稿内容写进客户。

`now()` 在 PostgreSQL 里是**事务开始时间**，同一事务内多次调用相同，这正是“本事务内刚确认”的判断依据。

## 6. 错误怎么变成 HTTP

数据库函数和触发器用自定义 SQLSTATE 报错（`EA401` 需要管理员、`EA402` 需要本人或管理员、`EA409` 状态冲突……）。[db_errors.py](../../backend/src/app/shared/infrastructure/db_errors.py) 把它们翻译成 `Forbidden`/`NotFound`/`Conflict`，再由 `presentation/errors.py` 变成 403/404/409。服务层通常已经先检查过权限，数据库报错说明有并发变化或漏检，是第二道防线。

## 7. 动手验证

```powershell
npm run test:integration -- -k "team_structure or team_permissions"
```

会启动独立测试栈，用真实 Auth 账号和真实 `app_runtime` 连接跑结构元测试和权限测试。
