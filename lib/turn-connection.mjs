// What to do about a turn while its conversation connection is down.
//
// TAKT's IPC client drops the connection when any request goes unanswered for 5 s (a busy daemon,
// or a slow snapshot read of a long conversation) and connects again by itself 0.5 s later.
// The turn keeps running in the daemon meanwhile, and its result comes back with the next
// snapshot. So a turn waits through a short outage and gives up only when the connection stays
// down.

// The owner asked for long waits (2026-12-18); the turn can be cancelled from T3 Code meanwhile.
export const DISCONNECT_GRACE_MS = 30 * 60_000;

/**
 * @param {{ since: number | null }} state when the connection went down (kept between calls)
 * @param {string} connection the conversation's connection state
 * @param {number} now
 * @returns {"connected" | "dropped" | "waiting" | "lost"}
 *   dropped: just went down (tell the user once); lost: down longer than the grace period
 */
export function followConnection(state, connection, now) {
  if (connection !== "disconnected") {
    state.since = null;
    return "connected";
  }
  if (state.since === null) {
    state.since = now;
    return "dropped";
  }
  return now - state.since >= DISCONNECT_GRACE_MS ? "lost" : "waiting";
}
