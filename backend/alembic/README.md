# 数据库迁移规则

架构师决定（ADR 0014“迁移冻结规则”），适用于 `versions/` 中的全部迁移：

1. **提交即冻结**：迁移文件按“提交”冻结，以它第一次出现在历史中的那个提交为准（包括注释、格式和文件模式）。Git 历史无法知道哪些提交推送过，所以**新迁移要在一个提交里完整写好再推送**；本地尚未推送的提交可以 amend/squash（改写后历史里只剩最终版本）。
2. **变化写新 revision**：结构、权限、安全修复、降级修复，一律新建迁移文件，不改已有文件。分支上已经提交过的迁移写错了：把它恢复成首次提交时的内容，再新建一个修订号。
3. **只导入 alembic 和标准库**：迁移不导入应用代码，也不互相导入；应用代码会变，迁移必须永远按当初的样子重放。
4. **推送后不改写历史**：包含迁移的分支推送后不 rebase、不 force push；与 main 同步用 merge，不用 rebase。（改写历史会让检查看不到被改掉的“首次提交”，这是检查本身无法发现的缺口之一。）
5. **改检查本身要架构师评审**：任何修改 `scripts/check_migrations_immutable.py`、`tests/test_migration_rules.py`、`versions.sha256` 已有行或 CI `migrations` 任务的 PR，必须在 PR 说明中写明，并经 Software Architect 评审；其他任何例外同样需要架构师事先同意并在 PR 说明中写明。（检查无法防止有人在同一个 PR 里连检查一起改掉，这是第二个缺口。）

执行方式：

- CI `migrations` 任务（每个 PR 和每次 push 到 main 都运行，不受路径过滤，`fetch-depth: 0`）：`scripts/check_migrations_immutable.py` 执行唯一的规则——
  1. `base = merge-base(origin/main, HEAD)`（push 到 main 时用 `github.event.before`）；
  2. `versions/` 下每个文件的“初始内容”：`base` 里有就取 `base` 的版本，否则按 `git rev-list --reverse --topo-order base..HEAD` 从旧到新取它第一次出现的提交里的版本；
  3. HEAD 里必须仍有这个文件，且 git blob 和模式与初始内容相同，否则失败并列出文件：“迁移提交后不能修改，请恢复原内容并新建修订号”；
  4. 每个提交的文件清单用 `git ls-tree` 读完整树（不看 `git diff` 状态字母），所以合并提交里夹带的修改、删除后重建、改名都会失败。主干上已有的迁移和只在本分支上的迁移都适用；merge main 带进来的新迁移在 `base` 里，不受影响。

  同一任务先运行 `tests/test_migration_rules.py`：在临时 git 仓库里构造历史，覆盖只新增、后续提交修改、恢复原内容再新增、merge main、修改主干迁移、删除后重建、改名、合并提交夹带修改、只改模式、push 事件，以及 QA 的 U8（同时改迁移和哈希）与 C7（PR 第二个提交修改已推送的迁移）。
- `versions.sha256`：每行是一个迁移文件的 SHA-256（按 LF 换行计算）和文件名，配合单元测试在本地提前发现改动（不需要 git 历史）。新增迁移时在末尾追加一行（例如 `sha256sum versions/<新文件>.py`，Windows 上先确认文件是 LF 换行）。修改已有行属于上面第 5 条。
- `tests/test_migration_rules.py` 中不需要 git 的部分：每个迁移文件都在列表里且哈希一致、列表没有多余的行，并检查导入。
- 运行时：API 启动、`/ready` 和每个新数据库连接都核对 `public.alembic_version` 恰好一行且等于 `app/shared/infrastructure/role_check.py` 的 `EXPECTED_SCHEMA_REVISION`；新增迁移时同步修改这个常量（单元测试断言它等于 alembic head）。
- 不在库里的 revision（`t0001`–`t0003`、`0001`–`0009`）由 `alembic/env.py` 报错并提示用 `scripts/reset-app-schema.py` 重置。
