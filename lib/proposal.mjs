// Goal proposals in a TAKT conversation snapshot, and the commands that decide them.
//
// TAKT 0.81 keeps the proposals waiting for a decision in state.proposals (the TUI shows the
// first) and its approve/dismiss commands name one by proposalId and revision. Older versions had
// a single state.pending and took the revision only. Reading only state.pending, the agent never
// showed a proposal from 0.81, and the T3 user could not register a goal (2026-12-18).

/** The proposal waiting for a decision, or null. */
export function proposalOf(snapshot) {
  return snapshot?.state?.proposals?.[0] ?? snapshot?.state?.pending ?? null;
}

/** Identifies one revision of a proposal. */
export const proposalKey = (proposal) => `${proposal.proposalId ?? ""}:${proposal.revision}`;

/** approve_summary / dismiss_summary for a proposal; createIssue only where TAKT has proposal ids. */
export function decideProposal(kind, proposal, conversationId, createIssue = false) {
  const command = {
    kind,
    ...(proposal.proposalId ? { proposalId: proposal.proposalId } : {}),
    revision: proposal.revision,
    conversationId,
  };
  if (kind === "approve_summary" && proposal.proposalId) command.createIssue = createIssue;
  return command;
}

/** The reference a message carries to revise a proposal, while that revision is still waiting. */
export function stillWaiting(reference, snapshot) {
  const pending = proposalOf(snapshot);
  if (!reference || !pending || !reference.proposalId) return undefined;
  if (pending.proposalId !== reference.proposalId || pending.revision !== reference.revision) return undefined;
  return { proposalId: reference.proposalId, revision: reference.revision };
}
