// Strict sequential multi-task queue modeled after freefall's tasks/queue.py.
// Only explicit lists of 2-20 independent tasks split; procedural headings
// like "Steps:" / "步骤:" keep the entire prompt as a single task.
const MAX_ITEMS = 20;
const ITEM_RE = /^\s*(?:\d{1,2}[.)]|[-*•])\s+(\S.*?)\s*$/;
const HEADING_RE =
  /^\s*(?:please[,\s]+)?(?:(?:do|run)\s+(?:these|the following)(?:\s+(?:tasks|things))?|tasks?|to-?dos?|任务|待办)\s*[:：]?\s*$/i;
const KEEP_GOING_RE =
  /^\s*(?:keep\s+going|continue)(?:\s+even)?\s+if\s+(?:one|a\s+task|any(?:\s+task)?|something|it)\s+(?:fails?|errors?|is\s+refused|goes\s+wrong)[.!\s]*$|^\s*(?:失败|出错)(?:后|时)?继续[。！!\s]*$/i;

function splitTaskList(text) {
  if (typeof text !== "string") return null;
  const lines = text.split(/\r?\n/).filter((ln) => ln.trim());
  if (lines.length < 2) return null;
  const items = [];
  let keepGoing = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const match = ITEM_RE.exec(line);
    if (match) {
      items.push(match[1]);
      continue;
    }
    if (i === lines.length - 1 && KEEP_GOING_RE.test(line)) {
      keepGoing = true;
      continue;
    }
    if (i === 0 && HEADING_RE.test(line)) {
      continue;
    }
    return null;
  }
  if (items.length < 2 || items.length > MAX_ITEMS) return null;
  return { items, keepGoing };
}

function isHardStop(result) {
  if (!result) return false;
  if (result.stopped || result.cancelled || result.paused || result.refused)
    return true;
  const msg = String(result.message || result.text || "");
  return /^(?:Paused\b|Cancelled\b|Action cancelled\b|Stopped\b)/i.test(msg);
}

async function runTaskQueue(taskList, { runOne, isStopped = () => false }) {
  const results = [];
  let aborted = false;
  for (let i = 0; i < taskList.items.length; i++) {
    if (isStopped()) {
      aborted = true;
      break;
    }
    const item = taskList.items[i];
    let res;
    try {
      res = await runOne(item, i, taskList.items.length);
    } catch (error) {
      res = { ok: false, message: error?.message || "Failed" };
    }
    results.push({ index: i + 1, task: item, ...(res || { ok: true }) });
    if (isStopped() || isHardStop(res)) {
      aborted = true;
      break;
    }
    if (res?.ok === false && !taskList.keepGoing) {
      break;
    }
  }
  const doneCount = results.filter((r) => r.ok !== false).length;
  return {
    ok: !aborted && doneCount === taskList.items.length,
    aborted,
    completed: doneCount,
    total: taskList.items.length,
    results,
  };
}

module.exports = { splitTaskList, runTaskQueue, MAX_ITEMS };
