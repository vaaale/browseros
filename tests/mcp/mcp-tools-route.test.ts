// GET /api/mcp/tools names the agent it resolves servers for (062 A-10).
//
//   npm run test:unit -- tests/mcp/mcp-tools-route.test.ts
//
// The route's comment said `agent` "defaults to the active agent"; there is no
// active agent on the server (the gateway refuses a missing id), so a GET
// without one threw out of the route — a 500 with no body, telling the caller
// nothing. A request missing a required parameter is the caller's to fix: 400,
// naming it.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { GET } from "../../src/app/api/mcp/tools/route";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("mcp-tools-route");
});
test.afterEach(async () => {
  await env.cleanup();
});

test("GET ?find=x with no agent is a 400 naming `agent`", async () => {
  const res = await GET(new NextRequest("http://bos.test/api/mcp/tools?find=x"));
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain("agent");
});
