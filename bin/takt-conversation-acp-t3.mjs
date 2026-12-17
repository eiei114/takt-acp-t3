#!/usr/bin/env node
// Entry for TAKT's director / manager conversations as ACP agents.
// Installed as two commands (symlinks to the small wrappers next to this file):
//   takt-director-acp-t3   → mode "director"
//   takt-manager-acp-t3    → mode "manager" (the thread's checkout is the repository)
// `--self-check` prints JSON {ok, mode, taktRoot, taktVersion, errors}.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import { findTaktPackage } from "../lib/find-executable.mjs";

// stdout carries protocol messages only; anything else TAKT prints goes to stderr.
const writeToStdout = process.stdout.write.bind(process.stdout);
const protocolOutput = new Writable({
  write(chunk, encoding, callback) {
    writeToStdout(chunk, encoding, callback);
  },
});
process.stdout.write = process.stderr.write.bind(process.stderr);

const traceFile = process.env.TAKT_ACP_T3_TRACE;
function trace(line) {
  if (!traceFile) return;
  try {
    appendFileSync(traceFile, `${line}\n`);
  } catch {
    // Tracing is best effort.
  }
}

function findTaktRoot() {
  const root = findTaktPackage(join("dist", "features", "manager", "conversationIpcClient.js"), { command: "takt" });
  if (root !== null) return root;
  throw new Error("cannot find the TAKT package: set TAKT_ROOT or put takt on PATH");
}

export async function run(mode) {
  if (process.argv.includes("--self-check")) {
    let result = { ok: false, mode, taktRoot: null, taktVersion: null, errors: [] };
    try {
      const { selfCheck } = await import("./takt-conversation-acp-t3-agent.mjs");
      result = await selfCheck({ taktRoot: findTaktRoot(), mode });
    } catch (error) {
      result.errors.push(error instanceof Error ? error.message : String(error));
    }
    writeToStdout(`${JSON.stringify(result)}\n`, () => process.exit(result.ok ? 0 : 1));
    return;
  }
  try {
    const { startConversationAgent } = await import("./takt-conversation-acp-t3-agent.mjs");
    await startConversationAgent({ mode, taktRoot: findTaktRoot(), protocolOutput, trace });
  } catch (error) {
    process.stderr.write(`takt-${mode}-acp-t3: ${error instanceof Error ? error.stack : String(error)}\n`);
    process.exit(1);
  }
}
