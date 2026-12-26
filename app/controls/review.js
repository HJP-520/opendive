const path = require("node:path");
const {
  BrowserWindow,
  ipcMain,
  globalShortcut,
  screen,
  nativeImage,
} = require("electron");
const { question } = require("./question");
const { onTop } = require("../visibility");

const clickPatch = { width: 240, height: 108 };
const edge = 2;
const few = 78;
const small = { width: 32, height: 16 };
const block = 8;

function around({ width, height }, { x, y }, patch) {
  const w = Math.min(patch.width, width),
    h = Math.min(patch.height, height);
  const at = (middle, length, most) =>
    Math.min(most - length, Math.max(0, Math.round(middle - length / 2)));
  return {
    x: at((x * width) / 1000, w, width),
    y: at((y * height) / 1000, h, height),
    width: w,
    height: h,
  };
}

function placeOf({ width, height }, step, area, marker) {
  if (area) {
    const rawLeft = Math.floor((area.x * width) / 1000),
      rawTop = Math.floor((area.y * height) / 1000);
    const rawRight = Math.ceil(((area.x + area.w) * width) / 1000),
      rawBottom = Math.ceil(((area.y + area.h) * height) / 1000);
    const left = Math.max(0, rawLeft - edge),
      top = Math.max(0, rawTop - edge);
    const right = Math.min(width, rawRight + edge),
      bottom = Math.min(height, rawBottom + edge);
    if (marker) {
      marker.left = Math.max(0, rawLeft - left);
      marker.top = Math.max(0, rawTop - top);
      marker.right = Math.max(0, right - rawRight);
      marker.bottom = Math.max(0, bottom - rawBottom);
    }
    return {
      x: left,
      y: top,
      width: right - left,
      height: bottom - top,
    };
  }
  return step.action.includes("click")
    ? around({ width, height }, step, clickPatch)
    : null;
}

const frameCache = new Map();
const FRAME_CACHE_LIMIT = 6;

const isCacheableFrame = (frame) =>
  typeof frame === "string" &&
  frame.startsWith("data:image/") &&
  frame.length > 256;

function touchCache(key, entry) {
  frameCache.delete(key);
  frameCache.set(key, entry);
  if (frameCache.size > FRAME_CACHE_LIMIT) {
    const oldest = frameCache.keys().next().value;
    frameCache.delete(oldest);
  }
  return entry;
}

// Store a pre-decoded NativeImage and optional raw BGRA bitmap so subsequent
// patchMatches() calls scan pixels in place without decoding or cropping.
function cacheDecodedImage(frame, image, bitmap = null) {
  if (!isCacheableFrame(frame) || !image || image.isEmpty?.()) return null;
  const size = image.getSize();
  if (!size?.width || !size?.height) return null;
  return touchCache(frame, {
    image,
    size,
    bitmap:
      bitmap && bitmap.length === size.width * size.height * 4 ? bitmap : null,
    u32: null,
  });
}

function clearFrameCache() {
  frameCache.clear();
}

function getCachedEntry(frame) {
  const cacheable = isCacheableFrame(frame);
  if (cacheable && frameCache.has(frame)) {
    return touchCache(frame, frameCache.get(frame));
  }
  const image = nativeImage.createFromDataURL(frame);
  const size = image.getSize();
  const entry = { image, size, bitmap: null, u32: null };
  if (cacheable && !image.isEmpty() && size.width && size.height) {
    touchCache(frame, entry);
  }
  return entry;
}

function getEntryBitmap(entry) {
  if (!entry) return null;
  if (!entry.bitmap && typeof entry.image?.toBitmap === "function") {
    const raw = entry.image.toBitmap();
    if (raw && raw.length === entry.size.width * entry.size.height * 4) {
      entry.bitmap = raw;
    } else {
      return raw;
    }
  }
  return entry.bitmap;
}

function getEntryU32(entry) {
  if (!entry) return null;
  if (entry.u32) return entry.u32;
  const buf = getEntryBitmap(entry);
  if (!buf || buf.byteOffset % 4 !== 0) return null;
  const pixels = entry.size.width * entry.size.height;
  if (buf.length < pixels * 4) return null;
  return (entry.u32 = new Uint32Array(buf.buffer, buf.byteOffset, pixels));
}

function decodeBitmap(frame) {
  const entry = getCachedEntry(frame);
  if (!entry?.image || entry.image.isEmpty?.()) return null;
  const bytes = getEntryBitmap(entry);
  if (!bytes || !entry.size.width || !entry.size.height) return null;
  return { width: entry.size.width, height: entry.size.height, bytes };
}

// Cache decoded NativeImages for real screen DataURLs so repeated pixel checks
// on the same frame avoid redundant Base64/JPEG decoding. Short test stubs
// bypass the cache cleanly.
function decodeImage(frame) {
  return getCachedEntry(frame).image;
}

// Compare the same patch of the proposed and current view. This catches a
// moving target even when the app offers no usable accessibility metadata.
function region(frame, step, marker, area) {
  const image = decodeImage(frame);
  const { width, height } = image.getSize();
  if (!width || !height) throw Error("Cannot check the current screen.");
  const place = placeOf({ width, height }, step, area, marker);
  if (!place) return image;
  if (marker && !area) {
    marker.x =
      Math.min(width - 1, Math.round((step.x * width) / 1000)) - place.x;
    marker.y =
      Math.min(height - 1, Math.round((step.y * height) / 1000)) - place.y;
  }
  return image.crop(place);
}

const apart = (a, b, i) =>
  Math.abs(a[i] - b[i]) +
  Math.abs(a[i + 1] - b[i + 1]) +
  Math.abs(a[i + 2] - b[i + 2]);
const differs = (a, b, i, threshold = 84) => apart(a, b, i) > threshold;

function inside(size, { x, y, w, h }) {
  const width = (w * size.width) / 1000,
    height = (h * size.height) / 1000;
  const trim = Math.min(width, height) * 0.15;
  return {
    x: (x * size.width) / 1000 + trim,
    y: (y * size.height) / 1000 + trim,
    width: width - 2 * trim,
    height: height - 2 * trim,
  };
}

// A game, a video or a lively page never stands still, so its picture can't stay
// the same. Returns null if the place came to rest, undefined if another frame
// is needed, or { itself, spot, rest } describing what can still be compared.
function movement(step, area, box) {
  let size, place, inSpot, limit, first, second;
  let rounds = 0,
    lively = 0,
    itself = false;
  const moved = new Set();
  const pixels = (frame) => {
    if (!frame) return null;
    const image = decodeImage(frame);
    const { width, height } = image.getSize();
    if (!width || !height) return null;
    if (!size) {
      size = { width, height };
      place = placeOf(size, step, area);
      if (!place) return null;
      const spot = box ? inside(size, box) : around(size, step, small);
      const right = spot.x + spot.width,
        bottom = spot.y + spot.height;
      inSpot = (i) => {
        const x = place.x + (i % place.width),
          y = place.y + Math.floor(i / place.width);
        return x >= spot.x && x < right && y >= spot.y && y < bottom;
      };
      let own = 0;
      for (let i = 0; i < place.width * place.height; i++) if (inSpot(i)) own++;
      if (!own) return null;
      limit = area ? few : Math.min(few, Math.ceil(own * 0.05));
    }
    if (!place || width !== size.width || height !== size.height) return null;
    return image.crop(place).toBitmap();
  };
  const blockOf = (i) =>
    Math.floor(i / place.width / block) * place.width +
    Math.floor((i % place.width) / block);
  const same = (old, now, counts, most) => {
    const [a, b] = [pixels(old), pixels(now)];
    if (!a || !b) return false;
    let different = 0;
    for (let i = 0; i < a.length / 4; i++)
      if (counts(i) && differs(a, b, i * 4) && ++different > most) return false;
    return true;
  };
  return (frame) => {
    const now = pixels(frame);
    if (!now) return null;
    if (!first || !second) {
      if (first) second = now;
      else first = now;
      return undefined;
    }
    let any = 0,
      all = 0,
      own = 0;
    for (let i = 0; i < now.length / 4; i++) {
      const gap = Math.max(
        apart(first, second, i * 4),
        apart(second, now, i * 4),
      );
      if (gap) any++;
      if (gap <= 8) continue;
      moved.add(blockOf(i));
      all++;
      if (inSpot(i)) own++;
    }
    first = now;
    second = null;
    rounds++;
    if (!any) return null;
    if (all > few) lively++;
    itself ||= own > limit;
    if (rounds - lively > 1) return null;
    if (lively < 3) return undefined;
    return {
      itself,
      spot: (old, now) => same(old, now, inSpot, limit),
      rest: (old, now) => same(old, now, (i) => !moved.has(blockOf(i)), few),
    };
  };
}

// Whether typing left something in this box. Ignores exterior padding and the
// exact 1 px border, and requires at least two changed rows per column (except
// for punctuation-only text) so 1 px bars and border animations don't pass.
function leftText(old, current, area, text) {
  if (!old || !current || old === current) return false;
  const step = { action: "type" };
  const thin = !/[\p{L}\p{N}]/u.test(text);
  if (thin && !patchMatches(old, current, step, area)) return true;
  const pad = {};
  let first,
    second,
    width,
    height,
    u32A = null,
    u32B = null,
    stride,
    ox = 0,
    oy = 0;
  if (isCacheableFrame(old) && isCacheableFrame(current)) {
    const entryA = getCachedEntry(old);
    const entryB = getCachedEntry(current);
    const sizeA = entryA.size;
    const sizeB = entryB.size;
    if (sizeA.width !== sizeB.width || sizeA.height !== sizeB.height)
      return false;
    first = getEntryBitmap(entryA);
    second = getEntryBitmap(entryB);
    const place = first && second ? placeOf(sizeA, step, area, pad) : null;
    if (
      place &&
      first.length === sizeA.width * sizeA.height * 4 &&
      second.length === first.length
    ) {
      u32A = getEntryU32(entryA);
      u32B = getEntryU32(entryB);
      width = place.width;
      height = place.height;
      stride = sizeA.width;
      ox = place.x;
      oy = place.y;
    }
  }
  if (!width || !height) {
    const a = region(old, step, pad, area),
      b = region(current, step, null, area);
    const sizeA = a.getSize(),
      other = b.getSize();
    if (sizeA.width !== other.width || sizeA.height !== other.height)
      return false;
    width = sizeA.width;
    height = sizeA.height;
    stride = width;
    first = a.toBitmap();
    second = b.toBitmap();
    u32A = null;
    u32B = null;
    ox = 0;
    oy = 0;
  }
  const letters = [...text.replace(/\s/g, "")].length;
  const wide = Math.max(
    letters <= 2 ? 2 : 4,
    Math.min(40, letters * 1.5, width / 2),
  );
  const minX = thin ? 0 : (pad.left || 0) + 1,
    maxX = thin ? width - 1 : width - (pad.right || 0) - 2,
    minY = thin ? 0 : (pad.top || 0) + 1,
    maxY = thin ? height - 1 : height - (pad.bottom || 0) - 2;
  if (minX > maxX || minY > maxY) return false;
  const firstRow = new Map();
  const columns = new Set();
  for (let y = minY; y <= maxY; y++) {
    const rowPx = (oy + y) * stride;
    for (let x = minX; x <= maxX; x++) {
      const px = rowPx + ox + x;
      if (u32A && u32B && u32A[px] === u32B[px]) continue;
      if (!differs(first, second, px * 4)) continue;
      if (columns.has(x)) continue;
      if (thin) {
        columns.add(x);
        if (columns.size >= wide) return true;
        continue;
      }
      const seen = firstRow.get(x);
      if (seen === undefined) firstRow.set(x, y);
      else if (seen !== y) {
        columns.add(x);
        if (columns.size >= wide) return true;
      }
    }
  }
  return false;
}
function patchMatches(old, current, step, options) {
  if (!old || !current) return false;
  if (old === current) return !decodeImage(old).isEmpty();
  const isArea =
    options &&
    typeof options === "object" &&
    Number.isFinite(options.x) &&
    Number.isFinite(options.y) &&
    Number.isFinite(options.w) &&
    Number.isFinite(options.h);
  const area = isArea ? options : null;
  const strict = isArea ? true : Boolean(options?.strict);
  if (isCacheableFrame(old) && isCacheableFrame(current)) {
    const entryA = getCachedEntry(old);
    const entryB = getCachedEntry(current);
    const size = entryA.size,
      other = entryB.size;
    if (!size.width || !size.height) return false;
    if (size.width !== other.width || size.height !== other.height)
      return false;
    if (!strict && !area && !step.action.includes("click")) return true;
    const first = getEntryBitmap(entryA),
      second = getEntryBitmap(entryB);
    if (
      first &&
      second &&
      first.length === size.width * size.height * 4 &&
      second.length === first.length
    ) {
      const place = placeOf(size, step, area) || {
        x: 0,
        y: 0,
        width: size.width,
        height: size.height,
      };
      if (!place.width || !place.height) return false;
      const pixels = place.width * place.height;
      const limit = strict
        ? Math.min(320, Math.max(area ? 78 : 0, Math.ceil(pixels * 0.003)))
        : Math.ceil(pixels * 0.025);
      const channelThreshold = strict ? 84 : 100;
      const u32A = getEntryU32(entryA);
      const u32B = getEntryU32(entryB);
      const stride = size.width * 4;
      const startX = place.x;
      const endX = place.x + place.width;
      const endY = place.y + place.height;
      let different = 0;
      let minX = endX,
        minY = endY,
        maxX = -1,
        maxY = -1;
      for (let y = place.y; y < endY; y++) {
        const rowPx = y * size.width;
        const row = y * stride;
        for (let x = startX; x < endX; x++) {
          if (u32A && u32B && u32A[rowPx + x] === u32B[rowPx + x]) continue;
          const i = row + x * 4;
          if (
            Math.abs(first[i] - second[i]) +
              Math.abs(first[i + 1] - second[i + 1]) +
              Math.abs(first[i + 2] - second[i + 2]) >
            channelThreshold
          ) {
            different++;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
            if (
              different > limit &&
              (maxX - minX + 1 > 4 || maxY - minY + 1 > 48)
            )
              return false;
          }
        }
      }
      return true;
    }
  }
  const a = region(old, step, null, area),
    b = region(current, step, null, area);
  const size = a.getSize(),
    other = b.getSize();
  if (!size.width || !size.height) return false;
  if (size.width !== other.width || size.height !== other.height) return false;
  // Typing and key chords already lock the active window/handle via OS checks;
  // full-screen pixel diffs break on live wallpapers (e.g. Wallpaper Engine).
  if (!strict && !area && !step.action.includes("click")) return true;
  const first = a.toBitmap(),
    second = b.toBitmap();
  if (!first.length || first.length !== second.length) return false;
  // Strict/area mode checks focused field or post-action feedback (0.3% / 84 diff,
  // with a 78-pixel floor for small text boxes); non-strict before/recheck tolerates
  // Acrylic shimmer and cursor blink over live wallpapers (2.5% / 100 diff).
  let different = 0;
  const pixels = first.length / 4;
  const limit = strict
    ? Math.min(320, Math.max(area ? 78 : 0, Math.ceil(pixels * 0.003)))
    : Math.ceil(pixels * 0.025);
  const channelThreshold = strict ? 84 : 100;
  for (let i = 0; i < first.length; i += 4) {
    if (
      Math.abs(first[i] - second[i]) +
        Math.abs(first[i + 1] - second[i + 1]) +
        Math.abs(first[i + 2] - second[i + 2]) >
        channelThreshold &&
      ++different > limit
    )
      return false;
  }
  return true;
}

let pending,
  counter = 0;
const shortcut = "CommandOrControl+Shift+Enter";
const width = 352;
const wait = 24000;
// A click that was already on its way shouldn't answer a new question.
const settle = 400;

function pictureOf(step, frame, item) {
  if (step.action.includes("click")) {
    const marker = {};
    const picture = region(frame, step, marker).toDataURL();
    // Ring the whole control when its size is known.
    if (item) {
      const size = decodeImage(frame).getSize();
      marker.w = (item.w * size.width) / 1000 || 0;
      marker.h = (item.h * size.height) / 1000 || 0;
    }
    return { picture, marker };
  }
  if (step.action !== "copy_region") return {};
  const image = region(frame, step),
    size = image.getSize();
  const picture = image
    .crop({
      x: Math.floor((size.width * step.x) / 1000),
      y: Math.floor((size.height * step.y) / 1000),
      width: Math.max(1, Math.floor((size.width * step.w) / 1000)),
      height: Math.max(1, Math.floor((size.height * step.h) / 1000)),
    })
    .resize(
      size.width * step.w > size.height * step.h
        ? { width: 320 }
        : { height: 180 },
    )
    .toDataURL();
  return { picture };
}

function approve(
  proposal,
  tr,
  {
    locale = "en",
    display,
    anchor,
    globalKeys = true,
    listen,
    onClick,
    onShortcut,
    onVisible,
    onEnd,
    onStop,
  } = {},
) {
  const { step, frame, signal } = proposal;
  if (signal.aborted || pending) return Promise.resolve(false);
  const mac = process.platform === "darwin";
  const keys = globalKeys ? (mac ? "⌘ ⇧ Return" : "Ctrl + Shift + Enter") : "";
  const words = question(proposal, tr, { voice: !!listen, keys });
  const { picture, marker } = pictureOf(step, frame, proposal.item);
  return new Promise((resolve) => {
    const { workArea } = display || screen.getPrimaryDisplay();
    const { x, y, height } = workArea;
    // Drop down from the bar, so the question looks like part of it.
    const center = anchor?.center ?? x + workArea.width / 2;
    const top = anchor?.top ?? y + 7;
    const panel = new BrowserWindow({
      focusable: false,
      frame: false,
      transparent: true,
      resizable: false,
      hasShadow: mac,
      show: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      width,
      height: 200,
      x: Math.round(
        Math.max(x, Math.min(center - width / 2, x + workArea.width - width)),
      ),
      y: Math.round(top),
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        // The hidden panel must decode the preview before it can be shown.
        backgroundThrottling: false,
        preload: path.join(__dirname, "review-preload.js"),
      },
    });
    let registered = false,
      ready = 0,
      read = false,
      turned,
      voice,
      timer = null,
      remainingMs = wait,
      timerStartedAt = performance.now(),
      hoverExtensionMs = 0,
      hoverStartedAt = 0;
    const startTimer = (ms) => {
      clearTimeout(timer);
      remainingMs = Math.max(100, ms);
      timerStartedAt = performance.now();
      timer = setTimeout(() => finish(false, "timeout"), remainingMs);
    };
    const onHover = (event, hovering) => {
      if (!trusted(event) || pending !== panel) return;
      if (hovering) {
        if (hoverStartedAt) return;
        const elapsed = performance.now() - timerStartedAt;
        remainingMs = Math.max(500, remainingMs - elapsed);
        clearTimeout(timer);
        timer = null;
        hoverStartedAt = performance.now();
        // Still auto-cancel if hovered unattended past the max +15s cap.
        const maxLeft = Math.max(500, 15_000 - hoverExtensionMs);
        timer = setTimeout(() => finish(false, "timeout"), maxLeft);
      } else {
        if (!hoverStartedAt) return;
        hoverExtensionMs += performance.now() - hoverStartedAt;
        hoverStartedAt = 0;
        startTimer(remainingMs);
      }
    };
    const trusted = (event) =>
      !panel.isDestroyed() &&
      event.sender === panel.webContents &&
      event.senderFrame === panel.webContents.mainFrame;
    const respond = (event, answer) => {
      if (!trusted(event)) return;
      onClick?.(answer === true);
      if (answer === "stop") {
        finish(false, "stop");
        onStop?.();
      } else if (answer !== true) finish(false, "no");
      else if (read && performance.now() - ready >= settle)
        finish(true, "allow");
    };
    const reached = (event) => {
      if (trusted(event)) read = true;
    };
    const painted = (event, size) => {
      if (!trusted(event) || ready || pending !== panel) return;
      const tall = Math.min(
        height - 24,
        Math.max(120, Number.isFinite(size) ? Math.ceil(size) : 200),
      );
      panel.setBounds({
        ...panel.getBounds(),
        width,
        height: tall,
        y: Math.round(Math.max(y, Math.min(top, y + height - tall))),
      });
      onVisible?.(true);
      panel.showInactive();
      ready = performance.now();
      if (!hoverStartedAt) startTimer(wait);
      registered =
        globalKeys &&
        globalShortcut.register(shortcut, () => {
          if (pending !== panel || signal.aborted) return;
          onShortcut?.();
          // In a long text the keys turn the page first. Keys that are held
          // down repeat, and that never allows what nobody has read.
          const now = performance.now();
          const repeats = now - turned < 1000;
          if (!read || repeats) turned = now;
          if (!read) panel.webContents.send("page");
          else if (!repeats) finish(true, "allow");
        });
      // Start after the question is on screen. Only a whole “Allow” counts,
      // and paying, deleting and running commands can’t be allowed this way.
      if (typeof listen === "function")
        voice = listen({
          words: { yes: words.yes, no: words.no },
          answer: (yes) => {
            if (pending !== panel) return;
            if (!yes) finish(false, "no");
            else if (words.spoken && read) finish(true, "allow");
          },
          level: (value) =>
            panel.isDestroyed() || panel.webContents.send("level", value),
        });
    };
    const finish = (answer = false, why = "gone") => {
      if (pending !== panel) return;
      pending = null;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      ipcMain.off("opensky:review", respond);
      ipcMain.off("opensky:painted", painted);
      ipcMain.off("opensky:read", reached);
      ipcMain.off("opensky:review-hover", onHover);
      if (registered) globalShortcut.unregister(shortcut);
      voice?.close();
      if (!panel.isDestroyed()) panel.destroy();
      if (ready) onVisible?.(false);
      const allowed = answer && !!ready && !signal.aborted;
      onEnd?.(allowed ? "allow" : why, words);
      resolve(allowed);
    };
    const cancel = () => finish(false);
    pending = panel;
    counter++;
    startTimer(wait);
    signal.addEventListener("abort", cancel, { once: true });
    ipcMain.on("opensky:review", respond);
    ipcMain.on("opensky:painted", painted);
    ipcMain.on("opensky:read", reached);
    ipcMain.on("opensky:review-hover", onHover);
    panel.webContents.once("preload-error", cancel);
    panel.on("closed", cancel);
    panel.webContents.once("render-process-gone", cancel);
    panel.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    panel.webContents.on("will-navigate", (e) => e.preventDefault());
    panel.setContentProtection(true);
    onTop(panel);
    panel.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    panel
      .loadFile(path.join(__dirname, "review.html"))
      .then(() => {
        if (pending !== panel) return;
        panel.webContents.send("proposal", {
          ...words,
          locale,
          picture,
          marker,
          platform: process.platform,
          waiting: tr("Waiting for you"),
          stop: tr("Stop"),
          timeoutMs: wait,
          scroll: keys
            ? tr("Scroll to the end first, or press {keys}", { keys })
            : tr("Scroll to the end first"),
        });
      })
      .catch(cancel);
  });
}
function diffRect(old, current, step = { action: "wait" }, options) {
  if (!old || !current || old === current)
    return { changed: false, caretOnly: false, changedPixels: 0, rect: null };
  if (!isCacheableFrame(old) || !isCacheableFrame(current))
    return { changed: true, caretOnly: false, changedPixels: 0, rect: null };
  const entryA = getCachedEntry(old);
  const entryB = getCachedEntry(current);
  const size = entryA.size;
  const other = entryB.size;
  if (
    !size.width ||
    !size.height ||
    size.width !== other.width ||
    size.height !== other.height
  )
    return { changed: true, caretOnly: false, changedPixels: 0, rect: null };
  const first = getEntryBitmap(entryA);
  const second = getEntryBitmap(entryB);
  if (!first || !second || first.length !== second.length)
    return { changed: true, caretOnly: false, changedPixels: 0, rect: null };
  const area =
    options &&
    typeof options === "object" &&
    Number.isFinite(options.x) &&
    Number.isFinite(options.y) &&
    Number.isFinite(options.w) &&
    Number.isFinite(options.h)
      ? options
      : null;
  const place = placeOf(size, step, area) || {
    x: 0,
    y: 0,
    width: size.width,
    height: size.height,
  };
  const u32A = getEntryU32(entryA);
  const u32B = getEntryU32(entryB);
  const threshold = 48;
  const stride = size.width * 4;
  let changedPixels = 0;
  let minX = size.width,
    minY = size.height,
    maxX = -1,
    maxY = -1;
  const endX = place.x + place.width;
  const endY = place.y + place.height;
  for (let y = place.y; y < endY; y++) {
    const rowPx = y * size.width;
    const row = y * stride;
    for (let x = place.x; x < endX; x++) {
      if (u32A && u32B && u32A[rowPx + x] === u32B[rowPx + x]) continue;
      const i = row + x * 4;
      if (
        Math.abs(first[i] - second[i]) +
          Math.abs(first[i + 1] - second[i + 1]) +
          Math.abs(first[i + 2] - second[i + 2]) >
        threshold
      ) {
        changedPixels++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (changedPixels === 0)
    return { changed: false, caretOnly: false, changedPixels: 0, rect: null };
  const pxW = maxX - minX + 1;
  const pxH = maxY - minY + 1;
  const caretOnly = pxW <= 4 && pxH <= 48;
  const rect = {
    x: Math.round((minX * 1000) / size.width),
    y: Math.round((minY * 1000) / size.height),
    w: Math.max(1, Math.round((pxW * 1000) / size.width)),
    h: Math.max(1, Math.round((pxH * 1000) / size.height)),
  };
  return { changed: !caretOnly, caretOnly, changedPixels, rect };
}
module.exports = {
  approve,
  decodeImage,
  decodeBitmap,
  cacheDecodedImage,
  clearFrameCache,
  patchMatches,
  diffRect,
  leftText,
  movement,
  reviewing: () => !!pending,
  reviewCount: () => counter,
};
