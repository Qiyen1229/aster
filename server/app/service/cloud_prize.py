"""雲端發票專屬獎（百萬元／2,000 元／800 元／500 元）本機索引與查詢服務。

資料來源：財政部稅務入口網公開頁面（無 Cloudflare 驗證）
  - https://invoice.etax.nat.gov.tw/cloudNowNumber.html
  - https://invoice.etax.nat.gov.tw/cloudLastNumber.html

設計重點：
  - 官方 500 元獎 PDF 約 135 MB，絕不讓手機下載；由伺服器背景每期解析一次。
  - 以純 Python 標準庫（zlib + regex）串流解析 FlateDecode 內容串流，零額外套件。
  - 每組 10 碼字軌號碼（2 碼大寫英文 + 8 碼數字）編碼為 5 bytes 排序二進位檔，
    查詢時直接對檔案做二分搜尋（O(log N)，幾乎零記憶體占用）。
  - 僅保留最新 4 期，建立完成後立即刪除暫存 PDF。
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zlib
from pathlib import Path
from typing import Literal

from app.core.config import get_settings

log = logging.getLogger("aster.einvoice.cloud_prize")

BASE_URL = "https://invoice.etax.nat.gov.tw/"
SOURCE_PAGES = ("cloudNowNumber.html", "cloudLastNumber.html")
KEEP_PERIODS = 4
RETRY_COOLDOWN_SEC = 3600
ENTRY_BYTES = 5
MAX_STREAM_BYTES = 16 * 1024 * 1024
READ_CHUNK_BYTES = 4 * 1024 * 1024
WRITE_BATCH = 50_000

CloudLevel = Literal["cloudMillion", "cloud2000", "cloud800", "cloud500"]

# 依金額高到低排序：同時對中多組時回傳最高獎
LEVEL_ORDER: tuple[tuple[CloudLevel, str, str, int], ...] = (
    ("cloudMillion", "AI_C", "雲端專屬獎 100 萬", 1_000_000),
    ("cloud2000", "AI_B", "雲端專屬獎 2,000 元", 2_000),
    ("cloud800", "AI_E", "雲端專屬獎 800 元", 800),
    ("cloud500", "AI_D", "雲端專屬獎 500 元", 500),
)
LEVEL_INFO: dict[str, tuple[str, int]] = {lvl: (name, amt) for lvl, _, name, amt in LEVEL_ORDER}

_INVOICE_NO_RE = re.compile(r"^[A-Z]{2}\d{8}$")
_PDF_INVOICE_RE = re.compile(rb"(?<![A-Z0-9])[A-Z]{2}\d{8}(?!\d)")
_PERIOD_TITLE_RE = re.compile(r"(\d{2,3})\s*年\s*(\d{1,2})\s*[-~～]\s*(\d{1,2})\s*月")
_PDF_PERIOD_RE = re.compile(r"pdf/(\d{4})(\d{2})\d{2}_", re.IGNORECASE)
_PDF_LINK_RE = re.compile(r'href=["\'](pdf/[^"\']*sorted_(AI_[CBED])\.pdf)["\']', re.IGNORECASE)

_build_lock = threading.Lock()
_state_lock = threading.Lock()
_building_periods: set[str] = set()
_last_attempt_ts: float = 0.0
_last_error: str = ""


def _store_dir() -> Path:
    d = Path(get_settings().data_dir) / "cloud-prize"
    d.mkdir(parents=True, exist_ok=True)
    return d


def encode_invoice_no(number: str) -> int | None:
    """將 10 碼發票字軌號碼（如 AB12345678）編碼為 37-bit 非負整數（5 bytes）。"""
    s = number.strip().upper().replace("-", "")
    if not _INVOICE_NO_RE.match(s):
        return None
    prefix = (ord(s[0]) - 65) * 26 + (ord(s[1]) - 65)
    return prefix * 100_000_000 + int(s[2:])


def parse_cloud_page(html: str) -> tuple[str | None, dict[CloudLevel, str]]:
    """從 cloudNowNumber.html / cloudLastNumber.html 解析期別（YYYY-MM）與 4 個 sorted PDF 網址。
    優先由 PDF 檔名（如 pdf/20260910_...）推算期別，避免誤抓導覽列上另一期的連結文字。"""
    period: str | None = None
    code_to_level = {code: lvl for lvl, code, _, _ in LEVEL_ORDER}
    links: dict[CloudLevel, str] = {}
    for rel, code in _PDF_LINK_RE.findall(html):
        if period is None:
            mp = _PDF_PERIOD_RE.search(rel)
            if mp:
                yr, mm = int(mp.group(1)), int(mp.group(2))
                if 1 <= mm <= 12:
                    odd = mm if mm % 2 == 1 else mm - 1
                    period = f"{yr:04d}-{odd:02d}"
        lvl = code_to_level.get(code.upper())
        if lvl and lvl not in links:
            links[lvl] = urllib.parse.urljoin(BASE_URL, rel)
    if period is None:
        m_title = _PERIOD_TITLE_RE.search(html)
        if m_title:
            roc_year = int(m_title.group(1))
            first_month = int(m_title.group(2))
            if 1 <= first_month <= 12:
                odd = first_month if first_month % 2 == 1 else first_month - 1
                period = f"{roc_year + 1911:04d}-{odd:02d}"
    return period, links


def _iter_pdf_streams(pdf_path: Path):
    """串流掃描 PDF 檔案中的 stream ... endstream 區段，避免將 135 MB 整檔載入記憶體。"""
    buf = bytearray()
    with pdf_path.open("rb") as f:
        eof = False
        while True:
            start = buf.find(b"stream")
            while start == -1:
                if eof:
                    return
                if len(buf) > 32:
                    del buf[:-32]
                chunk = f.read(READ_CHUNK_BYTES)
                if not chunk:
                    eof = True
                    return
                buf.extend(chunk)
                start = buf.find(b"stream")

            # 確認 stream 後面緊接 \r\n 或 \n（排除 endstream 或其他詞）
            after = start + 6
            while after + 2 > len(buf) and not eof:
                chunk = f.read(READ_CHUNK_BYTES)
                if not chunk:
                    eof = True
                    break
                buf.extend(chunk)

            if start > 0 and buf[start - 3:start] == b"end":
                del buf[:after]
                continue
            if buf[after:after + 2] == b"\r\n":
                data_start = after + 2
            elif buf[after:after + 1] == b"\n":
                data_start = after + 1
            else:
                del buf[:after]
                continue

            end = buf.find(b"endstream", data_start)
            while end == -1:
                if eof:
                    return
                if len(buf) - data_start > MAX_STREAM_BYTES:
                    del buf[:data_start]
                    end = -2
                    break
                chunk = f.read(READ_CHUNK_BYTES)
                if not chunk:
                    eof = True
                    return
                buf.extend(chunk)
                end = buf.find(b"endstream", data_start)

            if end == -2:
                continue

            raw_end = end
            if raw_end > data_start and buf[raw_end - 1:raw_end] == b"\n":
                raw_end -= 1
            if raw_end > data_start and buf[raw_end - 1:raw_end] == b"\r":
                raw_end -= 1
            yield bytes(buf[data_start:raw_end])
            del buf[:end + 9]


MAX_PDF_STREAM_BYTES = 16 * 1024 * 1024
MAX_PDF_DOWNLOAD_BYTES = 128 * 1024 * 1024


def extract_invoice_codes_from_pdf(pdf_path: Path) -> list[int]:
    """從 PDF 的 FlateDecode 串流萃取出排序且不重複的 5-byte 字軌編碼列表。"""
    codes: set[int] = set()
    for raw_stream in _iter_pdf_streams(pdf_path):
        try:
            dobj = zlib.decompressobj()
            dec = dobj.decompress(raw_stream, MAX_PDF_STREAM_BYTES)
            if dobj.unconsumed_tail:
                log.warning("略過過大的 PDF 壓縮串流（超過 %d bytes）", MAX_PDF_STREAM_BYTES)
                continue
        except zlib.error:
            continue
        for match in _PDF_INVOICE_RE.findall(dec):
            code = encode_invoice_no(match.decode("ascii"))
            if code is not None:
                codes.add(code)
    out = sorted(codes)
    codes.clear()
    return out


def write_sorted_index(bin_path: Path, codes: list[int]) -> int:
    """以原子方式將排序整數陣列寫入 5-byte big-endian 二進位索引檔。"""
    bin_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = bin_path.with_suffix(".bin.tmp")
    with tmp_path.open("wb") as f:
        for i in range(0, len(codes), WRITE_BATCH):
            chunk = bytearray()
            for c in codes[i:i + WRITE_BATCH]:
                chunk.extend(c.to_bytes(ENTRY_BYTES, "big"))
            f.write(chunk)
    os.replace(tmp_path, bin_path)
    return len(codes)


def _bin_contains(bin_path: Path, target_code: int) -> bool:
    """直接對排序二進位檔做二分搜尋（0 常駐記憶體）。"""
    if not bin_path.is_file():
        return False
    size = bin_path.stat().st_size
    count = size // ENTRY_BYTES
    if count <= 0:
        return False
    target_bytes = target_code.to_bytes(ENTRY_BYTES, "big")
    with bin_path.open("rb") as f:
        lo, hi = 0, count - 1
        while lo <= hi:
            mid = (lo + hi) // 2
            f.seek(mid * ENTRY_BYTES)
            val = f.read(ENTRY_BYTES)
            if val == target_bytes:
                return True
            if val < target_bytes:
                lo = mid + 1
            else:
                hi = mid - 1
    return False


def _meta_path(period: str) -> Path:
    return _store_dir() / f"{period}_meta.json"


def _bin_path(period: str, level: CloudLevel) -> Path:
    return _store_dir() / f"{period}_{level}.bin"


def read_period_meta(period: str) -> dict | None:
    p = _meta_path(period)
    if not p.is_file():
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def list_indexed_periods() -> list[dict]:
    out: list[dict] = []
    for p in sorted(_store_dir().glob("*_meta.json"), reverse=True):
        try:
            meta = json.loads(p.read_text(encoding="utf-8"))
            if isinstance(meta, dict) and meta.get("period"):
                out.append(meta)
        except (OSError, ValueError):
            continue
    return out


def prune_old_periods() -> None:
    d = _store_dir()
    metas = sorted(d.glob("*_meta.json"), reverse=True)
    for old_meta in metas[KEEP_PERIODS:]:
        period = old_meta.name.removesuffix("_meta.json")
        for lvl, _, _, _ in LEVEL_ORDER:
            bp = d / f"{period}_{lvl}.bin"
            bp.unlink(missing_ok=True)
        old_meta.unlink(missing_ok=True)


def lookup_numbers(period: str, numbers: list[str]) -> dict:
    """查詢指定期別的雲端發票專屬獎中獎結果（只比對 10 碼完全相同）。"""
    meta = read_period_meta(period)
    with _state_lock:
        building = period in _building_periods or bool(_building_periods)
        last_err = _last_error
    if not meta or not meta.get("ready"):
        return {
            "period": period,
            "ready": False,
            "building": building,
            "counts": {},
            "hits": {},
            "message": "雲端發票專屬獎獎號建立中，稍後自動納入對獎" if building else (last_err or "此期雲端發票專屬獎獎號尚未建立"),
        }

    # 先編碼去重
    encoded: list[tuple[str, int]] = []
    seen: set[str] = set()
    for raw in numbers:
        norm = raw.strip().upper().replace("-", "")
        if not norm or norm in seen:
            continue
        code = encode_invoice_no(norm)
        if code is None:
            continue
        seen.add(norm)
        encoded.append((norm, code))

    hits: dict[str, dict] = {}
    for norm, code in encoded:
        for lvl, _, name, amount in LEVEL_ORDER:
            if _bin_contains(_bin_path(period, lvl), code):
                hits[norm] = {"level": lvl, "name": name, "amount": amount}
                break

    return {
        "period": period,
        "ready": True,
        "building": building,
        "counts": meta.get("counts") or {},
        "hits": hits,
        "message": "",
    }


def _download_to_temp(url: str, dest: Path, timeout: int = 120, max_bytes: int = MAX_PDF_DOWNLOAD_BYTES) -> None:
    req = urllib.request.Request(url, headers={"User-Agent": "Aster-Invoice-Checker/1.0"})
    total = 0
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp, dest.open("wb") as out:  # noqa: S310 — 固定財政部稅務入口網網址
            while True:
                chunk = resp.read(256 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > max_bytes:
                    raise ValueError(f"PDF 下載大小超過上限（{max_bytes} bytes）")
                out.write(chunk)
    except Exception:
        dest.unlink(missing_ok=True)
        raise


def sync_cloud_prizes(force: bool = False) -> list[str]:
    """同步當期與上一期的雲端發票專屬獎 PDF 並建立排序索引。回傳本次新建的期別清單。"""
    global _last_attempt_ts, _last_error
    if not _build_lock.acquire(blocking=False):
        return []
    built: list[str] = []
    try:
        _last_attempt_ts = time.time()
        _last_error = ""
        d = _store_dir()
        for page_name in SOURCE_PAGES:
            page_url = urllib.parse.urljoin(BASE_URL, page_name)
            try:
                req = urllib.request.Request(page_url, headers={"User-Agent": "Aster-Invoice-Checker/1.0"})
                with urllib.request.urlopen(req, timeout=20) as resp:  # noqa: S310 — 固定財政部網址
                    html = resp.read().decode("utf-8", errors="replace")
            except (urllib.error.URLError, TimeoutError, OSError) as e:
                log.warning("讀取雲端專屬獎頁面失敗 %s：%s", page_name, e)
                _last_error = "無法連線至財政部稅務入口網"
                continue

            period, links = parse_cloud_page(html)
            if not period or not links:
                log.warning("無法解析雲端專屬獎頁面 %s", page_name)
                continue
            existing = read_period_meta(period)
            if existing and existing.get("ready") and not force:
                continue

            with _state_lock:
                _building_periods.add(period)
            try:
                counts: dict[str, int] = {}
                for lvl, _, _, _ in LEVEL_ORDER:
                    pdf_url = links.get(lvl)
                    if not pdf_url:
                        continue
                    with tempfile.NamedTemporaryFile(dir=d, suffix=f"_{lvl}.pdf", delete=False) as tf:
                        tmp_pdf = Path(tf.name)
                    try:
                        log.info("下載雲端專屬獎 period=%s level=%s", period, lvl)
                        _download_to_temp(pdf_url, tmp_pdf)
                        codes = extract_invoice_codes_from_pdf(tmp_pdf)
                        cnt = write_sorted_index(_bin_path(period, lvl), codes)
                        counts[lvl] = cnt
                        log.info("已建立雲端專屬獎索引 period=%s level=%s count=%s", period, lvl, cnt)
                    finally:
                        tmp_pdf.unlink(missing_ok=True)

                meta = {
                    "period": period,
                    "ready": bool(counts),
                    "counts": counts,
                    "updatedAt": int(time.time()),
                }
                tmp_meta = _meta_path(period).with_suffix(".json.tmp")
                tmp_meta.write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
                os.replace(tmp_meta, _meta_path(period))
                if counts:
                    built.append(period)
            except Exception as e:  # noqa: BLE001 — 單期失敗不影響啟動或其他期
                log.warning("建立雲端專屬獎索引失敗 period=%s：%s", period, e)
                _last_error = f"建立 {period} 雲端專屬獎索引失敗"
            finally:
                with _state_lock:
                    _building_periods.discard(period)

        prune_old_periods()
    finally:
        _build_lock.release()
    return built


def trigger_sync_if_needed(period: str | None = None, force: bool = False) -> bool:
    """若索引尚未建立且超過重試冷卻時間，在背景啟動一次同步。"""
    if period:
        meta = read_period_meta(period)
        if meta and meta.get("ready") and not force:
            return False
    if not force and time.time() - _last_attempt_ts < RETRY_COOLDOWN_SEC:
        return False
    if _build_lock.locked():
        return False
    t = threading.Thread(target=sync_cloud_prizes, kwargs={"force": force}, daemon=True, name="cloud-prize-sync")
    t.start()
    return True


def get_cloud_prize_status() -> dict:
    with _state_lock:
        building = sorted(_building_periods)
        last_err = _last_error
    return {
        "periods": list_indexed_periods(),
        "building": building,
        "lastError": last_err,
    }


async def cloud_prize_loop() -> None:
    """背景定時檢查：啟動 30 秒後確認當期／前一期索引，之後每 12 小時檢查一次。"""
    await asyncio.sleep(30)
    while True:
        try:
            await asyncio.to_thread(sync_cloud_prizes, False)
        except Exception:  # noqa: BLE001
            log.debug("cloud_prize_loop 略過例外", exc_info=True)
        await asyncio.sleep(12 * 3600)
