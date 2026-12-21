# Aster

開源、免費的**自動個人資產管理** PWA：以日常記帳與自動入帳為核心，整合帳戶餘額、預算、跨幣別資產與投資組合追蹤，離線優先並支援跨裝置同步。

[![CI](https://github.com/Qiyen1229/aster/actions/workflows/ci.yml/badge.svg)](https://github.com/Qiyen1229/aster/actions/workflows/ci.yml)

---

## 核心定位

- **為自動個人資產管理而生**：優先把「少手動輸入、即時掌握資產與現金流、可信的對帳與復原」做好，不刻意討好非核心客群。
- **開源且免費**：原始碼採 MIT 授權公開，可檢視與參與改進；所有核心記帳與資產管理功能免費使用。
- **誠實呈現邊界**：試算與分析工具皆標註模型與限制，不把估算結果包裝成財務或稅務保證。

---

## 開始使用

直接以手機瀏覽器開啟 **[https://aster.qiyen.me](https://aster.qiyen.me)** 並將 Aster 加入主畫面，即可獲得接近原生 App 的離線記帳與推播體驗：

- **iPhone / iPad（Safari）**：開啟 [https://aster.qiyen.me](https://aster.qiyen.me) → 點底部「**分享**」圖示 → 選擇「**加入主畫面**」→ 點「**新增**」。
- **Android（Chrome）**：開啟 [https://aster.qiyen.me](https://aster.qiyen.me) → 點右上角「**⋮**」選單 → 選擇「**安裝應用程式**」或「**加到主畫面**」。

> 主畫面 App 與一般瀏覽器分頁的本機儲存空間分開，建議固定從主畫面圖示開啟；登入帳號即可在多台裝置間自動同步。

**初次上手 3 步驟**：
1. **建立帳本**：首次開啟依導覽選擇幣別、建立帳戶與常用分類，即可離線開始記帳。
2. **開啟跨裝置同步（選用）**：至「設定 → 帳號與同步」登入；建議視需求開啟端對端加密（E2EE）。
3. **開啟自動記帳（選用）**：至「設定 → 自動記帳」安裝 iPhone 捷徑、設定 Email 轉寄或管理電子發票載具，後續消費通知會集中進入收件匣。

---

## 模組成熟度與資料邊界

| 模組 | 成熟度 | 離線可用 | 資料去向與隱私邊界 |
|---|---|---|---|
| **核心記帳、帳戶與預算** | 穩定核心 | 是 | 寫入裝置 IndexedDB；登入同步後依 E2EE 設定上傳（開啟＝AES-256-GCM 密文；關閉＝後端明文 JSON） |
| **自動入帳收件匣與規則引擎** | 穩定核心 | 本機解析 | 外部通知會暫存於後端收件匣（**非 E2EE**），處理後立即刪除、逾 7 天自動清除 |
| **收據照片** | 穩定 | 是 | 壓縮後轉為 base64 跨裝置同步（開啟 E2EE＝AES-256-GCM 密文；關閉＝後端明文 JSON；後端單筆上限 768KB），超過上限的照片保留於本機並包含於 JSON 完整備份 |
| **統一發票對獎（含雲端專屬獎）** | 穩定 | 一般獎快取 | 一般獎號取自財政部公開 RSS；雲端專屬獎僅送出載具發票號碼陣列至後端比對（不含金額與商家） |
| **投資組合與報價追蹤** | 進階 | 顯示快取 | 依賴公開行情來源（台股上市／上櫃／興櫃／美股），可能受延遲或來源限流影響 |
| **AI 輔助（Cilo，選用）** | 選用 | 否 | 預設關閉；使用者明確開啟並同意後，才會將去識別化內容送往設定的模型供應商 |

---

## 文件導覽

- 架構與分層：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- 已知限制與信任模型：[docs/KNOWN_LIMITS.md](docs/KNOWN_LIMITS.md)
- 同步機制：[docs/SYNC.md](docs/SYNC.md)
- 收件匣解析管線：[docs/INBOX.md](docs/INBOX.md)
- AI 輔助設計：[docs/AI.md](docs/AI.md)
- 變更紀錄：[CHANGELOG.md](CHANGELOG.md)
- QA 真機檢查清單：[docs/QA.md](docs/QA.md)

---

## 開發與驗證

前端採 React 18 + TypeScript + Vite 5 + Dexie 4，後端採 FastAPI + SQLAlchemy。品質與測試狀態請以頂部 **CI badge** 與實際 workflow 紀錄為準，本文件不手寫固定測試數量以免過期。

```bash
# 前端開發
npm install
npm run dev

# 驗證（型別、lint、文件一致性、測試、建置）
npm run typecheck
npm run lint
npm run check:docs
npm test
npm run build
```

後端測試：

```bash
cd server
python -m pytest -q
```

---

## 授權與安全提醒

- 原始碼採 MIT 授權，詳見 [LICENSE](LICENSE)；圖示使用 Lucide Icons（ISC 授權），詳見 [LICENSE-LUCIDE.md](LICENSE-LUCIDE.md)。
- 請勿將 `.env`、`data/`、任何金鑰或真實帳務資料提交至版控。
- `CLURE_*` 環境變數前綴與資料卷名稱係沿用專案更名前的既有命名，以維持相容性。
