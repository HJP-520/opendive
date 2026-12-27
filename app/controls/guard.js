const { setTimeout: wait } = require("node:timers/promises");
const { controlMap, hints, hit, pointTarget, findLabel } = require("./map");
const { cost, needsHand } = require("./cost");

const uncertain =
  "No visible change. Inspect the next image. Do not repeat this input or assume it worked.";
const uncertainClick =
  "No visible change near the click. Inspect the new image for effects elsewhere. Do not repeat the click or assume it worked.";
const elsewhere =
  "Something else may have the keyboard now. Inspect the new image before continuing.";
const changed =
  "The screen changed. Check the result in the new image before continuing.";
const safeKey =
  /^(?:tab|shift\+tab|escape|left|right|up|down|home|end|pageup|pagedown|primary\+[lfta=\-1-9]|ctrl\+(?:shift\+)?tab)$/i;

// A model cannot grant itself permission with a "confirmed" flag or a reply.
// Unknown targets get the same review as explicitly sensitive ones.
const headlessRoles = new Set([
  "button",
  "link",
  "checkbox",
  "switch",
  "tab",
  "radio",
  "menuitem",
]);
function centerButton(step, item) {
  return (
    step.action === "click" &&
    item?.role === "button" &&
    Math.abs(step.x - item.x) <= 1 &&
    Math.abs(step.y - item.y) <= 1
  );
}
function headlessControl(step, item) {
  return (
    step.action === "click" &&
    step.headless === true &&
    headlessRoles.has(item?.role)
  );
}
function headlessType(step, item) {
  return (
    step.action === "type" &&
    step.headless === true &&
    ["field", "combobox"].includes(item?.role)
  );
}
// Only a plain click has a predictable effect on these controls. A selected
// radio button or tab stays selected. A toggle or submenu changes direction.
function expectedState(step, control) {
  if (step.action !== "click" || typeof control?.state !== "boolean")
    return null;
  if (["radio", "tab"].includes(control.role)) return true;
  if (["checkbox", "switch", "menuitem"].includes(control.role))
    return !control.state;
  return null;
}
function needsReview(step) {
  // A control's name comes from the active app and cannot establish intent.
  if (step.action.includes("click")) return true;
  if (step.action === "press") return !safeKey.test(step.text);
  return ["record", "copy_region", "type", "drag", "hold", "release"].includes(
    step.action,
  );
}
const mutates = (s) =>
  s.action.includes("click") ||
  ["type", "press", "scroll", "open", "drag", "hold", "release"].includes(
    s.action,
  );
function signature({ action, x, y, x2, y2, button, dx, dy, text }, item) {
  if (action.includes("click")) {
    if (!item) {
      return Number.isFinite(x) && Number.isFinite(y)
        ? { action, x, y }
        : JSON.stringify([action]);
    }
    return JSON.stringify([action, item.target.window, item.target.control.id]);
  }
  if (action === "drag")
    return JSON.stringify([action, x, y, x2, y2, button || "left"]);
  if (action === "scroll")
    return dx == null
      ? JSON.stringify([action, dy])
      : JSON.stringify([action, dy ?? 0, dx]);
  return JSON.stringify([action, text]);
}
function repeats(attempt, retry) {
  if (!retry || typeof retry !== "object" || typeof attempt !== "object")
    return attempt === retry;
  return (
    attempt.action === retry.action &&
    Math.abs(attempt.x - retry.x) < 5 &&
    Math.abs(attempt.y - retry.y) < 5
  );
}
const asClick = ({ x, y }) => ({ action: "click", x, y });
const stale = () => {
  throw Error("Paused · The target changed. Ask again.");
};
// The same window or control, but its picture changed before anything was sent.
// `area` is what had to look the same for keys, and `lively` means that the place
// never stands still. See lookAgain.
const redrawn = (step, area = null, lively = false) => {
  const error = Error("Paused · The target changed. Ask again.");
  throw Object.assign(error, { redrawn: { step, area, lively } });
};
const clickFirst = (step) =>
  step.action === "press"
    ? "Which window has the keyboard is not known now, even if one looks active. Use a visible button instead of the keys, or click the box they are for first, in the same call."
    : "Which box has the keyboard is not known now, even if one looks selected. Click the box where the text belongs first, in the same call as the text.";
const kindOf = ({ action, text }) =>
  action === "press" ? "press " + String(text).trim().toLowerCase() : action;
const sameWindow = (a, b) => !!a?.window && a.window === b?.window;
const tiny = (area) => !!area && (area.w < 10 || area.h < 6);

// An answer this late may be about a control that wasn't chosen yet when the
// picture was taken.
const late = 400;
const everything = { x: 0, y: 0, w: 1000, h: 1000 };
// Where a control or window is, in thousandths of the screen like a step.
const place = (box, bounds) =>
  box && {
    x: ((box.x - bounds.x) * 1000) / bounds.width,
    y: ((box.y - bounds.y) * 1000) / bounds.height,
    w: (box.width * 1000) / bounds.width,
    h: (box.height * 1000) / bounds.height,
  };
// Less than a thousandth is rounding.
const still = (a, b) =>
  !!a && !!b && ["x", "y", "w", "h"].every((k) => Math.abs(a[k] - b[k]) < 1);
// The part of `a` that can be seen inside `b`.
function overlap(a, b) {
  if (!a || !b) return null;
  const x = Math.max(a.x, b.x, 0),
    y = Math.max(a.y, b.y, 0);
  const w = Math.min(a.x + a.w, b.x + b.w, 1000) - x,
    h = Math.min(a.y + a.h, b.y + b.h, 1000) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : null;
}
// What has to look the same before keys are sent: the control that gets them.
// Without one, its whole window. Null means the whole screen, which is also
// the answer when the system couldn't say. False means keys would now go
// somewhere else, so nothing may be sent.
function keyArea(seen, now, touched = false) {
  if (!seen || !now) return null;
  if (seen.window !== now.window) return false;
  if (seen.field && now.field) {
    if (seen.field.id !== now.field.id || !still(seen.field, now.field))
      return false;
    const frame = seen.frame ?? everything;
    const area = overlap(seen.field, frame);
    // A browser can name the whole page for a moment, whichever box has the
    // keys. That says too little, so its window counts. So it does after the
    // person did something: the same box can now belong to another chat.
    // An editor can name only the spot at its cursor, which says too little too.
    if (
      !touched &&
      !tiny(area) &&
      (!area || area.w * area.h <= (frame.w * frame.h) / 2)
    )
      return { ...area, field: true };
  }
  if (!seen.frame || !now.frame) return null;
  return still(seen.frame, now.frame) && overlap(seen.frame, everything);
}
// Whether keys clearly go to another window or control than before.
const left = (from, to) =>
  !!from &&
  !!to &&
  (from.window !== to.window ||
    (!!from.field && !!to.field && from.field.id !== to.field.id));
// A spreadsheet edits a cell in a box of its own, right on top of the cell.
const elsewhereNow = (from, to) =>
  left(from, to) &&
  (from.window !== to.window || !overlap(from.field, to.field));
const keys = (step) => step.action === "type" || step.action === "press";

class Guard {
  constructor({
    access,
    bounds,
    read,
    approve,
    patchMatches,
    diffRect = null,
    leftText = (old, now, area) =>
      !patchMatches(old, now, { action: "type" }, area),
    movement = null,
    scrollChanged = null,
    showLabel,
    delay = wait,
    reviewMode = () => "all",
    front = () => null,
    clicks = () => null,
    strokes = () => null,
    inFront = () => null,
    untouched = () => false,
    now = () => performance.now(),
  }) {
    Object.assign(this, {
      access,
      bounds,
      read,
      approve,
      patchMatches,
      diffRect,
      leftText,
      movement,
      scrollChanged,
      showLabel,
      delay,
      reviewMode,
      front,
      clicks,
      strokes,
      inFront,
      untouched,
      now,
    });
    this.reset();
  }
  asks(step, item, kind) {
    // A numbered selection is chosen locally from a badge, so it always gets
    // the preview and one-time approval promised in SECURITY.md.
    if (item?.number != null) return true;
    const mode = this.reviewMode();
    if (mode === "never") return false;
    // Ask when a mistake would pay, send, delete, move or record something.
    if (mode === "matters") return !!kind;
    if (mode === "clicks") return step.action.includes("click");
    return true;
  }
  reset(keepAccess = false, options) {
    this.controller?.abort();
    this.controller = new AbortController();
    this.capture = null;
    // A numbered selection spans two commands and needs the original AX references.
    if (!keepAccess) this.access.close(options);
    this.observation = this.retry = this.cached = this.attempt = null;
    this.retryPoint = null;
    this.stalled = [];
    this.blocked = false;
    this.reason = null;
    this.lastOutcome = null;
    this.hovered = this.aimed = this.newest = this.newestAt = null;
    this.sights = new Map();
    this.unverified = false;
    this.unverifiedClick = false;
    this.lost = this.unseen = this.strayed = false;
    this.skipped = this.unplaced = this.answered = this.unfinished = false;
    this.looks = 0;
    this.held = null;
    // Words typed for one request must never appear in a question about another.
    this.typed = null;
    this.typedBefore = false;
  }
  get signal() {
    return this.controller.signal;
  }
  // Remember what Opensky typed and in which window, so “Send” can show the
  // exact words. A window that can't be identified leaves them out. So does
  // typing twice, because the last words may be only part of the message.
  wrote(text) {
    const app = this.front();
    const again = this.typedBefore;
    this.typedBefore = true;
    this.typed = null;
    if (!app || again) return;
    if (!this.observation?.map) this.map().catch(() => {});
    this.typed = {
      app: app.id,
      window: this.looked,
      text,
      at: performance.now(),
    };
  }
  // Look again right before the question. The person may have moved to another
  // window of the same app since the last screen was read.
  async written(app, item) {
    const last = this.typed;
    if (!last || !app || last.app !== app.id) return "";
    if (performance.now() - last.at >= 3e5) return "";
    return (await this.inWindow(await last.window, item)) ? last.text : "";
  }
  async inWindow(window, item) {
    if (!window) return false;
    if (item) {
      if (item.target.window !== window) return false;
      const same = await this.access.run("matches", item.target);
      // The helper on Windows was too slow to say. It names windows the same
      // way when it tells where the keys go.
      if (same === "late") return (await this.focused())?.window === window;
      return same === true;
    }
    await this.map();
    return (await this.looked) === window;
  }
  // How often the person has clicked and pressed a key. Null if nobody counts.
  hands() {
    return { clicks: this.clicks() ?? null, strokes: this.strokes() ?? null };
  }
  // Who would get a key now. Only an opaque ID and a place, never a name or text.
  async focused() {
    const bounds = this.access.focus && this.bounds();
    const hands = this.hands();
    const at = bounds && (await this.access.focus());
    if (!at) return null;
    const { window, field } = at;
    return {
      window,
      ...hands,
      frame: place(at.frame, bounds),
      field: field && { id: field.id, ...place(field, bounds) },
    };
  }
  // The same, for a picture that was just taken.
  async focusedIn(hands = this.hands()) {
    const { signal } = this;
    const asked = this.now();
    const ask = () =>
      Promise.resolve()
        .then(() => this.focused())
        .catch(() => null);
    let at = await ask();
    if (signal.aborted) return null;
    // A browser can name only its window the first time somebody asks. Another
    // window by then says nothing about this picture.
    for (let i = 0; i < 2 && at && !at.field; i++) {
      try {
        await this.delay(80);
      } catch {}
      if (signal.aborted) return null;
      const again = await ask();
      if (signal.aborted) return null;
      // What the person did since the first answer still counts.
      if (again?.window === at.window)
        at = { ...again, clicks: at.clicks, strokes: at.strokes };
    }
    if (!at || this.now() - asked <= late) return at;
    // It still counts if the person did nothing meanwhile.
    const now = this.hands();
    if (
      ["clicks", "strokes"].some((k) => now[k] == null || now[k] !== hands[k])
    )
      at.field = null;
    return at;
  }
  // Call this with each picture as soon as it's taken for a request. A model can
  // act on it seconds later, and by then somebody may have chosen another box.
  // Without an answer from that moment, the whole screen has to look the same.
  // `hands` is how often the person had clicked and pressed a key just before.
  saw(frame, hands) {
    const { sights } = this;
    if (frame) {
      this.newest = frame;
      this.newestAt = hands?.at ?? this.now();
    }
    if (!frame || !this.access.focus || sights.has(frame)) return;
    const focus = this.focusedIn(hands).then((at) => {
      if (!at && sights.get(frame) === focus) sights.delete(frame);
      if (at) Object.assign(at, hands);
      return at;
    });
    sights.set(frame, focus);
    if (sights.size > 3) sights.delete(sights.keys().next().value);
  }
  // A local name search must be able to rule out a second match. Only the
  // kind of search, never the requested words, goes to the desktop helper.
  map({ named = false } = {}) {
    const bounds = this.bounds();
    const snapshot = bounds
      ? this.access.run("snapshot", named ? { named: true } : undefined)
      : Promise.resolve(null);
    this.looked = snapshot.then(
      (s) => s?.window || "",
      () => "",
    );
    return snapshot.then((s) => (bounds ? controlMap(s, bounds, named) : []));
  }
  async probe(x, y) {
    const bounds = this.bounds();
    if (
      !bounds ||
      !(bounds.width > 0) ||
      !(bounds.height > 0) ||
      !Number.isFinite(x) ||
      !Number.isFinite(y)
    ) {
      return null;
    }
    const clampedX = Math.max(0, Math.min(1000, x));
    const clampedY = Math.max(0, Math.min(1000, y));
    const px =
      bounds.x +
      Math.min(bounds.width - 1, Math.round((clampedX * bounds.width) / 1000));
    const py =
      bounds.y +
      Math.min(
        bounds.height - 1,
        Math.round((clampedY * bounds.height) / 1000),
      );
    const snapshot = await this.access.run("probe", {
      x: px,
      y: py,
      timeoutMs: 150,
    });
    if (snapshot?.window) {
      this.looked = Promise.resolve(snapshot.window);
    }
    return hit(snapshot ? controlMap(snapshot, bounds) : [], x, y);
  }
  // Bind the review to the exact control shown, even when several have
  // the same name. Never replace it with a new snapshot at this position.
  async select(item) {
    this.capture = null;
    const { signal } = this;
    if ((await this.access.run("matches", item.target)) !== true) stale();
    signal.throwIfAborted();
    const frame = await this.read();
    signal.throwIfAborted();
    if (!frame || hit([item], item.x, item.y) !== item) stale();
    this.observation = { frame, map: [item], fresh: true, at: this.now() };
  }
  async point(text, language) {
    const target = pointTarget(text, language);
    if (!target) return false;
    const { signal } = this;
    const item = findLabel(await this.map({ named: true }), target);
    if (
      !item ||
      signal.aborted ||
      (await this.access.run("matches", item.target)) !== true ||
      signal.aborted
    )
      return false;
    this.showLabel({
      action: "label",
      text: target.label,
      x: item.x,
      y: item.y,
    });
    return true;
  }
  // Start a read only for a command, never for idle live video. Without
  // permission to share labels, model inference starts without waiting for it.
  async observe(frame, share = false, { named = false } = {}) {
    this.capture = null;
    if (!frame) {
      this.observation = null;
      this.access.close();
      return "";
    }
    this.unverified = false;
    this.unverifiedClick = false;
    this.hovered = null;
    // The AI sees what became of its last steps, so it can tell how it went.
    if (frame === this.newest) {
      this.strayed = this.skipped = false;
      // It still has to hear about a step that changed nothing.
      if (this.lost) {
        this.lost = false;
        this.unverified = this.unseen;
        this.unverifiedClick &&= this.unseen;
      }
    }
    const lazyProbe = !share && !named && Boolean(this.access.can?.("probe"));
    const current = (this.observation = {
      frame,
      map: lazyProbe ? null : this.map({ named }),
      focus: this.sights.get(frame) ?? null,
      fresh: true,
      at: frame === this.newest ? (this.newestAt ?? this.now()) : this.now(),
    });
    this.capture = { observation: current, used: false };
    if (!share) return "";
    const controls = await current.map;
    return this.observation === current ? hints(controls) : "";
  }
  // The connector keeps this closure locally alongside the pending model
  // response. Two identical images are still two separate observations.
  bind(frame, dispatch, { allowMultiClick = false } = {}) {
    const { capture, signal } = this;
    if (!frame || capture?.observation.frame !== frame) stale();
    const check = () => {
      signal.throwIfAborted();
      if (this.capture !== capture) stale();
    };
    const run = async (steps, region) => {
      check();
      if (capture.used || capture.observation !== this.observation) stale();
      capture.used = true;
      // The result of a click, scroll or app change cannot be the picture
      // used to choose a subsequent point. Reject the entire plan up front.
      if (!allowMultiClick) {
        let changed = false;
        for (const step of steps) {
          if (changed && step.action.includes("click"))
            throw Error("Paused · Waiting for a new screen.");
          changed ||= mutates(step);
        }
      }
      return dispatch(steps, check, region);
    };
    run.unsent = () => !!capture.unsent;
    return run;
  }
  // Whether the last click landed without anything to show for it yet.
  get uncertain() {
    return this.unverifiedClick && !this.unverified;
  }
  // Some apps take longer to react than the AI is given to look. Give them one
  // more second before saying that nobody can tell. This sends nothing.
  async late() {
    const { observation, signal } = this;
    const until = this.now() + 1000;
    while (this.uncertain && observation) {
      const frame = await this.read();
      if (signal.aborted || observation !== this.observation) return;
      if (
        frame &&
        frame !== observation.frame &&
        !this.patchMatches(
          observation.frame,
          frame,
          { action: "wait" },
          { strict: true },
        )
      )
        this.unverifiedClick = false;
      else if (this.now() >= until) return;
      else await this.delay(200);
    }
  }
  takeFrame() {
    const cached = this.cached;
    this.cached = null;
    return cached && this.now() - cached.at < 350 ? cached.frame : null;
  }
  takeFrameInfo() {
    const cached = this.cached;
    this.cached = null;
    return cached && this.now() - cached.at < 350 ? cached : null;
  }
  async before(
    step,
    check,
    { requireReview = false, resolvedItem = null } = {},
  ) {
    const { signal, observation } = this;
    this.cached = null;
    // What an earlier step knew about the person's clicks is out of date.
    this.aimed = null;
    signal.throwIfAborted();
    if (
      (this.skipped ||
        (this.unverified && !observation?.fresh && !observation?.map)) &&
      mutates(step)
    )
      throw Error("Paused · Waiting for a new screen.");
    // The person clicked after Opensky's last input, and nobody has looked at
    // where the keys would go now.
    if (this.strayed && keys(step))
      throw Error("Paused · Waiting for a new screen.");
    this.answered = false;
    // The click that should have chosen where they go wasn't sent, or nobody
    // knows who has the keyboard and the screen changed.
    if (
      this.unplaced &&
      keys(step) &&
      !(step.action === "type" && step.headless === true && step.x != null) &&
      needsReview(step)
    )
      redrawn(step);
    const click = step.action.includes("click");
    const headlessField = step.action === "type" && step.headless === true;
    let item = null;
    if ((click || headlessField) && step.x != null && observation) {
      if (resolvedItem) {
        item = resolvedItem;
      } else if (observation.map) {
        item = hit(await observation.map, step.x, step.y);
      } else if (this.access.can?.("probe")) {
        item = await this.probe(step.x, step.y);
      } else {
        item = hit(await (observation.map = this.map()), step.x, step.y);
      }
    }
    signal.throwIfAborted();
    if (mutates(step)) {
      this.attempt = signature(step, item);
      // A redraw can also replace the control at the same point.
      if (
        this.retryPoint &&
        (repeats(this.attempt, this.retry) ||
          repeats(signature(step), this.retryPoint))
      )
        stale();
      // Changing a scroll amount, alternating two buttons or asking for
      // a different reference must not replay an unconfirmed input.
      const stalled = this.stalled.some(
        ({ attempt, point, action, direction }) =>
          (action === "type" && step.action === "type") ||
          (action === "scroll" &&
            step.action === "scroll" &&
            direction !== 0 &&
            direction === Math.sign(step.dy || 0)) ||
          (attempt && repeats(this.attempt, attempt)) ||
          (point && repeats(signature(step), point)),
      );
      if (
        repeats(this.attempt, this.retry) ||
        stalled ||
        this.stalled.length >= 3
      ) {
        this.blocked = true;
        throw Error("Paused · That action had no visible effect.");
      }
    }
    const review = needsReview(step, item);
    if (step.action === "move" && step.x != null && observation) {
      const now = await this.read();
      signal.throwIfAborted();
      return {
        hover: this.patchMatches(observation.frame, now, asClick(step)),
      };
    }
    const recheck = requireReview && observation?.recheckConditions;
    if (!click && !review) {
      if (recheck) {
        await recheck();
        signal.throwIfAborted();
      }
      return {};
    }
    await check();
    const frameAt = observation ? (observation.at ?? this.now()) : null;
    const frame =
      (click && this.hoverFrame(step)) ||
      (observation?.frame ?? (await this.read()));
    const observedAt = frameAt ?? this.now();
    signal.throwIfAborted();
    if (!frame) stale();
    this.aimed = null;
    const seen = keys(step)
      ? await (observation ? observation.focus : this.focusedIn())
      : null;
    signal.throwIfAborted();
    if (!observation && !this.observation)
      this.observation = { frame, map: null, focus: seen, at: observedAt };
    // A saved sequence can outlive the connection for which someone
    // reduced model prompts. Always review its sensitive steps.
    const app = review ? this.front() : null;
    const kind = review ? cost(step, { item, app }) : null;
    const reviewed = Boolean(
      review && (requireReview || this.asks(step, item, kind)),
    );
    // Clicking Allow, or pressing its shortcut, is the person's doing too, but
    // it changes nothing else.
    let allowed;
    if (reviewed) {
      const typed = this.typed;
      const words = await this.written(app, item);
      signal.throwIfAborted();
      const proposal = {
        step,
        item,
        frame,
        signal,
        kind,
        app,
        words,
        hand: needsHand(step, kind, item),
      };
      const answer = await this.approve(proposal);
      if (!answer) throw Error("Action cancelled");
      allowed = answer;
      this.answered = true;
      signal.throwIfAborted();
      await this.delay(85);
      signal.throwIfAborted();
      await check(true);
      // The question was about this app. Never answer it in another one.
      if (app && this.front()?.id !== app.id) stale();
      // It also quoted words from one window, so the key must go to that one.
      if (words && !(await this.inWindow(await typed.window, item))) stale();
      signal.throwIfAborted();
    }
    if (recheck) {
      await recheck();
      signal.throwIfAborted();
    }
    const before = {
      frame,
      frameAt: observedAt,
      reviewed,
      target: item?.target,
      place: {
        check,
        box: item && { x: item.left, y: item.top, w: item.w, h: item.h },
        ordinary: kind === null,
        background: false,
      },
    };
    if (!allowed && item && step.action === "click")
      before.watch = this.watchClick(check);
    const useCenter =
      click && (centerButton(step, item) || headlessControl(step, item));
    const useSetValue =
      headlessType(step, item) && this.access.can?.("setValue");
    const skipPreRead =
      !reviewed &&
      (useCenter || useSetValue) &&
      !before.verify &&
      Number.isFinite(observedAt) &&
      this.now() - observedAt <= 400;
    // Unreviewed coordinate clicks immediately call recheck() before driver.click(),
    // and fresh native UIA activations re-verify identity/rect/foreground live in
    // the helper, so skip capturing a duplicate full-screen frame here.
    if ((!click || reviewed || useCenter) && !skipPreRead) {
      // A target must still look as it did in the proposal after confirmation.
      // This also protects unlabelled controls and apps with no accessibility API.
      // The bar and the question can still be in the first picture after it closed,
      // so look again for a moment. A change that stays still stops the step.
      for (let looks = allowed ? 4 : 1; ;) {
        const now = await this.read();
        signal.throwIfAborted();
        let area = null;
        if (seen) {
          let at = await this.focused();
          // An app that is busy can fail to answer for a moment. Only reading.
          for (let i = 0; i < 2 && !at; i++) {
            await this.delay(50);
            at = await this.focused();
          }
          signal.throwIfAborted();
          // Where nobody counts, such as on Linux, it may have happened.
          const did = (what, own) => {
            const ownCount =
              typeof allowed === "object" && allowed !== null
                ? (allowed[what] ?? 0)
                : +(allowed === own);
            return (
              at?.[what] == null ||
              seen[what] == null ||
              at[what] - seen[what] > ownCount
            );
          };
          const touched = did("clicks", "click") || did("strokes", "keys");
          area = keyArea(seen, at, touched);
          if (area === false) stale();
          this.aimed = at;
        }
        const same =
          this.patchMatches(frame, now, step, area) ||
          (await this.lively(before, step, now, area));
        if (same) break;
        if (same === null) looks = 1;
        if (!--looks) {
          if (await this.painted(before, step)) break;
          if (!(await this.watchPlace(before, step, area)))
            redrawn(step, area, !!before.place?.movement);
          // Something can pass right over the place, such as snow, so look a few times.
          looks = 4;
          continue;
        }
        await this.delay(100);
        signal.throwIfAborted();
        await check();
      }
    }
    const verify = before.verify ?? check;
    await verify();
    if (!item) {
      // A matching patch is insufficient when a different window has
      // identical pixels. Keep the original window for the final hit check.
      const focus = click && (await observation?.focus);
      signal.throwIfAborted();
      return focus
        ? { frame, frameAt: observedAt, reviewed, focus }
        : { frame, frameAt: observedAt, reviewed };
    }
    if (useCenter) {
      // Native activation can await a slow app. Preserve takeover while it runs.
      let paused;
      const poll = setInterval(
        () =>
          Promise.resolve()
            .then(() => verify())
            .catch((error) => {
              if (!signal.aborted && !paused) {
                paused = error;
                this.access.close();
              }
            }),
        35,
      );
      let ok;
      const hands = this.hands();
      try {
        ok = await this.access.run("press", {
          ...item.target,
          ...(step.headless === true ? { headless: true } : {}),
          check: verify,
        });
      } finally {
        clearInterval(poll);
      }
      if (paused) throw paused;
      signal.throwIfAborted();
      // A Windows button without InvokePattern was positively identified.
      // Require the same control again at the final pointer check. A slow
      // helper and a matching picture alone cannot substitute for that answer.
      if (ok === "pointer") {
        const watch = before.watch ?? this.watchClick(check);
        if (!watch) stale();
        return { ...before, verify: watch };
      }
      // The button didn't answer in time and nothing was pressed. The pointer
      // clicks it instead, if it still looks the same.
      if (ok === "unsent" && before.verify) stale();
      if (ok === "unsent")
        return {
          frame,
          frameAt: observedAt,
          reviewed,
          target: item.target,
          unanswered: true,
        };
      // A timed-out activation may have succeeded. Never send a second click.
      if (!ok)
        throw Error(
          "Paused · Couldn’t confirm this button. No second click was sent.",
        );
      return { pressed: true, hands };
    }
    if (useSetValue) {
      let paused;
      const poll = setInterval(
        () =>
          Promise.resolve()
            .then(() => verify())
            .catch((error) => {
              if (!signal.aborted && !paused) {
                paused = error;
                this.access.close();
              }
            }),
        35,
      );
      let ok;
      const hands = this.hands();
      try {
        ok = await this.access.run("setValue", {
          ...item.target,
          text: step.text,
          check: verify,
        });
      } finally {
        clearInterval(poll);
      }
      if (paused) throw paused;
      signal.throwIfAborted();
      if (ok === "pointer" || ok === "unsent") {
        const watch = before.watch ?? this.watchClick(check);
        if (!watch) stale();
        return { ...before, verify: watch };
      }
      if (!ok)
        throw Error(
          "Paused · Couldn’t confirm this field. No typing was sent.",
        );
      return {
        typed: true,
        hands,
        target: item.target,
        box: { x: item.left, y: item.top, w: item.w, h: item.h },
      };
    }
    return before;
  }
  // Only Windows can identify the foreground window synchronously and count
  // both kinds of input. Movement of the person's own pointer is harmless.
  watchClick(check) {
    const window = this.inFront();
    if (!window) return;
    const { signal, observation } = this;
    const { clicks, strokes } = this.hands();
    if (clicks == null || strokes == null) return;
    return async () => {
      signal.throwIfAborted();
      await check();
      signal.throwIfAborted();
      if (
        this.observation !== observation ||
        this.inFront() !== window ||
        this.clicks() !== clicks ||
        this.strokes() !== strokes
      )
        stale();
    };
  }
  // An icon can briefly redraw while a typed or spoken request is pending.
  // Take at most one extra look across both pre-click checks. Never change the
  // reference picture or accept a late answer about the original control.
  async painted(before, step) {
    const { watch, target, frame } = before;
    if (!watch || before.verify) return false;
    before.verify = watch;
    await watch();
    await this.delay(100);
    await watch();
    if ((await this.access.run("matches", target)) !== true) return false;
    await watch();
    const now = await this.read();
    await watch();
    return this.patchMatches(frame, now, step);
  }
  async watchPlace(before, step, area) {
    const { place } = before;
    if (!this.movement || !place || place.movement !== undefined) return false;
    place.movement = null;
    if (keys(step) && !area?.field) return false;
    const { signal } = this;
    const compare = this.movement(step, area, keys(step) ? area : place.box);
    let found;
    for (let i = 0; found === undefined; i++) {
      if (i) await this.delay(100);
      signal.throwIfAborted();
      await (before.verify ?? place.check)();
      const frame = await this.read();
      signal.throwIfAborted();
      found = compare(frame);
    }
    place.movement = found;
    return !!place.movement;
  }
  async lively(before, step, now, area) {
    const { frame, target, place } = before;
    const { movement, ordinary, background } = place ?? {};
    if (!movement || (keys(step) && !area?.field)) return false;
    if (!ordinary && !movement.rest(frame, now)) return false;
    const known = keys(step) || (target && step.action === "click");
    if (
      !movement.spot(frame, now) &&
      !(movement.itself && ordinary && known && !background)
    )
      return false;
    if (!target) return true;
    const same = await this.access.run("matches", target);
    this.signal.throwIfAborted();
    return same === true || null;
  }
  // Something else was drawn while the AI was thinking. The step wasn't sent,
  // so let the AI decide again from a new picture, at most twice in a row.
  async lookAgain(error, ran = []) {
    const { signal, capture, observation } = this;
    const { step, area, lively } = error?.redrawn ?? {};
    if (
      !step ||
      !observation ||
      this.looks >= 2 ||
      this.answered ||
      capture?.goal ||
      this.scope?.active
    )
      return null;
    signal.throwIfAborted();
    const seen = await observation.focus;
    const until = this.now() + 1200;
    let calm = lively || (this.unplaced && keys(step));
    let frame = !calm && (await this.read());
    for (let i = 0; !calm; i++) {
      if (i > 10 || this.now() >= until) return null;
      await this.delay(100);
      signal.throwIfAborted();
      const last = frame;
      frame = await this.read();
      signal.throwIfAborted();
      if (!(await this.stayed(step, seen, observation.at))) return null;
      calm = this.patchMatches(last, frame, step, area);
    }
    if (!(await this.stayed(step, seen, observation.at))) return null;
    signal.throwIfAborted();
    this.looks++;
    if (keys(step)) this.held = kindOf(step);
    this.skipped = this.unfinished = true;
    this.unplaced ||= step.action.includes("click") || (keys(step) && !area);
    if (keys(step) && this.unplaced) {
      const unnamed = (attempt) => !!attempt && typeof attempt === "object";
      if (unnamed(this.retry)) this.retry = null;
      this.stalled = this.stalled.filter(({ attempt }) => !unnamed(attempt));
    }
    this.newest = this.cached = null;
    if (capture)
      capture.unsent = ran.every(
        (s) => !mutates(s) || (this.unplaced && s.action.includes("click")),
      );
    const count = ran.length;
    return [
      count && `Only the first ${count > 1 ? count + " steps" : "step"} ran.`,
      "The screen changed before the next step, so it was not sent. Remaining actions were skipped. Inspect the new image and decide again.",
      this.unplaced && clickFirst(step),
      count &&
        `${this.unplaced ? "Apart from that click, do" : "Do"} not repeat a step that ran.`,
    ]
      .filter(Boolean)
      .join(" ");
  }
  async stayed(step, seen, since) {
    const now = await this.focused();
    if (!seen || !now) return this.untouched(since ?? -Infinity);
    if (!sameWindow(seen, now)) return false;
    if (!keys(step)) return true;
    if (keyArea(seen, now) === false) return false;
    if ([seen, now].some((at) => at.clicks == null || at.strokes == null))
      return this.untouched(since ?? -Infinity);
    return seen.clicks === now.clicks && seen.strokes === now.strokes;
  }
  // Typing takes a while, and by clicking the person can choose another box, or
  // another chat in the same one. Call this before each part of the text. A page
  // that moves on by itself, such as to the next box of a code, is fine.
  stays() {
    const seen = this.aimed?.clicks ?? this.clicks();
    return () => {
      if (seen != null && this.clicks() !== seen)
        throw Error("Paused · You took control");
    };
  }
  async recheck(before, step, { freshMs = 0 } = {}) {
    const { target, frame, frameAt, unanswered } = before;
    const { signal } = this;
    if (before.verify) await before.verify();
    const same =
      target &&
      (unanswered ? "late" : await this.access.run("matches", target));
    signal.throwIfAborted();
    if (same === "late") {
      // Pixels alone can't confirm a control after a redraw or tell whether
      // a toggle changed while the person was considering the click.
      if (before.verify || typeof target.control.state === "boolean") stale();
      // The helper on Windows was too slow to say, which happens on a slow
      // computer. Then the picture decides, as it does for a control without a
      // name, and the button's window must still be the one with the keyboard.
      const at = await this.focused();
      signal.throwIfAborted();
      if (at?.window !== target.window) stale();
    } else if (target && same !== true) stale();
    if (
      freshMs > 0 &&
      Number.isFinite(frameAt) &&
      this.now() - frameAt <= freshMs
    )
      return;
    const now = await this.read();
    signal.throwIfAborted();
    if (
      !this.patchMatches(frame, now, step) &&
      !(await this.lively(before, step, now))
    ) {
      if (same === "late") stale();
      if (!(await this.painted(before, step))) {
        await this.watchPlace(before, step);
        let fine = false;
        for (let i = 0; i < 4 && before.place?.movement; i++) {
          if (i) await this.delay(100);
          signal.throwIfAborted();
          await (before.verify ?? before.place.check)();
          const again = await this.read();
          signal.throwIfAborted();
          fine = await this.lively(before, step, again);
          if (fine !== false) break;
        }
        if (!fine) redrawn(step, null, !!before.place?.movement);
      }
    }
    if (before.focus) {
      const current = await this.focused();
      signal.throwIfAborted();
      if (
        !current?.window ||
        current.window !== before.focus.window ||
        ((current.frame || before.focus.frame) &&
          !still(current.frame, before.focus.frame))
      )
        stale();
    }
    if (before.verify) await before.verify();
  }
  // A button can light up under the pointer that Opensky itself put there. The
  // spot looked the same right before, so its new look is what a click there
  // compares with. Everywhere else the earlier picture still counts.
  async hover(step, { hover } = {}) {
    if (!hover) return;
    const { signal } = this;
    let frame;
    for (let i = 0; i < 4; i++) {
      const last = frame;
      frame = await this.read();
      signal.throwIfAborted();
      if (last && this.patchMatches(last, frame, asClick(step))) break;
      await this.delay(100);
      signal.throwIfAborted();
    }
    this.hovered = { x: step.x, y: step.y, frame };
  }
  hoverFrame({ x, y }) {
    const at = this.hovered;
    return at && Math.abs(at.x - x) < 5 && Math.abs(at.y - y) < 5
      ? at.frame
      : null;
  }
  // `arrived` means the pointer was on the target when the click went out. Then
  // an unchanged picture doesn't stop what follows, such as typing into the box
  // that was clicked. The same click still can't be sent again.
  // `more` is the step that comes next, if there is one.
  // `hand` tells how often the person had clicked and pressed a key when Opensky
  // sent its input, how many of each that input added, whether keys follow,
  // which window was in front, if the system says so right away, and whether the
  // app was there.
  async after(
    step,
    more,
    {
      arrived = false,
      pressed = false,
      settle = false,
      hand,
      target,
      box: fieldBox,
    } = {},
  ) {
    if (!mutates(step)) return "";
    this.newest = null;
    this.unfinished = false;
    if (step.action.includes("click") || step.action === "open")
      this.unplaced = false;
    // Any other input can send the words or open another conversation.
    if (!["type", "scroll"].includes(step.action)) this.typed = null;
    const { signal, observation } = this;
    const earlier = this.hoverFrame(step) || observation?.frame;
    this.hovered = null;
    if (!observation) return "";
    let hands;
    const next = async () => {
      signal.throwIfAborted();
      hands = this.hands();
      const frame = await this.read();
      signal.throwIfAborted();
      if (!frame) throw Error("No current screen. Paused.");
      return frame;
    };
    const local =
      step.action.includes("click") &&
      Number.isFinite(step.x) &&
      Number.isFinite(step.y);
    const pressedFocus =
      pressed && local
        ? (await observation.focus) || (await this.focused())
        : null;
    if (pressed && local) signal.throwIfAborted();
    const pressedArea = pressedFocus?.frame
      ? overlap(pressedFocus.frame, everything)
      : null;
    const scrolling =
      step.action === "scroll" &&
      Boolean(step.dy) &&
      this.scrollChanged &&
      hand?.scroll;
    let field =
      step.action === "type" &&
      (pressed && fieldBox ? fieldBox : this.aimed?.field);
    if (field) {
      const f =
        pressed && fieldBox ? everything : this.aimed?.frame || everything;
      field = overlap(field, f);
      // An editor or terminal may expose only the caret spot; inspect the window.
      if (tiny(field)) field = overlap(f, everything);
    }
    const localUnchanged = (frame) =>
      local &&
      this.patchMatches(earlier, frame, step, { strict: true }) &&
      (!pressed ||
        this.patchMatches(
          earlier,
          frame,
          { action: "wait" },
          pressedArea || { strict: true },
        ));
    const unchanged = (frame) =>
      frame === earlier ||
      localUnchanged(frame) ||
      (scrolling &&
        !this.scrollChanged(earlier, frame, {
          ...scrolling,
          mouse: scrolling.mouse?.(),
          dy: step.dy,
        })) ||
      (field && !this.leftText(earlier, frame, field, step.text));
    let frame = await next();
    let same = unchanged(frame);
    if (same) {
      await this.delay(pressed ? 25 : 65);
      frame = await next();
      same = unchanged(frame);
    }
    // A click can fade something in, such as the ring around a text box. An app
    // that opens draws itself bit by bit, and a text box completes a word. Let it
    // finish, or the next step takes it for a change made by someone else. The
    // wait is bounded, because a video never stops.
    const opening = step.action === "open";
    const following = more?.action ? more : null;
    // Only the control that gets the next keys matters to them.
    const narrow = following ? keys(following) : step.action === "type";
    // Nothing is compared before a step such as scrolling or an arrow key, and
    // scrolling by itself has nothing to wait for.
    const compared = following
      ? needsReview(following)
      : step.action !== "scroll";
    // With nothing left to do, the AI looks next. A selected tab can sit still
    // above the previous document for several frames. Use the full bounded wait.
    const looking =
      !more && (step.action === "press" || step.action.includes("click"));
    const switchingTab =
      looking &&
      step.action === "click" &&
      target?.control?.role === "tab" &&
      target.control.state === false;
    const turned = () =>
      !this.patchMatches(earlier, frame, { action: "wait" }, { strict: true });
    let at = null,
      waiting = false;
    if (
      settle &&
      (looking ||
        scrolling ||
        field ||
        (local ? arrived || !same : opening || (!same && compared)))
    ) {
      const before = opening ? await observation.focus : null;
      // An app can take seconds to open the first time. What follows is for it,
      // so wait longer, but only while the old window is still in front.
      const behind = () =>
        hand?.window
          ? [null, hand.window].includes(this.inFront() ?? null)
          : !!before && before.window === at?.window;
      const patience = following && !hand?.there ? 3000 : 0;
      // Its window can be in front before anything is drawn in it. Only that
      // part of the screen tells. A clock elsewhere can change any time.
      const blank = () => {
        const area = overlap(at?.frame, everything);
        if (at?.frame && !area) return same;
        return this.patchMatches(earlier, frame, { action: "wait" }, area);
      };
      at = pressedFocus || (await this.focused());
      const activeArea = overlap(at?.frame, everything) || pressedArea || null;
      const fastPressedStart = pressed && !same && !switchingTab;
      const fastPointerStart =
        !pressed && local && !same && Boolean(activeArea) && !switchingTab;
      const pollMs = fastPressedStart ? 25 : fastPointerStart ? 40 : 100;
      const [rounds, limit] = opening
        ? [patience ? 45 : 10, 2000]
        : fastPressedStart
          ? [2, 150]
          : fastPointerStart
            ? [4, 320]
            : local
              ? [6, 1200]
              : looking
                ? [5, 1000]
                : [4, 800];
      const until = this.now() + limit;
      let quiet = 0,
        moved = looking && turned();
      for (let i = 0; i < rounds; i++) {
        await this.delay(pollMs);
        const last = frame,
          from = at;
        const fastPressedNow = pressed && !same && !switchingTab;
        const skipFocus =
          fastPressedNow &&
          Boolean(hand?.window && this.inFront() === hand.window);
        if (skipFocus) {
          frame = await next();
        } else {
          [frame, at] = await Promise.all([next(), this.focused()]);
        }
        signal.throwIfAborted();
        // A pane can bounce back at the end of a document. A field can
        // reject a value after briefly displaying it. Check the final view.
        if (scrolling || field) {
          if (frame !== last) same = unchanged(frame);
        } else {
          same &&= unchanged(frame);
        }
        moved ||= looking && turned();
        waiting = opening && !hand?.there && behind();
        const early = opening && patience > 0 && (waiting || blank());
        const area = keyArea(from, at);
        const windowArea = overlap(at?.frame, everything) || activeArea || null;
        const calmArea = narrow ? area : windowArea || { strict: true };
        const fastPressed = pressed && !same && !switchingTab;
        const calm =
          area !== false &&
          !from === !at &&
          (frame === last ||
            (this.patchMatches(last, frame, { action: "wait" }, calmArea) &&
              (!local ||
                fastPressed ||
                this.patchMatches(last, frame, step, { strict: true }))));
        quiet = calm ? quiet + 1 : 0;
        const done =
          fastPressed ||
          (looking
            ? moved || i > 2
            : !early && ((!same && !waiting) || i > (opening ? 4 : 1)));
        if (
          !switchingTab &&
          done &&
          quiet >=
            (opening || (looking && !fastPressed && !fastPointerStart) ? 2 : 1)
        )
          break;
        if (this.now() >= until + (early ? patience : 0)) break;
      }
    }
    const captured = this.now();
    const expected = expectedState(step, target?.control);
    let unconfirmed = false;
    if (expected != null) {
      // Reuse the original window, control identity and hit test. Ask once,
      // after settling, without sending input or sharing the result.
      signal.throwIfAborted();
      const matches = await this.access.run("matches", {
        ...target,
        control: { ...target.control, state: expected },
      });
      signal.throwIfAborted();
      unconfirmed = matches !== true;
    }
    let imeComposing = false;
    if (step.action === "type" && same && this.access.can?.("ime")) {
      signal.throwIfAborted();
      imeComposing = (await this.access.run("ime").catch(() => false)) === true;
      signal.throwIfAborted();
    }
    const sent = same && local && (arrived || pressed) && expected == null;
    // What follows would go to the wrong place if the old window still has the
    // keys after opening an app, or another box after typing. Look again first.
    // So would they after the person clicked something meanwhile.
    // Keys can also come in another call that the AI made without looking. Only
    // a click says again where they go.
    const again = this.strayed && !step.action.includes("click");
    const did = (what) =>
      hand?.[what] != null && this[what]() - hand[what] > (hand.own[what] ?? 0);
    this.strayed = again || did("clicks") || did("strokes");
    // A page that goes on to another box by itself took the text, as for each
    // digit of a code.
    const box = at?.field?.id;
    if (field && box && !this.strayed && sameWindow(this.aimed, at))
      same &&= frame === earlier || box === this.aimed.field.id;
    const clicked = this.strayed && !!hand?.keys;
    const lost =
      !!more &&
      (clicked ||
        waiting ||
        (step.action === "type" && elsewhereNow(this.aimed, at)));
    this.lost = lost;
    this.unfinished = lost && clicked;
    const from =
      this.unfinished && local && arrived && (await observation.focus);
    signal.throwIfAborted();
    const keyed =
      step.action === "click" &&
      !did("clicks") &&
      !!from &&
      !!at &&
      sameWindow(from, at);
    if (keyed) this.unplaced = !at.field;
    const anew = keyed && !target && this.looks < 2;
    if (anew) {
      this.looks++;
      this.held = kindOf(hand.keys);
      if (this.capture) this.capture.unsent = true;
    }
    this.unseen = (same && !sent) || unconfirmed;
    this.unverified = this.unseen || lost;
    this.unverifiedClick =
      (this.unverified && local) ||
      (sent && !more && (frame === earlier || !turned()));
    this.retry = (same && !anew) || unconfirmed ? this.attempt : null;
    this.retryPoint = unconfirmed ? signature(step) : null;
    if (this.unverified || this.unverifiedClick) {
      this.reason = imeComposing
        ? "ime"
        : unconfirmed
          ? "state"
          : !this.unverified && sent
            ? "no_visible_change"
            : local
              ? "click"
              : step.action;
      if (this.attempt && !anew && this.stalled.length < 3) {
        // Store no extra typed text. A failed typing action is enough to
        // require the person to check the field before any more typing.
        this.stalled.push({
          attempt: step.action === "type" ? null : this.attempt,
          point: local ? signature(step) : null,
          action: step.action,
          direction: Math.sign(step.dy || 0),
        });
      }
    } else {
      this.reason = null;
      this.stalled = [];
      if (!this.held || this.held === kindOf(step)) {
        this.looks = 0;
        this.held = null;
      }
    }
    const focusChanged = Boolean(
      lost ||
      (this.aimed?.window && at?.window && this.aimed.window !== at.window),
    );
    const changedArea =
      !same && this.diffRect
        ? this.diffRect(earlier, frame, { action: "wait" })
        : null;
    this.lastOutcome = {
      action: step.action,
      status: this.unverified || sent ? "unverified" : "confirmed",
      reason: this.reason || (sent ? "no_visible_change" : null),
      verification: {
        visibleChange: !same,
        ...(changedArea?.rect ? { changedRect: changedArea.rect } : {}),
        ...(scrolling ? { scrollMoved: !same } : {}),
        ...(field ? { fieldChanged: !same } : {}),
        ...(expected != null ? { controlStateChanged: !unconfirmed } : {}),
        focusChanged,
        ...(imeComposing ? { imeComposing: true } : {}),
      },
    };
    this.cached = { frame, hands, at: captured };
    // Another complete call can arrive in this same model response.
    // Keep its baseline, but never reuse the previous control identities.
    this.observation = {
      frame,
      map: null,
      focus: at,
      fresh: false,
      at: captured,
    };
    // What was seen before this input no longer counts.
    this.sights.clear();
    if (at) this.sights.set(frame, Promise.resolve(at));
    if (lost && (clicked || !same))
      return (
        elsewhere +
        " Remaining actions were skipped." +
        (keyed && this.unplaced ? " " + clickFirst(hand.keys) : "")
      );
    if (unconfirmed)
      return (
        "The app did not confirm the expected change. Do not repeat the click or assume it worked." +
        (more ? " Remaining actions were skipped." : "")
      );
    if (imeComposing)
      return (
        "Chinese/IME composition is still pending; press Enter to commit or switch IME to English." +
        (more ? " Remaining actions were skipped." : "")
      );
    if (sent) return uncertainClick;
    if (
      this.unverified &&
      step.action === "type" &&
      process.platform === "win32" &&
      !imeComposing
    )
      return (
        uncertain +
        " An IME may have intercepted the keystrokes; commit or switch IME to English, or pass controlId with headless=true." +
        (more ? " Remaining actions were skipped." : "")
      );
    return this.unverified
      ? (local ? uncertainClick : uncertain) +
          (more ? " Remaining actions were skipped." : "")
      : changed;
  }
}
module.exports = { Guard, needsReview, mutates };
