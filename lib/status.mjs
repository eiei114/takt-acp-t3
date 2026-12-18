// What the chat shows about the manager's work, and replies that come while no prompt is open.
//
// A T3 Code thread shows a turn as Working, but not what the manager is doing. The agent shows
// a status item (an ACP tool call) while it starts or connects to the manager, and while the
// manager handles this chat's message: waiting behind other work, thinking, writing the reply,
// or running a tool. Its title follows the manager's activity.
//
// The manager also replies with no prompt open: patrols, task results, messages from the TUI or
// Slack. ACP lets an agent send session/update at any time, but a client shows it only when it
// expects it. So both sides say so in initialize: the client in clientCapabilities._meta and the
// agent in agentCapabilities._meta. With both, those replies go to the thread as they come;
// without, they wait for the next prompt.

/** `_meta` both sides put in initialize to send and show replies with no prompt open. */
export const UNPROMPTED_REPLIES_META = Object.freeze({ t3code: Object.freeze({ unpromptedReplies: true }) });

/** The client shows session/update sent with no prompt open. */
export function clientTakesUnpromptedReplies(initializeParams) {
  return initializeParams?.clientCapabilities?._meta?.t3code?.unpromptedReplies === true;
}

const TEXT = {
  ja: {
    opening: (name) => `${name} を起動して接続しています…`,
    opened: (name, s) => `${name} に接続しました${s}`,
    openFailed: (name) => `${name} に接続できませんでした`,
    waiting: "マネージャーに送りました。対応を待っています…",
    queued: (n) => `マネージャーの順番待ちです（${n} 件目）…`,
    busy: (what) => `マネージャーは${what}を処理中です。終わりしだい対応します…`,
    working: "マネージャーが対応中…",
    workingOn: (label) => `マネージャーが対応中: ${label}`,
    done: (s) => `マネージャーが対応しました${s}`,
    failed: (s) => `マネージャーの対応が止まりました${s}`,
    idleWorking: (what, label) => `マネージャーが作業中（${what}）${label ? `: ${label}` : "…"}`,
    idleDone: (what, s) => `マネージャーが作業しました（${what}）${s}`,
    idleFailed: (what, s) => `マネージャーの作業が止まりました（${what}）${s}`,
    elapsed: (text) => `（${text}）`,
    kinds: {
      patrol: "定期巡回",
      human_command: "ほかの画面からのメッセージ",
      inquiry_answer: "質問への回答",
      watch_observation: "監視の知らせ",
    },
    otherWork: "別の作業",
    thinking: "考え中",
    reasoning: "推論中",
    responding: "返事を書いています",
  },
  en: {
    opening: (name) => `Starting and connecting to ${name}…`,
    opened: (name, s) => `Connected to ${name}${s}`,
    openFailed: (name) => `Could not connect to ${name}`,
    waiting: "Sent to the manager. Waiting for it to start…",
    queued: (n) => `Waiting for the manager (position ${n})…`,
    busy: (what) => `The manager is handling ${what}. It will answer after that…`,
    working: "The manager is working…",
    workingOn: (label) => `The manager is working: ${label}`,
    done: (s) => `The manager answered${s}`,
    failed: (s) => `The manager stopped${s}`,
    idleWorking: (what, label) => `The manager is working on ${what}${label ? `: ${label}` : "…"}`,
    idleDone: (what, s) => `The manager finished ${what}${s}`,
    idleFailed: (what, s) => `The manager stopped ${what}${s}`,
    elapsed: (text) => ` (${text})`,
    kinds: {
      patrol: "a patrol",
      human_command: "a message from another screen",
      inquiry_answer: "an answer to a question",
      watch_observation: "a watch notice",
    },
    otherWork: "other work",
    thinking: "Thinking",
    reasoning: "Reasoning",
    responding: "Writing the reply",
  },
};

const textFor = (lang) => TEXT[lang === "ja" ? "ja" : "en"];

// The titles name the manager; the director agent shows the same titles with its own name.
const DIRECTOR_NAMES = { ja: [["マネージャー", "ディレクター"]], en: [["The manager", "The director"], ["the manager", "the director"]] };
function forRole(title, lang, role) {
  if (role !== "director") return title;
  return DIRECTOR_NAMES[lang === "ja" ? "ja" : "en"].reduce((text, [from, to]) => text.replaceAll(from, to), title);
}

/** "12s", "1m05s": how long the manager took. */
export function formatElapsed(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
}

/**
 * What the manager is doing, from a TAKT `activity` output. TAKT's own label (the TUI's status
 * line, with secrets masked) when `takeTaktLabel` gives one; otherwise a short label of ours.
 */
export function activityLabel(activity, lang, takeTaktLabel) {
  if (!activity || typeof activity !== "object") return null;
  try {
    const label = takeTaktLabel?.(activity, lang);
    if (typeof label === "string" && label.trim() !== "") return oneLine(label.replace(/\.{3}$|…$/u, ""), 120);
  } catch {
    // Fall back to ours.
  }
  const text = textFor(lang);
  switch (activity.kind) {
    case "thinking":
      return text.reasoning;
    case "responding":
      return text.responding;
    case "waiting":
      return text.thinking;
    case "tool":
      return oneLine(String(activity.description ?? activity.tool ?? ""), 120) || null;
    default:
      return null;
  }
}

/**
 * The status title for this chat's message.
 * @param {{ phase: "waiting" | "queued" | "busy" | "working" | "done" | "failed",
 *   queuedPosition?: number, runningKind?: string, label?: string | null, elapsedMs?: number }} state
 */
export function turnStatusTitle(state, lang, role = "manager") {
  return forRole(turnTitle(state, lang), lang, role);
}

function turnTitle(state, lang) {
  const text = textFor(lang);
  const elapsed = Number.isFinite(state.elapsedMs) ? text.elapsed(formatElapsed(state.elapsedMs)) : "";
  switch (state.phase) {
    case "queued":
      return text.queued(state.queuedPosition ?? 1);
    case "busy":
      return text.busy(text.kinds[state.runningKind] ?? text.otherWork);
    case "working":
      return state.label ? text.workingOn(state.label) : text.working;
    case "done":
      return text.done(elapsed);
    case "failed":
      return text.failed(elapsed);
    default:
      return text.waiting;
  }
}

/**
 * The status title for work the manager does with no message from this chat: a patrol, a
 * message from the TUI, a watch notice.
 * @param {{ phase: "working" | "done" | "failed", kind?: string, label?: string | null, elapsedMs?: number }} state
 */
export function idleStatusTitle(state, lang, role = "manager") {
  return forRole(idleTitle(state, lang), lang, role);
}

function idleTitle(state, lang) {
  const text = textFor(lang);
  const what = text.kinds[state.kind] ?? text.otherWork;
  const elapsed = Number.isFinite(state.elapsedMs) ? text.elapsed(formatElapsed(state.elapsedMs)) : "";
  if (state.phase === "done") return text.idleDone(what, elapsed);
  if (state.phase === "failed") return text.idleFailed(what, elapsed);
  return text.idleWorking(what, state.label ?? null);
}

/** The status title while the agent starts or connects to the manager or director (`name`). */
export function openStatusTitle(phase, lang, name, elapsedMs) {
  const text = textFor(lang);
  if (phase === "opened") return text.opened(name, Number.isFinite(elapsedMs) ? text.elapsed(formatElapsed(elapsedMs)) : "");
  if (phase === "failed") return text.openFailed(name);
  return text.opening(name);
}

/**
 * Where this chat's message stands, from the conversation snapshot.
 * @returns {{ phase: "waiting" | "queued" | "busy" | "working", queuedPosition?: number, runningKind?: string }}
 */
export function turnPhase(snapshot, operationId, queuedPosition) {
  const running = snapshot?.state?.running ?? null;
  if (running && operationId && running.operationId === operationId) return { phase: "working" };
  if (running) return { phase: "busy", runningKind: running.kind };
  if ((queuedPosition ?? 0) > 1) return { phase: "queued", queuedPosition };
  return { phase: "waiting" };
}

function oneLine(text, max) {
  const line = String(text).replace(/\s+/gu, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
