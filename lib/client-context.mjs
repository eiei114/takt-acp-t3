// What the client adds to the user's words in a prompt, and how to take it off.
//
// T3 Code puts its own instructions ahead of the user's words, on a session's first prompt
// and whenever its interaction mode or tools change:
//
//   <t3_code_instructions>
//   ...
//   </t3_code_instructions>
//
//   <user_request>
//   (the user's words)
//   </user_request>
//
// Other clients send a <system_instructions> block. TAKT would take all of it as what the user
// said: it would be saved in the conversation, shown in the TUI and Slack, and a slash command
// behind it would not be recognized.
//
// T3 Code also appends blocks after the user's words, such as
//
//   <runtime_info>In case you're asked: you are running in T3 Code ...</runtime_info>
//
//   <pull_request_linking>
//   Link each PR you create ...
//   </pull_request_linking>
//
// They reached the TAKT manager as part of the request (2026-12-17). A trailing block whose tag
// is a snake_case name with an underscore (other than user_request) is taken off; the user does
// not end a chat message with one.

const WRAPPED = /^\s*<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>\s*<user_request>\r?\n?([\s\S]*?)\r?\n?<\/user_request>\s*$/u;
const LEADING = /^\s*<(system_instructions|t3_code_instructions)>[\s\S]*?<\/\1>\s*/u;
const TRAILING = /\s*<(?!user_request>)([a-z]+(?:_[a-z]+)+)>(?:(?!<\1>)[\s\S])*?<\/\1>\s*$/u;

function withoutTrailing(text) {
  let rest = text;
  while (TRAILING.test(rest)) rest = rest.replace(TRAILING, "");
  return rest;
}

/** The user's words in one text block, without the client's instructions around them. */
export function userWords(text) {
  if (typeof text !== "string") return "";
  const wrapped = WRAPPED.exec(withoutTrailing(text));
  if (wrapped) return withoutTrailing(wrapped[1]);
  let rest = text;
  while (LEADING.test(rest)) rest = rest.replace(LEADING, "");
  return withoutTrailing(rest);
}

/** Prompt blocks with the client's instructions taken off; text blocks left empty are dropped. */
export function withoutClientContext(blocks) {
  const kept = [];
  for (const block of blocks ?? []) {
    if (block?.type !== "text" || typeof block.text !== "string") {
      kept.push(block);
      continue;
    }
    const text = userWords(block.text);
    if (text.trim() !== "") kept.push(text === block.text ? block : { ...block, text });
  }
  return kept;
}
