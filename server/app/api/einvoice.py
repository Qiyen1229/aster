"""電子發票（雲端發票專屬獎索引與比對）。需登入。"""
from __future__ import annotations

from fastapi import APIRouter, Depends

from app.api.deps import get_current_user, rate_limit
from app.core.rate_limit import RateLimiter
from app.model import User
from app.schema.einvoice import CloudPrizeCheckRequest, CloudPrizeCheckResult
from app.service import cloud_prize

router = APIRouter(prefix="/api/einvoice", tags=["einvoice"])
cloud_prize_limiter = RateLimiter(20, name="einvoice-cloud-prize")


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
