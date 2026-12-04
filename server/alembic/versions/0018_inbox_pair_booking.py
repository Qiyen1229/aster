"""保留收件匣合併的兩個來源，避免跨裝置各自入帳。"""
import sqlalchemy as sa
from alembic import op

revision = "0018_inbox_pair_booking"
down_revision = "0017_email_forward_binding"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("inbox_bookings", sa.Column("merge_with_id", sa.Integer(), nullable=True))


def downgrade() -> None:
    op.drop_column("inbox_bookings", "merge_with_id")
