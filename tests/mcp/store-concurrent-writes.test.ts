// Two MCP server writes at once both land (062 A-11).
//
//   npm run test:unit -- tests/mcp/store-concurrent-writes.test.ts
//
// addMcpServer and removeMcpServer were unqueued read-modify-writes of
// data/mcp-servers.json:
//
//     const servers = await listMcpServers();
//     const next = [...servers.filter((s) => s.name !== cfg.name), cfg];
//     await save(next);
//
// two at once both read the same list, and the second save dropped the first's
// server. 062 makes it matter more: a write retires the server's live session,
// which is only right if the write it follows is the one on disk.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { addMcpServer, listMcpServers, removeMcpServer } from "../../src/lib/mcp/store";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("mcp-store-concurrent");
});
test.afterEach(async () => {
  await env.cleanup();
});

test("two adds at once keep both servers — every time", async () => {
  for (let i = 0; i < 20; i++) {
    await Promise.all([
      addMcpServer({ name: `a-${i}`, transport: "http", endpoint: "http://127.0.0.1:9/a" }),
      addMcpServer({ name: `b-${i}`, transport: "http", endpoint: "http://127.0.0.1:9/b" }),
    ]);
    const names = (await listMcpServers()).map((s) => s.name);
    expect(names, `round ${i}`).toEqual(expect.arrayContaining([`a-${i}`, `b-${i}`]));
  }
});

test("a remove and an add at once: the removed one is gone and the added one is there", async () => {
  await addMcpServer({ name: "old", transport: "http", endpoint: "http://127.0.0.1:9/old" });
  await Promise.all([removeMcpServer("old"), addMcpServer({ name: "new", transport: "http", endpoint: "http://127.0.0.1:9/new" })]);
  expect((await listMcpServers()).map((s) => s.name)).toEqual(["new"]);
});
