/**
 * @file capture.js
 * @description DOM capture for Playwright CLI. Extracts full ChatGPT conversations
 *   including metadata, messages, code blocks, images, and raw HTML.
 * @module playwright/capture
 */

import { writeFile } from 'fs/promises';
import path from 'path';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Selectors tried in order to find the conversation container. */
const CONVERSATION_SELECTORS = [
  'main [data-testid^="conversation-turn"]',
  'div[class*="conversation"]',
  'main div[role="presentation"]',
  'main',
];

/** Selectors for individual message turns. */
const TURN_SELECTORS = [
  '[data-testid^="conversation-turn"]',
  '[data-message-id]',
  '.group\\/conversation-turn',
  'article',
];

/** Selectors for the model name badge. */
const MODEL_SELECTORS = [
  '[data-testid="model-selector-dropdown"]',
  'button[aria-label*="model"]',
  'span[class*="model"]',
  '[data-testid*="model"]',
  'button[id*="model"]',
];

/** Selectors for the conversation title. */
const TITLE_SELECTORS = [
  'title',
  'h1',
  '[data-testid="chat-title"]',
  'nav a[aria-current="page"]',
  '.active a',
];

/** Maximum wait iterations when polling for lazy content. */
const MAX_LAZY_WAIT_ITERATIONS = 30;

/** Delay (ms) between lazy-load polling ticks. */
const LAZY_POLL_INTERVAL_MS = 500;

// ---------------------------------------------------------------------------
// Types / JSDoc typedefs
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} ParsedMessage
 * @property {string}   id        - Unique message id (data-message-id or generated).
 * @property {'user'|'assistant'|'system'} role - Speaker role.
 * @property {string}   content   - Plain-text / markdown content of the message.
 * @property {string}   html      - Raw inner HTML of the message bubble.
 * @property {string[]} images    - Absolute image src URLs found in the message.
 * @property {Array<{lang:string, code:string}>} codeBlocks - Extracted code blocks.
 * @property {number}   index     - Zero-based turn index.
 * @property {string}   timestamp - ISO-8601 timestamp if available, otherwise ''.
 */

/**
 * @typedef {Object} ConversationMetadata
 * @property {string} title        - Conversation title.
 * @property {string} url          - Page URL.
 * @property {string} model        - Model name (e.g. "GPT-4o").
 * @property {string} date         - ISO-8601 date string.
 * @property {number} messageCount - Number of messages extracted.
 */

/**
 * @typedef {Object} ParsedConversation
 * @property {ConversationMetadata}    metadata  - Extracted conversation metadata.
 * @property {ParsedMessage[]}         messages  - All parsed message objects.
 * @property {string}                  rawHtml   - Full page outer HTML.
 * @property {Map<string, string>}     imageMap  - URL to base64 data URI mapping.
 */

/**
 * @typedef {Object} CaptureOptions
 * @property {boolean}  [embedImages=true]  - Whether to download and embed images.
 * @property {number}   [timeout=30000]     - Timeout in ms for page operations.
 * @property {Object}   [logger]            - Logger implementing .debug/.info/.warn/.error.
 */

/**
 * @typedef {Object} CaptureStats
 * @property {number} messagesFound    - Number of message turns detected.
 * @property {number} imagesFound      - Total image URLs discovered.
 * @property {number} imagesEmbedded   - Images successfully base64-encoded.
 * @property {number} codeBlocksFound  - Total code blocks extracted.
 * @property {number} captureTimeMs    - Wall time for the full capture in ms.
 * @property {boolean} partial         - True if capture completed with some errors.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Normalises an absolute or protocol-relative URL against a base URL.
 * @param {string} src  - Possibly relative image src.
 * @param {string} base - Page URL used for resolution.
 * @returns {string} Absolute URL.
 */
function resolveUrl(src, base) {
  try {
    return new URL(src, base).href;
  } catch {
    return src;
  }
}

/**
 * Returns a no-op logger if none is provided.
 * @returns {Object} Silent logger.
 */
function noop() {}
function createNullLogger() {
  return { debug: noop, info: noop, warn: noop, error: noop };
}

/**
 * Slugifies a string for use in file names.
 * @param {string} text - Raw text.
 * @returns {string} URL-safe slug.
 */
function slugify(text) {
  return text
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 80);
}

// ---------------------------------------------------------------------------
// Main class
// ---------------------------------------------------------------------------

/**
 * Captures a full ChatGPT conversation from a Playwright page.
 *
 * @example
 * const capture = new DOMCapture(page, { embedImages: true, logger: myLogger });
 * const conversation = await capture.captureAll(page);
 */
export class DOMCapture {
  /**
   * @param {import('playwright').Page} page    - Playwright page instance.
   * @param {CaptureOptions}            options - Capture configuration.
   */
  constructor(page, options = {}) {
    this._page = page;
    this._options = {
      embedImages: true,
      timeout: 30_000,
      logger: createNullLogger(),
      ...options,
    };
    this._log = this._options.logger;

    /** @type {CaptureStats} */
    this._stats = {
      messagesFound: 0,
      imagesFound: 0,
      imagesEmbedded: 0,
      codeBlocksFound: 0,
      captureTimeMs: 0,
      partial: false,
    };
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Captures the full conversation from the page and returns a ParsedConversation.
   * Errors in individual steps degrade gracefully — partial data is returned
   * rather than throwing, and stats.partial is set to true.
   *
   * @param {import('playwright').Page} page - Playwright page (may differ from constructor page).
   * @returns {Promise<ParsedConversation>} The fully-populated conversation object.
   */
  async captureAll(page) {
    const startTime = Date.now();
    this._log.info('[DOMCapture] Starting full conversation capture');

    /** @type {ParsedConversation} */
    const result = {
      metadata: { title: '', url: '', model: '', date: new Date().toISOString(), messageCount: 0 },
      messages: [],
      rawHtml: '',
      imageMap: new Map(),
    };

    try {
      await this.waitForFullLoad(page, this._options.timeout);
    } catch (err) {
      this._log.warn('[DOMCapture] waitForFullLoad timed out, proceeding anyway:', err.message);
      this._stats.partial = true;
    }

    try {
      await this.injectExtractionScript(page);
    } catch (err) {
      this._log.warn('[DOMCapture] Could not inject extraction helpers:', err.message);
      this._stats.partial = true;
    }

    // Metadata
    try {
      result.metadata = await this.extractMetadata(page);
    } catch (err) {
      this._log.error('[DOMCapture] Metadata extraction failed:', err.message);
      this._stats.partial = true;
    }

    // Messages
    try {
      result.messages = await this.extractMessages(page);
      this._stats.messagesFound = result.messages.length;
      result.metadata.messageCount = result.messages.length;
    } catch (err) {
      this._log.error('[DOMCapture] Message extraction failed:', err.message);
      this._stats.partial = true;
    }

    // Count code blocks
    for (const msg of result.messages) {
      this._stats.codeBlocksFound += msg.codeBlocks?.length ?? 0;
    }

    // Collect all image URLs
    const allImageUrls = new Set();
    for (const msg of result.messages) {
      for (const src of msg.images ?? []) {
        allImageUrls.add(src);
      }
    }
    this._stats.imagesFound = allImageUrls.size;

    // Image download + embedding
    if (this._options.embedImages && allImageUrls.size > 0) {
      try {
        result.imageMap = await this.downloadImages(page, result.messages);
        result.messages = this.embedImagesInMessages(result.messages, result.imageMap);
        this._stats.imagesEmbedded = result.imageMap.size;
      } catch (err) {
        this._log.error('[DOMCapture] Image embedding failed:', err.message);
        this._stats.partial = true;
      }
    }

    // Raw HTML
    try {
      result.rawHtml = await this.getConversationHTML(page);
    } catch (err) {
      this._log.warn('[DOMCapture] Could not get conversation HTML, falling back to full page:', err.message);
      try {
        result.rawHtml = await this.getPageHTML(page);
      } catch (e2) {
        this._log.error('[DOMCapture] Full page HTML also failed:', e2.message);
        this._stats.partial = true;
        result.rawHtml = '';
      }
    }

    this._stats.captureTimeMs = Date.now() - startTime;
    this._log.info(
      '[DOMCapture] Capture complete in ' + this._stats.captureTimeMs + 'ms — ' +
      result.messages.length + ' messages, ' + result.imageMap.size + ' images embedded'
    );

    return result;
  }

  /**
   * Extracts conversation metadata from the page.
   *
   * @param {import('playwright').Page} page - Playwright page.
   * @returns {Promise<ConversationMetadata>} Extracted metadata.
   */
  async extractMetadata(page) {
    this._log.debug('[DOMCapture] Extracting metadata');

    const url = page.url();
    const date = new Date().toISOString();

    const { title, model } = await page.evaluate(
      ({ titleSelectors, modelSelectors }) => {
        // ---- Title ----
        let title = document.title ? document.title.replace(/\s*[-|].*$/, '').trim() : '';
        for (const sel of titleSelectors) {
          try {
            const el = document.querySelector(sel);
            if (el && el.textContent && el.textContent.trim()) {
              title = el.textContent.trim();
              title = title.replace(/\s*[--]\s*ChatGPT\s*$/, '').trim();
              if (title) { break; }
            }
          } catch { /* ignore invalid selectors */ }
        }
        if (!title) { title = 'ChatGPT Conversation'; }

        // ---- Model ----
        let model = '';
        for (const sel of modelSelectors) {
          try {
            const el = document.querySelector(sel);
            if (el) {
              model = (el.textContent ? el.textContent.trim() : '') ||
                       el.getAttribute('aria-label') || '';
              if (model) { break; }
            }
          } catch { /* ignore */ }
        }
        if (!model) {
          const bodyText = document.body ? document.body.innerText : '';
          const match = bodyText.match(/\b(GPT-4o?(?:\s*mini)?|o[134](?:-\w+)?)\b/i);
          if (match) { model = match[1]; }
        }
        if (!model) { model = 'Unknown'; }

        return { title, model };
      },
      { titleSelectors: TITLE_SELECTORS, modelSelectors: MODEL_SELECTORS }
    );

    return { title, url, model, date, messageCount: 0 };
  }

  /**
   * Extracts all message objects from the conversation via page.evaluate.
   *
   * @param {import('playwright').Page} page - Playwright page.
   * @returns {Promise<ParsedMessage[]>} Array of parsed messages.
   */
  async extractMessages(page) {
    this._log.debug('[DOMCapture] Extracting messages via page.evaluate');

    const pageUrl = page.url();

    const messages = await page.evaluate(
      ({ turnSelectors, pageUrl }) => {
        function findAll(selectors) {
          for (var i = 0; i < selectors.length; i++) {
            try {
              var nodes = document.querySelectorAll(selectors[i]);
              if (nodes.length > 0) { return Array.from(nodes); }
            } catch (e) { /* ignore */ }
          }
          return [];
        }

        function extractTextContent(el) {
          var walker = document.createTreeWalker(
            el,
            NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
            null
          );
          var text = '';
          var node;
          while ((node = walker.nextNode())) {
            if (node.nodeType === Node.TEXT_NODE) {
              text += node.textContent;
            } else if (node.nodeType === Node.ELEMENT_NODE) {
              var tag = node.tagName.toLowerCase();
              if (tag === 'br') { text += '\n'; }
              if (tag === 'p' && text && text.slice(-2) !== '\n\n') { text += '\n\n'; }
              if (['h1','h2','h3','h4','h5','h6'].indexOf(tag) !== -1) {
                var level = parseInt(tag[1], 10);
                var prefix = '';
                for (var j = 0; j < level; j++) { prefix += '#'; }
                text += '\n' + prefix + ' ';
              }
            }
          }
          return text.trim();
        }

        function extractCodeBlocks(el) {
          var blocks = [];
          var pres = el.querySelectorAll('pre');
          for (var i = 0; i < pres.length; i++) {
            var pre = pres[i];
            var codeEl = pre.querySelector('code');
            var langEl = pre.querySelector('[class*="language-"]') || pre.querySelector('.hljs');
            var lang = '';
            if (langEl) {
              var cls = langEl.className || '';
              var match = cls.match(/language-(\w+)/);
              if (match) { lang = match[1]; }
            }
            if (!lang) {
              lang = pre.getAttribute('data-language') || '';
              if (!lang && codeEl) {
                lang = codeEl.getAttribute('data-language') || '';
              }
            }
            var code = codeEl ? codeEl.textContent : pre.textContent;
            if (code && code.trim()) {
              blocks.push({ lang: lang || 'plaintext', code: code });
            }
          }
          return blocks;
        }

        function extractImages(el, baseUrl) {
          var imgs = Array.from(el.querySelectorAll('img'));
          var results = [];
          for (var i = 0; i < imgs.length; i++) {
            var src = imgs[i].src || imgs[i].getAttribute('data-src') || '';
            if (src && src.indexOf('data:') !== 0 && src.indexOf('http') === 0) {
              try {
                results.push(new URL(src, baseUrl).href);
              } catch(e) {
                results.push(src);
              }
            }
          }
          return results;
        }

        function determineRole(el) {
          var authorRole = el.getAttribute('data-message-author-role');
          if (!authorRole) {
            var child = el.querySelector('[data-message-author-role]');
            if (child) { authorRole = child.getAttribute('data-message-author-role'); }
          }
          if (authorRole) { return authorRole === 'user' ? 'user' : 'assistant'; }

          var label = el.getAttribute('aria-label') || '';
          if (/user/i.test(label)) { return 'user'; }
          if (/assistant|chatgpt|gpt/i.test(label)) { return 'assistant'; }

          var testId = el.getAttribute('data-testid') || '';
          if (/user/i.test(testId)) { return 'user'; }

          if (el.className && /user/i.test(el.className)) { return 'user'; }

          return 'assistant';
        }

        var turns = findAll(turnSelectors);
        if (!turns.length) { return []; }

        var parsed = [];
        for (var i = 0; i < turns.length; i++) {
          var turn = turns[i];
          try {
            var id = turn.getAttribute('data-message-id') ||
              (turn.querySelector('[data-message-id]') &&
               turn.querySelector('[data-message-id]').getAttribute('data-message-id')) ||
              ('msg-' + i);

            var role = determineRole(turn);

            var contentEl = turn.querySelector('[data-message-content]') ||
              turn.querySelector('.prose') ||
              turn.querySelector('[class*="prose"]') ||
              turn.querySelector('[class*="message-content"]') ||
              turn.querySelector('.markdown') ||
              turn;

            var html = contentEl.innerHTML || '';
            var content = extractTextContent(contentEl);
            var images = extractImages(turn, pageUrl);
            var codeBlocks = extractCodeBlocks(turn);

            var timeEl = turn.querySelector('time');
            var timestamp = (timeEl && timeEl.getAttribute('datetime')) ||
              turn.getAttribute('data-timestamp') || '';

            parsed.push({
              id: id,
              role: role,
              content: content,
              html: html,
              images: images,
              codeBlocks: codeBlocks,
              index: i,
              timestamp: timestamp,
            });
          } catch (err) {
            parsed.push({
              id: 'msg-' + i,
              role: 'assistant',
              content: '[Extraction error]',
              html: '',
              images: [],
              codeBlocks: [],
              index: i,
              timestamp: '',
            });
          }
        }
        return parsed;
      },
      { turnSelectors: TURN_SELECTORS, pageUrl }
    );

    this._log.debug('[DOMCapture] Extracted ' + messages.length + ' messages');
    return messages;
  }

  /**
   * Downloads all images referenced in messages using page-context fetch.
   * Uses the page's cookie context so authenticated images are accessible.
   *
   * @param {import('playwright').Page} page     - Playwright page.
   * @param {ParsedMessage[]}           messages - Parsed messages with image URLs.
   * @returns {Promise<Map<string, string>>} Map of URL to base64 data URI.
   */
  async downloadImages(page, messages) {
    this._log.debug('[DOMCapture] Downloading images');

    const imageUrls = new Set();
    for (const msg of messages) {
      for (const src of msg.images ?? []) {
        imageUrls.add(src);
      }
    }

    /** @type {Map<string, string>} */
    const imageMap = new Map();

    // Collect cookies for authenticated requests
    const cookies = await page.context().cookies();
    const cookieHeader = cookies.map(c => `${c.name}=${c.value}`).join('; ');

    for (const url of imageUrls) {
      try {
        const dataUri = await page.evaluate(
          async ({ imgUrl, cookieHdr }) => {
            try {
              const res = await fetch(imgUrl, {
                credentials: 'include',
                headers: cookieHdr ? { Cookie: cookieHdr } : {},
              });
              if (!res.ok) { return null; }
              const blob = await res.blob();
              return await new Promise((resolve) => {
                const reader = new FileReader();
                reader.onloadend = () => resolve(reader.result);
                reader.onerror = () => resolve(null);
                reader.readAsDataURL(blob);
              });
            } catch (e) {
              return null;
            }
          },
          { imgUrl: url, cookieHdr: cookieHeader }
        );

        if (dataUri && typeof dataUri === 'string') {
          imageMap.set(url, dataUri);
          this._log.debug('[DOMCapture] Downloaded image: ' + url.slice(0, 60) + '...');
        } else {
          this._log.warn('[DOMCapture] Failed to download image: ' + url.slice(0, 60) + '...');
        }
      } catch (err) {
        this._log.warn('[DOMCapture] Image download error for ' + url.slice(0, 60) + ': ' + err.message);
      }
    }

    this._log.info('[DOMCapture] Downloaded ' + imageMap.size + '/' + imageUrls.size + ' images');
    return imageMap;
  }

  /**
   * Replaces remote image src values with base64 data URIs in message HTML.
   *
   * @param {ParsedMessage[]}        messages - Messages to transform.
   * @param {Map<string, string>}    imageMap - URL to data URI map.
   * @returns {ParsedMessage[]} New array with embedded HTML.
   */
  embedImagesInMessages(messages, imageMap) {
    return messages.map(msg => {
      if (!msg.images?.length || !msg.html) { return msg; }

      let html = msg.html;
      for (const [url, dataUri] of imageMap) {
        const escaped = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        html = html.replace(new RegExp(escaped, 'g'), dataUri);
      }

      const images = msg.images.filter(src => !imageMap.has(src));
      return { ...msg, html, images };
    });
  }

  /**
   * Gets the full outer HTML of the page.
   *
   * @param {import('playwright').Page} page - Playwright page.
   * @returns {Promise<string>} Full page HTML.
   */
  async getPageHTML(page) {
    this._log.debug('[DOMCapture] Getting full page HTML');
    return page.evaluate(() => document.documentElement.outerHTML);
  }

  /**
   * Gets just the conversation container HTML.
   *
   * @param {import('playwright').Page} page - Playwright page.
   * @returns {Promise<string>} Conversation container HTML.
   */
  async getConversationHTML(page) {
    this._log.debug('[DOMCapture] Getting conversation container HTML');

    return page.evaluate(({ selectors }) => {
      for (var i = 0; i < selectors.length; i++) {
        try {
          var el = document.querySelector(selectors[i]);
          if (el) { return el.outerHTML; }
        } catch (e) { /* ignore */ }
      }
      var main = document.querySelector('main');
      return main ? main.outerHTML : document.body.outerHTML;
    }, { selectors: CONVERSATION_SELECTORS });
  }

  /**
   * Injects helper functions into the page context for extraction.
   * Idempotent — skips re-injection if already present.
   *
   * @param {import('playwright').Page} page - Playwright page.
   * @returns {Promise<void>}
   */
  async injectExtractionScript(page) {
    this._log.debug('[DOMCapture] Injecting extraction helpers');

    const alreadyInjected = await page.evaluate(() => !!window.__chatgptExporterInjected);
    if (alreadyInjected) {
      this._log.debug('[DOMCapture] Extraction helpers already injected, skipping');
      return;
    }

    await page.evaluate(() => {
      window.__chatgptExporterInjected = true;

      window.__getMessageTurns = function() {
        var selectors = [
          '[data-testid^="conversation-turn"]',
          '[data-message-id]',
          'article',
        ];
        for (var i = 0; i < selectors.length; i++) {
          var nodes = document.querySelectorAll(selectors[i]);
          if (nodes.length > 0) { return Array.from(nodes); }
        }
        return [];
      };

      window.__isPageFullyLoaded = function() {
        var streaming = document.querySelectorAll(
          '[data-testid="thinking-indicator"], .result-streaming'
        );
        return streaming.length === 0;
      };

      window.__scrollToBottom = function() {
        window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
      };

      window.__scrollToTop = function() {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      };
    });

    this._log.debug('[DOMCapture] Extraction helpers injected');
  }

  /**
   * Waits until all lazy-loaded content is visible and no streaming is occurring.
   *
   * @param {import('playwright').Page} page    - Playwright page.
   * @param {number}                   timeout  - Max wait in ms.
   * @returns {Promise<void>}
   * @throws {Error} If timed out before page settled.
   */
  async waitForFullLoad(page, timeout = 30_000) {
    this._log.debug('[DOMCapture] Waiting for full page load');

    const deadline = Date.now() + timeout;

    try {
      await page.waitForLoadState('networkidle', { timeout: Math.min(timeout, 15_000) });
    } catch {
      this._log.warn('[DOMCapture] networkidle timeout, continuing');
    }

    let previousCount = -1;
    let stableIterations = 0;
    const STABLE_THRESHOLD = 3;

    for (let i = 0; i < MAX_LAZY_WAIT_ITERATIONS; i++) {
      if (Date.now() >= deadline) {
        throw new Error('waitForFullLoad timed out after ' + timeout + 'ms');
      }

      const { isLoaded, messageCount } = await page.evaluate(() => {
        var streaming = document.querySelectorAll(
          '[data-testid="thinking-indicator"], .result-streaming'
        );
        var turns = document.querySelectorAll(
          '[data-testid^="conversation-turn"], [data-message-id], article'
        );
        return { isLoaded: streaming.length === 0, messageCount: turns.length };
      });

      if (isLoaded && messageCount === previousCount) {
        stableIterations++;
        if (stableIterations >= STABLE_THRESHOLD) {
          this._log.debug('[DOMCapture] Page stable with ' + messageCount + ' messages');
          return;
        }
      } else {
        stableIterations = 0;
        previousCount = messageCount;
      }

      await page.waitForTimeout(LAZY_POLL_INTERVAL_MS);
    }

    this._log.warn('[DOMCapture] Max iterations reached during waitForFullLoad');
  }

  /**
   * Returns current capture statistics.
   *
   * @returns {CaptureStats} Snapshot of statistics accumulated so far.
   */
  getStats() {
    return { ...this._stats };
  }
}

export default DOMCapture;
