/* RollFast — DOM Performance Optimizer
 *
 * Addresses Roll20's two biggest DOM/layout bottlenecks:
 * 1. Unbounded #textchat message history causing O(N) style/layout recalcs
 * 2. Eager decoding of hundreds of sidebar journal/art/compendium thumbnails
 */
(function (global) {
  'use strict';

  const rIC = window.requestIdleCallback || ((cb) => window.setTimeout(cb, 120));

  function createDomOptimizer() {
    let settings = global.R20BG_CONFIG.DEFAULT_SETTINGS;
    let chatObserver = null;
    let sidebarObserver = null;
    let rootObserver = null;
    let chatContentEl = null;
    let bannerEl = null;
    let trimScheduled = false;
    let lazyScheduled = false;

    // Stashed oldest chat nodes (chronological order: index 0 is oldest)
    const stashedMessages = [];

    function getChatContent() {
      if (chatContentEl && document.contains(chatContentEl)) {
        return chatContentEl;
      }
      chatContentEl = document.querySelector('#textchat .content');
      return chatContentEl;
    }

    function getChatScroller() {
      return document.getElementById('textchat');
    }

    function getActiveMessages(container) {
      if (!container) return [];
      const msgs = [];
      for (let i = 0; i < container.children.length; i++) {
        const child = container.children[i];
        if (child.classList && child.classList.contains('message')) {
          msgs.push(child);
        }
      }
      return msgs;
    }

    function ensureBanner(container) {
      if (!container) return null;
      if (stashedMessages.length === 0) {
        if (bannerEl && bannerEl.parentNode) {
          bannerEl.remove();
        }
        return null;
      }

      if (!bannerEl) {
        bannerEl = document.createElement('div');
        bannerEl.className = 'r20bg-chat-banner';
        bannerEl.innerHTML = `
          <span class="r20bg-chat-banner-text"></span>
          <div class="r20bg-chat-banner-actions">
            <button type="button" class="r20bg-chat-btn" data-action="load-batch">Load 40</button>
            <button type="button" class="r20bg-chat-btn r20bg-chat-btn-ghost" data-action="load-all">All</button>
          </div>
        `;
        bannerEl.addEventListener('click', (e) => {
          const btn = e.target.closest('button[data-action]');
          if (!btn) return;
          if (btn.dataset.action === 'load-batch') {
            restoreMessages(40);
          } else if (btn.dataset.action === 'load-all') {
            restoreMessages(stashedMessages.length);
          }
        });
      }

      const textEl = bannerEl.querySelector('.r20bg-chat-banner-text');
      if (textEl) {
        textEl.textContent = `${stashedMessages.length} older message${stashedMessages.length === 1 ? '' : 's'} parked to keep chat fast`;
      }

      if (bannerEl.parentNode !== container || container.firstElementChild !== bannerEl) {
        container.insertBefore(bannerEl, container.firstChild);
      }

      return bannerEl;
    }

    function trimChatNow() {
      trimScheduled = false;
      if (!settings.enabled || !settings.chatTrimmer) {
        return 0;
      }

      const container = getChatContent();
      if (!container) return 0;

      const messages = getActiveMessages(container);
      const max = settings.chatMaxMessages;
      const overflow = messages.length - max;

      if (overflow <= 0) {
        ensureBanner(container);
        return 0;
      }

      // Preserve scroll position if user is scrolled up reading history
      const scroller = getChatScroller();
      const wasNearBottom = scroller
        ? (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight) < 80
        : true;
      const prevHeight = scroller ? scroller.scrollHeight : 0;

      for (let i = 0; i < overflow; i++) {
        const node = messages[i];
        if (node && node.parentNode === container) {
          container.removeChild(node);
          stashedMessages.push(node);
        }
      }

      ensureBanner(container);

      if (scroller && !wasNearBottom) {
        const delta = prevHeight - scroller.scrollHeight;
        scroller.scrollTop = Math.max(0, scroller.scrollTop - delta);
      }

      return overflow;
    }

    function restoreMessages(count) {
      const container = getChatContent();
      if (!container || stashedMessages.length === 0) return 0;

      const n = Math.min(count, stashedMessages.length);
      const scroller = getChatScroller();
      const prevScrollHeight = scroller ? scroller.scrollHeight : 0;

      // Pop the most recent stashed items so chronological order stays intact
      const toRestore = stashedMessages.splice(stashedMessages.length - n, n);
      const frag = document.createDocumentFragment();
      for (let i = 0; i < toRestore.length; i++) {
        frag.appendChild(toRestore[i]);
      }

      const anchor = (bannerEl && bannerEl.parentNode === container)
        ? bannerEl.nextSibling
        : container.firstChild;
      container.insertBefore(frag, anchor);
      ensureBanner(container);

      if (scroller) {
        const addedHeight = scroller.scrollHeight - prevScrollHeight;
        scroller.scrollTop += addedHeight;
      }
      return n;
    }

    function scheduleTrim() {
      if (trimScheduled || !settings.enabled || !settings.chatTrimmer) return;
      trimScheduled = true;
      rIC(() => {
        trimChatNow();
      });
    }

    function optimizeSidebarImages() {
      lazyScheduled = false;
      if (!settings.enabled || !settings.lazyImages) return;

      const targets = document.querySelectorAll(
        '#journal img:not([data-r20bg-lazy]), ' +
        '#artlibrary img:not([data-r20bg-lazy]), ' +
        '#compendium img:not([data-r20bg-lazy]), ' +
        '#jukebox img:not([data-r20bg-lazy]), ' +
        '#textchat img:not([data-r20bg-lazy]), ' +
        '#page-toolbar img:not([data-r20bg-lazy])'
      );

      for (let i = 0; i < targets.length; i++) {
        const img = targets[i];
        img.loading = 'lazy';
        img.decoding = 'async';
        img.dataset.r20bgLazy = '1';
      }
    }

    function scheduleLazyScan() {
      if (lazyScheduled || !settings.enabled || !settings.lazyImages) return;
      lazyScheduled = true;
      rIC(() => {
        optimizeSidebarImages();
      });
    }

    function attachChatObserver() {
      const container = getChatContent();
      if (!container) return false;

      if (chatObserver) {
        chatObserver.disconnect();
      }
      chatObserver = new MutationObserver((mutations) => {
        let added = false;
        for (let i = 0; i < mutations.length; i++) {
          if (mutations[i].addedNodes.length > 0) {
            added = true;
            break;
          }
        }
        if (added) {
          scheduleTrim();
          scheduleLazyScan();
        }
      });

      chatObserver.observe(container, { childList: true });
      scheduleTrim();
      return true;
    }

    function attachSidebarObserver() {
      if (sidebarObserver) return true;
      const sidebar = document.getElementById('rightsidebar');
      if (!sidebar) return false;

      sidebarObserver = new MutationObserver(() => {
        scheduleLazyScan();
      });
      sidebarObserver.observe(sidebar, { childList: true, subtree: true });
      scheduleLazyScan();
      return true;
    }

    function start() {
      const hasChat = attachChatObserver();
      const hasSidebar = attachSidebarObserver();

      if (!hasChat || !hasSidebar) {
        // Wait for Roll20 to finish mounting #textchat and #rightsidebar, then disconnect
        rootObserver = new MutationObserver(() => {
          const chatReady = Boolean(chatObserver) || attachChatObserver();
          const sideReady = Boolean(sidebarObserver) || attachSidebarObserver();
          if (chatReady && sideReady && rootObserver) {
            rootObserver.disconnect();
            rootObserver = null;
          }
        });
        if (document.body) {
          rootObserver.observe(document.body, { childList: true, subtree: true });
        }
      }

      scheduleLazyScan();
    }

    function updateSettings(nextSettings) {
      const wasTrimming = settings.enabled && settings.chatTrimmer;
      settings = nextSettings;
      const nowTrimming = settings.enabled && settings.chatTrimmer;

      if (nowTrimming) {
        attachChatObserver();
        scheduleTrim();
      } else if (wasTrimming && !nowTrimming && stashedMessages.length > 0) {
        restoreMessages(stashedMessages.length);
      }

      if (settings.enabled && settings.lazyImages) {
        scheduleLazyScan();
      }
    }

    function getStats() {
      const container = getChatContent();
      const activeChatMessages = container ? getActiveMessages(container).length : 0;
      return {
        activeChatMessages,
        stashedChatMessages: stashedMessages.length,
        totalDomNodes: document.getElementsByTagName('*').length
      };
    }

    return {
      start,
      updateSettings,
      trimChatNow,
      restoreMessages,
      getStats
    };
  }

  global.R20BG_DOM_OPT = { createDomOptimizer };
})(window);
