/**
 * 隱私與安全：App 鎖（PIN）、Face ID／Touch ID（WebAuthn）、自動上鎖時間、背景模糊、隱藏金額。
 */
import { Capacitor } from '@capacitor/core';
import { LabelHint } from '@/ui/Hint';
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { biometricAvailable, disableBiometric, disableLock, registerBiometric, setPin, useLock } from '@/services/lock';
import { useSettings } from '@/stores/settings';
import { useUI, ask } from '@/stores/ui';
import { Switch } from '@/ui/controls';
import { CustomSelect } from '@/ui/form';
import { Icon } from '@/ui/Icon';
import { Sheet } from '@/ui/Sheet';
import { Disclosure } from '@/ui/Collapse';
import { PinPad } from '@/app/LockScreen';
import { AUTH_ENABLED } from '@/stores/auth';
import { SessionsSection, TwoFactorSection } from './AccountSecurity';
import { WIPE_AT } from '@/services/lockGuard';

export default function SecurityPage() {
  const navigate = useNavigate();
  const s = useSettings();
  const [bioOK, setBioOK] = useState(false);
  const [pinStep, setPinStep] = useState<null | 'new' | 'confirm'>(null);
  const [first, setFirst] = useState('');
  useEffect(() => { void biometricAvailable().then(setBioOK); }, []);

  const onPin = async (pin: string) => {
    if (pinStep === 'new') { setFirst(pin); setPinStep('confirm'); return; }
    if (pin !== first) { useUI.getState().showSnack({ text: '兩次輸入不一致，請重新設定' }); setPinStep('new'); return; }
    await setPin(pin);
    setPinStep(null);
    useUI.getState().showSnack({ text: 'App 鎖已啟用' });
  };

  return (
    <main className="page">
      <header className="topbar">
        <button className="icon-btn" aria-label="返回" onClick={() => navigate(-1)}><Icon name="chevronL" /></button>
        <h1>隱私與安全</h1>
        <div style={{ width: 44 }} />
      </header>
      <div className="section-title">App 鎖</div>
      <div className="list">
        <div className="field" data-setting-id="security.pin"><span className="label" style={{ flex: 1 }}>啟用 PIN 碼鎖定</span>
          <Switch checked={s.lock.enabled} label="App 鎖" onChange={async (v) => { if (v) setPinStep('new'); else if (await ask('關閉 App 鎖？')) disableLock(); }} />
        </div>
        {s.lock.enabled && (
          <>
            <button className="row" onClick={() => setPinStep('new')}><span className="row-main">變更 PIN 碼</span><Icon name="chevronR" className="row-chev" /></button>
            <div className="field" data-setting-id="security.biometric">{bioOK ? <span className="label" style={{ flex: 1 }}>Face ID／Touch ID</span> : <LabelHint id="sec.bio" label="Face ID／Touch ID" hint={Capacitor.isNativePlatform() ? '此裝置尚未設定 Face ID／Touch ID' : '此裝置或瀏覽器不支援（需 HTTPS）'} />}
              <Switch checked={!!s.lock.webauthn} label="生物辨識" onChange={async (v) => {
                if (!v) { disableBiometric(); return; }
                try { await registerBiometric(); useUI.getState().showSnack({ text: '已啟用生物辨識解鎖' }); }
                catch (e) { useUI.getState().showSnack({ text: `無法啟用：${(e as Error).message}` }); }
              }} />
            </div>
            <div className="field" data-setting-id="security.wipeFails"><span className="label" style={{ flex: 1 }}>PIN 連錯 {WIPE_AT} 次清除本機資料</span>
              <Switch checked={!!s.lock.wipeAfterFails} label="連錯清除" onChange={async (v) => {
                if (v && !await ask(`連續輸錯 ${WIPE_AT} 次 PIN 時，自動登出並刪除這台裝置的本機資料。\n伺服器上有同步的資料不受影響，重新登入就回來；但還沒同步到伺服器的變更會遺失。要開啟嗎？`)) return;
                s.set('lock', { ...s.lock, wipeAfterFails: v });
              }} />
            </div>
            <button className="row accent" onClick={() => useLock.getState().lock()}>立即鎖定</button>
          </>
        )}
      </div>
      {s.lock.enabled && (
        <Disclosure summary="進階安全設定" className="set-details" style={{ marginTop: 8 }} focusIds={['security.timeout']}>
          <div className="list" style={{ marginTop: 8 }}>
            <div className="field" data-setting-id="security.timeout"><span className="label">自動上鎖</span>
              <CustomSelect
                title="自動上鎖"
                value={String(s.lock.autoLockSec)}
                onChange={(val) => s.set('lock', { ...s.lock, autoLockSec: Number(val) })}
                options={[
                  { value: '0', label: '立即' },
                  { value: '30', label: '30 秒後' },
                  { value: '60', label: '1 分鐘後' },
                  { value: '300', label: '5 分鐘後' },
                  { value: '900', label: '15 分鐘後' },
                ]}
              />
            </div>
          </div>
        </Disclosure>
      )}
      {AUTH_ENABLED && <TwoFactorSection />}
      {AUTH_ENABLED && <SessionsSection />}
      <div className="section-title">畫面隱私</div>
      <div className="list">
        <div className="field" data-setting-id="security.hideAmounts"><span className="label" style={{ flex: 1 }}>隱藏所有金額</span><Switch checked={s.hideAmounts} onChange={(v) => s.set('hideAmounts', v)} label="隱藏金額" /></div>
      </div>
      <p className="muted" style={{ fontSize: '0.8rem', margin: '8px' }}>
        PIN 只存在這台裝置，不會同步，每台裝置可各自設定。忘記 PIN，可以在鎖定畫面用登入密碼清除。
      </p>
      <Sheet open={!!pinStep} onClose={() => setPinStep(null)} title={pinStep === 'confirm' ? '再輸入一次' : '設定 6 位數 PIN'}>
        {pinStep && <PinPad key={pinStep} onComplete={(p) => void onPin(p)} />}
      </Sheet>
    </main>
  );
}
