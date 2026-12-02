/* RollFast — MAIN World Vsync Frame-Skipper, 1-Frame Wheel Coalescer & Telemetry
 *
 * 1. Vsync-Locked Frame-Skipping:
 *    Caps high-refresh runaway loops smoothly to 60 or 120 FPS by skipping vsync ticks
 *    inside nativeRAF (zero setTimeout jitter), stepping down to 15 FPS when idle.
 * 2. Zero-Delay 1-Frame Wheel Coalescer:
 *    Merges multiple wheel ticks arriving inside the exact same animation frame into one
 *    WheelEvent on the very next vsync (zero artificial timer delay, never intercepts
 *    pointermove/pan drags so right-click camera panning always works natively).
 * 3. Compact Telemetry & Perf Report Emitter.
 */
(function (global) {
  'use strict';

  const core = global.__R20BG_MAIN__;
  if (!core || core.governorInstalled) return;
  core.governorInstalled = true;

  const { state, stats, nativeRAF, nativeCancelRAF, onConfigChange } = core;

  // -------------------------------------------------------------------------
  // 1. Vsync-Locked rAF Frame-Skipper
  // -------------------------------------------------------------------------

  let nextHandleId = 100000;
  const queuedCallbacks = new Map();
  const nativePassThrough = new Map();
  let activeBatchCancelled = null;

  let scheduledType = null; // null | 'raf' | 'timer'
  let scheduledNativeId = 0;
  let lastFlushedAt = 0;

  let frameCount = 0;
  let windowStart = performance.now();
  let currentFps = 0;
  let emaFrameMs = 16.7;
  let prevSampleTs = 0;
  let lastCountedRafTs = -1;

  // Boot warmup: wait 6s after page load so initial bundle/map boot doesn't pollute Perf Report
  const PERF_WARMUP_MS = 6000;
  const SCROLL_FLICKER_FREE_MS = 1800;
  const recentFrames = []; // rolling 5-second { ts, dt } buffer
  let warmupEndAt = 0;
  let warmupTimerId = 0;

  function resetPostBootStats() {
    stats.maxFrameMs = 0;
    stats.maxRafCbMs = 0;
    stats.scrollMaxFrameMs = 0;
    stats.scrollStallsOver50ms = 0;
    stats.longTaskCount = 0;
    stats.longTaskMaxMs = 0;
    stats.texUploadMaxMs = 0;
    stats.texUploadMaxSize = '';
    stats.readPixelsRealMaxMs = 0;
    recentFrames.length = 0;
  }

  function finishPerfWarmup() {
    warmupTimerId = 0;
    if (stats.perfReady) return;
    resetPostBootStats();
    stats.perfReady = true;
    stats.perfWaitSec = 0;
    emitMetricsSnapshot(true);
  }

  function startPerfWarmup() {
    if (stats.perfReady || warmupEndAt > 0) return;
    warmupEndAt = performance.now() + PERF_WARMUP_MS;
    stats.perfWaitSec = Math.ceil(PERF_WARMUP_MS / 1000);
    warmupTimerId = global.setTimeout(finishPerfWarmup, PERF_WARMUP_MS);
  }

  if (document.readyState === 'complete') {
    startPerfWarmup();
  } else {
    global.addEventListener('load', startPerfWarmup, { once: true });
    // Safety fallback in case 'load' is delayed by a slow external asset
    global.setTimeout(startPerfWarmup, 8000);
  }

  function getPerfWaitSec(now) {
    if (stats.perfReady) return 0;
    if (warmupEndAt <= 0) return Math.ceil(PERF_WARMUP_MS / 1000);
    return Math.max(1, Math.ceil((warmupEndAt - now) / 1000));
  }

  function getTargetFps(now) {
    if (!state.enabled || state.fpsMode === 'native') {
      state.isIdle = false;
      return 0;
    }
    if (document.hidden) {
      state.isIdle = true;
      return 4;
    }
    switch (state.fpsMode) {
      case 'cap60': state.isIdle = false; return 60;
      case 'cap45': state.isIdle = false; return 45;
      case 'cap30': state.isIdle = false; return 30;
      case 'adaptive60': {
        const idle = (now - state.lastActivity) > state.idleDelayMs;
        state.isIdle = idle;
        if (idle) return state.idleFps;
        // Run native vsync during active zoom/pan + redrawTile settle so async tile redraws
        // never land on a skipped vsync and cause a 1-frame blank flicker.
        if (state.lastScrollOrPanAt > 0 && (now - state.lastScrollOrPanAt) < SCROLL_FLICKER_FREE_MS) {
          return 0;
        }
        return 60;
      }
      case 'adaptive120': {
        const idle = (now - state.lastActivity) > state.idleDelayMs;
        state.isIdle = idle;
        if (idle) return state.idleFps;
        if (state.lastScrollOrPanAt > 0 && (now - state.lastScrollOrPanAt) < SCROLL_FLICKER_FREE_MS) {
          return 0;
        }
        return 120;
      }
      case 'adaptive':
      default: {
        const idle = (now - state.lastActivity) > state.idleDelayMs;
        state.isIdle = idle;
        return idle ? state.idleFps : 0;
      }
    }
  }

  function recordFrameSample(ts) {
    if (ts === lastCountedRafTs) return;
    lastCountedRafTs = ts;

    frameCount++;
    if (prevSampleTs > 0) {
      const delta = ts - prevSampleTs;
      if (delta > 0 && delta < 1000) {
        emaFrameMs = emaFrameMs * 0.82 + delta * 0.18;
        if (stats.perfReady) {
          if (delta > stats.maxFrameMs) stats.maxFrameMs = Math.round(delta);
          recentFrames.push({ ts, dt: delta });
          while (recentFrames.length > 0 && (ts - recentFrames[0].ts) > 5000) {
            recentFrames.shift();
          }
          if (state.lastScrollOrPanAt > 0 && (ts - state.lastScrollOrPanAt) < 1000) {
            if (delta > stats.scrollMaxFrameMs) stats.scrollMaxFrameMs = Math.round(delta);
            if (delta > 50) stats.scrollStallsOver50ms++;
          }
        }
      }
    }
    prevSampleTs = ts;

    const elapsed = ts - windowStart;
    if (elapsed >= 500) {
      currentFps = Math.round((frameCount * 1000) / elapsed);
      frameCount = 0;
      windowStart = ts;
    }
  }

  function onVsync(timestamp) {
    scheduledType = null;
    scheduledNativeId = 0;
    if (queuedCallbacks.size === 0) return;

    const targetFps = getTargetFps(timestamp);
    if (targetFps > 0 && !state.webglDirtyOutsideRaf) {
      const minInterval = 1000 / targetFps;
      const elapsed = timestamp - lastFlushedAt;

      if (elapsed < minInterval - 1.8) {
        if (state.isIdle && minInterval - elapsed > 30) {
          scheduledType = 'timer';
          scheduledNativeId = global.setTimeout(() => {
            scheduledType = 'raf';
            scheduledNativeId = nativeRAF(onVsync);
          }, Math.min(minInterval - elapsed - 4, 200));
        } else {
          scheduledType = 'raf';
          scheduledNativeId = nativeRAF(onVsync);
        }
        return;
      }
    }

    state.webglDirtyOutsideRaf = false;
    lastFlushedAt = timestamp;
    recordFrameSample(timestamp);

    // Flush any queued wheel input right before render callbacks so camera & WebGL draw stay in sync
    if (pendingWheel) {
      if (wheelRafId) { nativeCancelRAF(wheelRafId); wheelRafId = 0; }
      if (wheelTimerId) { clearTimeout(wheelTimerId); wheelTimerId = 0; }
      flushPendingWheel();
    }

    const batch = Array.from(queuedCallbacks.entries());
    queuedCallbacks.clear();
    const cancelled = new Set();
    activeBatchCancelled = cancelled;

    state.inRafRender = true;
    const t0 = performance.now();
    for (let i = 0; i < batch.length; i++) {
      const [id, cb] = batch[i];
      if (cancelled.has(id)) continue;
      try {
        cb(timestamp);
      } catch (err) {
        setTimeout(() => { throw err; }, 0);
      }
    }
    const cbMs = performance.now() - t0;
    state.inRafRender = false;
    if (cbMs > stats.maxRafCbMs) stats.maxRafCbMs = Math.round(cbMs);
    activeBatchCancelled = null;
  }

  function wakeUp() {
    state.lastActivity = performance.now();
    if (state.isIdle) {
      state.isIdle = false;
      if (scheduledType === 'timer') {
        clearTimeout(scheduledNativeId);
        scheduledType = 'raf';
        scheduledNativeId = nativeRAF(onVsync);
      }
    }
  }

  global.requestAnimationFrame = function r20bgRequestAnimationFrame(callback) {
    if (typeof callback !== 'function') {
      return nativeRAF(callback);
    }

    const id = nextHandleId++;
    const targetFps = getTargetFps(performance.now());

    if (targetFps <= 0) {
      const nativeId = nativeRAF((ts) => {
        nativePassThrough.delete(id);
        recordFrameSample(ts);
        const t0 = performance.now();
        callback(ts);
        const cbMs = performance.now() - t0;
        if (cbMs > stats.maxRafCbMs) stats.maxRafCbMs = Math.round(cbMs);
      });
      nativePassThrough.set(id, nativeId);
      return id;
    }

    queuedCallbacks.set(id, callback);
    if (scheduledType === null) {
      scheduledType = 'raf';
      scheduledNativeId = nativeRAF(onVsync);
    }
    return id;
  };

  global.cancelAnimationFrame = function r20bgCancelAnimationFrame(id) {
    if (activeBatchCancelled) activeBatchCancelled.add(id);

    if (nativePassThrough.has(id)) {
      const nativeId = nativePassThrough.get(id);
      nativePassThrough.delete(id);
      nativeCancelRAF(nativeId);
      return;
    }
    if (queuedCallbacks.has(id)) {
      queuedCallbacks.delete(id);
      if (queuedCallbacks.size === 0 && scheduledType !== null) {
        if (scheduledType === 'raf') nativeCancelRAF(scheduledNativeId);
        else if (scheduledType === 'timer') clearTimeout(scheduledNativeId);
        scheduledType = null;
        scheduledNativeId = 0;
      }
      return;
    }
    nativeCancelRAF(id);
  };

  // -------------------------------------------------------------------------
  // 2. Zero-Delay 1-Frame Canvas Wheel Coalescer (Never blocks pan drags!)
  // -------------------------------------------------------------------------

  const syntheticEvents = new WeakSet();
  let pendingWheel = null;
  let wheelRafId = 0;
  let wheelTimerId = 0;
  let lastWheelFlushAt = 0;

  const EXCLUDED_UI_SELECTOR =
    '#rightsidebar, .ui-dialog, #page-toolbar, #floatingtoolbar, ' +
    '#secondary-toolbar, #vm-toolbar, .r20bg-hud, .r20bg-palette-backdrop, ' +
    'textarea, input, select';

  function isTabletopTarget(target, clientX, clientY) {
    if (!target || !(target instanceof Element)) return false;
    if (target.closest(EXCLUDED_UI_SELECTOR)) return false;
    if (target.tagName === 'CANVAS') return true;
    if (target.closest('#editor-wrapper, #canvas-wrap, #tabletop, #finalcanvas, #maincanvas, .canvas-container')) {
      return true;
    }
    if (typeof document.elementsFromPoint === 'function' && typeof clientX === 'number') {
      const stack = document.elementsFromPoint(clientX, clientY);
      for (let i = 0; i < stack.length; i++) {
        if (stack[i].tagName === 'CANVAS') return true;
      }
    }
    return false;
  }

  function flushPendingWheel() {
    wheelRafId = 0;
    wheelTimerId = 0;
    const p = pendingWheel;
    if (!p) return;
    pendingWheel = null;
    lastWheelFlushAt = performance.now();

    if (!p.target || !document.contains(p.target)) return;

    const synth = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: global,
      deltaX: Math.max(-1600, Math.min(1600, p.deltaX)),
      deltaY: Math.max(-1600, Math.min(1600, p.deltaY)),
      deltaZ: p.deltaZ,
      deltaMode: p.deltaMode,
      clientX: p.clientX,
      clientY: p.clientY,
      screenX: p.screenX,
      screenY: p.screenY,
      ctrlKey: p.ctrlKey,
      altKey: p.altKey,
      shiftKey: p.shiftKey,
      metaKey: p.metaKey
    });

    syntheticEvents.add(synth);
    stats.wheelDispatched++;
    p.target.dispatchEvent(synth);
  }

  function onCaptureWheel(e) {
    wakeUp();
    if (syntheticEvents.has(e) || !state.enabled) return;
    if (!isTabletopTarget(e.target, e.clientX, e.clientY)) return;

    const now = performance.now();
    state.lastInputBurstAt = now;
    state.lastScrollOrPanAt = now;

    if (!state.zoomCoalesce) return;

    stats.wheelRaw++;
    e.preventDefault();
    e.stopImmediatePropagation();

    if (
      pendingWheel &&
      (pendingWheel.deltaMode !== e.deltaMode ||
        pendingWheel.ctrlKey !== e.ctrlKey ||
        pendingWheel.altKey !== e.altKey ||
        pendingWheel.shiftKey !== e.shiftKey ||
        pendingWheel.metaKey !== e.metaKey)
    ) {
      if (wheelRafId) { nativeCancelRAF(wheelRafId); wheelRafId = 0; }
      if (wheelTimerId) { clearTimeout(wheelTimerId); wheelTimerId = 0; }
      flushPendingWheel();
    }

    if (!pendingWheel) {
      pendingWheel = {
        target: e.target,
        deltaX: e.deltaX,
        deltaY: e.deltaY,
        deltaZ: e.deltaZ,
        deltaMode: e.deltaMode,
        clientX: e.clientX,
        clientY: e.clientY,
        screenX: e.screenX,
        screenY: e.screenY,
        ctrlKey: e.ctrlKey,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
        metaKey: e.metaKey
      };
    } else {
      pendingWheel.target = e.target;
      pendingWheel.deltaX += e.deltaX;
      pendingWheel.deltaY += e.deltaY;
      pendingWheel.deltaZ += e.deltaZ;
      pendingWheel.clientX = e.clientX;
      pendingWheel.clientY = e.clientY;
      pendingWheel.screenX = e.screenX;
      pendingWheel.screenY = e.screenY;
      stats.wheelMerged++;
    }

    // Sync wheel dispatch to rendered frames: when the FPS pacer is actively pacing frames,
    // let onVsync() flush pendingWheel right before Babylon draws so we never dirty a skipped
    // vsync (which causes 1-frame flicker when preserveDrawingBuffer is false).
    if (!wheelRafId && !wheelTimerId) {
      if (queuedCallbacks.size > 0 && getTargetFps(now) > 0) {
        // Only fallback-flush if the rAF queue completely empties (never dirty a skipped vsync)
        wheelTimerId = global.setTimeout(() => {
          wheelTimerId = 0;
          if (pendingWheel && queuedCallbacks.size === 0) flushPendingWheel();
        }, 120);
      } else {
        const sinceLast = now - lastWheelFlushAt;
        if (sinceLast >= 16) {
          wheelRafId = nativeRAF(flushPendingWheel);
        } else {
          wheelTimerId = global.setTimeout(() => {
            wheelTimerId = 0;
            wheelRafId = nativeRAF(flushPendingWheel);
          }, Math.max(4, 16 - sinceLast));
        }
      }
    }
  }

  global.addEventListener('wheel', onCaptureWheel, { passive: false, capture: true });

  // Passive pointer activity tracking (NEVER stops propagation or alters pointermove!)
  global.addEventListener('pointermove', (e) => {
    wakeUp();
    if ((e.buttons & 6) !== 0) {
      const now = performance.now();
      state.lastInputBurstAt = now;
      state.lastScrollOrPanAt = now;
    }
  }, { passive: true, capture: true });

  global.addEventListener('pointerdown', (e) => {
    wakeUp();
    if (e.button === 0) {
      state.lastScrollOrPanAt = 0;
      state.lastClickAt = performance.now();
    } else if (e.button === 1 || e.button === 2) {
      state.lastScrollOrPanAt = performance.now();
    }
  }, { passive: true, capture: true });

  ['keydown', 'touchstart', 'input'].forEach((evt) => {
    global.addEventListener(evt, wakeUp, { passive: true, capture: true });
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) wakeUp();
  });

  onConfigChange(wakeUp);

  // -------------------------------------------------------------------------
  // 3. Compact Telemetry & Perf Report Snapshot
  // -------------------------------------------------------------------------

  // Observe main-thread Long Tasks (>50ms) so Perf Report distinguishes CPU vs GPU stalls
  if (typeof PerformanceObserver === 'function') {
    try {
      const ltObs = new PerformanceObserver((list) => {
        if (!stats.perfReady) return;
        const entries = list.getEntries();
        for (let i = 0; i < entries.length; i++) {
          const d = entries[i].duration;
          stats.longTaskCount++;
          if (d > stats.longTaskMaxMs) stats.longTaskMaxMs = Math.round(d);
        }
      });
      ltObs.observe({ entryTypes: ['longtask'] });
    } catch (_) {}
  }

  document.addEventListener('r20bg:requestDiag', () => {
    const sidebar = document.getElementById('rightsidebar');
    const chatIn = document.getElementById('textchat-input');
    const now = performance.now();

    let recentMaxFrameMs = 0;
    for (let i = 0; i < recentFrames.length; i++) {
      if ((now - recentFrames[i].ts) <= 5000 && recentFrames[i].dt > recentMaxFrameMs) {
        recentMaxFrameMs = Math.round(recentFrames[i].dt);
      }
    }

    const report = {
      version: core.version,
      perfReady: stats.perfReady,
      fps: currentFps,
      fpsMode: state.fpsMode,
      emaFrameMs: Math.round(emaFrameMs * 10) / 10,
      maxFrameMs: stats.maxFrameMs,
      recent5sMaxFrameMs: recentMaxFrameMs,
      scrollMaxFrameMs: stats.scrollMaxFrameMs,
      scrollStallsOver50ms: stats.scrollStallsOver50ms,
      maxRafCbMs: stats.maxRafCbMs,
      longTasks: {
        count: stats.longTaskCount,
        maxMs: stats.longTaskMaxMs
      },
      gpuRenderer: stats.webglRenderer,
      softwareWebGL: stats.isSoftwareWebGL,
      dpr: { real: stats.realDpr, effective: stats.effectiveDpr, capped: stats.dprCapped },
      readPixels: {
        mode: state.readPixelsMode,
        bypassed: stats.readPixelsBypassed,
        syncReal: stats.readPixelsRealCount,
        pboReal: stats.readPixelsPboCount,
        pboBypassed: stats.readPixelsPboBypassed,
        fenceSyncBypassed: stats.fenceSyncBypassed,
        flushBypassed: stats.flushBypassed,
        copyTexCount: stats.copyTexCount,
        copyTexInPlace: stats.copyTexInPlace,
        copyTexBlit: stats.copyTexBlit,
        pboSizes: stats.readPixelsPboSizes,
        realMaxMs: stats.readPixelsRealMaxMs
      },
      canvas2d: {
        mode: state.offscreen2dMode,
        ramBacked: stats.offscreen2dSwHints,
        gpuKept: stats.offscreen2dGpuKept
      },
      texUploads: {
        tileScrollMode: state.tileScrollMode,
        smartDedup: state.smartWebglDedup,
        total: stats.texTotal,
        canvasUploads: stats.texCanvasUploads,
        deferred: stats.texDeferredCount,
        flushed: stats.texFlushedCount,
        deadDropped: stats.texDeadDropped,
        scaled05x: stats.texScaledCount,
        restored1x: stats.texRestoredCount,
        scaleDrawMaxMs: stats.texScaleDrawMaxMs,
        scaleDrawTotalMs: Math.round(stats.texScaleDrawTotalMs),
        texUploadMaxMs: stats.texUploadMaxMs,
        texUploadMaxSize: stats.texUploadMaxSize,
        webglContexts: core.contexts.map((c) => `${c.id}(${c.canvas.width}x${c.canvas.height})`),
        mipmapsDeferred: stats.mipmapsDeferred,
        mipmapsRestored: stats.mipmapsRestored,
        sizes: stats.texSizes
      },
      fboScale: {
        tracked: stats.fboTracked,
        scaledPasses: stats.fboScaledPasses,
        restored: stats.fboRestored,
        unsafeFragCoord: stats.fboUnsafeFragCoord,
        sizes: stats.fboSizes
      },
      wheel: {
        raw: stats.wheelRaw,
        merged: stats.wheelMerged,
        dispatched: stats.wheelDispatched
      },
      sidebarAligned: Boolean(
        sidebar && chatIn &&
        Math.abs(sidebar.getBoundingClientRect().left - chatIn.getBoundingClientRect().left) <= 1
      )
    };

    document.dispatchEvent(new CustomEvent('r20bg:diagReport', { detail: report }));
  });

  function emitMetricsSnapshot(force) {
    const now = performance.now();
    if (!force && (now - state.lastInputBurstAt < 180)) return;

    const silentMs = prevSampleTs > 0 ? (now - prevSampleTs) : 9999;
    const reportedFps = silentMs > 1200 ? 0 : currentFps;

    let heapUsedMB = null;
    if (performance && performance.memory && performance.memory.usedJSHeapSize) {
      heapUsedMB = Math.round(performance.memory.usedJSHeapSize / (1024 * 1024));
    }

    stats.perfWaitSec = getPerfWaitSec(now);

    document.dispatchEvent(new CustomEvent('r20bg:metrics', {
      detail: {
        fps: reportedFps,
        frameMs: Math.round(emaFrameMs * 10) / 10,
        isIdle: state.isIdle,
        targetFps: getTargetFps(now),
        mode: state.enabled ? state.fpsMode : 'native',
        heapUsedMB,
        wheelCoalesced: stats.wheelMerged,
        softwareWebGL: stats.isSoftwareWebGL,
        perfReady: stats.perfReady,
        perfWaitSec: stats.perfWaitSec
      }
    }));
  }

  global.setInterval(() => emitMetricsSnapshot(false), 650);
})(window);
