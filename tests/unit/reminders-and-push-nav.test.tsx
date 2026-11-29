// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/db/schema';
import { RemindersSheet } from '@/features/home/RemindersSheet';

describe('RemindersSheet 收件匣通知預設摺疊', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(async () => {
    await db.reminders.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
  });

  it('kind=inbox 預設摺疊為單一摘要列，點擊後才展開明細；其他提醒仍直接顯示', async () => {
    const now = Date.now();
    await db.reminders.bulkPut([
      { id: 'inbox:1', kind: 'inbox', refId: '/inbox', dueAt: now, done: 0, notifiedAt: now, title: '📥 收件匣有新項目', body: '星巴克 120 元' },
      { id: 'inbox:2', kind: 'inbox', refId: '/inbox', dueAt: now - 1000, done: 0, notifiedAt: now - 1000, title: '📥 收件匣有新項目', body: '全聯 356 元' },
      { id: 'budget:1', kind: 'budget', refId: '/plan', dueAt: now - 2000, done: 0, notifiedAt: now - 2000, title: '飲食預算警示', body: '已達 85%' },
    ]);

    await act(async () => {
      root!.render(
        <MemoryRouter>
          <RemindersSheet open onClose={() => {}} />
        </MemoryRouter>,
      );
    });
    const deadline = Date.now() + 2000;
    while (!(document.body.textContent ?? '').includes('收件匣有新項目（2 則）') && Date.now() < deadline) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 25));
      });
    }

    const textBefore = document.body.textContent ?? '';
    expect(textBefore).toContain('收件匣有新項目（2 則）');
    expect(textBefore).toContain('飲食預算警示');
    expect(textBefore).not.toContain('星巴克 120 元');
    expect(textBefore).not.toContain('全聯 356 元');

    const toggleRow = Array.from(document.querySelectorAll('[role="button"]')).find((el) =>
      el.textContent?.includes('收件匣有新項目（2 則）'),
    ) as HTMLElement | undefined;
    expect(toggleRow).toBeTruthy();

    await act(async () => {
      toggleRow!.click();
    });

    const textAfter = document.body.textContent ?? '';
    expect(textAfter).toContain('星巴克 120 元');
    expect(textAfter).toContain('全聯 356 元');
  });
});
