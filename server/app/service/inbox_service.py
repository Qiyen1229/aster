"""收件匣：捷徑權杖管理、接收捷徑送來的項目、列出與確認。

- 權杖格式 clr_ 加 32 個隨機字元，資料庫只存 SHA-256；建立時回傳一次，之後只顯示末四碼
- 權杖只能「送進收件匣」，不能讀取任何帳目
- 確認（ack）時才刪除，並回傳實際刪除的 id；帳目寫入與防重複由客戶端處理
- 7 天沒處理的項目自動清除；每人最多 500 筆待處理、10 組權杖
"""
from __future__ import annotations

import hashlib
import json
import re
import secrets
import unicodedata
from datetime import datetime, timedelta, timezone

from sqlalchemy import delete, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, aliased

from app.core.request_info import ClientInfo
from app.core.security import utcnow
from app.model import InboxBlockConfig, InboxBooking, InboxDedupeKey, InboxExpiry, InboxItem, InboxToken, User
from app.repository.sync_repository import SyncRepository
from app.schema.inbox import BookingRequest, HookItem, InboxBlockConfigIn, InboxBlockRuleIn
from app.service.audit_service import AuditService
from app.service.errors import ServiceError

TOKEN_PREFIX = "clr_"
MAX_TOKENS = 10
MAX_PENDING = 500
RETENTION = timedelta(days=7)
RETRY_DEDUPE_WINDOW = timedelta(seconds=90)

_HARD_NOISE_RE = re.compile(
    r"驗證碼|動態密碼|安全碼|驗證密碼|\bOTP\b|登入成功|成功登入|登入通知|裝置登入|密碼變更|修改密碼",
    re.IGNORECASE,
)
_PROMO_NOISE_RE = re.compile(
    r"雙11|雙十一|雙12|雙十二|購物節|滿額抽|抽好禮|回饋送|限時特惠|好康優惠|專屬優惠|刷卡金回饋|行銷活動|紅利點數|折抵活動"
    r"|立即登錄|登錄活動|參加抽獎|申請信貸|信貸專案|貸款試算|手續費優惠|手續費折抵|免收手續費|帳單已產|電子帳單|繳款提醒|繳費提醒|對帳單"
    r"|(?:單筆|累積|滿額)消費.{0,12}(?:享|送|贈|回饋)|現金回饋(?!已入帳)|刷.{0,10}卡.{0,8}享.{0,8}(?:優惠|回饋|折扣)",
    re.IGNORECASE,
)
_CONDITIONAL_PROMO_RE = re.compile(
    r"(?:單筆|累積|滿額)消費.{0,12}(?:享|送|贈|回饋)|(?:刷卡|消費)滿\s*(?:NT\$|NTD|TWD|\$)?\s*[\d,]+|刷.{0,10}卡.{0,8}享.{0,8}(?:優惠|回饋|折扣)",
    re.IGNORECASE,
)
_TX_SIGNAL_RE = re.compile(
    r"消費|刷卡|付款|扣款|扣帳|簽帳|交易|授權|請款|轉帳|轉出|轉入|入帳|存入|匯款|提款|提領|支付|儲值|加值|繳費|繳款|退款|退貨|退刷"
    r"|NT\$|NTD|TWD|USD|JPY|EUR|HKD|KRW|GBP|SGD|AUD|THB|CNY|RMB|新台幣|新臺幣|台幣|臺幣"
    r"|\b(?:payment|charged|purchase|receipt|order|transaction|paid|debit|refund)\b",
    re.IGNORECASE,
)
_DIGIT_RE = re.compile(r"\d")
_ACTUAL_TX_RE = re.compile(
    r"(?:消費|刷卡|付款|扣款|扣帳|簽帳|交易|轉帳|轉出|轉入|入帳|存入|匯款|提款|支付|儲值|退款)"
    r"[^\n。]{0,40}?(?:(?:NT\$|NTD|TWD|USD|JPY|EUR|HKD|KRW|GBP|SGD|AUD|THB|CNY|RMB|新台幣|新臺幣|台幣|臺幣|[¥￥€£₩$])\s*[\d,]+|[\d,]+(?:\.\d+)?\s*(?:元|圓))",
    re.IGNORECASE,
)


_NOISE_EXEMPT_RE = re.compile(r"(?:免|無需|不需|不須)(?:輸入|使用)?(?:驗證碼|動態密碼|安全碼|驗證密碼|OTP)", re.IGNORECASE)
_EMAIL_CURRENCY_AMT_RE = re.compile(
    r"(?:NT\$|NTD|TWD|USD|JPY|EUR|HKD|KRW|GBP|SGD|AUD|THB|CNY|RMB|新台幣|新臺幣|台幣|臺幣|[¥￥€£₩$])\s*[\d,]+(?:\.\d+)?"
    r"|[\d,]+(?:\.\d+)?\s*(?:元|圓|TWD|NTD|USD|JPY|EUR|HKD|KRW|GBP|SGD|AUD|THB|CNY|RMB)\b"
    r"|(?:金額|消費|總計|實付|Total|Amount)\s*[:：]?\s*[\d,]+(?:\.\d+)?",
    re.IGNORECASE,
)
_OFFICIAL_ACTION_SENDER_RE = re.compile(
    r"(?:LINE\s*Pay|LINE\s*錢包|LINE\s*Bank|街口|悠遊付|悠遊卡|一卡通|iPASS|icash|全支付|歐付寶|"
    r"國泰世華|國泰|中國信託|中信|玉山|台新|Richart|富邦|永豐|聯邦|兆豐|第一銀行|華南|"
    r"合作金庫|合庫|彰化銀行|彰銀|凱基|元大|新光|星展|樂天|渣打|滙豐|匯豐|王道|陽信|遠東商銀|郵局|台灣\s*Pay|銀行)",
    re.IGNORECASE,
)
_LINE_OFFICIAL_SENDERS = sorted(
    (
        "LINE Pay", "LINEPay", "LINE錢包", "LINE 錢包", "LINE Bank", "LINEBank", "街口", "街口支付", "悠遊付", "悠遊卡", "一卡通", "iPASS", "icash", "全支付", "PXPay", "全聯", "歐付寶",
        "國泰世華", "國泰世華銀行", "國泰", "中國信託", "中國信託商業銀行", "中信", "玉山", "玉山銀行", "台新", "台新銀行", "Richart", "富邦", "台北富邦", "台北富邦銀行", "富邦銀行",
        "永豐", "永豐銀行", "聯邦", "聯邦銀行", "兆豐", "兆豐銀行", "第一銀行", "華南", "合作金庫", "合庫", "彰化銀行", "彰銀", "凱基", "元大", "新光", "新光銀行",
        "星展", "星展銀行", "樂天", "渣打", "渣打銀行", "滙豐", "滙豐銀行", "匯豐", "匯豐銀行", "王道", "王道銀行", "陽信", "遠東商銀", "郵局", "台灣Pay", "台灣 Pay",
        "中華電信", "台灣大哥大", "遠傳電信",
    ),
    key=len,
    reverse=True,
)


def is_noise_notification(body: HookItem) -> bool:
    """過濾銀行與行動支付 App 的非交易推播（OTP 驗證碼、登入通知、行銷廣告、一般 LINE 聊天）"""
    if body.source not in ("notify", "email") or body.amount:
        return False
    combined = f"{body.text} {body.merchant}".strip()
    if not combined:
        return True
    hard_check = _NOISE_EXEMPT_RE.sub("", combined)
    if _HARD_NOISE_RE.search(hard_check):
        return True
    if _PROMO_NOISE_RE.search(combined) and (
        _CONDITIONAL_PROMO_RE.search(combined) or not _ACTUAL_TX_RE.search(combined)
    ):
        return True
    if body.source == "notify" and body.merchant.strip():
        return False
    if body.source == "email":
        return not (_TX_SIGNAL_RE.search(combined) and _EMAIL_CURRENCY_AMT_RE.search(combined))
    # 一般 LINE 聊天通知常含「12點」「2人」「5分鐘」等非金額數字，需同時有官方金融字眼或明確貨幣／金額寫法才放行
    card_lines = [ln.strip().lower() for ln in (body.card or "").splitlines() if ln.strip()]
    card_app = card_lines[-1] if card_lines else ""
    if body.source == "notify" and card_app in ("line", "line 聊天"):
        if _OFFICIAL_ACTION_SENDER_RE.search(combined):
            return False
        if _EMAIL_CURRENCY_AMT_RE.search(combined) or _ACTUAL_TX_RE.search(combined):
            return False
        return True
    if _TX_SIGNAL_RE.search(combined):
        if _DIGIT_RE.search(combined) or _OFFICIAL_ACTION_SENDER_RE.search(f"{body.card} {combined}"):
            return False
    return True


_GENERIC_APP_RE = re.compile(
    r"^(?:訊息|簡訊|messages?|sms|mail|gmail|outlook|whatsapp|telegram|messenger|wechat|微信)$",
    re.IGNORECASE,
)
_BLACKLIST_NOISE_RE = re.compile(r"^(?:您於\d+|[\d/:-]{2,}|【|\+886)$")
_COLON_PREFIX_RE = re.compile(r"^([^:：]{1,30})[:：]\s*(.+)$")
_BRACKET_PREFIX_RE = re.compile(r"^[【\[]([^】\]]{2,24})[】\]]")
_NON_SENDER_PREFIX_RE = re.compile(r"^(?:\d|NT\$|\$|通知|明細|帳號|卡號|末四碼|後四碼|時間|金額|消費|刷卡|付款|您)", re.IGNORECASE)


def _norm_block_value(s: str) -> str:
    return re.sub(r"\s+", " ", unicodedata.normalize("NFKC", s or "").strip()).lower()


def _is_line_chat_card(card: str) -> bool:
    lines = [ln.strip() for ln in (card or "").splitlines() if ln.strip()]
    app = lines[-1] if lines else ""
    return bool(re.match(r"^line$", app, re.IGNORECASE) or (re.search(r"\bLINE\b", app, re.IGNORECASE) and not re.search(r"pay|bank|錢包|購物", app, re.IGNORECASE)))


def _extract_inbox_sender(text: str, card: str) -> str:
    norm_text = unicodedata.normalize("NFKC", text or "").strip()
    text_lines = [ln.strip() for ln in norm_text.splitlines() if ln.strip()]
    if _is_line_chat_card(card):
        if not text_lines:
            return ""
        m = _COLON_PREFIX_RE.match(text_lines[0])
        if m:
            return m.group(1).strip()
        return text_lines[0] if len(text_lines) >= 2 else ""

    card_lines = [ln.strip() for ln in (card or "").splitlines() if ln.strip()]
    app = card_lines[-1] if card_lines else ""
    if not app or _GENERIC_APP_RE.match(app):
        if text_lines:
            first = text_lines[0]
            bm = _BRACKET_PREFIX_RE.match(first)
            if bm:
                return bm.group(1).strip()
            cm = _COLON_PREFIX_RE.match(first)
            if cm and len(cm.group(1).strip()) >= 2 and not _NON_SENDER_PREFIX_RE.match(cm.group(1).strip()):
                return cm.group(1).strip()
            lower_first = first.lower()
            for official in _LINE_OFFICIAL_SENDERS:
                if lower_first.startswith(unicodedata.normalize("NFKC", official).lower()):
                    return official
            for official in _LINE_OFFICIAL_SENDERS:
                if unicodedata.normalize("NFKC", official).lower() in lower_first:
                    return official
            if len(text_lines) >= 2 and len(first) <= 30 and not _NON_SENDER_PREFIX_RE.match(first):
                return first
        return app
    return app


def is_blocked_by_user_rules(body: HookItem, blacklist: list[str], block_rules: list[dict[str, str]]) -> bool:
    """比對使用者自訂黑名單與封鎖規則（與前端 isBlockedInboxNotice 對齊），命中則在收件端直接略過並不推播。"""
    if blacklist:
        hay = unicodedata.normalize("NFKC", f"{body.card}\n{body.merchant}\n{body.text}").lower()
        for raw in blacklist:
            t = unicodedata.normalize("NFKC", raw or "").strip()
            if len(t) < 2 or _BLACKLIST_NOISE_RE.match(t):
                continue
            if t.lower() in hay:
                return True

    if block_rules:
        sender_norm = _norm_block_value(_extract_inbox_sender(body.text, body.card))
        merchant_norm = _norm_block_value(body.merchant)
        text_norm = _norm_block_value(body.text)
        for rule in block_rules:
            field = rule.get("field")
            value = _norm_block_value(rule.get("value") or "")
            if not value:
                continue
            if field == "sender" and sender_norm == value:
                return True
            if field == "merchant" and merchant_norm == value:
                return True
            if field == "keyword" and len(value) >= 2 and value in text_norm:
                return True
    return False


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


class InboxService:
    def __init__(self, db: Session) -> None:
        self.db = db

    # ── 權杖 ──
    def tokens(self, user: User) -> list[InboxToken]:
        return list(self.db.scalars(select(InboxToken).where(InboxToken.user_id == user.id).order_by(InboxToken.id)).all())

    def create_token(self, user: User, name: str, client: ClientInfo) -> tuple[str, InboxToken]:
        if len(self.tokens(user)) >= MAX_TOKENS:
            raise ServiceError(413, f"最多 {MAX_TOKENS} 組捷徑權杖，請先刪除不用的")
        token = TOKEN_PREFIX + secrets.token_urlsafe(24)
        row = InboxToken(user_id=user.id, name=name.strip()[:40], token_hash=hash_token(token), hint=token[-4:])
        self.db.add(row)
        self.db.flush()
        AuditService(self.db).record("inbox.token_create", client, user_id=user.id, detail={"name": row.name})
        return token, row

    def revoke_token(self, user: User, token_id: int, client: ClientInfo) -> None:
        n = self.db.execute(delete(InboxToken).where(InboxToken.id == token_id, InboxToken.user_id == user.id)).rowcount
        if not n:
            raise ServiceError(404, "找不到這組權杖")
        AuditService(self.db).record("inbox.token_revoke", client, user_id=user.id)

    def user_for_token(self, token: str | None) -> tuple[User, InboxToken]:
        if not token or not token.startswith(TOKEN_PREFIX) or len(token) > 80:
            raise ServiceError(401, "權杖錯誤：請到 App「設定 → 自動記帳收件匣」重新建立")
        row = self.db.scalar(select(InboxToken).where(InboxToken.token_hash == hash_token(token)))
        user = self.db.get(User, row.user_id) if row else None
        if not row or not user or not user.is_active:
            raise ServiceError(401, "權杖錯誤或已撤銷：請到 App「設定 → 自動記帳收件匣」重新建立")
        return user, row

    _FULL_ALERT_AT: dict[int, float] = {}

    def purge_expired(self, user_id: int, now: datetime) -> int:
        cutoff = now - RETENTION
        paired_with_unexpired = select(InboxBooking.item_id).join(
            InboxItem, InboxItem.id == InboxBooking.merge_with_id
        ).where(InboxBooking.user_id == user_id, InboxItem.created_at >= cutoff)
        expired_ids = list(self.db.scalars(delete(InboxItem).where(
            InboxItem.user_id == user_id, InboxItem.created_at < cutoff, InboxItem.id.not_in(paired_with_unexpired)
        ).returning(InboxItem.id)))
        if expired_ids:
            self.db.add_all(InboxExpiry(item_id=item_id, user_id=user_id, purged_at=now) for item_id in expired_ids)
            self.db.flush()
        self.db.execute(delete(InboxExpiry).where(InboxExpiry.user_id == user_id, InboxExpiry.purged_at < cutoff))
        self.db.execute(delete(InboxDedupeKey).where(InboxDedupeKey.user_id == user_id, InboxDedupeKey.expires_at < now))
        return len(expired_ids)

    @staticmethod
    def _dedupe_key_for_hook(body: HookItem) -> tuple[str, timedelta] | None:
        if body.source_event_id:
            return f"event:{body.source_event_id}", RETENTION
        # 只有日期或文字相同時，仍可能是同日的另一筆消費，交給客戶端提示。
        if not body.event_at or not re.match(r"^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}", body.event_at):
            return None
        try:
            event_at = datetime.fromisoformat(body.event_at.upper())
            if event_at.tzinfo is None:
                return None
            occurred = event_at.astimezone(timezone.utc).isoformat()
        except (ValueError, OverflowError):
            return None
        payload = json.dumps([
            body.source, body.text, body.amount, body.merchant, body.card,
            body.currency or "", occurred,
        ], separators=(",", ":"))
        fp = hashlib.sha256(payload.encode()).hexdigest()
        return f"retry:{fp}", RETRY_DEDUPE_WINDOW

    def _claim_dedupe(self, user_id: int, dedupe_key: str, expires_at: datetime, now: datetime) -> bool:
        """嘗試登記去重鍵；若仍在有效期內已存在則回傳 False。"""
        existing = self.db.scalar(
            select(InboxDedupeKey).where(InboxDedupeKey.user_id == user_id, InboxDedupeKey.dedupe_key == dedupe_key)
        )
        if existing:
            if existing.expires_at >= now:
                return False
            existing.expires_at = expires_at
            self.db.flush()
            return True
        try:
            with self.db.begin_nested():
                self.db.add(InboxDedupeKey(user_id=user_id, dedupe_key=dedupe_key, expires_at=expires_at))
                self.db.flush()
            return True
        except IntegrityError:
            return False

    def get_block_config(self, user_id: int) -> tuple[list[str], list[dict[str, str]]]:
        row = self.db.get(InboxBlockConfig, user_id)
        if not row:
            return [], []
        try:
            blacklist = [str(x) for x in json.loads(row.blacklist_json or "[]") if isinstance(x, str) and x.strip()]
        except Exception:  # noqa: BLE001
            blacklist = []
        try:
            raw_rules = json.loads(row.block_rules_json or "[]")
            block_rules = [
                {"field": r["field"], "value": r["value"]}
                for r in raw_rules
                if isinstance(r, dict) and r.get("field") in ("sender", "merchant", "keyword") and isinstance(r.get("value"), str) and r["value"].strip()
            ]
        except Exception:  # noqa: BLE001
            block_rules = []
        return blacklist, block_rules

    def set_block_config(self, user: User, body: InboxBlockConfigIn) -> tuple[list[str], list[InboxBlockRuleIn]]:
        blacklist = [s for s in dict.fromkeys(x.strip() for x in body.blacklist) if s]
        seen_rules: set[tuple[str, str]] = set()
        rules: list[InboxBlockRuleIn] = []
        for r in body.block_rules:
            val = r.value.strip()
            if not val:
                continue
            key = (r.field, _norm_block_value(val))
            if key in seen_rules:
                continue
            seen_rules.add(key)
            rules.append(InboxBlockRuleIn(field=r.field, value=val))
        row = self.db.get(InboxBlockConfig, user.id)
        bl_json = json.dumps(blacklist, ensure_ascii=False, separators=(",", ":"))
        br_json = json.dumps([r.model_dump() for r in rules], ensure_ascii=False, separators=(",", ":"))
        if row:
            row.blacklist_json = bl_json
            row.block_rules_json = br_json
        else:
            self.db.add(InboxBlockConfig(user_id=user.id, blacklist_json=bl_json, block_rules_json=br_json))
        self.db.flush()
        return blacklist, rules

    def is_blocked_for_user(self, user_id: int, body: HookItem) -> bool:
        blacklist, block_rules = self.get_block_config(user_id)
        return is_blocked_by_user_rules(body, blacklist, block_rules)

    def receive_with_status(self, user: User, token: InboxToken, body: HookItem) -> tuple[InboxItem | None, str]:
        if is_noise_notification(body):
            return None, "noise"
        if self.is_blocked_for_user(user.id, body):
            return None, "blocked"
        now = utcnow()
        self.purge_expired(user.id, now)

        if body.source_event_id:
            existing_item = self.db.scalar(
                select(InboxItem).where(InboxItem.user_id == user.id, InboxItem.source_event_id == body.source_event_id)
            )
            if existing_item:
                return None, "duplicate"

        dedupe = self._dedupe_key_for_hook(body)
        # 先檢查 pending 上限（避免被大量重複或滿載時寫入 dedupe_key 卻沒進收件匣）
        if dedupe and self.db.scalar(
            select(InboxDedupeKey).where(
                InboxDedupeKey.user_id == user.id,
                InboxDedupeKey.dedupe_key == dedupe[0],
                InboxDedupeKey.expires_at >= now,
            )
        ):
            return None, "duplicate"

        pending = int(self.db.scalar(select(func.count(InboxItem.id)).where(InboxItem.user_id == user.id)) or 0)
        if pending >= MAX_PENDING:
            import time as _time
            now_ts = _time.monotonic()
            if now_ts - InboxService._FULL_ALERT_AT.get(user.id, 0.0) >= 6 * 3600:
                InboxService._FULL_ALERT_AT[user.id] = now_ts
                try:
                    from app.service.push_service import PushService
                    PushService(self.db).send_to_user(
                        user.id,
                        {
                            "title": "⚠️ Aster 收件匣已滿（500 筆）",
                            "body": "新消費通知無法再進入收件匣，請打開 Aster 確認或清理舊項目",
                            "url": "/inbox",
                            "tag": "inbox:full",
                        },
                    )
                except Exception:  # noqa: BLE001
                    pass
                try:
                    from app.core.outgoing import Notice
                    from app.service.notify_service import NotifyService, app_link
                    NotifyService(self.db).fan_out(
                        user.id,
                        Notice(
                            event="reminder",
                            title="⚠️ Aster 收件匣已滿（500 筆）",
                            body="新消費通知無法再進入收件匣，請打開 Aster 確認或清理舊項目",
                            level="alert",
                            url=app_link("/inbox"),
                        ),
                    )
                except Exception:  # noqa: BLE001
                    pass
            raise ServiceError(429, "收件匣已滿，請先打開 App 處理待確認的項目")

        if dedupe:
            dedupe_key, ttl = dedupe
            if not self._claim_dedupe(user.id, dedupe_key, now + ttl, now):
                return None, "duplicate"

        item = InboxItem(
            user_id=user.id, token_id=token.id, source=body.source, text=body.text, amount=body.amount,
            merchant=body.merchant, card=body.card, occurred=body.date,
            currency=body.currency, source_event_id=body.source_event_id, event_at=body.event_at,
        )
        self.db.add(item)
        token.last_used_at = now
        token.use_count = (token.use_count or 0) + 1
        self.db.flush()
        return item, "created"

    def items_with_meta(self, user: User) -> tuple[list[tuple[InboxItem, int | None, datetime]], int, int]:
        now = utcnow()
        purged = self.purge_expired(user.id, now)
        recent_purged = int(self.db.scalar(select(func.count(InboxExpiry.item_id)).where(InboxExpiry.user_id == user.id)) or 0)
        partner = aliased(InboxItem)
        pending = self.db.execute(
            select(InboxItem, InboxBooking.merge_with_id, partner.created_at)
            .outerjoin(InboxBooking, InboxBooking.item_id == InboxItem.id)
            .outerjoin(partner, (partner.id == InboxBooking.merge_with_id) & (partner.user_id == user.id))
            .where(InboxItem.user_id == user.id).order_by(InboxItem.id.desc()).limit(MAX_PENDING)
        )
        rows = []
        for item, merge_with_id, partner_created_at in pending:
            latest = max(item.created_at, partner_created_at or item.created_at)
            rows.append((item, merge_with_id, (latest + RETENTION).replace(tzinfo=timezone.utc)))
        return rows, purged, recent_purged

    def reserve_booking(self, user: User, body: BookingRequest, merge_with_id: int | None = None) -> None:
        SyncRepository(self.db).reserve_seq(user.id, 0)
        shape = json.dumps(body.shape, separators=(",", ":"))
        requested = {body.id: merge_with_id}
        if merge_with_id is not None:
            requested[merge_with_id] = body.id
        existing = list(self.db.scalars(select(InboxBooking).where(InboxBooking.item_id.in_(requested))))
        if any(row.user_id != user.id for row in existing):
            raise ServiceError(404, "找不到這則通知")
        if existing:
            if len(existing) != len(requested) or any(
                row.shape != shape or row.merge_with_id != requested[row.item_id] for row in existing
            ):
                raise ServiceError(409, "這則通知已登記不同的記帳方式，請先同步確認，或用原方式重試")
            return
        pending = list(self.db.scalars(select(InboxItem.id).where(InboxItem.id.in_(requested), InboxItem.user_id == user.id)))
        if len(pending) != len(requested):
            raise ServiceError(409, "通知已清除，請先同步帳本確認，不要再次新增")
        self.db.add_all(
            InboxBooking(item_id=item_id, user_id=user.id, shape=shape, merge_with_id=other_id)
            for item_id, other_id in requested.items()
        )
        self.db.flush()

    def ack(self, user: User, ids: list[int]) -> list[int]:
        SyncRepository(self.db).reserve_seq(user.id, 0)
        partners = self.db.scalars(select(InboxBooking.merge_with_id).where(
            InboxBooking.user_id == user.id, InboxBooking.item_id.in_(ids), InboxBooking.merge_with_id.is_not(None)
        ))
        if not set(partners).issubset(ids):
            raise ServiceError(409, "這則通知已與另一則一起登記，請回到收件匣處理整組通知")
        # DELETE … RETURNING：同時確認時只有真正刪到的那一方會拿到 id
        stmt = delete(InboxItem).where(InboxItem.user_id == user.id, InboxItem.id.in_(ids)).returning(InboxItem.id)
        return sorted(self.db.execute(stmt).scalars().all())
