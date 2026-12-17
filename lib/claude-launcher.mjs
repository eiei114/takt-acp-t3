#!/usr/bin/env node
// Claude Code on the account chosen in T3 Code (takt-acp-t3).
//
// TAKT runs Claude Code with its daemon's environment, so every TAKT Claude
// turn uses one account (CLAUDE_CONFIG_DIR, or ~/.claude when it is unset).
// takt-acp-t3 copies this file next to a state.json and points TAKT's
// `claude_cli_path` (~/.takt/config.yaml) at the copy. TAKT's Claude provider
// then starts Claude Code through it: it sets CLAUDE_CONFIG_DIR to the chosen
// account and runs the real Claude Code with the same arguments, stdin and
// stdout. Each launch reads state.json, so a new choice applies to the next
// turn without restarting the daemon.
//
// Claude Code keeps conversations per account (<config dir>/projects). When
// TAKT resumes one that the other account holds, the newest copy is copied to
// the chosen account first, so a conversation keeps its context across a switch.
//
// Self-contained (Node built-ins only): it runs from the copy.
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = [".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"];
const isScript = (path) => SCRIPT.some((extension) => path.toLowerCase().endsWith(extension));
const samePath = (left, right, platform = process.platform) => {
  const a = resolve(left);
  const b = resolve(right);
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
};

/** state.json, or null when it is missing or unreadable (Claude Code then runs unchanged). */
export function readState(file) {
  try {
    const state = JSON.parse(readFileSync(file, "utf8"));
    return state && typeof state === "object" && !Array.isArray(state) ? state : null;
  } catch {
    return null;
  }
}

/** Where the account keeps its files: its CLAUDE_CONFIG_DIR, or ~/.claude for Claude Code's default. */
export function claudeDirectory(configDir, home = homedir()) {
  return typeof configDir === "string" && configDir !== "" ? configDir : join(home, ".claude");
}

/** The environment Claude Code gets: the chosen account's config directory, or none for Claude Code's default. */
export function launchEnv(env, state, platform = process.platform) {
  const next = { ...env };
  if (!state || !("configDir" in state)) return next;
  if (typeof state.configDir === "string" && state.configDir !== "") {
    next.CLAUDE_CONFIG_DIR = state.configDir;
    // The Agent SDK sets this on Windows from CLAUDE_CONFIG_DIR (the daemon's); it must follow the account.
    if (platform === "win32") next.CLAUDE_SECURESTORAGE_CONFIG_DIR = state.configDir;
  } else {
    delete next.CLAUDE_CONFIG_DIR;
    delete next.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  }
  return next;
}

/** Claude Code from TAKT's managed SDK (`takt install claude-sdk`), through its stable `sdk` link. */
export function managedClaude(env = process.env, home = homedir(), platform = process.platform, arch = process.arch) {
  const root = join(env.TAKT_CONFIG_DIR || join(home, ".takt"), "claude-sdk", "sdk", "node_modules", "@anthropic-ai");
  const binary = platform === "win32" ? "claude.exe" : "claude";
  const packages = [`claude-agent-sdk-${platform}-${arch}`, ...(platform === "linux" ? [`claude-agent-sdk-${platform}-${arch}-musl`] : [])];
  return packages.map((name) => join(root, name, binary)).find((path) => existsSync(path)) ?? null;
}

/** The Claude Code to run: the one TAKT was set to before (state.executable), TAKT's managed one, or `claude`. */
export function claudeExecutable(state, env = process.env, home = homedir()) {
  if (typeof state?.executable === "string" && state.executable !== "" && existsSync(state.executable)) return state.executable;
  const managed = managedClaude(env, home);
  if (managed) return managed;
  if (typeof state?.managedCli === "string" && state.managedCli !== "" && existsSync(state.managedCli)) return state.managedCli;
  return "claude";
}

/** The session id of `--resume <id>` (or `--resume=<id>`), when it is a plain id. */
export function resumedSession(args) {
  const at = args.indexOf("--resume");
  const id = at >= 0 ? args[at + 1] : args.find((arg) => arg.startsWith("--resume="))?.slice("--resume=".length);
  return typeof id === "string" && /^[\w-]+$/.test(id) ? id : null;
}

/** The newest copy of a conversation among the accounts: { directory, slug, mtimeMs }, or null. */
export function newestSession(id, directories) {
  let best = null;
  for (const directory of directories) {
    const projects = join(directory, "projects");
    let slugs;
    try {
      slugs = readdirSync(projects, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    } catch {
      continue;
    }
    for (const slug of slugs) {
      let stats;
      try {
        stats = statSync(join(projects, slug.name, `${id}.jsonl`));
      } catch {
        continue;
      }
      if (!best || stats.mtimeMs > best.mtimeMs) best = { directory, slug: slug.name, mtimeMs: stats.mtimeMs };
    }
  }
  return best;
}

/**
 * Before Claude Code resumes a conversation, bring its newest copy into the
 * account that runs it. Returns { from, slug } when it copied one.
 */
export function carrySession(args, target, directories, platform = process.platform) {
  const id = resumedSession(args);
  if (!id) return null;
  const all = [target, ...directories.filter((directory) => !samePath(directory, target, platform))];
  const best = newestSession(id, all);
  if (!best || samePath(best.directory, target, platform)) return null;
  const from = join(best.directory, "projects", best.slug);
  const into = join(target, "projects", best.slug);
  mkdirSync(into, { recursive: true });
  cpSync(join(from, `${id}.jsonl`), join(into, `${id}.jsonl`));
  // Claude Code keeps a conversation's large tool results and subagents in a folder named after it.
  if (existsSync(join(from, id))) cpSync(join(from, id), join(into, id), { recursive: true });
  return { from: best.directory, slug: best.slug };
}

function main() {
  const state = readState(join(dirname(fileURLToPath(import.meta.url)), "state.json"));
  const args = process.argv.slice(2);
  if (state && "configDir" in state) {
    try {
      const directories = (Array.isArray(state.directories) ? state.directories : []).filter((directory) => typeof directory === "string" && directory !== "");
      carrySession(args, claudeDirectory(state.configDir), directories);
    } catch (error) {
      process.stderr.write(`takt-acp-t3 claude launcher: could not copy the conversation: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
  const executable = claudeExecutable(state);
  const [command, commandArgs] = isScript(executable) ? [process.execPath, [executable, ...args]] : [executable, args];
  const child = spawn(command, commandArgs, { stdio: "inherit", env: launchEnv(process.env, state), windowsHide: true });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => {
      if (child.exitCode === null) child.kill(signal);
    });
  }
  child.on("error", (error) => {
    process.stderr.write(`takt-acp-t3 claude launcher: cannot start ${executable}: ${error.message}\n`);
    process.exit(127);
  });
  child.on("exit", (code, signal) => {
    if (signal && process.platform !== "win32") {
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 1);
  });
}

if (process.argv[1] && samePath(process.argv[1], fileURLToPath(import.meta.url))) main();
