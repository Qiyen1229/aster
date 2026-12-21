"""Google OAuth 2.0 登入與註冊測試。"""
from __future__ import annotations

from urllib.parse import parse_qs, urlparse

from app.core.config import get_settings


def _enable_google(monkeypatch) -> None:
    s = get_settings()
    monkeypatch.setattr(s, "google_client_id", "test-client-id.apps.googleusercontent.com")
    monkeypatch.setattr(s, "google_client_secret", "test-client-secret")
    monkeypatch.setattr(s, "google_redirect_uri", "")


def test_providers_flag(api, monkeypatch):
    r = api.get("/api/auth/providers")
    assert r.status_code == 200
    assert r.json() == {"google": False, "email_verify": False}

    _enable_google(monkeypatch)
    r2 = api.get("/api/auth/providers")
    assert r2.status_code == 200
    assert r2.json() == {"google": True, "email_verify": False}


def test_google_register_needs_profile_setup_and_email_verify_code(api, monkeypatch):
    _enable_google(monkeypatch)
    start = api.get("/api/auth/google/start?mode=register", follow_redirects=False)
    state = parse_qs(urlparse(start.headers["location"]).query)["state"][0]
    monkeypatch.setattr(
        "app.api.auth.exchange_google_code",
        lambda code, redirect_uri: {"email": "bob@gmail.com", "name": "Bob"},
    )
    cb = api.get(f"/api/auth/google/callback?code=c1&state={state}", follow_redirects=False)
    assert cb.status_code == 302
    me = api.get("/api/auth/me").json()
    assert me["needs_profile_setup"] is True

    done = api.post("/api/auth/setup-profile", json={"username": "bob_custom", "password": "Password123"})
    assert done.status_code == 200
    assert done.json()["username"] == "bob_custom"
    assert done.json()["needs_profile_setup"] is False

    # 測試 SMTP 啟用時，傳統註冊需要信箱驗證碼
    api.post("/api/auth/logout")
    s = get_settings()
    monkeypatch.setattr(s, "smtp_host", "smtp.gmail.com")
    monkeypatch.setattr(s, "smtp_user", "sender@gmail.com")
    monkeypatch.setattr(s, "smtp_password", "app-pw")
    sent = {}

    def fake_send_mail(*, to: str, subject: str, body: str, **_kw: object) -> None:
        sent["to"] = to
        sent["body"] = body

    monkeypatch.setattr("app.service.auth_service.send_mail", fake_send_mail)
    rc = api.post("/api/auth/register-code", json={"email": "carol@gmail.com"})
    assert rc.status_code == 200
    token = rc.json()["token"]
    import re
    code = re.search(r"(\d{6})", sent["body"]).group(1)

    bad_reg = api.post("/api/auth/register", json={"username": "carol", "email": "carol@gmail.com", "password": "Password123", "verification_code": "000000", "verification_token": token})
    assert bad_reg.status_code == 400

    ok_reg = api.post("/api/auth/register", json={"username": "carol", "email": "carol@gmail.com", "password": "Password123", "verification_code": code, "verification_token": token})
    assert ok_reg.status_code == 201
    assert ok_reg.json()["needs_profile_setup"] is False


def test_google_start_and_callback_register_then_login(api, monkeypatch):
    _enable_google(monkeypatch)
    start = api.get("/api/auth/google/start?mode=register&next=/", follow_redirects=False)
    assert start.status_code == 302
    loc = urlparse(start.headers["location"])
    assert loc.netloc == "accounts.google.com"
    qs = parse_qs(loc.query)
    assert qs["client_id"] == ["test-client-id.apps.googleusercontent.com"]
    assert qs["redirect_uri"] == ["https://aster.test/api/auth/google/callback"]
    state = qs["state"][0]

    monkeypatch.setattr(
        "app.api.auth.exchange_google_code",
        lambda code, redirect_uri: {"email": "Alice.Chen@gmail.com", "name": "Alice"},
    )
    cb = api.get(f"/api/auth/google/callback?code=fake-code&state={state}", follow_redirects=False)
    assert cb.status_code == 302
    assert cb.headers["location"] == "/"

    me = api.get("/api/auth/me")
    assert me.status_code == 200
    assert me.json()["email"] == "alice.chen@gmail.com"
    assert me.json()["role"] == "admin"

    # 登出後再次用 Google 登入同一信箱，應直接登入而非重複註冊
    api.post("/api/auth/logout")
    start2 = api.get("/api/auth/google/start?mode=login", follow_redirects=False)
    state2 = parse_qs(urlparse(start2.headers["location"]).query)["state"][0]
    cb2 = api.get(f"/api/auth/google/callback?code=fake-code-2&state={state2}", follow_redirects=False)
    assert cb2.status_code == 302
    assert api.get("/api/auth/me").json()["id"] == me.json()["id"]


def test_google_callback_rejects_bad_state_or_closed_registration(api, monkeypatch):
    _enable_google(monkeypatch)
    bad = api.get("/api/auth/google/callback?code=x&state=tampered", follow_redirects=False)
    assert bad.status_code == 302
    assert bad.headers["location"].startswith("/login?oauth_error=")

    s = get_settings()
    monkeypatch.setattr(s, "allow_registration", False)
    start = api.get("/api/auth/google/start?mode=register", follow_redirects=False)
    state = parse_qs(urlparse(start.headers["location"]).query)["state"][0]
    monkeypatch.setattr(
        "app.api.auth.exchange_google_code",
        lambda code, redirect_uri: {"email": "newuser@gmail.com", "name": "New"},
    )
    closed = api.get(f"/api/auth/google/callback?code=ok&state={state}", follow_redirects=False)
    assert closed.status_code == 302
    assert closed.headers["location"].startswith("/register?oauth_error=")


def test_setup_profile_only_once_and_revokes_other_sessions(api, monkeypatch):
    from tests.conftest import Api

    _enable_google(monkeypatch)
    monkeypatch.setattr(
        "app.api.auth.exchange_google_code",
        lambda code, redirect_uri: {"email": "once@gmail.com", "name": "Once"},
    )
    # 裝置 A（主要）與裝置 B（另一台已登入 Session）
    start_a = api.get("/api/auth/google/start?mode=register", follow_redirects=False)
    state_a = parse_qs(urlparse(start_a.headers["location"]).query)["state"][0]
    assert api.get(f"/api/auth/google/callback?code=a&state={state_a}", follow_redirects=False).status_code == 302

    other = Api("10.0.0.9")
    start_b = other.get("/api/auth/google/start?mode=login", follow_redirects=False)
    state_b = parse_qs(urlparse(start_b.headers["location"]).query)["state"][0]
    assert other.get(f"/api/auth/google/callback?code=b&state={state_b}", follow_redirects=False).status_code == 302
    assert other.get("/api/auth/me").status_code == 200

    # 首次 setup-profile 成功：裝置 A 保持登入，裝置 B 立即失效
    done = api.post("/api/auth/setup-profile", json={"username": "once_user", "password": "Password123"})
    assert done.status_code == 200
    assert api.get("/api/auth/me").status_code == 200
    assert other.get("/api/auth/me").status_code == 401
    assert other.post("/api/auth/refresh").status_code == 401

    # 第二次呼叫 setup-profile 必須被拒絕（不能繞過 change-password / 2FA）
    again = api.post("/api/auth/setup-profile", json={"username": "once_user2", "password": "Password456"})
    assert again.status_code == 403


def test_google_oauth_binds_state_nonce_cookie_and_clears_it(api, monkeypatch):
    from fastapi.testclient import TestClient
    from app.main import app
    from tests.conftest import Api

    _enable_google(monkeypatch)
    start = api.get("/api/auth/google/start?mode=login", follow_redirects=False)
    set_cookie = next(h for h in start.headers.get_list("set-cookie") if "clure_oauth_state=" in h)
    assert "HttpOnly" in set_cookie and "samesite=lax" in set_cookie.lower()
    state = parse_qs(urlparse(start.headers["location"]).query)["state"][0]

    monkeypatch.setattr(
        "app.api.auth.exchange_google_code",
        lambda code, redirect_uri: {"email": "csrf@gmail.com", "name": "CSRF"},
    )
    # 沒有 nonce cookie 的另一個瀏覽器（Login CSRF）必須被擋
    victim = Api("10.0.0.8")
    blocked = victim.get(f"/api/auth/google/callback?code=c1&state={state}", follow_redirects=False)
    assert blocked.status_code == 302
    assert blocked.headers["location"].startswith("/login?oauth_error=")
    assert victim.get("/api/auth/me").status_code == 401

    # 帶錯誤 nonce cookie 也必須被擋
    victim.c.cookies.set("clure_oauth_state", "wrong-nonce", path="/api/auth/google")
    blocked2 = victim.get(f"/api/auth/google/callback?code=c1&state={state}", follow_redirects=False)
    assert blocked2.status_code == 302
    assert blocked2.headers["location"].startswith("/login?oauth_error=")

    # HTTPS 下 nonce cookie 必須帶 Secure 與 __Secure- 前綴
    https_client = TestClient(app, base_url="https://aster.test", headers={"X-Real-IP": "10.0.0.7"})
    hs = https_client.get("/api/auth/google/start?mode=login", follow_redirects=False)
    hcookie = next(h for h in hs.headers.get_list("set-cookie") if "__Secure-clure_oauth_state=" in h)
    assert "Secure" in hcookie and "HttpOnly" in hcookie and "samesite=lax" in hcookie.lower()

    # 合法回呼後 cookie 必須被清除
    ok = api.get(f"/api/auth/google/callback?code=c1&state={state}", follow_redirects=False)
    assert ok.status_code == 302 and ok.headers["location"] == "/"
    assert any("clure_oauth_state=" in h and "Max-Age=0" in h for h in ok.headers.get_list("set-cookie"))


def test_resolve_redirect_uri_rejects_untrusted_host(monkeypatch):
    import pytest
    from starlette.requests import Request
    from app.core.google_oauth import resolve_redirect_uri
    from app.service.errors import ServiceError

    s = get_settings()
    monkeypatch.setattr(s, "google_redirect_uri", "")
    monkeypatch.setattr(s, "public_url", "")

    def make_req(scheme: str, host: str, xfh: str | None = None) -> Request:
        headers = [(b"host", host.encode())]
        if xfh:
            headers.append((b"x-forwarded-host", xfh.encode()))
        return Request({"type": "http", "scheme": scheme, "path": "/api/auth/google/start", "headers": headers})

    # production 模式未設定 public_url / redirect_uri 一律拒絕，絕不信任 Host / X-Forwarded-Host
    monkeypatch.setattr(s, "env", "production")
    with pytest.raises(ServiceError) as exc:
        resolve_redirect_uri(make_req("https", "evil.example.com", "evil.example.com"))
    assert exc.value.status_code == 503
    with pytest.raises(ServiceError):
        resolve_redirect_uri(make_req("http", "localhost:8000", "evil.example.com"))

    # 非 production 僅允許 localhost，且忽略 X-Forwarded-Host
    monkeypatch.setattr(s, "env", "development")
    assert resolve_redirect_uri(make_req("http", "localhost:5173", "evil.example.com")) == "http://localhost:5173/api/auth/google/callback"
    with pytest.raises(ServiceError):
        resolve_redirect_uri(make_req("https", "evil.example.com"))
