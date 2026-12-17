import assert from "node:assert/strict";
import test from "node:test";
import { DISCONNECT_GRACE_MS, followConnection } from "../lib/turn-connection.mjs";

test("a short outage is waited out", () => {
  const state = { since: null };
  assert.equal(followConnection(state, "connected", 0), "connected");
  assert.equal(followConnection(state, "disconnected", 1_000), "dropped");
  assert.equal(followConnection(state, "disconnected", 1_500), "waiting");
  assert.equal(followConnection(state, "connected", 2_000), "connected");
  assert.equal(state.since, null);
  assert.equal(followConnection(state, "disconnected", 3_000), "dropped");
});

test("the turn gives up only when the connection stays down", () => {
  const state = { since: null };
  followConnection(state, "disconnected", 10_000);
  assert.equal(followConnection(state, "disconnected", 10_000 + DISCONNECT_GRACE_MS - 1), "waiting");
  assert.equal(followConnection(state, "disconnected", 10_000 + DISCONNECT_GRACE_MS), "lost");
});

test("connecting counts as not down", () => {
  const state = { since: 5 };
  assert.equal(followConnection(state, "connecting", 10), "connected");
});
