"""輕量執行期請求與 5xx 錯誤率滑動視窗追蹤（純記憶體、不含任何 PII 或請求內容）。"""
from __future__ import annotations

from collections import deque
from dataclasses import dataclass
import threading
import time

_WINDOW_5M = 300.0
_WINDOW_1H = 3600.0
_MAX_RECENT_5XX = 10


@dataclass(frozen=True, slots=True)
class _ReqSample:
    ts: float
    is_5xx: bool


@dataclass(frozen=True, slots=True)
class _ErrorSample:
    ts: float
    method: str
    path: str
    status: int
    exc_type: str | None


_lock = threading.Lock()
_requests: deque[_ReqSample] = deque()
_recent_5xx: deque[_ErrorSample] = deque(maxlen=_MAX_RECENT_5XX)


def _prune(now: float) -> None:
    cutoff = now - _WINDOW_1H
    while _requests and _requests[0].ts < cutoff:
        _requests.popleft()


def record_request(method: str, path: str, status_code: int, exc_type: str | None = None) -> None:
    """記錄一次 API 請求結果；僅保留時間戳與 5xx 路徑摘要。"""
    now = time.time()
    is_5xx = status_code >= 500
    with _lock:
        _prune(now)
        _requests.append(_ReqSample(ts=now, is_5xx=is_5xx))
        if is_5xx:
            _recent_5xx.append(
                _ErrorSample(
                    ts=round(now, 3),
                    method=method[:12],
                    path=path[:120],
                    status=int(status_code),
                    exc_type=exc_type[:64] if exc_type else None,
                )
            )


def _window_stats(samples: list[_ReqSample], cutoff: float) -> dict[str, int | float]:
    total = 0
    errors = 0
    for s in samples:
        if s.ts >= cutoff:
            total += 1
            if s.is_5xx:
                errors += 1
    rate = round((errors / total) * 100, 2) if total > 0 else 0.0
    return {"requests": total, "errors_5xx": errors, "error_rate_pct": rate}


def snapshot() -> dict[str, object]:
    """回傳 5 分鐘與 1 小時請求／5xx 統計及最近 5xx 摘要，供管理員就緒檢查使用。"""
    now = time.time()
    with _lock:
        _prune(now)
        samples = list(_requests)
        recent = [
            {
                "ts": e.ts,
                "method": e.method,
                "path": e.path,
                "status": e.status,
                "exc_type": e.exc_type,
            }
            for e in _recent_5xx
        ]

    w5m = _window_stats(samples, now - _WINDOW_5M)
    w1h = _window_stats(samples, now - _WINDOW_1H)
    alert = bool(
        w5m["errors_5xx"] >= 5
        or (w5m["requests"] >= 10 and w5m["error_rate_pct"] >= 5.0)
    )
    return {
        "window_5m": w5m,
        "window_1h": w1h,
        "alert": alert,
        "recent_5xx": recent,
    }


def reset() -> None:
    """清除記憶體統計（測試用）。"""
    with _lock:
        _requests.clear()
        _recent_5xx.clear()
