import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deliveredStore, missedResults, newestResult } from "../lib/delivered.mjs";

const items = [
  { kind: "user_message", operationId: "a", message: "make a workflow", acceptedSequence: 10, pending: false },
  { kind: "turn_result", operationId: "a", acceptedSequence: 10, result: { kind: "reply", message: "A or B?" } },
  { kind: "turn_result", operationId: "p", acceptedSequence: 11, result: { kind: "reply", message: "patrol" } },
  { kind: "user_message", operationId: "b", message: "A please", acceptedSequence: 12, pending: false },
  { kind: "turn_result", operationId: "b", acceptedSequence: 12, result: { kind: "reply", message: "done" } },
  { kind: "goal", goal: {} },
];

test("the newest turn result is found by its sequence", () => {
  assert.equal(newestResult(items), 12);
  assert.equal(newestResult([{ kind: "user_message", acceptedSequence: 3 }]), null);
  assert.equal(newestResult(undefined), null);
});

test("results above the mark come back oldest first, with the question they answer", () => {
  const missed = missedResults([...items].reverse(), 10);
  assert.deepEqual(missed.map(({ item }) => item.acceptedSequence), [11, 12]);
  assert.equal(missed[0].question, null);
  assert.equal(missed[1].question, "A please");
});

test("with no mark yet, nothing counts as missed", () => {
  assert.deepEqual(missedResults(items, null), []);
});

test("the store keeps the highest mark per conversation", () => {
  const dir = mkdtempSync(join(tmpdir(), "delivered-"));
  try {
    const file = join(dir, "sub", "delivered.json");
    const store = deliveredStore(file);
    assert.equal(store.get("repo:x"), null);
    store.mark("repo:x", 5);
    store.mark("repo:x", 3);
    store.mark("repo:y", 1);
    assert.equal(store.get("repo:x"), 5);
    assert.equal(deliveredStore(file).get("repo:y"), 1);
    store.mark("repo:x", 7);
    assert.equal(JSON.parse(readFileSync(file, "utf8"))["repo:x"], 7);
    writeFileSync(file, "not json");
    assert.equal(store.get("repo:x"), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
