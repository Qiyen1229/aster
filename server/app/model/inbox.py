"""收件匣：iPhone 捷徑（Apple Pay 交易、銀行簡訊、Siri）送來的待記帳項目，以及捷徑專用權杖。"""
from __future__ import annotations

from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, Index, Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from app.core.security import utcnow
from app.model.base import Base


class InboxToken(Base):
    """捷徑專用權杖：只能「送進收件匣」，不能讀取帳目；伺服器只存 SHA-256 雜湊，隨時可撤銷。"""

    __tablename__ = "inbox_tokens"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id", ondelete="CASCADE"), index=True)
    name: Mapped[str] = mapped_column(String(40))
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    # 權杖末四碼，讓使用者分辨是哪一組
    hint: Mapped[str] = mapped_column(String(8), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    # 這組權杖一共送進來幾次（App 顯示「已傳送 N 次資料」）
    use_count: Mapped[int] = mapped_column(Integer, default=0)


class InboxBooking(Base):
    __tablename__ = "inbox_bookings"

    item_id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id", ondelete="CASCADE"), index=True)
    shape: Mapped[str] = mapped_column(String(2000))
    merge_with_id: Mapped[int | None] = mapped_column(Integer, nullable=True)


class InboxItem(Base):
    """一則待記帳項目。App 確認記帳或略過後刪除；7 天沒處理自動清除。"""

    __tablename__ = "inbox_items"
    __table_args__ = {"sqlite_autoincrement": True}

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id", ondelete="CASCADE"), index=True)
    token_id: Mapped[int | None] = mapped_column(Integer, ForeignKey("inbox_tokens.id", ondelete="SET NULL"), nullable=True)
    # applepay／sms／siri／clipboard／share／quick／email／other
    source: Mapped[str] = mapped_column(String(16), default="other")
    text: Mapped[str] = mapped_column(String(1000), default="")
    amount: Mapped[str] = mapped_column(String(40), default="")
    merchant: Mapped[str] = mapped_column(String(120), default="")
    card: Mapped[str] = mapped_column(String(80), default="")
    # 捷徑傳來的交易時間（原樣保存，由 App 解析）
    occurred: Mapped[str] = mapped_column(String(40), default="")
    currency: Mapped[str | None] = mapped_column(String(16), nullable=True, default=None)
    source_event_id: Mapped[str | None] = mapped_column(String(128), nullable=True, default=None, index=True)
    event_at: Mapped[str | None] = mapped_column(String(64), nullable=True, default=None)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow, index=True)


class InboxExpiry(Base):
    """到期清除紀錄，只保留通知序號、帳戶歸屬與清除時間。"""

    __tablename__ = "inbox_expiries"
    __table_args__ = (Index("ix_inbox_expiries_user_time", "user_id", "purged_at"),)

    item_id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id", ondelete="CASCADE"))
    purged_at: Mapped[datetime] = mapped_column(DateTime)


class InboxDedupeKey(Base):
    """收件匣去重鍵（跨重試、Email 輪詢與已 ack／過期項目保留期間防重複）。"""

    __tablename__ = "inbox_dedupe_keys"
    __table_args__ = (UniqueConstraint("user_id", "dedupe_key", name="uq_inbox_dedupe_user_key"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id", ondelete="CASCADE"), index=True)
    dedupe_key: Mapped[str] = mapped_column(String(160))
    expires_at: Mapped[datetime] = mapped_column(DateTime, index=True)


class EmailForwardBinding(Base):
    """使用者專屬 Email 自動轉寄綁定（Cloudflare Email Routing Webhook）。"""

    __tablename__ = "email_forward_bindings"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id", ondelete="CASCADE"), unique=True, index=True)
    source_email: Mapped[str] = mapped_column(String(254))
    forward_token: Mapped[str] = mapped_column(String(40), unique=True, index=True)
    forward_address: Mapped[str] = mapped_column(String(120), unique=True, index=True)
    # pending_verify | verified
    status: Mapped[str] = mapped_column(String(24), default="pending_verify")
    verify_url: Mapped[str | None] = mapped_column(String(1000), nullable=True, default=None)
    verify_code: Mapped[str | None] = mapped_column(String(32), nullable=True, default=None)
    verify_received_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, default=None)
    last_received_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, default=None)
    received_count: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow, onupdate=utcnow)


class InboxBlockConfig(Base):
    """使用者收件匣封鎖規則（黑名單關鍵字與發送者／商家／關鍵字規則），供後端收件端直接擋掉通知與推播。"""

    __tablename__ = "inbox_block_configs"

    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    blacklist_json: Mapped[str] = mapped_column(Text, default="[]")
    block_rules_json: Mapped[str] = mapped_column(Text, default="[]")
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow, onupdate=utcnow)
