"""新增收件匣封鎖規則設定表（inbox_block_configs），讓後端收件端可直接擋掉已封鎖通知與推播。"""
import sqlalchemy as sa
from alembic import op

revision = "0020_inbox_block_configs"
down_revision = "0019_inbox_expiry_records"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "inbox_block_configs",
        sa.Column("user_id", sa.Integer(), sa.ForeignKey("users.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("blacklist_json", sa.Text(), nullable=False, server_default="[]"),
        sa.Column("block_rules_json", sa.Text(), nullable=False, server_default="[]"),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
    )


def downgrade() -> None:
    op.drop_table("inbox_block_configs")
