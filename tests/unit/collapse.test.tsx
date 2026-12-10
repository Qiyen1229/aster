// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Collapse, Disclosure } from '@/ui/Collapse';

let host: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  host?.remove();
  host = null;
  vi.useRealTimers();
});

function mount(node: React.ReactNode) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
  return host;
}

describe('Collapse 與 Disclosure 展開收合元件', () => {
  it('Collapse 展開立即掛載，收合時延遲至動畫結束後卸載', () => {
    vi.useFakeTimers();
    const container = mount(
      <Collapse open={false} id="panel">
        <div data-testid="inner">內容</div>
      </Collapse>,
    );
    const panel = container.querySelector('#panel') as HTMLElement;
    expect(panel.hidden).toBe(true);
    expect(container.querySelector('[data-testid="inner"]')).toBeNull();

    act(() => root!.render(
      <Collapse open={true} id="panel">
        <div data-testid="inner">內容</div>
      </Collapse>,
    ));
    expect(panel.hidden).toBe(false);
    expect(container.querySelector('[data-testid="inner"]')).not.toBeNull();

    act(() => root!.render(
      <Collapse open={false} id="panel">
        <div data-testid="inner">內容</div>
      </Collapse>,
    ));
    // 收合動畫進行中仍保留在 DOM
    expect(panel.classList.contains('is-open')).toBe(false);
    expect(container.querySelector('[data-testid="inner"]')).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(panel.hidden).toBe(true);
    expect(container.querySelector('[data-testid="inner"]')).toBeNull();
  });

  it('Disclosure 點擊切換 aria-expanded 與內容', () => {
    vi.useFakeTimers();
    const container = mount(
      <Disclosure summary="更多資訊">
        <p data-testid="body">詳細說明</p>
      </Disclosure>,
    );
    const btn = container.querySelector('button.disclosure-summary') as HTMLButtonElement;
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="body"]')).toBeNull();

    act(() => btn.click());
    expect(btn.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[data-testid="body"]')?.textContent).toBe('詳細說明');

    act(() => btn.click());
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(container.querySelector('[data-testid="body"]')).toBeNull();
  });
});
