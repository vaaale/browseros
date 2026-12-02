// The central log store stores no secret (004-central-logging FR-005, SC-009).
//
// Reproduction: LogStore._normalize kept a record's `data` exactly as given —
//
//     if (r.data !== undefined) out.data = r.data;
//
// — so `{ apiKey: "sk-…" }`, an `Authorization` header, a stdio server's
// `env: { GITHUB_TOKEN }` or a remote URL with a token in it went into
// data/logs/timeline-*.jsonl verbatim, readable by the Logs viewer, by every
// agent that can read logs, and by anything that copies the log off the box.
// Every record the Supervisor stores goes through this store: what BOS ships
// (POST /__supervisor/logs → writeBatch) and the Supervisor's own lines.
//
//   node --test tests/supervisor/log-store-redaction.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { LogStore } = await import("../../tools/supervisor/log-store.mjs");

const SECRETS = ["sk-fixture-0001", "Bearer fixture-0002", "fixture-pass-0003", "ghp_fixture0004", "fixture-cookie-0005", "fixture-userinfo-0006", "fixture-nested-0007"];

function stored(root) {
  const dir = join(root, "logs");
  return readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => readFileSync(join(dir, f), "utf8")).join("");
}

test("a secret-named key's value and a URL's userinfo are redacted before the record is stored", async () => {
  const root = mkdtempSync(join(tmpdir(), "log-store-redact-"));
  try {
    const store = new LogStore(root);
    await store.writeBatch([
      {
        level: "info",
        component: "mcp",
        msg: "cloning https://oauth2:fixture-userinfo-0006@gitlab.example.com/a/b.git",
        sessionId: "s-redact",
        data: {
          server: { name: "gl", apiKey: "sk-fixture-0001", headers: { Authorization: "Bearer fixture-0002" } },
          login: { user: "alex", password: "fixture-pass-0003" },
          env: { GITHUB_TOKEN: "ghp_fixture0004" },
          request: { "Set-Cookie": "fixture-cookie-0005" },
          credentials: { nested: { value: "fixture-nested-0007" } },
          usage: { maxTokens: 4096, inputTokens: 12 },
        },
      },
    ]);
    const lines = stored(root);
    for (const s of SECRETS) assert.ok(!lines.includes(s), `stored: ${s}`);
    const rec = JSON.parse(lines.split("\n")[0]);
    assert.equal(rec.data.server.apiKey, "[redacted]");
    assert.equal(rec.data.server.headers.Authorization, "[redacted]");
    assert.equal(rec.data.login.password, "[redacted]");
    assert.equal(rec.data.login.user, "alex");
    assert.equal(rec.data.env.GITHUB_TOKEN, "[redacted]");
    assert.equal(rec.data.server.name, "gl");
    assert.deepEqual(rec.data.usage, { maxTokens: 4096, inputTokens: 12 }, "a token COUNT is not a secret");
    assert.equal(rec.msg, "cloning https://***@gitlab.example.com/a/b.git");
    // The per-session copy is the same line.
    assert.ok(!readFileSync(join(root, "logs", "sessions", "s-redact.jsonl"), "utf8").includes("sk-fixture-0001"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an error's message and stack carry no URL userinfo", async () => {
  const root = mkdtempSync(join(tmpdir(), "log-store-redact-err-"));
  try {
    const store = new LogStore(root);
    await store.write({ level: "error", component: "git", msg: "push failed", err: { message: "fatal: https://fixture-userinfo-0006@host/r.git", stack: "at https://u:fixture-pass-0003@host" } });
    const lines = stored(root);
    assert.ok(!lines.includes("fixture-userinfo-0006"));
    assert.ok(!lines.includes("fixture-pass-0003"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
