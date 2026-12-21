#!/bin/sh
# 打包 NAS 更新檔 aster-nas.zip：只含原始碼與設定範本。
# 刻意「不含」.env 與 data/：解壓縮覆蓋到 NAS 資料夾時，不會蓋掉你的設定、資料庫與 JWT 金鑰。
#   用法：sh scripts/pack-nas.sh   → 產生 ./aster-nas.zip
set -eu
cd "$(dirname "$0")/.."
OUT="aster-nas.zip"
rm -f "$OUT"
# 已追蹤＋未追蹤但未被 .gitignore 排除的檔案；再保險排除 .env、data/、打包檔本身（.env.example 另外加回）
# 逐行讀取：檔名可能含空白或中文（例如 public/shortcuts/Aster 記一筆.shortcut）
{ git -c core.quotepath=false ls-files --cached --others --exclude-standard \
    | grep -v -E '(^|/)\.env($|\.)|(^|/)data/|^(aster-nas\.|WORK_IN_PROGRESS\.md)' ; echo .env.example; } \
  | sort -u | while IFS= read -r f; do [ -f "$f" ] && printf '%s\n' "$f"; done | zip -q -X "${OUT}" -@
echo "已產生 ${OUT}（$(du -h "${OUT}" | cut -f1)），不含 .env 與 data/"
if zipinfo -1 "${OUT}" | grep -E '(^|/)\.env($|\.)|(^|/)data/' | grep -v -E '(^|/)\.env\.example$' >/dev/null; then
  echo '錯誤：打包檔含有 .env 或 data/ 內容' >&2
  zipinfo -1 "${OUT}" | grep -E '(^|/)\.env($|\.)|(^|/)data/' | grep -v -E '(^|/)\.env\.example$' >&2 || true
  exit 1
fi
