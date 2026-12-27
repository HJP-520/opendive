// OS-Copilot inspired reusable desktop playbook library.
// Stores parameterized, secret-free, validated action sequences with Laplace
// confidence scoring and recency decay. Always preserves Guard review rules.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { normalizeApp, appLookupKeys } = require("../app-notes");
const { validate, maxSteps } = require("../commands");

const MAX_PLAYBOOKS = 64;
const MAX_STEPS = maxSteps;
const MAX_TITLE_CHARS = 96;
const MAX_DESC_CHARS = 200;
const MAX_TAG_CHARS = 32;
const MAX_TAGS = 8;
const MAX_PARAM_CHARS = 500;
const PLACEHOLDER_RE = /^\{\{([a-z][a-z0-9_]{0,31})\}\}$/i;
const INLINE_BRACE_RE = /[{}]/;
const INJECTION_RE =
  /(?:`{3,}|~{3,})[a-z0-9_-]*|<\|[^|<>]*\|>|<\/?\s*(?:system|user|assistant|developer|instructions?|tool)\b[^>]*>|\[\/?INST\]|<<\s*\/?\s*SYS\s*>>|[-=_*]{3,}/i;
const SECRET_RE =
  /\b(?:sk-|oc_sk_|gh[pousr]_|xox[baprs]-)|\b(?:bearer|password|passcode|secret|token|api[ _-]?key)\b|:\/\//i;

function sanitizeField(value, fieldName, maxLen, { allowEmpty = false } = {}) {
  if (value === undefined || value === null) {
    if (allowEmpty) return "";
    throw Error(`${fieldName} is required.`);
  }
  if (typeof value !== "string") {
    throw Error(`${fieldName} must be a string.`);
  }
  const cleaned = value
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) {
    if (allowEmpty) return "";
    throw Error(`${fieldName} must not be empty.`);
  }
  if (cleaned.length > maxLen) {
    throw Error(`${fieldName} must be at most ${maxLen} characters.`);
  }
  if (INJECTION_RE.test(cleaned)) {
    throw Error(`${fieldName} contains disallowed markup.`);
  }
  if (SECRET_RE.test(cleaned)) {
    throw Error(`Keep secrets, URLs, and tokens out of ${fieldName}.`);
  }
  return cleaned;
}

function sanitizeTags(rawTags) {
  if (rawTags === undefined || rawTags === null) return [];
  if (!Array.isArray(rawTags)) throw Error("tags must be an array.");
  const seen = new Set();
  const out = [];
  for (const tag of rawTags) {
    const clean = sanitizeField(tag, "tag", MAX_TAG_CHARS).toLowerCase();
    if (seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

function validateAndExtractSteps(rawSteps) {
  if (
    !Array.isArray(rawSteps) ||
    rawSteps.length < 1 ||
    rawSteps.length > MAX_STEPS
  ) {
    throw Error(`Expected 1–${MAX_STEPS} playbook steps.`);
  }
  const params = [];
  const paramSet = new Set();
  const storedSteps = [];
  const probeSteps = [];

  for (const raw of rawSteps) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw Error("Each playbook step must be an object.");
    }
    const step = { ...raw };
    const probe = { ...raw };
    if (typeof step.text === "string") {
      const m = PLACEHOLDER_RE.exec(step.text.trim());
      if (m) {
        if (step.action !== "type") {
          throw Error(
            "Parameter placeholders are only allowed on type action text.",
          );
        }
        const key = m[1].toLowerCase();
        const canonical = `{{${key}}}`;
        step.text = canonical;
        probe.text = "placeholder";
        if (!paramSet.has(key)) {
          paramSet.add(key);
          params.push(key);
        }
      } else if (INLINE_BRACE_RE.test(step.text)) {
        throw Error("Use a standalone placeholder such as {{query}}.");
      } else if (step.action === "type") {
        sanitizeField(step.text, "step text", MAX_PARAM_CHARS);
      }
    }
    storedSteps.push(step);
    probeSteps.push(probe);
  }

  // Strictly validate action schema, effects, coordinates, chords, and apps.
  validate(probeSteps, { requireEffect: true });
  const normalizedSteps = storedSteps.map((st, idx) => {
    const out = { ...probeSteps[idx] };
    if (st.action === "type" && PLACEHOLDER_RE.test(st.text || "")) {
      out.text = st.text;
    }
    return out;
  });
  const requiresReview = normalizedSteps.some((s) => s.effect !== "none");
  return { steps: normalizedSteps, params, requiresReview };
}

function confidence(entry, nowMs = Date.now()) {
  const ok = Number.isFinite(entry?.successCount)
    ? Math.max(0, entry.successCount)
    : 0;
  const fail = Number.isFinite(entry?.failCount)
    ? Math.max(0, entry.failCount)
    : 0;
  const laplace = (ok + 1) / (ok + fail + 2);
  const lastMs = Number.isFinite(entry?.lastUsedAt)
    ? entry.lastUsedAt
    : Number.isFinite(entry?.createdAt)
      ? entry.createdAt
      : nowMs;
  const ageDays = Math.max(0, (nowMs - lastMs) / 86_400_000);
  const recency = 0.7 + 0.3 * Math.exp(-ageDays / 90);
  return Math.round(laplace * recency * 1000) / 1000;
}

function tokenize(text) {
  if (typeof text !== "string") return [];
  return text
    .toLowerCase()
    .split(/[\s,.;:!?/\\()[\]{}"'，。；：！？（）【】]+/)
    .filter((t) => t.length >= 2);
}

function cloneEntry(entry, nowMs = Date.now()) {
  return {
    ...entry,
    tags: [...(entry.tags || [])],
    params: [...(entry.params || [])],
    steps: (entry.steps || []).map((s) => ({ ...s })),
    confidence: confidence(entry, nowMs),
  };
}

function createPlaybookLibrary(userDataDir, { now = () => Date.now() } = {}) {
  const file = userDataDir ? path.join(userDataDir, "playbooks.json") : "";
  let cache = null;
  let memoryStore = [];

  function load() {
    if (!file) return memoryStore.map((e) => ({ ...e }));
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      cache = { mtimeMs: -1, size: -1, items: [] };
      return [];
    }
    if (cache && cache.mtimeMs === stat.mtimeMs && cache.size === stat.size) {
      return cache.items.map((e) => ({ ...e }));
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      const items = Array.isArray(parsed)
        ? parsed.filter((e) => e && typeof e === "object" && e.id && e.app)
        : [];
      cache = { mtimeMs: stat.mtimeMs, size: stat.size, items };
      return items.map((e) => ({ ...e }));
    } catch {
      cache = { mtimeMs: stat.mtimeMs, size: stat.size, items: [] };
      return [];
    }
  }

  function persist(items) {
    if (!file) {
      memoryStore = items.map((e) => ({ ...e }));
      return;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(items, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmp, file);
    try {
      const stat = fs.statSync(file);
      cache = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        items: items.map((e) => ({ ...e })),
      };
    } catch {
      cache = null;
    }
  }

  function save({ id = null, app, title, description = "", tags = [], steps }) {
    const normApp = normalizeApp(app);
    const cleanTitle = sanitizeField(title, "title", MAX_TITLE_CHARS);
    const cleanDesc = sanitizeField(
      description,
      "description",
      MAX_DESC_CHARS,
      {
        allowEmpty: true,
      },
    );
    const cleanTags = sanitizeTags(tags);
    const compiled = validateAndExtractSteps(steps);
    const ts = now();
    const items = load();

    const targetIdx = id
      ? items.findIndex((e) => e.id === id)
      : items.findIndex(
          (e) =>
            e.app === normApp &&
            e.title.toLowerCase() === cleanTitle.toLowerCase(),
        );

    if (targetIdx >= 0) {
      const prev = items[targetIdx];
      const updated = {
        ...prev,
        app: normApp,
        title: cleanTitle,
        description: cleanDesc,
        tags: cleanTags,
        steps: compiled.steps,
        params: compiled.params,
        requiresReview: compiled.requiresReview,
        updatedAt: ts,
      };
      items[targetIdx] = updated;
      persist(items);
      return cloneEntry(updated, ts);
    }

    if (items.length >= MAX_PLAYBOOKS) {
      items.sort((a, b) => confidence(a, ts) - confidence(b, ts));
      items.shift();
    }
    const entry = {
      id:
        typeof id === "string" && id.trim()
          ? id.trim()
          : crypto.randomBytes(6).toString("hex"),
      app: normApp,
      title: cleanTitle,
      description: cleanDesc,
      tags: cleanTags,
      steps: compiled.steps,
      params: compiled.params,
      requiresReview: compiled.requiresReview,
      successCount: 0,
      failCount: 0,
      createdAt: ts,
      updatedAt: ts,
      lastUsedAt: ts,
    };
    items.push(entry);
    persist(items);
    return cloneEntry(entry, ts);
  }

  function list(app) {
    const ts = now();
    let items = load();
    if (app != null && String(app).trim() !== "") {
      let keys;
      try {
        keys = new Set(appLookupKeys(normalizeApp(app)));
      } catch {
        return [];
      }
      items = items.filter((e) => keys.has(e.app));
    }
    return items
      .map((e) => cloneEntry(e, ts))
      .sort((a, b) => b.confidence - a.confidence || b.updatedAt - a.updatedAt);
  }

  function get(id) {
    if (typeof id !== "string" || !id.trim()) return null;
    const found = load().find((e) => e.id === id.trim());
    return found ? cloneEntry(found, now()) : null;
  }

  function remove(id) {
    if (typeof id !== "string" || !id.trim()) return false;
    const items = load();
    const next = items.filter((e) => e.id !== id.trim());
    if (next.length === items.length) return false;
    persist(next);
    return true;
  }

  function recordOutcome(id, { ok } = {}) {
    if (typeof id !== "string" || !id.trim()) {
      throw Error("Playbook id is required.");
    }
    const ts = now();
    const items = load();
    const idx = items.findIndex((e) => e.id === id.trim());
    if (idx < 0) return null;
    const prev = items[idx];
    const updated = {
      ...prev,
      successCount: (prev.successCount || 0) + (ok ? 1 : 0),
      failCount: (prev.failCount || 0) + (ok ? 0 : 1),
      lastUsedAt: ts,
      updatedAt: ts,
    };
    items[idx] = updated;
    persist(items);
    return cloneEntry(updated, ts);
  }

  function bind(id, params = {}) {
    const entry = get(id);
    if (!entry) throw Error("Playbook not found.");
    if (!params || typeof params !== "object" || Array.isArray(params)) {
      throw Error("Playbook params must be an object.");
    }
    const bound = entry.steps.map((st) => {
      const next = { ...st };
      if (next.action === "type" && typeof next.text === "string") {
        const m = PLACEHOLDER_RE.exec(next.text);
        if (m) {
          const key = m[1].toLowerCase();
          if (
            !Object.hasOwn(params, key) ||
            typeof params[key] !== "string" ||
            !params[key].trim() ||
            params[key].length > MAX_PARAM_CHARS
          ) {
            throw Error(`Missing or invalid playbook parameter: ${key}`);
          }
          next.text = params[key];
        }
      }
      return next;
    });
    validate(bound, { requireEffect: true });
    return {
      playbookId: entry.id,
      title: entry.title,
      app: entry.app,
      requiresReview: entry.requiresReview,
      steps: bound,
    };
  }

  function match(app, query = "", { minConfidence = 0.5, limit = 5 } = {}) {
    const candidates = list(app).filter((e) => e.confidence >= minConfidence);
    const qTokens = tokenize(query);
    if (!qTokens.length) return candidates.slice(0, limit);
    const scored = [];
    for (const entry of candidates) {
      const hay = new Set(
        tokenize(
          [entry.title, entry.description, ...(entry.tags || [])].join(" "),
        ),
      );
      let hits = 0;
      for (const tok of qTokens) {
        if (hay.has(tok)) hits++;
      }
      if (hits > 0) {
        scored.push({
          ...entry,
          score:
            Math.round((hits / qTokens.length) * entry.confidence * 1000) /
            1000,
        });
      }
    }
    return scored
      .sort((a, b) => b.score - a.score || b.confidence - a.confidence)
      .slice(0, limit);
  }

  function formatForPrompt(app, { limit = 4, maxChars = 600 } = {}) {
    const items = list(app).slice(0, Math.max(1, limit));
    if (!items.length) return "";
    const lines = [];
    let total = 0;
    for (const e of items) {
      const tagStr = e.params.length ? ` (${e.params.join(", ")})` : "";
      const rev = e.requiresReview ? " [review]" : "";
      const line = `- [${e.id}] ${e.title}${tagStr}${rev} (conf ${e.confidence.toFixed(2)})`;
      if (total + line.length + 1 > maxChars) break;
      lines.push(line);
      total += line.length + 1;
    }
    return lines.join("\n");
  }

  function stats() {
    const ts = now();
    const items = load();
    const apps = new Set(items.map((e) => e.app));
    const verifiedCount = items.filter((e) => confidence(e, ts) >= 0.65).length;
    return {
      total: items.length,
      apps: apps.size,
      verifiedCount,
    };
  }

  return {
    save,
    list,
    get,
    remove,
    recordOutcome,
    bind,
    match,
    formatForPrompt,
    stats,
  };
}

module.exports = {
  createPlaybookLibrary,
  confidence,
  MAX_PLAYBOOKS,
  MAX_STEPS,
};
