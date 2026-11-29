import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  createTelegramMediaPreviewStore,
  describeTelegramMediaPreview,
  isTelegramMediaPreviewId,
} = require('../scripts/lib/telegram-media-preview.cjs');

// Minimal stand-ins for GramJS Api objects: the module only reads className
// and the fields below, exactly as GramJS exposes them.
const size = (type, bytes = 1000) => ({ className: 'PhotoSize', type, size: bytes });
const stripped = () => ({ className: 'PhotoStrippedSize', type: 'i', bytes: Buffer.alloc(20) });
const photoMedia = (sizes) => ({ className: 'MessageMediaPhoto', photo: { className: 'Photo', sizes } });
const videoMedia = (thumbs, mimeType = 'video/mp4') => ({
  className: 'MessageMediaDocument',
  document: {
    className: 'Document',
    mimeType,
    attributes: [{ className: 'DocumentAttributeVideo' }],
    thumbs,
  },
});
const jpeg = (length = 1200) => Buffer.alloc(length, 0xff);

describe('describeTelegramMediaPreview', () => {
  it('picks the 320 px thumbnail of a photo and skips stripped placeholders', () => {
    const thumb = size('m');
    const preview = describeTelegramMediaPreview(photoMedia([stripped(), size('s'), thumb, size('x'), size('y')]));
    assert.equal(preview.kind, 'photo');
    assert.equal(preview.thumb, thumb);
  });

  it('falls back to a larger size when a photo lacks the 320 px one', () => {
    const thumb = size('x');
    assert.equal(describeTelegramMediaPreview(photoMedia([stripped(), thumb])).thumb, thumb);
  });

  it('reads a video thumbnail from the document', () => {
    const thumb = size('m');
    const preview = describeTelegramMediaPreview(videoMedia([stripped(), thumb]));
    assert.equal(preview.kind, 'video');
    assert.equal(preview.thumb, thumb);
  });

  it('ignores documents that are not videos and media without a usable thumbnail', () => {
    const pdf = videoMedia([size('m')], 'application/pdf');
    pdf.document.attributes = [];
    assert.equal(describeTelegramMediaPreview(pdf), null);
    assert.equal(describeTelegramMediaPreview(photoMedia([stripped()])), null);
    assert.equal(describeTelegramMediaPreview({ className: 'MessageMediaWebPage' }), null);
    assert.equal(describeTelegramMediaPreview(null), null);
  });
});

describe('isTelegramMediaPreviewId', () => {
  it('accepts only lowercase channel:message ids', () => {
    assert.equal(isTelegramMediaPreviewId('deepstateua:12345'), true);
    assert.equal(isTelegramMediaPreviewId('DeepStateUA:12345'), false);
    assert.equal(isTelegramMediaPreviewId('deepstateua:0'), false);
    assert.equal(isTelegramMediaPreviewId('deep:1'), false);
    assert.equal(isTelegramMediaPreviewId('deepstateua:1/../x'), false);
    assert.equal(isTelegramMediaPreviewId(42), false);
  });
});

describe('createTelegramMediaPreviewStore', () => {
  it('records the kind without downloading, then downloads once and serves the cache', async () => {
    const calls = [];
    const store = createTelegramMediaPreviewStore({
      minIntervalMs: 0,
      download: async (preview, id) => { calls.push([preview.kind, id]); return jpeg(); },
    });

    assert.equal(store.remember('deepstateua:7', photoMedia([size('m')])), 'photo');
    assert.equal(calls.length, 0, 'remember must not spend an RPC');

    const [first, second] = await Promise.all([store.get('deepstateua:7'), store.get('deepstateua:7')]);
    assert.equal(first.length, 1200);
    assert.equal(second, first);
    assert.equal((await store.get('deepstateua:7')), first);
    assert.deepEqual(calls, [['photo', 'deepstateua:7']], 'concurrent and repeat requests share one download');
  });

  it('refuses ids it never saw before any download', async () => {
    let called = false;
    const store = createTelegramMediaPreviewStore({ download: async () => { called = true; return jpeg(); } });
    await assert.rejects(store.get('deepstateua:8'), { statusCode: 404 });
    await assert.rejects(store.get('not a valid id'), { statusCode: 400 });
    assert.equal(store.remember('deepstateua:9', { className: 'MessageMediaPoll' }), null);
    await assert.rejects(store.get('deepstateua:9'), { statusCode: 404 });
    assert.equal(called, false);
  });

  it('refuses empty and oversized downloads without caching them', async () => {
    let next = Buffer.alloc(0);
    const store = createTelegramMediaPreviewStore({ minIntervalMs: 0, maxBytes: 2000, download: async () => next });
    store.remember('deepstateua:10', photoMedia([size('m')]));
    await assert.rejects(store.get('deepstateua:10'), { statusCode: 404 });
    next = jpeg(5000);
    await assert.rejects(store.get('deepstateua:10'), { statusCode: 404 });
    next = jpeg(1500);
    assert.equal((await store.get('deepstateua:10')).length, 1500);
  });

  it('pauses only downloads after a FLOOD_WAIT', async () => {
    let clock = 1_000;
    let calls = 0;
    const store = createTelegramMediaPreviewStore({
      minIntervalMs: 0,
      now: () => clock,
      parseFloodWaitMs: error => (error?.errorMessage === 'FLOOD_WAIT_30' ? 30_000 : 0),
      download: async () => {
        calls++;
        if (calls === 1) throw Object.assign(new Error('flood'), { errorMessage: 'FLOOD_WAIT_30' });
        return jpeg();
      },
    });
    store.remember('deepstateua:11', photoMedia([size('m')]));
    store.remember('deepstateua:12', photoMedia([size('m')]));

    await assert.rejects(store.get('deepstateua:11'), { statusCode: 429 });
    await assert.rejects(store.get('deepstateua:12'), { statusCode: 429 });
    assert.equal(calls, 1, 'no download starts during the cooldown');

    clock += 30_001;
    assert.equal((await store.get('deepstateua:12')).length, 1200);
  });

  it('limits concurrent downloads and rejects past the queue cap', async () => {
    let active = 0;
    let peak = 0;
    const releases = [];
    const store = createTelegramMediaPreviewStore({
      concurrency: 2,
      minIntervalMs: 0,
      maxQueue: 2,
      download: () => new Promise(resolve => {
        active++;
        peak = Math.max(peak, active);
        releases.push(() => { active--; resolve(jpeg()); });
      }),
    });
    for (let i = 1; i <= 5; i++) store.remember(`deepstateua:${100 + i}`, photoMedia([size('m')]));

    const pending = [1, 2, 3, 4].map(i => store.get(`deepstateua:${100 + i}`));
    await assert.rejects(store.get('deepstateua:105'), { statusCode: 429 });

    while (releases.length || active) {
      await new Promise(resolve => setImmediate(resolve));
      releases.shift()?.();
    }
    const results = await Promise.all(pending);
    assert.equal(results.length, 4);
    assert.equal(peak, 2);
  });

  it('evicts the oldest remembered posts past maxRefs', async () => {
    const store = createTelegramMediaPreviewStore({ maxRefs: 2, download: async () => jpeg() });
    store.remember('deepstateua:1', photoMedia([size('m')]));
    store.remember('deepstateua:2', photoMedia([size('m')]));
    store.remember('deepstateua:3', photoMedia([size('m')]));
    assert.equal(store.has('deepstateua:1'), false);
    assert.equal(store.has('deepstateua:3'), true);
  });
});
