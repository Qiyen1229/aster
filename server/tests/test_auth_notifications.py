"""新帳號註冊與新裝置登入安全通知測試。"""
from __future__ import annotations

from tests.conftest import Api, PASSWORD


def test_new_registration_notifies_admin_and_swallows_errors(api: Api, monkeypatch) -> None:
    from app.service.notify_service import NotifyService
    from app.service.push_service import PushService

    pushed: list[tuple[int, dict]] = []
    fanned: list[tuple[int, str]] = []

    monkeypatch.setattr(PushService, "send_to_user", lambda _self, uid, msg: pushed.append((uid, msg)) or 1)
    monkeypatch.setattr(
        NotifyService,
        "fan_out_security",
        lambda _self, uid, notice: fanned.append((uid, notice.title)),
    )

    # 第一位註冊成為管理員，不應自己通知自己
    api.register("admin_user")
    assert pushed == []
    assert fanned == []

    # 第二位註冊時應通知第一位管理員
    api.register("new_user")
    assert len(pushed) == 1
    assert "新帳號註冊" in pushed[0][1]["title"]
    assert len(fanned) == 1
    assert "新帳號註冊" in fanned[0][1]

    # 即使通知服務拋錯，註冊仍須正常成功
    def boom(*_args, **_kwargs):
        raise RuntimeError("push down")

    monkeypatch.setattr(PushService, "send_to_user", boom)
    monkeypatch.setattr(NotifyService, "fan_out_security", boom)
    res = api.register("third_user")
    assert res.status_code == 201
    assert res.json()["username"] == "third_user"


def test_new_device_login_notifies_user_only_on_unseen_user_agent(api: Api, monkeypatch) -> None:
    from app.service.notify_service import NotifyService
    from app.service.push_service import PushService

    pushed: list[tuple[int, dict]] = []
    fanned: list[tuple[int, str]] = []
    monkeypatch.setattr(PushService, "send_to_user", lambda _self, uid, msg: pushed.append((uid, msg)) or 1)
    monkeypatch.setattr(
        NotifyService,
        "fan_out_security",
        lambda _self, uid, notice: fanned.append((uid, notice.title)),
    )

    api.register("alice")
    # 使用相同 UA（pytest）登入，不應觸發新裝置通知
    r1 = api.login("alice")
    assert r1.status_code == 200
    assert pushed == []
    assert fanned == []

    # 換成從未看過的裝置登入，應通知使用者本人
    r2 = api.c.post(
        "/api/auth/login",
        json={"identifier": "alice", "password": PASSWORD},
        headers={**api._h(), "User-Agent": "EvilBrowser/9.0 (Windows)"},
    )
    assert r2.status_code == 200
    assert len(pushed) == 1
    assert "新裝置登入" in pushed[0][1]["title"]
    assert len(fanned) == 1
    assert "新裝置登入" in fanned[0][1]


def test_google_login_race_branch_notifies_new_device(api: Api, monkeypatch) -> None:
    from app.core.request_info import ClientInfo
    from app.db import session_scope
    from app.service.auth_service import AuthService
    from app.service.notify_service import NotifyService
    from app.service.push_service import PushService

    pushed: list[tuple[int, dict]] = []
    fanned: list[tuple[int, str]] = []
    monkeypatch.setattr(PushService, "send_to_user", lambda _self, uid, msg: pushed.append((uid, msg)) or 1)
    monkeypatch.setattr(
        NotifyService,
        "fan_out_security",
        lambda _self, uid, notice: fanned.append((uid, notice.title)),
    )

    res = api.register("bob_google")
    assert res.status_code == 201
    bob_email = res.json()["email"]

    for db in session_scope():
        svc = AuthService(db)
        orig_get_by_email = svc.users.get_by_email
        calls = {"n": 0}

        def fake_get_by_email(email: str):
            calls["n"] += 1
            # 第一次查詢模擬併發視窗回傳 None，第二次拿到鎖後查到既有帳號
            if calls["n"] == 1:
                return None
            return orig_get_by_email(email)

        monkeypatch.setattr(svc.users, "get_by_email", fake_get_by_email)
        svc.login_or_register_google(
            email=bob_email,
            client=ClientInfo(ip="127.0.0.1", user_agent="NewGoogleDevice/2.0"),
        )

    assert len(pushed) == 1
    assert "新裝置登入" in pushed[0][1]["title"]
    assert len(fanned) == 1
    assert "新裝置登入" in fanned[0][1]
