"""依賴注入：資料庫 Session、客戶端資訊、目前使用者、管理員權限、頻率限制。"""
from __future__ import annotations

from collections.abc import Iterator

from fastapi import Depends, HTTPException, Request, status
from sqlalchemy.orm import Session

from app.api.cookies import read_access, read_bearer_token
from app.core.config import get_settings
from app.core.rate_limit import RateLimiter
from app.core.request_info import ClientInfo, client_info
from app.db import session_scope
from app.model import ROLE_ADMIN, User
from app.service.auth_service import AuthService

_settings = get_settings()
login_ip_limiter = RateLimiter(_settings.login_rate_limit_per_minute * 4, name="login-ip")  # 同一 IP 嘗試多個帳號
login_account_limiter = RateLimiter(_settings.login_rate_limit_per_minute, name="login-acct")  # 同一 IP＋帳號：每分鐘 5 次
register_limiter = RateLimiter(_settings.register_rate_limit_per_minute, name="register")
reset_ip_limiter = RateLimiter(10, window_seconds=600, name="reset-ip")  # 10 分鐘 10 次
reset_account_limiter = RateLimiter(3, window_seconds=600, name="reset-acct")  # 同一帳號 10 分鐘最多寄 3 封


def get_db() -> Iterator[Session]:
    yield from session_scope()


def get_client(request: Request) -> ClientInfo:
    return client_info(request)


def rate_limit(limiter: RateLimiter, key: str) -> None:
    ok, wait = limiter.hit(key)
    if not ok:
        raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, f"嘗試次數過多，請於 {wait} 秒後再試", headers={"Retry-After": str(wait)})


def get_optional_user(request: Request, db: Session = Depends(get_db)) -> User | None:
    bearer = read_bearer_token(request)
    token = bearer if bearer is not None else read_access(request)
    return AuthService(db).authenticate_access(token)


def get_current_user(request: Request, user: User | None = Depends(get_optional_user)) -> User:
    if not user:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "請先登入")
    if user.must_change_password:
        path = request.url.path
        if not (path.endswith("/auth/change-password") or path.endswith("/auth/logout") or path.endswith("/auth/me") or path.endswith("/auth/check")):
            raise HTTPException(status.HTTP_403_FORBIDDEN, "首次登入或密碼已被重設，請先變更密碼")
    return user


def require_admin(user: User = Depends(get_current_user)) -> User:
    if user.role != ROLE_ADMIN:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "需要管理員權限")
    return user


def reset_rate_limits() -> None:
    """測試用"""
    for l in (login_ip_limiter, login_account_limiter, register_limiter, reset_ip_limiter, reset_account_limiter):
        l.reset()
    from app.api.admin import ai_test_limiter, backup_limiter, mail_test_limiter
    from app.api.ai import ai_limiter, price_limiter
    from app.api.einvoice import cloud_prize_limiter
    from app.api.inbox import hook_ip_limiter, hook_limiter

    for l in (cloud_prize_limiter, hook_limiter, hook_ip_limiter, ai_limiter, price_limiter, ai_test_limiter, mail_test_limiter, backup_limiter, RateLimiter(1, name="ai-global")):
        l.reset()
