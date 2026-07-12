/**
 * @fileoverview Settings manager for ChatGPT Ultimate Exporter Pro.
 *
 * Provides a unified interface for loading, saving, validating, and observing
 * user preferences. Supports chrome.storage.sync in extension context,
 * localStorage in a plain browser context, and in-memory fallback for Node.js.
 *
 * @module utils/settings
 */

import defaultLogger from './logger.js';

const log = defaultLogger.createChild('Settings');

/**
 * Chrome storage key prefix used for all extension storage operations.
 * @type {string}
 * @private
 */
const STORAGE_KEY_PREFIX = 'chatgpt_exporter_';

/**
 * The full composite storage key used to persist settings.
 * @type {string}
 * @private
 */
const SETTINGS_KEY = `${STORAGE_KEY_PREFIX}settings`;

// ─── Default Settings ──────────────────────────────────────────────────────────

/**
 * @typedef {Object} ExporterSettings
 * @property {'dark'|'light'}                               theme               - UI color theme
 * @property {'html'|'pdf'|'markdown'|'docx'|'json'|'zip'} exportFormat        - Output file format
 * @property {1|2|3}                                        pdfQuality          - PDF render quality (1=draft, 2=standard, 3=high)
 * @property {'slow'|'normal'|'fast'}                       scrollSpeed         - Auto-scroll cadence
 * @property {number}                                       imageQuality        - JPEG/WebP quality 0.1–1.0
 * @property {string}                                       filenameTemplate    - Template string for output filename
 * @property {boolean}                                      autoSave            - Automatically save after export
 * @property {boolean}                                      compression         - Compress ZIP archives
 * @property {boolean}                                      includeTimestamps   - Embed message timestamps in exports
 * @property {boolean}                                      includeMetadata     - Embed conversation metadata
 * @property {boolean}                                      darkModePdf         - Render PDF with dark theme background
 * @property {boolean}                                      syntaxHighlighting  - Apply syntax highlighting to code blocks
 * @property {boolean}                                      embedImages         - Inline images as base64 data URIs
 * @property {number}                                       maxRetries          - Maximum scroll/fetch retry attempts
 * @property {number}                                       retryDelay          - Delay (ms) between retries
 * @property {number}                                       scrollDelay         - Delay (ms) between scroll steps
 * @property {number}                                       chunkSize           - DOM messages processed per batch
 */

/**
 * Factory that returns a fresh copy of the default settings object.
 * @returns {ExporterSettings}
 */
function createDefaults() {
  return {
    theme: 'dark',
    exportFormat: 'html',
    pdfQuality: 2,
    scrollSpeed: 'normal',
    imageQuality: 0.92,
    filenameTemplate: 'ChatGPT_{title}_{date}',
    autoSave: false,
    compression: true,
    includeTimestamps: true,
    includeMetadata: true,
    darkModePdf: true,
    syntaxHighlighting: true,
    embedImages: true,
    maxRetries: 3,
    retryDelay: 1000,
    scrollDelay: 300,
    chunkSize: 100,
  };
}

// ─── Validation Schema ─────────────────────────────────────────────────────────

/**
 * @typedef {Object} SettingRule
 * @property {string}    type          - Expected JS typeof value or 'int'/'float'
 * @property {*[]}       [enum]        - Allowed discrete values
 * @property {number}    [min]         - Minimum numeric value (inclusive)
 * @property {number}    [max]         - Maximum numeric value (inclusive)
 * @property {boolean}   [integer]     - Must be an integer
 * @property {RegExp}    [pattern]     - String must match this pattern
 * @property {string}    description   - Human-readable description for error messages
 */

/**
 * Validation schema for all settings keys.
 * @type {Record<keyof ExporterSettings, SettingRule>}
 * @private
 */
const SCHEMA = Object.freeze({
  theme: {
    type: 'string',
    enum: ['dark', 'light'],
    description: "'dark' or 'light'",
  },
  exportFormat: {
    type: 'string',
    enum: ['html', 'pdf', 'markdown', 'docx', 'json', 'zip'],
    description: "one of: 'html', 'pdf', 'markdown', 'docx', 'json', 'zip'",
  },
  pdfQuality: {
    type: 'number',
    enum: [1, 2, 3],
    integer: true,
    description: '1 (draft), 2 (standard), or 3 (high)',
  },
  scrollSpeed: {
    type: 'string',
    enum: ['slow', 'normal', 'fast'],
    description: "'slow', 'normal', or 'fast'",
  },
  imageQuality: {
    type: 'number',
    min: 0.1,
    max: 1.0,
    description: 'number between 0.1 and 1.0',
  },
  filenameTemplate: {
    type: 'string',
    pattern: /^[^<>:"/\\|?*\x00-\x1f]{1,200}$/,
    description: 'non-empty string up to 200 chars, no illegal filename characters',
  },
  autoSave: {
    type: 'boolean',
    description: 'boolean',
  },
  compression: {
    type: 'boolean',
    description: 'boolean',
  },
  includeTimestamps: {
    type: 'boolean',
    description: 'boolean',
  },
  includeMetadata: {
    type: 'boolean',
    description: 'boolean',
  },
  darkModePdf: {
    type: 'boolean',
    description: 'boolean',
  },
  syntaxHighlighting: {
    type: 'boolean',
    description: 'boolean',
  },
  embedImages: {
    type: 'boolean',
    description: 'boolean',
  },
  maxRetries: {
    type: 'number',
    min: 0,
    max: 10,
    integer: true,
    description: 'integer between 0 and 10',
  },
  retryDelay: {
    type: 'number',
    min: 100,
    max: 30000,
    integer: true,
    description: 'integer between 100 and 30000 (ms)',
  },
  scrollDelay: {
    type: 'number',
    min: 50,
    max: 5000,
    integer: true,
    description: 'integer between 50 and 5000 (ms)',
  },
  chunkSize: {
    type: 'number',
    min: 1,
    max: 1000,
    integer: true,
    description: 'integer between 1 and 1000',
  },
});

// ─── Storage Adapters ──────────────────────────────────────────────────────────

/**
 * @typedef {Object} StorageAdapter
 * @property {function(string): Promise<*>}        get  - Read a value by key
 * @property {function(string, *): Promise<void>}  set  - Write a value by key
 */

/**
 * Detects the appropriate storage backend for the current runtime.
 * Priority: chrome.storage.sync → localStorage → in-memory.
 * @returns {StorageAdapter}
 * @private
 */
function detectStorageAdapter() {
  // Chrome Extension context
  if (
    typeof chrome !== 'undefined' &&
    chrome.storage?.sync?.get &&
    chrome.storage?.sync?.set
  ) {
    return {
      async get(key) {
        return new Promise((resolve, reject) => {
          chrome.storage.sync.get([key], (result) => {
            if (chrome.runtime.lastError) {
              reject(new Error(chrome.runtime.lastError.message));
            } else {
              resolve(result[key] ?? null);
            }
          });
        });
      },
      async set(key, value) {
        return new Promise((resolve, reject) => {
          chrome.storage.sync.set({ [key]: value }, () => {
            if (chrome.runtime.lastError) {
              reject(new Error(chrome.runtime.lastError.message));
            } else {
              resolve();
            }
          });
        });
      },
    };
  }

  // Plain browser context (popup / options page served from file)
  if (typeof localStorage !== 'undefined') {
    return {
      async get(key) {
        try {
          const raw = localStorage.getItem(key);
          return raw !== null ? JSON.parse(raw) : null;
        } catch {
          return null;
        }
      },
      async set(key, value) {
        localStorage.setItem(key, JSON.stringify(value));
      },
    };
  }

  // Node.js / test environment — pure in-memory
  const store = new Map();
  return {
    async get(key) {
      return store.get(key) ?? null;
    },
    async set(key, value) {
      store.set(key, value);
    },
  };
}

// ─── Settings Class ────────────────────────────────────────────────────────────

/**
 * Manages user preferences for ChatGPT Ultimate Exporter Pro.
 *
 * Handles persistent storage, default merging, schema validation,
 * and programmatic change notification.
 *
 * @class Settings
 * @example
 * const settings = new Settings();
 * await settings.load();
 * console.log(settings.get('theme'));  // 'dark'
 * await settings.set('theme', 'light');
 */
export class Settings {
  /**
   * @param {StorageAdapter} [storageAdapter] - Optional custom storage adapter (useful for testing)
   */
  constructor(storageAdapter) {
    /** @type {ExporterSettings} */
    this._current = createDefaults();

    /** @type {boolean} */
    this._loaded = false;

    /** @type {Array<function(ExporterSettings, ExporterSettings): void>} */
    this._listeners = [];

    /** @type {StorageAdapter} */
    this._storage = storageAdapter ?? detectStorageAdapter();
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  /**
   * Loads settings from persistent storage and deep-merges them with defaults.
   * Unknown or invalid keys in stored settings are silently ignored.
   * Safe to call multiple times — subsequent calls refresh from storage.
   *
   * @returns {Promise<ExporterSettings>} The fully merged, validated settings object
   * @example
   * const settings = new Settings();
   * const s = await settings.load();
   * console.log(s.exportFormat); // 'html'
   */
  async load() {
    log.debug('load', 'Loading settings from storage');
    try {
      const stored = await this._storage.get(SETTINGS_KEY);
      const defaults = createDefaults();

      if (stored && typeof stored === 'object') {
        // Merge: defaults ← stored (only known, valid keys)
        const merged = { ...defaults };
        for (const [key, value] of Object.entries(stored)) {
          if (key in SCHEMA) {
            const errors = this._validateField(key, value);
            if (errors.length === 0) {
              merged[key] = value;
            } else {
              log.warn('load', `Ignoring invalid stored value for '${key}': ${errors.join('; ')}`);
            }
          }
        }
        this._current = merged;
      } else {
        this._current = defaults;
      }

      this._loaded = true;
      log.info('load', 'Settings loaded successfully', { keys: Object.keys(this._current).length });
      return { ...this._current };
    } catch (err) {
      log.error('load', 'Failed to load settings, using defaults', err);
      this._current = createDefaults();
      this._loaded = true;
      return { ...this._current };
    }
  }

  /**
   * Persists a partial settings object, merging it into the current settings.
   * All provided keys are validated before saving.
   *
   * @param {Partial<ExporterSettings>} partial - Settings to update
   * @returns {Promise<void>}
   * @throws {Error} If any provided key fails schema validation
   * @example
   * await settings.save({ theme: 'light', exportFormat: 'pdf' });
   */
  async save(partial) {
    if (!partial || typeof partial !== 'object' || Array.isArray(partial)) {
      throw new TypeError('save() requires a plain object');
    }

    log.debug('save', 'Saving partial settings', partial);
    this._ensureLoaded();

    const errors = this.validate(partial);
    if (errors.length > 0) {
      throw new Error(`Settings validation failed:\n  ${errors.join('\n  ')}`);
    }

    const previous = { ...this._current };
    this._current = { ...this._current, ...partial };

    try {
      await this._storage.set(SETTINGS_KEY, this._current);
      log.info('save', 'Settings saved', { keys: Object.keys(partial) });
      this._notifyListeners(this._current, previous);
    } catch (err) {
      // Roll back in-memory state on storage failure
      this._current = previous;
      log.error('save', 'Failed to persist settings', err);
      throw err;
    }
  }

  /**
   * Resets all settings to their default values and persists the reset.
   *
   * @returns {Promise<ExporterSettings>} The default settings object
   * @example
   * const defaults = await settings.reset();
   */
  async reset() {
    log.info('reset', 'Resetting settings to defaults');
    const previous = { ...this._current };
    const defaults = createDefaults();
    this._current = defaults;
    this._loaded = true;

    try {
      await this._storage.set(SETTINGS_KEY, defaults);
      this._notifyListeners(defaults, previous);
      return { ...defaults };
    } catch (err) {
      this._current = previous;
      log.error('reset', 'Failed to persist reset', err);
      throw err;
    }
  }

  // ─── Accessors ─────────────────────────────────────────────────────────────

  /**
   * Returns the value of a single setting by key.
   *
   * @template {keyof ExporterSettings} K
   * @param {K} key - Setting key
   * @returns {ExporterSettings[K]} Current value
   * @throws {RangeError} If key does not exist in the settings schema
   * @example
   * const format = settings.get('exportFormat'); // 'html'
   */
  get(key) {
    this._ensureLoaded();
    if (!(key in SCHEMA)) {
      throw new RangeError(`Unknown settings key: '${key}'`);
    }
    return this._current[key];
  }

  /**
   * Updates a single setting and persists the change.
   *
   * @template {keyof ExporterSettings} K
   * @param {K}                  key   - Setting key
   * @param {ExporterSettings[K]} value - New value
   * @returns {Promise<void>}
   * @throws {RangeError} If key is unknown
   * @throws {Error}      If value fails schema validation
   * @example
   * await settings.set('theme', 'light');
   */
  async set(key, value) {
    if (!(key in SCHEMA)) {
      throw new RangeError(`Unknown settings key: '${key}'`);
    }
    await this.save({ [key]: value });
  }

  /**
   * Returns a snapshot of all current settings.
   * The returned object is a shallow copy — mutating it does not affect internal state.
   *
   * @returns {ExporterSettings}
   */
  getAll() {
    this._ensureLoaded();
    return { ...this._current };
  }

  // ─── Validation ────────────────────────────────────────────────────────────

  /**
   * Validates a partial or full settings object against the schema.
   * Only provided keys are validated; missing keys are not required.
   *
   * @param {Partial<ExporterSettings>} settings - Object to validate
   * @returns {string[]} Array of human-readable error messages. Empty array = valid.
   * @example
   * const errors = settings.validate({ pdfQuality: 5 });
   * // ["pdfQuality: expected 1 (draft), 2 (standard), or 3 (high), got 5"]
   */
  validate(settings) {
    if (!settings || typeof settings !== 'object') {
      return ['Expected a plain settings object'];
    }

    const errors = [];
    for (const [key, value] of Object.entries(settings)) {
      if (!(key in SCHEMA)) {
        errors.push(`Unknown key: '${key}'`);
        continue;
      }
      const fieldErrors = this._validateField(key, value);
      errors.push(...fieldErrors.map((e) => `${key}: ${e}`));
    }

    return errors;
  }

  // ─── Change Observation ────────────────────────────────────────────────────

  /**
   * Registers a callback that fires whenever settings change (via save, set, or reset).
   *
   * @param {function(ExporterSettings, ExporterSettings): void} callback
   *   Called with (newSettings, previousSettings).
   * @returns {function(): void} Unsubscribe function
   * @example
   * const unsub = settings.onChange((next, prev) => {
   *   if (next.theme !== prev.theme) updateUI(next.theme);
   * });
   * // later:
   * unsub();
   */
  onChange(callback) {
    if (typeof callback !== 'function') {
      throw new TypeError('onChange callback must be a function');
    }
    this._listeners.push(callback);
    return () => {
      const idx = this._listeners.indexOf(callback);
      if (idx !== -1) {
        this._listeners.splice(idx, 1);
      }
    };
  }

  // ─── Private Helpers ───────────────────────────────────────────────────────

  /**
   * Validates a single field value against its schema rule.
   * @param {string} key
   * @param {*}      value
   * @returns {string[]} List of error messages for this field
   * @private
   */
  _validateField(key, value) {
    const rule = SCHEMA[key];
    const errors = [];

    // Type check (treat 'int'/'float' as 'number')
    const expectedType = rule.type;
    // eslint-disable-next-line valid-typeof
    if (typeof value !== expectedType) {
      errors.push(`expected ${rule.description}, got ${typeof value}`);
      return errors; // Can't run further checks without correct type
    }

    // Enum check
    if (rule.enum && !rule.enum.includes(value)) {
      errors.push(`expected ${rule.description}, got ${JSON.stringify(value)}`);
    }

    // Integer check
    if (rule.integer && !Number.isInteger(value)) {
      errors.push(`expected an integer, got ${value}`);
    }

    // NaN / Infinity check for numbers
    if (expectedType === 'number' && (!Number.isFinite(value))) {
      errors.push(`expected a finite number, got ${value}`);
    }

    // Range checks
    if (rule.min !== undefined && value < rule.min) {
      errors.push(`minimum value is ${rule.min}, got ${value}`);
    }
    if (rule.max !== undefined && value > rule.max) {
      errors.push(`maximum value is ${rule.max}, got ${value}`);
    }

    // Pattern check
    if (rule.pattern && !rule.pattern.test(value)) {
      errors.push(`must match pattern ${rule.pattern}, got ${JSON.stringify(value)}`);
    }

    return errors;
  }

  /**
   * Asserts that settings have been loaded at least once.
   * Logs a warning but does not throw — consumers can call methods before load()
   * and will receive default values.
   * @private
   */
  _ensureLoaded() {
    if (!this._loaded) {
      log.warn(
        '_ensureLoaded',
        'Settings accessed before load() was called. Using defaults. ' +
        'Call await settings.load() at startup.',
      );
      this._loaded = true; // Suppress repeated warnings
    }
  }

  /**
   * Invokes all registered change listeners with new and previous settings.
   * Listener exceptions are caught and logged but do not interrupt notification.
   * @param {ExporterSettings} next
   * @param {ExporterSettings} prev
   * @private
   */
  _notifyListeners(next, prev) {
    for (const listener of this._listeners) {
      try {
        listener({ ...next }, { ...prev });
      } catch (err) {
        log.error('_notifyListeners', 'Change listener threw an exception', err);
      }
    }
  }
}

// ─── Module Exports ────────────────────────────────────────────────────────────

/**
 * Default singleton Settings instance.
 * Call `await defaultSettings.load()` once at application startup.
 * @type {Settings}
 */
const defaultSettings = new Settings();

export default defaultSettings;

// ─── Browser Global Registration ───────────────────────────────────────────────
if (typeof window !== 'undefined') {
  try {
    window.Settings = Settings;
    window.__exporterSettings = defaultSettings;
  } catch {
    // Silently ignore sandboxed contexts
  }
}
