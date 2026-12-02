import { test, expect } from "@playwright/test";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { warmRoutes } from "../../e2e/rig/rig.mjs";

// The rig warms the routes the desktop calls while booting, so the suite does
// not pay for their first compile (e2e/rig/rig.mjs `warmRoutes`). One of them is
// `/api/events/stream` — an NDJSON stream that never ends. `fetch` resolved on
// its headers, the body was never read or closed, and the open socket kept the
// process alive: `npm run e2e:rig start` printed "ready" and its origins and
// then never exited (stopped by hand after 600 s, the rig healthy, T105).
//
// Why the check is the SERVER seeing the hang-up, not the process exiting: an
// unreferenced Response's body is cancelled only when the garbage collector
// happens to collect it (undici). A lone `await fetch(stream)` keeps Node alive
// indefinitely; the same leak inside warmRoutes' nine fetches let a child
// process exit after ~8 s on one machine — so "the process exits" passes or
// fails by GC timing, and cannot tell the bug from the fix.
//
// A route is warm once it has answered — Next compiled it and ran its handler to
// send the status and headers — so warming must close what it opened. Checked
// across the boundary the bug lived at: a real local HTTP server that streams
// forever, which sees whether the client ever closed the connection.
//
//   npm run test:unit -- tests/specs/e2e-rig-warm.test.ts

let server: Server;
let base: string;
let requested: string[];
let streamClosed: boolean;

test.beforeEach(async () => {
  requested = [];
  streamClosed = false;
  server = createServer((req: IncomingMessage, res) => {
    requested.push(req.url ?? "");
    if (req.url?.startsWith("/api/events/stream")) {
      // As the real route: headers, a line, then nothing — and never an end.
      res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8" });
      res.write('{"type":"ping"}\n');
      res.on("close", () => {
        streamClosed = true;
      });
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
});

test("warming a never-ending stream completes once it has answered, and closes the stream", async () => {
  await warmRoutes(base);

  expect(requested).toContain("/");
  expect(requested).toContain("/api/events/stream?since=0");
  // The client hung up: nothing of the warm-up is left holding the process open.
  await expect.poll(() => streamClosed).toBe(true);
});

