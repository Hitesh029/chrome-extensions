/**
 * BrowserManager - Manages Playwright browser instance
 * Connects to existing Chrome profile for zero-login access
 */
import { chromium } from 'playwright';
import path from 'path';
import os from 'os';
import fs from 'fs';

export class BrowserManager {
  constructor(options = {}) {
    this.profilePath = options.profilePath || this.getDefaultProfilePath();
    this.headless = options.headless || false;
    this.timeout = options.timeout || 30000;
    this.logger = options.logger || console;
    this.context = null;
    this.browser = null;
    this.page = null;
  }

  getDefaultProfilePath() {
    const platform = os.platform();
    const homeDir = os.homedir();
    
    if (platform === 'win32') {
      return path.join(homeDir, 'AppData', 'Local', 'Google', 'Chrome', 'User Data');
    } else if (platform === 'darwin') {
      return path.join(homeDir, 'Library', 'Application Support', 'Google', 'Chrome');
    } else {
      return path.join(homeDir, '.config', 'google-chrome');
    }
  }

  async launch() {
    this.logger.info(`Launching Chrome using profile: ${this.profilePath}`);
    
    if (!fs.existsSync(this.profilePath)) {
      this.logger.warn(`Profile path not found: ${this.profilePath}. Will launch generic instance.`);
      this.browser = await chromium.launch({ headless: this.headless });
      this.context = await this.browser.newContext();
    } else {
      try {
        this.context = await chromium.launchPersistentContext(this.profilePath, {
          headless: this.headless,
          args: ['--disable-blink-features=AutomationControlled'],
          channel: 'chrome' // Force using system Chrome, not Chromium
        });
      } catch (err) {
        this.logger.warn('Chrome profile is currently in use (Chrome is likely open).');
        this.logger.warn('Falling back to a fresh browser session. You will need to log in to ChatGPT manually.');
        
        // Fallback to a standard browser context
        this.browser = await chromium.launch({ headless: false }); // Force headed so they can log in
        this.context = await this.browser.newContext();
      }
    }
    
    return this.context;
  }

  async findChatGPTTab() {
    this.logger.info('Looking for ChatGPT tabs...');
    const pages = this.context.pages();
    
    for (const p of pages) {
      if (p.url().includes('chatgpt.com') || p.url().includes('chat.openai.com')) {
        this.logger.info('Found existing ChatGPT tab.');
        this.page = p;
        await this.page.bringToFront();
        return this.page;
      }
    }
    
    this.logger.info('No ChatGPT tab found. Opening new one.');
    this.page = await this.context.newPage();
    return this.page;
  }

  async openChatGPT(url = 'https://chatgpt.com') {
    if (!this.page) {
      await this.findChatGPTTab();
    }
    this.logger.info(`Navigating to ${url}`);
    await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: this.timeout });
    return this.page;
  }

  getPage() {
    return this.page;
  }

  async close() {
    if (this.context) {
      this.logger.info('Closing browser context...');
      await this.context.close();
      this.context = null;
    }
    if (this.browser) {
      await this.browser.close();
      this.browser = null;
    }
  }
}
