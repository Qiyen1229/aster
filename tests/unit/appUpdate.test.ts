import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { applyServiceWorkerUpdate } from '@/services/appUpdate';

describe('applyServiceWorkerUpdate', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('收到 controllerchange 時立即重載且不重複觸發', async () => {
    const listeners = new Map<string, Set<() => void>>();
    const waitingPost = vi.fn();
    const swContainer = {
      addEventListener: (ev: string, fn: () => void) => {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        listeners.get(ev)?.delete(fn);
      },
      getRegistration: vi.fn(),
    };
    vi.stubGlobal('navigator', { serviceWorker: swContainer });

    const onReload = vi.fn();
    const updateSW = vi.fn().mockResolvedValue(undefined);
    const registration = { waiting: { postMessage: waitingPost } } as unknown as ServiceWorkerRegistration;

    await applyServiceWorkerUpdate({ updateSW, registration, fallbackMs: 2000, onReload });

    expect(updateSW).toHaveBeenCalledWith(false);
    expect(waitingPost).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
    expect(onReload).not.toHaveBeenCalled();

    listeners.get('controllerchange')?.forEach((fn) => fn());
    expect(onReload).toHaveBeenCalledTimes(1);

    // 超過 fallbackMs 不會重複重載
    vi.advanceTimersByTime(3000);
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('controllerchange 未觸發時（例如 iOS Safari PWA 遺漏），於 fallbackMs 後保險重載', async () => {
    const swContainer = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      getRegistration: vi.fn().mockResolvedValue({ waiting: { postMessage: vi.fn() } }),
    };
    vi.stubGlobal('navigator', { serviceWorker: swContainer });

    const onReload = vi.fn();
    const updateSW = vi.fn().mockRejectedValue(new Error('workbox failed'));

    await applyServiceWorkerUpdate({ updateSW, fallbackMs: 2000, onReload });
    expect(onReload).not.toHaveBeenCalled();

    vi.advanceTimersByTime(2000);
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('updateSW 卡住未結束時，仍會立即對 waiting SW 送出 SKIP_WAITING 並於 fallbackMs 後重載', async () => {
    const waitingPost = vi.fn();
    const swContainer = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      getRegistration: vi.fn(),
    };
    vi.stubGlobal('navigator', { serviceWorker: swContainer });

    const onReload = vi.fn();
    const hangingUpdateSW = vi.fn(() => new Promise<void>(() => {}));
    const registration = { waiting: { postMessage: waitingPost } } as unknown as ServiceWorkerRegistration;

    const p = applyServiceWorkerUpdate({ updateSW: hangingUpdateSW, registration, fallbackMs: 2000, onReload });
    await Promise.resolve();

    expect(hangingUpdateSW).toHaveBeenCalledWith(false);
    expect(waitingPost).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
    expect(onReload).not.toHaveBeenCalled();

    vi.advanceTimersByTime(2000);
    expect(onReload).toHaveBeenCalledTimes(1);
    void p;
  });
});
