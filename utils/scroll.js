/**
 * @fileoverview SmartScroller - Handles scrolling ChatGPT conversations to load all messages.
 * Supports: virtual DOM, lazy loading, React DOM updates, retry on failure.
 * Memory-efficient chunked processing.
 *
 * @module utils/scroll
 */

'use strict';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Speed presets in milliseconds between scroll steps. */
const SPEED_PRESETS = Object.freeze({
  slow: 500,
  normal: 300,
  fast: 100,
});

/** Default options for SmartScroller. */
const DEFAULT_OPTIONS = Object.freeze({
  speed: 'normal',
  maxRetries: 5,
  retryDelay: 1000,
  chunkSize: 20,
  onProgress: null,
  onChunkReady: null,
  logger: null,
});

/** Chrome storage key for scroll checkpoint. */
const CHECKPOINT_KEY = 'chatgpt_exporter_export_state';

/** CustomEvent name dispatched on progress. */
const PROGRESS_EVENT = 'scroll:progress';

/** Max ms to wait for stable DOM before giving up. */
const STABLE_DOM_MAX_WAIT = 10_000;

/** Minimum ms of DOM silence to consider it "stable". */
const STABLE_DOM_SILENCE = 400;

/** Selector for ChatGPT message turns (covers multiple UI versions). */
const MESSAGE_SELECTORS = [
  '[data-testid^="conversation-turn-"]',
  '[data-message-id]',
  '.group\\/conversation-turn',
  'article[data-scroll-anchor]',
  '.text-base',            // legacy
];

/** Selector for the main scrollable conversation container. */
const CONTAINER_SELECTORS = [
  'main [class*="overflow-y-auto"]',
  '[class*="react-scroll-to-bottom"]',
  'main',
  '#__next main',
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Resolves the scroll step interval (ms) from a speed option.
 * @param {string|number} speed
 * @returns {number}
 */
function resolveSpeed(speed) {
  if (typeof speed === 'number') return Math.max(0, speed);
  return SPEED_PRESETS[speed] ?? SPEED_PRESETS.normal;
}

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
 * @param {number} attempt  - Zero-based attempt index.
 * @param {number} base     - Base delay in ms (default 1000).
 * @returns {number}
 */
function backoffDelay(attempt, base = 1000) {
  return base * Math.pow(2, attempt);
}

/**
 * Queries the document for the first matching element using a list of selectors.
 * @param {string[]} selectors
 * @param {ParentNode} [root=document]
 * @returns {Element|null}
 */
function queryFirst(selectors, root = document) {
  for (const sel of selectors) {
    const el = root.querySelector(sel);
    if (el) return el;
  }
  return null;
}

/**
 * Returns all message elements currently in the DOM.
 * @param {ParentNode} [root=document]
 * @returns {Element[]}
 */
function queryAllMessages(root = document) {
  for (const sel of MESSAGE_SELECTORS) {
    const els = [...root.querySelectorAll(sel)];
    if (els.length) return els;
  }
  return [];
}

/**
 * Extracts a stable unique ID from a message element.
 * Falls back to a positional index string when no ID attribute exists.
 * @param {Element} el
 * @param {number} fallbackIndex
 * @returns {string}
 */
function getMessageId(el, fallbackIndex) {
  return (
    el.dataset?.messageId ??
    el.dataset?.testid ??
    el.id ??
    `msg-idx-${fallbackIndex}`
  );
}

/**
 * Dispatches a CustomEvent on window with scroll progress info.
 * @param {object} detail
 */
function emitProgressEvent(detail) {
  try {
    window.dispatchEvent(new CustomEvent(PROGRESS_EVENT, { detail }));
  } catch (_) {
    // Non-fatal - suppress in restricted contexts.
  }
}

// ---------------------------------------------------------------------------
// SmartScroller
// ---------------------------------------------------------------------------

/**
 * @typedef {object} SmartScrollerOptions
 * @property {'slow'|'normal'|'fast'|number} [speed='normal'] - Scroll interval.
 * @property {number} [maxRetries=5]   - Max retries when no new messages appear.
 * @property {number} [retryDelay=1000] - Base delay (ms) for exponential back-off.
 * @property {number} [chunkSize=20]   - Messages per chunk for onChunkReady.
 * @property {Function|null} [onProgress] - Called with progress percentage (0-100).
 * @property {Function|null} [onChunkReady] - Called with each message chunk array.
 * @property {object|null} [logger]    - Logger with debug/info/warn/error methods.
 */

/**
 * @typedef {object} ScrollPosition
 * @property {number} top      - Current scrollTop.
 * @property {number} bottom   - scrollTop + clientHeight.
 * @property {number} height   - scrollHeight.
 * @property {boolean} scrollable - Whether the element is scrollable.
 */

/**
 * @typedef {object} ParsedMessage
 * @property {string} id         - Unique message ID.
 * @property {Element} element   - The DOM element.
 * @property {number} index      - Order index in conversation.
 */

/**
 * SmartScroller orchestrates full-conversation loading by scrolling from bottom
 * to top, handling lazy-loading, React re-renders, and virtual DOM windowing.
 */
class SmartScroller {
  /**
   * @param {SmartScrollerOptions} [options={}]
   */
  constructor(options = {}) {
    /** @type {SmartScrollerOptions} */
    this._opts = { ...DEFAULT_OPTIONS, ...options };

    /** @type {number} Resolved ms delay between scroll steps. */
    this._stepDelay = resolveSpeed(this._opts.speed);

    /** @type {boolean} Set to true to abort scrolling. */
    this._cancelled = false;

    /** @type {boolean} Whether a scroll is currently in progress. */
    this._running = false;

    /** @type {Set<string>} IDs of messages already processed. */
    this._seenIds = new Set();

    /** @type {ParsedMessage[]} Accumulator for all collected messages. */
    this._collected = [];

    /** @type {object|null} */
    this._logger = this._opts.logger ?? this._nopLogger();
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Scrolls the conversation container all the way to the top.
   * @returns {Promise<void>}
   */
  async scrollToTop() {
    const container = this._getContainer();
    if (!container) return;
    container.scrollTop = 0;
    await sleep(this._stepDelay);
    this._logger.debug('[SmartScroller] scrollToTop complete');
  }

  /**
   * Scrolls the conversation container all the way to the bottom.
   * @returns {Promise<void>}
   */
  async scrollToBottom() {
    const container = this._getContainer();
    if (!container) return;
    container.scrollTop = container.scrollHeight;
    await sleep(this._stepDelay);
    this._logger.debug('[SmartScroller] scrollToBottom complete');
  }

  /**
   * Main method: scrolls from bottom to top, collecting all messages.
   * Handles virtual DOM, lazy loading, and React re-renders.
   * @returns {Promise<ParsedMessage[]>}
   */
  async scrollFull() {
    if (this._running) {
      this._logger.warn('[SmartScroller] scrollFull already running');
      return this._collected;
    }

    this._running = true;
    this._cancelled = false;
    this._seenIds.clear();
    this._collected = [];

    try {
      const container = this._getContainer();
      if (!container) throw new Error('Scroll container not found in DOM');

      this._logger.info('[SmartScroller] Starting full scroll');

      // Step 1: Go to very bottom first so ChatGPT loads the latest messages.
      await this.scrollToBottom();
      await this.waitForStableDOM(container, 3000);

      // Step 2: Detect if virtual/windowed list is in use.
      const isVirtual = this.detectLazyLoad(container);
      this._logger.info(`[SmartScroller] Virtual DOM detected: ${isVirtual}`);

      // Step 3: Collect first batch from bottom.
      this._collectVisible(container);

      // Step 4: Scroll upward in viewport-height chunks until we reach the top.
      let retries = 0;
      let prevScrollTop = container.scrollTop + 1; // ensure first iteration runs

      while (!this._cancelled) {
        const pos = this.getScrollPosition(container);

        if (pos.top <= 0) {
          // Reached the very top.
          this._logger.info('[SmartScroller] Reached top of container');
          break;
        }

        // Scroll up by one viewport height.
        const nextScrollTop = Math.max(0, container.scrollTop - container.clientHeight);
        container.scrollTop = nextScrollTop;
        await sleep(this._stepDelay);

        // Wait for React/virtual DOM to settle.
        await this.waitForStableDOM(container, 1500);

        // Try to force-load any lazy hidden messages in view.
        if (isVirtual) {
          await this.forceLoadHiddenMessages(container);
        }

        const prevCount = this._collected.length;
        this._collectVisible(container);
        const newCount = this._collected.length - prevCount;

        // Progress reporting.
        const progressPct = Math.round(
          (1 - container.scrollTop / container.scrollHeight) * 100
        );
        this._reportProgress(progressPct);
        emitProgressEvent({ percent: progressPct, collected: this._collected.length });

        // Detect stall: scroll position did not change.
        if (Math.abs(container.scrollTop - prevScrollTop) < 2 && pos.top > 0) {
          retries++;
          this._logger.warn(
            `[SmartScroller] Scroll position stalled (retry ${retries}/${this._opts.maxRetries})`
          );
          if (retries >= this._opts.maxRetries) {
            this._logger.error('[SmartScroller] Max retries reached - aborting scroll');
            break;
          }
          await sleep(backoffDelay(retries - 1, this._opts.retryDelay));

          // Force a different scroll position to break the stall.
          container.scrollTop = nextScrollTop - 1;
          await sleep(this._stepDelay);
          continue;
        }

        if (newCount > 0) retries = 0; // reset on progress
        prevScrollTop = container.scrollTop;

        // Chunk callback.
        if (typeof this._opts.onChunkReady === 'function') {
          await this._flushChunk();
        }
      }

      // Step 5: Final pass at the top.
      await this.scrollToTop();
      await this.waitForStableDOM(container, 2000);
      this._collectVisible(container);

      // Sort by DOM order.
      this._collected.sort((a, b) => a.index - b.index);

      this._reportProgress(100);
      emitProgressEvent({ percent: 100, collected: this._collected.length });

      this._logger.info(
        `[SmartScroller] scrollFull done. Total messages: ${this._collected.length}`
      );

      return [...this._collected];
    } finally {
      this._running = false;
    }
  }

  /**
   * Processes the container in message chunks, calling onChunkReady for each.
   * @param {Element} container
   * @returns {Promise<void>}
   */
  async scrollChunked(container) {
    let buffer = [];
    const chunkSize = this._opts.chunkSize;
    const onChunkReady = this._opts.onChunkReady;

    const allMessages = queryAllMessages(container);
    for (let i = 0; i < allMessages.length; i++) {
      if (this._cancelled) break;
      const el = allMessages[i];
      const id = getMessageId(el, i);
      buffer.push({ id, element: el, index: i });
      if (buffer.length >= chunkSize) {
        if (typeof onChunkReady === 'function') await onChunkReady(buffer);
        buffer = [];
      }
    }
    if (buffer.length && typeof onChunkReady === 'function') {
      await onChunkReady(buffer);
    }
  }

  /**
   * Waits until the count of messages in the DOM increases beyond prevCount,
   * or until timeout elapses.
   * @param {number} prevCount - Previous message count to compare against.
   * @param {number} [timeout=5000] - Max wait in ms.
   * @returns {Promise<boolean>} True if new messages appeared.
   */
  async waitForNewMessages(prevCount, timeout = 5000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const current = queryAllMessages().length;
      if (current > prevCount) return true;
      await sleep(150);
    }
    return false;
  }

  /**
   * Detects whether the container is using a windowed/virtual list renderer.
   * @param {Element} container
   * @returns {boolean}
   */
  detectLazyLoad(container) {
    if (!container) return false;

    // Virtual list libraries typically use absolute/relative positioned inner wrappers.
    const inner = container.firstElementChild;
    if (!inner) return false;
    const style = window.getComputedStyle(inner);
    if (style.position === 'absolute' || style.willChange === 'transform') return true;

    // Check for react-window / react-virtualized class names.
    const classNames = inner.className ?? '';
    if (/virtualized|virtual|window|scroll-to-bottom/i.test(classNames)) return true;

    // Heuristic: if few messages are in DOM but scrollHeight is large.
    const domMessages = queryAllMessages(container).length;
    const ratio = container.scrollHeight / Math.max(container.clientHeight, 1);
    if (ratio > 5 && domMessages < 10) return true;

    return false;
  }

  /**
   * Waits until no new DOM mutations occur for at least `silence` ms.
   * @param {Element} container
   * @param {number} [maxWait=STABLE_DOM_MAX_WAIT]
   * @param {number} [silence=STABLE_DOM_SILENCE]
   * @returns {Promise<void>}
   */
  waitForStableDOM(container, maxWait = STABLE_DOM_MAX_WAIT, silence = STABLE_DOM_SILENCE) {
    return new Promise((resolve) => {
      let silenceTimer = null;
      const deadline = setTimeout(() => {
        observer.disconnect();
        resolve();
      }, maxWait);

      const reset = () => {
        clearTimeout(silenceTimer);
        silenceTimer = setTimeout(() => {
          observer.disconnect();
          clearTimeout(deadline);
          resolve();
        }, silence);
      };

      const observer = new MutationObserver(reset);
      observer.observe(container ?? document.body, {
        childList: true,
        subtree: true,
        characterData: false,
        attributes: false,
      });

      // Start the silence timer immediately (in case DOM is already stable).
      reset();
    });
  }

  /**
   * Uses IntersectionObserver + scroll tricks to force lazy-loaded elements
   * inside the viewport to render their content.
   * @param {Element} container
   * @returns {Promise<void>}
   */
  async forceLoadHiddenMessages(container) {
    if (!container) return;

    // Find elements that appear empty / skeleton-like.
    const candidates = [
      ...container.querySelectorAll(
        '[data-lazy], [loading="lazy"], .skeleton, [aria-busy="true"]'
      ),
    ];

    if (!candidates.length) return;

    this._logger.debug(
      `[SmartScroller] forceLoadHiddenMessages: ${candidates.length} candidates`
    );

    for (const el of candidates) {
      if (this._cancelled) break;
      el.scrollIntoView({ behavior: 'instant', block: 'center' });
      await sleep(80);
    }
  }

  /**
   * Returns the current scroll position metrics for a container.
   * @param {Element} [container] - Defaults to the detected container.
   * @returns {ScrollPosition}
   */
  getScrollPosition(container) {
    const c = container ?? this._getContainer();
    if (!c) return { top: 0, bottom: 0, height: 0, scrollable: false };
    return {
      top: c.scrollTop,
      bottom: c.scrollTop + c.clientHeight,
      height: c.scrollHeight,
      scrollable: c.scrollHeight > c.clientHeight,
    };
  }

  /**
   * Saves a checkpoint object to chrome.storage.local.
   * @param {object} data - Arbitrary serializable data.
   * @returns {Promise<void>}
   */
  async saveCheckpoint(data) {
    try {
      await chrome.storage.local.set({
        [CHECKPOINT_KEY]: {
          ...data,
          _savedAt: Date.now(),
          _seenIds: [...this._seenIds],
          _collectedCount: this._collected.length,
        },
      });
      this._logger.debug('[SmartScroller] Checkpoint saved');
    } catch (err) {
      this._logger.warn('[SmartScroller] saveCheckpoint failed:', err);
    }
  }

  /**
   * Loads a saved checkpoint from chrome.storage.local.
   * @returns {Promise<object|null>}
   */
  async loadCheckpoint() {
    try {
      const result = await chrome.storage.local.get(CHECKPOINT_KEY);
      const checkpoint = result[CHECKPOINT_KEY] ?? null;
      if (checkpoint) {
        this._logger.info('[SmartScroller] Checkpoint loaded', checkpoint);
      }
      return checkpoint;
    } catch (err) {
      this._logger.warn('[SmartScroller] loadCheckpoint failed:', err);
      return null;
    }
  }

  /**
   * Signals the current scroll operation to stop gracefully.
   */
  cancel() {
    this._cancelled = true;
    this._running = false;
    this._logger.info('[SmartScroller] Cancelled');
  }

  /**
   * Resumes scrolling from a saved checkpoint.
   * Restores previously seen message IDs to avoid reprocessing.
   * @returns {Promise<ParsedMessage[]>}
   */
  async resume() {
    const checkpoint = await this.loadCheckpoint();
    if (!checkpoint) {
      this._logger.warn('[SmartScroller] No checkpoint found - starting fresh');
      return this.scrollFull();
    }

    // Restore seen IDs so duplicates are skipped.
    if (Array.isArray(checkpoint._seenIds)) {
      checkpoint._seenIds.forEach((id) => this._seenIds.add(id));
      this._logger.info(
        `[SmartScroller] Resumed with ${this._seenIds.size} known message IDs`
      );
    }

    return this.scrollFull();
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  /**
   * Returns the scrollable conversation container element.
   * @returns {Element|null}
   */
  _getContainer() {
    return queryFirst(CONTAINER_SELECTORS);
  }

  /**
   * Collects all currently visible message elements, skipping duplicates.
   * @param {Element} [container]
   */
  _collectVisible(container) {
    const root = container ?? document;
    const elements = queryAllMessages(root);

    let newCount = 0;
    for (let i = 0; i < elements.length; i++) {
      const el = elements[i];
      const id = getMessageId(el, i);
      if (this._seenIds.has(id)) continue;
      this._seenIds.add(id);
      this._collected.push({ id, element: el, index: i });
      newCount++;
    }

    if (newCount > 0) {
      this._logger.debug(
        `[SmartScroller] _collectVisible: +${newCount} new (total ${this._collected.length})`
      );
    }
  }

  /**
   * Flushes a chunk of newly collected messages via the onChunkReady callback.
   * @returns {Promise<void>}
   */
  async _flushChunk() {
    const chunkSize = this._opts.chunkSize;
    const pending = this._collected.slice(-chunkSize);
    if (pending.length && typeof this._opts.onChunkReady === 'function') {
      await this._opts.onChunkReady(pending);
    }
  }

  /**
   * Reports progress via the onProgress callback.
   * @param {number} percent - 0 to 100.
   */
  _reportProgress(percent) {
    if (typeof this._opts.onProgress === 'function') {
      try {
        this._opts.onProgress(Math.min(100, Math.max(0, percent)));
      } catch (_) {}
    }
  }

  /**
   * Returns a no-op logger that matches the expected interface.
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

export { SmartScroller, SPEED_PRESETS, CHECKPOINT_KEY, PROGRESS_EVENT };

// Also attach to window for non-module contexts (content script compatibility).
if (typeof window !== 'undefined') {
  window.SmartScroller = SmartScroller;
}
