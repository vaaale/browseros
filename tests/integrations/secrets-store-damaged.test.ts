// A damaged encrypted secrets file is an error — never "no secrets", which the
// next save would write over every credential the user has.
//
//   npm run test:unit -- tests/integrations/secrets-store-damaged.test.ts
//
// The reproduction. SecretsStore.readAll (src/lib/integrations/secrets/store.ts):
//
//   } catch {
//     // Missing file or malformed JSON — treat as empty rather than crashing.
//     return emptyOnDisk();
//   }
//
// and the same for a file of the wrong version. `set()` reads, adds its entry
// and writes the whole file back: one save after secrets.json was damaged —
// connecting a git remote, an OAuth refresh — replaced every git token, OAuth
// token, client secret and webhook secret with that one entry. Found while
// adding the store's reader for the log's redaction of held secrets (004
// FR-005a), which must not read a damaged file as "nothing to redact" either.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { getSecretsStore } from "../../src/lib/integrations/secrets/store";
import { _resetKeyCache } from "../../src/lib/integrations/secrets/keyfile";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("secrets-store-damaged");
  _resetKeyCache();
});
test.afterEach(async () => {
  _resetKeyCache();
  await env.cleanup();
});

const file = () => join(env.dir, "integrations", "secrets.json");

for (const [what, content] of [
  ["not JSON", "{ damaged"],
  ["of an unknown version", JSON.stringify({ version: 7, entries: {} })],
] as const) {
  test(`a secrets file ${what}: a save is refused naming it and writes nothing; a read is refused too`, async () => {
    mkdirSync(join(env.dir, "integrations"), { recursive: true });
    writeFileSync(file(), content);

    await expect(getSecretsStore().set("git_remote", "token:origin", { token: "fixture-0001-token" })).rejects.toThrow(/secrets\.json/);
    expect(readFileSync(file(), "utf8")).toBe(content);
    await expect(getSecretsStore().get("git_remote", "token:origin")).rejects.toThrow(/secrets\.json/);
  });
}

test("no file is no secrets, and the first save creates it readable by its owner only", async () => {
  expect(await getSecretsStore().get("git_remote", "token:origin")).toBeNull();
  await getSecretsStore().set("git_remote", "token:origin", { token: "fixture-0002-token" });
  expect(await getSecretsStore().get("git_remote", "token:origin")).toEqual({ token: "fixture-0002-token" });
  expect(statSync(file()).mode & 0o777).toBe(0o600);
});
