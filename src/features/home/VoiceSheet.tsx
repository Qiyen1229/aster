/**
 * 語音記帳彈窗（導覽列中間的按鈕長按開啟）。
 * - 長按：按住說話、放開就完成並直接入帳（見 services/voice.ts 的 releaseVoice）
 * - 也可以不長按：在彈窗裡按麥克風開始／暫停，打勾入帳；鍵盤按鈕改用打字修正
 * - 說話時是半透明漸層絲帶的波浪＋飄動的光點，隨語音辨識的回報起伏
 * - 文字框下方即時顯示「將會記成」什麼；解析規則和「一句話記帳」完全相同
 */
import { useEffect, useId, useRef, useState } from 'react';
import { useAccounts, useCategories } from '@/app/hooks';
import { formatMoney, toMinor } from '@/domain/money';
import { shortDate } from '@/domain/nlp';
import { todayKey } from '@/domain/period';
import { draftsFromText, type ResolvedDraft } from '@/services/quickentry';
import { closeVoice, setVoiceText, startListening, stopListening, submitVoice, transcribeCurrentRecording, useVoice, voiceLevel, voiceSupported } from '@/services/voice';
import { CatIcon, Icon } from '@/ui/Icon';
import { Sheet } from '@/ui/Sheet';

function formatDuration(totalSec: number): string {
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

interface LiquidGlassMicProps {
  listening: boolean;
  hold: boolean;
  prompt: boolean;
  busy: boolean;
  disabled: boolean;
  onClick: () => void;
}

const SPRING_RESPONSE = 0.45;
const SPRING_DAMPING_FRACTION = 0.55;
const SPRING_OMEGA = (2 * Math.PI) / SPRING_RESPONSE;
const SPRING_STIFFNESS = SPRING_OMEGA * SPRING_OMEGA;
const SPRING_DAMPING = 2 * SPRING_DAMPING_FRACTION * SPRING_OMEGA;

/**
 * 液態玻璃錄音膠囊：
 * - 玻璃折射底層（shell / refract / sheen）與銳利前景層（mic / mm:ss）完全分離，避免文字與數字被 SVG filter 扭曲
 * - 使用 rAF 阻尼彈簧（response 0.45 / dampingFraction 0.55）驅動 GPU-composited transform 與光暈
 */
function LiquidGlassMic({ listening, hold, prompt, busy, disabled, onClick }: LiquidGlassMicProps) {
  const filterId = `lg-voice-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const [elapsedSec, setElapsedSec] = useState(0);
  const [reducedMotion, setReducedMotion] = useState(() =>
    typeof window !== 'undefined' ? (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false) : false,
  );

  const shellRef = useRef<HTMLSpanElement>(null);
  const glowRef = useRef<HTMLSpanElement>(null);
  const sheenRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const mq = typeof window !== 'undefined' ? window.matchMedia?.('(prefers-reduced-motion: reduce)') : undefined;
    if (!mq) return;
    setReducedMotion(mq.matches);
    const onChange = (e: MediaQueryListEvent) => setReducedMotion(e.matches);
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, []);

  useEffect(() => {
    if (!listening) {
      setElapsedSec(0);
      return;
    }
    const startedAt = Date.now();
    setElapsedSec(0);
    const id = window.setInterval(() => {
      const s = Math.floor((Date.now() - startedAt) / 1000);
      setElapsedSec((prev) => (prev === s ? prev : s));
    }, 250);
    return () => window.clearInterval(id);
  }, [listening]);

  useEffect(() => {
    if (reducedMotion) {
      if (shellRef.current) shellRef.current.style.transform = '';
      if (sheenRef.current) sheenRef.current.style.transform = '';
      if (glowRef.current) {
        glowRef.current.style.transform = '';
        glowRef.current.style.opacity = '';
      }
      return;
    }

    let raf = 0;
    let sx = 1;
    let vsx = 0;
    let sy = 1;
    let vsy = 0;
    let glow = listening ? 0.5 : prompt ? 0.55 : 0.25;
    let vglow = 0;
    let phase = 0;
    let last = performance.now();

    const step = (now: number) => {
      const dt = Math.min(0.032, Math.max(0.001, (now - last) / 1000));
      last = now;

      const level = listening ? Math.min(1, Math.max(0, voiceLevel.current)) : 0;
      voiceLevel.current *= 0.92;
      phase += dt * (2.8 + level * 7.2);

      let targetSx = 1;
      let targetSy = 1;
      let targetGlow = prompt ? 0.55 : 0.24;

      if (listening) {
        const wobbleX = Math.sin(phase) * (0.01 + level * 0.024);
        const wobbleY = Math.cos(phase * 1.15) * (0.012 + level * 0.024);
        targetSx = Math.min(1.12, 1 + level * 0.11 + wobbleX);
        targetSy = Math.min(1.08, Math.max(0.92, 1 - level * 0.045 + wobbleY));
        targetGlow = 0.4 + level * 0.6;
      }

      vsx += (SPRING_STIFFNESS * (targetSx - sx) - SPRING_DAMPING * vsx) * dt;
      sx += vsx * dt;
      vsy += (SPRING_STIFFNESS * (targetSy - sy) - SPRING_DAMPING * vsy) * dt;
      sy += vsy * dt;
      vglow += (SPRING_STIFFNESS * (targetGlow - glow) - SPRING_DAMPING * vglow) * dt;
      glow += vglow * dt;

      const clampedSx = Math.min(1.12, Math.max(0.94, sx));
      const clampedSy = Math.min(1.08, Math.max(0.92, sy));
      const rot = listening ? Math.sin(phase * 0.72) * (0.35 + level * 1.35) : 0;

      if (shellRef.current) {
        shellRef.current.style.transform = `scaleX(${clampedSx.toFixed(4)}) scaleY(${clampedSy.toFixed(4)}) rotate(${rot.toFixed(2)}deg)`;
      }
      if (glowRef.current) {
        glowRef.current.style.opacity = Math.min(1, Math.max(0.15, glow)).toFixed(3);
        glowRef.current.style.transform = `scale(${(1 + (clampedSx - 1) * 1.35).toFixed(4)})`;
      }
      if (sheenRef.current) {
        const shift = listening ? Math.sin(phase * 0.85) * (10 + level * 14) : 0;
        sheenRef.current.style.transform = `translateX(${shift.toFixed(2)}px)`;
      }

      const settled =
        !listening &&
        Math.abs(sx - 1) < 0.0008 &&
        Math.abs(vsx) < 0.002 &&
        Math.abs(sy - 1) < 0.0008 &&
        Math.abs(vsy) < 0.002 &&
        Math.abs(glow - targetGlow) < 0.003;

      if (!settled) {
        raf = requestAnimationFrame(step);
      }
    };

    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [listening, prompt, reducedMotion]);

  return (
    <>
      <svg className="voice-lg-defs" width="0" height="0" aria-hidden="true">
        <defs>
          <filter id={filterId} x="-15%" y="-15%" width="130%" height="130%" colorInterpolationFilters="sRGB">
            <feTurbulence type="fractalNoise" baseFrequency="0.025 0.04" numOctaves={2} seed={7} result="noise" />
            <feGaussianBlur in="noise" stdDeviation="1.2" result="softNoise" />
            <feDisplacementMap in="SourceGraphic" in2="softNoise" scale={4} xChannelSelector="R" yChannelSelector="G" />
          </filter>
        </defs>
      </svg>
      <button
        type="button"
        className={`voice-lg-mic${listening ? ' on' : ''}${prompt && !listening ? ' prompt' : ''}${hold ? ' holding' : ''}${busy ? ' busy' : ''}`}
        data-recording={listening ? 'true' : 'false'}
        onClick={onClick}
        disabled={disabled}
        tabIndex={hold ? -1 : undefined}
        aria-label={listening ? '停止並辨識' : '開始錄音'}
        aria-pressed={listening}
      >
        <span ref={glowRef} className="voice-lg-glow" aria-hidden="true" />
        <span ref={shellRef} className="voice-lg-shell" aria-hidden="true">
          <span className="voice-lg-refract" style={reducedMotion ? undefined : { filter: `url(#${filterId})` }} />
          <span ref={sheenRef} className="voice-lg-sheen" />
        </span>
        <span className="voice-lg-fg">
          {listening ? (
            <>
              <span className="voice-lg-dot" aria-hidden="true" />
              <span className="voice-lg-timer">{formatDuration(elapsedSec)}</span>
            </>
          ) : (
            <Icon name="mic" size={30} />
          )}
        </span>
      </button>
    </>
  );
}

export function VoiceSheet() {
  const { open, hold, listening, keyboard, text, hint, busy, prompt } = useVoice();
  const { map: accMap } = useAccounts();
  const { map: catMap } = useCategories();
  const [drafts, setDrafts] = useState<ResolvedDraft[]>([]);
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const today = todayKey();
  const supported = voiceSupported();

  // 文字有變就即時解析，讓你在入帳前看到會記成什麼
  useEffect(() => {
    if (!open) { setDrafts([]); return; }
    const t = text.trim();
    if (!t) { setDrafts([]); return; }
    let alive = true;
    const id = setTimeout(() => { void draftsFromText(t).then((l) => { if (alive) setDrafts(l); }).catch(() => undefined); }, 250);
    return () => { alive = false; clearTimeout(id); };
  }, [text, open]);

  // 沒有語音辨識：直接開鍵盤
  useEffect(() => { if (open && keyboard && !listening) setTimeout(() => boxRef.current?.focus(), 350); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const toKeyboard = () => {
    stopListening();
    useVoice.setState({ keyboard: true });
    setTimeout(() => { const el = boxRef.current; if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } }, 30);
  };

  return (
    <Sheet open={open} onClose={closeVoice} title="語音記帳">
      <div className="voice">
        <p className="voice-status" role="status">
          {hold && listening ? '說話中…放開就完成記帳' : busy ? 'Cilo 語音辨識中…' : listening ? '正在錄音…說完按麥克風或 ✓' : prompt ? '點一下下方的麥克風，開始說話' : keyboard ? '用鍵盤輸入' : supported ? '按麥克風開始說話' : ''}
        </p>
        <div className="voice-box">
          <textarea ref={boxRef} rows={3} value={text} maxLength={300} enterKeyHint="done" aria-label="辨識的內容，可以直接修改"
            placeholder="例如：今天早餐蛋餅 60，午餐 120 刷玉山卡"
            onFocus={() => { if (listening) toKeyboard(); }}
            onChange={(e) => setVoiceText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                e.preventDefault();
                void submitVoice();
              }
            }} />
          <button className="icon-btn voice-kb" onClick={toKeyboard} aria-label="用鍵盤修改" aria-pressed={keyboard}><Icon name="keyboard" /></button>
        </div>
        {hint && <p className="quick-hint" role="alert">{hint}</p>}
        {drafts.length > 0 && (
          <div className="list voice-preview" aria-label="將會記成">
            {drafts.map((d, i) => {
              const c = d.categoryId ? catMap.get(d.categoryId) : undefined;
              const acc = accMap.get(d.accountId);
              const cur = d.currency ?? acc?.currency ?? 'TWD';
              return (
                <div key={i} className="row">
                  <span className="cat-icon sm" style={{ ['--c' as string]: c?.color }} aria-hidden="true"><CatIcon icon={d.kind === 'transfer' ? 'repeat' : c?.icon ?? 'sparkles'} size={16} /></span>
                  <div className="row-main">
                    <div className="row-title">{d.note || c?.name || (d.kind === 'transfer' ? '轉帳' : '未分類')}</div>
                    <div className="row-sub">{shortDate(d.date, today)} · {d.kind === 'transfer' ? `${acc?.name ?? '?'} → ${accMap.get(d.toAccountId ?? '')?.name ?? '?'}` : `${c?.name ?? ''} · ${acc?.name ?? ''}`}</div>
                  </div>
                  <span className={`num ${d.kind === 'income' ? 'cf-in' : d.kind === 'expense' ? 'cf-out' : ''}`}>{formatMoney(toMinor(d.amount, cur), cur)}</span>
                </div>
              );
            })}
          </div>
        )}
        <div className={`voice-actions${hold ? ' hold' : ''}`}>
          {!hold && (
            <button className="voice-side" onClick={closeVoice} aria-label="取消"><Icon name="close" size={24} /></button>
          )}
          <LiquidGlassMic
            listening={listening}
            hold={hold}
            prompt={prompt}
            busy={busy}
            disabled={!supported || busy}
            onClick={() => {
              if (hold) return;
              if (listening) {
                void transcribeCurrentRecording().catch((e) => useVoice.setState({ hint: (e as Error).message }));
              } else {
                startListening();
              }
            }}
          />
          {!hold && (
            <button className="voice-side ok" onClick={() => void submitVoice()} disabled={(!text.trim() && !listening) || busy} aria-label="完成並入帳"><Icon name="check" size={26} stroke={2.6} /></button>
          )}
        </div>
      </div>
    </Sheet>
  );
}
