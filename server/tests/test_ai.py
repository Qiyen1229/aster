"""AI 功能：供應商備援與冷卻、日／週／月額度與重置、失敗不扣額度、輸出驗證、管理員設定。"""
from __future__ import annotations

import json
import urllib.error
from datetime import datetime, timedelta, timezone

import pytest

from app.core.config import get_settings
from app.core.security import utcnow
from app.db import session_scope
from app.model import AiUsage
from app.service import ai_providers, ai_quota
from tests.conftest import Api

BODY = {"text": "昨天午餐 150 刷玉山卡", "categories": ["午餐", "早餐"], "accounts": ["玉山卡", "現金"], "today": "2026-10-28"}
GOOD = {"entries": [{"type": "expense", "amount": 150, "note": "", "category": "午餐", "account": "玉山卡", "date": "2026-10-27"}]}


@pytest.fixture(autouse=True)
def ai_env(monkeypatch):  # noqa: ANN001, ANN201
    s = get_settings()
    monkeypatch.setattr(s, "ai_openrouter_api_key", "k1")
    monkeypatch.setattr(s, "ai_nvidia_api_key", "k2")
    monkeypatch.setattr(s, "ai_providers", "openrouter,nvidia")
    monkeypatch.setattr(s, "ai_openrouter_model", "or-model")
    monkeypatch.setattr(s, "ai_nvidia_model", "nv-model")
    monkeypatch.setattr(s, "ai_gemini_api_key", "")
    monkeypatch.setattr(s, "ai_global_per_minute", 0)
    # 第一位註冊的使用者會是管理員：管理員與一般使用者先設成相同額度，讓下面的測試不必在意角色（角色分開的測試另外寫）
    for k, v in (("ai_user_daily", 3), ("ai_user_weekly", 5), ("ai_user_monthly", 8), ("ai_admin_daily", 3), ("ai_admin_weekly", 5), ("ai_admin_monthly", 8), ("ai_global_daily", 0)):
        monkeypatch.setattr(s, k, v)
    ai_providers.reset_state()
    yield
    ai_providers.reset_state()


def fake(monkeypatch, behaviour):  # noqa: ANN001, ANN201
    """behaviour(provider_name, payload) → 回應 dict，或拋例外。回傳呼叫紀錄。"""
    calls: list[str] = []

    def post(p, payload, timeout):  # noqa: ANN001, ANN202
        calls.append(p.name)
        return behaviour(p.name, payload)

    monkeypatch.setattr(ai_providers, "_post", post)
    return calls


def ok(data) -> dict:  # noqa: ANN001
    return {"choices": [{"message": {"content": "```json\n" + json.dumps(data, ensure_ascii=False) + "\n```"}}]}


def usage_rows() -> list[AiUsage]:
    for db in session_scope():
        return list(db.query(AiUsage).all())
    return []


def test_requires_login(api: Api) -> None:
    assert api.get("/api/ai/status").status_code == 401
    assert api.post("/api/ai/parse-entry", BODY).status_code == 401


def test_parse_entry_success_and_validation(api: Api, monkeypatch) -> None:  # noqa: ANN001
    bad = {"entries": [
        {"type": "expense", "amount": 150, "category": "不存在的分類", "account": "玉山卡", "date": "1999-01-01", "note": "便當"},
        {"type": "expense", "amount": -5},
        {"type": "income", "amount": "1,200", "category": "早餐"},
        "garbage",
    ]}
    fake(monkeypatch, lambda n, p: ok(bad))
    api.register("alice")
    r = api.post("/api/ai/parse-entry", BODY)
    assert r.status_code == 200, r.text
    e = r.json()["entries"]
    assert len(e) == 2
    assert e[0]["category"] is None and e[0]["account"] == "玉山卡" and e[0]["date"] is None and e[0]["note"] == "便當"
    assert e[1]["type"] == "income" and e[1]["amount"] == 1200 and e[1]["category"] == "早餐"
    assert r.json()["quota"]["daily"]["used"] == 1 and r.json()["quota"]["daily"]["remaining"] == 2


def test_prompt_contains_only_names_and_text(api: Api, monkeypatch) -> None:  # noqa: ANN001
    seen: list[dict] = []
    fake(monkeypatch, lambda n, p: (seen.append(p), ok(GOOD))[1])
    api.register("alice")
    assert api.post("/api/ai/parse-entry", BODY).status_code == 200
    user_msg = json.loads(seen[0]["messages"][1]["content"])
    assert set(user_msg) == {"今天", "可選分類", "可選帳戶", "使用者文字"}


def test_fallback_to_next_provider(api: Api, monkeypatch) -> None:  # noqa: ANN001
    def beh(name, payload):  # noqa: ANN001, ANN202
        if name == "openrouter":
            raise urllib.error.HTTPError("u", 429, "rate", {}, None)  # type: ignore[arg-type]
        return ok(GOOD)

    calls = fake(monkeypatch, beh)
    api.register("alice")
    assert api.post("/api/ai/parse-entry", BODY).status_code == 200
    assert calls == ["openrouter", "nvidia"]
    assert usage_rows()[0].provider == "nvidia"


def test_circuit_breaker_skips_failing_provider(api: Api, monkeypatch) -> None:  # noqa: ANN001
    def beh(name, payload):  # noqa: ANN001, ANN202
        if name == "openrouter":
            raise TimeoutError()
        return ok(GOOD)

    calls = fake(monkeypatch, beh)
    api.register("alice")
    # 單日額度只有 3 次，改大一點才能連續呼叫
    monkeypatch.setattr(get_settings(), "ai_user_daily", 0)
    monkeypatch.setattr(get_settings(), "ai_user_weekly", 0)
    monkeypatch.setattr(get_settings(), "ai_user_monthly", 0)
    for k in ("ai_admin_daily", "ai_admin_weekly", "ai_admin_monthly"):
        monkeypatch.setattr(get_settings(), k, 0)
    for _ in range(4):
        assert api.post("/api/ai/parse-entry", BODY).status_code == 200
    # 前 3 次 openrouter 失敗後進入冷卻，第 4 次直接跳過
    assert calls.count("openrouter") == 3 and ai_providers.cooling_down("openrouter")
    assert calls[-1] == "nvidia"


def test_all_providers_fail_does_not_charge(api: Api, monkeypatch) -> None:  # noqa: ANN001
    def beh(name, payload):  # noqa: ANN001, ANN202
        raise TimeoutError()

    fake(monkeypatch, beh)
    api.register("alice")
    r = api.post("/api/ai/parse-entry", BODY)
    assert r.status_code == 503 and usage_rows() == []
    assert api.get("/api/ai/status").json()["quota"]["daily"]["used"] == 0


def test_unparseable_output_does_not_charge(api: Api, monkeypatch) -> None:  # noqa: ANN001
    fake(monkeypatch, lambda n, p: ok({"entries": [{"amount": 0}]}))
    api.register("alice")
    assert api.post("/api/ai/parse-entry", BODY).status_code == 422
    assert usage_rows() == []


def test_not_configured(api: Api, monkeypatch) -> None:  # noqa: ANN001
    s = get_settings()
    monkeypatch.setattr(s, "ai_openrouter_api_key", "")
    monkeypatch.setattr(s, "ai_nvidia_api_key", "")
    api.register("alice")
    st = api.get("/api/ai/status").json()
    assert st["configured"] is False and st["available"] is False
    assert api.post("/api/ai/parse-entry", BODY).status_code == 503


def test_daily_quota_and_other_user_unaffected(api: Api, monkeypatch) -> None:  # noqa: ANN001
    fake(monkeypatch, lambda n, p: ok(GOOD))
    api.register("alice")
    for _ in range(3):
        assert api.post("/api/ai/parse-entry", BODY).status_code == 200
    r = api.post("/api/ai/parse-entry", BODY)
    assert r.status_code == 429 and "今日" in r.json()["detail"]
    assert len(usage_rows()) == 3  # 被拒絕的預留不會留下紀錄
    bob = Api("10.0.0.9")
    bob.register("bob")
    assert bob.post("/api/ai/parse-entry", BODY).status_code == 200


def _backdate(rows_to_shift: int, to: datetime) -> None:
    for db in session_scope():
        for r in db.query(AiUsage).order_by(AiUsage.id).limit(rows_to_shift):
            r.created_at = to


def test_windows_reset(api: Api, monkeypatch) -> None:  # noqa: ANN001
    """日額度用完後，把紀錄移到昨天 → 當天額度恢復，但週額度仍累計。"""
    fake(monkeypatch, lambda n, p: ok(GOOD))
    api.register("alice")
    for _ in range(3):
        assert api.post("/api/ai/parse-entry", BODY).status_code == 200
    assert api.post("/api/ai/parse-entry", BODY).status_code == 429
    b = ai_quota.window_bounds()
    _backdate(3, b["daily"][0] - timedelta(hours=1))
    if b["weekly"][0] > b["daily"][0] - timedelta(hours=1):  # 今天是週一：昨天已在上一週
        pytest.skip("週一時昨天屬於上一週，無法驗證「日重置但週累計」")
    st = api.get("/api/ai/status").json()["quota"]
    assert st["daily"]["used"] == 0 and st["weekly"]["used"] == 3
    # 週限額 5：再用 2 次後被週額度擋下，訊息指出「本週」
    assert api.post("/api/ai/parse-entry", BODY).status_code == 200
    assert api.post("/api/ai/parse-entry", BODY).status_code == 200
    r = api.post("/api/ai/parse-entry", BODY)
    assert r.status_code == 429 and "本週" in r.json()["detail"]


def test_window_bounds_taipei() -> None:
    # 2026-10-28（週三）10:00 台北 = 02:00 UTC
    b = ai_quota.window_bounds(datetime(2026, 10, 28, 2, 0))
    assert b["daily"] == (datetime(2026, 10, 27, 16, 0), datetime(2026, 10, 28, 16, 0))
    assert b["weekly"] == (datetime(2026, 10, 25, 16, 0), datetime(2026, 11, 1, 16, 0))  # 週一 10/26 00:00 台北
    assert b["monthly"] == (datetime(2026, 9, 30, 16, 0), datetime(2026, 10, 31, 16, 0))
    dec = ai_quota.window_bounds(datetime(2026, 12, 31, 20, 0))  # 台北已是 2027-01-01
    assert dec["monthly"] == (datetime(2026, 12, 31, 16, 0), datetime(2027, 1, 31, 16, 0))


def test_global_daily_cap(api: Api, monkeypatch) -> None:  # noqa: ANN001
    fake(monkeypatch, lambda n, p: ok(GOOD))
    s = get_settings()
    monkeypatch.setattr(s, "ai_global_daily", 2)
    api.register("alice")
    bob = Api("10.0.0.9")
    bob.register("bob")
    assert api.post("/api/ai/parse-entry", BODY).status_code == 200
    assert bob.post("/api/ai/parse-entry", BODY).status_code == 200
    r = api.post("/api/ai/parse-entry", BODY)
    assert r.status_code == 429 and "全站" in r.json()["detail"]
    st = api.get("/api/ai/status").json()
    assert st["available"] is False


def test_admin_settings(admin_and_user, monkeypatch) -> None:  # noqa: ANN001
    admin, user = admin_and_user
    fake(monkeypatch, lambda n, p: ok(GOOD))
    assert user.get("/api/admin/ai").status_code == 403
    a = admin.get("/api/admin/ai").json()
    assert a["user_daily"] == 3 and a["overridden"] is False
    assert [p["name"] for p in a["providers"]] == ["openrouter", "nvidia"] and all(p["configured"] for p in a["providers"])
    # 調高每日額度
    r = admin.patch("/api/admin/ai", {"user_daily": 10, "user_weekly": 20, "user_monthly": 50})
    assert r.status_code == 200 and r.json()["user_daily"] == 10 and r.json()["overridden"] is True
    for _ in range(4):
        assert user.post("/api/ai/parse-entry", BODY).status_code == 200
    assert admin.get("/api/admin/ai").json()["used_today"] == 4
    # 關閉 AI
    assert admin.patch("/api/admin/ai", {"enabled": False}).json()["enabled"] is False
    assert user.post("/api/ai/parse-entry", BODY).status_code == 503
    assert user.get("/api/ai/status").json()["available"] is False
    assert admin.patch("/api/admin/ai", {"user_daily": -1}).status_code == 422


def test_text_validation(api: Api, monkeypatch) -> None:  # noqa: ANN001
    fake(monkeypatch, lambda n, p: ok(GOOD))
    api.register("alice")
    assert api.post("/api/ai/parse-entry", {**BODY, "text": ""}).status_code == 422
    assert api.post("/api/ai/parse-entry", {**BODY, "text": "x" * 301}).status_code == 422
    assert api.post("/api/ai/parse-entry", {**BODY, "today": "昨天"}).status_code == 422


def test_extract_json_tolerates_noise() -> None:
    assert ai_providers.extract_json('好的：\n```json\n{"entries": []}\n```') == {"entries": []}
    assert ai_providers.extract_json('[{"amount": 1}]') == [{"amount": 1}]
    with pytest.raises(ValueError):
        ai_providers.extract_json("沒有 json")


def test_console_requires_admin_and_shows_everything(admin_and_user, monkeypatch) -> None:  # noqa: ANN001
    admin, user = admin_and_user

    def beh(name, payload):  # noqa: ANN001, ANN202
        if name == "openrouter":
            raise urllib.error.HTTPError("u", 401, "x", {}, None)  # type: ignore[arg-type]
        return ok(GOOD)

    fake(monkeypatch, beh)
    assert user.get("/api/admin/ai/console").status_code == 403
    assert user.post("/api/admin/ai/test", {"provider": "nvidia"}).status_code == 403
    for _ in range(2):
        assert user.post("/api/ai/parse-entry", BODY).status_code == 200
    c = admin.get("/api/admin/ai/console").json()
    assert c["totals"] == {"today": 2, "week": 2, "month": 2}
    assert c["by_user"][0]["username"] == "alice" and c["by_user"][0]["today"] == 2
    assert len(c["recent"]) == 2 and c["recent"][0]["provider"] == "nvidia" and c["recent"][0]["username"] == "alice"
    assert len(c["daily"]) == 7 and c["daily"][-1]["count"] == 2
    p = {x["name"]: x for x in c["providers"]}
    assert p["openrouter"]["fail"] == 2 and "401" in p["openrouter"]["last_error"] and "Key" in p["openrouter"]["last_error"]
    assert p["nvidia"]["ok"] == 2 and p["nvidia"]["last_latency_ms"] is not None
    assert p["openrouter"]["key_hint"] == "••••" and p["openrouter"]["base_host"] == "openrouter.ai"
    assert "k1" not in json.dumps(c)  # Key 不會出現在回應中
    assert c["settings"]["user_daily"] == 3 and c["timezone"] == "Asia/Taipei"


def test_key_hint_masks_all_but_last4(admin_and_user, monkeypatch) -> None:  # noqa: ANN001
    admin, _ = admin_and_user
    monkeypatch.setattr(get_settings(), "ai_nvidia_api_key", "nvapi-SECRETSECRET-wxyz")
    c = admin.get("/api/admin/ai/console").json()
    nv = next(x for x in c["providers"] if x["name"] == "nvidia")
    assert nv["key_hint"] == "••••wxyz" and "SECRET" not in json.dumps(c)


def test_provider_connection_test(admin_and_user, monkeypatch) -> None:  # noqa: ANN001
    admin, user = admin_and_user
    state = {"fail": True}

    def beh(name, payload):  # noqa: ANN001, ANN202
        assert payload["max_tokens"] == 8  # 測試請求要夠小
        if state["fail"]:
            raise urllib.error.HTTPError("u", 429, "x", {}, None)  # type: ignore[arg-type]
        return {"choices": [{"message": {"content": "OK"}}]}

    fake(monkeypatch, beh)
    r = admin.post("/api/admin/ai/test", {"provider": "openrouter"}).json()
    assert r["ok"] is False and "429" in r["detail"] and r["latency_ms"] is None
    state["fail"] = False
    r = admin.post("/api/admin/ai/test", {"provider": "openrouter"}).json()
    assert r["ok"] is True and r["latency_ms"] is not None
    assert admin.post("/api/admin/ai/test", {"provider": "nope"}).status_code == 404
    # 測試不扣任何使用者額度
    assert usage_rows() == []
    logs = admin.get("/api/admin/audit-logs", params={"action": "admin.ai_test"}).json()["items"]
    assert [l["success"] for l in logs] == [True, False]


def test_connection_test_clears_cooldown(admin_and_user, monkeypatch) -> None:  # noqa: ANN001
    admin, _ = admin_and_user
    for _ in range(3):
        ai_providers._record("openrouter", False, error="x")
    assert ai_providers.cooling_down("openrouter")
    fake(monkeypatch, lambda n, p: {"choices": [{"message": {"content": "OK"}}]})
    assert admin.post("/api/admin/ai/test", {"provider": "openrouter"}).json()["ok"] is True
    assert not ai_providers.cooling_down("openrouter")


def test_unconfigured_provider_test(admin_and_user, monkeypatch) -> None:  # noqa: ANN001
    admin, _ = admin_and_user
    monkeypatch.setattr(get_settings(), "ai_nvidia_api_key", "")
    r = admin.post("/api/admin/ai/test", {"provider": "nvidia"}).json()
    assert r["ok"] is False and "尚未設定" in r["detail"]


def test_describe_error() -> None:
    d = ai_providers.describe_error
    assert "Key" in d(urllib.error.HTTPError("u", 401, "x", {}, None))  # type: ignore[arg-type]
    assert "MODEL" in d(urllib.error.HTTPError("u", 404, "x", {}, None))  # type: ignore[arg-type]
    assert "供應商伺服器" in d(urllib.error.HTTPError("u", 503, "x", {}, None))  # type: ignore[arg-type]
    assert "逾時" in d(TimeoutError())
    assert "無法連線" in d(urllib.error.URLError("dns"))
    assert "格式" in d(ValueError())


# ── v2：問答、預算建議、洞察、分類整理、收據辨識 ──

SUMMARY = {"currency": "TWD", "months": [{"label": "2026-09", "expense": 30000, "byCategory": {"飲食": 9000, "交通": 3000}}], "fixedMonthly": 12000}
IMG = "data:image/jpeg;base64," + "A" * 200


def test_ask(api: Api, monkeypatch) -> None:  # noqa: ANN001
    seen: list[dict] = []
    fake(monkeypatch, lambda n, p: (seen.append(p), ok({"answer": "  近三個月平均 3 萬。 ", "followups": ["要不要建預算？", "", "x" * 100, "a", "b"]}))[1])
    api.register("alice")
    r = api.post("/api/ai/ask", {"question": "下個月日常預算多少？", "summary": SUMMARY})
    assert r.status_code == 200, r.text
    j = r.json()
    assert j["answer"] == "近三個月平均 3 萬。" and len(j["followups"]) == 3 and all(len(f) <= 40 for f in j["followups"])
    assert j["quota"]["daily"]["used"] == 1
    sent = json.loads(seen[0]["messages"][1]["content"])
    assert set(sent) == {"問題", "摘要"} and sent["摘要"]["fixedMonthly"] == 12000


def test_ask_limits_and_bad_output(api: Api, monkeypatch) -> None:  # noqa: ANN001
    fake(monkeypatch, lambda n, p: ok({"answer": ""}))
    api.register("alice")
    big = {"x": "字" * 15000}
    assert api.post("/api/ai/ask", {"question": "?", "summary": big}).status_code == 422  # 摘要太大
    assert api.post("/api/ai/ask", {"question": "", "summary": SUMMARY}).status_code == 422
    assert api.post("/api/ai/ask", {"question": "x" * 301, "summary": SUMMARY}).status_code == 422
    r = api.post("/api/ai/ask", {"question": "你好", "summary": SUMMARY})
    assert r.status_code == 422 and usage_rows() == []  # 模型回空答案：不扣額度


def test_budget_plan_validates_categories(api: Api, monkeypatch) -> None:  # noqa: ANN001
    plan = {"total": "41,500.4", "categories": [
        {"name": "飲食", "amount": 9500, "reason": "近三月平均再加 5%"},
        {"name": "不存在", "amount": 1},
        {"name": "交通", "amount": -3},
        {"name": "娛樂", "amount": 2000.6}], "tips": ["少叫外送", "", "a", "b", "c", "d"], "assumption": "依近 3 個月"}
    fake(monkeypatch, lambda n, p: ok(plan))
    api.register("alice")
    r = api.post("/api/ai/budget-plan", {"summary": SUMMARY, "categories": ["飲食", "交通", "娛樂"]})
    assert r.status_code == 200, r.text
    j = r.json()
    assert j["total"] == 41500 and [c["name"] for c in j["categories"]] == ["飲食", "娛樂"] and j["categories"][1]["amount"] == 2001
    assert len(j["tips"]) == 4


def test_budget_plan_without_valid_categories_fails_free(api: Api, monkeypatch) -> None:  # noqa: ANN001
    fake(monkeypatch, lambda n, p: ok({"total": 1000, "categories": [{"name": "亂寫", "amount": 5}]}))
    api.register("alice")
    assert api.post("/api/ai/budget-plan", {"summary": SUMMARY, "categories": ["飲食"]}).status_code == 422
    assert usage_rows() == []


def test_insights(api: Api, monkeypatch) -> None:  # noqa: ANN001
    fake(monkeypatch, lambda n, p: ok({"headline": "支出比上月多 12%", "points": ["飲食 +3,000", "無消費日 4 天"], "suggestion": "外送改成每週 2 次"}))
    api.register("alice")
    r = api.post("/api/ai/insights", {"summary": SUMMARY, "label": "2026 年 9 月"})
    assert r.status_code == 200 and r.json()["headline"] == "支出比上月多 12%" and len(r.json()["points"]) == 2
    fake(monkeypatch, lambda n, p: ok({"headline": "", "points": []}))
    assert api.post("/api/ai/insights", {"summary": SUMMARY}).status_code == 422


def test_categorize(api: Api, monkeypatch) -> None:  # noqa: ANN001
    fake(monkeypatch, lambda n, p: ok({"items": [{"i": 0, "category": "午餐"}, {"i": 1, "category": "不存在"}, {"i": 9, "category": "午餐"}, {"i": 2, "category": None}, {"i": "1", "category": "早餐"}]}))
    api.register("alice")
    body = {"notes": ["  麥當勞 ", "亂碼", "Uber"], "categories": ["午餐", "早餐"], "kind": "expense", "hour": 8}
    r = api.post("/api/ai/categorize", body)
    assert r.status_code == 200, r.text
    assert r.json()["items"] == [{"index": 0, "category": "午餐"}, {"index": 1, "category": "早餐"}]
    # categorize 不計入額度（daily.used 維持 0）
    assert r.json()["quota"]["daily"]["used"] == 0
    assert api.post("/api/ai/categorize", {**body, "notes": ["x"] * 41}).status_code == 422
    assert api.post("/api/ai/categorize", {**body, "notes": []}).status_code == 422


def test_receipt_costs_two_and_sends_image(api: Api, monkeypatch) -> None:  # noqa: ANN001
    seen: list[dict] = []
    good = {"entries": [{"type": "expense", "amount": 356, "note": "全聯", "category": "午餐", "date": "2026-10-27"}]}
    fake(monkeypatch, lambda n, p: (seen.append(p), ok(good))[1])
    api.register("alice")
    body = {"image": IMG, "categories": ["午餐"], "accounts": ["現金"], "today": "2026-10-28"}
    r = api.post("/api/ai/receipt", body)
    assert r.status_code == 200, r.text
    assert r.json()["entries"][0]["amount"] == 356 and r.json()["quota"]["daily"]["used"] == 2
    content = seen[0]["messages"][1]["content"]
    assert isinstance(content, list) and content[1]["image_url"]["url"] == IMG
    assert api.post("/api/ai/receipt", {**body, "image": "http://evil/x.png"}).status_code == 422
    assert api.post("/api/ai/receipt", {**body, "image": "data:text/html;base64,AAAA" + "A" * 200}).status_code == 422
    assert api.post("/api/ai/receipt", {**body, "image": "data:image/jpeg;base64," + "A" * 1_300_000}).status_code == 422


def test_receipt_quota_needs_two_points(api: Api, monkeypatch) -> None:  # noqa: ANN001
    fake(monkeypatch, lambda n, p: ok({"entries": [{"type": "expense", "amount": 10}]}))
    monkeypatch.setattr(get_settings(), "ai_user_daily", 3)
    api.register("alice")
    body = {"image": IMG, "categories": [], "accounts": [], "today": "2026-10-28"}
    assert api.post("/api/ai/receipt", body).status_code == 200  # 2/3
    r = api.post("/api/ai/receipt", body)
    assert r.status_code == 429 and "今日" in r.json()["detail"]  # 需要 2 點但只剩 1
    assert sum(u.cost for u in usage_rows()) == 2


def test_receipt_unreadable_not_charged(api: Api, monkeypatch) -> None:  # noqa: ANN001
    fake(monkeypatch, lambda n, p: ok({"entries": []}))
    api.register("alice")
    r = api.post("/api/ai/receipt", {"image": IMG, "categories": [], "accounts": [], "today": "2026-10-28"})
    assert r.status_code == 422 and usage_rows() == []


def test_global_per_minute_guard(api: Api, monkeypatch) -> None:  # noqa: ANN001
    fake(monkeypatch, lambda n, p: ok({"answer": "好"}))
    monkeypatch.setattr(get_settings(), "ai_global_per_minute", 2)
    monkeypatch.setattr(get_settings(), "ai_user_daily", 0)
    monkeypatch.setattr(get_settings(), "ai_user_weekly", 0)
    monkeypatch.setattr(get_settings(), "ai_user_monthly", 0)
    for k in ("ai_admin_daily", "ai_admin_weekly", "ai_admin_monthly"):
        monkeypatch.setattr(get_settings(), k, 0)
    api.register("alice")
    for _ in range(2):
        assert api.post("/api/ai/ask", {"question": "嗨", "summary": SUMMARY}).status_code == 200
    r = api.post("/api/ai/ask", {"question": "嗨", "summary": SUMMARY})
    assert r.status_code == 429 and "每分鐘" in r.json()["detail"]
    assert len(usage_rows()) == 2  # 被擋下的不會預留


def test_gemini_provider_builtin(monkeypatch) -> None:  # noqa: ANN001
    s = get_settings()
    monkeypatch.setattr(s, "ai_providers", "gemini")
    monkeypatch.setattr(s, "ai_gemini_api_key", "AIza-test-key-123456")
    (p,) = ai_providers.providers(s)
    assert p.name == "gemini" and p.configured and p.base_url.startswith("https://generativelanguage.googleapis.com") and p.model.startswith("gemini")


def test_old_custom_gemini_setup_still_works(monkeypatch) -> None:  # noqa: ANN001
    s = get_settings()
    monkeypatch.setattr(s, "ai_providers", "custom")
    monkeypatch.setattr(s, "ai_custom_base_url", "https://generativelanguage.googleapis.com/v1beta/openai")
    monkeypatch.setattr(s, "ai_custom_api_key", "k")
    monkeypatch.setattr(s, "ai_custom_model", "gemini-flash-lite-latest")
    assert [p.name for p in ai_providers.providers(s) if p.configured] == ["custom"]


# ── v2.1：一般使用者與管理員的額度分開 ──

def _set(monkeypatch, **kw) -> None:  # noqa: ANN001, ANN003
    for k, v in kw.items():
        monkeypatch.setattr(get_settings(), k, v)


def test_admin_and_user_have_separate_quotas(admin_and_user, monkeypatch) -> None:  # noqa: ANN001
    admin, user = admin_and_user
    fake(monkeypatch, lambda n, p: ok(GOOD))
    _set(monkeypatch, ai_user_daily=2, ai_user_weekly=50, ai_user_monthly=50, ai_admin_daily=5, ai_admin_weekly=50, ai_admin_monthly=50)
    # 一般使用者 2 次就沒了
    assert user.get("/api/ai/status").json()["role"] == "user"
    for _ in range(2):
        assert user.post("/api/ai/parse-entry", BODY).status_code == 200
    r = user.post("/api/ai/parse-entry", BODY)
    assert r.status_code == 429 and "2 次" in r.json()["detail"]
    # 管理員有自己的 5 次，不受一般使用者影響
    st = admin.get("/api/ai/status").json()
    assert st["role"] == "admin" and st["quota"]["daily"]["limit"] == 5 and st["quota"]["daily"]["used"] == 0
    for _ in range(5):
        assert admin.post("/api/ai/parse-entry", BODY).status_code == 200
    r = admin.post("/api/ai/parse-entry", BODY)
    assert r.status_code == 429 and "5 次" in r.json()["detail"]
    # 使用者的額度也不會被管理員用掉
    assert user.get("/api/ai/status").json()["quota"]["daily"]["used"] == 2


def test_admin_limits_editable_and_console_splits_by_role(admin_and_user, monkeypatch) -> None:  # noqa: ANN001
    admin, user = admin_and_user
    fake(monkeypatch, lambda n, p: ok(GOOD))
    a = admin.get("/api/admin/ai").json()
    assert (a["admin_daily"], a["admin_weekly"], a["admin_monthly"]) == (3, 5, 8)
    r = admin.patch("/api/admin/ai", {"admin_daily": 9, "admin_weekly": 90, "admin_monthly": 900, "user_daily": 4})
    assert r.status_code == 200 and r.json()["admin_daily"] == 9 and r.json()["user_daily"] == 4 and r.json()["admin_monthly"] == 900
    assert admin.patch("/api/admin/ai", {"admin_daily": -1}).status_code == 422
    for _ in range(2):
        assert user.post("/api/ai/parse-entry", BODY).status_code == 200
    for _ in range(3):
        assert admin.post("/api/ai/parse-entry", BODY).status_code == 200
    c = admin.get("/api/admin/ai/console").json()
    assert c["by_role"]["user"]["today"] == 2 and c["by_role"]["admin"]["today"] == 3 and c["totals"]["today"] == 5
    assert {(u["username"], u["role"]) for u in c["by_user"]} == {("admin", "admin"), ("alice", "user")}
    # 一般使用者看不到這些設定
    assert user.patch("/api/admin/ai", {"admin_daily": 1}).status_code == 403


def test_global_cap_applies_to_both_roles(admin_and_user, monkeypatch) -> None:  # noqa: ANN001
    admin, user = admin_and_user
    fake(monkeypatch, lambda n, p: ok(GOOD))
    _set(monkeypatch, ai_global_daily=2, ai_user_daily=10, ai_admin_daily=10)
    assert user.post("/api/ai/parse-entry", BODY).status_code == 200
    assert admin.post("/api/ai/parse-entry", BODY).status_code == 200
    assert "全站" in admin.post("/api/ai/parse-entry", BODY).json()["detail"]


# ── v2.1：搜尋規劃與通用解說 ──

PLAN_BODY = {"text": "前幾天跟朋友吃飯大概五千", "categories": ["飲食", "交通"], "accounts": ["玉山", "錢包"], "tags": ["旅遊"], "today": "2026-10-28"}


def test_search_plan_validates(api: Api, monkeypatch) -> None:  # noqa: ANN001
    plan = {"keywords": ["朋友", "", "x" * 50], "category": "飲食", "account": "不存在", "tag": "旅遊", "type": "expense",
            "date_start": "2026-10-30", "date_end": "2026-10-23", "min": "6,000", "max": 4500}
    seen: list[dict] = []
    fake(monkeypatch, lambda n, p: (seen.append(p), ok(plan))[1])
    api.register("alice")
    r = api.post("/api/ai/search-plan", PLAN_BODY)
    assert r.status_code == 200, r.text
    j = r.json()
    assert j["keywords"] == ["朋友", "x" * 20] and j["category"] == "飲食" and j["account"] is None and j["tag"] == "旅遊" and j["type"] == "expense"
    assert (j["date_start"], j["date_end"]) == ("2026-10-23", "2026-10-30")  # 顛倒的日期會對調
    assert (j["min"], j["max"]) == (4500, 6000)
    sent = json.loads(seen[0]["messages"][1]["content"])
    assert set(sent) == {"今天", "描述", "可選分類", "可選帳戶", "可選標籤"}  # 不含任何帳目


def test_search_plan_rejects_garbage_and_is_free(api: Api, monkeypatch) -> None:  # noqa: ANN001
    fake(monkeypatch, lambda n, p: ok({"keywords": [], "category": "亂寫", "date_start": "1900-01-01", "type": "refund", "min": -5}))
    api.register("alice")
    assert api.post("/api/ai/search-plan", PLAN_BODY).status_code == 422
    assert usage_rows() == []
    assert api.post("/api/ai/search-plan", {**PLAN_BODY, "text": ""}).status_code == 422
    assert api.post("/api/ai/search-plan", {**PLAN_BODY, "text": "x" * 201}).status_code == 422
    assert api.post("/api/ai/search-plan", {**PLAN_BODY, "today": "昨天"}).status_code == 422


def test_explain(api: Api, monkeypatch) -> None:  # noqa: ANN001
    seen: list[dict] = []
    fake(monkeypatch, lambda n, p: (seen.append(p), ok({"headline": "旅行花了 3 萬", "points": ["住宿佔 40%", "第 3 天花最多"], "suggestion": "下次先訂機票"}))[1])
    api.register("alice")
    r = api.post("/api/ai/explain", {"subject": "專案：日本旅行", "summary": {"expense": 30000}})
    assert r.status_code == 200 and r.json()["headline"] == "旅行花了 3 萬" and len(r.json()["points"]) == 2
    assert json.loads(seen[0]["messages"][1]["content"]) == {"對象": "專案：日本旅行", "摘要": {"expense": 30000}}
    assert api.post("/api/ai/explain", {"subject": "", "summary": {}}).status_code == 422
    assert api.post("/api/ai/explain", {"subject": "x", "summary": {"x": "字" * 15000}}).status_code == 422


# ── v2.1.1：推理模型（NVIDIA Nemotron）──

def test_nemotron_defaults_disable_thinking(monkeypatch) -> None:  # noqa: ANN001
    s = get_settings()
    monkeypatch.setattr(s, "ai_providers", "nvidia")
    monkeypatch.setattr(s, "ai_nvidia_api_key", "nvapi-xxxxxxxxxxxx")
    monkeypatch.setattr(s, "ai_nvidia_model", "nvidia/nemotron-3.5-super-vl-120b-a12b")
    monkeypatch.setattr(s, "ai_nvidia_extra_body", "")
    (p,) = ai_providers.providers(s)
    assert p.configured and p.extra == {"chat_template_kwargs": {"enable_thinking": False}}
    # 其他模型／供應商不會被偷偷加參數
    monkeypatch.setattr(s, "ai_nvidia_model", "meta/llama-3.3-70b-instruct")
    assert ai_providers.providers(s)[0].extra == {}
    monkeypatch.setattr(s, "ai_providers", "gemini")
    monkeypatch.setattr(s, "ai_gemini_api_key", "k")
    assert ai_providers.providers(s)[0].extra == {}


def test_extra_body_env_overrides_and_invalid_is_ignored(monkeypatch) -> None:  # noqa: ANN001
    s = get_settings()
    monkeypatch.setattr(s, "ai_providers", "nvidia")
    monkeypatch.setattr(s, "ai_nvidia_api_key", "k")
    monkeypatch.setattr(s, "ai_nvidia_model", "nvidia/nemotron-3.5-super-vl-120b-a12b")
    monkeypatch.setattr(s, "ai_nvidia_extra_body", '{"temperature": 1.0, "top_p": 0.95}')
    assert ai_providers.providers(s)[0].extra == {"temperature": 1.0, "top_p": 0.95}  # 自訂的取代預設
    monkeypatch.setattr(s, "ai_nvidia_extra_body", "not json")
    assert ai_providers.providers(s)[0].extra == {"chat_template_kwargs": {"enable_thinking": False}}  # 無效就回到預設
    monkeypatch.setattr(s, "ai_nvidia_extra_body", "[1,2]")
    assert ai_providers.providers(s)[0].extra != [1, 2]


def test_extra_body_is_sent_in_request_and_overrides(api: Api, monkeypatch) -> None:  # noqa: ANN001
    s = get_settings()
    monkeypatch.setattr(s, "ai_providers", "nvidia")
    monkeypatch.setattr(s, "ai_nvidia_api_key", "k")
    monkeypatch.setattr(s, "ai_nvidia_model", "nvidia/nemotron-3.5-super-vl-120b-a12b")
    monkeypatch.setattr(s, "ai_nvidia_extra_body", "")
    seen: list[dict] = []
    fake(monkeypatch, lambda n, p: (seen.append(p), ok(GOOD))[1])
    api.register("alice")
    assert api.post("/api/ai/parse-entry", BODY).status_code == 200
    assert seen[0]["chat_template_kwargs"] == {"enable_thinking": False} and seen[0]["model"].startswith("nvidia/nemotron")
    assert seen[0]["temperature"] == 0 and seen[0]["max_tokens"] >= 800


def test_console_shows_extra_keys_not_values(admin_and_user, monkeypatch) -> None:  # noqa: ANN001
    admin, _ = admin_and_user
    s = get_settings()
    monkeypatch.setattr(s, "ai_providers", "nvidia")
    monkeypatch.setattr(s, "ai_nvidia_api_key", "nvapi-abcdefghijkl")
    monkeypatch.setattr(s, "ai_nvidia_model", "nvidia/nemotron-3.5-super-vl-120b-a12b")
    monkeypatch.setattr(s, "ai_nvidia_extra_body", '{"chat_template_kwargs": {"enable_thinking": false}, "top_p": 0.9}')
    p = admin.get("/api/admin/ai/console").json()["providers"][0]
    assert p["extra_keys"] == ["chat_template_kwargs", "top_p"]


def test_clean_content_handles_reasoning_output() -> None:
    cc = ai_providers.clean_content
    assert cc('<think>先想一想 {"a": 1}</think>{"x": 2}') == '{"x": 2}'
    assert cc('我先分析…\n</think>\n{"x": 2}').strip() == '{"x": 2}'  # 只留結尾標籤（模板已開頭）
    assert cc('{"x": 2}') == '{"x": 2}'
    for bad in (None, "", "   ", "<think>想到一半就被截斷 {"):
        with pytest.raises(ValueError):
            cc(bad)


def test_reasoning_model_without_answer_fails_with_hint_and_is_free(api: Api, monkeypatch) -> None:  # noqa: ANN001
    # content 為 null、只有 reasoning_content：思考用完了輸出長度
    fake(monkeypatch, lambda n, p: {"choices": [{"message": {"content": None, "reasoning_content": "想了很久…"}}]})
    api.register("alice")
    r = api.post("/api/ai/parse-entry", BODY)
    assert r.status_code == 503 and usage_rows() == []
    assert "思考" in ai_providers.health("openrouter").last_error


def test_connection_test_accepts_reasoning_only_reply(admin_and_user, monkeypatch) -> None:  # noqa: ANN001
    admin, _ = admin_and_user
    fake(monkeypatch, lambda n, p: {"choices": [{"message": {"content": None, "reasoning_content": "thinking"}}]})
    assert admin.post("/api/admin/ai/test", {"provider": "openrouter"}).json()["ok"] is True  # 能連上、Key 有效就算通
    fake(monkeypatch, lambda n, p: {"choices": [{"message": {"content": None}}]})
    assert admin.post("/api/admin/ai/test", {"provider": "openrouter"}).json()["ok"] is False


# ── 新支出的市價檢查：不計額度 ──
PRICE = {"category": "午餐", "note": "海鮮餐廳", "amount": 5200, "currency": "TWD", "date": "2026-10-28", "usual": 120}


def test_price_check_is_free_and_validated(api: Api, monkeypatch) -> None:  # noqa: ANN001
    api.register("pc1")
    fake(monkeypatch, lambda n, p: ok({"verdict": "high", "typical_min": 200, "typical_max": 900, "reason": "午餐一般不到 900 元"}))
    for _ in range(5):  # 額度上限只有 3 次/日：不計額度的功能超過也照樣能用
        r = api.post("/api/ai/price-check", PRICE)
        assert r.status_code == 200
    body = r.json()
    assert body == {"verdict": "high", "typical_min": 200.0, "typical_max": 900.0, "reason": "午餐一般不到 900 元"}
    # 沒有扣任何額度（只留 cost=0 的紀錄供管理員看）
    assert all(row.cost == 0 and row.kind == "price_check" for row in usage_rows())
    st = api.get("/api/ai/status").json()["quota"]["daily"]
    assert st["used"] == 0 and st["remaining"] == 3


def test_price_check_rejects_garbage_and_failures_are_free(api: Api, monkeypatch) -> None:  # noqa: ANN001
    api.register("pc2")
    fake(monkeypatch, lambda n, p: ok({"verdict": "maybe"}))
    assert api.post("/api/ai/price-check", PRICE).status_code == 422
    fake(monkeypatch, lambda n, p: ok({"verdict": "reasonable", "typical_min": 900, "typical_max": 100, "reason": "x" * 500}))
    r = api.post("/api/ai/price-check", PRICE).json()
    assert r["typical_min"] == 100.0 and r["typical_max"] == 900.0 and len(r["reason"]) <= 100  # 範圍自動校正、說明截斷
    assert api.post("/api/ai/price-check", {**PRICE, "amount": -5}).status_code == 422
    assert api.post("/api/ai/price-check", {**PRICE, "currency": "TWDX"}).status_code == 422


def test_price_check_respects_per_minute_cap_and_admin_switch(api: Api, monkeypatch) -> None:  # noqa: ANN001
    api.register("pc3")
    fake(monkeypatch, lambda n, p: ok({"verdict": "unknown", "typical_min": None, "typical_max": None, "reason": ""}))
    codes = [api.post("/api/ai/price-check", PRICE).status_code for _ in range(21)]
    assert codes[:20] == [200] * 20 and codes[20] == 429  # 每人每分鐘 20 次
    # 管理員關閉 AI 總開關：不計額度的功能也一併停止
    api.post("/api/auth/logout")
    from tests.conftest import Api as _Api
    a = _Api("10.9.9.9")
    a.login("pc3")
    assert a.patch("/api/admin/ai", {"enabled": False}).status_code == 200
    from app.api.deps import reset_rate_limits
    reset_rate_limits()
    assert a.post("/api/ai/price-check", PRICE).status_code == 503


# ── v4.0：操作助手（agent-plan）：AI 只規劃，輸出必須通過白名單驗證 ──

AGENT_BODY = {"text": "把上個月 Uber 改成通勤並設通勤預算 3000", "categories": ["通勤", "飲食", "訂閱"], "accounts": ["玉山", "房貸"], "today": "2026-11-05"}


def test_agent_plan_validates_and_filters(api: Api, monkeypatch) -> None:  # noqa: ANN001
    plan = {"summary": "歸類並設預算", "steps": [
        {"tool": "reclassify", "args": {"keywords": ["Uber", "台灣大車隊"], "from_category": "不存在", "account": None, "type": "expense", "date_start": "2026-10-31", "date_end": "2026-10-01", "to_category": "通勤"}},
        {"tool": "set_budget", "args": {"category": "通勤", "amount": "3,000", "alert_percent": 80}},
        {"tool": "delete_everything", "args": {}},                                            # 不在白名單：丟掉
        {"tool": "reclassify", "args": {"keywords": [], "to_category": "通勤"}},               # 沒有篩選條件＝整本帳：丟掉
        {"tool": "reclassify", "args": {"keywords": ["x"], "to_category": "亂寫的分類"}},       # 分類不在名單：丟掉
        {"tool": "set_budget", "args": {"category": "通勤", "amount": -5}},                    # 金額不合法：丟掉
        {"tool": "add_recurring", "args": {"name": "Netflix", "amount": 390, "freq": "month", "day": 12, "category": "訂閱", "account": "玉山", "kind": "subscription"}},
        {"tool": "prepayment_sim", "args": {"account": "房貸", "lump_sum": 200000, "extra_monthly": 0}},
    ]}
    seen: list[dict] = []
    fake(monkeypatch, lambda n, p: (seen.append(p), ok(plan))[1])
    api.register("alice")
    r = api.post("/api/ai/agent-plan", AGENT_BODY)
    assert r.status_code == 200, r.text
    steps = r.json()["steps"]
    assert [s["tool"] for s in steps] == ["reclassify", "set_budget", "add_recurring", "prepayment_sim"]
    rc = steps[0]["args"]
    assert rc["keywords"] == ["Uber", "台灣大車隊"] and rc["from_category"] is None and (rc["date_start"], rc["date_end"]) == ("2026-10-01", "2026-10-31")
    assert steps[1]["args"]["amount"] == 3000 and steps[1]["args"]["alert_percent"] == 80
    assert steps[2]["args"]["day"] == 12 and steps[2]["args"]["account"] == "玉山"
    sent = json.loads(seen[0]["messages"][1]["content"])
    assert set(sent) == {"今天", "需求", "可選分類", "可選帳戶"}  # 只送名稱與一句話，不含任何帳目


def test_agent_plan_rejects_empty_and_is_free(api: Api, monkeypatch) -> None:  # noqa: ANN001
    fake(monkeypatch, lambda n, p: ok({"summary": "", "steps": [{"tool": "reclassify", "args": {"keywords": [], "to_category": "通勤"}}]}))
    api.register("alice")
    assert api.post("/api/ai/agent-plan", AGENT_BODY).status_code == 422
    assert usage_rows() == []
    assert api.post("/api/ai/agent-plan", {**AGENT_BODY, "text": ""}).status_code == 422


# ── v4.0：帳單截圖對帳（statement） ──

STMT_BODY = {"image": "data:image/jpeg;base64," + "A" * 200, "today": "2026-11-05"}


def test_statement_validates_entries_and_costs_two(api: Api, monkeypatch) -> None:  # noqa: ANN001
    data = {"entries": [
        {"date": "2026-10-08", "amount": "1,642", "type": "expense", "merchant": "AMAZON.COM", "foreign_amount": 50, "foreign_currency": "usd"},
        {"date": "2026-10-09", "amount": 30, "type": "refund", "merchant": "退款"},          # 未知類型 → expense（保守不當收入）
        {"date": "亂寫", "amount": 100, "type": "expense"},                                   # 日期壞：丟掉
        {"date": "2026-10-10", "amount": -5, "type": "expense"},                              # 金額負：丟掉
        {"date": "2015-01-01", "amount": 5, "type": "expense"},                               # 太久以前：丟掉
        {"date": "2026-10-11", "amount": 88, "type": "income", "merchant": "回饋", "foreign_amount": 3, "foreign_currency": "美金"},  # 幣別不是三碼：忽略外幣
    ], "total": 1760}
    fake(monkeypatch, lambda n, p: ok(data))
    api.register("alice")
    r = api.post("/api/ai/statement", STMT_BODY)
    assert r.status_code == 200, r.text
    j = r.json()
    assert [e["date"] for e in j["entries"]] == ["2026-10-08", "2026-10-09", "2026-10-11"]
    assert j["entries"][0]["foreign_currency"] == "USD" and j["entries"][0]["amount"] == 1642
    assert j["entries"][1]["type"] == "expense" and j["entries"][2]["foreign_currency"] is None
    assert j["total"] == 1760
    assert usage_rows()[-1].cost == 2


def test_statement_rejects_garbage_and_bad_images(api: Api, monkeypatch) -> None:  # noqa: ANN001
    fake(monkeypatch, lambda n, p: ok({"entries": [{"date": "x", "amount": 1}], "total": None}))
    api.register("alice")
    assert api.post("/api/ai/statement", STMT_BODY).status_code == 422
    assert usage_rows() == []  # 失敗不扣額度
    assert api.post("/api/ai/statement", {**STMT_BODY, "image": "http://evil/x.png"}).status_code == 422


def test_agent_plan_recurring_without_category_is_kept(api: Api, monkeypatch) -> None:  # noqa: ANN001
    """使用者沒說分類（例如「建立每月 12 號 Netflix 390 的訂閱」）：步驟保留、category 為 None，由前端帶預設分類並提醒。"""
    plan = {"summary": "訂閱", "steps": [
        {"tool": "add_recurring", "args": {"name": "Netflix", "amount": 390, "freq": "month", "day": 12, "category": None, "account": None, "kind": "subscription"}},
        {"tool": "add_recurring", "args": {"name": "亂", "amount": 1, "freq": "month", "day": 1, "category": "不在名單", "account": None}},  # 給了名稱但不在名單：丟掉
    ]}
    fake(monkeypatch, lambda n, p: ok(plan))
    api.register("alice")
    r = api.post("/api/ai/agent-plan", AGENT_BODY)
    assert r.status_code == 200, r.text
    steps = r.json()["steps"]
    assert len(steps) == 1 and steps[0]["args"]["category"] is None and steps[0]["args"]["name"] == "Netflix"


def test_agent_plan_new_tools_add_rule_and_goal(api: Api, monkeypatch) -> None:  # noqa: ANN001
    plan = {"summary": "規則與目標", "steps": [
        {"tool": "add_rule", "args": {"pattern": "uber", "category": "通勤", "account": "玉山"}},
        {"tool": "add_rule", "args": {"pattern": "x", "category": "通勤"}},                     # 關鍵字太短：丟掉
        {"tool": "add_rule", "args": {"pattern": "全聯", "category": "不存在"}},               # 分類不在名單：丟掉
        {"tool": "add_goal", "args": {"name": "日本旅行", "target_amount": "50,000", "deadline": "2026-12-31"}},
        {"tool": "add_goal", "args": {"name": "舊目標", "target_amount": 100, "deadline": "2020-01-01"}},  # 過去的截止日：改成 None
        {"tool": "add_goal", "args": {"name": "", "target_amount": 100}},                      # 沒名稱：丟掉
    ]}
    fake(monkeypatch, lambda n, p: ok(plan))
    api.register("alice")
    r = api.post("/api/ai/agent-plan", AGENT_BODY)
    assert r.status_code == 200, r.text
    steps = r.json()["steps"]
    assert [s["tool"] for s in steps] == ["add_rule", "add_goal", "add_goal"]
    assert steps[0]["args"] == {"pattern": "uber", "category": "通勤", "account": "玉山"}
    assert steps[1]["args"] == {"name": "日本旅行", "target_amount": 50000, "deadline": "2026-12-31", "account": None}
    assert steps[2]["args"]["deadline"] is None


# ── v4.1.0：動作圖譜擴大（記帳、轉帳、結清、存入目標、買進股票、檢視卡） ──

AGENT_BODY_V41 = {**AGENT_BODY, "text": "領年終 20 萬進台新，拿 5 萬還信貸，買 1000 股 0050，結清小明，剩下存進日本旅遊，給我看財務自由",
                  "accounts": ["台新", "信貸"], "categories": ["薪資", "飲食"], "people": ["小明"], "goals": [], "stocks": ["0050"]}


def test_agent_plan_v41_tools_validated_against_names(api: Api, monkeypatch) -> None:  # noqa: ANN001
    plan = {"summary": "年終分配", "steps": [
        {"tool": "add_transaction", "args": {"type": "income", "account": "台新", "category": "薪資", "amount": 200000, "date": "2026-11-05", "note": "年終"}},
        {"tool": "transfer", "args": {"from_account": "台新", "to_account": "信貸", "amount": "50,000"}},
        {"tool": "transfer", "args": {"from_account": "台新", "to_account": "台新", "amount": 100}},                 # 同一個帳戶：丟掉
        {"tool": "transfer", "args": {"from_account": "台新", "to_account": "不存在", "amount": 100}},               # 帳戶不在名單：丟掉
        {"tool": "buy_stock", "args": {"symbol": "0050", "shares": 1000, "price": None, "account": "台新"}},
        {"tool": "buy_stock", "args": {"symbol": "9999", "shares": 1000}},                                           # 標的不在名單：丟掉
        {"tool": "settle_debt", "args": {"person": "小明", "direction": "i_owe_them", "amount": 3500, "account": "台新"}},
        {"tool": "settle_debt", "args": {"person": "路人甲", "amount": 100}},                                         # 對象不在名單：丟掉
        {"tool": "add_goal", "args": {"name": "日本旅遊", "target_amount": 100000}},
        {"tool": "goal_deposit", "args": {"goal": "日本旅遊", "amount": 90000}},                                      # 存入同一份計畫剛建立的目標：保留
        {"tool": "goal_deposit", "args": {"goal": "不存在的目標", "amount": 1}},                                      # 丟掉
        {"tool": "show_view", "args": {"view": "fire", "retire_age": 55, "annual_saving": 600000}},
        {"tool": "show_view", "args": {"view": "hack"}},                                                              # 不支援的檢視：丟掉
    ]}
    seen: list[dict] = []
    fake(monkeypatch, lambda n, p: (seen.append(p), ok(plan))[1])
    api.register("alice")
    r = api.post("/api/ai/agent-plan", AGENT_BODY_V41)
    assert r.status_code == 200, r.text
    steps = r.json()["steps"]
    assert [s["tool"] for s in steps] == ["add_transaction", "transfer", "buy_stock", "settle_debt", "add_goal", "goal_deposit", "show_view"]
    assert steps[1]["args"]["amount"] == 50000 and steps[2]["args"]["price"] is None
    assert steps[3]["args"] == {"person": "小明", "direction": "i_owe_them", "amount": 3500, "account": "台新"}
    assert steps[6]["args"]["retire_age"] == 55 and steps[6]["args"]["days"] is None
    sent = json.loads(seen[0]["messages"][1]["content"])
    assert set(sent) == {"今天", "需求", "可選分類", "可選帳戶", "可選對象", "可選標的代號"}  # 只送名稱與一句話；沒有目標清單就不送空清單


def test_agent_plan_sell_stock_validated(api: Api, monkeypatch) -> None:  # noqa: ANN001
    plan = {"summary": "賣一張", "steps": [
        {"tool": "sell_stock", "args": {"symbol": "0050", "shares": 1000, "price": 190, "account": "台新"}},
        {"tool": "sell_stock", "args": {"symbol": "9999", "shares": 1000}},   # 標的不在名單：丟掉
        {"tool": "sell_stock", "args": {"symbol": "0050", "shares": -5}},     # 股數不合法：丟掉
    ]}
    fake(monkeypatch, lambda n, p: ok(plan))
    api.register("alice")
    r = api.post("/api/ai/agent-plan", AGENT_BODY_V41)
    assert r.status_code == 200, r.text
    assert [s["tool"] for s in r.json()["steps"]] == ["sell_stock"]
    assert r.json()["steps"][0]["args"] == {"symbol": "0050", "shares": 1000, "price": 190, "account": "台新"}


def test_provider_routing_text_custom_media_gemini(monkeypatch) -> None:  # noqa: ANN001
    from types import SimpleNamespace
    from app.service import ai_providers

    dummy = [
        SimpleNamespace(name="nvidia", configured=True, base_url="https://integrate.api.nvidia.com/v1", model="nv-vl", api_key="k", extra={}),
        SimpleNamespace(name="gemini", configured=True, base_url="https://generativelanguage.googleapis.com/v1beta/openai", model="gemini-2.5-flash", api_key="k", extra={}),
        SimpleNamespace(name="custom", configured=True, base_url="http://localhost:8000/v1", model="nemotron", api_key="k", extra={}),
    ]
    monkeypatch.setattr(ai_providers, "providers", lambda _s: dummy)
    monkeypatch.setattr(ai_providers, "cooling_down", lambda _n: False)

    s = SimpleNamespace()
    # 文字任務優先給自架 custom
    text_order = [p.name for p in ai_providers._ordered_providers(s)]
    assert text_order == ["custom", "nvidia", "gemini"]

    # 圖片任務優先給 gemini，並略過純文字 custom
    img_order = [p.name for p in ai_providers._ordered_providers(s, images=["data:image/jpeg;base64,AAA"])]
    assert img_order == ["gemini", "nvidia"]

    # PDF 任務優先給 gemini，並略過 custom 與 nvidia
    pdf_order = [p.name for p in ai_providers._ordered_providers(s, images=["data:application/pdf;base64,AAA"])]
    assert pdf_order == ["gemini"]


def test_transcribe_local_asr_success(api: Api, monkeypatch, caplog) -> None:  # noqa: ANN001
    import base64
    import logging
    from app.core.config import get_settings
    from app.service import ai_service

    monkeypatch.setenv("CLURE_ASR_URL", "http://10.0.30.100:8094/v1/audio/transcriptions")
    get_settings.cache_clear()
    try:
        captured: dict[str, object] = {}

        class _FakeResp:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def read(self) -> bytes:
                return json.dumps({"text": "早餐蛋餅 60"}).encode("utf-8")

        def _fake_urlopen(req, timeout=None):  # noqa: ANN001
            captured["url"] = req.full_url
            captured["timeout"] = timeout
            captured["content_type"] = req.get_header("Content-type")
            captured["data"] = req.data
            return _FakeResp()

        def _should_not_call_gemini(*args, **kwargs):  # noqa: ANN001
            raise AssertionError("本地 ASR 成功時不應呼叫 Gemini")

        monkeypatch.setattr(ai_service.urllib.request, "urlopen", _fake_urlopen)
        monkeypatch.setattr(ai_service.ai_tasks, "run_task", _should_not_call_gemini)

        api.register("alice")
        raw_audio = b"OggS-fake-audio-bytes-12345678901234567890"
        with caplog.at_level(logging.INFO, logger="aster.ai"):
            r = api.post("/api/ai/transcribe", {
                "audio_b64": base64.b64encode(raw_audio).decode(),
                "format": "mp4",
            })
        assert r.status_code == 200, r.text
        assert r.json()["text"] == "早餐蛋餅 60"
        assert captured["url"] == "http://10.0.30.100:8094/v1/audio/transcriptions"
        assert captured["timeout"] == 12
        assert "multipart/form-data" in str(captured["content_type"])
        assert raw_audio in captured["data"]  # type: ignore[operator]
        assert b'name="language"\r\n\r\nzh' in captured["data"]  # type: ignore[operator]
        assert any("AI transcribe user_id=" in rec.message and "provider=local" in rec.message and "ms=" in rec.message for rec in caplog.records)
    finally:
        get_settings.cache_clear()


def test_transcribe_local_asr_fallback_gemini(api: Api, monkeypatch, caplog) -> None:  # noqa: ANN001
    import base64
    import logging
    from app.core.config import get_settings
    from app.service import ai_providers, ai_service

    monkeypatch.setenv("CLURE_ASR_URL", "http://10.0.30.100:8094/v1/audio/transcriptions")
    monkeypatch.setenv("CLURE_AI_GEMINI_API_KEY", "test-gemini-key")
    get_settings.cache_clear()
    try:
        def _failing_urlopen(req, timeout=None):  # noqa: ANN001
            raise TimeoutError("local ASR timeout")

        monkeypatch.setattr(ai_service.urllib.request, "urlopen", _failing_urlopen)
        monkeypatch.setattr(ai_providers, "_post_gemini_inline", lambda *a, **kw: json.dumps({"text": "午餐牛肉麵 180"}))

        api.register("alice")
        raw_audio = b"OggS-fake-audio-bytes-12345678901234567890"
        with caplog.at_level(logging.INFO, logger="aster.ai"):
            r = api.post("/api/ai/transcribe", {
                "audio_b64": base64.b64encode(raw_audio).decode(),
                "format": "mp4",
            })
        assert r.status_code == 200, r.text
        assert r.json()["text"] == "午餐牛肉麵 180"
        assert any("AI transcribe user_id=" in rec.message and "provider=gemini" in rec.message and "ms=" in rec.message for rec in caplog.records)
    finally:
        get_settings.cache_clear()


def test_admin_ai_console_asr_status_and_test(api: Api, monkeypatch) -> None:  # noqa: ANN001
    import base64
    from app.core.config import get_settings
    from app.service import ai_providers, ai_service

    monkeypatch.setenv("CLURE_ASR_URL", "http://10.0.30.100:8094/v1/audio/transcriptions")
    monkeypatch.setenv("CLURE_AI_GEMINI_API_KEY", "super-secret-gemini-key")
    get_settings.cache_clear()
    try:
        class _HealthResp:
            status = 200

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        class _AsrResp:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def read(self) -> bytes:
                return json.dumps({"text": "咖啡 85"}).encode("utf-8")

        def _fake_urlopen(req, timeout=None):  # noqa: ANN001
            if req.full_url == "http://10.0.30.100:8094/health":
                return _HealthResp()
            if req.full_url == "http://10.0.30.100:8094/v1/audio/transcriptions":
                return _AsrResp()
            raise AssertionError(f"unexpected url: {req.full_url}")

        monkeypatch.setattr(ai_service.urllib.request, "urlopen", _fake_urlopen)

        api.register("admin_user")  # 第一位註冊者為管理員
        c = api.get("/api/admin/ai/console")
        assert c.status_code == 200, c.text
        asr = c.json()["asr"]
        assert asr["configured"] is True
        assert asr["url"] == "http://10.0.30.100:8094/v1/audio/transcriptions"
        assert asr["health_ok"] is True
        assert asr["health_detail"] == "ok"
        assert "super-secret-gemini-key" not in c.text

        raw_audio = b"OggS-fake-audio-bytes-12345678901234567890"
        t1 = api.post("/api/admin/ai/asr-test", {"audio_b64": base64.b64encode(raw_audio).decode(), "format": "mp4"})
        assert t1.status_code == 200, t1.text
        assert t1.json()["ok"] is True
        assert t1.json()["source"] == "local"
        assert t1.json()["text"] == "咖啡 85"

        # 本地失敗時 fallback 到 Gemini
        monkeypatch.setattr(ai_service.urllib.request, "urlopen", lambda *a, **kw: (_ for _ in ()).throw(TimeoutError("down")))
        monkeypatch.setattr(ai_providers, "_post_gemini_inline", lambda *a, **kw: json.dumps({"text": "奶茶 50"}))
        t2 = api.post("/api/admin/ai/asr-test", {"audio_b64": base64.b64encode(raw_audio).decode(), "format": "mp4"})
        assert t2.status_code == 200, t2.text
        assert t2.json()["ok"] is True
        assert t2.json()["source"] == "gemini"
        assert t2.json()["text"] == "奶茶 50"
    finally:
        get_settings.cache_clear()


def test_asr_status_redacts_url_credentials_and_query(api: Api, monkeypatch, caplog) -> None:  # noqa: ANN001
    import base64
    from app.service import ai_service

    monkeypatch.setenv("CLURE_ASR_URL", "https://user:secret_pass@asr.example.com:8443/v1/audio/transcriptions?token=super_secret_token#frag")
    monkeypatch.setenv("CLURE_AI_GEMINI_API_KEY", "test-gem-key")
    get_settings.cache_clear()
    try:
        class _Resp:
            status = 200

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def read(self) -> bytes:
                return b'{"status":"ok"}'

        monkeypatch.setattr(ai_service.urllib.request, "urlopen", lambda *a, **kw: _Resp())
        api.register("admin_redact")
        c = api.get("/api/admin/ai/console")
        assert c.status_code == 200
        asr_url = c.json()["asr"]["url"]
        assert asr_url == "https://asr.example.com:8443/v1/audio/transcriptions"
        assert "secret_pass" not in c.text
        assert "super_secret_token" not in c.text

        # 本地轉錄失敗時，日誌不洩漏 URL 或 token
        def fail_open(*a, **kw):  # noqa: ANN001, ANN202
            raise RuntimeError("https://user:secret_pass@asr.example.com/?token=super_secret_token")

        monkeypatch.setattr(ai_service.urllib.request, "urlopen", fail_open)
        monkeypatch.setattr(ai_providers, "_post_gemini_inline", lambda *a, **kw: json.dumps({"text": "便當 100"}))
        with caplog.at_level("WARNING"):
            r = api.post("/api/ai/transcribe", {
                "audio_b64": base64.b64encode(b"OggS-fake-audio-bytes-12345678901234567890").decode(),
                "format": "mp4",
            })
        assert r.status_code == 200
        joined = "\n".join(rec.message for rec in caplog.records)
        assert "super_secret_token" not in joined
        assert "secret_pass" not in joined
    finally:
        get_settings.cache_clear()
