/**
 * CardLens 風格擬真信用卡卡片圖（僅用於帳戶列表的信用卡群組，非排序模式）：
 * - 由帳戶既有 `color` 透過 color-mix 衍生深色漸層，無圖片檔
 * - 3 種幾何細線 SVG（立方體線框／軌道圓圈／同心圓），依帳戶 id hash 固定選取
 * - 遮罩卡號僅顯示圓點，絕不編造末四碼
 */
import { useId } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import type { Account } from '@/db/types';
import { creditCardStatement, installmentReserved } from '@/db/repo/accounts';
import { creditAvailability } from '@/domain/creditcard';
import { formatMoney } from '@/domain/money';
import { Amount } from '@/ui/controls';
import { Icon } from '@/ui/Icon';

export function cardPatternIndex(id: string): 0 | 1 | 2 {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 3) as 0 | 1 | 2;
}

function CardPatternSvg({ pattern }: { pattern: 0 | 1 | 2 }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 360 227" className="cc-art-pattern" preserveAspectRatio="xMidYMid slice">
      {pattern === 0 && (
        <g fill="none" stroke="rgba(255, 255, 255, 0.22)" strokeWidth="1.4">
          <polygon points="278,34 330,64 330,124 278,154 226,124 226,64" />
          <polyline points="226,64 278,94 330,64" />
          <line x1="278" y1="94" x2="278" y2="154" />
        </g>
      )}
      {pattern === 1 && (
        <g fill="none" stroke="rgba(255, 255, 255, 0.20)">
          <circle cx="290" cy="95" r="88" strokeWidth="1.2" />
          <circle cx="290" cy="95" r="56" strokeWidth="1" strokeDasharray="5 4" strokeOpacity="0.7" />
          <ellipse cx="275" cy="110" rx="112" ry="40" transform="rotate(-18 275 110)" strokeWidth="1.3" />
        </g>
      )}
      {pattern === 2 && (
        <g fill="none" stroke="rgba(255, 255, 255, 0.20)">
          <circle cx="286" cy="98" r="78" strokeWidth="1.3" />
          <circle cx="286" cy="98" r="50" strokeWidth="1.1" />
          <circle cx="286" cy="98" r="24" strokeWidth="1" strokeDasharray="5 4" strokeOpacity="0.75" />
          <path d="M225 168 Q285 92 348 118" strokeWidth="1.2" strokeOpacity="0.7" />
        </g>
      )}
    </svg>
  );
}

export function CreditCardArt({ account, onClick }: { account: Account; onClick: () => void }) {
  const chipGradId = `cc-chip-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const pattern = cardPatternIndex(account.id);

  const st = useLiveQuery(
    () => (account.credit ? creditCardStatement(account) : Promise.resolve(undefined)),
    [account.id, account.balanceMinor, account.credit?.statementDay, account.credit?.dueDay],
  );
  const reserved = useLiveQuery(
    () => (account.credit ? installmentReserved(account.id) : Promise.resolve(0)),
    [account.id, account.balanceMinor],
  );
  const avail = st && account.credit
    ? creditAvailability(account.credit.limitMinor, account.balanceMinor, st.unbilledMinor, reserved ?? 0)
    : null;

  return (
    <button
      type="button"
      className={`cc-art${account.archived ? ' archived' : ''}`}
      data-pattern={pattern}
      style={{ ['--cc' as string]: account.color || 'var(--accent)' }}
      onClick={onClick}
      aria-label={`${account.name}，餘額 ${formatMoney(account.balanceMinor, account.currency)}`}
    >
      <span className="cc-art-brush" aria-hidden="true" />
      <CardPatternSvg pattern={pattern} />
      <div className="cc-art-body">
        <div className="cc-art-top">
          <div className="cc-art-head">
            <div className="cc-art-kicker">
              信用卡{!account.includeInNetWorth ? ' · 不計入淨資產' : ''}{account.archived ? ' · 已封存' : ''}
            </div>
            <div className="cc-art-name">{account.name}</div>
          </div>
          <span className="cc-art-badge num">
            {avail ? <>可用 <Amount minor={avail.availableMinor} currency={account.currency} tone="none" opts={{ compact: true }} /></> : account.currency}
          </span>
        </div>

        <div className="cc-art-mid" aria-hidden="true">
          <svg viewBox="0 0 46 34" className="cc-art-chip">
            <defs>
              <linearGradient id={chipGradId} x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="#FEF08A" />
                <stop offset="48%" stopColor="#D97706" />
                <stop offset="100%" stopColor="#FDE047" />
              </linearGradient>
            </defs>
            <rect x="1" y="1" width="44" height="32" rx="6" fill={`url(#${chipGradId})`} stroke="#FEF9C3" strokeOpacity="0.6" strokeWidth="1" />
            <path d="M15 1v32M31 1v32M1 12h14M1 22h14M31 12h14M31 22h14M15 17h16" stroke="#78350F" strokeOpacity="0.45" strokeWidth="1.2" fill="none" />
          </svg>
          <svg viewBox="0 0 24 24" className="cc-art-nfc" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <path d="M8.5 14.5a3.5 3.5 0 0 0 0-5" />
            <path d="M12 17a7 7 0 0 0 0-10" />
            <path d="M15.5 19.5a10.5 10.5 0 0 0 0-15" />
          </svg>
        </div>

        <div className="cc-art-number" aria-hidden="true">•••• •••• •••• ••••</div>

        <div className="cc-art-bottom">
          <Amount minor={account.balanceMinor} currency={account.currency} tone={account.balanceMinor < 0 ? 'cf-out' : 'none'} className="cc-art-bal num" />
          <div className="cc-art-meta">
            {st && avail ? (
              <span className="cc-art-sub num">
                應繳 <Amount minor={Math.max(0, st.statementMinor)} currency={account.currency} tone="none" />（{st.cycle.dueDate.slice(5).replace('-', '/')}）· 可用 <Amount minor={avail.availableMinor} currency={account.currency} tone="none" opts={{ compact: true }} />
              </span>
            ) : (
              <span className="cc-art-sub">{account.currency}</span>
            )}
            <Icon name="chevronR" size={16} className="cc-art-chev" />
          </div>
        </div>
      </div>
    </button>
  );
}
