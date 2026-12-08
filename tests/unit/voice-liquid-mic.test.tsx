// @vitest-environment jsdom
import React, { act } from 'react';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const voiceState = {
  open: true,
  hold: false,
  listening: false,
  keyboard: false,
  text: '',
  hint: '',
  busy: false,
  prompt: false,
};

const startListeningMock = vi.fn();
const stopListeningMock = vi.fn();
const transcribeCurrentRecordingMock = vi.fn(async () => undefined);
const submitVoiceMock = vi.fn(async () => true);
const closeVoiceMock = vi.fn();
const setVoiceTextMock = vi.fn();
const voiceLevelMock = { current: 0 };

vi.mock('@/app/hooks', () => ({
  useAccounts: () => ({ map: new Map() }),
  useCategories: () => ({ map: new Map() }),
}));

vi.mock('@/services/quickentry', () => ({
  draftsFromText: vi.fn(async () => []),
}));

vi.mock('@/services/voice', () => {
  const useVoice = Object.assign(() => ({ ...voiceState }), {
    setState: (patch: Partial<typeof voiceState>) => {
      Object.assign(voiceState, patch);
    },
    getState: () => voiceState,
  });
  return {
    useVoice,
    voiceLevel: voiceLevelMock,
    voiceSupported: () => true,
    startListening: () => startListeningMock(),
    stopListening: () => stopListeningMock(),
    transcribeCurrentRecording: () => transcribeCurrentRecordingMock(),
    submitVoice: () => submitVoiceMock(),
    closeVoice: () => closeVoiceMock(),
    setVoiceText: (t: string) => setVoiceTextMock(t),
  };
});

const { VoiceSheet } = await import('@/features/home/VoiceSheet');

let host: HTMLDivElement;
let root: Root;

function renderSheet() {
  act(() => {
    root.render(React.createElement(VoiceSheet));
  });
}

beforeEach(() => {
  Object.assign(voiceState, {
    open: true,
    hold: false,
    listening: false,
    keyboard: false,
    text: '',
    hint: '',
    busy: false,
    prompt: false,
  });
  voiceLevelMock.current = 0;
  startListeningMock.mockReset();
  stopListeningMock.mockReset();
  transcribeCurrentRecordingMock.mockReset().mockResolvedValue(undefined);
  submitVoiceMock.mockReset().mockResolvedValue(true);
  closeVoiceMock.mockReset();
  setVoiceTextMock.mockReset();

  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });

  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  vi.useRealTimers();
  act(() => {
    root.unmount();
  });
  host.remove();
});

describe('LiquidGlassMic 液態玻璃錄音膠囊', () => {
  it('移除 canvas 波形條，閒置時顯示圓形玻璃麥克風鈕且點擊開始錄音', () => {
    renderSheet();
    expect(document.body.querySelector('canvas.voice-wave')).toBeNull();

    const mic = document.body.querySelector<HTMLButtonElement>('button.voice-lg-mic');
    expect(mic).not.toBeNull();
    expect(mic?.getAttribute('aria-pressed')).toBe('false');
    expect(mic?.getAttribute('aria-label')).toBe('開始錄音');
    expect(mic?.getAttribute('data-recording')).toBe('false');

    act(() => {
      mic?.click();
    });
    expect(startListeningMock).toHaveBeenCalledTimes(1);
  });

  it('錄音中展開膠囊並顯示 mm:ss 計時，點擊停止並轉文字', () => {
    vi.useFakeTimers();
    voiceState.listening = true;
    renderSheet();

    const mic = document.body.querySelector<HTMLButtonElement>('button.voice-lg-mic');
    expect(mic?.getAttribute('data-recording')).toBe('true');
    expect(mic?.getAttribute('aria-pressed')).toBe('true');
    expect(mic?.getAttribute('aria-label')).toBe('停止並辨識');
    expect(document.body.querySelector('.voice-lg-timer')?.textContent).toBe('00:00');

    act(() => {
      vi.advanceTimersByTime(1100);
    });
    expect(document.body.querySelector('.voice-lg-timer')?.textContent).toBe('00:01');

    act(() => {
      mic?.click();
    });
    expect(transcribeCurrentRecordingMock).toHaveBeenCalledTimes(1);
  });

  it('長按模式（hold=true）保留置中膠囊與計時，並隱藏左右 ✕/✓ 按鈕', () => {
    voiceState.hold = true;
    voiceState.listening = true;
    renderSheet();

    const actions = document.body.querySelector('.voice-actions.hold');
    expect(actions).not.toBeNull();
    expect(document.body.querySelector('button[aria-label="取消"]')).toBeNull();
    expect(document.body.querySelector('button[aria-label="完成並入帳"]')).toBeNull();
    expect(actions?.querySelector('.voice-lg-mic')).not.toBeNull();
    expect(document.body.querySelector('.voice-lg-timer')?.textContent).toBe('00:00');
  });

  it('前景文字層與玻璃折射層分離，按鈕本體與前景層不套用 SVG filter', () => {
    voiceState.listening = true;
    renderSheet();

    const mic = document.body.querySelector<HTMLButtonElement>('.voice-lg-mic');
    const shell = document.body.querySelector<HTMLElement>('.voice-lg-shell');
    const refract = document.body.querySelector<HTMLElement>('.voice-lg-refract');
    const fg = document.body.querySelector<HTMLElement>('.voice-lg-fg');

    expect(shell).not.toBeNull();
    expect(refract).not.toBeNull();
    expect(fg).not.toBeNull();
    expect(shell?.contains(fg!)).toBe(false);
    expect(mic?.style.filter || '').toBe('');
    expect(fg?.style.filter || '').toBe('');
    expect(refract?.style.filter).toContain('url(#lg-voice-');
  });

  it('prefers-reduced-motion 開啟時顯示靜態膠囊與計時並停用 SVG filter', () => {
    window.matchMedia = vi.fn((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })) as unknown as typeof window.matchMedia;

    voiceState.listening = true;
    renderSheet();

    const refract = document.body.querySelector<HTMLElement>('.voice-lg-refract');
    expect(refract?.style.filter || '').toBe('');
    expect(document.body.querySelector('.voice-lg-timer')?.textContent).toBe('00:00');
  });
});
