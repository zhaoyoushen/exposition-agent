# 数据库迁移规则

架构师决定（ADR 0014“迁移冻结规则”），适用于 `versions/` 中的全部迁移：

1. **提交即冻结**：迁移文件按“提交”冻结，以它第一次出现在历史中的那个提交为准（包括注释、格式和文件模式）。Git 历史无法知道哪些提交推送过，所以**新迁移要在一个提交里完整写好再推送**；本地尚未推送的提交可以 amend/squash（改写后历史里只剩最终版本）。
2. **变化写新 revision**：结构、权限、安全修复、降级修复，一律新建迁移文件，不改已有文件。分支上已经提交过的迁移写错了：把它恢复成首次提交时的内容，再新建一个修订号。
3. **只导入 alembic 和标准库**：迁移不导入应用代码，也不互相导入；应用代码会变，迁移必须永远按当初的样子重放。
4. **推送后不改写历史**：包含迁移的分支推送后不 rebase、不 force push；与 main 同步用 merge，不用 rebase。（改写历史会让检查看不到被改掉的“首次提交”，这是检查本身无法发现的缺口之一。）
5. **相关文件的修改需架构师书面批准（PO 规则）**：任何修改以下文件的 PR，必须先取得 Software Architect 的**书面**批准，PO 才做业务验收；没有书面批准不能合并：迁移检查脚本 `scripts/check_migrations_immutable.py` 及其测试 `backend/tests/test_migration_rules.py`（含测试使用的 `backend/alembic/versions.sha256`）；`backend/alembic/versions/`；Alembic 配置（`backend/alembic.ini`、`backend/alembic/env.py`、`backend/pyproject.toml` 的 `[tool.alembic]` 段）；调用 alembic 的地方（`backend/tests/test_migration_rules.py` 中 `CALL_SITES` 列出的文件，例如 `scripts/local_supabase.py`、`scripts/reset-app-schema.py`、`deploy/compose.yaml`、`backend/Dockerfile`）；实际加载集合测试 `backend/tests/test_migration_load_set.py` 及其驱动 `backend/tests/alembic_load_set.py`；CI 工作流（`.github/workflows/`）。PR 说明中写明改了哪些此类文件。其他任何例外同样需要架构师事先书面同意并在 PR 说明中写明。（检查无法防止有人在同一个 PR 里连检查一起改掉，这是第二个缺口。）
6. **修订号由协调者分配**：revision id 和文件名由协调者在每个任务说明中分配，worker 不自己挑“下一个编号”。同时有多个带迁移的任务时，按分配顺序合并：后一个迁移的 `down_revision` 指向前一个，后一个不能先于前一个合并；顺序必须改变时用新的 revision 解决，绝不修改已提交的迁移，否则向架构师申请例外。同名新增冲突（两个分支新增同名迁移）时，后合并的分支检查必定失败，不会静默通过。当前分配：`tb0005` = PR #16（EA-03）；`tb0006` = EA-22（提交回执：`sync_receipts.kind` 改为格式检查）；`tb0007` = EA-05+06（PR #41：`lead_drafts.included_message_ids`、`processing_runs.attempt_no`）；`tb0008` = EA-07（ADR 0014 增补 A：`messages.original_content`、`capture_kind`、`capture_group_id`，`content` 列级 UPDATE 和持有人策略，待处理部分索引）；`tb0009` = EA-18（`down_revision = tb0008`：`lead_drafts.updated_by`/`updated_at`/`ai_candidate_data`、草稿触发器、EA-12 的 `split_prompts`）；`tb0010` = EA-12 v2 拆空客户删除（`down_revision = tb0009`：替换 `leads_delete` 策略，拆空、从没确认过、没有待确认草稿的客户本团队成员都能删）；`tb0011` = EA-10（`down_revision = tb0010`：`profiles.sender_name` 和只写本人那一行的 `app.set_my_sender_name`）；`tb0012` = EA-09（`down_revision = tb0011`：`lead_drafts.source_conflicts`、`lead_drafts.card_facts`，只随 INSERT 写入）；`tb0013` = EA-02b 删除路径的三个索引（`down_revision = tb0012`：`messages(team_id, routed_message_id)`、`lead_drafts(team_id, trigger_message_id)` 两个部分索引和 `lead_drafts(team_id, lead_id)`，PO 2026-12-30 提前做）；`tb0014` = EA-CLOUD-05 删除用户（`down_revision = tb0013`：`CREATE OR REPLACE` 替换 `app._display_name`，已软删除的账号返回“已删除的用户”，必须在第一次运行 `scripts/delete-user.py` 之前上线）；EA-02b（PR #40）没有迁移；下一个需要迁移的任务的 revision 由协调者另行分配；EA-03b 不需要迁移。
7. **两个分支的迁移撞车时怎么办**（架构师决定，EA-SEC-04，QA R3）：
   - **预防**：revision id 和文件名由协调者分配（第 6 条）。
   - **同一个父 revision、文件名和 revision id 都不同**（两个分支各自在同一个 head 上新增迁移）：不需要例外。后合并的分支 merge main 之后，新增一个 Alembic merge revision（新文件，`down_revision = (两个 head)`，revision id 同样由协调者分配），不改任何已提交的迁移。同一个提交里还要：把代码期望的 revision（`app/shared/infrastructure/role_check.py` 的 `EXPECTED_SCHEMA_REVISION`）改成这个 merge revision；`versions.sha256` 保留两边的行（合并冲突时两边都留），再在末尾追加 merge revision 的一行。前提是两个迁移互不依赖；有依赖（例如改同一张表、顺序影响结果）时先问架构师。
   - **文件名相同或 revision id 相同**：两个迁移不能共存，后合并的分支必须放弃自己的迁移，冻结检查也一定失败。步骤：
     1. 停下，不改写历史、不 force push，报告架构师。
     2. 架构师书面同意后，协调者分配新的 revision id（和文件名）。
     3. 从最新的 main 新建分支，用新 id 重做这次改动（新迁移的 `down_revision` 指向 main 当前的 head，`EXPECTED_SCHEMA_REVISION` 和 `versions.sha256` 照新增迁移的规则同步），开新 PR；关闭旧 PR，两个 PR 互相写明链接；保留旧分支（不删除、不 force push）。
     4. 用旧分支建过的每个数据库都要重置（同一个 id、不同内容，运行时的版本检查发现不了）；协调者通知 QA 和各 worker，并写进开发记录。
     5. 新 PR 照常经过全部检查和评审。
8. **迁移自包含**（架构师决定，EA-SEC-04 收尾）：迁移文件不读取迁移目录（`versions/`）之外的文件，也不动态导入应用代码（`importlib`、`__import__`、`exec` 等绕过第 3 条的写法同样禁止）——否则迁移的实际行为会随其他文件变化，冻结检查看不到。自动检查到此为止（PO 决定），这一条由 Software Architect 在评审新迁移时检查。

执行方式：

- CI `migrations` 任务（每个 PR 和每次 push 到 main 都运行，不受路径过滤，`fetch-depth: 0`）：`scripts/check_migrations_immutable.py`（架构师批准的规则）。记 `base = merge-base(origin/main, HEAD)`（push 到 main 时用 `github.event.before`），条目为 `git ls-tree` 读出的（路径、模式、blob）：
  - (a) `base` 中 `versions/` 下的每个条目，HEAD 中必须相同；
  - (b) `git rev-list base..HEAD` 中，某提交有而它**所有父提交**都没有的路径，算该提交“引入”的迁移；每个引入的条目，HEAD 中必须仍有且相同。分叉前继承下来的文件（例如 main 后来删除的旧迁移）和 merge main 带进来的迁移都不算本分支引入，所以老分支 merge main 不会误报；
  - (c) HEAD 中 `versions/` 下的每个条目，要么与 `base` 中相同，要么与某次引入相同（挡住“改了继承来的迁移、main 删掉它、合并时又带回修改版”）；
  - (d) HEAD 和每次引入中，`versions/` 下的条目只能是模式 100644 的 `.py` 普通文件：符号链接（120000）、子模块（160000）、可执行位（100755）、其他扩展名都失败，并写明文件和模式（QA G7：符号链接可指向目录外的文件，之后改目标文件检查看不到）。

  失败时列出文件、“迁移提交后不能修改，请恢复原内容并新建修订号”和该文件首次提交的提交号与标题。比较 git blob：工作区 CRLF（被 `.gitattributes` 规范成 LF）不影响，提交进去的 CRLF、BOM、空行都算修改；删除后用相同内容重建通过，内容不同则失败。浅克隆、空的或不存在的 base 以退出码 2 失败并提示需要完整历史。

  配置文本守卫（只是提前提醒，migrations 任务不装 alembic）：`alembic.ini` 用 configparser 按键名解析，`[alembic]` 的 `script_location` 必须是 `%(here)s/alembic`，不能有 `version_locations`、`version_path_separator` 键（不做子串匹配，`recursive_version_locations` 不受影响，QA G9）；`backend/pyproject.toml` 用 tomllib 解析，不能有 `[tool.alembic]` 段（QA G5）。`env.py` 不再做文本检查。

  同一任务先运行 `tests/test_migration_rules.py`（临时 git 仓库构造历史的用例和调用点测试，都不需要 alembic）。

- CI `backend` 任务（路径过滤含 `backend/**`、`scripts/**`、`deploy/**`，生产迁移命令在 `deploy/compose.yaml`）：**实际加载集合测试** `tests/test_migration_load_set.py`。在 `backend/` 按生产方式运行 `python -m alembic upgrade head`（CLI 自己读取 `alembic.ini` 和 `pyproject.toml`，真的执行 `env.py`，运行时清除 `ALEMBIC_CONFIG`），之后用 `ScriptDirectory.walk_revisions()` 和 Alembic 加载的文件清单读出这次运行实际加载的迁移，断言恰好等于 HEAD 中 git 跟踪的 `versions/` 下的文件——多一个（别的目录里的迁移）或少一个（例如放进子目录而没被加载）都失败。它不猜配置写法：G5（`[tool.alembic]`）、G4（`env.py` 用拼接的属性名在运行时加目录）这类写法，结果都会体现在“实际加载了哪些文件”上。它使用 `local_users` 夹具，计入 `scripts/test-integration.py` 的数据库测试下限，不能被跳过；同一文件里有 G5、G4、子目录三个反例用例。**局限**：它只在 CI 的环境里运行一次；如果 `env.py` 按环境（环境变量、主机名、`APP_ENV` 等）有条件地加载额外的迁移目录，CI 里不满足条件，测试就发现不了——修改 `env.py` 属于第 5 条，由评审把关。
- **调用点测试**（`tests/test_migration_rules.py`，不需要数据库，两个任务都运行）：`CALL_SITES` 中每个调用 alembic 的地方（`scripts/local_supabase.py`、`scripts/reset-app-schema.py`、`scripts/configure-local.py`、`scripts/test-integration.py`、`deploy/compose.yaml`、`backend/Dockerfile`、`backend/tests/test_team_structure.py`）只能是 `python -m alembic upgrade head`，不带 `-c`、`-x`，不出现 `ALEMBIC_CONFIG`；扫描所有被跟踪文件，新的调用点必须加进列表，否则失败。这样实际加载集合测试验证的就是生产实际使用的启动方式（QA G6）。

- `versions.sha256`：每行是一个迁移文件的 SHA-256（按 LF 换行计算）和文件名，配合单元测试在本地提前发现改动（不需要 git 历史）。新增迁移时在末尾追加一行（例如 `sha256sum versions/<新文件>.py`，Windows 上先确认文件是 LF 换行）。修改已有行属于上面第 5 条。
- `tests/test_migration_rules.py` 中不需要 git 的部分：每个迁移文件都在列表里且哈希一致、列表没有多余的行，并检查导入。
- 运行时：API 启动、`/ready` 和每个新数据库连接都核对 `public.alembic_version` 恰好一行且等于 `app/shared/infrastructure/role_check.py` 的 `EXPECTED_SCHEMA_REVISION`；新增迁移时同步修改这个常量（单元测试断言它等于 alembic head）。
- 不在库里的 revision（`t0001`–`t0003`、`0001`–`0009`）由 `alembic/env.py` 报错并提示用 `scripts/reset-app-schema.py` 重置。

现在挡住 QA 三个绕过（EA-QA-09 B 第 2 轮）的分别是：**G5**（`pyproject.toml` 的 `[tool.alembic]`）—— 文本守卫提前失败，关掉文本守卫后实际加载集合测试仍失败；**G4**（`env.py` 用拼接的属性名在运行时加目录）—— 实际加载集合测试；**G7**（`versions/` 下的符号链接）—— 冻结检查规则 (d)，失败信息写明模式 120000。仍然只靠规则约束的两个缺口不变：改写已推送的历史（第 4 条）、在同一个 PR 里连检查一起改（第 5 条）。不在数据库中存迁移校验和。
