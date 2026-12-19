"""啟動守護測試：.env 重複 key 檢查與 CLURE_AI_CUSTOM_MODEL /v1/models 驗證。"""
from __future__ import annotations

import io
import json
import logging
import subprocess
import sys
import urllib.error
from pathlib import Path
from types import SimpleNamespace


def test_find_and_warn_duplicate_env_keys(tmp_path: Path, caplog) -> None:
    from app.main import find_duplicate_env_keys, warn_duplicate_env_keys

    env_file = tmp_path / ".env"
    env_file.write_text(
        "\n".join([
            "# 註解不算",
            "CLURE_AI_CUSTOM_MODEL=gemma-4-26b",
            "CLURE_PORT=9122",
            "# CLURE_PORT=9123",
            "export CLURE_AI_CUSTOM_MODEL=nemotron-lightning",
            "CLURE_SECRET=super-secret-value",
        ]),
        encoding="utf-8",
    )

    dups = find_duplicate_env_keys(env_file)
    assert dups == {"CLURE_AI_CUSTOM_MODEL": [2, 5]}

    with caplog.at_level(logging.WARNING, logger="aster"):
        res = warn_duplicate_env_keys(env_file)
    assert res == {"CLURE_AI_CUSTOM_MODEL": [2, 5]}
    msg = " ".join(r.message for r in caplog.records)
    assert "CLURE_AI_CUSTOM_MODEL" in msg
    assert "2,5" in msg
    # 絕對不可洩漏變數值
    assert "super-secret-value" not in msg
    assert "nemotron-lightning" not in msg


def test_check_env_script_exit_codes(tmp_path: Path) -> None:
    script = Path(__file__).resolve().parents[2] / "scripts" / "check-env.py"
    clean_env = tmp_path / "clean.env"
    clean_env.write_text("A=1\nB=2\n", encoding="utf-8")
    r_ok = subprocess.run([sys.executable, str(script), str(clean_env)], capture_output=True, text=True)
    assert r_ok.returncode == 0

    dup_env = tmp_path / "dup.env"
    dup_env.write_text("CLURE_AI_CUSTOM_MODEL=gemma-4-26b\nCLURE_AI_CUSTOM_MODEL=nemotron-lightning\n", encoding="utf-8")
    r_fail = subprocess.run([sys.executable, str(script), str(dup_env)], capture_output=True, text=True)
    assert r_fail.returncode == 1
    assert "CLURE_AI_CUSTOM_MODEL" in r_fail.stderr
    assert "nemotron-lightning" not in r_fail.stderr

    r_warn = subprocess.run([sys.executable, str(script), str(dup_env), "--warn-only"], capture_output=True, text=True)
    assert r_warn.returncode == 0
    assert "CLURE_AI_CUSTOM_MODEL" in r_warn.stderr


class _FakeResp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False


def test_check_custom_model_available(monkeypatch, caplog) -> None:
    import urllib.request

    from app.service.ai_providers import check_custom_model_available

    s = SimpleNamespace(
        ai_custom_base_url="http://10.0.30.100:8000/v1",
        ai_custom_model="gemma-4-26b",
        ai_custom_api_key="dummy-key",
    )

    # 1. 模型存在於 /v1/models
    seen_req = {}

    def fake_ok(req, timeout=5.0):
        seen_req["url"] = req.full_url
        seen_req["auth"] = req.get_header("Authorization")
        return _FakeResp(json.dumps({"data": [{"id": "gemma-4-26b"}]}).encode())

    monkeypatch.setattr(urllib.request, "urlopen", fake_ok)
    with caplog.at_level(logging.INFO, logger="aster.ai"):
        avail = check_custom_model_available(s)  # type: ignore[arg-type]
    assert avail == ["gemma-4-26b"]
    assert seen_req["url"] == "http://10.0.30.100:8000/v1/models"
    assert seen_req["auth"] == "Bearer dummy-key"
    assert not any(r.levelno >= logging.WARNING for r in caplog.records)

    # 2. 模型不存在於 /v1/models → 必須記錄 warning
    caplog.clear()
    s_bad = SimpleNamespace(
        ai_custom_base_url="http://10.0.30.100:8000/v1/",
        ai_custom_model="nemotron-lightning",
        ai_custom_api_key="",
    )
    monkeypatch.setattr(
        urllib.request,
        "urlopen",
        lambda _req, timeout=5.0: _FakeResp(json.dumps({"data": [{"id": "gemma-4-26b"}]}).encode()),
    )
    with caplog.at_level(logging.WARNING, logger="aster.ai"):
        avail2 = check_custom_model_available(s_bad)  # type: ignore[arg-type]
    assert avail2 == ["gemma-4-26b"]
    assert any("nemotron-lightning" in r.message and "不存在" in r.message for r in caplog.records)

    # 3. 端點連不上 → 記錄 warning，絕不拋錯阻斷啟動
    caplog.clear()

    def fake_err(_req, timeout=5.0):
        raise urllib.error.URLError("connection refused")

    monkeypatch.setattr(urllib.request, "urlopen", fake_err)
    with caplog.at_level(logging.WARNING, logger="aster.ai"):
        avail3 = check_custom_model_available(s)  # type: ignore[arg-type]
    assert avail3 == []
    assert any("無法驗證" in r.message for r in caplog.records)
