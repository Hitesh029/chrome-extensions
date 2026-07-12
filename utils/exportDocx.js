/**
 * @fileoverview DOCX Exporter for ChatGPT Ultimate Exporter Pro
 * Converts ChatGPT conversations to a fully styled .docx document using the
 * 'docx' npm package. Supports code blocks, tables, images, math, hyperlinks,
 * and rich inline formatting.
 *
 * @module utils/exportDocx
 */

import {
  Document,
  Paragraph,
  TextRun,
  Table,
  TableRow,
  TableCell,
  HeadingLevel,
  AlignmentType,
  BorderStyle,
  ShadingType,
  ImageRun,
  HyperlinkType,
  PageBreak,
  convertInchesToTwip,
  convertMillimetersToTwip,
  Packer,
  Header,
  Footer,
  PageNumber,
  NumberFormat,
  WidthType,
  TableLayoutType,
  TableBorders,
  VerticalAlign,
  ExternalHyperlink,
  InternalHyperlink,
  BookmarkStart,
  BookmarkEnd,
  SymbolRun,
  Tab,
  LineRuleType,
  UnderlineType,
  PageBreakBefore,
} from 'docx';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Default document fonts */
const FONT_BODY = 'Calibri';
const FONT_CODE = 'Courier New';
const FONT_HEADING = 'Calibri Light';

/** Point sizes (half-points for docx) */
const PT = (pt) => pt * 2; // docx uses half-points

const SIZE_TITLE       = PT(24);
const SIZE_HEADING1    = PT(18);
const SIZE_HEADING2    = PT(15);
const SIZE_HEADING3    = PT(13);
const SIZE_ROLE_HEADER = PT(14);
const SIZE_BODY        = PT(11);
const SIZE_CODE        = PT(9);
const SIZE_SMALL       = PT(8);

/** Colours */
const COLOR_USER        = '1D4ED8'; // blue-700
const COLOR_ASSISTANT   = '065F46'; // emerald-800
const COLOR_SYSTEM      = '92400E'; // amber-800
const COLOR_LINK        = '2563EB'; // blue-600
const COLOR_CODE_BG     = 'F3F4F6'; // gray-100
const COLOR_TABLE_HDR   = 'E5E7EB'; // gray-200
const COLOR_BORDER      = 'D1D5DB'; // gray-300
const COLOR_BLOCKQUOTE  = '9CA3AF'; // gray-400
const COLOR_TEXT_MAIN   = '111827'; // gray-900
const COLOR_TEXT_MUTED  = '6B7280'; // gray-500
const COLOR_TITLE_BG    = 'EFF6FF'; // blue-50

/** Twip helpers */
const MM = (mm) => convertMillimetersToTwip(mm);
const IN = (inches) => convertInchesToTwip(inches);

/** Page margins */
const MARGIN_TOP    = MM(25);
const MARGIN_BOTTOM = MM(20);
const MARGIN_LEFT   = MM(25);
const MARGIN_RIGHT  = MM(25);

/** How many messages before inserting a page break */
const PAGE_BREAK_INTERVAL = 5;

// ---------------------------------------------------------------------------
// Simple HTML parser utilities
// ---------------------------------------------------------------------------

/**
 * Strips all HTML tags from a string, returning plain text.
 * @param {string} html
 * @returns {string}
 */
function stripHtml(html) {
  if (!html) return '';
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .trim();
}

/**
 * Decodes common HTML entities.
 * @param {string} text
 * @returns {string}
 */
function decodeEntities(text) {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

/**
 * Minimal HTML tokeniser. Returns an array of token objects.
 * @param {string} html
 * @returns {Array<{type:'text'|'open'|'close'|'self', tag:string, attrs:Object, text:string}>}
 */
function tokeniseHtml(html) {
  const tokens  = [];
  const tagRe   = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)([^>]*)(\/?)\s*>/g;
  let lastIndex = 0;
  let match;

  while ((match = tagRe.exec(html)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ type: 'text', text: decodeEntities(html.slice(lastIndex, match.index)) });
    }
    const isSelfClosing = match[1] === '/' ? false : match[4] === '/';
    const isClose       = match[1] === '/';
    const tag           = match[2].toLowerCase();
    const attrsStr      = match[3].trim();
    const attrs         = {};

    // Parse attributes
    const attrRe = /([a-zA-Z\-:]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|(\S+))/g;
    let attrMatch;
    while ((attrMatch = attrRe.exec(attrsStr)) !== null) {
      attrs[attrMatch[1].toLowerCase()] = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? '';
    }

    tokens.push({
      type: isClose ? 'close' : isSelfClosing ? 'self' : 'open',
      tag,
      attrs,
      text: '',
    });

    lastIndex = tagRe.lastIndex;
  }

  if (lastIndex < html.length) {
    tokens.push({ type: 'text', text: decodeEntities(html.slice(lastIndex)) });
  }

  return tokens;
}

// ---------------------------------------------------------------------------
// DocxExporter
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} DocxExporterOptions
 * @property {boolean} [includeMetadata=true]  - Include a title page.
 * @property {boolean} [embedImages=true]       - Embed base64 images.
 * @property {number}  [imageQuality=0.85]      - JPEG quality for images (0-1).
 * @property {Object}  [logger]                 - Logger instance.
 */

/**
 * @typedef {Object} ExportMetadata
 * @property {string} title       - Conversation title.
 * @property {string} exportDate  - ISO date string.
 * @property {string} [model]     - LLM model identifier.
 * @property {string} [url]       - Source URL.
 * @property {number} [messageCount] - Total message count.
 */

/**
 * @typedef {Object} Message
 * @property {string}  role     - 'user' | 'assistant' | 'system'
 * @property {string}  content  - HTML-formatted message content.
 * @property {number}  [index]  - Zero-based message index.
 * @property {Object}  [metadata] - Per-message metadata.
 */

/**
 * DOCX exporter that converts ChatGPT conversations to Microsoft Word documents.
 *
 * @example
 * const exporter = new DocxExporter({ includeMetadata: true, embedImages: true });
 * const bytes = await exporter.export(messages, metadata);
 * // bytes is a Uint8Array containing the .docx file
 */
export class DocxExporter {
  /**
   * @param {DocxExporterOptions} [options={}]
   */
  constructor(options = {}) {
    this.includeMetadata = options.includeMetadata !== false;
    this.embedImages     = options.embedImages !== false;
    this.imageQuality    = options.imageQuality ?? 0.85;
    this.logger          = options.logger ?? this._defaultLogger();

    /** @type {Map<string, {data: Uint8Array, width: number, height: number}>} */
    this._imageCache = new Map();
    /** @type {number} Internal bookmark counter */
    this._bookmarkId = 0;
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Exports an array of messages to a .docx Uint8Array.
   *
   * @param {Message[]}      messages  - Array of conversation messages.
   * @param {ExportMetadata} metadata  - Conversation metadata.
   * @returns {Promise<Uint8Array>}
   */
  async export(messages, metadata) {
    this.logger.info(`[DocxExporter] Exporting ${messages.length} messages`);

    if (this.embedImages) {
      await this._preloadImages(messages);
    }

    const doc   = await this.createDocument(messages, metadata);
    const blob = await Packer.toBlob(doc);

    this.logger.info('[DocxExporter] Export complete');
    return blob;
  }

  // -------------------------------------------------------------------------
  // Document Assembly
  // -------------------------------------------------------------------------

  /**
   * Creates the docx Document with all sections.
   *
   * @param {Message[]}      messages
   * @param {ExportMetadata} metadata
   * @returns {Promise<Document>}
   */
  async createDocument(messages, metadata) {
    const children = [];

    // Title page
    if (this.includeMetadata) {
      children.push(...this.createTitleSection(metadata));
    }

    // Messages
    for (const [idx, msg] of messages.entries()) {
      // Periodic page breaks (every PAGE_BREAK_INTERVAL messages after the first)
      if (idx > 0 && idx % PAGE_BREAK_INTERVAL === 0) {
        children.push(
          new Paragraph({
            children: [new PageBreak()],
            spacing:  { before: 0, after: 0 },
          }),
        );
      }

      try {
        const msgBlocks = await this.createMessage(msg, idx);
        children.push(...msgBlocks);
      } catch (err) {
        this.logger.error(`Failed to process message index ${idx} (role: ${msg.role}):`, err);
        throw new Error(`Failed to generate DOCX at message ${idx + 1}. Error: ${err.message || err.toString()}`);
      }
    }

    return new Document({
      creator:     'ChatGPT Ultimate Exporter Pro',
      title:       metadata?.title ?? 'ChatGPT Conversation',
      description: `Exported on ${metadata?.exportDate ?? new Date().toISOString()}`,
      subject:     'ChatGPT Conversation Export',
      keywords:    'chatgpt, conversation, export',
      styles:      { paragraphStyles: this.applyDocumentStyles() },
      numbering:   { config: this._buildNumberingConfig() },
      sections: [
        {
          properties: {
            page: {
              margin:      this.getPageMargins(),
              size:        { width: MM(210), height: MM(297) },  // A4
            },
          },
          headers: {
            default: this._buildHeader(metadata),
          },
          footers: {
            default: this._buildFooter(metadata),
          },
          children,
        },
      ],
    });
  }

  // -------------------------------------------------------------------------
  // Title Section
  // -------------------------------------------------------------------------

  /**
   * Creates the title page paragraphs.
   *
   * @param {ExportMetadata} metadata
   * @returns {Paragraph[]}
   */
  createTitleSection(metadata) {
    const title     = metadata?.title ?? 'ChatGPT Conversation';
    const dateStr   = metadata?.exportDate
      ? new Date(metadata.exportDate).toLocaleDateString('en-US', { dateStyle: 'long' })
      : new Date().toLocaleDateString('en-US', { dateStyle: 'long' });
    const model     = metadata?.model ?? '';
    const msgCount  = metadata?.messageCount ?? 0;

    const paragraphs = [];

    // Decorative spacer
    paragraphs.push(new Paragraph({ text: '', spacing: { before: 0, after: MM(10) } }));

    // App brand
    paragraphs.push(
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing:   { before: 0, after: MM(3) },
        children: [
          new TextRun({
            text:      'ChatGPT Ultimate Exporter Pro',
            font:      FONT_HEADING,
            size:      PT(11),
            color:     COLOR_TEXT_MUTED,
            italics:   true,
          }),
        ],
      }),
    );

    // Main title
    paragraphs.push(
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing:   { before: MM(3), after: MM(5) },
        shading:   { type: ShadingType.CLEAR, fill: COLOR_TITLE_BG },
        children: [
          new TextRun({
            text:  title,
            font:  FONT_HEADING,
            size:  SIZE_TITLE,
            bold:  true,
            color: COLOR_TEXT_MAIN,
          }),
        ],
      }),
    );

    // Metadata rows
    const metaRows = [
      ['📅 Exported', dateStr],
      ...(model     ? [['🤖 Model',    model]]                         : []),
      ...(msgCount  ? [['💬 Messages', String(msgCount)]]              : []),
      ...(metadata?.url ? [['🔗 Source', metadata.url]]               : []),
    ];

    for (const [label, value] of metaRows) {
      paragraphs.push(
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing:   { before: MM(1), after: MM(1) },
          children: [
            new TextRun({ text: `${label}: `, font: FONT_BODY, size: SIZE_BODY, bold: true, color: COLOR_TEXT_MUTED }),
            new TextRun({ text: value, font: FONT_BODY, size: SIZE_BODY, color: COLOR_TEXT_MAIN }),
          ],
        }),
      );
    }

    // Divider paragraph (simulated with a bottom border)
    paragraphs.push(
      new Paragraph({
        text:    '',
        spacing: { before: MM(5), after: MM(5) },
        border: {
          bottom: { style: BorderStyle.SINGLE, size: 6, color: COLOR_BORDER, space: 1 },
        },
      }),
    );

    // Force conversation content to start on a new page
    paragraphs.push(
      new Paragraph({
        children: [new PageBreak()],
        spacing:  { before: 0, after: 0 },
      }),
    );

    return paragraphs;
  }

  // -------------------------------------------------------------------------
  // Message Rendering
  // -------------------------------------------------------------------------

  /**
   * Converts a single message to an array of docx block elements.
   *
   * @param {Message} message - The message to render.
   * @param {number}  index   - Zero-based message index.
   * @returns {Promise<Array<Paragraph|Table>>}
   */
  async createMessage(message, index) {
    const blocks = [];

    // Role header
    blocks.push(...this.renderMessageHeader(message.role, index));

    // Parse the HTML content into structured blocks
    const contentBlocks = await this._parseHtmlContent(message.htmlContent ?? message.html ?? message.content ?? '');
    blocks.push(...contentBlocks);

    // Spacing after message
    blocks.push(
      new Paragraph({
        text:    '',
        spacing: { before: MM(2), after: MM(2) },
        border: {
          bottom: { style: BorderStyle.SINGLE, size: 2, color: COLOR_BORDER, space: 1 },
        },
      }),
    );

    return blocks;
  }

  createBlockquote(html) {
    const runs = this.processInlineFormatting(html);
    return new Paragraph({
      style:   'Blockquote',
      spacing: { before: MM(2), after: MM(2) },
      border:  { left: { style: BorderStyle.SINGLE, size: 12, color: COLOR_BORDER, space: 10 } },
      children: runs.length > 0 ? runs : [new TextRun({ text: '' })],
    });
  }

  /**
   * Creates styled role-header paragraphs.
   *
   * @param {'user'|'assistant'|'system'} role
   * @param {number} index
   * @returns {Paragraph[]}
   */
  renderMessageHeader(role, index) {
    const { label, color, emoji } = (() => {
      switch (role) {
        case 'user':
          return { label: 'You',      color: COLOR_USER,      emoji: '👤' };
        case 'assistant':
          return { label: 'ChatGPT',  color: COLOR_ASSISTANT, emoji: '🤖' };
        case 'system':
          return { label: 'System',   color: COLOR_SYSTEM,    emoji: '⚙️' };
        default:
          return { label: role,       color: COLOR_TEXT_MUTED, emoji: '💬' };
      }
    })();

    return [
      new Paragraph({
        spacing: { before: MM(4), after: MM(1) },
        children: [
          new TextRun({
            text:  `${emoji} ${label}`,
            font:  FONT_BODY,
            size:  SIZE_ROLE_HEADER,
            bold:  true,
            color,
          }),
          new TextRun({
            text:  `  #${index + 1}`,
            font:  FONT_BODY,
            size:  SIZE_SMALL,
            color: COLOR_TEXT_MUTED,
          }),
        ],
      }),
    ];
  }

  // -------------------------------------------------------------------------
  // HTML Content Parser
  // -------------------------------------------------------------------------

  /**
   * Parses an HTML string into an array of docx block elements.
   * Handles: p, h1-h6, pre/code, table, blockquote, ul/ol, img, math.
   *
   * @param {string} html
   * @returns {Promise<Array<Paragraph|Table>>}
   */
  async _parseHtmlContent(html) {
    if (!html?.trim()) {
      return [new Paragraph({ text: '', spacing: { before: 0, after: MM(1) } })];
    }

    const blocks = [];

    // Normalise line breaks
    const normalised = html
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n');

    // Split on block-level tags
    const blockRe = /<(h[1-6]|p|pre|table|blockquote|ul|ol|div|figure|math|section)[^>]*>[\s\S]*?<\/\1>/gi;
    let lastEnd   = 0;
    let match;
    const segments = [];

    while ((match = blockRe.exec(normalised)) !== null) {
      if (match.index > lastEnd) {
        const interstitial = normalised.slice(lastEnd, match.index).trim();
        if (interstitial) {
          segments.push({ type: 'inline', html: interstitial });
        }
      }
      const tag = match[1].toLowerCase();
      segments.push({ type: tag, html: match[0] });
      lastEnd = blockRe.lastIndex;
    }

    if (lastEnd < normalised.length) {
      const tail = normalised.slice(lastEnd).trim();
      if (tail) {
        segments.push({ type: 'inline', html: tail });
      }
    }

    // If no block elements found, treat whole content as inline
    if (segments.length === 0) {
      segments.push({ type: 'inline', html: normalised });
    }

    for (const seg of segments) {
      const rendered = await this._renderSegment(seg.type, seg.html);
      blocks.push(...rendered);
    }

    return blocks;
  }

  /**
   * Dispatches a segment to the appropriate renderer.
   *
   * @param {string} type - Block type tag or 'inline'.
   * @param {string} html - Raw HTML for the segment.
   * @returns {Promise<Array<Paragraph|Table>>}
   */
  async _renderSegment(type, html) {
    try {
      switch (type) {
        case 'h1': return [this.createHeading(stripHtml(html), 1)];
        case 'h2': return [this.createHeading(stripHtml(html), 2)];
        case 'h3': return [this.createHeading(stripHtml(html), 3)];
        case 'h4': return [this.createHeading(stripHtml(html), 4)];
        case 'h5': return [this.createHeading(stripHtml(html), 5)];
        case 'h6': return [this.createHeading(stripHtml(html), 6)];
        case 'pre':
          return this._renderPreBlock(html);
        case 'table':
          return [this._renderTable(html)];
        case 'blockquote':
          return this._renderBlockquote(html);
        case 'ul':
          return this._renderList(html, false);
        case 'ol':
          return this._renderList(html, true);
        case 'math':
          return [this.createMathBlock(stripHtml(html))];
        case 'figure':
          return await this._renderFigure(html);
        default:
          return [this.createParagraph(html)];
      }
    } catch (err) {
      this.logger.warn(`[DocxExporter] Failed to render segment type="${type}":`, err);
      return [this.createParagraph(stripHtml(html))];
    }
  }

  // -------------------------------------------------------------------------
  // Block Renderers
  // -------------------------------------------------------------------------

  /**
   * Renders a `<pre>` block as a shaded code paragraph.
   *
   * @param {string} html
   * @returns {Paragraph[]}
   */
  _renderPreBlock(html) {
    // Extract language hint from class
    const langMatch = html.match(/class="[^"]*language-([a-zA-Z0-9+#\-]+)/);
    const lang      = langMatch ? langMatch[1] : '';

    // Extract raw code text
    const codeMatch  = html.match(/<code[^>]*>([\s\S]*?)<\/code>/i);
    const rawCode    = codeMatch ? stripHtml(codeMatch[1]) : stripHtml(html);
    const lines      = rawCode.split('\n');

    const paragraphs = [];

    // Language label
    if (lang) {
      paragraphs.push(
        new Paragraph({
          spacing: { before: MM(3), after: 0 },
          shading: { type: ShadingType.CLEAR, fill: 'D1D5DB' },
          children: [
            new TextRun({
              text:    lang.toUpperCase(),
              font:    FONT_CODE,
              size:    SIZE_SMALL,
              bold:    true,
              color:   COLOR_TEXT_MUTED,
            }),
          ],
        }),
      );
    }

    // Code body — each line as its own paragraph so long lines wrap cleanly
    for (const [lineIdx, line] of lines.entries()) {
      const isLast    = lineIdx === lines.length - 1;
      const isFirst   = lineIdx === 0;
      paragraphs.push(
        this.createCodeBlock(line, {
          isFirst: isFirst && !lang,
          isLast,
        }),
      );
    }

    return paragraphs;
  }

  /**
   * Creates a single code-block paragraph (one line of code).
   *
   * @param {string} codeLine - One line of source code.
   * @param {{isFirst?:boolean, isLast?:boolean}} [flags]
   * @returns {Paragraph}
   */
  createCodeBlock(codeLine, flags = {}) {
    return new Paragraph({
      spacing: {
        before: flags.isFirst ? MM(3) : 0,
        after:  flags.isLast  ? MM(3) : 0,
        line:   240, // single line
        lineRule: LineRuleType.AUTO,
      },
      shading: {
        type: ShadingType.CLEAR,
        fill: COLOR_CODE_BG,
      },
      border: {
        left:   flags.isFirst || !flags.isLast ? { style: BorderStyle.SINGLE, size: 12, color: COLOR_BORDER, space: 5 } : undefined,
        top:    flags.isFirst ? { style: BorderStyle.SINGLE, size: 4, color: COLOR_BORDER, space: 1 } : undefined,
        bottom: flags.isLast  ? { style: BorderStyle.SINGLE, size: 4, color: COLOR_BORDER, space: 1 } : undefined,
        right:  flags.isFirst || !flags.isLast ? { style: BorderStyle.SINGLE, size: 4, color: COLOR_BORDER, space: 1 } : undefined,
      },
      children: [
        new TextRun({
          text:          codeLine === '' ? ' ' : codeLine,
          font:          FONT_CODE,
          size:          SIZE_CODE,
          color:         COLOR_TEXT_MAIN,
          preserveSpace: true,
        }),
      ],
    });
  }

  /**
   * Renders a `<blockquote>` element.
   *
   * @param {string} html
   * @returns {Paragraph[]}
   */
  _renderBlockquote(html) {
    const inner = html.replace(/^<blockquote[^>]*>|<\/blockquote>$/gi, '').trim();
    const text  = stripHtml(inner);
    const lines = text.split('\n').filter(Boolean);

    return lines.map(
      (line) =>
        new Paragraph({
          indent:  { left: MM(8) },
          spacing: { before: MM(1), after: MM(1) },
          border: {
            left: { style: BorderStyle.SINGLE, size: 12, color: COLOR_BLOCKQUOTE, space: 4 },
          },
          children: [
            new TextRun({
              text:    line,
              font:    FONT_BODY,
              size:    SIZE_BODY,
              italics: true,
              color:   COLOR_TEXT_MUTED,
            }),
          ],
        }),
    );
  }

  /**
   * Renders `<ul>` or `<ol>` lists.
   *
   * @param {string}  html
   * @param {boolean} ordered - True for ordered list.
   * @returns {Paragraph[]}
   */
  _renderList(html, ordered) {
    const itemRe = /<li[^>]*>([\s\S]*?)<\/li>/gi;
    const paragraphs = [];
    let match;
    let counter = 1;

    while ((match = itemRe.exec(html)) !== null) {
      const text   = stripHtml(match[1]).trim();
      const bullet = ordered ? `${counter++}.  ` : '•  ';

      paragraphs.push(
        new Paragraph({
          indent:  { left: MM(8), hanging: MM(5) },
          spacing: { before: MM(0.5), after: MM(0.5) },
          children: [
            new TextRun({ text: bullet, font: FONT_BODY, size: SIZE_BODY, bold: ordered }),
            ...this.processInlineFormatting(text),
          ],
        }),
      );
    }

    return paragraphs;
  }

  /**
   * Renders a `<figure>` element containing an image.
   *
   * @param {string} html
   * @returns {Promise<Paragraph[]>}
   */
  async _renderFigure(html) {
    const imgMatch = html.match(/<img[^>]+>/i);
    if (!imgMatch) {
      return [this.createParagraph(stripHtml(html))];
    }
    return this._renderImg(imgMatch[0]);
  }

  /**
   * Renders an `<img>` tag.
   *
   * @param {string} imgHtml
   * @returns {Promise<Paragraph[]>}
   */
  async _renderImg(imgHtml) {
    const srcMatch = imgHtml.match(/src="([^"]+)"/i);
    const altMatch = imgHtml.match(/alt="([^"]*)"/i);
    const src  = srcMatch?.[1] ?? '';
    const alt  = altMatch?.[1] ?? 'Image';

    if (!this.embedImages || !src) {
      return [
        new Paragraph({
          children: [
            new TextRun({ text: `[Image: ${alt}]`, font: FONT_BODY, size: SIZE_BODY, italics: true, color: COLOR_TEXT_MUTED }),
          ],
        }),
      ];
    }

    try {
      const imgData = await this._fetchImageData(src);
      if (!imgData) throw new Error('No image data');

      return [
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing:   { before: MM(3), after: MM(3) },
          children: [
            new ImageRun({
              data:              imgData.data,
              transformation: {
                width:  imgData.width  ?? 400,
                height: imgData.height ?? 300,
              },
              altText: { name: alt, description: alt, title: alt },
            }),
          ],
        }),
      ];
    } catch (err) {
      this.logger.warn('[DocxExporter] Could not embed image:', src, err);
      return [
        new Paragraph({
          children: [
            new TextRun({ text: `[Image: ${alt}]`, font: FONT_BODY, size: SIZE_BODY, italics: true, color: COLOR_TEXT_MUTED }),
          ],
        }),
      ];
    }
  }

  // -------------------------------------------------------------------------
  // Table Renderer
  // -------------------------------------------------------------------------

  /**
   * Converts an HTML `<table>` into a docx Table.
   *
   * @param {string} html - The full `<table>…</table>` HTML.
   * @returns {Table}
   */
  createTable(html) {
    return this._renderTable(html);
  }

  /**
   * Internal table renderer.
   *
   * @param {string} html
   * @returns {Table}
   */
  _renderTable(html) {
    const rowRe  = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    const cellRe = /<(td|th)[^>]*>([\s\S]*?)<\/\1>/gi;

    const rows = [];
    let rowMatch;

    while ((rowMatch = rowRe.exec(html)) !== null) {
      const rowHtml = rowMatch[1];
      const cells   = [];
      let cellMatch;

      while ((cellMatch = cellRe.exec(rowHtml)) !== null) {
        const isHeader  = cellMatch[1].toLowerCase() === 'th';
        const cellText  = stripHtml(cellMatch[2]).trim();

        cells.push(
          new TableCell({
            verticalAlign: VerticalAlign.CENTER,
            shading: isHeader
              ? { type: ShadingType.CLEAR, fill: COLOR_TABLE_HDR }
              : undefined,
            borders: {
              top:    { style: BorderStyle.SINGLE, size: 4, color: COLOR_BORDER },
              bottom: { style: BorderStyle.SINGLE, size: 4, color: COLOR_BORDER },
              left:   { style: BorderStyle.SINGLE, size: 4, color: COLOR_BORDER },
              right:  { style: BorderStyle.SINGLE, size: 4, color: COLOR_BORDER },
            },
            children: [
              new Paragraph({
                spacing: { before: MM(1.5), after: MM(1.5) },
                children: [
                  new TextRun({
                    text:  cellText,
                    font:  FONT_BODY,
                    size:  SIZE_BODY,
                    bold:  isHeader,
                    color: COLOR_TEXT_MAIN,
                  }),
                ],
              }),
            ],
          }),
        );
      }

      if (cells.length > 0) {
        rows.push(
          new TableRow({
            tableHeader: rows.length === 0 && html.includes('<th'),
            children:    cells,
          }),
        );
      }
    }

    if (rows.length === 0) {
      // Fallback: empty table
      return new Table({
        rows: [
          new TableRow({
            children: [
              new TableCell({
                children: [new Paragraph({ text: '(empty table)' })],
              }),
            ],
          }),
        ],
        width: { size: 100, type: WidthType.PERCENTAGE },
      });
    }

    return new Table({
      rows,
      width:       { size: 100, type: WidthType.PERCENTAGE },
      layout:      TableLayoutType.FIXED,
      margins: {
        top:    MM(1),
        bottom: MM(1),
        left:   MM(2),
        right:  MM(2),
      },
    });
  }

  // -------------------------------------------------------------------------
  // Image Handling
  // -------------------------------------------------------------------------

  /**
   * Creates a docx ImageRun from cached image data.
   *
   * @param {{data: Uint8Array, width: number, height: number}} imageData
   * @param {string} alt
   * @returns {ImageRun}
   */
  createImage(imageData, alt = 'Image') {
    return new ImageRun({
      data:           imageData.data,
      transformation: { width: imageData.width ?? 400, height: imageData.height ?? 300 },
      altText:        { name: alt, description: alt, title: alt },
    });
  }

  // -------------------------------------------------------------------------
  // Math Block
  // -------------------------------------------------------------------------

  /**
   * Creates a math block represented as styled plain text with a note.
   * (Full OOXML Math requires the mathML integration which adds significant complexity.)
   *
   * @param {string} mathText - LaTeX or plain math text.
   * @returns {Paragraph}
   */
  createMathBlock(mathText) {
    return new Paragraph({
      spacing:   { before: MM(3), after: MM(3) },
      alignment: AlignmentType.CENTER,
      shading:   { type: ShadingType.CLEAR, fill: COLOR_CODE_BG },
      children: [
        new TextRun({
          text:  mathText,
          font:  FONT_CODE,
          size:  SIZE_BODY,
          color: COLOR_TEXT_MAIN,
        }),
        new TextRun({
          text:    '  [Math — render in LaTeX viewer]',
          font:    FONT_BODY,
          size:    SIZE_SMALL,
          italics: true,
          color:   COLOR_TEXT_MUTED,
        }),
      ],
    });
  }

  // -------------------------------------------------------------------------
  // Headings
  // -------------------------------------------------------------------------

  /**
   * Creates a heading paragraph.
   *
   * @param {string} text  - Heading text.
   * @param {1|2|3|4|5|6} level - Heading level.
   * @returns {Paragraph}
   */
  createHeading(text, level) {
    const sizeMap = {
      1: SIZE_HEADING1,
      2: SIZE_HEADING2,
      3: SIZE_HEADING3,
      4: PT(12),
      5: PT(11),
      6: PT(10),
    };
    const headingLevelMap = {
      1: HeadingLevel.HEADING_1,
      2: HeadingLevel.HEADING_2,
      3: HeadingLevel.HEADING_3,
      4: HeadingLevel.HEADING_4,
      5: HeadingLevel.HEADING_5,
      6: HeadingLevel.HEADING_6,
    };

    return new Paragraph({
      heading:  headingLevelMap[level] ?? HeadingLevel.HEADING_3,
      spacing:  { before: MM(4), after: MM(1) },
      children: [
        new TextRun({
          text:  text,
          font:  FONT_HEADING,
          size:  sizeMap[level] ?? SIZE_BODY,
          bold:  level <= 3,
          color: COLOR_TEXT_MAIN,
        }),
      ],
    });
  }

  // -------------------------------------------------------------------------
  // Paragraph / Inline Formatting
  // -------------------------------------------------------------------------

  /**
   * Creates a body paragraph from HTML with inline formatting.
   *
   * @param {string} html - HTML content for the paragraph.
   * @returns {Paragraph}
   */
  createParagraph(html) {
    const runs = this.processInlineFormatting(html);
    return new Paragraph({
      spacing: { before: 0, after: MM(2) },
      children: runs.length > 0 ? runs : [new TextRun({ text: '', font: FONT_BODY, size: SIZE_BODY })],
    });
  }

  /**
   * Converts HTML inline elements to an array of docx TextRun / ExternalHyperlink.
   *
   * @param {string} html - Inline HTML content.
   * @returns {Array<TextRun|ExternalHyperlink>}
   */
  processInlineFormatting(html) {
    if (!html) return [];

    const tokens = tokeniseHtml(html);
    const runs   = [];

    // State stack
    let bold      = false;
    let italic    = false;
    let underline = false;
    let strike    = false;
    let code      = false;
    let linkUrl   = '';
    let linkText  = '';
    let inLink    = false;

    const flushText = (text) => {
      if (!text) return;

      const run = new TextRun({
        text:          text,
        font:          code ? FONT_CODE : FONT_BODY,
        size:          code ? SIZE_CODE  : SIZE_BODY,
        bold:          bold,
        italics:       italic,
        underline:     underline ? { type: UnderlineType.SINGLE, color: COLOR_TEXT_MAIN } : undefined,
        strike:        strike,
        color:         code ? COLOR_TEXT_MAIN : COLOR_TEXT_MAIN,
        shading:       code ? { type: ShadingType.CLEAR, fill: COLOR_CODE_BG } : undefined,
        preserveSpace: true,
      });

      if (inLink) {
        linkText += text;
      } else {
        runs.push(run);
      }
    };

    for (const token of tokens) {
      if (token.type === 'text') {
        flushText(token.text);
        continue;
      }

      const tag = token.tag;

      if (token.type === 'open' || token.type === 'self') {
        switch (tag) {
          case 'strong': case 'b': bold      = true;  break;
          case 'em':     case 'i': italic    = true;  break;
          case 'u':                underline = true;  break;
          case 's': case 'del': case 'strike': strike = true; break;
          case 'code':             code      = true;  break;
          case 'a':
            inLink  = true;
            linkUrl = token.attrs.href ?? '';
            linkText = '';
            break;
          case 'br':
            flushText('\n');
            break;
          case 'sup':
            // Superscript approximated with ^ prefix
            flushText('^');
            break;
          case 'sub':
            flushText('_');
            break;
          case 'mark':
            // Mark is ignored (no native highlight in docx TextRun without extension)
            break;
          default: break;
        }
      } else if (token.type === 'close') {
        switch (tag) {
          case 'strong': case 'b': bold      = false; break;
          case 'em':     case 'i': italic    = false; break;
          case 'u':                underline = false; break;
          case 's': case 'del': case 'strike': strike = false; break;
          case 'code':             code      = false; break;
          case 'a':
            if (inLink && linkUrl) {
              runs.push(this.createHyperlink(linkText, linkUrl));
            } else if (inLink && linkText) {
              runs.push(
                new TextRun({ text: linkText, font: FONT_BODY, size: SIZE_BODY }),
              );
            }
            inLink   = false;
            linkUrl  = '';
            linkText = '';
            break;
          default: break;
        }
      }
    }

    return runs;
  }

  /**
   * Creates an ExternalHyperlink run.
   *
   * @param {string} text - Visible link text.
   * @param {string} url  - Target URL.
   * @returns {ExternalHyperlink}
   */
  createHyperlink(text, url) {
    return new ExternalHyperlink({
      link: url,
      children: [
        new TextRun({
          text:      text || url,
          font:      FONT_BODY,
          size:      SIZE_BODY,
          color:     COLOR_LINK,
          underline: { type: UnderlineType.SINGLE, color: COLOR_LINK },
          style:     'Hyperlink',
        }),
      ],
    });
  }

  // -------------------------------------------------------------------------
  // Document Styles
  // -------------------------------------------------------------------------

  /**
   * Returns an array of custom paragraph style definitions for the document.
   *
   * @returns {Object[]}
   */
  applyDocumentStyles() {
    return [
      {
        id:   'Normal',
        name: 'Normal',
        basedOn: 'Normal',
        quickFormat: true,
        run: {
          font:  FONT_BODY,
          size:  SIZE_BODY,
          color: COLOR_TEXT_MAIN,
        },
        paragraph: {
          spacing: { after: MM(2), line: 276, lineRule: LineRuleType.AUTO },
        },
      },
      {
        id:   'ChatRoleUser',
        name: 'Chat Role User',
        basedOn: 'Normal',
        run: {
          font:  FONT_BODY,
          size:  SIZE_ROLE_HEADER,
          bold:  true,
          color: COLOR_USER,
        },
        paragraph: {
          spacing: { before: MM(4), after: MM(1) },
        },
      },
      {
        id:   'ChatRoleAssistant',
        name: 'Chat Role Assistant',
        basedOn: 'Normal',
        run: {
          font:  FONT_BODY,
          size:  SIZE_ROLE_HEADER,
          bold:  true,
          color: COLOR_ASSISTANT,
        },
        paragraph: {
          spacing: { before: MM(4), after: MM(1) },
        },
      },
      {
        id:   'CodeBlock',
        name: 'Code Block',
        basedOn: 'Normal',
        run: {
          font:  FONT_CODE,
          size:  SIZE_CODE,
          color: COLOR_TEXT_MAIN,
        },
        paragraph: {
          spacing: { before: 0, after: 0, line: 240, lineRule: LineRuleType.AUTO },
          shading: { type: ShadingType.CLEAR, fill: COLOR_CODE_BG },
        },
      },
      {
        id:   'Hyperlink',
        name: 'Hyperlink',
        basedOn: 'Normal',
        run: {
          color:     COLOR_LINK,
          underline: { type: UnderlineType.SINGLE },
        },
      },
    ];
  }

  // -------------------------------------------------------------------------
  // Page Margins
  // -------------------------------------------------------------------------

  /**
   * Returns the page margin configuration for the document section.
   *
   * @returns {Object}
   */
  getPageMargins() {
    return {
      top:    MARGIN_TOP,
      bottom: MARGIN_BOTTOM,
      left:   MARGIN_LEFT,
      right:  MARGIN_RIGHT,
      header: MM(12),
      footer: MM(10),
    };
  }

  // -------------------------------------------------------------------------
  // Header & Footer
  // -------------------------------------------------------------------------

  /**
   * Builds the document header.
   *
   * @param {ExportMetadata} metadata
   * @returns {Header}
   */
  _buildHeader(metadata) {
    const title = (metadata?.title ?? 'ChatGPT Conversation').substring(0, 80);

    return new Header({
      children: [
        new Paragraph({
          alignment: AlignmentType.LEFT,
          border: {
            bottom: { style: BorderStyle.SINGLE, size: 4, color: COLOR_BORDER, space: 1 },
          },
          children: [
            new TextRun({
              text:  title,
              font:  FONT_BODY,
              size:  SIZE_SMALL,
              color: COLOR_TEXT_MUTED,
            }),
            new TextRun({
              text:    '\t',
              font:    FONT_BODY,
              size:    SIZE_SMALL,
            }),
            new TextRun({
              text:  'ChatGPT Ultimate Exporter Pro',
              font:  FONT_BODY,
              size:  SIZE_SMALL,
              color: COLOR_TEXT_MUTED,
              italics: true,
            }),
          ],
        }),
      ],
    });
  }

  /**
   * Builds the document footer.
   *
   * @param {ExportMetadata} metadata
   * @returns {Footer}
   */
  _buildFooter(metadata) {
    const dateStr = metadata?.exportDate
      ? new Date(metadata.exportDate).toLocaleDateString('en-US', { dateStyle: 'medium' })
      : new Date().toLocaleDateString('en-US', { dateStyle: 'medium' });

    return new Footer({
      children: [
        new Paragraph({
          alignment: AlignmentType.CENTER,
          border: {
            top: { style: BorderStyle.SINGLE, size: 4, color: COLOR_BORDER, space: 1 },
          },
          children: [
            new TextRun({
              text:  `Exported: ${dateStr}   `,
              font:  FONT_BODY,
              size:  SIZE_SMALL,
              color: COLOR_TEXT_MUTED,
            }),
            new TextRun({
              children: ['Page ', PageNumber.CURRENT, ' of ', PageNumber.TOTAL_PAGES],
              font:     FONT_BODY,
              size:     SIZE_SMALL,
              color:    COLOR_TEXT_MUTED,
            }),
          ],
        }),
      ],
    });
  }

  // -------------------------------------------------------------------------
  // Numbering Config
  // -------------------------------------------------------------------------

  /**
   * Builds the abstract + concrete numbering definitions used by lists.
   *
   * @returns {Object}
   */
  _buildNumberingConfig() {
    return [
      {
        reference: 'ordered-list',
        instance:  1,
        levels: [
          {
            level:    0,
            format:   NumberFormat.DECIMAL,
            text:     '%1.',
            alignment: AlignmentType.LEFT,
            style: {
              paragraph: { indent: { left: MM(8), hanging: MM(5) } },
              run:       { font: FONT_BODY, size: SIZE_BODY },
            },
          },
        ],
      },
      {
        reference: 'unordered-list',
        instance:  2,
        levels: [
          {
            level:    0,
            format:   NumberFormat.BULLET,
            text:     '•',
            alignment: AlignmentType.LEFT,
            style: {
              paragraph: { indent: { left: MM(8), hanging: MM(5) } },
              run:       { font: FONT_BODY, size: SIZE_BODY },
            },
          },
        ],
      },
    ];
  }

  // -------------------------------------------------------------------------
  // Image Utilities
  // -------------------------------------------------------------------------

  /**
   * Pre-loads all images referenced in message content into the internal cache.
   *
   * @param {Message[]} messages
   * @returns {Promise<void>}
   */
  async _preloadImages(messages) {
    const imgSrcRe = /src="([^"]+)"/gi;
    const urls     = new Set();

    for (const msg of messages) {
      let match;
      while ((match = imgSrcRe.exec(msg.htmlContent ?? msg.html ?? msg.content ?? '')) !== null) {
        urls.add(match[1]);
      }
    }

    const fetchPromises = [...urls].map((url) =>
      this._fetchImageData(url).catch((err) => {
        this.logger.warn('[DocxExporter] Image pre-load failed:', url, err);
      }),
    );

    await Promise.allSettled(fetchPromises);
    this.logger.debug(`[DocxExporter] Pre-loaded ${this._imageCache.size} images`);
  }

  /**
   * Fetches image data from a URL or data URI.
   * Returns cached data if available.
   *
   * @param {string} src - Image URL or data URI.
   * @returns {Promise<{data: Uint8Array, width: number, height: number}>}
   */
  async _fetchImageData(src) {
    if (this._imageCache.has(src)) {
      return this._imageCache.get(src);
    }

    let arrayBuffer;
    let mimeType = 'image/jpeg';

    if (src.startsWith('data:')) {
      // Data URI
      const commaIdx = src.indexOf(',');
      const meta     = src.slice(5, commaIdx);      // e.g. "image/png;base64"
      const b64      = src.slice(commaIdx + 1);
      mimeType       = meta.split(';')[0];
      const binary   = atob(b64);
      const bytes    = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      arrayBuffer    = bytes.buffer;
    } else if (src.startsWith('http://') || src.startsWith('https://') || src.startsWith('//')) {
      const resp   = await fetch(src.startsWith('//') ? `https:${src}` : src);
      if (!resp.ok) throw new Error(`HTTP ${resp.status} fetching image`);
      mimeType     = resp.headers.get('content-type') ?? 'image/jpeg';
      arrayBuffer  = await resp.arrayBuffer();
    } else {
      throw new Error(`Unsupported image src: ${src}`);
    }

    // Derive dimensions by loading into a temporary Image element
    const { width, height } = await this._getImageDimensions(arrayBuffer, mimeType);

    // Clamp to max 500px width for the document
    const maxW     = 500;
    const ratio    = Math.min(1, maxW / (width || 1));
    const finalW   = Math.round((width  || 400) * ratio);
    const finalH   = Math.round((height || 300) * ratio);

    const result = { data: new Uint8Array(arrayBuffer), width: finalW, height: finalH };
    this._imageCache.set(src, result);
    return result;
  }

  /**
   * Returns the intrinsic dimensions of an image from its binary data.
   *
   * @param {ArrayBuffer} buffer
   * @param {string}      mimeType
   * @returns {Promise<{width: number, height: number}>}
   */
  _getImageDimensions(buffer, mimeType) {
    return new Promise((resolve) => {
      try {
        const blob = new Blob([buffer], { type: mimeType });
        const url  = URL.createObjectURL(blob);
        const img  = new Image();

        img.onload = () => {
          resolve({ width: img.naturalWidth, height: img.naturalHeight });
          URL.revokeObjectURL(url);
        };
        img.onerror = () => {
          resolve({ width: 400, height: 300 });
          URL.revokeObjectURL(url);
        };

        img.src = url;
      } catch {
        resolve({ width: 400, height: 300 });
      }
    });
  }

  // -------------------------------------------------------------------------
  // Logger
  // -------------------------------------------------------------------------

  /**
   * Returns a minimal console-based logger.
   * @returns {Object}
   */
  _defaultLogger() {
    return {
      debug: (...a) => console.debug('[DocxExporter]', ...a),
      info:  (...a) => console.info('[DocxExporter]', ...a),
      warn:  (...a) => console.warn('[DocxExporter]', ...a),
      error: (...a) => console.error('[DocxExporter]', ...a),
    };
  }
}

export default DocxExporter;
