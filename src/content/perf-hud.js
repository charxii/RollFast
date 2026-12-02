/* RollFast — Floating Performance HUD & In-Page Quick Drawer */
(function (global) {
  'use strict';

  const POS_STORAGE_KEY = 'r20bg_hud_pos_v1';

  function createPerfHud(hooks) {
    let settings = global.R20BG_CONFIG.DEFAULT_SETTINGS;
    let hudEl = null;
    let drawerEl = null;
    let drawerOpen = false;
    let lastMetrics = {
      fps: 0,
      frameMs: 0,
      isIdle: false,
      targetFps: 0,
      mode: 'adaptive60',
      heapUsedMB: null,
      wheelCoalesced: 0,
      perfReady: false,
      perfWaitSec: 6
    };
    let diagBusy = false;

    function syncDiagButton() {
      if (!drawerEl || diagBusy) return;
      const btn = drawerEl.querySelector('button[data-action="diag"]');
      if (!btn) return;
      if (lastMetrics.perfReady) {
        btn.disabled = false;
        btn.textContent = 'Copy Perf Report';
        btn.title = 'Copy clean post-load performance telemetry';
      } else {
        btn.disabled = true;
        const sec = Math.max(1, Number(lastMetrics.perfWaitSec) || 6);
        btn.textContent = `Warming up (${sec}s)…`;
        btn.title = 'Waiting for initial map load to settle before capturing metrics';
      }
    }

    function loadSavedPos() {
      try {
        const raw = localStorage.getItem(POS_STORAGE_KEY);
        if (!raw) return null;
        const pos = JSON.parse(raw);
        if (typeof pos.x === 'number' && typeof pos.y === 'number') {
          return pos;
        }
      } catch (_) {}
      return null;
    }

    function savePos(x, y) {
      try {
        localStorage.setItem(POS_STORAGE_KEY, JSON.stringify({ x, y }));
      } catch (_) {}
    }

    function renderDrawer() {
      if (!drawerEl) return;
      drawerEl.innerHTML = `
        <div class="r20bg-drawer-header">
          <strong>RollFast</strong>
          <span class="r20bg-drawer-tag">Live Controls</span>
        </div>
        <div class="r20bg-drawer-section">
          <label class="r20bg-drawer-row">
            <span>FPS Pacer</span>
            <select data-key="fpsMode" class="r20bg-drawer-select">
              <option value="adaptive60" ${settings.fpsMode === 'adaptive60' ? 'selected' : ''}>Adaptive 60 (60 / 15 idle)</option>
              <option value="adaptive120" ${settings.fpsMode === 'adaptive120' ? 'selected' : ''}>Adaptive 120 (120 / 15 idle)</option>
              <option value="adaptive" ${settings.fpsMode === 'adaptive' ? 'selected' : ''}>Adaptive Native (Native / 15)</option>
              <option value="cap60" ${settings.fpsMode === 'cap60' ? 'selected' : ''}>Cap 60 FPS</option>
              <option value="cap45" ${settings.fpsMode === 'cap45' ? 'selected' : ''}>Cap 45 FPS</option>
              <option value="cap30" ${settings.fpsMode === 'cap30' ? 'selected' : ''}>Cap 30 FPS</option>
              <option value="native" ${settings.fpsMode === 'native' ? 'selected' : ''}>Native (Off)</option>
            </select>
          </label>
          <label class="r20bg-drawer-row">
            <span>UI Theme</span>
            <select data-key="themePreset" class="r20bg-drawer-select">
              <option value="obsidian" ${settings.themePreset === 'obsidian' ? 'selected' : ''}>Obsidian Dark</option>
              <option value="slate" ${settings.themePreset === 'slate' ? 'selected' : ''}>Nordic Slate</option>
              <option value="light" ${settings.themePreset === 'light' ? 'selected' : ''}>Clean Light</option>
            </select>
          </label>
          <label class="r20bg-drawer-row">
            <span>readPixels Fix</span>
            <select data-key="readPixelsMode" class="r20bg-drawer-select">
              <option value="clickOnly" ${settings.readPixelsMode === 'clickOnly' ? 'selected' : ''}>Click-Only (No Scroll Stall)</option>
              <option value="blockAll" ${settings.readPixelsMode === 'blockAll' ? 'selected' : ''}>Block All 32×1 (Max FPS)</option>
              <option value="off" ${settings.readPixelsMode === 'off' ? 'selected' : ''}>Off (Native Roll20)</option>
            </select>
          </label>
          <label class="r20bg-drawer-row">
            <span>Offscreen 2D (reload)</span>
            <select data-key="offscreen2dMode" class="r20bg-drawer-select">
              <option value="allRam" ${settings.offscreen2dMode === 'allRam' ? 'selected' : ''}>All Offscreen RAM</option>
              <option value="largeOnly" ${settings.offscreen2dMode === 'largeOnly' ? 'selected' : ''}>Large Tiles RAM (&ge;2048px)</option>
              <option value="native" ${settings.offscreen2dMode === 'native' ? 'selected' : ''}>Native (GPU-Backed)</option>
            </select>
          </label>
          <label class="r20bg-drawer-row">
            <span>Tile Scroll Mode</span>
            <select data-key="tileScrollMode" class="r20bg-drawer-select">
              <option value="scale512" ${settings.tileScrollMode === 'scale512' ? 'selected' : ''}>Live 512px Scale</option>
              <option value="defer" ${settings.tileScrollMode === 'defer' ? 'selected' : ''}>Defer Square Tiles</option>
              <option value="off" ${settings.tileScrollMode === 'off' ? 'selected' : ''}>Off (Full Res Live)</option>
            </select>
          </label>
          <label class="r20bg-drawer-toggle">
            <input type="checkbox" data-key="smartWebglDedup" ${settings.smartWebglDedup ? 'checked' : ''} />
            <span>Defer Scroll Mipmaps</span>
          </label>
          <label class="r20bg-drawer-toggle">
            <input type="checkbox" data-key="zoomCoalesce" ${settings.zoomCoalesce ? 'checked' : ''} />
            <span>60Hz Wheel Coalescer</span>
          </label>
          <label class="r20bg-drawer-toggle">
            <input type="checkbox" data-key="fastCanvas" ${settings.fastCanvas ? 'checked' : ''} />
            <span>Fast WebGL (No MSAA, reload)</span>
          </label>
          <label class="r20bg-drawer-toggle">
            <input type="checkbox" data-key="capCanvasDpr" ${settings.capCanvasDpr ? 'checked' : ''} />
            <span>Cap Canvas 1x DPR (reload)</span>
          </label>
          <label class="r20bg-drawer-toggle">
            <input type="checkbox" data-key="modernTheme" ${settings.modernTheme ? 'checked' : ''} />
            <span>Modern Flat UI Skin</span>
          </label>
          <label class="r20bg-drawer-toggle">
            <input type="checkbox" data-key="chatTrimmer" ${settings.chatTrimmer ? 'checked' : ''} />
            <span>Chat History Trimmer (${settings.chatMaxMessages})</span>
          </label>
          <label class="r20bg-drawer-toggle">
            <input type="checkbox" data-key="cssContainment" ${settings.cssContainment ? 'checked' : ''} />
            <span>CSS Containment & Lazy Paint</span>
          </label>
          <label class="r20bg-drawer-toggle">
            <input type="checkbox" data-key="reduceMotion" ${settings.reduceMotion ? 'checked' : ''} />
            <span>Snappy UI (No Laggy Transitions)</span>
          </label>
          <label class="r20bg-drawer-toggle">
            <input type="checkbox" data-key="compactAvatars" ${settings.compactAvatars ? 'checked' : ''} />
            <span>Compact Player Avatars</span>
          </label>
        </div>
        <div class="r20bg-drawer-actions">
          <button type="button" class="r20bg-drawer-btn" data-action="diag" ${lastMetrics.perfReady ? '' : 'disabled'}>${lastMetrics.perfReady ? 'Copy Perf Report' : `Warming up (${Math.max(1, Number(lastMetrics.perfWaitSec) || 6)}s)…`}</button>
          <button type="button" class="r20bg-drawer-btn" data-action="trim">Trim Chat</button>
        </div>
      `;

      drawerEl.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
        cb.addEventListener('change', () => {
          hooks.patchSettings({ [cb.dataset.key]: cb.checked });
        });
      });

      drawerEl.querySelectorAll('select').forEach((sel) => {
        sel.addEventListener('change', () => {
          const patch = { [sel.dataset.key]: sel.value };
          if (sel.dataset.key === 'themePreset') {
            patch.modernTheme = true;
          }
          hooks.patchSettings(patch);
        });
      });

      drawerEl.querySelectorAll('button[data-action]').forEach((btn) => {
        btn.addEventListener('click', () => {
          if (btn.dataset.action === 'trim') {
            hooks.trimChatNow();
            updateDisplay();
          } else if (btn.dataset.action === 'diag' && hooks.requestDiagnostics && lastMetrics.perfReady) {
            diagBusy = true;
            btn.textContent = 'Reading...';
            hooks.requestDiagnostics().then((report) => {
              const finish = (label, delay) => {
                btn.textContent = label;
                window.setTimeout(() => {
                  diagBusy = false;
                  syncDiagButton();
                }, delay);
              };
              if (!report) {
                finish('Failed', 1400);
                return;
              }
              const text = JSON.stringify(report, null, 2);
              if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(text).then(() => {
                  finish('Copied!', 1600);
                }).catch(() => {
                  console.log('[RollFast Perf Report]', text);
                  finish('Logged to Console', 1800);
                });
              } else {
                console.log('[RollFast Perf Report]', text);
                finish('Logged to Console', 1800);
              }
            });
          }
        });
      });
    }

    function toggleDrawer(force) {
      drawerOpen = typeof force === 'boolean' ? force : !drawerOpen;
      if (!drawerEl) return;
      if (drawerOpen) {
        renderDrawer();
        drawerEl.classList.add('is-open');
      } else {
        drawerEl.classList.remove('is-open');
      }
    }

    function ensureHudDom() {
      if (hudEl && document.contains(hudEl)) return;
      if (!document.body) return;

      hudEl = document.createElement('div');
      hudEl.className = 'r20bg-hud';
      hudEl.innerHTML = `
        <div class="r20bg-hud-drag" title="Drag HUD">
          <span class="r20bg-hud-dot"></span>
          <span class="r20bg-hud-fps">-- FPS</span>
          <span class="r20bg-hud-sep">·</span>
          <span class="r20bg-hud-dom">-- DOM</span>
          <span class="r20bg-hud-heap-wrap"><span class="r20bg-hud-sep">·</span><span class="r20bg-hud-heap">-- MB</span></span>
        </div>
        <div class="r20bg-hud-actions">
          <button type="button" class="r20bg-hud-btn" data-act="palette" title="Command Palette (Ctrl+K / Cmd+K)">⌘K</button>
          <button type="button" class="r20bg-hud-btn" data-act="drawer" title="Quick Settings">⚙</button>
        </div>
        <div class="r20bg-drawer"></div>
      `;

      drawerEl = hudEl.querySelector('.r20bg-drawer');

      const saved = loadSavedPos();
      if (saved) {
        const clampedX = Math.max(8, Math.min(window.innerWidth - 240, saved.x));
        const clampedY = Math.max(8, Math.min(window.innerHeight - 48, saved.y));
        hudEl.style.left = `${clampedX}px`;
        hudEl.style.top = `${clampedY}px`;
        hudEl.style.bottom = 'auto';
        hudEl.style.transform = 'none';
      }

      const dragStrip = hudEl.querySelector('.r20bg-hud-drag');
      let dragging = false;
      let offsetX = 0;
      let offsetY = 0;

      dragStrip.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        dragging = true;
        const rect = hudEl.getBoundingClientRect();
        offsetX = e.clientX - rect.left;
        offsetY = e.clientY - rect.top;
        dragStrip.setPointerCapture(e.pointerId);
      });

      dragStrip.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        const x = Math.max(6, Math.min(window.innerWidth - hudEl.offsetWidth - 6, e.clientX - offsetX));
        const y = Math.max(6, Math.min(window.innerHeight - hudEl.offsetHeight - 6, e.clientY - offsetY));
        hudEl.style.left = `${x}px`;
        hudEl.style.top = `${y}px`;
        hudEl.style.bottom = 'auto';
        hudEl.style.transform = 'none';
      });

      const endDrag = (e) => {
        if (!dragging) return;
        dragging = false;
        if (dragStrip.hasPointerCapture && dragStrip.hasPointerCapture(e.pointerId)) {
          dragStrip.releasePointerCapture(e.pointerId);
        }
        const rect = hudEl.getBoundingClientRect();
        savePos(Math.round(rect.left), Math.round(rect.top));
      };
      dragStrip.addEventListener('pointerup', endDrag);
      dragStrip.addEventListener('pointercancel', endDrag);

      hudEl.querySelector('.r20bg-hud-actions').addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-act]');
        if (!btn) return;
        const act = btn.dataset.act;
        if (act === 'palette') {
          toggleDrawer(false);
          hooks.openPalette();
        } else if (act === 'drawer') {
          toggleDrawer();
        }
      });

      document.addEventListener('mousedown', (e) => {
        if (drawerOpen && hudEl && !hudEl.contains(e.target)) {
          toggleDrawer(false);
        }
      });

      document.body.appendChild(hudEl);
      updateDisplay();
    }

    function updateDisplay() {
      if (!hudEl) return;

      const dotEl = hudEl.querySelector('.r20bg-hud-dot');
      const fpsEl = hudEl.querySelector('.r20bg-hud-fps');
      const domEl = hudEl.querySelector('.r20bg-hud-dom');
      const heapWrap = hudEl.querySelector('.r20bg-hud-heap-wrap');
      const heapEl = hudEl.querySelector('.r20bg-hud-heap');

      const domStats = hooks.getDomStats();
      const fps = lastMetrics.fps;

      if (lastMetrics.softwareWebGL) {
        fpsEl.textContent = `${fps} FPS · SW-GPU!`;
        dotEl.dataset.state = 'bad';
      } else if (lastMetrics.isIdle && String(lastMetrics.mode).startsWith('adaptive')) {
        fpsEl.textContent = `${fps} FPS (idle)`;
        dotEl.dataset.state = 'idle';
      } else {
        fpsEl.textContent = `${fps} FPS`;
        dotEl.dataset.state = fps >= 45 ? 'good' : fps >= 24 ? 'warn' : fps === 0 ? 'idle' : 'bad';
      }

      const chatInfo = domStats.stashedChatMessages > 0
        ? ` (${domStats.activeChatMessages} chat, ${domStats.stashedChatMessages} parked)`
        : ` (${domStats.activeChatMessages} chat)`;
      const zoomInfo = lastMetrics.wheelCoalesced > 0
        ? ` | ${lastMetrics.wheelCoalesced} wheel ticks merged`
        : '';
      domEl.textContent = `${domStats.totalDomNodes} DOM`;
      hudEl.querySelector('.r20bg-hud-drag').title =
        `Frame: ${lastMetrics.frameMs}ms | Mode: ${lastMetrics.mode}${chatInfo}${zoomInfo} — Drag to move`;

      if (typeof lastMetrics.heapUsedMB === 'number') {
        heapWrap.style.display = 'inline';
        heapEl.textContent = `${lastMetrics.heapUsedMB} MB`;
      } else {
        heapWrap.style.display = 'none';
      }

      if (drawerOpen) {
        syncDiagButton();
      }
    }

    function syncVisibility() {
      const visible = settings.enabled && settings.showPerfHud;
      if (visible) {
        ensureHudDom();
        if (hudEl) hudEl.style.display = 'flex';
        if (drawerOpen) renderDrawer();
      } else if (hudEl) {
        hudEl.style.display = 'none';
        toggleDrawer(false);
      }
    }

    function onMetrics(metrics) {
      lastMetrics = Object.assign({}, lastMetrics, metrics);
      if (settings.enabled && settings.showPerfHud) {
        updateDisplay();
      }
    }

    function getSnapshot() {
      return Object.assign({}, lastMetrics, hooks.getDomStats());
    }

    function start() {
      syncVisibility();
    }

    function updateSettings(nextSettings) {
      settings = nextSettings;
      syncVisibility();
      if (settings.enabled && settings.showPerfHud) {
        updateDisplay();
      }
    }

    return {
      start,
      updateSettings,
      onMetrics,
      getSnapshot
    };
  }

  global.R20BG_HUD = { createPerfHud };
})(window);
