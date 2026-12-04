"""伺服器端 5xx 錯誤率監控與 /api/health/ready 權限隔離測試。"""
from __future__ import annotations

from app.service import metrics
from tests.conftest import Api


def test_metrics_window_and_alert_threshold() -> None:
    metrics.reset()
    for _ in range(9):
        metrics.record_request("GET", "/api/sync/pull", 200)
    metrics.record_request("POST", "/api/sync/push", 500, exc_type="RuntimeError")

    snap = metrics.snapshot()
    w5m = snap["window_5m"]
    assert isinstance(w5m, dict)
    assert w5m["requests"] == 10
    assert w5m["errors_5xx"] == 1
    assert w5m["error_rate_pct"] == 10.0
    assert snap["alert"] is True
    recent = snap["recent_5xx"]
    assert isinstance(recent, list) and len(recent) == 1
    assert recent[0]["path"] == "/api/sync/push"
    assert recent[0]["exc_type"] == "RuntimeError"


def test_health_ready_exposes_errors_only_to_admin(admin_and_user) -> None:
    metrics.reset()
    metrics.record_request("GET", "/api/auth/me", 200)
    admin, user = admin_and_user
    anon = Api("10.8.0.9")

    r_anon = anon.get("/api/health/ready")
    assert r_anon.status_code in (200, 503)
    assert "checks" not in r_anon.json()

    r_user = user.get("/api/health/ready")
    assert r_user.status_code in (200, 503)
    assert "checks" not in r_user.json()

    r_admin = admin.get("/api/health/ready")
    assert r_admin.status_code in (200, 503)
    checks = r_admin.json()["checks"]
    assert "errors" in checks
    assert "window_5m" in checks["errors"]
    assert "window_1h" in checks["errors"]
