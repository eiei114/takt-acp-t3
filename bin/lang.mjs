// The display language of the agents: TAKT_ACP_T3_LANG ("ja" / "en"), else
// <TAKT_ACP_T3_HOME or ~/.takt-acp-t3>/lang.json ({"lang":"ja"|"en"}), else the
// locale. The file is re-read every few seconds so a change applies without
// restarting the agent. Never writes to stdout.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const RECHECK_MS = 3000;
let cached = null;
let checkedAt = 0;

function readSaved() {
  const forced = process.env.TAKT_ACP_T3_LANG;
  if (forced === "ja" || forced === "en") return forced;
  try {
    const file = join(process.env.TAKT_ACP_T3_HOME || join(homedir(), ".takt-acp-t3"), "lang.json");
    const lang = JSON.parse(readFileSync(file, "utf8"))?.lang;
    return lang === "ja" || lang === "en" ? lang : null;
  } catch {
    return null;
  }
}

/** "ja" / "en" from LC_ALL, LC_MESSAGES, LANG; null when none is set. */
function localeLang() {
  const value = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG;
  if (!value) return null;
  return value.toLowerCase().startsWith("ja") ? "ja" : "en";
}

/** The language to show now: saved choice, else locale, else `fallback` (default "en"). */
export function currentLang(fallback = "en") {
  const now = Date.now();
  if (now - checkedAt > RECHECK_MS) {
    cached = readSaved();
    checkedAt = now;
  }
  return cached ?? localeLang() ?? fallback;
}

/** tr(ja, en): the string in the current language. */
export function tr(ja, en) {
  return currentLang() === "ja" ? ja : en;
}
