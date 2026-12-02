// One policy for reading a JSON state file: missing is "absent", anything else
// is an error that names the file.
//
//   npm run test:unit -- tests/os/json-file.test.ts
//
// Why one helper: the same `try { JSON.parse(await readFile(f)) } catch {
// return DEFAULTS }` was found in a dozen modules (settings store, voice
// config, provider config, OS settings, skill usage, tool overrides, curated
// memory, conversations, legacy plugin config, …). Each read a damaged or
// unreadable file as "nothing saved", and each module's next save then wrote
// the defaults back over the user's data. A policy copied twelve times is
// fixed twelve times; this is the one place it lives now.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { chmodSync, mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { parseJson, readJsonFile } from "../../src/os/json-file";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => { env = useTestDataDir("json-file"); });
test.afterEach(() => env.cleanup());

test("a file that does not exist is absent", async () => {
  expect(await readJsonFile(join(env.dir, "nope.json"))).toBeUndefined();
});

test("a valid file is parsed", async () => {
  writeFileSync(join(env.dir, "ok.json"), '{"a":1}');
  expect(await readJsonFile(join(env.dir, "ok.json"))).toEqual({ a: 1 });
});

test("a damaged file throws, naming it", async () => {
  writeFileSync(join(env.dir, "settings.json"), '{"a":');
  await expect(readJsonFile(join(env.dir, "settings.json"), "settings.json")).rejects.toThrow(
    /settings\.json is damaged \(not valid JSON\)/,
  );
});

test("a file that exists but cannot be read throws — it is not absent", async () => {
  // A directory where the file should be: EISDIR, not ENOENT.
  mkdirSync(join(env.dir, "provider.json"));
  await expect(readJsonFile(join(env.dir, "provider.json"), "provider.json")).rejects.toThrow(
    /could not read provider\.json/,
  );
});

test("an unreadable file throws — permissions are not absence", async () => {
  test.skip(process.getuid?.() === 0, "root reads every file");
  const file = join(env.dir, "locked.json");
  writeFileSync(file, "{}");
  chmodSync(file, 0o000);
  await expect(readJsonFile(file, "locked.json")).rejects.toThrow(/could not read locked\.json/);
  chmodSync(file, 0o600);
});

test("parseJson names what it was parsing", () => {
  expect(parseJson('{"x":true}', "c-1")).toEqual({ x: true });
  expect(() => parseJson("{", "conversation c-1")).toThrow(/conversation c-1 is damaged \(not valid JSON\)/);
});
