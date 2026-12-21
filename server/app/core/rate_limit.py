"""頻率限制：固定時間窗計數，存在資料庫（rate_limits 表）。

重啟 API 不會歸零，多個 worker 也共用同一份計數。每次檢查使用獨立的短交易，不影響請求本身的 Session。
"""
from __future__ import annotations

import time

from sqlalchemy import delete, select, update
from sqlalchemy.exc import IntegrityError

from app.model import RateLimitHit


class RateLimiter:
    def __init__(self, limit: int, window_seconds: int = 60, name: str = "default") -> None:
        self.limit = limit
        self.window = int(window_seconds)
        self.name = name

    def hit(self, key: str) -> tuple[bool, int]:
        """記錄一次嘗試；回傳 (是否允許, 需等待秒數)。"""
        from app.db import session_scope

        now = int(time.time())
        k = f"{self.name}:{key}"[:200]
        cutoff = now - self.window
        # 注意：不能在 `for db in session_scope()` 迴圈裡直接 return —— 提前離開會跳過 session_scope 最後的 commit，
        # 計數就沒有寫入（限流形同虛設）。所以把結果存在變數，讓迴圈正常結束。
        # 使用條件式 UPDATE 搭配新增衝突重試，確保 SQLite（會忽略 FOR UPDATE）與 PostgreSQL 皆具原子性。
        result = (True, 0)
        for db in session_scope():
            inc = db.execute(
                update(RateLimitHit)
                .where(RateLimitHit.key == k, RateLimitHit.window_start > cutoff, RateLimitHit.count < self.limit)
                .values(count=RateLimitHit.count + 1)
            )
            if (inc.rowcount or 0) == 0:
                reset_win = db.execute(
                    update(RateLimitHit)
                    .where(RateLimitHit.key == k, RateLimitHit.window_start <= cutoff)
                    .values(window_start=now, count=1)
                )
                if (reset_win.rowcount or 0) == 0:
                    existing = db.scalar(select(RateLimitHit).where(RateLimitHit.key == k))
                    if existing is None:
                        try:
                            with db.begin_nested():
                                db.add(RateLimitHit(key=k, window_start=now, count=1))
                        except IntegrityError:
                            retry_inc = db.execute(
                                update(RateLimitHit)
                                .where(RateLimitHit.key == k, RateLimitHit.window_start > cutoff, RateLimitHit.count < self.limit)
                                .values(count=RateLimitHit.count + 1)
                            )
                            if (retry_inc.rowcount or 0) == 0:
                                row = db.scalar(select(RateLimitHit).where(RateLimitHit.key == k))
                                wait = max(1, self.window - (now - row.window_start)) if row else self.window
                                result = (False, wait)
                    else:
                        result = (False, max(1, self.window - (now - existing.window_start)))
            # 偶爾清掉過期的計數，避免表無限成長（僅清除自身過期項目，其餘至少保留 24 小時以保護 dedupe_limiter）
            if now % 50 == 0:
                db.execute(delete(RateLimitHit).where(
                    RateLimitHit.key.startswith(f"{self.name}:", autoescape=True),
                    RateLimitHit.window_start < now - self.window,
                ))
                db.execute(delete(RateLimitHit).where(RateLimitHit.window_start < now - max(self.window, 86400)))
        return result

    def reset(self) -> None:
        from app.db import session_scope

        for db in session_scope():
            db.execute(delete(RateLimitHit).where(RateLimitHit.key.like(f"{self.name}:%")))
