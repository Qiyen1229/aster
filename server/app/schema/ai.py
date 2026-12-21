"""AI 功能的請求／回應模型。"""
from __future__ import annotations

import json
import math
from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field, field_validator


class QuotaWindow(BaseModel):
    limit: int  # 0＝不限
    used: int
    remaining: int | None  # 不限時為 None
    resets_at: datetime  # UTC；前端自行轉為本地時間


class AiQuota(BaseModel):
    daily: QuotaWindow
    weekly: QuotaWindow
    monthly: QuotaWindow


class AiStatus(BaseModel):
    role: str  # user／admin：額度依角色分開計算
    enabled: bool  # 管理員是否開啟
    configured: bool  # 是否至少有一個供應商設定了 Key
    available: bool  # enabled 且 configured 且全站額度未用完
    message: str
    quota: AiQuota


class ParseEntryRequest(BaseModel):
    text: str = Field(min_length=1, max_length=300)
    # 只送名稱，讓模型從使用者既有的分類與帳戶中挑選（不送金額與帳目）
    categories: list[str] = Field(default_factory=list, max_length=120)
    accounts: list[str] = Field(default_factory=list, max_length=40)
    today: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")


class ParsedEntry(BaseModel):
    type: Literal["expense", "income", "transfer"] = "expense"
    amount: float = Field(gt=0, lt=1e12)
    currency: str | None = None
    note: str = ""
    category: str | None = None
    account: str | None = None
    to_account: str | None = None  # 轉帳的轉入帳戶
    date: str | None = None  # YYYY-MM-DD


class ParseEntryResult(BaseModel):
    entries: list[ParsedEntry]
    quota: AiQuota


# ── 理財問答、預算建議、洞察、分類整理、收據辨識 ──

SUMMARY_MAX_CHARS = 14000  # 收支摘要的上限：避免被拿來當免費的大型文字代理


def _check_summary(v: dict[str, Any]) -> dict[str, Any]:
    if len(json.dumps(v, ensure_ascii=False)) > SUMMARY_MAX_CHARS:
        raise ValueError("收支摘要太大")
    return v


class HistoryItem(BaseModel):
    """這次對話前面的幾句（只有文字）：讓 AI 聽得懂「那上個月呢」「剛剛那個」。開新對話就清空，不會留存。"""
    role: Literal["user", "ai"]
    text: str = Field(max_length=400)


class AskRequest(BaseModel):
    question: str = Field(min_length=1, max_length=500)
    summary: dict[str, Any]
    history: list[HistoryItem] = Field(default_factory=list, max_length=8)

    _v = field_validator("summary")(_check_summary)


class ChatRequest(BaseModel):
    """一般閒聊／不需要帳本資料的問題：只送這一句話（加上前面幾句對話），不附任何收支摘要。"""
    question: str = Field(min_length=1, max_length=500)
    history: list[HistoryItem] = Field(default_factory=list, max_length=8)


class AskResult(BaseModel):
    answer: str
    followups: list[str] = []
    quota: AiQuota


class BudgetPlanRequest(BaseModel):
    summary: dict[str, Any]
    categories: list[str] = Field(default_factory=list, max_length=120)  # 可選的支出分類名稱

    _v = field_validator("summary")(_check_summary)


class BudgetCategory(BaseModel):
    name: str
    amount: float = Field(ge=0, lt=1e10)
    reason: str = ""


class BudgetPlanResult(BaseModel):
    total: float = Field(gt=0, lt=1e10)
    categories: list[BudgetCategory]
    tips: list[str] = []
    assumption: str = ""
    quota: AiQuota


class InsightsRequest(BaseModel):
    summary: dict[str, Any]
    label: str = Field(default="", max_length=40)  # 例如「2026 年 9 月」

    _v = field_validator("summary")(_check_summary)


class InsightsResult(BaseModel):
    headline: str
    points: list[str]
    suggestion: str = ""
    quota: AiQuota


class CategorizeRequest(BaseModel):
    notes: list[str] = Field(min_length=1, max_length=40)
    categories: list[str] = Field(min_length=1, max_length=120)
    kind: Literal["expense", "income"] = "expense"
    hour: int | None = Field(default=None, ge=0, le=23)

    @field_validator("notes")
    @classmethod
    def _notes(cls, v: list[str]) -> list[str]:
        return [n.strip()[:60] for n in v]


class CategorizeItem(BaseModel):
    index: int
    category: str | None


class CategorizeResult(BaseModel):
    items: list[CategorizeItem]
    quota: AiQuota


class SimplifyTitleInput(BaseModel):
    note: str = Field(min_length=1, max_length=80)
    category: str | None = Field(default=None, max_length=30)
    kind: Literal["expense", "income"] = "expense"


class SimplifyTitlesRequest(BaseModel):
    items: list[SimplifyTitleInput] = Field(min_length=1, max_length=30)


class SimplifyTitleItem(BaseModel):
    index: int
    title: str | None


class SimplifyTitlesResult(BaseModel):
    items: list[SimplifyTitleItem]
    quota: AiQuota


class ReceiptRequest(BaseModel):
    # data:image/jpeg;base64,…（前端已縮到長邊約 1280px）
    image: str = Field(min_length=100, max_length=1_200_000, pattern=r"^data:image/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$")
    categories: list[str] = Field(default_factory=list, max_length=120)
    accounts: list[str] = Field(default_factory=list, max_length=40)
    today: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")


class SearchPlanRequest(BaseModel):
    text: str = Field(min_length=1, max_length=200)
    categories: list[str] = Field(default_factory=list, max_length=120)
    accounts: list[str] = Field(default_factory=list, max_length=40)
    tags: list[str] = Field(default_factory=list, max_length=60)
    today: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")


class SearchPlanResult(BaseModel):
    keywords: list[str] = []
    category: str | None = None
    account: str | None = None
    tag: str | None = None
    type: Literal["expense", "income", "transfer"] | None = None
    date_start: str | None = None
    date_end: str | None = None
    min: float | None = None
    max: float | None = None
    quota: AiQuota


class StatementRequest(BaseModel):
    image: str = Field(min_length=100, max_length=6_000_000, pattern=r"^data:(image/(jpeg|png|webp)|application/pdf);base64,[A-Za-z0-9+/=]+$")
    today: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")


class TranscribeRequest(BaseModel):
    audio_b64: str = Field(min_length=32, max_length=6_000_000, pattern=r"^[A-Za-z0-9+/=]+$")
    format: Literal["mp4", "webm", "ogg", "wav", "mp3", "aac"] = "mp4"


class TranscribeResult(BaseModel):
    text: str
    quota: AiQuota


class StatementEntry(BaseModel):
    date: str
    amount: float
    currency: str = "TWD"
    type: Literal["expense", "income"]
    merchant: str = ""
    foreign_amount: float | None = None
    foreign_currency: str | None = None


class StatementResult(BaseModel):
    entries: list[StatementEntry]
    total: float | None = None
    quota: AiQuota


class AgentPlanRequest(BaseModel):
    text: str = Field(min_length=1, max_length=500)  # 一句話（300 字內）＋可選的「目前畫面」摘要
    categories: list[str] = Field(default_factory=list, max_length=120)
    accounts: list[str] = Field(default_factory=list, max_length=40)
    # v4.1.0：結清欠款、存入目標、買進股票需要比對的名稱（只送名稱，不送金額）
    people: list[str] = Field(default_factory=list, max_length=60)
    goals: list[str] = Field(default_factory=list, max_length=40)
    stocks: list[str] = Field(default_factory=list, max_length=80)  # 已在投資頁的標的代號
    # v4.1.39 全能助手：專案／週期／標籤／耐久財名稱，與收件匣待確認項目標籤（只送名稱，不送金額）
    projects: list[str] = Field(default_factory=list, max_length=40)
    recurring: list[str] = Field(default_factory=list, max_length=60)
    tags: list[str] = Field(default_factory=list, max_length=60)
    durables: list[str] = Field(default_factory=list, max_length=60)
    inbox: list[str] = Field(default_factory=list, max_length=30)
    today: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")


class AgentPlanResult(BaseModel):
    summary: str = ""
    steps: list[dict[str, Any]]
    quota: AiQuota


class ExplainRequest(BaseModel):
    subject: str = Field(min_length=1, max_length=60)  # 例如「專案：日本旅行」「帳戶：玉山信用卡」
    summary: dict[str, Any]

    _v = field_validator("summary")(_check_summary)


# ── 管理員 ──

class AiProviderInfo(BaseModel):
    name: str
    model: str
    configured: bool
    cooling_down: bool  # 連續失敗後暫時跳過


class AiAdminOut(BaseModel):
    enabled: bool
    user_daily: int
    user_weekly: int
    user_monthly: int
    global_daily: int
    admin_daily: int
    admin_weekly: int
    admin_monthly: int
    # 目前生效值是否來自後台（否則沿用 .env 預設）
    overridden: bool
    providers: list[AiProviderInfo]
    used_today: int
    used_today_by_provider: dict[str, int]


class AiAdminUpdate(BaseModel):
    enabled: bool | None = None
    user_daily: int | None = Field(None, ge=0, le=100000)
    user_weekly: int | None = Field(None, ge=0, le=100000)
    user_monthly: int | None = Field(None, ge=0, le=100000)
    global_daily: int | None = Field(None, ge=0, le=1000000)
    admin_daily: int | None = Field(None, ge=0, le=100000)
    admin_weekly: int | None = Field(None, ge=0, le=100000)
    admin_monthly: int | None = Field(None, ge=0, le=100000)


# ── 主控台 ──

class ConsoleProvider(BaseModel):
    name: str
    model: str
    base_host: str  # 只顯示網域，不含路徑
    configured: bool
    key_hint: str  # 例如 ••••ab12；沒設定時為空
    cooling_down: bool
    cooldown_remaining_s: int
    ok: int  # 自上次 API 重啟的成功／失敗次數
    fail: int
    last_ok_at: float | None  # epoch 秒
    last_fail_at: float | None
    last_error: str
    last_latency_ms: int | None
    extra_keys: list[str] = []  # 額外帶進請求的參數名稱（例如 chat_template_kwargs），不含值


class UsageTotals(BaseModel):
    today: int
    week: int
    month: int


class UserUsage(BaseModel):
    user_id: int
    username: str
    role: str = "user"
    today: int
    week: int
    month: int


class RecentCall(BaseModel):
    at: datetime  # UTC
    username: str
    kind: str
    provider: str
    model: str
    cost: int


class DayCount(BaseModel):
    date: str  # YYYY-MM-DD（台北）
    count: int


class AsrStatus(BaseModel):
    configured: bool
    url: str = ""
    health_ok: bool | None = None
    health_detail: str = ""
    health_latency_ms: int | None = None


class AsrTestResult(BaseModel):
    ok: bool
    source: Literal["local", "gemini", "none"]
    text: str = ""
    latency_ms: int
    detail: str = ""


class AiConsole(BaseModel):
    settings: AiAdminOut
    providers: list[ConsoleProvider]
    asr: AsrStatus
    totals: UsageTotals
    by_role: dict[str, UsageTotals]  # user／admin 分開的用量
    by_user: list[UserUsage]
    recent: list[RecentCall]
    daily: list[DayCount]
    timezone: str
    server_time: datetime


class TestRequest(BaseModel):
    provider: str = Field(min_length=1, max_length=32)


class TestResult(BaseModel):
    name: str
    ok: bool
    latency_ms: int | None
    detail: str


class PriceCheckRequest(BaseModel):
    """新增一筆支出時，請 AI 依市價判斷這個金額合不合理（只送這一筆的分類、備註、金額，不送其他帳目）。"""
    category: str = Field(min_length=1, max_length=60)
    note: str = Field(default="", max_length=80)
    amount: float = Field(gt=0, lt=1e10)
    currency: str = Field(default="TWD", min_length=3, max_length=3, pattern=r"^[A-Za-z]{3}$")
    date: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")
    # 使用者自己的習慣：同分類平常一筆約多少（中位數，可省略）；讓模型知道「對這個人」是否突兀
    usual: float | None = Field(default=None, gt=0, lt=1e10)


class PriceCheckResult(BaseModel):
    verdict: Literal["reasonable", "high", "unknown"]
    typical_min: float | None = None
    typical_max: float | None = None
    reason: str = ""


class MapColumnsRequest(BaseModel):
    headers: list[str] = Field(min_length=1, max_length=40)
    samples: list[list[str]] = Field(default_factory=list, max_length=3)


class MapColumnsResult(BaseModel):
    mapping: dict[str, int]
    quota: AiQuota


class NormalizeMerchantsRequest(BaseModel):
    names: list[str] = Field(min_length=1, max_length=60)


class NormalizeMerchantItem(BaseModel):
    raw: str
    alias: str


class NormalizeMerchantsResult(BaseModel):
    items: list[NormalizeMerchantItem]
    quota: AiQuota


class InvoiceItemIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    amount: float = Field(ge=0, lt=1e10)


class InvoiceClassifyRequest(BaseModel):
    store: str = Field(default="", max_length=80)
    total: float = Field(gt=0, lt=1e10)
    currency: str = Field(default="TWD", min_length=3, max_length=3, pattern=r"^[A-Za-z]{3}$")
    items: list[InvoiceItemIn] = Field(min_length=1, max_length=40)
    categories: list[str] = Field(min_length=1, max_length=120)


class InvoiceSplitSuggestion(BaseModel):
    note: str
    amount: float
    category: str


class InvoiceClassifyResult(BaseModel):
    summary: str = ""
    category: str | None = None
    splits: list[InvoiceSplitSuggestion] = Field(default_factory=list)
    quota: AiQuota


class RuleCorrectionSample(BaseModel):
    text: str = Field(min_length=1, max_length=100)
    before_category: str = Field(default="", max_length=40)
    after_category: str = Field(min_length=1, max_length=40)
    kind: Literal["expense", "income"] = "expense"


class SuggestRulesRequest(BaseModel):
    corrections: list[RuleCorrectionSample] = Field(min_length=1, max_length=30)
    categories: list[str] = Field(min_length=1, max_length=120)


class SuggestedRuleItem(BaseModel):
    keyword: str
    exclude_keyword: str | None = None
    category: str
    kind: Literal["expense", "income"]
    reason: str = ""


class SuggestRulesResult(BaseModel):
    items: list[SuggestedRuleItem]
    quota: AiQuota


class InboxOpinionIn(BaseModel):
    index: int = Field(ge=0, lt=200)
    text: str = Field(default="", max_length=240)
    merchant: str = Field(default="", max_length=80)
    rule_reason: str = Field(default="", max_length=120)
    rule_amount: float | None = Field(default=None, gt=0, lt=1e10)
    rule_kind: str = Field(default="", max_length=20)


class InboxOpinionRequest(BaseModel):
    items: list[InboxOpinionIn] = Field(min_length=1, max_length=20)


class InboxOpinionItem(BaseModel):
    index: int
    verdict: Literal["book", "review", "skip_promo", "duplicate_hint"]
    reason: str = ""
    confidence: Literal["high", "medium", "low"] = "medium"


class InboxOpinionResult(BaseModel):
    items: list[InboxOpinionItem]
    quota: AiQuota


class ReconcileExplainRequest(BaseModel):
    currency: str = Field(default="TWD", min_length=3, max_length=3, pattern=r"^[A-Za-z]{3}$")
    difference: float
    unmatched_stmt: list[str] = Field(default_factory=list, max_length=20)
    unmatched_ledger: list[str] = Field(default_factory=list, max_length=20)
    pending_inbox: list[str] = Field(default_factory=list, max_length=15)
    hints: list[str] = Field(default_factory=list, max_length=10)

    @field_validator("difference")
    @classmethod
    def _diff_finite(cls, v: float) -> float:
        if not math.isfinite(v):
            raise ValueError("差額必須為有限數值")
        return v

    @field_validator("unmatched_stmt", "unmatched_ledger", "pending_inbox", "hints")
    @classmethod
    def _items_cap(cls, v: list[str]) -> list[str]:
        return [s[:200] for s in v]


class ReconcileCause(BaseModel):
    title: str
    detail: str
    action: str = ""


class ReconcileExplainResult(BaseModel):
    summary: str = ""
    causes: list[ReconcileCause] = Field(default_factory=list)
    quota: AiQuota
