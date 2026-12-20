"""AI 功能（需登入）。額度與供應商鏈見 service/ai_quota.py、service/ai_providers.py。"""
from __future__ import annotations

from fastapi import APIRouter, Depends
from fastapi.responses import StreamingResponse
from sqlalchemy.orm import Session

from app.api.deps import get_current_user, get_db, rate_limit
from app.core.rate_limit import RateLimiter
from app.model import User
from app.schema.ai import (
    AgentPlanRequest, AgentPlanResult, StatementRequest, StatementResult,
    AiStatus, AskRequest, AskResult, ChatRequest, BudgetPlanRequest, BudgetPlanResult, CategorizeRequest, CategorizeResult, ExplainRequest, InboxOpinionRequest, InboxOpinionResult, InsightsRequest,
    InsightsResult, InvoiceClassifyRequest, InvoiceClassifyResult, MapColumnsRequest, MapColumnsResult, NormalizeMerchantsRequest, NormalizeMerchantsResult, ParseEntryRequest, ParseEntryResult, PriceCheckRequest, PriceCheckResult, ReceiptRequest, ReconcileExplainRequest, ReconcileExplainResult, SearchPlanRequest, SearchPlanResult,
    SimplifyTitlesRequest, SimplifyTitlesResult, SuggestRulesRequest, SuggestRulesResult, TranscribeRequest, TranscribeResult,
)
from app.service.ai_service import AiService

router = APIRouter(prefix="/api/ai", tags=["ai"])
# 額度之外再加一道每分鐘上限，擋掉程式誤觸發的連續請求
ai_limiter = RateLimiter(10, name="ai")
# 新支出的市價檢查由 App 自動觸發（不計額度），另設每人每分鐘上限，避免程式誤觸發或批次匯入時狂打
price_limiter = RateLimiter(20, name="ai-price")


@router.get("/status", response_model=AiStatus, summary="AI 是否可用與目前額度")
def status(user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> AiStatus:
    return AiService(db).status(user)


@router.post("/parse-entry", response_model=ParseEntryResult, summary="一句話記帳的 AI 解析（規則解析失敗時的後備）")
def parse_entry(body: ParseEntryRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> ParseEntryResult:
    rate_limit(ai_limiter, str(user.id))
    return AiService(db).parse_entry(user, body)


@router.post("/ask", response_model=AskResult, summary="問 AI：依去識別化的收支摘要回答理財問題")
def ask(body: AskRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> AskResult:
    rate_limit(ai_limiter, str(user.id))
    return AiService(db).ask(user, body)


@router.post("/ask/stream", summary="問 AI（串流版）：回答一邊生成一邊傳回，事件流格式（SSE）")
def ask_stream(body: AskRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> StreamingResponse:
    rate_limit(ai_limiter, str(user.id))
    return StreamingResponse(AiService(db).ask_sse(user.id, body), media_type="text/event-stream",
                             headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})  # 關掉 nginx 的緩衝，片段才會即時送出


@router.post("/chat", response_model=AskResult, summary="閒聊／一般問題（不附帳務資料、不扣額度，每小時有次數上限）")
def chat(body: ChatRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> AskResult:
    rate_limit(ai_limiter, str(user.id))
    return AiService(db).chat(user, body)


@router.post("/chat/stream", summary="閒聊（串流版）")
def chat_stream(body: ChatRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> StreamingResponse:
    rate_limit(ai_limiter, str(user.id))
    return StreamingResponse(AiService(db).chat_sse(user.id, body), media_type="text/event-stream",
                             headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})


@router.post("/agent-plan/stream", summary="操作助手（串流版）：規劃摘要先傳回，步驟驗證後在 done 事件一次送出")
def agent_plan_stream(body: AgentPlanRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> StreamingResponse:
    rate_limit(ai_limiter, str(user.id))
    return StreamingResponse(AiService(db).agent_plan_sse(user.id, body), media_type="text/event-stream",
                             headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})


@router.post("/budget-plan", response_model=BudgetPlanResult, summary="下個月預算建議")
def budget_plan(body: BudgetPlanRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> BudgetPlanResult:
    rate_limit(ai_limiter, str(user.id))
    return AiService(db).budget_plan(user, body)


@router.post("/insights", response_model=InsightsResult, summary="週報／月報的白話洞察")
def insights(body: InsightsRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> InsightsResult:
    rate_limit(ai_limiter, str(user.id))
    return AiService(db).insights(user, body)


@router.post("/categorize", response_model=CategorizeResult, summary="替一批帳目備註建議分類（不計額度）")
def categorize(body: CategorizeRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> CategorizeResult:
    rate_limit(ai_limiter, str(user.id))
    return AiService(db).categorize(user, body)


@router.post("/simplify-titles", response_model=SimplifyTitlesResult, summary="精簡一批自動入帳標題（不計額度）")
def simplify_titles(body: SimplifyTitlesRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> SimplifyTitlesResult:
    rate_limit(ai_limiter, str(user.id))
    return AiService(db).simplify_titles(user, body)


@router.post("/receipt", response_model=ParseEntryResult, summary="拍照記帳：辨識收據照片（扣 2 點額度）")
def receipt(body: ReceiptRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> ParseEntryResult:
    rate_limit(ai_limiter, str(user.id))
    return AiService(db).receipt(user, body)


@router.post("/search-plan", response_model=SearchPlanResult, summary="搜尋：把一句話描述轉成搜尋條件")
def search_plan(body: SearchPlanRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> SearchPlanResult:
    rate_limit(ai_limiter, str(user.id))
    return AiService(db).search_plan(user, body)


@router.post("/statement", response_model=StatementResult, summary="對帳：把帳單截圖讀成逐筆明細")
def statement(body: StatementRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> StatementResult:
    rate_limit(ai_limiter, str(user.id))
    return AiService(db).statement(user, body)


@router.post("/agent-plan", response_model=AgentPlanResult, summary="操作助手：把一句話整理成可預覽、可還原的步驟計畫（只規劃不執行）")
def agent_plan(body: AgentPlanRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> AgentPlanResult:
    rate_limit(ai_limiter, str(user.id))
    return AiService(db).agent_plan(user, body)


@router.post("/explain", response_model=InsightsResult, summary="某個專案／帳戶／分類的白話解說")
def explain(body: ExplainRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> InsightsResult:
    rate_limit(ai_limiter, str(user.id))
    return AiService(db).explain(user, body)


@router.post("/price-check", response_model=PriceCheckResult, summary="新支出的市價檢查（不計額度，由 App 自動觸發）")
def price_check(body: PriceCheckRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> PriceCheckResult:
    rate_limit(price_limiter, str(user.id))
    return AiService(db).price_check(user, body)


@router.post("/transcribe", response_model=TranscribeResult, summary="語音記帳：音訊轉文字（扣 1 點額度，優先使用 Gemini）")
def transcribe(body: TranscribeRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> TranscribeResult:
    rate_limit(ai_limiter, str(user.id))
    return AiService(db).transcribe(user, body)


@router.post("/map-columns", response_model=MapColumnsResult, summary="CSV 匯入：猜測未知表頭欄位對應（不計額度）")
def map_columns(body: MapColumnsRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> MapColumnsResult:
    rate_limit(price_limiter, str(user.id))
    return AiService(db).map_columns(user, body)


@router.post("/normalize-merchants", response_model=NormalizeMerchantsResult, summary="商家別名正規化建議（不計額度）")
def normalize_merchants(body: NormalizeMerchantsRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> NormalizeMerchantsResult:
    rate_limit(ai_limiter, str(user.id))
    return AiService(db).normalize_merchants(user, body)


@router.post("/invoice-classify", response_model=InvoiceClassifyResult, summary="電子發票品項分類、摘要與拆帳建議（不計額度）")
def invoice_classify(body: InvoiceClassifyRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> InvoiceClassifyResult:
    rate_limit(price_limiter, str(user.id))
    return AiService(db).invoice_classify(user, body)


@router.post("/suggest-rules", response_model=SuggestRulesResult, summary="從修正紀錄提煉觀察期規則建議（不計額度）")
def suggest_rules(body: SuggestRulesRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> SuggestRulesResult:
    rate_limit(ai_limiter, str(user.id))
    return AiService(db).suggest_rules(user, body)


@router.post("/inbox-opinion", response_model=InboxOpinionResult, summary="收件匣規則＋AI 聯手單一第一意見（不計額度）")
def inbox_opinion(body: InboxOpinionRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> InboxOpinionResult:
    rate_limit(price_limiter, str(user.id))
    return AiService(db).inbox_opinion(user, body)


@router.post("/reconcile-explain", response_model=ReconcileExplainResult, summary="對帳差額白話歸因（不計額度）")
def reconcile_explain(body: ReconcileExplainRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> ReconcileExplainResult:
    rate_limit(ai_limiter, str(user.id))
    return AiService(db).reconcile_explain(user, body)
