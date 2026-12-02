/* RollFast — Content Script Orchestrator
 *
 * Syncs settings between chrome.storage.sync, documentElement CSS hooks,
 * the MAIN-world frame governor, DOM optimizer, UX controller, Perf HUD,
 * and the extension popup.
 */
(function (global) {
  'use strict';

  if (global.__R20BG_BOOTSTRAPPED__) {
    return;
  }
  global.__R20BG_BOOTSTRAPPED__ = true;

  const { loadSettings, saveSettings, onSettingsChanged, DEFAULT_SETTINGS } = global.R20BG_CONFIG;

  let currentSettings = DEFAULT_SETTINGS;
  let domOpt = null;
  let uxCtrl = null;
  let hudCtrl = null;
  let domReady = false;

  function applyDocumentFlags(s) {
    const root = document.documentElement;
    if (!root) return;

    root.dataset.r20bgEnabled = String(Boolean(s.enabled));
    root.dataset.r20bgContainment = String(Boolean(s.enabled && s.cssContainment));
    root.dataset.r20bgReduceMotion = String(Boolean(s.enabled && s.reduceMotion));
    root.dataset.r20bgTheme = (s.enabled && s.modernTheme) ? s.themePreset : 'off';
    root.dataset.r20bgCompactAvatars = String(Boolean(s.enabled && s.compactAvatars));
    root.dataset.r20bgCompactToolbar = String(Boolean(s.enabled && s.compactToolbar));
    root.dataset.r20bgResizableSidebar = String(Boolean(s.enabled && s.resizableSidebar));
  }

  function pushConfigToMainWorld(s) {
    document.dispatchEvent(new CustomEvent('r20bg:config', {
      detail: {
        enabled: Boolean(s.enabled),
        fpsMode: s.fpsMode,
        idleFps: s.idleFps,
        idleDelayMs: s.idleDelayMs,
        zoomCoalesce: Boolean(s.zoomCoalesce),
        readPixelsMode: s.readPixelsMode,
        tileScrollMode: s.tileScrollMode,
        smartWebglDedup: Boolean(s.smartWebglDedup),
        offscreen2dMode: s.offscreen2dMode,
        fastCanvas: Boolean(s.fastCanvas),
        capCanvasDpr: Boolean(s.capCanvasDpr)
      }
    }));
  }

  function requestDiagnostics() {
    return new Promise((resolve) => {
      const timeout = window.setTimeout(() => resolve(null), 1000);
      const handler = (ev) => {
        window.clearTimeout(timeout);
        document.removeEventListener('r20bg:diagReport', handler);
        resolve(ev && ev.detail ? ev.detail : null);
      };
      document.addEventListener('r20bg:diagReport', handler, { once: true });
      document.dispatchEvent(new CustomEvent('r20bg:requestDiag'));
    });
  }

  function applyAll(s) {
    currentSettings = s;
    applyDocumentFlags(s);
    pushConfigToMainWorld(s);

    if (domReady) {
      if (domOpt) domOpt.updateSettings(s);
      if (uxCtrl) uxCtrl.updateSettings(s);
      if (hudCtrl) hudCtrl.updateSettings(s);
    }
  }

  function patchSettings(partial) {
    return saveSettings(partial).then((next) => {
      applyAll(next);
      return next;
    });
  }

  function initDomModules() {
    if (domReady) return;
    domReady = true;

    domOpt = global.R20BG_DOM_OPT.createDomOptimizer();

    const hooks = {
      patchSettings,
      trimChatNow: () => domOpt.trimChatNow(),
      getDomStats: () => domOpt.getStats(),
      openPalette: () => uxCtrl && uxCtrl.openPalette(),
      requestDiagnostics
    };

    uxCtrl = global.R20BG_UX.createUxController(hooks);
    hudCtrl = global.R20BG_HUD.createPerfHud(hooks);

    domOpt.updateSettings(currentSettings);
    uxCtrl.updateSettings(currentSettings);
    hudCtrl.updateSettings(currentSettings);

    domOpt.start();
    uxCtrl.start();
    hudCtrl.start();

    // Re-push config once DOM is ready in case MAIN-world script initialized slightly later
    pushConfigToMainWorld(currentSettings);
  }

  // Listen to telemetry coming back from MAIN-world frame-governor.js
  document.addEventListener('r20bg:metrics', (event) => {
    if (hudCtrl && event && event.detail) {
      hudCtrl.onMetrics(event.detail);
    }
  });

  // Listen for live setting changes made from popup or other tabs
  onSettingsChanged((next) => {
    applyAll(next);
  });

  // Listen for direct commands from extension popup
  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || !msg.type) return;

      if (msg.type === 'r20bg:getStats') {
        const snapshot = hudCtrl ? hudCtrl.getSnapshot() : {
          fps: 0,
          frameMs: 0,
          isIdle: false,
          mode: currentSettings.fpsMode,
          heapUsedMB: null,
          activeChatMessages: 0,
          stashedChatMessages: 0,
          totalDomNodes: document.getElementsByTagName('*').length
        };
        sendResponse({ ok: true, stats: snapshot });
        return true;
      }

      if (msg.type === 'r20bg:trimChat') {
        const trimmed = domOpt ? domOpt.trimChatNow() : 0;
        sendResponse({ ok: true, trimmed });
        return true;
      }

      if (msg.type === 'r20bg:openPalette') {
        if (uxCtrl) uxCtrl.openPalette();
        sendResponse({ ok: true });
        return true;
      }

      if (msg.type === 'r20bg:getDiag') {
        requestDiagnostics().then((report) => {
          sendResponse({ ok: Boolean(report), report });
        });
        return true;
      }
    });
  }

  // Bootstrap immediately at document_start so CSS flags activate without FOUC
  loadSettings().then((loaded) => {
    applyAll(loaded);
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', initDomModules, { once: true });
    } else {
      initDomModules();
    }
  });
})(window);
