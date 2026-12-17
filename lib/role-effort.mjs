// Reasoning effort of TAKT's director and manager conversations.
//
// TAKT runs both on its "assistant" internal agent
// (runtime.yaml provider.targets.internal_agents.assistant), resolved from
// different directories:
//
//   director  TAKT's own directory (~/.takt): ~/.takt/.takt/runtime.yaml is a
//             layer only it reads, on top of ~/.takt/runtime.yaml
//   manager   its repository: ~/.takt/runtime.yaml, unless the repository has
//             a .takt/runtime.yaml of its own. TAKT has no manager-only seat, so
//             the manager's setting is the global assistant seat, which `takt`'s
//             conversation mode also uses.
//
// The effort lives in a profile of this package's own (t3-director /
// t3-manager) that the role's assistant target points at. The profile
// carries the provider and model the role runs with: TAKT drops a profile's
// options (the effort among them) when the conversation overrides its
// provider, so the chats only send an override for a provider runtime.yaml
// does not already give (see `chatOverride`).
//
// Plain JavaScript with Node built-ins only: the chat agents pass TAKT's own
// `yaml` module in.
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const CLAUDE = ["low", "medium", "high", "xhigh", "max"];

/** The flat runtime.yaml option that holds each provider's effort, and the values TAKT takes. */
export const EFFORT_SPECS = {
  pi: { key: "thinking_level", values: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] },
  codex: { key: "reasoning_effort", values: ["none", "minimal", "low", "medium", "high", "xhigh"] },
  claude: { key: "effort", values: CLAUDE },
  "claude-sdk": { key: "effort", values: CLAUDE },
  "claude-headless": { key: "effort", values: CLAUDE },
  copilot: { key: "effort", values: ["low", "medium", "high"] },
  kiro: { key: "effort", values: CLAUDE },
  "deepseek-harness": { key: "reasoning_effort", values: ["off", "low", "high", "max"] },
};

/** Every flat key that holds an effort, for any provider. */
const EFFORT_KEYS = new Set(Object.values(EFFORT_SPECS).map((spec) => spec.key));

export function effortSpec(provider) {
  return (provider && EFFORT_SPECS[provider]) || null;
}

export const ROLES = ["director", "manager"];
export const ROLE_PROFILE = { director: "t3-director", manager: "t3-manager" };

/** TAKT's global directory, as `takt` resolves it (TAKT_CONFIG_DIR, else ~/.takt). */
export function taktConfigDirectory(env = process.env) {
  return env.TAKT_CONFIG_DIR || join(homedir(), ".takt");
}

/** The runtime.yaml the role's effort is written to. */
export function roleLayerFile(role, configDirectory) {
  return role === "director" ? join(configDirectory, ".takt", "runtime.yaml") : join(configDirectory, "runtime.yaml");
}

/** This package's own record of the assistant targets it replaced (to put them back). */
export function roleStateFile(env = process.env) {
  return join(env.TAKT_ACP_T3_HOME || join(homedir(), ".takt-acp-t3"), "role-effort.json");
}

/**
 * The override a director / manager chat sends with its attachment. A provider
 * that runtime.yaml already gives the role is not sent (TAKT would drop that
 * profile's options); a different model for it still is (a model-only
 * override keeps them).
 */
export function chatOverride(choice, runtime) {
  if (!choice || !choice.provider) return undefined;
  if (runtime && runtime.provider === choice.provider) {
    return choice.model && choice.model !== runtime.model ? { model: choice.model } : undefined;
  }
  return choice.model ? { provider: choice.provider, model: choice.model } : { provider: choice.provider };
}

/** The effort in TAKT's resolved (nested) provider options: claude.effort, codex.reasoningEffort, pi.thinkingLevel… */
export function effortOfResolved(providerOptions) {
  if (!providerOptions || typeof providerOptions !== "object") return null;
  for (const value of Object.values(providerOptions)) {
    if (!value || typeof value !== "object") continue;
    const effort = value.effort ?? value.reasoningEffort ?? value.thinkingLevel;
    if (typeof effort === "string" && effort !== "") return effort;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Reading runtime.yaml (plain objects)

const plain = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : {});

/** The provider section TAKT sees for the role: the director's layer over the global file (profiles per name, the rest whole). */
export function mergedProvider(global, layer) {
  const g = plain(plain(global).provider);
  const l = plain(plain(layer).provider);
  return {
    ...(l.defaults ?? g.defaults ? { defaults: l.defaults ?? g.defaults } : {}),
    profiles: { ...plain(g.profiles), ...plain(l.profiles) },
    ...(l.targets ?? g.targets ? { targets: l.targets ?? g.targets } : {}),
  };
}

/** The profile the assistant seat resolves to (its first stage for a ladder), or null for a pool / nothing. */
export function assistantProfileName(provider) {
  const section = plain(provider);
  const target = plain(plain(plain(section.targets).internal_agents).assistant);
  if (typeof target.profile === "string") return target.profile;
  if (Array.isArray(target.ladder)) return typeof target.ladder[0] === "string" ? target.ladder[0] : null;
  if (Object.keys(target).length > 0) return null;
  const defaults = plain(section.defaults);
  if (typeof defaults.profile === "string") return defaults.profile;
  if (Array.isArray(defaults.ladder)) return typeof defaults.ladder[0] === "string" ? defaults.ladder[0] : null;
  return null;
}

/** A profile with its `extends` chain applied (fields of the child win; options are replaced whole, as TAKT does). */
export function flattenProfile(profiles, name) {
  const chain = [];
  const seen = new Set();
  let current = name;
  while (typeof current === "string" && !seen.has(current)) {
    seen.add(current);
    const profile = plain(plain(profiles)[current]);
    if (Object.keys(profile).length === 0) break;
    chain.unshift(profile);
    current = profile.extends;
  }
  if (chain.length === 0) return null;
  const flat = Object.assign({}, ...chain);
  delete flat.extends;
  return flat;
}

/** What this package set for the role in its layer: { owned, provider, model, effort }. */
export function readRoleEffort(role, layer) {
  const name = ROLE_PROFILE[role];
  const provider = plain(plain(layer).provider);
  const profile = plain(plain(provider.profiles)[name]);
  const target = plain(plain(plain(provider.targets).internal_agents).assistant);
  const owned = Object.keys(profile).length > 0 && target.profile === name;
  const spec = effortSpec(profile.provider);
  const effort = owned && spec ? plain(profile.options)[spec.key] : undefined;
  return {
    owned,
    provider: owned && typeof profile.provider === "string" ? profile.provider : null,
    model: owned && typeof profile.model === "string" ? profile.model : null,
    effort: typeof effort === "string" ? effort : null,
  };
}

// ---------------------------------------------------------------------------
// Writing

/** A path's map node is empty: drop it, and its parents that become empty. */
function prune(yaml, document, path) {
  for (let depth = path.length; depth > 0; depth--) {
    const at = path.slice(0, depth);
    const node = document.getIn(at, true);
    if (node === undefined) continue;
    if (yaml.isMap(node) && node.items.length === 0) document.deleteIn(at);
    else break;
  }
}

/**
 * Plan the role's profile: the provider and model it runs with (the chat's
 * choice, else what its assistant seat resolves to now), that profile's
 * options, and the effort under the provider's key.
 */
export function planRoleProfile({ role, effort, merged, choice }) {
  const name = ROLE_PROFILE[role];
  const own = flattenProfile(merged.profiles, name);
  const ownActive = assistantProfileName(merged) === name;
  const baseName = assistantProfileName(merged);
  const base = ownActive ? own : baseName ? flattenProfile(merged.profiles, baseName) : null;
  const provider = choice?.provider || base?.provider;
  if (!provider) {
    throw new Error(
      baseName === null && Object.keys(plain(plain(plain(merged.targets).internal_agents).assistant)).length > 0
        ? "runtime.yaml の assistant が pool を使っているため、effort をここでは設定できません / runtime.yaml's assistant uses a pool, so its effort cannot be set here"
        : "runtime.yaml で assistant の provider が決まっていません / runtime.yaml does not give the assistant a provider",
    );
  }
  const spec = effortSpec(provider);
  if (!spec) throw new Error(`${provider} は effort を選べません / ${provider} has no effort setting`);
  if (!spec.values.includes(effort)) throw new Error(`${provider} の effort は ${spec.values.join(" / ")} のどれかです / ${provider} takes ${spec.values.join(" / ")}`);
  const same = base && base.provider === provider;
  const profile = same ? { ...base } : { provider };
  const model = choice?.model ?? (same ? base.model : undefined);
  if (model) profile.model = model;
  else delete profile.model;
  const options = { ...(same ? plain(base.options) : {}) };
  // Another provider's effort key would be meaningless here.
  for (const key of EFFORT_KEYS) if (key !== spec.key) delete options[key];
  options[spec.key] = effort;
  profile.options = options;
  profile.provider = provider;
  return { name, profile, spec };
}

function readState(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

function writeState(file, state) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, `${JSON.stringify(state, null, 1)}\n`);
  renameSync(`${file}.tmp`, file);
}

function timestamp() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/**
 * Set (`effort` a value) or clear (`effort` null) the role's effort in its
 * runtime.yaml, through a YAML document so comments and other sections stay.
 *
 *   yaml      the `yaml` package (parse, parseDocument, isMap)
 *   choice    { provider, model } the chat chose for the role, or null
 *   validate  async (text) => error string or null (TAKT's schema)
 *   verify    async () => void, after writing; throws when TAKT cannot resolve
 *             the role any more (the old file is put back)
 *
 * The previous file is kept as runtime.yaml.bak.<timestamp>.
 *
 * @param {{
 *   role: "director" | "manager",
 *   effort: string | null,
 *   configDirectory: string,
 *   yaml: any,
 *   choice?: { provider: string, model?: string | null } | null,
 *   validate: (text: string) => Promise<string | null>,
 *   verify: () => Promise<void>,
 *   stateFile?: string,
 * }} options
 * @returns {Promise<{ file: string, backup: string | null, removed: boolean, profile: Record<string, unknown> | null }>}
 */
export async function writeRoleEffort({ role, effort, configDirectory, yaml, choice = null, validate, verify, stateFile = roleStateFile() }) {
  if (!ROLE_PROFILE[role]) throw new Error(`unknown role ${role}`);
  const file = roleLayerFile(role, configDirectory);
  const globalFile = join(configDirectory, "runtime.yaml");
  const readText = (path) => (existsSync(path) ? readFileSync(path, "utf8") : "");
  const source = readText(file);
  const document = yaml.parseDocument(source.trim() === "" ? "version: 1\n" : source);
  if (document.errors.length > 0) throw new Error(`${file}: ${document.errors[0]?.message ?? "YAML error"}`);
  if (!document.has("version")) document.set("version", 1);
  const layer = plain(document.toJS());
  const global = role === "director" ? plain(yaml.parse(readText(globalFile)) ?? {}) : layer;
  const merged = role === "director" ? mergedProvider(global, layer) : mergedProvider(layer, {});
  const name = ROLE_PROFILE[role];
  const targetPath = ["provider", "targets", "internal_agents", "assistant"];
  const state = readState(stateFile);
  const roleState = plain(state[role]);
  let nextRoleState = roleState;
  let written = null;

  if (effort === null) {
    document.deleteIn(["provider", "profiles", name]);
    prune(yaml, document, ["provider", "profiles"]);
    const target = plain(plain(plain(plain(layer.provider).targets).internal_agents).assistant);
    if (target.profile === name) {
      const previous = roleState.previousTarget;
      if (previous && typeof previous === "object") document.setIn(targetPath, document.createNode(previous));
      else {
        document.deleteIn(targetPath);
        prune(yaml, document, targetPath.slice(0, -1));
      }
    }
    // The defaults the director's layer was given with the profile (see below).
    if (role === "director" && plain(plain(plain(layer.provider).defaults)).profile === name) document.deleteIn(["provider", "defaults"]);
    prune(yaml, document, ["provider"]);
    nextRoleState = {};
  } else {
    // The global layer must already run in runtime mode: a provider section
    // here would otherwise switch TAKT out of its config.yaml settings.
    if (!plain(plain(global).provider).defaults) {
      throw new Error(
        `${globalFile} に provider.defaults がありません（TAKT が config.yaml の provider を使っています）。設定タブで runtime.yaml に移行してから使ってください / ${globalFile} has no provider.defaults (TAKT uses config.yaml's provider); move to runtime.yaml in the Settings tab first`,
      );
    }
    const planned = planRoleProfile({ role, effort, merged, choice });
    document.setIn(["provider", "profiles", name], document.createNode(planned.profile));
    // TAKT requires provider.defaults in every runtime.yaml with a provider
    // section. In the director's layer it only decides what resolves from
    // TAKT's own directory, which is the director: its own profile.
    if (role === "director" && !plain(plain(layer.provider).defaults).profile && !plain(plain(layer.provider).defaults).ladder) {
      document.setIn(["provider", "defaults"], document.createNode({ profile: name }));
    }
    const current = plain(plain(plain(plain(layer.provider).targets).internal_agents).assistant);
    if (current.profile !== name) {
      nextRoleState = { previousTarget: Object.keys(current).length > 0 ? current : null };
      document.setIn(targetPath, document.createNode({ profile: name }));
    }
    written = planned.profile;
  }

  const onlyVersion = Object.keys(plain(document.toJS())).every((key) => key === "version");
  const text = document.toString({ lineWidth: 0 });
  if (!(role === "director" && onlyVersion && effort === null)) {
    const error = await validate(text);
    if (error) throw new Error(error);
  }
  let backup = null;
  if (existsSync(file)) {
    backup = `${file}.bak.${timestamp()}`;
    copyFileSync(file, backup);
  }
  mkdirSync(dirname(file), { recursive: true });
  // The director's layer holds only this package's setting: once cleared, the file goes.
  const removed = role === "director" && onlyVersion && effort === null;
  if (removed) {
    if (existsSync(file)) unlinkSync(file);
  } else {
    writeFileSync(file, text.endsWith("\n") ? text : `${text}\n`);
  }
  try {
    await verify();
  } catch (error) {
    if (backup) copyFileSync(backup, file);
    else if (existsSync(file)) unlinkSync(file);
    throw error;
  }
  writeState(stateFile, { ...state, [role]: nextRoleState });
  return { file, backup, removed, profile: written };
}
