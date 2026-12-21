/**
 * 記帳畫布的子區塊元件（頂列、匯率欄位、分類網格、借貸區、進階選項列表）。
 * 僅做純展示與事件轉發，不持有業務狀態，確保與 AddSheet 無循環相依。
 */
import type { RefObject } from 'react';
import { db } from '@/db/schema';
import type { Account, Category, Debt, Person, Project, Tag } from '@/db/types';
import { hasOperator } from '@/domain/calc-expr';
import { lifeLabel } from '@/domain/durable';
import { convertMinor, currencyInfo, formatMoney } from '@/domain/money';
import { haptic } from '@/services/haptics';
import type { AddMode } from '@/stores/ui';
import { EmptyState, Segmented, Switch } from '@/ui/controls';
import { CatIcon, Icon } from '@/ui/Icon';
import { Sheet } from '@/ui/Sheet';
import { LifeSpanSheet } from '../plan/LifeSpanSheet';
import { LongPressButton } from './AddQuickSheet';
import { MODES, isLoanMode, type Picker } from './addSheetSubmit';
import { AccountPicker, CurrencyPicker, DatePickerSheet, DurablePicker, ProjectPicker, TagPicker, TimePickerSheet } from './pickers';
import { SplitSheet, type SplitState } from './SplitSheet';

export function AddSheetHeader({
  mode,
  editing,
  editTransferId,
  editTxId,
  linkedLock,
  hasQuickHighlight,
  onClose,
  onModeChange,
  onOpenQuick,
  onDelete,
}: {
  mode: AddMode;
  editing: boolean;
  editTransferId?: string;
  editTxId?: string;
  linkedLock: string | null;
  hasQuickHighlight: boolean;
  onClose: () => void;
  onModeChange: (next: AddMode) => void;
  onOpenQuick: () => void;
  onDelete: () => void;
}) {
  return (
    <header className={`add-topbar${editing && (mode === 'expense' || mode === 'income') ? ' has-two' : ''}`}>
      <button type="button" className="add-top-btn" onClick={onClose} aria-label="關閉">
        <Icon name="close" size={19} />
      </button>

      {!editTransferId && !(editTxId && mode === 'adjust') ? (
        <Segmented
          value={isLoanMode(mode) ? 'loan' : mode}
          onChange={(m) => onModeChange((m === 'loan' ? 'receivable' : m) as AddMode)}
          options={editing && linkedLock ? MODES.filter((m) => m.value === 'expense' || m.value === 'income') : mode === 'adjust' ? [...MODES, { value: 'adjust', label: '調整' }] : MODES}
          ariaLabel="記帳類型"
        />
      ) : (
        <h2 className="add-top-title">{editTransferId ? '編輯轉帳' : '編輯餘額調整'}</h2>
      )}

      {editing ? (
        <div className="add-top-actions">
          {(mode === 'expense' || mode === 'income') && (
            <LongPressButton
              className={`add-top-btn${hasQuickHighlight ? ' on' : ''}`}
              onClick={onOpenQuick}
              onLongPress={onOpenQuick}
              aria-label="常用與釘選"
            >
              <Icon name="zap" size={18} />
            </LongPressButton>
          )}
          <button type="button" className="add-top-btn danger" onClick={onDelete} aria-label="刪除">
            <Icon name="trash" size={18} />
          </button>
        </div>
      ) : (mode === 'expense' || mode === 'income') ? (
        <LongPressButton
          className={`add-top-btn${hasQuickHighlight ? ' on' : ''}`}
          onClick={onOpenQuick}
          onLongPress={onOpenQuick}
          aria-label="常用與釘選"
        >
          <Icon name="zap" size={18} />
        </LongPressButton>
      ) : (
        <span aria-hidden="true" />
      )}
    </header>
  );
}

export function AddFxFields({
  mode,
  rateFrom,
  rateTo,
  fxRate,
  onFxRateChange,
  toAmount,
  computedToAmount,
  onToAmountChange,
  hasValue,
  account,
  amountMinor,
  txCurrency,
}: {
  mode: AddMode;
  rateFrom?: string;
  rateTo?: string;
  fxRate: string;
  onFxRateChange: (v: string) => void;
  toAmount: string | null;
  computedToAmount: string;
  onToAmountChange: (v: string) => void;
  hasValue: boolean;
  account?: Account;
  amountMinor: number;
  txCurrency: string;
}) {
  return (
    <div className="list" style={{ marginBottom: 8 }}>
      <div className="field">
        <span className="label">匯率</span>
        <span className="muted num" style={{ fontSize: '0.85rem' }}>1 {rateFrom} =</span>
        <input inputMode="decimal" autoComplete="off" style={{ minWidth: 0, flex: '1 1 5em' }} value={fxRate} onChange={(e) => onFxRateChange(e.target.value.replace(/[^0-9.]/g, ''))} aria-label="匯率" placeholder="取得中…" />
        <span className="muted num">{rateTo}</span>
      </div>
      {mode === 'transfer' ? (
        <div className="field">
          <span className="label">轉入金額</span>
          <input inputMode="decimal" autoComplete="off" style={{ minWidth: 0, flex: '1 1 5em' }} value={toAmount !== null ? toAmount : computedToAmount} onChange={(e) => onToAmountChange(e.target.value.replace(/[^0-9.]/g, ''))} aria-label="轉入金額" />
          <span className="muted num">{rateTo}</span>
        </div>
      ) : hasValue && fxRate && account ? (
        <div className="field">
          <span className="label">入帳金額</span>
          <span className="row-main num" style={{ textAlign: 'right' }}>
            {(() => { try { return formatMoney(convertMinor(amountMinor, txCurrency, account.currency, fxRate), account.currency); } catch { return '—'; } })()}
          </span>
        </div>
      ) : null}
    </div>
  );
}

export function AddCategoryPicker({
  tree,
  mainTree,
  catPicking,
  selCat,
  categoryId,
  subRowRef,
  onPickMain,
  onPickSub,
  onRepickMain,
}: {
  tree: { main: Category; subs: Category[] }[];
  mainTree?: { main: Category; subs: Category[] };
  catPicking: boolean;
  selCat?: Category;
  categoryId: string;
  subRowRef: RefObject<HTMLDivElement>;
  onPickMain: (main: Category, hasSubs: boolean) => void;
  onPickSub: (id: string) => void;
  onRepickMain: () => void;
}) {
  const showSubGrid = !catPicking && !!mainTree && mainTree.subs.length > 0;
  return showSubGrid ? (
    <div className="cat-stage" ref={subRowRef}>
      <button
        type="button"
        className="cat-back-bar"
        onClick={onRepickMain}
        aria-label={`已選大類 ${mainTree.main.name}，點此重選`}
      >
        <Icon name="chevronL" size={16} />
        <span className="cat-icon xs" style={{ ['--c' as string]: mainTree.main.color }}><CatIcon icon={mainTree.main.icon} size={13} /></span>
        <span className="cat-back-name">{mainTree.main.name}</span>
        <span className="cat-back-hint">（點此重選）</span>
      </button>
      <div className="sub-grid" role="radiogroup" aria-label="子分類">
        <button
          type="button"
          className="sub-cell"
          role="radio"
          aria-checked={categoryId === mainTree.main.id}
          aria-pressed={categoryId === mainTree.main.id}
          onClick={() => onPickSub(mainTree.main.id)}
        >
          <span className="cat-icon sm" style={{ ['--c' as string]: mainTree.main.color }}><CatIcon icon={mainTree.main.icon} size={17} /></span>
          <span>全部{mainTree.main.name}</span>
        </button>
        {mainTree.subs.map((s) => (
          <button
            type="button"
            key={s.id}
            className="sub-cell"
            role="radio"
            aria-checked={categoryId === s.id}
            aria-pressed={categoryId === s.id}
            onClick={() => onPickSub(s.id)}
          >
            <span className="cat-icon sm" style={{ ['--c' as string]: s.color }}><CatIcon icon={s.icon} size={17} /></span>
            <span>{s.name}</span>
          </button>
        ))}
      </div>
    </div>
  ) : (
    <div className="cat-grid" role="radiogroup" aria-label="分類">
      {tree.map(({ main, subs }) => {
        const active = selCat ? (selCat.id === main.id || selCat.parentId === main.id) : false;
        return (
          <button type="button" key={main.id} className="cat-cell" role="radio" aria-checked={active} aria-pressed={active}
            onClick={() => onPickMain(main, subs.length > 0)}>
            <span className="cat-icon sm" style={{ ['--c' as string]: main.color }}><CatIcon icon={main.icon} size={16} /></span>
            {main.name}
          </button>
        );
      })}
    </div>
  );
}

export function AddLoanSection({
  mode,
  loanSettle,
  loanViaAccount,
  sortedOpenDebts,
  settleDebtId,
  selectedDebt,
  personMap,
  people,
  personName,
  accMap,
  onSelectDebt,
  onPersonNameChange,
  onMatchAccount,
}: {
  mode: AddMode;
  loanSettle: boolean;
  loanViaAccount: boolean;
  sortedOpenDebts: Debt[];
  settleDebtId: string;
  selectedDebt?: Debt;
  personMap: Map<string, Person>;
  people: Person[];
  personName: string;
  accMap: Map<string, Account>;
  onSelectDebt: (debt: Debt, who: string, theyOwe: boolean) => void;
  onPersonNameChange: (name: string) => void;
  onMatchAccount: (accountId: string) => void;
}) {
  if (loanSettle) {
    return (
      <div style={{ marginBottom: 8 }}>
        {sortedOpenDebts.length === 0 ? (
          <EmptyState emoji="🤝" title="目前沒有未結清的欠款" text="所有應收／應付帳款都已結清；可切到「借出」或「借入」新增。" />
        ) : (
          <>
            <div className="loan-debt-list" role="radiogroup" aria-label="未結清欠款列表">
              {sortedOpenDebts.map((d: Debt) => {
                const who = personMap.get(d.personId)?.name ?? '對象';
                const picked = settleDebtId === d.id;
                const theyOwe = d.direction === 'they_owe_me';
                return (
                  <button
                    key={d.id}
                    type="button"
                    role="radio"
                    aria-checked={picked}
                    className={`loan-debt-item${picked ? ' selected' : ''}`}
                    onClick={() => {
                      onSelectDebt(d, who, theyOwe);
                      if (d.loanTxId) {
                        void db.transactions.get(d.loanTxId).then((tx) => {
                          if (tx && accMap.has(tx.accountId)) onMatchAccount(tx.accountId);
                        });
                      }
                    }}
                  >
                    <span className={`loan-dir-tag ${theyOwe ? 'cf-in' : 'cf-out'}`}>
                      {theyOwe ? `${who} 欠我` : `我欠 ${who}`}
                    </span>
                    <span className="loan-debt-meta">
                      <strong>{d.note || (theyOwe ? '別人欠款' : '我的欠債')}</strong>
                      <span>{d.date}</span>
                    </span>
                    <span className="loan-debt-amt num">{formatMoney(d.amountMinor, d.currency)}</span>
                  </button>
                );
              })}
            </div>
            <p className="muted" style={{ fontSize: '0.75rem', margin: '4px 4px 0' }}>
              {selectedDebt
                ? '可調整上方金額進行全額或部分還款；完成後會自動更新該筆欠款狀態。'
                : '點選一筆目前的欠債或應收款即可帶入金額與備註進行還款／收款。'}
            </p>
          </>
        )}
      </div>
    );
  }

  return (
    <div style={{ marginBottom: 8 }}>
      <div className="list" style={{ marginBottom: 8 }}>
        <div className="field">
          <span className="label">{mode === 'receivable' ? '誰欠你' : '你欠誰'}</span>
          <input autoComplete="off" value={personName} onChange={(e) => onPersonNameChange(e.target.value)} placeholder="名字" maxLength={30}
            aria-label={mode === 'receivable' ? '欠款人' : '債權人'} />
        </div>
      </div>
      {people.length > 0 && (
        <div className="sub-row" aria-label="常用對象">
          {people.map((p) => (
            <button type="button" key={p.id} className="pill" aria-pressed={personName.trim() === p.name} onClick={() => onPersonNameChange(p.name)}>{p.name}</button>
          ))}
        </div>
      )}
      <p className="muted" style={{ fontSize: '0.75rem', margin: '4px 4px 0' }}>
        {loanViaAccount
          ? '借出／借入不算支出或收入，不影響收支統計與預算；收回或還款時可切到上方「還款／收款」或到「專案 → 應收應付」結清。'
          : '只記錄欠款、不動帳戶餘額；之後可切到「還款／收款」或到「專案 → 應收應付」結清。'}
      </p>
    </div>
  );
}

export function AddAdvancedList({
  mode,
  editing,
  linkedLock,
  tagIds,
  tagMap,
  projects,
  projectId,
  projMap,
  split,
  durableYears,
  attCount,
  skipBudget,
  editMeta,
  onOpenPicker,
  onPhoto,
  onSkipBudgetChange,
  onCopyLast,
}: {
  mode: AddMode;
  editing: boolean;
  linkedLock: string | null;
  tagIds: string[];
  tagMap: Map<string, Tag>;
  projects: Project[];
  projectId: string;
  projMap: Map<string, Project>;
  split: SplitState;
  durableYears: number;
  attCount: number;
  skipBudget: boolean;
  editMeta: { source: string; createdAt: number; updatedAt: number } | null;
  onOpenPicker: (p: Picker) => void;
  onPhoto: (files: FileList | null) => Promise<void>;
  onSkipBudgetChange: (v: boolean) => void;
  onCopyLast: () => void;
}) {
  return (
    <div className="add-adv-list">
      <button type="button" className="add-adv-row" onClick={() => onOpenPicker('tags')}>
        <Icon name="tag" size={18} />
        <span className="adv-label">標籤</span>
        <span className={`adv-val${tagIds.length ? ' on' : ''}`}>
          {tagIds.length ? tagIds.map((id) => tagMap.get(id)?.name).filter(Boolean).join('、') : '未選擇'}
        </span>
        <Icon name="chevronR" size={16} className="muted" />
      </button>
      {projects.length > 0 && (
        <button type="button" className="add-adv-row" onClick={() => onOpenPicker('project')}>
          <Icon name="folder" size={18} />
          <span className="adv-label">專案</span>
          <span className={`adv-val${projectId ? ' on' : ''}`}>{projMap.get(projectId)?.name ?? '未選擇'}</span>
          <Icon name="chevronR" size={16} className="muted" />
        </button>
      )}
      {mode === 'expense' && !linkedLock && (
        <button type="button" className="add-adv-row" onClick={() => onOpenPicker('split')}>
          <Icon name="users" size={18} />
          <span className="adv-label">分帳</span>
          <span className={`adv-val${split.people.length ? ' on' : ''}`}>
            {split.people.length ? `分帳 ${split.people.length + 1} 人` : '未啟用'}
          </span>
          <Icon name="chevronR" size={16} className="muted" />
        </button>
      )}
      {mode === 'expense' && (
        <button type="button" className="add-adv-row" onClick={() => onOpenPicker('durable')}>
          <Icon name="chart" size={18} />
          <span className="adv-label">耐用品</span>
          <span className={`adv-val${durableYears > 0 ? ' on' : ''}`}>
            {durableYears > 0 ? lifeLabel(durableYears) : '未啟用'}
          </span>
          <Icon name="chevronR" size={16} className="muted" />
        </button>
      )}
      <label className="add-adv-row">
        <Icon name="camera" size={18} />
        <span className="adv-label">收據照片</span>
        <span className={`adv-val${attCount ? ' on' : ''}`}>
          {attCount ? `${attCount} 張` : '新增照片'}
        </span>
        <Icon name="chevronR" size={16} className="muted" />
        <input type="file" accept="image/*" multiple className="sr-only" onChange={(e) => { void onPhoto(e.target.files); e.target.value = ''; }} />
      </label>
      {mode === 'expense' && (
        <label className="add-adv-row">
          <Icon name="chart" size={18} />
          <span className="adv-label">不計入預算</span>
          <Switch checked={skipBudget} onChange={onSkipBudgetChange} label="不計入預算" />
        </label>
      )}
      {!editing && (
        <button type="button" className="add-adv-row" onClick={onCopyLast}>
          <Icon name="copy" size={18} />
          <span className="adv-label">複製上一筆</span>
          <span className="adv-val">帶入內容</span>
          <Icon name="chevronR" size={16} className="muted" />
        </button>
      )}
      {editMeta && (
        <div className="add-adv-row" style={{ cursor: 'default', flexDirection: 'column', alignItems: 'flex-start', gap: 4 }}>
          <span className="adv-label" style={{ fontSize: '0.8rem', color: 'var(--text-2)' }}>
            來源：{editMeta.source}
          </span>
          {linkedLock && (
            <span className="muted" style={{ fontSize: '0.75rem', color: 'var(--warn, var(--neg))' }}>
              此筆為{linkedLock}帳目，金額、幣別、帳戶與收支類型需回原來源修改。
            </span>
          )}
          <span className="muted" style={{ fontSize: '0.75rem' }}>
            建立 {new Date(editMeta.createdAt).toLocaleString('zh-TW', { hourCycle: 'h23' })} · 最後修改 {new Date(editMeta.updatedAt).toLocaleString('zh-TW', { hourCycle: 'h23' })}
          </span>
        </div>
      )}
    </div>
  );
}

export function AddAmountDisplay({
  mode,
  loan,
  loanSettle,
  loanViaAccount,
  selectedDebt,
  account,
  txCurrency,
  expr,
  display,
  amountColor,
  adjustDiff,
  editTxId,
  adjustBaseline,
  onClickContainer,
  onOpenCurrency,
}: {
  mode: AddMode;
  loan: boolean;
  loanSettle: boolean;
  loanViaAccount: boolean;
  selectedDebt?: Debt;
  account?: Account;
  txCurrency: string;
  expr: string;
  display: string;
  amountColor: string;
  adjustDiff: number | null;
  editTxId?: string;
  adjustBaseline: (acc: { id: string; balanceMinor: number }) => number;
  onClickContainer: () => void;
  onOpenCurrency: () => void;
}) {
  return (
    <>
      <div className="add-amount" onClick={onClickContainer}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          {mode === 'adjust' ? <span className="muted" style={{ fontSize: '0.8rem' }}>調整後餘額</span>
            : mode === 'transfer' ? <span className="muted" style={{ fontSize: '0.8rem' }}>轉出金額 {account?.currency}</span>
              : loan && loanSettle ? <span className="muted" style={{ fontSize: '0.8rem' }}>{selectedDebt ? (selectedDebt.direction === 'they_owe_me' ? '收回金額' : '還款金額') : '還款／收款'} {txCurrency}</span>
                : loan && loanViaAccount ? <span className="muted" style={{ fontSize: '0.8rem' }}>{mode === 'receivable' ? '借出金額' : '借入金額'} {txCurrency}</span>
                  : <button type="button" className="cur-btn" onClick={(e) => { e.stopPropagation(); onOpenCurrency(); }} aria-label={`幣別 ${txCurrency}`}>{txCurrency} ▾</button>}
        </div>
        <div style={{ minWidth: 0 }}>
          <div className="expr num" aria-hidden="true">{hasOperator(expr) ? expr : ''}</div>
          <div className="value num" style={{ color: amountColor }} aria-live="polite">
            {currencyInfo(mode === 'transfer' || mode === 'adjust' ? account?.currency ?? txCurrency : txCurrency).symbol}{display}
          </div>
        </div>
      </div>

      {adjustDiff !== null && (
        <p className="muted" style={{ margin: '-6px 4px 8px', fontSize: '0.8rem', textAlign: 'right' }}>
          {editTxId ? '調整前餘額' : '目前餘額'} {formatMoney(adjustBaseline(account!), account!.currency)} → 差額{' '}
          <b className={adjustDiff >= 0 ? 'cf-in' : 'cf-out'}>{formatMoney(adjustDiff, account!.currency, { sign: 'always' })}</b>
        </p>
      )}
    </>
  );
}

export function AddMetaRow({
  mode,
  loan,
  loanViaAccount,
  accountsCount,
  account,
  toAccount,
  date,
  dateLabel,
  time,
  fee,
  showAdvanced,
  advCount,
  onCreateAccount,
  onOpenPicker,
  onFeeChange,
  onToggleMore,
}: {
  mode: AddMode;
  loan: boolean;
  loanViaAccount: boolean;
  accountsCount: number;
  account?: Account;
  toAccount?: Account;
  date: string;
  dateLabel: string;
  time: string;
  fee: string;
  showAdvanced: boolean;
  advCount: number;
  onCreateAccount: () => void;
  onOpenPicker: (p: Picker) => void;
  onFeeChange: (v: string) => void;
  onToggleMore: () => void;
}) {
  return (
    <div className="meta-row">
      {accountsCount === 0 && !loan ? (
        <button type="button" className="pill accent-pill" onClick={onCreateAccount}>
          ＋ 先建立第一個帳戶
        </button>
      ) : (
        <button type="button" className="pill" onClick={() => onOpenPicker('account')}>
          {loan && !loanViaAccount ? '不連動帳戶' : account ? <><CatIcon icon={account.icon} size={15} style={{ verticalAlign: -2, marginRight: 4 }} />{account.name}</> : '選擇帳戶'}
        </button>
      )}
      {mode === 'transfer' && (
        <>
          <span className="muted" style={{ alignSelf: 'center' }}>→</span>
          <button type="button" className="pill" onClick={() => onOpenPicker('toAccount')} aria-pressed={!toAccount}>
            {toAccount ? <><CatIcon icon={toAccount.icon} size={15} style={{ verticalAlign: -2, marginRight: 4 }} />{toAccount.name}</> : '轉入帳戶'}
          </button>
        </>
      )}
      <button type="button" className="pill" onClick={() => { haptic('light'); onOpenPicker('date'); }} aria-label="日期" data-date={date}>
        <Icon name="calendar" size={16} /> {dateLabel}
      </button>
      <button type="button" className="pill num" onClick={() => { haptic('light'); onOpenPicker('time'); }} aria-label="時間">
        <Icon name="clock" size={16} /> {time}
      </button>
      {mode === 'transfer' && (
        <span className="pill fee-pill">
          手續費
          <input inputMode="decimal" autoComplete="off" value={fee} onChange={(e) => onFeeChange(e.target.value.replace(/[^0-9.]/g, ''))} placeholder="0" aria-label="轉帳手續費" />
        </span>
      )}
      {(mode === 'expense' || mode === 'income') && (
        <button type="button" className="pill" onClick={onToggleMore} aria-expanded={showAdvanced} aria-pressed={showAdvanced}>
          <Icon name="slidersHorizontal" size={15} />
          進階
          {advCount > 0 && <span className="adv-badge" aria-label={`已選 ${advCount} 項`}>{advCount}</span>}
        </button>
      )}
    </div>
  );
}

export function AddSheetPickers({
  picker,
  closePicker,
  accounts,
  accountId,
  toAccountId,
  loan,
  mode,
  txCurrency,
  durableYears,
  durableCustom,
  lifeOpen,
  split,
  splitTotalMinor,
  editing,
  editTxId,
  tags,
  tagIds,
  projects,
  projectId,
  date,
  time,
  viewer,
  onPickAccount,
  onPickToAccount,
  onPickCurrency,
  onPickDurable,
  onOpenLife,
  onCloseLife,
  onConfirmLife,
  onChangeSplit,
  onChangeTags,
  onPickProject,
  onPickDate,
  onPickTime,
  onCloseViewer,
}: {
  picker: Picker;
  closePicker: () => void;
  accounts: Account[];
  accountId: string;
  toAccountId: string;
  loan: boolean;
  mode: AddMode;
  txCurrency: string;
  durableYears: number;
  durableCustom: number;
  lifeOpen: boolean;
  split: SplitState;
  splitTotalMinor: number;
  editing: boolean;
  editTxId?: string;
  tags: Tag[];
  tagIds: string[];
  projects: Project[];
  projectId: string;
  date: string;
  time: string;
  viewer: string | null;
  onPickAccount: (id: string) => void;
  onPickToAccount: (id: string) => void;
  onPickCurrency: (c: string) => void;
  onPickDurable: (y: number) => void;
  onOpenLife: () => void;
  onCloseLife: () => void;
  onConfirmLife: (y: number) => void;
  onChangeSplit: (s: SplitState) => void;
  onChangeTags: (ids: string[]) => void;
  onPickProject: (id: string) => void;
  onPickDate: (d: string) => void;
  onPickTime: (t: string) => void;
  onCloseViewer: () => void;
}) {
  return (
    <>
      <AccountPicker open={picker === 'account'} onClose={closePicker} accounts={accounts} value={accountId}
        allowNone={loan} noneLabel="不連動帳戶"
        title={mode === 'transfer' ? '轉出帳戶' : mode === 'receivable' ? '從哪個帳戶借出' : mode === 'payable' ? '存入哪個帳戶' : '選擇帳戶'} onPick={onPickAccount} />
      <AccountPicker open={picker === 'toAccount'} onClose={closePicker} accounts={accounts} value={toAccountId}
        title="轉入帳戶" exclude={accountId} onPick={onPickToAccount} />
      <CurrencyPicker open={picker === 'currency'} onClose={closePicker} value={txCurrency} onPick={onPickCurrency} />
      <DurablePicker open={picker === 'durable'} onClose={closePicker} value={durableYears} custom={durableCustom}
        onPick={onPickDurable} onCustom={onOpenLife} />
      <LifeSpanSheet open={lifeOpen} initialYears={durableCustom || durableYears} onClose={onCloseLife} onConfirm={onConfirmLife} />
      <SplitSheet open={picker === 'split'} onClose={closePicker} value={split} onChange={onChangeSplit}
        totalMinor={splitTotalMinor} currency={txCurrency} editing={editing && !!editTxId} />
      <TagPicker open={picker === 'tags'} onClose={closePicker} tags={tags} value={tagIds} onChange={onChangeTags} />
      <ProjectPicker open={picker === 'project'} onClose={closePicker} projects={projects} value={projectId} onPick={onPickProject} />
      <DatePickerSheet open={picker === 'date'} onClose={closePicker} value={date} onPick={onPickDate} />
      <TimePickerSheet open={picker === 'time'} onClose={closePicker} value={time} onPick={onPickTime} />
      <Sheet open={!!viewer} onClose={onCloseViewer} title="收據" full>
        {viewer && <img src={viewer} alt="收據照片" style={{ width: '100%', borderRadius: 12 }} />}
      </Sheet>
    </>
  );
}
