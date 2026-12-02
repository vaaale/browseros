// A scriptable loopback model server speaking the three provider APIs BOS uses —
// Anthropic Messages (`/v1/messages`), Chat Completions (`/chat/completions`)
// and Responses (`/responses`) — on the wire, so tests drive the real SDK
// clients and BOS's own request/stream code end to end (spec 056). It also
// serves `/embeddings` (065), which is not a generation and does not stream:
// scripted per request through `startModelStub(script, { embeddings })`.
//
// Each request is answered from a scripted `StubReply` as the API's SSE. (Every
// model call streams; a non-streamed one never reaches the stub — the unit
// suite's guard, tests/_streamed-model-calls.cjs, refuses it first. A server
// that IGNORES streaming is scripted with `plainJsonBody`.) Every request is
// recorded with its parsed body.
//
// Loopback only (tests/_no-external-network.cjs allows it). Usage:
//
//   const stub = await startModelStub([{ text: ["Hel", "lo"] }]);
//   writeProvider(env.dir, { provider: "anthropic", baseUrl: stub.anthropicBase });
//   …
//   await stub.close();

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export type StubApi = "anthropic-messages" | "chat-completions" | "responses" | "embeddings" | "count-responses" | "count-anthropic";

/** One token-counting answer (022 Amendment A) — to `POST …/responses/input_tokens`
 *  or `POST …/messages/count_tokens`:
 *   - `tokens` — `{ input_tokens }` in the API's own shape;
 *   - `raw` — exactly this status and body.
 *  Unscripted, a counting request is recorded and answered 404, as by a server
 *  that does not implement the endpoint. */
export type CountStubReply = { tokens: number } | { raw: { status: number; contentType?: string; body: string } };

/** A counter that charges `charsPerToken` characters per token over the whole
 *  counting request body — a stand-in for a provider's tokenizer, at a density
 *  the test chooses (2.2 for JSON-dense content, measured on Qwen3.8). */
export function countAtDensity(charsPerToken: number): (req: StubRequest) => CountStubReply {
  return (req) => ({ tokens: Math.ceil(JSON.stringify(req.body).length / charsPerToken) });
}

/** One `/embeddings` answer (065):
 *   - `vectors` — an OpenAI embeddings body, one `data[i]` per vector, each
 *     with `index: i` — or the scripted `index` list, or none when `false`;
 *   - `raw` — exactly this status and body;
 *   - `stall` — nothing at all, until the client goes away. */
export type EmbeddingsStubReply =
  | { vectors: unknown[]; index?: number[] | false }
  | { raw: { status: number; contentType?: string; body: string } }
  | { stall: true };

export interface ModelStubOptions {
  /** Answers each `/embeddings` request; `index` counts embeddings requests
   *  only. Unscripted, the request is recorded and answered 404. */
  embeddings?: (req: StubRequest, index: number) => EmbeddingsStubReply;
  /** Answers each counting request; `index` counts counting requests only. */
  count?: (req: StubRequest, index: number) => CountStubReply;
}

export interface StubToolCall {
  id?: string;
  name: string;
  /** Raw argument JSON. A string[] streams it in those pieces. */
  arguments: string | string[];
}

export interface StubReply {
  /** Reasoning deltas, emitted before any text. */
  reasoning?: string[];
  /** Text deltas. */
  text?: string[];
  toolCalls?: StubToolCall[];
  /** Why the reply stopped. Default: "tool" when there are tool calls, else "end". */
  stop?: "end" | "length" | "tool" | "pause";
  /** End the stream without the API's completion signal. */
  noSignal?: boolean;
  /** Destroy the connection after the deltas (a dropped stream). */
  drop?: boolean;
  /** Spread the deltas over this many ms. */
  generationMs?: number;
  /** Delay between deltas, in ms. */
  deltaDelayMs?: number;
  /** Send the headers and the opening event, then nothing, until the client
   *  goes away. */
  stall?: boolean;
  usage?: { input: number; output: number };
  /** Provider-native output, emitted before the text/tool calls: Anthropic
   *  content blocks (server_tool_use, web_search_tool_result,
   *  web_fetch_tool_result, text with `citations`), or Responses output items. */
  native?: Record<string, unknown>[];
  /** Answer with exactly this instead (e.g. HTTP 200 + a JSON error body under
   *  text/event-stream, or a plain JSON body to a streaming request). */
  raw?: { status: number; contentType: string; body: string };
}

export interface StubRequest {
  api: StubApi;
  path: string;
  headers: IncomingMessage["headers"];
  body: Record<string, unknown>;
  streamed: boolean;
}

export interface ModelStub {
  /** Base URL for an Anthropic-family provider (the SDK appends /v1/messages). */
  anthropicBase: string;
  /** Base URL for an OpenAI-family provider (`…/v1`). */
  openaiBase: string;
  requests: StubRequest[];
  /** Token-counting requests (022 Amendment A), kept apart from `requests` so a
   *  test counting model calls is not moved by a count. */
  countRequests: StubRequest[];
  close(): Promise<void>;
}

type Script = StubReply[] | ((req: StubRequest, index: number) => StubReply);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function apiOf(path: string): StubApi | undefined {
  if (path.endsWith("/embeddings")) return "embeddings";
  if (path.endsWith("/responses/input_tokens")) return "count-responses";
  if (path.endsWith("/messages/count_tokens")) return "count-anthropic";
  if (path.endsWith("/messages")) return "anthropic-messages";
  if (path.endsWith("/chat/completions")) return "chat-completions";
  if (path.endsWith("/responses")) return "responses";
  return undefined;
}

function stopOf(r: StubReply): NonNullable<StubReply["stop"]> {
  return r.stop ?? (r.toolCalls?.length ? "tool" : "end");
}

const argsText = (a: string | string[]) => (Array.isArray(a) ? a.join("") : a);
const argsPieces = (a: string | string[]) => (Array.isArray(a) ? a : [a]);

// ── Wire events per API (streamed) ──────────────────────────────────────────

type Wire = { event?: string; data: unknown } | "[DONE]";

function anthropicEvents(r: StubReply): Wire[] {
  const ev = (data: { type: string } & Record<string, unknown>): Wire => ({ event: data.type, data });
  const out: Wire[] = [
    ev({
      type: "message_start",
      message: {
        id: "msg_stub", type: "message", role: "assistant", model: "stub", content: [],
        stop_reason: null, stop_sequence: null,
        usage: { input_tokens: r.usage?.input ?? 10, output_tokens: 1 },
      },
    }),
  ];
  let index = 0;
  const block = (start: Record<string, unknown>, deltas: Record<string, unknown>[]) => {
    out.push(ev({ type: "content_block_start", index, content_block: start }));
    for (const delta of deltas) out.push(ev({ type: "content_block_delta", index, delta }));
    out.push(ev({ type: "content_block_stop", index }));
    index++;
  };
  if (r.reasoning?.length) {
    block({ type: "thinking", thinking: "", signature: "" }, r.reasoning.map((t) => ({ type: "thinking_delta", thinking: t })));
  }
  for (const n of r.native ?? []) {
    if (n.type === "text") {
      const deltas: Record<string, unknown>[] = [{ type: "text_delta", text: String(n.text ?? "") }];
      for (const c of (n.citations as unknown[] | undefined) ?? []) deltas.push({ type: "citations_delta", citation: c });
      block({ type: "text", text: "" }, deltas);
    } else if (n.type === "server_tool_use") {
      block({ ...n, input: {} }, [{ type: "input_json_delta", partial_json: JSON.stringify(n.input ?? {}) }]);
    } else {
      block(n, []);
    }
  }
  if (r.text?.length) block({ type: "text", text: "" }, r.text.map((t) => ({ type: "text_delta", text: t })));
  (r.toolCalls ?? []).forEach((tc, i) => {
    block(
      { type: "tool_use", id: tc.id ?? `toolu_stub_${i}`, name: tc.name, input: {} },
      argsPieces(tc.arguments).map((p) => ({ type: "input_json_delta", partial_json: p })),
    );
  });
  if (!r.noSignal) {
    const reason = { end: "end_turn", length: "max_tokens", tool: "tool_use", pause: "pause_turn" }[stopOf(r)];
    out.push(ev({ type: "message_delta", delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: r.usage?.output ?? 5 } }));
    out.push(ev({ type: "message_stop" }));
  }
  return out;
}

function chatEvents(r: StubReply): Wire[] {
  const chunk = (delta: Record<string, unknown>, finish: string | null = null, extra: Record<string, unknown> = {}): Wire => ({
    data: { id: "chatcmpl-stub", object: "chat.completion.chunk", created: 0, model: "stub", choices: [{ index: 0, delta, finish_reason: finish }], ...extra },
  });
  const out: Wire[] = [chunk({ role: "assistant", content: "" })];
  for (const t of r.reasoning ?? []) out.push(chunk({ reasoning_content: t }));
  for (const t of r.text ?? []) out.push(chunk({ content: t }));
  (r.toolCalls ?? []).forEach((tc, i) => {
    argsPieces(tc.arguments).forEach((p, j) => {
      out.push(
        chunk({
          tool_calls: [
            j === 0
              ? { index: i, id: tc.id ?? `call_stub_${i}`, type: "function", function: { name: tc.name, arguments: p } }
              : { index: i, function: { arguments: p } },
          ],
        }),
      );
    });
  });
  if (!r.noSignal) {
    const reason = { end: "stop", length: "length", tool: "tool_calls", pause: "stop" }[stopOf(r)];
    out.push(chunk({}, reason));
    if (r.usage) {
      out.push({ data: { id: "chatcmpl-stub", object: "chat.completion.chunk", created: 0, model: "stub", choices: [], usage: { prompt_tokens: r.usage.input, completion_tokens: r.usage.output, total_tokens: r.usage.input + r.usage.output } } });
    }
    out.push("[DONE]");
  }
  return out;
}

function responsesOutput(r: StubReply): Record<string, unknown>[] {
  const output: Record<string, unknown>[] = [...(r.native ?? [])];
  if (r.reasoning?.length) {
    output.push({ type: "reasoning", id: "rs_stub", summary: [{ type: "summary_text", text: r.reasoning.join("") }] });
  }
  if (r.text?.length) {
    output.push({
      type: "message", id: "msg_stub", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: r.text.join(""), annotations: [] }],
    });
  }
  (r.toolCalls ?? []).forEach((tc, i) => {
    output.push({ type: "function_call", id: `fc_stub_${i}`, call_id: tc.id ?? `call_stub_${i}`, name: tc.name, arguments: argsText(tc.arguments), status: "completed" });
  });
  return output;
}

function responsesFinal(r: StubReply): Record<string, unknown> {
  const length = stopOf(r) === "length";
  return {
    id: "resp_stub", object: "response", created_at: 0, model: "stub",
    status: length ? "incomplete" : "completed",
    ...(length ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
    output: responsesOutput(r),
    usage: { input_tokens: r.usage?.input ?? 10, output_tokens: r.usage?.output ?? 5, total_tokens: (r.usage?.input ?? 10) + (r.usage?.output ?? 5) },
  };
}

function responsesEvents(r: StubReply): Wire[] {
  const ev = (data: { type: string } & Record<string, unknown>): Wire => ({ event: data.type, data });
  const out: Wire[] = [ev({ type: "response.created", response: { id: "resp_stub", object: "response", status: "in_progress", output: [] } })];
  let outputIndex = 0;
  for (const n of r.native ?? []) {
    out.push(ev({ type: "response.output_item.added", output_index: outputIndex, item: n }));
    out.push(ev({ type: "response.output_item.done", output_index: outputIndex, item: n }));
    outputIndex++;
  }
  if (r.reasoning?.length) {
    const i = outputIndex++;
    for (const t of r.reasoning) out.push(ev({ type: "response.reasoning_summary_text.delta", item_id: "rs_stub", output_index: i, summary_index: 0, delta: t }));
  }
  if (r.text?.length) {
    const i = outputIndex++;
    out.push(ev({ type: "response.output_item.added", output_index: i, item: { type: "message", id: "msg_stub", role: "assistant", status: "in_progress", content: [] } }));
    for (const t of r.text) out.push(ev({ type: "response.output_text.delta", item_id: "msg_stub", output_index: i, content_index: 0, delta: t }));
  }
  (r.toolCalls ?? []).forEach((tc, k) => {
    const i = outputIndex++;
    const id = `fc_stub_${k}`;
    out.push(ev({ type: "response.output_item.added", output_index: i, item: { type: "function_call", id, call_id: tc.id ?? `call_stub_${k}`, name: tc.name, arguments: "" } }));
    for (const p of argsPieces(tc.arguments)) out.push(ev({ type: "response.function_call_arguments.delta", item_id: id, output_index: i, delta: p }));
    out.push(ev({ type: "response.function_call_arguments.done", item_id: id, output_index: i, arguments: argsText(tc.arguments) }));
  });
  if (!r.noSignal) {
    const final = responsesFinal(r);
    out.push(ev({ type: final.status === "incomplete" ? "response.incomplete" : "response.completed", response: final }));
  }
  return out;
}

// ── Single JSON bodies per API (not streamed) ───────────────────────────────

/** A non-streamed Anthropic `tool_use.input` must be an object. Arguments a
 *  test scripts as malformed are carried as their raw string instead, so the
 *  reply still reaches the code under test. */
function anthropicInput(raw: string): unknown {
  try {
    return JSON.parse(raw || "{}");
  } catch (err) {
    if (err instanceof SyntaxError) return { __unparseable: raw };
    throw err;
  }
}

function anthropicBody(r: StubReply): Record<string, unknown> {
  const content: Record<string, unknown>[] = [];
  if (r.reasoning?.length) content.push({ type: "thinking", thinking: r.reasoning.join(""), signature: "" });
  content.push(...(r.native ?? []));
  if (r.text?.length) content.push({ type: "text", text: r.text.join("") });
  (r.toolCalls ?? []).forEach((tc, i) => {
    content.push({ type: "tool_use", id: tc.id ?? `toolu_stub_${i}`, name: tc.name, input: anthropicInput(argsText(tc.arguments)) });
  });
  const reason = { end: "end_turn", length: "max_tokens", tool: "tool_use", pause: "pause_turn" }[stopOf(r)];
  return {
    id: "msg_stub", type: "message", role: "assistant", model: "stub", content,
    stop_reason: reason, stop_sequence: null,
    usage: { input_tokens: r.usage?.input ?? 10, output_tokens: r.usage?.output ?? 5 },
  };
}

function chatBody(r: StubReply): Record<string, unknown> {
  const reason = { end: "stop", length: "length", tool: "tool_calls", pause: "stop" }[stopOf(r)];
  return {
    id: "chatcmpl-stub", object: "chat.completion", created: 0, model: "stub",
    choices: [{
      index: 0, finish_reason: reason,
      message: {
        role: "assistant",
        content: r.text?.length ? r.text.join("") : null,
        ...(r.reasoning?.length ? { reasoning_content: r.reasoning.join("") } : {}),
        ...(r.toolCalls?.length
          ? { tool_calls: r.toolCalls.map((tc, i) => ({ id: tc.id ?? `call_stub_${i}`, type: "function", function: { name: tc.name, arguments: argsText(tc.arguments) } })) }
          : {}),
      },
    }],
    usage: { prompt_tokens: r.usage?.input ?? 10, completion_tokens: r.usage?.output ?? 5, total_tokens: (r.usage?.input ?? 10) + (r.usage?.output ?? 5) },
  };
}

/** The API's single JSON body for a reply — what a server that ignores
 *  `"stream": true` sends back. */
export function nonStreamedBody(api: StubApi, r: StubReply): Record<string, unknown> {
  return api === "anthropic-messages" ? anthropicBody(r) : api === "chat-completions" ? chatBody(r) : responsesFinal(r);
}

/** HTTP 200 + a JSON error body served as text/event-stream (a local server's
 *  way of failing a streaming request). */
export const jsonErrorUnderSse = (message: string): StubReply => ({
  raw: { status: 200, contentType: "text/event-stream", body: JSON.stringify({ error: { message } }) },
});

/** HTTP 200 + the API's ordinary single JSON body, to a streaming request. */
export const plainJsonBody = (api: StubApi, r: StubReply = { text: ["hi"] }): StubReply => ({
  raw: { status: 200, contentType: "application/json", body: JSON.stringify(nonStreamedBody(api, r)) },
});

// ── The server ──────────────────────────────────────────────────────────────

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function answerCount(res: ServerResponse, api: StubApi, reply: CountStubReply | undefined): void {
  if (!reply) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "stub: this server does not count tokens" } }));
    return;
  }
  if ("raw" in reply) {
    res.writeHead(reply.raw.status, { "content-type": reply.raw.contentType ?? "application/json" });
    res.end(reply.raw.body);
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(api === "count-anthropic" ? { input_tokens: reply.tokens } : { object: "response.input_tokens", input_tokens: reply.tokens }));
}

function answerEmbeddings(res: ServerResponse, reply: EmbeddingsStubReply | undefined): void {
  if (!reply) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "stub: no embeddings reply scripted" } }));
    return;
  }
  if ("stall" in reply) return; // silence, until the client goes away
  if ("raw" in reply) {
    res.writeHead(reply.raw.status, { "content-type": reply.raw.contentType ?? "application/json" });
    res.end(reply.raw.body);
    return;
  }
  const data = reply.vectors.map((embedding, i) => ({
    object: "embedding",
    embedding,
    ...(reply.index === false ? {} : { index: reply.index ? reply.index[i] : i }),
  }));
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ object: "list", data, model: "stub-embedder", usage: { prompt_tokens: data.length, total_tokens: data.length } }));
}

async function answer(res: ServerResponse, api: StubApi, streamed: boolean, r: StubReply, gone: () => boolean): Promise<void> {
  if (r.raw) {
    res.writeHead(r.raw.status, { "content-type": r.raw.contentType });
    res.end(r.raw.body);
    return;
  }
  if (!streamed) {
    // Unreachable in the unit suite (the guard refuses it): say so loudly.
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "stub: this model request was not streamed" } }));
    return;
  }
  const events = api === "anthropic-messages" ? anthropicEvents(r) : api === "chat-completions" ? chatEvents(r) : responsesEvents(r);
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const write = (w: Wire) => res.write(w === "[DONE]" ? "data: [DONE]\n\n" : `${w.event ? `event: ${w.event}\n` : ""}data: ${JSON.stringify(w.data)}\n\n`);
  if (r.stall) {
    write(events[0]);
    return; // headers and the opening event, then silence
  }
  const delay = r.deltaDelayMs ?? (r.generationMs ? r.generationMs / Math.max(1, events.length) : 0);
  for (const w of events) {
    if (gone()) return;
    write(w);
    if (delay) await sleep(delay);
  }
  if (r.drop) {
    // Flush what was written, THEN drop: the client must have the response
    // and the deltas so far, as with a server killed mid-reply.
    await new Promise<void>((resolve) => res.write("", () => resolve()));
    await sleep(20);
    res.socket?.destroy();
    return;
  }
  res.end();
}

export async function startModelStub(script: Script, opts: ModelStubOptions = {}): Promise<ModelStub> {
  const requests: StubRequest[] = [];
  const countRequests: StubRequest[] = [];
  let embeddingsSeen = 0;
  const server: Server = createServer((req, res) => {
    void (async () => {
      const path = (req.url ?? "").split("?")[0];
      const api = apiOf(path);
      const raw = await readBody(req);
      if (!api) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `stub: no model API at ${path}` } }));
        return;
      }
      const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
      const recorded: StubRequest = { api, path, headers: req.headers, body, streamed: body.stream === true };
      if (api === "count-responses" || api === "count-anthropic") {
        countRequests.push(recorded);
        answerCount(res, api, opts.count?.(recorded, countRequests.length - 1));
        return;
      }
      requests.push(recorded);
      if (api === "embeddings") {
        answerEmbeddings(res, opts.embeddings?.(recorded, embeddingsSeen++));
        return;
      }
      const index = requests.filter((r) => r.api !== "embeddings").length - 1;
      const reply = typeof script === "function" ? script(recorded, index) : script[Math.min(index, script.length - 1)];
      let closed = false;
      res.on("close", () => (closed = true));
      await answer(res, api, recorded.streamed, reply, () => closed);
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    anthropicBase: `http://127.0.0.1:${port}`,
    openaiBase: `http://127.0.0.1:${port}/v1`,
    requests,
    countRequests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Write `provider.json` into a test data dir (tests/services/_test-env). */
export function writeProvider(
  dataDir: string,
  cfg: {
    provider: string;
    baseUrl: string;
    model?: string;
    apiKey?: string;
    maxTokens?: number;
    maxInputTokens?: number;
    maxContinuations?: number;
    reasoningEffort?: string;
    embeddings?: { baseUrl?: string; apiKey?: string; model?: string };
  },
): void {
  writeFileSync(join(dataDir, "provider.json"), JSON.stringify({ model: "stub-model", apiKey: "stub-key", ...cfg }, null, 2));
}
