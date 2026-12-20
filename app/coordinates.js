function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function normalizedToDip(nx, ny, bounds) {
  if (
    !Number.isFinite(nx) ||
    !Number.isFinite(ny) ||
    !bounds ||
    !(bounds.width > 0) ||
    !(bounds.height > 0)
  ) {
    return null;
  }
  const cx = clamp(nx, 0, 1000);
  const cy = clamp(ny, 0, 1000);
  return {
    x:
      bounds.x +
      Math.min(bounds.width - 1, Math.round((cx * bounds.width) / 1000)),
    y:
      bounds.y +
      Math.min(bounds.height - 1, Math.round((cy * bounds.height) / 1000)),
  };
}

function displayPixels(screen, driver, display) {
  const estimate = screen.dipToScreenRect(null, display.bounds);
  if (!driver?.monitorPixels) return estimate;
  const physical = driver.monitorPixels(estimate);
  const tolerance = Math.ceil(display.scaleFactor || 1) + 1;
  if (
    !physical ||
    !["x", "y", "width", "height"].every(
      (key) =>
        Number.isSafeInteger(physical[key]) &&
        Math.abs(physical[key] - estimate[key]) <= tolerance,
    ) ||
    physical.width <= 0 ||
    physical.height <= 0
  )
    throw Error("Display changed. Ask again.");
  return physical;
}

function gridPixel(bounds, { x, y }) {
  if (![x, y].every((v) => Number.isFinite(v) && v >= 0 && v <= 1000))
    throw Error("Invalid position");
  const axis = (origin, extent, value) =>
    origin + Math.min(extent - 1, Math.round((extent * value) / 1000));
  return {
    x: axis(bounds.x, bounds.width, x),
    y: axis(bounds.y, bounds.height, y),
  };
}

function normalizedToPoint(
  nx,
  ny,
  {
    bounds,
    physicalBounds = null,
    scaleFactor = 1,
    dipToScreenPoint = null,
    useDip = false,
  } = {},
) {
  const dip = normalizedToDip(nx, ny, bounds);
  if (!dip) return null;
  let screenPoint;
  if (useDip) {
    screenPoint = { ...dip };
  } else if (
    physicalBounds &&
    physicalBounds.width > 0 &&
    physicalBounds.height > 0
  ) {
    screenPoint = gridPixel(physicalBounds, {
      x: clamp(nx, 0, 1000),
      y: clamp(ny, 0, 1000),
    });
  } else if (typeof dipToScreenPoint === "function") {
    screenPoint = dipToScreenPoint(dip);
  } else {
    screenPoint = {
      x: Math.round(dip.x * scaleFactor),
      y: Math.round(dip.y * scaleFactor),
    };
  }
  return {
    normalized: { x: nx, y: ny },
    dip,
    screen: screenPoint,
  };
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function roiToNormalized(u, v, region) {
  if (
    !Number.isFinite(u) ||
    !Number.isFinite(v) ||
    !region ||
    !Number.isFinite(region.x) ||
    !Number.isFinite(region.y) ||
    !(region.w > 0) ||
    !(region.h > 0)
  ) {
    return null;
  }
  const cu = clamp(u, 0, 1000);
  const cv = clamp(v, 0, 1000);
  return {
    x: clamp(round2(region.x + (cu * region.w) / 1000), 0, 1000),
    y: clamp(round2(region.y + (cv * region.h) / 1000), 0, 1000),
  };
}

function expandRegion(region, { padding = 0.25 } = {}) {
  if (
    !region ||
    !Number.isFinite(region.x) ||
    !Number.isFinite(region.y) ||
    !(region.w > 0) ||
    !(region.h > 0)
  ) {
    return null;
  }
  const pad = Math.max(0, Number.isFinite(padding) ? padding : 0);
  const padX = region.w * pad;
  const padY = region.h * pad;
  const x1 = clamp(region.x - padX, 0, 1000);
  const y1 = clamp(region.y - padY, 0, 1000);
  const x2 = clamp(region.x + region.w + padX, 0, 1000);
  const y2 = clamp(region.y + region.h + padY, 0, 1000);
  return {
    x: round2(x1),
    y: round2(y1),
    w: round2(Math.max(0, x2 - x1)),
    h: round2(Math.max(0, y2 - y1)),
  };
}

function normalizedToCropPixels(
  region,
  widthPx,
  heightPx,
  { maxSide = 0 } = {},
) {
  if (
    !region ||
    !(widthPx > 0) ||
    !(heightPx > 0) ||
    !Number.isFinite(region.x) ||
    !Number.isFinite(region.y) ||
    !(region.w > 0) ||
    !(region.h > 0)
  ) {
    return null;
  }
  const x = clamp(Math.floor((region.x * widthPx) / 1000), 0, widthPx - 1);
  const y = clamp(Math.floor((region.y * heightPx) / 1000), 0, heightPx - 1);
  const rawW = Math.max(1, Math.round((region.w * widthPx) / 1000));
  const rawH = Math.max(1, Math.round((region.h * heightPx) / 1000));
  const width = Math.min(rawW, widthPx - x);
  const height = Math.min(rawH, heightPx - y);
  const longest = Math.max(width, height);
  const effectiveScale =
    maxSide > 0 && longest > maxSide ? maxSide / longest : 1;
  return {
    x,
    y,
    width,
    height,
    effectiveScale,
    outWidth: Math.max(1, Math.round(width * effectiveScale)),
    outHeight: Math.max(1, Math.round(height * effectiveScale)),
  };
}

module.exports = {
  clamp,
  displayPixels,
  gridPixel,
  normalizedToDip,
  normalizedToPoint,
  roiToNormalized,
  expandRegion,
  normalizedToCropPixels,
};
