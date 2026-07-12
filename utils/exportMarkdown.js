/**
 * Markdown Exporter for ChatGPT Exporter Pro
 * Converts the parsed conversation into clean, GFM-compatible Markdown.
 */

export class MarkdownExporter {
  constructor(options = {}) {
    this.includeMetadata = options.includeMetadata !== false;
    this.imageMode = options.imageMode || 'reference'; // 'reference', 'base64', 'skip'
    this.logger = options.logger || console;
  }

  async export(messages, metadata) {
    this.logger.info(`Starting Markdown export for ${messages.length} messages`);
    
    let md = '';
    
    if (this.includeMetadata) {
      md += this.generateHeader(metadata);
    }
    
    for (let i = 0; i < messages.length; i++) {
      md += this.renderMessage(messages[i], i, metadata.imageMap);
    }
    
    return md;
  }

  generateHeader(metadata) {
    const date = metadata.date || new Date().toISOString();
    return `---
title: "ChatGPT Conversation: ${metadata.title || 'Export'}"
exported: "${date}"
url: "${metadata.url || ''}"
model: "${metadata.model || 'Unknown'}"
messages: ${metadata.messageCount || 0}
tags: [chatgpt, ai, conversation]
---

# ${metadata.title || 'ChatGPT Conversation'}

**Exported:** ${date}  
**Model:** ${metadata.model || 'Unknown'}  
**URL:** ${metadata.url || 'N/A'}  

---

`;
  }

  renderMessage(message, index, imageMap) {
    const roleName = message.role === 'user' ? 'You' : 'ChatGPT';
    let content = message.textContent;

    // VERY basic HTML to Markdown fallback if textContent isn't perfect
    if (!content && message.htmlContent) {
        content = this.htmlToMarkdown(message.htmlContent);
    }

    let md = `## [${roleName}] Message ${index + 1}\n\n`;
    
    if (message.timestamp) {
        md += `*${message.timestamp}*\n\n`;
    }

    md += `${content}\n\n`;

    // Process images if there are any specific extracted ones not in text
    if (message.images && message.images.length > 0 && this.imageMode !== 'skip') {
        message.images.forEach((img, i) => {
            const src = (this.imageMode === 'base64' && imageMap && imageMap.has(img.src)) 
                ? imageMap.get(img.src) 
                : img.src;
            md += `![${img.alt || 'Image ' + (i+1)}](${src})\n\n`;
        });
    }

    md += `---\n\n`;
    return md;
  }

  htmlToMarkdown(html) {
    // A simplified HTML to Markdown converter for fallback
    let md = html;
    
    md = md.replace(/<h1>(.*?)<\/h1>/gi, '# $1\n\n');
    md = md.replace(/<h2>(.*?)<\/h2>/gi, '## $1\n\n');
    md = md.replace(/<h3>(.*?)<\/h3>/gi, '### $1\n\n');
    md = md.replace(/<h4>(.*?)<\/h4>/gi, '#### $1\n\n');
    md = md.replace(/<strong>(.*?)<\/strong>/gi, '**$1**');
    md = md.replace(/<b>(.*?)<\/b>/gi, '**$1**');
    md = md.replace(/<em>(.*?)<\/em>/gi, '*$1*');
    md = md.replace(/<i>(.*?)<\/i>/gi, '*$1*');
    md = md.replace(/<code>(.*?)<\/code>/gi, '`$1`');
    
    md = md.replace(/<pre><code.*?>([\s\S]*?)<\/code><\/pre>/gi, '```\n$1\n```\n\n');
    md = md.replace(/<p>(.*?)<\/p>/gi, '$1\n\n');
    md = md.replace(/<br\s*\/?>/gi, '\n');
    
    md = md.replace(/<ul>([\s\S]*?)<\/ul>/gi, function(match, inner) {
        return inner.replace(/<li>(.*?)<\/li>/gi, '- $1\n') + '\n';
    });
    
    md = md.replace(/<ol>([\s\S]*?)<\/ol>/gi, function(match, inner) {
        let count = 1;
        return inner.replace(/<li>(.*?)<\/li>/gi, function(m, li) { return `${count++}. ${li}\n`; }) + '\n';
    });
    
    // Strip remaining tags
    md = md.replace(/<[^>]+>/g, '');
    
    // Unescape entities
    md = md.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
    
    return md.trim();
  }
}
