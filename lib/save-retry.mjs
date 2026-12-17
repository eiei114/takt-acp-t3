// When to send a conversation command again after TAKT failed to save the conversation.
//
// The daemon saves a conversation by writing a temporary file and renaming it over the
// conversation file. On Windows that rename fails (EPERM) when a snapshot read has the file
// open at that moment; TAKT then ends the operation with "Conversation save rejected: storage".
// When that happens at the start of a turn, nothing was saved and no provider ran, so the
// same command can be sent again.

export const SAVE_REJECTED = "Conversation save rejected: storage";
export const SAVE_RETRIES = 2;
export const SAVE_RETRY_DELAY_MS = 400;
// A failure this soon after sending, with no output from the turn, came before the provider ran.
export const SAVE_RETRY_WINDOW_MS = 10_000;

/**
 * Whether a live output of our own operation shows that the turn did something.
 * TAKT echoes the user's message back as soon as it accepts the command, before it saves the
 * session, so that echo does not count (counting it kept the retry from ever running).
 * @param {string} kind live output kind
 */
export function showsTurnRan(kind) {
  return kind !== "result" && kind !== "user_message";
}

/**
 * @param {{ kind: string, message?: string }} result what the operation ended with
 * @param {{ ran: boolean, elapsedMs: number, attempt: number }} turn
 *   ran: the turn produced output or waited behind other messages; attempt: retries so far
 */
export function shouldRetrySave(result, { ran, elapsedMs, attempt }) {
  if (result?.kind !== "error") return false;
  if (!String(result.message ?? "").includes(SAVE_REJECTED)) return false;
  if (ran || elapsedMs >= SAVE_RETRY_WINDOW_MS) return false;
  return attempt < SAVE_RETRIES;
}
