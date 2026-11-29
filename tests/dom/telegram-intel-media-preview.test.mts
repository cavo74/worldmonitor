import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  desktop: false,
  load: vi.fn<(item: { id: string }) => Promise<string | null>>(),
}));
vi.mock('@/services/runtime', async () => ({
  ...(await vi.importActual<typeof import('@/services/runtime')>('@/services/runtime')),
  isDesktopRuntime: () => state.desktop,
}));
vi.mock('@/services/telegram-intel', async () => ({
  ...(await vi.importActual<typeof import('@/services/telegram-intel')>('@/services/telegram-intel')),
  loadTelegramMediaPreview: state.load,
}));

import { initTestI18n } from './helpers/i18n.mts';
import { TelegramIntelPanel } from '@/components/TelegramIntelPanel';
import type { TelegramItem } from '@/services/telegram-intel';

beforeAll(async () => {
  await initTestI18n();
});

beforeEach(() => {
  // happy-dom's observer never reports an intersection; without one the panel
  // loads at once, which is the path most tests exercise.
  vi.stubGlobal('IntersectionObserver', undefined);
});

afterEach(() => {
  document.body.innerHTML = '';
  state.desktop = false;
  state.load.mockReset();
  vi.unstubAllGlobals();
});

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

function render(overrides: Partial<TelegramItem>): HTMLElement {
  const panel = new TelegramIntelPanel();
  document.body.appendChild(panel.getElement());
  const item: TelegramItem = {
    id: 'deepstateua:42',
    source: 'telegram',
    channel: 'deepstateua',
    channelTitle: 'DeepState',
    url: 'https://t.me/deepstateua/42',
    ts: '2026-11-29T10:00:00.000Z',
    text: 'Front line update',
    topic: 'conflict',
    tags: [],
    earlySignal: true,
    ...overrides,
  };
  panel.setData({
    source: 'telegram', earlySignal: true, enabled: true, count: 1,
    updatedAt: new Date().toISOString(),
    items: [item],
  });
  return panel.getElement();
}

describe('TelegramIntelPanel media preview', () => {
  it('shows a photo thumbnail that links to the post on Telegram', async () => {
    state.load.mockResolvedValue('blob:https://worldmonitor.app/thumb-1');
    const root = render({ mediaKind: 'photo' });
    await flush();
    const link = root.querySelector<HTMLAnchorElement>('a.telegram-intel-thumb');
    expect(link).not.toBeNull();
    expect(link!.getAttribute('href')).toBe('https://t.me/deepstateua/42');
    expect(link!.getAttribute('target')).toBe('_blank');
    expect(link!.getAttribute('rel')).toBe('noopener noreferrer');
    expect(link!.classList.contains('is-video')).toBe(false);
    expect(link!.querySelector('.telegram-intel-thumb-play')).toBeNull();
    // Loaded through the authenticated fetch path, never a bare <img src> to the API.
    expect(state.load).toHaveBeenCalledWith(expect.objectContaining({ id: 'deepstateua:42', mediaKind: 'photo' }));
    const image = link!.querySelector<HTMLImageElement>('img.telegram-intel-thumb-image');
    expect(image!.getAttribute('src')).toBe('blob:https://worldmonitor.app/thumb-1');
  });

  it('marks a video thumbnail with a play badge', () => {
    state.load.mockResolvedValue('blob:https://worldmonitor.app/thumb-2');
    const link = render({ mediaKind: 'video' }).querySelector<HTMLAnchorElement>('a.telegram-intel-thumb');
    expect(link!.classList.contains('is-video')).toBe(true);
    expect(link!.querySelector('.telegram-intel-thumb-play')).not.toBeNull();
  });

  it('removes the preview when there is no thumbnail to load', async () => {
    state.load.mockResolvedValue(null);
    const root = render({ mediaKind: 'photo' });
    await flush();
    expect(root.querySelector('.telegram-intel-thumb')).toBeNull();
    expect(root.querySelector('.telegram-intel-text')?.textContent).toContain('Front line update');
  });

  it('removes the preview when the loaded image cannot be decoded', async () => {
    state.load.mockResolvedValue('blob:https://worldmonitor.app/broken');
    const root = render({ mediaKind: 'photo' });
    await flush();
    root.querySelector('img.telegram-intel-thumb-image')!.dispatchEvent(new Event('error'));
    expect(root.querySelector('.telegram-intel-thumb')).toBeNull();
  });

  it('waits until the post nears the viewport before loading', async () => {
    const observers: Array<{ callback: IntersectionObserverCallback; targets: Element[] }> = [];
    vi.stubGlobal('IntersectionObserver', class {
      private readonly record: { callback: IntersectionObserverCallback; targets: Element[] };
      constructor(callback: IntersectionObserverCallback) {
        this.record = { callback, targets: [] };
        observers.push(this.record);
      }
      observe(target: Element) { this.record.targets.push(target); }
      unobserve(target: Element) { this.record.targets = this.record.targets.filter(t => t !== target); }
      disconnect() { this.record.targets = []; }
    });
    state.load.mockResolvedValue('blob:https://worldmonitor.app/thumb-3');
    const root = render({ mediaKind: 'photo' });
    await flush();
    expect(state.load).not.toHaveBeenCalled();

    const observer = observers.at(-1)!;
    const target = observer.targets[0]!;
    observer.callback([{ isIntersecting: true, target } as unknown as IntersectionObserverEntry], {} as IntersectionObserver);
    await flush();
    expect(state.load).toHaveBeenCalledTimes(1);
    expect(observer.targets).not.toContain(target);
    expect(root.querySelector('img.telegram-intel-thumb-image')!.getAttribute('src')).toBe('blob:https://worldmonitor.app/thumb-3');
  });

  it('renders no preview for text posts, unsafe post URLs, or the desktop app', () => {
    state.load.mockResolvedValue('blob:https://worldmonitor.app/unused');
    expect(render({}).querySelector('.telegram-intel-thumb')).toBeNull();
    expect(render({ mediaKind: 'photo', url: 'javascript:alert(1)' }).querySelector('.telegram-intel-thumb')).toBeNull();
    state.desktop = true;
    expect(render({ mediaKind: 'photo' }).querySelector('.telegram-intel-thumb')).toBeNull();
    expect(state.load).not.toHaveBeenCalled();
  });
});
