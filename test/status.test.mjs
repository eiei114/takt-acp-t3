import assert from "node:assert/strict";
import { test } from "node:test";
import {
  activityLabel,
  clientTakesUnpromptedReplies,
  formatElapsed,
  idleStatusTitle,
  openStatusTitle,
  turnPhase,
  turnStatusTitle,
  UNPROMPTED_REPLIES_META,
} from "../lib/status.mjs";

test("both sides use the same unprompted-replies meta", () => {
  assert.equal(clientTakesUnpromptedReplies({ clientCapabilities: { _meta: UNPROMPTED_REPLIES_META } }), true);
  assert.equal(clientTakesUnpromptedReplies({ clientCapabilities: { _meta: { t3code: { unpromptedReplies: "yes" } } } }), false);
  assert.equal(clientTakesUnpromptedReplies({ clientCapabilities: {} }), false);
  assert.equal(clientTakesUnpromptedReplies(undefined), false);
});

test("elapsed time reads as seconds, then minutes", () => {
  assert.equal(formatElapsed(400), "0s");
  assert.equal(formatElapsed(12_300), "12s");
  assert.equal(formatElapsed(65_000), "1m05s");
});

test("the activity label is TAKT's when it gives one", () => {
  const takt = (activity) => (activity.kind === "thinking" ? "推論中..." : "");
  assert.equal(activityLabel({ kind: "thinking" }, "ja", takt), "推論中");
  // TAKT gave nothing: ours.
  assert.equal(activityLabel({ kind: "responding" }, "ja", takt), "返事を書いています");
  assert.equal(activityLabel({ kind: "tool", tool: "Bash", description: "git   status" }, "en"), "git status");
  assert.equal(activityLabel({ kind: "unknown" }, "en"), null);
  assert.equal(activityLabel(null, "en"), null);
  // A label function that throws falls back to ours.
  assert.equal(
    activityLabel({ kind: "waiting" }, "en", () => {
      throw new Error("boom");
    }),
    "Thinking",
  );
});

test("the phase of this chat's message follows the snapshot", () => {
  const snapshot = (running) => ({ state: { running } });
  assert.deepEqual(turnPhase(snapshot({ operationId: "op1", kind: "message" }), "op1", 1), { phase: "working" });
  assert.deepEqual(turnPhase(snapshot({ operationId: "op0", kind: "patrol" }), "op1", 2), { phase: "busy", runningKind: "patrol" });
  assert.deepEqual(turnPhase(snapshot(null), "op1", 3), { phase: "queued", queuedPosition: 3 });
  assert.deepEqual(turnPhase(snapshot(null), "op1", 1), { phase: "waiting" });
  assert.deepEqual(turnPhase(undefined, "op1", undefined), { phase: "waiting" });
});

test("turn status titles", () => {
  assert.equal(turnStatusTitle({ phase: "busy", runningKind: "patrol" }, "ja"), "マネージャーは定期巡回を処理中です。終わりしだい対応します…");
  assert.equal(turnStatusTitle({ phase: "busy", runningKind: "something_new" }, "ja"), "マネージャーは別の作業を処理中です。終わりしだい対応します…");
  assert.equal(turnStatusTitle({ phase: "queued", queuedPosition: 2 }, "ja"), "マネージャーの順番待ちです（2 件目）…");
  assert.equal(turnStatusTitle({ phase: "working", label: "推論中" }, "ja"), "マネージャーが対応中: 推論中");
  assert.equal(turnStatusTitle({ phase: "working", label: null }, "ja"), "マネージャーが対応中…");
  assert.equal(turnStatusTitle({ phase: "done", elapsedMs: 12_000 }, "ja"), "マネージャーが対応しました（12s）");
  assert.equal(turnStatusTitle({ phase: "failed" }, "en"), "The manager stopped");
  assert.equal(turnStatusTitle({ phase: "waiting" }, "en"), "Sent to the manager. Waiting for it to start…");
});

test("idle work titles name the work", () => {
  assert.equal(idleStatusTitle({ phase: "working", kind: "patrol", label: "git status" }, "ja"), "マネージャーが作業中（定期巡回）: git status");
  assert.equal(idleStatusTitle({ phase: "working" }, "ja"), "マネージャーが作業中（別の作業）…");
  assert.equal(idleStatusTitle({ phase: "done", kind: "human_command", elapsedMs: 65_000 }, "ja"), "マネージャーが作業しました（ほかの画面からのメッセージ）（1m05s）");
  assert.equal(idleStatusTitle({ phase: "failed", kind: "patrol" }, "en"), "The manager stopped a patrol");
});

test("the director's titles name the director", () => {
  assert.equal(turnStatusTitle({ phase: "working", label: "推論中" }, "ja", "director"), "ディレクターが対応中: 推論中");
  assert.equal(turnStatusTitle({ phase: "waiting" }, "en", "director"), "Sent to the director. Waiting for it to start…");
  assert.equal(idleStatusTitle({ phase: "done", kind: "patrol" }, "en", "director"), "The director finished a patrol");
});

test("open status titles", () => {
  assert.equal(openStatusTitle("opening", "ja", "TAKT Manager"), "TAKT Manager を起動して接続しています…");
  assert.equal(openStatusTitle("opened", "ja", "TAKT Manager", 3_200), "TAKT Manager に接続しました（3s）");
  assert.equal(openStatusTitle("failed", "en", "TAKT Director"), "Could not connect to TAKT Director");
});
