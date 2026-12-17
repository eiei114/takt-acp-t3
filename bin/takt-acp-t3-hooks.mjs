// Module hooks for takt-acp-t3: swap four TAKT modules for shims at load time.
//
// TAKT's interactive commands (/tell, /requeue, /retry) ask through terminal
// prompts and refuse to run without a TTY. Under takt-acp-t3, stdin is the ACP
// stream, so while a prompt handler is active (set by the agent around one
// command) these shims send the question to the client instead, and report a
// usable terminal. With no handler active they call TAKT's own functions.
//
// TAKT's files are not changed: a shim re-exports the original module and
// overrides only the functions below. Every shim also exports `__t3Shim = true`,
// which `takt-acp-t3 --self-check` reads to confirm the swap took effect.

let distUrl = "";

export async function initialize(data) {
  distUrl = data.distUrl;
}

export const SHIMMED = {
  "shared/prompt/select.js": "select",
  "shared/prompt/confirm.js": "confirm",
  "shared/prompt/tty.js": "tty",
  "shared/utils/interactive-terminal.js": "terminal",
};

const SCHEME = "takt-acp-t3-shim:";

export async function resolve(specifier, context, nextResolve) {
  const result = await nextResolve(specifier, context);
  if (!distUrl || !result.url.startsWith(distUrl) || result.url.includes("?")) return result;
  const kind = SHIMMED[result.url.slice(distUrl.length)];
  if (!kind) return result;
  return { url: `${SCHEME}${kind}?orig=${encodeURIComponent(result.url)}`, shortCircuit: true };
}

export async function load(url, context, nextLoad) {
  if (!url.startsWith(SCHEME)) return nextLoad(url, context);
  const parsed = new URL(url);
  const original = `${parsed.searchParams.get("orig")}?t3-original`;
  return { format: "module", source: shimSource(parsed.pathname, original), shortCircuit: true };
}

const PRELUDE = `
const handler = () => globalThis[Symbol.for("takt-acp-t3.promptHandler")]?.getStore();
`;

function shimSource(kind, original) {
  const head = `import * as original from ${JSON.stringify(original)};\nexport * from ${JSON.stringify(original)};\nexport const __t3Shim = true;\n${PRELUDE}`;
  switch (kind) {
    case "select":
      return `${head}
async function viaHandler(active, message, options, defaultValue) {
  const selectable = options.filter((option) => option.selectable !== false);
  if (selectable.length === 0) return null;
  const chosen = await active.select(
    message,
    selectable.map((option) => ({ label: option.label, value: option.value, ...(option.description ? { description: option.description } : {}) })),
    defaultValue,
  );
  return selectable.find((option) => option.value === chosen)?.value ?? null;
}
export async function selectOption(message, options, callbacks) {
  if (options.length === 0) return null;
  const active = handler();
  return active ? viaHandler(active, message, options) : original.selectOption(message, options, callbacks);
}
export async function selectOptionWithDefault(message, options, defaultValue) {
  if (options.length === 0) return defaultValue;
  const active = handler();
  return active ? viaHandler(active, message, options, defaultValue) : original.selectOptionWithDefault(message, options, defaultValue);
}
`;
    case "confirm":
      return `${head}
export async function promptInput(message) {
  const active = handler();
  return active ? active.input(message) : original.promptInput(message);
}
export async function promptInputWithCancel(message) {
  const active = handler();
  if (!active) return original.promptInputWithCancel(message);
  const value = await active.input(message);
  return value === null ? { kind: "cancelled" } : { kind: "value", value };
}
export async function confirm(message, defaultYes = true) {
  const active = handler();
  return active ? ((await active.confirm(message, defaultYes)) ?? false) : original.confirm(message, defaultYes);
}
export async function confirmWithCancel(message, defaultYes = true, signal) {
  if (signal?.aborted) return { kind: "cancelled" };
  const active = handler();
  if (!active) return original.confirmWithCancel(message, defaultYes, signal);
  const answer = await active.confirm(message, defaultYes);
  return answer === null ? { kind: "cancelled" } : { kind: "value", value: answer };
}
`;
    case "tty":
      return `${head}
export function resolveTtyPolicy(...args) {
  return handler() ? { useTty: true, forceTouchTty: false } : original.resolveTtyPolicy(...args);
}
`;
    case "terminal":
      return `${head}
export function hasInteractiveTerminal(...args) {
  return handler() ? true : original.hasInteractiveTerminal(...args);
}
`;
    default:
      throw new Error(`unknown shim ${kind}`);
  }
}
