"""記錄已到期的收件匣通知，供跨裝置顯示清除筆數。"""
import sqlalchemy as sa
from alembic import op

revision = "0019_inbox_expiry_records"
down_revision = "0018_inbox_pair_booking"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "inbox_expiries",
        sa.Column("item_id", sa.Integer(), primary_key=True),
        sa.Column("user_id", sa.Integer(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("purged_at", sa.DateTime(), nullable=False),
    )
    op.create_index("ix_inbox_expiries_user_time", "inbox_expiries", ["user_id", "purged_at"])


def downgrade() -> None:
    op.drop_table("inbox_expiries")
