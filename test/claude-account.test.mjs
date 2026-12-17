// Choosing the Claude Code account TAKT runs on (lib/claude-account.mjs) and
// the launcher TAKT's claude_cli_path points at (lib/claude-launcher.mjs), on
// temporary home and TAKT directories.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as yaml from "yaml";
import { ACCOUNT_KEEP, CLAUDE_DEFAULT_ID, chooseClaudeAccount, claudeAccountFiles, currentClaudeAccount, discoverClaudeAccounts } from "../lib/claude-account.mjs";
import { carrySession, claudeDirectory, launchEnv, resumedSession } from "../lib/claude-launcher.mjs";

const signIn = (file, email, organizationName = null) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify({ oauthAccount: { emailAddress: email, ...(organizationName ? { organizationName } : {}) } }));
};

function setup() {
  const home = mkdtempSync(join(tmpdir(), "takt-acp-t3-account-"));
  signIn(join(home, ".claude.json"), "me@example.com", "personal");
  const second = join(home, ".claude-accounts", "second");
  signIn(join(second, ".claude.json"), "work@example.com", "work org");
  mkdirSync(join(home, ".claude-accounts", ".labels"), { recursive: true });
  // T3 Code's instances: the default one, and the work account in another folder.
  const t3Work = join(home, ".ccw", "work");
  signIn(join(t3Work, ".claude.json"), "work@example.com");
  const t3Settings = join(home, ".t3", "userdata", "settings.json");
  mkdirSync(join(t3Settings, ".."), { recursive: true });
  writeFileSync(
    t3Settings,
    JSON.stringify({
      providerInstances: {
        claudeAgent: { driver: "claudeAgent", displayName: "Claude (default)", config: { homePath: "" } },
        claudeAgentAccount2: { driver: "claudeAgent", displayName: "Claude (work)", config: { homePath: t3Work } },
        codex: { driver: "codex", config: {} },
      },
    }),
  );
  // A folder nobody signed in to is not listed.
  mkdirSync(join(home, ".claude-accounts", "empty"), { recursive: true });
  const takt = join(home, ".takt");
  mkdirSync(takt, { recursive: true });
  const configFile = join(takt, "config.yaml");
  writeFileSync(configFile, "# hand-written\nlogging:\n  trace: true # keep me\n");
  const files = claudeAccountFiles(join(home, ".takt-acp-t3"));
  return { home, second, t3Work, t3Settings, configFile, files };
}

test("discovery lists each signed-in account once, named by T3 Code, in the folder found first", () => {
  const { home, second, t3Settings, files } = setup();
  const accounts = discoverClaudeAccounts({ home, t3Settings, accountsFile: files.accounts });
  assert.deepEqual(
    accounts.map(({ id, label, configDir, directory }) => ({ id, label, configDir, directory })),
    [
      { id: accounts[0].id, label: "Claude (work) · work@example.com", configDir: second, directory: second },
      { id: CLAUDE_DEFAULT_ID, label: "Claude (default) · me@example.com", configDir: null, directory: join(home, ".claude") },
    ],
  );
  assert.equal(accounts[0].organization, "work org");
});

test("claude-accounts.json comes first", () => {
  const { home, t3Settings, files } = setup();
  const extra = join(home, "elsewhere");
  signIn(join(extra, ".claude.json"), "third@example.com");
  mkdirSync(join(files.accounts, ".."), { recursive: true });
  writeFileSync(files.accounts, JSON.stringify([{ name: "Third", configDir: extra }]));
  const accounts = discoverClaudeAccounts({ home, t3Settings, accountsFile: files.accounts });
  assert.equal(accounts[0].label, "Third · third@example.com");
  assert.equal(accounts.length, 3);
});

test("choosing an account points claude_cli_path at the launcher, keeps comments, and TAKT's default puts it back", async () => {
  const { home, second, t3Settings, configFile, files } = setup();
  const accounts = discoverClaudeAccounts({ home, t3Settings, accountsFile: files.accounts });
  const work = accounts.find((account) => account.configDir === second);
  assert.equal(currentClaudeAccount({ yaml, configFile, files, accounts }).id, ACCOUNT_KEEP);

  const result = await chooseClaudeAccount({ account: work, accounts, yaml, configFile, files, managedCli: "C:/managed/claude.exe" });
  assert.equal(result.changedConfig, true);
  const text = readFileSync(configFile, "utf8");
  assert.match(text, /# hand-written/);
  assert.match(text, /trace: true # keep me/);
  assert.equal(yaml.parse(text).claude_cli_path, files.launcher);
  assert.ok(existsSync(files.launcher));
  const state = JSON.parse(readFileSync(files.state, "utf8"));
  assert.equal(state.configDir, second);
  assert.equal(state.previousCliPath, null);
  assert.equal(state.managedCli, "C:/managed/claude.exe");
  assert.deepEqual(state.directories, [second, join(home, ".claude")]);
  assert.equal(currentClaudeAccount({ yaml, configFile, files, accounts }).id, work.id);

  // Another account only rewrites the state; config.yaml stays.
  const personal = accounts.find((account) => account.id === CLAUDE_DEFAULT_ID);
  const again = await chooseClaudeAccount({ account: personal, accounts, yaml, configFile, files });
  assert.equal(again.changedConfig, false);
  assert.equal(JSON.parse(readFileSync(files.state, "utf8")).configDir, null);
  assert.equal(currentClaudeAccount({ yaml, configFile, files, accounts }).id, CLAUDE_DEFAULT_ID);

  await chooseClaudeAccount({ account: null, accounts, yaml, configFile, files });
  assert.equal(yaml.parse(readFileSync(configFile, "utf8")).claude_cli_path, undefined);
  assert.match(readFileSync(configFile, "utf8"), /trace: true # keep me/);
  assert.equal(existsSync(files.state), false);
  assert.equal(currentClaudeAccount({ yaml, configFile, files, accounts }).id, ACCOUNT_KEEP);
});

test("a claude_cli_path set before is run by the launcher and put back after", async () => {
  const { home, t3Settings, configFile, files } = setup();
  writeFileSync(configFile, "claude_cli_path: /opt/claude/bin/claude\n");
  const accounts = discoverClaudeAccounts({ home, t3Settings, accountsFile: files.accounts });
  await chooseClaudeAccount({ account: accounts[0], accounts, yaml, configFile, files });
  const state = JSON.parse(readFileSync(files.state, "utf8"));
  assert.equal(state.executable, "/opt/claude/bin/claude");
  assert.equal(yaml.parse(readFileSync(configFile, "utf8")).claude_cli_path, files.launcher);
  await chooseClaudeAccount({ account: null, accounts, yaml, configFile, files });
  assert.equal(yaml.parse(readFileSync(configFile, "utf8")).claude_cli_path, "/opt/claude/bin/claude");
});

test("a config TAKT refuses is put back", async () => {
  const { home, t3Settings, configFile, files } = setup();
  const before = readFileSync(configFile, "utf8");
  const accounts = discoverClaudeAccounts({ home, t3Settings, accountsFile: files.accounts });
  await assert.rejects(
    chooseClaudeAccount({ account: accounts[0], accounts, yaml, configFile, files, verify: async () => { throw new Error("refused"); } }),
    /refused/,
  );
  assert.equal(readFileSync(configFile, "utf8"), before);
  assert.equal(existsSync(files.state), false);
});

test("the launcher environment follows the chosen account", () => {
  const env = { PATH: "x", CLAUDE_CONFIG_DIR: "/daemon", CLAUDE_SECURESTORAGE_CONFIG_DIR: "/daemon" };
  assert.deepEqual(launchEnv(env, { configDir: "/work" }, "win32"), { PATH: "x", CLAUDE_CONFIG_DIR: "/work", CLAUDE_SECURESTORAGE_CONFIG_DIR: "/work" });
  assert.deepEqual(launchEnv(env, { configDir: null }, "win32"), { PATH: "x" });
  assert.deepEqual(launchEnv(env, null, "win32"), env);
  assert.equal(claudeDirectory(null, "/home/me"), join("/home/me", ".claude"));
});

test("a resumed conversation is copied from the account that has its newest copy", () => {
  const root = mkdtempSync(join(tmpdir(), "takt-acp-t3-carry-"));
  const work = join(root, "work");
  const personal = join(root, "personal");
  const id = "86abdeae-778b-439b-958b-a968ee14e6a4";
  const slug = "C--repo";
  mkdirSync(join(work, "projects", slug, id, "tool-results"), { recursive: true });
  writeFileSync(join(work, "projects", slug, `${id}.jsonl`), "work\n");
  writeFileSync(join(work, "projects", slug, id, "tool-results", "a.txt"), "big\n");
  assert.equal(resumedSession(["--output-format", "stream-json", "--resume", id]), id);
  assert.equal(resumedSession(["--resume", "../x"]), null);

  assert.deepEqual(carrySession(["--resume", id], personal, [work, personal]), { from: work, slug });
  assert.equal(readFileSync(join(personal, "projects", slug, `${id}.jsonl`), "utf8"), "work\n");
  assert.ok(existsSync(join(personal, "projects", slug, id, "tool-results", "a.txt")));
  // Already the newest where it runs: nothing to copy.
  assert.equal(carrySession(["--resume", id], personal, [work, personal]), null);
  // Continued on the personal account, then back to work: the newer copy moves back.
  writeFileSync(join(personal, "projects", slug, `${id}.jsonl`), "work\npersonal\n");
  const old = new Date(Date.now() - 60_000);
  utimesSync(join(work, "projects", slug, `${id}.jsonl`), old, old);
  assert.deepEqual(carrySession(["--resume", id], work, [work, personal]), { from: personal, slug });
  assert.equal(readFileSync(join(work, "projects", slug, `${id}.jsonl`), "utf8"), "work\npersonal\n");
  assert.equal(carrySession(["--print"], work, [personal]), null);
});

test("the launcher runs Claude Code with the account's config directory and passes the exit code", () => {
  const { home, second, t3Settings, configFile, files } = setup();
  // A stand-in Claude Code (a script, run with node) that reports what it got.
  const fake = join(home, "fake-claude.mjs");
  writeFileSync(fake, "process.stdout.write(JSON.stringify({ dir: process.env.CLAUDE_CONFIG_DIR ?? null, args: process.argv.slice(2) })); process.exit(3);\n");
  writeFileSync(configFile, `claude_cli_path: ${JSON.stringify(fake)}\n`);
  const accounts = discoverClaudeAccounts({ home, t3Settings, accountsFile: files.accounts });
  return chooseClaudeAccount({ account: accounts.find((account) => account.configDir === second), accounts, yaml, configFile, files }).then(() => {
    const run = spawnSync(process.execPath, [files.launcher, "--print", "hi"], { encoding: "utf8", env: { ...process.env, CLAUDE_CONFIG_DIR: "/daemon" } });
    assert.equal(run.status, 3, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), { dir: second, args: ["--print", "hi"] });
  });
});
