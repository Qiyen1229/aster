"""頻率限制：計數必須真的寫入資料庫（曾因在 session_scope 迴圈內提前 return 而跳過 commit，導致永遠不會攔截）。"""
from __future__ import annotations

from app.core.rate_limit import RateLimiter


def test_limiter_blocks_after_limit() -> None:
    lim = RateLimiter(3, name="t-block")
    assert [lim.hit("k")[0] for _ in range(5)] == [True, True, True, False, False]
    assert lim.hit("k")[1] >= 1  # 回傳需等待的秒數


def test_limiter_keys_are_independent_and_reset() -> None:
    lim = RateLimiter(1, name="t-keys")
    assert lim.hit("a")[0] and not lim.hit("a")[0]
    assert lim.hit("b")[0]
    lim.reset()
    assert lim.hit("a")[0]


def test_limiter_window_rolls_over(monkeypatch) -> None:  # noqa: ANN001
    import time as t

    lim = RateLimiter(1, window_seconds=60, name="t-win")
    assert lim.hit("x")[0] and not lim.hit("x")[0]
    real = t.time()
    monkeypatch.setattr("app.core.rate_limit.time.time", lambda: real + 61)
    assert lim.hit("x")[0]  # 新的時間窗重新計數


def test_pruning_preserves_long_window_dedupe_rows(monkeypatch) -> None:  # noqa: ANN001
    from sqlalchemy import select
    from app import db as dbmod
    from app.model import RateLimitHit

    t0 = 1_700_000_000  # divisible by 50
    monkeypatch.setattr("app.core.rate_limit.time.time", lambda: t0)
    dedupe = RateLimiter(1, window_seconds=86400, name="notify-dedupe")
    short = RateLimiter(5, window_seconds=60, name="login-ip")
    assert dedupe.hit("1:insight:abc")[0]
    assert short.hit("1.2.3.4")[0]

    # 2 小時後（仍是 % 50 == 0）觸發短視窗 limiter 清理：不得清掉 24h dedupe 紀錄，但要清掉自身過期紀錄
    monkeypatch.setattr("app.core.rate_limit.time.time", lambda: t0 + 7200)
    assert short.hit("5.6.7.8")[0]
    for db in dbmod.session_scope():
        keys = set(db.scalars(select(RateLimitHit.key)).all())
    assert "notify-dedupe:1:insight:abc" in keys
    assert "login-ip:1.2.3.4" not in keys
    assert not dedupe.hit("1:insight:abc")[0]  # 2 小時內仍被去重阻擋

    # 超過 24 小時後觸發清理：過期的 dedupe 紀錄應被清除
    monkeypatch.setattr("app.core.rate_limit.time.time", lambda: t0 + 86450)
    assert short.hit("9.9.9.9")[0]
    for db in dbmod.session_scope():
        keys = set(db.scalars(select(RateLimitHit.key)).all())
    assert "notify-dedupe:1:insight:abc" not in keys
