/**
 * Playwright PDF Exporter
 * Node wrapper around exportPdf logic, optionally using page.pdf()
 */
import fs from 'fs';
import path from 'path';

export class PlaywrightPdfExporter {
  constructor(page, options = {}) {
    this.page = page;
    this.outputDir = options.outputDir || './exports';
    this.format = options.format || 'A4';
    this.quality = options.quality || 2;
    this.logger = options.logger || console;
  }

  async export(conversation, filename = 'conversation.pdf') {
    this.logger.info('Preparing page for PDF export...');
    
    if (!fs.existsSync(this.outputDir)) {
      fs.mkdirSync(this.outputDir, { recursive: true });
    }
    
    const filepath = path.join(this.outputDir, filename);
    
    // Inject custom print stylesheet
    await this.page.addStyleTag({ content: `
      @media print {
        body { margin: 0; padding: 0; background: white !important; color: black !important; }
        .sidebar, nav, header { display: none !important; }
        [data-message-author-role] { page-break-inside: avoid; border: 1px solid #ccc; padding: 15px; margin-bottom: 20px; }
        pre, code { white-space: pre-wrap; word-break: break-all; }
      }
    `});

    this.logger.info(`Generating PDF to ${filepath}...`);
    
    await this.page.pdf({
      path: filepath,
      format: this.format,
      printBackground: true,
      margin: { top: '15mm', bottom: '20mm', left: '12mm', right: '12mm' },
      displayHeaderFooter: true,
      headerTemplate: `<div style="font-size:9px; margin:0 15mm; width:100%; border-bottom:1px solid #ccc; padding-bottom:5px;">
        <span class="title">${conversation.metadata.title}</span>
      </div>`,
      footerTemplate: `<div style="font-size:9px; margin:0 15mm; width:100%; display:flex; justify-content:space-between;">
        <span>${conversation.metadata.date || new Date().toLocaleDateString()}</span>
        <span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span>
      </div>`
    });
    
    this.logger.info('PDF Export complete.');
    return filepath;
  }
}
