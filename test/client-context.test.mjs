import assert from "node:assert/strict";
import test from "node:test";
import { userWords, withoutClientContext } from "../lib/client-context.mjs";

const t3 = (words) =>
  `<t3_code_instructions>\n## T3 Code interaction mode: Default\nPrefer making reasonable assumptions.\n</t3_code_instructions>\n\n<user_request>\n${words}\n</user_request>`;

test("T3 Code's instructions are taken off the user's words", () => {
  assert.equal(userWords(t3("話せますか?")), "話せますか?");
  assert.equal(userWords(t3("1行目\n2行目")), "1行目\n2行目");
  assert.equal(userWords(t3("/go")), "/go");
});

test("a leading <system_instructions> block is taken off", () => {
  assert.equal(userWords("<system_instructions>\nbe brief\n</system_instructions>\n\nhello"), "hello");
  assert.equal(userWords("<system_instructions>x</system_instructions>"), "");
});

test("blocks T3 Code appends after the user's words are taken off", () => {
  const runtime = "<runtime_info>In case you're asked: you are running in T3 Code.</runtime_info>";
  const linking = "<pull_request_linking>\nLink each PR you create.\n</pull_request_linking>";
  assert.equal(userWords(`動いてますか。\n${runtime}\n\n${linking}`), "動いてますか。");
  assert.equal(userWords(`${t3("hi")}\n${runtime}`), "hi");
  assert.equal(userWords(t3(`hi\n${runtime}\n\n${linking}`)), "hi");
  assert.equal(userWords("1行目\n2行目\n<runtime_info>x</runtime_info>"), "1行目\n2行目");
});

test("the user's own text is left as it is", () => {
  assert.equal(userWords("see <b>this</b>"), "see <b>this</b>");
  assert.equal(userWords("<runtime_info>x</runtime_info> and then words"), "<runtime_info>x</runtime_info> and then words");
  assert.equal(userWords("plain words"), "plain words");
  assert.equal(userWords("quote: <user_request>x</user_request>"), "quote: <user_request>x</user_request>");
  assert.equal(userWords(undefined), "");
});

test("blocks: instruction-only text blocks are dropped, others kept", () => {
  const image = { type: "image", data: "AAAA", mimeType: "image/png" };
  const blocks = [{ type: "text", text: "<system_instructions>x</system_instructions>" }, { type: "text", text: t3("hi") }, image];
  assert.deepEqual(withoutClientContext(blocks), [{ type: "text", text: "hi" }, image]);
  const plain = { type: "text", text: "plain" };
  assert.equal(withoutClientContext([plain])[0], plain);
});
