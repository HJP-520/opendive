const { mutates } = require("../controls/guard");

const BUILTIN_ACTIONS = {
  click: { pointer: true, label: "Clicking" },
  double_click: { pointer: true, label: "Clicking" },
  right_click: { pointer: true, label: "Clicking" },
  middle_click: { pointer: true, label: "Clicking" },
  move: { pointer: false, label: "Moving the mouse" },
  drag: { pointer: true, label: "Dragging" },
  hold: {
    pointer: (step) => Boolean(step?.text?.startsWith("mouse_")),
    label: "Holding input",
  },
  release: {
    pointer: (step) => Boolean(step?.text?.startsWith("mouse_")),
    label: "Releasing input",
  },
  type: { pointer: false, label: "Typing" },
  press: { pointer: false, label: "Pressing keys" },
  scroll: { pointer: true, label: "Scrolling" },
  open: {
    pointer: false,
    skipCheck: true,
    label: (step, tr) =>
      tr("Opening {name}", {
        name: String(step?.text || "").replace(/^\w/, (c) => c.toUpperCase()),
      }),
  },
  wait: { pointer: false, overlayOnly: true, label: "Working" },
  label: {
    pointer: false,
    overlayOnly: true,
    skipCheck: true,
    label: "Working",
  },
  box: {
    pointer: false,
    overlayOnly: true,
    skipCheck: true,
    label: "Working",
  },
  line: {
    pointer: false,
    overlayOnly: true,
    skipCheck: true,
    label: "Working",
  },
  copy_region: { pointer: false, label: "Taking a screenshot" },
  inspect: {
    pointer: false,
    overlayOnly: true,
    skipCheck: true,
    label: "Looking at your screen",
  },
  record: { pointer: false, skipCheck: true, label: "Recording" },
};

function createActionRegistry(initial = BUILTIN_ACTIONS) {
  const actions = new Map(Object.entries(initial));

  const register = (name, spec) => {
    if (typeof name !== "string" || !name.trim() || !spec) {
      throw Error("Invalid action registration.");
    }
    actions.set(name, spec);
  };

  const get = (name) => actions.get(name) ?? null;

  const isPointerInput = (step) => {
    const spec = get(step?.action);
    if (!spec) return false;
    return typeof spec.pointer === "function"
      ? Boolean(spec.pointer(step))
      : Boolean(spec.pointer);
  };

  const isOverlayOnly = (step) => Boolean(get(step?.action)?.overlayOnly);
  const skipsInitialCheck = (step) => Boolean(get(step?.action)?.skipCheck);
  const isMutating = (step) => {
    const spec = get(step?.action);
    if (spec && typeof spec.mutates === "boolean") return spec.mutates;
    return mutates(step);
  };

  const describe = (step, tr = (text) => text) => {
    const spec = get(step?.action);
    if (!spec?.label) return tr("Working");
    return typeof spec.label === "function"
      ? spec.label(step, tr)
      : tr(spec.label);
  };

  return {
    register,
    get,
    list: () => [...actions.keys()],
    isPointerInput,
    isOverlayOnly,
    skipsInitialCheck,
    isMutating,
    describe,
  };
}

module.exports = { BUILTIN_ACTIONS, createActionRegistry };
