/**
 * A self-hosted install serves every variant from its own origin, like a
 * loopback dev host. The switcher used to navigate there to the public
 * tech./finance./… subdomains, taking the user off their install. These tests
 * pin the host split three places must agree on: the runtime helper, the
 * SITE_VARIANT read, and the pre-paint script in index.html.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const IN_PLACE_HOSTS = ['localhost', '127.0.0.1', 'worldmonitor.example.org', 'monitor.local', 'WorldMonitor.Example.ORG.'];
const NAVIGATING_HOSTS = ['worldmonitor.app', 'www.worldmonitor.app', 'tech.worldmonitor.app', 'api.worldmonitor.app', 'wm-git-branch.vercel.app'];

function memoryStorage(seed: Record<string, string>): Storage {
  const map = new Map(Object.entries(seed));
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => { map.delete(key); },
    setItem: (key: string, value: string) => { map.set(key, String(value)); },
  } as Storage;
}

async function siteVariantOn(hostname: string, stored: string | null): Promise<string> {
  vi.stubGlobal('localStorage', memoryStorage(stored ? { 'worldmonitor-variant': stored } : {}));
  vi.stubGlobal('location', { protocol: 'https:', host: hostname, hostname, origin: `https://${hostname}` });
  vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0' });
  vi.resetModules();
  const { SITE_VARIANT } = await import('@/config/variant');
  return SITE_VARIANT;
}

function prepaintVariantOn(hostname: string, stored: string | null): string | undefined {
  const html = readFileSync(resolve(__dirname, '../../index.html'), 'utf8');
  const script = html.match(/<script data-wm-prepaint>([\s\S]*?)<\/script>/)![1]!;
  const storage = memoryStorage(stored ? { 'worldmonitor-variant': stored } : {});
  const root = document.createElement('html');
  const fakeDocument = { documentElement: root };
  const fakeWindow = { self: 1, top: 1, matchMedia: () => ({ matches: false }) };
  new Function('location', 'localStorage', 'document', 'window', script)(
    { hostname }, storage, fakeDocument, fakeWindow,
  );
  return root.dataset.variant;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('self-hosted variant switching', () => {
  it('classifies loopback and self-hosted origins as in-place, public and preview origins as navigating', async () => {
    const { switchesVariantInPlace } = await import('@/config/variant');
    for (const host of IN_PLACE_HOSTS) expect(switchesVariantInPlace(host), host).toBe(true);
    for (const host of NAVIGATING_HOSTS) expect(switchesVariantInPlace(host), host).toBe(false);
    expect(switchesVariantInPlace('')).toBe(false);
    expect(switchesVariantInPlace(undefined)).toBe(false);
  });

  it('honours the stored variant on a self-hosted origin and falls back to the build variant', async () => {
    expect(await siteVariantOn('worldmonitor.example.org', 'finance')).toBe('finance');
    expect(await siteVariantOn('worldmonitor.example.org', null)).toBe('full');
    expect(await siteVariantOn('worldmonitor.example.org', 'not-a-variant')).toBe('full');
  });

  it('keeps the public site on hostname-only resolution', async () => {
    expect(await siteVariantOn('www.worldmonitor.app', 'finance')).toBe('full');
    expect(await siteVariantOn('finance.worldmonitor.app', 'tech')).toBe('finance');
  });

  it('lets a variant subdomain win over the stored choice on a self-hosted origin too', async () => {
    expect(await siteVariantOn('tech.example.org', 'finance')).toBe('tech');
  });

  it('applies the same split in the pre-paint script, before the bundle loads', () => {
    for (const host of IN_PLACE_HOSTS) expect(prepaintVariantOn(host, 'energy'), host).toBe('energy');
    // The stored choice is ignored there; a variant subdomain still sets its own.
    for (const host of NAVIGATING_HOSTS) expect(prepaintVariantOn(host, 'energy'), host).not.toBe('energy');
    expect(prepaintVariantOn('www.worldmonitor.app', 'energy')).toBeUndefined();
    expect(prepaintVariantOn('finance.worldmonitor.app', 'energy')).toBe('finance');
  });
});
