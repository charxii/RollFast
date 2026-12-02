/* RollFast — Shared Configuration & Storage Helpers */
(function (global) {
  'use strict';

  const STORAGE_KEY = 'r20bg_settings_v1';

  const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,

    // Performance modules
    fpsMode: 'adaptive60',     // 'adaptive60' | 'adaptive120' | 'adaptive' (native/15) | 'cap60' | 'cap45' | 'cap30' | 'native'
    idleFps: 15,               // Target FPS when user is idle in adaptive mode
    idleDelayMs: 2500,         // Idle timeout before stepping down FPS
    zoomCoalesce: true,        // Coalesce rapid tabletop wheel ticks to 60Hz (first tick instant)
    readPixelsMode: 'clickOnly', // 'clickOnly' | 'blockAll' | 'off' — stops 300–490ms gl.readPixels GPU stalls
    tileScrollMode: 'scale512', // 'scale512' (512px live) | 'defer' | 'off'
    smartWebglDedup: true,     // Defer scroll-time dynamic texture mipmaps safely
    offscreen2dMode: 'allRam', // 'allRam' | 'largeOnly' (>=2048 RAM) | 'native' (reload)
    fastCanvas: true,          // WebGL high-performance + no MSAA / preserveDrawingBuffer (reload)
    capCanvasDpr: true,        // Cap canvas backing resolution at 1x DPR to cut GPU fill-rate up to 4x (reload)
    cssContainment: true,      // content-visibility: auto & layout containment on chat/journal
    reduceMotion: true,        // Strip sluggish UI transitions/animations
    chatTrimmer: true,         // Keep active chat DOM bounded, stash older messages in memory
    chatMaxMessages: 120,      // Max active .message nodes in #textchat
    lazyImages: true,          // Force loading="lazy" decoding="async" on sidebar thumbnails

    // UI & UX modules
    modernTheme: true,         // Apply sleek modern flat UI skin
    themePreset: 'obsidian',   // 'obsidian' | 'slate' | 'light'
    compactAvatars: true,      // Shrink massive #playerzone cards into sleek horizontal pills
    compactToolbar: true,      // Sleek floating toolbar footprint
    resizableSidebar: true,    // Smooth drag-resize handle for #rightsidebar
    sidebarWidth: 0,           // 0 = native Roll20 width; >0 = user-dragged width (260..640)
    commandPalette: true,      // Spotlight quick-search (Ctrl+K / Cmd+K)
    showPerfHud: true          // Live draggable telemetry pill (FPS, DOM, Chat, Heap)
  });

  function sanitizeSettings(raw) {
    const merged = Object.assign({}, DEFAULT_SETTINGS, raw && typeof raw === 'object' ? raw : {});

    if (!['adaptive60', 'adaptive120', 'adaptive', 'cap60', 'cap45', 'cap30', 'native'].includes(merged.fpsMode)) {
      merged.fpsMode = DEFAULT_SETTINGS.fpsMode;
    }
    if (!['obsidian', 'slate', 'light'].includes(merged.themePreset)) {
      merged.themePreset = DEFAULT_SETTINGS.themePreset;
    }
    if (!['clickOnly', 'blockAll', 'off'].includes(merged.readPixelsMode)) {
      merged.readPixelsMode = DEFAULT_SETTINGS.readPixelsMode;
    }
    if (!['largeOnly', 'allRam', 'native'].includes(merged.offscreen2dMode)) {
      merged.offscreen2dMode = DEFAULT_SETTINGS.offscreen2dMode;
    }
    if (!['defer', 'scale512', 'off'].includes(merged.tileScrollMode)) {
      merged.tileScrollMode = (raw && raw.dynamicResScale === false) ? 'off' : DEFAULT_SETTINGS.tileScrollMode;
    }

    merged.chatMaxMessages = Math.max(30, Math.min(500, Number(merged.chatMaxMessages) || DEFAULT_SETTINGS.chatMaxMessages));
    merged.idleFps = Math.max(5, Math.min(30, Number(merged.idleFps) || DEFAULT_SETTINGS.idleFps));
    merged.idleDelayMs = Math.max(1000, Math.min(15000, Number(merged.idleDelayMs) || DEFAULT_SETTINGS.idleDelayMs));

    const sw = Number(merged.sidebarWidth);
    if (!sw || Number.isNaN(sw) || sw <= 0) {
      merged.sidebarWidth = 0;
    } else {
      merged.sidebarWidth = Math.max(260, Math.min(640, sw));
    }

    return merged;
  }

  function loadSettings() {
    return new Promise((resolve) => {
      if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.sync) {
        resolve(sanitizeSettings(null));
        return;
      }
      chrome.storage.sync.get([STORAGE_KEY], (res) => {
        if (chrome.runtime && chrome.runtime.lastError) {
          resolve(sanitizeSettings(null));
          return;
        }
        resolve(sanitizeSettings(res ? res[STORAGE_KEY] : null));
      });
    });
  }

  function saveSettings(partialOrFull) {
    return loadSettings().then((current) => {
      const next = sanitizeSettings(Object.assign({}, current, partialOrFull));
      return new Promise((resolve) => {
        if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.sync) {
          resolve(next);
          return;
        }
        chrome.storage.sync.set({ [STORAGE_KEY]: next }, () => {
          resolve(next);
        });
      });
    });
  }

  function onSettingsChanged(callback) {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.onChanged) {
      return;
    }
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName === 'sync' && changes[STORAGE_KEY]) {
        callback(sanitizeSettings(changes[STORAGE_KEY].newValue));
      }
    });
  }

  global.R20BG_CONFIG = Object.freeze({
    STORAGE_KEY,
    DEFAULT_SETTINGS,
    sanitizeSettings,
    loadSettings,
    saveSettings,
    onSettingsChanged
  });
})(typeof window !== 'undefined' ? window : self);
