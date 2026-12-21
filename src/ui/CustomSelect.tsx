import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { Collapse } from './Collapse';
import { Icon } from './Icon';
import { Sheet } from './Sheet';
import { DatePickerSheet, TimePickerSheet } from '@/features/add/pickers';

export interface SelectOption<T extends string | number = string> {
  value: T;
  label: string;
  group?: string;
  disabled?: boolean;
}

export function CustomSelect<T extends string | number = string>({
  id,
  value,
  onChange,
  options,
  title,
  placeholder = '請選擇',
  disabled,
  collapsibleGroups,
  className,
  style,
  'aria-label': ariaLabel,
}: {
  id?: string;
  value: T;
  onChange: (v: T) => void;
  options: SelectOption<T>[];
  title?: string;
  placeholder?: string;
  disabled?: boolean;
  /** 啟用後，各群組改為可展開／收合；預設僅展開目前選取項目所屬群組 */
  collapsibleGroups?: boolean;
  className?: string;
  style?: CSSProperties;
  'aria-label'?: string;
}) {
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const current = options.find((o) => String(o.value) === String(value));

  const grouped = useMemo(() => {
    const out: { group?: string; items: SelectOption<T>[] }[] = [];
    for (const o of options) {
      const last = out[out.length - 1];
      if (last && last.group === o.group) last.items.push(o);
      else out.push({ group: o.group, items: [o] });
    }
    return out;
  }, [options]);

  useEffect(() => {
    if (!open || !collapsibleGroups) return;
    const activeGroup = current?.group;
    setExpanded(activeGroup ? new Set([activeGroup]) : new Set());
  }, [open, collapsibleGroups, current?.group]);

  const toggleGroup = (name: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const renderOption = (o: SelectOption<T>, indent = false) => {
    const active = String(o.value) === String(value);
    return (
      <button
        key={String(o.value)}
        type="button"
        className="row"
        style={indent ? { paddingLeft: 28 } : undefined}
        disabled={o.disabled}
        aria-pressed={active}
        onClick={() => {
          onChange(o.value);
          setOpen(false);
        }}
      >
        <span className="row-main">{o.label}</span>
        {active && <span className="accent">✓</span>}
      </button>
    );
  };

  return (
    <>
      <button
        id={id}
        type="button"
        disabled={disabled}
        aria-label={ariaLabel}
        className={className ? `custom-select-btn ${className}` : 'custom-select-btn'}
        style={style}
        onClick={() => !disabled && setOpen(true)}
      >
        <span className="custom-select-label">{current?.label ?? placeholder}</span>
        <span className="custom-select-caret" aria-hidden="true">▾</span>
      </button>
      <Sheet open={open} half onClose={() => setOpen(false)} title={title || ariaLabel || '請選擇'}>
        <div className="list">
          {grouped.map((g, gi) => {
            if (!collapsibleGroups || !g.group || g.items.length <= 1) {
              return (
                <div key={`${g.group ?? 'default'}-${gi}`}>
                  {g.group && (!collapsibleGroups || g.items.length > 1) && (
                    <div className="section-title" style={{ marginTop: gi ? 10 : 0 }}>{g.group}</div>
                  )}
                  {g.items.map((o) => renderOption(o))}
                </div>
              );
            }
            const isOpen = expanded.has(g.group);
            const hasSelected = g.items.some((o) => String(o.value) === String(value));
            return (
              <div key={`${g.group}-${gi}`} className="custom-select-group">
                <button
                  type="button"
                  className="row custom-select-group-toggle"
                  aria-expanded={isOpen}
                  onClick={() => toggleGroup(g.group!)}
                >
                  <span className="row-main" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span>{g.group}</span>
                    {hasSelected && !isOpen && <span className="accent" style={{ fontSize: '0.78rem' }}>•</span>}
                  </span>
                  <span className="muted" style={{ fontSize: '0.78rem', marginRight: 2 }}>{g.items.length - 1}</span>
                  <Icon
                    name="chevronR"
                    size={16}
                    className={`row-chev custom-select-group-chev${isOpen ? ' open' : ''}`}
                  />
                </button>
                <Collapse open={isOpen}>
                  <div>
                    {g.items.map((o) => renderOption(o, true))}
                  </div>
                </Collapse>
              </div>
            );
          })}
        </div>
      </Sheet>
    </>
  );
}

export function CustomDateInput({
  id,
  value,
  onChange,
  min,
  max,
  type = 'date',
  title,
  className,
  style,
  'aria-label': ariaLabel,
}: {
  id?: string;
  value: string;
  onChange: (v: string) => void;
  min?: string;
  max?: string;
  type?: 'date' | 'time';
  title?: string;
  className?: string;
  style?: CSSProperties;
  'aria-label'?: string;
}) {
  const [open, setOpen] = useState(false);
  const pick = (v: string) => {
    let next = v;
    if (min && next < min) next = min;
    if (max && next > max) next = max;
    onChange(next);
  };

  return (
    <>
      <button
        id={id}
        type="button"
        title={title}
        aria-label={ariaLabel}
        className={className ? `custom-select-btn num ${className}` : 'custom-select-btn num'}
        style={style}
        onClick={() => setOpen(true)}
      >
        <span className="custom-select-label">{value || (type === 'time' ? '選擇時間' : '選擇日期')}</span>
        <span className="custom-select-caret" aria-hidden="true">▾</span>
      </button>
      {type === 'time' ? (
        <TimePickerSheet open={open} value={value || '09:00'} onPick={pick} onClose={() => setOpen(false)} />
      ) : (
        <DatePickerSheet open={open} value={value} onPick={pick} onClose={() => setOpen(false)} />
      )}
    </>
  );
}
