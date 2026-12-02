import "server-only";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import type { ProviderConfig } from "@/lib/agent/provider";
import { normalizeApiBase } from "@/lib/agent/provider-meta";
import { parseJsonOrUndefined } from "@/lib/safe-parse";
import type { TransportProbe } from "./types";

// The transport every model call goes through (spec 056): the ONLY place BOS
// builds a provider client to generate text, and the fetch both SDKs use.
//
// Every generation request streams, so a 2xx answer should be an SSE stream.
// The first non-whitespace byte tells what came back:
//   - `{` with a top-level `error` — some OpenAI-compatible local servers fail
//     a streaming request (context overflow, a bad model) with HTTP 200 and a
//     bare JSON error body under `text/event-stream`. The SDK's SSE parser would
//     yield zero events and the call would "succeed" empty, so it is re-emitted
//     as HTTP 400 and the SDK throws the server's own message;
//   - `{` without one — the server ignored `"stream": true` and sent one JSON
//     body. The probe records it and the SDK gets an empty event stream: the
//     core then names it ("this server answered without streaming"). Throwing
//     here would not name it — the SDK retries a fetch rejection and reports
//     "Connection error.";
//   - anything else is replayed verbatim through a lazy stream, so normal
//     streaming is untouched.
//
// Clients send the api key "MISSING" when none is configured: nothing
// short-circuits a call without a provider (AGENTS.md §3 — tests stub the seam),
// except on the e2e rig, where callModel refuses one as `e2e-unscripted`.

function isWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

async function readAll(reader: ReadableStreamDefaultReader<Uint8Array>, first: Uint8Array[]): Promise<Buffer> {
  const chunks = [...first];
  for (;;) {
    const r = await reader.read();
    if (r.done) break;
    if (r.value) chunks.push(r.value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c)));
}

export function streamingFetch(probe: TransportProbe): typeof fetch {
  return async (input, init) => {
    // Resolved at call time, so a test's preloaded guard sees every request.
    const res = await fetch(input, init);
    if (!res.ok || !res.body) {
      // A 413 (a size rejection by the provider or the proxy in front of it) is
      // named request-too-large in the errors module; annotate the probe so the
      // named failure can carry the MEASURED serialized request-body size. The
      // response is returned unchanged — the SDK still throws its 413 APIError,
      // which becomes the failure's cause. Only a string body can be measured
      // without consuming it; the SDKs send string JSON, so a non-string (a
      // Blob / stream) is marked unknown, never a misleading zero.
      if (res.status === 413) {
        probe.requestTooLarge = true;
        probe.requestBytes = typeof init?.body === "string" ? Buffer.byteLength(init.body, "utf8") : undefined;
      }
      return res;
    }
    probe.started = true;
    const reader = res.body.getReader();
    // Peek up to the first non-whitespace byte.
    const peeked: Uint8Array[] = [];
    let firstByte: number | undefined;
    let done = false;
    while (firstByte === undefined) {
      const r = await reader.read();
      if (r.done) {
        done = true;
        break;
      }
      if (!r.value) continue;
      peeked.push(r.value);
      firstByte = r.value.find((b) => !isWhitespace(b));
    }
    if (firstByte === 0x7b /* '{' */) {
      const body = await readAll(reader, peeked);
      const text = body.toString("utf8");
      const json = parseJsonOrUndefined(text) as { error?: unknown } | undefined;
      if (json && typeof json === "object" && json.error) {
        return new Response(text, { status: 400, statusText: "Bad Request", headers: res.headers });
      }
      probe.nonStreamed = true;
      return new Response("", { status: res.status, statusText: res.statusText, headers: { "content-type": "text/event-stream" } });
    }
    const replay = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of peeked) controller.enqueue(chunk);
        if (done) controller.close();
      },
      async pull(controller) {
        const r = await reader.read();
        if (r.done) controller.close();
        else controller.enqueue(r.value);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    });
    return new Response(replay, { status: res.status, statusText: res.statusText, headers: res.headers });
  };
}

export function anthropicClient(c: ProviderConfig, probe: TransportProbe): Anthropic {
  return new Anthropic({ apiKey: c.apiKey || "MISSING", baseURL: c.baseUrl || undefined, fetch: streamingFetch(probe) });
}

/** Clients for a request that is NOT a model call and does not stream — a
 *  token count (count.ts). streamingFetch would replace its JSON answer with an
 *  empty event stream, and a failure is final here (022 Amendment A FR-023),
 *  so the SDKs' own retries are off. fetch is resolved at call time, so a
 *  test's preloaded guard sees the request. */
const plainFetch: typeof fetch = (input, init) => fetch(input, init);

export function anthropicPlainClient(c: ProviderConfig): Anthropic {
  return new Anthropic({ apiKey: c.apiKey || "MISSING", baseURL: c.baseUrl || undefined, fetch: plainFetch, maxRetries: 0 });
}

export function openAIPlainClient(c: ProviderConfig): OpenAI {
  return new OpenAI({ apiKey: c.apiKey || "local", baseURL: c.baseUrl ? normalizeApiBase(c.baseUrl) : undefined, fetch: plainFetch, maxRetries: 0 });
}

export function openAIClient(c: ProviderConfig, probe: TransportProbe): OpenAI {
  return new OpenAI({
    apiKey: c.apiKey || "local",
    baseURL: c.baseUrl ? normalizeApiBase(c.baseUrl) : undefined,
    fetch: streamingFetch(probe),
  });
}
