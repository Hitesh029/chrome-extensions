# ChatGPT Ultimate Exporter Pro

[![Version](https://img.shields.io/badge/version-1.0.0-blue.svg)](https://github.com/chatgpt-exporter)
[![License](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Chrome Extension](https://img.shields.io/badge/chrome-extension-yellow.svg)](https://developer.chrome.com/docs/extensions/)
[![Playwright](https://img.shields.io/badge/playwright-1.40+-purple.svg)](https://playwright.dev)

> Export ANY ChatGPT conversation — including 300–5000+ message threads — to HTML, PDF, Markdown, DOCX, JSON, or ZIP. Zero data loss. Production-grade.

---

## 📋 Table of Contents

- [Features](#-features)
- [Installation](#-installation)
  - [Chrome Extension](#chrome-extension)
  - [Playwright CLI](#playwright-cli)
- [Usage](#-usage)
  - [Extension Usage](#extension-usage)
  - [CLI Usage](#cli-usage)
- [Export Formats](#-export-formats)
- [Configuration](#-configuration)
- [Architecture](#-architecture)
- [Developer Guide](#-developer-guide)
- [Troubleshooting](#-troubleshooting)
- [Testing](#-testing)
- [Contributing](#-contributing)

---

## ✨ Features

### Core
- 🔄 **Unlimited conversation size** — handles 300, 500, 1000, 5000+ messages
- 🚀 **Smart scrolling** — auto-scrolls to load all virtualized/lazy-loaded messages
- 🧩 **React DOM aware** — detects and handles ChatGPT's React virtual DOM
- ⏸️ **Resume support** — interrupt and resume exports at any time
- 📊 **Real-time progress** — progress bar, ETR, message counter
- 🔁 **Auto-retry** — exponential backoff on failures

### Export Formats
| Format | Features |
|--------|---------|
| **HTML** | Standalone, offline-ready, embedded images, search, syntax highlighting |
| **PDF** | No cropped content, page numbers, header/footer, dark/light mode |
| **Markdown** | GFM-compatible, YAML frontmatter, code fences, math blocks |
| **DOCX** | Styled headings, tables, embedded images, code blocks |
| **JSON** | Structured data with full metadata |
| **ZIP** | All formats bundled with images |

### Content Preserved
- ✅ User & assistant messages
- ✅ Code blocks with syntax highlighting
- ✅ Tables (HTML + GFM)
- ✅ Math blocks (KaTeX/MathJax)
- ✅ Mermaid diagrams
- ✅ Images & attachments
- ✅ Bold, italic, underline, strikethrough
- ✅ Blockquotes
- ✅ Ordered & unordered lists
- ✅ Collapsible sections
- ✅ Footnotes

---

## 🚀 Installation

### Chrome Extension

#### Method 1: Developer Mode (Recommended)

1. **Clone the repository:**
   ```bash
   git clone https://github.com/your-repo/chatgpt-exporter.git
   cd chatgpt-exporter
   ```

2. **Open Chrome Extensions:**
   - Navigate to `chrome://extensions/`
   - Enable **Developer Mode** (top-right toggle)

3. **Load the extension:**
   - Click **Load unpacked**
   - Select the `chatgpt-exporter` directory

4. **Verify installation:**
   - The ChatGPT Exporter icon should appear in your toolbar
   - Navigate to [chat.openai.com](https://chat.openai.com) or [chatgpt.com](https://chatgpt.com)

### Playwright CLI

#### Prerequisites
- Node.js 18+ 
- Google Chrome installed
- npm or yarn

#### Installation

```bash
# Navigate to project root
cd chatgpt-exporter

# Install dependencies
npm install

# Install Playwright browsers
npx playwright install chromium

# Verify CLI works
node playwright/export.js --help
```

---

## 📖 Usage

### Extension Usage

1. **Open ChatGPT** — navigate to any conversation at [chatgpt.com](https://chatgpt.com)

2. **Open the popup** — click the ChatGPT Exporter icon in your toolbar

3. **Select format** — choose from HTML, PDF, Markdown, DOCX, JSON, or ZIP

4. **Configure settings** *(optional)* — click Settings to adjust quality, scroll speed, etc.

5. **Export** — click the **Export Conversation** button

6. **Monitor progress** — watch the real-time progress bar and status log

7. **Download** — the file downloads automatically when complete

#### Keyboard Shortcuts
| Action | Shortcut |
|--------|---------|
| Open Popup | Click extension icon |
| Cancel Export | Click Cancel button or `Esc` |
| Resume Export | Click Resume button |

### CLI Usage

#### Basic Export
```bash
# Export current ChatGPT conversation as HTML
node playwright/export.js --format html

# Export a specific conversation URL as PDF
node playwright/export.js --url "https://chatgpt.com/c/abc123" --format pdf

# Export as Markdown to custom directory
node playwright/export.js --format markdown --output ./my-exports
```

#### Advanced Options
```bash
# Full options
node playwright/export.js \
  --url "https://chatgpt.com/c/abc123" \
  --format pdf \
  --output ./exports \
  --profile "/path/to/chrome/profile" \
  --speed normal \
  --quality 3 \
  --chunk-size 100 \
  --verbose

# Resume interrupted export
node playwright/export.js --resume --format pdf --output ./exports

# Headless mode (no browser window)
node playwright/export.js --headless --format markdown
```

#### CLI Options Reference

| Option | Default | Description |
|--------|---------|-------------|
| `-u, --url <url>` | auto-detect | ChatGPT conversation URL |
| `-f, --format <fmt>` | `html` | Export format: html, pdf, markdown, docx, json, zip |
| `-o, --output <dir>` | `./exports` | Output directory |
| `-p, --profile <path>` | OS default | Chrome profile path |
| `--headless` | false | Run Chrome headlessly |
| `--speed <speed>` | `normal` | Scroll speed: slow, normal, fast |
| `--quality <n>` | `2` | PDF quality 1-3 |
| `--resume` | false | Resume from checkpoint |
| `--no-images` | false | Skip image embedding |
| `--chunk-size <n>` | `100` | Messages per chunk |
| `--timeout <ms>` | `30000` | Operation timeout |
| `-v, --verbose` | false | Verbose logging |

---

## 📦 Export Formats

### HTML
- **Completely standalone** — single `.html` file, works offline
- **Embedded resources** — images as base64, fonts, CSS, JS all inline
- **Search functionality** — client-side search across all messages
- **Table of contents** — collapsible sidebar with message navigation
- **Themes** — dark and light mode, matches your export preference
- **Print ready** — optimized print media query for physical printing

### PDF
- **No missing content** — chunk-based rendering prevents memory overflow
- **Smart page breaks** — never cuts code blocks, tables, or math mid-page
- **Headers & footers** — title, page number (X of Y), export date
- **Syntax highlighting** — preserved in PDF output
- **Image embedding** — all images rendered in PDF
- **A4 format** — standard page size with proper margins

### Markdown
- **GitHub Flavored** — GFM-compatible output
- **YAML Frontmatter** — metadata (title, date, URL, model)
- **Code fences** — with language tags
- **Math blocks** — `$$` display math, `$` inline math
- **Mermaid** — preserved as ` ```mermaid ` blocks
- **Tables** — GFM pipe tables

### DOCX
- **Styled document** — proper heading hierarchy
- **Table support** — with borders and header shading
- **Code formatting** — monospace font with shaded background
- **Embedded images** — inline in document
- **Hyperlinks** — clickable links preserved
- **Page breaks** — between message groups

### JSON
```json
{
  "metadata": {
    "title": "Conversation Title",
    "url": "https://chatgpt.com/c/...",
    "model": "gpt-4o",
    "exportDate": "2024-01-15T10:00:00Z",
    "messageCount": 42
  },
  "messages": [
    {
      "id": "msg-1",
      "role": "user",
      "index": 0,
      "textContent": "Hello...",
      "htmlContent": "<p>Hello...</p>",
      "codeBlocks": [],
      "images": [],
      "timestamp": "2024-01-15T09:00:00Z"
    }
  ]
}
```

### ZIP
- Contains all other formats in one archive
- Includes `/images/` directory with all downloaded images
- Includes `metadata.json`

---

## ⚙️ Configuration

### Extension Settings

| Setting | Options | Default | Description |
|---------|---------|---------|-------------|
| Theme | dark / light | dark | UI theme |
| Export Format | html/pdf/md/docx/json/zip | html | Default format |
| PDF Quality | 1 / 2 / 3 | 2 | Canvas scale (1x/2x/3x) |
| Scroll Speed | slow/normal/fast | normal | Inter-scroll delay |
| Image Quality | 0.1 – 1.0 | 0.92 | JPEG quality for images |
| Filename Template | string | `ChatGPT_{title}_{date}` | Output filename |
| Auto Save | on/off | off | Auto-trigger download |
| Compression | on/off | on | Enable ZIP compression |
| Syntax Highlighting | on/off | on | Code highlighting in exports |
| Embed Images | on/off | on | Base64-embed all images |
| Include Timestamps | on/off | on | Message timestamps |
| Include Metadata | on/off | on | Conversation metadata |
| Chunk Size | 50–500 | 100 | Messages per PDF chunk |

### Filename Templates

Supported variables:
| Variable | Description |
|----------|-------------|
| `{title}` | Conversation title |
| `{date}` | Export date (YYYY-MM-DD) |
| `{time}` | Export time (HH-MM-SS) |
| `{model}` | AI model name |
| `{count}` | Message count |
| `{id}` | Conversation ID |

---

## 🏗️ Architecture

```
chatgpt-exporter/
├── manifest.json              # MV3 Extension manifest
├── popup.html                 # Extension popup UI (420x580px)
├── popup.css                  # Glassmorphism UI styles
├── popup.js                   # Popup controller
├── background.js              # MV3 Service Worker
├── content.js                 # ChatGPT page content script
├── inject.js                  # DOM extraction (runs in page context)
├── utils/
│   ├── logger.js              # Structured logger with levels
│   ├── settings.js            # Settings persistence (chrome.storage)
│   ├── progress.js            # Progress tracker + ETR calculator
│   ├── domParser.js           # ChatGPT DOM structure parser
│   ├── scroll.js              # Smart infinite scroll engine
│   ├── lazyLoader.js          # Lazy-load & virtual DOM handler
│   ├── imageDownloader.js     # Image fetcher & base64 embedder
│   ├── exportHtml.js          # Standalone HTML exporter
│   ├── exportPdf.js           # PDF exporter (jsPDF + html2canvas)
│   ├── exportMarkdown.js      # Markdown exporter
│   └── exportDocx.js          # DOCX exporter (docx.js)
├── playwright/
│   ├── export.js              # CLI entry point (commander.js)
│   ├── browser.js             # Browser & Chrome profile management
│   ├── scroll.js              # Playwright scroll engine
│   ├── capture.js             # DOM capture & extraction
│   ├── pdf.js                 # PDF export (Playwright page.pdf)
│   ├── html.js                # HTML export (Node.js)
│   ├── markdown.js            # Markdown export (Node.js)
│   └── docx.js                # DOCX export (Node.js)
├── icons/
│   ├── icon16.svg
│   ├── icon48.svg
│   └── icon128.svg
└── package.json
```

### Data Flow — Extension

```
User clicks Export
       │
       ▼
   popup.js ──── chrome.runtime.sendMessage(START_EXPORT) ───▶ background.js
                                                                      │
                                                       chrome.tabs.sendMessage()
                                                                      │
                                                                      ▼
                                                               content.js
                                                           ┌──────────────────┐
                                                           │ 1. SmartScroller │
                                                           │    .scrollFull() │
                                                           │                  │
                                                           │ 2. LazyLoader    │
                                                           │    .forceLoadAll │
                                                           │                  │
                                                           │ 3. DOMParser     │
                                                           │    .parseAll()   │
                                                           │                  │
                                                           │ 4. Exporter      │
                                                           │    .export()     │
                                                           └──────────────────┘
                                                                      │
                                                      PROGRESS_UPDATE messages
                                                                      │
                                                                      ▼
                                                               background.js
                                                                      │
                                                        Forward to popup + trigger download
                                                                      │
                                                                      ▼
                                                               popup.js (UI update)
```

### Data Flow — Playwright CLI

```
CLI Arguments
     │
     ▼
 export.js
     │
     ├─▶ BrowserManager.launch() ─▶ Chrome with existing profile
     │         │
     │         ▼
     │    ChatGPT page (no login needed)
     │
     ├─▶ PlaywrightScroller.scrollFull() ─▶ All messages loaded
     │
     ├─▶ DOMCapture.captureAll() ─▶ ParsedConversation
     │
     └─▶ Exporter.export() ─▶ File saved to disk
```

### Scroll Algorithm

```
function scrollFull(container):
  scroll to BOTTOM
  previousCount = 0
  retries = 0
  
  loop:
    currentCount = getMessageCount()
    
    if currentCount == previousCount:
      retries++
      if retries >= MAX_RETRIES: break
      wait(retryDelay * 2^retries)  // exponential backoff
    else:
      retries = 0
    
    if isAtTop(): break
    
    scrollUp(viewportHeight)
    waitForStableDOM()
    forceLoadLazyContent()
    
    previousCount = currentCount
    saveCheckpoint()
    reportProgress()
  
  return getAllMessages()
```

---

## 👩‍💻 Developer Guide

### Prerequisites
- Node.js 18+
- Chrome 120+
- npm 9+

### Setup
```bash
git clone https://github.com/your-repo/chatgpt-exporter.git
cd chatgpt-exporter
npm install
```

### Development

#### Extension Development
```bash
# Watch for changes (if you add a build step)
npm run watch

# Load in Chrome: chrome://extensions -> Load Unpacked -> select project root
```

#### CLI Development
```bash
# Run CLI in verbose mode
node playwright/export.js --format html --verbose

# Debug with Node inspector
node --inspect playwright/export.js --format html
```

### Code Organization

#### Adding a New Export Format
1. Create `utils/exportXxx.js` with class `XxxExporter`
2. Implement `export(messages, metadata)` returning `Promise<Uint8Array | string>`
3. Add format to `utils/settings.js` allowed values
4. Register in `content.js` switch statement
5. Add format card to `popup.html`
6. Create `playwright/xxx.js` for CLI support
7. Register in `playwright/export.js` switch statement

#### Adding New Selectors
Edit the `SELECTORS` constant in `utils/domParser.js`. Always add as array with fallbacks:
```javascript
const SELECTORS = {
  myNewSelector: [
    '[data-testid="primary-selector"]',   // Most specific
    '.fallback-class',                      // CSS fallback
    'tag.another-fallback',               // Generic fallback
  ],
};
```

### Module Interfaces

#### Logger
```javascript
import { Logger } from './utils/logger.js';
const log = new Logger('MyModule');
log.info('Something happened', { data: 'context' });
log.error('Something failed', error);
```

#### SmartScroller
```javascript
import { SmartScroller } from './utils/scroll.js';
const scroller = new SmartScroller({
  speed: 'normal',
  maxRetries: 3,
  onProgress: (stats) => console.log(stats),
});
const messages = await scroller.scrollFull();
```

#### Exporters
```javascript
import { HtmlExporter } from './utils/exportHtml.js';
const exporter = new HtmlExporter({ theme: 'dark', embedImages: true });
const html = await exporter.export(messages, metadata);
```

### ESLint Configuration
```json
{
  "env": { "browser": true, "es2023": true, "node": true },
  "extends": ["eslint:recommended"],
  "parserOptions": { "ecmaVersion": 2023, "sourceType": "module" },
  "rules": {
    "no-console": "warn",
    "prefer-const": "error",
    "no-var": "error"
  }
}
```

---

## 🔧 Troubleshooting

### Extension Issues

**"Not on ChatGPT page" error**
- Ensure you're on `chat.openai.com` or `chatgpt.com`
- Refresh the page and try again

**Export stuck at 0%**
- The scroll may have timed out. Click **Cancel** then **Resume**
- Try setting Scroll Speed to **Slow** in Settings

**Images missing in export**
- Some images may have CORS restrictions
- Enable **Embed Images** in Settings

**PDF has cut content**
- Reduce **Chunk Size** to 50 in Settings
- Set **PDF Quality** to 1 for faster processing on long conversations

### CLI Issues

**"Chrome profile not found"**
- Specify the profile path explicitly: `--profile "/path/to/profile"`
- Default paths:
  - Windows: `%LOCALAPPDATA%\Google\Chrome\User Data`
  - Mac: `~/Library/Application Support/Google/Chrome`
  - Linux: `~/.config/google-chrome`

**"Could not find ChatGPT tab"**
- Open Chrome manually and navigate to ChatGPT first
- Or provide `--url` flag

**Out of memory on large conversations**
- Reduce `--chunk-size` to 50
- Add `--no-images` flag
- Use `--format markdown` instead of PDF for very large conversations

---

## 🧪 Testing

### Run All Tests
```bash
npm test
```

### Unit Tests
```bash
npm run test:unit
```

### Integration Tests
```bash
# Requires Chrome and internet connection
npm run test:integration
```

### Stress Tests
```bash
# Tests with 1000+ simulated messages (takes ~5 minutes)
npm run test:stress
```

### Manual Testing Checklist
- [ ] Load extension in Chrome
- [ ] Navigate to ChatGPT with a short conversation (< 10 messages)
- [ ] Export as HTML — verify standalone, images embedded, search works
- [ ] Export as PDF — verify no cropped content, page numbers present
- [ ] Export as Markdown — verify code blocks, tables, frontmatter
- [ ] Export as DOCX — open in Word, verify formatting
- [ ] Export as JSON — validate JSON structure
- [ ] Export as ZIP — verify all files present
- [ ] Test with long conversation (100+ messages)
- [ ] Test Cancel and Resume
- [ ] Test dark/light theme toggle
- [ ] Test all Settings options
- [ ] Test CLI with `node playwright/export.js --format html`

---

## 📄 License

MIT License — see [LICENSE](LICENSE) for details.

---

## 🙏 Acknowledgments

- [jsPDF](https://github.com/parallax/jsPDF) — PDF generation
- [html2canvas](https://html2canvas.hertzen.com/) — HTML to canvas rendering
- [docx](https://docx.js.org/) — DOCX generation
- [markdown-it](https://github.com/markdown-it/markdown-it) — Markdown processing
- [highlight.js](https://highlightjs.org/) — Syntax highlighting
- [Playwright](https://playwright.dev/) — Browser automation
- [zip.js](https://gildas-lormeau.github.io/zip.js/) — ZIP handling

---

*Built with ❤️ for the AI community*
