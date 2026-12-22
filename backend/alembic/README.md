# 数据库迁移规则

架构师决定（ADR 0014“迁移冻结规则”），适用于 `versions/` 中的全部迁移：

1. **推送即冻结**：迁移文件一旦推送到任何远端分支，就按字节冻结（包括注释和格式）。
2. **变化写新 revision**：结构、权限、安全修复、降级修复，一律新建迁移文件，不改已有文件。
3. **只导入 alembic 和标准库**：迁移不导入应用代码，也不互相导入；应用代码会变，迁移必须永远按当初的样子重放。
4. **本地未推送的可以改**：从未推送过的迁移可以修改。
5. **例外**：需要架构师事先同意，并在 PR 说明中写明。

执行方式：

- `versions.sha256`：每行是一个迁移文件的 SHA-256（按 LF 换行计算）和文件名。新增迁移时在末尾追加一行（例如 `sha256sum versions/<新文件>.py`，Windows 上先确认文件是 LF 换行）。修改或删除已有行必须在 PR 说明中解释。
- `tests/test_migration_rules.py`（不需要数据库）：每个迁移文件都在列表里且哈希一致、列表没有多余的行（失败信息“迁移推送后不能修改，请新建修订号”），并检查导入。
- CI `migrations` 任务：`scripts/check_migrations_immutable.py` 要求 `git diff --name-status origin/main...HEAD -- backend/alembic/versions` 只有新增；唯一的例外是 PR #9 团队化基线重置删除的旧 `0001`–`0009`（按文件名写死），PR #9 合并后的下一个 PR 删除该例外。
- 运行时：API 启动、`/ready` 和每个新数据库连接都核对 `public.alembic_version` 恰好一行且等于 `app/shared/infrastructure/role_check.py` 的 `EXPECTED_SCHEMA_REVISION`；新增迁移时同步修改这个常量（单元测试断言它等于 alembic head）。
- 不在库里的 revision（`t0001`–`t0003`、`0001`–`0009`）由 `alembic/env.py` 报错并提示用 `scripts/reset-app-schema.py` 重置。
