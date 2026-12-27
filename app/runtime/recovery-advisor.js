// Deterministic System-2 structured recovery advisor inspired by UI-TARS / RoTS.
// Maps execution outcomes, guards, and loop warnings to actionable next strategies
// without invoking extra model calls or auto-retrying side effects.

function adviseRecovery({
  outcome = "confirmed",
  kind = "done",
  loopWarning = null,
  blockingModal = null,
  hadTypeStep = false,
  text = "",
} = {}) {
  const msg = typeof text === "string" ? text : "";
  if (blockingModal) {
    return {
      strategy: "dismiss_modal",
      reason: "A blocking modal dialog is intercepting the target window.",
      suggestedNext:
        "Inspect the modal dialog carefully and resolve or dismiss it before retrying.",
    };
  }
  if (
    kind === "uipi_blocked" ||
    /higher integrity|administrator|elevated/i.test(msg)
  ) {
    return {
      strategy: "elevate_or_handoff",
      reason: "Target window runs at a higher Windows integrity level (UIPI).",
      suggestedNext:
        "Ask the user to handle the elevated window directly or switch to a standard-privilege app.",
    };
  }
  if (outcome === "visual_drift" || /target.*changed/i.test(msg)) {
    return {
      strategy: "reobserve_fresh",
      reason: "Target pixels changed between observation and execution.",
      suggestedNext:
        "Call opensky_observe for a fresh frame and verify the target location before acting again.",
    };
  }
  if (outcome === "window_changed") {
    return {
      strategy: "refocus_or_reobserve",
      reason: "Foreground window changed mid-batch.",
      suggestedNext:
        "Re-observe the screen and confirm window focus before issuing remaining steps.",
    };
  }
  if (loopWarning?.looping) {
    const isStagnation = loopWarning.kind === "stagnation";
    return {
      strategy: "break_loop",
      reason: isStagnation
        ? "Consecutive actions produced no visible screen change."
        : `Repeating action cycle detected (period ${loopWarning.period || 1}).`,
      suggestedNext: isStagnation
        ? "Try a different control, keyboard shortcut, or scroll/focus step instead of repeating."
        : "Break the loop by re-observing with controls/OCR and choosing an alternative workflow.",
    };
  }
  if (outcome === "unverified" && hadTypeStep) {
    return {
      strategy: "retry_type_with_paste",
      reason:
        "Typing produced no visible change; an active Windows IME or editor may have intercepted synthetic keystrokes.",
      suggestedNext:
        "Retry the type step with clipboard paste or headless UIA setValue, or confirm input focus first.",
    };
  }
  if (outcome === "unverified") {
    return {
      strategy: "verify_or_fallback_uia",
      reason:
        "Action was dispatched but no post-action visual change was confirmed.",
      suggestedNext:
        "Observe with includeControls or OCR to verify state; prefer headless UIA controlId invocation if supported.",
    };
  }
  if (kind === "stopped") {
    return {
      strategy: "wait_for_user",
      reason: "Execution stopped due to cancellation or user takeover.",
      suggestedNext:
        "Do not resume automatically; wait for explicit user confirmation.",
    };
  }
  if (outcome === "confirmed") {
    return null;
  }
  return {
    strategy: "reobserve_and_replan",
    reason: msg || "Previous step did not succeed.",
    suggestedNext:
      "Capture a fresh observation and re-plan the next minimal action.",
  };
}

module.exports = { adviseRecovery };
