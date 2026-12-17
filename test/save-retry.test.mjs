import assert from "node:assert/strict";
import test from "node:test";
import { SAVE_REJECTED, SAVE_RETRIES, SAVE_RETRY_WINDOW_MS, shouldRetrySave, showsTurnRan } from "../lib/save-retry.mjs";

const rejected = {
  kind: "error",
  code: "operation_failed",
  message: "The conversation operation failed. Inspect its current state. Reason: Conversation save rejected: storage",
};
const fresh = { ran: false, elapsedMs: 747, attempt: 0 };

test("a save rejected at the start of a turn is sent again", () => {
  assert.equal(shouldRetrySave(rejected, fresh), true);
  const ja = { ...rejected, message: "会話の操作を完了できませんでした。現在の状態を確認してください。理由: Conversation save rejected: storage" };
  assert.equal(shouldRetrySave(ja, fresh), true);
});

test("not after the turn produced output, waited in the queue, or ran long", () => {
  assert.equal(shouldRetrySave(rejected, { ...fresh, ran: true }), false);
  assert.equal(shouldRetrySave(rejected, { ...fresh, elapsedMs: SAVE_RETRY_WINDOW_MS }), false);
});

test("only a limited number of times", () => {
  assert.equal(shouldRetrySave(rejected, { ...fresh, attempt: SAVE_RETRIES - 1 }), true);
  assert.equal(shouldRetrySave(rejected, { ...fresh, attempt: SAVE_RETRIES }), false);
});

test("other failures and results are left alone", () => {
  const rateLimit = { kind: "error", message: "The conversation operation failed. Inspect its current state. Reason: Claude SDK rate limit event: status=rejected" };
  assert.equal(shouldRetrySave(rateLimit, fresh), false);
  assert.equal(shouldRetrySave({ kind: "reply", message: SAVE_REJECTED }, fresh), false);
  assert.equal(shouldRetrySave(undefined, fresh), false);
});

test("the echo of our own message does not count as the turn having run", () => {
  assert.equal(showsTurnRan("user_message"), false);
  assert.equal(showsTurnRan("result"), false);
  for (const kind of ["turn_text", "progress", "tool_started", "tool_completed", "reply", "notice"]) assert.equal(showsTurnRan(kind), true);
});
