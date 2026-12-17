import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { codexModels, decodeChoice, effortValues, encodeChoice, opencodeModels, readCodexModels } from "../lib/model-catalog.mjs";
import { effortSpec } from "../lib/role-effort.mjs";

test("choices round-trip, and a model may contain a colon", () => {
  assert.equal(encodeChoice("default", "x"), "default");
  assert.equal(encodeChoice("claude", null), "claude");
  assert.equal(encodeChoice("claude", "opus"), "claude:opus");
  assert.deepEqual(decodeChoice("default"), { provider: "default", model: null });
  assert.deepEqual(decodeChoice("claude"), { provider: "claude", model: null });
  assert.deepEqual(decodeChoice("claude:opus"), { provider: "claude", model: "opus" });
  assert.deepEqual(decodeChoice("opencode:openrouter/some-model:free"), { provider: "opencode", model: "openrouter/some-model:free" });
  assert.deepEqual(decodeChoice(encodeChoice("opencode", "a/b:c")), { provider: "opencode", model: "a/b:c" });
  assert.deepEqual(decodeChoice("codex:"), { provider: "codex", model: null });
  assert.equal(decodeChoice(""), null);
  assert.equal(decodeChoice(":opus"), null);
  assert.equal(decodeChoice(undefined), null);
});

test("Codex's model cache gives the listed models with their efforts", () => {
  const cache = JSON.stringify({
    models: [
      { slug: "gpt-a", display_name: "GPT-A", visibility: "list", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }, { effort: "max" }] },
      { slug: "hidden", display_name: "Hidden", visibility: "hide" },
      { slug: "gpt-a", display_name: "dup", visibility: "list" },
      { slug: "gpt-b", visibility: "list" },
      { display_name: "no slug" },
    ],
  });
  assert.deepEqual(codexModels(cache), [
    { model: "gpt-a", name: "GPT-A", efforts: ["low", "high", "max"] },
    { model: "gpt-b", name: "gpt-b" },
  ]);
  assert.deepEqual(codexModels("not json"), []);
  const home = mkdtempSync(join(tmpdir(), "codex-home-"));
  writeFileSync(join(home, "models_cache.json"), cache);
  assert.equal(readCodexModels({ CODEX_HOME: home }).length, 2);
  assert.deepEqual(readCodexModels({ CODEX_HOME: join(home, "missing") }), []);
});

test("opencode models output becomes provider/model entries (CRLF too)", () => {
  assert.deepEqual(opencodeModels("google/gemini-2.5-flash\r\nzai/glm-5.4\r\n\r\nnot a model\nzai/glm-5.4\n"), [
    { model: "google/gemini-2.5-flash", name: "google/gemini-2.5-flash" },
    { model: "zai/glm-5.4", name: "zai/glm-5.4" },
  ]);
  assert.deepEqual(opencodeModels(null), []);
});

test("efforts are the provider's values, narrowed to the ones the model lists", () => {
  const codex = effortSpec("codex");
  assert.deepEqual(effortValues(codex, null), codex.values);
  assert.deepEqual(effortValues(codex, ["low", "medium", "high", "xhigh", "max", "ultra"]), ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(effortValues(codex, ["ultra"]), codex.values);
  assert.deepEqual(effortValues(null, ["low"]), []);
});
