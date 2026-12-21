"""雲端發票專屬獎（索引建立、二分搜尋、API）單元與整合測試。"""
from __future__ import annotations

import zlib
from pathlib import Path

from app.core.config import get_settings
from app.service import cloud_prize


def _build_minimal_pdf(numbers: list[str]) -> bytes:
    """建立含 FlateDecode 內容串流的最小合法 PDF 測試檔。"""
    text_ops = "\n".join(f"({n})Tj" for n in numbers).encode("ascii")
    comp = zlib.compress(text_ops)
    return b"%PDF-1.4\n1 0 obj\n<< /Length " + str(len(comp)).encode() + b" >>\nstream\n" + comp + b"\nendstream\nendobj\n%%EOF\n"


def test_encode_invoice_no_and_parse_cloud_page_prefers_pdf_period() -> None:
    assert cloud_prize.encode_invoice_no("AA-00000000") == 0
    assert cloud_prize.encode_invoice_no("AB12345678") is not None
    assert cloud_prize.encode_invoice_no("12345678") is None

    # 模擬 cloudLastNumber.html：導覽列先出現 115年09-10月，但實際 PDF 是 20260708（115年07-08月）
    html = """
    <ul>
      <li><a href="cloudNowNumber.html" title="115年09-10月中獎號碼單">115年09-10月中獎號碼單</a></li>
      <li><a class="etw-on" href="cloudLastNumber.html" title="115年07-08月中獎號碼單">115年07-08月中獎號碼單</a></li>
    </ul>
    <a href="pdf/20260708_20260925130000_sorted_AI_C.pdf">百萬元獎</a>
    <a href="pdf/20260708_20260925130001_sorted_AI_B.pdf">兩千元獎</a>
    <a href="pdf/20260708_20260925130002_sorted_AI_E.pdf">八百元獎</a>
    <a href="pdf/20260708_20260925130003_sorted_AI_D.pdf">五百元獎</a>
    """
    period, links = cloud_prize.parse_cloud_page(html)
    assert period == "2026-07"
    assert set(links.keys()) == {"cloudMillion", "cloud2000", "cloud800", "cloud500"}
    assert links["cloud500"].endswith("sorted_AI_D.pdf")


def test_pdf_stream_extract_write_index_and_lookup(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("CLURE_DATA_DIR", str(tmp_path))
    get_settings.cache_clear()
    try:
        pdf_m = tmp_path / "m.pdf"
        pdf_2k = tmp_path / "2k.pdf"
        pdf_500 = tmp_path / "500.pdf"
        pdf_m.write_bytes(_build_minimal_pdf(["AB12345678", "AB12345678"]))
        pdf_2k.write_bytes(_build_minimal_pdf(["CD00001234", "AB12345678"]))
        pdf_500.write_bytes(_build_minimal_pdf(["EF99999999", "GH11112222"]))

        c_m = cloud_prize.extract_invoice_codes_from_pdf(pdf_m)
        c_2k = cloud_prize.extract_invoice_codes_from_pdf(pdf_2k)
        c_500 = cloud_prize.extract_invoice_codes_from_pdf(pdf_500)
        assert len(c_m) == 1
        assert len(c_2k) == 2
        assert len(c_500) == 2

        store = tmp_path / "cloud-prize"
        store.mkdir(parents=True, exist_ok=True)
        cloud_prize.write_sorted_index(store / "2026-09_cloudMillion.bin", c_m)
        cloud_prize.write_sorted_index(store / "2026-09_cloud2000.bin", c_2k)
        cloud_prize.write_sorted_index(store / "2026-09_cloud500.bin", c_500)
        (store / "2026-09_meta.json").write_text(
            '{"period":"2026-09","ready":true,"counts":{"cloudMillion":1,"cloud2000":2,"cloud500":2},"updatedAt":1}',
            encoding="utf-8",
        )

        res = cloud_prize.lookup_numbers("2026-09", ["AB-12345678", "CD00001234", "EF99999999", "ZZ00000000", "bad"])
        assert res["ready"] is True
        # AB12345678 同時出現在百萬與兩千元 → 取最高百萬
        assert res["hits"]["AB12345678"]["level"] == "cloudMillion"
        assert res["hits"]["AB12345678"]["amount"] == 1_000_000
        assert res["hits"]["CD00001234"]["level"] == "cloud2000"
        assert res["hits"]["EF99999999"]["level"] == "cloud500"
        assert "ZZ00000000" not in res["hits"]
        assert "BAD" not in res["hits"]
    finally:
        get_settings.cache_clear()


def test_cloud_prize_api_endpoints(api, monkeypatch) -> None:
    from app.api.deps import get_current_user
    from app.main import app
    from app.model import User

    fake_user = User(id=1, username="u", email="u@example.com", password_hash="x", role="user")
    app.dependency_overrides[get_current_user] = lambda: fake_user
    try:
        r_status = api.get("/api/einvoice/cloud-prize/status")
        assert r_status.status_code == 200
        assert "periods" in r_status.json()

        called = []
        monkeypatch.setattr(cloud_prize, "trigger_sync_if_needed", lambda period=None, force=False: called.append(period) or True)
        monkeypatch.setattr(
            cloud_prize,
            "lookup_numbers",
            lambda period, numbers: {"period": period, "ready": False, "building": True, "counts": {}, "hits": {}, "message": "建立中"},
        )
        r_check = api.post("/api/einvoice/cloud-prize/check", json={"period": "2026-09", "numbers": ["AB12345678"]})
        assert r_check.status_code == 200
        data = r_check.json()
        assert data["ready"] is False
        assert data["building"] is True
        assert called == ["2026-09"]
    finally:
        app.dependency_overrides.pop(get_current_user, None)
