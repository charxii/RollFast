# RollFast

A browser extension for `app.roll20.net` that fixes Jumpgate scroll/zoom stuttering and cleans up the sidebar UI.

## 1. Uncapped render loop and wheel storms

On high-refresh monitors (120-360Hz), Babylon.js runs its `requestAnimationFrame` loop uncapped. Pair that with a mouse wheel or trackpad firing 60-150+ `wheel` events per second, and Roll20 recalculates zoom and camera state far more often than needed.

Skipping vsync ticks inside `requestAnimationFrame` caps active rendering at 60 or 120 FPS and drops to 15 FPS after 2.5 seconds of idle. While actively scrolling or panning (plus a 1.8-second settle window), adaptive pacing passes through native vsync so async tile redraws never land on a skipped vsync and cause a 1-frame flash. Intercepting tabletop `wheel` events in the capture phase fires the first tick immediately and coalesces rapid bursts to a 60Hz (16ms) cadence without touching right/middle-click pan drags or sidebar scrolling.

## 2. `gl.readPixels()`, PBO fences, and mid-frame `gl.flush()` stalls

During rendering and scrolling, Jumpgate hits two separate GPU readback bottlenecks:
- `ThinEngine._readTexturePixelsSync` calls synchronous `gl.readPixels()` on tiny RGBA strips (`32x1` or `37x1`), draining the GPU pipeline for 300-490ms per call.
- The offscreen lighting engine fires thousands of `1x1` WebGL2 `PIXEL_PACK_BUFFER` `gl.readPixels()` probes (`isPointVisibleAsync`), followed by `gl.fenceSync()`, `gl.flush()`, and thousands of `setTimeout(0)` `gl.clientWaitSync()` polling loops per second.

Caching initial reads (for both sync typed arrays and PBO `gl.getBufferSubData` transfers) and allowing live reads on left-click (`pointerdown`) keeps token picking accurate while returning cached bytes during scrolling, panning, and hovering. Returning instant `ALREADY_SIGNALED` fence tokens for bypassed PBO reads and skipping non-click mid-frame `gl.flush()` calls removes both the `setTimeout(0)` polling storm and cross-context GPU pipeline flush stalls.

## 3. Default-framebuffer `gl.copyTexImage2D()` slow path

Jumpgate's dynamic lighting engine renders in a separate offscreen WebGL2 canvas and calls `gl.copyTexImage2D()` from the default framebuffer into a `TEXTURE_2D` on every zoom/lighting update. On ANGLE OpenGL ES backends, copying from the default framebuffer via `copyTexImage2D` / `copyTexSubImage2D` hit a driver slow path taking up to ~134ms per call (~1.38s total over a 3-second zoom).

Replacing eligible default-framebuffer `gl.copyTexImage2D()` calls with a WebGL2 hardware `gl.blitFramebuffer()` into a reusable FBO (preserving `SCISSOR_TEST` and framebuffer bindings, with `FRAMEBUFFER_COMPLETE` fallback) performs the exact same pixel copy directly on hardware.

## 4. Throwaway square `2048x2048` tile uploads

Zooming a large map triggers hundreds of `gl.texImage2D` uploads from square `redrawTile` canvases (`2048x2048` and `1280x1280`). Most of those textures are deleted a few frames later before the zoom gesture finishes.

Restricting scroll-time tile scaling strictly to square world-space tile canvases (`w === h && w >= 1024`, never matching the viewport) keeps screen-space Fog of War, dynamic lighting overlays, and DOM health bars 100% live every frame. By default, mid-scroll square tiles upload immediately at `512x512` (16x smaller, keeping drawn lines visible throughout the zoom) using a matching RAM/GPU scratch canvas, while textures deleted before scrolling stops are dropped from the restore queue. Surviving tiles sharpen back to full `2048x2048` time-paced at <=1 tile per 20ms after scrolling settles so the WebGL command buffer never backs up. A `Defer Square Tiles` mode (`1x1` placeholder until settle) and an `Off` mode are also available in settings.

## 5. Offscreen 2D canvas VRAM churn

Roll20's `redrawTile` path (`_CreateCanvas` -> `DynamicTexture`) allocates dozens of offscreen `2048x2048` 2D canvases during scrolling. Hardware-accelerating every one reserves a 16 MB Skia VRAM surface per tile, causing hundreds of megabytes of VRAM churn.

Passing `{ willReadFrequently: true }` to offscreen `2d` canvases (`!this.isConnected`) keeps them in system RAM instead of VRAM (configurable between `Large Only (>=2048px)`, `All Offscreen RAM`, and `Native`). WebGL contexts receive `powerPreference: 'high-performance'`, `antialias: false`, and `preserveDrawingBuffer: false`, and an optional `1x` `devicePixelRatio` cap cuts fill-rate on HiDPI screens.

## 6. Chat and sidebar DOM size

Long campaigns accumulate hundreds or thousands of `.message` nodes in `#textchat`, plus large thumbnail lists in `#journal`, `#artlibrary`, and `#compendium`.

Applying `content-visibility: auto`, `contain-intrinsic-size: auto`, and `contain: layout style` to chat messages and sidebar items lets the browser skip layout and paint for off-screen rows. Capping active `#textchat` nodes (120 by default) and stashing older messages in memory behind a "Load 40 / All" button keeps the DOM small, and adding `loading="lazy"` and `decoding="async"` defers off-screen sidebar thumbnails.

## Before vs. after

Measured on large Jumpgate maps after the 6-second post-load warmup:

| Metric | Before | After |
|---|---|---|
| Main-thread Long Tasks (>50ms) during scroll | Repeated 168-652ms stalls | 0 (0ms max across 1,198 wheel ticks) |
| Recent scrolling max frame time | 326-492ms | 18-22ms (99.4% stall-free) |
| `gl.readPixels` + PBO / fence / flush stalls | 324-490ms sync + thousands of `clientWaitSync` loops | 0ms max (14,628 PBOs/fences & 15,433 flushes bypassed) |
| Offscreen lighting `gl.copyTexImage2D` | Up to 133.9ms/call (1,375ms in 3s) | 100% hardware `gl.blitFramebuffer` (1,426 / 1,426) |
| Mid-scroll `2048x2048` / `1280x1280` tile uploads | Hundreds of 16 MB mid-scroll uploads | 4.5ms max on time-paced settle (652 / 812 dead tiles dropped) |
| Offscreen 2D GPU VRAM spikes | +629 MB bursts (41 x 16 MB Skia surfaces) | Backed in system RAM |
