/**
 * PlaywrightScroller - Node.js implementation of the scroll engine
 * Automatically scrolls ChatGPT page to load all messages
 */

export class PlaywrightScroller {
  constructor(page, options = {}) {
    this.page = page;
    this.speed = options.speed || 'normal';
    this.maxRetries = options.maxRetries || 3;
    this.chunkSize = options.chunkSize || 100;
    this.onProgress = options.onProgress || (() => {});
    this.logger = options.logger || console;
    
    this.delays = {
      fast: 100,
      normal: 300,
      slow: 800
    };
  }

  async scrollFull() {
    this.logger.info('Starting full scroll sequence...');
    
    await this.scrollToBottom();
    let prevCount = await this.getMessageCount();
    let retries = 0;
    
    this.logger.info(`Initial message count: ${prevCount}`);
    
    while (true) {
      const isAtTop = await this.getScrollState().then(s => s.atTop);
      if (isAtTop) {
        this.logger.info('Reached the top of the conversation.');
        break;
      }
      
      await this.scrollUpViewport();
      await this.waitForStableDOM();
      
      const currentCount = await this.getMessageCount();
      
      if (currentCount === prevCount) {
        retries++;
        if (retries >= this.maxRetries) {
          this.logger.warn(`Max retries (${this.maxRetries}) reached. Assuming no more messages.`);
          break;
        }
        const delay = this.delays[this.speed] * Math.pow(2, retries);
        this.logger.debug(`No new messages. Retrying in ${delay}ms (attempt ${retries})`);
        await this.page.waitForTimeout(delay);
      } else {
        this.logger.info(`Loaded ${currentCount - prevCount} new messages. Total: ${currentCount}`);
        retries = 0;
        prevCount = currentCount;
        this.onProgress({ currentCount });
      }
      
      await this.page.waitForTimeout(this.delays[this.speed]);
    }
    
    return await this.getMessageCount();
  }

  async scrollToTop() {
    await this.page.evaluate(() => {
      const container = document.querySelector('main .flex.flex-col') || window;
      container.scrollTo(0, 0);
    });
  }

  async scrollToBottom() {
    await this.page.evaluate(() => {
      const container = document.querySelector('main .flex.flex-col') || window;
      container.scrollTo(0, document.body.scrollHeight);
    });
  }

  async scrollUpViewport() {
    await this.page.evaluate(() => {
      const container = document.querySelector('main .flex.flex-col') || window;
      container.scrollBy(0, -window.innerHeight * 0.8);
    });
  }

  async waitForStableDOM(timeout = 3000) {
    try {
      await this.page.waitForFunction(() => {
        if (!window.__lastMutationTime) {
          const obs = new MutationObserver(() => { window.__lastMutationTime = Date.now(); });
          obs.observe(document.body, { childList: true, subtree: true });
          window.__lastMutationTime = Date.now();
          return false; // wait for at least one check cycle
        }
        return (Date.now() - window.__lastMutationTime) > 500;
      }, { timeout });
    } catch (e) {
      // Timeout expected if DOM is already stable
    }
  }

  async getMessageCount() {
    return await this.page.evaluate(() => {
      return document.querySelectorAll('[data-message-author-role]').length;
    });
  }

  async getScrollState() {
    return await this.page.evaluate(() => {
      const container = document.querySelector('main .flex.flex-col') || document.documentElement;
      const top = container.scrollTop;
      const height = container.scrollHeight;
      const client = container.clientHeight;
      return {
        top,
        bottom: top + client,
        height,
        atTop: top <= 10,
        atBottom: Math.abs(height - (top + client)) <= 10
      };
    });
  }
}
