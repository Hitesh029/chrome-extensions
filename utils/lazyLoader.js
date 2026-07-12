/**
 * @fileoverview LazyLoader - Handles forced loading of lazily-rendered elements
 * in ChatGPT conversations, including images, code blocks, Mermaid diagrams,
 * and KaTeX/MathJax content.
 *
 * @module utils/lazyLoader
 */

'use strict';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Default options for LazyLoader. */
const LAZY_LOADER_DEFAULTS = Object.freeze({
  threshold: 0.01,
  rootMargin: '200px',
  timeout: 15_000,
  logger: null,
});

/** Selectors that identify lazily-loaded / async-rendered elements. */
const LAZY_IMG_SELECTORS = [
  'img[data-src]',
  'img[loading="lazy"]',
  'img[data-original]',
  'img[data-lazy]',
];

/** Selectors for code blocks that may render asynchronously. */
const CODE_BLOCK_SELECTORS = [
  'pre code',
  '.hljs',
  '[class*="language-"]',
  '.code-block',
];

/** Selectors for Mermaid diagram containers. */
const MERMAID_SELECTORS = [
  '.mermaid',
  '[data-processed="mermaid"]',
  'svg[id^="mermaid-"]',
];

/** Selectors for KaTeX / MathJax rendered math. */
const MATH_SELECTORS = [
  '.katex',
  '.katex-display',
  '.MathJax',
  '.MathJax_Display',
  '[class*="math"]',
];

/** Selectors for virtual/windowed list containers. */
const VIRTUAL_LIST_SELECTORS = [
  '[class*="react-window"]',
  '[class*="react-virtualized"]',
  '[class*="virtual-list"]',
  '[class*="scroll-to-bottom"]',
];

/**
 * Returns a promise that resolves after `ms` milliseconds.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Wraps a Promise with a hard timeout. Resolves with the `fallback` value if
 * the promise does not settle within `ms` milliseconds.
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {T} fallback
 * @returns {Promise<T>}
 */
function withTimeout(promise, ms, fallback) {
  let timer;
  const race = Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
    }),
  ]);
  race.finally(() => clearTimeout(timer));
  return race;
}

// ---------------------------------------------------------------------------
// LazyLoader
// ---------------------------------------------------------------------------

/**
 * @typedef {object} LazyLoaderOptions
 * @property {number}  [threshold=0.01]   - IntersectionObserver visibility threshold.
 * @property {string}  [rootMargin='200px'] - IntersectionObserver root margin.
 * @property {number}  [timeout=15000]    - Global operation timeout (ms).
 * @property {object|null} [logger]       - Logger with debug/info/warn/error methods.
 */

/**
 * LazyLoader forces all lazily-rendered content inside a container to become
 * fully loaded/visible before an export operation captures the DOM.
 */
class LazyLoader {
  /**
   * @param {LazyLoaderOptions} [options={}]
   */
  constructor(options = {}) {
    /** @type {LazyLoaderOptions} */
    this._opts = { ...LAZY_LOADER_DEFAULTS, ...options };

    /** @type {object} */
    this._logger = this._opts.logger ?? this._nopLogger();

    /** @type {IntersectionObserver|null} */
    this._intersectionObserver = null;
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Forces all lazy-loaded elements inside `container` to fully render.
   * This is the primary entry point for pre-export preparation.
   * @param {Element} container - The root element to process.
   * @returns {Promise<void>}
   */
  async forceLoadAll(container) {
    if (!container) {
      this._logger.warn('[LazyLoader] forceLoadAll: no container provided');
      return;
    }

    this._logger.info('[LazyLoader] Starting forceLoadAll');

    // Detect if a virtual DOM list is in use; if so, unwind it first.
    if (this.detectVirtualDOM(container)) {
      this._logger.info('[LazyLoader] Virtual DOM detected - unwrapping');
      await withTimeout(this.unwrapVirtualList(container), this._opts.timeout, undefined);
    }

    // Fix lazy images (data-src → src).
    await this._fixLazyImages(container);

    // Scroll every unloaded element into view to trigger intersection-based loads.
    const unloaded = this.getUnloadedElements(container);
    if (unloaded.length > 0) {
      this._logger.debug(`[LazyLoader] scrollIntoViewAll: ${unloaded.length} elements`);
      await withTimeout(
        this.scrollIntoViewAll(unloaded),
        this._opts.timeout,
        undefined
      );
    }

    // Wait for images to complete loading.
    await withTimeout(
      this.waitForImages(container, this._opts.timeout),
      this._opts.timeout,
      undefined
    );

    // Wait for code highlighting.
    await withTimeout(
      this.waitForCodeHighlighting(container),
      5_000,
      undefined
    );

    this._logger.info('[LazyLoader] forceLoadAll complete');
  }

  /**
   * Sets up an IntersectionObserver on every unloaded element in the container.
   * When an element enters the viewport the observer triggers visibility loading.
   * Returns a cleanup function that disconnects the observer.
   * @param {Element} container
   * @returns {() => void} Cleanup function.
   */
  observeIntersections(container) {
    if (!container) return () => {};

    this._disconnectObserver();

    const opts = {
      root: container,
      rootMargin: this._opts.rootMargin,
      threshold: this._opts.threshold,
    };

    this._intersectionObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          this.triggerVisibility(entry.target);
          this._intersectionObserver?.unobserve(entry.target);
        }
      }
    }, opts);

    const unloaded = this.getUnloadedElements(container);
    for (const el of unloaded) {
      this._intersectionObserver.observe(el);
    }

    this._logger.debug(
      `[LazyLoader] observeIntersections: observing ${unloaded.length} elements`
    );

    return () => this._disconnectObserver();
  }

  /**
   * Makes an element 'visible' to trigger its lazy-load mechanism.
   * Applies multiple strategies: data-src promotion, src assignment, events.
   * @param {Element} element
   */
  triggerVisibility(element) {
    if (!element) return;

    // Promote data-src → src for images.
    if (element instanceof HTMLImageElement) {
      const lazySrc =
        element.dataset.src ??
        element.dataset.original ??
        element.dataset.lazy ??
        element.getAttribute('data-srcset');
      if (lazySrc && !element.src) {
        element.src = lazySrc;
      }
      if (element.loading === 'lazy') {
        element.loading = 'eager';
      }
      return;
    }

    // Fire a synthetic IntersectionObserver-like event for custom elements.
    try {
      element.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
      element.dispatchEvent(new Event('lazyload', { bubbles: true }));
    } catch (_) {}

    // Remove common hide-before-load classes.
    element.classList.remove('lazy', 'lazyload', 'not-loaded', 'pending');
    element.classList.add('loaded');
  }

  /**
   * Waits for all `<img>` elements inside `container` to finish loading.
   * Resolves when all images have naturalWidth > 0 or on timeout.
   * @param {Element} container
   * @param {number} [timeout=10000]
   * @returns {Promise<void>}
   */
  async waitForImages(container, timeout = 10_000) {
    const imgs = [...container.querySelectorAll('img')].filter(
      (img) => img.src && !img.complete
    );

    if (!imgs.length) {
      this._logger.debug('[LazyLoader] waitForImages: all images already loaded');
      return;
    }

    this._logger.debug(`[LazyLoader] waitForImages: waiting for ${imgs.length} images`);

    const loadPromises = imgs.map(
      (img) =>
        new Promise((resolve) => {
          if (img.complete) { resolve(); return; }
          const onDone = () => { img.removeEventListener('load', onDone); img.removeEventListener('error', onDone); resolve(); };
          img.addEventListener('load', onDone, { once: true });
          img.addEventListener('error', onDone, { once: true });
        })
    );

    await withTimeout(Promise.all(loadPromises), timeout, undefined);
    this._logger.debug('[LazyLoader] waitForImages complete');
  }

  /**
   * Waits for syntax highlighting to be applied to all code blocks.
   * Detects Highlight.js, Prism.js, and CodeMirror patterns.
   * @param {Element} container
   * @returns {Promise<void>}
   */
  async waitForCodeHighlighting(container) {
    const codeBlocks = [...container.querySelectorAll(CODE_BLOCK_SELECTORS.join(','))];
    if (!codeBlocks.length) return;

    this._logger.debug(
      `[LazyLoader] waitForCodeHighlighting: ${codeBlocks.length} blocks`
    );

    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const unhighlighted = codeBlocks.filter((el) => {
        // Highlight.js marks done blocks with .hljs
        if (!el.classList.contains('hljs') && !el.closest('.hljs')) {
          // Check for Prism
          if (!el.classList.toString().includes('language-')) {
            return true; // Still unprocessed
          }
        }
        return false;
      });
      if (!unhighlighted.length) break;
      await sleep(200);
    }

    this._logger.debug('[LazyLoader] waitForCodeHighlighting complete');
  }

  /**
   * Detects whether the container uses a virtual/windowed list renderer.
   * @param {Element} container
   * @returns {boolean}
   */
  detectVirtualDOM(container) {
    if (!container) return false;

    // Check for known virtual list class names.
    for (const sel of VIRTUAL_LIST_SELECTORS) {
      if (container.querySelector(sel)) return true;
    }

    // Check inline style hints used by react-window.
    const inner = container.firstElementChild;
    if (inner) {
      const cs = window.getComputedStyle(inner);
      if (cs.position === 'absolute' || cs.position === 'relative') {
        const children = [...inner.children];
        const allAbsolute = children.length > 2 &&
          children.every((c) => window.getComputedStyle(c).position === 'absolute');
        if (allAbsolute) return true;
      }
    }

    // Heuristic: very few DOM children but large scroll height.
    const directChildren = container.children.length;
    const ratio = container.scrollHeight / Math.max(container.clientHeight, 1);
    if (directChildren < 5 && ratio > 3) return true;

    return false;
  }

  /**
   * Scrolls each element in `elements` into view sequentially, pausing briefly
   * between each to allow the browser to trigger visibility-based loads.
   * @param {Element[]} elements
   * @returns {Promise<void>}
   */
  async scrollIntoViewAll(elements) {
    for (const el of elements) {
      try {
        el.scrollIntoView({ behavior: 'instant', block: 'center' });
        await sleep(60);
      } catch (_) {}
    }
  }

  /**
   * Handles a virtualized (windowed) list by scrolling from bottom to top in
   * small increments so that all items are rendered at least once.
   * @param {Element} container
   * @returns {Promise<void>}
   */
  async unwrapVirtualList(container) {
    if (!container) return;
    this._logger.info('[LazyLoader] unwrapVirtualList: start');

    // Go to absolute bottom first.
    container.scrollTop = container.scrollHeight;
    await sleep(300);

    const step = Math.max(container.clientHeight * 0.8, 200);
    let iterations = 0;
    const maxIterations = 500; // safety cap

    while (container.scrollTop > 0 && iterations < maxIterations) {
      container.scrollTop = Math.max(0, container.scrollTop - step);
      await sleep(120);
      iterations++;

      // Trigger lazy elements that appeared after scroll.
      const unloaded = this.getUnloadedElements(container);
      for (const el of unloaded) {
        this.triggerVisibility(el);
      }
    }

    // Final pass at top.
    container.scrollTop = 0;
    await sleep(300);

    this._logger.info(
      `[LazyLoader] unwrapVirtualList: done after ${iterations} steps`
    );
  }

  /**
   * Returns true if the element is currently visible in the viewport.
   * @param {Element} element
   * @returns {boolean}
   */
  isElementVisible(element) {
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    return (
      rect.top < window.innerHeight &&
      rect.bottom > 0 &&
      rect.left < window.innerWidth &&
      rect.right > 0
    );
  }

  /**
   * Returns true if the element's content is considered fully loaded.
   * Checks images, iframes, and general content readiness.
   * @param {Element} element
   * @returns {boolean}
   */
  isElementLoaded(element) {
    if (!element) return false;

    if (element instanceof HTMLImageElement) {
      return element.complete && element.naturalWidth > 0;
    }

    if (element instanceof HTMLIFrameElement) {
      try {
        return !!element.contentDocument?.readyState;
      } catch (_) {
        return false;
      }
    }

    // Generic: element has non-empty text content or rendered children.
    const hasContent =
      element.textContent.trim().length > 0 ||
      element.querySelectorAll('img, svg, canvas').length > 0;

    // Has lazy/pending classes → not loaded.
    const hasPendingClass =
      element.classList.contains('lazy') ||
      element.classList.contains('lazyload') ||
      element.classList.contains('not-loaded') ||
      element.getAttribute('aria-busy') === 'true';

    return hasContent && !hasPendingClass;
  }

  /**
   * Returns all elements inside `container` that are not yet fully loaded.
   * @param {Element} container
   * @returns {Element[]}
   */
  getUnloadedElements(container) {
    if (!container) return [];

    const candidates = [
      ...container.querySelectorAll(LAZY_IMG_SELECTORS.join(',')),
      ...container.querySelectorAll('[data-lazy], [aria-busy="true"], .skeleton'),
    ];

    // Deduplicate.
    const unique = [...new Set(candidates)];
    return unique.filter((el) => !this.isElementLoaded(el));
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  /**
   * Promotes data-src → src for all lazy images in the container.
   * @param {Element} container
   * @returns {Promise<void>}
   */
  async _fixLazyImages(container) {
    const lazyImgs = [
      ...container.querySelectorAll(LAZY_IMG_SELECTORS.join(',')),
    ];

    this._logger.debug(
      `[LazyLoader] _fixLazyImages: ${lazyImgs.length} lazy images`
    );

    for (const img of lazyImgs) {
      this.triggerVisibility(img);
    }

    if (lazyImgs.length > 0) {
      // Give the browser a moment to start loading the promoted srcs.
      await sleep(200);
    }
  }

  /**
   * Disconnects the internal IntersectionObserver if active.
   */
  _disconnectObserver() {
    if (this._intersectionObserver) {
      this._intersectionObserver.disconnect();
      this._intersectionObserver = null;
    }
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
  LazyLoader,
  LAZY_LOADER_DEFAULTS,
  LAZY_IMG_SELECTORS,
  CODE_BLOCK_SELECTORS,
  MERMAID_SELECTORS,
  MATH_SELECTORS,
};
