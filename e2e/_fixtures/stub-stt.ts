import http from "http";
import type { AddressInfo } from "net";

// A stub speech-recognition server for the e2e (066 FR-016 – FR-019): what
// Settings → Voice's STT URL points at while a test runs — never a real one.
// It answers `POST /v1/audio/transcriptions` with what the test says, and
// HOLDS each request until the test releases it when asked to, so a test can
// see "Transcribing…" for as long as it looks (the fixture signals; nothing
// polls for a window held open briefly). Only transcriptions are counted:
// Settings → Voice also lists the server's models (`GET /v1/models`), which is
// answered with none.

export interface StubStt {
  url: string;
  /** How many transcription requests arrived. */
  count: () => number;
  /** Hold the next requests until `release`. */
  hold: () => void;
  /** Answer what is held, and what comes next, with this. */
  release: (answer: { status?: number; text?: string; body?: string }) => void;
  close: () => Promise<void>;
}

export async function startStubStt(): Promise<StubStt> {
  let count = 0;
  let holding = false;
  let answer: { status?: number; text?: string; body?: string } = { text: "heard by the stub" };
  const held: (() => void)[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.method !== "POST" || req.url !== "/v1/audio/transcriptions") {
        res.writeHead(req.url === "/v1/models" ? 200 : 404, { "content-type": "application/json" });
        res.end(JSON.stringify(req.url === "/v1/models" ? { data: [] } : { error: "not a route of the stub" }));
        return;
      }
      count++;
      const send = () => {
        const status = answer.status ?? 200;
        res.writeHead(status, { "content-type": answer.body !== undefined ? "text/plain" : "application/json" });
        res.end(answer.body !== undefined ? answer.body : JSON.stringify({ text: answer.text ?? "" }));
      };
      if (holding) held.push(send);
      else send();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    count: () => count,
    hold: () => {
      holding = true;
    },
    release: (next) => {
      answer = next;
      holding = false;
      for (const send of held.splice(0)) send();
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
