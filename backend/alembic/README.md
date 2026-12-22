# 数据库迁移规则

架构师决定（ADR 0014“迁移冻结规则”），适用于 `versions/` 中的全部迁移：

1. **提交即冻结**：迁移文件按“提交”冻结，以它第一次出现在历史中的那个提交为准（包括注释、格式和文件模式）。Git 历史无法知道哪些提交推送过，所以**新迁移要在一个提交里完整写好再推送**；本地尚未推送的提交可以 amend/squash（改写后历史里只剩最终版本）。
2. **变化写新 revision**：结构、权限、安全修复、降级修复，一律新建迁移文件，不改已有文件。分支上已经提交过的迁移写错了：把它恢复成首次提交时的内容，再新建一个修订号。
3. **只导入 alembic 和标准库**：迁移不导入应用代码，也不互相导入；应用代码会变，迁移必须永远按当初的样子重放。
4. **推送后不改写历史**：包含迁移的分支推送后不 rebase、不 force push；与 main 同步用 merge，不用 rebase。（改写历史会让检查看不到被改掉的“首次提交”，这是检查本身无法发现的缺口之一。）
5. **相关文件的修改需架构师书面批准（PO 规则）**：任何修改以下文件的 PR，必须先取得 Software Architect 的**书面**批准，PO 才做业务验收；没有书面批准不能合并：迁移检查脚本 `scripts/check_migrations_immutable.py` 及其测试 `backend/tests/test_migration_rules.py`（含测试使用的 `backend/alembic/versions.sha256`）；`backend/alembic/versions/`；Alembic 配置（`backend/alembic.ini`、`backend/alembic/env.py`、`backend/pyproject.toml` 的 `[tool.alembic]` 段）；调用 alembic 的脚本（例如 `scripts/local_supabase.py`、`scripts/reset-app-schema.py`）；CI 工作流（`.github/workflows/`）。PR 说明中写明改了哪些此类文件。其他任何例外同样需要架构师事先书面同意并在 PR 说明中写明。（检查无法防止有人在同一个 PR 里连检查一起改掉，这是第二个缺口。）
6. **修订号由协调者分配**：revision id 和文件名由协调者在每个任务说明中分配，worker 不自己挑“下一个编号”。同时有多个带迁移的任务时，按分配顺序合并：后一个迁移的 `down_revision` 指向前一个，后一个不能先于前一个合并；顺序必须改变时用新的 revision 解决，绝不修改已提交的迁移，否则向架构师申请例外。同名新增冲突（两个分支新增同名迁移）时，后合并的分支检查必定失败，不会静默通过。当前分配：`tb0005` = PR #16（EA-03）；`tb0006` = 协调者分配的下一个需要迁移的任务（用户删除修复已推迟，不再预留）；EA-03b 不需要迁移。

执行方式：

- CI `migrations` 任务（每个 PR 和每次 push 到 main 都运行，不受路径过滤，`fetch-depth: 0`）：`scripts/check_migrations_immutable.py`（架构师批准的规则）。记 `base = merge-base(origin/main, HEAD)`（push 到 main 时用 `github.event.before`），条目为 `git ls-tree` 读出的（路径、模式、blob）：
  - (a) `base` 中 `versions/` 下的每个条目，HEAD 中必须相同；
  - (b) `git rev-list base..HEAD` 中，某提交有而它**所有父提交**都没有的路径，算该提交“引入”的迁移；每个引入的条目，HEAD 中必须仍有且相同。分叉前继承下来的文件（例如 main 后来删除的旧迁移）和 merge main 带进来的迁移都不算本分支引入，所以老分支 merge main 不会误报；
  - (c) HEAD 中 `versions/` 下的每个条目，要么与 `base` 中相同，要么与某次引入相同（挡住“改了继承来的迁移、main 删掉它、合并时又带回修改版”）。

  失败时列出文件、“迁移提交后不能修改，请恢复原内容并新建修订号”和该文件首次提交的提交号与标题。比较 git blob：工作区 CRLF（被 `.gitattributes` 规范成 LF）不影响，提交进去的 CRLF、BOM、空行都算修改；删除后用相同内容重建通过，内容不同则失败。浅克隆、空的或不存在的 base 以退出码 2 失败并提示需要完整历史。脚本还检查 `alembic.ini` 的 `script_location` 为 `%(here)s/alembic`、`alembic.ini` 和 `env.py` 不设置 `version_locations`（否则别的目录里的迁移不受检查）；backend 测试另用 Alembic 的 `ScriptDirectory` 断言实际生效的迁移目录只有 `versions/`。

  同一任务先运行 `tests/test_migration_rules.py` 中用临时 git 仓库构造历史的用例（不需要 alembic 的部分）。

- `versions.sha256`：每行是一个迁移文件的 SHA-256（按 LF 换行计算）和文件名，配合单元测试在本地提前发现改动（不需要 git 历史）。新增迁移时在末尾追加一行（例如 `sha256sum versions/<新文件>.py`，Windows 上先确认文件是 LF 换行）。修改已有行属于上面第 5 条。
- `tests/test_migration_rules.py` 中不需要 git 的部分：每个迁移文件都在列表里且哈希一致、列表没有多余的行，并检查导入。
- 运行时：API 启动、`/ready` 和每个新数据库连接都核对 `public.alembic_version` 恰好一行且等于 `app/shared/infrastructure/role_check.py` 的 `EXPECTED_SCHEMA_REVISION`；新增迁移时同步修改这个常量（单元测试断言它等于 alembic head）。
- 不在库里的 revision（`t0001`–`t0003`、`0001`–`0009`）由 `alembic/env.py` 报错并提示用 `scripts/reset-app-schema.py` 重置。
