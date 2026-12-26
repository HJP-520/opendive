function createSessionBus({ maxHistory = 50, now = () => Date.now() } = {}) {
  const listeners = new Map();
  const history = [];

  const on = (type, fn) => {
    if (typeof type !== "string" || typeof fn !== "function") {
      throw Error("Invalid session bus listener.");
    }
    let set = listeners.get(type);
    if (!set) {
      set = new Set();
      listeners.set(type, set);
    }
    set.add(fn);
    return () => {
      set.delete(fn);
      if (set.size === 0) listeners.delete(type);
    };
  };

  const emit = (type, payload = {}) => {
    const event = { type, at: now(), payload };
    history.push(event);
    if (history.length > maxHistory) {
      history.splice(0, history.length - maxHistory);
    }
    for (const key of [type, "*"]) {
      const set = listeners.get(key);
      if (!set) continue;
      for (const fn of [...set]) {
        try {
          fn(event);
        } catch {}
      }
    }
    return event;
  };

  const recent = (limit = 10) => {
    const n = Math.max(0, Math.min(history.length, Math.floor(limit)));
    return n === 0 ? [] : history.slice(history.length - n);
  };

  const clear = () => {
    history.length = 0;
  };

  return {
    on,
    emit,
    recent,
    clear,
    stats: () => ({
      listeners: [...listeners.values()].reduce((sum, s) => sum + s.size, 0),
      historySize: history.length,
    }),
  };
}

module.exports = { createSessionBus };
