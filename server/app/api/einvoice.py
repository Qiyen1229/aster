"""手機條碼載具發票（財政部電子發票應用 API）。需登入；查詢用 POST，驗證碼不會出現在網址與存取日誌。"""
from __future__ import annotations

from fastapi import APIRouter, Depends

from app.api.deps import get_current_user, rate_limit
from app.core.rate_limit import RateLimiter
from app.model import User
from app.schema.einvoice import (
    CarrierQuery,
    CarrierResult,
    CloudPrizeCheckRequest,
    CloudPrizeCheckResult,
    EinvoiceStatus,
)
from app.service import cloud_prize
from app.service.einvoice_service import EinvoiceService

router = APIRouter(prefix="/api/einvoice", tags=["einvoice"])
# 財政部有流量管制；每位使用者每分鐘最多 6 次查詢就夠用
carrier_limiter = RateLimiter(6, name="einvoice")
cloud_prize_limiter = RateLimiter(20, name="einvoice-cloud-prize")


@router.get("/status", response_model=EinvoiceStatus, summary="是否已設定財政部 AppID")
def status(_: User = Depends(get_current_user)) -> EinvoiceStatus:
    return EinvoiceService().status()


@router.post("/carrier", response_model=CarrierResult, summary="查詢手機條碼載具發票")
def carrier(body: CarrierQuery, user: User = Depends(get_current_user)) -> CarrierResult:
    rate_limit(carrier_limiter, str(user.id))
    return EinvoiceService().carrier_invoices(body, user.id)


@router.get("/cloud-prize/status", summary="取得雲端發票專屬獎索引狀態")
def cloud_prize_status(_: User = Depends(get_current_user)) -> dict:
    return cloud_prize.get_cloud_prize_status()


@router.post("/cloud-prize/check", response_model=CloudPrizeCheckResult, summary="比對雲端發票專屬獎")
def cloud_prize_check(body: CloudPrizeCheckRequest, user: User = Depends(get_current_user)) -> CloudPrizeCheckResult:
    rate_limit(cloud_prize_limiter, str(user.id))
    res = cloud_prize.lookup_numbers(body.period, body.numbers)
    if not res["ready"]:
        cloud_prize.trigger_sync_if_needed(body.period)
    return CloudPrizeCheckResult(**res)
