// Each phrase maps to one action. Keep unrecognized clauses intact for the model.
const browserNames = new Set([
  "chrome",
  "msedge",
  "edge",
  "arc",
  "orion",
  "zen",
  "zen browser",
  "duckduckgo",
  "librewolf",
  "tor browser",
  "mullvad browser",
  "waterfox",
  "floorp",
  "vivaldi",
  "sigmaos",
  "dia",
  "comet",
  "thorium",
  "yandex",
  "whale",
  "naver whale",
  "epiphany",
  "gnome web",
  "konqueror",
  "browser",
]);
const browserFamily =
  /^(?:google chrome|chromium|microsoft edge|mozilla firefox|firefox|safari|brave(?: browser)?|opera)(?:\s.*)?$/;
function isBrowserApp(appName) {
  if (typeof appName !== "string" || !appName.trim()) return true;
  const name = appName
    .trim()
    .toLowerCase()
    .replace(/\.exe$|\.app$/i, "")
    .trim();
  return browserNames.has(name) || browserFamily.test(name);
}

const browserKeys = {
  "new tab": "primary+t",
  "open a new tab": "primary+t",
  "open new tab": "primary+t",
  "next tab": "ctrl+tab",
  "previous tab": "ctrl+shift+tab",
  "last tab": "primary+9",
  "reopen closed tab": "primary+shift+t",
  "reopen the last tab": "primary+shift+t",
  "address bar": "primary+l",
  "select the address bar": "primary+l",
  "focus the address bar": "primary+l",
  "find on page": "primary+f",
  "find on this page": "primary+f",
  reload: "primary+r",
  "reload page": "primary+r",
  "reload this page": "primary+r",
  "reload the page": "primary+r",
  refresh: "primary+r",
  "refresh page": "primary+r",
  "refresh this page": "primary+r",
  "refresh the page": "primary+r",
};
const keys = {
  "zoom in": "primary+=",
  "zoom out": "primary+-",
  "reset zoom": "primary+0",
  "actual size": "primary+0",
  "page down": "pagedown",
  "page up": "pageup",
  undo: "primary+z",
  "undo that": "primary+z",
  "undo it": "primary+z",
  "select all": "primary+a",
  "copy selection": "primary+c",
  "copy the selection": "primary+c",
  "copy selected text": "primary+c",
  "bold the selection": "primary+b",
  "bold selected text": "primary+b",
  "italicize the selection": "primary+i",
  "italicize selected text": "primary+i",
  "underline the selection": "primary+u",
  "underline selected text": "primary+u",
};
const browserNavigation = {
  "go back": ["primary+[", "alt+left"],
  "go forward": ["primary+]", "alt+right"],
};
const navigation = {
  "switch apps": ["primary+tab", "alt+tab"],
  "scroll to the top": ["primary+up", "ctrl+home"],
  "scroll to the bottom": ["primary+down", "ctrl+end"],
  "start of line": ["primary+left", "home"],
  "end of line": ["primary+right", "end"],
  "select to the start of the line": ["primary+shift+left", "shift+home"],
  "select to the end of the line": ["primary+shift+right", "shift+end"],
  "select previous word": ["alt+shift+left", "ctrl+shift+left"],
  "select next word": ["alt+shift+right", "ctrl+shift+right"],
};
const press = (text) => ({ action: "press", text });
const pageCounts = { a: 1, one: 1, two: 2, three: 3, 1: 1, 2: 2, 3: 3 };
function shortcut(text, platform, activeApp) {
  const browser = isBrowserApp(activeApp);
  if (Object.hasOwn(navigation, text))
    return press(navigation[text][platform === "darwin" ? 0 : 1]);
  if (browser && Object.hasOwn(browserNavigation, text))
    return press(browserNavigation[text][platform === "darwin" ? 0 : 1]);
  if (Object.hasOwn(keys, text)) return press(keys[text]);
  if (browser && Object.hasOwn(browserKeys, text))
    return press(browserKeys[text]);
  const relative =
    /^(?:go|switch) to (?:the )?((?:next|previous|last) tab)$/.exec(text);
  if (relative && browser) return press(browserKeys[relative[1]]);
  const tab = /^(?:go to |switch to )?tab ([1-9])$/.exec(text);
  if (tab && browser) return press("primary+" + tab[1]);
  const arrow = /^press (?:the )?(left|right|up|down) arrow(?: key)?$/.exec(
    text,
  );
  if (arrow) return press(arrow[1]);
  const pageScroll =
    /^(?:scroll|go|move) (up|down) (?:by )?(?:(half) (?:a |of a )?|(a|one|two|three|[1-3]) (?:full |whole )?)pages?$/.exec(
      text,
    );
  if (pageScroll) {
    const [, direction, half, count] = pageScroll;
    const dy = half ? 425 : (pageCounts[count] || 1) * 850;
    return { action: "scroll", dy: direction === "up" ? -dy : dy };
  }
  if (/^(?:another|one more) (?:full )?page$/.test(text))
    return { action: "scroll", dy: 850 };
  const scroll =
    /^scroll (up|down)(?: (a (?:little(?: bit)?|bit)(?: more)?|more|again|\d+))?$/.exec(
      text,
    );
  if (scroll) {
    const [, direction, amount] = scroll;
    const dy = amount?.startsWith("a ")
      ? 200
      : !amount || amount === "more" || amount === "again"
        ? 600
        : Number(amount);
    return { action: "scroll", dy: direction === "up" ? -dy : dy };
  }
  if (/^(?:right|double)[ -]click$/.test(text))
    return {
      action: text.startsWith("right") ? "right_click" : "double_click",
    };
  if (/^(?:take a |copy a )?screenshot$/.test(text))
    return { action: "copy_region", x: 0, y: 0, w: 1000, h: 1000 };
}
module.exports = { shortcut, isBrowserApp };
