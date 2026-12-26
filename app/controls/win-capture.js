// In-process Win32 GDI screen capture using Koffi. Eliminates helper pipe IPC,
// duplicate JPEG encode/decode cycles, and UIA worker queue contention while
// keeping desktop DC acquisition strictly scoped to each capture call.
const MAX_CACHE_PIXELS = 4_000_000;
const SRCCOPY = 0x00cc0020;
const HALFTONE = 4;
const DIB_RGB_COLORS = 0;

function createWinCapture({
  platform = process.platform,
  loadKoffi = () => require("koffi"),
  getNativeImage = () => require("electron").nativeImage,
} = {}) {
  let initialized = false;
  let ready = false;
  let api = null;

  let memDc = null;
  let hBitmap = null;
  let prevObj = null;
  let cachedW = 0;
  let cachedH = 0;
  let bmi = null;
  let scratchBuf = null;
  let scratchU32 = null;

  function init() {
    if (initialized) return ready;
    initialized = true;
    if (platform !== "win32") return false;
    try {
      const koffi = loadKoffi();
      const user32 = koffi.load("user32.dll");
      const gdi32 = koffi.load("gdi32.dll");
      api = {
        getDC: user32.func("void *GetDC(void *)"),
        releaseDC: user32.func("int ReleaseDC(void *, void *)"),
        createCompatibleDC: gdi32.func("void *CreateCompatibleDC(void *)"),
        deleteDC: gdi32.func("int DeleteDC(void *)"),
        createCompatibleBitmap: gdi32.func(
          "void *CreateCompatibleBitmap(void *, int, int)",
        ),
        selectObject: gdi32.func("void *SelectObject(void *, void *)"),
        deleteObject: gdi32.func("int DeleteObject(void *)"),
        bitBlt: gdi32.func(
          "int BitBlt(void *, int, int, int, int, void *, int, int, uint32)",
        ),
        stretchBlt: gdi32.func(
          "int StretchBlt(void *, int, int, int, int, void *, int, int, int, int, uint32)",
        ),
        setStretchBltMode: gdi32.func("int SetStretchBltMode(void *, int)"),
        setBrushOrgEx: gdi32.func(
          "int SetBrushOrgEx(void *, int, int, void *)",
        ),
        getDIBits: gdi32.func(
          "int GetDIBits(void *, void *, uint32, uint32, void *, void *, uint32)",
        ),
      };
      bmi = Buffer.alloc(40);
      bmi.writeUInt32LE(40, 0);
      bmi.writeUInt16LE(1, 12);
      bmi.writeUInt16LE(32, 14);
      ready = true;
    } catch {
      api = null;
      ready = false;
    }
    return ready;
  }

  function releaseSurface() {
    if (!api) return;
    if (memDc && prevObj) {
      try {
        api.selectObject(memDc, prevObj);
      } catch {}
      prevObj = null;
    }
    if (hBitmap) {
      try {
        api.deleteObject(hBitmap);
      } catch {}
      hBitmap = null;
    }
    cachedW = 0;
    cachedH = 0;
    scratchBuf = null;
    scratchU32 = null;
  }

  function dispose() {
    if (!api) return;
    releaseSurface();
    if (memDc) {
      try {
        api.deleteDC(memDc);
      } catch {}
      memDc = null;
    }
  }

  function ensureSurface(screenDc, outW, outH) {
    if (!memDc) {
      memDc = api.createCompatibleDC(screenDc);
      if (!memDc) return false;
      api.setStretchBltMode(memDc, HALFTONE);
      api.setBrushOrgEx?.(memDc, 0, 0, null);
    }
    if (cachedW === outW && cachedH === outH && hBitmap && scratchBuf) {
      return true;
    }
    releaseSurface();
    const nextBmp = api.createCompatibleBitmap(screenDc, outW, outH);
    if (!nextBmp) return false;
    const old = api.selectObject(memDc, nextBmp);
    if (!old) {
      api.deleteObject(nextBmp);
      return false;
    }
    hBitmap = nextBmp;
    prevObj = old;
    cachedW = outW;
    cachedH = outH;
    bmi.writeInt32LE(outW, 4);
    // Negative height selects a top-down 32bpp BGRA DIB matching Electron nativeImage.
    bmi.writeInt32LE(-outH, 8);
    scratchBuf = Buffer.allocUnsafe(outW * outH * 4);
    scratchU32 = new Uint32Array(
      scratchBuf.buffer,
      scratchBuf.byteOffset,
      outW * outH,
    );
    return true;
  }

  function grabRegion(srcX, srcY, srcW, srcH, outW, outH, stretch) {
    if (!init()) return null;
    if (
      ![srcX, srcY, srcW, srcH, outW, outH].every(Number.isFinite) ||
      srcW < 1 ||
      srcH < 1 ||
      outW < 1 ||
      outH < 1 ||
      outW * outH > MAX_CACHE_PIXELS
    ) {
      return null;
    }
    const screenDc = api.getDC(null);
    if (!screenDc) return null;
    try {
      if (!ensureSurface(screenDc, outW, outH)) return null;
      const ok = stretch
        ? api.stretchBlt(
            memDc,
            0,
            0,
            outW,
            outH,
            screenDc,
            srcX,
            srcY,
            srcW,
            srcH,
            SRCCOPY,
          )
        : api.bitBlt(memDc, 0, 0, outW, outH, screenDc, srcX, srcY, SRCCOPY);
      if (!ok) return null;
      const rows = api.getDIBits(
        memDc,
        hBitmap,
        0,
        outH,
        scratchBuf,
        bmi,
        DIB_RGB_COLORS,
      );
      if (rows !== outH) return null;
      // GDI leaves alpha undefined (often 0x00). Force opaque alpha so Skia renders accurately.
      for (let i = 0; i < scratchU32.length; i++) {
        scratchU32[i] |= 0xff000000;
      }
      // Copy an immutable snapshot so cached frames remain stable across captures.
      return Buffer.from(scratchBuf);
    } catch {
      releaseSurface();
      return null;
    } finally {
      try {
        api.releaseDC(null, screenDc);
      } catch {}
    }
  }

  function captureFrame(
    bounds,
    { maxDim = 1440, quality = 78, encode = true } = {},
  ) {
    if (
      !bounds ||
      !Number.isFinite(bounds.x) ||
      !Number.isFinite(bounds.y) ||
      !(bounds.width > 0) ||
      !(bounds.height > 0)
    ) {
      return null;
    }
    const srcX = Math.round(bounds.x);
    const srcY = Math.round(bounds.y);
    const srcW = Math.round(bounds.width);
    const srcH = Math.round(bounds.height);
    const limit = maxDim > 0 ? maxDim : 1440;
    const scale = Math.min(1, limit / Math.max(srcW, srcH));
    const outW = Math.max(1, Math.round(srcW * scale));
    const outH = Math.max(1, Math.round(srcH * scale));
    const bitmap = grabRegion(
      srcX,
      srcY,
      srcW,
      srcH,
      outW,
      outH,
      outW !== srcW || outH !== srcH,
    );
    if (!bitmap) return null;
    if (!encode) {
      return { dataUrl: null, image: null, bitmap, width: outW, height: outH };
    }
    const nativeImage = getNativeImage();
    const image = nativeImage.createFromBitmap(bitmap, {
      width: outW,
      height: outH,
    });
    if (image.isEmpty()) return null;
    const q = quality >= 1 && quality <= 100 ? Math.round(quality) : 78;
    const dataUrl =
      "data:image/jpeg;base64," + image.toJPEG(q).toString("base64");
    return { dataUrl, image, bitmap, width: outW, height: outH };
  }

  function captureCrop(bounds, crop, { encode = true } = {}) {
    if (
      !bounds ||
      !crop ||
      !Number.isFinite(bounds.x) ||
      !Number.isFinite(bounds.y) ||
      !(bounds.width > 0) ||
      !(bounds.height > 0) ||
      ![crop.x, crop.y, crop.w, crop.h].every(Number.isFinite) ||
      !(crop.w > 0) ||
      !(crop.h > 0)
    ) {
      return null;
    }
    const fullW = Math.round(bounds.width);
    const fullH = Math.round(bounds.height);
    let cx = Math.floor((fullW * crop.x) / 1000);
    let cy = Math.floor((fullH * crop.y) / 1000);
    let cw = Math.max(1, Math.floor((fullW * crop.w) / 1000));
    let ch = Math.max(1, Math.floor((fullH * crop.h) / 1000));
    if (cx < 0) cx = 0;
    if (cy < 0) cy = 0;
    if (cx >= fullW) cx = fullW - 1;
    if (cy >= fullH) cy = fullH - 1;
    if (cx + cw > fullW) cw = fullW - cx;
    if (cy + ch > fullH) ch = fullH - cy;
    const srcX = Math.round(bounds.x) + cx;
    const srcY = Math.round(bounds.y) + cy;
    const width = Math.max(1, cw);
    const height = Math.max(1, ch);
    const bitmap = grabRegion(srcX, srcY, width, height, width, height, false);
    if (!bitmap) return null;
    if (!encode) {
      return { dataUrl: null, image: null, bitmap, width, height };
    }
    const nativeImage = getNativeImage();
    const image = nativeImage.createFromBitmap(bitmap, { width, height });
    if (image.isEmpty()) return null;
    return { dataUrl: image.toDataURL(), image, bitmap, width, height };
  }

  function capturePatchBgra(bounds, normPoint, { radiusPx = 48 } = {}) {
    if (
      !bounds ||
      !normPoint ||
      !Number.isFinite(bounds.x) ||
      !Number.isFinite(bounds.y) ||
      !(bounds.width > 0) ||
      !(bounds.height > 0) ||
      !Number.isFinite(normPoint.x) ||
      !Number.isFinite(normPoint.y)
    ) {
      return null;
    }
    const r = Math.max(8, Math.min(96, Math.round(radiusPx)));
    const fullW = Math.round(bounds.width);
    const fullH = Math.round(bounds.height);
    const cx = Math.min(
      fullW - 1,
      Math.max(0, Math.round((normPoint.x * fullW) / 1000)),
    );
    const cy = Math.min(
      fullH - 1,
      Math.max(0, Math.round((normPoint.y * fullH) / 1000)),
    );
    const left = Math.max(0, cx - r);
    const top = Math.max(0, cy - r);
    const right = Math.min(fullW, cx + r);
    const bottom = Math.min(fullH, cy + r);
    const width = Math.max(1, right - left);
    const height = Math.max(1, bottom - top);
    const bitmap = grabRegion(
      Math.round(bounds.x) + left,
      Math.round(bounds.y) + top,
      width,
      height,
      width,
      height,
      false,
    );
    return bitmap ? { bitmap, width, height } : null;
  }

  return {
    available: () => init(),
    captureFrame,
    captureCrop,
    capturePatchBgra,
    releaseSurface,
    dispose,
  };
}

function analyzePatchDiff(
  a,
  b,
  {
    minChangedPixels = 10,
    channelThreshold = 48,
    caretMaxWidth = 4,
    caretMaxHeight = 48,
  } = {},
) {
  if (!a?.bitmap || !b?.bitmap)
    return { changed: false, caretOnly: false, changedPixels: 0, rect: null };
  if (a.width !== b.width || a.height !== b.height)
    return {
      changed: true,
      caretOnly: false,
      changedPixels: a.width * a.height,
      rect: { x: 0, y: 0, w: b.width, h: b.height },
    };
  const bufA = a.bitmap;
  const bufB = b.bitmap;
  const w = a.width;
  const h = a.height;
  const pixels = w * h;
  const u32A =
    bufA.byteOffset % 4 === 0 && bufA.length >= pixels * 4
      ? new Uint32Array(bufA.buffer, bufA.byteOffset, pixels)
      : null;
  const u32B =
    bufB.byteOffset % 4 === 0 && bufB.length >= pixels * 4
      ? new Uint32Array(bufB.buffer, bufB.byteOffset, pixels)
      : null;
  const stride = w * 4;
  let changedPixels = 0;
  let minX = w,
    minY = h,
    maxX = -1,
    maxY = -1;
  for (let y = 0; y < h; y++) {
    const rowPx = y * w;
    const row = y * stride;
    for (let x = 0; x < w; x++) {
      if (u32A && u32B && u32A[rowPx + x] === u32B[rowPx + x]) continue;
      const i = row + x * 4;
      if (i + 3 >= bufA.length || i + 3 >= bufB.length) break;
      const diff =
        Math.abs(bufA[i] - bufB[i]) +
        Math.abs(bufA[i + 1] - bufB[i + 1]) +
        Math.abs(bufA[i + 2] - bufB[i + 2]);
      if (diff > channelThreshold) {
        changedPixels++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (changedPixels < minChangedPixels) {
    return { changed: false, caretOnly: false, changedPixels, rect: null };
  }
  const rect = { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
  const caretOnly = rect.w <= caretMaxWidth && rect.h <= caretMaxHeight;
  return { changed: !caretOnly, caretOnly, changedPixels, rect };
}

function patchesDiffer(a, b, opts) {
  return analyzePatchDiff(a, b, opts).changed;
}

module.exports = {
  createWinCapture,
  analyzePatchDiff,
  patchesDiffer,
  ...createWinCapture(),
};
