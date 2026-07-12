/**
 * @fileoverview ImageDownloader - Fetches images as Base64 data URIs for offline
 * embedding in exported ChatGPT conversations.
 *
 * Features:
 *  - Deduplication: each URL is fetched only once
 *  - LRU cache with 500-entry cap
 *  - CORS fallback via chrome.runtime.sendMessage (background fetch)
 *  - Handles http/https, blob:, data:, and SVG URLs
 *  - Optional WebP conversion for quality < 1
 *  - Exponential back-off retry
 *  - Concurrent fetch pool with configurable concurrency
 *
 * @module utils/imageDownloader
 */

'use strict';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Default constructor options. */
const IMAGE_DOWNLOADER_DEFAULTS = Object.freeze({
  maxRetries: 3,
  retryDelay: 500,
  timeout: 15_000,
  quality: 1.0,
  concurrency: 4,
  logger: null,
});

/** Max number of entries in the LRU cache. */
const MAX_CACHE_ENTRIES = 500;

/** MIME types treated as SVG. */
const SVG_MIME_TYPES = new Set(['image/svg+xml', 'image/svg']);

/** Message type sent to background script for proxied fetch. */
const BG_FETCH_MESSAGE_TYPE = 'BG_FETCH_IMAGE';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Returns a promise that resolves after `ms` milliseconds.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Computes exponential back-off delay.
 * @param {number} attempt - Zero-based attempt index.
 * @param {number} base    - Base delay in ms.
 * @returns {number}
 */
function backoffDelay(attempt, base = 500) {
  return base * Math.pow(2, attempt);
}

/**
 * Converts an ArrayBuffer to a Base64 string.
 * @param {ArrayBuffer} buffer
 * @returns {string}
 */
function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 8192; // process in chunks to avoid stack overflow
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/**
 * Draws a Blob image onto an OffscreenCanvas (or regular canvas) and exports
 * it as a data URI in the specified format and quality.
 * @param {Blob} blob
 * @param {string} outputMime - e.g. 'image/webp'
 * @param {number} quality    - 0–1
 * @returns {Promise<string>} Data URI
 */
async function blobToDataUri(blob, outputMime = 'image/png', quality = 1.0) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const objectUrl = URL.createObjectURL(blob);

    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        URL.revokeObjectURL(objectUrl);
        resolve(canvas.toDataURL(outputMime, quality));
      } catch (err) {
        URL.revokeObjectURL(objectUrl);
        reject(err);
      }
    };

    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error(`Failed to load image blob (size=${blob.size})`));
    };

    img.src = objectUrl;
  });
}

/**
 * Converts an SVG string to a data URI directly (no canvas needed).
 * @param {string} svgText
 * @returns {string}
 */
function svgToDataUri(svgText) {
  return `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(svgText)))}`;
}

/**
 * Simple async concurrency pool: runs `tasks` with at most `limit` running
 * concurrently.
 * @template T
 * @param {Array<() => Promise<T>>} tasks
 * @param {number} limit
 * @returns {Promise<Array<T | Error>>}
 */
async function concurrentPool(tasks, limit) {
  const results = new Array(tasks.length);
  let nextIdx = 0;

  async function worker() {
    while (nextIdx < tasks.length) {
      const idx = nextIdx++;
      try {
        results[idx] = await tasks[idx]();
      } catch (err) {
        results[idx] = err instanceof Error ? err : new Error(String(err));
      }
    }
  }

  const workers = Array.from({ length: Math.min(limit, tasks.length) }, worker);
  await Promise.all(workers);
  return results;
}

// ---------------------------------------------------------------------------
// LRU Cache
// ---------------------------------------------------------------------------

/**
 * Simple LRU cache backed by a Map (insertion order = access order via delete+set).
 * @template K, V
 */
class LRUCache {
  /**
   * @param {number} maxSize
   */
  constructor(maxSize) {
    /** @type {number} */
    this._max = maxSize;
    /** @type {Map<K, V>} */
    this._map = new Map();
  }

  /**
   * @param {K} key
   * @returns {V|undefined}
   */
  get(key) {
    if (!this._map.has(key)) return undefined;
    // Refresh insertion order (LRU).
    const val = this._map.get(key);
    this._map.delete(key);
    this._map.set(key, val);
    return val;
  }

  /**
   * @param {K} key
   * @param {V} value
   */
  set(key, value) {
    if (this._map.has(key)) this._map.delete(key);
    this._map.set(key, value);
    if (this._map.size > this._max) {
      // Evict oldest entry.
      const oldest = this._map.keys().next().value;
      this._map.delete(oldest);
    }
  }

  /**
   * @param {K} key
   * @returns {boolean}
   */
  has(key) {
    return this._map.has(key);
  }

  /** Clears all entries. */
  clear() {
    this._map.clear();
  }

  /** @returns {number} */
  get size() {
    return this._map.size;
  }
}

// ---------------------------------------------------------------------------
// ImageDownloader
// ---------------------------------------------------------------------------

/**
 * @typedef {object} ImageDownloaderOptions
 * @property {number} [maxRetries=3]    - Max retry attempts per URL.
 * @property {number} [retryDelay=500]  - Base delay (ms) for exponential back-off.
 * @property {number} [timeout=15000]   - Per-image fetch timeout (ms).
 * @property {number} [quality=1.0]     - Output quality 0–1 (< 1 converts to WebP).
 * @property {number} [concurrency=4]   - Max parallel fetches.
 * @property {object|null} [logger]     - Logger with debug/info/warn/error methods.
 */

/**
 * @typedef {object} ImageDownloaderStats
 * @property {number} total      - Total URLs requested.
 * @property {number} downloaded - Successfully downloaded.
 * @property {number} failed     - Failed after all retries.
 * @property {number} cached     - Served from cache.
 * @property {number} bytes      - Total bytes downloaded (uncompressed base64).
 */

/**
 * ImageDownloader fetches images as Base64 data URIs, caches results, and
 * handles CORS restrictions by delegating to the extension background script.
 */
class ImageDownloader {
  /**
   * @param {ImageDownloaderOptions} [options={}]
   */
  constructor(options = {}) {
    /** @type {ImageDownloaderOptions} */
    this._opts = { ...IMAGE_DOWNLOADER_DEFAULTS, ...options };

    /** @type {LRUCache<string, string>} url → data URI */
    this._cache = new LRUCache(MAX_CACHE_ENTRIES);

    /** @type {Map<string, Promise<string>>} In-flight fetches by URL (dedup). */
    this._inFlight = new Map();

    /** @type {object} */
    this._logger = this._opts.logger ?? this._nopLogger();

    /** @type {ImageDownloaderStats} */
    this._stats = { total: 0, downloaded: 0, failed: 0, cached: 0, bytes: 0 };
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Fetches a single image URL and returns it as a Base64 data URI.
   * Uses cache and in-flight deduplication.
   * @param {string} url - Absolute image URL (http/https/blob/data/svg).
   * @returns {Promise<string>} Data URI string.
   */
  async fetchAsBase64(url) {
    if (!url) throw new Error('fetchAsBase64: url is required');

    const normalised = url.trim();

    // Already a data URI → return as-is.
    if (normalised.startsWith('data:')) {
      this._stats.cached++;
      return normalised;
    }

    // Cache hit.
    const cached = this.cacheGet(normalised);
    if (cached !== null) {
      this._stats.cached++;
      return cached;
    }

    // Deduplicate concurrent requests for the same URL.
    if (this._inFlight.has(normalised)) {
      return this._inFlight.get(normalised);
    }

    this._stats.total++;
    const fetchPromise = this.retryFetch(normalised, 0)
      .then((dataUri) => {
        this.cacheSet(normalised, dataUri);
        this._stats.downloaded++;
        this._stats.bytes += Math.round((dataUri.length * 3) / 4);
        return dataUri;
      })
      .catch((err) => {
        this._stats.failed++;
        this._logger.warn(`[ImageDownloader] Failed to fetch: ${normalised}`, err);
        throw err;
      })
      .finally(() => {
        this._inFlight.delete(normalised);
      });

    this._inFlight.set(normalised, fetchPromise);
    return fetchPromise;
  }

  /**
   * Fetches multiple URLs concurrently. Returns a Map from URL to data URI.
   * URLs that fail are omitted from the returned Map (error is logged).
   * @param {string[]} urls
   * @returns {Promise<Map<string, string>>}
   */
  async fetchAll(urls) {
    if (!Array.isArray(urls) || urls.length === 0) return new Map();

    const unique = [...new Set(urls.filter(Boolean))];
    this._logger.info(`[ImageDownloader] fetchAll: ${unique.length} unique URLs`);

    const tasks = unique.map((url) => () =>
      this.fetchAsBase64(url).then((dataUri) => ({ url, dataUri }))
    );

    const results = await concurrentPool(tasks, this._opts.concurrency);
    const map = new Map();

    for (const result of results) {
      if (result instanceof Error) continue;
      map.set(result.url, result.dataUri);
    }

    this._logger.info(
      `[ImageDownloader] fetchAll done: ${map.size}/${unique.length} succeeded`
    );
    return map;
  }

  /**
   * Extracts the image URL from an `<img>` element and fetches it as Base64.
   * Prefers srcset / data-src fallbacks over the plain src attribute.
   * @param {HTMLImageElement} imgElement
   * @returns {Promise<string>} Data URI.
   */
  async fetchFromElement(imgElement) {
    if (!imgElement) throw new Error('fetchFromElement: imgElement is required');

    const url =
      imgElement.dataset?.src ??
      imgElement.dataset?.original ??
      imgElement.currentSrc ??
      imgElement.src;

    if (!url) throw new Error('fetchFromElement: no src found on element');
    return this.fetchAsBase64(url);
  }

  /**
   * Finds all `<img>` elements inside `container` and fetches them.
   * Returns a Map from original src URL to data URI.
   * @param {Element} container
   * @returns {Promise<Map<string, string>>}
   */
  async fetchAllFromContainer(container) {
    if (!container) return new Map();

    const imgs = [...container.querySelectorAll('img')];
    const urls = imgs
      .map(
        (img) =>
          img.dataset?.src ??
          img.dataset?.original ??
          img.currentSrc ??
          img.src
      )
      .filter(Boolean);

    this._logger.info(
      `[ImageDownloader] fetchAllFromContainer: ${urls.length} images found`
    );
    return this.fetchAll(urls);
  }

  /**
   * Attempts to fetch `url`, retrying on failure with exponential back-off.
   * @param {string} url
   * @param {number} attempt - Current attempt number (0-based).
   * @returns {Promise<string>} Data URI.
   */
  async retryFetch(url, attempt) {
    try {
      return await this._fetchSingle(url);
    } catch (err) {
      if (attempt >= this._opts.maxRetries) {
        throw err;
      }
      const delay = backoffDelay(attempt, this._opts.retryDelay);
      this._logger.debug(
        `[ImageDownloader] retryFetch attempt ${attempt + 1} for ${url} in ${delay}ms`
      );
      await sleep(delay);
      return this.retryFetch(url, attempt + 1);
    }
  }

  /**
   * Returns a CORS-proxied URL string. Uses allorigins.win as a public proxy
   * fallback. Production deployments should substitute a controlled proxy.
   * @param {string} url
   * @returns {string}
   */
  getCorsProxiedUrl(url) {
    // Use a well-known public CORS proxy (suitable for read-only image access).
    return `https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`;
  }

  /**
   * Returns the cached data URI for a URL, or null if not cached.
   * @param {string} url
   * @returns {string|null}
   */
  cacheGet(url) {
    return this._cache.get(url) ?? null;
  }

  /**
   * Stores a data URI in the cache.
   * @param {string} url
   * @param {string} dataUri
   */
  cacheSet(url, dataUri) {
    this._cache.set(url, dataUri);
  }

  /**
   * Clears the image cache and resets in-flight tracking.
   */
  clearCache() {
    this._cache.clear();
    this._inFlight.clear();
    this._logger.debug('[ImageDownloader] Cache cleared');
  }

  /**
   * Returns a snapshot of download statistics.
   * @returns {ImageDownloaderStats}
   */
  getStats() {
    return { ...this._stats };
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  /**
   * Core single-image fetch dispatcher. Routes to the appropriate handler based
   * on URL scheme and content type.
   * @param {string} url
   * @returns {Promise<string>} Data URI.
   */
  async _fetchSingle(url) {
    // blob: URL - read directly.
    if (url.startsWith('blob:')) {
      return this._fetchBlob(url);
    }

    // SVG text inline (rare but possible).
    if (url.startsWith('<svg') || url.includes('<svg ')) {
      return svgToDataUri(url);
    }

    // Standard HTTP(S) fetch with CORS handling.
    return this._fetchHttp(url);
  }

  /**
   * Fetches an HTTP/HTTPS image URL. Falls back to CORS proxy, then background
   * script, on failure.
   * @param {string} url
   * @returns {Promise<string>}
   */
  async _fetchHttp(url) {
    // Attempt 1: direct fetch.
    try {
      return await this._doFetch(url);
    } catch (directErr) {
      this._logger.debug(
        `[ImageDownloader] Direct fetch failed for ${url}: ${directErr.message}`
      );
    }

    // Attempt 2: CORS proxy.
    try {
      const proxied = this.getCorsProxiedUrl(url);
      return await this._doFetch(proxied);
    } catch (proxyErr) {
      this._logger.debug(
        `[ImageDownloader] CORS proxy fetch failed for ${url}: ${proxyErr.message}`
      );
    }

    // Attempt 3: Background script fetch (bypasses CORS for extension context).
    try {
      return await this._backgroundFetch(url);
    } catch (bgErr) {
      throw new Error(
        `All fetch strategies failed for "${url}". Last error: ${bgErr.message}`
      );
    }
  }

  /**
   * Performs a timed fetch and converts the response to a Base64 data URI.
   * Applies optional WebP conversion when quality < 1.
   * @param {string} url
   * @returns {Promise<string>}
   */
  async _doFetch(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this._opts.timeout);

    try {
      const response = await fetch(url, {
        mode: 'cors',
        credentials: 'omit',
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }

      const contentType = response.headers.get('content-type') ?? 'image/png';
      const mimeBase = contentType.split(';')[0].trim();

      // SVG: return as inline data URI (no canvas conversion needed).
      if (SVG_MIME_TYPES.has(mimeBase)) {
        const text = await response.text();
        return svgToDataUri(text);
      }

      const blob = await response.blob();

      // Convert to WebP if quality setting requests it (and it's not already).
      if (this._opts.quality < 1 && mimeBase !== 'image/webp') {
        try {
          return await blobToDataUri(blob, 'image/webp', this._opts.quality);
        } catch (_) {
          // Fall through to default conversion.
        }
      }

      // Default: convert using canvas (ensures consistent data URI format).
      return await blobToDataUri(blob, mimeBase, 1.0);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Reads a blob: URL and converts it to a Base64 data URI.
   * @param {string} blobUrl
   * @returns {Promise<string>}
   */
  async _fetchBlob(blobUrl) {
    const response = await fetch(blobUrl);
    if (!response.ok) {
      throw new Error(`Blob fetch failed: ${response.status}`);
    }
    const blob = await response.blob();
    return blobToDataUri(blob, blob.type || 'image/png', this._opts.quality);
  }

  /**
   * Delegates an image fetch to the Chrome extension background script.
   * This bypasses CORS restrictions as the background script has broader
   * network access permissions.
   * @param {string} url
   * @returns {Promise<string>} Data URI returned by the background script.
   */
  async _backgroundFetch(url) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(
          { type: BG_FETCH_MESSAGE_TYPE, url },
          (response) => {
            if (chrome.runtime.lastError) {
              return reject(
                new Error(
                  `Background fetch error: ${chrome.runtime.lastError.message}`
                )
              );
            }
            if (!response || response.error) {
              return reject(
                new Error(
                  `Background fetch returned error: ${response?.error ?? 'unknown'}`
                )
              );
            }
            if (!response.dataUri) {
              return reject(new Error('Background fetch: no dataUri in response'));
            }
            resolve(response.dataUri);
          }
        );
      } catch (err) {
        reject(new Error(`Background fetch unavailable: ${err.message}`));
      }
    });
  }

  /**
   * Returns a no-op logger.
   * @returns {object}
   */
  _nopLogger() {
    const nop = () => {};
    return { debug: nop, info: nop, warn: nop, error: nop };
  }
}

// ---------------------------------------------------------------------------
// Module export
// ---------------------------------------------------------------------------

export {
  ImageDownloader,
  LRUCache,
  IMAGE_DOWNLOADER_DEFAULTS,
  MAX_CACHE_ENTRIES,
  BG_FETCH_MESSAGE_TYPE,
};

// Also attach to window for non-module contexts (content script compatibility).
if (typeof window !== 'undefined') {
  window.ImageDownloader = ImageDownloader;
}
