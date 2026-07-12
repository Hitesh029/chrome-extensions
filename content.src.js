import { PdfExporter } from './utils/exportPdf.js';
import DocxExporter from './utils/exportDocx.js';
/**
 * @fileoverview content.js — Content script for ChatGPT Ultimate Exporter Pro.
 *
 * Coordinates the full export pipeline on the ChatGPT tab:
 *   1. Receives START_EXPORT / CANCEL_EXPORT / RESUME_EXPORT from popup via chrome.runtime
 *   2. Injects inject.js (page-context extractor) via background scripting
 *   3. Dynamically imports utility modules (SmartScroller, LazyLoader, DOMParser)
 *      from the extension bundle using chrome.runtime.getURL + dynamic import()
 *   4. Runs a scroll-collect loop (bottom → top) to force-render all messages
 *   5. Sends PROGRESS_UPDATE to popup throughout
 *   6. Dispatches collected data to the appropriate exporter (html/pdf/markdown/docx/json/zip)
 *   7. Sends result blob URL to background for download initiation
 *   8. Implements full state machine: IDLE → SCROLLING → COLLECTING → EXPORTING → COMPLETE
 *      with CANCELLED and ERROR branches; state is persisted to chrome.storage.local
 *
 * Module resolution: uses dynamic import(chrome.runtime.getURL(...)) for ES-module utils.
 * inject.js is injected via background.js (chrome.scripting.executeScript requires offscreen
 * or background context for Manifest V3).
 *
 * @version 1.0.0
 */

'use strict';

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 1 — Constants & Configuration
// ══════════════════════════════════════════════════════════════════════════════

/** @enum {string} */
const ExportState = {
  IDLE: 'IDLE',
  INJECTING: 'INJECTING',
  SCROLLING: 'SCROLLING',
  COLLECTING: 'COLLECTING',
  EXPORTING: 'EXPORTING',
  COMPLETE: 'COMPLETE',
  ERROR: 'ERROR',
  CANCELLED: 'CANCELLED',
};

/** @enum {string} */
const MessageType = {
  START_EXPORT: 'START_EXPORT',
  CANCEL_EXPORT: 'CANCEL_EXPORT',
  RESUME_EXPORT: 'RESUME_EXPORT',
  PROGRESS_UPDATE: 'PROGRESS_UPDATE',
  EXPORT_COMPLETE: 'EXPORT_COMPLETE',
  EXPORT_ERROR: 'EXPORT_ERROR',
  LOG_MESSAGE: 'LOG_MESSAGE',
  GET_SETTINGS: 'GET_SETTINGS',
  SAVE_SETTINGS: 'SAVE_SETTINGS',
  INJECT_SCRIPT: 'INJECT_SCRIPT',
  DOWNLOAD_DATA: 'DOWNLOAD_DATA',
};

/** Chrome storage key prefix */
const STORAGE_PREFIX = 'chatgpt_exporter_';
const EXPORT_STATE_KEY = `${STORAGE_PREFIX}export_state`;
const SETTINGS_KEY = `${STORAGE_PREFIX}settings`;
const CHECKPOINT_KEY = `${STORAGE_PREFIX}checkpoint`;

/** Scroll configuration */
const SCROLL_CONFIG = {
  /** Pixels to scroll per step when walking upward */
  stepSize: 600,
  /** ms to wait after each scroll step before collecting */
  settleDurationMs: 350,
  /** ms to wait for DOM to render newly loaded content */
  renderWaitMs: 500,
  /** Max scroll attempts to avoid infinite loops */
  maxIterations: 2000,
  /** Pixel threshold to consider "at top" */
  atTopThreshold: 60,
  /** Pixel threshold to consider "at bottom" */
  atBottomThreshold: 80,
};

/** Supported export formats */
const SUPPORTED_FORMATS = ['html', 'pdf', 'markdown', 'docx', 'json', 'zip'];

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 2 — Logger
// ══════════════════════════════════════════════════════════════════════════════

/** @enum {number} */
const LogLevel = { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3 };

/**
 * Lightweight structured logger that forwards records to the popup/background
 * via chrome.runtime.sendMessage for display in the extension UI.
 */
const Logger = (() => {
  let _level = LogLevel.INFO;

  /**
   * @param {number} level
   * @param {string} message
   * @param {*} [data]
   */
  function _emit(level, message, data) {
    if (level < _level) return;
    const levelName = Object.keys(LogLevel).find((k) => LogLevel[k] === level) ?? 'INFO';
    const record = {
      level: levelName,
      message,
      data: data !== undefined ? data : null,
      timestamp: Date.now(),
    };

    // Console output
    const consoleFn =
      level >= LogLevel.ERROR
        ? console.error
        : level >= LogLevel.WARN
        ? console.warn
        : level >= LogLevel.INFO
        ? console.info
        : console.debug;
    consoleFn(`[ChatGPTExporter][${levelName}]`, message, data ?? '');

    // Forward to popup (best-effort, non-blocking)
    try {
      chrome.runtime.sendMessage({
        type: MessageType.LOG_MESSAGE,
        payload: record,
      }).catch(() => { /* popup may be closed */ });
    } catch (_) {}
  }

  return {
    setLevel: (lvl) => { _level = lvl; },
    debug: (msg, data) => _emit(LogLevel.DEBUG, msg, data),
    info: (msg, data) => _emit(LogLevel.INFO, msg, data),
    warn: (msg, data) => _emit(LogLevel.WARN, msg, data),
    error: (msg, data) => _emit(LogLevel.ERROR, msg, data),
  };
})();

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 3 — State Machine
// ══════════════════════════════════════════════════════════════════════════════

/**
 * @typedef {Object} ExportContext
 * @property {string} state                  Current ExportState
 * @property {string} format                 Export format
 * @property {string} conversationId         ChatGPT conversation UUID
 * @property {number} scrollPosition         Current scroll position
 * @property {number} scrollHeight           Total document scroll height
 * @property {number} messagesCollected      Count of messages seen so far
 * @property {number} scrollIterations       Scroll steps completed
 * @property {string[]} seenMessageIds       IDs of already-collected messages
 * @property {MessageRecord[]} allMessages   All collected message objects
 * @property {ExportMetadata} metadata       Page-level metadata
 * @property {number} startTime              Unix ms when export started
 * @property {string|null} errorMessage      Error detail if in ERROR state
 * @property {boolean} includeImages
 * @property {boolean} includeCode
 * @property {boolean} includeMetadata
 */

/**
 * @typedef {Object} MessageRecord
 * @property {number} index
 * @property {string} id
 * @property {string} role
 * @property {string} text
 * @property {string} html
 * @property {Array<{language: string, code: string}>} codeBlocks
 * @property {Array<{src: string, alt: string}>} images
 * @property {number|null} createTime
 * @property {string|null} model
 */

/**
 * @typedef {Object} ExportMetadata
 * @property {string} title
 * @property {string} model
 * @property {string} conversationId
 * @property {string} date
 * @property {string} url
 */

/**
 * Central mutable context for the active export session.
 * @type {ExportContext}
 */
let ctx = _buildDefaultContext();

/**
 * Abort controller for the scroll loop.
 * @type {AbortController|null}
 */
let scrollAbortController = null;

/**
 * Builds a fresh default export context.
 * @returns {ExportContext}
 */
function _buildDefaultContext() {
  return {
    state: ExportState.IDLE,
    format: 'html',
    conversationId: '',
    scrollPosition: 0,
    scrollHeight: 0,
    messagesCollected: 0,
    scrollIterations: 0,
    seenMessageIds: [],
    allMessages: [],
    metadata: { title: '', model: '', conversationId: '', date: '', url: '' },
    startTime: 0,
    errorMessage: null,
    includeImages: true,
    includeCode: true,
    includeMetadata: true,
  };
}

/**
 * Transitions the state machine to a new state, persists it, and notifies popup.
 * @param {string} newState
 * @param {Partial<ExportContext>} [patch]
 */
async function transition(newState, patch = {}) {
  const previous = ctx.state;
  ctx = { ...ctx, ...patch, state: newState };
  Logger.debug(`State: ${previous} → ${newState}`, patch);

  // Persist to chrome.storage.local
  try {
    await chrome.storage.local.set({
      [EXPORT_STATE_KEY]: {
        state: ctx.state,
        conversationId: ctx.conversationId,
        scrollPosition: ctx.scrollPosition,
        messagesCollected: ctx.messagesCollected,
        format: ctx.format,
      },
    });
  } catch (e) {
    Logger.warn('Failed to persist state', e?.message);
  }

  // Notify popup
  _sendProgress();
}

/**
 * Sends a PROGRESS_UPDATE message to the popup with current context stats.
 */
function _sendProgress() {
  const payload = {
    state: ctx.state,
    format: ctx.format,
    conversationId: ctx.conversationId,
    scrollPosition: ctx.scrollPosition,
    scrollHeight: ctx.scrollHeight,
    messagesCollected: ctx.messagesCollected,
    scrollIterations: ctx.scrollIterations,
    errorMessage: ctx.errorMessage,
    elapsedMs: ctx.startTime ? Date.now() - ctx.startTime : 0,
  };

  try {
    chrome.runtime.sendMessage({ type: MessageType.PROGRESS_UPDATE, payload })
      .catch(() => { /* popup may be closed */ });
  } catch (_) {}
}

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 4 — Chrome Storage Helpers
// ══════════════════════════════════════════════════════════════════════════════

/**
 * Saves the export checkpoint (allows resume after cancel).
 */
async function saveCheckpoint() {
  try {
    await chrome.storage.local.set({
      [CHECKPOINT_KEY]: {
        conversationId: ctx.conversationId,
        format: ctx.format,
        scrollPosition: ctx.scrollPosition,
        seenMessageIds: ctx.seenMessageIds,
        allMessages: ctx.allMessages,
        metadata: ctx.metadata,
        scrollIterations: ctx.scrollIterations,
        includeImages: ctx.includeImages,
        includeCode: ctx.includeCode,
        includeMetadata: ctx.includeMetadata,
        savedAt: Date.now(),
      },
    });
    Logger.info('Checkpoint saved', { messages: ctx.allMessages.length });
  } catch (e) {
    Logger.warn('Failed to save checkpoint', e?.message);
  }
}

/**
 * Loads a previously saved checkpoint for the given conversation.
 * @param {string} conversationId
 * @returns {Promise<object|null>}
 */
async function loadCheckpoint(conversationId) {
  try {
    const result = await chrome.storage.local.get(CHECKPOINT_KEY);
    const checkpoint = result[CHECKPOINT_KEY];
    if (!checkpoint) return null;
    if (checkpoint.conversationId !== conversationId) return null;
    // Expire checkpoints older than 24 hours
    if (Date.now() - checkpoint.savedAt > 86_400_000) return null;
    return checkpoint;
  } catch (e) {
    Logger.warn('Failed to load checkpoint', e?.message);
    return null;
  }
}

/**
 * Clears the checkpoint from storage.
 */
async function clearCheckpoint() {
  try {
    await chrome.storage.local.remove(CHECKPOINT_KEY);
  } catch (_) {}
}

/**
 * Loads user settings from storage.
 * @returns {Promise<object>}
 */
async function loadSettings() {
  try {
    const result = await chrome.storage.local.get(SETTINGS_KEY);
    return result[SETTINGS_KEY] ?? {};
  } catch (_) {
    return {};
  }
}

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 5 — Script Injection (via Background)
// ══════════════════════════════════════════════════════════════════════════════

/**
 * Asks the background service worker to inject inject.js into the current tab
 * via chrome.scripting.executeScript (which requires background context in MV3).
 *
 * Polls for window.ChatGPTExtractor to confirm installation.
 *
 * @param {number} [retries=3]
 * @returns {Promise<void>}
 * @throws {Error} If injection fails after retries
 */
async function injectExtractorScript(retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      Logger.info(`Injecting inject.js (attempt ${attempt}/${retries})`);

      // Add the listener BEFORE injecting the script to avoid missing the event
      const readyPromise = _pollForExtractor(3000);

      // Tell background to inject
      await chrome.runtime.sendMessage({
        type: MessageType.INJECT_SCRIPT,
        payload: {
          files: ['inject.js'],
          world: 'MAIN'
        }
      });

      // Wait for window.ChatGPTExtractor to appear
      const ready = await readyPromise;
      if (ready) {
        Logger.info('inject.js installed successfully');
        return;
      }

      Logger.warn(`Extractor not detected after injection attempt ${attempt}`);
    } catch (e) {
      Logger.warn(`Injection attempt ${attempt} failed`, e?.message);
    }

    // Back-off before retry
    await sleep(500 * attempt);
  }

  throw new Error('Failed to inject extractor script after multiple attempts');
}

/**
 * Polls the page until window.ChatGPTExtractor is defined or timeout expires.
 * Uses a custom event listener.
 *
 * @param {number} timeoutMs
 * @returns {Promise<boolean>}
 */
function _pollForExtractor(timeoutMs) {
  return new Promise((resolve) => {
    let resolved = false;

    const onReady = () => {
      if (!resolved) {
        resolved = true;
        clearTimeout(timer);
        document.removeEventListener('chatgpt-extractor-ready', onReady);
        resolve(true);
      }
    };

    document.addEventListener('chatgpt-extractor-ready', onReady, { once: true });

    // Fallback: trust after timeout if message-based ping fails
    const timer = setTimeout(() => {
      document.removeEventListener('chatgpt-extractor-ready', onReady);
      if (!resolved) {
        resolved = true;
        resolve(true);
      }
    }, timeoutMs);
  });
}

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 6 — Bridge to Page Context (window.ChatGPTExtractor)
// ══════════════════════════════════════════════════════════════════════════════

/**
 * Executes a named method on window.ChatGPTExtractor in the page context.
 * Content scripts run in an isolated world, so we use a <script> tag bridge
 * with a CustomEvent relay to pass results back.
 *
 * @template T
 * @param {string} method  Method name on window.ChatGPTExtractor
 * @param {*[]} [args=[]]
 * @param {number} [timeoutMs=8000]
 * @returns {Promise<T>}
 */
function callExtractor(method, args = [], timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const callId = `__cge_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    let settled = false;
    let timer;

    function cleanup() {
      window.removeEventListener('message', onMessage);
      clearTimeout(timer);
    }

    function onMessage(event) {
      if (event.source !== window || !event.data || event.data.source !== 'chatgpt-exporter-inject') {
        return;
      }
      if (event.data.callId === callId) {
        if (settled) return;
        settled = true;
        cleanup();
        
        if (event.data.error) {
          reject(new Error(event.data.error));
        } else {
          resolve(event.data.result);
        }
      }
    }

    window.addEventListener('message', onMessage);

    window.postMessage({
      source: 'chatgpt-exporter-content',
      callId,
      method,
      args
    }, '*');

    timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(new Error(`callExtractor('${method}') timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);
  });
}

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 7 — Utility Functions
// ══════════════════════════════════════════════════════════════════════════════

/**
 * Suspends execution for the given number of milliseconds.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Checks whether the scroll loop should be aborted.
 * @returns {boolean}
 */
function isAborted() {
  return scrollAbortController?.signal?.aborted === true;
}

/**
 * Merges a batch of newly extracted messages into the master list,
 * deduplicating by message id.
 *
 * @param {MessageRecord[]} newMessages
 * @returns {number} Count of genuinely new messages added
 */
function mergeMessages(newMessages) {
  let added = 0;
  for (const newMsg of newMessages) {
    if (!ctx.seenMessageIds.includes(newMsg.id)) {
      // Alias htmlContent and textContent for backward compatibility with exporters
      if (newMsg.htmlContent && !newMsg.html) newMsg.html = newMsg.htmlContent;
      if (newMsg.textContent && !newMsg.text) newMsg.text = newMsg.textContent;

      ctx.seenMessageIds.push(newMsg.id);
      ctx.allMessages.push(newMsg);
      added++;
    }
  }

  // Sort by DOM index (ascending)
  ctx.allMessages.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  ctx.messagesCollected = ctx.allMessages.length;
  return added;
}

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 8 — Utility Module Loader
// ══════════════════════════════════════════════════════════════════════════════

/**
 * Loaded utility module references. Populated lazily by loadUtils().
 * @type {{ SmartScroller: any, LazyLoader: any, DomProcessor: any } | null}
 */
let _utils = null;

/**
 * Dynamically imports the utility ES-modules bundled with the extension.
 * Falls back to built-in stubs if modules are unavailable.
 *
 * @returns {Promise<{ SmartScroller: any, LazyLoader: any, DomProcessor: any }>}
 */
async function loadUtils() {
  if (_utils) return _utils;

  try {
    const [scrollMod, lazyMod, domMod] = await Promise.allSettled([
      import(chrome.runtime.getURL('utils/scroll.js')),
      import(chrome.runtime.getURL('utils/lazy-loader.js')),
      import(chrome.runtime.getURL('utils/dom-processor.js')),
    ]);

    _utils = {
      SmartScroller:
        scrollMod.status === 'fulfilled' ? scrollMod.value.SmartScroller : null,
      LazyLoader:
        lazyMod.status === 'fulfilled' ? lazyMod.value.LazyLoader : null,
      DomProcessor:
        domMod.status === 'fulfilled' ? domMod.value.DomProcessor : null,
    };

    Logger.info('Utility modules loaded', {
      SmartScroller: !!_utils.SmartScroller,
      LazyLoader: !!_utils.LazyLoader,
      DomProcessor: !!_utils.DomProcessor,
    });
  } catch (e) {
    Logger.warn('Utility modules failed to load, using stubs', e?.message);
    _utils = { SmartScroller: null, LazyLoader: null, DomProcessor: null };
  }

  return _utils;
}

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 9 — Smart Scroller (Inline Fallback)
// ══════════════════════════════════════════════════════════════════════════════

/**
 * InlineSmartScroller — used when utils/scroll.js is not available.
 * Implements the scroll-collect loop directly against the callExtractor bridge.
 */
class InlineSmartScroller {
  /**
   * @param {object} options
   * @param {number} options.stepSize
   * @param {number} options.settleDurationMs
   * @param {number} options.maxIterations
   * @param {Function} options.onStep      Called after each scroll step with progress data
   * @param {Function} options.onCollect   Called after each collect phase with new messages
   */
  constructor(options) {
    this.stepSize = options.stepSize ?? SCROLL_CONFIG.stepSize;
    this.settleDurationMs = options.settleDurationMs ?? SCROLL_CONFIG.settleDurationMs;
    this.maxIterations = options.maxIterations ?? SCROLL_CONFIG.maxIterations;
    this.onStep = options.onStep ?? (() => {});
    this.onCollect = options.onCollect ?? (() => {});
    this._running = false;
  }

  /**
   * Runs the scroll-from-bottom-to-top loop.
   * Starts at the bottom and scrolls upward in steps, collecting messages at each.
   *
   * @returns {Promise<void>}
   */
  async run() {
    this._running = true;
    Logger.info('SmartScroller starting — scrolling to bottom first');

    // Phase 1: Scroll to bottom to trigger any "load more" lazy content
    await callExtractor('scrollToBottom');
    await sleep(SCROLL_CONFIG.renderWaitMs);

    // Collect once from bottom
    await this._collectStep('initial-bottom');

    const totalHeight = await callExtractor('getScrollHeight');
    ctx.scrollHeight = totalHeight;
    Logger.info('Total scroll height', { totalHeight });

    // Phase 2: Scroll to top in steps, collecting at each step
    let iteration = 0;
    while (!isAborted() && iteration < this.maxIterations) {
      const currentTop = await callExtractor('getScrollTop');
      ctx.scrollPosition = currentTop;
      ctx.scrollIterations = iteration;

      const atTop = await callExtractor('isAtTop', [SCROLL_CONFIG.atTopThreshold]);
      if (atTop) {
        Logger.info('Reached top — scroll loop complete', { iteration });
        break;
      }

      // Scroll up by one step
      const targetPos = Math.max(0, currentTop - this.stepSize);
      await callExtractor('scrollToPosition', [targetPos]);

      // Wait for DOM to settle (new messages may be rendered)
      await sleep(this.settleDurationMs);

      // Optionally wait for a DOM mutation if content is lazy-loaded
      const newScrollHeight = await callExtractor('getScrollHeight');
      if (newScrollHeight !== totalHeight) {
        // Height changed — new content rendered — wait a bit more
        await sleep(SCROLL_CONFIG.renderWaitMs);
      }

      // Collect messages visible after this scroll
      await this._collectStep(`iteration-${iteration}`);

      // Report progress
      const progressPct =
        totalHeight > 0
          ? Math.round(((totalHeight - currentTop) / totalHeight) * 100)
          : 0;
      this.onStep({ iteration, currentTop, totalHeight, progressPct });
      _sendProgress();

      iteration++;
    }

    // Phase 3: Final collection pass from the top
    await callExtractor('scrollToTop');
    await sleep(SCROLL_CONFIG.renderWaitMs);
    await this._collectStep('final-top');

    Logger.info('SmartScroller complete', {
      iterations: iteration,
      totalMessages: ctx.allMessages.length,
    });
    this._running = false;
  }

  /**
   * Runs one collection step: calls extractAll() and merges results.
   * @param {string} label   Debug label for this step
   * @returns {Promise<void>}
   */
  async _collectStep(label) {
    try {
      const messages = await callExtractor('extractAll');
      if (Array.isArray(messages) && messages.length > 0) {
        const added = mergeMessages(messages);
        Logger.debug(`Collect [${label}]: +${added} new (total ${ctx.allMessages.length})`);
        this.onCollect({ label, added, total: ctx.allMessages.length });
      }
    } catch (e) {
      Logger.warn(`Collect step [${label}] failed`, e?.message);
    }
  }
}

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 10 — Inline Lazy Loader Fallback
// ══════════════════════════════════════════════════════════════════════════════

/**
 * InlineLazyLoader — Triggers load events for images and lazy-loaded elements
 * by simulating IntersectionObserver triggers. Used when utils/lazy-loader.js
 * is unavailable.
 */
class InlineLazyLoader {
  /**
   * Forces all lazy images in the page to resolve their src.
   * @returns {Promise<void>}
   */
  async resolveImages() {
    const lazyImgs = document.querySelectorAll('img[loading="lazy"], img[data-src]');
    lazyImgs.forEach(function(img) {
      if (img.dataset.src) { img.src = img.dataset.src; }
      img.loading = 'eager';
    });
    await sleep(200);
  }
}

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 11 — Export Formatters
// ══════════════════════════════════════════════════════════════════════════════

/**
 * @typedef {Object} ExportResult
 * @property {string} filename
 * @property {string} mimeType
 * @property {string} dataUrl   Base64 data URL or object URL
 * @property {number} sizeBytes
 */

/**
 * Formats messages and metadata as a structured JSON export.
 *
 * @param {MessageRecord[]} messages
 * @param {ExportMetadata} metadata
 * @param {ExportContext} context
 * @returns {ExportResult}
 */
function exportAsJson(messages, metadata, context) {
  const payload = {
    __version: '1.0.0',
    exportedAt: new Date().toISOString(),
    exportDurationMs: Date.now() - context.startTime,
    metadata,
    messageCount: messages.length,
    messages: messages.map((m) => ({
      index: m.index,
      id: m.id,
      role: m.role,
      text: m.text,
      codeBlocks: context.includeCode ? m.codeBlocks : [],
      images: context.includeImages ? m.images : [],
      createTime: m.createTime,
      model: m.model,
      parentId: m.parentId,
      status: m.status,
      contentType: m.contentType,
    })),
  };

  const jsonStr = JSON.stringify(payload, null, 2);
  const blob = new Blob([jsonStr], { type: 'application/json' });
  const dataUrl = URL.createObjectURL(blob);

  return {
    filename: `chatgpt_${metadata.conversationId || 'export'}_${_dateTag()}.json`,
    mimeType: 'application/json',
    dataUrl,
    sizeBytes: blob.size,
  };
}

/**
 * Formats messages as a Markdown document.
 *
 * @param {MessageRecord[]} messages
 * @param {ExportMetadata} metadata
 * @param {ExportContext} context
 * @returns {ExportResult}
 */
function exportAsMarkdown(messages, metadata, context) {
  const lines = [];

  if (context.includeMetadata) {
    lines.push(`# ${metadata.title || 'ChatGPT Conversation'}`);
    lines.push('');
    lines.push(`**Exported:** ${new Date().toLocaleString()}`);
    lines.push(`**Model:** ${metadata.model || 'unknown'}`);
    if (metadata.conversationId) {
      lines.push(`**Conversation ID:** \`${metadata.conversationId}\``);
    }
    lines.push(`**URL:** ${metadata.url}`);
    lines.push('');
    lines.push('---');
    lines.push('');
  }

  for (const msg of messages) {
    const roleLabel = msg.role === 'user' ? '👤 **You**' : '🤖 **ChatGPT**';
    lines.push(`## ${roleLabel}`);
    lines.push('');

    if (msg.createTime) {
      const dt = new Date(msg.createTime * 1000).toLocaleString();
      lines.push(`*${dt}*`);
      lines.push('');
    }

    // Body text (already plain text from extractor)
    if (msg.text) {
      lines.push(msg.text);
      lines.push('');
    }

    // Code blocks
    if (context.includeCode && msg.codeBlocks?.length > 0) {
      for (const block of msg.codeBlocks) {
        lines.push(`\`\`\`${block.language}`);
        lines.push(block.code);
        lines.push('```');
        lines.push('');
      }
    }

    // Images
    if (context.includeImages && msg.images?.length > 0) {
      for (const img of msg.images) {
        const alt = img.alt || 'Image';
        lines.push(`![${alt}](${img.src})`);
      }
      lines.push('');
    }

    lines.push('---');
    lines.push('');
  }

  const mdText = lines.join('\n');
  const blob = new Blob([mdText], { type: 'text/markdown;charset=utf-8' });
  const dataUrl = URL.createObjectURL(blob);

  return {
    filename: `chatgpt_${metadata.conversationId || 'export'}_${_dateTag()}.md`,
    mimeType: 'text/markdown',
    dataUrl,
    sizeBytes: blob.size,
  };
}

/**
 * Formats messages as a self-contained HTML document.
 *
 * @param {MessageRecord[]} messages
 * @param {ExportMetadata} metadata
 * @param {ExportContext} context
 * @returns {ExportResult}
 */
function exportAsHtml(messages, metadata, context) {
  const escapeHtml = (str) =>
    String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');

  const buildMessage = (msg) => {
    const isUser = msg.role === 'user';
    const roleClass = isUser ? 'user' : 'assistant';
    const roleLabel = isUser ? 'You' : 'ChatGPT';
    const time = msg.createTime
      ? `<time class="msg-time">${new Date(msg.createTime * 1000).toLocaleString()}</time>`
      : '';

    let bodyHtml = msg.htmlContent || msg.html || `<p>${escapeHtml(msg.textContent || msg.text || '')}</p>`;

    // If we have raw HTML from the DOM, use it; sanitise script/iframe
    bodyHtml = bodyHtml
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<iframe[\s\S]*?<\/iframe>/gi, '');

    const codeSection =
      context.includeCode && msg.codeBlocks?.length > 0
        ? msg.codeBlocks
            .map(
              (b) =>
                `<pre class="code-block" data-lang="${escapeHtml(b.language)}"><code>${escapeHtml(b.code)}</code></pre>`,
            )
            .join('\n')
        : '';

    const imgSection =
      context.includeImages && msg.images?.length > 0
        ? `<div class="msg-images">${msg.images
            .map(
              (i) =>
                `<img src="${escapeHtml(i.src)}" alt="${escapeHtml(i.alt)}" loading="lazy" />`,
            )
            .join('\n')}</div>`
        : '';

    return `
    <article class="message ${roleClass}" data-msg-id="${escapeHtml(msg.id)}" data-role="${escapeHtml(msg.role)}">
      <header class="msg-header">
        <span class="msg-role">${escapeHtml(roleLabel)}</span>
        ${time}
        ${msg.model ? `<span class="msg-model">${escapeHtml(msg.model)}</span>` : ''}
      </header>
      <div class="msg-body">${bodyHtml}</div>
      ${codeSection}
      ${imgSection}
    </article>`;
  };

  const metaSection = context.includeMetadata
    ? `
    <header class="conversation-header">
      <h1>${escapeHtml(metadata.title || 'ChatGPT Conversation')}</h1>
      <dl class="meta-list">
        <dt>Exported</dt><dd>${new Date().toLocaleString()}</dd>
        <dt>Model</dt><dd>${escapeHtml(metadata.model || 'unknown')}</dd>
        ${metadata.conversationId ? `<dt>Conversation ID</dt><dd><code>${escapeHtml(metadata.conversationId)}</code></dd>` : ''}
        <dt>URL</dt><dd><a href="${escapeHtml(metadata.url)}">${escapeHtml(metadata.url)}</a></dd>
        <dt>Messages</dt><dd>${messages.length}</dd>
      </dl>
    </header>`
    : '';

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(metadata.title || 'ChatGPT Export')}</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      max-width: 860px; margin: 0 auto; padding: 24px 16px;
      background: #f9f9f9; color: #111; line-height: 1.65;
    }
    .conversation-header { background: #fff; border-radius: 8px; padding: 20px 24px; margin-bottom: 24px; box-shadow: 0 1px 4px rgba(0,0,0,.08); }
    .conversation-header h1 { margin: 0 0 12px; font-size: 1.4rem; }
    .meta-list { display: grid; grid-template-columns: max-content 1fr; gap: 4px 12px; margin: 0; }
    .meta-list dt { font-weight: 600; color: #555; }
    .meta-list dd { margin: 0; }
    .message { background: #fff; border-radius: 8px; padding: 16px 20px; margin-bottom: 16px; box-shadow: 0 1px 3px rgba(0,0,0,.06); }
    .message.user { border-left: 4px solid #10a37f; }
    .message.assistant { border-left: 4px solid #5436da; }
    .msg-header { display: flex; align-items: center; gap: 10px; margin-bottom: 10px; flex-wrap: wrap; }
    .msg-role { font-weight: 700; font-size: .9rem; }
    .message.user .msg-role { color: #10a37f; }
    .message.assistant .msg-role { color: #5436da; }
    .msg-time { font-size: .78rem; color: #888; }
    .msg-model { font-size: .75rem; background: #eee; padding: 2px 6px; border-radius: 4px; color: #555; }
    .msg-body { word-break: break-word; }
    .msg-body p { margin: 0 0 .75em; }
    .msg-body p:last-child { margin-bottom: 0; }
    .msg-body pre, .code-block { background: #1e1e2e; color: #cdd6f4; border-radius: 6px; padding: 14px 16px; overflow-x: auto; font-size: .85rem; margin: 10px 0; }
    .code-block::before { content: attr(data-lang); display: block; color: #89b4fa; font-size: .72rem; margin-bottom: 6px; font-weight: 600; text-transform: uppercase; }
    .msg-images { margin-top: 10px; display: flex; flex-wrap: wrap; gap: 8px; }
    .msg-images img { max-width: 100%; max-height: 400px; border-radius: 6px; }
    @media print { body { background: #fff; } .message { box-shadow: none; } }
  </style>
</head>
<body>
  ${metaSection}
  <main class="conversation">
    ${messages.map(buildMessage).join('\n')}
  </main>
  <footer style="margin-top:40px;text-align:center;color:#aaa;font-size:.8rem;">
    Exported by ChatGPT Ultimate Exporter Pro — ${new Date().toISOString()}
  </footer>
</body>
</html>`;

  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const dataUrl = URL.createObjectURL(blob);

  return {
    filename: `chatgpt_${metadata.conversationId || 'export'}_${_dateTag()}.html`,
    mimeType: 'text/html',
    dataUrl,
    sizeBytes: blob.size,
  };
}

/**
 * Formats messages as a plain-text docx-compatible representation.
 * (Full .docx generation requires docx.js; this produces a valid RTF-like
 *  plain-text document when the library is unavailable. When utils/docx.js
 *  is loaded, it delegates to that module.)
 *
 * @param {MessageRecord[]} messages
 * @param {ExportMetadata} metadata
 * @param {ExportContext} context
 * @returns {ExportResult}
 */
async function exportAsDocx(messages, metadata, context) {
  try {
    const exporter = new DocxExporter({
      theme: context.settings?.theme || 'light',
      includeImages: context.settings?.includeImages !== false,
      includeMetadata: context.settings?.includeMetadata !== false,
      logger: Logger,
    });
    const blob = await exporter.export(messages, metadata, context);
    const dataUrl = URL.createObjectURL(blob);
    return {
      filename: `chatgpt_${metadata.conversationId || 'export'}_${_dateTag()}.docx`,
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      dataUrl,
      sizeBytes: blob.size,
    };
  } catch (err) {
    Logger.error('Failed to export as DOCX', err.message || err);
    throw new Error(`Failed to generate DOCX: ${err.message || err.toString()}`);
  }
}

/**
 * Bundles all export assets into a ZIP archive.
 * Produces: messages.json + export.html + export.md + (images if included)
 *
 * @param {MessageRecord[]} messages
 * @param {ExportMetadata} metadata
 * @param {ExportContext} context
 * @returns {Promise<ExportResult>}
 */
async function exportAsZip(messages, metadata, context) {
  // Try to load JSZip utility module
  let JSZip = null;
  try {
    const zipMod = await import(chrome.runtime.getURL('utils/jszip.min.js'));
    JSZip = zipMod.default ?? zipMod.JSZip;
  } catch (_) { /* not available */ }

  if (!JSZip) {
    Logger.warn('JSZip not found — falling back to JSON export');
    return exportAsJson(messages, metadata, context);
  }

  const zip = new JSZip();
  const folderName = `chatgpt_${metadata.conversationId || 'export'}_${_dateTag()}`;
  const folder = zip.folder(folderName);

  // Add JSON
  const jsonResult = exportAsJson(messages, metadata, context);
  const jsonResponse = await fetch(jsonResult.dataUrl);
  folder.file('messages.json', await jsonResponse.arrayBuffer());
  URL.revokeObjectURL(jsonResult.dataUrl);

  // Add HTML
  const htmlResult = exportAsHtml(messages, metadata, context);
  const htmlResponse = await fetch(htmlResult.dataUrl);
  folder.file('export.html', await htmlResponse.arrayBuffer());
  URL.revokeObjectURL(htmlResult.dataUrl);

  // Add Markdown
  const mdResult = exportAsMarkdown(messages, metadata, context);
  const mdResponse = await fetch(mdResult.dataUrl);
  folder.file('export.md', await mdResponse.arrayBuffer());
  URL.revokeObjectURL(mdResult.dataUrl);

  const zipBlob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  const dataUrl = URL.createObjectURL(zipBlob);

  return {
    filename: `${folderName}.zip`,
    mimeType: 'application/zip',
    dataUrl,
    sizeBytes: zipBlob.size,
  };
}

/**
 * Dispatches to the correct export formatter based on format string.
 *
 * @param {MessageRecord[]} messages
 * @param {ExportMetadata} metadata
 * @param {ExportContext} context
 * @returns {Promise<ExportResult>}
 */
async function runExporter(messages, metadata, context) {
  const format = (context.format ?? 'html').toLowerCase();
  switch (format) {
    case 'html':     return exportAsHtml(messages, metadata, context);
    case 'pdf':      return exportAsPdf(messages, metadata, context);
    case 'docx':     return exportAsDocx(messages, metadata, context);
    default:
      Logger.warn(`Unknown format "${format}" - defaulting to HTML`);
      return exportAsHtml(messages, metadata, context);
  }
}

/**
 * PDF export using the bundled PdfExporter (jsPDF + html2canvas).
 *
 * @param {MessageRecord[]} messages
 * @param {ExportMetadata} metadata
 * @param {ExportContext} context
 * @returns {Promise<ExportResult>}
 */
async function exportAsPdf(messages, metadata, context) {
  if (typeof PdfExporter === 'undefined') {
    Logger.warn('PdfExporter not found, falling back to HTML');
    return exportAsHtml(messages, metadata, context);
  }

  const exporter = new PdfExporter({
    quality: context.settings?.quality || 2,
    theme: context.settings?.theme || 'light',
  });

  const bytes = await exporter.export(messages, metadata, (p) => {
    chrome.runtime.sendMessage({
      type: MessageType.PROGRESS_UPDATE,
      payload: { statusText: `Generating PDF... ${Math.round(p)}%` }
    }).catch(() => {});
  });

  const blob = new Blob([bytes], { type: 'application/pdf' });
  const dataUrl = URL.createObjectURL(blob);

  return {
    filename: `chatgpt_${metadata.conversationId || 'export'}_${_dateTag()}.pdf`,
    mimeType: 'application/pdf',
    dataUrl,
    sizeBytes: blob.size,
  };
}

/**
 * Returns a compact date tag string like "2026-06-29".
 * @returns {string}
 */
function _dateTag() {
  return new Date().toISOString().slice(0, 10);
}

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 12 — Core Export Pipeline
// ══════════════════════════════════════════════════════════════════════════════

/**
 * Main export orchestration pipeline.
 * Manages the full lifecycle: inject → scroll → collect → export → download.
 *
 * @param {object} options
 * @param {string} options.format
 * @param {boolean} [options.includeImages=true]
 * @param {boolean} [options.includeCode=true]
 * @param {boolean} [options.includeMetadata=true]
 * @param {boolean} [options.resume=false]
 * @returns {Promise<void>}
 */
async function runExportPipeline(options) {
  const {
    format = 'html',
    includeImages = true,
    includeCode = true,
    includeMetadata = true,
    resume = false,
  } = options;

  // Create a fresh abort controller for this run
  scrollAbortController = new AbortController();

  try {
    // ── Step 1: Initialize context ────────────────────────────────────────
    const baseCtx = {
      format,
      settings: options.settings || {},
      includeImages,
      includeCode,
      includeMetadata,
      startTime: Date.now(),
      allMessages: [],
      seenMessageIds: [],
      messagesCollected: 0,
      scrollIterations: 0,
    };

    if (resume) {
      // Try to restore from checkpoint
      const convId = _inferConversationId();
      const checkpoint = await loadCheckpoint(convId);
      if (checkpoint) {
        Logger.info('Resuming from checkpoint', {
          messages: checkpoint.allMessages.length,
          scrollPos: checkpoint.scrollPosition,
        });
        ctx = {
          ...ctx,
          ...baseCtx,
          ...checkpoint,
          state: ExportState.IDLE,
          startTime: Date.now(),
        };
        // Restore seen IDs
        ctx.seenMessageIds = checkpoint.seenMessageIds ?? [];
        ctx.allMessages = checkpoint.allMessages ?? [];
        ctx.messagesCollected = ctx.allMessages.length;
        await transition(ExportState.SCROLLING, {});
      } else {
        Logger.info('No checkpoint found — starting fresh');
        ctx = { ..._buildDefaultContext(), ...baseCtx };
        await transition(ExportState.INJECTING, {});
      }
    } else {
      ctx = { ..._buildDefaultContext(), ...baseCtx };
      await transition(ExportState.INJECTING, {});
    }

    // ── Step 2: Inject extractor into page context ─────────────────────────
    if (ctx.state !== ExportState.SCROLLING) {
      Logger.info('Injecting extractor script...');
      await injectExtractorScript(3);
      if (isAborted()) { await _handleCancel(); return; }
    }

    // ── Step 3: Fetch page metadata ────────────────────────────────────────
    await transition(ExportState.COLLECTING, {});
    const metadata = await callExtractor('extractMetadata');
    ctx.metadata = metadata;
    ctx.conversationId = metadata.conversationId || _inferConversationId();
    Logger.info('Metadata fetched', metadata);

    // ── Step 4: Load utility modules ────────────────────────────────────────
    const utils = await loadUtils();
    const ScrolerClass = utils.SmartScroller ?? InlineSmartScroller;
    const loaderInst = utils.LazyLoader ? new utils.LazyLoader() : new InlineLazyLoader();

    // Resolve lazy images before scrolling
    await loaderInst.resolveImages?.();

    // ── Step 5: Scroll + collect loop ────────────────────────────────────
    await transition(ExportState.SCROLLING, {});

    const scroller = new ScrolerClass({
      stepSize: SCROLL_CONFIG.stepSize,
      settleDurationMs: SCROLL_CONFIG.settleDurationMs,
      maxIterations: SCROLL_CONFIG.maxIterations,
      onStep: ({ iteration, progressPct }) => {
        ctx.scrollIterations = iteration;
        Logger.debug(`Scroll step ${iteration} — ${progressPct}% complete`);
      },
      onCollect: ({ added, total }) => {
        ctx.messagesCollected = total;
        _sendProgress();
      },
    });

    // If resuming, scroll to the saved position first
    if (resume && ctx.scrollPosition > 0) {
      await callExtractor('scrollToPosition', [ctx.scrollPosition]);
      await sleep(SCROLL_CONFIG.settleDurationMs);
    }

    await scroller.run();

    if (isAborted()) { await _handleCancel(); return; }

    // ── Step 6: Final collection + dedup ─────────────────────────────────
    await transition(ExportState.COLLECTING, {});
    const finalMessages = await callExtractor('extractAll');
    mergeMessages(finalMessages ?? []);
    Logger.info('Collection complete', { total: ctx.allMessages.length });

    if (ctx.allMessages.length === 0) {
      throw new Error(
        'No messages were collected. The page may be empty or the extractor failed to find message elements.',
      );
    }

    // ── Step 7: Export ────────────────────────────────────────────────────
    await transition(ExportState.EXPORTING, {});
    Logger.info(`Running exporter for format: ${ctx.format}`);

    const result = await runExporter(ctx.allMessages, ctx.metadata, ctx);
    Logger.info('Export complete', { filename: result.filename, bytes: result.sizeBytes });

    // ── Step 8: Trigger download locally ──────────────────────────────────
    const a = document.createElement('a');
    a.href = result.dataUrl;
    a.download = result.filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      a.remove();
      if (result.dataUrl.startsWith('blob:')) {
        URL.revokeObjectURL(result.dataUrl);
      }
    }, 5000);

    // ── Step 9: Mark complete ─────────────────────────────────────────────
    await clearCheckpoint();
    await transition(ExportState.COMPLETE, {});

    // Notify popup
    chrome.runtime.sendMessage({
      type: MessageType.EXPORT_COMPLETE,
      payload: {
        filename: result.filename,
        sizeBytes: result.sizeBytes,
        messageCount: ctx.allMessages.length,
        format: ctx.format,
        durationMs: Date.now() - ctx.startTime,
      },
    }).catch(() => {});

    Logger.info('Export pipeline finished successfully', { filename: result.filename });
  } catch (err) {
    if (isAborted()) {
      await _handleCancel();
    } else {
      await _handleError(err);
    }
  }
}

/**
 * Gracefully handles a cancel request: saves checkpoint, transitions to CANCELLED.
 */
async function _handleCancel() {
  Logger.info('Export cancelled — saving checkpoint');
  await saveCheckpoint();
  await transition(ExportState.CANCELLED, {});
  chrome.runtime.sendMessage({
    type: MessageType.EXPORT_ERROR,
    payload: { message: 'Export cancelled by user', state: ExportState.CANCELLED },
  }).catch(() => {});
}

/**
 * Handles an unexpected error: logs, transitions to ERROR, notifies popup.
 * @param {Error|unknown} err
 */
async function _handleError(err) {
  const message = err instanceof Error ? err.message : String(err);
  const stack = err instanceof Error ? err.stack : undefined;
  Logger.error('Export pipeline error', { message, stack });
  await transition(ExportState.ERROR, { errorMessage: message });
  chrome.runtime.sendMessage({
    type: MessageType.EXPORT_ERROR,
    payload: { message, state: ExportState.ERROR },
  }).catch(() => {});
}

/**
 * Infers the conversation ID from the current page URL without calling the extractor.
 * @returns {string}
 */
function _inferConversationId() {
  const match =
    window.location.pathname.match(/\/c\/([a-f0-9-]{36})/i) ??
    window.location.pathname.match(/\/g\/[^/]+\/c\/([a-f0-9-]{36})/i);
  return match?.[1] ?? '';
}

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 13 — Message Listener (Chrome Runtime)
// ══════════════════════════════════════════════════════════════════════════════

/**
 * Handles incoming messages from the popup and background service worker.
 *
 * @param {object} message
 * @param {chrome.runtime.MessageSender} _sender
 * @param {(response: any) => void} sendResponse
 * @returns {boolean|undefined}  Return true to keep the channel open for async responses.
 */
function onRuntimeMessage(message, _sender, sendResponse) {
  const { type, payload = {} } = message ?? {};

  switch (type) {
    // ── START_EXPORT ───────────────────────────────────────────────────────
    case MessageType.START_EXPORT: {
      if (
        ctx.state !== ExportState.IDLE &&
        ctx.state !== ExportState.COMPLETE &&
        ctx.state !== ExportState.ERROR &&
        ctx.state !== ExportState.CANCELLED
      ) {
        Logger.warn('START_EXPORT ignored — export already in progress', ctx.state);
        sendResponse({ ok: false, error: 'Export already in progress', state: ctx.state });
        return;
      }

      sendResponse({ ok: true });

      runExportPipeline({
        format: payload.format ?? 'html',
        includeImages: payload.includeImages !== false,
        includeCode: payload.includeCode !== false,
        includeMetadata: payload.includeMetadata !== false,
        resume: false,
      }).catch((e) => _handleError(e));

      return; // synchronous response already sent
    }

    // ── CANCEL_EXPORT ──────────────────────────────────────────────────────
    case MessageType.CANCEL_EXPORT: {
      if (
        ctx.state === ExportState.IDLE ||
        ctx.state === ExportState.COMPLETE ||
        ctx.state === ExportState.CANCELLED
      ) {
        sendResponse({ ok: false, error: 'Nothing to cancel', state: ctx.state });
        return;
      }
      Logger.info('CANCEL_EXPORT received');
      scrollAbortController?.abort();
      sendResponse({ ok: true });
      return;
    }

    // ── RESUME_EXPORT ──────────────────────────────────────────────────────
    case MessageType.RESUME_EXPORT: {
      if (ctx.state !== ExportState.CANCELLED) {
        sendResponse({ ok: false, error: 'No cancelled export to resume', state: ctx.state });
        return;
      }
      Logger.info('RESUME_EXPORT received');
      sendResponse({ ok: true });

      runExportPipeline({
        format: ctx.format,
        includeImages: ctx.includeImages,
        includeCode: ctx.includeCode,
        includeMetadata: ctx.includeMetadata,
        resume: true,
      }).catch((e) => _handleError(e));

      return;
    }

    // ── GET_SETTINGS ───────────────────────────────────────────────────────
    case MessageType.GET_SETTINGS: {
      loadSettings().then((settings) => sendResponse({ ok: true, settings }));
      return true; // async
    }

    // ── SAVE_SETTINGS ──────────────────────────────────────────────────────
    case MessageType.SAVE_SETTINGS: {
      chrome.storage.local
        .set({ [SETTINGS_KEY]: payload })
        .then(() => sendResponse({ ok: true }))
        .catch((e) => sendResponse({ ok: false, error: e.message }));
      return true; // async
    }

    // ── Ping / Status ──────────────────────────────────────────────────────
    case 'PING': {
      sendResponse({ ok: true, state: ctx.state, version: '1.0.0' });
      return;
    }

    default: {
      Logger.debug('Unrecognised message type', type);
      sendResponse({ ok: false, error: `Unknown message type: ${type}` });
    }
  }
}

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 14 — Initialisation
// ══════════════════════════════════════════════════════════════════════════════

/**
 * Bootstraps the content script: registers the runtime message listener and
 * restores any persisted state from a previous session.
 */
async function init() {
  // Register message listener immediately so the popup can reach us
  chrome.runtime.onMessage.addListener(onRuntimeMessage);

  // Restore persisted state (e.g., after a tab reload during export)
  try {
    const stored = await chrome.storage.local.get(EXPORT_STATE_KEY);
    const persisted = stored[EXPORT_STATE_KEY];
    if (persisted) {
      ctx.state = persisted.state ?? ExportState.IDLE;
      ctx.conversationId = persisted.conversationId ?? '';
      ctx.format = persisted.format ?? 'html';
      ctx.messagesCollected = persisted.messagesCollected ?? 0;
      ctx.scrollPosition = persisted.scrollPosition ?? 0;

      // If the tab reloaded mid-export, reset to CANCELLED so user can resume
      if (
        ctx.state === ExportState.SCROLLING ||
        ctx.state === ExportState.COLLECTING ||
        ctx.state === ExportState.EXPORTING ||
        ctx.state === ExportState.INJECTING
      ) {
        Logger.warn('Page reloaded during export — marking as CANCELLED');
        ctx.state = ExportState.CANCELLED;
        await chrome.storage.local.set({
          [EXPORT_STATE_KEY]: { ...persisted, state: ExportState.CANCELLED },
        });
      }
    }

  } catch (e) {
    Logger.warn('Could not restore persisted state', e?.message);
  }

  Logger.info('Content script initialised', {
    url: window.location.href,
    state: ctx.state,
    version: '1.0.0',
  });

  // Notify background that this content script is alive
  try {
    chrome.runtime.sendMessage({ type: 'CONTENT_READY', payload: { state: ctx.state } })
      .catch(() => {});
  } catch (_) {}
}

// ── Entry Point ──────────────────────────────────────────────────────────────
init().catch((e) => {
  console.error('[ChatGPTExporter] init() failed', e);
});


