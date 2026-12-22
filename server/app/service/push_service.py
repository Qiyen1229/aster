"""Web Push：訂閱管理、排程（前端算好未來的提醒時間）、背景發送。

- 每台裝置一個訂閱；同一個 endpoint 重新訂閱會更新擁有者
- 排程以「使用者」為單位整批取代：前端每次開啟 App 時重算接下來 14 天的提醒
- 背景迴圈每 30 秒找出到期的排程，先以 UPDATE 標記已送出（多個 worker 也不會重複），再送到該使用者的所有訂閱
"""
from __future__ import annotations

import asyncio
import logging
import time
from urllib.parse import urlparse

from sqlalchemy import delete, select, update
from sqlalchemy.orm import Session

from app.core import webpush
from app.core.request_info import ClientInfo
from app.core.security import utcnow
from app.model import PushSchedule, PushSubscription, RateLimitHit, User
from app.schema.push import PushStatus, ScheduleRequest, SubscribeRequest
from app.service.audit_service import AuditService
from app.service.errors import ServiceError

log = logging.getLogger("aster.push")

# 只允許瀏覽器內建的推播服務，避免伺服器被拿去對任意網址發送請求（SSRF）
PUSH_HOST_SUFFIXES = (
    ".googleapis.com", ".push.apple.com", ".mozilla.com", ".mozaws.net", ".notify.windows.com", ".push.services.mozilla.com",
)
MAX_SUBS_PER_USER = 20
LOOP_SECONDS = 30
# 錯過太久（伺服器停機）的提醒不再補發
STALE_MS = 6 * 3600 * 1000


def valid_endpoint(endpoint: str) -> bool:
    u = urlparse(endpoint)
    host = (u.hostname or "").lower()
    return u.scheme == "https" and any(host.endswith(s) or host == s.lstrip(".") for s in PUSH_HOST_SUFFIXES)


class SendReport:
    """一次發送的結果：有幾台裝置、成功幾台、失敗原因、是否值得稍後重試。"""

    def __init__(self) -> None:
        self.devices = 0
        self.ok = 0
        self.gone = 0
        self.retry = False
        self.failed: list[str] = []


# 暫時性失敗的重試次數（記憶體內；重啟歸零）
_attempts: dict[int, int] = {}
MAX_ATTEMPTS = 6


class PushService:
    def __init__(self, db: Session) -> None:
        self.db = db

    def status(self, user: User, device_id: str | None) -> PushStatus:
        subs = self.db.scalars(select(PushSubscription).where(PushSubscription.user_id == user.id)).all()
        fail = webpush.get_user_failure(user.id)
        q = select(PushSchedule).where(PushSchedule.user_id == user.id, PushSchedule.sent.is_(False))
        if device_id:
            q = q.where(PushSchedule.device_id == device_id)
        return PushStatus(public_key=webpush.vapid_public_key(), subscribed=any(not device_id or s.device_id == device_id for s in subs),
                          scheduled=len(self.db.scalars(q).all()), devices=len(subs),
                          last_error=(f"{fail['host']} 回應 {fail['status'] or '連線失敗'} {fail['detail']}".strip() if fail else ""))

    def subscribe(self, user: User, body: SubscribeRequest, client: ClientInfo) -> None:
        if not valid_endpoint(body.endpoint):
            raise ServiceError(422, "不支援的推播服務網址")
        if body.device_id:
            self.db.execute(
                delete(PushSubscription).where(
                    PushSubscription.user_id == user.id,
                    PushSubscription.device_id == body.device_id,
                    PushSubscription.endpoint != body.endpoint,
                )
            )
        sub = self.db.scalar(select(PushSubscription).where(PushSubscription.endpoint == body.endpoint))
        if sub is None:
            count = len(self.db.scalars(select(PushSubscription.id).where(PushSubscription.user_id == user.id)).all())
            if count >= MAX_SUBS_PER_USER:
                raise ServiceError(413, "推播裝置數已達上限")
            sub = PushSubscription(endpoint=body.endpoint, user_id=user.id, device_id=body.device_id, p256dh=body.keys.p256dh, auth=body.keys.auth)
            self.db.add(sub)
            AuditService(self.db).record("push.subscribe", client, user_id=user.id)
        sub.user_id = user.id
        sub.device_id = body.device_id
        sub.p256dh = body.keys.p256dh
        sub.auth = body.keys.auth
        self.db.flush()

    def unsubscribe(self, user: User, endpoint: str) -> None:
        self.db.execute(delete(PushSubscription).where(PushSubscription.user_id == user.id, PushSubscription.endpoint == endpoint))

    def schedule(self, user: User, body: ScheduleRequest) -> int:
        """整批取代這位使用者「尚未送出」的排程。

        提醒由前端依同步後的帳目算出，送出時本來就會送給這位使用者的所有訂閱，所以以「使用者」為單位取代，不是以裝置：
        任何一台裝置重新排程（例如剛記了帳、不用再提醒「今天還沒記帳」）就能取消其他裝置排過的舊提醒；
        否則舊的排程會留著，到點照樣送出，或同一則被每台裝置各送一次。已經送出過的提醒不再排。
        """
        self.db.execute(delete(PushSchedule).where(PushSchedule.user_id == user.id, PushSchedule.sent.is_(False)))
        now = int(time.time() * 1000)
        done = set(self.db.scalars(select(PushSchedule.item_id).where(PushSchedule.user_id == user.id, PushSchedule.sent.is_(True))).all())
        seen: set[str] = set()
        n = 0
        for it in body.items:
            if it.id in seen or it.id in done or it.at < now - 60_000:
                continue
            seen.add(it.id)
            self.db.add(PushSchedule(user_id=user.id, device_id=body.device_id, item_id=it.id, at=it.at, title=it.title, body=it.body, url=it.url))
            n += 1
        self.db.flush()
        return n

    def send_to_user(self, user_id: int, message: dict) -> int:
        """送給使用者的所有訂閱；回傳成功數。失效的訂閱一併刪除。"""
        return self.send_detailed(user_id, message).ok

    def send_detailed(self, user_id: int, message: dict) -> SendReport:
        if "db" not in message:
            message["db"] = f"clure-u{user_id}"
        rep = SendReport()
        for sub in self.db.scalars(select(PushSubscription).where(PushSubscription.user_id == user_id)).all():
            rep.devices += 1
            r = webpush.send(sub.endpoint, sub.p256dh, sub.auth, message)
            if r.ok:
                rep.ok += 1
                sub.last_ok_at = utcnow()
                webpush.clear_user_failure(user_id)
            else:
                webpush.record_user_failure(user_id, sub.endpoint, r.status, r.detail)
                rep.failed.append(f"{urlparse(sub.endpoint).hostname} 回應 {r.status or '連線失敗'}" + (f"（{r.detail[:80]}）" if r.detail else ""))
                rep.retry = rep.retry or r.retry
                if r.gone:
                    self.db.delete(sub)
                    rep.gone += 1
        self.db.flush()
        return rep

    def _event_already_sent(self, user_id: int, item_id: str) -> bool:
        """只讀檢查 App 是否已透過 /api/notify/event 送出對應通知（不佔用 24h 去重額度，讓後續完整圖表仍可送達）。"""
        canonical = "budget:" + item_id[len("budget-pace:"):] if item_id.startswith("budget-pace:") else item_id
        dedupe_key = f"notify-dedupe:{user_id}:{canonical}"[:200]
        cutoff = int(time.time()) - 86400
        return self.db.scalar(select(RateLimitHit.key).where(RateLimitHit.key == dedupe_key, RateLimitHit.window_start > cutoff)) is not None

    def deliver_due(self, now_ms: int | None = None) -> int:
        now = now_ms or int(time.time() * 1000)
        due = self.db.scalars(select(PushSchedule).where(PushSchedule.sent.is_(False), PushSchedule.at <= now).order_by(PushSchedule.at).limit(200)).all()
        sent = 0
        for item in due:
            claimed = self.db.execute(update(PushSchedule).where(PushSchedule.id == item.id, PushSchedule.sent.is_(False)).values(sent=True)).rowcount
            self.db.commit()
            # 同一個使用者的同一則提醒（item_id 相同）可能由多台裝置各排一份：只送一次，其餘標為已送出。
            # send_detailed 本來就會送給這位使用者的所有訂閱，各裝置各送一次就會一次收到好幾則
            if claimed:
                self.db.execute(update(PushSchedule).where(PushSchedule.user_id == item.user_id, PushSchedule.item_id == item.item_id,
                                                           PushSchedule.id != item.id, PushSchedule.sent.is_(False)).values(sent=True))
            self.db.commit()
            if not claimed or now - item.at > STALE_MS:
                continue
            # 同一則提醒也轉送到使用者開啟的對外通知通道（Discord／Telegram／LINE／Webhook）；重試或 App 已送過完整事件時不重複送。
            # 注意：此處不寫入 notify-dedupe，讓週報／月報在 App 未開時先送出到點提醒，事後開啟 App 仍可補送真實金額與圖表卡。
            chan = None
            if _attempts.get(item.id, 0) == 0 and not self._event_already_sent(item.user_id, item.item_id):
                try:
                    from app.service.notify_service import NotifyService, schedule_notice
                    chan = NotifyService(self.db).fan_out(item.user_id, schedule_notice(item.item_id, item.title, item.body, item.url))
                except Exception:  # noqa: BLE001 — 對外通知出錯不能影響網頁推播
                    log.exception("對外通知轉送失敗")
            rep = self.send_detailed(item.user_id, {"title": item.title, "body": item.body, "url": item.url, "tag": item.item_id, "db": f"clure-u{item.user_id}"})
            if rep.ok or (chan and chan.sent):
                sent += 1
                _attempts.pop(item.id, None)
            elif rep.retry and not rep.ok and _attempts.get(item.id, 0) < MAX_ATTEMPTS:
                # 推播服務暫時連不上：不要把提醒吞掉，標回未送出，下一輪再試
                _attempts[item.id] = _attempts.get(item.id, 0) + 1
                self.db.execute(update(PushSchedule).where(PushSchedule.id == item.id).values(sent=False))
                log.warning("推播暫時失敗，稍後重試（第 %s 次）：%s", _attempts[item.id], "；".join(rep.failed))
            elif rep.devices == 0 and not (chan and chan.channels):
                log.warning("使用者 %s 沒有推播訂閱，略過提醒 %s（請在通知設定重新開啟背景推播）", item.user_id, item.item_id)
            else:
                log.warning("推播失敗：%s", "；".join(rep.failed))
            self.db.commit()
        # 清掉一週前已送出的排程
        self.db.execute(delete(PushSchedule).where(PushSchedule.sent.is_(True), PushSchedule.at < now - 7 * 86400_000))
        self.db.commit()
        return sent


async def push_loop() -> None:
    """背景發送迴圈（在 FastAPI lifespan 中啟動）。"""
    from app.db import session_scope

    while True:
        try:
            def run() -> int:
                n = 0
                for db in session_scope():  # 不可在迴圈內提前 return（會跳過 commit）
                    n = PushService(db).deliver_due()
                return n
            n = await asyncio.to_thread(run)
            if n:
                log.info("已發送 %s 則推播", n)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 — 推播失敗不能讓迴圈停止
            log.exception("推播迴圈錯誤")
        await asyncio.sleep(LOOP_SECONDS)
