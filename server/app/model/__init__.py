"""匯入所有模型，讓 Base.metadata 與 Alembic 能找到全部資料表。"""
from app.model.ai_usage import AiUsage
from app.model.app_setting import AppSetting
from app.model.audit_log import AuditLog
from app.model.base import Base
from app.model.e2ee_push import PushSchedule, PushSubscription, SyncKey, SyncRekey, SyncRekeyRecord
from app.model.inbox import EmailForwardBinding, InboxBlockConfig, InboxBooking, InboxDedupeKey, InboxExpiry, InboxItem, InboxToken
from app.model.notify_channel import NotifyChannel
from app.model.password_reset import PasswordReset
from app.model.rate_limit import RateLimitHit
from app.model.refresh_token import RefreshToken
from app.model.sync_record import SyncRecord, SyncState
from app.model.user import ROLE_ADMIN, ROLE_USER, User

__all__ = ["AiUsage", "AppSetting", "AuditLog", "Base", "EmailForwardBinding", "InboxBlockConfig", "InboxBooking", "InboxDedupeKey", "InboxExpiry", "InboxItem", "InboxToken", "NotifyChannel", "PasswordReset", "PushSchedule", "PushSubscription", "RateLimitHit", "SyncKey", "SyncRekey", "SyncRekeyRecord", "RefreshToken", "SyncRecord", "SyncState", "User", "ROLE_ADMIN", "ROLE_USER"]
