# EA-02b 技术提案：录入人、记录时间、展会名称

日期：2026-12-23
状态：阶段 1 的提议（2026-12-23）；**已按下面的决定实现**，正文保留提议时的原文作为历史。实际实现以代码、ADR 0014 的两条修订和开发记录为准。

阶段 2 的决定（2026-12-23，经协调者转达）与本提议不同的地方：

- 客户行“录入人”改为**第一条记录**（`sequence` 最小）的录入人，没有记录时退回客户创建人（PO 决定；本提议第 2 节建议的是 `leads.created_by`）。与记录时间来自同一个 SQL 片段。字段名：客户行 `recorder_name`、`first_captured_at`、`first_captured_at_corrected`；记录行 `created_by_name`。
- Excel 三列放在**最后**（“备注”之后），表头“记录时间（展会当地时间）”（PO；本提议建议放最前、表头不带时区）。
- 界面按 Designer 样稿 18（PR #38，2d85f91）：任何宽度都不加列，每位客户下面一行“录入人 · 记录时间”；“时间已校正”用 `StatusChip tone="note"`。
- 索引：按预先定下的规则测量（见开发记录）；本故事不带迁移，tb0007 归 EA-05+06，需要的索引随后以 tb0008 的小 PR 补上。

依据：PO backlog EA-02（经协调者 2026-12-23 转交）、[ADR 0014](adr/0014-团队数据空间与成员权限.md) 第 2、3、10、12 节和实现复核“延后”一行、[states.md](ux/states.md) §1.1、§4、§5 和通用规则“时区名称”、[questions-for-po.md](ux/questions-for-po.md) Q7、样稿 05、12。

## 0. 结论先说

- **不需要新增列。** `messages` 的采集时间三列（`client_captured_at`、`captured_at`、`captured_at_corrected`）和 `exhibitions.timezone` 已在基线 `tb0002` 里；服务端校正规则 `resolve_captured_at` 已在 EA-02a 实现，提交接口已接受 `client_captured_at`。
- **要改的规则**：可信范围下限从 7 天改为 **90 天**（PO 任务说明；`states.md` §1.1 “服务器接受 90 天以内的记录时间”）。这推翻了 ADR 0014 P3 的“7 天”，需要在 ADR 里记一条修订（见第 7 节）。只改代码常量，不改数据库。
- **迁移 tb0007 只在索引评估得出需要时才写**，内容只有删除路径上的外键索引（第 5 节）。迁移属于受控文件，需要架构师对最终增量的书面批准。
- **接口只加字段，不删不改**；读取时用已有的 SECURITY DEFINER 函数 `app.team_member_names()` 取当前显示名。

## 1. 数据结构与时间来源

| 项 | 现状 | EA-02b |
|---|---|---|
| `messages.client_captured_at` | 有，手机原样上报，可空 | 不变 |
| `messages.captured_at` | 有，`NOT NULL`，实际采用的记录时间 | 不变；列表、详情、Excel 的“记录时间”都取它 |
| `messages.captured_at_corrected` | 有，`CHECK (corrected = false OR client_captured_at IS NOT NULL)` | 不变；只在应用里显示“时间已校正” |
| `exhibitions.timezone` | 有，`varchar(100) NOT NULL`，写入时由领域对象用 `ZoneInfo` 校验 IANA 名 | 不变；展会时区就存在这里 |
| 可信范围 | `[接收时间 - 7 天, 接收时间 + 5 分钟]`（`leads/domain/capture_time.py`） | 改为 `[接收时间 - 90 天, 接收时间 + 5 分钟]`，两端包含 |

**接收时间**仍取数据库事务的 `now()`（不用应用服务器时钟）。

**EA-08 之前用什么时间。** 现在没有本地队列，网页是在线直接提交，前端**不发** `client_captured_at`。按 ADR 0014 的 NULL 语义，这时 `client_captured_at = NULL`、`captured_at = 接收时间`、`captured_at_corrected = false`。也就是说，EA-08 之前“记录时间”就是服务器收到这条记录的时间，“时间已校正”在真实使用中不会出现。

- 为什么不现在就让前端发 `Date.now()`：那是“点提交时的手机时间”，不是“第一次存到手机的时间”；在线提交时它和服务器时间几乎一样，却会把手机时钟错误带进来，产生没有意义的“已校正”。EA-08 的本地队列记下首次保存时间后，同一个字段直接接上，服务端不用再改。
- “时间已校正”的显示和规则仍然完整实现，测试通过接口直接传 `client_captured_at`（超出范围的值）来覆盖。
- 随手记分配给客户时，三列随 INSERT 一起复制（EA-02a 已实现），记录时间不因分配而变。

**客户的“记录时间”** = 客户会话里 `sequence` 最小的那条记录的 `captured_at`（PO P2，ADR §10）。删掉第一条后自动变成剩下的第一条。客户还没有任何记录时为空。列表行上的“时间已校正”跟随这同一条记录的 `captured_at_corrected`。

## 2. 显示名怎么取

- 显示名 = `coalesce(nullif(trim(profiles.name), ''), split_part(auth.users.email, '@', 1))`，由已有的 `app._display_name` / `app.team_member_names()` 计算（ADR §2）。**读取时计算，不在记录里存名字**，改名后列表和 Excel 立即显示新名字（Q12）。
- **为什么不能直接 join `profiles`**：`profiles` 是身份表，`app_runtime` 的 SELECT 策略是 `user_id = ME`，只能读到自己的行；`auth.users` 对 `app_runtime` 完全不可读。直接 join 会让别人的名字全部变成空。所以必须经白名单里的 definer 函数 `team_member_names()`：它只读身份表和 `auth.users`，只返回当前团队（`current_team_id()`）的成员，包括已移除的（规则 4）。**不新增 definer 函数，不改函数白名单和授权矩阵。**
- 做法沿用 `SqlLeadRepository.member_names()`：每个请求调用一次函数，得到 `{user_id: display_name}`，在服务层合并到行上。团队只有几个人，一次查询代价固定；10,000 行导出也只调用一次。
- 客户行的“录入人” = `leads.created_by`（ADR §10）；详情里每条记录的录入人 = 该条 `messages.created_by`。

  注意一个边角：管理员把“被移除成员转来的随手记”分配给**新建**客户时，客户的 `created_by` 是管理员，第一条记录的 `created_by` 是原作者。按 ADR §10，列表/Excel 显示管理员（客户创建人），详情时间线显示原作者。**请架构师确认**是否保持 ADR §10 的定义，还是改为“第一条记录的录入人”（后者和“记录时间取第一条记录”口径一致，SQL 同样简单）。

## 3. 接口变化（只加字段）

### `GET /api/v1/exhibitions/{id}/leads`

响应顶层加 `exhibition_timezone`；每个 item 加：

| 字段 | 类型 | 含义 |
|---|---|---|
| `created_by_name` | `string` | 客户创建人的当前显示名 |
| `first_captured_at` | `string \| null`（ISO 8601，UTC） | 第一条记录的 `captured_at`；没有记录时为 `null` |
| `first_captured_at_corrected` | `boolean` | 第一条记录的 `captured_at_corrected`；没有记录时为 `false` |

SQL：在现有列表查询上 `JOIN app.conversations c ON c.team_id = l.team_id AND c.lead_id = l.id`（`UNIQUE (team_id, lead_id)`），再 `LEFT JOIN LATERAL (SELECT captured_at, captured_at_corrected FROM app.messages m WHERE m.team_id = l.team_id AND m.conversation_id = c.id ORDER BY m.sequence LIMIT 1)`，走已有的 `message_sequence_unique (team_id, conversation_id, sequence)` 索引，每个客户一次索引查找。排序和分页不变（`updated_at DESC, id`）。字段名最终以架构师意见为准。

### `GET /api/v1/leads/{id}`

加 `created_by_name`、`exhibition_timezone`、`first_captured_at`、`first_captured_at_corrected`；`messages[]` 每条加 `created_by_name`（`captured_at`、`captured_at_corrected` 现在已经随 `m.*` 返回，前端改用它们，不再用 `recorded_at` 显示）。`GET /conversations/{id}/messages`（翻页）同样每条加 `created_by_name`。

### `GET /api/v1/exhibitions/{id}/export.xlsx`

三列见第 4 节；响应头、上限 10,000、跳过不合规行的语义都不变。

### `POST /api/v1/conversations/{id}/messages`

请求不变；`client_captured_at` 的说明从“7 天”改为“90 天”。

## 4. Excel

**列顺序**（PO 2026-12-23 最终决定：三列放在**最后**，接在“备注”之后，顺序记录时间、展会名称、录入人；顺序只在 `export.py` 的 `COLUMNS` 里定义）：

`公司 | 联系人 | 国家 | 城市 | 联系方式 | 业务类型 | 产品 | 需求 | 数量 | 起订量 | 目标价格 | 交付要求 | 下一步 | 负责人 | 跟进日期 | 跟进日期原话 | 备注 | 记录时间（展会当地时间） | 展会名称 | 录入人`

- **记录时间**：`captured_at` 按 `exhibitions.timezone` 换算（Python `zoneinfo`：`captured_at.astimezone(ZoneInfo(tz))`，夏令时由 tz 数据库处理），去掉时区后写成 Excel **日期时间单元格**，`number_format = "yyyy-mm-dd hh:mm"`，显示为 `YYYY-MM-DD HH:mm`，在 Excel 里可以按时间排序和筛选。不是外部文本，没有公式注入问题。（架构师已定：日期单元格，**值**截断到分钟，列宽固定不显示 `####`。）
- 秒以下截断（不四舍五入），和应用里显示的分钟一致。
- 没有记录的已确认客户（确认后记录全被删掉）：记录时间留空。
- **不标“时间已校正”**（Q13）。
- **展会名称**：`exhibitions.name` 的当前值，文本单元格（经 `ILLEGAL_CHARACTERS_RE` 和 `data_type = "s"`，防公式）。一次导出只有一个展会，每行相同。
- **录入人**：当前显示名，文本单元格，同上防公式（名字是用户输入）。
- 表头写“记录时间（展会当地时间）”，不写时区英文名（PO、Designer 已定）。
- 存量的时区值如果不是合法 IANA 名（只可能来自绕过应用直接写库）：退回 UTC 并记日志，不让导出 500。
- 行顺序不变（`updated_at DESC`）。

## 5. 界面（请 Designer 出样稿或确认）

**范围**：EA-02b 只在现有页面上加“录入人”“记录时间”和“时间已校正”，并把应用里的时间改成展会时区（Q7 已并入 EA-02b）。样稿 05 的手机卡片行属于 EA-19（R3），本故事不做。

### 客户列表（`components/lead-list.tsx`）

- 桌面表格在“状态”后加两列：**录入人**、**记录时间**。
- 手机（现在隐藏 `lead-record-extra` 列的宽度）：在“公司”单元格下面加一行小字：`王小雨 · 03-12 10:14`，与样稿 05 的 `.meta` 行同一写法（头像圆点不做）。
- 时间格式：列表行写 `MM-DD HH:mm`（样稿 05 的写法），按展会时区；不在每行重复时区名（顶部条已经显示“· 中欧时间”）。客户还没有记录时显示“—”。
- **“时间已校正”**：写在该行时间后面，样式按 `visual-direction.md` 的“灰色标签”。注意样稿 05 用的是 `--signal-ink` 颜色，与 `visual-direction.md`、`ia-and-flows.md` 写的“灰色标签”不一致，**请 Designer 定一个**。只在应用里出现，Excel 没有。
- 悬停/读屏：标签带 `title`/`aria-label`“记录时间已校正：手机上报的时间超出可信范围，已改用服务器收到的时间”。文案请 Designer 定。

### 客户详情（`components/lead-detail.tsx`）

- 每条记录的标题行从 `第 N 条 · <recorded_at 本地时间>` 改为 `第 N 条 · <录入人> · <captured_at，展会时区 MM-DD HH:mm> <时区通称>`，被校正的记录后面加同样的“时间已校正”标签。时区通称按 `states.md` 通用规则“时区名称”（`longGeneric` → `long` → IANA 名）。
- “未命名客户 · 03-12 10:14”改用 `first_captured_at` 并按展会时区显示。

### 随手记（`components/exhibition-conversation.tsx`）

- 只把时间改为 `captured_at` 并按展会时区显示（Q7），不显示录入人（都是自己的）。

### 不在本故事

- 核对页“跟进日期”下的“记录时间已校正，请核对这个日期”（states.md §3 的 10-08 行，标为 EA-08）不做。
- 导出前提示面板、导出中/成功/失败状态（states.md §5）属于 EA-19/EA-20 的列表重做；本故事只改 Excel 内容。**请 PO 确认**这一划分。

## 6. 1 万条性能抽查和删除路径的索引评估

ADR 0014 第 12 节第 21 项（非门槛）和实现复核“延后”一行：`messages.routed_message_id`、`lead_drafts.trigger_message_id`、`lead_drafts.lead_id` 的索引在 1 万条抽查时评估。

### 怎么跑

1. 新增本机脚本 `scripts/perf-ea02b.py`（不进 CI，沿用 `configure-local.py` 的保护，只接受 `127.0.0.1:54322`）：
   - 用迁移角色在一个测试团队（两个本机测试账号，事后按 `team_support.delete_test_users` 清理）里批量造**虚构**数据：1 个展会，10,000 个已确认客户，每个客户 3 条记录、1 份已确认草稿和 1 次成功运行；另有 2,000 条随手记，其中一半已分配（`routed_message_id` 有值）。再造一个 10,000 客户的第二个团队，模拟“别的团队的数据也在同一张表里”（外键动作不受 RLS 约束，扫的是全表）。
   - 以 `app_runtime` 身份、经真实服务层测量（每项重复 5 次取中位数）：列表首页（offset 0）、深分页（offset 9,900）、`export_rows` + `export_workbook` 总耗时和峰值内存（`tracemalloc`）、删除一个客户、删除一条客户记录、删除一条随手记原文。
   - 对上面每条 SQL 跑 `EXPLAIN (ANALYZE, BUFFERS)`。DELETE 的输出会列出每个外键约束触发器的耗时（`Trigger for constraint ...`），这正好回答“删除时哪个外键在扫全表”。同时确认列表的 LATERAL 子查询走 `message_sequence_unique`、`current_team_id()` 仍是 InitPlan。
2. **对比基线**：同一脚本先在 main（EA-02b 之前）上跑列表和导出，再在本分支上跑，验收口径“同量级”（ADR 第 21 项）。
3. **索引对比**：在一个会回滚的事务里逐个建候选索引，重跑删除测量，记录前后差异。spike 不推送。

### 候选索引（阅读代码后的预判，以测量为准）

PostgreSQL 不会给外键的**引用方**自动建索引；删除被引用的行时，外键动作要在引用表里找引用它的行，没有索引就全表扫描，而且不受 RLS 过滤（扫的是所有团队的数据）。

| 删除动作 | 触发的外键 | 引用方现有索引 | 候选 |
|---|---|---|---|
| 删一条记录（含删客户时级联删记录） | `messages.routed_message_id → messages` `SET NULL` | 无 | `messages(team_id, routed_message_id) WHERE routed_message_id IS NOT NULL`（部分索引，只含已分配的随手记，很小） |
| 同上 | `lead_drafts(…, trigger_message_id, …) → messages` `SET NULL` | 无（`one_pending_draft` 是 `(team_id, lead_id)` 的部分索引） | `lead_drafts(team_id, trigger_message_id) WHERE trigger_message_id IS NOT NULL` |
| 同上 | `conversation_summaries(team_id, through_message_id) → messages` `CASCADE` | 主键是 `(team_id, conversation_id)` | `conversation_summaries(team_id, through_message_id)` |
| 同上 | `processing_runs(team_id, message_id, …)` `CASCADE` | `runs_by_message` 已有 | — |
| 删客户 | `lead_drafts(team_id, lead_id) → leads` `CASCADE` | 只有 pending 的部分索引 | `lead_drafts(team_id, lead_id)` |
| 删客户时级联删草稿 | `leads(team_id, confirmed_draft_id) → lead_drafts`（NO ACTION 检查）、`processing_runs(team_id, draft_id)` `SET NULL` | 无 | `leads(team_id, confirmed_draft_id)`、`processing_runs(team_id, draft_id)`，视测量决定 |
| 删客户 | `conversations(team_id, lead_id)`、`messages(team_id, conversation_id, …)` | 唯一约束已覆盖 | — |

预期：删一个有 3 条记录的客户时，前三行每条记录各扫一次 `messages`/`lead_drafts`/`conversation_summaries` 全表，1 万客户（约 3 万条记录、两团队约 6 万条）下是毫秒到几十毫秒级，随数据量线性增长。只有测量证明是删除耗时的主要部分时才加索引；加了的索引全部放进 **tb0007**（`CREATE INDEX`，不用 `CONCURRENTLY`，因为迁移在事务里执行、目前没有真实数据；`downgrade` 删除这些索引），由架构师书面批准。结论（包括“不加”）写进开发记录、开发计划和 ADR 0014 的“延后”一行。

**索引对写入的代价**：每次插入记录/草稿多维护一到两个小索引；部分索引只覆盖有值的行，代价更小。

## 7. 要改的文件（阶段 2，批准后）

- 后端：`leads/domain/capture_time.py`（90 天）、`leads/presentation/router.py`（说明文字）、`leads/infrastructure/repository.py`（列表 LATERAL、导出取展会名和时区）、`leads/application/service.py`（合并显示名、导出行）、`leads/infrastructure/export.py`（三列、日期单元格、时区换算）。
- 前端：`lead-list.tsx`、`lead-detail.tsx`、`exhibition-conversation.tsx`、`lib/lead-fields.ts`（类型），新增一个按展会时区格式化时间的小工具（复用 `exhibition-context.ts` 的 `Intl` 写法）。
- 迁移（仅在需要时）：`backend/alembic/versions/tb0007_*.py` 和 `versions.sha256`——**受控文件**。
- 测试：
  - 单元：`resolve_captured_at` 的 90 天边界（正好 90 天采用、多 1 微秒校正、+5 分钟两侧）；Excel 三列的顺序、日期单元格格式、时区换算（含夏令时切换前后各一条）、名字以 `=` 开头仍是文本。
  - 数据库（`TEST_LOCAL_SUPABASE=1`）：ADR 第 12 节第 4 项的 Excel 子项（删除第一条记录后记录时间变成下一条）、第 8 项最后一条（被移除成员 a3 的客户在列表和 Excel 显示 a3 当前名字）、第 12 项的显示名子项（a1 姓名为空 → 邮箱前缀；改名后列表和 Excel 都是新名字；a2 仍读不到 a1 的 profile 行）、第 12 项的 Excel 子项（取第一条记录时间、不带标记）、列表返回 `recorded_at_first_corrected = true`（直接传超出范围的 `client_captured_at`）、跨团队导出不含别的团队的名字。新增数据库测试会让 `scripts/test-integration.py` 的 `MIN_DB_TESTS` 上调——**也是受控文件**。
  - 前端单元测试：列表和详情按展会时区显示（手机时区与展会时区不同）、校正标签只在 `true` 时出现。
- 文档：开发计划勾选/说明、开发记录、技术方案（接口字段、采集时间 90 天、Excel 列）、ADR 0014 修订说明（P3 的 7 天 → 90 天，标明来源；“延后”一行写评估结论；如改动 §10 的录入人口径也记在这里）。不新增 ADR（按既定方案补接口；90 天是 PO 规则数值修改）——是否需要单独 ADR 由架构师决定。

## 8. 需要别人决定的事

| # | 问题 | 谁 | 我的建议 |
|---|---|---|---|
| 1 | P3 由 7 天改为 90 天，确认并在 ADR 0014 记修订 | 架构师（PO 已在任务说明中给出 90 天） | 照改；ADR 加修订说明 |
| 2 | 客户行“录入人”取 `leads.created_by` 还是第一条记录的 `created_by`（第 2 节边角） | 架构师 / PO | 保持 ADR §10（客户创建人），与“谁能删除整个客户”的口径一致 |
| 3 | Excel 记录时间用日期单元格还是文本 | 架构师 | 日期单元格 |
| 4 | Excel 三列放最前还是最后；表头是否带时区 | PO / Designer | 已定：放最后（“备注”之后），表头“记录时间（展会当地时间）” |
| 5 | “时间已校正”标签颜色（灰色 vs 样稿 05 的 signal-ink）、手机列表行的写法、详情时间线写法 | Designer | 按第 5 节，出样稿或确认 |
| 6 | 前端在 EA-08 之前不发 `client_captured_at` | 架构师 | 不发 |
| 7 | 导出前提示等状态留给 EA-19/EA-20 | PO | 是 |
| 8 | 索引是否进 tb0007 | 架构师（看测量结果） | 按测量，只加证明有用的 |
