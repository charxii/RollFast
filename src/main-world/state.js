/* RollFast — MAIN World Shared Runtime State & Boot Flag Cache
 *
 * Loaded first at document_start in the page's MAIN world so early GPU/DPR hooks
 * can read cached flags synchronously before Roll20 initializes Babylon/WebGL.
 */
(function (global) {
  'use strict';

  if (global.__R20BG_MAIN__) {
    return;
  }

  const BOOT_CACHE_KEY = 'r20bg_boot_flags_v1';
  const REAL_DPR = global.devicePixelRatio || 1;

  function readBootFlags() {
    try {
      const raw = global.localStorage.getItem(BOOT_CACHE_KEY);
      if (raw) return JSON.parse(raw);
    } catch (_) {}
    return { enabled: true, fastCanvas: true, capCanvasDpr: true, offscreen2dMode: 'allRam' };
  }

  function writeBootFlags(flags) {
    try {
      global.localStorage.setItem(BOOT_CACHE_KEY, JSON.stringify(flags));
    } catch (_) {}
  }

  const bootFlags = readBootFlags();

  const state = {
    enabled: bootFlags.enabled !== false,
    fpsMode: 'adaptive60',         // 'adaptive60' | 'adaptive120' | 'adaptive' | 'cap60' | 'cap45' | 'cap30' | 'native'
    idleFps: 15,
    idleDelayMs: 2500,
    zoomCoalesce: true,
    readPixelsMode: 'clickOnly',   // 'clickOnly' | 'blockAll' | 'off'
    tileScrollMode: 'scale512',    // 'scale512' | 'defer' | 'off'
    smartWebglDedup: true,
    offscreen2dMode: ['largeOnly', 'allRam', 'native'].includes(bootFlags.offscreen2dMode)
      ? bootFlags.offscreen2dMode
      : 'allRam',
    fastCanvas: bootFlags.fastCanvas !== false,
    capCanvasDpr: bootFlags.capCanvasDpr !== false,
    lastActivity: performance.now(),
    lastInputBurstAt: 0,
    lastScrollOrPanAt: 0,
    lastClickAt: 0,
    isIdle: false,
    inRafRender: false,
    webglDirtyOutsideRaf: false
  };

  // Lightweight production telemetry (zero per-draw-call overhead)
  const stats = {
    realDpr: REAL_DPR,
    effectiveDpr: REAL_DPR,
    dprCapped: false,
    fastCanvasApplied: false,
    offscreen2dSwHints: 0,
    offscreen2dGpuKept: 0,
    webglVendor: 'unknown',
    webglRenderer: 'unknown',
    isSoftwareWebGL: false,
    readPixelsBypassed: 0,
    readPixelsRealCount: 0,
    readPixelsPboCount: 0,
    readPixelsPboBypassed: 0,
    readPixelsPboSizes: {},
    readPixelsRealMaxMs: 0,
    fenceSyncBypassed: 0,
    flushBypassed: 0,
    copyTexCount: 0,
    copyTexInPlace: 0,
    copyTexBlit: 0,
    longTaskCount: 0,
    longTaskMaxMs: 0,
    texTotal: 0,
    texCanvasUploads: 0,
    texDeferredCount: 0,
    texFlushedCount: 0,
    texDeadDropped: 0,
    texScaledCount: 0,
    texRestoredCount: 0,
    texScaleDrawMaxMs: 0,
    texScaleDrawTotalMs: 0,
    texUploadMaxMs: 0,
    texUploadMaxSize: '',
    mipmapsDeferred: 0,
    mipmapsRestored: 0,
    texSizes: {},
    fboTracked: 0,
    fboScaledPasses: 0,
    fboRestored: 0,
    fboUnsafeFragCoord: 0,
    fboSizes: {},
    wheelRaw: 0,
    wheelMerged: 0,
    wheelDispatched: 0,
    maxFrameMs: 0,
    maxRafCbMs: 0,
    scrollMaxFrameMs: 0,
    scrollStallsOver50ms: 0,
    perfReady: false,
    perfWaitSec: 6
  };

  const configListeners = [];

  document.addEventListener('r20bg:config', (event) => {
    const detail = event && event.detail;
    if (!detail || typeof detail !== 'object') return;

    if (typeof detail.enabled === 'boolean') state.enabled = detail.enabled;
    if (typeof detail.fpsMode === 'string') state.fpsMode = detail.fpsMode;
    if (typeof detail.idleFps === 'number') state.idleFps = detail.idleFps;
    if (typeof detail.idleDelayMs === 'number') state.idleDelayMs = detail.idleDelayMs;
    if (typeof detail.zoomCoalesce === 'boolean') state.zoomCoalesce = detail.zoomCoalesce;
    if (typeof detail.readPixelsMode === 'string') state.readPixelsMode = detail.readPixelsMode;
    if (typeof detail.tileScrollMode === 'string') state.tileScrollMode = detail.tileScrollMode;
    if (typeof detail.smartWebglDedup === 'boolean') state.smartWebglDedup = detail.smartWebglDedup;
    if (typeof detail.offscreen2dMode === 'string') state.offscreen2dMode = detail.offscreen2dMode;
    if (typeof detail.fastCanvas === 'boolean') state.fastCanvas = detail.fastCanvas;
    if (typeof detail.capCanvasDpr === 'boolean') state.capCanvasDpr = detail.capCanvasDpr;

    writeBootFlags({
      enabled: state.enabled,
      fastCanvas: state.fastCanvas,
      capCanvasDpr: state.capCanvasDpr,
      offscreen2dMode: state.offscreen2dMode
    });

    for (let i = 0; i < configListeners.length; i++) {
      configListeners[i](state);
    }
  });

  global.__R20BG_MAIN__ = {
    version: '1.5.1',
    state,
    stats,
    contexts: [],
    nativeRAF: global.requestAnimationFrame.bind(global),
    nativeCancelRAF: global.cancelAnimationFrame.bind(global),
    onConfigChange: (fn) => configListeners.push(fn)
  };
})(window);
