/**
 * @fileoverview PDF Exporter for ChatGPT Ultimate Exporter Pro
 * Uses jsPDF + html2canvas with chunked rendering for memory efficiency.
 * Supports A4 pages, smart page breaks, headers/footers, and syntax highlighting.
 *
 * @module utils/exportPdf
 */

import jsPDF from 'jspdf';
import html2canvas from 'html2canvas';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** A4 dimensions in millimetres */
const PAGE_WIDTH_MM  = 210;
const PAGE_HEIGHT_MM = 297;

/** Default margin configuration (mm) */
const DEFAULT_MARGINS = {
  top:    15,
  bottom: 15,
  left:   12,
  right:  12,
};

/** Reserved space for header / footer (mm) */
const HEADER_HEIGHT_MM = 10;
const FOOTER_HEIGHT_MM =  8;

/** Default chunk size (messages per render pass) */
const DEFAULT_CHUNK_SIZE = 100;

/** Canvas scale factors keyed by quality level */
const SCALE_MAP = {
  1: 1,
  2: 2,
  3: 3,
};

/** Inter-message gap (mm) */
const MESSAGE_GAP_MM = 5;

/** Pixels per millimetre at 96 dpi */
const PX_PER_MM = 96 / 25.4;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Converts millimetres to pixels at 96 dpi.
 * @param {number} mm
 * @returns {number}
 */
function mmToPx(mm) {
  return mm * PX_PER_MM;
}

/**
 * Converts pixels to millimetres at 96 dpi.
 * @param {number} px
 * @returns {number}
 */
function pxToMm(px) {
  return px / PX_PER_MM;
}

/**
 * Clamps a value between min and max.
 * @param {number} val
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clamp(val, min, max) {
  return Math.min(Math.max(val, min), max);
}

// ---------------------------------------------------------------------------
// PdfExporter
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} PdfExporterOptions
 * @property {1|2|3}  [quality=2]               - Canvas scale factor.
 * @property {'light'|'dark'} [theme='light']   - Colour theme for the render container.
 * @property {'portrait'|'landscape'} [orientation='portrait'] - Page orientation.
 * @property {Object} [margins]                  - Override default margins (mm).
 * @property {number} [chunkSize=100]            - Messages processed per render pass.
 * @property {boolean} [includeHeaders=true]     - Render header on each PDF page.
 * @property {boolean} [syntaxHighlighting=true] - Apply Prism-compatible syntax styles.
 * @property {Object} [logger]                   - Logger instance (DEBUG/INFO/WARN/ERROR).
 */

/**
 * @typedef {Object} ExportMetadata
 * @property {string} title       - Conversation title.
 * @property {string} exportDate  - ISO date string.
 * @property {string} [model]     - LLM model identifier.
 * @property {string} [url]       - Source URL.
 */

/**
 * @typedef {Object} Message
 * @property {string} role     - 'user' | 'assistant' | 'system'
 * @property {string} content  - HTML-formatted message content.
 * @property {number} [index]  - Zero-based message index.
 */

/**
 * PDF exporter that converts ChatGPT conversations to A4 PDF documents.
 * Uses chunked html2canvas rendering to handle very large conversations
 * without exhausting browser memory.
 *
 * @example
 * const exporter = new PdfExporter({ quality: 2, theme: 'light' });
 * const bytes = await exporter.export(messages, metadata, (p) => console.log(p + '%'));
 */
export class PdfExporter {
  /**
   * @param {PdfExporterOptions} [options={}]
   */
  constructor(options = {}) {
    this.quality             = clamp(options.quality ?? 2, 1, 3);
    this.theme               = options.theme ?? 'light';
    this.orientation         = options.orientation ?? 'portrait';
    this.margins             = { ...DEFAULT_MARGINS, ...(options.margins ?? {}) };
    this.chunkSize           = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
    this.includeHeaders      = options.includeHeaders !== false;
    this.syntaxHighlighting  = options.syntaxHighlighting !== false;
    this.logger              = options.logger ?? this._defaultLogger();

    /** @type {number} Effective content width in mm */
    this.contentWidthMm  = PAGE_WIDTH_MM  - this.margins.left - this.margins.right;
    /** @type {number} Effective content height in mm (excluding header/footer) */
    this.contentHeightMm = PAGE_HEIGHT_MM - this.margins.top  - this.margins.bottom
                           - (this.includeHeaders ? HEADER_HEIGHT_MM : 0)
                           - FOOTER_HEIGHT_MM;
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Exports an array of messages to a PDF document.
   *
   * @param {Message[]}       messages   - Array of conversation messages.
   * @param {ExportMetadata}  metadata   - Conversation metadata.
   * @param {Function}        [onProgress] - Called with progress (0-100).
   * @returns {Promise<Uint8Array>} Raw PDF bytes.
   */
  async export(messages, metadata, onProgress = () => {}) {
    this.logger.info(`[PdfExporter] Starting export of ${messages.length} messages`);
    onProgress(0);

    const pdf         = this._createPdfDocument();
    const scale       = this.getOptimalScale(this.quality);
    const totalChunks = Math.ceil(messages.length / this.chunkSize);

    let isFirstChunk = true;
    let globalPage   = 1;

    for (let chunkIdx = 0; chunkIdx < totalChunks; chunkIdx++) {
      const start = chunkIdx * this.chunkSize;
      const end   = Math.min(start + this.chunkSize, messages.length);

      this.logger.debug(`[PdfExporter] Rendering chunk ${chunkIdx + 1}/${totalChunks} (msgs ${start}–${end - 1})`);

      // 1. Build offscreen container for this chunk
      const container = this.createRenderContainer(messages.slice(start, end));
      this.applyPdfStyles(container, this.theme);

      if (this.syntaxHighlighting) {
        this._applySyntaxStyles(container);
      }

      // Pre-process elements
      this.splitLongElements(container);
      this.fixCodeBlockOverflow(container);

      // Force inline colors to bypass html2canvas CSS parsing bugs and Tailwind inheritance
      const forceColor = this.theme === 'dark' ? '#d4d4d4' : '#1a1a1a';
      container.style.setProperty('color', forceColor, 'important');
      const allEls = container.querySelectorAll('*');
      for (let i = 0; i < allEls.length; i++) {
        const el = allEls[i];
        if (el.closest('pre') || el.closest('code') || 
            (el.className && typeof el.className === 'string' && (el.className.includes('token') || el.className.includes('hljs')))) {
          continue;
        }
        el.style.setProperty('color', forceColor, 'important');
      }

      // Attach to DOM (hidden) so html2canvas can measure layouts
      // Use absolute positioning behind content to avoid compositor dropping it
      container.style.position   = 'absolute';
      container.style.top        = '0px';
      container.style.left       = '0px';
      container.style.zIndex     = '-9999';
      container.style.opacity    = '1';
      document.body.appendChild(container);

      // Give the browser time to calculate layouts and apply inline styles
      await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 50)));

      try {
        // 2. Render the chunk
        const canvas = await this.renderChunk(messages, start, end, container, scale);

        // 3. Add canvas slices as PDF pages
        const pagesAdded = this.addChunkToPdf(pdf, canvas, isFirstChunk, metadata, globalPage);
        globalPage += pagesAdded;
        isFirstChunk = false;
      } finally {
        document.body.removeChild(container);
      }

      // 4. Report progress
      const progress = Math.round(((chunkIdx + 1) / totalChunks) * 90);
      onProgress(progress);
    }

    // Add page numbers to all pages
    this.addPageNumbers(pdf, globalPage - 1);

    onProgress(98);
    const pdfBytes = pdf.output('arraybuffer');
    this.logger.info(`[PdfExporter] Export complete. Total pages: ${globalPage - 1}`);
    onProgress(100);

    return new Uint8Array(pdfBytes);
  }

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------

  /**
   * Renders a slice of the message array to an HTMLCanvasElement.
   *
   * @param {Message[]}      _messages    - Full message array (unused; container pre-built).
   * @param {number}         _startIndex  - Chunk start index (informational).
   * @param {number}         _endIndex    - Chunk end index (informational).
   * @param {HTMLDivElement} container    - The pre-built offscreen container.
   * @param {number}         scale        - Canvas scale factor.
   * @returns {Promise<HTMLCanvasElement>}
   */
  async renderChunk(_messages, _startIndex, _endIndex, container, scale) {
    return this.renderWithHtml2Canvas(container, {
      scale,
      useCORS:          true,
      allowTaint:       false,
      backgroundColor:  this.theme === 'dark' ? '#1e1e1e' : '#ffffff',
      logging:          false,
      imageTimeout:     15000,
      removeContainer:  false,
    });
  }

  /**
   * Slices a rendered canvas into A4-sized pages and adds them to the PDF.
   *
   * @param {jsPDF}            pdf       - The jsPDF document instance.
   * @param {HTMLCanvasElement} canvas    - The rendered chunk canvas.
   * @param {boolean}          isFirst   - Whether this is the very first chunk.
   * @param {ExportMetadata}   metadata  - Conversation metadata (for headers/footers).
   * @param {number}           startPage - Starting page number for this chunk.
   * @returns {number} Number of PDF pages added.
   */
  addChunkToPdf(pdf, canvas, isFirst, metadata, startPage) {
    const scale         = this.getOptimalScale(this.quality);
    const pageWidthPx   = mmToPx(PAGE_WIDTH_MM)  * scale;
    const contentHPx    = mmToPx(this.contentHeightMm) * scale;
    const canvasWidth   = canvas.width;
    const canvasHeight  = canvas.height;

    // How many px wide the content area is in the canvas
    const leftPadPx  = mmToPx(this.margins.left)  * scale;
    const rightPadPx = mmToPx(this.margins.right)  * scale;
    const usedWidth  = canvasWidth - leftPadPx - rightPadPx;

    let yOffset   = 0;
    let pageCount = 0;
    let pageNum   = startPage;

    while (yOffset < canvasHeight) {
      if (!isFirst || pageCount > 0) {
        pdf.addPage();
      }

      const sliceHeight  = Math.min(contentHPx, canvasHeight - yOffset);
      const sliceCanvas  = document.createElement('canvas');
      sliceCanvas.width  = canvasWidth;
      sliceCanvas.height = sliceHeight;

      const ctx = sliceCanvas.getContext('2d');
      ctx.drawImage(canvas, 0, yOffset, canvasWidth, sliceHeight, 0, 0, canvasWidth, sliceHeight);

      const imgData      = sliceCanvas.toDataURL('image/jpeg', 0.92);
      const imgWidthMm   = this.contentWidthMm;
      const imgHeightMm  = (sliceHeight / canvasWidth) * imgWidthMm;

      const topOffset    = this.margins.top + (this.includeHeaders ? HEADER_HEIGHT_MM : 0);
      pdf.addImage(imgData, 'JPEG', this.margins.left, topOffset, imgWidthMm, imgHeightMm);

      if (this.includeHeaders) {
        this.addHeader(pdf, metadata, pageNum);
      }
      this.addFooter(pdf, metadata, pageNum, 0 /* total unknown at this stage */);

      yOffset   += contentHPx;
      pageCount += 1;
      pageNum   += 1;
    }

    return pageCount;
  }

  // -------------------------------------------------------------------------
  // Page Break Calculation
  // -------------------------------------------------------------------------

  /**
   * Calculates preferred page-break positions within a rendered container.
   * Avoids breaking inside code blocks, tables, and math blocks.
   *
   * @param {HTMLElement} element - The render container.
   * @returns {number[]} Array of y-positions (px) where page breaks are acceptable.
   */
  calculatePageBreaks(element) {
    const pageHeightPx = mmToPx(this.contentHeightMm);
    const totalHeight  = element.scrollHeight;
    const breaks       = [];

    // Collect protected regions (never break inside these)
    const protectedSelectors = [
      'pre', 'code', 'table', '.math', '.katex', '.MathJax',
      'figure', 'blockquote',
    ];
    const protected_ = Array.from(element.querySelectorAll(protectedSelectors.join(',')))
      .map((el) => {
        const rect = el.getBoundingClientRect();
        const containerRect = element.getBoundingClientRect();
        return {
          top:    rect.top    - containerRect.top,
          bottom: rect.bottom - containerRect.top,
        };
      });

    // Message boundaries (preferred break points)
    const messageEls = Array.from(element.querySelectorAll('.message-wrapper'));
    const messageBreaks = messageEls.map((el) => {
      const rect          = el.getBoundingClientRect();
      const containerRect = element.getBoundingClientRect();
      return rect.bottom - containerRect.top;
    });

    let currentPage = 1;
    while (currentPage * pageHeightPx < totalHeight) {
      const idealBreak = currentPage * pageHeightPx;

      // Find the nearest message boundary before idealBreak that doesn't intersect protected
      let bestBreak = idealBreak;

      // Try message boundaries first
      const candidates = messageBreaks.filter((y) => y <= idealBreak && y > (currentPage - 1) * pageHeightPx);
      if (candidates.length > 0) {
        bestBreak = candidates[candidates.length - 1];
      } else {
        // Fallback: move break up until we're outside all protected regions
        let probe = idealBreak;
        let safe  = false;
        while (probe > (currentPage - 1) * pageHeightPx && !safe) {
          const inProtected = protected_.some((r) => probe > r.top && probe < r.bottom);
          if (!inProtected) {
            safe = true;
          } else {
            probe -= 1;
          }
        }
        bestBreak = safe ? probe : idealBreak;
      }

      breaks.push(bestBreak);
      currentPage += 1;
    }

    return breaks;
  }

  // -------------------------------------------------------------------------
  // Header / Footer
  // -------------------------------------------------------------------------

  /**
   * Draws the page header onto the current PDF page.
   *
   * @param {jsPDF}           pdf        - The jsPDF document.
   * @param {ExportMetadata}  metadata   - Conversation metadata.
   * @param {number}          pageNumber - Current page number.
   */
  addHeader(pdf, metadata, pageNumber) {
    const y         = this.margins.top;
    const leftX     = this.margins.left;
    const rightX    = PAGE_WIDTH_MM - this.margins.right;
    const centerX   = PAGE_WIDTH_MM / 2;
    const headerBot = y + HEADER_HEIGHT_MM - 1;

    // Background bar
    pdf.setFillColor(this.theme === 'dark' ? 30 : 245, this.theme === 'dark' ? 30 : 245, this.theme === 'dark' ? 30 : 245);
    pdf.rect(this.margins.left, y - 1, this.contentWidthMm, HEADER_HEIGHT_MM, 'F');

    // Title (truncated to fit)
    const title    = (metadata?.title ?? 'ChatGPT Conversation').substring(0, 60);
    pdf.setFontSize(9);
    pdf.setFont('helvetica', 'bold');
    pdf.setTextColor(this.theme === 'dark' ? 220 : 40, this.theme === 'dark' ? 220 : 40, this.theme === 'dark' ? 220 : 40);
    pdf.text(title, leftX + 1, y + 5);

    // "ChatGPT Exporter" badge on the right
    pdf.setFontSize(7);
    pdf.setFont('helvetica', 'normal');
    pdf.setTextColor(120, 120, 120);
    pdf.text('ChatGPT Ultimate Exporter Pro', rightX, y + 5, { align: 'right' });

    // Separator line
    pdf.setDrawColor(180, 180, 180);
    pdf.setLineWidth(0.2);
    pdf.line(leftX, headerBot, rightX, headerBot);
  }

  /**
   * Draws the page footer onto the current PDF page.
   *
   * @param {jsPDF}           pdf         - The jsPDF document.
   * @param {ExportMetadata}  metadata    - Conversation metadata.
   * @param {number}          pageNumber  - Current page number.
   * @param {number}          totalPages  - Total page count (0 = unknown).
   */
  addFooter(pdf, metadata, pageNumber, totalPages) {
    const footerY   = PAGE_HEIGHT_MM - this.margins.bottom + 1;
    const leftX     = this.margins.left;
    const rightX    = PAGE_WIDTH_MM - this.margins.right;

    // Separator line
    pdf.setDrawColor(180, 180, 180);
    pdf.setLineWidth(0.2);
    pdf.line(leftX, footerY - 1, rightX, footerY - 1);

    // Export date (left)
    const dateStr = metadata?.exportDate
      ? new Date(metadata.exportDate).toLocaleDateString('en-US', { dateStyle: 'medium' })
      : new Date().toLocaleDateString('en-US', { dateStyle: 'medium' });

    pdf.setFontSize(7);
    pdf.setFont('helvetica', 'normal');
    pdf.setTextColor(130, 130, 130);
    pdf.text(`Exported: ${dateStr}`, leftX, footerY + 4);

    // Page number (right) — will be replaced by addPageNumbers() for accurate total
    const pageLabel = totalPages > 0
      ? `Page ${pageNumber} of ${totalPages}`
      : `Page ${pageNumber}`;
    pdf.text(pageLabel, rightX, footerY + 4, { align: 'right' });

    // Model info (center, if available)
    if (metadata?.model) {
      pdf.text(`Model: ${metadata.model}`, PAGE_WIDTH_MM / 2, footerY + 4, { align: 'center' });
    }
  }

  /**
   * Overwrites placeholder page numbers with accurate "Page X of Y" text.
   * Called once at the end after all pages have been added.
   *
   * @param {jsPDF}  pdf        - The jsPDF document.
   * @param {number} totalPages - Final total page count.
   */
  addPageNumbers(pdf, totalPages) {
    const footerY = PAGE_HEIGHT_MM - this.margins.bottom + 5;
    const rightX  = PAGE_WIDTH_MM - this.margins.right;

    for (let p = 1; p <= totalPages; p++) {
      pdf.setPage(p);
      // Erase old text by drawing a white rectangle over the right footer zone
      pdf.setFillColor(255, 255, 255);
      pdf.rect(PAGE_WIDTH_MM / 2, footerY - 3, rightX - PAGE_WIDTH_MM / 2, 5, 'F');

      pdf.setFontSize(7);
      pdf.setFont('helvetica', 'normal');
      pdf.setTextColor(130, 130, 130);
      pdf.text(`Page ${p} of ${totalPages}`, rightX, footerY, { align: 'right' });
    }
  }

  // -------------------------------------------------------------------------
  // Container & Styling
  // -------------------------------------------------------------------------

  /**
   * Creates an offscreen `<div>` containing rendered HTML for each message.
   *
   * @param {Message[]} messages - Messages to include in the container.
   * @returns {HTMLDivElement}
   */
  createRenderContainer(messages) {
    const container   = document.createElement('div');
    container.id      = `pdf-render-${Date.now()}`;
    container.className = 'pdf-render-container';

    const widthPx = mmToPx(this.contentWidthMm);
    container.style.cssText = [
      `width: ${widthPx}px`,
      'box-sizing: border-box',
      'overflow: hidden',
      'word-break: break-word',
      'font-family: "Segoe UI", Helvetica, Arial, sans-serif',
    ].join(';');

    for (const [i, msg] of messages.entries()) {
      const wrapper       = document.createElement('div');
      wrapper.className   = 'message-wrapper';
      wrapper.dataset.role = msg.role;
      wrapper.dataset.idx  = String(i);

      // Role header
      const header     = document.createElement('div');
      header.className = 'message-header';
      header.textContent = msg.role === 'user'
        ? '👤 You'
        : msg.role === 'assistant'
        ? '🤖 ChatGPT'
        : '⚙️ System';

      // Content body
      const body = document.createElement('div');
      body.className = 'message-body';
      body.innerHTML = msg.htmlContent ?? msg.html ?? msg.content ?? '';

      // Gap spacer
      const spacer       = document.createElement('div');
      spacer.className   = 'message-spacer';
      spacer.style.height = `${mmToPx(MESSAGE_GAP_MM)}px`;

      wrapper.appendChild(header);
      wrapper.appendChild(body);
      container.appendChild(wrapper);
      container.appendChild(spacer);
    }

    return container;
  }

  /**
   * Applies print-optimised CSS to the render container.
   *
   * @param {HTMLDivElement}       container - Render container element.
   * @param {'light'|'dark'} theme - Colour theme.
   */
  applyPdfStyles(container, theme) {
    const isDark = theme === 'dark';

    const style = document.createElement('style');
    style.textContent = `
      .pdf-render-container {
        background: ${isDark ? '#1e1e1e' : '#ffffff'};
        color:      ${isDark ? '#d4d4d4' : '#1a1a1a'};
        padding:    0;
        margin:     0;
        line-height: 1.6;
        font-size:  11pt;
      }

      .message-wrapper {
        padding:       10px 0;
        border-bottom: 1px solid ${isDark ? '#333' : '#e5e5e5'};
        page-break-inside: avoid;
      }

      .message-wrapper[data-role="user"] .message-header {
        color: ${isDark ? '#60a5fa' : '#1d4ed8'};
      }

      .message-wrapper[data-role="assistant"] .message-header {
        color: ${isDark ? '#34d399' : '#065f46'};
      }

      .message-wrapper[data-role="system"] .message-header {
        color: ${isDark ? '#f59e0b' : '#92400e'};
      }

      .message-header {
        font-size:     13pt;
        font-weight:   bold;
        margin-bottom: 6px;
      }

      .message-body {
        font-size:   11pt;
        line-height: 1.65;
      }

      .message-body p {
        margin: 0 0 8px 0;
      }

      .message-body h1, .message-body h2, .message-body h3,
      .message-body h4, .message-body h5, .message-body h6 {
        margin: 10px 0 4px 0;
        font-weight: bold;
        page-break-after: avoid;
      }

      .message-body h1 { font-size: 18pt; }
      .message-body h2 { font-size: 15pt; }
      .message-body h3 { font-size: 13pt; }

      .message-body code {
        font-family:      "Courier New", Courier, monospace;
        font-size:        9.5pt;
        background:       ${isDark ? '#2d2d2d' : '#f3f4f6'};
        padding:          1px 4px;
        border-radius:    3px;
      }

      .message-body pre {
        background:       ${isDark ? '#2d2d2d' : '#f3f4f6'};
        border:           1px solid ${isDark ? '#444' : '#d1d5db'};
        border-radius:    6px;
        padding:          10px 12px;
        overflow-x:       auto;
        white-space:      pre-wrap;
        word-break:       break-all;
        font-size:        9pt;
        page-break-inside: avoid;
        margin:           8px 0;
      }

      .message-body pre code {
        background: transparent;
        padding:    0;
      }

      .message-body table {
        width:           100%;
        border-collapse: collapse;
        margin:          8px 0;
        font-size:       10pt;
        page-break-inside: avoid;
      }

      .message-body th {
        background:   ${isDark ? '#374151' : '#e5e7eb'};
        padding:      6px 10px;
        text-align:   left;
        font-weight:  bold;
        border:       1px solid ${isDark ? '#4b5563' : '#d1d5db'};
      }

      .message-body td {
        padding: 5px 10px;
        border:  1px solid ${isDark ? '#4b5563' : '#d1d5db'};
      }

      .message-body tr:nth-child(even) td {
        background: ${isDark ? '#27282b' : '#f9fafb'};
      }

      .message-body blockquote {
        border-left: 4px solid ${isDark ? '#6b7280' : '#9ca3af'};
        margin:      6px 0 6px 0;
        padding:     4px 12px;
        color:       ${isDark ? '#9ca3af' : '#6b7280'};
        font-style:  italic;
        page-break-inside: avoid;
      }

      .message-body ul, .message-body ol {
        padding-left: 24px;
        margin:       4px 0;
      }

      .message-body li {
        margin-bottom: 3px;
      }

      .message-body a {
        color:           ${isDark ? '#60a5fa' : '#2563eb'};
        text-decoration: underline;
      }

      .message-body img {
        max-width:  100%;
        height:     auto;
        border-radius: 4px;
      }

      .message-body .katex, .message-body .math {
        page-break-inside: avoid;
        overflow-x:        hidden;
      }

      .message-spacer {
        display: block;
      }
    `;

    container.insertBefore(style, container.firstChild);
  }

  /**
   * Applies token-level syntax-highlighting CSS (Prism-compatible).
   *
   * @param {HTMLDivElement} container - Render container.
   */
  _applySyntaxStyles(container) {
    const style = document.createElement('style');
    style.textContent = `
      .token.comment,  .token.prolog, .token.doctype, .token.cdata  { color: #6a9955; }
      .token.punctuation                                              { color: #d4d4d4; }
      .token.property, .token.tag, .token.boolean,
      .token.number,   .token.constant, .token.symbol, .token.deleted{ color: #b5cea8; }
      .token.selector, .token.attr-name, .token.string,
      .token.char,     .token.builtin, .token.inserted               { color: #ce9178; }
      .token.operator, .token.entity, .token.url,
      .language-css .token.string, .style .token.string              { color: #d4d4d4; }
      .token.atrule,   .token.attr-value, .token.keyword             { color: #569cd6; }
      .token.function, .token.class-name                             { color: #dcdcaa; }
      .token.regex,    .token.important, .token.variable             { color: #d16969; }
    `;
    container.insertBefore(style, container.firstChild);
  }

  // -------------------------------------------------------------------------
  // Element Pre-processing
  // -------------------------------------------------------------------------

  /**
   * Splits elements whose height exceeds a single PDF page into multiple
   * smaller elements so they can be sliced without losing content.
   *
   * @param {HTMLDivElement} container - Render container.
   */
  splitLongElements(container) {
    const maxHeightPx = mmToPx(this.contentHeightMm) * this.getOptimalScale(this.quality);

    // Target paragraph-level elements inside message bodies
    const paragraphs = Array.from(container.querySelectorAll('.message-body p, .message-body li'));

    for (const el of paragraphs) {
      if (el.scrollHeight > maxHeightPx) {
        // Force the element to allow breaking by removing page-break-inside: avoid
        el.style.pageBreakInside = 'auto';
        el.style.breakInside     = 'auto';
      }
    }
  }

  /**
   * Ensures code blocks do not overflow the page width; applies word wrapping.
   *
   * @param {HTMLDivElement} container - Render container.
   */
  fixCodeBlockOverflow(container) {
    const pres = Array.from(container.querySelectorAll('pre'));
    for (const pre of pres) {
      pre.style.whiteSpace  = 'pre-wrap';
      pre.style.wordBreak   = 'break-all';
      pre.style.overflowX   = 'hidden';
      pre.style.maxWidth    = '100%';

      const codes = pre.querySelectorAll('code');
      for (const code of codes) {
        code.style.whiteSpace = 'pre-wrap';
        code.style.wordBreak  = 'break-all';
      }
    }
  }

  // -------------------------------------------------------------------------
  // html2canvas Wrapper
  // -------------------------------------------------------------------------

  /**
   * Renders an element to a canvas via html2canvas.
   *
   * @param {HTMLElement} element        - The element to render.
   * @param {Object}      [options={}]   - html2canvas options.
   * @returns {Promise<HTMLCanvasElement>}
   */
  async renderWithHtml2Canvas(element, options = {}) {
    try {
      return await html2canvas(element, options);
    } catch (err) {
      this.logger.error('[PdfExporter] html2canvas failed:', err);
      throw err;
    }
  }

  // -------------------------------------------------------------------------
  // Scale & Merge
  // -------------------------------------------------------------------------

  /**
   * Returns the canvas pixel scale factor for the given quality level.
   *
   * @param {1|2|3} quality
   * @returns {number} Scale factor (1, 2, or 3).
   */
  getOptimalScale(quality) {
    return SCALE_MAP[quality] ?? 2;
  }

  /**
   * Merges multiple jsPDF documents into a single document.
   * Each chunk document is appended page-by-page.
   *
   * @param {jsPDF[]} chunks - Array of jsPDF instances to merge.
   * @returns {jsPDF} Merged jsPDF document.
   */
  mergePdfChunks(chunks) {
    if (chunks.length === 0) {
      return this._createPdfDocument();
    }
    if (chunks.length === 1) {
      return chunks[0];
    }

    const merged = this._createPdfDocument();
    // jsPDF doesn't expose a direct merge API; we work around by re-drawing pages
    // via the internal page copying mechanism available in jsPDF ≥ 2.x.
    for (const [ci, chunk] of chunks.entries()) {
      const pageCount = chunk.internal.getNumberOfPages();
      for (let p = 1; p <= pageCount; p++) {
        if (ci !== 0 || p !== 1) {
          merged.addPage();
        }
        // Copy the raw page content streams
        const srcPage = chunk.internal.pages[p];
        if (srcPage) {
          merged.internal.pages[merged.internal.getNumberOfPages()] = srcPage;
        }
      }
    }
    return merged;
  }

  // -------------------------------------------------------------------------
  // Internal Helpers
  // -------------------------------------------------------------------------

  /**
   * Creates and configures a new jsPDF document with the exporter's settings.
   *
   * @returns {jsPDF}
   */
  _createPdfDocument() {
    return new jsPDF({
      orientation: this.orientation,
      unit:        'mm',
      format:      'a4',
      compress:    true,
    });
  }

  /**
   * Returns a minimal console-based logger.
   * @returns {Object}
   */
  _defaultLogger() {
    return {
      debug: (...a) => console.debug('[PdfExporter]', ...a),
      info:  (...a) => console.info('[PdfExporter]', ...a),
      warn:  (...a) => console.warn('[PdfExporter]', ...a),
      error: (...a) => console.error('[PdfExporter]', ...a),
    };
  }
}

export default PdfExporter;
