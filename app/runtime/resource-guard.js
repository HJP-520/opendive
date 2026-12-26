function createResourceGuard({
  idleMs = 30_000,
  rssSoftMb = 360,
  onTrim = () => {},
  memoryUsage = () => process.memoryUsage(),
  now = () => Date.now(),
} = {}) {
  let busy = false;
  let idleTimer = null;
  let trimCount = 0;
  let lastTrimAt = null;
  let lastReason = null;
  let trimmedWhileIdle = false;

  const currentRssMb = () => {
    try {
      const rss = memoryUsage()?.rss ?? 0;
      return Math.round((rss / (1024 * 1024)) * 10) / 10;
    } catch {
      return 0;
    }
  };

  const runTrim = (reason) => {
    const rssMb = currentRssMb();
    trimCount++;
    lastTrimAt = now();
    lastReason = reason;
    trimmedWhileIdle = true;
    try {
      onTrim({ reason, rssMb });
    } catch {}
    return { reason, rssMb };
  };

  const clearIdleTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = null;
  };

  const markBusy = () => {
    busy = true;
    trimmedWhileIdle = false;
    clearIdleTimer();
  };

  const markIdle = () => {
    busy = false;
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!busy && !trimmedWhileIdle) runTrim("idle");
    }, idleMs);
    idleTimer.unref?.();
  };

  const checkPressure = () => {
    if (busy) return null;
    const rssMb = currentRssMb();
    if (rssMb > rssSoftMb) return runTrim("memory_pressure");
    return null;
  };

  const dispose = () => {
    clearIdleTimer();
    busy = false;
  };

  return {
    markBusy,
    markIdle,
    checkPressure,
    stats: () => ({
      rssMb: currentRssMb(),
      trimCount,
      lastTrimAt,
      lastReason,
      busy,
    }),
    dispose,
  };
}

module.exports = { createResourceGuard };
