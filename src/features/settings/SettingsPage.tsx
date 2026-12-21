/**
 * 設定（Tab 5）：
 * 整合為 4 大主題集中入口：記帳與分類、自動化與智慧、介面與通知、系統與資料。
 * 主頁面俐落清爽、一目瞭然；性質相近的功能合併於專屬面板內。
 */
import { Capacitor } from '@capacitor/core';
import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/db/schema';
import { clearSampleData, hasSampleData, loadSampleData } from '@/db/seed/sample';
import { CURRENCIES } from '@/domain/money';
import { checkForUpdate } from '@/services/appUpdate';
import { refreshRates } from '@/services/fx';
import { haptic } from '@/services/haptics';
import { useSettings } from '@/stores/settings';
import { useUI, ask, askInput } from '@/stores/ui';
import type { AccentKey, ThemePalette } from '@/db/repo/settings';
import { EmptyState, Segmented, Switch } from '@/ui/controls';
import { buildSettingUrl, searchSettings } from './settingsIndex';
import { CustomSelect } from '@/ui/form';
import { Icon, type IconName } from '@/ui/Icon';
import { Sheet } from '@/ui/Sheet';
import { Disclosure } from '@/ui/Collapse';
import { usePullToRefresh } from '@/ui/PullToRefresh';
import { refreshAsterData } from '@/services/refresh';
import { InfoModal } from '@/ui/Hint';
import { NewMark } from '@/ui/NewMark';
import { openWhatsNew } from '@/features/whatsnew/WhatsNew';
import { AUTH_ENABLED, useAuth } from '@/stores/auth';
import { ChangePasswordForm } from '../auth/AuthPages';
import { setEncryption, syncNow, unlockEncryption, useSync } from '@/services/sync';
import { FONT_SIZES } from '@/app/viewport';
import { api } from '@/services/api';
import { confirmIdentity } from '@/services/identity';
import { wipeLocalData } from '@/services/lockGuard';

const SYNC_TEXT = { off: '未啟用', idle: '已同步', syncing: '同步中…', offline: '離線，恢復連線後自動同步', error: '同步失敗', locked: '需要輸入加密密碼' } as const;

/** 端對端加密：啟用、更換密碼、停用；新裝置輸入密碼解鎖 */
function EncryptionSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { phase, e2ee } = useSync();
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [busy, setBusy] = useState(false);
  const snack = (text: string) => useUI.getState().showSnack({ text });
  const locked = phase === 'locked';
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try { await fn(); setPw(''); setPw2(''); } catch (e) { snack((e as Error).message); } finally { setBusy(false); }
  };
  const valid = pw.length >= 8 && pw === pw2;
  return (
    <Sheet open={open} onClose={onClose} title="端對端加密">
      <div className="card" style={{ fontSize: '0.88rem' }}>
        <p style={{ marginTop: 0 }}>{e2ee?.enabled ? '🔒 已啟用：帳目在這台裝置加密後才上傳，伺服器與管理員都讀不到。' : '啟用後，帳目加密才上傳。'}</p>
        <p className="muted" style={{ marginBottom: 0 }}><b>忘記加密密碼，新裝置就無法取回資料</b>（已登入的裝置仍有完整資料，可停用後重新上傳）。啟用後，推播內容會隱藏金額。</p>
      </div>
      {locked ? (
        <>
          <div className="list">
            <div className="field"><label htmlFor="e2-pw">加密密碼</label><input id="e2-pw" type="password" autoComplete="off" value={pw} onChange={(e) => setPw(e.target.value)} /></div>
          </div>
          <button className="btn" disabled={busy || !pw} onClick={() => void run(async () => {
            if (await unlockEncryption(pw)) { snack('已解鎖，開始同步'); onClose(); } else snack('加密密碼不正確');
          })}>{busy ? '驗證中…' : '解鎖'}</button>
        </>
      ) : (
        <>
          <div className="section-title">{e2ee?.enabled ? '更換加密密碼' : '設定加密密碼'}</div>
          <div className="list">
            <div className="field"><label htmlFor="e2-new">加密密碼</label><input id="e2-new" type="password" autoComplete="new-password" placeholder="至少 8 個字元" value={pw} onChange={(e) => setPw(e.target.value)} /></div>
            <div className="field"><label htmlFor="e2-new2">再輸入一次</label><input id="e2-new2" type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} /></div>
          </div>
          {pw2 && pw !== pw2 && <p className="muted" style={{ margin: '0 8px 8px', color: 'var(--danger)' }}>兩次輸入不一致</p>}
          <button className="btn" disabled={busy || !valid} onClick={() => void run(async () => {
            if (!await ask(e2ee?.enabled ? '更換後，其他裝置需要輸入新的加密密碼才能繼續同步。確定？' : '啟用後，其他裝置需要輸入這個加密密碼才能同步。確定啟用？')) return;
            await setEncryption(pw);
            snack(e2ee?.enabled ? '已更換加密密碼' : '已啟用端對端加密，資料已重新加密上傳');
            onClose();
          })}>{busy ? '加密並上傳中…' : e2ee?.enabled ? '更換密碼並重新加密' : '啟用端對端加密'}</button>
          {e2ee?.enabled && (
            <button className="btn danger" style={{ marginTop: 8 }} disabled={busy} onClick={() => void run(async () => {
              if (!await ask('停用後，資料會以明文重新上傳到伺服器。確定停用？')) return;
              await setEncryption(null);
              snack('已停用端對端加密');
              onClose();
            })}>停用加密</button>
          )}
        </>
      )}
    </Sheet>
  );
}

/** 跨裝置同步狀態：最後同步時間、待上傳筆數、立即同步 */
function SyncRow() {
  const { phase, lastSyncAt, pending, error, oversizedItems } = useSync();
  const when = lastSyncAt ? new Date(lastSyncAt).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) : '';
  const oversizedText = oversizedItems?.length ? ` · ${oversizedItems.length} 筆過大待重試` : '';
  const sub = phase === 'error' ? error : `${SYNC_TEXT[phase]}${phase === 'idle' && when ? `（${when}）` : ''}${pending > 0 && phase !== 'syncing' ? ` · ${pending} 筆待上傳` : ''}${oversizedText}`;
  return (
    <button className="row" onClick={() => void syncNow()} disabled={phase === 'syncing'}>
      <span className={`sync-dot ${phase}`} aria-hidden="true" />
      <div className="row-main">
        <div className="row-title">跨裝置同步</div>
        <div className="row-sub">{sub}</div>
      </div>
      <span className="accent" style={{ fontSize: '0.85rem' }}>{phase === 'syncing' ? '' : '立即同步'}</span>
    </button>
  );
}

export const ACCENTS: { key: AccentKey; name: string; color: string }[] = [
  { key: 'cyan', name: '青藍', color: '#22D3EE' },
  { key: 'blue', name: '海藍', color: '#0A84FF' },
  { key: 'indigo', name: '靛紫', color: '#5E5CE6' },
  { key: 'purple', name: '薰衣草', color: '#BF5AF2' },
  { key: 'pink', name: '莓果', color: '#FF375F' },
  { key: 'orange', name: '琥珀', color: '#FF9F0A' },
  { key: 'green', name: '薄荷', color: '#30D158' },
  { key: 'gold', name: '金', color: '#FFD60A' },
];

export const PALETTES: { key: ThemePalette; name: string; desc: string; preview: [string, string, string] }[] = [
  { key: 'obsidian', name: '黑曜香檳金', desc: '純粹黑曜，香檳鎏金', preview: ['#0b0c0f', '#15161b', '#e7bd87'] },
  { key: 'default', name: '經典灰階', desc: '自由搭配點綴色', preview: ['#f2f2f7', '#ffffff', '#0fb5d4'] },
  { key: 'graphite', name: '石墨冰藍', desc: '中性石墨，清冷冰藍', preview: ['#131518', '#1c1f23', '#a1cce5'] },
  { key: 'jade', name: '霧白墨綠', desc: '清透霧白，沉穩墨綠', preview: ['#f1f4f1', '#ffffff', '#346c53'] },
];

/** 設定列：左側單色圖示 + 標題 (+ ⓘ 浮窗) + 右側狀態/控制項 */
function Row({ label, children, onClick, sub, hint, icon, danger, newSince, settingId }: {
  label: string; children?: React.ReactNode; onClick?: () => void; sub?: string; hint?: React.ReactNode; icon?: IconName; danger?: boolean; newSince?: string; settingId?: string;
}) {
  const [infoOpen, setInfoOpen] = useState(false);
  const Tag = onClick ? 'button' : 'div';
  return (
    <>
      <Tag className={`row${icon ? ' with-icon' : ''}`} data-setting-id={settingId} onClick={onClick}>
        {icon && <span className="set-tile" style={danger ? { ['--c' as string]: 'var(--danger)' } : undefined} aria-hidden="true"><Icon name={icon} size={18} /></span>}
        <div className="row-main">
          <div className="row-title" style={danger ? { color: 'var(--danger)' } : undefined}>
            {newSince && <NewMark since={newSince} className="new-before" />}
            <span>{label}</span>
            {hint && (
              <button
                type="button"
                className="hint-btn"
                aria-label={`${label}說明`}
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setInfoOpen(true);
                }}
              >
                <Icon name="info" />
              </button>
            )}
          </div>
          {sub && <div className="row-sub" style={{ whiteSpace: 'normal' }}>{sub}</div>}
        </div>
        {children}
        {onClick && !danger && <Icon name="chevronR" className="row-chev" />}
      </Tag>
      {infoOpen && hint && <InfoModal title={label} content={hint} onClose={() => setInfoOpen(false)} />}
    </>
  );
}

function Group({ id, title, children }: { id?: string; title?: string; children: React.ReactNode }) {
  return (
    <section className="set-group" id={id}>
      {title && <div className="section-title">{title}</div>}
      <div className="list">{children}</div>
    </section>
  );
}

/** 面板內跳轉子頁面：先關閉抽屜並給予 120ms 離場，避免跳頁快照殘留導致返回時抽屜卡頓停留 */
function useHubNav(onClose: () => void) {
  const navigate = useNavigate();
  return (to: string) => {
    onClose();
    window.setTimeout(() => navigate(to), 120);
  };
}

/** 主題：深淺色、主題色、文字大小、收支顏色、首頁快覽配置 */
function AppearanceSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const s = useSettings();
  const navTo = useHubNav(onClose);
  return (
    <Sheet open={open} onClose={onClose} title="主題">
      <div className="list">
        <div className="row set-stack" data-setting-id="look.theme">
          <Segmented value={s.theme} onChange={(v) => s.set('theme', v)} ariaLabel="深淺色"
            options={[{ value: 'system', label: '跟隨系統' }, { value: 'light', label: '淺色' }, { value: 'dark', label: '深色' }]} />
        </div>
        <div className="row set-stack" data-setting-id="look.fontSize">
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div className="row-main">
              <div className="row-title">文字大小</div>
              <div className="row-sub" style={{ whiteSpace: 'normal' }}>{s.fontSize === 'system' ? '跟隨 iPhone 的文字大小設定' : '只套用在這台裝置'}</div>
            </div>
            <Switch checked={s.fontSize === 'system'} label="跟隨系統文字大小"
              onChange={(v) => s.set('fontSize', v ? 'system' : FONT_SIZES[1].px)} />
          </div>
          <div className="font-preview" aria-hidden="true">
            <span>午餐・便當</span><span className="num">$120</span>
          </div>
        </div>
        <Row settingId="look.upColor" label="股票漲跌顏色" sub="套用於投資持倉、個股走勢與損益">
          <div className="settings-seg-sm">
            <Segmented value={s.upColor} onChange={(v) => s.set('upColor', v)} ariaLabel="股票漲跌顏色"
              options={[
                { value: 'red', label: <span style={{ color: 'var(--up-red)' }}>紅漲綠跌</span> },
                { value: 'green', label: <span style={{ color: 'var(--down-green)' }}>綠漲紅跌</span> },
              ]} />
          </div>
        </Row>
        <Row settingId="look.widgets" icon="grip" label="首頁快覽配置" onClick={() => navTo('/settings/widgets')} />
      </div>
      <Disclosure summary="進階外觀設定" className="set-details" style={{ marginTop: 10 }} focusIds={['look.fontSize', 'look.cashflowColor']}>
        <div className="list" style={{ marginTop: 8 }}>
          <div className="row set-stack">
            <div className="row-main">
              <div className="row-title">手動調整字級</div>
              <div className="row-sub">選擇後將覆蓋「跟隨系統」文字大小</div>
            </div>
            <Segmented value={s.fontSize === 'system' ? FONT_SIZES[1].px : s.fontSize} onChange={(v) => s.set('fontSize', v)} ariaLabel="文字大小"
              options={FONT_SIZES.map((f) => ({ value: f.px, label: f.label }))} />
          </div>
          <Row
            settingId="look.cashflowColor"
            label="收支跟隨漲跌色"
            sub={s.cashflowFollowUpDown ? '收支與資產／負債同步套用上方漲跌色' : '預設收入綠、支出紅，與股票漲跌色分開'}
          >
            <Switch
              checked={!!s.cashflowFollowUpDown}
              onChange={(v) => s.set('cashflowFollowUpDown', v)}
              label="收支跟隨漲跌色"
            />
          </Row>
        </div>
      </Disclosure>
    </Sheet>
  );
}

/** 記帳格式與幣別：主幣別、記帳月起算、一週起始、小數位數、千分位、匯率更新 */
function PrefsSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const s = useSettings();
  const navigate = useNavigate();
  const navTo = useHubNav(onClose);
  const fxAt = useLiveQuery(async () => (await db.meta.get('fxUpdatedAt'))?.value as number | undefined, []);
  return (
    <Sheet open={open} onClose={onClose} title="記帳格式與幣別">
      <div className="list">
        <div className="field" data-setting-id="prefs.baseCurrency">
          <label htmlFor="s-base">主幣別</label>
          <CustomSelect
            id="s-base"
            title="主幣別"
            value={s.baseCurrency}
            onChange={(val) => {
              s.set('baseCurrency', val);
              useUI.getState().showSnack({ text: '已變更主幣別，建議重算舊帳目的換算金額', actionLabel: '前往', onAction: () => navigate('/settings/health'), duration: 6000 });
              void refreshRates(val).catch(() => undefined);
            }}
            options={Object.values(CURRENCIES).map((c) => ({ value: c.code, label: `${c.code} ${c.name}` }))}
          />
        </div>
        <div className="field" data-setting-id="prefs.continuousAdd">
          <span className="label" style={{ flex: 1 }}>連續記帳（再記一筆）</span>
          <Switch checked={s.continuousAdd} onChange={(v) => s.set('continuousAdd', v)} label="連續記帳（再記一筆）" />
        </div>
        <Row settingId="prefs.fx" icon="globe" label="幣別與即時匯率" onClick={() => navTo('/settings/fx')}
          sub={fxAt ? `上次更新 ${new Date(fxAt).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}` : undefined} />
      </div>
      <Disclosure summary="進階顯示設定" className="set-details" style={{ marginTop: 10 }} focusIds={['prefs.monthStartDay', 'prefs.weekStart', 'prefs.decimals']}>
        <div className="list" style={{ marginTop: 8 }}>
          <div className="field" data-setting-id="prefs.monthStartDay">
            <label htmlFor="s-msd">記帳月起算</label>
            <CustomSelect
              id="s-msd"
              title="記帳月起算"
              value={String(s.monthStartDay)}
              onChange={(val) => s.set('monthStartDay', Number(val))}
              options={[
                ...Array.from({ length: 28 }, (_, i) => ({ value: String(i + 1), label: `每月 ${i + 1} 日` })),
                { value: '31', label: '每月最後一天' },
              ]}
            />
          </div>
          <div className="field" data-setting-id="prefs.weekStart">
            <label htmlFor="s-ws">一週起始</label>
            <CustomSelect
              id="s-ws"
              title="一週起始"
              value={String(s.weekStart)}
              onChange={(val) => s.set('weekStart', Number(val) as 0 | 1)}
              options={[
                { value: '0', label: '週日' },
                { value: '1', label: '週一' },
              ]}
            />
          </div>
          <div className="field" data-setting-id="prefs.decimals">
            <label htmlFor="s-dec">小數位數</label>
            <CustomSelect
              id="s-dec"
              title="小數位數"
              value={String(s.decimals)}
              onChange={(val) => s.set('decimals', val === 'auto' ? 'auto' : (Number(val) as 0 | 1 | 2))}
              options={[
                { value: 'auto', label: '自動（有零頭才顯示）' },
                { value: '0', label: '0 位' },
                { value: '1', label: '1 位' },
                { value: '2', label: '2 位' },
              ]}
            />
          </div>
        </div>
      </Disclosure>
    </Sheet>
  );
}

/** 分類規則集合面板 */
function TaxonomyHubSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const navTo = useHubNav(onClose);
  return (
    <Sheet open={open} onClose={onClose} title="分類規則">
      <div className="list">
        <Row icon="tags" label="支出／收入分類" onClick={() => navTo('/settings/categories')} />
        <Row icon="tag" label="標籤管理" onClick={() => navTo('/settings/tags')} />
        <Row icon="filter" label="自動分類規則" hint="依消費備註關鍵字或商家名稱，在記帳或匯入時自動帶入指定分類與標籤。" onClick={() => navTo('/settings/rules')} />
        <Row icon="pin" label="常用項目（釘選）" onClick={() => navTo('/settings/pinned')} />
      </div>
    </Sheet>
  );
}

/** 自動記帳集合面板 */
function AutoRecordHubSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const navTo = useHubNav(onClose);
  return (
    <Sheet open={open} onClose={onClose} title="自動記帳">
      <div className="list">
        <Row icon="zap" label="自動記帳捷徑" hint="設定 iPhone 捷徑（銀行 App、LINE Pay、街口、訊息通知與 Apple Pay）與 Email 自動轉寄。" onClick={() => navTo('/settings/shortcuts')} />
        <Row icon="receipt" label="電子發票載具" hint="管理手機條碼載具，支援 QR 掃描、載具明細匯入、自動對獎（含雲端專屬獎）與一鍵匯入記帳。" onClick={() => navTo('/settings/invoice')} />
        <Row icon="check" label="帳單對帳匯入" onClick={() => navTo('/settings/import?mode=reconcile')} />
      </div>
    </Sheet>
  );
}

/** Cilo 集合面板 */
function AiHubSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const navTo = useHubNav(onClose);
  return (
    <Sheet open={open} onClose={onClose} title="Cilo">
      <div className="list">
        {AUTH_ENABLED && (
          <Row icon="ai" label="Cilo設定" onClick={() => navTo('/settings/ai')} />
        )}
        <Row icon="slidersHorizontal" label="異常提醒" onClick={() => navTo('/ai')} />
      </div>
    </Sheet>
  );
}

/** 安全與隱私集合面板 */
function SecurityHubSheet({ open, onClose, onOpenEnc, onOpenPw }: { open: boolean; onClose: () => void; onOpenEnc: () => void; onOpenPw: () => void }) {
  const s = useSettings();
  const auth = useAuth();
  const navTo = useHubNav(onClose);
  const syncPhase = useSync((x) => x.phase);
  const syncE2ee = useSync((x) => x.e2ee);
  return (
    <Sheet open={open} onClose={onClose} title="安全與隱私">
      <div className="list">
        <Row icon="shieldCheck" label="端對端加密" hint="資料在你的裝置加密後才同步至伺服器。即使伺服器或資料庫遭竊，任何人都無法解密你的帳目。" onClick={() => { onClose(); onOpenEnc(); }}>
          <span className="row-value muted" style={{ fontSize: '0.85rem' }}>{syncPhase === 'locked' ? '⚠️ 需要解鎖' : syncE2ee?.enabled ? '已啟用' : '未啟用'}</span>
        </Row>
        <Row icon="lock" label="App 鎖與隱私" hint="設定 4 位數 PIN 碼、啟用 Face ID / Touch ID 生物辨識解鎖，以及在多工切換時自動模糊隱藏金額。" onClick={() => navTo('/settings/security')}>
          <span className="row-value muted" style={{ fontSize: '0.85rem' }}>{s.lock.enabled ? '已啟用' : '未啟用'}</span>
        </Row>
        <Row icon="edit" label="變更登入密碼" onClick={() => { onClose(); onOpenPw(); }} />
        {auth.user?.role === 'admin' && (
          <Row icon="users" label="資安後台" onClick={() => navTo('/admin')} />
        )}
      </div>
    </Sheet>
  );
}

/** 資料備份集合面板 */
function DataHubSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const navTo = useHubNav(onClose);
  const sample = useLiveQuery(() => hasSampleData(), []);
  const [busy, setBusy] = useState('');
  const snack = (text: string) => useUI.getState().showSnack({ text });
  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    try { await fn(); } catch (e) { snack(`失敗：${(e as Error).message}`); } finally { setBusy(''); }
  };
  return (
    <Sheet open={open} onClose={onClose} title="資料備份">
      <div className="list">
        <Row icon="database" label="備份、匯入與匯出" onClick={() => navTo('/settings/backup')} />
        <Row icon="check" label="資料健康檢查" onClick={() => navTo('/settings/health')} />
        {sample ? (
          <Row icon="sparkles" label="清除範例資料">
            <button className="btn small danger" disabled={busy === 'sample'} onClick={() => run('sample', async () => {
              const n = await clearSampleData();
              snack(`已清除 ${n} 筆範例資料`);
            })}>清除</button>
          </Row>
        ) : (
          <Row icon="sparkles" label="載入示範資料">
            <button className="btn small tinted" disabled={busy === 'sample'} onClick={() => run('sample', async () => {
              await loadSampleData();
              snack('已載入示範資料');
            })}>{busy === 'sample' ? '載入中…' : '載入'}</button>
          </Row>
        )}
      </div>
    </Sheet>
  );
}

/** 關於 Aster 集合面板 */
function AboutHubSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const s = useSettings();
  const navTo = useHubNav(onClose);
  const [checking, setChecking] = useState(false);
  const snack = (text: string) => useUI.getState().showSnack({ text });
  return (
    <Sheet open={open} onClose={onClose} title="關於 Aster">
      <div className="list">
        <Row icon="info" label="版本">
          <span className="row-value muted" style={{ fontSize: '0.85rem', marginRight: Capacitor.isNativePlatform() ? 0 : 8 }}>v{__APP_VERSION__}</span>
          {!Capacitor.isNativePlatform() && (
            <button className="pill" disabled={checking} onClick={async () => {
              setChecking(true);
              try {
                const r = await checkForUpdate();
                if (r === 'reloading') snack('找到新版本，正在更新…');
                else if (r === 'latest') snack('已經是最新版本 ✓');
                else location.reload();
              } catch { snack('無法連線到伺服器，請稍後再試'); } finally { setChecking(false); }
            }}>{checking ? '檢查中…' : '檢查更新'}</button>
          )}
        </Row>
        <Row icon="sparkles" label="版本更新重點" onClick={() => { onClose(); openWhatsNew(); }} />
        <Row icon="compass" label="重新執行首次引導" onClick={() => navTo('/onboarding?replay=1')} />
        <Row icon="sparkles" label="重看手勢教學" onClick={() => { s.set('gestureTourDone', false); navTo('/'); }} />
        <Row icon="lock" label="隱私權政策" onClick={() => navTo('/privacy')} />
        <Row icon="note" label="服務條款與授權" onClick={() => navTo('/terms')} />
        <Disclosure summary="資料隱私與開源授權說明" className="set-details" style={{ margin: '8px 4px 4px' }}>
          <p>記帳資料存在本機，並同步到你的伺服器，各裝置看到同一份；未啟用端對端加密時，伺服器上是明文。收據照片只留在拍照的裝置，App 鎖 PIN 與通知設定不同步。匯率與股價查詢只送出幣別或股票代號。</p>
          <p style={{ marginTop: 6 }}>圖示集源自 Lucide Icons，採 ISC 開源授權（相容 MIT、可商用）。</p>
        </Disclosure>
      </div>
    </Sheet>
  );
}

export default function SettingsPage() {
  const navigate = useNavigate();
  const s = useSettings();
  const auth = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const [query, setQuery] = useState('');
  const [hasSearched, setHasSearched] = useState(false);
  const [pwOpen, setPwOpen] = useState(false);
  const [encOpen, setEncOpen] = useState(false);
  const [lookOpen, setLookOpen] = useState(false);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [catOpen, setCatOpen] = useState(false);
  const [autoOpen, setAutoOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [secOpen, setSecOpen] = useState(false);
  const [dataOpen, setDataOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);

  const sheetParam = searchParams.get('sheet');
  useEffect(() => {
    if (!sheetParam) return;
    setCatOpen(sheetParam === 'cat');
    setPrefsOpen(sheetParam === 'prefs');
    setAutoOpen(sheetParam === 'auto');
    setAiOpen(sheetParam === 'ai');
    setLookOpen(sheetParam === 'look');
    setSecOpen(sheetParam === 'sec');
    setDataOpen(sheetParam === 'data');
    setAboutOpen(sheetParam === 'about');
    setPwOpen(sheetParam === 'pw');
    setEncOpen(sheetParam === 'enc');
  }, [sheetParam]);

  const closeSheet = (setter: (v: boolean) => void) => () => {
    setter(false);
    if (searchParams.has('sheet') || searchParams.has('focus')) {
      const next = new URLSearchParams(searchParams);
      next.delete('sheet');
      next.delete('focus');
      setSearchParams(next, { replace: true });
    }
  };

  const searchMode = query.trim().length > 0;
  const searchResults = useMemo(
    () => (searchMode ? searchSettings(query, { authEnabled: AUTH_ENABLED }) : []),
    [query, searchMode],
  );
  const handleQueryChange = (next: string) => {
    if (next.trim() && !hasSearched) setHasSearched(true);
    setQuery(next);
  };

  // 下拉刷新（Pull-to-Refresh）：共用 hook
  const { armed, refreshing, result, indicatorRef, bind: ptrBind } = usePullToRefresh(() => refreshAsterData(s.baseCurrency));

  const account = AUTH_ENABLED && auth.user;
  const travelProjects = useLiveQuery(() =>
    db.projects.filter((p) => p.status === 'active' && !!p.isTravel).toArray()
  , []) ?? [];

  /** 刪除帳號：伺服器上的帳號與全部同步資料永久刪除，這台裝置的本機資料一併清除 */
  const deleteAccount = async () => {
    if (!await ask('刪除帳號？伺服器上的帳號與所有同步的資料會永久刪除，這台裝置的資料也會清除，無法復原。', { confirmText: '繼續' })) return;
    const ok = await confirmIdentity((body) => api('/auth/account', { method: 'DELETE', body }), { title: '輸入密碼，確認刪除帳號', confirmText: '刪除帳號', danger: true });
    if (ok) await wipeLocalData();
  };

  return (
    <main className="page settings-page" {...ptrBind}>
      {/* 下拉刷新指示器（浮動膠囊，零佈局重繪硬體加速） */}
      <div
        ref={indicatorRef}
        className={`ptr-indicator${refreshing ? ' refreshing' : armed ? ' armed' : ''}`}
        aria-live="polite"
      >
        <span className="ptr-pill">
          {!result && <span className="ptr-spinner" aria-hidden="true" />}
          <span>{result?.message ?? (refreshing ? '同步更新中…' : armed ? '放開立即同步' : '下拉同步')}</span>
        </span>
      </div>

      <h1 className="large-title" style={{ marginTop: 12 }}>設定</h1>

      <div className="settings-search-box">
        <Icon name="search" size={16} className="muted settings-search-icon" />
        <input
          type="search"
          value={query}
          onChange={(e) => handleQueryChange(e.target.value)}
          placeholder="搜尋設定（指紋、通知、備份、深淺色…）"
          aria-label="搜尋設定"
        />
        <button
          type="button"
          className="settings-search-clear"
          data-visible={query ? 'true' : 'false'}
          aria-label="清除搜尋"
          aria-hidden={!query}
          tabIndex={query ? 0 : -1}
          disabled={!query}
          onClick={() => handleQueryChange('')}
        >
          <Icon name="close" size={14} />
        </button>
      </div>

      {searchMode ? (
        <div key="search" className="settings-search-panel">
          {searchResults.length === 0 ? (
            <div key="empty" className="settings-search-empty">
              <EmptyState emoji="🔎" title="找不到相關設定" text="試試其他關鍵字，例如：指紋、通知、備份、深色、載具。" />
            </div>
          ) : (
            <div key="results" className="settings-search-results">
              <div className="settings-search-count" role="status" aria-live="polite">
                找到 {searchResults.length} 項設定
              </div>
              <div className="list">
                {searchResults.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className="row settings-search-row"
                    onClick={() => {
                      handleQueryChange('');
                      navigate(buildSettingUrl(item));
                    }}
                  >
                    <span aria-hidden="true"><Icon name="slidersHorizontal" size={16} /></span>
                    <span className="row-main">
                      <span className="row-title">{item.label}</span>
                      <span className="row-sub">{item.page}</span>
                    </span>
                    <Icon name="chevronR" className="row-chev" />
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : (
      <div key="browse" className={hasSearched ? 'settings-browse-panel' : undefined}>

      {account && auth.user && (
        <>
          <div className="set-profile">
            <span className="cat-icon lg" aria-hidden="true">{auth.user.username.slice(0, 1).toUpperCase()}</span>
            <div className="row-main">
              <div className="row-title">{auth.user.username}{auth.user.role === 'admin' && <span className="chip" style={{ marginLeft: 6 }}>管理員</span>}</div>
              <div className="row-sub">{auth.user.email}{auth.status === 'offline' ? ' · 離線模式' : ''}</div>
            </div>
          </div>
          <Group>
            <SyncRow />
          </Group>
        </>
      )}

      {/* 運作模式切換（僅在有進行中的旅遊專案時顯示） */}
      {travelProjects.length > 0 && (
        <>
          <div className="section-title">運作模式</div>
          <div style={{ marginBottom: 12 }}>
            <Segmented
              value={s.travelModeProjectId ? 'travel' : 'normal'}
              onChange={(v) => {
                haptic('selection');
                if (v === 'normal') {
                  s.set('travelModeProjectId', null);
                } else {
                  const target = travelProjects.find((p) => p.id === s.travelModeProjectId) ?? travelProjects[0];
                  s.set('travelModeProjectId', target.id);
                }
              }}
              ariaLabel="運作模式"
              options={[
                { value: 'normal', label: '一般模式' },
                {
                  value: 'travel',
                  label: travelProjects.length === 1
                    ? `旅遊模式（${travelProjects[0].name}）`
                    : '旅遊模式',
                },
              ]}
            />
            {travelProjects.length > 1 && s.travelModeProjectId && (
              <div style={{ marginTop: 8 }}>
                <CustomSelect
                  className="input"
                  title="旅遊專案"
                  value={s.travelModeProjectId}
                  onChange={(val) => {
                    haptic('selection');
                    s.set('travelModeProjectId', val);
                  }}
                  options={travelProjects.map((p) => ({ value: p.id, label: p.name }))}
                />
              </div>
            )}
            {s.travelModeProjectId && (
              <div className="row-sub row-sub-wrap" style={{ marginTop: 6, paddingLeft: 4 }}>
                目前處於「{travelProjects.find((p) => p.id === s.travelModeProjectId)?.name ?? ''}」旅遊模式，首頁與報表已切換為旅行專屬版面。
              </div>
            )}
          </div>
        </>
      )}

      {/* 1. 記帳核心 */}
      <Group title="記帳與分類">
        <Row icon="tags" label="分類規則" onClick={() => setCatOpen(true)} />
        <Row icon="slidersHorizontal" label="記帳格式與幣別" onClick={() => setPrefsOpen(true)}>
          <span className="row-value row-value-muted">{s.baseCurrency} · 每月 {s.monthStartDay === 31 ? '月底' : `${s.monthStartDay}日`}</span>
        </Row>
      </Group>

      {/* 2. 智慧與自動化 */}
      <Group title="自動化與智慧">
        <Row icon="receipt" label="自動記帳" onClick={() => setAutoOpen(true)} />
        <Row icon="ai" label="Cilo" onClick={() => setAiOpen(true)} />
      </Group>

      {/* 3. 介面與通知 */}
      <Group title="介面與通知">
        <Row icon="palette" label="主題" onClick={() => setLookOpen(true)}>
          <span className="row-value row-value-muted">{s.theme === 'system' ? '跟隨系統' : s.theme === 'dark' ? '深色' : '淺色'}</span>
        </Row>
        <Row icon="bell" label="通知與提醒" onClick={() => navigate('/settings/notifications')} />
      </Group>

      {/* 4. 系統與資料 */}
      <Group title="系統與資料">
        {account && (
          <Row icon="shieldCheck" label="安全與隱私" onClick={() => setSecOpen(true)} />
        )}
        <Row icon="database" label="資料備份" onClick={() => setDataOpen(true)} />
        <Row icon="info" label="關於 Aster" onClick={() => setAboutOpen(true)}>
          <span className="row-value row-value-muted">v{__APP_VERSION__}</span>
        </Row>
      </Group>

      {/* 危險操作區 */}
      <Group id="danger">
        {account && (
          <Row
            danger
            label="登出"
            onClick={async () => {
              const pending = await db.sync_outbox.count().catch(() => 0);
              const msg = pending > 0
                ? `目前尚有 ${pending} 筆資料待同步，登出前會嘗試上傳；若失敗可能導致未同步資料遺失，確定要登出嗎？`
                : '確定登出？已同步的帳目可在任何裝置重新登入後繼續使用。';
              if (!(await ask(msg))) return;
              try {
                await auth.logout(false);
              } catch (err) {
                const detail = err instanceof Error ? err.message : '仍有未同步資料';
                if (await ask(`${detail}，仍要強制登出嗎？（未上傳的變更將不會同步到伺服器）`)) {
                  await auth.logout(true);
                }
              }
            }}
          />
        )}
        <Disclosure summary="進階危險操作" className="settings-danger-fold">
          {account && <Row danger label="刪除帳號" sub="刪除伺服器上的帳號與全部資料" onClick={() => void deleteAccount()} />}
          <Row danger label="清除所有資料" sub="刪除此裝置上的全部資料，無法復原" onClick={async () => {
            if (!await ask('確定要刪除所有資料？此動作無法復原。')) return;
            if (await askInput({ title: '輸入「刪除」確認', placeholder: '刪除', confirmText: '清除', danger: true }) !== '刪除') return;
            await wipeLocalData({ logout: !!account, redirect: AUTH_ENABLED ? '/login' : '/' });
          }} />
        </Disclosure>
      </Group>

      <p className="disclaimer">2026.02.03 · Qiyen 著</p>
      </div>
      )}

      {/* 集合面板 Sheet */}
      <TaxonomyHubSheet open={catOpen} onClose={closeSheet(setCatOpen)} />
      <AutoRecordHubSheet open={autoOpen} onClose={closeSheet(setAutoOpen)} />
      <AiHubSheet open={aiOpen} onClose={closeSheet(setAiOpen)} />
      <AppearanceSheet open={lookOpen} onClose={closeSheet(setLookOpen)} />
      <PrefsSheet open={prefsOpen} onClose={closeSheet(setPrefsOpen)} />
      <SecurityHubSheet
        open={secOpen}
        onClose={closeSheet(setSecOpen)}
        onOpenEnc={() => setEncOpen(true)}
        onOpenPw={() => setPwOpen(true)}
      />
      <DataHubSheet open={dataOpen} onClose={closeSheet(setDataOpen)} />
      <AboutHubSheet open={aboutOpen} onClose={closeSheet(setAboutOpen)} />

      {/* 細部彈窗 */}
      <EncryptionSheet open={encOpen} onClose={closeSheet(setEncOpen)} />
      <Sheet open={pwOpen} onClose={closeSheet(setPwOpen)} title="變更密碼">
        {pwOpen && <ChangePasswordForm onDone={() => { closeSheet(setPwOpen)(); useUI.getState().showSnack({ text: '密碼已變更，其他裝置已登出' }); }} />}
      </Sheet>
    </main>
  );
}
