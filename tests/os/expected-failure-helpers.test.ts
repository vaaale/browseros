// The few failures that ARE expected outcomes, each caught in exactly one
// place and narrowly — everything else propagates.
//
//   npm run test:unit -- tests/os/expected-failure-helpers.test.ts
//
// Over a hundred `try { … } catch { return fallback; }` sites existed because
// "is this text JSON?", "is this a URL?", "does this path exist?" and "was the
// request body JSON?" have legitimate "no" answers. But a bare catch answers
// "no" for EVERY failure — a permission error is "path does not exist", a
// stream failure is "invalid JSON body". These helpers catch only the error the
// primitive throws for the expected "no", so the lint rule against
// parameterless catches can hold without each caller re-deriving the policy.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { chmodSync, mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { parseJsonOrUndefined, parseUrlOrNull, stringifyOrString } from "../../src/lib/safe-parse";
import { readJsonBody } from "../../src/lib/http/json-body";
import { pathExists } from "../../src/os/path-exists";

test.describe("safe-parse", () => {
  test("parseJsonOrUndefined: valid JSON parses, invalid JSON is undefined", () => {
    expect(parseJsonOrUndefined('{"a":[1]}')).toEqual({ a: [1] });
    expect(parseJsonOrUndefined("not json")).toBeUndefined();
    expect(parseJsonOrUndefined("")).toBeUndefined();
  });

  test("parseUrlOrNull: a URL parses, a non-URL is null", () => {
    expect(parseUrlOrNull("https://example.test/a?b=1")?.host).toBe("example.test");
    expect(parseUrlOrNull("/relative", "http://base.invalid")?.pathname).toBe("/relative");
    expect(parseUrlOrNull("not a url")).toBeNull();
  });

  test("stringifyOrString: only values JSON cannot represent fall back to String()", () => {
    expect(stringifyOrString({ a: 1 })).toBe('{"a":1}');
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(stringifyOrString(cyclic)).toBe("[object Object]");
    expect(stringifyOrString(BigInt(10))).toBe("10");
  });

  test("stringifyOrString: a toJSON that throws is a real failure and propagates", () => {
    const hostile = { toJSON() { throw new Error("boom: toJSON exploded"); } };
    expect(() => stringifyOrString(hostile)).toThrow("boom: toJSON exploded");
  });
});

test.describe("readJsonBody", () => {
  test("a JSON body is returned", async () => {
    const r = await readJsonBody(new Request("http://local", { method: "POST", body: '{"op":"x"}' }));
    expect(r).toEqual({ ok: true, body: { op: "x" } });
  });

  test("a body that is not JSON is a client error that names the cause", async () => {
    const r = await readJsonBody(new Request("http://local", { method: "POST", body: "{op:" }));
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/^invalid JSON body: /);
  });

  test("a body that cannot be read at all is NOT 'invalid JSON' — it propagates", async () => {
    const req = new Request("http://local", { method: "POST", body: "{}" });
    await req.text(); // consume it: a second read fails with a TypeError, not a SyntaxError
    await expect(readJsonBody(req)).rejects.toThrow(TypeError);
  });
});

test.describe("pathExists", () => {
  let env: ReturnType<typeof useTestDataDir>;
  test.beforeEach(() => { env = useTestDataDir("path-exists"); });
  test.afterEach(() => env.cleanup());

  test("an existing path exists; a missing one — or one under a file — does not", async () => {
    writeFileSync(join(env.dir, "f"), "x");
    expect(await pathExists(join(env.dir, "f"))).toBe(true);
    expect(await pathExists(join(env.dir, "missing"))).toBe(false);
    expect(await pathExists(join(env.dir, "f", "child"))).toBe(false);
  });

  test("a path that cannot be checked is an error, not 'does not exist'", async () => {
    test.skip(process.getuid?.() === 0, "root passes every permission check");
    const dir = join(env.dir, "locked");
    mkdirSync(dir);
    writeFileSync(join(dir, "inside"), "x");
    chmodSync(dir, 0o000);
    try {
      await expect(pathExists(join(dir, "inside"))).rejects.toThrow(/EACCES/);
    } finally {
      chmodSync(dir, 0o700);
    }
  });
});
