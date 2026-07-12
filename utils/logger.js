/**
 * @fileoverview Structured logger with namespace support, color coding, event emission,
 * and log history buffering for the ChatGPT Ultimate Exporter Pro extension.
 *
 * Designed to work in both browser (content scripts, extension pages) and Node.js.
 *
 * @module utils/logger
 * @example
 * // [2024-01-15T10:30:00.000Z] [INFO] [Scroll:scrollToTop] Scrolling started, total messages: 42
 */

/**
 * Log severity levels. Higher number = higher severity.
 * @readonly
 * @enum {number}
 */
export const LogLevel = Object.freeze({
  DEBUG: 0,
  INFO: 1,
  WARN: 2,
  ERROR: 3,
});

/** @type {number} Maximum number of log entries retained in history */
const MAX_HISTORY_SIZE = 1000;

/** @type {string} Custom DOM event name dispatched on each log entry */
const LOG_EVENT_NAME = 'logger:entry';

/**
 * ANSI color codes for Node.js terminal output.
 * @private
 */
const ANSI = Object.freeze({
  RESET: '\x1b[0m',
  DIM: '\x1b[2m',
  DEBUG: '\x1b[36m',   // Cyan
  INFO: '\x1b[32m',    // Green
  WARN: '\x1b[33m',    // Yellow
  ERROR: '\x1b[31m',   // Red
  NAMESPACE: '\x1b[35m', // Magenta
  METHOD: '\x1b[34m',  // Blue
});

/**
 * Browser console CSS styles for each log level.
 * @private
 */
const BROWSER_STYLES = Object.freeze({
  [LogLevel.DEBUG]: 'color: #00BCD4; font-weight: normal;',
  [LogLevel.INFO]:  'color: #4CAF50; font-weight: bold;',
  [LogLevel.WARN]:  'color: #FF9800; font-weight: bold;',
  [LogLevel.ERROR]: 'color: #F44336; font-weight: bold;',
  TIMESTAMP: 'color: #9E9E9E; font-size: 0.9em;',
  NAMESPACE: 'color: #9C27B0; font-weight: bold;',
  MESSAGE:   'color: inherit;',
});

/**
 * Label strings for each log level.
 * @private
 */
const LEVEL_LABELS = Object.freeze({
  [LogLevel.DEBUG]: 'DEBUG',
  [LogLevel.INFO]:  'INFO',
  [LogLevel.WARN]:  'WARN',
  [LogLevel.ERROR]: 'ERROR',
});

/**
 * Detects whether the current runtime is a browser environment.
 * @returns {boolean}
 * @private
 */
const isBrowser = () =>
  typeof window !== 'undefined' && typeof window.document !== 'undefined';

/**
 * Safely dispatches a CustomEvent on the window object.
 * No-ops if not in a browser context.
 * @param {LogEntry} entry
 * @private
 */
function dispatchLogEvent(entry) {
  if (!isBrowser()) {
    return;
  }
  try {
    window.dispatchEvent(new CustomEvent(LOG_EVENT_NAME, { detail: entry }));
  } catch {
    // Silently ignore dispatch errors (e.g., sandboxed contexts)
  }
}

/**
 * @typedef {Object} LogEntry
 * @property {string}   timestamp - ISO 8601 timestamp
 * @property {number}   level     - Numeric log level (LogLevel enum)
 * @property {string}   levelName - Human-readable level name
 * @property {string}   namespace - Logger namespace (e.g. 'Scroll')
 * @property {string}   method    - Optional calling method name
 * @property {string}   message   - Log message
 * @property {*}        [data]    - Optional structured data payload
 * @property {string}   [stack]   - Error stack trace (ERROR level only)
 */

/**
 * Structured logger class with namespace support, history buffering,
 * color-coded output, and CustomEvent-based UI streaming.
 *
 * @class Logger
 * @example
 * const log = new Logger('Scroll');
 * log.info('scrollToTop', 'Scrolling started, total messages: 42');
 * log.debug('loop', 'Chunk processed', { chunk: 1, total: 10 });
 * log.error('export', 'Export failed', err);
 */
export class Logger {
  /**
   * @param {string} [namespace='App'] - Namespace label prepended to all messages
   * @param {number} [level=LogLevel.DEBUG] - Minimum level to emit
   */
  constructor(namespace = 'App', level = LogLevel.DEBUG) {
    /** @type {string} */
    this._namespace = namespace;

    /** @type {number} */
    this._level = level;

    /** @type {LogEntry[]} */
    this._history = [];

    /** @type {Array<function(LogEntry): void>} */
    this._changeListeners = [];
  }

  // ─── Public Logging Methods ────────────────────────────────────────────────

  /**
   * Emits a DEBUG-level log entry.
   * @param {string} method  - Name of the calling method or context
   * @param {string} message - Human-readable message
   * @param {*}      [data]  - Optional structured data (object, array, primitive)
   * @returns {void}
   */
  debug(method, message, data) {
    this._emit(LogLevel.DEBUG, method, message, data);
  }

  /**
   * Emits an INFO-level log entry.
   * @param {string} method  - Name of the calling method or context
   * @param {string} message - Human-readable message
   * @param {*}      [data]  - Optional structured data
   * @returns {void}
   */
  info(method, message, data) {
    this._emit(LogLevel.INFO, method, message, data);
  }

  /**
   * Emits a WARN-level log entry.
   * @param {string} method  - Name of the calling method or context
   * @param {string} message - Human-readable message
   * @param {*}      [data]  - Optional structured data
   * @returns {void}
   */
  warn(method, message, data) {
    this._emit(LogLevel.WARN, method, message, data);
  }

  /**
   * Emits an ERROR-level log entry. If `data` is an Error instance,
   * its stack trace is captured in the log entry.
   * @param {string}        method  - Name of the calling method or context
   * @param {string}        message - Human-readable message
   * @param {Error|*}       [data]  - Error object or additional structured data
   * @returns {void}
   */
  error(method, message, data) {
    this._emit(LogLevel.ERROR, method, message, data);
  }

  // ─── Configuration ─────────────────────────────────────────────────────────

  /**
   * Sets the minimum log level. Entries below this level are silently dropped.
   * @param {number} level - One of the LogLevel enum values
   * @returns {void}
   * @throws {RangeError} If level is not a valid LogLevel value
   */
  setLevel(level) {
    const validLevels = Object.values(LogLevel);
    if (!validLevels.includes(level)) {
      throw new RangeError(
        `Invalid log level: ${level}. Valid values: ${validLevels.join(', ')}`,
      );
    }
    this._level = level;
  }

  /**
   * Returns the current minimum log level.
   * @returns {number}
   */
  getLevel() {
    return this._level;
  }

  /**
   * Returns the logger's namespace string.
   * @returns {string}
   */
  getNamespace() {
    return this._namespace;
  }

  // ─── History ───────────────────────────────────────────────────────────────

  /**
   * Returns a shallow copy of the log history buffer.
   * The buffer holds up to MAX_HISTORY_SIZE (1000) entries, dropping oldest first.
   * @returns {LogEntry[]}
   */
  getHistory() {
    return [...this._history];
  }

  /**
   * Clears all entries from the in-memory log history buffer.
   * Does NOT affect previously dispatched events or console output.
   * @returns {void}
   */
  clearHistory() {
    this._history = [];
  }

  /**
   * Filters history entries by log level.
   * @param {number} level - Minimum level to include
   * @returns {LogEntry[]}
   */
  getHistoryByLevel(level) {
    return this._history.filter((e) => e.level >= level);
  }

  /**
   * Filters history entries by namespace (exact match).
   * @param {string} namespace
   * @returns {LogEntry[]}
   */
  getHistoryByNamespace(namespace) {
    return this._history.filter((e) => e.namespace === namespace);
  }

  /**
   * Exports the full log history as a formatted string.
   * @returns {string}
   */
  exportHistory() {
    return this._history
      .map((e) => this._formatPlainText(e))
      .join('\n');
  }

  // ─── Child Loggers ─────────────────────────────────────────────────────────

  /**
   * Creates a child Logger that inherits this logger's level and shares its history buffer.
   * The child namespace is formatted as `ParentNamespace:ChildNamespace`.
   *
   * @param {string} childNamespace - Sub-namespace label for the child logger
   * @returns {Logger} A new Logger instance with combined namespace
   * @example
   * const appLog = new Logger('App');
   * const scrollLog = appLog.createChild('Scroll');
   * scrollLog.info('scrollToTop', 'Started'); // [App:Scroll] Started
   */
  createChild(childNamespace) {
    const child = new Logger(`${this._namespace}:${childNamespace}`, this._level);
    // Share history and listeners arrays by reference
    child._history = this._history;
    child._changeListeners = this._changeListeners;
    return child;
  }

  // ─── Change Listeners ──────────────────────────────────────────────────────

  /**
   * Registers a callback to be invoked each time a log entry is created.
   * Useful for streaming logs to a UI panel without relying on DOM events.
   *
   * @param {function(LogEntry): void} callback - Invoked with each new LogEntry
   * @returns {function(): void} Unsubscribe function — call it to remove the listener
   * @example
   * const unsub = logger.onChange((entry) => uiPanel.append(entry.message));
   * // later:
   * unsub();
   */
  onChange(callback) {
    if (typeof callback !== 'function') {
      throw new TypeError('onChange callback must be a function');
    }
    this._changeListeners.push(callback);
    return () => {
      const idx = this._changeListeners.indexOf(callback);
      if (idx !== -1) {
        this._changeListeners.splice(idx, 1);
      }
    };
  }

  // ─── Private Helpers ───────────────────────────────────────────────────────

  /**
   * Core emit logic: builds the entry, buffers it, prints it, and notifies listeners.
   * @param {number} level
   * @param {string} method
   * @param {string} message
   * @param {*}      [data]
   * @private
   */
  _emit(level, method, message, data) {
    if (level < this._level) {
      return;
    }

    /** @type {LogEntry} */
    const entry = {
      timestamp: new Date().toISOString(),
      level,
      levelName: LEVEL_LABELS[level],
      namespace: this._namespace,
      method: method ?? '',
      message: String(message),
      data: data !== undefined ? data : undefined,
      stack: data instanceof Error ? data.stack : undefined,
    };

    // Buffer with size cap
    this._history.push(entry);
    if (this._history.length > MAX_HISTORY_SIZE) {
      this._history.shift();
    }

    // Print to console
    if (isBrowser()) {
      this._printBrowser(entry);
    } else {
      this._printNode(entry);
    }

    // Dispatch DOM event for UI streaming
    dispatchLogEvent(entry);

    // Notify programmatic listeners
    for (const listener of this._changeListeners) {
      try {
        listener(entry);
      } catch {
        // Listeners must not crash the logger
      }
    }
  }

  /**
   * Formats and prints a log entry to the browser console with CSS styling.
   * @param {LogEntry} entry
   * @private
   */
  _printBrowser(entry) {
    const label = LEVEL_LABELS[entry.level].padEnd(5);
    const ns = entry.method
      ? `[${entry.namespace}:${entry.method}]`
      : `[${entry.namespace}]`;

    const format = `%c${entry.timestamp}%c [${label}] %c${ns}%c ${entry.message}`;
    const styles = [
      BROWSER_STYLES.TIMESTAMP,
      BROWSER_STYLES[entry.level],
      BROWSER_STYLES.NAMESPACE,
      BROWSER_STYLES.MESSAGE,
    ];

    const consoleFn = this._getConsoleFn(entry.level);

    if (entry.data !== undefined) {
      consoleFn(format, ...styles, entry.data);
    } else {
      consoleFn(format, ...styles);
    }

    if (entry.stack) {
      console.groupCollapsed('%cStack Trace', 'color: #9E9E9E;');
      console.error(entry.stack);
      console.groupEnd();
    }
  }

  /**
   * Formats and prints a log entry to stdout/stderr with ANSI color codes.
   * @param {LogEntry} entry
   * @private
   */
  _printNode(entry) {
    const text = this._formatPlainText(entry);
    const colorKey = LEVEL_LABELS[entry.level];
    const colored = `${ANSI[colorKey]}${text}${ANSI.RESET}`;

    if (entry.level >= LogLevel.ERROR) {
      process.stderr.write(colored + '\n');
    } else {
      process.stdout.write(colored + '\n');
    }

    if (entry.data !== undefined && entry.level !== LogLevel.DEBUG) {
      try {
        const dataStr = JSON.stringify(entry.data, null, 2);
        process.stdout.write(`${ANSI.DIM}  ↳ ${dataStr}${ANSI.RESET}\n`);
      } catch {
        process.stdout.write(`${ANSI.DIM}  ↳ [unserializable data]${ANSI.RESET}\n`);
      }
    }

    if (entry.stack) {
      process.stderr.write(`${ANSI.DIM}${entry.stack}${ANSI.RESET}\n`);
    }
  }

  /**
   * Formats a LogEntry as a plain-text string (no ANSI codes).
   * Format: [timestamp] [LEVEL] [Namespace:method] message
   * @param {LogEntry} entry
   * @returns {string}
   * @private
   */
  _formatPlainText(entry) {
    const label = LEVEL_LABELS[entry.level].padEnd(5);
    const ns = entry.method
      ? `[${entry.namespace}:${entry.method}]`
      : `[${entry.namespace}]`;
    return `[${entry.timestamp}] [${label}] ${ns} ${entry.message}`;
  }

  /**
   * Maps a log level to the appropriate console function.
   * @param {number} level
   * @returns {function}
   * @private
   */
  _getConsoleFn(level) {
    switch (level) {
      case LogLevel.DEBUG: return console.debug;
      case LogLevel.INFO:  return console.info;
      case LogLevel.WARN:  return console.warn;
      case LogLevel.ERROR: return console.error;
      default:             return console.log;
    }
  }
}

// ─── Module Exports ────────────────────────────────────────────────────────────

/**
 * Default application-level logger instance.
 * Use `createChild()` to derive namespaced sub-loggers.
 * @type {Logger}
 */
const defaultLogger = new Logger('App');

export default defaultLogger;

// ─── Browser Global Registration ───────────────────────────────────────────────
// Makes the Logger class and default instance available on window
// for content scripts and injected scripts that cannot use ES modules.
if (isBrowser()) {
  try {
    window.Logger = Logger;
    window.LogLevel = LogLevel;
    window.__exporterLog = defaultLogger;
  } catch {
    // Silently ignore in sandboxed contexts
  }
}
