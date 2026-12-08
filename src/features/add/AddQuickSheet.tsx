import { useCallback, useEffect, useRef, type ButtonHTMLAttributes } from 'react';
import type { Account, Category } from '@/db/types';
import { formatMoney } from '@/domain/money';
import type { NoteSuggestion } from '@/domain/notesuggest';
import { pinTransaction, unpin } from '@/db/repo/pinned';
import { useUI } from '@/stores/ui';
import { CatIcon } from '@/ui/CatIcon';
import { EmptyState } from '@/ui/controls';
import { Icon } from '@/ui/Icon';
import { Sheet } from '@/ui/Sheet';

export interface AddQuickSheetProps {
  open: boolean;
  onClose: () => void;
  pinType: 'expense' | 'income' | null;
  hasCurPin: boolean;
  pinChanged: boolean;
  pinName: string;
  canPin: boolean;
  categoryId: string;
  account: Account | undefined;
  amountMinor: number;
  txCurrency: string;
  editing: boolean;
  catMap: Map<string, Category>;
  accMap: Map<string, Account>;
  pinnedSugs: NoteSuggestion[];
  recentSugs: NoteSuggestion[];
  onDoPin: () => void;
  onDuplicateAsNew: () => void;
  onApplySuggestion: (s: NoteSuggestion) => void;
  onLongPressSuggestion: (s: NoteSuggestion) => void;
}

export function AddQuickSheet({
  open,
  onClose,
  pinType,
  hasCurPin,
  pinChanged,
  pinName,
  canPin,
  categoryId,
  account,
  amountMinor,
  txCurrency,
  editing,
  catMap,
  accMap,
  pinnedSugs,
  recentSugs,
  onDoPin,
  onDuplicateAsNew,
  onApplySuggestion,
  onLongPressSuggestion,
}: AddQuickSheetProps) {
  return (
    <Sheet open={open} onClose={onClose} title="常用與釘選">
      {pinType && (
        <div className="quick-hero">
          <button
            type="button"
            className={`quick-pin-hero${hasCurPin && !pinChanged ? ' active' : ''}`}
            onClick={onDoPin}
          >
            <span className="quick-pin-ico" aria-hidden="true"><Icon name="pin" size={18} /></span>
            <span className="quick-pin-main">
              <strong>
                {hasCurPin && !pinChanged ? `取消釘選「${pinName}」` : hasCurPin ? `更新釘選「${pinName}」` : '釘選目前這筆'}
              </strong>
              <span>
                {canPin
                  ? `${catMap.get(categoryId)?.name ?? ''}${account ? ` · ${account.name}` : ''}`
                  : '輸入金額並選好分類與帳戶即可固定為常用'}
              </span>
            </span>
            <span className="quick-pin-badge">
              {canPin ? formatMoney(amountMinor, txCurrency) : '需先填金額'}
            </span>
          </button>
          {editing && (
            <div className="quick-secondary-actions">
              <button type="button" className="quick-sub-act" onClick={onDuplicateAsNew}>
                <Icon name="copy" size={15} />
                <span>複製為新的一筆</span>
              </button>
            </div>
          )}
        </div>
      )}

      {pinnedSugs.length === 0 && recentSugs.length === 0 ? (
        <EmptyState emoji="⚡" title="還沒有常用或釘選項目" text="常記的項目會自動出現在這裡，也可以把目前的記帳釘選起來。" />
      ) : (
        <div className="quick-sections" aria-label="常用與釘選列表">
          <section className="quick-section" aria-label="已釘選項目">
            <div className="quick-sec-head">
              <span className="quick-sec-title">📌 已釘選</span>
              <span className="quick-sec-count">{pinnedSugs.length}</span>
            </div>
            {pinnedSugs.length > 0 ? (
              <div className="quick-list is-pinned">
                {pinnedSugs.map((x) => {
                  const c = catMap.get(x.categoryId);
                  const acc = accMap.get(x.accountId);
                  return (
                    <div key={`pin:${x.pinnedId ?? x.note}`} className="quick-item is-pinned">
                      <LongPressButton
                        className="quick-item-tap"
                        onClick={() => { onApplySuggestion(x); onClose(); }}
                        onLongPress={() => onLongPressSuggestion(x)}
                        aria-label={`釘選的 ${x.note}，${formatMoney(x.amountMinor, x.currency)}，${c?.name ?? ''}`}
                      >
                        <span className="cat-icon sm" style={{ ['--c' as string]: c?.color ?? 'var(--accent)' }}>
                          <CatIcon icon={c?.icon ?? '📌'} size={17} />
                        </span>
                        <span className="quick-item-main">
                          <strong>{x.note}</strong>
                          <span className="quick-item-meta">
                            {c?.name ?? '未分類'}{acc ? ` · ${acc.name}` : ''}
                          </span>
                        </span>
                        <span className="quick-item-amt num">{formatMoney(x.amountMinor, x.currency)}</span>
                      </LongPressButton>
                      <button
                        type="button"
                        className="quick-item-act is-pinned"
                        title={`取消釘選「${x.note}」`}
                        aria-label={`取消釘選「${x.note}」`}
                        onClick={() => void unpin(x.pinnedId!).then(() => useUI.getState().showSnack({ text: `已取消釘選「${x.note}」` }))}
                      >
                        <Icon name="pin" size={15} />
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="quick-empty-pin">尚未釘選項目，可點擊上方「釘選目前這筆」或下方圖釘快速固定</div>
            )}
          </section>

          {recentSugs.length > 0 && (
            <section className="quick-section" aria-label="最近常用項目">
              <div className="quick-sec-head">
                <span className="quick-sec-title">🕘 最近常用</span>
                <span className="quick-sec-count">{recentSugs.length}</span>
              </div>
              <div className="quick-list">
                {recentSugs.map((x) => {
                  const c = catMap.get(x.categoryId);
                  const acc = accMap.get(x.accountId);
                  return (
                    <div key={`rec:${x.note}:${x.categoryId}`} className="quick-item">
                      <LongPressButton
                        className="quick-item-tap"
                        onClick={() => { onApplySuggestion(x); onClose(); }}
                        onLongPress={() => onLongPressSuggestion(x)}
                        aria-label={`${x.note}，${formatMoney(x.amountMinor, x.currency)}，${c?.name ?? ''}`}
                      >
                        <span className="cat-icon sm" style={{ ['--c' as string]: c?.color ?? '#8E8E93' }}>
                          <CatIcon icon={c?.icon ?? '🕘'} size={17} />
                        </span>
                        <span className="quick-item-main">
                          <strong>{x.note}</strong>
                          <span className="quick-item-meta">
                            {c?.name ?? '未分類'}{acc ? ` · ${acc.name}` : ''}
                          </span>
                        </span>
                        <span className="quick-item-amt num">{formatMoney(x.amountMinor, x.currency)}</span>
                      </LongPressButton>
                      <button
                        type="button"
                        className="quick-item-act"
                        title={`釘選「${x.note}」`}
                        aria-label={`釘選「${x.note}」`}
                        onClick={() => void pinTransaction({
                          type: pinType ?? 'expense', note: x.note, amountMinor: x.amountMinor, currency: x.currency,
                          categoryId: x.categoryId, accountId: x.accountId, tagIds: x.tagIds,
                        }).then(
                          () => useUI.getState().showSnack({ text: `已釘選「${x.note}」` }),
                          (e: Error) => useUI.getState().showSnack({ text: e.message }),
                        )}
                      >
                        <Icon name="pin" size={15} />
                      </button>
                    </div>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      )}
    </Sheet>
  );
}

/**
 * 支援長按（約 0.45 秒）的按鈕：長按成立後放開不會再觸發點擊，手指移動超過 8px 視為捲動、取消長按。
 */
export function LongPressButton({ children, onClick, onLongPress, ...rest }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onClick'> & {
  onClick: () => void;
  onLongPress: () => void;
}) {
  const timer = useRef<number | undefined>(undefined);
  const fired = useRef(false);
  const start = useRef<{ x: number; y: number } | null>(null);
  const clear = useCallback(() => { window.clearTimeout(timer.current); timer.current = undefined; }, []);
  useEffect(() => clear, [clear]);
  return (
    <button
      type="button"
      {...rest}
      onPointerDown={(e) => {
        fired.current = false;
        start.current = { x: e.clientX, y: e.clientY };
        clear();
        timer.current = window.setTimeout(() => { fired.current = true; navigator.vibrate?.(12); onLongPress(); }, 450);
      }}
      onPointerMove={(e) => { if (start.current && Math.hypot(e.clientX - start.current.x, e.clientY - start.current.y) > 8) clear(); }}
      onPointerUp={clear} onPointerLeave={clear} onPointerCancel={clear}
      onContextMenu={(e) => e.preventDefault()}
      onClick={() => { if (fired.current) { fired.current = false; return; } onClick(); }}
    >
      {children}
    </button>
  );
}
