"""電子發票雲端專屬獎查詢的請求／回應模型。"""
from __future__ import annotations

from pydantic import BaseModel, Field


class CloudPrizeCheckRequest(BaseModel):
    period: str = Field(pattern=r"^\d{4}-(0[13579]|11)$")
    numbers: list[str] = Field(default_factory=list, max_length=500)


class CloudPrizeHit(BaseModel):
    level: str
    name: str
    amount: int


class CloudPrizeCheckResult(BaseModel):
    period: str
    ready: bool
    building: bool
    counts: dict[str, int] = {}
    hits: dict[str, CloudPrizeHit] = {}
    message: str = ""
