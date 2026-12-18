// Which manager replies a chat has already shown, kept across agent restarts.
//
// A reply that arrives while no turn runs waits in the agent's memory and is shown with the next
// prompt. When the agent process ends first (T3 Code restarts it, it is killed, the PC reboots),
// that reply is gone from the chat: the next agent only listed the last six messages, cut to one
// line each. On 2026-12-17 23:40Z the onsen-sim workflow reply, with two questions for the owner,
// was lost this way.
//
// The mark is the highest `acceptedSequence` of a turn result the chat showed, per manager
// conversation. Replies above it are shown in full when the next agent attaches.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Highest acceptedSequence among the turn results in a snapshot's items, or null. */
export function newestResult(items) {
  let newest = null;
  for (const item of items ?? []) {
    if (item?.kind !== "turn_result" || !Number.isInteger(item.acceptedSequence)) continue;
    if (newest === null || item.acceptedSequence > newest) newest = item.acceptedSequence;
  }
  return newest;
}

/**
 * Turn results above the mark, oldest first, each with the user message it answers when there is
 * one. With no mark yet, nothing counts as missed.
 */
export function missedResults(items, mark) {
  if (!Number.isInteger(mark)) return [];
  const asked = new Map();
  for (const item of items ?? []) {
    if (item?.kind === "user_message") asked.set(item.operationId, item.message);
  }
  return (items ?? [])
    .filter((item) => item?.kind === "turn_result" && Number.isInteger(item.acceptedSequence) && item.acceptedSequence > mark)
    .sort((a, b) => a.acceptedSequence - b.acceptedSequence)
    .map((item) => ({ item, question: asked.get(item.operationId) ?? null }));
}

/** The marks, in one JSON file: { [conversation key]: sequence }. */
export function deliveredStore(file) {
  const read = () => {
    try {
      const data = JSON.parse(readFileSync(file, "utf8"));
      return data && typeof data === "object" && !Array.isArray(data) ? data : {};
    } catch {
      return {};
    }
  };
  return {
    get(key) {
      const value = read()[key];
      return Number.isInteger(value) ? value : null;
    },
    /** Raise the mark; a lower or equal sequence leaves it as it is. */
    mark(key, sequence) {
      if (!key || !Number.isInteger(sequence)) return;
      const all = read();
      if (Number.isInteger(all[key]) && all[key] >= sequence) return;
      all[key] = sequence;
      try {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, `${JSON.stringify(all, null, 2)}\n`);
      } catch {
        // A mark that is not saved only means a reply may be shown twice.
      }
    },
  };
}
