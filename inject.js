/**
 * @fileoverview inject.js — Injected into the ChatGPT page context via chrome.scripting.executeScript.
 * Runs in PAGE context (not isolated world) so it has direct DOM + React fiber access.
 *
 * Exposes window.ChatGPTExtractor with:
 *   extractAll, extractMetadata, getMessageCount, getScrollHeight, getScrollTop,
 *   scrollBy, scrollToPosition, scrollToTop, scrollToBottom, waitForMutation,
 *   isAtTop, isAtBottom, getConversationId, getModelName, exportToJson
 *
 * @version 1.0.0
 */

(function installChatGPTExtractor() {
  'use strict';

  // ─── Guard: already installed ─────────────────────────────────────────────
  if (window.ChatGPTExtractor && window.ChatGPTExtractor.__version === '1.0.0') {
    document.dispatchEvent(new CustomEvent('chatgpt-extractor-ready'));
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // SECTION 1 — Selector Banks
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Priority-ordered CSS selector lists for each logical target.
   * First match wins.
   */
  const SELECTORS = {
    /** Top-level scrollable conversation container */
    scrollContainer: [
      'div[class*="overflow-y-auto"]',
      'main div[class*="flex-col"]',
      'div[class*="react-scroll-to-bottom"]',
      'div[class*="conversation-content"]',
      '#__next main',
      'main',
    ],

    /** Each individual message turn (user OR assistant) */
    messageTurn: [
      'article[data-testid^="conversation-turn-"]',
      'div[data-testid^="conversation-turn-"]',
      'div[class*="group/conversation-turn"]',
      'div[class*="min-h-[20px]"][class*="flex-col"]',
      '[data-message-id]',
      '[data-scroll-anchor]',
    ],

    /** Role attribute or indicator inside a turn */
    roleIndicator: [
      '[data-message-author-role]',
      '[class*="user-message"]',
      '[class*="assistant-message"]',
      'img[alt*="User"]',
      'img[alt*="ChatGPT"]',
      'svg[class*="user"]',
    ],

    /** The markdown/text body of a message */
    messageBody: [
      '[data-message-id] .markdown',
      '[data-message-id] .prose',
      '[class*="markdown"] .prose',
      '.markdown.prose',
      'div.prose',
      '[class*="whitespace-pre-wrap"]',
      '[class*="text-message"]',
    ],

    /** Code blocks inside a message */
    codeBlock: [
      'pre code',
      'pre[class*="language-"]',
      '.hljs',
    ],

    /** Conversation page title */
    pageTitle: [
      'h1[class*="text-base"]',
      'title',
      'nav [class*="text-ellipsis"]',
      '#conversation-title',
      'h1',
    ],

    /** Model name badge/text */
    modelBadge: [
      '[data-testid="model-switcher-dropdown-button"]',
      'button[aria-label*="Model"]',
      'span[class*="model-name"]',
      '[class*="model-switcher"] span',
      '[class*="gpt-4"]',
      'button[id*="model"]',
    ],

    /** Images inside messages */
    messageImage: [
      'img[alt]:not([alt=""])',
      'img[class*="dalle"]',
      'img[src*="oaistatic"]',
      'img[src*="openai"]',
    ],

    /** Virtualized list sentinel */
    virtualizedList: [
      '[class*="virtualized"]',
      '[class*="virtual-list"]',
      '[data-virtualized]',
      '[class*="react-window"]',
      '[class*="react-virtualized"]',
    ],

    /** Timestamp or metadata region */
    timestampRegion: [
      'time[datetime]',
      '[class*="created-at"]',
      '[class*="timestamp"]',
    ],
  };

  // ══════════════════════════════════════════════════════════════════════════
  // SECTION 2 — Low-level Utilities
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Returns the first element matched by any selector in the list.
   * @param {string[]} selectorList
   * @param {Element|Document} [root=document]
   * @returns {Element|null}
   */
  function queryFirst(selectorList, root = document) {
    for (const sel of selectorList) {
      try {
        const el = root.querySelector(sel);
        if (el) return el;
      } catch (_) { /* invalid selector — skip */ }
    }
    return null;
  }

  /**
   * Returns all elements matched by any selector in the list (deduped).
   * @param {string[]} selectorList
   * @param {Element|Document} [root=document]
   * @returns {Element[]}
   */
  function queryAll(selectorList, root = document) {
    const seen = new Set();
    const results = [];
    for (const sel of selectorList) {
      try {
        const nodes = root.querySelectorAll(sel);
        for (const el of nodes) {
          if (!seen.has(el)) {
            seen.add(el);
            results.push(el);
          }
        }
      } catch (_) { /* invalid selector — skip */ }
    }
    return results;
  }

  /**
   * Safely read a text value from the first matching element.
   * @param {string[]} selectorList
   * @param {Element|Document} [root=document]
   * @returns {string}
   */
  function readText(selectorList, root = document) {
    const el = queryFirst(selectorList, root);
    return el?.textContent?.trim() ?? '';
  }

  // ══════════════════════════════════════════════════════════════════════════
  // SECTION 3 — React Fiber Access
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Gets the React fiber root key for a DOM node.
   * React attaches internal state under a __reactFiber$<hash> key.
   * @param {Element} el
   * @returns {string|null}
   */
  function getFiberKey(el) {
    return Object.keys(el).find(
      (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'),
    ) ?? null;
  }

  /**
   * Retrieves the React fiber node for a DOM element.
   * @param {Element} el
   * @returns {object|null}
   */
  function getFiber(el) {
    const key = getFiberKey(el);
    return key ? el[key] : null;
  }

  /**
   * Walks the React fiber tree upward (via `return`) from `fiber` until
   * `predicate` returns truthy, or until we exhaust the tree.
   * @param {object} fiber
   * @param {(f: object) => boolean} predicate
   * @param {number} [maxDepth=30]
   * @returns {object|null}
   */
  function fiberWalkUp(fiber, predicate, maxDepth = 30) {
    let current = fiber;
    let depth = 0;
    while (current && depth < maxDepth) {
      if (predicate(current)) return current;
      current = current.return;
      depth++;
    }
    return null;
  }

  /**
   * Walks the React fiber tree downward (via `child` / `sibling`) from `fiber`
   * until `predicate` returns truthy.
   * @param {object} fiber
   * @param {(f: object) => boolean} predicate
   * @param {number} [maxDepth=20]
   * @returns {object|null}
   */
  function fiberWalkDown(fiber, predicate, maxDepth = 20) {
    if (!fiber || maxDepth === 0) return null;
    if (predicate(fiber)) return fiber;
    const fromChild = fiberWalkDown(fiber.child, predicate, maxDepth - 1);
    if (fromChild) return fromChild;
    return fiberWalkDown(fiber.sibling, predicate, maxDepth - 1);
  }

  /**
   * Attempts to extract hidden metadata (message ID, role, model, etc.)
   * from the React props attached to a turn element's fiber.
   * @param {Element} turnEl
   * @returns {{ id?: string, role?: string, model?: string, createTime?: number, contentType?: string }}
   */
  function extractFiberMetadata(turnEl) {
    const meta = {};
    try {
      const fiber = getFiber(turnEl);
      if (!fiber) return meta;

      // Walk up to find props with message data
      const propsNode = fiberWalkUp(fiber, (f) => {
        const p = f.memoizedProps ?? f.pendingProps;
        return p && (p.message || p.messageId || p.conversationId);
      });

      if (propsNode) {
        const props = propsNode.memoizedProps ?? propsNode.pendingProps;
        const msg = props?.message ?? props;
        meta.id = msg?.id ?? msg?.messageId ?? undefined;
        meta.role = msg?.author?.role ?? msg?.role ?? undefined;
        meta.model = msg?.metadata?.model_slug ?? msg?.model ?? undefined;
        meta.createTime = msg?.create_time ?? msg?.createTime ?? undefined;
        meta.contentType = msg?.content?.content_type ?? msg?.contentType ?? undefined;
        meta.parentId = msg?.parent_id ?? msg?.parentId ?? undefined;
        meta.status = msg?.status ?? undefined;
      }
    } catch (_) {
      // Fiber access can fail if React internals changed — silently ignore
    }
    return meta;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // SECTION 4 — Scroll Container Resolution
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Resolves the primary scrollable container for the conversation.
   * Falls back to document.documentElement if nothing scrollable is found.
   * @returns {Element}
   */
  function resolveScrollContainer() {
    // Try known selectors first
    for (const sel of SELECTORS.scrollContainer) {
      try {
        const candidates = document.querySelectorAll(sel);
        for (const el of candidates) {
          const style = window.getComputedStyle(el);
          const overflowY = style.overflowY;
          const isScrollable =
            (overflowY === 'auto' || overflowY === 'scroll') &&
            el.scrollHeight > el.clientHeight;
          if (isScrollable) return el;
        }
      } catch (_) {}
    }

    // Fallback: walk upward from first message turn
    const firstTurn = queryFirst(SELECTORS.messageTurn);
    if (firstTurn) {
      let ancestor = firstTurn.parentElement;
      while (ancestor && ancestor !== document.documentElement) {
        const style = window.getComputedStyle(ancestor);
        if (
          (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
          ancestor.scrollHeight > ancestor.clientHeight
        ) {
          return ancestor;
        }
        ancestor = ancestor.parentElement;
      }
    }

    return document.documentElement;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // SECTION 5 — Message Extraction
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Determines the role ('user' | 'assistant' | 'system' | 'tool') of a turn element.
   * Tries data attributes first, then class names, then fiber.
   * @param {Element} turnEl
   * @returns {'user'|'assistant'|'system'|'tool'|'unknown'}
   */
  function extractRole(turnEl) {
    // 1. data-message-author-role on the turn or any descendant
    const roleEl =
      turnEl.querySelector('[data-message-author-role]') ??
      (turnEl.hasAttribute('data-message-author-role') ? turnEl : null);
    if (roleEl) {
      return /** @type {any} */ (roleEl.getAttribute('data-message-author-role'));
    }

    // 2. data-testid pattern: "conversation-turn-2" — even = user, odd = assistant (heuristic)
    const testId = turnEl.getAttribute('data-testid') ?? '';
    const turnMatch = testId.match(/conversation-turn-(\d+)/);
    if (turnMatch) {
      const n = parseInt(turnMatch[1], 10);
      return n % 2 === 0 ? 'assistant' : 'user';
    }

    // 3. Class-name heuristics
    const cls = turnEl.className ?? '';
    if (/user/i.test(cls)) return 'user';
    if (/assistant|gpt|bot/i.test(cls)) return 'assistant';

    // 4. Fiber metadata
    const fiberMeta = extractFiberMetadata(turnEl);
    if (fiberMeta.role) return /** @type {any} */ (fiberMeta.role);

    return 'unknown';
  }

  /**
   * Extracts images from inside a turn element.
   * @param {Element} turnEl
   * @returns {Array<{src: string, alt: string}>}
   */
  function extractImages(turnEl) {
    const imgs = turnEl.querySelectorAll('img');
    const result = [];
    for (const img of imgs) {
      const src = img.src || img.getAttribute('data-src') || '';
      const alt = img.alt || '';
      // Skip tiny icons / UI decorations (< 40px)
      if (img.naturalWidth > 0 && img.naturalWidth < 40) continue;
      if (src && !src.startsWith('data:image/svg')) {
        result.push({ src, alt });
      }
    }
    return result;
  }

  /**
   * Extracts code blocks from inside a turn element.
   * @param {Element} turnEl
   * @returns {Array<{language: string, code: string}>}
   */
  function extractCodeBlocks(turnEl) {
    const pres = turnEl.querySelectorAll('pre');
    const blocks = [];
    for (const pre of pres) {
      const codeEl = pre.querySelector('code') ?? pre;
      // Language is usually in a class like "language-python" or a sibling/parent data attr
      const langClass = Array.from(codeEl.classList).find((c) =>
        c.startsWith('language-'),
      );
      const language = langClass
        ? langClass.replace('language-', '')
        : (pre.closest('[data-code-block-mode]')?.getAttribute('data-code-block-mode') ??
           pre.parentElement?.querySelector('[class*="lang"]')?.textContent?.trim() ??
           '');
      blocks.push({ language: language || 'plaintext', code: codeEl.textContent ?? '' });
    }
    return blocks;
  }

  /**
   * Extracts the markdown / plain text content of a message turn.
   * Tries multiple body selectors in order.
   * @param {Element} turnEl
   * @returns {string}
   */
  function extractMessageText(turnEl) {
    // Priority selectors scoped to the turn
    const bodySelectors = [
      '.markdown.prose',
      '.prose',
      '.markdown',
      '[class*="whitespace-pre-wrap"]',
      '[class*="text-message"]',
      '[class*="content"]',
    ];
    for (const sel of bodySelectors) {
      const bodyEl = turnEl.querySelector(sel);
      if (bodyEl) {
        return bodyEl.textContent?.trim() ?? '';
      }
    }
    // Last resort: whole turn text minus any button/nav text
    const clone = turnEl.cloneNode(true);
    // Remove button / nav / form noise
    clone.querySelectorAll('button, nav, form, [aria-hidden="true"]').forEach((n) =>
      n.remove(),
    );
    return clone.textContent?.trim() ?? '';
  }

  /**
   * Extracts the raw HTML content of a message body.
   * @param {Element} turnEl
   * @returns {string}
   */
  function extractMessageHtml(turnEl) {
    const bodySelectors = ['.markdown.prose', '.prose', '.markdown'];
    for (const sel of bodySelectors) {
      const bodyEl = turnEl.querySelector(sel);
      if (bodyEl) return bodyEl.innerHTML ?? '';
    }
    return turnEl.innerHTML ?? '';
  }

  /**
   * Extracts the message-id attribute from a turn or any descendant.
   * @param {Element} turnEl
   * @returns {string|null}
   */
  function extractMessageId(turnEl) {
    // Direct
    if (turnEl.hasAttribute('data-message-id')) {
      return turnEl.getAttribute('data-message-id');
    }
    // Descendant
    const inner = turnEl.querySelector('[data-message-id]');
    if (inner) return inner.getAttribute('data-message-id');

    // Fiber
    const fiberMeta = extractFiberMetadata(turnEl);
    return fiberMeta.id ?? null;
  }

  /**
   * Extracts a single message turn into a structured object.
   * @param {Element} turnEl
   * @param {number} index  Zero-based DOM index
   * @returns {MessageObject}
   */
  function extractSingleMessage(turnEl, index) {
    const fiberMeta = extractFiberMetadata(turnEl);
    const role = extractRole(turnEl);
    const id = extractMessageId(turnEl) ?? fiberMeta.id ?? `msg-${index}`;
    const text = extractMessageText(turnEl);
    const html = extractMessageHtml(turnEl);
    const codeBlocks = extractCodeBlocks(turnEl);
    const images = extractImages(turnEl);

    // Timestamp: try <time datetime="...">, fiber, or null
    let createTime = fiberMeta.createTime ?? null;
    const timeEl = turnEl.querySelector('time[datetime]');
    if (!createTime && timeEl) {
      const dt = timeEl.getAttribute('datetime');
      createTime = dt ? new Date(dt).getTime() / 1000 : null;
    }

    return {
      index,
      id,
      role,
      text,
      html,
      codeBlocks,
      images,
      createTime,
      model: fiberMeta.model ?? null,
      parentId: fiberMeta.parentId ?? null,
      status: fiberMeta.status ?? null,
      contentType: fiberMeta.contentType ?? 'text',
      domElement: turnEl, // excluded from JSON serialisation
    };
  }

  /**
   * @typedef {Object} MessageObject
   * @property {number} index
   * @property {string} id
   * @property {'user'|'assistant'|'system'|'tool'|'unknown'} role
   * @property {string} text
   * @property {string} html
   * @property {Array<{language: string, code: string}>} codeBlocks
   * @property {Array<{src: string, alt: string}>} images
   * @property {number|null} createTime
   * @property {string|null} model
   * @property {string|null} parentId
   * @property {string|null} status
   * @property {string} contentType
   * @property {Element} domElement
   */

  /**
   * Detects whether the current page is using a virtualized list renderer.
   * @returns {{ isVirtualized: boolean, type: string|null }}
   */
  function detectVirtualizedList() {
    const el = queryFirst(SELECTORS.virtualizedList);
    if (el) {
      const type =
        el.getAttribute('data-virtualized') ??
        (el.className.includes('react-window')
          ? 'react-window'
          : el.className.includes('react-virtualized')
          ? 'react-virtualized'
          : 'unknown');
      return { isVirtualized: true, type };
    }
    return { isVirtualized: false, type: null };
  }

  // ══════════════════════════════════════════════════════════════════════════
  // SECTION 6 — Public API Implementations
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Extracts ALL currently visible message turns from the DOM.
   * Returns an array sorted by DOM order (top → bottom).
   *
   * @returns {Omit<MessageObject, 'domElement'>[]}
   */
  function extractAll() {
    const turns = queryAll(SELECTORS.messageTurn);
    const virtualization = detectVirtualizedList();

    const messages = turns
      .map((el, i) => {
        const msg = extractSingleMessage(el, i);
        const { domElement, ...serializable } = msg;
        return serializable;
      })
      .filter((m) => m.text.length > 0 || m.images.length > 0);

    // Attach virtualization info to first message if present
    if (messages.length > 0 && virtualization.isVirtualized) {
      messages[0].__virtualized = virtualization;
    }

    return messages;
  }

  /**
   * Extracts page-level metadata: title, model, date, conversationId.
   *
   * @returns {{ title: string, model: string, conversationId: string, date: string, url: string }}
   */
  function extractMetadata() {
    const title =
      readText(SELECTORS.pageTitle) ||
      document.title.replace(' - ChatGPT', '').trim() ||
      'ChatGPT Conversation';

    const model = getModelName();
    const conversationId = getConversationId();
    const url = window.location.href;

    // Date: try the first time element, or use today
    let date = '';
    const firstTime = document.querySelector('time[datetime]');
    if (firstTime) {
      date = firstTime.getAttribute('datetime') ?? '';
    }
    if (!date) {
      date = new Date().toISOString();
    }

    return { title, model, conversationId, date, url };
  }

  /**
   * Returns the count of currently visible message turn elements.
   * @returns {number}
   */
  function getMessageCount() {
    return queryAll(SELECTORS.messageTurn).length;
  }

  /**
   * Returns the total scroll height of the conversation container.
   * @returns {number}
   */
  function getScrollHeight() {
    const container = resolveScrollContainer();
    return container.scrollHeight;
  }

  /**
   * Returns the current scrollTop position of the conversation container.
   * @returns {number}
   */
  function getScrollTop() {
    const container = resolveScrollContainer();
    return container.scrollTop;
  }

  /**
   * Scrolls the conversation container by the given delta (pixels).
   * Positive = down, negative = up.
   * @param {number} deltaY
   */
  function scrollBy(deltaY) {
    const container = resolveScrollContainer();
    container.scrollBy({ top: deltaY, behavior: 'instant' });
  }

  /**
   * Scrolls the conversation container to an exact pixel position.
   * @param {number} position
   */
  function scrollToPosition(position) {
    const container = resolveScrollContainer();
    container.scrollTo({ top: position, behavior: 'instant' });
  }

  /**
   * Scrolls the conversation container to the very top.
   */
  function scrollToTop() {
    const container = resolveScrollContainer();
    container.scrollTo({ top: 0, behavior: 'instant' });
  }

  /**
   * Scrolls the conversation container to the very bottom.
   */
  function scrollToBottom() {
    const container = resolveScrollContainer();
    container.scrollTo({ top: container.scrollHeight, behavior: 'instant' });
  }

  /**
   * Returns a Promise that resolves on the next DOM mutation within the
   * conversation container (or document.body as fallback).
   * Resolves with a MutationRecord array.
   *
   * @param {number} [timeout=5000]  Max ms to wait before resolving anyway.
   * @returns {Promise<MutationRecord[]>}
   */
  function waitForMutation(timeout = 5000) {
    return new Promise((resolve) => {
      const container = resolveScrollContainer();
      const target = container ?? document.body;
      let timer;

      const observer = new MutationObserver((records) => {
        clearTimeout(timer);
        observer.disconnect();
        resolve(records);
      });

      observer.observe(target, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: false,
      });

      timer = setTimeout(() => {
        observer.disconnect();
        resolve([]);
      }, timeout);
    });
  }

  /**
   * Returns true if the scroll container is scrolled to (or very near) the top.
   * @param {number} [threshold=10]  Pixel tolerance.
   * @returns {boolean}
   */
  function isAtTop(threshold = 10) {
    return getScrollTop() <= threshold;
  }

  /**
   * Returns true if the scroll container is scrolled to (or very near) the bottom.
   * @param {number} [threshold=50]  Pixel tolerance.
   * @returns {boolean}
   */
  function isAtBottom(threshold = 50) {
    const container = resolveScrollContainer();
    return (
      container.scrollTop + container.clientHeight >= container.scrollHeight - threshold
    );
  }

  /**
   * Extracts the conversation UUID from the current page URL.
   * ChatGPT URLs: /c/<uuid>  or  /g/<gptId>/c/<uuid>
   * @returns {string}
   */
  function getConversationId() {
    const url = window.location.pathname;
    // Canonical: /c/UUID
    const match = url.match(/\/c\/([a-f0-9-]{36})/i);
    if (match) return match[1];
    // GPT variant: /g/<gptId>/c/UUID
    const gptMatch = url.match(/\/g\/[^/]+\/c\/([a-f0-9-]{36})/i);
    if (gptMatch) return gptMatch[1];
    // Hash-based fallback
    const hashMatch = window.location.hash.match(/\/c\/([a-f0-9-]{36})/i);
    if (hashMatch) return hashMatch[1];
    return '';
  }

  /**
   * Extracts the model name from the page DOM or React fiber.
   * Falls back to inferring from class names / text.
   * @returns {string}
   */
  function getModelName() {
    // 1. Direct DOM selectors
    const el = queryFirst(SELECTORS.modelBadge);
    if (el) {
      const text = el.textContent?.trim() ?? '';
      if (text) return text;
      const ariaLabel = el.getAttribute('aria-label') ?? '';
      if (ariaLabel) return ariaLabel;
    }

    // 2. Meta tag
    const metaModel = document.querySelector('meta[name="model"]');
    if (metaModel) return metaModel.getAttribute('content') ?? '';

    // 3. React fiber on the model button
    if (el) {
      const fiber = getFiber(el);
      if (fiber) {
        const propsNode = fiberWalkUp(fiber, (f) => {
          const p = f.memoizedProps ?? f.pendingProps;
          return p && (p.model || p.modelSlug || p.selectedModel);
        });
        if (propsNode) {
          const p = propsNode.memoizedProps ?? propsNode.pendingProps;
          return p?.model ?? p?.modelSlug ?? p?.selectedModel ?? '';
        }
      }
    }

    // 4. Class-name inference from body
    const bodyClass = document.body.className;
    const classMatch = bodyClass.match(/gpt-4[a-z0-9-]*/i);
    if (classMatch) return classMatch[0];

    return 'unknown';
  }

  /**
   * Serialises all currently extracted messages + metadata to a JSON string.
   * @returns {string}
   */
  function exportToJson() {
    const metadata = extractMetadata();
    const messages = extractAll();
    const virtualization = detectVirtualizedList();

    const payload = {
      __version: '1.0.0',
      exportedAt: new Date().toISOString(),
      metadata,
      virtualization,
      messages,
    };

    return JSON.stringify(payload, null, 2);
  }

  // ══════════════════════════════════════════════════════════════════════════
  // SECTION 7 — Install on window
  // ══════════════════════════════════════════════════════════════════════════

  /** @type {InjectedExtractor} */
  window.ChatGPTExtractor = {
    __version: '1.0.0',
    extractAll,
    extractMetadata,
    getMessageCount,
    getScrollHeight,
    getScrollTop,
    scrollBy,
    scrollToPosition,
    scrollToTop,
    scrollToBottom,
    waitForMutation,
    isAtTop,
    isAtBottom,
    getConversationId,
    getModelName,
    exportToJson,
    // Expose helpers for testing / debugging
    _internal: {
      resolveScrollContainer,
      detectVirtualizedList,
      extractFiberMetadata,
      queryFirst,
      queryAll,
      SELECTORS,
    },
  };

  /**
   * @typedef {Object} InjectedExtractor
   * @property {string} __version
   * @property {() => Omit<MessageObject, 'domElement'>[]} extractAll
   * @property {() => { title: string, model: string, conversationId: string, date: string, url: string }} extractMetadata
   * @property {() => number} getMessageCount
   * @property {() => number} getScrollHeight
   * @property {() => number} getScrollTop
   * @property {(deltaY: number) => void} scrollBy
   * @property {(position: number) => void} scrollToPosition
   * @property {() => void} scrollToTop
   * @property {() => void} scrollToBottom
   * @property {(timeout?: number) => Promise<MutationRecord[]>} waitForMutation
   * @property {(threshold?: number) => boolean} isAtTop
   * @property {(threshold?: number) => boolean} isAtBottom
   * @property {() => string} getConversationId
   * @property {() => string} getModelName
   * @property {() => string} exportToJson
   */

  // Listen for RPC requests from content.js to avoid CSP inline script violations
  window.addEventListener('message', async (event) => {
    if (event.source !== window || !event.data || event.data.source !== 'chatgpt-exporter-content') {
      return;
    }
    
    const { callId, method, args } = event.data;
    if (!callId || !method) return;
    
    try {
      const extractor = window.ChatGPTExtractor;
      if (!extractor || typeof extractor[method] !== 'function') {
        throw new Error('ChatGPTExtractor.' + method + ' not found');
      }
      const result = await extractor[method](...(args || []));
      window.postMessage({
        source: 'chatgpt-exporter-inject',
        callId,
        result
      }, '*');
    } catch (error) {
      window.postMessage({
        source: 'chatgpt-exporter-inject',
        callId,
        error: error.message
      }, '*');
    }
  });

  // Signal readiness for injection detection
  document.dispatchEvent(new CustomEvent('chatgpt-extractor-ready', { detail: { version: '1.0.0' } }));
})();
