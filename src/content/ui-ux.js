/* RollFast — Modern UX Enhancements
 *
 * 1. Spotlight Command Palette (Ctrl+K / Cmd+K): instant journal jump, tab switch, quick actions
 * 2. Smooth Sidebar Resizer: drag-resize #rightsidebar cleanly and persist width
 */
(function (global) {
  'use strict';

  function createUxController(hooks) {
    let settings = global.R20BG_CONFIG.DEFAULT_SETTINGS;

    // Palette DOM
    let paletteBackdrop = null;
    let paletteInput = null;
    let paletteList = null;
    let paletteItems = [];
    let selectedIndex = 0;
    let isPaletteOpen = false;

    // Sidebar resizer & exact width observer
    let resizeHandle = null;
    let sidebarObserver = null;
    let isDraggingSidebar = false;

    function syncActualSidebarWidth(sidebar) {
      if (!sidebar) return;
      const rect = sidebar.getBoundingClientRect();
      if (rect.width > 100) {
        document.documentElement.style.setProperty('--r20bg-actual-sidebar-width', `${Math.round(rect.width)}px`);
      }
    }

    function applySidebarWidth(widthPx) {
      if (!widthPx || widthPx <= 0) {
        document.documentElement.removeAttribute('data-r20bg-custom-sidebar');
        document.documentElement.style.removeProperty('--r20bg-sidebar-width');
        const sidebar = document.getElementById('rightsidebar');
        if (sidebar) {
          sidebar.style.removeProperty('width');
          syncActualSidebarWidth(sidebar);
        }
        return;
      }
      const clamped = Math.max(260, Math.min(640, Math.round(widthPx)));
      document.documentElement.dataset.r20bgCustomSidebar = 'true';
      document.documentElement.style.setProperty('--r20bg-sidebar-width', `${clamped}px`);
      const sidebar = document.getElementById('rightsidebar');
      if (sidebar) {
        sidebar.style.setProperty('width', `${clamped}px`, 'important');
        syncActualSidebarWidth(sidebar);
      }
    }

    function clearSidebarWidth() {
      document.documentElement.removeAttribute('data-r20bg-custom-sidebar');
      document.documentElement.style.removeProperty('--r20bg-sidebar-width');
      const sidebar = document.getElementById('rightsidebar');
      if (sidebar) {
        sidebar.style.removeProperty('width');
        syncActualSidebarWidth(sidebar);
      }
    }

    function collectJournalItems() {
      const items = [];
      const seen = new Set();

      const selectors = [
        '#journal .journalitem',
        '#journal li.character',
        '#journal li.handout',
        '#journal [data-itemid]'
      ];
      const nodes = document.querySelectorAll(selectors.join(', '));

      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        const nameEl = node.querySelector('.name, .namecontainer, a, span');
        const rawName = (nameEl ? nameEl.textContent : node.textContent || '').trim().replace(/\s+/g, ' ');
        if (!rawName || rawName.length < 1) continue;

        const key = `${node.dataset.itemid || rawName}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const isChar = node.classList.contains('character');
        const isHandout = node.classList.contains('handout');
        const badge = isChar ? 'Character' : isHandout ? 'Handout' : 'Journal';

        items.push({
          id: `journal:${key}`,
          title: rawName,
          subtitle: `Open ${badge} from Journal`,
          badge,
          keywords: `${rawName} ${badge} journal sheet`.toLowerCase(),
          run: () => {
            const clickable = node.querySelector('.name, .namecontainer') || node;
            clickable.click();
          }
        });
      }
      return items;
    }

    function clickSidebarTab(tabKey, fallbackSelector) {
      const selectors = [
        `#rightsidebar a[href="#${tabKey}"]`,
        `#rightsidebar li[data-tab="${tabKey}"] a`,
        `#rightsidebar li[data-tab="${tabKey}"]`,
        `[role="tab"][aria-controls="${tabKey}"]`,
        fallbackSelector
      ].filter(Boolean);

      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (el) {
          el.click();
          return true;
        }
      }
      return false;
    }

    function buildCommandItems() {
      const actions = [
        {
          id: 'action:theme-cycle',
          title: 'Cycle UI Theme Preset',
          subtitle: `Current: ${settings.themePreset} (Obsidian → Slate → Light)`,
          badge: 'Theme',
          keywords: 'theme dark light obsidian slate skin color',
          run: () => {
            const order = ['obsidian', 'slate', 'light'];
            const next = order[(order.indexOf(settings.themePreset) + 1) % order.length];
            hooks.patchSettings({ modernTheme: true, themePreset: next });
          }
        },
        {
          id: 'action:theme-toggle',
          title: settings.modernTheme ? 'Disable Modern UI Theme' : 'Enable Modern UI Theme',
          subtitle: 'Switch between RollFast skin and native Roll20 styling',
          badge: 'Theme',
          keywords: 'modern ui toggle theme native default',
          run: () => hooks.patchSettings({ modernTheme: !settings.modernTheme })
        },
        {
          id: 'action:zoom-coalesce',
          title: settings.zoomCoalesce ? 'Disable Zoom Smooth Coalescer' : 'Enable Zoom Smooth Coalescer',
          subtitle: 'Batch rapid mouse-wheel / trackpad zoom events to 1 per frame',
          badge: 'Perf',
          keywords: 'zoom wheel smooth stutter lag coalesce perf',
          run: () => hooks.patchSettings({ zoomCoalesce: !settings.zoomCoalesce })
        },
        {
          id: 'action:fps-cycle',
          title: 'Cycle FPS Pacing Mode',
          subtitle: `Current: ${settings.fpsMode} (Adaptive → Cap 60 → 45 → 30 → Native)`,
          badge: 'Perf',
          keywords: 'fps frame rate cap adaptive idle throttle performance cpu gpu',
          run: () => {
            const order = ['adaptive', 'cap60', 'cap45', 'cap30', 'native'];
            const next = order[(order.indexOf(settings.fpsMode) + 1) % order.length];
            hooks.patchSettings({ fpsMode: next });
          }
        },
        {
          id: 'action:trim-chat',
          title: 'Trim Chat History Now',
          subtitle: `Park older chat messages beyond ${settings.chatMaxMessages} to speed up DOM`,
          badge: 'Perf',
          keywords: 'chat trim prune clear lag dom optimize',
          run: () => hooks.trimChatNow()
        },
        {
          id: 'action:chat-bottom',
          title: 'Scroll Chat to Latest Message',
          subtitle: 'Jump to the bottom of #textchat',
          badge: 'Chat',
          keywords: 'scroll bottom latest chat message',
          run: () => {
            const scroller = document.getElementById('textchat');
            if (scroller) scroller.scrollTop = scroller.scrollHeight;
          }
        },
        {
          id: 'action:avatars',
          title: settings.compactAvatars ? 'Restore Full Player Avatars' : 'Enable Compact Player Avatars',
          subtitle: 'Shrink bottom #playerzone cards into slim pills',
          badge: 'UI',
          keywords: 'avatar video playerzone compact hide bottom bar',
          run: () => hooks.patchSettings({ compactAvatars: !settings.compactAvatars })
        },
        {
          id: 'action:hud',
          title: settings.showPerfHud ? 'Hide Performance HUD' : 'Show Performance HUD',
          subtitle: 'Toggle floating FPS / DOM / Heap telemetry pill',
          badge: 'Perf',
          keywords: 'hud fps counter stats monitor telemetry',
          run: () => hooks.patchSettings({ showPerfHud: !settings.showPerfHud })
        },
        {
          id: 'action:sidebar-toggle',
          title: 'Collapse / Expand Right Sidebar',
          subtitle: 'Click Roll20 sidebar toggle control',
          badge: 'View',
          keywords: 'sidebar collapse expand hide panel',
          run: () => {
            const ctrl = document.getElementById('sidebarcontrol');
            if (ctrl) ctrl.click();
          }
        },
        // Sidebar tab jumps
        {
          id: 'tab:chat',
          title: 'Jump to Chat Tab',
          subtitle: 'Switch sidebar to Text Chat',
          badge: 'Tab',
          keywords: 'tab chat rolls text',
          run: () => clickSidebarTab('textchat', '.ui-tabs-nav a[href="#textchat"]')
        },
        {
          id: 'tab:journal',
          title: 'Jump to Journal Tab',
          subtitle: 'Switch sidebar to Characters & Handouts',
          badge: 'Tab',
          keywords: 'tab journal characters handouts npc',
          run: () => clickSidebarTab('journal', '.ui-tabs-nav a[href="#journal"]')
        },
        {
          id: 'tab:art',
          title: 'Jump to Art Library Tab',
          subtitle: 'Switch sidebar to Art Library',
          badge: 'Tab',
          keywords: 'tab art library tokens maps assets',
          run: () => clickSidebarTab('artlibrary', '.ui-tabs-nav a[href="#artlibrary"]')
        },
        {
          id: 'tab:compendium',
          title: 'Jump to Compendium Tab',
          subtitle: 'Switch sidebar to Rules & Spells Compendium',
          badge: 'Tab',
          keywords: 'tab compendium spells rules monsters',
          run: () => clickSidebarTab('compendium', '.ui-tabs-nav a[href="#compendium"]')
        },
        {
          id: 'tab:jukebox',
          title: 'Jump to Jukebox Tab',
          subtitle: 'Switch sidebar to Music & Audio',
          badge: 'Tab',
          keywords: 'tab jukebox music audio sound',
          run: () => clickSidebarTab('jukebox', '.ui-tabs-nav a[href="#jukebox"]')
        },
        {
          id: 'tab:collections',
          title: 'Jump to Collections / Macros Tab',
          subtitle: 'Switch sidebar to Macros, Decks & Rollable Tables',
          badge: 'Tab',
          keywords: 'tab collections macros decks tables',
          run: () => clickSidebarTab('decks', '.ui-tabs-nav a[href="#decks"]')
        },
        {
          id: 'tab:settings',
          title: 'Jump to Roll20 Settings Tab',
          subtitle: 'Switch sidebar to My Settings',
          badge: 'Tab',
          keywords: 'tab settings preferences roll20',
          run: () => clickSidebarTab('mysettings', '.ui-tabs-nav a[href="#mysettings"]')
        }
      ];

      return actions.concat(collectJournalItems());
    }

    function scoreItem(item, query) {
      if (!query) return 1;
      const q = query.toLowerCase().trim();
      const title = item.title.toLowerCase();
      if (title === q) return 100;
      if (title.startsWith(q)) return 80;
      if (title.includes(q)) return 60;
      if (item.keywords && item.keywords.includes(q)) return 40;

      let qi = 0;
      for (let i = 0; i < title.length && qi < q.length; i++) {
        if (title[i] === q[qi]) qi++;
      }
      return qi === q.length ? 20 : 0;
    }

    function renderPaletteList(query) {
      if (!paletteList) return;
      const all = buildCommandItems();
      const filtered = all
        .map((item) => ({ item, score: scoreItem(item, query) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 14)
        .map((x) => x.item);

      paletteItems = filtered;
      selectedIndex = 0;
      paletteList.innerHTML = '';

      if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'r20bg-palette-empty';
        empty.textContent = 'No matching commands or journal entries.';
        paletteList.appendChild(empty);
        return;
      }

      filtered.forEach((item, idx) => {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'r20bg-palette-item' + (idx === 0 ? ' is-selected' : '');
        row.dataset.index = String(idx);

        const main = document.createElement('div');
        main.className = 'r20bg-palette-item-main';

        const title = document.createElement('div');
        title.className = 'r20bg-palette-item-title';
        title.textContent = item.title;

        const sub = document.createElement('div');
        sub.className = 'r20bg-palette-item-sub';
        sub.textContent = item.subtitle;

        main.appendChild(title);
        main.appendChild(sub);

        const badge = document.createElement('span');
        badge.className = 'r20bg-palette-badge';
        badge.textContent = item.badge;

        row.appendChild(main);
        row.appendChild(badge);

        row.addEventListener('mouseenter', () => {
          setSelectedIndex(idx);
        });
        row.addEventListener('click', () => {
          executeSelected(idx);
        });

        paletteList.appendChild(row);
      });
    }

    function setSelectedIndex(idx) {
      if (!paletteList || paletteItems.length === 0) return;
      selectedIndex = (idx + paletteItems.length) % paletteItems.length;
      const rows = paletteList.querySelectorAll('.r20bg-palette-item');
      rows.forEach((row, i) => {
        row.classList.toggle('is-selected', i === selectedIndex);
        if (i === selectedIndex) {
          row.scrollIntoView({ block: 'nearest' });
        }
      });
    }

    function executeSelected(explicitIdx) {
      const idx = typeof explicitIdx === 'number' ? explicitIdx : selectedIndex;
      const item = paletteItems[idx];
      closePalette();
      if (item && typeof item.run === 'function') {
        item.run();
      }
    }

    function ensurePaletteDom() {
      if (paletteBackdrop && document.contains(paletteBackdrop)) return;

      paletteBackdrop = document.createElement('div');
      paletteBackdrop.className = 'r20bg-palette-backdrop';
      paletteBackdrop.setAttribute('role', 'dialog');
      paletteBackdrop.setAttribute('aria-label', 'RollFast Command Palette');
      paletteBackdrop.innerHTML = `
        <div class="r20bg-palette-modal">
          <div class="r20bg-palette-header">
            <span class="r20bg-palette-icon">⌘</span>
            <input type="text" class="r20bg-palette-input" placeholder="Search journal characters, tabs, or RollFast actions..." autocomplete="off" spellcheck="false" />
            <kbd class="r20bg-kbd">ESC</kbd>
          </div>
          <div class="r20bg-palette-list"></div>
          <div class="r20bg-palette-footer">
            <span><kbd class="r20bg-kbd">↑↓</kbd> navigate</span>
            <span><kbd class="r20bg-kbd">↵</kbd> run</span>
            <span><kbd class="r20bg-kbd">ESC</kbd> close</span>
          </div>
        </div>
      `;

      paletteInput = paletteBackdrop.querySelector('.r20bg-palette-input');
      paletteList = paletteBackdrop.querySelector('.r20bg-palette-list');

      paletteBackdrop.addEventListener('mousedown', (e) => {
        if (e.target === paletteBackdrop) {
          closePalette();
        }
      });

      paletteInput.addEventListener('input', () => {
        renderPaletteList(paletteInput.value);
      });

      paletteInput.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          setSelectedIndex(selectedIndex + 1);
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          setSelectedIndex(selectedIndex - 1);
        } else if (e.key === 'Enter') {
          e.preventDefault();
          executeSelected();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          closePalette();
        }
      });

      document.body.appendChild(paletteBackdrop);
    }

    function openPalette() {
      if (!document.body) return;
      ensurePaletteDom();
      isPaletteOpen = true;
      paletteBackdrop.classList.add('is-open');
      paletteInput.value = '';
      renderPaletteList('');
      requestAnimationFrame(() => paletteInput.focus());
    }

    function closePalette() {
      if (!paletteBackdrop) return;
      isPaletteOpen = false;
      paletteBackdrop.classList.remove('is-open');
    }

    function togglePalette() {
      if (isPaletteOpen) closePalette();
      else openPalette();
    }

    function ensureSidebarResizer() {
      const sidebar = document.getElementById('rightsidebar');
      if (!sidebar) return;

      // Always observe #rightsidebar's true rendered width so #textchat-input is pixel-flush
      if (!sidebarObserver && typeof ResizeObserver !== 'undefined') {
        sidebarObserver = new ResizeObserver(() => {
          syncActualSidebarWidth(sidebar);
        });
        sidebarObserver.observe(sidebar);
      }
      syncActualSidebarWidth(sidebar);

      const shouldEnable = settings.enabled && settings.resizableSidebar;
      if (!shouldEnable) {
        if (resizeHandle) {
          resizeHandle.remove();
          resizeHandle = null;
        }
        clearSidebarWidth();
        return;
      }

      applySidebarWidth(settings.sidebarWidth);

      if (resizeHandle && resizeHandle.parentNode === sidebar) {
        return;
      }

      resizeHandle = document.createElement('div');
      resizeHandle.className = 'r20bg-sidebar-resizer';
      resizeHandle.title = 'Drag to resize sidebar (double-click to reset to native width)';

      resizeHandle.addEventListener('dblclick', () => {
        applySidebarWidth(0);
        hooks.patchSettings({ sidebarWidth: 0 });
        window.dispatchEvent(new Event('resize'));
      });

      resizeHandle.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        isDraggingSidebar = true;
        resizeHandle.setPointerCapture(e.pointerId);
        document.documentElement.classList.add('r20bg-resizing');
      });

      resizeHandle.addEventListener('pointermove', (e) => {
        if (!isDraggingSidebar) return;
        const newWidth = Math.max(260, Math.min(640, window.innerWidth - e.clientX));
        applySidebarWidth(newWidth);
      });

      const finishDrag = (e) => {
        if (!isDraggingSidebar) return;
        isDraggingSidebar = false;
        if (resizeHandle && resizeHandle.hasPointerCapture && resizeHandle.hasPointerCapture(e.pointerId)) {
          resizeHandle.releasePointerCapture(e.pointerId);
        }
        document.documentElement.classList.remove('r20bg-resizing');
        const current = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--r20bg-sidebar-width'), 10);
        if (!Number.isNaN(current)) {
          hooks.patchSettings({ sidebarWidth: current });
        }
        window.dispatchEvent(new Event('resize'));
      };

      resizeHandle.addEventListener('pointerup', finishDrag);
      resizeHandle.addEventListener('pointercancel', finishDrag);

      sidebar.appendChild(resizeHandle);
    }

    function handleGlobalKeydown(e) {
      if (!settings.enabled) return;

      // Ctrl+K or Cmd+K -> Command Palette
      if (settings.commandPalette && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        e.stopPropagation();
        togglePalette();
        return;
      }

      if (e.key === 'Escape' && isPaletteOpen) {
        e.preventDefault();
        closePalette();
      }
    }

    function start() {
      window.addEventListener('keydown', handleGlobalKeydown, true);
      ensureSidebarResizer();

      const retryTimer = window.setInterval(() => {
        if (document.getElementById('rightsidebar')) {
          ensureSidebarResizer();
          window.clearInterval(retryTimer);
        }
      }, 1000);
      window.setTimeout(() => window.clearInterval(retryTimer), 20000);
    }

    function updateSettings(nextSettings) {
      settings = nextSettings;
      ensureSidebarResizer();
      if (!settings.enabled && isPaletteOpen) {
        closePalette();
      }
    }

    return {
      start,
      updateSettings,
      openPalette,
      closePalette,
      togglePalette
    };
  }

  global.R20BG_UX = { createUxController };
})(window);
