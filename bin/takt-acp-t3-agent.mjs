// The ACP agent behind takt-acp-t3.
//
// Each client session is backed by one TAKT ACP core (createTaktAcpAgent from
// the installed TAKT) with one inner session. Interaction mode, workflow, /go
// action, provider, model and effort are fixed when a core is made, so
// changing one rebuilds the core and carries the conversation over as
// reference context, the way the TUI does when its settings change.
//
// On top of the core this adds what the TUI offers and an ACP client can show:
//
// - Commands: /go (core), /tasks /workflow /interaction /tell /requeue /retry
//   /issue, and /accept /replay /cancel /provider /model /effort.
// - Session config options: mode, workflow, go_action, plus "model" and
//   "thought_level" (the conversation's model and effort).
// - Images: the client's image blocks are saved in TAKT's own attachment store and
//   become "[Image #n]" placeholders in the prompt, as when pasting in the TUI.
//   The provider receives the files; a task made from the conversation (queued
//   or run directly) carries them.
// - Resume: each session is saved under ~/.takt-acp-t3/chat-sessions (or
//   $TAKT_ACP_T3_HOME) after every turn. session/resume and session/load
//   restore the transcript (as handoff history), mode, workflow, go action,
//   provider, model, effort and pasted images.
// - Progress: workflow events are turned into step lines, tool calls with
//   kinds and locations, thinking chunks, and ACP `plan` updates listing the
//   workflow's steps.
// - /tasks shows times in local time.
//
// Every internal of TAKT used here is loaded on its own; a feature whose
// module moved is reported unavailable and the rest keeps working. Run
// `takt-acp-t3 --self-check` to see which ones loaded.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { SHIMMED } from "./takt-acp-t3-hooks.mjs";
import { currentLang } from "./lang.mjs";
import { taktDependencyFile } from "../lib/find-executable.mjs";

const DEFAULT_WORKFLOW = "default";
const MODES = ["assistant", "grill-me"];
const RUNNABLE = ["tasks", "workflow", "interaction", "tell", "requeue", "retry", "issue", "accept", "replay", "cancel", "provider", "model", "effort"];
const MAX_LISTED_TASKS = 50;
const ANNOUNCE_DELAY_MS = 100;
const RECORD_VERSION = 1;
const RECORD_MAX_AGE_MS = 60 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_MIME_TYPES = new Map([
  ["image/png", "image/png"],
  ["image/jpeg", "image/jpeg"],
  ["image/jpg", "image/jpeg"],
  ["image/gif", "image/gif"],
  ["image/webp", "image/webp"],
]);
const IMAGE_EXTENSIONS = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
const DEFAULT_LEVEL = "default";
const MAX_TOOL_RESULT_CHARS = 4000;

// Effort levels per provider. Pi takes its level as a provider option
// (thinkingLevel); the others take ctx.effort.
const EFFORT_LEVELS = {
  pi: { via: "thinkingLevel", levels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] },
  "claude-sdk": { via: "effort", levels: ["low", "medium", "high", "xhigh", "max"] },
  "claude-headless": { via: "effort", levels: ["low", "medium", "high", "xhigh", "max"] },
  "claude-terminal": { via: "effort", levels: ["low", "medium", "high", "xhigh", "max"] },
  codex: { via: "effort", levels: ["minimal", "low", "medium", "high", "xhigh"] },
  copilot: { via: "effort", levels: ["low", "medium", "high", "xhigh"] },
  "deepseek-harness": { via: "effort", levels: ["off", "low", "high", "max"] },
};

const TEXT = {
  tasksDescription: { en: "List the tasks of this project", ja: "このプロジェクトのタスク一覧を表示" },
  cancelDescription: { en: "Cancel the running operation", ja: "実行中の処理を取り消す" },
  hintGo: { en: "Optional note for the task instruction", ja: "指示書への補足（任意）" },
  hintTell: { en: "Additional instruction for the running task", ja: "実行中タスクへの追加指示" },
  hintRequeue: { en: "Optional guidance for the requeue", ja: "再投入の方針（任意）" },
  hintRetry: { en: "How to revise the instruction (optional)", ja: "指示書の修正方針（任意）" },
  hintIssue: { en: "Issue number, e.g. 123", ja: "Issue 番号（例: 123）" },
  hintWorkflow: { en: "Workflow name; empty lists them", ja: "ワークフロー名（空欄なら一覧）" },
  hintInteraction: { en: "assistant or grill-me; empty shows the current mode", ja: "assistant か grill-me（空欄なら現在のモード）" },
  hintProvider: { en: "Provider name; empty lists them", ja: "プロバイダ名（空欄なら一覧）" },
  hintModel: { en: "Model name, or default; empty shows the current model", ja: "モデル名か default（空欄なら現在のモデル）" },
  hintEffort: { en: "Effort level, or default; empty shows the choices", ja: "推論強度か default（空欄なら選択肢を表示）" },
  modeName: { en: "Interaction mode", ja: "対話モード" },
  modeAssistant: { en: "Discuss and shape the task", ja: "相談しながらタスクを具体化する" },
  modeGrillMe: { en: "Get questioned until the requirements are clear", ja: "質問を重ねて要件を固める" },
  workflowName: { en: "Workflow", ja: "ワークフロー" },
  workflowDescription: { en: "Workflow used by /go and direct execution", ja: "/go と直接実行で使うワークフロー" },
  goActionName: { en: "/go action", ja: "/go の動作" },
  goActionEnqueue: { en: "Enqueue as a pending task", ja: "タスクに積む（後で takt run）" },
  goActionDirect: { en: "Run the workflow now", ja: "すぐにワークフローを実行" },
  modelName: { en: "Model", ja: "モデル" },
  modelDescription: { en: "Model of this conversation (the /go workflow keeps its own)", ja: "この会話のモデル（/go のワークフローは別設定）" },
  effortName: { en: "Effort", ja: "推論強度" },
  effortDescription: { en: "Reasoning effort of this conversation", ja: "この会話の推論強度" },
  defaultSuffix: { en: "default", ja: "既定" },
  unavailable: { en: "This command is not available with the installed TAKT.", ja: "インストールされている TAKT では、このコマンドを使えません。" },
  noTasks: { en: "There are no tasks in this project.", ja: "このプロジェクトにタスクはありません。" },
  tasksHeader: { en: "Tasks", ja: "タスク一覧" },
  tasksTruncated: { en: "Showing the latest {shown} of {total}.", ja: "全 {total} 件のうち新しい {shown} 件を表示しています。" },
  workflowList: { en: "Available workflows (current: {current})", ja: "使えるワークフロー（現在: {current}）" },
  workflowSet: { en: "Workflow set to {workflow}.", ja: "ワークフローを {workflow} にしました。" },
  workflowUnknown: { en: "Unknown workflow: {workflow}. Run /workflow to list them.", ja: "不明なワークフローです: {workflow}。/workflow で一覧を表示できます。" },
  modeCurrent: { en: "Current mode: {mode} (choices: {choices})", ja: "現在のモード: {mode}（選択肢: {choices}）" },
  modeSet: { en: "Interaction mode set to {mode}. The conversation so far is kept.", ja: "対話モードを {mode} にしました。これまでの会話は引き継いでいます。" },
  modeUnknown: { en: "Unknown mode: {mode}. Choose {choices}.", ja: "不明なモードです: {mode}。{choices} から選んでください。" },
  providerList: { en: "Providers (current: {current})", ja: "プロバイダ（現在: {current}）" },
  providerSet: { en: "Provider set to {provider}; model and effort were reset. The conversation so far is kept.", ja: "プロバイダを {provider} にしました。モデルと推論強度は初期化しました。これまでの会話は引き継いでいます。" },
  providerUnknown: { en: "Unknown provider: {provider}. Run /provider to list them.", ja: "不明なプロバイダです: {provider}。/provider で一覧を表示できます。" },
  modelCurrent: { en: "Current model: {model} (provider: {provider})", ja: "現在のモデル: {model}（プロバイダ: {provider}）" },
  modelSet: { en: "Model set to {model}. The conversation so far is kept.", ja: "モデルを {model} にしました。これまでの会話は引き継いでいます。" },
  effortCurrent: { en: "Current effort: {effort} (choices: {choices})", ja: "現在の推論強度: {effort}（選択肢: {choices}）" },
  effortSet: { en: "Effort set to {effort}.", ja: "推論強度を {effort} にしました。" },
  effortUnknown: { en: "Unknown effort: {effort}. Choose {choices}.", ja: "不明な推論強度です: {effort}。{choices} から選んでください。" },
  effortUnsupported: { en: "Provider {provider} has no effort setting.", ja: "プロバイダ {provider} には推論強度の設定がありません。" },
  settingFailed: { en: "Could not apply the setting: {reason}", ja: "設定を反映できませんでした: {reason}" },
  acceptStart: { en: "Using the latest assistant reply as the task.", ja: "最新のアシスタント発言をタスクとして使います。" },
  replayNone: { en: "There is no earlier task from this conversation to run again.", ja: "この会話で作ったタスクがまだありません。" },
  replayStart: { en: "Running the previous task again.", ja: "前回のタスクをもう一度実行します。" },
  cancelled: { en: "Cancelled.", ja: "取り消しました。" },
  nothingRunning: { en: "Nothing is running.", ja: "実行中の処理はありません。" },
  imageUnavailable: { en: "Images are not available with the installed TAKT; the image was left out.", ja: "インストールされている TAKT は画像に対応していないため、画像を添付しませんでした。" },
  imageUnsupported: { en: "Image left out: {type} is not supported (png, jpeg, gif and webp are).", ja: "画像を添付しませんでした: {type} には対応していません（png / jpeg / gif / webp のみ）。" },
  imageTooLarge: { en: "Image left out: it is larger than {limit} MB.", ja: "画像を添付しませんでした: {limit} MB を超えています。" },
  imageFailed: { en: "Image left out: {reason}", ja: "画像を添付しませんでした: {reason}" },
  audioSkipped: { en: "Audio is not supported and was left out.", ja: "音声には対応していないため、添付しませんでした。" },
  attachmentNote: { en: "Image attachment could not be prepared; running without it: {reason}", ja: "画像の添付を準備できなかったため、画像なしで実行します: {reason}" },
  runStarted: { en: "Workflow started. Report: {report}", ja: "ワークフローを開始しました。レポート: {report}" },
  stepStarted: { en: "Step {step} ({iteration}/{max})", ja: "ステップ {step}（{iteration}/{max}）" },
  stepDone: { en: "Step {step} finished: {status}", ja: "ステップ {step} が完了: {status}" },
  yes: { en: "Yes", ja: "はい" },
  no: { en: "No", ja: "いいえ" },
};

function t(key, lang, vars = {}) {
  let text = TEXT[key][lang] ?? TEXT[key].en;
  for (const [name, value] of Object.entries(vars)) text = text.replaceAll(`{${name}}`, String(value));
  return text;
}

const errorMessage = (error) => (error instanceof Error ? error.message : String(error));
const warn = (message) => process.stderr.write(`takt-acp-t3: ${message}\n`);

// --- TAKT internals -------------------------------------------------------------
// The core modules are required; everything else is optional and each feature
// reports on its own whether the pieces it needs loaded.
const CORE_MODULES = {
  environment: "app/environment.js",
  agent: "app/acp/agent.js",
  conversationSession: "features/interactive/conversationSession.js",
  conversationPlan: "features/interactive/conversationPlan.js",
  taskInstructionFormat: "features/interactive/taskInstructionFormat.js",
};
const OPTIONAL_MODULES = {
  i18n: "shared/i18n/index.js",
  task: "infra/task/index.js",
  statusLabel: "features/tasks/list/taskStatusLabel.js",
  lookupDirs: "infra/config/loaders/workflowLookupDirectories.js",
  discovery: "infra/config/loaders/workflowDiscovery.js",
  workflowResolver: "infra/config/loaders/workflowResolver.js",
  tell: "features/interactive/tellCommand.js",
  retry: "features/interactive/assistantRetryCommand.js",
  issue: "features/interactive/issueCommand.js",
  images: "features/interactive/imageAttachments.js",
  imageLimits: "features/interactive/inlineImagePaste.js",
  enqueue: "app/acp/enqueue.js",
  attachments: "features/tasks/attachments.js",
  taskSpec: "features/tasks/execute/taskSpecContext.js",
  runSlug: "core/workflow/run/run-slug.js",
  executeApi: "features/tasks/execute/workflowExecutionApi.js",
  assistantConfig: "features/interactive/assistantConfig.js",
  providerTypes: "shared/types/provider.js",
};

// What each command (and feature) needs: [module, export] pairs, or "core".
const REQUIREMENTS = {
  commands: {
    go: ["core"],
    tasks: [["task", "TaskRunner"], ["statusLabel", "formatTaskStatusLabel"]],
    workflow: [["lookupDirs", "getWorkflowDirs"], ["discovery", "listWorkflowNamesInDir"]],
    interaction: ["core"],
    tell: [["tell", "runTellCommand"]],
    requeue: [["retry", "runAssistantRetryCommand"]],
    retry: [["retry", "runAssistantRetryCommand"]],
    issue: [["issue", "resolveIssueCommand"]],
    accept: ["core"],
    replay: ["core"],
    cancel: ["core"],
    provider: [["providerTypes", "PROVIDER_TYPES"]],
    model: ["core"],
    effort: ["core"],
  },
  features: {
    resume: ["core"],
    images: [["images", "createSessionImageAttachmentStore"], ["images", "resolvePromptImageAttachments"]],
    imagesInQueuedTasks: [["images", "createSessionImageAttachmentStore"], ["enqueue", "defaultSaveTaskFile"]],
    imagesInDirectRuns: [["images", "createSessionImageAttachmentStore"], ["attachments", "prepareTaskSpecDirectory"], ["attachments", "cleanupPreparedTaskSpec"], ["taskSpec", "resolveTaskSpecForExecution"], ["runSlug", "generateExecutionReportDir"], ["executeApi", "runWorkflowExecution"]],
    workflowPlan: [["workflowResolver", "loadWorkflowByIdentifier"]],
    modelDefaults: [["assistantConfig", "resolveAssistantProviderModel"]],
  },
};

async function loadInternals(distUrl, taktRoot) {
  const dist = (path) => `${distUrl}${path}`;
  const errors = [];
  const core = {};
  for (const [key, path] of Object.entries(CORE_MODULES)) {
    try {
      core[key] = await import(dist(path));
    } catch (error) {
      errors.push(`${path}: ${errorMessage(error)}`);
    }
  }
  const optional = {};
  for (const [key, path] of Object.entries(OPTIONAL_MODULES)) {
    try {
      optional[key] = await import(dist(path));
    } catch (error) {
      optional[key] = null;
      errors.push(`${path}: ${errorMessage(error)}`);
    }
  }
  let sdk = null;
  try {
    sdk = await import(pathToFileURL(taktDependencyFile(taktRoot, "@agentclientprotocol/sdk", "dist/acp.js")).href);
  } catch (error) {
    errors.push(`@agentclientprotocol/sdk: ${errorMessage(error)}`);
  }
  let yaml = null;
  try {
    const resolved = createRequire(join(taktRoot, "package.json")).resolve("yaml");
    const loaded = await import(pathToFileURL(resolved).href);
    yaml = loaded.parse ? loaded : loaded.default;
  } catch {
    // Model suggestions from runtime.yaml are skipped without it.
  }
  const coreOk = ["agent", "conversationSession", "conversationPlan", "taskInstructionFormat", "environment"].every((key) => core[key])
    && typeof core.agent?.createTaktAcpAgent === "function"
    && typeof core.agent?.mapTaktAcpUpdateToSessionUpdate === "function"
    && typeof core.conversationSession?.createConversationSession === "function"
    && typeof core.conversationPlan?.createAssistantConversationPlan === "function"
    && typeof core.taskInstructionFormat?.resolveFormalSpecConfigurationWithoutPrompt === "function"
    && sdk !== null;
  return { core, optional, sdk, yaml, coreOk, errors };
}

function satisfied(internals, requirement) {
  return requirement.every((entry) => {
    if (entry === "core") return internals.coreOk;
    const [module, name] = entry;
    return internals.optional[module] != null && name in internals.optional[module];
  });
}

function availability(internals) {
  const commands = {};
  for (const [name, requirement] of Object.entries(REQUIREMENTS.commands)) commands[name] = satisfied(internals, requirement);
  const features = {};
  for (const [name, requirement] of Object.entries(REQUIREMENTS.features)) features[name] = satisfied(internals, requirement);
  return { commands, features };
}

/** `takt-acp-t3 --self-check`: load TAKT as the agent does, without the protocol. */
export async function selfCheck({ taktRoot, distUrl }) {
  const result = { ok: false, taktRoot: taktRoot ?? null, taktVersion: null, core: false, shims: {}, commands: {}, features: {}, errors: [] };
  if (!taktRoot || !distUrl) {
    result.errors.push("TAKT package not found");
    return result;
  }
  try {
    result.taktVersion = JSON.parse(readFileSync(join(taktRoot, "package.json"), "utf8")).version ?? null;
  } catch (error) {
    result.errors.push(`package.json: ${errorMessage(error)}`);
  }
  const internals = await loadInternals(distUrl, taktRoot);
  result.errors.push(...internals.errors);
  try {
    if (internals.coreOk) {
      const probe = internals.core.agent.createTaktAcpAgent({});
      const init = await probe.handleInitialize({ protocolVersion: 1, clientCapabilities: {} });
      result.core = typeof init?.protocolVersion === "number";
      if (!result.core) result.errors.push("core: initialize returned no protocol version");
    } else {
      result.errors.push("core: required TAKT modules did not load");
    }
  } catch (error) {
    result.errors.push(`core: ${errorMessage(error)}`);
  }
  for (const [path, kind] of Object.entries(SHIMMED)) {
    try {
      const loaded = await import(`${distUrl}${path}`);
      result.shims[kind] = loaded.__t3Shim === true;
      if (!result.shims[kind]) result.errors.push(`shim ${kind}: ${path} was not swapped (load hooks not active)`);
    } catch (error) {
      result.shims[kind] = false;
      result.errors.push(`shim ${kind}: ${errorMessage(error)}`);
    }
  }
  const { commands, features } = availability(internals);
  result.commands = commands;
  result.features = features;
  result.ok = result.core === true;
  return result;
}

// --- helpers on prompts ----------------------------------------------------------
/** The user's own words: the last non-empty text block. */
function lastText(blocks) {
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index];
    if (block?.type === "text" && block.text.trim() !== "") return block.text.trim();
  }
  return "";
}

/**
 * Drop context the client sends ahead of the user's words. A client may prepend
 * system instructions as a text block; TAKT reads the joined prompt, so a
 * leading block would hide a slash command and leak into task instructions.
 */
function withoutClientContext(blocks) {
  const kept = blocks.filter((block) => !(block?.type === "text" && /^\s*<system_instructions>[\s\S]*<\/system_instructions>\s*$/u.test(block.text)));
  return kept.length > 0 ? kept : blocks;
}

function parseCommand(text) {
  const match = /^\/([a-z-]+)(?:\s+([\s\S]*))?$/u.exec(text.trim());
  if (!match || !RUNNABLE.includes(match[1])) return null;
  return { name: match[1], args: (match[2] ?? "").trim() };
}

function truncate(text, max) {
  const flat = String(text ?? "");
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function formatLocalShortDate(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso ?? "");
  const pad = (value) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// --- persistence (wrapper-owned directory) ----------------------------------------
function dataHome() {
  return process.env.TAKT_ACP_T3_HOME || join(homedir(), ".takt-acp-t3");
}
const sessionsDir = () => join(dataHome(), "chat-sessions");

function recordPath(id) {
  return /^[0-9a-zA-Z-]{8,64}$/u.test(id) ? join(sessionsDir(), `${id}.json`) : null;
}

function readRecord(id) {
  const path = recordPath(id);
  if (!path || !existsSync(path)) return null;
  try {
    const record = JSON.parse(readFileSync(path, "utf8"));
    return record?.version === RECORD_VERSION && record.id === id && typeof record.cwd === "string" ? record : null;
  } catch (error) {
    warn(`cannot read saved session ${id}: ${errorMessage(error)}`);
    return null;
  }
}

function writeRecord(record) {
  const path = recordPath(record.id);
  if (!path) return false;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 });
    renameSync(temporary, path);
    return true;
  } catch (error) {
    warn(`cannot save session ${record.id}: ${errorMessage(error)}`);
    return false;
  }
}

function persistenceWorks() {
  try {
    mkdirSync(sessionsDir(), { recursive: true, mode: 0o700 });
    return true;
  } catch {
    return false;
  }
}

/** Saved sessions untouched for two months go, with the pasted images they own. */
function pruneRecords() {
  try {
    const directory = sessionsDir();
    for (const name of readdirSync(directory)) {
      if (!name.endsWith(".json")) continue;
      const path = join(directory, name);
      if (Date.now() - statSync(path).mtimeMs < RECORD_MAX_AGE_MS) continue;
      try {
        const record = JSON.parse(readFileSync(path, "utf8"));
        for (const attachment of record.attachments ?? []) {
          const imageDirectory = dirname(dirname(String(attachment.tempPath ?? "")));
          if (imageDirectory.includes(`${sep}.takt${sep}tmp${sep}images${sep}`)) rmSync(imageDirectory, { recursive: true, force: true });
        }
      } catch {
        // An unreadable record still expires.
      }
      rmSync(path, { force: true });
    }
  } catch {
    // Nothing saved yet.
  }
}

// --- the agent ---------------------------------------------------------------------
export async function startAgent({ taktRoot, distUrl, protocolOutput, trace }) {
  const internals = await loadInternals(distUrl, taktRoot);
  if (!internals.coreOk) throw new Error(`TAKT core modules did not load: ${internals.errors.join("; ")}`);
  for (const message of internals.errors) warn(`optional module unavailable: ${message}`);
  const { core: coreModules, optional, sdk, yaml } = internals;
  const { agent, methods, ndJsonStream, CreateElicitationResponse } = sdk;
  const { createTaktAcpAgent, mapTaktAcpUpdateToSessionUpdate } = coreModules.agent;
  const { createConversationSession } = coreModules.conversationSession;
  const { createAssistantConversationPlan } = coreModules.conversationPlan;
  const { resolveFormalSpecConfigurationWithoutPrompt } = coreModules.taskInstructionFormat;
  const { i18n, task: taskModule, statusLabel, lookupDirs, discovery, workflowResolver, tell: tellModule, retry: retryModule, issue: issueModule } = optional;
  const { images, imageLimits, enqueue: enqueueModule, attachments: attachmentsModule, taskSpec: taskSpecModule, runSlug, executeApi, assistantConfig, providerTypes } = optional;
  const promptStore = globalThis[Symbol.for("takt-acp-t3.promptHandler")];
  const { commands: commandAvailable, features } = availability(internals);
  const canPersist = persistenceWorks();
  const maxImageBytes = imageLimits?.MAX_INLINE_IMAGE_BYTES ?? DEFAULT_MAX_IMAGE_BYTES;
  setTimeout(pruneRecords, 2000).unref?.();

  const label = (key, lang, fallback) => {
    try {
      return i18n?.getLabel(key, lang) ?? fallback;
    } catch {
      return fallback;
    }
  };

  let client;
  let initializeParams = { protocolVersion: 1, clientCapabilities: {} };
  const sessions = new Map();
  const innerToOuter = new Map();

  const supportsForm = () => initializeParams.clientCapabilities?.elicitation?.form != null;

  async function notify(sessionId, update) {
    if (!client) return;
    try {
      await client.notify(methods.client.session.update, { sessionId, update });
    } catch (error) {
      warn(`session update failed: ${errorMessage(error)}`);
    }
  }

  function langOf(outer) {
    // The chosen language (bin/lang.mjs); TAKT's own session language is the fallback.
    return currentLang(outer.commandContext?.sessionContext?.lang ?? outer.lang ?? "en");
  }

  // --- config: workflows, models, effort ---------------------------------------
  function workflowsOf(outer) {
    if (outer.workflows) return outer.workflows;
    const names = new Set([DEFAULT_WORKFLOW]);
    try {
      for (const { dir, source, disabled } of lookupDirs?.getWorkflowDirs(outer.cwd) ?? []) {
        try {
          for (const name of discovery?.listWorkflowNamesInDir(dir, source, disabled) ?? []) names.add(name);
        } catch {
          // An unreadable directory contributes nothing.
        }
      }
      for (const entry of discovery?.listRepertoireWorkflowEntries?.() ?? []) names.add(entry.name);
    } catch {
      // Configuration that cannot be read leaves the default workflow.
    }
    outer.workflows = [...names].sort((a, b) => (a === DEFAULT_WORKFLOW ? -1 : b === DEFAULT_WORKFLOW ? 1 : a.localeCompare(b)));
    return outer.workflows;
  }

  const aliasOf = (provider) => (provider === "claude" ? "claude-sdk" : provider);

  /** Models named in runtime.yaml profiles (global and project) for one provider. */
  function runtimeModels(outer, provider) {
    const found = [];
    if (!yaml) return found;
    const files = [join(process.env.TAKT_CONFIG_DIR || join(homedir(), ".takt"), "runtime.yaml"), join(outer.cwd, ".takt", "runtime.yaml")];
    for (const file of files) {
      try {
        if (!existsSync(file)) continue;
        const profiles = yaml.parse(readFileSync(file, "utf8"))?.provider?.profiles ?? {};
        for (const profile of Object.values(profiles)) {
          if (profile && typeof profile.model === "string" && aliasOf(profile.provider) === aliasOf(provider)) found.push(profile.model);
        }
      } catch {
        // A file that does not parse contributes no suggestions.
      }
    }
    return found;
  }

  function effortSupport(outer) {
    return EFFORT_LEVELS[aliasOf(outer.info?.providerType ?? "")];
  }

  function defaultModelOf(outer) {
    return outer.info?.defaultModel;
  }

  function configOptions(outer) {
    const lang = langOf(outer);
    const workflows = workflowsOf(outer);
    const listed = workflows.includes(outer.workflow) ? workflows : [outer.workflow, ...workflows];
    const options = [
      {
        id: "mode",
        name: t("modeName", lang),
        category: "mode",
        type: "select",
        currentValue: outer.mode,
        options: [
          { value: "assistant", name: "assistant", description: t("modeAssistant", lang) },
          { value: "grill-me", name: "grill-me", description: t("modeGrillMe", lang) },
        ],
      },
    ];
    // Model of the conversation: the configured default, models runtime.yaml names for
    // this provider, and whatever was typed with /model.
    const defaultModel = defaultModelOf(outer);
    const models = new Map();
    models.set(defaultModel ?? DEFAULT_LEVEL, defaultModel ? `${defaultModel} (${t("defaultSuffix", lang)})` : DEFAULT_LEVEL);
    for (const model of outer.info?.suggestedModels ?? []) if (!models.has(model)) models.set(model, model);
    if (outer.model && !models.has(outer.model)) models.set(outer.model, outer.model);
    options.push({
      id: "model",
      name: t("modelName", lang),
      description: t("modelDescription", lang),
      category: "model",
      type: "select",
      currentValue: outer.model ?? defaultModel ?? DEFAULT_LEVEL,
      options: [...models].map(([value, name]) => ({ value, name })),
    });
    const support = effortSupport(outer);
    if (support) {
      const known = outer.info?.defaultEffort;
      options.push({
        id: "thought_level",
        name: t("effortName", lang),
        description: t("effortDescription", lang),
        category: "thought_level",
        type: "select",
        currentValue: outer.effort ?? DEFAULT_LEVEL,
        options: [
          { value: DEFAULT_LEVEL, name: known ? `${DEFAULT_LEVEL} (${known})` : DEFAULT_LEVEL },
          ...support.levels.map((level) => ({ value: level, name: level })),
        ],
      });
    }
    options.push(
      {
        id: "workflow",
        name: t("workflowName", lang),
        description: t("workflowDescription", lang),
        type: "select",
        currentValue: outer.workflow,
        options: listed.map((name) => ({ value: name, name })),
      },
      {
        id: "go_action",
        name: t("goActionName", lang),
        type: "select",
        currentValue: outer.goAction,
        options: [
          { value: "enqueue", name: t("goActionEnqueue", lang) },
          { value: "direct", name: t("goActionDirect", lang) },
        ],
      },
    );
    return options;
  }

  function availableCommands(outer) {
    const lang = langOf(outer);
    const command = (name, description, hint) => ({ name, description, ...(hint ? { input: { hint } } : {}) });
    const list = [
      command("go", label("interactive.commands.go", lang, "Create the instruction and run"), t("hintGo", lang)),
      command("accept", label("interactive.commands.accept", lang, "Use the latest assistant reply as the task")),
      command("replay", label("interactive.commands.replay", lang, "Run the previous task again")),
      command("cancel", t("cancelDescription", lang)),
      command("tasks", t("tasksDescription", lang)),
      command("workflow", label("interactive.commands.workflow", lang, "Switch workflow"), t("hintWorkflow", lang)),
      command("interaction", label("interactive.commands.mode", lang, "Switch interaction mode"), t("hintInteraction", lang)),
      command("model", label("interactive.commands.model", lang, "Set the model of this conversation"), t("hintModel", lang)),
      command("effort", label("interactive.commands.effort", lang, "Set the effort of this conversation"), t("hintEffort", lang)),
    ];
    if (commandAvailable.provider) list.push(command("provider", label("interactive.commands.provider", lang, "Switch provider"), t("hintProvider", lang)));
    if (commandAvailable.tell) list.splice(4, 0, command("tell", label("interactive.commands.tell", lang, "Send an instruction to a running task"), t("hintTell", lang)));
    if (commandAvailable.requeue) {
      list.push(command("requeue", label("interactive.commands.requeue", lang, "Requeue a failed task"), t("hintRequeue", lang)));
      list.push(command("retry", label("interactive.commands.retry", lang, "Revise and requeue a failed task"), t("hintRetry", lang)));
    }
    if (commandAvailable.issue) list.push(command("issue", label("interactive.commands.issue", lang, "Use an issue as source context"), t("hintIssue", lang)));
    return list.filter((entry) => commandAvailable[entry.name] !== false);
  }

  // --- images ------------------------------------------------------------------------
  function imageStore(outer) {
    if (!features.images) return null;
    if (!outer.store) outer.store = images.createSessionImageAttachmentStore(outer.cwd, outer.initialAttachments);
    return outer.store;
  }

  const attachmentsOf = (outer) => (outer.store ? outer.store.listAttachments() : []);

  async function saveImageBlock(outer, block, lang, notices) {
    const store = imageStore(outer);
    if (!store) {
      notices.push(t("imageUnavailable", lang));
      return null;
    }
    let data = block.data;
    let mimeType = block.mimeType;
    try {
      if (!data && typeof block.uri === "string" && block.uri.startsWith("file://")) {
        const path = decodeURIComponent(new URL(block.uri).pathname);
        const extension = path.slice(path.lastIndexOf(".")).toLowerCase();
        mimeType = mimeType || IMAGE_EXTENSIONS[extension];
        data = readFileSync(path).toString("base64");
      }
      const normalized = IMAGE_MIME_TYPES.get(String(mimeType ?? "").toLowerCase());
      if (!normalized) {
        notices.push(t("imageUnsupported", lang, { type: mimeType || "unknown" }));
        return null;
      }
      const bytes = Buffer.from(String(data ?? ""), "base64");
      if (bytes.length === 0) {
        notices.push(t("imageFailed", lang, { reason: "empty image" }));
        return null;
      }
      if (bytes.length > maxImageBytes) {
        notices.push(t("imageTooLarge", lang, { limit: Math.round(maxImageBytes / 1024 / 1024) }));
        return null;
      }
      return (await store.saveImage(bytes, normalized)).placeholder;
    } catch (error) {
      notices.push(t("imageFailed", lang, { reason: errorMessage(error) }));
      return null;
    }
  }

  /**
   * TAKT's ACP core reads text only. Images become "[Image #n]" placeholders
   * in place, the files go to the session's attachment store, and the
   * conversation resolves the placeholders for the provider.
   */
  async function convertPrompt(outer, blocks) {
    const lang = langOf(outer);
    const notices = [];
    const converted = [];
    const wordsOnly = [];
    for (const block of blocks) {
      switch (block?.type) {
        case "image": {
          const placeholder = await saveImageBlock(outer, block, lang, notices);
          if (placeholder) converted.push({ type: "text", text: placeholder });
          break;
        }
        case "audio":
          notices.push(t("audioSkipped", lang));
          break;
        case "resource": {
          const text = block.resource?.text;
          if (typeof text === "string") converted.push({ type: "text", text: `Resource: ${block.resource.uri}\n\n${text}` });
          break;
        }
        default:
          converted.push(block);
          if (block?.type === "text") wordsOnly.push(block);
      }
    }
    if (converted.length === 0) converted.push({ type: "text", text: "" });
    return { blocks: converted, wordsOnly, notices };
  }

  /** Task creation, queued or direct, carries the conversation's pasted images the way TAKT's TUI hands them over. */
  function saveTaskFileWithImages(outer) {
    return (cwd, content, options, ...rest) => {
      const list = attachmentsOf(outer);
      return enqueueModule.defaultSaveTaskFile(cwd, content, list.length > 0 ? { ...options, attachments: list } : options, ...rest);
    };
  }

  function runWorkflowWithImages(outer) {
    return async (request, runContext) => {
      const list = attachmentsOf(outer);
      if (list.length === 0 || !features.imagesInDirectRuns) return executeApi.runWorkflowExecution(request, runContext);
      let prepared;
      let prepareFailure;
      let changed = request;
      try {
        prepared = attachmentsModule.prepareTaskSpecDirectory(outer.cwd, request.task, list);
        const reportDirName = request.reportDirName ?? runSlug.generateExecutionReportDir(outer.cwd, request.task);
        const taskSpec = taskSpecModule.resolveTaskSpecForExecution(outer.cwd, outer.cwd, prepared.taskDirRelative, reportDirName);
        changed = { ...request, task: taskSpec.taskPrompt, taskSpec, reportDirName };
      } catch (error) {
        prepareFailure = errorMessage(error);
        if (prepared) attachmentsModule.cleanupPreparedTaskSpec(prepared.taskDir);
        prepared = undefined;
      }
      if (prepareFailure !== undefined) await notify(outer.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `\n\n${t("attachmentNote", langOf(outer), { reason: prepareFailure })}\n\n` } });
      try {
        return await executeApi.runWorkflowExecution(changed, runContext);
      } finally {
        if (prepared) attachmentsModule.cleanupPreparedTaskSpec(prepared.taskDir);
      }
    };
  }

  // --- the conversation factory --------------------------------------------------------
  function resolveInfo(outer, ctx) {
    let defaultModel;
    try {
      defaultModel = assistantConfig?.resolveAssistantProviderModel(outer.cwd, outer.provider ? { provider: outer.provider } : undefined)?.model;
    } catch {
      defaultModel = undefined;
    }
    const previous = outer.info;
    const suggestionsFor = previous?.providerType === ctx.providerType ? previous.suggestedModels : undefined;
    return {
      providerType: ctx.providerType,
      model: ctx.model,
      defaultModel: outer.model ? previous?.defaultModel ?? defaultModel : defaultModel ?? ctx.model,
      defaultEffort: outer.effort ? previous?.defaultEffort : ctx.providerOptions?.pi?.thinkingLevel ?? ctx.effort,
      suggestedModels: suggestionsFor ?? runtimeModels(outer, ctx.providerType),
    };
  }

  /** The conversation factory handed to each TAKT core: TAKT's own, plus mode, overrides, images and carried-over history. */
  function conversationFactory(outer) {
    return ({ onMcpUnavailableNotice, assistantMode: _ignored, handoffHistory: _none, ...options }) => {
      const formal = resolveFormalSpecConfigurationWithoutPrompt(options.cwd);
      const overridden = outer.provider !== undefined || outer.model !== undefined || outer.effort !== undefined;
      const { ctx: planned, strategy } = createAssistantConversationPlan(options.cwd, {
        assistantMode: outer.mode,
        formalSpec: formal.mode,
        formalSpecComments: formal.comments,
        modelCheckTimeoutSeconds: formal.modelCheckTimeoutSeconds,
        enableAssistantRetryCommands: false,
        ...(outer.provider ? { provider: outer.provider } : {}),
        ...(outer.model ? { model: outer.model } : {}),
        ...(outer.effort ? { effort: outer.effort } : {}),
        ...(overridden ? { disableSessionRetry: true } : {}),
      });
      let ctx = planned;
      // Pi reads its level from provider options, not from ctx.effort.
      if (outer.effort && effortSupport({ info: { providerType: planned.providerType } })?.via === "thinkingLevel") {
        ctx = { ...planned, providerOptions: { ...planned.providerOptions, pi: { ...planned.providerOptions?.pi, thinkingLevel: outer.effort } } };
      }
      outer.lang = ctx.lang;
      outer.info = resolveInfo(outer, planned);
      if (strategy.mcpUnavailableNotice !== undefined) {
        outer.notice = strategy.mcpUnavailableNotice;
        onMcpUnavailableNotice?.(strategy.mcpUnavailableNotice);
      }
      const handoffHistory = outer.handoffHistory;
      outer.handoffHistory = undefined;
      const session = createConversationSession({
        ...options,
        formalSpec: formal.mode,
        formalSpecComments: formal.comments,
        modelCheckTimeoutSeconds: formal.modelCheckTimeoutSeconds,
        ...(handoffHistory && handoffHistory.length > 0 ? { handoffHistory } : {}),
        ...(features.images
          ? { resolveImageAttachments: (prompt) => images.resolvePromptImageAttachments(prompt, attachmentsOf(outer)) }
          : {}),
        ctx,
        strategy,
      });
      const wrapped = {
        ...session,
        // /accept and /replay hand a ready task to the core's own /go path.
        async createTaskInstruction(input) {
          if (outer.pendingTask !== undefined) {
            const task = outer.pendingTask;
            outer.pendingTask = undefined;
            outer.lastTask = task;
            return { kind: "workflow_execution_requested", task, interactiveMetadata: { confirmed: true, task } };
          }
          const result = await session.createTaskInstruction(input);
          if (result?.kind === "workflow_execution_requested") outer.lastTask = result.task;
          return result;
        },
        async handleUserMessage(input) {
          const result = await session.handleUserMessage(input);
          if (result?.kind === "workflow_execution_requested") outer.lastTask = result.task;
          return result;
        },
      };
      outer.conversation = wrapped;
      outer.commandContext = {
        sessionContext: ctx,
        formalSpec: formal.mode,
        formalSpecComments: formal.comments,
        promptContext: strategy.summaryPromptContext,
      };
      return wrapped;
    };
  }

  // --- progress: workflow events as chat, tool calls and a plan -------------------------
  const TOOL_KINDS = [
    [/^(read|view|cat)$/u, "read"],
    [/^(edit|write|multiedit|notebookedit|apply_patch|patch|create)$/u, "edit"],
    [/^(bash|shell|exec|run|terminal|command)$/u, "execute"],
    [/^(grep|glob|ls|find|search|list)$/u, "search"],
    [/^(webfetch|websearch|fetch|browse)$/u, "fetch"],
    [/^(think|thinking|task|todowrite)$/u, "think"],
  ];

  function describeTool(event) {
    const input = event.input && typeof event.input === "object" ? event.input : {};
    const path = input.file_path ?? input.path ?? input.filePath ?? input.notebook_path;
    const detail = input.command ?? input.cmd ?? path ?? input.pattern ?? input.query ?? input.url ?? input.description;
    const name = String(event.tool ?? "tool");
    const kind = TOOL_KINDS.find(([pattern]) => pattern.test(name.toLowerCase()))?.[1] ?? "other";
    return {
      title: detail ? `${name}: ${truncate(String(detail).replace(/\s+/gu, " "), 80)}` : name,
      kind,
      ...(typeof path === "string" && path !== "" ? { locations: [{ path }] } : {}),
    };
  }

  function messageChunk(outer, text, whole) {
    const prefix = whole && outer.midLine ? "\n\n" : "";
    outer.midLine = !/\n$/u.test(text);
    return { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${prefix}${text}` } };
  }

  function planUpdate(outer) {
    return { sessionUpdate: "plan", entries: outer.plan.map((entry) => ({ content: entry.content, priority: "medium", status: entry.status })) };
  }

  function ensurePlan(outer) {
    if (outer.plan) return;
    let names = [];
    try {
      names = (workflowResolver?.loadWorkflowByIdentifier(outer.workflow, outer.cwd)?.steps ?? []).map((step) => step.name).filter((name) => typeof name === "string");
    } catch {
      // Steps are then listed as they start.
    }
    outer.plan = names.map((content) => ({ content, status: "pending" }));
  }

  function setStepStatus(outer, step, status) {
    ensurePlan(outer);
    let entry = outer.plan.find((candidate) => candidate.content === step);
    if (!entry) {
      entry = { content: step, status };
      outer.plan.push(entry);
    }
    entry.status = status;
  }

  /** Turns one TAKT update into the client updates to send. */
  function translate(outer, update) {
    const lang = langOf(outer);
    if (update.kind === "agent_message") {
      let text = update.text;
      // The provider notice repeats with every rebuilt core; show it once, as its own paragraph.
      if (outer.notice !== undefined && text === outer.notice) {
        if (outer.noticeShown) return [];
        outer.noticeShown = true;
        text = `${text}\n\n`;
      }
      return [messageChunk(outer, text, true)];
    }
    const event = update.event;
    const warning = (message) => {
      if (outer.lastWarning === message) return [];
      outer.lastWarning = message;
      return [messageChunk(outer, `\n\n> ${truncate(message, 600).replace(/\n/gu, "\n> ")}\n\n`, false)];
    };
    switch (event.type) {
      case "run_started":
        outer.plan = undefined;
        outer.lastWarning = undefined;
        ensurePlan(outer);
        return [messageChunk(outer, `${t("runStarted", lang, { report: event.reportDirectory })}\n\n`, true), ...(outer.plan.length > 0 ? [planUpdate(outer)] : [])];
      case "step_started":
        setStepStatus(outer, event.step, "in_progress");
        return [messageChunk(outer, `\n\n**${t("stepStarted", lang, { step: event.step, iteration: event.iteration, max: event.maxSteps })}**\n\n`, false), planUpdate(outer)];
      case "step_completed":
        setStepStatus(outer, event.step, "completed");
        return [messageChunk(outer, `\n\n**${t("stepDone", lang, { step: event.step, status: event.status })}**\n\n`, false), planUpdate(outer)];
      case "progress":
        return /^(Starting|Completed) step /u.test(event.message) ? [] : [messageChunk(outer, `${event.message}\n`, true)];
      case "blocked":
      case "completed":
      case "companion":
        return [];
      case "rate_limited":
        outer.lastWarning = event.message;
        return [messageChunk(outer, `\n\n> ${truncate(event.message, 600)}\n\n`, false)];
      case "error":
        return /^Workflow failed:/u.test(event.message) ? [] : warning(event.message);
      case "output":
        switch (event.outputType) {
          case "thinking":
            return [{ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: event.message } }];
          case "text":
            return [messageChunk(outer, event.message, false)];
          case "error":
            return warning(event.message);
          case "result":
            return event.isError ? warning(event.message) : [];
          default:
            // tool_output and unmatched tool results: the tool call's own update carries them.
            return [];
        }
      case "tool_started":
        return [{
          sessionUpdate: "tool_call",
          toolCallId: event.toolCallId,
          ...describeTool(event),
          status: "in_progress",
          rawInput: event.input,
        }];
      case "tool_completed":
        return [{
          sessionUpdate: "tool_call_update",
          toolCallId: event.toolCallId,
          status: event.isError ? "failed" : "completed",
          content: [{ type: "content", content: { type: "text", text: truncate(event.message, MAX_TOOL_RESULT_CHARS) } }],
        }];
      default:
        return [mapTaktAcpUpdateToSessionUpdate(update)];
    }
  }

  async function openInner(outerId, outer) {
    const core = createTaktAcpAgent({
      workflowIdentifier: outer.workflow,
      defaultAction: outer.goAction,
      createConversationSession: conversationFactory(outer),
      ...(features.imagesInQueuedTasks ? { saveTaskFile: saveTaskFileWithImages(outer) } : {}),
      ...(features.imagesInDirectRuns ? { runWorkflowExecution: runWorkflowWithImages(outer) } : {}),
      sendSessionUpdate: async (innerId, update) => {
        const id = innerToOuter.get(innerId);
        if (!id) return;
        const target = sessions.get(id);
        if (!target) return;
        let updates;
        try {
          updates = translate(target, update);
        } catch (error) {
          warn(`could not translate an update: ${errorMessage(error)}`);
          updates = [mapTaktAcpUpdateToSessionUpdate(update)];
        }
        for (const next of updates) await notify(id, next);
      },
      createElicitation: async (request) => {
        const id = innerToOuter.get(request.sessionId) ?? request.sessionId;
        return client.request(methods.client.elicitation.create, { ...request, sessionId: id });
      },
    });
    await core.handleInitialize(initializeParams);
    const { sessionId: innerId } = await core.handleSessionNew({
      cwd: outer.cwd,
      mcpServers: [],
      defaultAction: outer.goAction,
      ...(outer.taskContext ? { taskContext: outer.taskContext } : {}),
    });
    if (outer.innerId) innerToOuter.delete(outer.innerId);
    outer.core = core;
    outer.innerId = innerId;
    innerToOuter.set(innerId, outerId);
  }

  async function rebuild(outerId) {
    const outer = sessions.get(outerId);
    outer.handoffHistory = outer.conversation?.snapshotHistory?.();
    await openInner(outerId, outer);
    outer.dirty = false;
  }

  function persist(outer) {
    if (!canPersist) return;
    let history = [];
    try {
      history = outer.conversation?.snapshotHistory?.() ?? [];
    } catch {
      history = outer.savedHistory ?? [];
    }
    outer.savedHistory = history;
    writeRecord({
      version: RECORD_VERSION,
      id: outer.id,
      cwd: outer.cwd,
      mode: outer.mode,
      workflow: outer.workflow,
      goAction: outer.goAction,
      ...(outer.provider ? { provider: outer.provider } : {}),
      ...(outer.model ? { model: outer.model } : {}),
      ...(outer.effort ? { effort: outer.effort } : {}),
      ...(outer.taskContext ? { taskContext: outer.taskContext } : {}),
      ...(outer.lastTask ? { lastTask: outer.lastTask } : {}),
      attachments: attachmentsOf(outer).map(({ placeholder, tempPath, fileName }) => ({ placeholder, tempPath, fileName })),
      history,
      createdAt: outer.createdAt,
      updatedAt: new Date().toISOString(),
    });
  }

  async function announce(outerId) {
    const outer = sessions.get(outerId);
    if (!outer) return;
    await notify(outerId, { sessionUpdate: "available_commands_update", availableCommands: availableCommands(outer) });
  }

  function newOuter(id, cwd, fields = {}) {
    return {
      id,
      cwd,
      mode: "assistant",
      workflow: DEFAULT_WORKFLOW,
      goAction: "enqueue",
      running: false,
      dirty: false,
      announced: false,
      midLine: false,
      createdAt: new Date().toISOString(),
      ...fields,
    };
  }

  /** The session in memory, or one rebuilt from its saved record (after the client or the agent restarted). */
  async function ensureSession(id, cwdHint) {
    const live = sessions.get(id);
    if (live) return live;
    const record = canPersist ? readRecord(id) : null;
    if (!record) return null;
    const cwd = cwdHint && isAbsolute(cwdHint) ? cwdHint : record.cwd;
    const outer = newOuter(id, cwd, {
      mode: MODES.includes(record.mode) ? record.mode : "assistant",
      workflow: typeof record.workflow === "string" ? record.workflow : DEFAULT_WORKFLOW,
      goAction: record.goAction === "direct" ? "direct" : "enqueue",
      ...(record.provider ? { provider: record.provider } : {}),
      ...(record.model ? { model: record.model } : {}),
      ...(record.effort ? { effort: record.effort } : {}),
      ...(record.taskContext ? { taskContext: record.taskContext } : {}),
      ...(record.lastTask ? { lastTask: record.lastTask } : {}),
      ...(typeof record.createdAt === "string" ? { createdAt: record.createdAt } : {}),
      savedHistory: Array.isArray(record.history) ? record.history : [],
      initialAttachments: (record.attachments ?? []).filter((attachment) => attachment?.tempPath && existsSync(attachment.tempPath)),
    });
    outer.handoffHistory = outer.savedHistory;
    sessions.set(id, outer);
    try {
      imageStore(outer);
      await openInner(id, outer);
    } catch (error) {
      sessions.delete(id);
      throw error;
    }
    setTimeout(() => void announce(id), ANNOUNCE_DELAY_MS).unref?.();
    return outer;
  }

  /** Apply settings; if the rebuild fails, put the old ones back so the session stays usable. */
  async function applySettings(outerId, patch) {
    const outer = sessions.get(outerId);
    const keys = ["mode", "workflow", "goAction", "provider", "model", "effort"];
    const before = Object.fromEntries(keys.map((key) => [key, outer[key]]));
    Object.assign(outer, patch);
    outer.plan = undefined;
    if (outer.running) {
      outer.dirty = true;
    } else {
      try {
        // Effort alone, on a provider that takes it per call, keeps the live session.
        const effortOnly = Object.keys(patch).every((key) => key === "effort") && effortSupport(outer)?.via === "effort" && outer.conversation?.setEffort;
        if (effortOnly) {
          outer.conversation.setEffort(outer.effort);
        } else {
          await rebuild(outerId);
        }
      } catch (error) {
        Object.assign(outer, before);
        try {
          await rebuild(outerId);
        } catch (restoreError) {
          warn(`could not restore the previous settings: ${errorMessage(restoreError)}`);
        }
        throw error;
      }
    }
    persist(outer);
    await notify(outerId, { sessionUpdate: "config_option_update", configOptions: configOptions(outer) });
  }

  // --- questions to the client (used while a command runs) -----------------
  let askSequence = 0;
  function asker(outerId, lang) {
    return async ({ message, options }) => {
      if (!supportsForm() || !client) return null;
      const toolCallId = `takt-acp-t3-ask-${++askSequence}`;
      await notify(outerId, {
        sessionUpdate: "tool_call",
        toolCallId,
        title: "Confirmation requested",
        kind: "other",
        status: "pending",
        content: [{ type: "content", content: { type: "text", text: message } }],
      });
      const property = options && options.length > 0
        ? { type: "string", title: message, oneOf: options.map((option) => ({ const: option.label, title: option.description ? `${option.label} - ${option.description}` : option.label })) }
        : { type: "string", title: message, minLength: 1 };
      let answer = null;
      try {
        const response = await client.request(methods.client.elicitation.create, {
          mode: "form",
          sessionId: outerId,
          toolCallId,
          message,
          requestedSchema: { type: "object", required: ["answer"], properties: { answer: property } },
        });
        if (CreateElicitationResponse?.isAccept ? CreateElicitationResponse.isAccept(response) : response?.action === "accept") {
          answer = typeof response.content?.answer === "string" ? response.content.answer : null;
        }
      } finally {
        await notify(outerId, {
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: answer === null ? "failed" : "completed",
          content: [{ type: "content", content: { type: "text", text: answer === null ? "Declined" : answer } }],
        });
      }
      void lang;
      return answer;
    };
  }

  function promptHandler(ask, lang) {
    const yes = t("yes", lang);
    const no = t("no", lang);
    return {
      async select(message, options, defaultValue) {
        const labelled = options.map((option, index) => {
          const duplicate = options.findIndex((other) => other.label === option.label) !== index;
          const text = duplicate ? `${option.label} (${option.value})` : option.label;
          const notes = [option.description, option.value === defaultValue ? "default" : undefined].filter(Boolean).join(" · ");
          return { value: option.value, label: text, ...(notes ? { description: notes } : {}) };
        });
        const answer = await ask({ message, options: labelled });
        return labelled.find((option) => option.label === answer)?.value ?? null;
      },
      async confirm(message, defaultYes) {
        const answer = await ask({ message, options: defaultYes ? [{ label: yes }, { label: no }] : [{ label: no }, { label: yes }] });
        return answer === null ? null : answer === yes;
      },
      async input(message) {
        return ask({ message });
      },
    };
  }

  // --- commands --------------------------------------------------------------
  function formatTasks(outer, lang) {
    if (!taskModule?.TaskRunner || !statusLabel) return t("unavailable", lang);
    const tasks = new taskModule.TaskRunner(outer.cwd).listAllTaskItems();
    if (tasks.length === 0) return t("noTasks", lang);
    const sorted = [...tasks].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const shown = sorted.slice(0, MAX_LISTED_TASKS);
    const lines = [`**${t("tasksHeader", lang)}**`, ""];
    for (const task of shown) {
      const summary = String(task.summary ?? task.content ?? "").split("\n")[0]?.trim() ?? "";
      const short = summary.length > 100 ? `${summary.slice(0, 99)}…` : summary;
      lines.push(`- \`${statusLabel.formatTaskStatusLabel(task)}\` ${short} (${formatLocalShortDate(task.createdAt)})`);
    }
    if (sorted.length > shown.length) lines.push("", t("tasksTruncated", lang, { shown: String(shown.length), total: String(sorted.length) }));
    return lines.join("\n");
  }

  /** Run a ready task through the core's /go path, with the session's /go action. */
  async function runReadyTask(outerId, task) {
    const outer = sessions.get(outerId);
    outer.pendingTask = task;
    outer.running = true;
    try {
      return await outer.core.handleSessionPrompt({ sessionId: outer.innerId, prompt: [{ type: "text", text: "/go" }] });
    } finally {
      outer.pendingTask = undefined;
      outer.running = false;
    }
  }

  async function runCommand(outerId, command) {
    const outer = sessions.get(outerId);
    const lang = langOf(outer);
    const reply = async (text) => {
      await notify(outerId, messageChunk(outer, text, true));
      return { stopReason: "end_turn" };
    };
    const change = async (patch, done) => {
      try {
        await applySettings(outerId, patch);
      } catch (error) {
        return reply(t("settingFailed", lang, { reason: errorMessage(error) }));
      }
      return reply(done);
    };
    try {
      switch (command.name) {
        case "tasks":
          return reply(formatTasks(outer, lang));
        case "workflow": {
          const workflows = workflowsOf(outer);
          if (command.args === "") {
            const lines = workflows.map((name) => (name === outer.workflow ? `- **${name}**` : `- ${name}`));
            return reply([t("workflowList", lang, { current: outer.workflow }), "", ...lines].join("\n"));
          }
          const looksLikePath = command.args.includes("/") || /\.ya?ml$/u.test(command.args);
          if (!workflows.includes(command.args) && !looksLikePath) return reply(t("workflowUnknown", lang, { workflow: command.args }));
          return change({ workflow: command.args }, t("workflowSet", lang, { workflow: command.args }));
        }
        case "interaction": {
          const choices = MODES.join(", ");
          if (command.args === "") return reply(t("modeCurrent", lang, { mode: outer.mode, choices }));
          if (!MODES.includes(command.args)) return reply(t("modeUnknown", lang, { mode: command.args, choices }));
          if (outer.mode === command.args) return reply(t("modeSet", lang, { mode: command.args }));
          return change({ mode: command.args }, t("modeSet", lang, { mode: command.args }));
        }
        case "provider": {
          const known = providerTypes?.PROVIDER_TYPES ?? [];
          const current = outer.info?.providerType ?? "";
          if (command.args === "") return reply([t("providerList", lang, { current }), "", ...known.map((name) => (name === current ? `- **${name}**` : `- ${name}`))].join("\n"));
          if (!known.includes(command.args)) return reply(t("providerUnknown", lang, { provider: command.args }));
          if (aliasOf(command.args) === aliasOf(current)) return reply(t("providerSet", lang, { provider: command.args }));
          return change({ provider: command.args, model: undefined, effort: undefined }, t("providerSet", lang, { provider: command.args }));
        }
        case "model": {
          const effective = outer.model ?? outer.info?.defaultModel ?? outer.info?.model ?? DEFAULT_LEVEL;
          if (command.args === "") return reply(t("modelCurrent", lang, { model: effective, provider: outer.info?.providerType ?? "" }));
          const reset = command.args === DEFAULT_LEVEL || command.args === outer.info?.defaultModel;
          return change({ model: reset ? undefined : command.args }, t("modelSet", lang, { model: reset ? (outer.info?.defaultModel ?? DEFAULT_LEVEL) : command.args }));
        }
        case "effort": {
          const support = effortSupport(outer);
          if (!support) return reply(t("effortUnsupported", lang, { provider: outer.info?.providerType ?? "" }));
          const choices = [DEFAULT_LEVEL, ...support.levels].join(", ");
          if (command.args === "") return reply(t("effortCurrent", lang, { effort: outer.effort ?? DEFAULT_LEVEL, choices }));
          if (command.args !== DEFAULT_LEVEL && !support.levels.includes(command.args)) return reply(t("effortUnknown", lang, { effort: command.args, choices }));
          return change({ effort: command.args === DEFAULT_LEVEL ? undefined : command.args }, t("effortSet", lang, { effort: command.args }));
        }
        case "accept": {
          const latest = outer.conversation?.getLatestAssistantMessage?.();
          if (!latest) return reply(label("interactive.ui.acceptNoAssistant", lang, t("unavailable", lang)));
          await notify(outerId, messageChunk(outer, `${t("acceptStart", lang)}\n\n`, true));
          return runReadyTask(outerId, latest);
        }
        case "replay": {
          if (!outer.lastTask) return reply(t("replayNone", lang));
          await notify(outerId, messageChunk(outer, `${t("replayStart", lang)}\n\n`, true));
          return runReadyTask(outerId, outer.lastTask);
        }
        case "cancel": {
          if (!outer.running) return reply(t("nothingRunning", lang));
          await outer.core.handleSessionCancel({ sessionId: outer.innerId });
          return reply(t("cancelled", lang));
        }
        case "tell":
        case "requeue":
        case "retry":
        case "issue": {
          const conversation = outer.conversation;
          const context = outer.commandContext;
          const runner = {
            tell: tellModule?.runTellCommand,
            requeue: retryModule?.runAssistantRetryCommand,
            retry: retryModule?.runAssistantRetryCommand,
            issue: issueModule?.resolveIssueCommand,
          }[command.name];
          if (!runner || !conversation?.snapshotHistory || !context || !promptStore) return reply(t("unavailable", lang));
          const handler = promptHandler(asker(outerId, lang), lang);
          const notice = await promptStore.run(handler, async () => {
            if (command.name === "issue") {
              const resolved = runner(outer.cwd, command.args, lang);
              conversation.setSourceContext(resolved.sourceContext);
              return resolved.notice;
            }
            if (command.name === "tell") {
              const preferredRunSlug = conversation.getReferenceRunSlug?.();
              return runner({
                showProgress: false,
                cwd: outer.cwd,
                lang,
                inlineText: command.args,
                history: conversation.snapshotHistory(),
                sessionContext: context.sessionContext,
                ...(preferredRunSlug === undefined ? {} : { preferredRunSlug }),
              });
            }
            return runner({
              showProgress: false,
              cwd: outer.cwd,
              lang,
              command: command.name,
              inlineText: command.args,
              history: conversation.snapshotHistory(),
              sessionContext: context.sessionContext,
              formalSpec: context.formalSpec,
              ...(context.formalSpecComments === undefined ? {} : { formalSpecComments: context.formalSpecComments }),
              ...(context.promptContext === undefined ? {} : { promptContext: context.promptContext }),
            });
          });
          conversation.recordOperationResult?.(notice);
          return reply(notice);
        }
      }
    } catch (error) {
      outer.running = false;
      return reply(`/${command.name}: ${errorMessage(error)}`);
    }
    return reply(t("unavailable", lang));
  }

  // --- the ACP app -------------------------------------------------------------
  const passThroughParser = { parse: (params) => params };

  async function resumeOrLoad(params, replay) {
    const id = params.sessionId;
    trace(JSON.stringify({ method: replay ? "session/load" : "session/resume", sessionId: id, cwd: params.cwd }));
    const outer = await ensureSession(id, params.cwd);
    if (!outer) throw new Error(`Unknown ACP session: ${id}`);
    if (replay) {
      for (const message of outer.conversation?.snapshotHistory?.() ?? []) {
        if (typeof message?.content !== "string" || message.content === "") continue;
        await notify(id, { sessionUpdate: message.role === "user" ? "user_message_chunk" : "agent_message_chunk", content: { type: "text", text: message.content } });
      }
    }
    outer.announced = false;
    setTimeout(() => void announce(id), ANNOUNCE_DELAY_MS).unref?.();
    return { configOptions: configOptions(outer) };
  }

  const app = agent({ name: "TAKT" })
    .onConnect((connection) => {
      client = connection.client;
    })
    .onRequest(methods.agent.initialize, passThroughParser, async ({ params }) => {
      trace(JSON.stringify({ method: "initialize", params }));
      initializeParams = params;
      const probe = createTaktAcpAgent({});
      const result = await probe.handleInitialize(params);
      const capabilities = result.agentCapabilities ?? {};
      return {
        ...result,
        agentCapabilities: {
          ...capabilities,
          ...(canPersist ? { loadSession: true } : {}),
          promptCapabilities: { ...capabilities.promptCapabilities, ...(features.images ? { image: true } : {}) },
          sessionCapabilities: { ...capabilities.sessionCapabilities, ...(canPersist ? { resume: {} } : {}) },
        },
      };
    })
    .onRequest(methods.agent.session.new, passThroughParser, async ({ params }) => {
      trace(JSON.stringify({ method: "session/new", cwd: params.cwd, mcpServers: params.mcpServers?.length ?? 0 }));
      const outerId = randomUUID();
      const outer = newOuter(outerId, params.cwd, {
        goAction: params.defaultAction === "direct" ? "direct" : "enqueue",
        ...(params.taskContext ? { taskContext: params.taskContext } : {}),
      });
      sessions.set(outerId, outer);
      try {
        imageStore(outer);
        await openInner(outerId, outer);
      } catch (error) {
        sessions.delete(outerId);
        throw error;
      }
      persist(outer);
      setTimeout(() => void announce(outerId), ANNOUNCE_DELAY_MS).unref?.();
      return { sessionId: outerId, configOptions: configOptions(outer) };
    })
    .onRequest(methods.agent.session.resume, passThroughParser, async ({ params }) => resumeOrLoad(params, false))
    .onRequest(methods.agent.session.load, passThroughParser, async ({ params }) => resumeOrLoad(params, true))
    .onRequest(methods.agent.session.prompt, passThroughParser, async ({ params }) => {
      const outerId = params.sessionId;
      const outer = sessions.get(outerId) ?? (await ensureSession(outerId));
      if (!outer) throw new Error(`Unknown ACP session: ${outerId}`);
      trace(JSON.stringify({ method: "session/prompt", sessionId: outerId, text: lastText(params.prompt ?? []).slice(0, 200) }));
      outer.midLine = false;
      if (outer.dirty) await rebuild(outerId);
      if (!outer.announced) {
        outer.announced = true;
        await announce(outerId);
      }
      const prepared = await convertPrompt(outer, withoutClientContext(params.prompt ?? []));
      for (const notice of prepared.notices) await notify(outerId, messageChunk(outer, `${notice}\n\n`, true));
      const command = parseCommand(lastText(prepared.wordsOnly));
      try {
        if (command) return await runCommand(outerId, command);
        outer.running = true;
        outer.plan = undefined;
        try {
          return await outer.core.handleSessionPrompt({ ...params, sessionId: outer.innerId, prompt: prepared.blocks });
        } finally {
          outer.running = false;
        }
      } finally {
        persist(outer);
      }
    })
    .onRequest(methods.agent.session.setConfigOption, passThroughParser, async ({ params }) => {
      const outer = sessions.get(params.sessionId) ?? (await ensureSession(params.sessionId));
      if (!outer) throw new Error(`Unknown ACP session: ${params.sessionId}`);
      const value = params.value;
      if (typeof value !== "string") throw new Error(`Config option ${params.configId} takes a value id`);
      let patch;
      switch (params.configId) {
        case "mode":
          if (!MODES.includes(value)) throw new Error(`Unsupported interaction mode: ${value}`);
          patch = { mode: value };
          break;
        case "workflow": {
          const looksLikePath = value.includes("/") || /\.ya?ml$/u.test(value);
          if (!workflowsOf(outer).includes(value) && !looksLikePath) throw new Error(`Unknown workflow: ${value}`);
          patch = { workflow: value };
          break;
        }
        case "go_action":
          if (value !== "enqueue" && value !== "direct") throw new Error(`Unsupported /go action: ${value}`);
          patch = { goAction: value };
          break;
        case "model":
          patch = { model: value === DEFAULT_LEVEL || value === defaultModelOf(outer) ? undefined : value };
          break;
        case "thought_level": {
          const support = effortSupport(outer);
          if (!support) throw new Error("This provider has no effort setting");
          if (value !== DEFAULT_LEVEL && !support.levels.includes(value)) throw new Error(`Unsupported effort: ${value}`);
          patch = { effort: value === DEFAULT_LEVEL ? undefined : value };
          break;
        }
        default:
          throw new Error(`Unknown config option: ${params.configId}`);
      }
      // A running turn keeps its core; the change applies from the next prompt.
      await applySettings(params.sessionId, patch);
      return { configOptions: configOptions(outer) };
    })
    .onNotification(methods.agent.session.cancel, passThroughParser, async ({ params }) => {
      // Only while a turn runs: a cancel with nothing to cancel would otherwise
      // be held by the core and abort the next prompt.
      const outer = sessions.get(params.sessionId);
      if (outer?.core && outer.running) await outer.core.handleSessionCancel({ sessionId: outer.innerId });
    });

  const { Readable, Writable } = await import("node:stream");
  app.connect(ndJsonStream(Writable.toWeb(protocolOutput), Readable.toWeb(process.stdin)));
}
