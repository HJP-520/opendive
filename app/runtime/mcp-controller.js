const { validate } = require("../commands");
const { needsReview } = require("../controls/guard");
const { cost } = require("../controls/cost");
const { machineDiagnostics } = require("../diagnostics");
const { displayPixels, normalizedToPoint } = require("../coordinates");
const { controlMap } = require("../controls/map");
const { listWorkflows } = require("../workflows");
const {
  formatCompactControls,
  diffControlLists,
  filterControls,
  publicControls,
} = require("../frame-ring");
const {
  annotateSomBgra,
  parseControlIndex,
} = require("../controls/som-annotator");
const { patchesDiffer } = require("../controls/win-capture");
const { createLoopDetector, batchSignature } = require("./loop-detector");
const { createSessionMemory } = require("./session-memory");
const { listAppShortcuts } = require("./app-shortcuts");
const { adviseRecovery } = require("./recovery-advisor");

function tryRequireElectronNativeImage() {
  try {
    return require("electron")?.nativeImage || null;
  } catch {
    return null;
  }
}

function createMcpController(deps) {
  const {
    app,
    screen,
    driver,
    guard,
    frameRing,
    controlLeases,
    sessionManager = null,
    loopDetector = createLoopDetector(),
    sessionMemory = createSessionMemory(),
    playbookLibrary = null,
    winCapture,
    winHooks,
    visibility,
    notes,
    mac,
    compositor,
    waylandOnly,
    config,
    whisper,
    tr,
    shared,
    frontApp,
    listWindows,
    displayState,
    followActiveScreen,
    desktopState,
    captureStill,
    releaseScreen,
    cacheDecodedImage,
    permissionState,
    reviewMode,
    reviewing,
    formatOcrLines,
    roundMs,
    delay,
    getState,
    runTask,
    stopTask,
    cancelTask,
    watchEscape,
    clearIdleTimer,
    beginDirect,
    endDirect,
    getEpoch,
    releaseKeys,
    executeDirect,
    finishDirect,
    getLastScrollAt,
    getCooldownUntil,
    isBusy,
    isVoice,
    isExecuting,
    sessionBus,
    resourceGuard,
    nativeImage = null,
    userDataDir,
    busStats,
  } = deps;

  function getSession(sessionId = null) {
    if (sessionManager) return sessionManager.get(sessionId);
    return {
      id: sessionId || "default",
      frameRing,
      controlLeases,
    };
  }

  function validateSourceFrame(session, sourceFrameId) {
    if (sourceFrameId == null) return null;
    const ref = session.frameRing.get(sourceFrameId);
    if (!ref) {
      throw Error(
        "Paused · The referenced frame is no longer available. Observe the screen again.",
      );
    }
    if (Date.now() - ref.capturedAt > 15000) {
      throw Error(
        "Paused · The referenced frame expired. Observe the screen again.",
      );
    }
    return ref;
  }

  function resolveControlSteps(
    rawSteps,
    { sourceFrameId = null, controlsLeaseId = null, sessionId = null } = {},
  ) {
    const session = getSession(sessionId);
    const resolvedByIndex = new Map();
    const leasedItems = [];
    const seenControls = new Set();
    const resolvedSteps = rawSteps.map((raw, index) => {
      const s = raw && typeof raw === "object" ? { ...raw } : raw;
      if (!s || s.controlId == null) return s;
      const res = session.controlLeases.resolve(s.controlId, {
        sourceFrameId,
        leaseId: controlsLeaseId,
      });
      if (!res.ok) {
        throw Error(
          "Paused · The referenced control is no longer available. Observe the screen again.",
        );
      }
      const { item, lease } = res;
      if (s.x != null || s.y != null) {
        if (
          !Number.isFinite(s.x) ||
          !Number.isFinite(s.y) ||
          s.x < item.left - 2 ||
          s.x > item.left + item.w + 2 ||
          s.y < item.top - 2 ||
          s.y > item.top + item.h + 2
        ) {
          throw Error(
            "Paused · Coordinates do not match the referenced control.",
          );
        }
      }
      s.x = item.x;
      s.y = item.y;
      resolvedByIndex.set(index, { controlId: s.controlId, item });
      for (const candidate of lease.items) {
        const key = candidate?.target?.control?.id ?? candidate;
        if (!seenControls.has(key)) {
          seenControls.add(key);
          leasedItems.push(candidate);
        }
      }
      return s;
    });
    return { steps: resolvedSteps, resolvedByIndex, leasedItems };
  }

  async function previewSteps(
    rawSteps,
    { sourceFrameId = null, controlsLeaseId = null, sessionId = null } = {},
  ) {
    const session = getSession(sessionId);
    validateSourceFrame(session, sourceFrameId);
    const cloned = Array.isArray(rawSteps)
      ? rawSteps.map((s) => (s && typeof s === "object" ? { ...s } : s))
      : rawSteps;
    const validated = validate(cloned, { requireEffect: true });
    const resolved = resolveControlSteps(validated, {
      sourceFrameId,
      controlsLeaseId,
      sessionId: session.id,
    });
    const steps = resolved.steps;
    const appInfo = await Promise.resolve(frontApp?.()).catch(() => null);
    const display = compositor ? null : shared();
    const bounds = compositor
      ? await driver.monitor().catch(() => null)
      : display?.bounds || null;
    let physicalBounds = null;
    if (!mac && !compositor && display) {
      try {
        physicalBounds = displayPixels(screen, driver, display);
      } catch {}
    }
    const scaleFactor = display?.scaleFactor ?? 1;
    const elevated =
      driver.isElevated?.() ??
      (typeof process.geteuid === "function" ? process.geteuid() === 0 : null);
    const mapPoint = (nx, ny) =>
      normalizedToPoint(nx, ny, {
        bounds,
        physicalBounds,
        scaleFactor,
        useDip: mac || compositor,
        dipToScreenPoint: (dip) => {
          try {
            return screen.dipToScreenPoint(dip);
          } catch {
            return dip;
          }
        },
      });
    const analyzed = steps.map((step, index) => {
      const bound = resolved.resolvedByIndex.get(index) || null;
      const item = bound?.item ?? null;
      const review = needsReview(step);
      const kind = review ? cost(step, { item, app: appInfo }) : null;
      const wouldAsk = review ? guard.asks(step, item, kind) : false;
      const unsupported =
        driver.gnome && step.action === "scroll" && Boolean(step.dx)
          ? "Horizontal scroll is not supported on GNOME."
          : null;
      const coordinates = mapPoint(step.x, step.y);
      const endCoordinates =
        step.action === "drag" ? mapPoint(step.x2, step.y2) : null;
      const warnings = [];
      if (step.action.includes("click") || step.action === "drag") {
        warnings.push(
          item
            ? "Control handle resolved from cached UIA lease; live UIA re-verification still runs at execution."
            : "Live UIA control lookup and target pixel checks only run during real execution.",
        );
      }
      if (step.action === "inspect") {
        warnings.push(
          "inspect queues a zoom only for internal AI turns; use opensky_observe with region for MCP.",
        );
      }
      return {
        index,
        step,
        ...(bound
          ? {
              control: {
                controlId: bound.controlId,
                role: item.role,
                name: item.name,
                ...(typeof item.target?.control?.state === "boolean"
                  ? { state: item.target.control.state }
                  : {}),
              },
            }
          : {}),
        needsReview: review,
        cost: kind,
        wouldAsk,
        ...(unsupported ? { unsupported } : {}),
        ...(coordinates ? { coordinates } : {}),
        ...(endCoordinates ? { endCoordinates } : {}),
        ...(warnings.length ? { warnings } : {}),
      };
    });
    return {
      ok: true,
      kind: "dry_run",
      dryRun: true,
      executed: false,
      preApproved: false,
      text: `Dry run validated ${analyzed.length} step(s).`,
      reviewMode: reviewMode(),
      activeApp: appInfo?.name || "",
      elevated,
      bounds,
      scaleFactor,
      steps: analyzed,
    };
  }

  async function act(
    steps,
    {
      includeImage = false,
      includeControls = false,
      compactControls = false,
      diffControls = false,
      controlQuery = null,
      dryRun = false,
      sourceFrameId = null,
      controlsLeaseId = null,
      sessionId = null,
    } = {},
  ) {
    if (dryRun)
      return previewSteps(steps, {
        sourceFrameId,
        controlsLeaseId,
        sessionId,
      });
    const session = getSession(sessionId);
    const prevControlsList =
      includeControls && diffControls
        ? (session.controlLeases.latest()?.list ?? null)
        : null;
    const cleanActQuery =
      typeof controlQuery === "string" && controlQuery.trim()
        ? controlQuery.trim()
        : null;
    const validatedSteps = validate(steps, { requireEffect: true });
    const resolved = resolveControlSteps(validatedSteps, {
      sourceFrameId,
      controlsLeaseId,
      sessionId: session.id,
    });
    if (Date.now() < getCooldownUntil()) {
      throw Error(
        "Paused · You just took control. Wait a moment and try again.",
      );
    }
    if (isBusy() || reviewing() || isExecuting() === getEpoch())
      throw Error("Paused · Another action is pending.");
    let priorObservation = null;
    if (sourceFrameId != null) {
      const ref = validateSourceFrame(session, sourceFrameId);
      priorObservation = {
        frame: ref.frame,
        at: ref.observedAt ?? 0,
      };
    } else if (
      session.frameRing.latest() &&
      Date.now() - session.frameRing.latest().capturedAt <= 15000
    ) {
      const latest = session.frameRing.latest();
      priorObservation = {
        frame: latest.frame,
        at: latest.observedAt ?? 0,
      };
    } else if (
      !sessionId &&
      guard.observation?.frame &&
      guard.now() - (guard.observation.at ?? 0) <= 15000
    ) {
      priorObservation = {
        frame: guard.observation.frame,
        at: guard.observation.at,
      };
    }
    cancelTask();
    watchEscape();
    clearIdleTimer();
    const token = getEpoch();
    const actStarted = performance.now();
    const timings = {
      parkMs: 0,
      baselineMs: 0,
      beforeMs: 0,
      inputMs: 0,
      settleMs: 0,
      postImageMs: 0,
      totalMs: 0,
      steps: resolved.steps.length,
    };
    const barState = beginDirect();
    sessionBus?.emit("task:start", {
      source: "mcp",
      steps: resolved.steps.length,
    });
    resourceGuard?.markBusy();
    try {
      await releaseKeys();
      if (token !== getEpoch()) throw Error("Cancelled");
      const parkStarted = performance.now();
      const needsPark = (() => {
        if (reviewing() || !barState.visible()) return false;
        if (!priorObservation) return true;
        if (resolved.steps.some((st) => st.action === "copy_region"))
          return true;
        const display = compositor ? null : shared();
        const bounds = display?.bounds;
        const barBounds = barState.bounds();
        if (!bounds || !barBounds) return true;
        const pad = 16;
        return resolved.steps.some((st) => {
          if (st.headless === true && st.controlId != null) return false;
          if (
            !st.action?.includes("click") &&
            st.action !== "drag" &&
            st.action !== "scroll"
          )
            return false;
          if (!Number.isFinite(st.x) || !Number.isFinite(st.y)) return true;
          const px = bounds.x + (st.x * bounds.width) / 1000;
          const py = bounds.y + (st.y * bounds.height) / 1000;
          return (
            px >= barBounds.x - pad &&
            px <= barBounds.x + barBounds.width + pad &&
            py >= barBounds.y - pad &&
            py <= barBounds.y + barBounds.height + pad
          );
        });
      })();
      if (needsPark && visibility?.park()) await delay(20);
      timings.parkMs = performance.now() - parkStarted;
      if (token !== getEpoch()) throw Error("Cancelled");
      const baselineStarted = performance.now();
      let baselineFrame;
      if (priorObservation) {
        baselineFrame = priorObservation.frame;
        await guard.observe(baselineFrame, false);
        if (token !== getEpoch()) throw Error("Cancelled");
        if (guard.observation) guard.observation.at = priorObservation.at;
      } else {
        baselineFrame = await captureStill("frame");
        if (token !== getEpoch()) throw Error("Cancelled");
        await guard.observe(baselineFrame, false);
        if (token !== getEpoch()) throw Error("Cancelled");
      }
      timings.baselineMs = performance.now() - baselineStarted;
      if (resolved.leasedItems.length > 0 && guard.observation) {
        guard.observation.map = Promise.resolve(resolved.leasedItems);
      }
      const dispatch = guard.bind(
        baselineFrame,
        (s, checkCapture) =>
          executeDirect(s, checkCapture, {
            resolvedByIndex: resolved.resolvedByIndex,
            timings,
            external: true,
          }),
        { allowMultiClick: true },
      );
      const result = await dispatch(resolved.steps);
      if (token !== getEpoch())
        return { ok: false, kind: "stopped", text: "Stopped" };
      const mutatesDesktop = resolved.steps.some(
        (s) => s.action !== "wait" && s.action !== "label",
      );
      if (mutatesDesktop) sessionManager?.invalidateOthers(session.id);
      let snapshotPayload = {};
      if (includeImage) {
        const postStarted = performance.now();
        const snap = await desktopState();
        const imageDataUrl = await captureStill("frame");
        if (token !== getEpoch())
          return { ok: false, kind: "stopped", text: "Stopped" };
        const display = compositor ? null : shared();
        const entry = session.frameRing.push({
          frame: imageDataUrl,
          capturedAt: Date.now(),
          observedAt: guard.now(),
          windowId: driver.active?.() ?? "",
          activeApp: snap.activeApp,
          displayId: display?.id ?? null,
          bounds: snap.bounds,
          scaleFactor: display?.scaleFactor ?? 1,
        });
        timings.postImageMs = performance.now() - postStarted;
        snapshotPayload = {
          ...snap,
          imageDataUrl,
          frameId: entry.frameId,
          capturedAt: entry.capturedAt,
          scaleFactor: entry.scaleFactor,
          displayId: entry.displayId,
        };
      }
      if (token !== getEpoch())
        return { ok: false, kind: "stopped", text: "Stopped" };
      const halted = Boolean(guard.unverified || guard.unverifiedClick);
      const notice = halted ? deps.unsure(tr, guard.reason) : null;
      const outcome = halted
        ? "unverified"
        : guard.lastOutcome?.status || "confirmed";
      const verification = guard.lastOutcome?.verification ?? null;
      const actAppName = frontApp()?.name || "";
      const loopWarning = mutatesDesktop
        ? loopDetector.record(session.id, {
            steps: resolved.steps,
            app: actAppName,
            outcome,
            visualChanged: !halted && outcome !== "unverified",
          })
        : null;
      if (mutatesDesktop) {
        sessionMemory.recordStep(session.id, {
          app: actAppName,
          actionSummary: resolved.steps.map((s) => s.action).join(","),
          targetSig: batchSignature(resolved.steps),
          outcome,
          visualChanged: !halted && outcome !== "unverified",
        });
      }
      if (token !== getEpoch())
        return { ok: false, kind: "stopped", text: "Stopped" };
      let postControlsPayload = {};
      let postControlsMs = 0;
      if (includeControls) {
        const ctrlT0 = performance.now();
        try {
          const bounds = guard.bounds();
          const raw =
            bounds && typeof guard.access?.run === "function"
              ? await guard.access.run("snapshot")
              : null;
          const items = raw && bounds ? controlMap(raw, bounds, false) : [];
          const lease = session.controlLeases.save({
            frameId: snapshotPayload.frameId ?? null,
            lastImageFrameId: session.frameRing.latest()?.frameId ?? null,
            items,
            truncated: Boolean(raw?.truncated),
            windowId: raw?.window || (driver.active?.() ?? ""),
            activeApp: actAppName,
            capturedAt: Date.now(),
            mode: "interactive",
          });
          const visibleList = cleanActQuery
            ? filterControls(lease.list, cleanActQuery)
            : lease.list;
          postControlsPayload = {
            controls: visibleList,
            ...(cleanActQuery ? { controlQuery: cleanActQuery } : {}),
            ...(compactControls
              ? { controlsCompact: formatCompactControls(visibleList) }
              : {}),
            ...(diffControls && prevControlsList
              ? {
                  controlsDiff: diffControlLists(prevControlsList, visibleList),
                }
              : {}),
            controlsReturned: visibleList.length,
            controlsTruncated: lease.truncated,
            controlsLeaseId: lease.leaseId,
            controlsFrameId: lease.frameId ?? null,
          };
        } catch {
          postControlsPayload = {
            controls: [],
            controlsReturned: 0,
            controlsTruncated: false,
          };
        } finally {
          postControlsMs = performance.now() - ctrlT0;
        }
      }
      timings.totalMs = performance.now() - actStarted;
      const roundedTimings = {
        parkMs: roundMs(timings.parkMs),
        baselineMs: roundMs(timings.baselineMs),
        beforeMs: roundMs(timings.beforeMs),
        inputMs: roundMs(timings.inputMs),
        settleMs: roundMs(timings.settleMs),
        postImageMs: roundMs(timings.postImageMs),
        ...(includeControls ? { postControlsMs: roundMs(postControlsMs) } : {}),
        totalMs: roundMs(timings.totalMs),
        steps: timings.steps,
      };
      finishDirect(result || tr("Done"), endDirect() ? "done" : "reply");
      resourceGuard?.markIdle();
      resourceGuard?.checkPressure?.();
      const recovery = adviseRecovery({
        outcome,
        kind: halted ? "notice" : "done",
        loopWarning,
        hadTypeStep:
          Array.isArray(steps) &&
          steps.some((s) => s?.action === "type" && !s?.headless),
      });
      return {
        ok: !halted,
        kind: halted ? "notice" : "done",
        outcome,
        ...(verification ? { verification } : {}),
        ...(loopWarning?.looping ? { loopWarning } : {}),
        ...(recovery ? { recovery } : {}),
        timings: roundedTimings,
        text: notice
          ? [notice.title, notice.text].filter(Boolean).join(": ")
          : result || "Executed",
        ...(sessionId ? { sessionId: session.id } : {}),
        ...(notice ? { notice } : {}),
        ...snapshotPayload,
        ...postControlsPayload,
      };
    } catch (e) {
      if (token === getEpoch()) stopTask(e.message);
      const msg = e?.message || "Failed";
      const errKind = msg.startsWith("Paused")
        ? "paused"
        : msg === "Cancelled" || msg === "Action cancelled"
          ? "stopped"
          : "error";
      const recovery = adviseRecovery({
        outcome: "failed",
        kind: errKind,
        blockingModal: e?.blockingModal ?? null,
        text: msg,
      });
      sessionBus?.emit("task:paused", { source: "mcp", reason: msg });
      resourceGuard?.markIdle();
      return {
        ok: false,
        kind: errKind,
        outcome: "failed",
        ...(e?.blockingModal ? { blockingModal: e.blockingModal } : {}),
        ...(recovery ? { recovery } : {}),
        text: msg,
      };
    }
  }

  function diagnostics() {
    const current = compositor ? null : shared();
    const allDisplays = compositor
      ? []
      : (screen.getAllDisplays?.() ?? [current].filter(Boolean));
    const base = machineDiagnostics({
      platform: process.platform,
      version: app.getVersion(),
      elevated:
        driver.isElevated?.() ??
        (typeof process.geteuid === "function"
          ? process.geteuid() === 0
          : null),
      displays: allDisplays.map((d) => {
        let physicalBounds = null;
        if (!mac && d) {
          try {
            physicalBounds = displayPixels(screen, driver, d);
          } catch {}
        }
        return {
          id: d?.id ?? null,
          primary: d?.id === screen.getPrimaryDisplay?.()?.id,
          bounds: d?.bounds ?? null,
          physicalBounds,
          scaleFactor: d?.scaleFactor ?? 1,
        };
      }),
      selectedDisplayId: current?.id ?? null,
      uia: guard.access?.adapter?.stats?.() ?? null,
      inputMonitor: {
        enabled: process.platform === "win32" && !waylandOnly,
        failed: Boolean(winHooks.failed?.()),
      },
      permissions: permissionState(),
      voice: {
        enabled: config.voice !== false,
        packaged: Boolean(whisper),
        active: isVoice(),
      },
      workflows: listWorkflows(userDataDir),
    });
    return {
      ...base,
      ...(resourceGuard ? { resources: resourceGuard.stats() } : {}),
      ...(sessionManager ? { sessions: sessionManager.stats() } : {}),
      sessionMemory: sessionMemory.stats(),
      ...(playbookLibrary ? { playbooks: playbookLibrary.stats() } : {}),
      ...(busStats ? { bus: busStats() } : {}),
    };
  }

  async function observe({
    includeImage = true,
    region = null,
    includeControls = false,
    includeOcrText = false,
    includeWindows = false,
    controlsMode = "interactive",
    controlRootId = null,
    controlQuery = null,
    controlsLeaseId = null,
    compactControls = false,
    diffControls = false,
    annotate = false,
    sessionId = null,
  } = {}) {
    const session = getSession(sessionId);
    const prevControlsList =
      includeControls && diffControls
        ? (session.controlLeases.latest()?.list ?? null)
        : null;
    const obsGen = sessionManager?.getGeneration?.(session.id) ?? 0;
    const isStaleObs = () =>
      sessionManager?.getGeneration?.(session.id) !== undefined &&
      sessionManager.getGeneration(session.id) !== obsGen;
    const observeStarted = performance.now();
    let parkMs = 0,
      captureMs = 0,
      controlsMs = 0,
      ocrMs = 0;
    followActiveScreen();
    const snapshot = await desktopState();
    const windowsList = includeWindows ? listWindows() : undefined;
    const display = compositor ? null : shared();
    const displayId = display?.id ?? null;
    const scaleFactor = display?.scaleFactor ?? 1;
    const capturedAt = Date.now();
    const includeContainers = controlsMode === "skeleton";
    const appShortcutsCount = listAppShortcuts(snapshot.activeApp).length;
    const appContextExtras = () => {
      const extra = {};
      if (appShortcutsCount > 0) extra.appShortcutsCount = appShortcutsCount;
      if (playbookLibrary) {
        const pb = playbookLibrary.formatForPrompt(snapshot.activeApp, {
          limit: 4,
          maxChars: 400,
        });
        if (pb) extra.playbooks = pb;
      }
      return extra;
    };
    const runOcr = async (shot, activeRegion) => {
      if (!includeOcrText) return null;
      if (!guard.access?.can?.("ocr")) {
        return { items: [], truncated: false, status: "unavailable" };
      }
      const t0 = performance.now();
      try {
        let bitmap = shot?.bitmap ?? null;
        let width = shot?.width ?? 0;
        let height = shot?.height ?? 0;
        if (
          !bitmap &&
          process.platform === "win32" &&
          !compositor &&
          display &&
          winCapture.available()
        ) {
          const parkStarted = performance.now();
          const shouldRestore = visibility?.park();
          if (shouldRestore) await delay(20);
          parkMs += performance.now() - parkStarted;
          let grab = null;
          try {
            const phys = displayPixels(screen, driver, display);
            grab = activeRegion
              ? winCapture.captureCrop(phys, activeRegion, { encode: false })
              : winCapture.captureFrame(phys, { maxDim: 1440, encode: false });
          } finally {
            if (shouldRestore) visibility.restore();
          }
          if (grab) {
            bitmap = grab.bitmap;
            width = grab.width;
            height = grab.height;
          }
        }
        if (!bitmap || !width || !height)
          return { items: [], truncated: false, status: "capture_failed" };
        const words = await guard.access.ocr({
          width,
          height,
          bgra: bitmap.toString("base64"),
        });
        return {
          ...formatOcrLines(words, width, height, activeRegion),
          status: "ok",
        };
      } catch {
        return { items: [], truncated: false, status: "error" };
      } finally {
        ocrMs = performance.now() - t0;
      }
    };
    const captureControls = async () => {
      if (!includeControls) return null;
      const t0 = performance.now();
      let rootId = null;
      if (controlRootId != null) {
        const resolved = session.controlLeases.resolve(controlRootId, {
          leaseId: controlsLeaseId,
        });
        if (!resolved.ok) {
          throw Object.assign(
            Error(
              "The referenced controlRootId is no longer available. Observe the screen again.",
            ),
            { status: 400 },
          );
        }
        rootId = resolved.item?.target?.control?.id ?? null;
        if (!rootId) {
          throw Object.assign(
            Error("The referenced controlRootId cannot be expanded."),
            { status: 400 },
          );
        }
      }
      try {
        const bounds = guard.bounds();
        const snapOpts = {
          ...(controlsMode !== "interactive" ? { mode: controlsMode } : {}),
          ...(rootId ? { rootId } : {}),
        };
        const raw = bounds
          ? await guard.access.run(
              "snapshot",
              Object.keys(snapOpts).length ? snapOpts : undefined,
            )
          : null;
        const items =
          raw && bounds
            ? controlMap(raw, bounds, false, { includeContainers })
            : [];
        return {
          items,
          truncated: Boolean(raw?.truncated),
          windowId: raw?.window || (driver.active?.() ?? ""),
        };
      } catch {
        return {
          items: [],
          truncated: false,
          windowId: driver.active?.() ?? "",
        };
      } finally {
        controlsMs = performance.now() - t0;
      }
    };
    const buildTimings = () => ({
      parkMs: roundMs(parkMs),
      captureMs: roundMs(captureMs),
      controlsMs: roundMs(controlsMs),
      ...(includeOcrText ? { ocrMs: roundMs(ocrMs) } : {}),
      totalMs: roundMs(performance.now() - observeStarted),
    });
    const grabShot = async (activeRegion) => {
      const t0 = performance.now();
      try {
        if (
          process.platform === "win32" &&
          !compositor &&
          display &&
          winCapture.available()
        ) {
          try {
            const phys = displayPixels(screen, driver, display);
            const shot = activeRegion
              ? winCapture.captureCrop(phys, activeRegion)
              : winCapture.captureFrame(phys, { maxDim: 1440, quality: 78 });
            if (shot?.dataUrl) {
              if (!activeRegion)
                cacheDecodedImage?.(shot.dataUrl, shot.image, shot.bitmap);
              return shot;
            }
          } catch {}
        }
        const dataUrl = await captureStill(
          activeRegion ? "crop" : "frame",
          activeRegion,
        );
        return { dataUrl, bitmap: null, width: 0, height: 0 };
      } finally {
        captureMs = performance.now() - t0;
      }
    };
    const cleanQuery =
      typeof controlQuery === "string" && controlQuery.trim()
        ? controlQuery.trim()
        : null;
    const formatLease = (lease) => {
      if (!lease) return {};
      const visibleList = cleanQuery
        ? filterControls(lease.list, cleanQuery)
        : lease.list;
      return {
        controls: visibleList,
        ...(cleanQuery ? { controlQuery: cleanQuery } : {}),
        ...(compactControls
          ? { controlsCompact: formatCompactControls(visibleList) }
          : {}),
        ...(diffControls && prevControlsList
          ? {
              controlsDiff: diffControlLists(prevControlsList, visibleList),
            }
          : {}),
        controlsReturned: visibleList.length,
        controlsTruncated: lease.truncated,
        controlsLeaseId: lease.leaseId,
        controlsMode,
        ...(controlRootId ? { controlRootId } : {}),
      };
    };
    const formatOcr = (ocr) =>
      ocr
        ? {
            ocrText: ocr.items,
            ...(ocr.status ? { ocrStatus: ocr.status } : {}),
            ...(ocr.truncated ? { ocrTruncated: true } : {}),
          }
        : {};
    if (!includeImage) {
      const [ctrl, ocr] = await Promise.all([
        captureControls(),
        includeOcrText ? runOcr(null, region) : Promise.resolve(null),
      ]);
      const lease =
        ctrl && !isStaleObs()
          ? session.controlLeases.save({
              frameId: null,
              lastImageFrameId: session.frameRing.latest()?.frameId ?? null,
              items: ctrl.items,
              truncated: ctrl.truncated,
              windowId: ctrl.windowId,
              activeApp: snapshot.activeApp,
              capturedAt,
              mode: controlsMode,
              rootControlId: controlRootId,
              includeContainers,
            })
          : null;
      resourceGuard?.checkPressure?.();
      return {
        ...snapshot,
        ...(region ? { region } : {}),
        ...(sessionId ? { sessionId: session.id } : {}),
        capturedAt,
        displayId,
        scaleFactor,
        latestFrameId: session.frameRing.latest()?.frameId ?? null,
        controlsFrameId: lease?.frameId ?? null,
        timings: buildTimings(),
        ...(windowsList ? { windows: windowsList } : {}),
        ...appContextExtras(),
        ...formatOcr(ocr),
        ...formatLease(lease),
      };
    }
    const parkStarted = performance.now();
    const shouldRestore = visibility?.park();
    if (shouldRestore) await delay(20);
    parkMs = performance.now() - parkStarted;
    try {
      if (region) {
        const [shot, ctrl] = await Promise.all([
          grabShot(region),
          captureControls(),
        ]);
        const ocr = includeOcrText ? await runOcr(shot, region) : null;
        const lease = ctrl
          ? session.controlLeases.save({
              frameId: null,
              lastImageFrameId: session.frameRing.latest()?.frameId ?? null,
              items: ctrl.items,
              truncated: ctrl.truncated,
              windowId: ctrl.windowId,
              activeApp: snapshot.activeApp,
              capturedAt,
              mode: controlsMode,
              rootControlId: controlRootId,
              includeContainers,
            })
          : null;
        return {
          ...snapshot,
          region,
          ...(sessionId ? { sessionId: session.id } : {}),
          imageDataUrl: shot.dataUrl,
          capturedAt,
          displayId,
          scaleFactor,
          latestFrameId: session.frameRing.latest()?.frameId ?? null,
          controlsFrameId: lease?.frameId ?? null,
          timings: buildTimings(),
          ...(windowsList ? { windows: windowsList } : {}),
          ...formatOcr(ocr),
          ...formatLease(lease),
        };
      }
      const lastScrollAt = getLastScrollAt();
      const sinceScroll = Date.now() - lastScrollAt;
      if (lastScrollAt > 0 && sinceScroll >= 0 && sinceScroll < 250) {
        await delay(Math.min(120, 250 - sinceScroll));
      }
      const canParallelControls = includeControls && !controlRootId;
      const [shot, parallelCtrl] = canParallelControls
        ? await Promise.all([grabShot(null), captureControls()])
        : [await grabShot(null), null];
      const imageDataUrl = shot.dataUrl;
      const stale = isStaleObs();
      if (!stale && !isBusy() && !reviewing()) {
        await guard.observe(imageDataUrl, false).catch(() => {});
      }
      const entry = !stale
        ? session.frameRing.push({
            frame: imageDataUrl,
            capturedAt,
            observedAt: guard.now(),
            windowId: driver.active?.() ?? "",
            activeApp: snapshot.activeApp,
            displayId,
            bounds: snapshot.bounds,
            scaleFactor,
          })
        : null;
      const [ctrl, ocr] = await Promise.all([
        parallelCtrl ? Promise.resolve(parallelCtrl) : captureControls(),
        includeOcrText ? runOcr(shot, null) : Promise.resolve(null),
      ]);
      const lease =
        ctrl && !isStaleObs() && entry
          ? session.controlLeases.save({
              frameId: entry.frameId,
              items: ctrl.items,
              truncated: ctrl.truncated,
              windowId: ctrl.windowId,
              activeApp: snapshot.activeApp,
              capturedAt: entry.capturedAt,
              mode: controlsMode,
              rootControlId: controlRootId,
              includeContainers,
            })
          : null;
      let outputImageDataUrl = imageDataUrl;
      let annotated = false;
      const somList =
        annotate && includeControls && lease
          ? cleanQuery
            ? filterControls(lease.list, cleanQuery)
            : lease.list
          : [];
      if (
        annotate &&
        includeControls &&
        lease &&
        somList.length > 0 &&
        shot?.bitmap &&
        shot.width > 0 &&
        shot.height > 0
      ) {
        const boxes = somList.slice(0, 64).map((c, i) => ({
          labelNum: parseControlIndex(c.controlId, i + 1),
          left: c.left,
          top: c.top,
          w: c.w,
          h: c.h,
        }));
        const annotatedBuf = annotateSomBgra(
          shot.bitmap,
          shot.width,
          shot.height,
          boxes,
        );
        const imgApi = nativeImage || tryRequireElectronNativeImage();
        if (imgApi?.createFromBitmap) {
          const annotatedImg = imgApi.createFromBitmap(annotatedBuf, {
            width: shot.width,
            height: shot.height,
          });
          if (annotatedImg && !annotatedImg.isEmpty?.()) {
            outputImageDataUrl =
              "data:image/jpeg;base64," +
              annotatedImg.toJPEG(78).toString("base64");
            annotated = true;
          }
        }
      }
      if (!isBusy() && !isVoice() && !compositor) releaseScreen();
      resourceGuard?.checkPressure?.();
      return {
        ...snapshot,
        ...(sessionId ? { sessionId: session.id } : {}),
        imageDataUrl: outputImageDataUrl,
        ...(annotated ? { annotated: true } : {}),
        ...(entry
          ? {
              frameId: entry.frameId,
              capturedAt: entry.capturedAt,
            }
          : { capturedAt, stale: true }),
        displayId,
        scaleFactor,
        timings: buildTimings(),
        ...(windowsList ? { windows: windowsList } : {}),
        ...appContextExtras(),
        ...formatOcr(ocr),
        ...formatLease(lease),
        ...(lease ? { controlsFrameId: lease.frameId } : {}),
      };
    } finally {
      if (shouldRestore) visibility.restore();
    }
  }

  async function waitFor({
    waitFor: spec = null,
    includeImage = true,
    region = null,
    includeControls = false,
    includeOcrText = false,
    includeWindows = false,
    controlsMode = "interactive",
    controlRootId = null,
    controlQuery = null,
    controlsLeaseId = null,
    compactControls = false,
    diffControls = false,
    annotate = false,
    sessionId = null,
  } = {}) {
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
      throw Object.assign(Error("waitFor must be an object."), { status: 400 });
    }
    const wantApp =
      typeof spec.activeApp === "string" && spec.activeApp.trim()
        ? spec.activeApp.trim().toLowerCase()
        : null;
    const wantControl =
      typeof spec.controlName === "string" && spec.controlName.trim()
        ? spec.controlName.trim().toLowerCase()
        : null;
    const wantControlQuery =
      typeof spec.controlQuery === "string" && spec.controlQuery.trim()
        ? spec.controlQuery.trim()
        : null;
    const wantOcr =
      typeof spec.ocrText === "string" && spec.ocrText.trim()
        ? spec.ocrText.trim().toLowerCase()
        : null;
    const wantVisual = spec.visualChange === true;
    if (
      !wantApp &&
      !wantControl &&
      !wantControlQuery &&
      !wantOcr &&
      !wantVisual
    ) {
      throw Object.assign(
        Error(
          "waitFor requires at least one condition (activeApp, controlName, controlQuery, ocrText, or visualChange).",
        ),
        { status: 400 },
      );
    }
    const rawTimeout =
      spec.timeoutMs === undefined ? 5000 : Number(spec.timeoutMs);
    if (
      !Number.isFinite(rawTimeout) ||
      rawTimeout < 100 ||
      rawTimeout > 15000
    ) {
      throw Object.assign(
        Error("waitFor.timeoutMs must be between 100 and 15000."),
        { status: 400 },
      );
    }
    const rawPoll = spec.pollMs === undefined ? 150 : Number(spec.pollMs);
    if (!Number.isFinite(rawPoll) || rawPoll < 50 || rawPoll > 1000) {
      throw Object.assign(
        Error("waitFor.pollMs must be between 50 and 1000."),
        { status: 400 },
      );
    }
    const timeoutMs = Math.round(rawTimeout);
    const pollMs = Math.round(rawPoll);
    const session = getSession(sessionId);
    const startEpoch = getEpoch();
    const started = performance.now();

    let baselineFrame = null;
    let baselineShot = null;
    if (wantVisual && spec.sourceFrameId != null) {
      if (!Number.isInteger(spec.sourceFrameId) || spec.sourceFrameId < 1) {
        throw Object.assign(
          Error("waitFor.sourceFrameId must be a positive integer."),
          { status: 400 },
        );
      }
      const ref = session.frameRing.get(spec.sourceFrameId);
      if (!ref || Date.now() - ref.capturedAt > 15000) {
        throw Object.assign(
          Error(
            "Paused · waitFor sourceFrameId is unavailable or expired. Observe the screen again.",
          ),
          { status: 409 },
        );
      }
      baselineFrame = ref.frame;
    }

    const observeOpts = {
      includeImage,
      region,
      includeControls,
      includeOcrText,
      includeWindows,
      controlsMode,
      controlRootId,
      controlQuery,
      controlsLeaseId,
      compactControls,
      diffControls,
      annotate,
      sessionId,
    };

    const probeShot = async () => {
      const display = compositor ? null : shared();
      if (
        process.platform === "win32" &&
        !compositor &&
        display &&
        winCapture.available()
      ) {
        try {
          const phys = displayPixels(screen, driver, display);
          const shot = region
            ? winCapture.captureCrop(phys, region, { encode: !baselineShot })
            : winCapture.captureFrame(phys, {
                maxDim: 1440,
                quality: 78,
                encode: !baselineShot,
              });
          if (shot?.bitmap) return shot;
        } catch {}
      }
      const dataUrl = await captureStill(region ? "crop" : "frame", region);
      return { dataUrl, bitmap: null, width: 0, height: 0 };
    };

    let attempts = 0;
    while (true) {
      if (getEpoch() !== startEpoch) {
        return {
          ok: false,
          kind: "stopped",
          ...(sessionId ? { sessionId: session.id } : {}),
          waitFor: {
            matched: false,
            reason: "stopped",
            attempts,
            elapsedMs: roundMs(performance.now() - started),
          },
        };
      }
      attempts++;
      let matched = true;
      let probeSnapshot = null;

      if (wantApp) {
        probeSnapshot = await desktopState();
        const currentApp = String(probeSnapshot?.activeApp || "").toLowerCase();
        if (!currentApp.includes(wantApp)) matched = false;
      }
      if (matched && (wantControl || wantControlQuery)) {
        const bounds = guard.bounds();
        const includeContainers = controlsMode === "skeleton";
        const snapOpts =
          controlsMode !== "interactive" ? { mode: controlsMode } : undefined;
        let items = [];
        try {
          const raw = bounds
            ? await guard.access.run("snapshot", snapOpts)
            : null;
          items =
            raw && bounds
              ? controlMap(raw, bounds, false, { includeContainers })
              : [];
        } catch {}
        if (
          wantControl &&
          !items.some((c) =>
            String(c?.name || "")
              .toLowerCase()
              .includes(wantControl),
          )
        ) {
          matched = false;
        }
        if (matched && wantControlQuery) {
          const projected = publicControls(items, 96, {
            includeContainers,
          }).list;
          if (!filterControls(projected, wantControlQuery).length) {
            matched = false;
          }
        }
      }
      let currentShot = null;
      if (matched && (wantVisual || wantOcr)) {
        currentShot = await probeShot();
      }
      if (matched && wantVisual) {
        if (!baselineFrame && !baselineShot) {
          baselineFrame = currentShot?.dataUrl ?? null;
          baselineShot = currentShot?.bitmap ? currentShot : null;
          matched = false;
        } else if (baselineShot?.bitmap && currentShot?.bitmap) {
          matched = patchesDiffer(baselineShot, currentShot);
        } else if (baselineFrame != null && currentShot?.dataUrl != null) {
          matched = currentShot.dataUrl !== baselineFrame;
        } else {
          matched = false;
        }
      }
      if (matched && wantOcr) {
        if (!guard.access?.can?.("ocr")) {
          matched = false;
        } else {
          let found = false;
          try {
            let shotForOcr = currentShot;
            if (
              (!shotForOcr?.bitmap ||
                !shotForOcr.width ||
                !shotForOcr.height) &&
              process.platform === "win32" &&
              !compositor &&
              winCapture.available()
            ) {
              const display = shared();
              if (display) {
                const phys = displayPixels(screen, driver, display);
                shotForOcr = region
                  ? winCapture.captureCrop(phys, region, { encode: false })
                  : winCapture.captureFrame(phys, {
                      maxDim: 1440,
                      encode: false,
                    });
              }
            }
            if (shotForOcr?.bitmap && shotForOcr.width && shotForOcr.height) {
              const words = await guard.access.ocr({
                width: shotForOcr.width,
                height: shotForOcr.height,
                bgra: shotForOcr.bitmap.toString("base64"),
              });
              const ocrRes = formatOcrLines(
                words,
                shotForOcr.width,
                shotForOcr.height,
                region,
              );
              found = (ocrRes.items || []).some((item) =>
                String(item?.text || "")
                  .toLowerCase()
                  .includes(wantOcr),
              );
            }
          } catch {}
          if (!found) matched = false;
        }
      }

      if (getEpoch() !== startEpoch) {
        return {
          ok: false,
          kind: "stopped",
          ...(sessionId ? { sessionId: session.id } : {}),
          waitFor: {
            matched: false,
            reason: "stopped",
            attempts,
            elapsedMs: roundMs(performance.now() - started),
          },
        };
      }
      if (matched) {
        const obs = await observe(observeOpts);
        return {
          ...obs,
          waitFor: {
            matched: true,
            reason: "matched",
            attempts,
            elapsedMs: roundMs(performance.now() - started),
          },
        };
      }
      const remaining = timeoutMs - (performance.now() - started);
      if (remaining <= 0) break;
      await delay(Math.min(pollMs, remaining));
    }

    if (getEpoch() !== startEpoch) {
      return {
        ok: false,
        kind: "stopped",
        ...(sessionId ? { sessionId: session.id } : {}),
        waitFor: {
          matched: false,
          reason: "stopped",
          attempts,
          elapsedMs: roundMs(performance.now() - started),
        },
      };
    }
    const obs = await observe(observeOpts);
    return {
      ...obs,
      waitFor: {
        matched: false,
        reason: "timeout",
        attempts,
        elapsedMs: roundMs(performance.now() - started),
      },
    };
  }

  return {
    state: getState,
    submit: (text) => runTask(text),
    act,
    halt: (opts = {}) => stopTask("", { cancelNote: true, ...opts }),
    clearSession: (sid) => {
      sessionManager?.clearSession?.(sid);
      loopDetector?.reset?.(sid);
      sessionMemory?.reset?.(sid);
    },
    diagnostics,
    workflows: () => listWorkflows(userDataDir),
    observe,
    waitFor,
    notes,
    playbooks: playbookLibrary,
    resolveControlSteps,
    previewSteps,
  };
}

module.exports = { createMcpController };
