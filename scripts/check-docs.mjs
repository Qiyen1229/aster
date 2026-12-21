#!/usr/bin/env node
/**
 * 文件一致性與定位防漂移檢查：
 * 1. 驗證 package.json、server/app/main.py、releaseNotes.ts 與 CHANGELOG.md 的最新版本完全一致。
 * 2. 驗證根目錄 LICENSE 存在且包含 MIT License。
 * 3. 禁止根目錄遺留過期投稿草稿。
 * 4. 檢查對外主要文件、設定與法務文案不回流已棄用定位或已移除功能宣稱。
 */
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const errors = [];

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

// 1. 版本一致性檢查
const pkgVer = JSON.parse(read('package.json')).version;
const mainPyVer = read('server/app/main.py').match(/version="([0-9]+\.[0-9]+\.[0-9]+)"/)?.[1];
const releaseNotesVer = read('src/features/whatsnew/releaseNotes.ts').match(/version:\s*'([0-9]+\.[0-9]+\.[0-9]+)'/)?.[1];
const changelogVer = read('CHANGELOG.md').match(/^##\s+([0-9]+\.[0-9]+\.[0-9]+)/m)?.[1];

const versions = { 'package.json': pkgVer, 'server/app/main.py': mainPyVer, 'releaseNotes.ts': releaseNotesVer, 'CHANGELOG.md': changelogVer };
for (const [file, ver] of Object.entries(versions)) {
  if (!ver) errors.push(`找不到版本號：${file}`);
  else if (ver !== pkgVer) errors.push(`版本不一致：${file} 為 ${ver}，但 package.json 為 ${pkgVer}`);
}

// 2. 根目錄 LICENSE 檢查
const licensePath = path.join(root, 'LICENSE');
if (!fs.existsSync(licensePath)) {
  errors.push('缺少根目錄 LICENSE 檔案（MIT License）');
} else if (!fs.readFileSync(licensePath, 'utf8').includes('MIT License')) {
  errors.push('根目錄 LICENSE 未包含 "MIT License"');
}

// 3. 根目錄草稿檢查
if (fs.existsSync(path.join(root, 'OPEN_LAB_SUBMISSION_DRAFT.md'))) {
  errors.push('OPEN_LAB_SUBMISSION_DRAFT.md 不應留在根目錄，請移至 docs/archive/');
}

// 4. 定位與已移除功能禁詞檢查（排除歷史變更紀錄與歸檔區）
const scanFiles = [
  'README.md',
  'index.html',
  'vite.config.ts',
  'src/stores/screenContext.ts',
  'src/features/legal/LegalPages.tsx',
  'docs/ARCHITECTURE.md',
  'docs/KNOWN_LIMITS.md',
  'docs/SYNC.md',
  'docs/DESIGN.md',
  'docs/QA.md',
  'docs/INBOX.md',
  'docs/AI.md',
  'docs/OPERATIONS.md',
];
const forbidden = [
  { re: /參考\s*Moze|借[鑑鑒]\s*Moze|Moze\s*式|Moze\s*精靈/i, msg: '不得使用「參考 Moze / Moze 式 / Moze 精靈」定位字樣' },
  { re: /自架(的|式)?|self-host/i, msg: '不得再標榜「自架」定位字樣' },
  { re: /\/volume1\/docker\/Aster/i, msg: '不得殘留舊 NAS 路徑 /volume1/docker/Aster' },
  { re: /稅務彙總/i, msg: '已移除功能不得再寫入文件：稅務彙總', allowCompatNote: true },
  { re: /財務自由(試算|模擬)/i, msg: '已移除功能不得再寫入文件：財務自由試算／模擬', allowCompatNote: true },
  { re: /觀察清單/i, msg: '已移除功能不得再寫入文件：觀察清單', allowCompatNote: true },
  { re: /心願清單/i, msg: '已移除功能不得再寫入文件：心願清單', allowCompatNote: true },
  { re: /PDF\s*報表|列印.{0,6}PDF/i, msg: '已移除功能不得再寫入文件：PDF 報表／列印 PDF', allowCompatNote: true },
  { re: /\/reports\/fire/i, msg: '已移除路由不得再出現：/reports/fire', allowCompatNote: true },
  { re: /\/reports\/tax/i, msg: '已移除路由不得再出現：/reports/tax', allowCompatNote: true },
];
for (const rel of scanFiles) {
  const full = path.join(root, rel);
  if (!fs.existsSync(full)) continue;
  const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
  lines.forEach((line, idx) => {
    const isCompatLine = /遷移相容|已移除/.test(line);
    for (const rule of forbidden) {
      if (rule.allowCompatNote && (rel === 'docs/OPERATIONS.md' || isCompatLine)) continue;
      if (rule.re.test(line)) {
        errors.push(`${rel}:${idx + 1} ${rule.msg} → "${line.trim().slice(0, 80)}"`);
      }
    }
  });
}

if (errors.length) {
  console.error('❌ 文件一致性檢查未通過：');
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}
console.log(`✅ 文件一致性檢查通過（版本 ${pkgVer}）`);
