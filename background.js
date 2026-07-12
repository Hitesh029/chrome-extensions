/**
 * @fileoverview ChatGPT Ultimate Exporter Pro — Background Service Worker (MV3)
 *
 * Responsibilities:
 *  - Message routing hub between popup and content scripts
 *  - Download management via chrome.downloads API
 *  - Dynamic script/CSS injection via chrome.scripting API
 *  - Active ChatGPT tab tracking and crash recovery
 *  - CORS image proxy (fetch → base64 data URI)
 *  - Persistent settings via chrome.storage.sync
 *
 * @module background
 */

'use strict';

// ─── Constants ───────────────────────────────────────────────────────────────

/** Chrome storage key prefix shared across all extension components. */
const STORAGE_PREFIX = 'chatgpt_exporter_';

/** Key used to persist the current export state. */
const EXPORT_STATE_KEY = `${STORAGE_PREFIX}export_state`;

/** Key used to persist user settings. */
const SETTINGS_KEY = `${STORAGE_PREFIX}settings`;

/** Supported ChatGPT hostnames for tab detection. */
const CHATGPT_HOSTNAMES = ['chatgpt.com', 'chat.openai.com'];

/** Default user settings applied when no stored settings are found. */
const DEFAULT_SETTINGS = {
  pdfQuality: 2,
  scrollSpeed: 300,
  imageQuality: 0.92,
  filenameTemplate: '{title}_{date}',
  autoSave: false,
  compression: true,
  syntaxHighlighting: true,
  embedImages: true,
  includeTimestamps: true,
  theme: 'dark',
};

// ─── Inbound message types ────────────────────────────────────────────────────

const MSG = Object.freeze({
  // popup → background → content
  START_EXPORT: 'START_EXPORT',
  CANCEL_EXPORT: 'CANCEL_EXPORT',
  RESUME_EXPORT: 'RESUME_EXPORT',
  GET_SETTINGS: 'GET_SETTINGS',
  SAVE_SETTINGS: 'SAVE_SETTINGS',

  // content → background → popup
  PROGRESS_UPDATE: 'PROGRESS_UPDATE',
  EXPORT_COMPLETE: 'EXPORT_COMPLETE',
  EXPORT_ERROR: 'EXPORT_ERROR',
  LOG_MESSAGE: 'LOG_MESSAGE',

  // background-only
  INJECT_SCRIPT: 'INJECT_SCRIPT',
  INJECT_CSS: 'INJECT_CSS',
  FETCH_IMAGE: 'FETCH_IMAGE',
});

// ─── Runtime State ────────────────────────────────────────────────────────────

/**
 * Tracks active download IDs keyed by tab ID.
 * @type {Map<number, number>}
 */
const activeDownloads = new Map();

/**
 * Tracks the most recently known popup port for push-style messaging.
 * @type {chrome.runtime.Port|null}
 */
let popupPort = null;

/**
 * Tracks the last known active ChatGPT tab ID.
 * @type {number|null}
 */
let activeChatGPTTabId = null;

// ─── Utility Helpers ─────────────────────────────────────────────────────────

/**
 * Returns a structured success response payload.
 * @param {*} data - The payload data.
 * @returns {{ success: true, data: * }}
 */
const ok = (data = null) => ({ success: true, data });

/**
 * Returns a structured error response payload.
 * @param {string} message - Human-readable error message.
 * @param {string} [code] - Optional machine-readable error code.
 * @returns {{ success: false, error: string, code: string|undefined }}
 */
const err = (message, code) => ({ success: false, error: message, code });

/**
 * Logs a background-level message with a timestamp prefix.
 * @param {'DEBUG'|'INFO'|'WARN'|'ERROR'} level - Log level.
 * @param {string} message - Log message text.
 * @param {...*} args - Additional context to log.
 */
function bgLog(level, message, ...args) {
  const ts = new Date().toISOString();
  const prefix = `[BG ${level} ${ts}]`;
  switch (level) {
    case 'ERROR': console.error(prefix, message, ...args); break;
    case 'WARN':  console.warn(prefix, message, ...args);  break;
    case 'DEBUG': console.debug(prefix, message, ...args); break;
    default:      console.log(prefix, message, ...args);
  }
}

// ─── Tab Management ───────────────────────────────────────────────────────────

/**
 * Determines whether a given URL belongs to ChatGPT.
 * @param {string} url - The URL to check.
 * @returns {boolean}
 */
function isChatGPTUrl(url) {
  try {
    const hostname = new URL(url).hostname;
    return CHATGPT_HOSTNAMES.some(h => hostname === h || hostname.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

/**
 * Queries Chrome for the currently active ChatGPT tab.
 * Prefers the most recently activated tab matching a ChatGPT hostname.
 * @returns {Promise<chrome.tabs.Tab|null>}
 */
async function findActiveChatGPTTab() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const active = tabs.find(t => t.url && isChatGPTUrl(t.url));
    if (active) {
      activeChatGPTTabId = active.id;
      return active;
    }

    // Fall back: any visible ChatGPT tab across all windows
    const allTabs = await chrome.tabs.query({});
    const chatTabs = allTabs.filter(t => t.url && isChatGPTUrl(t.url) && !t.discarded);
    if (chatTabs.length > 0) {
      activeChatGPTTabId = chatTabs[0].id;
      return chatTabs[0];
    }

    return null;
  } catch (error) {
    bgLog('ERROR', 'findActiveChatGPTTab failed', error);
    return null;
  }
}

/**
 * Sends a message to the content script on the active ChatGPT tab.
 * @param {object} message - Message object to send.
 * @returns {Promise<*>} The response from the content script.
 */
async function sendToContentScript(message) {
  const tab = await findActiveChatGPTTab();
  if (!tab?.id) {
    throw new Error('No active ChatGPT tab found. Please open ChatGPT first.');
  }
  return chrome.tabs.sendMessage(tab.id, message);
}

/**
 * Forwards a message to the popup via the persistent port, if connected.
 * Falls back gracefully if popup is closed.
 * @param {object} message - Message to forward.
 */
function forwardToPopup(message) {
  if (popupPort) {
    try {
      popupPort.postMessage(message);
    } catch (error) {
      bgLog('WARN', 'forwardToPopup: popup port disconnected', error.message);
      popupPort = null;
    }
  }
}

// ─── Settings Management ──────────────────────────────────────────────────────

/**
 * Retrieves settings from chrome.storage.sync, merging with defaults.
 * @returns {Promise<object>} The merged settings object.
 */
async function getSettings() {
  try {
    const result = await chrome.storage.sync.get(SETTINGS_KEY);
    return { ...DEFAULT_SETTINGS, ...(result[SETTINGS_KEY] ?? {}) };
  } catch (error) {
    bgLog('ERROR', 'getSettings failed', error);
    return { ...DEFAULT_SETTINGS };
  }
}

/**
 * Persists settings to chrome.storage.sync, merging with existing values.
 * @param {object} newSettings - Settings fields to update.
 * @returns {Promise<object>} The resulting merged settings object.
 */
async function saveSettings(newSettings) {
  try {
    const existing = await getSettings();
    const merged = { ...existing, ...newSettings };
    await chrome.storage.sync.set({ [SETTINGS_KEY]: merged });
    bgLog('INFO', 'Settings saved', merged);
    return merged;
  } catch (error) {
    bgLog('ERROR', 'saveSettings failed', error);
    throw error;
  }
}

// ─── Script / CSS Injection ───────────────────────────────────────────────────

/**
 * Injects a JavaScript file into the specified tab using chrome.scripting.
 * @param {number} tabId - Target tab ID.
 * @param {string[]} files - Array of script file paths relative to extension root.
 * @param {'ISOLATED'|'MAIN'} [world='ISOLATED'] - Execution world.
 * @returns {Promise<chrome.scripting.InjectionResult[]>}
 */
async function injectScript(tabId, files, world = 'ISOLATED') {
  bgLog('DEBUG', `injectScript -> tab ${tabId}`, files);
  return chrome.scripting.executeScript({ target: { tabId }, files, world });
}

/**
 * Injects a CSS file into the specified tab using chrome.scripting.
 * @param {number} tabId - Target tab ID.
 * @param {string[]} files - Array of CSS file paths relative to extension root.
 * @returns {Promise<void>}
 */
async function injectCSS(tabId, files) {
  bgLog('DEBUG', `injectCSS -> tab ${tabId}`, files);
  return chrome.scripting.insertCSS({ target: { tabId }, files });
}

// ─── Image Proxy ──────────────────────────────────────────────────────────────

/**
 * Fetches an image URL and converts it to a base64 data URI.
 * This bypasses CORS restrictions that prevent content scripts from
 * fetching cross-origin images directly.
 *
 * @param {string} imageUrl - The URL of the image to fetch.
 * @returns {Promise<string>} A base64 data URI string.
 * @throws {Error} If the fetch fails or the response is not an image.
 */
async function fetchImageAsDataURI(imageUrl) {
  bgLog('DEBUG', 'fetchImageAsDataURI', imageUrl);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15_000);

  try {
    const response = await fetch(imageUrl, {
      signal: controller.signal,
      credentials: 'omit',
      mode: 'cors',
      headers: { Accept: 'image/*,*/*;q=0.8' },
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} fetching image: ${imageUrl}`);
    }

    const contentType = response.headers.get('content-type') ?? 'image/png';
    if (!contentType.startsWith('image/') && !contentType.startsWith('application/octet-stream')) {
      bgLog('WARN', `Unexpected content-type "${contentType}" for image`, imageUrl);
    }

    const arrayBuffer = await response.arrayBuffer();
    const bytes = new Uint8Array(arrayBuffer);

    // Convert to base64 in chunks to avoid call-stack overflow on large images
    let binary = '';
    const chunkSize = 8192;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }

    const base64 = btoa(binary);
    return `data:${contentType};base64,${base64}`;
  } catch (error) {
    clearTimeout(timeoutId);
    if (error.name === 'AbortError') {
      throw new Error(`Image fetch timed out: ${imageUrl}`);
    }
    throw error;
  }
}

// ─── Download Management ──────────────────────────────────────────────────────

/**
 * Initiates a file download using the chrome.downloads API.
 * Associates the download ID with the originating tab for tracking.
 *
 * @param {object} params - Download parameters.
 * @param {string} params.url - The data URL or blob URL to download.
 * @param {string} params.filename - Suggested filename for the download.
 * @param {number} [params.tabId] - The tab that requested the download.
 * @param {boolean} [params.saveAs=false] - Whether to show the save-as dialog.
 * @returns {Promise<number>} The chrome download ID.
 */
async function initiateDownload({ url, filename, tabId, saveAs = false }) {
  bgLog('INFO', `initiateDownload: ${filename}`, { tabId, saveAs });

  try {
    const downloadId = await chrome.downloads.download({ url, filename, saveAs });

    if (tabId != null) {
      activeDownloads.set(tabId, downloadId);
    }

    bgLog('INFO', `Download started: id=${downloadId} file="${filename}"`);
    return downloadId;
  } catch (error) {
    bgLog('ERROR', 'initiateDownload failed', error);
    throw error;
  }
}

/**
 * Cancels an active download associated with a tab.
 * @param {number} tabId - The tab whose download to cancel.
 * @returns {Promise<void>}
 */
async function cancelDownload(tabId) {
  const downloadId = activeDownloads.get(tabId);
  if (downloadId == null) return;

  try {
    await chrome.downloads.cancel(downloadId);
    activeDownloads.delete(tabId);
    bgLog('INFO', `Download cancelled: id=${downloadId}`);
  } catch (error) {
    bgLog('WARN', `cancelDownload failed for id=${downloadId}`, error.message);
  }
}

// ─── Export State Persistence ─────────────────────────────────────────────────

/**
 * Saves the current export state to chrome.storage.local for resume support.
 * @param {object} state - The export state snapshot.
 * @returns {Promise<void>}
 */
async function saveExportState(state) {
  await chrome.storage.local.set({ [EXPORT_STATE_KEY]: { ...state, savedAt: Date.now() } });
}

/**
 * Clears the persisted export state.
 * @returns {Promise<void>}
 */
async function clearExportState() {
  await chrome.storage.local.remove(EXPORT_STATE_KEY);
}

/**
 * Retrieves the persisted export state, if any.
 * @returns {Promise<object|null>}
 */
async function getExportState() {
  const result = await chrome.storage.local.get(EXPORT_STATE_KEY);
  return result[EXPORT_STATE_KEY] ?? null;
}

// ─── Message Handler Dispatch ─────────────────────────────────────────────────

/**
 * Main message handler. Routes messages between popup, content scripts,
 * and background-only handlers.
 *
 * @param {object} message - Incoming message object.
 * @param {chrome.runtime.MessageSender} sender - Message sender context.
 * @param {function} sendResponse - Callback to send a synchronous response.
 * @returns {boolean|undefined} Return true to keep channel open for async response.
 */
function onMessage(message, sender, sendResponse) {
  bgLog('DEBUG', `onMessage: ${message?.type}`, { senderId: sender?.tab?.id });

  const handleAsync = (fn) => {
    fn()
      .then(sendResponse)
      .catch(error => {
        bgLog('ERROR', `Handler error for ${message?.type}`, error);
        sendResponse(err(error.message ?? 'Unknown error'));
      });
    return true; // Keep message channel open
  };

  switch (message?.type) {

    // ── Popup -> Content Script Forwards ──────────────────────────────────────

    case MSG.START_EXPORT:
      return handleAsync(async () => {
        bgLog('INFO', 'START_EXPORT received', message.payload);
        await clearExportState();
        const response = await sendToContentScript({
          type: MSG.START_EXPORT,
          payload: message.payload,
        });
        return ok(response);
      });

    case MSG.CANCEL_EXPORT:
      return handleAsync(async () => {
        bgLog('INFO', 'CANCEL_EXPORT received');
        const tab = await findActiveChatGPTTab();
        if (tab?.id) {
          await cancelDownload(tab.id);
          try {
            await chrome.tabs.sendMessage(tab.id, { type: MSG.CANCEL_EXPORT });
          } catch { /* content script may already be done */ }
        }
        await clearExportState();
        return ok();
      });

    case MSG.RESUME_EXPORT:
      return handleAsync(async () => {
        bgLog('INFO', 'RESUME_EXPORT received');
        const state = await getExportState();
        if (!state) {
          return err('No saved export state to resume.', 'NO_STATE');
        }
        const response = await sendToContentScript({
          type: MSG.RESUME_EXPORT,
          payload: { ...message.payload, savedState: state },
        });
        return ok(response);
      });

    // ── Settings ──────────────────────────────────────────────────────────────

    case MSG.GET_SETTINGS:
      return handleAsync(async () => {
        const settings = await getSettings();
        return ok(settings);
      });

    case MSG.SAVE_SETTINGS:
      return handleAsync(async () => {
        if (!message.payload || typeof message.payload !== 'object') {
          return err('Invalid settings payload.', 'INVALID_PAYLOAD');
        }
        const saved = await saveSettings(message.payload);
        return ok(saved);
      });

    // ── Content Script -> Popup Forwards ──────────────────────────────────────

    case MSG.PROGRESS_UPDATE:
      forwardToPopup({ type: MSG.PROGRESS_UPDATE, payload: message.payload });
      if (message.payload?.state) {
        saveExportState(message.payload.state).catch(
          e => bgLog('WARN', 'saveExportState failed', e.message)
        );
      }
      sendResponse(ok());
      return false;

    case MSG.EXPORT_COMPLETE:
      return handleAsync(async () => {
        bgLog('INFO', 'EXPORT_COMPLETE received', message.payload);
        forwardToPopup({ type: MSG.EXPORT_COMPLETE, payload: message.payload });

        if (message.payload?.downloadUrl) {
          const tab = sender?.tab;
          const downloadId = await initiateDownload({
            url: message.payload.downloadUrl,
            filename: message.payload.filename ?? 'chatgpt-export.zip',
            tabId: tab?.id,
            saveAs: message.payload.saveAs ?? false,
          });
          await clearExportState();
          return ok({ downloadId });
        }
        await clearExportState();
        return ok();
      });

    case MSG.EXPORT_ERROR:
      bgLog('ERROR', 'EXPORT_ERROR received', message.payload);
      forwardToPopup({ type: MSG.EXPORT_ERROR, payload: message.payload });
      sendResponse(ok());
      return false;

    case MSG.LOG_MESSAGE:
      forwardToPopup({ type: MSG.LOG_MESSAGE, payload: message.payload });
      sendResponse(ok());
      return false;

    // ── Script / CSS Injection ────────────────────────────────────────────────

    case MSG.INJECT_SCRIPT:
      return handleAsync(async () => {
        const { files, world } = message.payload ?? {};
        const tabId = message.payload?.tabId ?? sender?.tab?.id;
        if (!tabId || !Array.isArray(files) || files.length === 0) {
          return err('INJECT_SCRIPT requires tabId and files[]', 'INVALID_PAYLOAD');
        }
        const results = await injectScript(tabId, files, world);
        return ok(results);
      });

    case MSG.INJECT_CSS:
      return handleAsync(async () => {
        const { tabId, files } = message.payload ?? {};
        if (!tabId || !Array.isArray(files) || files.length === 0) {
          return err('INJECT_CSS requires tabId and files[]', 'INVALID_PAYLOAD');
        }
        await injectCSS(tabId, files);
        return ok();
      });

    // ── Image Proxy ───────────────────────────────────────────────────────────

    case MSG.FETCH_IMAGE:
      return handleAsync(async () => {
        const { url } = message.payload ?? {};
        if (!url || typeof url !== 'string') {
          return err('FETCH_IMAGE requires a url string.', 'INVALID_PAYLOAD');
        }
        const dataURI = await fetchImageAsDataURI(url);
        return ok({ dataURI });
      });

    default:
      bgLog('WARN', `Unhandled message type: ${message?.type}`);
      sendResponse(err(`Unknown message type: ${message?.type}`, 'UNKNOWN_TYPE'));
      return false;
  }
}

// ─── Long-lived Port Connections (popup) ──────────────────────────────────────

/**
 * Handles persistent port connections from the popup.
 * Allows background to push PROGRESS_UPDATE / LOG_MESSAGE without
 * awaiting a request from the popup.
 *
 * @param {chrome.runtime.Port} port - The connecting port.
 */
function onConnect(port) {
  if (port.name !== 'popup') return;

  bgLog('INFO', 'Popup connected via port');
  popupPort = port;

  port.onDisconnect.addListener(() => {
    bgLog('INFO', 'Popup port disconnected');
    if (popupPort === port) popupPort = null;
  });

  port.onMessage.addListener((message) => {
    bgLog('DEBUG', 'Port message from popup', message?.type);
    onMessage(message, { tab: null }, (response) => {
      try { port.postMessage({ _responseFor: message?.type, ...response }); }
      catch { /* port closed */ }
    });
  });
}

// ─── Tab Lifecycle Listeners ──────────────────────────────────────────────────

/**
 * Notifies the popup when a ChatGPT tab is closed mid-export.
 * @param {number} tabId - The ID of the closed tab.
 */
function onTabRemoved(tabId) {
  if (tabId !== activeChatGPTTabId) return;

  bgLog('WARN', `Active ChatGPT tab ${tabId} was closed`);
  activeChatGPTTabId = null;

  forwardToPopup({
    type: MSG.EXPORT_ERROR,
    payload: {
      message: 'The ChatGPT tab was closed. Export interrupted.',
      code: 'TAB_CLOSED',
      recoverable: false,
    },
  });

  cancelDownload(tabId).catch(() => {});
}

/**
 * Listens for tab crashes and notifies the popup.
 * @param {number} tabId - The crashed tab ID.
 * @param {{ status: string }} changeInfo - Change info from Chrome.
 */
function onTabUpdated(tabId, changeInfo) {
  if (tabId !== activeChatGPTTabId) return;

  if (changeInfo.status === 'unloaded' || changeInfo.discarded === true) {
    bgLog('WARN', `Active ChatGPT tab ${tabId} was discarded/crashed`, changeInfo);
    forwardToPopup({
      type: MSG.EXPORT_ERROR,
      payload: {
        message: 'The ChatGPT tab crashed or was discarded. Export interrupted.',
        code: 'TAB_CRASHED',
        recoverable: true,
      },
    });
  }
}

// ─── Download Lifecycle Listeners ─────────────────────────────────────────────

/**
 * Monitors download state changes to handle errors and completion.
 * @param {chrome.downloads.DownloadDelta} delta - Download change delta.
 */
function onDownloadChanged(delta) {
  if (!delta?.state) return;

  const { id, state, error } = delta;

  if (state?.current === 'complete') {
    bgLog('INFO', `Download ${id} completed`);
    for (const [tabId, dlId] of activeDownloads) {
      if (dlId === id) {
        activeDownloads.delete(tabId);
        break;
      }
    }
    forwardToPopup({
      type: MSG.LOG_MESSAGE,
      payload: { level: 'INFO', message: `File saved successfully (download id: ${id}).` },
    });
  } else if (state?.current === 'interrupted') {
    bgLog('WARN', `Download ${id} interrupted`, error?.current);
    forwardToPopup({
      type: MSG.EXPORT_ERROR,
      payload: {
        message: `Download was interrupted: ${error?.current ?? 'unknown reason'}.`,
        code: 'DOWNLOAD_INTERRUPTED',
        recoverable: false,
      },
    });
    for (const [tabId, dlId] of activeDownloads) {
      if (dlId === id) {
        activeDownloads.delete(tabId);
        break;
      }
    }
  }
}

// ─── Extension Lifecycle ──────────────────────────────────────────────────────

/**
 * Handles the service worker installation event.
 * Sets default settings if none exist.
 * @param {{ reason: string }} details - Installation details.
 */
async function onInstalled(details) {
  bgLog('INFO', `Extension installed/updated: reason=${details.reason}`);

  if (details.reason === 'install') {
    try {
      await chrome.storage.sync.set({ [SETTINGS_KEY]: DEFAULT_SETTINGS });
      bgLog('INFO', 'Default settings written on install');
    } catch (error) {
      bgLog('ERROR', 'Failed to write default settings', error);
    }

    try {
      await chrome.tabs.create({ url: 'https://chatgpt.com/', active: true });
    } catch { /* silently ignore */ }
  }
}

// ─── Register All Listeners ───────────────────────────────────────────────────

chrome.runtime.onMessage.addListener(onMessage);
chrome.runtime.onConnect.addListener(onConnect);
chrome.runtime.onInstalled.addListener(onInstalled);
chrome.tabs.onRemoved.addListener(onTabRemoved);
chrome.tabs.onUpdated.addListener(onTabUpdated);
chrome.downloads.onChanged.addListener(onDownloadChanged);

bgLog('INFO', 'Background service worker registered and ready.');
