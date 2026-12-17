// The director's / manager's effort as runtime.yaml profiles (lib/role-effort.mjs),
// on temporary TAKT directories: what is written, what is put back, and what
// is refused.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import * as yaml from "yaml";
import { findTaktPackage } from "../lib/find-executable.mjs";
import { chatOverride, effortOfResolved, readRoleEffort, roleLayerFile, writeRoleEffort } from "../lib/role-effort.mjs";

const GLOBAL = `version: 1
provider:
  defaults:
    profile: default
  profiles:
    default:
      provider: pi
      model: openai-codex/gpt-5.6-luna
      options:
        # TAKT reads provider options as a flat bag.
        thinking_level: max
        extensions:
          - npm:pi-subagents
`;

function setup(globalText = GLOBAL) {
  const root = mkdtempSync(join(tmpdir(), "takt-acp-t3-effort-"));
  const configDirectory = join(root, ".takt");
  mkdirSync(configDirectory, { recursive: true });
  if (globalText !== null) writeFileSync(join(configDirectory, "runtime.yaml"), globalText);
  return { configDirectory, stateFile: join(root, "state", "role-effort.json") };
}

const ok = { validate: async () => null, verify: async () => undefined };
const read = (file) => yaml.parse(readFileSync(file, "utf8"));

test("the manager's effort copies the assistant's profile into t3-manager and points the assistant at it", async () => {
  const { configDirectory, stateFile } = setup();
  const result = await writeRoleEffort({ role: "manager", effort: "high", configDirectory, yaml, stateFile, ...ok });
  const file = join(configDirectory, "runtime.yaml");
  assert.equal(result.file, file);
  assert.ok(result.backup && existsSync(result.backup));
  const data = read(file);
  assert.deepEqual(data.provider.profiles["t3-manager"], {
    provider: "pi",
    model: "openai-codex/gpt-5.6-luna",
    options: { thinking_level: "high", extensions: ["npm:pi-subagents"] },
  });
  assert.deepEqual(data.provider.targets, { internal_agents: { assistant: { profile: "t3-manager" } } });
  // The rest stays, comments too.
  assert.equal(data.provider.profiles.default.options.thinking_level, "max");
  assert.match(readFileSync(file, "utf8"), /# TAKT reads provider options as a flat bag\./);
  assert.deepEqual(readRoleEffort("manager", data), { owned: true, provider: "pi", model: "openai-codex/gpt-5.6-luna", effort: "high" });
});

test("a provider the chat chose goes into the profile with its effort key, without the other provider's options", async () => {
  const { configDirectory, stateFile } = setup();
  await writeRoleEffort({ role: "manager", effort: "xhigh", configDirectory, yaml, stateFile, choice: { provider: "claude", model: null }, ...ok });
  const data = read(join(configDirectory, "runtime.yaml"));
  assert.deepEqual(data.provider.profiles["t3-manager"], { provider: "claude", options: { effort: "xhigh" } });
});

test("changing the effort again edits its own profile in place", async () => {
  const { configDirectory, stateFile } = setup();
  await writeRoleEffort({ role: "manager", effort: "high", configDirectory, yaml, stateFile, choice: { provider: "codex", model: "gpt-5.5" }, ...ok });
  await writeRoleEffort({ role: "manager", effort: "low", configDirectory, yaml, stateFile, choice: { provider: "codex", model: "gpt-5.5" }, ...ok });
  const data = read(join(configDirectory, "runtime.yaml"));
  assert.deepEqual(data.provider.profiles["t3-manager"], { provider: "codex", model: "gpt-5.5", options: { reasoning_effort: "low" } });
});

test("clearing removes the profile and restores the assistant target it replaced", async () => {
  const withTarget = `${GLOBAL}    fast:
      provider: claude
  targets:
    personas:
      coder:
        profile: default
    internal_agents:
      assistant:
        profile: fast
`;
  const { configDirectory, stateFile } = setup(withTarget);
  await writeRoleEffort({ role: "manager", effort: "max", configDirectory, yaml, stateFile, ...ok });
  let data = read(join(configDirectory, "runtime.yaml"));
  assert.deepEqual(data.provider.profiles["t3-manager"], { provider: "claude", options: { effort: "max" } });
  assert.deepEqual(data.provider.targets.internal_agents.assistant, { profile: "t3-manager" });
  assert.deepEqual(data.provider.targets.personas, { coder: { profile: "default" } });
  await writeRoleEffort({ role: "manager", effort: null, configDirectory, yaml, stateFile, ...ok });
  data = read(join(configDirectory, "runtime.yaml"));
  assert.equal(data.provider.profiles["t3-manager"], undefined);
  assert.deepEqual(data.provider.targets.internal_agents.assistant, { profile: "fast" });
});

test("clearing without a replaced target removes the assistant target", async () => {
  const { configDirectory, stateFile } = setup();
  await writeRoleEffort({ role: "manager", effort: "high", configDirectory, yaml, stateFile, ...ok });
  await writeRoleEffort({ role: "manager", effort: null, configDirectory, yaml, stateFile, ...ok });
  const data = read(join(configDirectory, "runtime.yaml"));
  assert.equal(data.provider.targets, undefined);
  assert.deepEqual(Object.keys(data.provider.profiles), ["default"]);
});

test("the director gets a layer of its own, removed again when cleared", async () => {
  const { configDirectory, stateFile } = setup();
  const layer = roleLayerFile("director", configDirectory);
  assert.equal(layer, join(configDirectory, ".takt", "runtime.yaml"));
  await writeRoleEffort({ role: "director", effort: "medium", configDirectory, yaml, stateFile, choice: { provider: "claude", model: "opus" }, ...ok });
  const data = read(layer);
  assert.deepEqual(data, {
    version: 1,
    provider: {
      profiles: { "t3-director": { provider: "claude", model: "opus", options: { effort: "medium" } } },
      // TAKT requires defaults in every file with a provider section.
      defaults: { profile: "t3-director" },
      targets: { internal_agents: { assistant: { profile: "t3-director" } } },
    },
  });
  // The global file is not touched.
  assert.equal(readFileSync(join(configDirectory, "runtime.yaml"), "utf8"), GLOBAL);
  const cleared = await writeRoleEffort({ role: "director", effort: null, configDirectory, yaml, stateFile, ...ok });
  assert.equal(cleared.removed, true);
  assert.equal(existsSync(layer), false);
});

test("without provider.defaults in the global runtime.yaml (config.yaml mode) nothing is written", async () => {
  const { configDirectory, stateFile } = setup(null);
  await assert.rejects(writeRoleEffort({ role: "manager", effort: "high", configDirectory, yaml, stateFile, choice: { provider: "claude" }, ...ok }), /provider\.defaults/);
  assert.equal(existsSync(join(configDirectory, "runtime.yaml")), false);
});

test("an effort the provider does not take, or a provider without one, is refused", async () => {
  const { configDirectory, stateFile } = setup();
  await assert.rejects(writeRoleEffort({ role: "manager", effort: "max", configDirectory, yaml, stateFile, choice: { provider: "codex" }, ...ok }), /codex/);
  await assert.rejects(writeRoleEffort({ role: "director", effort: "high", configDirectory, yaml, stateFile, choice: { provider: "opencode" }, ...ok }), /opencode/);
  assert.equal(readFileSync(join(configDirectory, "runtime.yaml"), "utf8"), GLOBAL);
});

test("a failed check puts the old file back", async () => {
  const { configDirectory, stateFile } = setup();
  await assert.rejects(
    writeRoleEffort({ role: "manager", effort: "high", configDirectory, yaml, stateFile, validate: async () => null, verify: async () => { throw new Error("TAKT says no"); } }),
    /TAKT says no/,
  );
  assert.equal(readFileSync(join(configDirectory, "runtime.yaml"), "utf8"), GLOBAL);
  await assert.rejects(writeRoleEffort({ role: "director", effort: "high", configDirectory, yaml, stateFile, choice: { provider: "claude" }, validate: async () => null, verify: async () => { throw new Error("no"); } }), /no/);
  assert.equal(existsSync(roleLayerFile("director", configDirectory)), false);
  await assert.rejects(writeRoleEffort({ role: "manager", effort: "high", configDirectory, yaml, stateFile, validate: async () => "schema error", verify: async () => undefined }), /schema error/);
  assert.equal(readFileSync(join(configDirectory, "runtime.yaml"), "utf8"), GLOBAL);
});

test("the installed TAKT accepts what is written and resolves the effort from it", async (t) => {
  const taktRoot = findTaktPackage("dist", { command: "takt" });
  if (!taktRoot) return t.skip("TAKT is not installed");
  const { configDirectory, stateFile } = setup();
  const repository = mkdtempSync(join(tmpdir(), "takt-acp-t3-effort-repo-"));
  const previous = process.env.TAKT_CONFIG_DIR;
  process.env.TAKT_CONFIG_DIR = configDirectory;
  try {
    const load = (path) => import(pathToFileURL(join(taktRoot, "dist", path)).href);
    const { RuntimeProviderFileSchema } = await load("infra/config/runtime-provider/schema.js");
    const { resolveAssistantProviderModel } = await load("features/interactive/assistantConfig.js");
    const validate = async (text) => {
      const result = RuntimeProviderFileSchema.safeParse(yaml.parse(text));
      return result.success ? null : JSON.stringify(result.error.issues);
    };
    const resolved = (directory, overrides) => {
      const value = resolveAssistantProviderModel(directory, overrides);
      return { provider: value.provider, effort: effortOfResolved(value.providerOptions) };
    };
    const verify = async () => undefined;
    await writeRoleEffort({ role: "manager", effort: "high", configDirectory, yaml, stateFile, choice: { provider: "claude", model: null }, validate, verify });
    assert.deepEqual(resolved(repository), { provider: "claude", effort: "high" });
    // A provider override drops the effort; the chats no longer send one runtime.yaml gives.
    assert.equal(resolved(repository, { provider: "claude" }).effort, null);
    assert.equal(chatOverride({ provider: "claude", model: null }, resolveAssistantProviderModel(repository)), undefined);
    // Without a layer of its own the director follows; with one it does not.
    assert.deepEqual(resolved(configDirectory), { provider: "claude", effort: "high" });
    await writeRoleEffort({ role: "director", effort: "max", configDirectory, yaml, stateFile, choice: { provider: "claude", model: null }, validate, verify });
    assert.deepEqual(resolved(configDirectory), { provider: "claude", effort: "max" });
    assert.deepEqual(resolved(repository), { provider: "claude", effort: "high" });
    await writeRoleEffort({ role: "director", effort: null, configDirectory, yaml, stateFile, validate, verify });
    await writeRoleEffort({ role: "manager", effort: null, configDirectory, yaml, stateFile, validate, verify });
    assert.deepEqual(resolved(repository), { provider: "pi", effort: "max" });
    assert.deepEqual(resolved(configDirectory), { provider: "pi", effort: "max" });
  } finally {
    if (previous === undefined) delete process.env.TAKT_CONFIG_DIR;
    else process.env.TAKT_CONFIG_DIR = previous;
  }
});

test("the chats send no provider that runtime.yaml already gives", () => {
  assert.equal(chatOverride(null, { provider: "claude" }), undefined);
  assert.equal(chatOverride({ provider: "claude", model: null }, { provider: "claude", model: "opus" }), undefined);
  assert.equal(chatOverride({ provider: "claude", model: "opus" }, { provider: "claude", model: "opus" }), undefined);
  assert.deepEqual(chatOverride({ provider: "claude", model: "sonnet" }, { provider: "claude", model: "opus" }), { model: "sonnet" });
  assert.deepEqual(chatOverride({ provider: "codex", model: null }, { provider: "pi", model: "x" }), { provider: "codex" });
  assert.deepEqual(chatOverride({ provider: "opencode", model: "opencode/big-pickle" }, null), { provider: "opencode", model: "opencode/big-pickle" });
});

test("the effort is read from TAKT's resolved options", () => {
  assert.equal(effortOfResolved({ claude: { effort: "high" } }), "high");
  assert.equal(effortOfResolved({ codex: { reasoningEffort: "low" } }), "low");
  assert.equal(effortOfResolved({ pi: { thinkingLevel: "max", extensions: [] } }), "max");
  assert.equal(effortOfResolved(undefined), null);
});
