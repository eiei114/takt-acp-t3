// TAKT's director and manager conversations as ACP agents (for T3 Code).
//
// The TAKT daemon owns these conversations; `takt director` / `takt manager`
// are TUIs attached to them over daemon IPC. This agent attaches the same way
// (ConversationIpcClient from the installed TAKT), so a T3 thread, the TUI and
// Slack all see one conversation:
//
//   director  assignment { kind: "daemon" }
//   manager   assignment { kind: "repository", repositoryDirectory: <thread cwd> }
//
// A prompt becomes a `message` command; the turn ends with its result. The
// goal proposal is offered as an ACP form (register / dismiss), and questions
// routed to a person as answer forms, both sent back as the TUI sends them
// (approve_summary / dismiss_summary / answer_question). Cancel sends
// abort_turn. Nothing else in TAKT is changed.
//
// TAKT internals (module paths under dist/): the director is experimental and
// its protocol may change. `--self-check` reports whether everything loads.
import { exec, execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { currentLang } from "./lang.mjs";
import { chatOverride, effortOfResolved, effortSpec, readRoleEffort, ROLE_PROFILE, roleLayerFile, writeRoleEffort } from "../lib/role-effort.mjs";
import { CLAUDE_MODELS, decodeChoice, effortValues, encodeChoice, opencodeModels, readCodexModels } from "../lib/model-catalog.mjs";
import { taktDependencyFile } from "../lib/find-executable.mjs";
import { SAVE_RETRY_DELAY_MS, shouldRetrySave, showsTurnRan } from "../lib/save-retry.mjs";
import { followConnection } from "../lib/turn-connection.mjs";
import { withoutClientContext } from "../lib/client-context.mjs";
import { deliveredStore, missedResults, newestResult } from "../lib/delivered.mjs";
import { decideProposal, proposalKey, proposalOf, stillWaiting } from "../lib/proposal.mjs";
import {
  activityLabel,
  clientTakesUnpromptedReplies,
  idleStatusTitle,
  openStatusTitle,
  turnPhase,
  turnStatusTitle,
  UNPROMPTED_REPLIES_META,
} from "../lib/status.mjs";
import { ACCOUNT_KEEP, CLAUDE_PROVIDERS, chooseClaudeAccount, claudeAccountFiles, currentClaudeAccount, discoverClaudeAccounts } from "../lib/claude-account.mjs";

/** This package's version, from its package.json (shipped beside bin/). */
const PACKAGE_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

// T3 Code does not keep an agent's stderr, so warnings also go to ~/.takt-acp-t3/agent.log
// (started over when it passes 1 MB). Best effort.
function logWarning(message) {
  try {
    const dir = process.env.TAKT_ACP_T3_HOME || join(homedir(), ".takt-acp-t3");
    const file = join(dir, "agent.log");
    mkdirSync(dir, { recursive: true });
    const line = `${new Date().toISOString()} ${process.pid} ${message}\n`;
    if (existsSync(file) && statSync(file).size > 1_000_000) writeFileSync(file, line);
    else appendFileSync(file, line);
  } catch {
    // Logging must never break the agent.
  }
}
const warn = (message) => {
  process.stderr.write(`takt-conversation-acp-t3: ${message}\n`);
  logWarning(message);
};
const errorMessage = (error) => (error instanceof Error ? error.message : String(error));
// Reading a long conversation (12 MB) right after connecting can take a while on a busy PC.
const READ_WAIT_MS = 60_000;
// Each snapshot read makes the daemon rebuild the conversation view, tool history of every past
// turn included (a long manager conversation measured 12 MB, 100-200 ms per read). The daemon
// answers a connection's requests one at a time, and a request left unanswered for 5 s makes
// TAKT drop the connection, so read no more often than needed. Proposals and questions arrive
// through the snapshot, so a few seconds of delay is fine.
const REFRESH_MS = 5_000;
// While a turn runs, its output is pushed; the snapshot is only a fallback, so read it less often.
// On Windows the daemon's save (write a temp file, rename it over the conversation file) fails
// with EPERM when a snapshot read has the file open at that moment.
// (A turn that fails that way before it did anything is sent again: lib/save-retry.mjs.)
const TURN_REFRESH_MS = 15_000;
// Work the manager does with no prompt open is shown again this often while it runs (T3 Code
// closes a woken thread after 3 s of quiet), and dropped when nothing came for it this long.
const IDLE_WORK_BEAT_MS = 2_000;
const IDLE_WORK_STALE_MS = 60_000;

const MODULES = {
  ipc: "features/manager/conversationIpcClient.js",
  summary: "features/manager/summaryDisplay.js",
  config: "infra/config/index.js",
  paths: "infra/config/paths.js",
  endpoint: "infra/daemon/ipcEndpoint.js",
  assistant: "features/interactive/assistantConfig.js",
  providers: "infra/providers/index.js",
  startup: "features/manager/startupResolution.js",
  managers: "features/director/managers.js",
  registry: "infra/config/global/projectRegistry.js",
  managedDefinitions: "infra/managed-providers/definitions.js",
  managedLoader: "infra/managed-providers/loader.js",
  i18n: "shared/i18n/index.js",
  runtimeSchema: "infra/config/runtime-provider/schema.js",
  globalConfig: "infra/config/global/index.js",
  managedPackage: "infra/managed-providers/package.js",
  // The TUI's status line: what the manager is doing (thinking, responding, a tool).
  statusText: "features/tui/statusText.js",
};

async function loadInternals(taktRoot) {
  const dist = join(taktRoot, "dist");
  const errors = [];
  const modules = {};
  for (const [key, path] of Object.entries(MODULES)) {
    try {
      modules[key] = await import(pathToFileURL(join(dist, path)).href);
    } catch (error) {
      errors.push(`${path}: ${errorMessage(error)}`);
    }
  }
  let sdk = null;
  try {
    sdk = await import(pathToFileURL(taktDependencyFile(taktRoot, "@agentclientprotocol/sdk", "dist/acp.js")).href);
  } catch (error) {
    errors.push(`@agentclientprotocol/sdk: ${errorMessage(error)}`);
  }
  // TAKT's own yaml writes the effort into runtime.yaml (comments kept); without it the effort cannot be chosen here.
  let yaml = null;
  try {
    const resolved = createRequire(join(taktRoot, "package.json")).resolve("yaml");
    const loaded = await import(pathToFileURL(resolved).href);
    yaml = loaded.parseDocument ? loaded : loaded.default;
  } catch {
    yaml = null;
  }
  const ok = Boolean(modules.ipc?.ConversationIpcClient && modules.paths?.getGlobalConfigDir && modules.endpoint?.resolveDaemonConfigDirectory && sdk);
  return { modules, sdk, yaml, ok, errors };
}

export async function selfCheck({ taktRoot, mode }) {
  const { ok, errors } = await loadInternals(taktRoot);
  let version = null;
  try {
    version = JSON.parse((await import("node:fs")).readFileSync(join(taktRoot, "package.json"), "utf8")).version ?? null;
  } catch {
    // Unknown version.
  }
  return { ok, mode, taktRoot, taktVersion: version, errors };
}

// --- provider choice ----------------------------------------------------------------
// TAKT runs the director only on providers that can restrict it to its MCP
// tools (Claude, OpenCode), and the manager only on providers with structured
// output and stdio MCP (Claude, Codex, OpenCode). Both default to the
// conversation-mode (assistant) provider of runtime.yaml; the chat can override
// it per attachment, as `takt manager --provider` does, without editing files.
const PROVIDER_CHOICES = { director: ["claude", "opencode"], manager: ["claude", "codex", "opencode"] };
const DEFAULT_CHOICE = "default";
// The client picks from a model list: the providers' real models in one "model"
// option, and each model's efforts (lib/model-catalog.mjs).
const acpHome = () => process.env.TAKT_ACP_T3_HOME || join(homedir(), ".takt-acp-t3");
const settingsFile = () => join(acpHome(), "conversation-agents.json");

function readSettings() {
  try {
    return JSON.parse(readFileSync(settingsFile(), "utf8"));
  } catch {
    return {};
  }
}

function writeSettings(settings) {
  try {
    const file = settingsFile();
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify(settings, null, 1));
    renameSync(`${file}.tmp`, file);
  } catch (error) {
    warn(`could not save settings: ${errorMessage(error)}`);
  }
}

// --- text helpers ---------------------------------------------------------------------

const TEXT = {
  ja: {
    director: "TAKT Director",
    manager: "TAKT Manager",
    connected: (name) => `${name} に接続しました。会話は TAKT の daemon が保持しているため、ターミナルの TUI や Slack と同じ会話です。`,
    recent: "これまでの会話（最近のもの）",
    you: "あなた",
    pendingProposal: "確認待ちの登録案があります。/proposal で確認できます。",
    pendingQuestions: (n) => `あなた宛ての質問が ${n} 件あります。/questions で回答できます。`,
    idleQuestion: (body) => `マネージャーから質問が届きました: ${body}\n/questions を送ると回答フォームを出します。`,
    idleProposal: "ゴールの登録案が届きました。/proposal を送ると確認できます。",
    saveRetry: "TAKT が会話を保存できなかったので、もう一度送ります。",
    proposalTitle: "ゴールの登録案",
    register: "登録する",
    registerWithIssue: "登録して Issue も作る",
    discuss: "内容を直す（次のメッセージで伝える）",
    dismiss: "登録せずに会話に戻る（登録案を取り下げる）",
    later: "あとで決める",
    proposalHint: "登録すると、担当のマネージャーにゴールが登録されます。登録せずにほかのメッセージを送ると、この登録案は取り下げられます。",
    proposalLater: "登録案はそのまま残しています。/proposal でもう一度表示できます。ほかのメッセージを送ると取り下げられます。",
    proposalDiscuss: "次のメッセージで直したい点を伝えてください。マネージャーがこの登録案を直します。",
    noProposal: "確認待ちの登録案はありません。",
    noQuestions: "あなた宛ての未回答の質問はありません。",
    question: (kind) => `あなた宛ての質問（${kind}）`,
    answer: "回答",
    done: "完了した",
    unable: "できなかった",
    approvalElsewhere: "承認の質問は TUI（Ctrl+R）で回答してください。",
    skip: "回答せずに閉じました。/questions でもう一度表示できます。",
    registered: (objective, id) => `ゴールを登録しました: ${objective}（${id}）`,
    disconnected: "daemon との接続が切れたまま戻りませんでした。ターンは daemon で続いているかもしれません。もう一度送ると再接続し、届いた結果を表示します。",
    reconnecting: "daemon との接続が切れました。ターンは daemon で続いているので、再接続を待っています。",
    stoppedWaiting: "接続の回復待ちをやめました。ターンは daemon で続いているかもしれません。もう一度送ると再接続し、届いた結果を表示します。",
    cannotOpen: (n) => `${n} の会話を開けませんでした。`,
    stopped: "止めました。",
    nothingRunning: "実行中のターンはありません。",
    status: (s) => `接続: ${s.connection} / 実行中: ${s.running ? "はい" : "いいえ"} / 待ち: ${s.queued} 件 / 登録案: ${s.pending ? "あり" : "なし"} / あなた宛ての質問: ${s.questions} 件`,
    whileAway: "このスレッドの外で届いたメッセージ",
    missed: "接続が切れていた間に届いた返事（まだ表示していないもの）",
    missedOlder: (n) => `ほかに古い未表示の返事が ${n} 件あります（TUI で読めます）。`,
    answering: "あなたのメッセージ",
    other: "（ほかの画面から）",
    formsUnavailable: "この画面ではフォームを表示できないため、ターミナルの TUI か Slack で確認してください。",
    providerDefault: (p) => `既定（runtime.yaml の対話用設定: ${p ?? "未設定"}）`,
    providerUnsupported: (mode, provider, choices) =>
      `${mode === "director" ? "ディレクター" : "マネージャー"}は ${provider} では動きません（TAKT の制約: ${mode === "director" ? "ツールを MCP だけに制限できるプロバイダが必要" : "構造化出力と stdio MCP に対応したプロバイダが必要"}）。「モデル」で ${choices.join(" / ")} のモデルを選んでください。`,
    providerNow: (p) => `プロバイダ: ${p}`,
    providerNotReady: "（このままでは動きません。メッセージを送ると、プロバイダの選択・インストール・モデルの指定のうち必要なものをその場で案内します）",
    pickProvider: "使うプロバイダを選んでください",
    pickProviderBody: (mode, provider) =>
      `${mode === "director" ? "ディレクター" : "マネージャー"}は ${provider ?? "未設定のプロバイダ"} では動きません（TAKT の制約: ${mode === "director" ? "ツールを MCP だけに制限できるプロバイダが必要" : "構造化出力と stdio MCP に対応したプロバイダが必要"}）。どれを使いますか？ 未導入のものは、選ぶと TAKT の管理 SDK をインストールしてから送ります。プロバイダ側のログイン（claude / codex / opencode）は別途必要です。`,
    choiceReady: (p) => `${p}（導入済み）`,
    choiceMissing: (p, size) => `${p}（未導入 — インストールする${size ? `・約 ${size} MB` : ""}）`,
    optionMissing: (p) => `${p}（未導入）`,
    installTitle: (p) => `${p} の SDK が入っていません`,
    installBody: (p, managed, size) =>
      `TAKT は ${p} を、TAKT が管理する SDK（${managed}）で動かします。いま入っていないので、このままでは送れません。\n\ntakt install ${managed} を実行してインストールしますか？${size ? `（約 ${size} MB をダウンロード）` : ""}\n\nプロバイダ側のログイン（claude / codex / opencode）は別途必要です。`,
    installYes: (size) => `インストールする${size ? `（約 ${size} MB）` : ""}`,
    installNo: "やめる",
    installSkipped: (p, managed) => `送りませんでした。${p} を使うには SDK のインストールが必要です（takt install ${managed}）。`,
    installing: (managed) => `takt install ${managed}`,
    installed: (p) => `${p} の SDK を入れました。`,
    installFailed: (managed, code) => `takt install ${managed} が失敗しました（終了コード ${code}）。出力を確認してください。`,
    switchedProvider: (p) => `プロバイダを ${p} に切り替えました。`,
    goalRequestFallback: "現在の会話から、ゴール登録用の要約を作成してください。目的、範囲外、受け入れ条件、作業の制約を含む構造化応答の summary を返してください。材料が不足して要約できない場合は、理由を message で説明し、summary は null にしてください。",
    modelTitle: (p) => `${p} のモデルを入力してください`,
    modelBody: (p, list, more) =>
      `TAKT の ${p} は、モデルを provider/model 形式で指定する必要があります（例: opencode/big-pickle）。${list.length > 0 ? `\n\n使えるモデルの例:\n${list.map((entry) => `- ${entry}`).join("\n")}${more > 0 ? `\n- ほか ${more} 件（ターミナルで opencode models）` : ""}` : ""}\n\nあとから /model で変えられます。`,
    modelNow: (p, model) => `${p} のモデル: ${model ?? "既定"}`,
    modelSet: (p, model) => (model ? `${p} のモデルを ${model} にしました。` : `${p} のモデルを既定に戻しました。`),
    modelBad: (p) => `${p} のモデルは provider/model 形式で指定してください（例: opencode/big-pickle）。`,
    modelNeeded: (p) => `${p} はモデルの指定が必要なため、送りませんでした。/model provider/model で指定してください。`,
    modelKept: (p, model) => `${p} のモデルは変えませんでした（${model ?? "未設定"}）。`,
    modelDefaultOnly: "既定のプロバイダ（runtime.yaml の対話用設定）を使っているときは、モデルも runtime.yaml の設定に従います。「モデル」でプロバイダのモデルを選ぶと変えられます。",
    modelLabel: "モデル",
    modelDescription: "この会話のプロバイダとモデル（TAKT が対応するもの）。既定は runtime.yaml の対話用設定です。",
    modelProviderDefault: (p) => `${p} · 既定のモデル`,
    effortLabel: "推論の強さ（effort）",
    effortDescription: "TAKT の runtime.yaml に保存します（ディレクターは ~/.takt/.takt/runtime.yaml、マネージャーは ~/.takt/runtime.yaml の assistant 設定）。次のメッセージから効きます。",
    effortProviderDefault: "プロバイダの既定",
    effortDefault: (shown) => `既定（${shown}）`,
    effortBack: "既定に戻す（runtime.yaml の設定）",
    effortUnavailable: "TAKT の yaml を読み込めなかったため、ここでは effort を変えられません。runtime.yaml を直接編集してください。",
    effortSet: (effort, provider, file, profile) => `effort を ${effort} にしました（${provider ?? "?"}、${file} の ${profile}）。次のメッセージから効きます。`,
    effortCleared: (file) => `effort を runtime.yaml の設定に戻しました（${file}）。`,
    effortShared: "TAKT にマネージャー専用の設定はないため、この設定は takt の対話モード（assistant）と、専用の設定がないときのディレクターにも効きます。",
    effortNotApplied: (current) => `ただし、このチャットで TAKT が使う effort は ${current ?? "プロバイダの既定"} です（このリポジトリの .takt/runtime.yaml が優先されている可能性があります）。`,
    effortFailed: "effort を変えられませんでした。runtime.yaml は元のままです。",
    accountLabel: "Claude アカウント",
    accountDescription: "TAKT の Claude（claude / claude-sdk）が使う Claude Code のアカウント。TAKT 全体の設定です（~/.takt/config.yaml の claude_cli_path）。次のメッセージから効きます。",
    accountKeep: "TAKT の既定（デーモンの環境のまま）",
    accountSet: (label, file) => `Claude アカウントを ${label} にしました（${file} の claude_cli_path）。次のメッセージから使います。続きの会話はこのアカウントへ引き継ぎます。`,
    accountCleared: (file) => `Claude アカウントの指定を外しました（${file}）。TAKT はデーモンの環境のアカウントで動きます。`,
    accountShared: "TAKT の Claude で動くもの（マネージャー、ディレクター、claude を使うタスク）すべてに効きます。",
    accountFailed: "Claude アカウントを切り替えられませんでした。config.yaml は元のままです。",
    accountUnavailable: "TAKT の yaml を読み込めなかったため、ここではアカウントを変えられません。",
    managerNow: (label) => `マネージャー: ${label}`,
    defaultTitle: (label, director) => (director ? "TAKT ディレクター" : `${label} · マネージャー`),
    managerLabel: "マネージャー",
    thisRepository: (name) => `${name}（このリポジトリ・新規）`,
    noManagerChoice: "マネージャーなし",
    workspaceShort: (name, count) => `${name}（ワークスペース・${count}）`,
    pickManager: "話すマネージャーを選んでください",
    pickManagerBody: "TAKT のマネージャーはリポジトリごと、またはワークスペース（複数のリポジトリ）ごとにいます。このスレッドの場所に関係なく、どのマネージャーとも話せます。",
    noManagers: "まだマネージャーがいません。Git リポジトリでこのチャットを開くと、そのリポジトリのマネージャーになります。リポジトリを増やしたいときは、マネージャーに「このリポジトリも担当して」と頼むとワークスペースになります。",
    managerList: (lines) => `マネージャー一覧（/manager 番号 で切り替え）:\n${lines}`,
    switched: (label) => `${label} と話します。`,
    workspace: (name, count) => `ワークスペース「${name}」（${count} リポジトリ）`,
    commands: {
      manager: "話しているマネージャーを表示・切り替える（リポジトリ・ワークスペース）",
      "make-goal": "ここまでの会話からゴールの登録案を作る・作り直す",
      verify: "現在の形式仕様を検証する（形式仕様モードのリポジトリのみ）",
      clear: "会話をクリアして新しく始める",
      model:"プロバイダのモデルを表示・変更する（/model provider/model、/model default で既定に戻す）",
      proposal: "確認待ちのゴールの登録案を確認し、登録するか取り下げる",
      questions: "あなた宛ての未回答の質問に回答する",
      status: "接続・実行中のターン・待ち件数・登録案・質問の状態を表示",
      stop: "実行中のターンを停止",
    },
  },
  en: {
    director: "TAKT Director",
    manager: "TAKT Manager",
    connected: (name) => `Connected to ${name}. The TAKT daemon owns this conversation, shared with the TUI and Slack.`,
    recent: "Earlier in this conversation",
    you: "You",
    pendingProposal: "A goal proposal is waiting. Use /proposal to review it.",
    pendingQuestions: (n) => `${n} question(s) are waiting for you. Use /questions to answer.`,
    idleQuestion: (body) => `The manager asked you: ${body}\nSend /questions to answer it in a form.`,
    idleProposal: "A goal proposal arrived. Send /proposal to review it.",
    saveRetry: "TAKT could not save the conversation; sending again.",
    proposalTitle: "Goal proposal",
    register: "Register goal",
    registerWithIssue: "Register goal and create an issue",
    discuss: "Change it (say how in the next message)",
    dismiss: "Return to conversation without registering (dismiss)",
    later: "Decide later",
    proposalHint: "Registering adds the goal to its manager. Sending any other message without registering dismisses this proposal.",
    proposalLater: "The proposal is still there; /proposal shows it again. Sending another message dismisses it.",
    proposalDiscuss: "Say what to change in your next message; the manager revises this proposal.",
    noProposal: "No goal proposal is waiting.",
    noQuestions: "No questions are waiting for you.",
    question: (kind) => `Question for you (${kind})`,
    answer: "Answer",
    done: "Done",
    unable: "Unable",
    approvalElsewhere: "Answer approval questions in the TUI (Ctrl+R).",
    skip: "Closed without answering. /questions shows it again.",
    registered: (objective, id) => `Goal registered: ${objective} (${id})`,
    disconnected: "The daemon connection did not come back. The turn may still be running there; send again to reconnect and see its result.",
    reconnecting: "Lost the daemon connection. The turn keeps running in the daemon; waiting to reconnect.",
    stoppedWaiting: "Stopped waiting for the daemon connection. The turn may still be running there; send again to reconnect and see its result.",
    cannotOpen: (n) => `Could not open the ${n} conversation.`,
    stopped: "Stopped.",
    nothingRunning: "Nothing is running.",
    status: (s) => `connection: ${s.connection} / running: ${s.running ? "yes" : "no"} / queued: ${s.queued} / proposal: ${s.pending ? "yes" : "no"} / questions: ${s.questions}`,
    whileAway: "Received outside this thread",
    missed: "Replies that arrived while disconnected (not shown yet)",
    missedOlder: (n) => `${n} older unshown repl${n === 1 ? "y" : "ies"} (readable in the TUI).`,
    answering: "Your message",
    other: "(from another client)",
    formsUnavailable: "This client cannot show forms; use the TUI or Slack.",
    providerDefault: (p) => `Default (runtime.yaml assistant: ${p ?? "not set"})`,
    providerUnsupported: (mode, provider, choices) =>
      `The ${mode} cannot run on ${provider} (a TAKT requirement). Choose a ${choices.join(" / ")} model under Model.`,
    providerNow: (p) => `provider: ${p}`,
    providerNotReady: " (cannot run as is; sending a message walks you through choosing a provider, installing it, or setting its model)",
    pickProvider: "Choose a provider",
    pickProviderBody: (mode, provider) =>
      `The ${mode} cannot run on ${provider ?? "an unset provider"} (a TAKT requirement). Which one should it use? Choosing one that is not installed installs TAKT's managed SDK first. Signing in to the provider (claude / codex / opencode) is separate.`,
    choiceReady: (p) => `${p} (installed)`,
    choiceMissing: (p, size) => `${p} (not installed — install${size ? `, about ${size} MB` : ""})`,
    optionMissing: (p) => `${p} (not installed)`,
    installTitle: (p) => `The ${p} SDK is not installed`,
    installBody: (p, managed, size) =>
      `TAKT runs ${p} with its managed SDK (${managed}), which is not installed, so the message cannot be sent yet.\n\nRun takt install ${managed} now?${size ? ` (about ${size} MB)` : ""}\n\nSigning in to the provider (claude / codex / opencode) is separate.`,
    installYes: (size) => `Install${size ? ` (about ${size} MB)` : ""}`,
    installNo: "Cancel",
    installSkipped: (p, managed) => `Not sent. ${p} needs its SDK (takt install ${managed}).`,
    installing: (managed) => `takt install ${managed}`,
    installed: (p) => `Installed the ${p} SDK.`,
    installFailed: (managed, code) => `takt install ${managed} failed (exit code ${code}); see its output.`,
    switchedProvider: (p) => `Switched the provider to ${p}.`,
    goalRequestFallback: "Summarize the current conversation for goal registration. Return the objective, out-of-scope items, acceptance criteria, and work constraints in the structured response's summary. If there is insufficient material to summarize, explain why in message and return summary: null.",
    modelTitle: (p) => `Enter the ${p} model`,
    modelBody: (p, list, more) =>
      `TAKT's ${p} needs a model as provider/model (e.g. opencode/big-pickle).${list.length > 0 ? `\n\nAvailable, for example:\n${list.map((entry) => `- ${entry}`).join("\n")}${more > 0 ? `\n- and ${more} more (opencode models in a terminal)` : ""}` : ""}\n\nChange it later with /model.`,
    modelNow: (p, model) => `${p} model: ${model ?? "default"}`,
    modelSet: (p, model) => (model ? `The ${p} model is now ${model}.` : `The ${p} model is back to its default.`),
    modelBad: (p) => `Give the ${p} model as provider/model (e.g. opencode/big-pickle).`,
    modelNeeded: (p) => `Not sent: ${p} needs a model. Set one with /model provider/model.`,
    modelKept: (p, model) => `The ${p} model is unchanged (${model ?? "not set"}).`,
    modelDefaultOnly: "With the default provider (runtime.yaml assistant), the model also comes from runtime.yaml. Choose a provider's model under Model to change it.",
    modelLabel: "Model",
    modelDescription: "This conversation's provider and model (the ones TAKT runs it on). Default is runtime.yaml's assistant setting.",
    modelProviderDefault: (p) => `${p} · its default model`,
    effortLabel: "Reasoning effort",
    effortDescription: "Saved to TAKT's runtime.yaml (the director: ~/.takt/.takt/runtime.yaml; the manager: the assistant setting in ~/.takt/runtime.yaml). Applies from the next message.",
    effortProviderDefault: "provider default",
    effortDefault: (shown) => `Default (${shown})`,
    effortBack: "Back to runtime.yaml's setting",
    effortUnavailable: "TAKT's yaml package could not be loaded, so the effort cannot be changed here. Edit runtime.yaml directly.",
    effortSet: (effort, provider, file, profile) => `Effort set to ${effort} (${provider ?? "?"}, ${profile} in ${file}). It applies from the next message.`,
    effortCleared: (file) => `Effort is back to runtime.yaml's own setting (${file}).`,
    effortShared: "TAKT has no manager-only setting, so this also applies to takt's conversation mode (assistant) and to the director when it has no setting of its own.",
    effortNotApplied: (current) => `This chat still resolves to ${current ?? "the provider default"} (the repository's own .takt/runtime.yaml may take precedence).`,
    effortFailed: "Could not change the effort. runtime.yaml is unchanged.",
    accountLabel: "Claude account",
    accountDescription: "The Claude Code account TAKT's Claude provider (claude / claude-sdk) runs on. TAKT-wide (claude_cli_path in ~/.takt/config.yaml). Applies from the next message.",
    accountKeep: "TAKT's default (the daemon's environment)",
    accountSet: (label, file) => `Claude account set to ${label} (claude_cli_path in ${file}). It applies from the next message; ongoing conversations move to this account.`,
    accountCleared: (file) => `The Claude account is no longer set (${file}). TAKT runs on the daemon's account.`,
    accountShared: "This applies to everything TAKT runs on Claude (managers, the director, tasks on claude).",
    accountFailed: "Could not switch the Claude account. config.yaml is unchanged.",
    accountUnavailable: "TAKT's yaml package could not be loaded, so the account cannot be changed here.",
    managerNow: (label) => `Manager: ${label}`,
    defaultTitle: (label, director) => (director ? "TAKT Director" : `${label} · manager`),
    managerLabel: "Manager",
    thisRepository: (name) => `${name} (this repository, new)`,
    noManagerChoice: "No manager",
    workspaceShort: (name, count) => `${name} (workspace, ${count})`,
    pickManager: "Choose the manager to talk to",
    pickManagerBody: "TAKT has a manager per repository or per workspace (several repositories). You can talk to any of them, wherever this thread is.",
    noManagers: "No managers yet. Open this chat in a Git repository to start that repository's manager; ask a manager to take another repository to make it a workspace.",
    managerList: (lines) => `Managers (switch with /manager <number>):\n${lines}`,
    switched: (label) => `Talking to ${label}.`,
    workspace: (name, count) => `workspace "${name}" (${count} repositories)`,
    commands: {
      manager: "Show or switch the manager (repository or workspace)",
      "make-goal": "Create or regenerate a goal proposal from this conversation",
      verify: "Verify the current formal specification (formal specification mode only)",
      clear: "Clear the conversation and start fresh",
      model:"Show or change the provider's model (/model provider/model; /model default to reset)",
      proposal: "Review the waiting goal proposal and register or dismiss it",
      questions: "Answer questions waiting for you",
      status: "Connection, running turn, queue, proposal and questions",
      stop: "Stop the running turn",
    },
  },
};

/** A client may prepend a <system_instructions> block; the person's words are the rest. */
/** The user's words, without the client's instructions (T3 Code's <t3_code_instructions>). */
function promptText(blocks) {
  return withoutClientContext(blocks)
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

/** "takt_list_goals {cwd: …}" style title from a tool entry. */
function toolTitle(entry) {
  const tool = String(entry.tool ?? "tool").replace(/^mcp__[^_]+(?:_[^_]+)*?__/u, "");
  let input = "";
  try {
    input = typeof entry.input === "string" ? entry.input : JSON.stringify(entry.input ?? {});
  } catch {
    input = "";
  }
  return oneLine(input && input !== "{}" ? `${tool} ${input}` : tool, 140);
}

function oneLine(text, limit = 120) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

// --- the agent --------------------------------------------------------------------------

export async function startConversationAgent({ mode, taktRoot, protocolOutput, trace }) {
  const internals = await loadInternals(taktRoot);
  if (!internals.ok) throw new Error(`TAKT conversation modules did not load: ${internals.errors.join("; ")}`);
  const { modules, sdk, yaml } = internals;
  const { agent, methods, ndJsonStream, CreateElicitationResponse } = sdk;
  const { ConversationIpcClient } = modules.ipc;

  let language = "en";
  try {
    const directory = await modules.endpoint.resolveDaemonConfigDirectory(modules.paths.getGlobalConfigDir());
    language = modules.config?.resolveConfigValue?.(directory, "language") === "ja" ? "ja" : "en";
  } catch {
    // English labels.
  }
  // The chosen language (bin/lang.mjs, re-read as it changes); TAKT's own language is the fallback.
  const t = new Proxy({}, { get: (_target, key) => TEXT[currentLang(language)][key] });
  const paren = (text) => (currentLang(language) === "ja" ? `（${text}）` : ` (${text})`);
  const lang = () => currentLang(language);
  const name = mode === "director" ? t.director : t.manager;

  let configDirectory = null;
  try {
    configDirectory = await modules.endpoint.resolveDaemonConfigDirectory(modules.paths.getGlobalConfigDir());
  } catch {
    // Resolved again by TAKT on connect.
  }

  /**
   * The directory TAKT resolves the role's provider from: the director from
   * TAKT's own directory, a repository's manager from the repository, a
   * workspace's from the global files only (a directory without .takt/).
   */
  function runtimeBase(session) {
    if (mode === "director") return configDirectory ?? modules.paths.getGlobalConfigDir();
    if (session.assignment?.kind === "repository") return session.assignment.repositoryDirectory;
    if (session.assignment?.kind === "workspace") return tmpdir();
    return session.cwd;
  }
  /** What runtime.yaml alone gives the role ({ provider, model, providerOptions }), or null when TAKT cannot tell. */
  function runtimeAssistant(session, overrides) {
    try {
      return modules.assistant?.resolveAssistantProviderModel?.(runtimeBase(session), overrides) ?? null;
    } catch {
      return null;
    }
  }
  /** The provider TAKT would use without an override (director: global; manager: the repository). */
  function assistantProvider(session) {
    return runtimeAssistant(session)?.provider ?? null;
  }
  function effectiveProvider(session) {
    return session.provider === DEFAULT_CHOICE ? assistantProvider(session) : session.provider;
  }
  function compatible(provider) {
    if (!provider) return false;
    try {
      const instance = modules.providers.getProvider(provider);
      return mode === "director"
        ? instance.supportsStrictToolAllowlist === true && instance.supportedMcpTransports?.has("http") === true
        : instance.supportsStructuredOutput === true && instance.supportedMcpTransports?.has("stdio") === true;
    } catch {
      return false;
    }
  }
  /**
   * The override this chat attaches with. A provider runtime.yaml already
   * gives the role is not sent: TAKT drops that profile's options (the effort
   * among them) when the provider is overridden (lib/role-effort.mjs).
   */
  function overridesOf(session) {
    if (session.provider === DEFAULT_CHOICE) return undefined;
    return chatOverride({ provider: session.provider, model: modelOf(session.provider) }, runtimeAssistant(session));
  }
  const sameOverrides = (left, right) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);

  // --- reasoning effort (runtime.yaml, lib/role-effort.mjs) -------------------------------
  const EFFORT_DEFAULT = "default";
  const roleLayer = () => roleLayerFile(mode, configDirectory ?? modules.paths.getGlobalConfigDir());
  function readLayer() {
    try {
      return yaml && existsSync(roleLayer()) ? yaml.parse(readFileSync(roleLayer(), "utf8")) : null;
    } catch {
      return null;
    }
  }
  /** The effort TAKT uses for this chat now, and what this agent set for the provider it runs. */
  function effortState(session) {
    const provider = effectiveProvider(session);
    const spec = effortSpec(provider);
    const used = runtimeAssistant(session, overridesOf(session));
    const own = readRoleEffort(mode, readLayer());
    return {
      provider,
      spec,
      current: used ? effortOfResolved(used.providerOptions) : null,
      configured: own.owned && own.provider === provider ? own.effort : null,
    };
  }
  function effortOption(session) {
    if (!yaml) return null;
    const state = effortState(session);
    if (!state.spec) return null;
    const shown = state.current ?? t.effortProviderDefault;
    return {
      id: "effort",
      name: t.effortLabel,
      description: t.effortDescription,
      category: "thought_level",
      type: "select",
      currentValue: state.configured ?? EFFORT_DEFAULT,
      options: [
        { value: EFFORT_DEFAULT, name: state.configured ? t.effortBack : t.effortDefault(shown) },
        ...effortValues(state.spec, chosenModelEfforts(session)).map((value) => ({ value, name: value })),
      ],
    };
  }
  /** Save the effort to runtime.yaml (t3-<mode>), then reattach so the next message uses it. */
  async function setEffort(session, value) {
    if (!yaml) return say(session.id, `${t.effortUnavailable}\n\n`);
    const effort = value === EFFORT_DEFAULT ? null : value;
    const provider = session.provider === DEFAULT_CHOICE ? null : session.provider;
    let result;
    try {
      result = await writeEffortFile(session, effort, provider);
    } catch (error) {
      return say(session.id, `${t.effortFailed}\n\n${errorMessage(error)}\n\n`);
    }
    try {
      if (session.conversation) await reattach(session);
      const now = effortState(session);
      const lines = [effort === null ? t.effortCleared(result.file) : t.effortSet(effort, now.provider, result.file, ROLE_PROFILE[mode])];
      if (mode === "manager" && effort !== null) lines.push(t.effortShared);
      if (effort !== null && now.current !== effort) lines.push(t.effortNotApplied(now.current));
      await say(session.id, `${lines.join("\n\n")}\n\n`);
      await notify(session.id, { sessionUpdate: "config_option_update", configOptions: configOptions(session) });
    } catch (error) {
      warn(`after setting the effort: ${errorMessage(error)}`);
    }
    return undefined;
  }
  function writeEffortFile(session, effort, provider) {
    return writeRoleEffort({
      role: mode,
      effort,
      configDirectory: configDirectory ?? modules.paths.getGlobalConfigDir(),
      yaml,
      choice: provider ? { provider, model: modelOf(provider) } : null,
      validate: async (text) => {
        const schema = modules.runtimeSchema?.RuntimeProviderFileSchema;
        if (!schema) return null;
        const checked = schema.safeParse(yaml.parse(text));
        if (checked.success) return null;
        return checked.error.issues.slice(0, 6).map((issue) => `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`).join("\n");
      },
      // TAKT must still resolve the role from the new file; otherwise the old one is put back.
      verify: async () => {
        modules.assistant.resolveAssistantProviderModel(runtimeBase(session));
      },
    });
  }
  // --- Claude account (lib/claude-account.mjs) ----------------------------------------------
  // TAKT-wide: TAKT's claude_cli_path points at a launcher that sets CLAUDE_CONFIG_DIR.
  const ACCOUNT_OPTION = "claude_account";
  const accountFiles = () => claudeAccountFiles(acpHome());
  const globalConfigFile = () => join(configDirectory ?? modules.paths.getGlobalConfigDir(), "config.yaml");
  let accountCache = { at: 0, list: [] };
  function claudeAccounts(force = false) {
    if (force || Date.now() - accountCache.at > 30_000) {
      let list = [];
      try {
        list = discoverClaudeAccounts({ accountsFile: accountFiles().accounts });
      } catch (error) {
        warn(`Claude accounts: ${errorMessage(error)}`);
      }
      accountCache = { at: Date.now(), list };
    }
    return accountCache.list;
  }
  function accountOption(session) {
    if (!yaml || !CLAUDE_PROVIDERS.has(effectiveProvider(session))) return null;
    const accounts = claudeAccounts();
    if (accounts.length < 2) return null;
    const current = currentClaudeAccount({ yaml, configFile: globalConfigFile(), files: accountFiles(), accounts });
    const options = [
      { value: ACCOUNT_KEEP, name: t.accountKeep },
      ...accounts.map((account) => ({ value: account.id, name: account.label, ...(account.organization ? { description: account.organization } : {}) })),
    ];
    if (!options.some((option) => option.value === current.id)) options.push({ value: current.id, name: current.label ?? current.id });
    return { id: ACCOUNT_OPTION, name: t.accountLabel, description: t.accountDescription, type: "select", currentValue: current.id, options };
  }
  async function setAccount(session, value) {
    if (!yaml) return say(session.id, `${t.accountUnavailable}\n\n`);
    const accounts = claudeAccounts(true);
    const account = value === ACCOUNT_KEEP ? null : accounts.find((candidate) => candidate.id === value);
    if (account === undefined) throw new Error(`Unknown Claude account: ${value}`);
    const before = currentClaudeAccount({ yaml, configFile: globalConfigFile(), files: accountFiles(), accounts });
    if (before.id === value) return undefined;
    let managedCli = null;
    try {
      managedCli = (await modules.managedPackage?.inspectManagedProvider?.("claude-sdk"))?.cliPath ?? null;
    } catch {
      managedCli = null;
    }
    let result;
    try {
      result = await chooseClaudeAccount({
        account,
        accounts,
        yaml,
        configFile: globalConfigFile(),
        files: accountFiles(),
        managedCli,
        verify: async () => {
          // TAKT must still read config.yaml and accept claude_cli_path; otherwise the old file is put back.
          modules.globalConfig?.invalidateGlobalConfigCache?.();
          modules.globalConfig?.resolveClaudeCliPath?.();
        },
      });
    } catch (error) {
      return say(session.id, `${t.accountFailed}\n\n${errorMessage(error)}\n\n`);
    }
    const text = account ? t.accountSet(account.label, result.file) : t.accountCleared(result.file);
    await say(session.id, `${text}\n\n${t.accountShared}\n\n`);
    for (const other of sessions.values()) {
      await notify(other.id, { sessionUpdate: "config_option_update", configOptions: configOptions(other) });
    }
    return undefined;
  }

  async function reattach(session) {
    session.conversation?.close();
    session.conversation = null;
    await open(session).catch((error) => warn(`reconnect failed: ${errorMessage(error)}`));
  }
  // Overriding the provider drops runtime.yaml's model, and TAKT's OpenCode
  // provider needs one ("provider/model"); the others use their own default.
  const MODEL_REQUIRED = new Set(["opencode"]);
  function modelOf(provider) {
    const value = readSettings()[mode]?.models?.[provider];
    return typeof value === "string" && value !== "" ? value : null;
  }
  function saveModel(provider, model) {
    const settings = readSettings();
    const models = { ...(settings[mode]?.models ?? {}) };
    if (model) models[provider] = model;
    else delete models[provider];
    settings[mode] = { ...settings[mode], models };
    writeSettings(settings);
  }
  // --- the manager picker (the "mode" category is a selector under the composer) ---
  const keyOf = (identity) => (identity.kind === "workspace" ? `ws:${identity.workspaceId}` : `repo:${identity.repositoryDirectory}`);
  const baseName = (directory) => directory.split("/").filter(Boolean).at(-1) ?? directory;
  /** Every manager TAKT knows, plus this checkout's repository when it has no manager yet. */
  async function refreshChoices(session) {
    if (mode !== "manager") return;
    const choices = (await knownManagers()).map((assignment) => ({
      value: keyOf(identityOf(assignment)),
      name: assignment.kind === "workspace" ? t.workspaceShort(assignment.name ?? assignment.workspaceId, assignment.repositoryDirectories?.length ?? 0) : baseName(assignment.repositoryDirectory),
      description: (assignment.repositoryDirectories ?? [assignment.repositoryDirectory]).join(", "),
      short: assignment.kind === "workspace" ? (assignment.name ?? assignment.workspaceId) : baseName(assignment.repositoryDirectory),
      identity: identityOf(assignment),
    }));
    session.cwdKey = null;
    if (session.cwd && modules.startup?.resolveManagerStartup) {
      try {
        const resolution = await modules.startup.resolveManagerStartup(session.cwd, modules.paths.getGlobalConfigDir());
        if (resolution.kind !== "selection") {
          const key = keyOf(identityOf(resolution.context.assignment));
          session.cwdKey = key;
          if (!choices.some((choice) => choice.value === key)) {
            const short = baseName(resolution.context.assignment.repositoryDirectory ?? session.cwd);
            choices.unshift({ value: "cwd", name: t.thisRepository(short), description: session.cwd, short, identity: null });
          }
        }
      } catch {
        // Not a repository: no default.
      }
    }
    session.choices = choices;
  }
  function currentManagerKey(session) {
    if (session.assignment) return keyOf(session.assignment);
    if (session.cwdKey && session.choices?.some((choice) => choice.value === session.cwdKey)) return session.cwdKey;
    return session.choices?.some((choice) => choice.value === "cwd") ? "cwd" : "none";
  }
  function managerOption(session) {
    const choices = session.choices ?? [];
    const current = currentManagerKey(session);
    const options = choices.map(({ value, name, description }) => ({ value, name, description }));
    if (current === "none" || options.length === 0) options.unshift({ value: "none", name: t.noManagerChoice, description: t.pickManagerBody });
    return { id: "manager", name: t.managerLabel, description: t.pickManagerBody, category: "mode", type: "select", currentValue: current, options };
  }
  async function announceManager(session) {
    await notify(session.id, { sessionUpdate: "config_option_update", configOptions: configOptions(session) });
    const label = session.choices?.find((choice) => choice.value === currentManagerKey(session))?.short;
    if (!label) return;
    await notify(session.id, { sessionUpdate: "session_info_update", title: t.defaultTitle(label, mode === "director") });
  }

  // --- provider SDKs: pick, install, switch -------------------------------------------
  // TAKT runs a provider only with its managed SDK under ~/.takt (takt install
  // <sdk>). When the chosen provider cannot run the role, or its SDK is
  // missing, sending a message asks which provider to use and installs it here,
  // showing takt install's output, then sends.
  const sdkCache = new Map();
  let sdkCheckedAt = 0;
  async function installState(provider) {
    const definitions = modules.managedDefinitions;
    const managed = provider ? (definitions?.managedProviderFor?.(provider) ?? null) : null;
    if (!managed || !modules.managedLoader?.inspectProviderInstallation) return { managed: null, state: "unmanaged", sizeMb: null };
    let state = "missing";
    try {
      state = (await modules.managedLoader.inspectProviderInstallation(managed))?.state ?? "missing";
    } catch {
      state = "missing";
    }
    const entry = { managed, state, sizeMb: definitions.MANAGED_PROVIDER_SIZE_MB?.[managed] ?? null };
    sdkCache.set(provider, entry);
    return entry;
  }
  async function refreshSdk(force = false) {
    if (!force && Date.now() - sdkCheckedAt < 60_000) return;
    sdkCheckedAt = Date.now();
    await Promise.all(PROVIDER_CHOICES[mode].map((provider) => installState(provider)));
  }

  async function useProvider(session, value) {
    session.provider = value;
    const settings = readSettings();
    settings[mode] = { ...settings[mode], provider: value };
    writeSettings(settings);
    // Overrides travel with the attachment: reattach if attached already.
    if (session.conversation) await reattach(session);
  }

  /** True when the message can go: the provider runs this role, its SDK is in place, and it has a model if it needs one. */
  async function ensureProvider(session) {
    if (!(await ensureSdk(session))) return false;
    const provider = effectiveProvider(session);
    if (session.provider === DEFAULT_CHOICE || !MODEL_REQUIRED.has(provider) || modelOf(provider)) return true;
    return pickModel(session, provider);
  }

  /** `opencode models` output, or null when OpenCode cannot be run. */
  async function opencodeModelsOutput() {
    const options = { timeout: 20_000, maxBuffer: 1 << 20, windowsHide: true, env: { ...process.env, NO_COLOR: "1" } };
    const done = (resolve) => (error, stdout) => resolve(error ? null : String(stdout));
    for (const command of [join(homedir(), ".opencode", "bin", "opencode"), "opencode"]) {
      const listed = await new Promise((resolve) => execFile(command, ["models"], options, done(resolve)));
      if (listed) return listed;
    }
    // npm installs OpenCode on Windows as a .cmd shim, which only a shell runs.
    if (process.platform === "win32") return new Promise((resolve) => exec("opencode models", options, done(resolve)));
    return null;
  }

  async function modelList(provider) {
    if (provider !== "opencode") return [];
    return opencodeModels(await opencodeModelsOutput()).map((entry) => entry.model);
  }

  // --- the model list (lib/model-catalog.mjs) ------------------------------------------
  // One "model" option: runtime.yaml's setting, then each provider the role runs
  // on with its own default model and its models (Claude Code's aliases, Codex's
  // model cache, `opencode models`). Picking one sets the provider and its model
  // as the provider selector and /model do.
  const catalog = new Map();
  let catalogAt = 0;
  async function refreshCatalog(force = false) {
    if (!force && Date.now() - catalogAt < 5 * 60_000) return;
    catalogAt = Date.now();
    await Promise.all(
      PROVIDER_CHOICES[mode].map(async (provider) => {
        if (provider === "claude") catalog.set(provider, CLAUDE_MODELS);
        else if (provider === "codex") catalog.set(provider, readCodexModels());
        else if (provider === "opencode") catalog.set(provider, opencodeModels(await opencodeModelsOutput()));
      }),
    );
  }
  const chosenValue = (session) => (session.provider === DEFAULT_CHOICE ? DEFAULT_CHOICE : encodeChoice(session.provider, modelOf(session.provider)));
  /** The efforts the chosen model lists (Codex), or null to offer all its provider takes. */
  function chosenModelEfforts(session) {
    if (session.provider === DEFAULT_CHOICE) return null;
    const model = modelOf(session.provider);
    return catalog.get(session.provider)?.find((entry) => entry.model === model)?.efforts ?? null;
  }
  function catalogEntries(session) {
    const runtime = runtimeAssistant(session);
    const entries = [
      { value: DEFAULT_CHOICE, provider: DEFAULT_CHOICE, name: t.providerDefault(runtime?.model ? `${runtime.provider} · ${runtime.model}` : (runtime?.provider ?? null)) },
    ];
    for (const provider of PROVIDER_CHOICES[mode]) {
      const label = (text) => (sdkCache.get(provider)?.state === "missing" ? t.optionMissing(text) : text);
      if (!MODEL_REQUIRED.has(provider)) entries.push({ value: provider, provider, name: label(t.modelProviderDefault(provider)) });
      const models = [...(catalog.get(provider) ?? [])];
      const saved = modelOf(provider);
      if (saved && !models.some((entry) => entry.model === saved)) models.unshift({ model: saved, name: saved });
      for (const entry of models) entries.push({ value: encodeChoice(provider, entry.model), provider, efforts: entry.efforts, name: label(`${provider} · ${entry.name}`) });
    }
    const chosen = chosenValue(session);
    if (!entries.some((entry) => entry.value === chosen)) entries.push({ value: chosen, provider: session.provider, name: chosen.replace(":", " · ") });
    return entries;
  }
  function modelOption(session) {
    return {
      id: "model",
      name: t.modelLabel,
      description: t.modelDescription,
      category: "model",
      type: "select",
      currentValue: chosenValue(session),
      options: catalogEntries(session).map(({ value, name }) => ({ value, name })),
    };
  }
  /** The same list as ACP model state, with each model's efforts in _meta (T3 Code reads them per model). */
  function modelState(session) {
    const own = readRoleEffort(mode, readLayer());
    const current = effortState(session);
    const chosen = chosenValue(session);
    return {
      currentModelId: chosen,
      availableModels: catalogEntries(session).map((entry) => {
        const provider = entry.provider === DEFAULT_CHOICE ? assistantProvider(session) : entry.provider;
        const values = yaml ? effortValues(effortSpec(provider), entry.efforts) : [];
        if (values.length === 0) return { modelId: entry.value, name: entry.name, _meta: { supportsReasoningEffort: false } };
        const configured = own.owned && own.provider === provider ? own.effort : null;
        const shown = (entry.value === chosen ? current.current : null) ?? t.effortProviderDefault;
        return {
          modelId: entry.value,
          name: entry.name,
          _meta: {
            supportsReasoningEffort: true,
            reasoningEfforts: [{ value: EFFORT_DEFAULT, label: configured ? t.effortBack : t.effortDefault(shown) }, ...values.map((value) => ({ value, label: value }))],
            reasoningEffort: configured && values.includes(configured) ? configured : EFFORT_DEFAULT,
          },
        };
      }),
    };
  }
  /** Use a model from the list: its provider, and the model saved for that provider (none: the provider's own default). */
  async function useChoice(session, value) {
    const choice = decodeChoice(value);
    if (!choice) throw new Error(`Unknown model: ${value}`);
    if (choice.provider !== DEFAULT_CHOICE) {
      try {
        modules.providers.getProvider(choice.provider);
      } catch {
        throw new Error(`Unknown provider: ${choice.provider}`);
      }
      if (choice.model && MODEL_REQUIRED.has(choice.provider) && !/^[\w.-]+\/\S+$/.test(choice.model)) throw new Error(t.modelBad(choice.provider));
      saveModel(choice.provider, choice.model);
    }
    await useProvider(session, choice.provider);
  }

  /** Ask for the provider's model (a text form; examples from the provider's list). */
  async function pickModel(session, provider, fromCommand = false) {
    const list = await modelList(provider);
    const shown = list.slice(0, 20);
    const answer = await choose(session, t.modelTitle(provider), t.modelBody(provider, shown, list.length - shown.length), null);
    if (answer === null) {
      await say(session.id, `${fromCommand ? t.modelKept(provider, modelOf(provider)) : t.modelNeeded(provider)}\n`);
      return false;
    }
    const model = answer.trim();
    if (!/^[\w.-]+\/\S+$/.test(model)) {
      await say(session.id, `${t.modelBad(provider)}\n`);
      return false;
    }
    saveModel(provider, model);
    await useProvider(session, session.provider);
    await notify(session.id, { sessionUpdate: "config_option_update", configOptions: configOptions(session) });
    await say(session.id, `${t.modelSet(provider, model)}\n\n`);
    return true;
  }

  async function ensureSdk(session) {
    const provider = effectiveProvider(session);
    if (compatible(provider)) {
      const state = await installState(provider);
      if (state.state !== "missing") return true;
      const yes = t.installYes(state.sizeMb);
      const picked = await choose(session, t.installTitle(provider), t.installBody(provider, state.managed, state.sizeMb), [yes, t.installNo]);
      if (picked !== yes) {
        if (picked !== null) await say(session.id, `${t.installSkipped(provider, state.managed)}\n`);
        return false;
      }
      return installSdk(session, provider, state.managed);
    }
    const choices = PROVIDER_CHOICES[mode];
    const states = await Promise.all(choices.map((choice) => installState(choice)));
    const labels = choices.map((choice, index) => (states[index].state === "missing" ? t.choiceMissing(choice, states[index].sizeMb) : t.choiceReady(choice)));
    const picked = await choose(session, t.pickProvider, t.pickProviderBody(mode, provider), labels);
    const index = picked === null ? -1 : labels.indexOf(picked);
    if (index < 0) {
      if (picked !== null) await say(session.id, `${t.providerUnsupported(mode, provider ?? "?", choices)}\n`);
      return false;
    }
    const chosen = choices[index];
    if (states[index].state === "missing" && !(await installSdk(session, chosen, states[index].managed))) return false;
    await useProvider(session, chosen);
    await notify(session.id, { sessionUpdate: "config_option_update", configOptions: configOptions(session) });
    await say(session.id, `${t.switchedProvider(chosen)}\n\n`);
    return true;
  }

  /** takt install <sdk> with its output in a tool call; true when it succeeded. */
  async function installSdk(session, provider, managed) {
    const toolCallId = `takt-install-${randomUUID()}`;
    const command = t.installing(managed);
    await notify(session.id, { sessionUpdate: "tool_call", toolCallId, title: command, kind: "execute", status: "in_progress", rawInput: { command } });
    let output = "";
    const show = () =>
      notify(session.id, {
        sessionUpdate: "tool_call_update",
        toolCallId,
        content: [{ type: "content", content: { type: "text", text: `\`\`\`\n${output.split("\n").slice(-30).join("\n").trim() || "…"}\n\`\`\`` } }],
      });
    const code = await new Promise((resolve) => {
      const child = spawn(process.execPath, [join(taktRoot, "bin", "takt"), "install", managed], {
        // Not a directory with .takt/ (the home has ~/.takt, which TAKT would read as a project config).
        cwd: tmpdir(),
        env: { ...process.env, NO_UPDATE_NOTIFIER: "1", TAKT_NO_TTY: "1", NO_COLOR: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      session.installing = child;
      let timer = null;
      const collect = (chunk) => {
        output += chunk.toString("utf8").replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
        if (output.length > 20_000) output = output.slice(-20_000);
        timer ??= setTimeout(() => {
          timer = null;
          void show();
        }, 1000);
      };
      child.stdout.on("data", collect);
      child.stderr.on("data", collect);
      const limit = setTimeout(() => child.kill("SIGTERM"), 20 * 60_000);
      child.on("error", (error) => {
        output += `\n${errorMessage(error)}`;
        resolve(-1);
      });
      child.on("close", (exit) => {
        clearTimeout(limit);
        clearTimeout(timer);
        resolve(exit ?? -1);
      });
    });
    session.installing = null;
    await show();
    await notify(session.id, { sessionUpdate: "tool_call_update", toolCallId, status: code === 0 ? "completed" : "failed" });
    await refreshSdk(true);
    const state = await installState(provider);
    const ok = code === 0 && state.state !== "missing";
    await say(session.id, `${ok ? t.installed(provider) : t.installFailed(managed, code)}\n\n`);
    await notify(session.id, { sessionUpdate: "config_option_update", configOptions: configOptions(session) });
    return ok;
  }

  function configOptions(session) {
    const effort = effortOption(session);
    const account = accountOption(session);
    return [...(mode === "manager" ? [managerOption(session)] : []), modelOption(session), ...(effort ? [effort] : []), ...(account ? [account] : [])];
  }


  let client = null;
  let initializeParams = { protocolVersion: 1, clientCapabilities: {} };
  const sessions = new Map();
  // Manager replies the chats have shown, so that one lost with an agent process is shown by the next.
  const delivered = deliveredStore(join(acpHome(), "delivered.json"));
  /** How many missed replies are shown in full; older ones are only counted. */
  const MISSED_SHOWN = 5;
  const supportsForm = () => initializeParams.clientCapabilities?.elicitation?.form != null;
  const accepted = (response) => (CreateElicitationResponse?.isAccept ? CreateElicitationResponse.isAccept(response) : response?.action === "accept");

  async function notify(sessionId, update) {
    if (!client) return;
    try {
      await client.notify(methods.client.session.update, { sessionId, update });
    } catch (error) {
      warn(`session update failed: ${errorMessage(error)}`);
    }
  }
  const say = (sessionId, text) => notify(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  const think = (sessionId, text) => notify(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });
  // T3 Code shows replies that come with no prompt open (a patrol, a message from the TUI) as
  // they come; other clients get them with the next prompt (lib/status.mjs). Only once a prompt
  // has run: the client continues the thread where its last turn was.
  const pushesIdle = (session) => clientTakesUnpromptedReplies(initializeParams) && session.welcomed;

  /**
   * A status line in the thread (an ACP tool call): `set` changes its title while it runs, `end`
   * marks it done or failed. A title that did not change is not sent again.
   */
  function statusItem(sessionId, title) {
    const toolCallId = `takt-status-${randomUUID()}`;
    let shown = null;
    let ended = false;
    const send = (next, status) => {
      const first = shown === null;
      shown = next;
      return notify(
        sessionId,
        first ? { sessionUpdate: "tool_call", toolCallId, title: next, kind: "other", status } : { sessionUpdate: "tool_call_update", toolCallId, title: next, status },
      );
    };
    const item = {
      set(next) {
        if (ended || next === shown) return undefined;
        return send(next, "in_progress");
      },
      /** Send the title again: the client keeps a woken thread open while updates come. */
      touch() {
        if (ended || shown === null) return undefined;
        return send(shown, "in_progress");
      },
      end(next, ok = true) {
        if (ended) return undefined;
        ended = true;
        return send(next, ok ? "completed" : "failed");
      },
    };
    void item.set(title);
    return item;
  }

  // TAKT's own commands, as `takt manager` completes them, go to the daemon as
  // typed (/make-goal as the TUI sends it, below). /verify is the manager's
  // only: the daemon does not verify for the director. The director TUI
  // completes nothing, but the daemon clears the director's conversation too.
  const TAKT_COMMANDS = mode === "manager" ? ["make-goal", "verify", "clear"] : ["clear"];
  // Commands this agent answers itself.
  const LOCAL_COMMANDS = mode === "manager" ? ["manager", "model", "proposal", "questions", "status", "stop"] : ["model", "proposal", "questions", "status", "stop"];
  const COMMANDS = [...TAKT_COMMANDS, ...LOCAL_COMMANDS];
  // /make-goal as the TUI and Slack send it: a hidden request for the goal
  // summary, with requestProposal (TAKT proposes a goal only then).
  const MAKE_GOAL = "/make-goal";
  const CLEAR = "/clear";
  function makeGoalOperation() {
    let text = null;
    try {
      text = modules.i18n?.getLabel?.("manager.goSummaryRequest", language) ?? null;
    } catch {
      text = null;
    }
    return { kind: "message", text: text || t.goalRequestFallback, display: false, requestProposal: true };
  }
  function announceCommands(sessionId) {
    return notify(sessionId, {
      sessionUpdate: "available_commands_update",
      availableCommands: COMMANDS.map((command) => ({ name: command, description: t.commands[command] })),
    });
  }

  /**
   * The conversation to attach to. The manager starts as `takt manager` does:
   * the repository (or its workspace) of the thread's checkout, registered as a
   * manager project so the daemon and the director know it.
   */
  async function assignmentFor(cwd) {
    if (mode === "director") return { kind: "daemon" };
    // Outside a repository there is no default manager: the person picks one.
    if (!cwd) return null;
    if (!modules.startup?.resolveManagerStartup || !modules.registry?.registerProject) return { kind: "repository", repositoryDirectory: cwd };
    const globalConfigDirectory = modules.paths.getGlobalConfigDir();
    let resolution;
    try {
      resolution = await modules.startup.resolveManagerStartup(cwd, globalConfigDirectory);
    } catch {
      return null;
    }
    if (resolution.kind === "selection") return null;
    const { assignment } = resolution.context;
    for (const directory of assignment.repositoryDirectories) {
      await modules.registry.registerProject({ globalConfigDirectory, projectDirectory: directory, command: "manager", managerUsed: true });
    }
    return assignment.kind === "workspace"
      ? { kind: "workspace", workspaceId: assignment.workspaceId }
      : { kind: "repository", repositoryDirectory: assignment.repositoryDirectory };
  }

  /** Every manager TAKT knows (repositories used with a manager, and workspaces). */
  async function knownManagers() {
    if (!modules.managers?.listDirectorManagers || !configDirectory) return [];
    try {
      const { managers } = await modules.managers.listDirectorManagers(configDirectory);
      return managers;
    } catch {
      return [];
    }
  }
  const identityOf = (assignment) =>
    assignment.kind === "workspace" ? { kind: "workspace", workspaceId: assignment.workspaceId } : { kind: "repository", repositoryDirectory: assignment.repositoryDirectory };
  const labelOf = (assignment) =>
    assignment.kind === "workspace"
      ? t.workspace(assignment.name ?? assignment.workspaceId, assignment.repositoryDirectories?.length ?? 0)
      : `${assignment.repositoryDirectory.split("/").filter(Boolean).at(-1)}${paren(assignment.repositoryDirectory)}`;
  async function describeCurrent(session) {
    const identity = session.assignment;
    if (!identity) return null;
    const known = await knownManagers();
    const match = known.find((assignment) =>
      identity.kind === "workspace" ? assignment.kind === "workspace" && assignment.workspaceId === identity.workspaceId : assignment.kind === "repository" && assignment.repositoryDirectory === identity.repositoryDirectory);
    if (match) return labelOf(match);
    return identity.kind === "workspace" ? identity.workspaceId : identity.repositoryDirectory;
  }

  /** Ask which manager to talk to (a form when the client has forms, otherwise a numbered list). */
  async function pickManager(session, choice) {
    const known = await knownManagers();
    if (known.length === 0) {
      await say(session.id, `${t.noManagers}\n`);
      return null;
    }
    const labels = known.map((assignment, index) => `${index + 1}. ${labelOf(assignment)}`);
    if (choice !== undefined) {
      const picked = known[Number(choice) - 1];
      if (!picked) {
        await say(session.id, `${t.managerList(labels.join("\n"))}\n`);
        return null;
      }
      return identityOf(picked);
    }
    if (!supportsForm()) {
      await say(session.id, `${t.managerList(labels.join("\n"))}\n`);
      return null;
    }
    const answer = await choose(session, t.pickManager, t.pickManagerBody, labels);
    const index = answer ? labels.indexOf(answer) : -1;
    if (index < 0) await say(session.id, `${t.managerList(labels.join("\n"))}\n`);
    return index >= 0 ? identityOf(known[index]) : null;
  }

  async function switchManager(session, identity) {
    session.conversation?.close();
    session.conversation = null;
    session.assignment = identity;
    session.welcomed = false;
    session.offeredRevision = null;
    session.askedQuestions = new Set();
    session.noticedQuestions = new Set();
    session.noticedProposal = null;
    await open(session);
    await refreshChoices(session);
    await announceManager(session);
    await say(session.id, `${t.switched((await describeCurrent(session)) ?? "?")}\n\n`);
  }

  async function waitForRead(conversation) {
    const until = Date.now() + READ_WAIT_MS;
    while (Date.now() < until) {
      const snapshot = conversation.getSnapshot();
      if (snapshot.connection === "connected" && snapshot.readStatus === "complete") return snapshot;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return conversation.getSnapshot();
  }

  /**
   * Pending questions routed to a person, from the snapshot: questions about a goal, and questions
   * the manager asked on its own (goalId null, with the repository or workspace as owner).
   */
  function questionsOf(snapshot) {
    return snapshot.items.filter((item) => item.kind === "inquiry").map((item) => item.inquiry);
  }

  /** Where a question is about, for its form. */
  function questionPlace(target) {
    if (target.goalId !== null) return target.repositoryDirectory;
    return target.owner?.kind === "workspace" ? target.owner.workspaceId : (target.owner?.repositoryDirectory ?? "");
  }

  /** The target an answer_question command takes: only the fields its schema allows. */
  function answerTarget(target) {
    if (target.goalId !== null) return { goalId: target.goalId, repositoryDirectory: target.repositoryDirectory };
    const owner =
      target.owner?.kind === "workspace"
        ? { kind: "workspace", workspaceId: target.owner.workspaceId }
        : { kind: "repository", repositoryDirectory: target.owner?.repositoryDirectory };
    return { goalId: null, owner };
  }

  /** @param {{ show?: boolean }} options show: show starting and connecting as a status line (in a prompt) */
  async function open(session, { show = false } = {}) {
    if (session.conversation && session.conversation.getSnapshot().connection === "connected") return;
    // Resolved on first use: clients open sessions to probe a provider, and that
    // must not register a manager or start the daemon.
    const fresh = !session.assignment;
    session.assignment ??= await assignmentFor(session.cwd);
    if (fresh && session.assignment && mode === "manager") {
      // This checkout's manager may have just been registered: show it in the picker.
      void refreshChoices(session).then(() => announceManager(session));
    }
    if (!session.assignment) {
      const picked = await pickManager(session);
      if (!picked) throw Object.assign(new Error(t.pickManager), { handled: true });
      session.assignment = picked;
    }
    session.conversation?.close();
    session.sentOverrides = overridesOf(session);
    const conversation = new ConversationIpcClient(session.assignment, session.sentOverrides);
    session.conversation = conversation;
    conversation.onOutput((output) => onOutput(session, output));
    // Connecting starts the daemon when it is not running, and reads the whole conversation.
    const status = show ? statusItem(session.id, openStatusTitle("opening", lang(), name)) : null;
    const startedAt = Date.now();
    try {
      await conversation.connect();
      await waitForRead(conversation);
      await status?.end(openStatusTitle("opened", lang(), name, Date.now() - startedAt));
    } catch (error) {
      await status?.end(openStatusTitle("failed", lang(), name), false);
      throw error;
    }
    clearInterval(session.timer);
    // The TUIs refresh their snapshot continually; proposals and questions arrive through it.
    session.timer = setInterval(() => {
      if (conversation.getSnapshot().connection !== "connected") return;
      if (session.turn && Date.now() - (session.refreshedAt ?? 0) < TURN_REFRESH_MS) return;
      session.refreshedAt = Date.now();
      void conversation
        .refresh()
        .then(() => noticeIdle(session))
        .catch(() => undefined);
    }, REFRESH_MS);
    session.timer.unref?.();
  }

  // --- live output ----------------------------------------------------------------
  function onOutput(session, output) {
    trace(JSON.stringify({ output: output.kind, operationId: output.operationId ?? null }));
    const turn = session.turn;
    const ours = turn && output.operationId !== undefined && output.operationId === turn.operationId;
    if (ours && showsTurnRan(output.kind)) {
      turn.ran = true;
      turn.active = true;
    }
    // Shown now, or kept for the next prompt.
    const live = Boolean(turn) || pushesIdle(session);
    if (!turn && output.operationId && output.kind !== "result" && output.kind !== "activity") idleWork(session, output.operationId, null);
    const emit = (text, asThought = false) => {
      if (live) return asThought ? think(session.id, text) : say(session.id, text);
      session.away.push(text);
      return undefined;
    };
    switch (output.kind) {
      case "activity": {
        const label = activityLabel(output.activity, lang(), modules.statusText?.conversationActivityLabel);
        if (ours) turn.label = label ?? turn.label;
        else if (!turn) idleWork(session, output.operationId, label);
        break;
      }
      case "user_message":
        if (!session.sent.has(output.operationId)) void emit(`${t.other} ${output.message}\n\n`);
        break;
      case "turn_text":
        if (ours) void think(session.id, `${output.message}\n`);
        break;
      case "progress":
        void emit(`${output.message}\n`, true);
        break;
      case "notice":
        if (!session.notices.has(output.id)) {
          session.notices.add(output.id);
          void emit(`${output.message}\n\n`);
        }
        break;
      case "reply":
        if (!ours) void emit(`${output.message}\n\n`);
        break;
      case "tool_started":
        if (turn) {
          void notify(session.id, {
            sessionUpdate: "tool_call",
            toolCallId: `takt-${output.entry.key}`,
            title: toolTitle(output.entry),
            kind: "other",
            status: "in_progress",
          });
        }
        break;
      case "tool_completed":
        if (turn) {
          void notify(session.id, {
            sessionUpdate: "tool_call_update",
            toolCallId: `takt-${output.entry.key}`,
            status: output.entry.status === "failure" ? "failed" : "completed",
            ...(output.entry.result ? { content: [{ type: "content", content: { type: "text", text: oneLine(output.entry.result, 400) } }] } : {}),
          });
        }
        break;
      case "result":
        // A result shown here is recorded, so that it is not shown again as missed; one that waits
        // for the next prompt stays unrecorded until then, so the next agent shows it if this one ends.
        if (ours) turn.finish(output.result);
        else if (!session.shownOps.has(output.operationId)) {
          (live ? session.shownOps : session.awayOps).add(output.operationId);
          endIdleWork(session, output.operationId, output.result);
          void emit(`${resultText(output.result)}\n\n`);
          if (!turn && live) markDelivered(session);
        }
        break;
      default:
        break;
    }
    if (ours) turn.showStatus?.();
  }

  /** Work the manager does with no message from this chat, shown as a status line as it goes. */
  function idleWork(session, operationId, label) {
    if (!operationId || session.turn || !pushesIdle(session)) return;
    let work = session.idleWork.get(operationId);
    if (!work) {
      work = { kind: undefined, label: null, startedAt: Date.now(), seenAt: Date.now(), item: null, beat: null };
      session.idleWork.set(operationId, work);
      // T3 Code ends a woken thread after 3 s without updates; the work can think longer than that.
      work.beat = setInterval(() => {
        if (session.turn || session.prompting) return;
        const running = session.conversation?.getSnapshot().state?.running;
        // The result went by unseen (a dropped connection): stop showing the work.
        if (running?.operationId !== operationId && Date.now() - work.seenAt > IDLE_WORK_STALE_MS) {
          endIdleWork(session, operationId, null);
          return;
        }
        void work.item?.touch();
      }, IDLE_WORK_BEAT_MS);
      work.beat.unref?.();
    }
    work.seenAt = Date.now();
    const running = session.conversation?.getSnapshot().state?.running;
    if (running?.operationId === operationId) work.kind = running.kind;
    if (label) work.label = label;
    const title = idleStatusTitle({ phase: "working", kind: work.kind, label: work.label }, lang(), mode);
    if (work.item) void work.item.set(title);
    else work.item = statusItem(session.id, title);
  }

  function endIdleWork(session, operationId, result) {
    const work = session.idleWork.get(operationId);
    if (!work) return;
    session.idleWork.delete(operationId);
    clearInterval(work.beat);
    const ok = result?.kind !== "error";
    void work.item?.end(idleStatusTitle({ phase: ok ? "done" : "failed", kind: work.kind, elapsedMs: Date.now() - work.startedAt }, lang(), mode), ok);
  }

  /** Questions and goal proposals that came with no prompt open: say how to answer them. */
  async function noticeIdle(session) {
    if (session.turn || session.prompting || !pushesIdle(session) || !session.conversation) return;
    const snapshot = session.conversation.getSnapshot();
    for (const inquiry of questionsOf(snapshot)) {
      const id = inquiry.question.id;
      if (session.askedQuestions.has(id) || session.noticedQuestions.has(id)) continue;
      session.noticedQuestions.add(id);
      await say(session.id, `${t.idleQuestion(oneLine(inquiry.question.body, 300))}\n\n`);
    }
    const pending = proposalOf(snapshot);
    const key = pending ? proposalKey(pending) : null;
    if (key !== null && key !== session.offeredRevision && key !== session.noticedProposal) {
      session.noticedProposal = key;
      await say(session.id, `${t.idleProposal}\n\n`);
    }
  }

  function resultText(result) {
    if (result.kind === "goal_registered") return t.registered(result.goal.objective, result.goal.id);
    return result.message ?? "";
  }

  /**
   * Submit a command and wait for its result. When TAKT failed to save the conversation before
   * the turn did anything (nothing was saved and no provider ran), send the command again.
   */
  async function runOperation(session, command) {
    for (let attempt = 0; ; attempt += 1) {
      const startedAt = Date.now();
      const { result, ran } = await runOnce(session, command);
      if (!shouldRetrySave(result, { ran, elapsedMs: Date.now() - startedAt, attempt })) return result;
      warn(`retrying after: ${result.message}`);
      await think(session.id, `${t.saveRetry}\n`);
      await new Promise((resolve) => setTimeout(resolve, SAVE_RETRY_DELAY_MS * (attempt + 1)));
    }
  }

  async function runOnce(session, command) {
    const outcome = await runTurn(session, command);
    // Waiting behind other messages counts as having run: the time says nothing then.
    return { result: outcome.result, ran: outcome.turn.ran === true || outcome.queued };
  }

  async function runTurn(session, command) {
    let finish;
    const done = new Promise((resolve) => {
      finish = resolve;
    });
    const turn = { operationId: null, finish, ran: false, active: false, label: null, status: null, showStatus: null };
    let queued = false;
    session.turn = turn;
    const startedAt = Date.now();
    try {
      const submitted = await session.conversation.submit(command, (operationId) => {
        turn.operationId = operationId;
        session.sent.add(operationId);
      });
      if (submitted.kind === "error") return { turn, queued, result: { kind: "error", message: submitted.message } };
      turn.operationId = submitted.operationId;
      session.sent.add(submitted.operationId);
      queued = (submitted.queuedMessageCount ?? 0) > 1;
      // Where the message stands: behind other work, then what the manager is doing with it.
      const title = () => {
        const phase = turn.active ? { phase: "working" } : turnPhase(session.conversation.getSnapshot(), turn.operationId, submitted.queuedMessageCount);
        return turnStatusTitle({ ...phase, label: turn.label }, lang(), mode);
      };
      turn.status = statusItem(session.id, title());
      turn.showStatus = () => void turn.status.set(title());
      // A result saved before we were listening, or while the connection was down, arrives
      // through the snapshot. TAKT reconnects by itself, so a dropped connection is waited out.
      const link = { since: null };
      const watch = setInterval(() => {
        const snapshot = session.conversation.getSnapshot();
        const saved = snapshot.items.find((item) => item.kind === "turn_result" && item.operationId === turn.operationId);
        if (saved) turn.finish(saved.result);
        const state = followConnection(link, snapshot.connection, Date.now());
        if (state === "dropped") {
          warn(`connection dropped during a turn: ${snapshot.error ?? "unknown"}`);
          void think(session.id, `${t.reconnecting}\n`);
        }
        if (state === "lost" && !saved) {
          // The reply may still come; the next prompt shows it as missed.
          turn.lost = true;
          turn.finish({ kind: "error", message: t.disconnected });
        }
        turn.showStatus();
      }, 500);
      try {
        const result = await done;
        const ok = result.kind !== "error";
        await turn.status.end(turnStatusTitle({ phase: ok ? "done" : "failed", elapsedMs: Date.now() - startedAt }, lang(), mode), ok);
        if (!turn.lost && turn.operationId) session.shownOps.add(turn.operationId);
        return { turn, queued, result };
      } finally {
        clearInterval(watch);
      }
    } finally {
      await turn.status?.end(turnStatusTitle({ phase: "failed", elapsedMs: Date.now() - startedAt }, lang(), mode), false);
      session.turn = null;
    }
  }

  // --- forms -------------------------------------------------------------------------
  async function choose(session, title, body, options) {
    if (!supportsForm()) {
      await say(session.id, `${body}\n\n${t.formsUnavailable}\n\n`);
      return null;
    }
    const toolCallId = `takt-conversation-ask-${randomUUID()}`;
    await notify(session.id, {
      sessionUpdate: "tool_call",
      toolCallId,
      title,
      kind: "other",
      status: "pending",
      content: [{ type: "content", content: { type: "text", text: body } }],
    });
    const property = options
      ? { type: "string", title, oneOf: options.map((option) => ({ const: option, title: option })) }
      : { type: "string", title, minLength: 1 };
    let answer = null;
    try {
      const response = await client.request(methods.client.elicitation.create, {
        mode: "form",
        sessionId: session.id,
        toolCallId,
        message: body,
        requestedSchema: { type: "object", required: ["answer"], properties: { answer: property } },
      });
      if (accepted(response) && typeof response.content?.answer === "string") answer = response.content.answer;
    } catch (error) {
      warn(`form failed: ${errorMessage(error)}`);
    } finally {
      await notify(session.id, {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: answer === null ? "failed" : "completed",
        content: [{ type: "content", content: { type: "text", text: answer ?? "—" } }],
      });
    }
    return answer;
  }

  async function offerProposal(session, force = false, refresh = false) {
    let pending = proposalOf(session.conversation.getSnapshot());
    // The proposal from /make-goal can reach the snapshot just after the turn's result.
    if (!pending && refresh) {
      await session.conversation.refresh().catch(() => undefined);
      pending = proposalOf(session.conversation.getSnapshot());
    }
    if (!pending) {
      if (force) await say(session.id, `${t.noProposal}\n`);
      return;
    }
    if (!force && session.offeredRevision === proposalKey(pending)) return;
    session.offeredRevision = proposalKey(pending);
    let text;
    try {
      text = modules.summary?.formatPendingSummary?.(pending, language) ?? JSON.stringify(pending.summary, null, 2);
    } catch {
      text = JSON.stringify(pending.summary, null, 2);
    }
    const body = `${t.proposalTitle}${paren(pending.repositoryDirectory)}\n\n${text}\n\n${t.proposalHint}`;
    // Like the TUI: register, register with a tracking issue, change it in conversation, dismiss.
    const choices = pending.proposalId ? [t.register, t.registerWithIssue, t.discuss, t.dismiss, t.later] : [t.register, t.dismiss, t.later];
    const choice = await choose(session, t.proposalTitle, body, choices);
    if (choice === t.discuss) {
      session.proposalReference = { proposalId: pending.proposalId, revision: pending.revision };
      await say(session.id, `${t.proposalDiscuss}\n\n`);
      return;
    }
    if (choice !== t.register && choice !== t.registerWithIssue && choice !== t.dismiss) {
      if (supportsForm()) await say(session.id, `${t.proposalLater}\n\n`);
      return;
    }
    const conversationId = session.conversation.getSnapshot().state?.conversationId;
    const result = await runOperation(
      session,
      choice === t.dismiss
        ? decideProposal("dismiss_summary", pending, conversationId)
        : decideProposal("approve_summary", pending, conversationId, choice === t.registerWithIssue),
    );
    session.proposalReference = null;
    await say(session.id, `${resultText(result)}\n\n`);
  }

  /**
   * The proposal a message is about, after "change it" was chosen: sent with the message so that
   * TAKT revises the proposal instead of dismissing it. Only while it is still the one waiting.
   */
  function takeProposalReference(session) {
    const reference = session.proposalReference;
    session.proposalReference = null;
    return stillWaiting(reference, session.conversation.getSnapshot());
  }

  async function offerQuestions(session, force = false) {
    const questions = questionsOf(session.conversation.getSnapshot());
    const fresh = questions.filter((inquiry) => force || !session.askedQuestions.has(inquiry.question.id));
    if (fresh.length === 0) {
      if (force) await say(session.id, `${t.noQuestions}\n`);
      return;
    }
    for (const inquiry of fresh) {
      session.askedQuestions.add(inquiry.question.id);
      const { target, question } = inquiry;
      const kind = question.kind ?? "question";
      const body = [`${inquiry.objective ?? ""}`, questionPlace(target), "", question.body].join("\n").trim();
      if (kind === "approval") {
        await say(session.id, `${t.question(kind)}: ${oneLine(question.body, 200)}\n${t.approvalElsewhere}\n\n`);
        continue;
      }
      const options = Array.isArray(question.options) && question.options.length > 0 ? question.options : null;
      const choices = kind === "operation_request" ? [t.done, t.unable] : options;
      const picked = await choose(session, t.question(kind), body, choices);
      if (picked === null) {
        await say(session.id, `${t.skip}\n`);
        continue;
      }
      const answer = kind === "operation_request" ? { report: picked === t.done ? "completed" : "unable", text: "" } : { text: picked };
      const result = await runOperation(session, {
        kind: "answer_question",
        target: answerTarget(target),
        questionId: question.id,
        answer,
      });
      await say(session.id, `${resultText(result)}\n\n`);
    }
  }

  async function flushAway(session) {
    if (session.away.length === 0) return;
    const lines = session.away.splice(0);
    for (const operationId of session.awayOps) session.shownOps.add(operationId);
    session.awayOps.clear();
    await say(session.id, `**${t.whileAway}**\n\n${lines.join("")}\n`);
  }

  /** The key of this chat's manager conversation in the delivered marks. */
  function deliveryKey(session) {
    if (!session.assignment) return null;
    return session.assignment.kind === "daemon" ? "director" : keyOf(session.assignment);
  }

  /**
   * Show the replies saved in the conversation that no chat has shown: those that came while no
   * agent was attached, or while the daemon connection was down. The first time a conversation
   * is seen, everything in it counts as shown.
   */
  async function showMissed(session) {
    const key = deliveryKey(session);
    if (!key || !session.conversation) return;
    const items = session.conversation.getSnapshot().items;
    const mark = delivered.get(key);
    if (mark === null) {
      const newest = newestResult(items);
      if (newest !== null) delivered.mark(key, newest);
      return;
    }
    const missed = missedResults(items, mark).filter(
      ({ item }) => !session.shownOps.has(item.operationId) && !session.awayOps.has(item.operationId) && session.turn?.operationId !== item.operationId,
    );
    if (missed.length === 0) return;
    for (const { item } of missed) session.shownOps.add(item.operationId);
    const shown = missed.filter(({ item }) => resultText(item.result).trim() !== "");
    if (shown.length === 0) return;
    const recent = shown.slice(-MISSED_SHOWN);
    const parts = [`**${t.missed}**`, ""];
    if (shown.length > recent.length) parts.push(t.missedOlder(shown.length - recent.length), "");
    for (const { item, question } of recent) {
      if (question) parts.push(`> **${t.answering}:** ${oneLine(question, 200)}`, "");
      parts.push(resultText(item.result), "", "---", "");
    }
    await say(session.id, `${parts.join("\n")}\n`);
  }

  /** Raise the mark over the replies this chat has shown, up to the first one it has not. */
  function markDelivered(session) {
    const key = deliveryKey(session);
    if (!key || !session.conversation) return;
    const mark = delivered.get(key);
    if (mark === null) return;
    let next = mark;
    for (const { item } of missedResults(session.conversation.getSnapshot().items, mark)) {
      if (!session.shownOps.has(item.operationId)) break;
      next = item.acceptedSequence;
    }
    if (next > mark) delivered.mark(key, next);
  }

  async function welcome(session) {
    const snapshot = session.conversation.getSnapshot();
    const provider = effectiveProvider(session);
    const needsModel = session.provider !== DEFAULT_CHOICE && MODEL_REQUIRED.has(provider) && !modelOf(provider);
    const runnable = compatible(provider) && (await installState(provider)).state !== "missing" && !needsModel;
    const model = session.provider === DEFAULT_CHOICE ? null : modelOf(session.provider);
    const lines = [t.connected(name), "", `${t.providerNow(`${provider ?? "?"}${model ? ` · ${model}` : ""}`)}${runnable ? "" : t.providerNotReady}`];
    if (mode === "manager") lines.push("", t.managerNow((await describeCurrent(session)) ?? "?"));
    // Replies past the delivered mark are shown in full right after this, as missed.
    const key = deliveryKey(session);
    const mark = key ? delivered.get(key) : null;
    const history = snapshot.items
      .filter((item) => item.kind === "user_message" || item.kind === "turn_result")
      .filter((item) => mark === null || !Number.isInteger(item.acceptedSequence) || item.acceptedSequence <= mark)
      .slice(-6);
    if (history.length > 0) {
      lines.push("", `**${t.recent}**`, "");
      for (const item of history) {
        lines.push(item.kind === "user_message" ? `- **${t.you}:** ${oneLine(item.message, 200)}` : `- **${name}:** ${oneLine(resultText(item.result), 300)}`);
      }
    }
    if (proposalOf(snapshot)) lines.push("", t.pendingProposal);
    const questions = questionsOf(snapshot).length;
    if (questions > 0) lines.push("", t.pendingQuestions(questions));
    return lines.join("\n");
  }

  async function command(session, word, argument) {
    switch (word) {
      case "manager": {
        if (argument === undefined && session.assignment) await say(session.id, `${t.managerNow((await describeCurrent(session)) ?? "?")}\n\n`);
        const picked = await pickManager(session, argument);
        if (picked) await switchManager(session, picked);
        return undefined;
      }
      case "model": {
        if (session.provider === DEFAULT_CHOICE) return say(session.id, `${t.modelDefaultOnly}\n`);
        const provider = session.provider;
        if (argument === undefined) {
          await say(session.id, `${t.modelNow(provider, modelOf(provider))}\n\n`);
          if (MODEL_REQUIRED.has(provider)) await pickModel(session, provider, true);
          return undefined;
        }
        if (argument === "default") {
          saveModel(provider, null);
        } else if (MODEL_REQUIRED.has(provider) && !/^[\w.-]+\/\S+$/.test(argument)) {
          return say(session.id, `${t.modelBad(provider)}\n`);
        } else {
          saveModel(provider, argument);
        }
        await useProvider(session, provider);
        await notify(session.id, { sessionUpdate: "config_option_update", configOptions: configOptions(session) });
        return say(session.id, `${t.modelSet(provider, argument === "default" ? null : argument)}\n`);
      }
      case "proposal":
        return offerProposal(session, true);
      case "questions":
        return offerQuestions(session, true);
      case "status": {
        const snapshot = session.conversation.getSnapshot();
        return say(session.id, `${t.status({
          connection: snapshot.connection,
          running: Boolean(snapshot.state?.running),
          queued: snapshot.state?.queuedMessageCount ?? 0,
          pending: Boolean(proposalOf(snapshot)),
          questions: questionsOf(snapshot).length,
        })}\n`);
      }
      case "stop":
        return stop(session, true);
      default:
        return undefined;
    }
  }

  async function stop(session, report) {
    const running = session.conversation?.getSnapshot().state?.running;
    if (!running) {
      if (report) await say(session.id, `${t.nothingRunning}\n`);
      return;
    }
    const result = await session.conversation.submit({ kind: "abort_turn", operationId: running.operationId, generation: running.generation });
    if (report) await say(session.id, `${result.kind === "error" ? result.message : t.stopped}\n`);
  }

  function newSession(cwd) {
    const session = {
      id: randomUUID(),
      cwd,
      assignment: null,
      conversation: null,
      timer: null,
      turn: null,
      sent: new Set(),
      notices: new Set(),
      away: [],
      shownOps: new Set(),
      awayOps: new Set(),
      askedQuestions: new Set(),
      offeredRevision: null,
      // Work and questions that came with no prompt open (lib/status.mjs).
      idleWork: new Map(),
      noticedQuestions: new Set(),
      noticedProposal: null,
      prompting: false,
      welcomed: false,
      provider: readSettings()[mode]?.provider ?? DEFAULT_CHOICE,
    };
    sessions.set(session.id, session);
    return session;
  }

  async function withPrompt(sessionId, answer) {
    const session = sessions.get(sessionId);
    if (!session) throw new Error(`Unknown session: ${sessionId}`);
    session.prompting = true;
    try {
      return await answer(session);
    } finally {
      session.prompting = false;
    }
  }

  const passThroughParser = { parse: (value) => value };
  const app = agent({ name })
    .onConnect((connection) => {
      client = connection.client;
    })
    .onRequest(methods.agent.initialize, passThroughParser, async ({ params }) => {
      initializeParams = params;
      return {
        protocolVersion: 1,
        agentInfo: { name: mode === "director" ? "takt-director" : "takt-manager", title: name, version: PACKAGE_VERSION },
        agentCapabilities: {
          loadSession: false,
          promptCapabilities: { image: false, audio: false, embeddedContext: false },
          // Replies with no prompt open are sent to a client that shows them (lib/status.mjs).
          ...(clientTakesUnpromptedReplies(params) ? { _meta: UNPROMPTED_REPLIES_META } : {}),
        },
        authMethods: [],
      };
    })
    .onRequest(methods.agent.session.new, passThroughParser, async ({ params }) => {
      const session = newSession(params.cwd);
      await Promise.all([refreshChoices(session), refreshSdk(), refreshCatalog()]);
      setTimeout(() => void announceCommands(session.id), 300).unref?.();
      return { sessionId: session.id, configOptions: configOptions(session), models: modelState(session) };
    })
    .onRequest(methods.agent.session.prompt, passThroughParser, async ({ params }) => withPrompt(params.sessionId, async (session) => {
      // Choosing the manager comes before attaching to one.
      const early = /^\/manager(?:\s+(\S+))?\s*$/u.exec(promptText(params.prompt));
      if (mode === "manager" && early) {
        try {
          await command(session, "manager", early[1]);
        } catch (error) {
          await say(session.id, `${t.cannotOpen(name)}\n\n${errorMessage(error)}\n`);
        }
        return { stopReason: "end_turn" };
      }
      try {
        // runtime.yaml may have changed since attaching (the effort edited elsewhere):
        // attach again when the override this chat would send is not the one it sent.
        if (session.conversation && !session.turn && !sameOverrides(session.sentOverrides, overridesOf(session))) {
          session.conversation.close();
          session.conversation = null;
        }
        await open(session, { show: true });
      } catch (error) {
        if (!error?.handled) await say(session.id, `${t.cannotOpen(name)}\n\n${errorMessage(error)}\n`);
        return { stopReason: "end_turn" };
      }
      if (!session.welcomed) {
        session.welcomed = true;
        await say(session.id, `${await welcome(session)}\n\n---\n\n`);
      }
      await flushAway(session);
      await showMissed(session);
      markDelivered(session);
      const text = promptText(params.prompt);
      const slash = /^\/([a-z]+)(?:\s+(\S+))?\s*$/u.exec(text);
      if (slash && LOCAL_COMMANDS.includes(slash[1])) {
        await command(session, slash[1], slash[2]);
        markDelivered(session);
        return { stopReason: "end_turn" };
      }
      // /clear only resets TAKT's conversation: no provider runs, and it is not a request.
      const clearing = text === CLEAR;
      // A turn that should leave a goal proposal: /make-goal, or a message about one.
      let expectProposal = false;
      if (text !== "") {
        if (!clearing && !(await ensureProvider(session))) return { stopReason: "end_turn" };
        const makingGoal = mode === "manager" && text === MAKE_GOAL;
        const proposalReference = makingGoal || clearing ? undefined : takeProposalReference(session);
        expectProposal = makingGoal || proposalReference !== undefined;
        const result = await runOperation(
          session,
          makingGoal ? makeGoalOperation() : { kind: "message", text, ...(proposalReference ? { proposalReference } : {}) },
        );
        if (result.kind === "error") await say(session.id, `${result.message}\n`);
        else await say(session.id, `${resultText(result)}\n`);
      }
      // What the turn produced for a person to decide.
      await offerProposal(session, false, expectProposal);
      await offerQuestions(session);
      // Replies from elsewhere saved while the daemon connection was down during the turn.
      await showMissed(session);
      markDelivered(session);
      return { stopReason: "end_turn" };
    }))
    .onRequest(methods.agent.session.setConfigOption, passThroughParser, async ({ params }) => {
      const session = sessions.get(params.sessionId);
      if (!session) throw new Error(`Unknown session: ${params.sessionId}`);
      if (params.configId === "manager" && mode === "manager" && typeof params.value === "string") {
        if (params.value === "none") return { configOptions: configOptions(session) };
        if (params.value !== currentManagerKey(session) || !session.assignment) {
          await refreshChoices(session);
          const choice = session.choices?.find((candidate) => candidate.value === params.value);
          if (!choice) throw new Error(`Unknown manager: ${params.value}`);
          const identity = choice.identity ?? (await assignmentFor(session.cwd));
          if (!identity) throw new Error(t.noManagers);
          await switchManager(session, identity);
        }
        return { configOptions: configOptions(session) };
      }
      if (params.configId === "effort" && typeof params.value === "string") {
        await setEffort(session, params.value);
        return { configOptions: configOptions(session) };
      }
      if (params.configId === "model" && typeof params.value === "string") {
        await useChoice(session, params.value);
        return { configOptions: configOptions(session) };
      }
      if (params.configId === ACCOUNT_OPTION && typeof params.value === "string") {
        await setAccount(session, params.value);
        return { configOptions: configOptions(session) };
      }
      throw new Error(`Unknown config option: ${params.configId}`);
    })
    .onNotification(methods.agent.session.cancel, passThroughParser, async ({ params }) => {
      const session = sessions.get(params.sessionId);
      session?.installing?.kill("SIGTERM");
      if (!session?.turn) return;
      await stop(session, false).catch((error) => warn(`stop failed: ${errorMessage(error)}`));
      // While the daemon connection is down the stop cannot reach TAKT; do not keep the thread waiting.
      if (session.turn && session.conversation?.getSnapshot().connection !== "connected") {
        session.turn.finish({ kind: "notice", message: t.stoppedWaiting });
      }
    });

  const { Readable, Writable } = await import("node:stream");
  app.connect(ndJsonStream(Writable.toWeb(protocolOutput), Readable.toWeb(process.stdin)));
  const shutdown = () => {
    for (const session of sessions.values()) {
      clearInterval(session.timer);
      session.conversation?.close();
    }
  };
  process.once("exit", shutdown);
  process.stdin.once("end", () => {
    shutdown();
    process.exit(0);
  });
}
