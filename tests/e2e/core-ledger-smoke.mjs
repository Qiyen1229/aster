/**
 * 核心記帳流程 headless E2E 冒煙測試（零依賴，Node 22+，需要本機 Chrome）。
 *
 * 用法：
 *   VITE_AUTH_MODE=off npm run build
 *   npm run test:e2e:core
 *
 * 覆蓋：首頁載入 → 記一筆新增支出 → 餘額扣減與跨重新整理持久化 → 編輯刪除與餘額還原 → 四大主分頁導覽。
 * CI：.github/workflows/ci.yml 的 e2e job。
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
const APP = process.env.APP_URL ?? 'http://localhost:9122';
const SHOT = process.env.SHOT === '1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
async function appUp() { try { return (await fetch(APP, { signal: AbortSignal.timeout(1500) })).ok; } catch { return false; } }

let previewProc = null;
if (!(await appUp())) {
  if (process.env.APP_URL) { console.error(`APP_URL 無法連線：${APP}`); process.exit(1); }
  previewProc = spawn('npx', ['vite', 'preview', '--port', '9122', '--strictPort'], { cwd: ROOT, stdio: 'ignore' });
  let up = false;
  for (let i = 0; i < 40 && !up; i++) { await sleep(500); up = await appUp(); }
  if (!up) { console.error('無法啟動 preview：請先執行 VITE_AUTH_MODE=off npm run build'); previewProc.kill(); process.exit(1); }
}

const CHROME = process.env.CHROME_PATH
  ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome');
const cdpPort = await freePort();
const profile = mkdtempSync(join(tmpdir(), 'aster-core-e2e-'));
const chromeArgs = [
  '--headless=new', `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
  '--disable-gpu', 'about:blank',
];
if (process.platform === 'linux' || process.env.CI) chromeArgs.push('--no-sandbox', '--disable-dev-shm-usage');
const chrome = spawn(CHROME, chromeArgs, { stdio: 'ignore' });
const cleanup = () => { try { chrome.kill(); } catch { /* 已結束 */ } try { previewProc?.kill(); } catch { /* 已結束 */ } };
process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(130); });
process.on('SIGTERM', () => { cleanup(); process.exit(143); });

let browserVersion = null;
for (let i = 0; i < 40; i++) {
  try { browserVersion = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json(); break; } catch { await sleep(150); }
}
if (!browserVersion) { console.error(`Chrome DevTools 未啟動（${CHROME}）`); process.exit(1); }
const { webSocketDebuggerUrl: browserWsUrl } = browserVersion;
if (!browserWsUrl) { console.error('Chrome 未回傳 webSocketDebuggerUrl'); process.exit(1); }

const ws = new WebSocket(browserWsUrl);
await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }); });
let nextId = 0;
const pending = new Map();
const events = [];
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const { res, rej } = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) rej(new Error(m.error.message));
    else res(m.result);
  } else {
    events.push(m);
  }
});
function send(method, params = {}, sessionId) {
  const id = ++nextId;
  const msg = { id, method, params };
  if (sessionId) msg.sessionId = sessionId;
  ws.send(JSON.stringify(msg));
  return new Promise((res, rej) => pending.set(id, { res, rej }));
}

const { targetInfos } = await send('Target.getTargets');
let targetId = targetInfos.find((t) => t.type === 'page')?.targetId;
if (!targetId) ({ targetId } = await send('Target.createTarget', { url: 'about:blank' }));
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
await send('Page.enable', {}, sessionId);
await send('Runtime.enable', {}, sessionId);
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, sessionId);

const runtimeErrors = [];
let loadFired = false;
const pump = setInterval(() => {
  while (events.length) {
    const e = events.shift();
    if (e.method === 'Page.loadEventFired') loadFired = true;
    if (e.method === 'Runtime.exceptionThrown') {
      runtimeErrors.push(e.params.exceptionDetails?.text ?? 'Runtime exception');
    }
    if (e.method === 'Runtime.consoleAPICalled' && e.params.type === 'error') {
      runtimeErrors.push(e.params.args?.map((a) => a.value ?? a.description).join(' ') ?? 'console.error');
    }
  }
}, 25);

async function navigate(url) {
  loadFired = false;
  await send('Page.navigate', { url }, sessionId);
  for (let i = 0; i < 60 && !loadFired; i++) await sleep(50);
  await sleep(650);
}
async function evaluate(expression, awaitPromise = true) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true }, sessionId);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result?.value;
}
async function waitFor(selector, timeout = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (await evaluate(`!!document.querySelector(${JSON.stringify(selector)})`, false)) return true;
    await sleep(100);
  }
  return false;
}
async function waitUntil(expr, timeout = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (await evaluate(expr, true)) return true;
    await sleep(100);
  }
  return false;
}
async function shot(name) {
  if (!SHOT) return;
  const { data } = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
  writeFileSync(join(tmpdir(), `aster-core-e2e-${name}.png`), Buffer.from(data, 'base64'));
}

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const idb = (fn) => evaluate(`(async () => {
  const db = await new Promise((res, rej) => { const r = indexedDB.open('clure'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const put = (store, rows) => new Promise((res, rej) => { const tx = db.transaction(store, 'readwrite'); for (const row of rows) tx.objectStore(store).put(row); tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); });
  const get = (store, key) => new Promise((res, rej) => { const tx = db.transaction(store, 'readonly'); const rq = tx.objectStore(store).get(key); rq.onsuccess = () => res(rq.result); rq.onerror = () => rej(rq.error); });
  const clearAll = (stores) => new Promise((res, rej) => { const tx = db.transaction(stores, 'readwrite'); for (const s of stores) tx.objectStore(s).clear(); tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); });
  const out = await (${fn})(put, get, clearAll);
  db.close(); return out;
})()`, true);

try {
  await navigate(APP + '/');
  const seeded = await idb(`async (put, _get, clearAll) => {
    const now = Date.now();
    const base = { createdAt: now, updatedAt: now };
    await clearAll(['transactions', 'transfers', 'accounts', 'categories']);
    await put('settings', [
      { key: 'onboarded', value: true },
      { key: 'gestureTourDone', value: true },
      { key: 'travelModeProjectId', value: null },
      { key: 'theme', value: 'dark' },
      { key: 'themePalette', value: 'default' },
      { key: 'baseCurrency', value: 'TWD' },
    ]);
    await put('accounts', [
      { ...base, id: 'acc-cash', name: '現金', icon: 'wallet', color: '#E5B869', type: 'cash', currency: 'TWD', initialBalanceMinor: 100000, balanceMinor: 100000, includeInNetWorth: true, isLiability: false, sort: 0, archived: 0 },
    ]);
    await put('categories', [
      { ...base, id: 'exp-food', kind: 'expense', parentId: '', name: '飲食', icon: 'utensils', color: '#E5B869', sort: 0, archived: 0 },
      { ...base, id: 'exp-food-other', kind: 'expense', parentId: 'exp-food', name: '其他', icon: 'circle', color: '#E5B869', sort: 0, archived: 0 },
    ]);
    localStorage.setItem('aster.seenVersion', ${JSON.stringify(VERSION)});
    return 'seeded';
  }`);
  check('初始化核心測試帳戶與分類', seeded === 'seeded', seeded);

  await navigate(APP + '/');
  check('首頁載入且總覽金額為 $0', await waitFor('.home-hero') && (await evaluate(`document.querySelector('.hero-amount')?.textContent?.trim() ?? ''`, false)).includes('$0'));
  await shot('home-initial');

  // 1. 開啟記一筆並輸入 $250 支出
  await evaluate(`document.querySelector('.dynamic-fab')?.click()`, false);
  check('點擊中央＋鈕開啟記一筆', await waitFor('.add-screen'));

  await evaluate(`(() => {
    const keys = [...document.querySelectorAll('.keypad-dock button')];
    for (const ch of ['2', '5', '0']) {
      keys.find((b) => b.textContent?.trim() === ch)?.click();
    }
    const cat = [...document.querySelectorAll('.cat-cell')].find((b) => b.textContent?.includes('飲食'));
    cat?.click();
    const noteEl = document.querySelector('input[aria-label="備註"]');
    if (noteEl) {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(noteEl, 'E2E 牛肉麵');
      noteEl.dispatchEvent(new Event('input', { bubbles: true }));
    }
  })()`, false);
  await sleep(150);
  await evaluate(`(() => {
    const submit = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '完成');
    submit?.click();
  })()`, false);

  const txAdded = await waitUntil(`document.body.innerText.includes('E2E 牛肉麵')`);
  await waitUntil(`document.querySelector('.hero-amount')?.textContent?.includes('$250')`);
  const heroAfterAdd = await evaluate(`document.querySelector('.hero-amount')?.textContent?.trim() ?? ''`, false);
  const accAfterAdd = await idb(`async (_put, get) => (await get('accounts', 'acc-cash'))?.balanceMinor`);
  check('新增支出後首頁顯示該筆且月支出更新為 $250', txAdded && heroAfterAdd.includes('$250'), heroAfterAdd);
  check('新增支出後帳戶餘額正確扣減（1000 → 750）', accAfterAdd === 75000, String(accAfterAdd));
  await shot('after-add');

  // 2. 重新整理後持久化驗證
  await navigate(APP + '/');
  const persisted = await waitUntil(`document.body.innerText.includes('E2E 牛肉麵')`);
  const heroPersisted = await evaluate(`document.querySelector('.hero-amount')?.textContent?.trim() ?? ''`, false);
  check('重新整理頁面後帳目與總覽金額完整保留', persisted && heroPersisted.includes('$250'), heroPersisted);

  // 3. 點擊帳目編輯並刪除，確認餘額還原
  await evaluate(`(() => {
    const rows = [...document.querySelectorAll('.tx-row')];
    const target = rows.find((r) => r.textContent?.includes('E2E 牛肉麵'));
    target?.click();
  })()`, false);
  check('點擊帳目開啟編輯畫面', await waitFor('.add-screen'));

  await evaluate(`document.querySelector('button.add-top-btn.danger[aria-label="刪除"]')?.click()`, false);
  check('跳出刪除二次確認對話框', await waitFor('.dlg-wrap'));
  await evaluate(`(() => {
    const btns = [...document.querySelectorAll('.dlg-wrap button')];
    btns.find((b) => b.textContent?.trim() === '刪除')?.click();
  })()`, false);

  const txRemoved = await waitUntil(`!document.body.innerText.includes('E2E 牛肉麵')`);
  await waitUntil(`document.querySelector('.hero-amount')?.textContent?.includes('$0')`);
  const heroAfterDel = await evaluate(`document.querySelector('.hero-amount')?.textContent?.trim() ?? ''`, false);
  const accAfterDel = await idb(`async (_put, get) => (await get('accounts', 'acc-cash'))?.balanceMinor`);
  check('刪除支出後首頁清空且月支出回到 $0', txRemoved && heroAfterDel.includes('$0'), heroAfterDel);
  check('刪除支出後帳戶餘額正確還原（750 → 1000）', accAfterDel === 100000, String(accAfterDel));

  // 4. 主要分頁導覽檢查
  for (const [route, label] of [['/accounts', '帳戶頁'], ['/plan', '專案預算頁'], ['/reports', '報表頁'], ['/settings', '設定頁']]) {
    await navigate(APP + route);
    const hasPage = await waitFor('.page');
    check(`${label}（${route}）正常渲染`, hasPage);
  }

  check('全程無未捕捉執行期與 Console 錯誤', runtimeErrors.length === 0, runtimeErrors.join('; '));
} finally {
  clearInterval(pump);
  try { ws.close(); } catch { /* ignore */ }
  cleanup();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n結果：${results.length - failed.length} / ${results.length} 通過`);
process.exit(failed.length ? 1 : 0);
