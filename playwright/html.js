/**
 * @file html.js
 * @description HTML exporter for Playwright CLI. Generates self-contained,
 *   styled HTML files from a ParsedConversation, mirroring the browser
 *   extension's output quality.
 * @module playwright/html
 */

import { writeFile, mkdir } from 'fs/promises';
import path from 'path';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Returns a no-op logger.
 * @returns {Object} Silent logger.
 */
function createNullLogger() {
  const noop = () => {};
  return { debug: noop, info: noop, warn: noop, error: noop };
}

/**
 * Slugifies a string for use in file names.
 * @param {string} text - Raw text.
 * @returns {string} URL-safe slug (max 80 chars).
 */
function slugify(text) {
  return (text || 'chatgpt-conversation')
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80) || 'chatgpt-conversation';
}

/**
 * Formats an ISO-8601 date string as a human-readable string.
 * @param {string} iso - ISO-8601 date.
 * @returns {string} e.g. "June 29, 2026 at 22:18"
 */
function formatDate(iso) {
  try {
    const d = new Date(iso);
    return d.toLocaleDateString('en-US', {
      year: 'numeric', month: 'long', day: 'numeric',
      hour: '2-digit', minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

/**
 * Escapes a string for safe inclusion in HTML text nodes.
 * @param {string} str - Raw string.
 * @returns {string} HTML-escaped string.
 */
function escapeHtml(str) {
  if (!str) { return ''; }
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Converts a plain-text message content string to basic HTML.
 * Handles paragraphs, line breaks, bold, italic, inline code, and code fences.
 * @param {string} text - Plain-text / markdown-lite content.
 * @returns {string} HTML string.
 */
function textToHtml(text) {
  if (!text) { return '<p></p>'; }

  const lines = text.split('\n');
  let html = '';
  let inCodeBlock = false;
  let codeLang = '';
  let codeLines = [];

  for (const line of lines) {
    // Code fence open
    if (!inCodeBlock && /^```(\w*)/.test(line)) {
      inCodeBlock = true;
      codeLang = (line.match(/^```(\w*)/) || [])[1] || '';
      codeLines = [];
      continue;
    }
    // Code fence close
    if (inCodeBlock && line.trim() === '```') {
      inCodeBlock = false;
      const langAttr = codeLang ? ` class="language-${escapeHtml(codeLang)}"` : '';
      html += `<pre><code${langAttr}>${escapeHtml(codeLines.join('\n'))}</code></pre>\n`;
      codeLines = [];
      codeLang = '';
      continue;
    }
    if (inCodeBlock) {
      codeLines.push(line);
      continue;
    }

    // Headings
    const headingMatch = line.match(/^(#{1,6})\s+(.*)/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      html += `<h${level}>${inlineMarkdown(headingMatch[2])}</h${level}>\n`;
      continue;
    }

    // Horizontal rule
    if (/^---+$/.test(line.trim())) {
      html += '<hr/>\n';
      continue;
    }

    // Ordered list item
    if (/^\d+\.\s+/.test(line)) {
      html += `<li>${inlineMarkdown(line.replace(/^\d+\.\s+/, ''))}</li>\n`;
      continue;
    }

    // Unordered list item
    if (/^[-*+]\s+/.test(line)) {
      html += `<li>${inlineMarkdown(line.replace(/^[-*+]\s+/, ''))}</li>\n`;
      continue;
    }

    // Blank line → paragraph break
    if (!line.trim()) {
      html += '<br/>\n';
      continue;
    }

    html += `<p>${inlineMarkdown(line)}</p>\n`;
  }

  // Close any unclosed code block
  if (inCodeBlock && codeLines.length) {
    html += `<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>\n`;
  }

  return html;
}

/**
 * Converts inline markdown tokens (bold, italic, inline code, links) to HTML.
 * @param {string} text - Inline markdown text.
 * @returns {string} Inline HTML.
 */
function inlineMarkdown(text) {
  if (!text) { return ''; }
  return text
    // Inline code: `code`
    .replace(/`([^`]+)`/g, (_, c) => `<code>${escapeHtml(c)}</code>`)
    // Bold+italic: ***text***
    .replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>')
    // Bold: **text**
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    // Italic: *text* or _text_
    .replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, '<em>$1</em>')
    .replace(/_([^_]+)_/g, '<em>$1</em>')
    // Links: [text](url)
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
}

// ---------------------------------------------------------------------------
// CSS / Template
// ---------------------------------------------------------------------------

/**
 * Returns the CSS for the exported HTML document.
 * @param {'light'|'dark'|'auto'} theme - Color theme.
 * @returns {string} Complete CSS string.
 */
function buildCss(theme) {
  const darkVars = `
    --bg: #212121;
    --surface: #2f2f2f;
    --surface-user: #303030;
    --text: #ececec;
    --text-muted: #8e8ea0;
    --border: #3e3e3e;
    --code-bg: #1e1e1e;
    --code-text: #ce9178;
    --link: #6ea5ff;
    --header-bg: #171717;
    --user-bubble: #2f2f2f;
    --assistant-bubble: #1e1e1e;
    --accent: #10a37f;
    --scrollbar: #3e3e3e;`;

  const lightVars = `
    --bg: #ffffff;
    --surface: #f7f7f8;
    --surface-user: #f0f0f5;
    --text: #0d0d0d;
    --text-muted: #6e6e80;
    --border: #e5e5e5;
    --code-bg: #f0f0f0;
    --code-text: #c7254e;
    --link: #0066cc;
    --header-bg: #f7f7f8;
    --user-bubble: #f0f0f5;
    --assistant-bubble: #ffffff;
    --accent: #10a37f;
    --scrollbar: #d1d1d1;`;

  let colorScheme = '';
  if (theme === 'dark') {
    colorScheme = `:root { ${darkVars} }`;
  } else if (theme === 'light') {
    colorScheme = `:root { ${lightVars} }`;
  } else {
    // auto
    colorScheme = `
      :root { ${lightVars} }
      @media (prefers-color-scheme: dark) { :root { ${darkVars} } }`;
  }

  return `
${colorScheme}

*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

html { font-size: 16px; scroll-behavior: smooth; }

body {
  font-family: 'Söhne', 'ui-sans-serif', 'system-ui', '-apple-system', 'Segoe UI', Roboto, sans-serif;
  background: var(--bg);
  color: var(--text);
  line-height: 1.7;
  min-height: 100vh;
}

/* ---- Header ---- */
.export-header {
  position: sticky;
  top: 0;
  z-index: 100;
  background: var(--header-bg);
  border-bottom: 1px solid var(--border);
  padding: 12px 24px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
}
.export-header .logo { display: flex; align-items: center; gap: 10px; }
.export-header .logo-icon {
  width: 32px; height: 32px;
  background: var(--accent);
  border-radius: 8px;
  display: flex; align-items: center; justify-content: center;
  color: white; font-size: 18px; font-weight: 700;
}
.export-header .title-section {}
.export-header h1 { font-size: 1rem; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 600px; }
.export-header .meta { font-size: 0.75rem; color: var(--text-muted); display: flex; gap: 16px; flex-wrap: wrap; }
.export-header .meta span { display: flex; align-items: center; gap: 4px; }

/* ---- Layout ---- */
.conversation-wrapper {
  max-width: 860px;
  margin: 0 auto;
  padding: 24px 16px 80px;
}

/* ---- Message ---- */
.message {
  display: flex;
  gap: 16px;
  padding: 20px 0;
  border-bottom: 1px solid var(--border);
}
.message:last-child { border-bottom: none; }
.message.user { flex-direction: row-reverse; }

.message-avatar {
  flex-shrink: 0;
  width: 36px; height: 36px;
  border-radius: 50%;
  display: flex; align-items: center; justify-content: center;
  font-size: 14px; font-weight: 700; color: white;
}
.message.user .message-avatar { background: #5b5fc7; }
.message.assistant .message-avatar { background: var(--accent); }

.message-body { flex: 1; min-width: 0; }
.message-role {
  font-size: 0.75rem; font-weight: 600; text-transform: uppercase;
  letter-spacing: 0.06em; color: var(--text-muted); margin-bottom: 6px;
}
.message-content {
  background: var(--surface);
  border-radius: 12px;
  padding: 14px 18px;
  word-break: break-word;
  overflow-wrap: break-word;
}
.message.user .message-content { background: var(--user-bubble); }
.message.assistant .message-content { background: var(--assistant-bubble); border: 1px solid var(--border); }

.message-content p { margin-bottom: 10px; }
.message-content p:last-child { margin-bottom: 0; }
.message-content h1, .message-content h2, .message-content h3,
.message-content h4, .message-content h5, .message-content h6 {
  margin: 16px 0 8px; font-weight: 600; line-height: 1.3;
}
.message-content h1 { font-size: 1.5rem; }
.message-content h2 { font-size: 1.25rem; }
.message-content h3 { font-size: 1.1rem; }
.message-content ul, .message-content ol { padding-left: 24px; margin-bottom: 10px; }
.message-content li { margin-bottom: 4px; }
.message-content li::marker { color: var(--accent); }
.message-content strong { font-weight: 600; }
.message-content em { font-style: italic; }
.message-content a { color: var(--link); text-decoration: none; }
.message-content a:hover { text-decoration: underline; }
.message-content hr { border: none; border-top: 1px solid var(--border); margin: 16px 0; }
.message-content img { max-width: 100%; border-radius: 8px; margin: 8px 0; display: block; }
.message-content table { border-collapse: collapse; width: 100%; margin-bottom: 12px; }
.message-content th, .message-content td { border: 1px solid var(--border); padding: 8px 12px; }
.message-content th { background: var(--surface); font-weight: 600; }

/* ---- Code ---- */
.message-content code {
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
  font-size: 0.875em;
  background: var(--code-bg);
  color: var(--code-text);
  padding: 2px 5px;
  border-radius: 4px;
}
.message-content pre {
  background: var(--code-bg);
  border-radius: 8px;
  padding: 16px;
  overflow-x: auto;
  margin: 12px 0;
  position: relative;
  border: 1px solid var(--border);
}
.message-content pre code {
  background: none; color: var(--text); padding: 0;
  font-size: 0.85rem; line-height: 1.6;
}
.code-lang-badge {
  position: absolute; top: 8px; right: 12px;
  font-size: 0.7rem; text-transform: uppercase;
  color: var(--text-muted); letter-spacing: 0.05em;
  font-family: monospace;
}

/* ---- Message timestamp ---- */
.message-timestamp {
  font-size: 0.7rem; color: var(--text-muted);
  margin-top: 6px; text-align: right;
}
.message.user .message-timestamp { text-align: left; }

/* ---- Footer ---- */
.export-footer {
  text-align: center;
  font-size: 0.75rem;
  color: var(--text-muted);
  padding: 24px;
  border-top: 1px solid var(--border);
  margin-top: 32px;
}

/* ---- Scrollbar ---- */
::-webkit-scrollbar { width: 6px; height: 6px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb { background: var(--scrollbar); border-radius: 3px; }

/* ---- Print ---- */
@media print {
  .export-header { position: static; }
  .message { page-break-inside: avoid; }
  body { background: white; color: black; }
}
`.trim();
}

// ---------------------------------------------------------------------------
// Main class
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} HtmlExporterOptions
 * @property {string}             [outputDir='.']      - Directory to write files.
 * @property {'light'|'dark'|'auto'} [theme='auto']   - Color theme.
 * @property {boolean}            [embedImages=true]   - Whether images are embedded.
 * @property {Object}             [logger]             - Logger instance.
 */

/**
 * Exports a ParsedConversation as a styled, self-contained HTML file.
 *
 * @example
 * const exporter = new PlaywrightHtmlExporter({ outputDir: './exports', theme: 'dark' });
 * const filepath = await exporter.export(conversation);
 */
export class PlaywrightHtmlExporter {
  /**
   * @param {HtmlExporterOptions} options - Configuration.
   */
  constructor(options = {}) {
    this._options = {
      outputDir: '.',
      theme: 'auto',
      embedImages: true,
      logger: createNullLogger(),
      ...options,
    };
    this._log = this._options.logger;
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Generates an HTML file from a ParsedConversation and saves it to disk.
   *
   * @param {import('./capture.js').ParsedConversation} conversation - The conversation data.
   * @param {string} [filename] - Override the auto-generated filename (without extension).
   * @returns {Promise<string>} Absolute path to the saved file.
   */
  async export(conversation, filename) {
    this._log.info('[HtmlExporter] Starting HTML export');

    const html = this.generateHtml(conversation);
    const filepath = this.getFilepath(conversation.metadata, this._options.outputDir, filename);

    await this.saveToFile(html, filepath);

    this._log.info('[HtmlExporter] Saved to ' + filepath);
    return filepath;
  }

  /**
   * Generates the complete HTML string for a conversation.
   *
   * @param {import('./capture.js').ParsedConversation} conversation - Conversation data.
   * @returns {string} Complete, self-contained HTML document.
   */
  generateHtml(conversation) {
    const { metadata, messages } = conversation;
    const css = buildCss(this._options.theme);
    const formattedDate = formatDate(metadata.date);

    const messagesHtml = messages.map(msg => this._renderMessage(msg)).join('\n');

    const modelBadge = metadata.model && metadata.model !== 'Unknown'
      ? `<span>🤖 ${escapeHtml(metadata.model)}</span>`
      : '';

    return `<!DOCTYPE html>
<html lang="en" data-theme="${escapeHtml(this._options.theme)}">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <meta name="generator" content="ChatGPT Ultimate Exporter Pro v1.0.0"/>
  <meta name="exported-at" content="${escapeHtml(metadata.date)}"/>
  <meta name="conversation-url" content="${escapeHtml(metadata.url)}"/>
  <title>${escapeHtml(metadata.title)} — ChatGPT Export</title>
  <style>
${css}
  </style>
</head>
<body>
  <header class="export-header">
    <div class="logo">
      <div class="logo-icon">C</div>
      <div class="title-section">
        <h1 title="${escapeHtml(metadata.title)}">${escapeHtml(metadata.title)}</h1>
        <div class="meta">
          <span>📅 ${escapeHtml(formattedDate)}</span>
          ${modelBadge}
          <span>💬 ${metadata.messageCount} messages</span>
        </div>
      </div>
    </div>
    <div class="meta">
      <span><a href="${escapeHtml(metadata.url)}" target="_blank" rel="noopener noreferrer" style="color:var(--link);text-decoration:none;font-size:0.75rem;">View Original ↗</a></span>
    </div>
  </header>

  <main class="conversation-wrapper">
${messagesHtml}
  </main>

  <footer class="export-footer">
    <p>Exported with <strong>ChatGPT Ultimate Exporter Pro</strong> on ${escapeHtml(formattedDate)}</p>
    <p style="margin-top:4px"><a href="${escapeHtml(metadata.url)}" target="_blank" rel="noopener noreferrer" style="color:var(--link)">${escapeHtml(metadata.url)}</a></p>
  </footer>

  <script>
    // Copy code block functionality
    (function() {
      document.querySelectorAll('pre').forEach(function(pre) {
        var btn = document.createElement('button');
        btn.textContent = 'Copy';
        btn.style.cssText = 'position:absolute;top:8px;right:' +
          (pre.querySelector('.code-lang-badge') ? '60px' : '8px') +
          ';padding:2px 8px;font-size:0.7rem;background:var(--accent);color:white;border:none;' +
          'border-radius:4px;cursor:pointer;opacity:0.8;transition:opacity 0.2s;';
        btn.addEventListener('click', function() {
          var code = pre.querySelector('code');
          navigator.clipboard.writeText(code ? code.textContent : pre.textContent).then(function() {
            btn.textContent = 'Copied!';
            setTimeout(function() { btn.textContent = 'Copy'; }, 2000);
          });
        });
        if (getComputedStyle(pre).position === 'static') {
          pre.style.position = 'relative';
        }
        pre.appendChild(btn);
      });
    })();
  </script>
</body>
</html>`;
  }

  /**
   * Writes HTML content to a file, creating parent directories as needed.
   *
   * @param {string} html     - HTML string to write.
   * @param {string} filepath - Absolute or relative path to write to.
   * @returns {Promise<void>}
   */
  async saveToFile(html, filepath) {
    const dir = path.dirname(filepath);
    await mkdir(dir, { recursive: true });
    await writeFile(filepath, html, 'utf8');
    this._log.debug('[HtmlExporter] Wrote ' + html.length + ' chars to ' + filepath);
  }

  /**
   * Computes the output file path for a conversation.
   *
   * @param {import('./capture.js').ConversationMetadata} metadata  - Conversation metadata.
   * @param {string}                                      outputDir - Target directory.
   * @param {string}                                      [name]    - Optional filename override (no extension).
   * @returns {string} Absolute file path ending in .html.
   */
  getFilepath(metadata, outputDir, name) {
    const base = name
      ? name.replace(/\.html$/i, '')
      : slugify(metadata.title) + '-' + new Date(metadata.date).getTime();
    return path.resolve(outputDir, base + '.html');
  }

  // -------------------------------------------------------------------------
  // Private rendering helpers
  // -------------------------------------------------------------------------

  /**
   * Renders a single ParsedMessage as an HTML string.
   *
   * @param {import('./capture.js').ParsedMessage} msg - Message to render.
   * @returns {string} HTML for the message.
   */
  _renderMessage(msg) {
    const roleLabel = msg.role === 'user' ? 'You' : 'ChatGPT';
    const avatarChar = msg.role === 'user' ? 'U' : 'C';

    // Prefer raw HTML if available, otherwise convert plain text
    const contentHtml = msg.html ? this._sanitizeMessageHtml(msg.html) : textToHtml(msg.content);

    const timestamp = msg.timestamp
      ? `<div class="message-timestamp">${escapeHtml(formatDate(msg.timestamp))}</div>`
      : '';

    return `    <div class="message ${escapeHtml(msg.role)}" id="msg-${escapeHtml(msg.id)}" data-index="${msg.index}">
      <div class="message-avatar">${avatarChar}</div>
      <div class="message-body">
        <div class="message-role">${roleLabel}</div>
        <div class="message-content">
${contentHtml}
        </div>
        ${timestamp}
      </div>
    </div>`;
  }

  /**
   * Sanitizes raw message HTML from the page, fixing code block presentation.
   * Strips dangerous scripts/event handlers while preserving rich formatting.
   *
   * @param {string} rawHtml - Raw inner HTML from page.evaluate.
   * @returns {string} Sanitized HTML safe for insertion.
   */
  _sanitizeMessageHtml(rawHtml) {
    if (!rawHtml) { return ''; }

    return rawHtml
      // Remove inline event handlers
      .replace(/\s+on\w+="[^"]*"/gi, '')
      .replace(/\s+on\w+='[^']*'/gi, '')
      // Remove script tags
      .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
      // Remove style tags (we handle styling ourselves)
      .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, '')
      // Remove SVG (avatars etc) to keep output clean
      .replace(/<svg\b[^<]*(?:(?!<\/svg>)<[^<]*)*<\/svg>/gi, '')
      // Strip data-* attributes we don't need
      .replace(/\s+data-(?!src)[a-z-]+="[^"]*"/gi, '')
      // Remove copy buttons injected by ChatGPT
      .replace(/<button[^>]*class="[^"]*copy[^"]*"[^>]*>.*?<\/button>/gi, '')
      // Ensure pre elements have relative positioning class for our copy button
      .replace(/<pre([^>]*)>/gi, '<pre$1 style="position:relative">');
  }
}

export default PlaywrightHtmlExporter;
