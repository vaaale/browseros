// A stub Supervisor for a test that installs on a feature branch from base:
// a real one is a whole process tree, but the only thing branchDataRoot() needs
// from it is begin's `dataDir` — the branch's data clone. Loopback only; it
// answers `/__supervisor/begin` with exactly the shape control.mjs's begin
// returns, and restores BOS_SUPERVISOR_URL and the begin memo afterwards.

import { createServer, type Server } from "node:http";
import { __resetBeginMemoForTest } from "../../src/lib/devharness/supervisor";

export async function withStubSupervisor(clone: string, fn: () => Promise<void>, branch = "bos/testfixture-some-feature"): Promise<void> {
  let server: Server | undefined;
  const prev = process.env.BOS_SUPERVISOR_URL;
  try {
    server = createServer((req, res) => {
      if (req.url?.endsWith("/__supervisor/begin")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, branch, worktree: `${clone}-wt`, dataDir: clone }));
        return;
      }
      res.writeHead(404).end("{}");
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    process.env.BOS_SUPERVISOR_URL = `http://127.0.0.1:${port}`;
    __resetBeginMemoForTest();
    await fn();
  } finally {
    if (prev === undefined) delete process.env.BOS_SUPERVISOR_URL;
    else process.env.BOS_SUPERVISOR_URL = prev;
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    __resetBeginMemoForTest();
  }
}
