"""展会公共原文与显式客户分配；沿用现有消息表的 RLS。"""

from alembic import op

revision = "0005"
down_revision = "0004"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("ALTER TABLE app.conversations ADD COLUMN exhibition_id uuid")
    op.execute("""UPDATE app.conversations c SET exhibition_id=l.exhibition_id
        FROM app.leads l WHERE l.id=c.lead_id AND l.owner_id=c.owner_id""")
    op.execute("ALTER TABLE app.conversations ALTER COLUMN exhibition_id SET NOT NULL")
    op.execute("ALTER TABLE app.conversations ALTER COLUMN lead_id DROP NOT NULL")
    op.execute("""ALTER TABLE app.conversations ADD CONSTRAINT conversation_exhibition_fk
        FOREIGN KEY(owner_id,exhibition_id) REFERENCES app.exhibitions(owner_id,id)
        ON DELETE CASCADE""")
    op.execute("""CREATE UNIQUE INDEX one_public_conversation
        ON app.conversations(owner_id,exhibition_id) WHERE lead_id IS NULL""")
    op.execute("""ALTER TABLE app.messages ADD COLUMN resolution text
        CHECK(resolution IN ('needs_selection','note','customer'))""")
    op.execute("ALTER TABLE app.messages ADD COLUMN routed_message_id uuid")
    # 删除客户后仍保留公共原文及 customer 状态，但不保留失效的消息外键。
    op.execute("""ALTER TABLE app.messages ADD CONSTRAINT routed_message_fk
        FOREIGN KEY(owner_id,routed_message_id) REFERENCES app.messages(owner_id,id)
        ON DELETE SET NULL (routed_message_id)""")


def downgrade() -> None:
    # 有公共会话就拒绝降级，避免为了恢复 NOT NULL 而删除已录入原文。
    op.execute("ALTER TABLE app.conversations ALTER COLUMN lead_id SET NOT NULL")
    op.execute("ALTER TABLE app.messages DROP COLUMN routed_message_id")
    op.execute("ALTER TABLE app.messages DROP COLUMN resolution")
    op.execute("DROP INDEX app.one_public_conversation")
    op.execute("ALTER TABLE app.conversations DROP COLUMN exhibition_id")
