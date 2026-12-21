"""FastAPI 應用程式進入點。"""
from __future__ import annotations

import asyncio
import logging
import os
import re
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.api import admin, ai, auth, einvoice, health, inbox, notify, push, sync
from app.service import metrics
from app.api.cookies import CSRF_HEADER, csrf_accepts, csrf_binding, csrf_name, new_csrf_token, read_access, read_bearer_token, read_refresh, set_csrf_cookie
from app.core.config import get_settings
from app.core.logging import mask_email, setup_logging
from app.core.security import hash_password, utcnow
from app.db import session_scope
from app.model import ROLE_ADMIN, User
from app.repository.user_repository import UserRepository
from app.schema.auth import validate_password_strength
from app.service.app_settings import registration_open
from app.service.errors import ServiceError

log = logging.getLogger("aster")


FIELD_LABELS = {"username": "使用者名稱", "email": "Email", "password": "密碼", "new_password": "新密碼", "current_password": "目前密碼",
                "identifier": "帳號", "is_active": "狀態", "reason": "原因", "page": "頁碼", "size": "每頁筆數", "q": "搜尋字串"}


def translate_validation_error(e: dict) -> str:
    """把 Pydantic 驗證錯誤轉為繁體中文；自訂 ValueError 已是中文，直接使用。"""
    loc = [str(x) for x in e.get("loc", [])]
    label = FIELD_LABELS.get(loc[-1], "欄位") if loc else "欄位"
    t = e.get("type", "")
    ctx = e.get("ctx") or {}
    if t == "value_error":
        return str(e.get("msg", "")).removeprefix("Value error, ")
    if t == "missing":
        return f"請填寫{label}"
    if t == "string_too_short":
        return f"{label}至少需要 {ctx.get('min_length', '')} 個字元"
    if t == "string_too_long":
        return f"{label}最多 {ctx.get('max_length', '')} 個字元"
    if t in ("int_parsing", "int_type", "bool_parsing", "bool_type", "date_parsing", "date_from_datetime_parsing", "string_type"):
        return f"{label}格式不正確"
    if t in ("greater_than_equal", "less_than_equal", "greater_than", "less_than"):
        return f"{label}超出允許範圍"
    if t == "extra_forbidden":
        return "包含不允許的欄位"
    if t == "literal_error":
        return f"{label}的值不在允許的選項中"
    return "輸入資料格式錯誤"
SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}
BEARER_AUTH_PATHS = {
    "/api/auth/login",
    "/api/auth/register",
    "/api/auth/refresh",
    "/api/auth/logout",
    "/api/auth/forgot-password",
    "/api/auth/reset-password",
}


def bootstrap_admin() -> None:
    """依環境變數建立第一位管理員（已存在則略過，不會覆寫密碼）。"""
    s = get_settings()
    if not (s.admin_username and s.admin_email and s.admin_password):
        return
    validate_password_strength(s.admin_password)
    for db in session_scope():
        repo = UserRepository(db)
        if repo.get_by_username(s.admin_username) or repo.get_by_email(s.admin_email):
            return
        repo.add(User(username=s.admin_username, email=s.admin_email.lower(), password_hash=hash_password(s.admin_password),
                      role=ROLE_ADMIN, password_changed_at=utcnow()))
        db.commit()
        log.info("已建立預設管理員 %s（%s）", s.admin_username, mask_email(s.admin_email))


def run_migrations() -> None:
    """套用資料庫遷移到最新版本。熱重載時新版程式碼若附帶遷移，也會在重新載入時自動執行。"""
    s = get_settings()
    if not s.auto_migrate or s.env == "test":
        return
    from alembic import command
    from alembic.config import Config

    root = Path(__file__).resolve().parent.parent
    cfg = Config(str(root / "alembic.ini"))
    cfg.set_main_option("script_location", str(root / "alembic"))
    cfg.attributes["configure_logger"] = False
    logging.getLogger("alembic").setLevel(logging.WARNING)
    command.upgrade(cfg, "head")
    log.info("資料庫結構已是最新版本")


_ENV_KEY_RE = re.compile(r"^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=")


def find_duplicate_env_keys(path: Path) -> dict[str, list[int]]:
    """找出 .env 檔案中重複出現的 key（只回傳 key 名稱與行號，不讀取或暴露變數值）。"""
    seen: dict[str, list[int]] = {}
    for lineno, raw in enumerate(path.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        m = _ENV_KEY_RE.match(line)
        if m:
            seen.setdefault(m.group(1), []).append(lineno)
    return {k: lines for k, lines in seen.items() if len(lines) > 1}


def warn_duplicate_env_keys(env_path: Path | None = None) -> dict[str, list[int]]:
    """啟動時檢查可讀的 .env 檔案有無重複 key，有則寫入警告日誌。"""
    candidates: list[Path]
    if env_path is not None:
        candidates = [env_path]
    else:
        explicit = os.environ.get("CLURE_ENV_FILE", "").strip()
        root = Path(__file__).resolve().parent.parent
        candidates = ([Path(explicit)] if explicit else []) + [root / ".env", root.parent / ".env"]
    target = next((p for p in candidates if p.is_file()), None)
    if target is None:
        return {}
    dups = find_duplicate_env_keys(target)
    if dups:
        detail = "；".join(f"{k}（第 {','.join(str(n) for n in lines)} 行）" for k, lines in sorted(dups.items()))
        log.warning("⚠ %s 發現重複的環境變數 key（後行會覆蓋前行）：%s", target, detail)
    return dups


def warn_insecure_defaults() -> None:
    """啟動時檢查危險的預設值與重複的環境變數，並寫進日誌（docker compose logs api 可看到）。"""
    warn_duplicate_env_keys()
    s = get_settings()
    if s.env != "production":
        return
    from sqlalchemy import func, select

    for db in session_scope():
        users = int(db.scalar(select(func.count(User.id))) or 0)
        if registration_open(db, s) and users > 0:
            log.warning("⚠ 已有 %s 位使用者但仍開放註冊；只給自己和家人使用時，請在管理後台關閉「開放註冊」", users)
        if s.first_user_admin and users == 0:
            log.warning("⚠ 系統還沒有使用者：第一位註冊的人會成為管理員，請立刻自己先註冊，或設定 CLURE_ADMIN_* 並把 CLURE_FIRST_USER_ADMIN 設為 false")
    if "change-me" in s.database_url:
        log.warning("⚠ 資料庫密碼仍是預設的 change-me，請更改 POSTGRES_PASSWORD")


@asynccontextmanager
async def lifespan(_: FastAPI):
    setup_logging(get_settings().log_level)
    run_migrations()
    bootstrap_admin()
    try:
        warn_insecure_defaults()
    except Exception:  # noqa: BLE001 — 只是提醒，不影響啟動
        log.debug("略過安全檢查", exc_info=True)
    tasks: list[asyncio.Task] = []
    if get_settings().env != "test":
        from app.service.ai_providers import check_custom_model_available
        from app.service.backup_service import backup_loop
        from app.service.cloud_prize import cloud_prize_loop
        from app.service.email_inbox import email_inbox_loop
        from app.service.push_service import push_loop

        tasks = [
            asyncio.create_task(push_loop()),
            asyncio.create_task(backup_loop()),
            asyncio.create_task(email_inbox_loop()),
            asyncio.create_task(cloud_prize_loop()),
            asyncio.create_task(asyncio.to_thread(check_custom_model_available)),
        ]
    yield
    for t in tasks:
        t.cancel()


def _hook_payload(request: Request, body: dict) -> dict:
    """iPhone 捷徑固定讀取 `message` 欄位：確保 /api/hook/* 的錯誤回應也一律帶有 `message`。"""
    if request.url.path.startswith("/api/hook/") and "detail" in body and "message" not in body:
        return {**body, "message": body["detail"]}
    return body


def create_app() -> FastAPI:
    s = get_settings()
    app = FastAPI(
        title="Aster API", version="0.1.345", lifespan=lifespan,
        docs_url="/api/docs" if s.env != "production" else None, redoc_url=None, openapi_url="/api/openapi.json" if s.env != "production" else None,
    )

    @app.middleware("http")
    async def csrf_middleware(request: Request, call_next):  # noqa: ANN001, ANN202
        """簽章版 double-submit CSRF：非 GET 的 /api 請求必須帶與 Cookie 相同、而且簽章正確（綁定目前使用者）的 X-CSRF-Token。"""
        cookie = request.cookies.get(csrf_name(request))
        # /api/hook/：iPhone 捷徑以權杖驗證、不使用 Cookie，沒有 CSRF 風險
        if request.url.path.startswith("/api/hook/"):
            return await call_next(request)
        # 原生／Bearer 模式（無 Cookie 登入依賴）：明確使用 Authorization: Bearer 或無 Cookie 的 Bearer 認證端點才放行 CSRF
        has_auth_cookies = bool(read_access(request) or read_refresh(request))
        is_bearer_auth_call = (
            request.url.path in BEARER_AUTH_PATHS
            and request.headers.get("x-auth-mode", "").strip().lower() == "bearer"
        )
        if not has_auth_cookies and (read_bearer_token(request) is not None or is_bearer_auth_call):
            response = await call_next(request)
            if request.url.path.startswith("/api/") and not request.url.path.startswith("/api/health"):
                metrics.record_request(request.method, request.url.path, response.status_code)
            response.headers.setdefault("X-Content-Type-Options", "nosniff")
            return response
        binding = csrf_binding(request)
        valid = csrf_accepts(cookie, request)
        if request.url.path.startswith("/api/") and request.method not in SAFE_METHODS:
            header = request.headers.get(CSRF_HEADER)
            if not valid or not header or cookie != header:
                response = JSONResponse({"detail": "安全驗證失敗，請重新整理頁面後再試"}, status_code=403)
                set_csrf_cookie(response, request, new_csrf_token(binding))  # 順便發一個新的，前端重試就會過
                return response
        response = await call_next(request)
        if request.url.path.startswith("/api/") and not request.url.path.startswith("/api/health"):
            metrics.record_request(request.method, request.url.path, response.status_code)
        # 沒有 Token、或是舊版／別人的 Token（簽章不符）：發一個綁定目前使用者的新 Token（登入、登出的回應已自己設定過就不覆蓋）
        if not valid and csrf_name(request) + "=" not in "".join(response.headers.getlist("set-cookie")):
            set_csrf_cookie(response, request, new_csrf_token(binding))
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        return response

    @app.exception_handler(ServiceError)
    async def _service_error(request: Request, exc: ServiceError) -> JSONResponse:
        return JSONResponse(_hook_payload(request, {"detail": exc.message}), status_code=exc.status_code, headers=exc.headers)

    @app.exception_handler(RequestValidationError)
    async def _validation_error(request: Request, exc: RequestValidationError) -> JSONResponse:
        # 只回傳欄位與繁體中文訊息，不回傳使用者輸入的原值（避免密碼出現在回應或日誌中）
        errors = [{"field": ".".join(str(x) for x in e.get("loc", [])[1:]), "message": translate_validation_error(e)} for e in exc.errors()]
        detail = errors[0]["message"] if errors else "輸入資料格式錯誤"
        return JSONResponse(_hook_payload(request, {"detail": detail, "errors": errors}), status_code=422)

    @app.exception_handler(Exception)
    async def _unhandled(request: Request, exc: Exception) -> JSONResponse:
        log.exception("未處理的錯誤 path=%s", request.url.path, exc_info=exc)
        if request.url.path.startswith("/api/") and not request.url.path.startswith("/api/health"):
            metrics.record_request(request.method, request.url.path, 500, exc_type=type(exc).__name__)
        return JSONResponse(_hook_payload(request, {"detail": "伺服器發生錯誤，請稍後再試"}), status_code=500)

    for r in (health.router, auth.router, admin.router, sync.router, push.router, notify.router, einvoice.router, ai.router, inbox.router, inbox.hook_router):
        app.include_router(r)

    cors_origins = s.parsed_cors_origins
    if cors_origins:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=cors_origins,
            allow_credentials=False,
            allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
            allow_headers=["Authorization", "Content-Type", "X-CSRF-Token", "X-Auth-Mode"],
            expose_headers=["X-Totp-Required", "X-Sync-Error", "X-Inbox-Expired-Count"],
        )
    return app


app = create_app()
