import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { findTaktPackage } from "../lib/find-executable.mjs";
import { decideProposal, proposalKey, proposalOf, stillWaiting } from "../lib/proposal.mjs";

const proposalId = "7d0c3a1e-5b2f-4c8e-9a6d-1f2e3d4c5b6a";
const conversationId = "manager-repository-0123";
const proposal = { proposalId, revision: 3, repositoryDirectory: "C:\\repo", summary: { objective: "x" } };

test("reads the first of TAKT 0.81's proposals", () => {
  const second = { ...proposal, proposalId: "11111111-2222-4333-8444-555555555555" };
  assert.equal(proposalOf({ state: { proposals: [proposal, second] } }), proposal);
  assert.equal(proposalOf({ state: { proposals: [] } }), null);
  assert.equal(proposalOf({ state: null }), null);
  assert.equal(proposalOf(undefined), null);
});

test("still reads the single pending proposal of older TAKT", () => {
  const legacy = { revision: 2, repositoryDirectory: "C:\\repo", summary: {} };
  assert.equal(proposalOf({ state: { pending: legacy } }), legacy);
  assert.equal(proposalKey(legacy), ":2");
});

test("a new revision of the same proposal is a new key", () => {
  assert.notEqual(proposalKey(proposal), proposalKey({ ...proposal, revision: 4 }));
});

test("names the proposal when registering or dismissing it", () => {
  assert.deepEqual(decideProposal("approve_summary", proposal, conversationId), {
    kind: "approve_summary", proposalId, revision: 3, conversationId, createIssue: false,
  });
  assert.deepEqual(decideProposal("approve_summary", proposal, conversationId, true).createIssue, true);
  assert.deepEqual(decideProposal("dismiss_summary", proposal, conversationId), {
    kind: "dismiss_summary", proposalId, revision: 3, conversationId,
  });
});

test("older TAKT gets the revision only", () => {
  assert.deepEqual(decideProposal("approve_summary", { revision: 2 }, conversationId, true), {
    kind: "approve_summary", revision: 2, conversationId,
  });
});

test("a message revises the proposal only while that revision is waiting", () => {
  const reference = { proposalId, revision: 3 };
  const waiting = { state: { proposals: [proposal] } };
  assert.deepEqual(stillWaiting(reference, waiting), reference);
  assert.equal(stillWaiting(reference, { state: { proposals: [{ ...proposal, revision: 4 }] } }), undefined);
  assert.equal(stillWaiting(reference, { state: { proposals: [] } }), undefined);
  assert.equal(stillWaiting(null, waiting), undefined);
});

// The commands must pass the installed TAKT's own (strict) schema; skipped where TAKT is absent.
let schema;
try {
  const root = findTaktPackage();
  if (root) schema = (await import(pathToFileURL(join(root, "dist/features/manager/conversationCommands.js")).href)).ConversationCommandSchema;
} catch {
  schema = undefined;
}

test("the installed TAKT accepts the commands", { skip: schema === undefined && "TAKT not installed" }, () => {
  const id = `manager-${"a".repeat(64)}`;
  for (const command of [
    decideProposal("approve_summary", proposal, id),
    decideProposal("approve_summary", proposal, id, true),
    decideProposal("dismiss_summary", proposal, id),
    { kind: "message", text: "change the scope", proposalReference: stillWaiting({ proposalId, revision: 3 }, { state: { proposals: [proposal] } }) },
  ]) {
    const parsed = schema.safeParse(command);
    assert.ok(parsed.success, `${command.kind}: ${parsed.error?.message}`);
  }
});
