// BOS's local log sink stores no secret (004-central-logging FR-005, SC-009).
//
// Reproduction: with no Supervisor, `logger().info(component, msg, data)` and
// POST /api/logs (the browser's batches) are written by FileLogSink exactly as
// given — `recordLine({ ...rec, ts, rxts })` — so a producer that logged an
// MCP server's config, a provider request's headers or a clone URL put its
// `apiKey`, `Authorization` or `https://token@host` into data/logs. The
// Supervisor's store redacts with the SAME function
// (tests/supervisor/log-store-redaction.test.mjs).
//
//   npm run test:unit -- tests/logging/log-redaction.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { logger } from "../../src/lib/logging";
import { POST as logsPost } from "../../src/app/api/logs/route";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("log-redaction");
});
test.afterEach(() => env.cleanup());

function stored(): string {
  const dir = join(env.dir, "logs");
  return readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => readFileSync(join(dir, f), "utf8")).join("");
}

test("a backend record's secret-named values and URL userinfo are redacted before it is written", async () => {
  logger().info("fixture.redaction", "cloning https://oauth2:fixture-userinfo-0006@gitlab.example.com/a.git", {
    server: { name: "gl", apiKey: "sk-fixture-0001", headers: { authorization: "Bearer fixture-0002" } },
    env: { OPENAI_API_KEY: "fixture-env-0003" },
    nested: [{ client_secret: "fixture-0004" }],
    usage: { maxTokens: 4096 },
  });
  await logger().flush();
  const lines = stored();
  for (const s of ["sk-fixture-0001", "fixture-0002", "fixture-env-0003", "fixture-0004", "fixture-userinfo-0006"]) expect(lines, s).not.toContain(s);
  const rec = JSON.parse(lines.trim().split("\n").find((l) => l.includes("fixture.redaction"))!);
  expect(rec.data.server).toEqual({ name: "gl", apiKey: "[redacted]", headers: { authorization: "[redacted]" } });
  expect(rec.data.usage).toEqual({ maxTokens: 4096 });
  expect(rec.msg).toBe("cloning https://***@gitlab.example.com/a.git");
});

test("a browser batch posted to /api/logs is redacted the same way", async () => {
  const res = await logsPost(
    new Request("http://localhost/api/logs", {
      method: "POST",
      body: JSON.stringify({ records: [{ level: "info", component: "fixture.browser", msg: "m", data: { password: "fixture-pass-0005" } }] }),
    }),
  );
  expect(res.status).toBe(200);
  const lines = stored();
  expect(lines).not.toContain("fixture-pass-0005");
  expect(lines).toContain('"password":"[redacted]"');
});
