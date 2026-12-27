const fs = require("node:fs");
const path = require("node:path");

const MAX_APPS = 200;
const MAX_NOTES_PER_APP = 12;
const MAX_NOTE_CHARS = 200;
const MAX_APP_CHARS = 64;

const ALIAS_GROUPS = [
  ["calculator", "calculatorapp", "calc"],
  ["edge", "msedge", "microsoft edge"],
  ["chrome", "google chrome"],
  ["vscode", "code", "vs code", "visual studio code"],
  ["word", "winword", "microsoft word"],
  ["excel", "microsoft excel"],
  ["files", "explorer", "file explorer", "finder"],
  ["settings", "systemsettings", "system settings", "system preferences"],
  ["camera", "windowscamera", "photo booth"],
  ["teams", "ms-teams", "msteams", "microsoft teams"],
  ["qq", "qqnt", "tencent qq"],
  ["notepad", "textedit"],
  ["wechat", "weixin"],
];

function appLookupKeys(key) {
  const keys = new Set([key]);
  for (const group of ALIAS_GROUPS) {
    if (group.includes(key)) {
      for (const alias of group) keys.add(alias);
    }
  }
  if (key.endsWith("app") && key.length > 4) {
    keys.add(key.slice(0, -3));
  } else if (/^[a-z0-9_-]{3,}$/.test(key)) {
    keys.add(`${key}app`);
  }
  return [...keys];
}

const NOTE_MARKERS =
  /(?:`{3,}|~{3,})[a-z0-9_-]*|<\|[^|<>]*\|>|<\/?\s*(?:system|user|assistant|developer|instructions?|tool)\b[^>]*>|\[\/?INST\]|<<\s*\/?\s*SYS\s*>>|^[#>\t ]+|[-=_*]{3,}/gim;
const SECRET_PATTERN =
  /\b(?:sk-|oc_sk_|gh[pousr]_|xox[baprs]-)|\b(?:bearer|password|passcode|secret|token|api[ _-]?key)\b|:\/\//i;

function normalizeApp(name) {
  if (typeof name !== "string") throw Error("Invalid app name.");
  const cleaned = name
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .trim()
    .replace(/\.(?:exe|app)$/i, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
  if (!cleaned || cleaned.length > MAX_APP_CHARS)
    throw Error("Invalid app name.");
  return cleaned;
}

function sanitizeNote(text) {
  if (typeof text !== "string") throw Error("Note text is required.");
  let out = text
    .replace(/\r\n?/g, "\n")
    .replace(/(?!\n)[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/[ \t]+/g, " ")
    .trim();
  while (true) {
    const next = out
      .replace(NOTE_MARKERS, " ")
      .replace(/[ \t]+/g, " ")
      .trim();
    if (next === out) break;
    out = next;
  }
  out = out.replace(/\s+/g, " ").trim();
  if (!out) throw Error("Note text is empty.");
  if (out.length > MAX_NOTE_CHARS)
    throw Error(`Note must be at most ${MAX_NOTE_CHARS} characters.`);
  if (SECRET_PATTERN.test(out))
    throw Error("Keep secrets, URLs, and tokens out of app notes.");
  return out;
}

function createAppNotes(userDataDir) {
  const file = path.join(userDataDir, "app-notes.json");
  let cache = null;

  function load() {
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      cache = { mtimeMs: -1, size: -1, data: {} };
      return {};
    }
    if (cache && cache.mtimeMs === stat.mtimeMs && cache.size === stat.size) {
      return { ...cache.data };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      const data =
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? parsed
          : {};
      cache = { mtimeMs: stat.mtimeMs, size: stat.size, data };
      return { ...data };
    } catch {
      cache = { mtimeMs: stat.mtimeMs, size: stat.size, data: {} };
      return {};
    }
  }

  function save(data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmp, file);
    try {
      const stat = fs.statSync(file);
      cache = { mtimeMs: stat.mtimeMs, size: stat.size, data: { ...data } };
    } catch {
      cache = null;
    }
  }

  function list(app) {
    const data = load();
    if (app != null && String(app).trim() !== "") {
      const key = normalizeApp(app);
      return Array.isArray(data[key]) ? [...data[key]] : [];
    }
    const copy = {};
    for (const [k, v] of Object.entries(data)) {
      if (Array.isArray(v) && v.length) copy[k] = [...v];
    }
    return copy;
  }

  function get(app) {
    if (typeof app !== "string" || !app.trim()) return [];
    let key;
    try {
      key = normalizeApp(app);
    } catch {
      return [];
    }
    const data = load();
    const out = [];
    const seen = new Set();
    for (const candidate of appLookupKeys(key)) {
      const list = Array.isArray(data[candidate]) ? data[candidate] : [];
      for (const note of list) {
        if (typeof note !== "string") continue;
        const lower = note.toLowerCase();
        if (seen.has(lower)) continue;
        seen.add(lower);
        out.push(note);
        if (out.length >= MAX_NOTES_PER_APP) return out;
      }
    }
    return out;
  }

  function add(app, note) {
    const key = normalizeApp(app);
    const cleaned = sanitizeNote(note);
    const data = load();
    if (!Object.hasOwn(data, key) && Object.keys(data).length >= MAX_APPS)
      throw Error(`Cannot store notes for more than ${MAX_APPS} apps.`);
    const existing = Array.isArray(data[key]) ? [...data[key]] : [];
    const lower = cleaned.toLowerCase();
    const filtered = existing.filter((item) => item.toLowerCase() !== lower);
    if (filtered.length >= MAX_NOTES_PER_APP)
      throw Error(`At most ${MAX_NOTES_PER_APP} notes per app.`);
    filtered.push(cleaned);
    data[key] = filtered;
    save(data);
    return [...filtered];
  }

  function remove(app, index) {
    const key = normalizeApp(app);
    if (!Number.isInteger(index) || index < 1)
      throw Error("Note index must be a positive integer.");
    const data = load();
    const existing = Array.isArray(data[key]) ? [...data[key]] : [];
    if (index > existing.length) throw Error("Note index out of range.");
    existing.splice(index - 1, 1);
    if (existing.length) data[key] = existing;
    else delete data[key];
    save(data);
    return [...existing];
  }

  function clear(app) {
    const key = normalizeApp(app);
    const data = load();
    delete data[key];
    save(data);
    return [];
  }

  return { file, list, get, add, remove, clear };
}

function isNoteCommand(input) {
  if (typeof input !== "string") return false;
  const trimmed = input.trim();
  return (
    /^(?:list\s+notes|(?:add\s+)?note\s+for|remember\s+for|delete\s+note|clear\s+notes)\b/i.test(
      trimmed,
    ) || /^(?:查看(?:应用)?备注|记住\s|清空备注)/.test(trimmed)
  );
}

function handleNoteCommand(store, input) {
  const trimmed = input.trim();

  let m = /^(?:list\s+notes(?:\s+for\s+(.+))?)$/i.exec(trimmed);
  if (!m) m = /^(?:查看(?:应用)?备注(?:\s+(.+))?)$/.exec(trimmed);
  if (m) {
    const app = m[1]?.trim();
    const result = store.list(app || undefined);
    if (app) {
      return result.length
        ? `${normalizeApp(app)}: ${result.map((n, i) => `${i + 1}. ${n}`).join(" | ")}`
        : `No notes for ${normalizeApp(app)}.`;
    }
    const entries = Object.entries(result);
    return entries.length
      ? entries.map(([k, v]) => `${k}: ${v.join("; ")}`).join("\n")
      : "No saved app notes.";
  }

  m =
    /^(?:(?:add\s+)?note\s+for|remember\s+for)\s+([^:]+?)\s*:\s*(.+)$/i.exec(
      trimmed,
    ) || /^记住\s+([^:：]+?)\s*[:：]\s*(.+)$/.exec(trimmed);
  if (m) {
    const notes = store.add(m[1], m[2]);
    return `Saved note for ${normalizeApp(m[1])} (${notes.length}).`;
  }

  m = /^delete\s+note\s+(\d+)\s+for\s+(.+)$/i.exec(trimmed);
  if (m) {
    const notes = store.remove(m[2], Number(m[1]));
    return `Removed note ${m[1]} for ${normalizeApp(m[2])} (${notes.length} remaining).`;
  }

  m =
    /^clear\s+notes\s+for\s+(.+)$/i.exec(trimmed) ||
    /^清空备注\s+(.+)$/.exec(trimmed);
  if (m) {
    store.clear(m[1]);
    return `Cleared notes for ${normalizeApp(m[1])}.`;
  }

  throw Error(
    "Use 'add note for <app>: <text>', 'list notes [for <app>]', 'delete note <n> for <app>', or 'clear notes for <app>'.",
  );
}

module.exports = {
  createAppNotes,
  normalizeApp,
  appLookupKeys,
  sanitizeNote,
  isNoteCommand,
  handleNoteCommand,
};
