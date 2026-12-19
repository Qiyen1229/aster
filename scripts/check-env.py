#!/usr/bin/env python3
"""檢查 .env 檔案是否有重複的環境變數 key（只印出 key 名稱與行號，絕不印出變數值）。

用法：
  python3 scripts/check-env.py [路徑，預設 .env] [--warn-only]
"""
from __future__ import annotations

import pathlib
import re
import sys

KEY_RE = re.compile(r"^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=")


def find_duplicate_keys(path: pathlib.Path) -> dict[str, list[int]]:
    seen: dict[str, list[int]] = {}
    for lineno, raw in enumerate(path.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        m = KEY_RE.match(line)
        if m:
            seen.setdefault(m.group(1), []).append(lineno)
    return {k: lines for k, lines in seen.items() if len(lines) > 1}


def main(argv: list[str]) -> int:
    warn_only = "--warn-only" in argv
    args = [a for a in argv if a != "--warn-only"]
    target = pathlib.Path(args[0]) if args else pathlib.Path(".env")
    if not target.is_file():
        print(f"[check-env] 找不到 {target}，略過檢查", file=sys.stderr)
        return 0
    dups = find_duplicate_keys(target)
    if not dups:
        print(f"[check-env] OK：{target} 無重複環境變數 key")
        return 0
    print(f"[check-env] ⚠ 在 {target} 發現重複的環境變數 key（後行會覆蓋前行）：", file=sys.stderr)
    for key, lines in sorted(dups.items()):
        joined = ", ".join(str(n) for n in lines)
        print(f"  - {key}（第 {joined} 行）", file=sys.stderr)
    return 0 if warn_only else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
