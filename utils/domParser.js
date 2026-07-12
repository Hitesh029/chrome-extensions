/**
 * @fileoverview ChatGPT DOM parser for ChatGPT Ultimate Exporter Pro.
 * Extracts structured conversation data from the ChatGPT web interface,
 * with selector fallback chains, React-fiber metadata access,
 * and MutationObserver integration for live conversations.
 *
 * @module utils/domParser
 */

'use strict';

// ---------------------------------------------------------------------------
// SELECTORS constant
// ---------------------------------------------------------------------------

/**
 * Ordered fallback selector chains for every DOM region of interest.
 * Earlier selectors target the most recent ChatGPT markup; later ones
 * provide backwards-compatibility with older markup revisions.
 *
 * @constant {Object.<string, string[]>}
 */
export const SELECTORS = Object.freeze({
  conversationContainer: [
    '[data-testid="conversation-turns"]',
    '.flex.flex-col.pb-9',
    'main .flex.flex-col',
    '#__next main',
  ],
  messageWrapper: [
    '[data-testid^="conversation-turn-"]',
    '.group.w-full',
    '.text-base',
  ],
  userMessage: [
    '[data-message-author-role="user"]',
    '.whitespace-pre-wrap',
  ],
  assistantMessage: [
    '[data-message-author-role="assistant"]',
    '.markdown.prose',
  ],
  codeBlock: ['pre code', '.code-block'],
  mathBlock:    ['.katex', '.MathJax', '[data-math]'],
  mermaidBlock: ['.mermaid', 'code.language-mermaid'],
  imageBlock:   ['img[src*="oaiusercontent"]', '.dalle-image img', 'img[alt]'],
  tableBlock:   ['table'],
});

// ---------------------------------------------------------------------------
// Type definitions (JSDoc only)
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} CodeBlock
 * @property {string} language    - Detected programming language (empty string if unknown).
 * @property {string} code        - Raw source code text.
 * @property {boolean} highlighted - True when the DOM contained a highlight class.
 */

/**
 * @typedef {Object} TableData
 * @property {string[]}   headers - Column header strings.
 * @property {string[][]} rows    - 2-D array of cell strings.
 */

/**
 * @typedef {Object} MathBlock
 * @property {string}  latex   - LaTeX source extracted from the DOM.
 * @property {boolean} isBlock - True for display-mode math; false for inline.
 */

/**
 * @typedef {Object} MermaidBlock
 * @property {string} definition - Raw Mermaid diagram definition text.
 */

/**
 * @typedef {Object} ImageData
 * @property {string} src    - Image source URL.
 * @property {string} alt    - Alt text (empty string if absent).
 * @property {number} width  - Natural width in pixels (0 if unavailable).
 * @property {number} height - Natural height in pixels (0 if unavailable).
 */

/**
 * @typedef {Object} ConversationMetadata
 * @property {string} title        - Conversation title.
 * @property {string} date         - ISO-8601 date string or empty string.
 * @property {string} model        - Model identifier extracted from the page.
 * @property {number} messageCount - Total parsed message count.
 * @property {string} url          - Current page URL.
 */

/**
 * @typedef {Object} ParsedMessage
 * @property {string}         id             - Stable unique identifier for the message.
 * @property {'user'|'assistant'|'system'} role - Speaker role.
 * @property {number}         index          - Zero-based position in the conversation.
 * @property {string}         htmlContent    - Raw innerHTML of the message element.
 * @property {string}         textContent    - Plain-text representation.
 * @property {CodeBlock[]}    codeBlocks     - All extracted code blocks.
 * @property {TableData[]}    tables         - All extracted tables.
 * @property {ImageData[]}    images         - All extracted images.
 * @property {MathBlock[]}    mathBlocks     - All extracted math expressions.
 * @property {MermaidBlock[]} mermaidBlocks  - All extracted Mermaid diagrams.
 * @property {string|null}    timestamp      - ISO timestamp if found, otherwise null.
 * @property {boolean}        hasAttachments - True when the message has file attachments.
 */

// ---------------------------------------------------------------------------
// Helper utilities
// ---------------------------------------------------------------------------

/**
 * Queries `root` with successive CSS selectors from `selectorList`, returning
 * the first non-null result.  Returns `null` when all selectors fail.
 *
 * @param {Element|Document} root         - Query root.
 * @param {string[]}         selectorList - Ordered list of CSS selectors to try.
 * @returns {Element|null}
 */
function queryFirst(root, selectorList) {
  for (const sel of selectorList) {
    try {
      const el = root.querySelector(sel);
      if (el) return el;
    } catch {
      // Malformed selector — skip silently
    }
  }
  return null;
}

/**
 * Queries `root` with successive CSS selectors from `selectorList`, returning
 * a deduplicated NodeList-like array of all matching elements from the first
 * selector that yields any results.
 *
 * @param {Element|Document} root         - Query root.
 * @param {string[]}         selectorList - Ordered list of CSS selectors to try.
 * @returns {Element[]}
 */
function queryAll(root, selectorList) {
  for (const sel of selectorList) {
    try {
      const els = Array.from(root.querySelectorAll(sel));
      if (els.length > 0) return els;
    } catch {
      // Malformed selector — skip silently
    }
  }
  return [];
}

/**
 * Extracts the language identifier from a `<code>` element by inspecting its
 * `class` attribute for patterns like `language-js`, `lang-python`, etc.
 *
 * @param {Element} codeEl - The `<code>` DOM element.
 * @returns {string} Language name, or empty string if not detected.
 */
function extractLanguageFromClass(codeEl) {
  const classes = Array.from(codeEl.classList);
  for (const cls of classes) {
    const match = cls.match(/(?:language|lang)-(.+)/i);
    if (match) return match[1].toLowerCase();
  }
  // ChatGPT sometimes uses data-language attribute
  return codeEl.dataset?.language ?? codeEl.closest('[data-language]')?.dataset?.language ?? '';
}

/**
 * Reads the React internal fiber instance attached to a DOM node.
 * ChatGPT stores conversation metadata in React props at runtime.
 *
 * @param {Element} el - DOM element to inspect.
 * @returns {Object|null} The React fiber props object, or null.
 */
function getReactFiberProps(el) {
  if (!el) return null;
  const key = Object.keys(el).find(
    (k) => k.startsWith('__reactFiber') || k.startsWith('__reactInternalInstance')
  );
  if (!key) return null;

  try {
    let fiber = el[key];
    // Walk up the fiber tree a few levels to find props we care about
    for (let i = 0; i < 10 && fiber; i++) {
      const props = fiber.memoizedProps ?? fiber.pendingProps;
      if (props && (props['data-message-id'] || props.messageId || props.message)) {
        return props;
      }
      fiber = fiber.return;
    }
  } catch {
    // React internals are not guaranteed to be stable — fail silently
  }
  return null;
}

/**
 * Generates a deterministic fallback ID from index when no data-message-id
 * attribute or React fiber data is available.
 *
 * @param {number} index - Message index.
 * @returns {string}
 */
function generateFallbackId(index) {
  return `msg-fallback-${index}-${Date.now()}`;
}

/**
 * Attempts to extract an ISO timestamp string from a message element.
 * Searches for `<time>` elements, `datetime` attributes, and data attributes.
 *
 * @param {Element} el - Message wrapper element.
 * @returns {string|null}
 */
function extractTimestamp(el) {
  const timeEl = el.querySelector('time[datetime]');
  if (timeEl?.dateTime) return timeEl.dateTime;

  const dataTime = el.querySelector('[data-time]');
  if (dataTime?.dataset?.time) return dataTime.dataset.time;

  // Try React fiber for hidden timestamp
  const fiberProps = getReactFiberProps(el);
  if (fiberProps?.message?.create_time) {
    const ms = fiberProps.message.create_time * 1_000;
    return new Date(ms).toISOString();
  }

  return null;
}

/**
 * Determines whether a message element contains file or image attachments.
 *
 * @param {Element} el - Message wrapper element.
 * @returns {boolean}
 */
function detectAttachments(el) {
  return (
    el.querySelector('[data-testid="file-attachment"]') !== null ||
    el.querySelector('.attachment') !== null ||
    el.querySelector('[aria-label*="attachment" i]') !== null ||
    el.querySelector('[aria-label*="file" i]') !== null
  );
}

// ---------------------------------------------------------------------------
// DOMParser class
// ---------------------------------------------------------------------------

/**
 * Parses the ChatGPT web interface DOM into structured conversation data.
 *
 * All methods are safe to call from a content-script context. None of them
 * throw — errors are logged and sensible defaults are returned instead.
 *
 * @example
 * const parser = new ChatGPTDOMParser();
 * const container = parser.findConversationContainer();
 * if (container) {
 *   const messages = parser.parseAllMessages(container);
 *   const meta     = parser.extractMetadata(messages.length);
 *   console.log(meta, messages);
 * }
 */
export class ChatGPTDOMParser {
  // -------------------------------------------------------------------------
  // Private state
  // -------------------------------------------------------------------------

  /** @type {MutationObserver|null} Active observer for live conversations. */
  #observer = null;

  /** @type {Set<Function>} Callbacks registered via onNewMessages(). */
  #newMessageCallbacks = new Set();

  // -------------------------------------------------------------------------
  // Container detection
  // -------------------------------------------------------------------------

  /**
   * Locates the top-level conversation container element by trying all
   * selectors in {@link SELECTORS.conversationContainer} in order.
   *
   * @returns {Element|null} The container element, or null if not found.
   */
  findConversationContainer() {
    return queryFirst(document, SELECTORS.conversationContainer);
  }

  /**
   * Returns a Promise that resolves with the conversation container element
   * once it appears in the DOM, or rejects after `timeout` milliseconds.
   *
   * Useful when the extension loads before React finishes rendering.
   *
   * @param {number} [timeout=10000] - Maximum wait time in milliseconds.
   * @returns {Promise<Element>}
   */
  waitForContainer(timeout = 10_000) {
    return new Promise((resolve, reject) => {
      // Fast path — already mounted
      const existing = this.findConversationContainer();
      if (existing) {
        resolve(existing);
        return;
      }

      const deadline = setTimeout(() => {
        observer.disconnect();
        reject(new Error(`[ChatGPTDOMParser] Conversation container not found within ${timeout}ms`));
      }, timeout);

      const observer = new MutationObserver(() => {
        const el = this.findConversationContainer();
        if (el) {
          clearTimeout(deadline);
          observer.disconnect();
          resolve(el);
        }
      });

      observer.observe(document.body, { childList: true, subtree: true });
    });
  }

  // -------------------------------------------------------------------------
  // Message parsing
  // -------------------------------------------------------------------------

  /**
   * Parses all messages within the given container element.
   *
   * @param {Element} container - The conversation container element.
   * @returns {ParsedMessage[]} Ordered array of parsed messages.
   */
  parseAllMessages(container) {
    if (!container) return [];

    const wrappers = queryAll(container, SELECTORS.messageWrapper);
    const messages = [];

    for (let i = 0; i < wrappers.length; i++) {
      try {
        const msg = this.parseMessage(wrappers[i], i);
        if (msg) messages.push(msg);
      } catch (err) {
        console.error(`[ChatGPTDOMParser] Failed to parse message at index ${i}:`, err);
      }
    }

    return messages;
  }

  /**
   * Parses a single message wrapper element into a {@link ParsedMessage}.
   *
   * Role detection order:
   * 1. `data-message-author-role` attribute on a descendant
   * 2. React fiber props
   * 3. Presence of user/assistant selector matches
   * 4. Fallback to 'system'
   *
   * @param {Element} element - The message wrapper element.
   * @param {number}  [index=0] - Zero-based index in the conversation.
   * @returns {ParsedMessage}
   */
  parseMessage(element, index = 0) {
    // --- Role ---
    const roleEl =
      element.querySelector('[data-message-author-role]') ??
      queryFirst(element, SELECTORS.userMessage) ??
      queryFirst(element, SELECTORS.assistantMessage);

    let role = 'system';
    if (roleEl?.dataset?.messageAuthorRole) {
      role = roleEl.dataset.messageAuthorRole;
    } else if (queryFirst(element, SELECTORS.userMessage)) {
      role = 'user';
    } else if (queryFirst(element, SELECTORS.assistantMessage)) {
      role = 'assistant';
    } else {
      // React fiber fallback
      const fiberProps = getReactFiberProps(element);
      role = fiberProps?.message?.author?.role ?? 'system';
    }

    // --- Stable ID ---
    const dataId = element.dataset?.messageId ??
      element.querySelector('[data-message-id]')?.dataset?.messageId;
    const fiberId = getReactFiberProps(element)?.message?.id;
    const id = dataId ?? fiberId ?? generateFallbackId(index);

    // --- Content element (the actual prose node) ---
    const contentEl =
      role === 'user'
        ? queryFirst(element, SELECTORS.userMessage) ?? element
        : queryFirst(element, SELECTORS.assistantMessage) ?? element;

    const htmlContent  = contentEl.innerHTML ?? '';
    const textContent  = (contentEl.innerText ?? contentEl.textContent ?? '').trim();
    const timestamp    = extractTimestamp(element);
    const hasAttachments = detectAttachments(element);

    // --- Sub-content ---
    const codeBlocks    = this.#extractCodeBlocks(contentEl);
    const tables        = this.#extractTables(contentEl);
    const images        = this.#extractImages(contentEl);
    const mathBlocks    = this.#extractMathBlocks(contentEl);
    const mermaidBlocks = this.#extractMermaidBlocks(contentEl);

    return {
      id,
      role,
      index,
      htmlContent,
      textContent,
      codeBlocks,
      tables,
      images,
      mathBlocks,
      mermaidBlocks,
      timestamp,
      hasAttachments,
    };
  }

  // -------------------------------------------------------------------------
  // Individual content-block parsers (public API)
  // -------------------------------------------------------------------------

  /**
   * Parses a single `<pre><code>` block element into a {@link CodeBlock}.
   *
   * @param {Element} element - A `<pre>` or `<code>` element.
   * @returns {CodeBlock}
   */
  parseCodeBlock(element) {
    const codeEl = element.tagName?.toLowerCase() === 'code'
      ? element
      : element.querySelector('code') ?? element;

    const language    = extractLanguageFromClass(codeEl);
    const code        = codeEl.innerText ?? codeEl.textContent ?? '';
    const highlighted = codeEl.classList.contains('hljs') ||
                        codeEl.classList.contains('shiki') ||
                        !!codeEl.querySelector('.hljs-keyword, .token');

    return { language, code: code.trim(), highlighted };
  }

  /**
   * Parses a `<table>` element into a {@link TableData} object.
   *
   * @param {Element} element - The `<table>` element.
   * @returns {TableData}
   */
  parseTable(element) {
    const headers = [];
    const rows    = [];

    // Header row
    const theadCells = element.querySelectorAll('thead th, thead td');
    if (theadCells.length > 0) {
      for (const cell of theadCells) {
        headers.push((cell.innerText ?? cell.textContent ?? '').trim());
      }
    }

    // Body rows
    const bodyRows = element.querySelectorAll('tbody tr');
    for (const tr of bodyRows) {
      const cells = Array.from(tr.querySelectorAll('td, th')).map(
        (td) => (td.innerText ?? td.textContent ?? '').trim()
      );
      rows.push(cells);
    }

    // Fallback: no thead — treat first row as headers
    if (headers.length === 0) {
      const allRows = element.querySelectorAll('tr');
      if (allRows.length > 0) {
        const firstRowCells = allRows[0].querySelectorAll('td, th');
        for (const cell of firstRowCells) {
          headers.push((cell.innerText ?? cell.textContent ?? '').trim());
        }
        for (let i = 1; i < allRows.length; i++) {
          const cells = Array.from(allRows[i].querySelectorAll('td, th')).map(
            (td) => (td.innerText ?? td.textContent ?? '').trim()
          );
          rows.push(cells);
        }
      }
    }

    return { headers, rows };
  }

  /**
   * Parses a math element into a {@link MathBlock}.
   *
   * Supports KaTeX, MathJax, and `data-math` attributes.
   *
   * @param {Element} element - The math root element.
   * @returns {MathBlock}
   */
  parseMath(element) {
    let latex  = '';
    let isBlock = false;

    // KaTeX stores source in data-original-tex or aria-label
    latex =
      element.dataset?.originalTex ??
      element.dataset?.math ??
      element.getAttribute('aria-label') ??
      '';

    // MathJax stores source in a <script type="math/tex"> sibling
    if (!latex) {
      const scriptEl =
        element.querySelector('script[type="math/tex"]') ??
        element.querySelector('script[type="math/tex; mode=display"]');
      if (scriptEl) {
        latex   = scriptEl.textContent ?? '';
        isBlock = scriptEl.type.includes('mode=display');
      }
    }

    // Determine block vs inline from element context
    if (!isBlock) {
      isBlock =
        element.classList.contains('katex-display') ||
        element.classList.contains('MathJax_Display') ||
        element.tagName?.toLowerCase() === 'div';
    }

    return { latex: latex.trim(), isBlock };
  }

  /**
   * Parses a Mermaid diagram element into a {@link MermaidBlock}.
   *
   * @param {Element} element - A `.mermaid` div or `<code class="language-mermaid">`.
   * @returns {MermaidBlock}
   */
  parseMermaid(element) {
    // Rendered Mermaid replaces the text with SVG — look for the original
    const svgEl = element.querySelector('svg');
    let definition = '';

    if (svgEl) {
      // Try to get original source from data attribute or aria-label
      definition =
        element.dataset?.source ??
        element.getAttribute('data-mermaid') ??
        svgEl.getAttribute('aria-label') ??
        '';
    }

    // Not yet rendered — source is still the text content
    if (!definition) {
      definition = (element.innerText ?? element.textContent ?? '').trim();
    }

    return { definition };
  }

  /**
   * Parses all image elements within `element` into an array of {@link ImageData}.
   *
   * @param {Element} element - The root element to search within.
   * @returns {ImageData[]}
   */
  parseImages(element) {
    return this.#extractImages(element);
  }

  // -------------------------------------------------------------------------
  // Metadata
  // -------------------------------------------------------------------------

  /**
   * Extracts top-level conversation metadata from the current page.
   *
   * @param {number} [messageCount=0] - Total number of parsed messages (caller-supplied).
   * @returns {ConversationMetadata}
   */
  extractMetadata(messageCount = 0) {
    return {
      title:        this.getConversationTitle(),
      date:         this.#extractConversationDate(),
      model:        this.#extractModelName(),
      messageCount,
      url:          window.location.href,
    };
  }

  /**
   * Derives the conversation title from, in order:
   * 1. The `<title>` element (stripping the " - ChatGPT" suffix).
   * 2. The first heading inside the container.
   * 3. The first user message text (truncated to 80 chars).
   * 4. A generic fallback.
   *
   * @returns {string}
   */
  getConversationTitle() {
    // document.title approach
    const rawTitle = document.title ?? '';
    if (rawTitle && rawTitle.toLowerCase() !== 'chatgpt') {
      return rawTitle
        .replace(/\s*[-|]\s*ChatGPT\s*$/i, '')
        .trim() || rawTitle;
    }

    // Heading inside the nav / sidebar that may show the conversation title
    const h1 = document.querySelector('nav h1, [data-testid="conversation-title"]');
    if (h1?.textContent?.trim()) return h1.textContent.trim();

    // First user message
    const container = this.findConversationContainer();
    if (container) {
      const firstUser = queryFirst(container, SELECTORS.userMessage);
      if (firstUser) {
        const text = (firstUser.innerText ?? firstUser.textContent ?? '').trim();
        return text.length > 80 ? `${text.slice(0, 77)}...` : text;
      }
    }

    return 'ChatGPT Conversation';
  }

  // -------------------------------------------------------------------------
  // MutationObserver integration
  // -------------------------------------------------------------------------

  /**
   * Registers a callback to be invoked whenever new messages are appended to
   * the conversation.  Internally starts a MutationObserver on the container.
   *
   * @param {Function} callback - Called with an array of new {@link ParsedMessage} objects.
   * @returns {Function} A disposal function — call it to stop observing.
   */
  onNewMessages(callback) {
    if (typeof callback !== 'function') {
      throw new TypeError('[ChatGPTDOMParser] onNewMessages: callback must be a function');
    }

    this.#newMessageCallbacks.add(callback);

    if (!this.#observer) {
      this.#startObserver();
    }

    // Return a disposal handle
    return () => {
      this.#newMessageCallbacks.delete(callback);
      if (this.#newMessageCallbacks.size === 0) {
        this.stopObserver();
      }
    };
  }

  /**
   * Stops the MutationObserver and clears all registered callbacks.
   */
  stopObserver() {
    this.#observer?.disconnect();
    this.#observer = null;
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  /**
   * Starts a MutationObserver that watches for new message wrappers.
   *
   * @private
   */
  #startObserver() {
    const container = this.findConversationContainer();
    if (!container) {
      // Defer until container exists
      this.waitForContainer()
        .then(() => this.#startObserver())
        .catch(() => {});
      return;
    }

    // Track the current highest index to detect only genuinely new messages
    let lastIndex = queryAll(container, SELECTORS.messageWrapper).length;

    this.#observer = new MutationObserver(() => {
      const wrappers = queryAll(container, SELECTORS.messageWrapper);
      if (wrappers.length <= lastIndex) return;

      const newMessages = [];
      for (let i = lastIndex; i < wrappers.length; i++) {
        try {
          const msg = this.parseMessage(wrappers[i], i);
          if (msg) newMessages.push(msg);
        } catch (err) {
          console.warn('[ChatGPTDOMParser] Observer: failed to parse new message:', err);
        }
      }

      lastIndex = wrappers.length;

      if (newMessages.length > 0) {
        for (const cb of this.#newMessageCallbacks) {
          try {
            cb(newMessages);
          } catch (err) {
            console.error('[ChatGPTDOMParser] Observer callback error:', err);
          }
        }
      }
    });

    this.#observer.observe(container, { childList: true, subtree: true });
  }

  /**
   * Extracts all code blocks from within `el`.
   *
   * @private
   * @param {Element} el
   * @returns {CodeBlock[]}
   */
  #extractCodeBlocks(el) {
    const preEls = queryAll(el, SELECTORS.codeBlock);
    return preEls.map((codeEl) => {
      const pre = codeEl.tagName?.toLowerCase() === 'pre' ? codeEl : codeEl.closest('pre') ?? codeEl;
      return this.parseCodeBlock(pre);
    });
  }

  /**
   * Extracts all tables from within `el`.
   *
   * @private
   * @param {Element} el
   * @returns {TableData[]}
   */
  #extractTables(el) {
    return queryAll(el, SELECTORS.tableBlock).map((table) => this.parseTable(table));
  }

  /**
   * Extracts all images from within `el`, deduplicating by `src`.
   *
   * @private
   * @param {Element} el
   * @returns {ImageData[]}
   */
  #extractImages(el) {
    const seen = new Set();
    return queryAll(el, SELECTORS.imageBlock)
      .filter((img) => {
        const src = img.src ?? img.getAttribute('src') ?? '';
        if (!src || seen.has(src)) return false;
        seen.add(src);
        return true;
      })
      .map((img) => ({
        src:    img.src ?? img.getAttribute('src') ?? '',
        alt:    img.alt ?? img.getAttribute('alt') ?? '',
        width:  img.naturalWidth  || img.width  || 0,
        height: img.naturalHeight || img.height || 0,
      }));
  }

  /**
   * Extracts all math blocks from within `el`.
   *
   * @private
   * @param {Element} el
   * @returns {MathBlock[]}
   */
  #extractMathBlocks(el) {
    return queryAll(el, SELECTORS.mathBlock).map((mathEl) => this.parseMath(mathEl));
  }

  /**
   * Extracts all Mermaid diagram blocks from within `el`.
   *
   * @private
   * @param {Element} el
   * @returns {MermaidBlock[]}
   */
  #extractMermaidBlocks(el) {
    return queryAll(el, SELECTORS.mermaidBlock).map((mermaidEl) =>
      this.parseMermaid(mermaidEl)
    );
  }

  /**
   * Attempts to extract the date of the conversation from the page.
   * Checks `<time>` elements, meta tags, and React fiber data.
   *
   * @private
   * @returns {string} ISO-8601 string or empty string.
   */
  #extractConversationDate() {
    // og:article:published_time meta tag
    const metaDate = document.querySelector(
      'meta[property="article:published_time"], meta[name="date"]'
    );
    if (metaDate?.content) return metaDate.content;

    // First <time> element on the page
    const timeEl = document.querySelector('time[datetime]');
    if (timeEl?.dateTime) return timeEl.dateTime;

    // React-based conversation data accessible from the root
    try {
      const rootEl = document.getElementById('__NEXT_DATA__');
      if (rootEl) {
        const json = JSON.parse(rootEl.textContent ?? '{}');
        const createTime = json?.props?.pageProps?.serverResponse?.data?.create_time;
        if (createTime) return new Date(createTime * 1_000).toISOString();
      }
    } catch {
      // Ignore parse errors
    }

    return '';
  }

  /**
   * Attempts to identify the GPT model name used in this conversation.
   *
   * @private
   * @returns {string} Model identifier or empty string.
   */
  #extractModelName() {
    // Model selector button text (desktop UI)
    const modelBtn = document.querySelector(
      '[data-testid="model-switcher-dropdown-button"], [aria-label*="model" i] span'
    );
    if (modelBtn?.textContent?.trim()) return modelBtn.textContent.trim();

    // Conversation header badge
    const badge = document.querySelector('[data-testid="model-badge"], .model-badge');
    if (badge?.textContent?.trim()) return badge.textContent.trim();

    // React / Next.js page data
    try {
      const rootEl = document.getElementById('__NEXT_DATA__');
      if (rootEl) {
        const json = JSON.parse(rootEl.textContent ?? '{}');
        const model = json?.props?.pageProps?.serverResponse?.data?.default_model_slug;
        if (model) return model;
      }
    } catch {
      // Ignore parse errors
    }

    return '';
  }
}

// ---------------------------------------------------------------------------
// Singleton and dual export
// ---------------------------------------------------------------------------

/**
 * Shared singleton instance for content-script contexts.
 * Prefer using this over constructing a new instance unless you need
 * isolated observer state.
 *
 * @type {ChatGPTDOMParser}
 */
export const domParser = new ChatGPTDOMParser();

// Expose on window for non-module contexts (e.g. classic content scripts)
if (typeof window !== 'undefined') {
  window.ChatGPTDOMParser = ChatGPTDOMParser;
  window.chatGPTDOMParser = domParser;
}

export default ChatGPTDOMParser;
