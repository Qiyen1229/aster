/**
 * 表單共用元件（iOS 設定頁風格的列）：文字、金額、日期、下拉、帳戶、分類、開關。
 */
import { LabelHint } from './Hint';
import { iconEmoji } from './Icon';
import { useId, type ReactNode } from 'react';
import type { Account, Category, CategoryKind } from '@/db/types';
import { ACCOUNT_TYPES } from '@/db/repo/accounts';
import { buildTree } from '@/db/repo/categories';
import { CURRENCIES, currencyInfo } from '@/domain/money';
import { Switch } from './controls';
import { CustomDateInput, CustomSelect, type SelectOption } from './CustomSelect';

export { CustomDateInput, CustomSelect, type SelectOption };

export function TextField({ label, value, onChange, placeholder, maxLength = 60, type = 'text', inputMode }: {
  label: string; value: string; onChange: (v: string) => void; placeholder?: string; maxLength?: number; type?: string; inputMode?: 'decimal' | 'numeric' | 'text';
}) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input id={id} type={type} inputMode={inputMode} autoComplete="off" value={value} placeholder={placeholder} maxLength={maxLength} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

/** 金額輸入（字串，只允許數字與小數點；可選允許負號） */
export function AmountField({ label, value, onChange, currency, allowNegative, placeholder = '0' }: {
  label: string; value: string; onChange: (v: string) => void; currency?: string; allowNegative?: boolean; placeholder?: string;
}) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input id={id} inputMode="decimal" autoComplete="off" className="num" value={value} placeholder={placeholder}
        onChange={(e) => onChange(e.target.value.replace(allowNegative ? /[^0-9.-]/g : /[^0-9.]/g, ''))} />
      {currency && <span className="muted">{currencyInfo(currency).symbol}</span>}
    </div>
  );
}

export function DateField({ label, value, onChange, min, max, type = 'date' }: { label: string; value: string; onChange: (v: string) => void; min?: string; max?: string; type?: 'date' | 'time' | 'month' }) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <CustomDateInput id={id} type={type === 'time' ? 'time' : 'date'} value={value} min={min} max={max} onChange={onChange} aria-label={label} />
    </div>
  );
}

export function SelectField<T extends string | number>({ label, value, onChange, options }: {
  label: string; value: T; onChange: (v: T) => void; options: { value: T; label: string }[];
}) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <CustomSelect id={id} title={label} value={value} onChange={onChange} options={options} />
    </div>
  );
}

export function SwitchField({ label, checked, onChange, sub, settingId }: { label: string; checked: boolean; onChange: (v: boolean) => void; sub?: string; settingId?: string }) {
  return (
    <div className="field" data-setting-id={settingId}>
      {sub ? <LabelHint id={`sw.${label}`} label={label} hint={sub} /> : <span className="label" style={{ flex: 1, width: 'auto' }}>{label}</span>}
      <Switch checked={checked} onChange={onChange} label={label} />
    </div>
  );
}

export function AccountField({ label = '帳戶', value, onChange, accounts, allowEmpty, emptyLabel = '（不指定）', filter }: {
  label?: string; value: string; onChange: (v: string) => void; accounts: Account[]; allowEmpty?: boolean; emptyLabel?: string; filter?: (a: Account) => boolean;
}) {
  const id = useId();
  const list = accounts.filter((a) => !a.archived && (!filter || filter(a)));
  const groupedAccounts = ACCOUNT_TYPES.flatMap((t) => {
    const items = list.filter((a) => a.type === t.type);
    if (!items.length) return [];
    const grp = `${t.icon} ${t.label}`;
    return items.map((a) => ({ value: a.id, label: `${iconEmoji(a.icon)} ${a.name}（${a.currency}）`, group: grp }));
  });
  const opts: SelectOption<string>[] = [
    ...(allowEmpty ? [{ value: '', label: emptyLabel }] : []),
    ...groupedAccounts,
  ];
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <CustomSelect id={id} title={label} value={value} onChange={onChange} options={opts} />
    </div>
  );
}

export function CategoryField({ label = '分類', value, onChange, categories, kind, allowEmpty, emptyLabel = '全部分類' }: {
  label?: string; value: string; onChange: (v: string) => void; categories: Category[]; kind: CategoryKind; allowEmpty?: boolean; emptyLabel?: string;
}) {
  const id = useId();
  const tree = buildTree(categories, kind);
  const opts: SelectOption<string>[] = [
    ...(allowEmpty ? [{ value: '', label: emptyLabel }] : []),
    ...tree.flatMap(({ main, subs }) => {
      const grp = `${iconEmoji(main.icon)} ${main.name}`;
      return [
        { value: main.id, label: `${iconEmoji(main.icon)} ${main.name}（全部）`, group: grp },
        ...subs.map((s) => ({ value: s.id, label: `${iconEmoji(s.icon)} ${s.name}`, group: grp })),
      ];
    }),
  ];
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <CustomSelect id={id} title={label} value={value} onChange={onChange} options={opts} collapsibleGroups />
    </div>
  );
}

export function CurrencyField({ label = '幣別', value, onChange, disabled }: { label?: string; value: string; onChange: (v: string) => void; disabled?: boolean }) {
  return (
    <SelectField label={label} value={value} onChange={onChange}
      options={Object.values(CURRENCIES).map((c) => ({ value: c.code, label: `${c.code} ${c.name}` })).filter(() => !disabled || true)} />
  );
}

/** 環形進度（存錢目標、預算） */
export function Ring({ pct, size = 64, stroke = 7, color = 'var(--accent)', children }: { pct: number; size?: number; stroke?: number; color?: string; children?: ReactNode }) {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const p = Math.max(0, Math.min(100, pct));
  return (
    <div style={{ position: 'relative', width: size, height: size, flex: 'none' }} role="img" aria-label={`進度 ${Math.round(p)}%`}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} style={{ transform: 'rotate(-90deg)' }}>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--surface-3)" strokeWidth={stroke} />
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={stroke} strokeLinecap="round"
          strokeDasharray={c} strokeDashoffset={c * (1 - p / 100)} className="ring-anim" style={{ ['--c' as string]: c }} />
      </svg>
      <div style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', fontSize: size > 70 ? '0.95rem' : '0.75rem', fontWeight: 700 }} className="num">
        {children ?? `${Math.round(p)}%`}
      </div>
    </div>
  );
}
