// A loopback stub of an OpenAI-compatible speech-recognition server
// (`POST /v1/audio/transcriptions`, multipart) — what Settings → Voice's STT
// URL points at. Records what each request carried; answers what the test
// says. Loopback only: the unit suite is hermetic.

import http from "http";
import type { AddressInfo } from "net";

export interface SttRequest {
  path: string;
  /** The uploaded file's bytes, its type and name. */
  file: { bytes: number; type: string; name: string; first: number[] };
  model: string;
  language: string;
  responseFormat: string;
}

export interface StubStt {
  url: string;
  requests: SttRequest[];
  /** What the next requests are answered: a status and a body. */
  answer: (status: number, body: unknown) => void;
  close: () => Promise<void>;
}

export async function startStubStt(): Promise<StubStt> {
  const requests: SttRequest[] = [];
  let reply: { status: number; body: unknown } = { status: 200, body: { text: "heard by the stub" } };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      const form = await new Response(Buffer.concat(chunks), { headers: { "content-type": String(req.headers["content-type"]) } }).formData();
      const file = form.get("file") as File;
      const bytes = new Uint8Array(await file.arrayBuffer());
      requests.push({
        path: req.url ?? "",
        file: { bytes: bytes.length, type: file.type, name: file.name, first: [...bytes.subarray(0, 4)] },
        model: String(form.get("model")),
        language: String(form.get("language")),
        responseFormat: String(form.get("response_format")),
      });
      res.writeHead(reply.status, { "content-type": typeof reply.body === "string" ? "text/plain" : "application/json" });
      res.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    answer: (status, body) => {
      reply = { status, body };
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
