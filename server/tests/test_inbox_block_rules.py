"""收件匣封鎖規則同步與收件端攔截推播測試。"""
from __future__ import annotations

from fastapi.testclient import TestClient

from app.main import app
from tests.conftest import Api


def _hook(token: str, body: dict):  # noqa: ANN202
    return TestClient(app).post("/api/hook/inbox", json=body, headers={"Authorization": f"Bearer {token}"})


def test_sync_and_block_hook_without_push(api: Api, monkeypatch) -> None:
    from app.service.push_service import PushService

    sent: list[dict] = []
    monkeypatch.setattr(PushService, "send_to_user", lambda _self, _uid, msg: sent.append(msg) or 1)

    api.register("alice")
    token = api.post("/api/inbox/tokens", {"name": "iPhone"}).json()["token"]

    put_res = api.c.put(
        "/api/inbox/block-rules",
        json={
            "blacklist": ["廣告抽獎"],
            "block_rules": [
                {"field": "sender", "value": "LINE Pay"},
                {"field": "merchant", "value": "星巴克"},
                {"field": "keyword", "value": "期間限時優惠"},
            ],
        },
        headers=api._h(),
    )
    assert put_res.status_code == 200
    assert put_res.json() == {
        "blacklist": ["廣告抽獎"],
        "block_rules": [
            {"field": "sender", "value": "LINE Pay"},
            {"field": "merchant", "value": "星巴克"},
            {"field": "keyword", "value": "期間限時優惠"},
        ],
    }
    assert api.get("/api/inbox/block-rules").json() == put_res.json()

    # 1. 命中 sender (LINE 聊天中的 LINE Pay) → 直接略過，不進收件匣、不推播
    r1 = _hook(token, {"source": "notify", "card": "LINE", "text": "LINE Pay\n期間限定❤️ 也能抽LINE POINTS $2"})
    assert r1.status_code == 200 and r1.json()["message"] == "已依封鎖規則略過"

    # 2. 命中 merchant → 直接略過，不進收件匣、不推播
    r2 = _hook(token, {"source": "applepay", "merchant": "星巴克", "amount": "150", "card": "國泰卡"})
    assert r2.status_code == 200 and r2.json()["message"] == "已依封鎖規則略過"

    # 3. 命中 keyword → 直接略過，不進收件匣、不推播
    r3 = _hook(token, {"source": "sms", "card": "玉山銀行", "text": "玉山期間限時優惠消費 200 元"})
    assert r3.status_code == 200 and r3.json()["message"] == "已依封鎖規則略過"

    # 4. 命中 blacklist → 直接略過，不進收件匣、不推播
    r4 = _hook(token, {"source": "notify", "card": "蝦皮", "merchant": "蝦皮", "text": "廣告抽獎消費 100 元"})
    assert r4.status_code == 200 and r4.json()["message"] == "已依封鎖規則略過"

    assert sent == []
    assert api.get("/api/inbox/items").json() == []

    # 5. 未命中封鎖規則 → 正常寫入收件匣並發送推播
    r5 = _hook(token, {"source": "notify", "card": "玉山銀行", "merchant": "全家", "text": "【玉山銀行】您於 全家 消費 85 元"})
    assert r5.status_code == 200 and r5.json()["message"] == "已送到 Aster，打開 App 確認記帳"
    assert len(api.get("/api/inbox/items").json()) == 1
    assert len(sent) == 1


def test_block_official_long_sender_names_on_generic_app(api: Api, monkeypatch) -> None:
    """一般簡訊/訊息 App 的官方長名稱（如 街口支付、中國信託商業銀行）應與前端一致被 sender 規則攔截且不推播。"""
    from app.service.push_service import PushService

    sent: list[dict] = []
    monkeypatch.setattr(PushService, "send_to_user", lambda _self, _uid, msg: sent.append(msg) or 1)

    api.register("bob")
    token = api.post("/api/inbox/tokens", {"name": "iPhone"}).json()["token"]

    put_res = api.c.put(
        "/api/inbox/block-rules",
        json={
            "blacklist": [],
            "block_rules": [
                {"field": "sender", "value": "街口支付"},
                {"field": "sender", "value": "中國信託商業銀行"},
            ],
        },
        headers=api._h(),
    )
    assert put_res.status_code == 200

    r_jko = _hook(token, {"source": "sms", "card": "簡訊", "text": "街口支付扣款成功 NT$120"})
    assert r_jko.status_code == 200 and r_jko.json()["message"] == "已依封鎖規則略過"

    r_ctbc = _hook(token, {"source": "notify", "card": "訊息", "text": "中國信託商業銀行提醒您刷卡消費 NT$500"})
    assert r_ctbc.status_code == 200 and r_ctbc.json()["message"] == "已依封鎖規則略過"

    assert sent == []
    assert api.get("/api/inbox/items").json() == []


def test_block_linepay_linebank_no_space_variants(api: Api, monkeypatch) -> None:
    """無空格的 LINEPay / LINEBank 變體在一般訊息 App 下也能被 sender 規則正確命中且不推播。"""
    from app.service.push_service import PushService

    sent: list[dict] = []
    monkeypatch.setattr(PushService, "send_to_user", lambda _self, _uid, msg: sent.append(msg) or 1)

    api.register("carol")
    token = api.post("/api/inbox/tokens", {"name": "iPhone"}).json()["token"]

    put_res = api.c.put(
        "/api/inbox/block-rules",
        json={
            "blacklist": [],
            "block_rules": [
                {"field": "sender", "value": "LINEPay"},
                {"field": "sender", "value": "LINEBank"},
            ],
        },
        headers=api._h(),
    )
    assert put_res.status_code == 200

    r_lp = _hook(token, {"source": "notify", "card": "訊息", "text": "LINEPay 付款完成 NT$120"})
    assert r_lp.status_code == 200 and r_lp.json()["message"] == "已依封鎖規則略過"

    r_lb = _hook(token, {"source": "notify", "card": "訊息", "text": "LINEBank 刷卡消費 NT$350"})
    assert r_lb.status_code == 200 and r_lb.json()["message"] == "已依封鎖規則略過"

    assert sent == []
    assert api.get("/api/inbox/items").json() == []


def test_ai_simplify_titles_has_max_tokens_and_succeeds(api: Api, monkeypatch) -> None:
    """POST /api/ai/simplify-titles 不可因 MAX_TOKENS 缺 simplify_titles 鍵而回傳 500。"""
    from types import SimpleNamespace
    from app.service import ai_providers, ai_tasks

    assert "simplify_titles" in ai_tasks.MAX_TOKENS
    monkeypatch.setattr(ai_providers, "providers", lambda: [SimpleNamespace(configured=True)])
    monkeypatch.setattr(
        ai_providers,
        "complete_json",
        lambda *_args, **_kwargs: ({"items": [{"i": 0, "title": "台灣中油"}]}, "gemini", "test-model"),
    )

    api.register("dave")
    res = api.post("/api/ai/simplify-titles", {"items": [{"note": "台灣中油條碼支付台北處人工島", "kind": "expense"}]})
    assert res.status_code == 200
    assert res.json()["items"][0]["title"] == "台灣中油"
