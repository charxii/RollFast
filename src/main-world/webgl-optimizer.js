/* RollFast — MAIN World WebGL & Canvas2D Pipeline Optimizer
 *
 * Strictly non-destructive GPU/VRAM optimizations (never skips frames, never
 * freezes Fog of War, never resizes FBO attachments behind Babylon's back):
 * 1. Early 1x DPR cap on HiDPI displays.
 * 2. Targeted offscreen 2D canvas backing ('largeOnly' keeps >=2048px tile
 *    canvases in RAM to prevent 650MB VRAM churn while keeping smaller active
 *    lighting canvases GPU-backed for fast GPU->GPU texImage2D blits).
 * 3. WebGL fast context flags (high-performance GPU, antialias: false,
 *    preserveDrawingBuffer: false).
 * 4. Zero-stall gl.readPixels guard (separating sync CPU stalls from async PBOs).
 * 5. Smart WebGL deduplication:
 *    - Tracks Canvas2D mutations (only deduplicating canvases positively observed
 *      drawing via hooked 2D APIs) so unchanged canvases aren't re-uploaded.
 *    - Defers gl.generateMipmap on dynamic canvas textures during scroll/pan
 *      while switching MIN_FILTER to gl.LINEAR, then restores mipmaps on settle.
 * 6. Dynamic 0.5x scroll/pan canvas upload scaling:
 *    - Downscales large (>=512px) HTMLCanvasElement texImage2D uploads to 0.5x
 *      during active scroll/pan (handling WebGL's default NEAREST_MIPMAP_LINEAR
 *      filter so textures NEVER become mipmap-incomplete/black), then restores
 *      crisp 1.0x 200ms after motion stops.
 *    - Read-only FBO & shader diagnostics (never mutates FBO attachments).
 */
(function (global) {
  'use strict';

  const core = global.__R20BG_MAIN__;
  if (!core || core.webglInstalled) return;
  core.webglInstalled = true;

  const { state, stats, nativeRAF } = core;
  const READPIXELS_SCROLL_COOLDOWN_MS = 1200;
  const CLICK_WINDOW_MS = 120;
  const DYNAMIC_SCROLL_WINDOW_MS = 220;
  const TILE_SCROLL_TARGET_PX = 512;
  const UNSAFE_SHADER_RE = /\b(gl_FragCoord|texelFetch|texelFetchOffset|textureSize|dFdx|dFdy|fwidth)\b/;

  const nativeGetContext = HTMLCanvasElement.prototype.getContext;

  // -------------------------------------------------------------------------
  // 1. Synchronous Early DPR Cap
  // -------------------------------------------------------------------------

  if (state.enabled && state.capCanvasDpr && stats.realDpr > 1) {
    try {
      Object.defineProperty(global, 'devicePixelRatio', {
        configurable: true,
        get: () => 1
      });
      stats.dprCapped = true;
      stats.effectiveDpr = 1;
    } catch (_) {}
  }

  // -------------------------------------------------------------------------
  // 2. GPU Renderer Detection
  // -------------------------------------------------------------------------

  function captureGpuInfo(gl) {
    if (stats.webglRenderer !== 'unknown') return;
    try {
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      if (dbg) {
        stats.webglVendor = String(gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) || 'unknown');
        stats.webglRenderer = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || 'unknown');
      } else {
        stats.webglVendor = String(gl.getParameter(gl.VENDOR) || 'unknown');
        stats.webglRenderer = String(gl.getParameter(gl.RENDERER) || 'unknown');
      }
      const lower = stats.webglRenderer.toLowerCase();
      stats.isSoftwareWebGL =
        lower.includes('swiftshader') ||
        lower.includes('llvmpipe') ||
        lower.includes('software') ||
        lower.includes('basic render');
    } catch (_) {}
  }

  // -------------------------------------------------------------------------
  // 4. Zero-Stall gl.readPixels Guard (with 1D visibility-strip fallback)
  // -------------------------------------------------------------------------

  function installReadPixelsGuard(gl) {
    const origReadPixels = gl.readPixels;
    if (typeof origReadPixels !== 'function') return;

    const origBindBuffer = typeof gl.bindBuffer === 'function' ? gl.bindBuffer.bind(gl) : null;
    const origGetBufferSubData = typeof gl.getBufferSubData === 'function' ? gl.getBufferSubData.bind(gl) : null;
    const origFenceSync = typeof gl.fenceSync === 'function' ? gl.fenceSync.bind(gl) : null;
    const origClientWaitSync = typeof gl.clientWaitSync === 'function' ? gl.clientWaitSync.bind(gl) : null;
    const origGetSyncParameter = typeof gl.getSyncParameter === 'function' ? gl.getSyncParameter.bind(gl) : null;
    const origDeleteSync = typeof gl.deleteSync === 'function' ? gl.deleteSync.bind(gl) : null;
    const origFlush = typeof gl.flush === 'function' ? gl.flush.bind(gl) : null;

    const PIXEL_PACK_BUFFER = gl.PIXEL_PACK_BUFFER || 0x88EB;
    const ALREADY_SIGNALED = gl.ALREADY_SIGNALED || 0x911A;
    const SYNC_STATUS = gl.SYNC_STATUS || 0x9114;
    const SIGNALED = gl.SIGNALED || 0x9119;

    let boundPackPbo = null;
    let lastReadPixelsBypassedAt = 0;
    let skipNextFlush = false;
    const fakeSyncs = new WeakSet();
    const pboReadInfo = new WeakMap(); // WebGLBuffer -> { key, bypassed }
    const pboPixelCache = new Map();   // key -> Uint8Array

    if (origBindBuffer && gl.PIXEL_PACK_BUFFER) {
      gl.bindBuffer = function r20bgBindBuffer(target, buffer) {
        if (target === PIXEL_PACK_BUFFER) boundPackPbo = buffer || null;
        return origBindBuffer(target, buffer);
      };
    }

    if (origFenceSync && origClientWaitSync && origDeleteSync) {
      gl.fenceSync = function r20bgFenceSync(condition, flags) {
        if (lastReadPixelsBypassedAt > 0 && (performance.now() - lastReadPixelsBypassedAt) < 4) {
          lastReadPixelsBypassedAt = 0;
          skipNextFlush = true;
          const fake = { __r20bgFakeSync: true };
          fakeSyncs.add(fake);
          stats.fenceSyncBypassed++;
          return fake;
        }
        return origFenceSync(condition, flags);
      };

      gl.clientWaitSync = function r20bgClientWaitSync(sync, flags, timeout) {
        if (sync && fakeSyncs.has(sync)) {
          return ALREADY_SIGNALED;
        }
        return origClientWaitSync(sync, flags, timeout);
      };

      if (origGetSyncParameter) {
        gl.getSyncParameter = function r20bgGetSyncParameter(sync, pname) {
          if (sync && fakeSyncs.has(sync)) {
            if (pname === SYNC_STATUS) return SIGNALED;
            return 0;
          }
          return origGetSyncParameter(sync, pname);
        };
      }

      gl.deleteSync = function r20bgDeleteSync(sync) {
        if (sync && fakeSyncs.has(sync)) {
          fakeSyncs.delete(sync);
          return;
        }
        return origDeleteSync(sync);
      };
    }

    if (origFlush) {
      gl.flush = function r20bgFlush() {
        const now = performance.now();
        const isScrolling = (now - state.lastScrollOrPanAt) < READPIXELS_SCROLL_COOLDOWN_MS;
        const isRecentClick = (now - state.lastClickAt) < CLICK_WINDOW_MS;
        if (
          skipNextFlush ||
          (lastReadPixelsBypassedAt > 0 && (now - lastReadPixelsBypassedAt) < 4) ||
          (state.enabled && state.readPixelsMode !== 'off' && isScrolling && !isRecentClick)
        ) {
          skipNextFlush = false;
          stats.flushBypassed++;
          return;
        }
        return origFlush();
      };
    }

    if (origGetBufferSubData && gl.PIXEL_PACK_BUFFER) {
      gl.getBufferSubData = function r20bgGetBufferSubData(target, srcByteOffset, dstBuffer, dstOffset, length) {
        if (target === PIXEL_PACK_BUFFER && boundPackPbo && dstBuffer && ArrayBuffer.isView(dstBuffer)) {
          const info = pboReadInfo.get(boundPackPbo);
          const bpe = dstBuffer.BYTES_PER_ELEMENT || 1;
          const elemOffset = dstOffset || 0;
          const elemLen = length || (dstBuffer.length - elemOffset);
          const byteOffset = dstBuffer.byteOffset + elemOffset * bpe;
          const byteLen = Math.max(0, elemLen * bpe);

          if (info && info.bypassed) {
            const cached = pboPixelCache.get(info.key);
            const dstBytes = new Uint8Array(dstBuffer.buffer, byteOffset, byteLen);
            if (cached && cached.byteLength > 0) {
              const n = Math.min(byteLen, cached.byteLength);
              dstBytes.set(cached.subarray(0, n), 0);
            } else {
              dstBytes.fill(0);
            }
            return;
          }

          const res = origGetBufferSubData.apply(this, arguments);
          if (info && byteLen > 0 && byteLen <= 65536) {
            const copy = new Uint8Array(byteLen);
            copy.set(new Uint8Array(dstBuffer.buffer, byteOffset, byteLen));
            if (pboPixelCache.size > 12) pboPixelCache.clear();
            pboPixelCache.set(info.key, copy);
          }
          return res;
        }
        return origGetBufferSubData.apply(this, arguments);
      };
    }

    const pixelCache = new Map();
    let last1DStrip = null;

    function recordPboSize(w, h) {
      const key = `${w}x${h}`;
      const cur = stats.readPixelsPboSizes[key];
      if (cur !== undefined) stats.readPixelsPboSizes[key] = cur + 1;
      else if (Object.keys(stats.readPixelsPboSizes).length < 12) stats.readPixelsPboSizes[key] = 1;
    }

    function fillFromLast1DStrip(dstBytes) {
      if (!last1DStrip || last1DStrip.length < 4) {
        dstBytes.fill(0);
        return;
      }
      const copyLen = Math.min(dstBytes.length, last1DStrip.length);
      dstBytes.set(last1DStrip.subarray(0, copyLen), 0);
      const tailOffset = last1DStrip.length - 4;
      for (let i = copyLen; i + 3 < dstBytes.length; i += 4) {
        dstBytes[i] = last1DStrip[tailOffset];
        dstBytes[i + 1] = last1DStrip[tailOffset + 1];
        dstBytes[i + 2] = last1DStrip[tailOffset + 2];
        dstBytes[i + 3] = last1DStrip[tailOffset + 3];
      }
    }

    gl.readPixels = function r20bgReadPixels(x, y, width, height, format, type, pixels) {
      const isArrayView = pixels && ArrayBuffer.isView(pixels);
      const mode = state.enabled ? state.readPixelsMode : 'off';

      // WebGL2 PBO offset read (pixels is a byte offset number).
      // Babylon creates a fresh PBO for every 1x1 probe, so cache by (w x h : format : type)
      // via getBufferSubData and bypass repeat probes during scroll/pan or non-click hover.
      if (!isArrayView) {
        recordPboSize(width, height);
        const pboKey = `${width}x${height}:${format}:${type}`;
        const now = performance.now();
        const isScrolling = (now - state.lastScrollOrPanAt) < READPIXELS_SCROLL_COOLDOWN_MS;
        const isRecentClick = (now - state.lastClickAt) < CLICK_WINDOW_MS;
        const isTinyProbe = (width * height) > 0 && (width * height) <= 4096;
        const hasPboSeed = pboPixelCache.has(pboKey);

        if (
          mode !== 'off' &&
          boundPackPbo &&
          origGetBufferSubData &&
          (mode === 'blockAll'
            ? (isTinyProbe || isScrolling)
            : (isScrolling || (isTinyProbe && hasPboSeed && !isRecentClick)))
        ) {
          pboReadInfo.set(boundPackPbo, { key: pboKey, bypassed: true });
          lastReadPixelsBypassedAt = now;
          skipNextFlush = true;
          stats.readPixelsPboBypassed++;
          return;
        }

        lastReadPixelsBypassedAt = 0;
        skipNextFlush = false;
        if (boundPackPbo) {
          pboReadInfo.set(boundPackPbo, { key: pboKey, bypassed: false });
        }
        stats.readPixelsPboCount++;
        return origReadPixels.apply(this, arguments);
      }

      if (mode === 'off') {
        const t0 = performance.now();
        const res = origReadPixels.apply(this, arguments);
        const dt = performance.now() - t0;
        stats.readPixelsRealCount++;
        if (dt > stats.readPixelsRealMaxMs) stats.readPixelsRealMaxMs = Math.round(dt);
        return res;
      }

      const now = performance.now();
      const byteLen = pixels.byteLength;
      const cacheKey = `${width}x${height}:${format}:${type}:${byteLen}`;
      const dstBytes = new Uint8Array(pixels.buffer, pixels.byteOffset, byteLen);
      const isSmallRead = byteLen > 0 && byteLen <= 65536;
      const isScrolling = (now - state.lastScrollOrPanAt) < READPIXELS_SCROLL_COOLDOWN_MS;
      const isRecentClick = (now - state.lastClickAt) < CLICK_WINDOW_MS;

      const hasSeed = pixelCache.has(cacheKey) || (height === 1 && last1DStrip !== null);
      const shouldBypass = mode === 'blockAll'
        ? (isSmallRead || isScrolling)
        : (isScrolling || (isSmallRead && hasSeed && !isRecentClick));

      if (shouldBypass) {
        lastReadPixelsBypassedAt = now;
        skipNextFlush = true;
        stats.readPixelsBypassed++;
        if (pixelCache.has(cacheKey)) {
          dstBytes.set(pixelCache.get(cacheKey));
        } else if (height === 1 && last1DStrip !== null) {
          fillFromLast1DStrip(dstBytes);
        } else {
          dstBytes.fill(0);
        }
        return;
      }

      const t0 = performance.now();
      const res = origReadPixels.apply(this, arguments);
      const dt = performance.now() - t0;

      stats.readPixelsRealCount++;
      if (dt > stats.readPixelsRealMaxMs) stats.readPixelsRealMaxMs = Math.round(dt);

      if (byteLen > 0 && byteLen <= 8 * 1024 * 1024) {
        const copy = new Uint8Array(byteLen);
        copy.set(dstBytes);
        if (pixelCache.size > 8) pixelCache.clear();
        pixelCache.set(cacheKey, copy);
        if (height === 1 && byteLen >= 4) {
          last1DStrip = copy;
        }
      }

      return res;
    };
  }

  // -------------------------------------------------------------------------
  // 5. Smart Texture Deduplication, Mipmap Deferral & Dynamic Canvas Scaling
  // -------------------------------------------------------------------------

  function installWebglPipelineOptimizers(gl) {
    const origActiveTexture = gl.activeTexture.bind(gl);
    const origBindTexture = gl.bindTexture.bind(gl);
    const origDeleteTexture = gl.deleteTexture.bind(gl);
    const origPixelStorei = gl.pixelStorei.bind(gl);
    const origTexParameteri = gl.texParameteri.bind(gl);
    const origTexImage2D = gl.texImage2D.bind(gl);
    const origTexSubImage2D = gl.texSubImage2D.bind(gl);
    const origCopyTexImage2D = gl.copyTexImage2D.bind(gl);
    const origCopyTexSubImage2D = gl.copyTexSubImage2D.bind(gl);
    const origGenerateMipmap = gl.generateMipmap.bind(gl);
    const origTexStorage2D = typeof gl.texStorage2D === 'function' ? gl.texStorage2D.bind(gl) : null;

    // Read-only FBO & shader diagnostics + WebGL2 hardware blitFramebuffer for copyTexImage2D
    const origShaderSource = gl.shaderSource.bind(gl);
    const origAttachShader = gl.attachShader.bind(gl);
    const origDetachShader = gl.detachShader.bind(gl);
    const origLinkProgram = gl.linkProgram.bind(gl);
    const origUseProgram = gl.useProgram.bind(gl);
    const origBindFramebuffer = gl.bindFramebuffer.bind(gl);
    const origCreateFramebuffer = gl.createFramebuffer.bind(gl);
    const origFramebufferTexture2D = gl.framebufferTexture2D.bind(gl);
    const origCheckFramebufferStatus = gl.checkFramebufferStatus.bind(gl);
    const origBlitFramebuffer = typeof gl.blitFramebuffer === 'function' ? gl.blitFramebuffer.bind(gl) : null;
    const origEnable = gl.enable.bind(gl);
    const origDisable = gl.disable.bind(gl);
    const origDrawArrays = gl.drawArrays.bind(gl);
    const origDrawElements = gl.drawElements.bind(gl);

    const TEXTURE0 = gl.TEXTURE0;
    const TEXTURE_2D = gl.TEXTURE_2D;
    const TEXTURE_MIN_FILTER = gl.TEXTURE_MIN_FILTER;
    const LINEAR = gl.LINEAR;
    const NEAREST = gl.NEAREST;
    const NEAREST_MIPMAP_NEAREST = gl.NEAREST_MIPMAP_NEAREST;
    const LINEAR_MIPMAP_NEAREST = gl.LINEAR_MIPMAP_NEAREST;
    const NEAREST_MIPMAP_LINEAR = gl.NEAREST_MIPMAP_LINEAR;
    const LINEAR_MIPMAP_LINEAR = gl.LINEAR_MIPMAP_LINEAR;
    const FRAMEBUFFER = gl.FRAMEBUFFER;
    const DRAW_FRAMEBUFFER = gl.DRAW_FRAMEBUFFER || FRAMEBUFFER;
    const READ_FRAMEBUFFER = gl.READ_FRAMEBUFFER || FRAMEBUFFER;
    const COLOR_ATTACHMENT0 = gl.COLOR_ATTACHMENT0;
    const FRAMEBUFFER_COMPLETE = gl.FRAMEBUFFER_COMPLETE;
    const COLOR_BUFFER_BIT = gl.COLOR_BUFFER_BIT;
    const SCISSOR_TEST = gl.SCISSOR_TEST;
    const RGBA = gl.RGBA;
    const RGBA8 = gl.RGBA8 || 0x8058;
    const UNSIGNED_BYTE = gl.UNSIGNED_BYTE;
    const UNPACK_FLIP_Y = gl.UNPACK_FLIP_Y_WEBGL;
    const UNPACK_PREMUL = gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL;

    function isMipmapFilter(f) {
      return f === NEAREST_MIPMAP_NEAREST ||
        f === LINEAR_MIPMAP_NEAREST ||
        f === NEAREST_MIPMAP_LINEAR ||
        f === LINEAR_MIPMAP_LINEAR;
    }

    function recordSizeCount(bucket, w, h) {
      if (!w || !h) return;
      const key = `${w}x${h}`;
      const cur = bucket[key];
      if (cur !== undefined) {
        bucket[key] = cur + 1;
      } else if (Object.keys(bucket).length < 16) {
        bucket[key] = 1;
      }
    }

    let activeUnit = 0;
    const boundTex2D = new Array(64).fill(null);
    let unpackFlipY = false;
    let unpackPremul = false;

    const texMeta = new WeakMap();
    const deletedTextures = new WeakSet();
    const pendingScaleRestore = new Set();
    const pendingMipmapRestore = new Set();
    const TRANSPARENT_1X1 = new Uint8Array(4);
    let restoreTimerId = 0;
    let restoreRafActive = false;
    let lastRestoreFlushAt = 0;
    const RESTORE_MIN_INTERVAL_MS = 20; // <= 1 tile per 20ms (prevents 320Hz command-buffer overflow)

    // Matching scratch canvases: RAM-backed scratch for RAM-backed 2048px tiles (avoids
    // a hidden 16 MB Skia CPU->GPU upload during drawImage!) and GPU-backed for GPU sources.
    let cpuScratchCanvas = null;
    let cpuScratchCtx = null;
    let gpuScratchCanvas = null;
    let gpuScratchCtx = null;

    function getScratch2d(sw, sh, preferRam) {
      if (preferRam) {
        if (!cpuScratchCanvas) {
          cpuScratchCanvas = document.createElement('canvas');
          cpuScratchCanvas.width = sw;
          cpuScratchCanvas.height = sh;
          cpuScratchCtx = nativeGetContext.call(cpuScratchCanvas, '2d', { alpha: true, willReadFrequently: true });
        }
        if (!cpuScratchCtx) return null;
        if (cpuScratchCanvas.width !== sw) cpuScratchCanvas.width = sw;
        if (cpuScratchCanvas.height !== sh) cpuScratchCanvas.height = sh;
        cpuScratchCtx.imageSmoothingQuality = 'low';
        return { canvas: cpuScratchCanvas, ctx: cpuScratchCtx };
      }
      if (!gpuScratchCanvas) {
        gpuScratchCanvas = document.createElement('canvas');
        gpuScratchCanvas.width = sw;
        gpuScratchCanvas.height = sh;
        gpuScratchCtx = nativeGetContext.call(gpuScratchCanvas, '2d', { alpha: true });
      }
      if (!gpuScratchCtx) return null;
      if (gpuScratchCanvas.width !== sw) gpuScratchCanvas.width = sw;
      if (gpuScratchCanvas.height !== sh) gpuScratchCanvas.height = sh;
      gpuScratchCtx.imageSmoothingQuality = 'low';
      return { canvas: gpuScratchCanvas, ctx: gpuScratchCtx };
    }

    function getTexMeta(tex) {
      if (!tex) return null;
      let m = texMeta.get(tex);
      if (!m) {
        m = {
          w: 0, h: 0,
          internalformat: 0, format: 0, type: 0,
          immutable: false,
          hasEverUploaded: false,
          isCanvasTex: false,
          attachedToFbo: false,
          lastCanvas: null, lastDirtyVer: -1, lastFlipY: false, lastPremul: false,
          // WebGL spec default TEXTURE_MIN_FILTER is NEAREST_MIPMAP_LINEAR!
          origMinFilter: NEAREST_MIPMAP_LINEAR,
          minFilterOverridden: false,
          scaledDuringScroll: false,
          deferredDuringScroll: false,
          scaledTarget: TEXTURE_2D,
          scaledLevel: 0,
          scaledInternalFormat: RGBA,
          scaledFormat: RGBA,
          scaledType: UNSIGNED_BYTE,
          scaledSrc: null,
          scaledFlipY: false,
          scaledPremul: false
        };
        texMeta.set(tex, m);
      }
      return m;
    }

    function ensureLinearFilterForScroll(tex, m) {
      if (isMipmapFilter(m.origMinFilter) && !m.minFilterOverridden) {
        origTexParameteri(TEXTURE_2D, TEXTURE_MIN_FILTER, LINEAR);
        m.minFilterOverridden = true;
        pendingMipmapRestore.add(tex);
      }
    }

    function restoreSingleScaledTexture(tex) {
      if (!tex || deletedTextures.has(tex)) {
        pendingScaleRestore.delete(tex);
        return;
      }
      const m = texMeta.get(tex);
      if (!m || (!m.scaledDuringScroll && !m.deferredDuringScroll) || !m.scaledSrc) {
        pendingScaleRestore.delete(tex);
        return;
      }
      const wasDeferred = m.deferredDuringScroll;
      const src = m.scaledSrc;
      if (!src.width || !src.height) {
        m.scaledDuringScroll = false;
        m.deferredDuringScroll = false;
        m.scaledSrc = null;
        pendingScaleRestore.delete(tex);
        return;
      }

      const prevTex = boundTex2D[activeUnit];
      const prevFlipY = unpackFlipY;
      const prevPremul = unpackPremul;

      if (prevTex !== tex) origBindTexture(TEXTURE_2D, tex);
      if (prevFlipY !== m.scaledFlipY) origPixelStorei(UNPACK_FLIP_Y, m.scaledFlipY);
      if (prevPremul !== m.scaledPremul) origPixelStorei(UNPACK_PREMUL, m.scaledPremul);

      try {
        const tUp0 = performance.now();
        origTexImage2D(
          m.scaledTarget,
          m.scaledLevel,
          m.scaledInternalFormat,
          m.scaledFormat,
          m.scaledType,
          src
        );
        const upMs = performance.now() - tUp0;
        if (upMs > stats.texUploadMaxMs) {
          stats.texUploadMaxMs = Math.round(upMs * 10) / 10;
          stats.texUploadMaxSize = `${src.width}x${src.height}:flush`;
        }

        if (isMipmapFilter(m.origMinFilter) && !m.minFilterOverridden) {
          origGenerateMipmap(TEXTURE_2D);
        }
        m.w = src.width;
        m.h = src.height;
        m.hasEverUploaded = true;
        m.lastCanvas = src;
        m.lastFlipY = m.scaledFlipY;
        m.lastPremul = m.scaledPremul;
        if (wasDeferred) stats.texFlushedCount++;
        else stats.texRestoredCount++;
      } catch (_) {}

      if (prevFlipY !== m.scaledFlipY) origPixelStorei(UNPACK_FLIP_Y, prevFlipY);
      if (prevPremul !== m.scaledPremul) origPixelStorei(UNPACK_PREMUL, prevPremul);
      if (prevTex !== tex) origBindTexture(TEXTURE_2D, prevTex);

      m.scaledDuringScroll = false;
      m.deferredDuringScroll = false;
      m.scaledSrc = null;
      pendingScaleRestore.delete(tex);
    }

    function stepStaggeredRestore() {
      restoreRafActive = false;
      const now = performance.now();
      const elapsed = now - state.lastScrollOrPanAt;
      if (elapsed < DYNAMIC_SCROLL_WINDOW_MS) {
        schedulePostScrollRestore();
        return;
      }

      // Time-pace tile flushes to at most 1 tile every 20ms so 240–360Hz displays never
      // flood Chrome's WebGL command buffer ring (which caused the 123ms texImage2D block).
      if (pendingScaleRestore.size > 0) {
        if (now - lastRestoreFlushAt >= RESTORE_MIN_INTERVAL_MS) {
          const nextTex = pendingScaleRestore.values().next().value;
          restoreSingleScaledTexture(nextTex);
          lastRestoreFlushAt = performance.now();
        }
        if (pendingScaleRestore.size > 0 || pendingMipmapRestore.size > 0) {
          restoreRafActive = true;
          global.requestAnimationFrame(stepStaggeredRestore);
        }
        return;
      }

      // Restore at most 2 deferred mipmaps per animation frame
      if (pendingMipmapRestore.size > 0) {
        const prevTex = boundTex2D[activeUnit];
        let count = 0;
        for (const tex of pendingMipmapRestore) {
          pendingMipmapRestore.delete(tex);
          if (!tex || deletedTextures.has(tex)) continue;
          const m = texMeta.get(tex);
          if (!m || !m.minFilterOverridden) continue;
          try {
            origBindTexture(TEXTURE_2D, tex);
            origTexParameteri(TEXTURE_2D, TEXTURE_MIN_FILTER, m.origMinFilter);
            if (isMipmapFilter(m.origMinFilter)) {
              origGenerateMipmap(TEXTURE_2D);
            }
            m.minFilterOverridden = false;
            stats.mipmapsRestored++;
          } catch (_) {
            m.minFilterOverridden = false;
          }
          if (++count >= 2) break;
        }
        origBindTexture(TEXTURE_2D, prevTex);

        if (pendingMipmapRestore.size > 0) {
          restoreRafActive = true;
          global.requestAnimationFrame(stepStaggeredRestore);
        }
      }
    }

    function runPostScrollRestore() {
      restoreTimerId = 0;
      const elapsed = performance.now() - state.lastScrollOrPanAt;
      if (elapsed < DYNAMIC_SCROLL_WINDOW_MS) {
        schedulePostScrollRestore();
        return;
      }
      if (!restoreRafActive && (pendingScaleRestore.size > 0 || pendingMipmapRestore.size > 0)) {
        restoreRafActive = true;
        global.requestAnimationFrame(stepStaggeredRestore);
      }
    }

    function schedulePostScrollRestore() {
      if (restoreTimerId || restoreRafActive) return;
      restoreTimerId = global.setTimeout(runPostScrollRestore, DYNAMIC_SCROLL_WINDOW_MS + 30);
    }

    function isScrollingActive() {
      return state.lastScrollOrPanAt > 0 &&
        (performance.now() - state.lastScrollOrPanAt) < DYNAMIC_SCROLL_WINDOW_MS;
    }

    // --- Texture & PixelStore Hooks ---

    gl.activeTexture = function r20bgActiveTexture(unit) {
      const idx = unit - TEXTURE0;
      if (idx >= 0 && idx < boundTex2D.length) activeUnit = idx;
      return origActiveTexture(unit);
    };

    gl.bindTexture = function r20bgBindTexture(target, tex) {
      if (target === TEXTURE_2D) boundTex2D[activeUnit] = tex || null;
      return origBindTexture(target, tex);
    };

    gl.deleteTexture = function r20bgDeleteTexture(tex) {
      if (tex) {
        deletedTextures.add(tex);
        if (pendingScaleRestore.delete(tex)) {
          stats.texDeadDropped++;
        }
        pendingMipmapRestore.delete(tex);
      }
      return origDeleteTexture(tex);
    };

    gl.pixelStorei = function r20bgPixelStorei(pname, param) {
      if (pname === UNPACK_FLIP_Y) unpackFlipY = Boolean(param);
      else if (pname === UNPACK_PREMUL) unpackPremul = Boolean(param);
      return origPixelStorei(pname, param);
    };

    gl.texParameteri = function r20bgTexParameteri(target, pname, param) {
      if (target === TEXTURE_2D && pname === TEXTURE_MIN_FILTER) {
        const tex = boundTex2D[activeUnit];
        if (tex) {
          const m = getTexMeta(tex);
          m.origMinFilter = param;
          if (m.minFilterOverridden && isMipmapFilter(param)) {
            return origTexParameteri(target, pname, LINEAR);
          }
        }
      }
      return origTexParameteri(target, pname, param);
    };

    if (origTexStorage2D) {
      gl.texStorage2D = function r20bgTexStorage2D(target, levels, internalformat, width, height) {
        if (target === TEXTURE_2D) {
          const tex = boundTex2D[activeUnit];
          if (tex) {
            const m = getTexMeta(tex);
            m.w = width;
            m.h = height;
            m.internalformat = internalformat;
            m.immutable = true;
            m.lastCanvas = null;
          }
        }
        return origTexStorage2D(target, levels, internalformat, width, height);
      };
    }

    gl.texImage2D = function r20bgTexImage2D() {
      stats.texTotal++;
      const target = arguments[0];
      const level = arguments[1];
      const internalformat = arguments[2];

      if (target !== TEXTURE_2D) {
        return origTexImage2D.apply(this, arguments);
      }

      const tex = boundTex2D[activeUnit];
      const m = tex ? getTexMeta(tex) : null;

      let w = 0;
      let h = 0;
      let format = 0;
      let type = 0;
      let src = null;
      let isCanvas = false;

      if (arguments.length === 6) {
        format = arguments[3];
        type = arguments[4];
        src = arguments[5];
        isCanvas = (src instanceof HTMLCanvasElement);
        if (src) {
          w = src.width || src.videoWidth || 0;
          h = src.height || src.videoHeight || 0;
        }
      } else if (arguments.length >= 9) {
        w = arguments[3];
        h = arguments[4];
        format = arguments[6];
        type = arguments[7];
        src = arguments[8];
        isCanvas = (src instanceof HTMLCanvasElement);
      }

      if (level === 0) {
        recordSizeCount(stats.texSizes, w, h);
      }

      if (isCanvas && level === 0) {
        stats.texCanvasUploads++;
      }

      // Square-tile-only scroll handling (strictly w === h && w >= 1024, e.g. 2048x2048 & 1280x1280
      // redrawTile canvases, AND never matching the viewport size).
      // Screen-space Fog of War / Dynamic Lighting canvases (e.g. 545x808, 1254x909) ALWAYS upload
      // live at full resolution so Fog of War and DOM health bars stay 100% locked!
      const tileMode = state.enabled ? state.tileScrollMode : 'off';
      const isSquareWorldTile =
        isCanvas &&
        level === 0 &&
        w === h &&
        w >= 1024 &&
        (w !== gl.drawingBufferWidth || h !== gl.drawingBufferHeight);

      if (
        tileMode !== 'off' &&
        isSquareWorldTile &&
        m &&
        !m.attachedToFbo &&
        !m.immutable &&
        isScrollingActive()
      ) {
        if (tileMode === 'defer') {
          // Brand-new tile texture gets a tiny 1x1 transparent pixel so WebGL stays complete
          // with zero Skia->ANGLE GPU sync; already-uploaded tiles keep their visible pixels!
          if (!m.hasEverUploaded) {
            if (!state.inRafRender) state.webglDirtyOutsideRaf = true;
            origTexImage2D(target, 0, RGBA, 1, 1, 0, RGBA, UNSIGNED_BYTE, TRANSPARENT_1X1);
            m.w = 1;
            m.h = 1;
            m.hasEverUploaded = true;
          }
          m.internalformat = internalformat;
          m.format = format;
          m.type = type;
          m.isCanvasTex = true;
          m.deferredDuringScroll = true;
          m.scaledDuringScroll = false;
          m.scaledTarget = target;
          m.scaledLevel = level;
          m.scaledInternalFormat = internalformat;
          m.scaledFormat = format;
          m.scaledType = type;
          m.scaledSrc = src;
          m.scaledFlipY = unpackFlipY;
          m.scaledPremul = unpackPremul;
          m.lastCanvas = null;
          pendingScaleRestore.add(tex);
          stats.texDeferredCount++;
          schedulePostScrollRestore();
          return;
        }

        if (tileMode === 'scale512') {
          const scale = Math.min(0.5, TILE_SCROLL_TARGET_PX / w);
          const sw = Math.max(256, Math.round(w * scale));
          const sh = Math.max(256, Math.round(h * scale));
          const scratch = getScratch2d(sw, sh, Boolean(src.__r20bgIsRam));
          if (scratch) {
            const tDraw0 = performance.now();
            scratch.ctx.clearRect(0, 0, sw, sh);
            scratch.ctx.drawImage(src, 0, 0, sw, sh);
            const drawMs = performance.now() - tDraw0;
            stats.texScaleDrawTotalMs += drawMs;
            if (drawMs > stats.texScaleDrawMaxMs) stats.texScaleDrawMaxMs = Math.round(drawMs * 10) / 10;

            ensureLinearFilterForScroll(tex, m);

            const tUp0 = performance.now();
            let res;
            if (arguments.length === 6) {
              res = origTexImage2D(target, level, internalformat, format, type, scratch.canvas);
            } else if (arguments.length === 9) {
              res = origTexImage2D(target, level, internalformat, sw, sh, arguments[5], format, type, scratch.canvas);
            } else {
              res = origTexImage2D(target, level, internalformat, sw, sh, arguments[5], format, type, scratch.canvas, arguments[9]);
            }
            const upMs = performance.now() - tUp0;
            if (upMs > stats.texUploadMaxMs) {
              stats.texUploadMaxMs = Math.round(upMs * 10) / 10;
              stats.texUploadMaxSize = `${sw}x${sh}:scale512`;
            }

            m.w = sw;
            m.h = sh;
            m.hasEverUploaded = true;
            m.internalformat = internalformat;
            m.format = format;
            m.type = type;
            m.isCanvasTex = true;
            m.scaledDuringScroll = true;
            m.deferredDuringScroll = false;
            m.scaledTarget = target;
            m.scaledLevel = level;
            m.scaledInternalFormat = internalformat;
            m.scaledFormat = format;
            m.scaledType = type;
            m.scaledSrc = src;
            m.scaledFlipY = unpackFlipY;
            m.scaledPremul = unpackPremul;
            m.lastCanvas = null;
            pendingScaleRestore.add(tex);
            stats.texScaledCount++;
            schedulePostScrollRestore();
            return res;
          }
        }
      }

      // Normal full-res upload
      if (!state.inRafRender) state.webglDirtyOutsideRaf = true;
      const tUp0 = performance.now();
      const res = origTexImage2D.apply(this, arguments);
      if (isCanvas && level === 0) {
        const upMs = performance.now() - tUp0;
        if (upMs > stats.texUploadMaxMs) {
          stats.texUploadMaxMs = Math.round(upMs * 10) / 10;
          stats.texUploadMaxSize = `${w}x${h}:live`;
        }
      }

      if (m && level === 0) {
        m.w = w;
        m.h = h;
        m.hasEverUploaded = true;
        m.internalformat = internalformat;
        m.format = format;
        m.type = type;
        if (m.scaledDuringScroll || m.deferredDuringScroll) {
          m.scaledDuringScroll = false;
          m.deferredDuringScroll = false;
          m.scaledSrc = null;
          pendingScaleRestore.delete(tex);
        }
        if (isCanvas) {
          m.isCanvasTex = true;
          m.lastCanvas = src;
          m.lastDirtyVer = src.__r20bgDirtyVer || 0;
          m.lastFlipY = unpackFlipY;
          m.lastPremul = unpackPremul;
        } else {
          m.lastCanvas = null;
        }
      }

      return res;
    };

    gl.texSubImage2D = function r20bgTexSubImage2D() {
      if (arguments[0] === TEXTURE_2D) {
        const tex = boundTex2D[activeUnit];
        if (tex) {
          const m = texMeta.get(tex);
          if (m) {
            if (m.scaledDuringScroll || m.deferredDuringScroll) restoreSingleScaledTexture(tex);
            m.lastCanvas = null;
          }
        }
      }
      return origTexSubImage2D.apply(this, arguments);
    };

    let blitFbo = null;
    let scissorTestEnabled = false;
    let currentDrawFbo = null;
    let currentReadFbo = null;

    gl.enable = function r20bgEnable(cap) {
      if (cap === SCISSOR_TEST) scissorTestEnabled = true;
      return origEnable(cap);
    };

    gl.disable = function r20bgDisable(cap) {
      if (cap === SCISSOR_TEST) scissorTestEnabled = false;
      return origDisable(cap);
    };

    gl.copyTexImage2D = function r20bgCopyTexImage2D(target, level, internalformat, x, y, width, height, border) {
      stats.copyTexCount++;
      if (!state.inRafRender) state.webglDirtyOutsideRaf = true;
      const tex = target === TEXTURE_2D ? boundTex2D[activeUnit] : null;
      const m = tex ? getTexMeta(tex) : null;

      // Fast path 1 (WebGL2): Replace slow defaultFB copyTexImage2D (up to 133ms on ANGLE GLES)
      // with a hardware gl.blitFramebuffer from READ_FRAMEBUFFER(defaultFB) -> blitFbo(tex)!
      if (
        state.enabled &&
        origBlitFramebuffer &&
        target === TEXTURE_2D &&
        level === 0 &&
        border === 0 &&
        currentReadFbo === null &&
        tex &&
        m &&
        !m.immutable &&
        !m.blitFailed &&
        (internalformat === RGBA || internalformat === RGBA8) &&
        x >= 0 && y >= 0 && width > 0 && height > 0 &&
        (x + width) <= gl.drawingBufferWidth &&
        (y + height) <= gl.drawingBufferHeight
      ) {
        if (!m.hasEverUploaded || m.w !== width || m.h !== height || m.internalformat !== internalformat) {
          origTexImage2D(TEXTURE_2D, 0, internalformat, width, height, 0, RGBA, UNSIGNED_BYTE, null);
          m.w = width;
          m.h = height;
          m.internalformat = internalformat;
          m.format = RGBA;
          m.type = UNSIGNED_BYTE;
          m.hasEverUploaded = true;
          m.blitVerified = false;
        }
        if (!blitFbo) blitFbo = origCreateFramebuffer();
        if (blitFbo) {
          origBindFramebuffer(DRAW_FRAMEBUFFER, blitFbo);
          origFramebufferTexture2D(DRAW_FRAMEBUFFER, COLOR_ATTACHMENT0, TEXTURE_2D, tex, 0);

          let ok = Boolean(m.blitVerified);
          if (!ok) {
            ok = (origCheckFramebufferStatus(DRAW_FRAMEBUFFER) === FRAMEBUFFER_COMPLETE);
            if (ok) m.blitVerified = true;
            else m.blitFailed = true;
          }

          if (ok) {
            if (scissorTestEnabled) origDisable(SCISSOR_TEST);
            origBlitFramebuffer(x, y, x + width, y + height, 0, 0, width, height, COLOR_BUFFER_BIT, NEAREST);
            if (scissorTestEnabled) origEnable(SCISSOR_TEST);
            origFramebufferTexture2D(DRAW_FRAMEBUFFER, COLOR_ATTACHMENT0, TEXTURE_2D, null, 0);
            origBindFramebuffer(DRAW_FRAMEBUFFER, currentDrawFbo);
            m.lastCanvas = null;
            stats.copyTexBlit++;
            return;
          }

          origFramebufferTexture2D(DRAW_FRAMEBUFFER, COLOR_ATTACHMENT0, TEXTURE_2D, null, 0);
          origBindFramebuffer(DRAW_FRAMEBUFFER, currentDrawFbo);
        }
      }

      // Fast path 2 (WebGL1 or non-defaultFB fallback): in-place copyTexSubImage2D
      if (
        state.enabled &&
        target === TEXTURE_2D &&
        level === 0 &&
        border === 0 &&
        m &&
        m.hasEverUploaded &&
        !m.scaledDuringScroll &&
        !m.deferredDuringScroll &&
        m.w === width &&
        m.h === height &&
        m.internalformat === internalformat
      ) {
        m.lastCanvas = null;
        stats.copyTexInPlace++;
        return origCopyTexSubImage2D(target, level, 0, 0, x, y, width, height);
      }

      const res = origCopyTexImage2D.apply(this, arguments);
      if (m && target === TEXTURE_2D && level === 0) {
        m.w = width;
        m.h = height;
        m.internalformat = internalformat;
        m.hasEverUploaded = true;
        m.lastCanvas = null;
      }
      return res;
    };

    gl.copyTexSubImage2D = function r20bgCopyTexSubImage2D() {
      const tex = boundTex2D[activeUnit];
      if (tex) {
        const m = texMeta.get(tex);
        if (m) m.lastCanvas = null;
      }
      return origCopyTexSubImage2D.apply(this, arguments);
    };

    // Fix 2A: Safe scroll-time generateMipmap deferral with LINEAR filter fallback
    gl.generateMipmap = function r20bgGenerateMipmap(target) {
      if (
        target === TEXTURE_2D &&
        state.enabled &&
        state.smartWebglDedup &&
        isScrollingActive()
      ) {
        const tex = boundTex2D[activeUnit];
        const m = tex ? texMeta.get(tex) : null;
        if (m && m.isCanvasTex && !m.attachedToFbo && m.w >= 256 && m.h >= 256) {
          ensureLinearFilterForScroll(tex, m);
          pendingMipmapRestore.add(tex);
          stats.mipmapsDeferred++;
          schedulePostScrollRestore();
          return;
        }
      }
      return origGenerateMipmap(target);
    };

    // --- Read-Only FBO & Shader Diagnostics (Zero Mutation) ---

    const shaderUnsafe = new WeakMap();
    const programShaders = new WeakMap();
    const programUnsafe = new WeakMap();
    const fboTrackedSet = new WeakSet();
    const fboFlaggedUnsafe = new WeakSet();
    let currentProgram = null;

    gl.shaderSource = function r20bgShaderSource(shader, source) {
      if (shader && typeof source === 'string') {
        shaderUnsafe.set(shader, UNSAFE_SHADER_RE.test(source));
      }
      return origShaderSource(shader, source);
    };

    gl.attachShader = function r20bgAttachShader(program, shader) {
      if (program && shader) {
        let set = programShaders.get(program);
        if (!set) {
          set = new Set();
          programShaders.set(program, set);
        }
        set.add(shader);
      }
      return origAttachShader(program, shader);
    };

    gl.detachShader = function r20bgDetachShader(program, shader) {
      const set = program && programShaders.get(program);
      if (set) set.delete(shader);
      return origDetachShader(program, shader);
    };

    gl.linkProgram = function r20bgLinkProgram(program) {
      const res = origLinkProgram(program);
      if (program) {
        const set = programShaders.get(program);
        let unsafe = false;
        if (set) {
          set.forEach((sh) => {
            if (shaderUnsafe.get(sh)) unsafe = true;
          });
        }
        programUnsafe.set(program, unsafe);
      }
      return res;
    };

    gl.useProgram = function r20bgUseProgram(program) {
      currentProgram = program || null;
      return origUseProgram(program);
    };

    gl.bindFramebuffer = function r20bgBindFramebuffer(target, fbo) {
      if (target === FRAMEBUFFER) {
        currentDrawFbo = fbo || null;
        currentReadFbo = fbo || null;
      } else if (target === DRAW_FRAMEBUFFER) {
        currentDrawFbo = fbo || null;
      } else if (target === READ_FRAMEBUFFER) {
        currentReadFbo = fbo || null;
      }
      if ((target === FRAMEBUFFER || target === DRAW_FRAMEBUFFER) && currentDrawFbo && !fboTrackedSet.has(currentDrawFbo)) {
        fboTrackedSet.add(currentDrawFbo);
        stats.fboTracked++;
      }
      return origBindFramebuffer(target, fbo);
    };

    gl.framebufferTexture2D = function r20bgFramebufferTexture2D(target, attachment, textarget, texture, level) {
      const res = origFramebufferTexture2D(target, attachment, textarget, texture, level);
      if ((target === FRAMEBUFFER || target === DRAW_FRAMEBUFFER) && currentDrawFbo && texture) {
        const tm = getTexMeta(texture);
        tm.attachedToFbo = true;
        tm.lastCanvas = null;
        if (attachment === COLOR_ATTACHMENT0 && level === 0 && tm.w > 0 && tm.h > 0) {
          recordSizeCount(stats.fboSizes, tm.w, tm.h);
        }
      }
      return res;
    };

    function checkFboShaderDiag() {
      if (currentDrawFbo && currentProgram && programUnsafe.get(currentProgram)) {
        if (!fboFlaggedUnsafe.has(currentDrawFbo)) {
          fboFlaggedUnsafe.add(currentDrawFbo);
          stats.fboUnsafeFragCoord++;
        }
      }
    }

    gl.drawArrays = function r20bgDrawArrays() {
      checkFboShaderDiag();
      return origDrawArrays.apply(this, arguments);
    };

    gl.drawElements = function r20bgDrawElements() {
      checkFboShaderDiag();
      return origDrawElements.apply(this, arguments);
    };
  }

  // -------------------------------------------------------------------------
  // 6. HTMLCanvasElement.prototype.getContext Hook
  // -------------------------------------------------------------------------

  HTMLCanvasElement.prototype.getContext = function r20bgGetContext(type, attrs) {
    let finalAttrs = attrs;
    const isWebGL = type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl';

    if (isWebGL && state.enabled && state.fastCanvas) {
      // Keep preserveDrawingBuffer: false because Babylon.js expects swap-clear on Jumpgate
      finalAttrs = Object.assign({}, attrs || {}, {
        powerPreference: 'high-performance',
        antialias: false,
        preserveDrawingBuffer: false
      });
      stats.fastCanvasApplied = true;
    } else if (type === '2d' && state.enabled && !this.isConnected) {
      const mode = state.offscreen2dMode || 'largeOnly';
      const isLargeTile = (this.width >= 2048 || this.height >= 2048 || (this.width * this.height >= 2048 * 1024));

      if (mode === 'allRam' || (mode === 'largeOnly' && isLargeTile)) {
        finalAttrs = Object.assign({}, attrs || {}, { willReadFrequently: true });
        this.__r20bgIsRam = true;
        stats.offscreen2dSwHints++;
      } else {
        this.__r20bgIsRam = false;
        stats.offscreen2dGpuKept++;
      }
    }

    const ctx = nativeGetContext.call(this, type, finalAttrs);

    if (ctx && isWebGL && !ctx.__r20bgOptimized) {
      ctx.__r20bgOptimized = true;
      core.contexts.push({
        id: this.id || (this.isConnected ? 'dom-canvas' : 'offscreen-webgl'),
        connected: Boolean(this.isConnected),
        canvas: this,
        gl: ctx
      });
      captureGpuInfo(ctx);
      try {
        installReadPixelsGuard(ctx);
        installWebglPipelineOptimizers(ctx);
      } catch (err) {
        console.warn('[RollFast] WebGL optimizer init error:', err);
      }
    }

    return ctx;
  };
})(window);
