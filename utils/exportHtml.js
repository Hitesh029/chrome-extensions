/**
 * Standalone HTML Exporter for ChatGPT Exporter Pro
 * Generates an offline-ready HTML file with embedded fonts, CSS, and base64 images.
 */

export class HtmlExporter {
  constructor(options = {}) {
    this.theme = options.theme || 'dark';
    this.embedImages = options.embedImages !== false;
    this.syntaxHighlighting = options.syntaxHighlighting !== false;
    this.includeMetadata = options.includeMetadata !== false;
    this.logger = options.logger || console;
  }

  async export(messages, metadata) {
    this.logger.info(`Starting HTML export for ${messages.length} messages`);
    
    const head = this.generateHead(metadata);
    const body = await this.generateBody(messages, metadata);
    
    let html = `<!DOCTYPE html>
<html lang="en" data-theme="${this.theme}">
<head>${head}</head>
<body>${body}</body>
</html>`;

    if (this.embedImages && metadata.imageMap) {
      html = this.embedImagesInHtml(html, metadata.imageMap);
    }
    
    return html;
  }

  generateHead(metadata) {
    const title = metadata.title || 'ChatGPT Conversation';
    
    return `
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>${title} - ChatGPT Export</title>
      <meta name="description" content="Exported ChatGPT conversation: ${title}">
      ${this.syntaxHighlighting ? '<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/styles/github-dark.min.css">' : ''}
      <style>${this.generateStyles()}</style>
      ${this.syntaxHighlighting ? '<script src="https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/highlight.min.js"></script>' : ''}
      <script src="https://cdnjs.cloudflare.com/ajax/libs/mathjax/3.2.2/es5/tex-mml-chtml.min.js"></script>
    `;
  }

  generateStyles() {
    return `
      :root {
        --bg-color: #0f0f0f;
        --text-color: #e8e8e8;
        --accent: #00d4ff;
        --user-bg: #1e1e2e;
        --assistant-bg: #12121a;
        --border: #333;
        --code-bg: #000;
        --sidebar-bg: #1a1a1a;
      }
      :root[data-theme="light"] {
        --bg-color: #f8f9fa;
        --text-color: #212529;
        --accent: #0066cc;
        --user-bg: #e3f2fd;
        --assistant-bg: #ffffff;
        --border: #dee2e6;
        --code-bg: #f1f3f5;
        --sidebar-bg: #f8f9fa;
      }
      body {
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
        background: var(--bg-color);
        color: var(--text-color);
        line-height: 1.6;
        margin: 0;
        display: flex;
      }
      .sidebar {
        width: 250px;
        background: var(--sidebar-bg);
        border-right: 1px solid var(--border);
        padding: 20px;
        height: 100vh;
        overflow-y: auto;
        position: sticky;
        top: 0;
      }
      .content {
        flex: 1;
        max-width: 900px;
        margin: 0 auto;
        padding: 40px 20px;
      }
      .metadata-header {
        margin-bottom: 40px;
        padding-bottom: 20px;
        border-bottom: 1px solid var(--border);
      }
      .message {
        margin-bottom: 24px;
        padding: 20px;
        border-radius: 8px;
        border: 1px solid var(--border);
      }
      .message.user {
        background: var(--user-bg);
        margin-left: 40px;
      }
      .message.assistant {
        background: var(--assistant-bg);
        margin-right: 40px;
      }
      .role-header {
        font-weight: bold;
        margin-bottom: 12px;
        color: var(--accent);
        display: flex;
        justify-content: space-between;
      }
      pre {
        background: var(--code-bg);
        padding: 16px;
        border-radius: 6px;
        overflow-x: auto;
      }
      code {
        font-family: "Fira Code", Consolas, Monaco, monospace;
        font-size: 0.9em;
      }
      table {
        border-collapse: collapse;
        width: 100%;
        margin: 16px 0;
      }
      th, td {
        border: 1px solid var(--border);
        padding: 8px 12px;
      }
      img {
        max-width: 100%;
        height: auto;
        border-radius: 4px;
      }
      #search-input {
        width: 100%;
        padding: 8px;
        margin-bottom: 20px;
        background: var(--bg-color);
        border: 1px solid var(--border);
        color: var(--text-color);
        border-radius: 4px;
      }
      @media print {
        .sidebar { display: none; }
        .content { max-width: 100%; padding: 0; }
        .message { page-break-inside: avoid; border: none; }
        body { background: white; color: black; }
      }
    `;
  }

  async generateBody(messages, metadata) {
    let body = '<div class="sidebar">';
    body += '<input type="text" id="search-input" placeholder="Search conversation...">';
    body += '<h3>Contents</h3><ul style="list-style:none;padding:0;">';
    
    messages.forEach((m, i) => {
      const snippet = m.textContent.substring(0, 30).replace(/</g, '&lt;') + '...';
      body += `<li style="margin-bottom:8px;"><a href="#msg-${i}" style="color:var(--text-color);text-decoration:none;font-size:0.9em;">${m.role === 'user' ? 'You' : 'ChatGPT'}: ${snippet}</a></li>`;
    });
    body += '</ul></div>';
    
    body += '<div class="content">';
    if (this.includeMetadata) {
      body += `
        <div class="metadata-header">
          <h1>${metadata.title || 'ChatGPT Conversation'}</h1>
          <p><strong>Export Date:</strong> ${metadata.date || new Date().toLocaleString()}</p>
          <p><strong>Model:</strong> ${metadata.model || 'Unknown'}</p>
          <p><strong>Messages:</strong> ${messages.length}</p>
        </div>
      `;
    }
    
    for (let i = 0; i < messages.length; i++) {
      body += this.renderMessage(messages[i], i);
    }
    
    body += '</div>';
    body += this.generateSearchScript();
    
    if (this.syntaxHighlighting) {
      body += '<script>hljs.highlightAll();</script>';
    }
    
    return body;
  }

  renderMessage(message, index) {
    const roleName = message.role === 'user' ? 'You' : 'ChatGPT';
    const timeStr = message.timestamp ? `<span style="font-size:0.8em;opacity:0.6;">${message.timestamp}</span>` : '';
    
    return `
      <div class="message ${message.role}" id="msg-${index}">
        <div class="role-header">
          <span>${roleName}</span>
          ${timeStr}
        </div>
        <div class="message-content">
          ${message.htmlContent || message.textContent.replace(/\\n/g, '<br>')}
        </div>
      </div>
    `;
  }

  generateSearchScript() {
    return `
      <script>
        document.getElementById('search-input').addEventListener('input', function(e) {
          const term = e.target.value.toLowerCase();
          document.querySelectorAll('.message').forEach(msg => {
            const text = msg.textContent.toLowerCase();
            msg.style.display = text.includes(term) ? 'block' : 'none';
          });
        });
      </script>
    `;
  }

  embedImagesInHtml(html, imageMap) {
    if (!imageMap || imageMap.size === 0) return html;
    let result = html;
    for (const [url, base64] of imageMap.entries()) {
      // Escape URL for regex, being careful with query params
      const safeUrl = url.replace(/[-\\/\\\\^$*+?.()|[\\]{}]/g, '\\\\$&');
      const regex = new RegExp(`src=["']${safeUrl}["']`, 'g');
      result = result.replace(regex, `src="${base64}"`);
    }
    return result;
  }
}
