"""Web Push 路由：公開金鑰與狀態、訂閱、取消、排程、測試。需登入，非 GET 需 CSRF。"""
from __future__ import annotations

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.api.deps import get_client, get_current_user, get_db
from app.core.request_info import ClientInfo
from app.model import User
from app.schema.auth import MessageResponse
from app.schema.push import PushStatus, ScheduleRequest, SubscribeRequest, UnsubscribeRequest
from app.schema.sync import DEVICE_ID_PATTERN
from app.service.push_service import PushService

router = APIRouter(prefix="/api/push", tags=["push"])


@router.get("/status", response_model=PushStatus, summary="推播公開金鑰與狀態")
def status(device_id: str | None = Query(None, pattern=DEVICE_ID_PATTERN), user: User = Depends(get_current_user),
           db: Session = Depends(get_db)) -> PushStatus:
    return PushService(db).status(user, device_id)


@router.post("/subscribe", response_model=MessageResponse, summary="訂閱推播")
def subscribe(body: SubscribeRequest, user: User = Depends(get_current_user), client: ClientInfo = Depends(get_client),
              db: Session = Depends(get_db)) -> MessageResponse:
    PushService(db).subscribe(user, body, client)
    return MessageResponse(message="已啟用推播")


@router.post("/unsubscribe", response_model=MessageResponse, summary="取消推播")
def unsubscribe(body: UnsubscribeRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> MessageResponse:
    PushService(db).unsubscribe(user, body.endpoint)
    return MessageResponse(message="已取消推播")


@router.post("/schedule", response_model=MessageResponse, summary="排定未來的提醒")
def schedule(body: ScheduleRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> MessageResponse:
    n = PushService(db).schedule(user, body)
    return MessageResponse(message=f"已排定 {n} 則提醒")


@router.post("/test", response_model=MessageResponse, summary="發送測試推播")
def test(user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> MessageResponse:
    rep = PushService(db).send_detailed(user.id, {"title": "Aster 測試推播 🔔", "body": "收到這則通知代表背景推播設定成功", "url": "/settings/notifications", "tag": "test", "db": f"clure-u{user.id}"})
    if rep.ok:
        real_failed = max(0, len(rep.failed) - rep.gone)
        msg = f"已送出到 {rep.ok} 台裝置"
        if rep.gone:
            msg += f"（已自動清理 {rep.gone} 筆失效訂閱）"
        if real_failed:
            msg += f"（另有 {real_failed} 台失敗）"
        return MessageResponse(message=msg)
    if rep.devices == 0:
        return MessageResponse(message="伺服器上沒有這個帳號的推播訂閱：請把「背景推播」關掉再重新開啟")
    reason = "；".join(rep.failed)
    return MessageResponse(message=f"推播服務拒絕或連不上：{reason}" + ("。訂閱已失效並移除，請關掉再重新開啟背景推播" if rep.gone else ""))
