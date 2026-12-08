/**
 * 帳目列（月曆頁與帳目列表共用）：分類圖示、名稱、帳戶／備註、金額、標籤。
 * 左滑刪除（附復原）、右滑編輯、長按快捷選單。
 */
import { pinTransaction } from '@/db/repo/pinned';
import { memo } from 'react';
import type { Account, Category, Tag } from '@/db/types';
import type { LedgerItem } from '@/db/repo/ledger';
import { deleteTransactions, deleteTransfers, restoreTransactions, restoreTransfers, addTransaction } from '@/db/repo/ledger';
import { SwipeRow } from '@/ui/SwipeRow';
import { cleanDisplayNote } from '@/domain/displayNote';
import { Amount } from '@/ui/controls';
import { snackUndo, useUI } from '@/stores/ui';
import { useSettings } from '@/stores/settings';
import { confirmDelete, withTransferBase } from './deleteGuard';
import { categoryLabel } from '@/app/hooks';
import { fromMinor } from '@/domain/money';
import { CatIcon, Icon } from '@/ui/Icon';
import { todayKey } from '@/domain/period';

interface Props {
  item: LedgerItem;
  cats: Map<string, Category>;
  accounts: Map<string, Account>;
  tags: Map<string, Tag>;
  showDate?: boolean;
  selectMode?: boolean;
  selected?: boolean;
  onToggleSelect?: (id: string) => void;
}

export async function deleteItem(item: LedgerItem) {
  if (!(await confirmDelete(await withTransferBase(item.kind === 'tx' ? { tx: item.tx } : { tr: item.tr })))) return;
  if (item.kind === 'tx') {
    void deleteTransactions([item.id]).then(() => snackUndo('已刪除 1 筆', () => restoreTransactions([item.id]))).catch((e: Error) => useUI.getState().showSnack({ text: e.message }));
  } else {
    void deleteTransfers([item.id]).then(() => snackUndo('已刪除轉帳', () => restoreTransfers([item.id]))).catch((e: Error) => useUI.getState().showSnack({ text: e.message }));
  }
}

function LedgerRowImpl({ item, cats, accounts, tags, showDate, selectMode, selected, onToggleSelect }: Props) {
  const { editTx, editTransfer, showActions, openAdd } = useUI.getState();
  const hideAmounts = useSettings((s) => s.hideAmounts);
  const edit = () => (item.kind === 'tx' ? editTx(item.id) : editTransfer(item.id));
  const split = item.kind === 'tx' && item.tx.type === 'expense' ? item.tx.split : undefined;

  let icon: string, color: string, title: string, sub: string, amount: number, currency: string, tone: 'cf-in' | 'cf-out' | 'none', ariaLabel: string;
  let tagIds: string[] = [];
  if (item.kind === 'tx') {
    const t = item.tx;
    const c = cats.get(t.categoryId);
    const acc = accounts.get(t.accountId);
    icon = c?.icon ?? '❔';
    color = c?.color ?? '#8E8E93';
    const cleaned = t.note ? cleanDisplayNote(t.note, c ? c.name : '未分類') : null;
    title = cleaned ? cleaned.title : (c ? c.name : '未分類');
    const noteMeta = cleaned?.meta && (!acc?.name || !acc.name.includes(cleaned.meta)) ? cleaned.meta : null;
    sub = [t.splitReceipt ? '分帳收款' : t.note ? categoryLabel(cats, t.categoryId) : null, noteMeta, acc?.name].filter(Boolean).join(' / ');
    amount = t.type === 'income' || t.type === 'adjust' ? t.amountMinor : -(split?.myShareMinor ?? t.amountMinor);
    currency = t.currency;
    tone = t.type === 'income' ? 'cf-in' : t.type === 'adjust' ? 'none' : 'cf-out';
    tagIds = t.tagIds;
    const parentCat = c?.parentId ? cats.get(c.parentId)?.name : undefined;
    const catPart = c ? (parentCat && title === c.name ? parentCat : title === c.name ? '' : c.name) : '';
    const kindWord = t.splitReceipt ? '分帳收款' : t.type === 'income' ? '收入' : t.type === 'adjust' ? '調整' : split ? '我的支出' : '支出';
    const amtText = hideAmounts ? '金額已隱藏' : `${fromMinor(Math.abs(amount), currency)} ${currency === 'TWD' ? '元' : currency}`;
    ariaLabel = [title, catPart, acc?.name, `${kindWord} ${amtText}`].filter(Boolean).join('，');
  } else {
    const tr = item.tr;
    const from = accounts.get(tr.fromAccountId);
    const to = accounts.get(tr.toAccountId);
    icon = '🔁';
    color = '#64D2FF';
    title = tr.note || '轉帳';
    sub = `${from?.name ?? '?'} → ${to?.name ?? '?'}${tr.feeMinor ? '（含手續費）' : ''}`;
    amount = tr.fromAmountMinor;
    currency = from?.currency ?? 'TWD';
    tone = 'none';
    tagIds = tr.tagIds;
    const amtText = hideAmounts ? '金額已隱藏' : `${fromMinor(tr.fromAmountMinor, currency)} ${currency === 'TWD' ? '元' : currency}`;
    ariaLabel = [title, `${from?.name ?? '?'} 轉至 ${to?.name ?? '?'}`, amtText].filter(Boolean).join('，');
  }

  const longPress = () => showActions(title, [
    { label: '編輯', icon: '✏️', onSelect: edit },
    ...(item.kind === 'tx' && item.tx.type !== 'adjust' ? [{
      label: split ? '複製我的份額到今天' : '複製一筆到今天', icon: '📄', onSelect: () => {
        const t = item.tx;
        void addTransaction({
          type: t.type, accountId: t.accountId, categoryId: t.categoryId, amountMinor: split?.myShareMinor ?? t.amountMinor,
          currency: t.currency, fxRateDec: t.fxRateDec, date: todayKey(), ts: Date.now(), note: t.note, tagIds: t.tagIds, projectId: t.projectId,
        }).then(() => useUI.getState().showSnack({ text: '已複製到今天' }));
      },
    }, {
      label: '以此為範本記一筆', icon: '➕', onSelect: () => openAdd({
        mode: item.tx.type, categoryId: item.tx.categoryId, accountId: item.tx.accountId,
        amount: fromMinor(split?.myShareMinor ?? item.tx.amountMinor, item.tx.currency).toString(), currency: item.tx.currency,
        projectId: item.tx.projectId, note: item.tx.note, tagIds: item.tx.tagIds,
      }),
    }] : []),
    ...(item.kind === 'tx' && (item.tx.type === 'expense' || item.tx.type === 'income') && item.tx.note.trim() && !item.tx.transferId && !item.tx.installmentId && !item.tx.stockTradeId ? [{
      label: '釘選為常用', icon: '📌', onSelect: () => {
        const t = item.tx;
        void pinTransaction({ type: t.type as 'expense' | 'income', note: t.note, amountMinor: split?.myShareMinor ?? t.amountMinor, currency: t.currency, categoryId: t.categoryId, accountId: t.accountId, tagIds: t.tagIds, projectId: t.projectId })
          .then((r) => useUI.getState().showSnack({ text: r.created ? `已釘選「${t.note.trim()}」：記帳時在最前面一點就能套用` : '已更新釘選的內容' }), (e: Error) => useUI.getState().showSnack({ text: e.message }));
      },
    }] : []),
    { label: '刪除', icon: '🗑️', danger: true, onSelect: () => deleteItem(item) },
  ]);

  const body = (
    <div className={`row tx-row${selectMode ? ' selectable' : ''}`} aria-label={ariaLabel} aria-selected={selectMode ? selected : undefined}>
      {selectMode && <span className="check" aria-hidden="true">{selected && <Icon name="check" size={14} stroke={3} />}</span>}
      <span className="cat-icon" style={{ ['--c' as string]: color }} aria-hidden="true"><CatIcon icon={icon} /></span>
      <div className="row-main">
        <div className="row-title">{title}</div>
        <div className="row-sub">{showDate ? `${item.date.slice(5).replace('-', '/')} · ` : ''}{sub}</div>
      </div>
      <div className="row-end">
        {split && <span className="row-sub">我的支出</span>}
        <Amount className="tx-amount" minor={amount} currency={currency} tone={tone} opts={{ sign: tone === 'none' ? 'negative' : 'never' }} />
        {split && item.kind === 'tx' && <span className="row-sub">原付款 <Amount minor={item.tx.amountMinor} currency={currency} /></span>}
        {tagIds.length > 0 && (
          <div className="chips">
            {tagIds.slice(0, 3).map((id) => {
              const tg = tags.get(id);
              return tg ? <span key={id} className="chip" style={{ ['--c' as string]: tg.color }}>{tg.name}</span> : null;
            })}
          </div>
        )}
      </div>
    </div>
  );

  if (selectMode) {
    return (
      <div className="swipe" onClick={() => onToggleSelect?.(item.id)} role="checkbox" aria-checked={selected} tabIndex={0}
        onKeyDown={(e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); onToggleSelect?.(item.id); } }}>
        <div className="swipe-content">{body}</div>
      </div>
    );
  }
  return (
    <SwipeRow onTap={edit} onEdit={edit} onDelete={() => deleteItem(item)} onLongPress={longPress} more={{ label: `${title}的更多操作`, onClick: longPress }}>
      {body}
    </SwipeRow>
  );
}

export const LedgerRow = memo(LedgerRowImpl);
