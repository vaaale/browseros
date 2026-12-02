// A declared secret's VALUE never reaches the log, under whatever key it sits
// (004-central-logging FR-005a, SC-009; US9 scenario 4).
//
//   npm run test:unit -- tests/logging/declared-secret-redaction.test.ts
//
// The reproduction. The one redaction (tools/supervisor/redact.cjs,
// `redactSecrets`) judged a value by the NAME of its key and by the shape of a
// URL — so the configured provider key, saved in Settings → AI Provider (a
// field declared `secret: true`), went into data/logs as it was whenever it sat
// anywhere else:
//
//   logger().warn("agent.model", `provider refused key ${apiKey}`, { value: apiKey })
//   //  → {"msg":"provider refused key sk-…","data":{"value":"sk-…"}}
//
// and the same for an error message, a request body, an item panel's
// `secretFields` value, and a browser batch posted to /api/logs. The
// Supervisor's store cannot know the values, so BOS — which does — must replace
// them before a record leaves its process: written by the local sink, or
// shipped to the Supervisor.
//
// Driven through the product's paths: the values are saved with
// `PATCH /api/config` and the item SDK's store (`patchNamespace`), records go
// through `logger()` and `POST /api/logs`, and what is checked is what the
// local sink wrote or what a stand-in Supervisor received.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { logger } from "../../src/lib/logging";
import { POST as logsPost } from "../../src/app/api/logs/route";
import { PATCH as configPatch } from "../../src/app/api/config/route";
import { patchNamespace } from "../../src/lib/config/store";
import { registerSettingsPanel, unregisterSettingsPanel, pluginNamespace } from "../../src/lib/bos-plugins/settings-registry";
import { _resetSecretValuesForTests, secretValuesChanged } from "../../src/lib/config/secret-values";
import { RedactingLogSink } from "../../src/lib/logging/sinks/redacting-log-sink";
import { isLogRefused } from "../../src/lib/logging/interface/log-sink";
import { redactSecrets } from "../../tools/supervisor/redact.cjs";

const KEY = "sk-fixture-declared-0001-abcdef";
const PANEL = "redaction-probe";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("declared-secret-redaction");
});
test.afterEach(async () => {
  unregisterSettingsPanel(PANEL);
  _resetSecretValuesForTests();
  await env.cleanup();
});

function stored(): string {
  const dir = join(env.dir, "logs");
  return readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => readFileSync(join(dir, f), "utf8")).join("");
}

function record(lines: string, component: string) {
  return JSON.parse(lines.trim().split("\n").find((l) => l.includes(`"component":"${component}"`))!);
}

async function setProviderKey(apiKey: string): Promise<void> {
  const res = await configPatch(
    new Request("http://localhost/api/config", { method: "PATCH", body: JSON.stringify({ namespace: "ai-provider", values: { apiKey } }) }) as never,
  );
  expect(res.status).toBe(200);
}

test.describe("redactSecrets with literal values", () => {
  test("replaces each value wherever it appears in a string, at any depth and under any key", () => {
    const input = { msg: `got ${KEY} back`, data: { value: KEY, body: [{ text: `a${KEY}b` }] }, n: 4096 };
    expect(redactSecrets(input, [KEY])).toEqual({ msg: "got [redacted] back", data: { value: "[redacted]", body: [{ text: "a[redacted]b" }] }, n: 4096 });
    expect(input.data.value).toBe(KEY); // a copy: the record itself is not changed
  });

  test("a value that contains another is replaced whole, not around the shorter one", () => {
    expect(redactSecrets({ m: "x-fixture-long-secret-value-y" }, ["fixture-long", "fixture-long-secret-value"])).toEqual({ m: "x-[redacted]-y" });
  });

  test("a value shorter than eight characters is never replaced — it would match ordinary text", () => {
    expect(redactSecrets({ m: "status: true, port 8080" }, ["true", "8080", "1234567"])).toEqual({ m: "status: true, port 8080" });
  });

  test("characters a regular expression gives meaning to are matched literally", () => {
    expect(redactSecrets({ m: "k=a.b*c+d?(e)[f]{g}|h^$\\ and aXbYcZd" }, ["a.b*c+d?(e)[f]{g}|h^$\\"])).toEqual({ m: "k=[redacted] and aXbYcZd" });
  });
});

test("the configured provider key is redacted in a message, an error and under any key", async () => {
  await setProviderKey(KEY);
  logger().warn("fixture.declared", `provider refused key ${KEY}`, { value: KEY, body: { text: `Bearer ${KEY}` }, maxTokens: 4096 });
  logger().error("fixture.declared-err", "call failed", new Error(`invalid x-api-key ${KEY}`));
  await logger().flush();
  const lines = stored();
  expect(lines).not.toContain(KEY);
  const rec = record(lines, "fixture.declared");
  expect(rec.msg).toBe("provider refused key [redacted]");
  expect(rec.data).toEqual({ value: "[redacted]", body: { text: "Bearer [redacted]" }, maxTokens: 4096 });
  expect(record(lines, "fixture.declared-err").err.message).toBe("invalid x-api-key [redacted]");
});

test("a key changed in Settings is redacted from the next record on", async () => {
  await setProviderKey(KEY);
  logger().info("fixture.before", `first ${KEY}`);
  await logger().flush();
  const next = "sk-fixture-declared-0002-ghijkl";
  await setProviderKey(next);
  logger().info("fixture.after", `second ${next}`);
  await logger().flush();
  const lines = stored();
  expect(lines).not.toContain(KEY);
  expect(lines).not.toContain(next);
  expect(record(lines, "fixture.after").msg).toBe("second [redacted]");
});

test("an item panel's secretFields value, saved through the item SDK's store, is redacted", async () => {
  registerSettingsPanel({
    pluginId: PANEL, label: "Redaction probe", icon: "Box", order: 50, secretFields: ["token"],
    configSchema: { type: "object", properties: { token: { type: "string" }, server: { type: "string" } } },
  });
  const token = "fixture-item-token-0003";
  const server = "fixture-not-a-secret-0004";
  await patchNamespace(pluginNamespace(PANEL), { token, server });
  logger().info("fixture.item", `connecting to ${server} with ${token}`, { config: { token, server } });
  await logger().flush();
  const lines = stored();
  expect(lines).not.toContain(token);
  expect(record(lines, "fixture.item").msg).toBe(`connecting to ${server} with [redacted]`);
});

test("a browser batch posted to /api/logs is redacted before it is stored", async () => {
  await setProviderKey(KEY);
  const res = await logsPost(
    new Request("http://localhost/api/logs", {
      method: "POST",
      body: JSON.stringify({ records: [{ level: "error", component: "fixture.browser", msg: `fetch failed: ${KEY}`, data: { value: KEY } }] }),
    }),
  );
  expect(res.status).toBe(200);
  const lines = stored();
  expect(lines).not.toContain(KEY);
  expect(record(lines, "fixture.browser").msg).toBe("fetch failed: [redacted]");
});

test("under a Supervisor, the batch BOS ships has the value redacted already", async () => {
  await setProviderKey(KEY);
  const bodies: string[] = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      bodies.push(body);
      res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const previous = process.env.BOS_SUPERVISOR_URL;
  process.env.BOS_SUPERVISOR_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    logger().info("fixture.shipped", `key ${KEY}`, { value: KEY });
    await logger().flush();
  } finally {
    if (previous === undefined) delete process.env.BOS_SUPERVISOR_URL;
    else process.env.BOS_SUPERVISOR_URL = previous;
    await new Promise<void>((r) => server.close(() => r()));
  }
  const shipped = bodies.join("\n");
  expect(shipped).toContain("fixture.shipped");
  expect(shipped).not.toContain(KEY);
  expect(shipped).toContain("key [redacted]");
});

test("when the values cannot be had at all, the batch is not shipped with a secret left in it", async () => {
  const shipped: unknown[] = [];
  const sink = new RedactingLogSink({ ship: async (r) => void shipped.push(r) }, async () => {
    throw new Error("fixture: the settings registry could not be loaded");
  });
  const failure = await sink.ship([{ ts: 1, level: "info", stream: "backend", component: "c", msg: `m ${KEY}` }]).then(() => null, (err: unknown) => err);
  expect(failure).toBeInstanceOf(Error);
  expect(isLogRefused(failure)).toBe(false); // may work next time: the LoggingService keeps the batch
  expect(shipped).toEqual([]);
});

test("a namespace whose settings cannot be read is said on stderr, and every other secret is still redacted", async () => {
  registerSettingsPanel({
    pluginId: PANEL, label: "Redaction probe", icon: "Box", order: 50, secretFields: ["token"],
    configSchema: { type: "object", properties: { token: { type: "string" } } },
  });
  await setProviderKey(KEY);
  mkdirSync(join(env.dir, "config"), { recursive: true });
  writeFileSync(join(env.dir, "config", `${pluginNamespace(PANEL)}.json`), "{ damaged");
  secretValuesChanged(); // a hand edit: no writer of BOS's said so

  const errors: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void errors.push(args);
  try {
    logger().info("fixture.contained", `key ${KEY}`);
    await logger().flush();
  } finally {
    console.error = original;
  }
  expect(record(stored(), "fixture.contained").msg).toBe("key [redacted]");
  const said = errors.map((a) => a.map(String).join(" ")).join("\n");
  expect(said).toContain(`the settings of "${pluginNamespace(PANEL)}" could not be read`);
  expect(said).not.toContain(KEY); // the list of values is never written anywhere
});
