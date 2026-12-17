// The Claude Code account TAKT's Claude provider runs on.
//
// TAKT has no account setting: Claude Code reads the account from
// CLAUDE_CONFIG_DIR (or ~/.claude when it is unset) in the daemon's
// environment. To choose one from T3 Code, TAKT's `claude_cli_path`
// (~/.takt/config.yaml) points at a launcher (lib/claude-launcher.mjs, copied
// to <home>/claude-account/claude.mjs) that sets CLAUDE_CONFIG_DIR from its
// state.json and runs the real Claude Code. Choosing "TAKT's default" puts
// back the claude_cli_path that was there before.
//
// The setting is TAKT-wide: everything TAKT runs on its Claude provider
// (claude / claude-sdk) uses the account.
//
// Accounts come from:
//   <home>/claude-accounts.json   [{ "name": "...", "configDir": "..." }] (configDir "" or null: Claude Code's default)
//   ~/.claude-accounts/<name>/    one CLAUDE_CONFIG_DIR per folder
//   T3 Code's Claude instances    ~/.t3/userdata/settings.json (claudeAgent, homePath)
//   Claude Code's default         ~/.claude.json
// Each must be signed in (oauthAccount in its .claude.json); the same account found twice is listed once.
//
// Plain JavaScript with Node built-ins only: the chat agents pass TAKT's own
// `yaml` module in.
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ACCOUNT_KEEP = "default";
export const CLAUDE_DEFAULT_ID = "claude-code";
export const CLAUDE_PROVIDERS = new Set(["claude", "claude-sdk"]);
export const LAUNCHER_SOURCE = join(dirname(fileURLToPath(import.meta.url)), "claude-launcher.mjs");
const CONFIG_KEY = "claude_cli_path";

const normalize = (path, platform = process.platform) => (platform === "win32" ? resolve(path).toLowerCase() : resolve(path));
const samePath = (left, right, platform = process.platform) => typeof left === "string" && typeof right === "string" && normalize(left, platform) === normalize(right, platform);
const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};
const timestamp = () => new Date().toISOString().replace(/[:.]/g, "-");

/** The launcher copy and its state, under this package's home (~/.takt-acp-t3). */
export function claudeAccountFiles(home) {
  const directory = join(home, "claude-account");
  return { directory, launcher: join(directory, "claude.mjs"), state: join(directory, "state.json"), accounts: join(home, "claude-accounts.json") };
}

/** The signed-in account of a Claude Code config directory (null: Claude Code's default), or null. */
export function accountIdentity(configDir, home = homedir()) {
  const file = configDir ? join(configDir, ".claude.json") : join(home, ".claude.json");
  const account = readJson(file)?.oauthAccount;
  const email = typeof account?.emailAddress === "string" ? account.emailAddress : null;
  if (!email) return null;
  return { email, organization: typeof account.organizationName === "string" ? account.organizationName : null };
}

export function accountId(configDir, platform = process.platform) {
  if (!configDir) return CLAUDE_DEFAULT_ID;
  return `dir-${createHash("sha256").update(normalize(configDir, platform)).digest("hex").slice(0, 12)}`;
}

/** Candidate config directories with their names, in the order they are preferred. */
function candidates({ home, t3Settings, accountsFile }) {
  const found = [];
  const extra = readJson(accountsFile);
  for (const entry of Array.isArray(extra) ? extra : []) {
    if (!entry || typeof entry !== "object") continue;
    const configDir = typeof entry.configDir === "string" && entry.configDir.trim() !== "" ? resolve(entry.configDir.trim().replace(/^~(?=$|[\\/])/, home)) : null;
    found.push({ configDir, name: typeof entry.name === "string" && entry.name.trim() !== "" ? entry.name.trim() : null, named: true });
  }
  const accountsRoot = join(home, ".claude-accounts");
  try {
    for (const entry of readdirSync(accountsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      found.push({ configDir: join(accountsRoot, entry.name), name: entry.name, named: false });
    }
  } catch {
    // No ~/.claude-accounts.
  }
  const instances = readJson(t3Settings)?.providerInstances;
  for (const instance of Object.values(instances && typeof instances === "object" ? instances : {})) {
    if (instance?.driver !== "claudeAgent" || instance.enabled === false) continue;
    const homePath = typeof instance.config?.homePath === "string" ? instance.config.homePath.trim() : "";
    found.push({ configDir: homePath === "" ? null : resolve(homePath), name: typeof instance.displayName === "string" ? instance.displayName : null, named: true });
  }
  found.push({ configDir: null, name: null, named: false });
  return found;
}

/**
 * The signed-in Claude Code accounts: [{ id, label, email, organization, configDir, directory }].
 * configDir null is Claude Code's default (~/.claude); `directory` is where its files are.
 */
export function discoverClaudeAccounts({ home = homedir(), t3Settings = join(home, ".t3", "userdata", "settings.json"), accountsFile = null } = {}) {
  const byEmail = new Map();
  const accounts = [];
  for (const candidate of candidates({ home, t3Settings, accountsFile })) {
    if (candidate.configDir && !existsSync(candidate.configDir)) continue;
    const identity = accountIdentity(candidate.configDir, home);
    if (!identity) continue;
    const key = identity.email.toLowerCase();
    const known = byEmail.get(key);
    if (known) {
      // The same account in another folder: keep the first folder, take a given name if it has none.
      if (candidate.named && candidate.name && !known.named) Object.assign(known, { name: candidate.name, named: true });
      continue;
    }
    const account = { ...identity, configDir: candidate.configDir, name: candidate.name, named: candidate.named };
    byEmail.set(key, account);
    accounts.push(account);
  }
  return accounts.map(({ email, organization, configDir, name }) => ({
    id: accountId(configDir),
    label: name ? `${name} · ${email}` : email,
    email,
    organization,
    configDir,
    directory: configDir ?? join(home, ".claude"),
  }));
}

function readConfig(yaml, file) {
  const source = existsSync(file) ? readFileSync(file, "utf8") : "";
  const document = yaml.parseDocument(source);
  if (document.errors?.length) throw new Error(`${file}: ${document.errors[0].message}`);
  if (document.contents === null || document.contents === undefined) document.contents = document.createNode({});
  if (!yaml.isMap(document.contents)) throw new Error(`${file} must be a YAML object`);
  return document;
}

function writeAtomically(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
}

/** The account TAKT uses now: { id, label } (ACCOUNT_KEEP when TAKT runs Claude Code its own way). */
export function currentClaudeAccount({ yaml, configFile, files, accounts }) {
  let cliPath;
  try {
    cliPath = readConfig(yaml, configFile).get(CONFIG_KEY);
  } catch {
    return { id: ACCOUNT_KEEP, label: null };
  }
  if (!samePath(cliPath, files.launcher)) return { id: ACCOUNT_KEEP, label: null };
  const state = readJson(files.state);
  if (!state || !("configDir" in state)) return { id: ACCOUNT_KEEP, label: null };
  const known = accounts.find((account) => (account.configDir === null ? !state.configDir : samePath(account.configDir, state.configDir)));
  if (known) return { id: known.id, label: known.label };
  return { id: accountId(state.configDir || null), label: typeof state.label === "string" ? state.label : (state.configDir ?? "Claude Code") };
}

/**
 * Make TAKT's Claude provider use `account` (null: TAKT's default).
 *
 *   yaml        TAKT's `yaml` module (parseDocument, isMap)
 *   configFile  TAKT's global config.yaml
 *   files       claudeAccountFiles(home)
 *   accounts    discoverClaudeAccounts() (their folders are searched for a resumed conversation)
 *   managedCli  TAKT's managed Claude Code, a fallback for the launcher
 *   verify      throws when TAKT cannot use the new config.yaml; the old one is put back
 *
 * @returns {Promise<{ file: string, backup: string | null, changedConfig: boolean }>}
 */
export async function chooseClaudeAccount({ account, accounts, yaml, configFile, files, launcherSource = LAUNCHER_SOURCE, managedCli = null, verify = async () => {} }) {
  const document = readConfig(yaml, configFile);
  const current = document.get(CONFIG_KEY);
  const usesLauncher = samePath(current, files.launcher);
  const state = readJson(files.state) ?? {};
  let next;
  if (account === null) {
    const previous = typeof state.previousCliPath === "string" && state.previousCliPath !== "" ? state.previousCliPath : null;
    if (usesLauncher) {
      if (previous) document.set(CONFIG_KEY, previous);
      else document.delete(CONFIG_KEY);
    }
    next = null;
  } else {
    const own = typeof current === "string" && current !== "" ? current : null;
    const previousCliPath = usesLauncher ? (state.previousCliPath ?? null) : own;
    mkdirSync(files.directory, { recursive: true });
    copyFileSync(launcherSource, files.launcher);
    next = {
      account: account.id,
      label: account.label,
      configDir: account.configDir,
      directories: [...new Set(accounts.map((entry) => entry.directory))],
      // The Claude Code TAKT was set to before this package; the launcher runs it.
      previousCliPath,
      executable: previousCliPath,
      managedCli,
      chosenAt: new Date().toISOString(),
    };
    if (!usesLauncher) {
      const pair = document.createPair(CONFIG_KEY, files.launcher);
      pair.key.spaceBefore = true;
      pair.key.commentBefore = " Claude Code account chosen in T3 Code (takt-acp-t3). The launcher sets CLAUDE_CONFIG_DIR\n from its state.json and runs Claude Code. Choose \"TAKT's default\" there to put the previous value back.";
      if (document.has(CONFIG_KEY)) document.set(CONFIG_KEY, files.launcher);
      else document.contents.items.push(pair);
    }
  }
  const changedConfig = account === null ? usesLauncher : !usesLauncher;
  let backup = null;
  if (changedConfig) {
    if (existsSync(configFile)) {
      backup = `${configFile}.bak.${timestamp()}`;
      copyFileSync(configFile, backup);
    }
    const text = document.toString({ lineWidth: 0 });
    writeAtomically(configFile, text.endsWith("\n") ? text : `${text}\n`);
  }
  const previousState = existsSync(files.state) ? readFileSync(files.state, "utf8") : null;
  if (next) writeAtomically(files.state, `${JSON.stringify(next, null, 1)}\n`);
  else if (existsSync(files.state)) unlinkSync(files.state);
  try {
    await verify();
  } catch (error) {
    if (backup) copyFileSync(backup, configFile);
    else if (changedConfig && existsSync(configFile)) unlinkSync(configFile);
    if (previousState !== null) writeAtomically(files.state, previousState);
    else if (existsSync(files.state)) unlinkSync(files.state);
    throw error;
  }
  return { file: configFile, backup, changedConfig };
}
