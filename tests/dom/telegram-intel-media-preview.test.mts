import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ desktop: false }));
vi.mock('@/services/runtime', async () => ({
  ...(await vi.importActual<typeof import('@/services/runtime')>('@/services/runtime')),
  isDesktopRuntime: () => state.desktop,
}));

import { initTestI18n } from './helpers/i18n.mts';
import { TelegramIntelPanel } from '@/components/TelegramIntelPanel';
import type { TelegramItem } from '@/services/telegram-intel';

beforeAll(async () => {
  await initTestI18n();
});

afterEach(() => {
  document.body.innerHTML = '';
  state.desktop = false;
});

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
  it('shows a photo thumbnail that links to the post on Telegram', () => {
    const root = render({ mediaKind: 'photo' });
    const link = root.querySelector<HTMLAnchorElement>('a.telegram-intel-thumb');
    expect(link).not.toBeNull();
    expect(link!.getAttribute('href')).toBe('https://t.me/deepstateua/42');
    expect(link!.getAttribute('target')).toBe('_blank');
    expect(link!.getAttribute('rel')).toBe('noopener noreferrer');
    expect(link!.classList.contains('is-video')).toBe(false);
    expect(link!.querySelector('.telegram-intel-thumb-play')).toBeNull();
    const image = link!.querySelector<HTMLImageElement>('img.telegram-intel-thumb-image');
    expect(image!.getAttribute('src')).toMatch(/\/api\/telegram-feed\?mode=media&id=deepstateua%3A42$/);
  });

  it('marks a video thumbnail with a play badge', () => {
    const link = render({ mediaKind: 'video' }).querySelector<HTMLAnchorElement>('a.telegram-intel-thumb');
    expect(link!.classList.contains('is-video')).toBe(true);
    expect(link!.querySelector('.telegram-intel-thumb-play')).not.toBeNull();
  });

  it('removes the preview when the thumbnail fails to load', () => {
    const root = render({ mediaKind: 'photo' });
    root.querySelector('img.telegram-intel-thumb-image')!.dispatchEvent(new Event('error'));
    expect(root.querySelector('.telegram-intel-thumb')).toBeNull();
    expect(root.querySelector('.telegram-intel-text')?.textContent).toContain('Front line update');
  });

  it('renders no preview for text posts, unsafe post URLs, or the desktop app', () => {
    expect(render({}).querySelector('.telegram-intel-thumb')).toBeNull();
    expect(render({ mediaKind: 'photo', url: 'javascript:alert(1)' }).querySelector('.telegram-intel-thumb')).toBeNull();
    state.desktop = true;
    expect(render({ mediaKind: 'photo' }).querySelector('.telegram-intel-thumb')).toBeNull();
  });
});
