/**
 * Playwright Markdown Exporter
 * Reuses logic from utils/exportMarkdown.js
 */
import fs from 'fs';
import path from 'path';

export class PlaywrightMarkdownExporter {
  constructor(options = {}) {
    this.outputDir = options.outputDir || './exports';
    this.logger = options.logger || console;
  }

  async export(conversation, filename = 'conversation.md') {
    this.logger.info('Exporting to Markdown...');
    
    if (!fs.existsSync(this.outputDir)) {
      fs.mkdirSync(this.outputDir, { recursive: true });
    }
    
    const filepath = path.join(this.outputDir, filename);
    
    let md = this.generateFrontmatter(conversation.metadata);
    
    conversation.messages.forEach((msg, i) => {
      const role = msg.role === 'user' ? 'You' : 'ChatGPT';
      md += `## [${role}] Message ${i+1}\n\n`;
      md += `${msg.textContent || msg.htmlContent}\n\n---\n\n`;
    });
    
    fs.writeFileSync(filepath, md, 'utf-8');
    this.logger.info(`Markdown Export complete: ${filepath}`);
    return filepath;
  }
  
  generateFrontmatter(metadata) {
    return `---
title: "ChatGPT Conversation: ${metadata.title}"
date: "${metadata.date || new Date().toISOString()}"
model: "${metadata.model || 'Unknown'}"
---

# ${metadata.title}

`;
  }
}
