// REPRODUCTION — "400 Failed to load image or audio file" killed a whole
// okf-ingest run (job run-1040/run-1042, headless-okf-ingest-1791667378048):
//   npm run test:unit -- tests/assistant/binary-asset-fetch.test.ts
//
// The agent downloaded 7 PNGs with web_fetch({url, output_path}) — all "ok" —
// then view_image'd four of them, also all "ok". The very next model turn died
// with `400 Failed to load image or audio file`, the provider's rejection of
// the image data URI, composed by the SDK as `${status} ${message}`.
//
// The bytes on disk say why. Every downloaded file starts `ef bf bd 50 4e 47`:
// the PNG signature byte 0x89 has become U+FFFD, and hero.png holds 201,971
// more replacement characters. fetchText() did
//
//     const raw = await res.text();          // src/lib/net.ts
//
// on an image/png body — UTF-8-decoding binary replaces every invalid byte
// with U+FFFD — and writeFetched() wrote that string out. The file was
// destroyed at download time; "wrote 110516 characters" for a 210464-byte file
// is the receipt saying so.
//
// Two properties, at the two layers that each have to hold:
//   1. web_fetch({output_path}) must store a binary body verbatim.
//   2. view_image must refuse bytes that are not the image it would claim —
//      an attachment is unrecoverable (it is replayed on every later turn, so
//      the run can never make progress again), while a tool error is exactly
//      the isolable failure FR-021/ADR-008 asks the ingest agent to absorb.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { webSearchTools } from "../../src/lib/assistant/tools/server/web-search";
import { viewImageTools } from "../../src/lib/assistant/tools/server/view-image";
import type { AssistantTool, ToolContext, ToolExecuteResult } from "../../src/lib/assistant/tools";
import { readBuffer, writeBuffer } from "../../src/os/vfs";
import { _setNetworkForTests } from "../../src/lib/ssrf/fetch-public";
import { startServer, testNetwork } from "../net/_servers";

/** Drive the real registered tool, the way the agent loop does. Index access
 *  is `| undefined` under noUncheckedIndexedAccess, and `execute` is optional
 *  on the shared declaration type (frontend tools have none). */
function run(
  tools: Record<string, AssistantTool>,
  name: string,
  input: Record<string, unknown>,
): Promise<string | ToolExecuteResult> {
  const found = tools[name];
  if (!found?.execute) throw new Error(`missing server tool: ${name}`);
  return found.execute(input, ctx);
}

const ctx = {
  signal: new AbortController().signal,
  conversationId: "c-test",
  agentId: "okf-ingest",
  onEvent: () => {},
  elicit: async () => "",
} as unknown as ToolContext;

/** A real 1x1 PNG — every byte matters, and byte 0 (0x89) is the one that
 *  UTF-8 decoding destroys. */
const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

/** Serve `body` as the public web: every name resolves to one public test
 *  address, which the network seam dials to a loopback server. web_fetch's
 *  local path fetches through the SSRF guard (src/lib/ssrf/fetch-public.ts),
 *  not `globalThis.fetch`, so this is where its answer is stubbed. */
async function stubFetch(body: Buffer, contentType: string): Promise<() => Promise<void>> {
  const server = await startServer("127.0.0.1", (_req, res) => {
    res.writeHead(200, contentType ? { "content-type": contentType } : {});
    res.end(body);
  });
  const restoreNetwork = _setNetworkForTests(
    testNetwork({ "img.example.com": ["198.51.100.40"], "example.com": ["198.51.100.40"] }, { "198.51.100.40": server }),
  );
  return async () => {
    restoreNetwork();
    await server.close();
  };
}

test.describe("web_fetch — binary bodies", () => {
  test("stores an image/png body byte-for-byte, not UTF-8-decoded", async () => {
    const env = useTestDataDir("binary-asset-fetch");
    const restore = await stubFetch(PNG_BYTES, "image/png");
    try {
      const receipt = await run(webSearchTools(), "web_fetch", {
        url: "http://img.example.com/hero.png",
        output_path: "/workspace/hero.png",
      });
      expect(String(receipt)).not.toContain("Error:");

      const stored = await readBuffer("/workspace/hero.png");
      expect(stored.equals(PNG_BYTES)).toBe(true);
      // The signature byte survives — this is the exact corruption observed.
      expect(stored.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      expect(stored.includes(Buffer.from([0xef, 0xbf, 0xbd]))).toBe(false);
    } finally {
      await restore();
      await env.cleanup();
    }
  });

  test("a text/html body still arrives as markdown text", async () => {
    const env = useTestDataDir("binary-asset-fetch-html");
    const restore = await stubFetch(Buffer.from("<html><body><p>Hello</p></body></html>", "utf8"), "text/html; charset=utf-8");
    try {
      const out = await run(webSearchTools(), "web_fetch", { url: "http://example.com/a" });
      expect(String(out)).toContain("Hello");
    } finally {
      await restore();
      await env.cleanup();
    }
  });

  // Content types that tell you nothing — an unlabelled body, or the
  // deliberately-opaque application/octet-stream a CDN hands back for a raw
  // file download — are decided by the bytes, so neither a mislabelled image
  // nor a mislabelled document is wrecked by the guess.
  test("an application/octet-stream text body is still text", async () => {
    const env = useTestDataDir("binary-asset-fetch-opaque-text");
    const restore = await stubFetch(Buffer.from("# Title\n\nbody text\n", "utf8"), "application/octet-stream");
    try {
      const out = String(await run(webSearchTools(), "web_fetch", { url: "http://example.com/raw.md" }));
      expect(out).toContain("# Title");
      expect(out).not.toContain("Error:");
    } finally {
      await restore();
      await env.cleanup();
    }
  });

  test("an unlabelled image body is still binary", async () => {
    const env = useTestDataDir("binary-asset-fetch-unlabelled");
    const restore = await stubFetch(PNG_BYTES, "");
    try {
      const receipt = String(
        await run(webSearchTools(), "web_fetch", { url: "http://img.example.com/x", output_path: "/workspace/x.png" }),
      );
      expect(receipt).not.toContain("Error:");
      expect((await readBuffer("/workspace/x.png")).equals(PNG_BYTES)).toBe(true);
    } finally {
      await restore();
      await env.cleanup();
    }
  });

  test("without output_path, a binary body is an in-band error, never mojibake", async () => {
    const env = useTestDataDir("binary-asset-fetch-inline");
    const restore = await stubFetch(PNG_BYTES, "image/png");
    try {
      const out = String(await run(webSearchTools(), "web_fetch", { url: "http://img.example.com/hero.png" }));
      expect(out).toContain("Error: web_fetch:");
      expect(out).toContain("output_path");
      expect(out).not.toContain("�");
    } finally {
      await restore();
      await env.cleanup();
    }
  });
});

test.describe("view_image — bytes must be the image they claim to be", () => {
  test("refuses a .png whose bytes are not a PNG, in-band, with no attachment", async () => {
    const env = useTestDataDir("view-image-corrupt");
    try {
      // Exactly what the failed run had on disk: the PNG re-encoded as UTF-8
      // text, signature byte replaced.
      const corrupt = Buffer.from(PNG_BYTES.toString("utf8"), "utf8");
      await writeBuffer("/workspace/hero.png", corrupt);

      const out = await run(viewImageTools(), "view_image", { path: "/workspace/hero.png" });
      expect(typeof out).toBe("string");
      expect(String(out)).toContain("Error: view_image:");
      expect(String(out)).toContain("/workspace/hero.png");
    } finally {
      await env.cleanup();
    }
  });

  test("still attaches a genuine PNG", async () => {
    const env = useTestDataDir("view-image-valid");
    try {
      await writeBuffer("/workspace/ok.png", PNG_BYTES);
      const out = await run(viewImageTools(), "view_image", { path: "/workspace/ok.png" });
      expect(typeof out).toBe("object");
      const result = out as { attachments?: { mimeType: string; data: string }[] };
      expect(result.attachments?.[0]?.mimeType).toBe("image/png");
      expect(result.attachments?.[0]?.data).toBe(PNG_BYTES.toString("base64"));
    } finally {
      await env.cleanup();
    }
  });
});
