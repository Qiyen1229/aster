"""第二批後端缺陷修復回歸測試（BS-5, BS-6, BS-8, BS-9, BS-11, BS-12, BS-13, BS-14, BS-15）。"""
from __future__ import annotations

import base64
import json
import math
import zlib
from email.message import EmailMessage
from pathlib import Path

import pytest
from pydantic import ValidationError

from app.core import outgoing, webpush
from app.core.config import get_settings
from app.core.rate_limit import RateLimiter
from app.schema.ai import ReconcileExplainRequest
from app.schema.notify import EventRequest
from app.service import ai_service, ai_tasks, cloud_prize, email_inbox
from tests.conftest import Api


def test_bs5_refresh_grace_allows_once_and_preserves_replaced_by(api: Api) -> None:
    from app.db import session_scope
    from app.model import RefreshToken
    from app.core.security import decode_token

    api.register("bs5user")
    old_refresh = api.c.cookies.get("clure_refresh", path="/api/auth")
    old_jti = decode_token(old_refresh, "refresh")["jti"]  # type: ignore[index]
    assert api.post("/api/auth/refresh").status_code == 200

    for db in session_scope():
        first_replaced_by = db.get(RefreshToken, old_jti).replaced_by  # type: ignore[union-attr]
        assert first_replaced_by

    other_ip = Api("10.9.9.9")
    other_ip.c.cookies.set("clure_refresh", old_refresh, path="/api/auth")
    other_ip.get("/api/auth/me")
    # 第一次寬限重試允許
    assert other_ip.post("/api/auth/refresh").status_code == 200

    # replaced_by 未被覆寫
    for db in session_scope():
        assert db.get(RefreshToken, old_jti).replaced_by == first_replaced_by  # type: ignore[union-attr]

    # 第二次重用同一舊 token 必須判定為重用攻擊並撤銷家族
    replay = Api("10.9.9.10")
    replay.c.cookies.set("clure_refresh", old_refresh, path="/api/auth")
    replay.get("/api/auth/me")
    assert replay.post("/api/auth/refresh").status_code == 401
    assert api.post("/api/auth/refresh").status_code == 401


def test_bs6_rate_limiter_enforces_limit_atomically() -> None:
    lim = RateLimiter(limit=2, window_seconds=60, name="bs6-test")
    lim.reset()
    assert lim.hit("k")[0] is True
    assert lim.hit("k")[0] is True
    ok, wait = lim.hit("k")
    assert ok is False and wait >= 1
    lim.reset()


def test_bs8_local_asr_respects_kill_switch_and_logs_usage(api: Api, monkeypatch) -> None:  # noqa: ANN001
    from app.db import session_scope
    from app.model import AiUsage, AppSetting

    monkeypatch.setenv("CLURE_ASR_URL", "http://10.0.30.100:8094/v1/audio/transcriptions")
    get_settings.cache_clear()
    try:
        class _FakeResp:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def read(self) -> bytes:
                return json.dumps({"text": "午餐便當 120"}).encode("utf-8")

        monkeypatch.setattr(ai_service.urllib.request, "urlopen", lambda req, timeout=None: _FakeResp())
        api.register("bs8user")
        payload = {"audio_b64": base64.b64encode(b"OggS-fake-audio-bytes-12345678901234567890").decode(), "format": "mp4"}
        r_ok = api.post("/api/ai/transcribe", payload)
        assert r_ok.status_code == 200
        for db in session_scope():
            assert db.query(AiUsage).filter(AiUsage.provider == "local").count() >= 1
            db.merge(AppSetting(key="ai_enabled", value="0"))

        r_off = api.post("/api/ai/transcribe", payload)
        assert r_off.status_code == 503
    finally:
        get_settings.cache_clear()


def test_bs9_webpush_failure_isolated_per_user() -> None:
    webpush.record_user_failure(101, "https://fcm.googleapis.com/a", 403, "secret-user-101")
    assert webpush.get_user_failure(101)["detail"] == "secret-user-101"
    assert webpush.get_user_failure(202) == {}
    webpush.clear_user_failure(101)
    assert webpush.get_user_failure(101) == {}


def test_bs11_ai_tasks_rejects_nan_and_inf() -> None:
    res = ai_tasks.v_invoice_classify(
        {
            "summary": "超商",
            "category": "飲食",
            "splits": [
                {"note": "a", "amount": float("nan"), "category": "飲食"},
                {"note": "b", "amount": 50, "category": "飲食"},
            ],
        },
        ["飲食"],
        100,
    )
    assert res["splits"] == []

    from datetime import date

    plan = ai_tasks.v_agent_plan(
        {"steps": [{"tool": "set_budget", "args": {"amount": 1000, "alert_percent": float("inf")}}]},
        ["飲食"],
        ["現金"],
        date(2026, 12, 21),
    )
    assert plan["steps"][0]["args"]["alert_percent"] == 80


def test_bs12_discord_and_telegram_safe_formatting() -> None:
    n_empty = outgoing.Notice(event="anomaly", title="  ", body="<b>&test</b>" * 600, fields=[("", "")])
    _, d_body, _ = outgoing._discord({"url": "https://discord.com/api/webhooks/x"}, n_empty)
    assert d_body["embeds"][0]["title"] == "Aster 通知"
    assert d_body["embeds"][0]["fields"][0]["name"] == "—"

    _, t_body, _ = outgoing._telegram({"token": "t", "chat_id": "1"}, n_empty)
    text = t_body["text"]
    assert len(text) <= 4000
    assert text.count("<b>") == text.count("</b>")


def test_bs13_schema_caps_and_finite_validation() -> None:
    with pytest.raises(ValidationError):
        EventRequest(event="anomaly", title="ok", fields=[("k" * 61, "v")])
    with pytest.raises(ValidationError):
        EventRequest(event="anomaly", title="ok", bars=[{"label": "a", "pct": math.nan}])
    with pytest.raises(ValidationError):
        ReconcileExplainRequest(difference=math.inf)


def test_bs14_cloud_prize_rejects_oversized_pdf_stream(tmp_path: Path, monkeypatch) -> None:  # noqa: ANN001
    monkeypatch.setattr(cloud_prize, "MAX_PDF_STREAM_BYTES", 64)
    pdf = tmp_path / "bomb.pdf"
    comp = zlib.compress(b"AB12345678 " * 100)
    pdf.write_bytes(b"stream\n" + comp + b"\nendstream\n")
    assert cloud_prize.extract_invoice_codes_from_pdf(pdf) == []


def test_bs15_email_strips_script_and_style() -> None:
    msg = EmailMessage()
    msg["From"] = "Bank <alert@bank.example>"
    msg["Subject"] = "刷卡通知"
    msg.set_content(
        "<html><head><style>body{color:red;}</style><script>alert(1)</script></head>"
        "<body>您在星巴克消費 NT$150</body></html>",
        subtype="html",
    )
    _, _, body = email_inbox.extract_email_text(msg)
    assert "color:red" not in body
    assert "alert(1)" not in body
    assert "星巴克消費 NT$150" in body
