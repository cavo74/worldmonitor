'use strict';

// Small preview images for Telegram posts that carry a photo or a video.
//
// The relay keeps text only, so the panel showed captioned photo and video
// posts as bare text. A preview needs the bytes of one thumbnail, and those can
// only be read through the relay's MTProto session. Downloading every thumbnail
// at poll time would spend the shared account's request budget on images nobody
// opens. This module therefore records, at poll time, only which thumbnail a
// post has (no RPC: the size table arrives with the message), and downloads it
// the first time a browser asks for it. The bytes stay in a bounded in-memory
// cache, so a later request for the same post costs no RPC either.
//
// Full-resolution photos and video playback stay on Telegram: the panel links
// each preview to the post itself.

const TELEGRAM_MEDIA_ID_RE = /^[a-z][a-z0-9_]{4,31}:[1-9][0-9]{0,11}$/;

// The thumbnail sizes Telegram generates, smallest first. 'm' is 320 px on the
// long side (~10-30 KB JPEG), which is sharp at the panel's ~300 px width.
// Larger sizes are only a fallback for media that lacks 'm'.
const PREFERRED_THUMB_TYPES = ['m', 'x', 's', 'y'];

// A thumbnail is a few dozen KB. Anything far larger is not a thumbnail and is
// refused rather than buffered.
const DEFAULT_MAX_BYTES = 256 * 1024;

function className(value) {
  return value && value.className ? String(value.className) : '';
}

function isVideoDocument(document) {
  const mimeType = String(document?.mimeType || '').toLowerCase();
  if (mimeType.startsWith('video/')) return true;
  const attributes = Array.isArray(document?.attributes) ? document.attributes : [];
  return attributes.some(attribute => className(attribute) === 'DocumentAttributeVideo');
}

/**
 * Pick the downloadable thumbnail closest to 320 px. Stripped, cached and path
 * sizes are skipped: they are blurry placeholders or vector outlines.
 */
function pickThumb(sizes) {
  const candidates = (Array.isArray(sizes) ? sizes : [])
    .filter(size => {
      const kind = className(size);
      return (kind === 'PhotoSize' || kind === 'PhotoSizeProgressive') && typeof size.type === 'string';
    });
  for (const type of PREFERRED_THUMB_TYPES) {
    const match = candidates.find(size => size.type === type);
    if (match) return match;
  }
  return null;
}

/**
 * Describe the preview a message's media can provide, without any RPC.
 * Returns null for media without a usable thumbnail (polls, links, files).
 */
function describeTelegramMediaPreview(media) {
  const kind = className(media);
  if (kind === 'MessageMediaPhoto') {
    const thumb = pickThumb(media.photo?.sizes);
    return thumb ? { kind: 'photo', media, thumb } : null;
  }
  if (kind === 'MessageMediaDocument') {
    const document = media.document;
    if (!document || !isVideoDocument(document)) return null;
    const thumb = pickThumb(document.thumbs);
    return thumb ? { kind: 'video', media, thumb } : null;
  }
  return null;
}

function isTelegramMediaPreviewId(id) {
  return typeof id === 'string' && TELEGRAM_MEDIA_ID_RE.test(id);
}

function createStatusError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function touch(map, key, value, maxEntries) {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * Downloads run outside the relay's shared RPC queue on purpose. That queue
 * paces the curated poll and channel lookups (~one start per 800 ms, 5 s queue
 * wait), so a panel opening with 30 previews would time most of them out and
 * delay the poll. upload.getFile has its own, far larger flood budget (Telegram
 * apps fetch thumbnails as fast as a user scrolls), so a small dedicated
 * limiter is enough. A FLOOD_WAIT on a download pauses downloads only.
 *
 * @param {{
 *   download: (preview: { kind: string, media: unknown, thumb: unknown }, id: string) => Promise<unknown>,
 *   parseFloodWaitMs?: (error: unknown) => number,
 *   maxRefs?: number,
 *   maxCached?: number,
 *   maxBytes?: number,
 *   concurrency?: number,
 *   minIntervalMs?: number,
 *   maxQueue?: number,
 *   now?: () => number,
 * }} options
 */
function createTelegramMediaPreviewStore({
  download,
  parseFloodWaitMs = () => 0,
  maxRefs = 1000,
  maxCached = 300,
  maxBytes = DEFAULT_MAX_BYTES,
  concurrency = 2,
  minIntervalMs = 200,
  maxQueue = 64,
  now = Date.now,
}) {
  if (typeof download !== 'function') throw new TypeError('download must be a function');
  const refs = new Map();
  const cache = new Map();
  const inflight = new Map();
  const queue = [];
  let active = 0;
  let nextStartAt = 0;
  let drainTimer = null;
  let cooldownUntil = 0;

  function drain() {
    if (drainTimer) return;
    while (active < concurrency && queue.length) {
      const wait = nextStartAt - now();
      if (wait > 0) {
        drainTimer = setTimeout(() => { drainTimer = null; drain(); }, wait);
        drainTimer.unref?.();
        return;
      }
      const job = queue.shift();
      active++;
      nextStartAt = now() + minIntervalMs;
      Promise.resolve()
        .then(job.run)
        .then(job.resolve, job.reject)
        .finally(() => { active--; drain(); });
    }
  }

  function schedule(run) {
    if (cooldownUntil > now()) {
      return Promise.reject(createStatusError('Telegram media previews are rate limited', 429));
    }
    if (queue.length >= maxQueue) {
      return Promise.reject(createStatusError('Telegram media preview queue is full', 429));
    }
    return new Promise((resolve, reject) => {
      queue.push({ run, resolve, reject });
      drain();
    });
  }

  /** Record a message's thumbnail. Returns 'photo', 'video', or null. */
  function remember(id, media) {
    if (!isTelegramMediaPreviewId(id)) return null;
    const preview = describeTelegramMediaPreview(media);
    if (!preview) return null;
    touch(refs, id, preview, maxRefs);
    return preview.kind;
  }

  /** Resolve the JPEG bytes for a remembered post, downloading them once. */
  async function get(id) {
    if (!isTelegramMediaPreviewId(id)) throw createStatusError('Invalid Telegram media id', 400);
    const cached = cache.get(id);
    if (cached) {
      touch(cache, id, cached, maxCached);
      return cached;
    }
    const preview = refs.get(id);
    // Unknown ids are refused before any RPC, so the endpoint cannot be used to
    // read arbitrary posts through the relay's account.
    if (!preview) throw createStatusError('Telegram media preview not found', 404);

    const pending = inflight.get(id);
    if (pending) return pending;

    const request = schedule(() => download(preview, id))
      .catch(error => {
        const floodWaitMs = Number(parseFloodWaitMs(error)) || 0;
        if (floodWaitMs > 0) {
          cooldownUntil = Math.max(cooldownUntil, now() + floodWaitMs);
          throw createStatusError('Telegram media previews are rate limited', 429);
        }
        throw error;
      })
      .then(result => {
        const bytes = Buffer.isBuffer(result) ? result : null;
        if (!bytes || bytes.length === 0) throw createStatusError('Telegram media preview not found', 404);
        if (bytes.length > maxBytes) throw createStatusError('Telegram media preview too large', 404);
        touch(cache, id, bytes, maxCached);
        return bytes;
      });
    inflight.set(id, request);
    try {
      return await request;
    } finally {
      if (inflight.get(id) === request) inflight.delete(id);
    }
  }

  return {
    remember,
    get,
    has: id => refs.has(id),
    stats: () => ({ refs: refs.size, cached: cache.size, inflight: inflight.size, queued: queue.length }),
  };
}

module.exports = {
  createTelegramMediaPreviewStore,
  describeTelegramMediaPreview,
  isTelegramMediaPreviewId,
};
