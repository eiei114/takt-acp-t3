// The real models the director / manager chats can run, offered as the "model"
// option the client picks from (T3 Code).
//
// A choice is one value: "default" (runtime.yaml's assistant setting),
// "<provider>" (the provider with its own default model), or
// "<provider>:<model>". Provider names have no ":", so a model may.
//
// Plain JavaScript with Node built-ins only.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Claude Code's model aliases: they follow the newest model of each family. */
export const CLAUDE_MODELS = [
  { model: "opus", name: "Opus" },
  { model: "sonnet", name: "Sonnet" },
  { model: "haiku", name: "Haiku" },
];

export const DEFAULT_CHOICE = "default";

export function encodeChoice(provider, model) {
  if (!provider || provider === DEFAULT_CHOICE) return DEFAULT_CHOICE;
  return model ? `${provider}:${model}` : provider;
}

/** { provider, model } for a choice value; provider is "default" for runtime.yaml's setting. Null when empty. */
export function decodeChoice(value) {
  if (typeof value !== "string" || value.trim() === "") return null;
  const text = value.trim();
  if (text === DEFAULT_CHOICE) return { provider: DEFAULT_CHOICE, model: null };
  const colon = text.indexOf(":");
  if (colon < 0) return { provider: text, model: null };
  const provider = text.slice(0, colon);
  const model = text.slice(colon + 1).trim();
  return provider === "" ? null : { provider, model: model === "" ? null : model };
}

/** Codex's own model list (~/.codex/models_cache.json, written by the Codex CLI): the listed models with their efforts. */
export function codexModels(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  const models = Array.isArray(data) ? data : Array.isArray(data?.models) ? data.models : [];
  const seen = new Set();
  const out = [];
  for (const entry of models) {
    const model = typeof entry?.slug === "string" ? entry.slug.trim() : "";
    if (model === "" || seen.has(model)) continue;
    if (entry.visibility !== undefined && entry.visibility !== "list") continue;
    seen.add(model);
    const levels = Array.isArray(entry.supported_reasoning_levels)
      ? entry.supported_reasoning_levels.map((level) => (typeof level === "string" ? level : level?.effort)).filter((level) => typeof level === "string" && level !== "")
      : null;
    out.push({ model, name: typeof entry.display_name === "string" && entry.display_name.trim() !== "" ? entry.display_name.trim() : model, ...(levels && levels.length > 0 ? { efforts: levels } : {}) });
  }
  return out;
}

export function codexCacheFile(env = process.env) {
  return join(env.CODEX_HOME || join(homedir(), ".codex"), "models_cache.json");
}

export function readCodexModels(env = process.env) {
  try {
    return codexModels(readFileSync(codexCacheFile(env), "utf8"));
  } catch {
    return [];
  }
}

/** `opencode models` output: one "provider/model" per line. */
export function opencodeModels(stdout) {
  const seen = new Set();
  const out = [];
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    const model = line.trim();
    if (!/^[\w.-]+\/\S+$/.test(model) || seen.has(model)) continue;
    seen.add(model);
    out.push({ model, name: model });
  }
  return out;
}

/**
 * The efforts to offer for a model: the provider's values TAKT takes, narrowed
 * to the ones the model lists (when it lists any of them).
 */
export function effortValues(spec, modelEfforts) {
  if (!spec) return [];
  if (!Array.isArray(modelEfforts) || modelEfforts.length === 0) return [...spec.values];
  const narrowed = spec.values.filter((value) => modelEfforts.includes(value));
  return narrowed.length > 0 ? narrowed : [...spec.values];
}
