/**
 * 共用的「自動改名與分類規則」編輯抽屜：
 * 供「自動分類規則頁」、「自動入帳偏好頁」與「收件匣（一鍵存為規則）」共用，避免重複邏輯。
 */
import { db } from '@/db/schema';
import type { Category, CategoryKind, CategoryRule, RuleStatus } from '@/db/types';
import { categoryLabel, useAccounts, useCategories, useTags } from '@/app/hooks';
import { deleteRule, findDuplicateRule, saveRule } from '@/services/autocat';
import { ask, useUI } from '@/stores/ui';
import { Segmented } from '@/ui/controls';
import { AccountField, CategoryField, SelectField, SwitchField, TextField } from '@/ui/form';
import { Sheet } from '@/ui/Sheet';
import { Disclosure } from '@/ui/Collapse';

export type RuleDraft = Omit<CategoryRule, 'id' | 'createdAt' | 'updatedAt' | 'hits'> & { id?: string };

export const blankRule = (kind: CategoryKind = 'expense', categoryId = '', keyword = '', renameNote = ''): RuleDraft => ({
  keyword,
  match: 'contains',
  kind,
  renameNote,
  categoryId,
  tagIds: [],
  priority: 100,
  enabled: true,
});

export const RULE_MATCH_LABEL = { contains: '包含', equals: '完全相同', regex: '正規表示式' } as const;

export function ruleTargetSummary(r: Pick<CategoryRule, 'renameNote' | 'categoryId' | 'accountId' | 'tagIds'>, catMap: Map<string, Category>): string {
  const parts: string[] = [];
  if (r.renameNote?.trim()) parts.push(`改名「${r.renameNote.trim()}」`);
  if (r.categoryId) parts.push(categoryLabel(catMap, r.categoryId));
  if (r.accountId) parts.push('指定帳戶');
  if (r.tagIds?.length) parts.push(`${r.tagIds.length} 個標籤`);
  return parts.join(' · ') || '（未指定）';
}

export function RuleEditorSheet({ draft, onChange, onClose, onSaved }: {
  draft: RuleDraft | null;
  onChange: (next: RuleDraft | null) => void;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const { all: cats, map: catMap } = useCategories();
  const { list: tags } = useTags();
  const { list: accounts } = useAccounts();

  const save = async () => {
    if (!draft) return;
    const kw = draft.keyword.trim();
    const source = draft.source?.trim() || undefined;
    const card = draft.card?.trim() || undefined;
    const merchantAlias = draft.merchantAlias?.trim() || undefined;
    const currency = draft.currency?.trim().toUpperCase() || undefined;
    if (!kw && !merchantAlias && !card && !source) {
      useUI.getState().showSnack({ text: '請輸入關鍵字或至少一項情境條件' });
      return;
    }
    if (!draft.renameNote?.trim() && !draft.categoryId && !draft.accountId && !draft.tagIds?.length) {
      useUI.getState().showSnack({ text: '請至少指定名稱、分類、帳戶或標籤其中一項' });
      return;
    }
    if (draft.match === 'regex' && kw) {
      try { new RegExp(kw); } catch { useUI.getState().showSnack({ text: '正規表示式格式錯誤' }); return; }
    }
    let nextStatus: RuleStatus | undefined = draft.status;
    let statusReason = draft.statusReason;
    if (draft.enabled && (draft.status === 'paused' || draft.status === 'retired')) {
      nextStatus = 'active';
      statusReason = '從規則編輯器恢復啟用';
    } else if (!draft.enabled && (!draft.status || draft.status === 'active' || draft.status === 'shadow')) {
      nextStatus = 'paused';
      statusReason = '從規則編輯器暫停';
    }
    const normalizedDraft = {
      ...draft,
      keyword: kw,
      source,
      card,
      merchantAlias,
      currency,
      status: nextStatus,
      statusReason,
      renameNote: draft.renameNote?.trim() || undefined,
    };
    try {
      const existing = await db.rules.toArray();
      if (findDuplicateRule(existing, normalizedDraft)) {
        if (!(await ask('已有條件相同的規則，確定仍要儲存嗎？'))) return;
      }
      await saveRule(normalizedDraft);
      onClose();
      useUI.getState().showSnack({ text: '已儲存規則' });
      onSaved?.();
    } catch (e) { useUI.getState().showSnack({ text: (e as Error).message }); }
  };

  return (
    <Sheet open={!!draft} onClose={onClose} title={draft?.id ? '編輯規則' : '新增規則'}
      right={<button className="accent" onClick={() => void save()}>儲存</button>}>
      {draft && (
        <>
          <div className="section-title" style={{ marginTop: 4 }}>1. 符合條件</div>
          <div className="list">
            <TextField label="關鍵字" value={draft.keyword} onChange={(v) => onChange({ ...draft, keyword: v })} placeholder="例如：遠東百貨板橋分公司" maxLength={80} />
            <TextField label="排除關鍵字" value={draft.excludeKeyword ?? ''} onChange={(v) => onChange({ ...draft, excludeKeyword: v || undefined })} placeholder="選填，如：停車、退貨" maxLength={80} />
            <SelectField label="比對方式" value={draft.match} onChange={(v) => onChange({ ...draft, match: v })}
              options={(Object.keys(RULE_MATCH_LABEL) as RuleDraft['match'][]).map((k) => ({ value: k, label: RULE_MATCH_LABEL[k] }))} />
            <div className="field">
              <span className="label">金額範圍</span>
              <input inputMode="decimal" placeholder="最低" style={{ width: 84, minWidth: 0, flex: '0 1 84px', textAlign: 'right' }} value={draft.minAmount ?? ''}
                onChange={(e) => { const n = Number(e.target.value); onChange({ ...draft, minAmount: e.target.value.trim() && Number.isFinite(n) ? n : undefined }); }} />
              <span className="muted">～</span>
              <input inputMode="decimal" placeholder="最高" style={{ width: 84, minWidth: 0, flex: '0 1 84px', textAlign: 'right' }} value={draft.maxAmount ?? ''}
                onChange={(e) => { const n = Number(e.target.value); onChange({ ...draft, maxAmount: e.target.value.trim() && Number.isFinite(n) ? n : undefined }); }} />
            </div>
            <Disclosure
              summary="進階情境條件（來源／卡別／商家別名／幣別）"
              className="settings-danger-fold rule-context-fold"
              defaultOpen={Boolean(draft.source || draft.card || draft.merchantAlias || draft.currency)}
            >
              <SelectField
                label="來源限定"
                value={draft.source ?? ''}
                onChange={(v) => onChange({ ...draft, source: v || undefined })}
                options={[
                  { value: '', label: '不限' },
                  { value: 'notify', label: '通知' },
                  { value: 'email', label: 'Email' },
                  { value: 'applepay', label: 'Apple Pay' },
                  { value: 'line', label: 'LINE' },
                ]}
              />
              <TextField label="卡別／末四碼" value={draft.card ?? ''} onChange={(v) => onChange({ ...draft, card: v || undefined })} placeholder="例如：中信LINE Pay 或 8899" maxLength={60} />
              <TextField label="商家別名" value={draft.merchantAlias ?? ''} onChange={(v) => onChange({ ...draft, merchantAlias: v || undefined })} placeholder="例如：星巴克（留空不限）" maxLength={60} />
              <TextField label="幣別限定" value={draft.currency ?? ''} onChange={(v) => onChange({ ...draft, currency: v || undefined })} placeholder="例如：JPY、USD（留空不限）" maxLength={8} />
            </Disclosure>
          </div>

          <div className="section-title">2. 套用結果</div>
          <div className="list">
            <TextField label="改寫名稱" value={draft.renameNote ?? ''} onChange={(v) => onChange({ ...draft, renameNote: v })} placeholder="例如：牛肉麵（留空不改名）" maxLength={60} />
            <div className="row" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
              <Segmented value={draft.kind} ariaLabel="適用類型" onChange={(v) => onChange({ ...draft, kind: v, categoryId: catMap.get(draft.categoryId)?.kind === v ? draft.categoryId : '' })}
                options={[{ value: 'expense', label: '支出' }, { value: 'income', label: '收入' }, { value: 'any', label: '兩者' }]} />
            </div>
            <CategoryField value={draft.categoryId} onChange={(v) => onChange({ ...draft, categoryId: v, kind: v ? catMap.get(v)?.kind ?? draft.kind : draft.kind })} categories={cats}
              kind={draft.kind === 'income' ? 'income' : draft.kind === 'expense' ? 'expense' : catMap.get(draft.categoryId)?.kind ?? 'expense'} allowEmpty emptyLabel="不指定（依原本判斷）" />
          </div>
          <Disclosure
            summary="進階設定（帳戶／優先順序／啟用狀態／標籤）"
            className="settings-danger-fold rule-context-fold"
            style={{ marginTop: 8 }}
            defaultOpen={Boolean(draft.accountId || draft.priority !== 100 || !draft.enabled || draft.tagIds?.length)}
          >
            <div className="list" style={{ marginTop: 8 }}>
              <AccountField label="指定帳戶" value={draft.accountId ?? ''} onChange={(v) => onChange({ ...draft, accountId: v || undefined })} accounts={accounts} allowEmpty emptyLabel="不指定" />
              <SelectField label="優先順序" value={draft.priority} onChange={(v) => onChange({ ...draft, priority: v })}
                options={[{ value: 10, label: '最高' }, { value: 50, label: '高' }, { value: 100, label: '一般' }, { value: 200, label: '低' }]} />
              <SwitchField label="啟用" checked={draft.enabled} onChange={(v) => onChange({
                ...draft,
                enabled: v,
                status: v
                  ? (draft.status === 'paused' || draft.status === 'retired' ? 'active' : draft.status)
                  : (draft.status !== 'retired' ? 'paused' : draft.status),
                statusReason: v
                  ? (draft.status === 'paused' || draft.status === 'retired' ? '從規則編輯器恢復啟用' : draft.statusReason)
                  : (draft.status !== 'retired' ? '從規則編輯器暫停' : draft.statusReason),
              })} />
            </div>
            {tags.length > 0 && (
              <>
                <div className="section-title">同時加上標籤</div>
                <div className="chips" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, margin: '0 4px 12px' }}>
                  {tags.map((t) => {
                    const on = draft.tagIds?.includes(t.id) ?? false;
                    return <button key={t.id} className="pill" aria-pressed={on} onClick={() => onChange({ ...draft, tagIds: on ? draft.tagIds!.filter((x) => x !== t.id) : [...(draft.tagIds ?? []), t.id] })}>#{t.name}</button>;
                  })}
                </div>
              </>
            )}
          </Disclosure>
          {draft.id && (
            <button className="btn danger" style={{ width: '100%' }} onClick={async () => {
              if (!await ask('刪除這條規則？')) return;
              await deleteRule(draft.id!);
              onClose();
            }}>刪除規則</button>
          )}
        </>
      )}
    </Sheet>
  );
}
