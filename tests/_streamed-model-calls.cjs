// Unit-suite streaming guard (spec 056 FR-007). Preloaded into EVERY Node
// process of the run via `NODE_OPTIONS=--require` in the `test:unit` npm
// script, beside the network guard (tests/_no-external-network.cjs).
//
// WHY THIS EXISTS
//
// Constitution 1.1.0, Principle II: every model call MUST stream. Before spec
// 056, nine request sites asked for a single JSON body — and two real failures
// followed (the Anthropic SDK refuses a non-streamed request above 21,333
// output tokens; Node's fetch gives up after 300 s without response headers).
// A call added later without streaming must fail the suite, whoever builds the
// client.
//
// WHAT IT DOES
//
// It wraps globalThis.fetch — which src/lib/agent/model-call/transport.ts and
// both SDKs resolve at call time. A POST whose path ends in /messages,
// /chat/completions or /responses AND whose JSON body names a `model` plus
// `messages` or `input` is a model request (MCP's SSE transport also POSTs to
// /messages, with JSON-RPC and no `model`, and passes). A model request must
// carry `"stream": true`. One that does not is:
//   - answered with a synthetic 400 (`x-should-retry: false`, so the SDK
//     neither retries nor renames it) naming the rule;
//   - logged to stderr;
//   - appended to the file named by BOS_TEST_MODEL_CALL_LOG — read at
//     violation time, so a test of this guard can divert it — which the run's
//     global teardown (tests/_unit-global-teardown.ts) turns into a failed run
//     even when product code caught the 400.
// A body on a matching path that cannot be read as a string fails closed.
// Every request classified as a model request bumps a counter, so a test can
// prove a code path is observed at all.

// require(), not import: loaded by `node --require`, which only accepts
// CommonJS, and it must patch fetch before any test code runs.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require("node:fs");

const COUNTER = Symbol.for("bos.test.modelCallsSeen");
const MODEL_PATH = /\/(messages|chat\/completions|responses)$/;

const originalFetch = globalThis.fetch;
globalThis[COUNTER] = 0;

function requestUrl(input) {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function violation(url, excerpt) {
  const message =
    `Non-streamed model request to ${url} from a unit test — every model call must stream ` +
    `(constitution II; spec 056 FR-007). Send it through src/lib/agent/model-call/ (callModel).`;
  process.stderr.write(`\n[streamed-model-calls] ${message}\n`);
  const log = process.env.BOS_TEST_MODEL_CALL_LOG;
  if (log) fs.appendFileSync(log, `${url}\t${excerpt.replace(/\s+/g, " ").slice(0, 200)}\n`);
  return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }), {
    status: 400,
    headers: { "content-type": "application/json", "x-should-retry": "false" },
  });
}

globalThis.fetch = async function guardedFetch(input, init) {
  const url = requestUrl(input);
  const method = String(init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const path = URL.canParse(url) ? new URL(url).pathname : "";
  if (method !== "POST" || !MODEL_PATH.test(path)) return originalFetch.call(this, input, init);

  const raw = init?.body !== undefined ? init.body : input instanceof Request ? await input.clone().text() : undefined;
  if (typeof raw !== "string") return violation(url, `(an unreadable ${raw === undefined ? "missing" : typeof raw} body)`);
  let body;
  try {
    body = JSON.parse(raw);
  } catch (err) {
    // Not JSON is not a model request (the SDKs always send JSON).
    if (err instanceof SyntaxError) return originalFetch.call(this, input, init);
    throw err;
  }
  const isModelRequest =
    body !== null && typeof body === "object" && typeof body.model === "string" && (Array.isArray(body.messages) || body.input !== undefined);
  if (!isModelRequest) return originalFetch.call(this, input, init);
  globalThis[COUNTER] += 1;
  if (body.stream !== true) return violation(url, raw);
  return originalFetch.call(this, input, init);
};
