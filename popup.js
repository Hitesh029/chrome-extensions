/**
 * @fileoverview popup.js — Main popup UI controller for ChatGPT Ultimate Exporter Pro.
 *
 * Responsibilities:
 *  - Theme management (dark/light toggle, persist to chrome.storage)
 *  - Format selection (6 formats, persist selection)
 *  - Export / Cancel / Resume lifecycle
 *  - Progress updates from background service worker
 *  - Log console with colour-coded entries
 *  - Settings panel: load & save via GET_SETTINGS / SAVE_SETTINGS messages
 *  - Status bar reflecting ChatGPT page state
 *  - Panel navigation (Export | Settings | About)
 *  - Export-complete notification with download link
 *  - Error state with retry option
 *
 * Message types used:
 *  START_EXPORT, CANCEL_EXPORT, RESUME_EXPORT (→ background)
 *  GET_SETTINGS, SAVE_SETTINGS               (→ background)
 *  PROGRESS_UPDATE, EXPORT_COMPLETE,
 *  EXPORT_ERROR, LOG_MESSAGE                 (← background)
 *
 * @module popup
 */

'use strict';

/* ═══════════════════════════════════════════════════════════════════════════
   §1  CONSTANTS & ENUMS
   ═══════════════════════════════════════════════════════════════════════════ */

/** Chrome storage key prefix shared across the extension. */
const STORAGE_PREFIX = 'chatgpt_exporter_';

/** Keys written / read from chrome.storage.local */
const StorageKey = Object.freeze({
  THEME: `${STORAGE_PREFIX}theme`,
  FORMAT: `${STORAGE_PREFIX}format`,
  SETTINGS: `${STORAGE_PREFIX}settings`,
  EXPORT_STATE: `${STORAGE_PREFIX}export_state`,
});

/** Export state machine values */
const ExportState = Object.freeze({
  IDLE: 'IDLE',
  RUNNING: 'RUNNING',
  PAUSED: 'PAUSED',
  COMPLETE: 'COMPLETE',
  ERROR: 'ERROR',
});

/** Inbound message types from background */
const InboundMsg = Object.freeze({
  PROGRESS_UPDATE: 'PROGRESS_UPDATE',
  EXPORT_COMPLETE: 'EXPORT_COMPLETE',
  EXPORT_ERROR: 'EXPORT_ERROR',
  LOG_MESSAGE: 'LOG_MESSAGE',
});

/** Outbound message types to background */
const OutboundMsg = Object.freeze({
  START_EXPORT: 'START_EXPORT',
  CANCEL_EXPORT: 'CANCEL_EXPORT',
  RESUME_EXPORT: 'RESUME_EXPORT',
  GET_SETTINGS: 'GET_SETTINGS',
  SAVE_SETTINGS: 'SAVE_SETTINGS',
});

/** Log level names to CSS colour classes */
const LOG_LEVEL_CLASS = Object.freeze({
  DEBUG: 'log-debug',
  INFO: 'log-info',
  WARN: 'log-warn',
  ERROR: 'log-error',
  SUCCESS: 'log-success',
});

/** Supported export formats with display metadata */
const FORMATS = Object.freeze([
  {
    id: 'html',
    label: 'HTML',
    description: 'Styled web page',
    icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
             <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
             <polyline points="14 2 14 8 20 8"/>
             <line x1="9" y1="13" x2="15" y2="13"/>
             <line x1="9" y1="17" x2="13" y2="17"/>
           </svg>`,
  },
  {
    id: 'pdf',
    label: 'PDF',
    description: 'Portable document',
    icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
             <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
             <polyline points="14 2 14 8 20 8"/>
             <path d="M9 15v-2h1.5a1 1 0 0 1 0 2H9z"/>
             <path d="M9 13h1.5a1.5 1.5 0 0 1 0 3H9v-3z"/>
           </svg>`,
  },
  {
    id: 'docx',
    label: 'DOCX',
    description: 'Microsoft Word',
    icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
             <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
             <polyline points="14 2 14 8 20 8"/>
             <path d="M8 12h8M8 16h5"/>
           </svg>`,
  },
]);

/** ChatGPT hostnames the extension targets */
const CHATGPT_HOSTS = Object.freeze(['chat.openai.com', 'chatgpt.com']);

/** Maximum log entries kept in the console panel */
const MAX_LOG_ENTRIES = 200;

/** Notification auto-dismiss delay in milliseconds */
const NOTIFICATION_DURATION_MS = 4000;

/* ═══════════════════════════════════════════════════════════════════════════
   §2  POPUP CONTROLLER CLASS
   ═══════════════════════════════════════════════════════════════════════════ */

/**
 * PopupController orchestrates the entire popup UI.
 * Instantiated once on DOMContentLoaded and drives all user interaction.
 */
class PopupController {
  /** @type {string} Currently selected export format id */
  #selectedFormat = 'html';

  /** @type {string} Current export state (ExportState enum) */
  #currentState = ExportState.IDLE;

  /** @type {string} Current theme ('light' | 'dark') */
  #theme = 'dark';

  /** @type {chrome.tabs.Tab|null} Active tab reference */
  #activeTab = null;

  /** @type {boolean} Whether the active tab is a ChatGPT page */
  #isChatGPT = false;

  /** @type {boolean} Whether a conversation is detected on the page */
  #hasConversation = false;

  /** @type {Object|null} Cached settings object */
  #settings = null;

  /** @type {number} Log entry counter for unique keys */
  #logCounter = 0;

  /** @type {string|null} Last download URL for completed export */
  #lastDownloadUrl = null;

  /** @type {string|null} Last download filename */
  #lastFilename = null;

  /** @type {number|null} Shimmer animation interval id */
  #shimmerInterval = null;

  /** @type {number|undefined} Toast auto-dismiss timer */
  _toastTimer;

  /** @type {Function|undefined} Stored onMessage handler reference */
  _onMessageHandler;

  constructor() {
    this.elements = {};
  }

  /* ─────────────────────────────────────────────────────────────────────────
     §2.1  Initialisation
     ───────────────────────────────────────────────────────────────────────── */

  /**
   * Bootstrap the popup: query active tab, load persisted state, bind events,
   * attach message listener, and render initial UI.
   * @returns {Promise<void>}
   */
  async init() {
    this.#cacheElements();
    await this.#loadPersistedState();
    this.#renderFormatCards();
    this.#bindEventListeners();
    this.#attachMessageListener();
    await this.#detectTabStatus();
    await this.#loadSettings();
    this.#applyTheme(this.#theme);
    this.setExportState(this.#currentState);
    this.#navigateToPanel('export');
    this.#setVersionText();
  }

  /**
   * Cache all DOM element references into this.elements for fast access.
   * @private
   */
  #cacheElements() {
    const q = (sel) => document.querySelector(sel);

    this.elements = {
      // Root
      root: document.documentElement,
      body: document.body,

      // Theme
      themeToggle: q('#btn-theme-toggle'),
      themeIcon: q('#btn-theme-toggle .icon-sun'),

      // Nav tabs
      navExport: q('#nav-export'),
      navSettings: q('#nav-settings'),
      navAbout: q('#nav-about'),

      // Panels
      panelExport: q('#main-panel'),
      panelSettings: q('#settings-panel'),
      panelAbout: q('#about-panel'),

      // Status bar
      statusBar: q('#status-bar'),
      statusIcon: q('#status-badge'),
      statusText: q('#status-text'),

      // Format grid
      formatGrid: q('#format-grid'),

      // Export controls
      btnExport: q('#btn-export'),
      btnCancel: q('#btn-cancel'),
      btnResume: q('#btn-resume'),
      btnRetry: q('#btn-retry'),

      // Progress section
      progressSection: q('#progress-section'),
      progressFill: q('#progress-bar'),
      progressPct: q('#progress-text'),
      progressMsgCount: q('#progress-messages'),
      progressSpeed: q('#progress-speed'),
      progressEtr: q('#progress-etr'),

      // Log console
      logToggle: q('#log-header'),
      logConsole: q('#log-console'),
      logEntries: q('#log-console'),
      btnClearLog: q('#btn-clear-log'),

      // Notification toast
      toast: q('#toast'),
      toastIcon: q('#toast-icon'),
      toastMessage: q('#toast-message'),

      // Download banner
      downloadBanner: q('#download-banner'),
      downloadLink: q('#download-link'),
      btnDownload: q('#btn-download'),

      // Settings form
      settingsForm: q('#settings-grid'),
      settingIncludeImages: q('#set-embed-images'),
      settingIncludeCode: q('#set-syntax-highlighting'),
      settingIncludeTimestamps: q('#set-include-timestamps'),
      settingIncludeMetadata: q('#set-include-metadata'),
      settingScrollDelay: q('#set-scroll-speed'),
      settingChunkSize: q('#set-chunk-size'),
      settingMaxRetries: q('#set-max-retries'),
      settingOutputFilename: q('#set-filename-template'),
      settingDateFormat: q('#set-date-format'),
      settingPdfScale: q('#set-pdf-quality'),
      settingMarkdownFlavor: q('#set-markdown-flavor'),
      settingLogLevel: q('#set-log-level'),
      btnSaveSettings: q('#btn-save-settings'),
      btnResetSettings: q('#btn-reset-settings'),

      // Version text
      versionText: q('.version-badge'),
    };
  }

  /**
   * Load previously persisted theme, format and export state from storage.
   * @returns {Promise<void>}
   * @private
   */
  async #loadPersistedState() {
    const data = await chrome.storage.local.get([
      StorageKey.THEME,
      StorageKey.FORMAT,
      StorageKey.EXPORT_STATE,
    ]);

    this.#theme = data[StorageKey.THEME] ?? 'dark';
    this.#selectedFormat = data[StorageKey.FORMAT] ?? 'html';

    const savedState = data[StorageKey.EXPORT_STATE];
    if (savedState === ExportState.RUNNING || savedState === ExportState.PAUSED) {
      this.#currentState = savedState;
    } else {
      this.#currentState = ExportState.IDLE;
    }
  }

  /**
   * Populate the extension version from the manifest.
   * @private
   */
  #setVersionText() {
    const el = this.elements.versionText;
    if (!el) { return; }
    try {
      const manifest = chrome.runtime.getManifest();
      el.textContent = `v${manifest.version}`;
    } catch {
      el.textContent = 'v1.0.0';
    }
  }

  /* ─────────────────────────────────────────────────────────────────────────
     §2.2  Tab Detection
     ───────────────────────────────────────────────────────────────────────── */

  /**
   * Query the active tab and determine whether it is a ChatGPT conversation.
   * Updates #isChatGPT, #hasConversation, #activeTab, and the status bar.
   * @returns {Promise<void>}
   * @private
   */
  async #detectTabStatus() {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      this.#activeTab = tab ?? null;

      if (!tab?.url) {
        this.setStatusBar('not-chatgpt');
        return;
      }

      let url;
      try {
        url = new URL(tab.url);
      } catch {
        this.setStatusBar('not-chatgpt');
        return;
      }

      this.#isChatGPT = CHATGPT_HOSTS.includes(url.hostname);

      if (!this.#isChatGPT) {
        this.setStatusBar('not-chatgpt');
        return;
      }

      // Try probing the content script
      try {
        const response = await chrome.tabs.sendMessage(tab.id, { type: 'PING' });
        this.#hasConversation = response?.hasConversation ?? false;
        this.setStatusBar(this.#hasConversation ? 'ready' : 'no-conversation');
      } catch {
        // Content script not injected yet — attempt injection
        await this.#injectContentScript(tab.id);
        this.#hasConversation = true;
        this.setStatusBar('ready');
      }
    } catch (err) {
      console.error('[Popup] detectTabStatus error:', err);
      this.setStatusBar('not-chatgpt');
    }
  }

  /**
   * Programmatically inject the content script if it is not already present.
   * @param {number} tabId
   * @returns {Promise<void>}
   * @private
   */
  async #injectContentScript(tabId) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['content.js'],
      });
    } catch (err) {
      console.warn('[Popup] Could not inject content script:', err.message);
    }
  }

  /* ─────────────────────────────────────────────────────────────────────────
     §2.3  Event Binding
     ───────────────────────────────────────────────────────────────────────── */

  /**
   * Attach all DOM event listeners.
   * @private
   */
  #bindEventListeners() {
    const el = this.elements;

    // Theme toggle
    el.themeToggle?.addEventListener('click', () => this.#handleThemeToggle());

    // Nav tabs
    el.navExport?.addEventListener('click', () => this.#navigateToPanel('export'));
    el.navSettings?.addEventListener('click', () => this.#navigateToPanel('settings'));
    el.navAbout?.addEventListener('click', () => this.#navigateToPanel('about'));

    // Export buttons
    el.btnExport?.addEventListener('click', () => this.#handleExport());
    el.btnCancel?.addEventListener('click', () => this.#handleCancel());
    el.btnResume?.addEventListener('click', () => this.#handleResume());
    el.btnRetry?.addEventListener('click', () => this.#handleRetry());

    // Log console
    el.logToggle?.addEventListener('click', () => this.#toggleLogConsole());
    el.btnClearLog?.addEventListener('click', () => this.#clearLog());

    // Download banner
    el.btnDownload?.addEventListener('click', () => this.#handleDownload());

    // Settings form
    el.settingsForm?.addEventListener('submit', (e) => {
      e.preventDefault();
      this.#handleSaveSettings();
    });
    el.btnSaveSettings?.addEventListener('click', () => this.#handleSaveSettings());
    el.btnResetSettings?.addEventListener('click', () => this.#handleResetSettings());
  }

  /* ─────────────────────────────────────────────────────────────────────────
     §2.4  Message Listener
     ───────────────────────────────────────────────────────────────────────── */

  /**
   * Attach the chrome.runtime.onMessage listener that handles background popup
   * messages. Stores the handler reference for potential cleanup.
   * @private
   */
  #attachMessageListener() {
    this._onMessageHandler = (message, _sender, sendResponse) => {
      if (!message?.type) { return; }

      switch (message.type) {
        case InboundMsg.PROGRESS_UPDATE:
          this.#handleProgressUpdate(message.payload);
          break;
        case InboundMsg.EXPORT_COMPLETE:
          this.#handleExportComplete(message.payload);
          break;
        case InboundMsg.EXPORT_ERROR:
          this.#handleExportError(message.payload);
          break;
        case InboundMsg.LOG_MESSAGE:
          this.appendLog(
            message.payload?.level ?? 'INFO',
            message.payload?.message ?? '',
            message.payload?.timestamp ?? Date.now(),
          );
          break;
        default:
          break;
      }

      sendResponse?.({ received: true });
      return true;
    };

    chrome.runtime.onMessage.addListener(this._onMessageHandler);
  }

  /* ─────────────────────────────────────────────────────────────────────────
     §2.5  Theme
     ───────────────────────────────────────────────────────────────────────── */

  /**
   * Toggle between dark and light themes.
   * @private
   */
  #handleThemeToggle() {
    this.#theme = this.#theme === 'dark' ? 'light' : 'dark';
    this.#applyTheme(this.#theme);
    chrome.storage.local.set({ [StorageKey.THEME]: this.#theme });
  }

  /**
   * Apply a theme to the document by setting the data-theme attribute.
   * @param {'dark'|'light'} theme
   * @private
   */
  #applyTheme(theme) {
    if (theme === 'dark') {
      document.body.classList.remove('light');
      document.body.classList.add('dark');
      this.elements.themeToggle?.setAttribute('title', 'Switch to light mode');
    } else {
      document.body.classList.remove('dark');
      document.body.classList.add('light');
      this.elements.themeToggle?.setAttribute('title', 'Switch to dark mode');
    }
  }

  /* ─────────────────────────────────────────────────────────────────────────
     §2.6  Panel Navigation
     ───────────────────────────────────────────────────────────────────────── */

  /**
   * Switch the visible content panel and highlight the corresponding nav tab.
   * @param {'export'|'settings'|'about'} panelName
   * @private
   */
  #navigateToPanel(panelName) {
    const panelMap = {
      export: { panel: this.elements.panelExport, nav: this.elements.navExport },
      settings: { panel: this.elements.panelSettings, nav: this.elements.navSettings },
      about: { panel: this.elements.panelAbout, nav: this.elements.navAbout },
    };

    for (const [key, { panel, nav }] of Object.entries(panelMap)) {
      const isActive = key === panelName;
      if (panel) {
        if (isActive) {
          panel.removeAttribute('hidden');
        } else {
          panel.setAttribute('hidden', '');
        }
        panel.classList.toggle('active', isActive);
      }
      nav?.classList.toggle('active', isActive);
      nav?.setAttribute('aria-selected', String(isActive));
    }
  }

  /* ─────────────────────────────────────────────────────────────────────────
     §2.7  Format Cards
     ───────────────────────────────────────────────────────────────────────── */

  /**
   * Dynamically render the format selection grid from the FORMATS constant.
   * @private
   */
  #renderFormatCards() {
    const grid = this.elements.formatGrid;
    if (!grid) { return; }

    grid.innerHTML = '';

    for (const fmt of FORMATS) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'format-card';
      card.dataset.format = fmt.id;
      card.setAttribute('role', 'radio');
      card.setAttribute('aria-label', `Export as ${fmt.label}`);
      card.setAttribute('aria-checked', 'false');

      card.innerHTML = `
        <span class="format-icon">${fmt.icon}</span>
        <span class="format-label">${fmt.label}</span>
        <span class="format-desc">${fmt.description}</span>
      `;

      card.addEventListener('click', () => this.#selectFormat(fmt.id));
      grid.appendChild(card);
    }

    this.#highlightFormatCard(this.#selectedFormat);
  }

  /**
   * Select a format, persist it, and update card highlight.
   * @param {string} formatId
   * @private
   */
  #selectFormat(formatId) {
    if (!FORMATS.some((f) => f.id === formatId)) { return; }
    this.#selectedFormat = formatId;
    this.#highlightFormatCard(formatId);
    chrome.storage.local.set({ [StorageKey.FORMAT]: formatId });
  }

  /**
   * Add 'selected' class to the chosen card and remove from all others.
   * @param {string} formatId
   * @private
   */
  #highlightFormatCard(formatId) {
    const cards = this.elements.formatGrid?.querySelectorAll('.format-card');
    if (!cards) { return; }

    for (const card of cards) {
      const isSelected = card.dataset.format === formatId;
      card.classList.toggle('selected', isSelected);
      card.setAttribute('aria-checked', String(isSelected));
    }
  }

  /* ─────────────────────────────────────────────────────────────────────────
     §2.8  Export Lifecycle Handlers
     ───────────────────────────────────────────────────────────────────────── */

  /**
   * Handle the Export button click.
   * Validates preconditions, sends START_EXPORT to background.
   * @returns {Promise<void>}
   * @private
   */
  async #handleExport() {
    if (!this.#isChatGPT) {
      this.showNotification('error', 'Please navigate to a ChatGPT conversation first.');
      return;
    }

    if (!this.#activeTab) {
      this.showNotification('error', 'No active tab detected.');
      return;
    }

    if (this.#currentState === ExportState.RUNNING) {
      this.showNotification('warn', 'An export is already in progress.');
      return;
    }

    this.appendLog('INFO', `Starting export as ${this.#selectedFormat.toUpperCase()}...`);
    this.setExportState(ExportState.RUNNING);
    this.updateProgressBar(0);
    this.#hideDownloadBanner();

    try {
      const response = await chrome.runtime.sendMessage({
        type: OutboundMsg.START_EXPORT,
        payload: {
          format: this.#selectedFormat,
          tabId: this.#activeTab.id,
          settings: this.#settings ?? {},
        },
      });

      if (response?.error) {
        this.#handleExportError({ message: response.error });
      }
    } catch (err) {
      this.#handleExportError({ message: err.message ?? 'Failed to start export.' });
    }
  }

  /**
   * Handle the Cancel button click — sends CANCEL_EXPORT to background.
   * @returns {Promise<void>}
   * @private
   */
  async #handleCancel() {
    this.appendLog('WARN', 'Export cancelled by user.');
    this.setExportState(ExportState.IDLE);
    this.#stopShimmer();

    try {
      await chrome.runtime.sendMessage({ type: OutboundMsg.CANCEL_EXPORT });
    } catch (err) {
      console.warn('[Popup] CANCEL_EXPORT send failed:', err.message);
    }

    this.showNotification('info', 'Export cancelled.');
    this.updateProgressBar(0);
  }

  /**
   * Handle the Resume button click — sends RESUME_EXPORT to background.
   * @returns {Promise<void>}
   * @private
   */
  async #handleResume() {
    if (this.#currentState !== ExportState.PAUSED) { return; }

    this.appendLog('INFO', 'Resuming export...');
    this.setExportState(ExportState.RUNNING);

    try {
      const response = await chrome.runtime.sendMessage({
        type: OutboundMsg.RESUME_EXPORT,
        payload: { tabId: this.#activeTab?.id },
      });

      if (response?.error) {
        this.#handleExportError({ message: response.error });
      }
    } catch (err) {
      this.#handleExportError({ message: err.message ?? 'Failed to resume export.' });
    }
  }

  /**
   * Handle the Retry button — transitions back to IDLE and starts a new export.
   * @private
   */
  #handleRetry() {
    this.setExportState(ExportState.IDLE);
    this.#handleExport();
  }

  /* ─────────────────────────────────────────────────────────────────────────
     §2.9  Background Message Handlers
     ───────────────────────────────────────────────────────────────────────── */

  /**
   * Handle PROGRESS_UPDATE from background.
   * @param {{ percentage: number, messagesScraped: number, totalMessages: number, speed: number, etr: number, phase: string }} payload
   * @private
   */
  #handleProgressUpdate(payload) {
    if (!payload) { return; }

    const {
      percentage = 0,
      messagesScraped = 0,
      totalMessages = 0,
      speed = 0,
      etr = 0,
      phase = '',
    } = payload;

    this.updateProgressBar(percentage);
    this.updateProgressStats({ messagesScraped, totalMessages, speed, etr, phase });

    if (this.#currentState !== ExportState.RUNNING) {
      this.setExportState(ExportState.RUNNING);
    }
  }

  /**
   * Handle EXPORT_COMPLETE from background.
   * @param {{ downloadUrl: string, filename: string, format: string, messageCount: number, duration: number }} payload
   * @private
   */
  #handleExportComplete(payload) {
    const {
      downloadUrl = '',
      filename = 'export',
      format = '',
      messageCount = 0,
      duration = 0,
    } = payload ?? {};

    this.#lastDownloadUrl = downloadUrl;
    this.#lastFilename = filename;

    this.updateProgressBar(100);
    this.setExportState(ExportState.COMPLETE);
    this.#stopShimmer();

    const durationStr = duration > 60
      ? `${Math.floor(duration / 60)}m ${duration % 60}s`
      : `${duration}s`;

    this.appendLog(
      'SUCCESS',
      `Export complete! ${messageCount} messages exported as ${format.toUpperCase()} in ${durationStr}.`,
    );

    this.showNotification('success', `Export complete — ${messageCount} messages saved.`);
    this.#showDownloadBanner(filename, downloadUrl);

    chrome.storage.local.set({ [StorageKey.EXPORT_STATE]: ExportState.IDLE });
  }

  /**
   * Handle EXPORT_ERROR from background.
   * @param {{ message: string, code?: string, recoverable?: boolean }} payload
   * @private
   */
  #handleExportError(payload) {
    const { message = 'Unknown export error.', recoverable = true } = payload ?? {};

    this.#stopShimmer();
    this.setExportState(ExportState.ERROR);
    this.appendLog('ERROR', `Export failed: ${message}`);
    this.showNotification('error', `Export failed: ${message}`);

    if (recoverable) {
      this.elements.btnRetry?.classList.remove('hidden');
    }

    chrome.storage.local.set({ [StorageKey.EXPORT_STATE]: ExportState.IDLE });
  }

  /* ─────────────────────────────────────────────────────────────────────────
     §2.10  Public UI Update Methods
     ───────────────────────────────────────────────────────────────────────── */

  /**
   * Animate the progress bar fill to a given percentage using CSS transitions.
   * @param {number} percentage - Value from 0 to 100.
   */
  updateProgressBar(percentage) {
    const clamped = Math.max(0, Math.min(100, percentage));
    const fill = this.elements.progressFill;
    const pct = this.elements.progressPct;

    if (fill) {
      fill.style.width = `${clamped}%`;
      fill.setAttribute('aria-valuenow', String(clamped));
    }

    if (pct) {
      pct.textContent = `${Math.round(clamped)}%`;
    }

    const showSection =
      this.#currentState === ExportState.RUNNING ||
      this.#currentState === ExportState.PAUSED;

    this.elements.progressSection?.classList.toggle('visible', showSection);
  }

  /**
   * Update the statistics row below the progress bar.
   * @param {{ messagesScraped: number, totalMessages: number, speed: number, etr: number, phase: string }} stats
   */
  updateProgressStats({
    messagesScraped = 0,
    totalMessages = 0,
    speed = 0,
    etr = 0,
    phase = '',
  } = {}) {
    const el = this.elements;

    if (el.progressMsgCount) {
      el.progressMsgCount.textContent = totalMessages > 0
        ? `${messagesScraped} / ${totalMessages} msgs`
        : `${messagesScraped} msgs`;
    }

    if (el.progressSpeed) {
      el.progressSpeed.textContent = speed > 0 ? `${speed.toFixed(1)} msg/s` : '-';
    }

    if (el.progressEtr) {
      let etrText = '-';
      if (etr > 0) {
        etrText = etr < 60
          ? `${Math.round(etr)}s`
          : `${Math.floor(etr / 60)}m ${Math.round(etr % 60)}s`;
      }
      el.progressEtr.textContent = phase ? `${etrText} (${phase})` : etrText;
    }
  }

  /**
   * Append a coloured entry to the log console.
   * Automatically trims oldest entries beyond MAX_LOG_ENTRIES.
   * @param {'DEBUG'|'INFO'|'WARN'|'ERROR'|'SUCCESS'} level
   * @param {string} message
   * @param {number} [timestamp] - Unix milliseconds; defaults to Date.now().
   */
  appendLog(level = 'INFO', message = '', timestamp = Date.now()) {
    const container = this.elements.logEntries;
    if (!container) { return; }

    this.#logCounter += 1;

    const entry = document.createElement('div');
    entry.className = `log-entry ${LOG_LEVEL_CLASS[level] ?? 'log-info'}`;
    entry.dataset.logId = String(this.#logCounter);

    const d = new Date(timestamp);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    const ms = String(d.getMilliseconds()).padStart(3, '0');

    entry.innerHTML = `
      <span class="log-time">${hh}:${mm}:${ss}.${ms}</span>
      <span class="log-level">[${level}]</span>
      <span class="log-msg">${this.#escapeHtml(message)}</span>
    `;

    container.appendChild(entry);

    // Trim excess entries from the top
    const all = container.querySelectorAll('.log-entry');
    if (all.length > MAX_LOG_ENTRIES) {
      const removeCount = all.length - MAX_LOG_ENTRIES;
      for (let i = 0; i < removeCount; i++) {
        all[i].remove();
      }
    }

    // Auto-scroll to newest entry
    container.scrollTop = container.scrollHeight;
  }

  /**
   * Transition the UI to the given export state.
   * Controls which action buttons are visible and progress section visibility.
   * @param {string} state - One of the ExportState enum values.
   */
  setExportState(state) {
    this.#currentState = state;
    const el = this.elements;

    const exportVisible =
      state === ExportState.IDLE ||
      state === ExportState.COMPLETE ||
      state === ExportState.ERROR;
    const cancelVisible = state === ExportState.RUNNING || state === ExportState.PAUSED;
    const resumeVisible = state === ExportState.PAUSED;
    const retryVisible = state === ExportState.ERROR;
    const progressVisible = state === ExportState.RUNNING || state === ExportState.PAUSED;

    const setVisible = (element, isVisible) => {
      if (!element) return;
      if (isVisible) element.removeAttribute('hidden');
      else element.setAttribute('hidden', '');
      element.classList.toggle('hidden', !isVisible);
    };

    setVisible(el.btnExport, exportVisible);
    setVisible(el.btnCancel, cancelVisible);
    setVisible(el.btnResume, resumeVisible);
    setVisible(el.btnRetry, retryVisible);
    el.progressSection?.classList.toggle('visible', progressVisible);

    // Disable format card clicks during active export
    const formatCards = el.formatGrid?.querySelectorAll('.format-card');
    formatCards?.forEach((c) => {
      c.disabled = state === ExportState.RUNNING || state === ExportState.PAUSED;
    });

    if (state === ExportState.RUNNING) {
      this.animateExportButton();
    } else {
      this.#stopShimmer();
    }

    // Sync status bar
    if (state === ExportState.RUNNING || state === ExportState.PAUSED) {
      this.setStatusBar('exporting');
    } else if (this.#isChatGPT) {
      this.setStatusBar(this.#hasConversation ? 'ready' : 'no-conversation');
    } else {
      this.setStatusBar('not-chatgpt');
    }

    chrome.storage.local.set({ [StorageKey.EXPORT_STATE]: state });
  }

  /**
   * Show a temporary toast notification that auto-dismisses.
   * @param {'success'|'info'|'warn'|'error'} type
   * @param {string} message
   */
  showNotification(type, message) {
    const { toast, toastMessage, toastIcon } = this.elements;
    if (!toast || !toastMessage) { return; }

    const iconMap = { success: '✓', info: 'ℹ', warn: '⚠', error: '✕' };

    toast.className = `toast toast--${type} visible`;
    if (toastIcon) { toastIcon.textContent = iconMap[type] ?? 'ℹ'; }
    toastMessage.textContent = message;

    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => {
      toast.classList.remove('visible');
      setTimeout(() => { toast.className = 'toast'; }, 300);
    }, NOTIFICATION_DURATION_MS);
  }

  /**
   * Update the status bar to reflect the current page and conversation state.
   * @param {'ready'|'not-chatgpt'|'no-conversation'|'exporting'} status
   */
  setStatusBar(status) {
    const el = this.elements;
    if (!el.statusBar) { return; }

    const configs = {
      ready: {
        cls: 'status--ready',
        icon: '●',
        text: 'ChatGPT conversation detected — ready to export',
      },
      'not-chatgpt': {
        cls: 'status--inactive',
        icon: '○',
        text: 'Navigate to a ChatGPT conversation to export',
      },
      'no-conversation': {
        cls: 'status--warn',
        icon: '◌',
        text: 'ChatGPT loaded — open a conversation first',
      },
      exporting: {
        cls: 'status--active',
        icon: '◉',
        text: 'Export in progress...',
      },
    };

    const cfg = configs[status] ?? configs['not-chatgpt'];

    el.statusBar.className = `status-bar ${cfg.cls}`;
    if (el.statusIcon) { el.statusIcon.textContent = cfg.icon; }
    if (el.statusText) { el.statusText.textContent = cfg.text; }

    const exportDisabled = status === 'not-chatgpt' || status === 'no-conversation';
    if (el.btnExport) {
      el.btnExport.disabled = exportDisabled;
      el.btnExport.title = exportDisabled
        ? 'Navigate to ChatGPT to enable export'
        : 'Start export';
    }
  }

  /**
   * Apply a CSS shimmer animation class to the Export button while exporting.
   * Cycles the shimmer phase with setInterval for an animated "running" feel.
   */
  animateExportButton() {
    const btn = this.elements.btnExport;
    if (!btn) { return; }

    btn.classList.add('exporting');

    if (this.#shimmerInterval !== null) { return; }

    let phase = 0;
    this.#shimmerInterval = setInterval(() => {
      phase = (phase + 1) % 3;
      btn.dataset.shimmerPhase = String(phase);
    }, 700);
  }

  /**
   * Stop the shimmer animation on the Export button.
   * @private
   */
  #stopShimmer() {
    this.elements.btnExport?.classList.remove('exporting');

    if (this.#shimmerInterval !== null) {
      clearInterval(this.#shimmerInterval);
      this.#shimmerInterval = null;
    }
  }

  /* ─────────────────────────────────────────────────────────────────────────
     §2.11  Download Banner
     ───────────────────────────────────────────────────────────────────────── */

  /**
   * Show the download-complete banner with a link to the exported file.
   * @param {string} filename
   * @param {string} downloadUrl
   * @private
   */
  #showDownloadBanner(filename, downloadUrl) {
    const el = this.elements;
    if (!el.downloadBanner) { return; }

    if (el.downloadLink) {
      el.downloadLink.textContent = filename;
      el.downloadLink.href = downloadUrl || '#';
      el.downloadLink.title = `Download ${filename}`;
    }

    el.downloadBanner.removeAttribute('hidden');
    el.downloadBanner.classList.remove('hidden');
    el.downloadBanner.classList.add('visible');
  }

  /**
   * Hide the download banner.
   * @private
   */
  #hideDownloadBanner() {
    const { downloadBanner } = this.elements;
    if (!downloadBanner) { return; }
    downloadBanner.classList.remove('visible');
    downloadBanner.classList.add('hidden');
    downloadBanner.setAttribute('hidden', '');
  }

  /**
   * Handle the Download button click.
   * Triggers a chrome.downloads.download call if a URL is available.
   * @returns {Promise<void>}
   * @private
   */
  async #handleDownload() {
    if (!this.#lastDownloadUrl) {
      this.showNotification('error', 'No file available for download.');
      return;
    }

    try {
      await chrome.downloads.download({
        url: this.#lastDownloadUrl,
        filename: this.#lastFilename ?? 'chatgpt-export',
        saveAs: false,
      });
      this.showNotification('success', 'Download started!');
    } catch (err) {
      this.showNotification('error', `Download failed: ${err.message}`);
    }
  }

  /* ─────────────────────────────────────────────────────────────────────────
     §2.12  Log Console
     ───────────────────────────────────────────────────────────────────────── */

  /**
   * Toggle the log console panel open/closed.
   * @private
   */
  #toggleLogConsole() {
    const logConsole = this.elements.logConsole;
    const toggle = this.elements.logToggle;
    if (!logConsole) { return; }

    const isExpanded = !logConsole.classList.contains('collapsed');
    logConsole.classList.toggle('collapsed', isExpanded);
    toggle?.setAttribute('aria-expanded', String(!isExpanded));
    toggle?.classList.toggle('rotated', isExpanded);
  }

  /**
   * Clear all entries from the log console.
   * @private
   */
  #clearLog() {
    const container = this.elements.logEntries;
    if (container) { container.innerHTML = ''; }
    this.#logCounter = 0;
    this.appendLog('INFO', 'Log cleared.');
  }

  /* ─────────────────────────────────────────────────────────────────────────
     §2.13  Settings Panel
     ───────────────────────────────────────────────────────────────────────── */

  /**
   * Fetch settings from background via GET_SETTINGS message.
   * Falls back to defaults if background does not respond.
   * @returns {Promise<void>}
   * @private
   */
  async #loadSettings() {
    try {
      const response = await chrome.runtime.sendMessage({ type: OutboundMsg.GET_SETTINGS });
      const settings = response?.settings ?? this.#getDefaultSettings();
      this.#settings = settings;
      this.renderSettingsForm(settings);
    } catch {
      const defaults = this.#getDefaultSettings();
      this.#settings = defaults;
      this.renderSettingsForm(defaults);
    }
  }

  /**
   * Populate the settings form inputs from a settings object.
   * @param {Object} settings - The settings to render into the form.
   */
  renderSettingsForm(settings) {
    if (!settings) { return; }
    const el = this.elements;

    // Boolean checkboxes
    if (el.settingIncludeImages) { el.settingIncludeImages.checked = settings.includeImages ?? true; }
    if (el.settingIncludeCode) { el.settingIncludeCode.checked = settings.includeCode ?? true; }
    if (el.settingIncludeTimestamps) { el.settingIncludeTimestamps.checked = settings.includeTimestamps ?? true; }
    if (el.settingIncludeMetadata) { el.settingIncludeMetadata.checked = settings.includeMetadata ?? true; }

    // Numeric inputs
    if (el.settingScrollDelay) { el.settingScrollDelay.value = String(settings.scrollDelay ?? 300); }
    if (el.settingChunkSize) { el.settingChunkSize.value = String(settings.chunkSize ?? 50); }
    if (el.settingMaxRetries) { el.settingMaxRetries.value = String(settings.maxRetries ?? 3); }
    if (el.settingPdfScale) { el.settingPdfScale.value = String(settings.pdfScale ?? 2); }

    // Text inputs
    if (el.settingOutputFilename) { el.settingOutputFilename.value = settings.outputFilename ?? 'chatgpt-export'; }

    // Select inputs
    if (el.settingDateFormat) { el.settingDateFormat.value = settings.dateFormat ?? 'YYYY-MM-DD'; }
    if (el.settingMarkdownFlavor) { el.settingMarkdownFlavor.value = settings.markdownFlavor ?? 'gfm'; }
    if (el.settingLogLevel) { el.settingLogLevel.value = String(settings.logLevel ?? 1); }
  }

  /**
   * Read all settings form inputs and return a plain settings object.
   * @returns {Object} The collected settings.
   */
  collectSettingsForm() {
    const el = this.elements;

    return {
      includeImages: el.settingIncludeImages?.checked ?? true,
      includeCode: el.settingIncludeCode?.checked ?? true,
      includeTimestamps: el.settingIncludeTimestamps?.checked ?? true,
      includeMetadata: el.settingIncludeMetadata?.checked ?? true,
      scrollDelay: parseInt(el.settingScrollDelay?.value ?? '300', 10),
      chunkSize: parseInt(el.settingChunkSize?.value ?? '50', 10),
      maxRetries: parseInt(el.settingMaxRetries?.value ?? '3', 10),
      pdfScale: parseFloat(el.settingPdfScale?.value ?? '2'),
      outputFilename: el.settingOutputFilename?.value?.trim() ?? 'chatgpt-export',
      dateFormat: el.settingDateFormat?.value ?? 'YYYY-MM-DD',
      markdownFlavor: el.settingMarkdownFlavor?.value ?? 'gfm',
      logLevel: parseInt(el.settingLogLevel?.value ?? '1', 10),
    };
  }

  /**
   * Validate, collect, and persist settings via SAVE_SETTINGS message.
   * @returns {Promise<void>}
   * @private
   */
  async #handleSaveSettings() {
    const settings = this.collectSettingsForm();

    // Basic validation
    if (settings.scrollDelay < 0 || settings.scrollDelay > 5000) {
      this.showNotification('error', 'Scroll delay must be 0–5000 ms.');
      return;
    }

    if (settings.chunkSize < 1 || settings.chunkSize > 500) {
      this.showNotification('error', 'Chunk size must be 1–500.');
      return;
    }

    if (!settings.outputFilename) {
      this.showNotification('error', 'Output filename cannot be empty.');
      return;
    }

    this.#settings = settings;

    try {
      await chrome.runtime.sendMessage({
        type: OutboundMsg.SAVE_SETTINGS,
        payload: { settings },
      });

      await chrome.storage.local.set({ [StorageKey.SETTINGS]: settings });
      this.showNotification('success', 'Settings saved successfully.');
      this.appendLog('INFO', 'Settings updated and persisted.');
    } catch (err) {
      this.showNotification('error', `Failed to save settings: ${err.message}`);
      this.appendLog('ERROR', `Settings save failed: ${err.message}`);
    }
  }

  /**
   * Reset settings form to factory defaults (does not auto-save).
   * @returns {Promise<void>}
   * @private
   */
  async #handleResetSettings() {
    const defaults = this.#getDefaultSettings();
    this.renderSettingsForm(defaults);
    this.#settings = defaults;
    this.showNotification('info', 'Settings reset to defaults. Click Save to apply.');
    this.appendLog('INFO', 'Settings reset to factory defaults.');
  }

  /**
   * Return a complete default settings object.
   * @returns {Object}
   * @private
   */
  #getDefaultSettings() {
    return {
      includeImages: true,
      includeCode: true,
      includeTimestamps: true,
      includeMetadata: true,
      scrollDelay: 300,
      chunkSize: 50,
      maxRetries: 3,
      pdfScale: 2,
      outputFilename: 'chatgpt-export',
      dateFormat: 'YYYY-MM-DD',
      markdownFlavor: 'gfm',
      logLevel: 1,
    };
  }

  /* ─────────────────────────────────────────────────────────────────────────
     §2.14  Utilities
     ───────────────────────────────────────────────────────────────────────── */

  /**
   * Escape HTML special characters to prevent XSS in log messages.
   * @param {string} str
   * @returns {string}
   * @private
   */
  #escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
   §3  BOOTSTRAP
   ═══════════════════════════════════════════════════════════════════════════ */

/** @type {PopupController|null} Singleton instance — accessible via DevTools. */
let _controller = null;

document.addEventListener('DOMContentLoaded', async () => {
  _controller = new PopupController();

  try {
    await _controller.init();
  } catch (err) {
    console.error('[Popup] Fatal init error:', err);
    const errDiv = document.createElement('div');
    errDiv.style.cssText =
      'padding:16px;color:#f87171;font-family:monospace;font-size:12px;';
    errDiv.textContent = `Fatal error: ${err.message}`;
    document.body.prepend(errDiv);
  }
});

// Expose for DevTools debugging in non-production builds
if (typeof window !== 'undefined') {
  window.__exporterPopup = () => _controller;
}
