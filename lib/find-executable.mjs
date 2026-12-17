// Cross-platform executable and TAKT-package lookup, without a shell.
//
// `command -v <name>` needs /bin/sh, which Windows does not have. Every lookup
// that used it goes through here instead:
//
// - findExecutable(name): PATH search in Node, with PATHEXT on Windows.
// - findTaktPackage(marker): the TAKT package directory behind a `takt` /
//   `takt-acp` command. TAKT_ROOT wins; otherwise the wrapper on PATH is
//   resolved and walked up to the package root, which also covers the npm
//   global layout on Windows (%APPDATA%\npm\takt.cmd → %APPDATA%\npm\node_modules\takt)
//   and mise shims (resolved with `mise which`).
//
// Imported by bin/* (plain ESM, shipped as is), so it stays dependency-free ESM
// with JSDoc types.
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, extname, join } from "node:path";

const WINDOWS = process.platform === "win32";
const MISE_SHIM = /[\\/]mise[\\/]shims[\\/]/i;

/** @param {NodeJS.ProcessEnv} env */
function pathValue(env) {
  return env.PATH ?? env.Path ?? env.path ?? "";
}

/** @param {NodeJS.ProcessEnv} env */
function pathDirs(env) {
  return pathValue(env)
    .split(delimiter)
    .map((dir) => dir.trim())
    .filter((dir) => dir !== "");
}

/** Extensions Windows would run, PATHEXT first; npm's .ps1 shims are added. */
function windowsExtensions(env) {
  const extensions = [];
  for (const raw of (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";")) {
    const extension = raw.trim().toLowerCase();
    if (extension !== "" && !extensions.includes(extension)) extensions.push(extension);
  }
  for (const extension of [".exe", ".cmd", ".bat", ".com", ".ps1"]) {
    if (!extensions.includes(extension)) extensions.push(extension);
  }
  return extensions;
}

/** File names to try for a command: on Windows, npm installs .cmd/.ps1 shims. */
function executableNames(name, env) {
  if (!WINDOWS || extname(name) !== "") return [name];
  return [name, ...windowsExtensions(env).map((extension) => name + extension)];
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** A file the OS would run: a Windows executable extension, or the exec bit elsewhere. */
function isRunnable(path, env) {
  if (!isFile(path)) return false;
  if (WINDOWS) return windowsExtensions(env).includes(extname(path).toLowerCase());
  try {
    return (statSync(path).mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function realPath(path) {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Every match of `name` on PATH, in PATH order (a shell would stop at the first). */
export function findExecutables(name, env = process.env) {
  if (typeof name !== "string" || name === "") return [];
  const names = executableNames(name, env);
  const found = [];
  for (const dir of pathDirs(env)) {
    for (const candidate of names) {
      const file = join(dir, candidate);
      if (isRunnable(file, env)) {
        found.push(file);
        break;
      }
    }
  }
  return found;
}

/** The first match of `name` on PATH, the way a shell would resolve it, or null. */
export function findExecutable(name, env = process.env) {
  return findExecutables(name, env)[0] ?? null;
}

/** A mise shim is a launcher, not the tool: it does not sit inside the package. */
export function isMiseShim(path) {
  return MISE_SHIM.test(path);
}

/** `mise which <name>`: where the shim would launch the tool from. */
function miseWhich(name, env) {
  const mise = findExecutable("mise", env);
  if (!mise) return null;
  try {
    const output = execFileSync(mise, ["which", name], {
      encoding: "utf8",
      env,
      timeout: 15_000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const first = output.split(/\r?\n/)[0]?.trim() ?? "";
    return first === "" ? null : first;
  } catch {
    return null;
  }
}

/** TAKT_ROOT, when it is set to a directory that exists. */
function taktRootFromEnv(env) {
  const raw = (env.TAKT_ROOT ?? "").trim();
  if (raw === "") return null;
  const resolved = realPath(raw);
  return resolved !== null && isDirectory(resolved) ? resolved : null;
}

function isPackageRoot(dir, marker) {
  return existsSync(join(dir, "package.json")) && existsSync(join(dir, marker));
}

/**
 * Walk up from an entry file to the package that owns it.
 *
 * At each directory this checks the directory itself (a path inside the
 * package) and then <dir>/node_modules/<package> — the npm global layout, where
 * the .cmd/.ps1 shim sits in the bin directory and the package next to it.
 *
 * @param {string} entry a file inside (or next to) the package
 * @param {string} marker the file that must exist below the package root
 * @param {string[]} packages package names to look for next to a bin directory
 */
function packageRootFrom(entry, marker, packages) {
  let dir = dirname(realPath(entry) ?? entry);
  for (;;) {
    if (isPackageRoot(dir, marker)) return dir;
    for (const name of packages) {
      const candidate = join(dir, "node_modules", name);
      if (isPackageRoot(candidate, marker)) return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * The installed TAKT package directory, or null.
 *
 * TAKT_ROOT first, then the command on PATH: the entry is resolved to its real
 * path and walked up to the package root. A mise shim is resolved with
 * `mise which` first, because the shim itself is not inside the package.
 * Either way the result is a real path, so TAKT's dependencies resolve from it.
 *
 * @param {string} marker a path below the package root that must exist,
 *   such as "dist" or "dist/app/acp/agent.js"
 * @param {{ command?: string, env?: NodeJS.ProcessEnv }} [options]
 */
export function findTaktPackage(marker = "dist", options = {}) {
  const { command = "takt", env = process.env } = options;
  const explicit = taktRootFromEnv(env);
  if (explicit !== null) return explicit;
  for (const hit of findExecutables(command, env)) {
    const entries = isMiseShim(hit) ? [miseWhich(command, env)].filter((entry) => entry !== null) : [hit];
    for (const entry of entries) {
      const root = packageRootFrom(entry, marker, ["takt"]);
      // The real path, as for TAKT_ROOT: mise links node_modules/takt to the
      // folder its dependencies sit next to, and Node resolves them from there.
      if (root !== null) return realPath(root) ?? root;
    }
  }
  return null;
}

/**
 * A file of one of TAKT's dependencies, found the way Node resolves it from
 * TAKT: <taktRoot>/node_modules (npm), or a node_modules folder above TAKT,
 * where pnpm-style installs (aube, so mise's npm backend) put the dependencies
 * next to the package. Falls back to the npm location, so a missing
 * dependency still fails with that path.
 *
 * @param {string} taktRoot the TAKT package directory
 * @param {string} packageName such as "@agentclientprotocol/sdk"
 * @param {string} file a path inside that package, such as "dist/acp.js"
 */
export function taktDependencyFile(taktRoot, packageName, file) {
  const root = realPath(taktRoot) ?? taktRoot;
  let folders = [];
  try {
    folders = createRequire(join(root, "package.json")).resolve.paths(packageName) ?? [];
  } catch {
    folders = [];
  }
  for (const folder of folders) {
    const candidate = join(folder, packageName, file);
    if (existsSync(candidate)) return candidate;
  }
  return join(root, "node_modules", packageName, file);
}
