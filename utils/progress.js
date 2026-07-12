/**
 * @fileoverview Progress tracking utility for ChatGPT Ultimate Exporter Pro.
 * Provides EMA-smoothed speed estimation, checkpoint serialisation, and
 * an EventEmitter-style pub/sub API.
 *
 * @module utils/progress
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * EMA smoothing factor for speed calculations.
 * Lower values = smoother but slower to react; 0.3 is a practical sweet spot.
 * @constant {number}
 */
const EMA_ALPHA = 0.3;

/**
 * Number of updates between automatic checkpoint saves.
 * @constant {number}
 */
const CHECKPOINT_SAVE_INTERVAL = 10;

/**
 * Chrome storage key used to persist the checkpoint.
 * @constant {string}
 */
const STORAGE_KEY = 'chatgpt_exporter_export_state';

// ---------------------------------------------------------------------------
// Status enum
// ---------------------------------------------------------------------------

/**
 * Enumeration of all possible tracker states.
 * @readonly
 * @enum {string}
 */
export const Status = Object.freeze({
  IDLE:      'IDLE',
  RUNNING:   'RUNNING',
  PAUSED:    'PAUSED',
  COMPLETE:  'COMPLETE',
  CANCELLED: 'CANCELLED',
  ERROR:     'ERROR',
});

// ---------------------------------------------------------------------------
// Type definitions (JSDoc only — no runtime overhead)
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} Checkpoint
 * @property {number} current    - Items processed so far.
 * @property {number} total      - Total items in the job.
 * @property {number} startTime  - Unix ms timestamp when the job started.
 * @property {number} speed      - EMA-smoothed speed in items/second.
 * @property {Object} metadata   - Arbitrary caller-supplied metadata.
 */

/**
 * @typedef {Object} ProgressStats
 * @property {number} current     - Items processed.
 * @property {number} total       - Total items.
 * @property {number} percentage  - 0-100 completion percentage.
 * @property {number} elapsed     - Elapsed time in seconds.
 * @property {number} etr         - Estimated time remaining in seconds.
 * @property {number} speed       - EMA speed in items/second.
 * @property {Status} status      - Current tracker status.
 */

// ---------------------------------------------------------------------------
// ProgressTracker
// ---------------------------------------------------------------------------

/**
 * Tracks progress of a long-running export job.
 *
 * Features:
 * - EMA-smoothed speed and ETR calculation
 * - EventEmitter-style pub/sub (on, off, emit)
 * - Serialisable checkpoints with auto-save to chrome.storage.local
 * - Full state machine with IDLE to RUNNING to COMPLETE / CANCELLED / ERROR
 *
 * @example
 * const tracker = new ProgressTracker(200);
 * tracker.on('progress', stats => console.log(stats.percentage));
 * tracker.on('complete', stats => console.log('Done!', stats));
 * tracker.start();
 * for (let i = 1; i <= 200; i++) {
 *   await doWork(i);
 *   tracker.update(i, `Processing item ${i}`);
 * }
 * tracker.complete();
 */
export class ProgressTracker {
  // -------------------------------------------------------------------------
  // Private fields
  // -------------------------------------------------------------------------

  /** @type {number} Total items to process. */
  #total;

  /** @type {number} Items processed so far. */
  #current;

  /** @type {Status} Current state. */
  #status;

  /** @type {number} Unix ms timestamp captured by start(). */
  #startTime;

  /** @type {number|null} Unix ms timestamp of the last update() call. */
  #lastUpdateTime;

  /** @type {number} EMA-smoothed speed in items/second. */
  #emaSpeed;

  /** @type {number} Internal update counter used for checkpoint interval. */
  #updateCount;

  /** @type {Object} Caller-supplied metadata stored in checkpoints. */
  #metadata;

  /** @type {Map<string, Set<Function>>} Event to listener registry. */
  #listeners;

  // -------------------------------------------------------------------------
  // Constructor
  // -------------------------------------------------------------------------

  /**
   * Creates a new ProgressTracker instance.
   *
   * @param {number} total     - Total number of items to process (must be > 0).
   * @param {Object} [meta={}] - Optional metadata to embed in checkpoints.
   * @throws {RangeError} If total is not a positive finite number.
   */
  constructor(total, meta = {}) {
    if (!Number.isFinite(total) || total <= 0) {
      throw new RangeError(`ProgressTracker: total must be a positive number, got ${total}`);
    }

    this.#total          = total;
    this.#current        = 0;
    this.#status         = Status.IDLE;
    this.#startTime      = 0;
    this.#lastUpdateTime = null;
    this.#emaSpeed       = 0;
    this.#updateCount    = 0;
    this.#metadata       = { ...meta };
    this.#listeners      = new Map();
  }

  // -------------------------------------------------------------------------
  // Public lifecycle methods
  // -------------------------------------------------------------------------

  /**
   * Starts the tracker. Records the start time and transitions to RUNNING.
   * Safe to call multiple times — subsequent calls are no-ops unless the
   * tracker is in IDLE or PAUSED state.
   *
   * @returns {ProgressTracker} this for chaining.
   */
  start() {
    if (this.#status !== Status.IDLE && this.#status !== Status.PAUSED) {
      return this;
    }
    this.#startTime = this.#startTime || Date.now();
    this.#lastUpdateTime = Date.now();
    this.#status = Status.RUNNING;
    this.emit('progress', this.getStats());
    return this;
  }

  /**
   * Updates the current progress counter.
   *
   * Fires the 'progress' event with a ProgressStats object.
   * Every CHECKPOINT_SAVE_INTERVAL calls the checkpoint is persisted
   * to chrome.storage.local.
   *
   * @param {number} current   - Items processed so far (clamped to [0, total]).
   * @param {string} [message] - Optional human-readable status message.
   * @returns {ProgressTracker} this for chaining.
   */
  update(current, message = '') {
    if (this.#status !== Status.RUNNING) return this;

    const now        = Date.now();
    const clampedCur = Math.min(Math.max(0, current), this.#total);
    const delta      = clampedCur - this.#current;
    const dtSec      = this.#lastUpdateTime != null
      ? (now - this.#lastUpdateTime) / 1_000
      : null;

    this.#current        = clampedCur;
    this.#lastUpdateTime = now;

    // EMA speed update — only when time has actually elapsed and progress moved
    if (dtSec != null && dtSec > 0 && delta > 0) {
      const instantSpeed = delta / dtSec;
      this.#emaSpeed = this.#emaSpeed === 0
        ? instantSpeed
        : EMA_ALPHA * instantSpeed + (1 - EMA_ALPHA) * this.#emaSpeed;
    }

    this.#updateCount++;

    const stats = this.getStats();
    if (message) stats.message = message;
    this.emit('progress', stats);

    // Auto-save checkpoint
    if (this.#updateCount % CHECKPOINT_SAVE_INTERVAL === 0) {
      this.#persistCheckpoint();
    }

    return this;
  }

  /**
   * Marks the job as complete. Fires 'complete' event and clears storage.
   *
   * @returns {ProgressTracker} this for chaining.
   */
  complete() {
    if (this.#status === Status.COMPLETE) return this;
    this.#current = this.#total;
    this.#status  = Status.COMPLETE;
    this.emit('complete', this.getStats());
    this.#clearCheckpoint();
    return this;
  }

  /**
   * Cancels the job. Fires 'cancel' event and clears storage.
   *
   * @returns {ProgressTracker} this for chaining.
   */
  cancel() {
    if (this.#status === Status.CANCELLED) return this;
    this.#status = Status.CANCELLED;
    this.emit('cancel', this.getStats());
    this.#clearCheckpoint();
    return this;
  }

  /**
   * Marks the tracker as errored and fires the 'error' event.
   *
   * @param {Error|string} [err] - The error that caused the failure.
   * @returns {ProgressTracker} this for chaining.
   */
  error(err) {
    this.#status = Status.ERROR;
    const stats  = this.getStats();
    stats.error  = err instanceof Error ? err.message : String(err ?? 'Unknown error');
    this.emit('error', stats);
    return this;
  }

  /**
   * Restores the tracker from a previously saved checkpoint.
   * Transitions to PAUSED so the caller can call start() when ready.
   *
   * @param {Checkpoint} checkpoint - The checkpoint object returned by getCheckpoint().
   * @returns {ProgressTracker} this for chaining.
   * @throws {TypeError} If checkpoint is missing required fields.
   */
  resume(checkpoint) {
    if (!checkpoint || typeof checkpoint !== 'object') {
      throw new TypeError('ProgressTracker.resume: checkpoint must be a plain object');
    }

    const { current, total, startTime, speed, metadata } = checkpoint;

    if (!Number.isFinite(current) || !Number.isFinite(total) || !Number.isFinite(startTime)) {
      throw new TypeError(
        'ProgressTracker.resume: checkpoint fields current/total/startTime must be numbers'
      );
    }

    this.#total       = total;
    this.#current     = current;
    this.#startTime   = startTime;
    this.#emaSpeed    = Number.isFinite(speed) ? speed : 0;
    this.#metadata    = { ...(metadata ?? {}) };
    this.#status      = Status.PAUSED;
    this.#updateCount = 0;

    return this;
  }

  // -------------------------------------------------------------------------
  // Public query methods
  // -------------------------------------------------------------------------

  /**
   * Returns a serialisable checkpoint that can be passed to resume().
   *
   * @returns {Checkpoint}
   */
  getCheckpoint() {
    return {
      current:   this.#current,
      total:     this.#total,
      startTime: this.#startTime,
      speed:     this.#emaSpeed,
      metadata:  { ...this.#metadata },
    };
  }

  /**
   * Returns the estimated time remaining in seconds.
   * Uses EMA speed if available; falls back to a naive linear estimate.
   * Returns Infinity when speed is zero or the tracker has not started.
   *
   * @returns {number}
   */
  getEtr() {
    if (this.#status === Status.COMPLETE || this.#status === Status.CANCELLED) return 0;
    if (this.#emaSpeed <= 0) return Infinity;

    const remaining = this.#total - this.#current;
    return remaining / this.#emaSpeed;
  }

  /**
   * Returns the completion percentage as a number between 0 and 100.
   *
   * @returns {number}
   */
  getPercentage() {
    if (this.#total === 0) return 100;
    return Math.min(100, (this.#current / this.#total) * 100);
  }

  /**
   * Returns a full snapshot of the current tracking state.
   *
   * @returns {ProgressStats}
   */
  getStats() {
    const elapsedMs = this.#startTime > 0 ? Date.now() - this.#startTime : 0;

    return {
      current:    this.#current,
      total:      this.#total,
      percentage: this.getPercentage(),
      elapsed:    elapsedMs / 1_000,
      etr:        this.getEtr(),
      speed:      this.#emaSpeed,
      status:     this.#status,
    };
  }

  /**
   * Returns the current Status value.
   *
   * @returns {Status}
   */
  getStatus() {
    return this.#status;
  }

  /**
   * Returns the total item count set in the constructor (or overwritten by resume).
   *
   * @returns {number}
   */
  getTotal() {
    return this.#total;
  }

  /**
   * Returns the current processed item count.
   *
   * @returns {number}
   */
  getCurrent() {
    return this.#current;
  }

  /**
   * Merges additional key/value pairs into the tracker's metadata store.
   *
   * @param {Object} meta - Metadata to merge.
   * @returns {ProgressTracker} this for chaining.
   */
  setMetadata(meta) {
    Object.assign(this.#metadata, meta);
    return this;
  }

  /**
   * Returns a shallow copy of the tracker's metadata.
   *
   * @returns {Object}
   */
  getMetadata() {
    return { ...this.#metadata };
  }

  // -------------------------------------------------------------------------
  // EventEmitter-style pub/sub
  // -------------------------------------------------------------------------

  /**
   * Registers a listener for the given event.
   *
   * Supported events:
   *   'progress' - fired on every update() call.
   *   'complete' - fired once on complete().
   *   'cancel'   - fired once on cancel().
   *   'error'    - fired once on error().
   *
   * @param {string}   event    - Event name.
   * @param {Function} callback - Listener; receives a ProgressStats object.
   * @returns {ProgressTracker} this for chaining.
   * @throws {TypeError} If callback is not a function.
   */
  on(event, callback) {
    if (typeof callback !== 'function') {
      throw new TypeError(
        `ProgressTracker.on: callback must be a function, got ${typeof callback}`
      );
    }
    if (!this.#listeners.has(event)) {
      this.#listeners.set(event, new Set());
    }
    this.#listeners.get(event).add(callback);
    return this;
  }

  /**
   * Registers a one-time listener. The listener is automatically removed after
   * it fires once.
   *
   * @param {string}   event    - Event name.
   * @param {Function} callback - Listener function.
   * @returns {ProgressTracker} this for chaining.
   */
  once(event, callback) {
    const wrapper = (...args) => {
      callback(...args);
      this.off(event, wrapper);
    };
    return this.on(event, wrapper);
  }

  /**
   * Removes a previously registered listener.
   *
   * @param {string}   event    - Event name.
   * @param {Function} callback - The exact function reference passed to on().
   * @returns {ProgressTracker} this for chaining.
   */
  off(event, callback) {
    this.#listeners.get(event)?.delete(callback);
    return this;
  }

  /**
   * Fires all listeners registered for event, passing data as the sole argument.
   * Listener errors are caught and logged to avoid breaking the event chain.
   *
   * @param {string} event - Event name.
   * @param {*}      data  - Payload passed to each listener.
   * @returns {ProgressTracker} this for chaining.
   */
  emit(event, data) {
    const set = this.#listeners.get(event);
    if (!set || set.size === 0) return this;

    for (const cb of set) {
      try {
        cb(data);
      } catch (err) {
        console.error(`[ProgressTracker] Listener error on event "${event}":`, err);
      }
    }
    return this;
  }

  /**
   * Removes all listeners, optionally scoped to a single event.
   *
   * @param {string} [event] - If provided, only listeners for this event are removed.
   * @returns {ProgressTracker} this for chaining.
   */
  removeAllListeners(event) {
    if (event) {
      this.#listeners.delete(event);
    } else {
      this.#listeners.clear();
    }
    return this;
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  /**
   * Persists the current checkpoint to chrome.storage.local.
   * Silently skips if the chrome global is unavailable (e.g. unit tests).
   *
   * @private
   */
  #persistCheckpoint() {
    if (typeof chrome === 'undefined' || !chrome.storage?.local) return;

    const checkpoint = this.getCheckpoint();
    chrome.storage.local.set({ [STORAGE_KEY]: checkpoint }, () => {
      if (chrome.runtime?.lastError) {
        console.warn(
          '[ProgressTracker] Failed to persist checkpoint:',
          chrome.runtime.lastError.message
        );
      }
    });
  }

  /**
   * Removes the checkpoint from chrome.storage.local.
   *
   * @private
   */
  #clearCheckpoint() {
    if (typeof chrome === 'undefined' || !chrome.storage?.local) return;

    chrome.storage.local.remove(STORAGE_KEY, () => {
      if (chrome.runtime?.lastError) {
        console.warn(
          '[ProgressTracker] Failed to clear checkpoint:',
          chrome.runtime.lastError.message
        );
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Static factory helpers
// ---------------------------------------------------------------------------

/**
 * Attempts to load a saved checkpoint from chrome.storage.local and returns
 * a pre-resumed ProgressTracker ready to call start() on,
 * or null if no checkpoint was found.
 *
 * @async
 * @returns {Promise<ProgressTracker|null>}
 *
 * @example
 * const tracker = await ProgressTracker.fromStorage();
 * if (tracker) {
 *   tracker.on('progress', stats => updateUI(stats));
 *   tracker.start();
 * }
 */
ProgressTracker.fromStorage = async function fromStorage() {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return null;

  return new Promise((resolve) => {
    chrome.storage.local.get(STORAGE_KEY, (result) => {
      if (chrome.runtime?.lastError || !result[STORAGE_KEY]) {
        resolve(null);
        return;
      }

      const checkpoint = result[STORAGE_KEY];
      try {
        const tracker = new ProgressTracker(checkpoint.total, checkpoint.metadata);
        tracker.resume(checkpoint);
        resolve(tracker);
      } catch (err) {
        console.warn('[ProgressTracker] Stored checkpoint is corrupt, ignoring:', err);
        resolve(null);
      }
    });
  });
};

// ---------------------------------------------------------------------------
// Default export
// ---------------------------------------------------------------------------

export default ProgressTracker;
