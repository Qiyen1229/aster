// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/db/schema';
import { RemindersPage } from '@/features/home/RemindersSheet';

describe('RemindersPage 通知中心改版：收件匣單列直達不折疊', () => {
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

  it('kind=inbox 僅顯示單一摘要列不折疊，點擊即標記已讀並前往 /inbox；其他提醒直接顯示', async () => {
    const now = Date.now();
    await db.reminders.bulkPut([
      { id: 'inbox:1', kind: 'inbox', refId: '/inbox', dueAt: now, done: 0, notifiedAt: now, title: '📥 收件匣有新項目', body: '星巴克 120 元' },
      { id: 'inbox:2', kind: 'inbox', refId: '/inbox', dueAt: now - 1000, done: 0, notifiedAt: now - 1000, title: '📥 收件匣有新項目', body: '全聯 356 元' },
      { id: 'budget:1', kind: 'budget', refId: '/plan', dueAt: now - 2000, done: 0, notifiedAt: now - 2000, title: '飲食預算警示', body: '已達 85%' },
    ]);

    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={['/reminders']}>
          <Routes>
            <Route path="/reminders" element={<RemindersPage />} />
            <Route path="/inbox" element={<div>INBOX_TARGET</div>} />
          </Routes>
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
    expect(textBefore).toContain('通知中心');
    expect(textBefore).toContain('收件匣有新項目（2 則）');
    expect(textBefore).toContain('點擊前往收件匣確認');
    expect(textBefore).toContain('飲食預算警示');
    expect(textBefore).not.toContain('星巴克 120 元');
    expect(textBefore).not.toContain('全聯 356 元');

    const inboxRow = Array.from(document.querySelectorAll('.row')).find((el) =>
      el.textContent?.includes('收件匣有新項目（2 則）'),
    ) as HTMLElement | undefined;
    expect(inboxRow).toBeTruthy();

    await act(async () => {
      inboxRow!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 100, clientY: 100 }));
      inboxRow!.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 100, clientY: 100 }));
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(document.body.textContent ?? '').toContain('INBOX_TARGET');
    const updated1 = await db.reminders.get('inbox:1');
    const updated2 = await db.reminders.get('inbox:2');
    expect(updated1?.done).toBe(1);
    expect(updated2?.done).toBe(1);
  });
});
