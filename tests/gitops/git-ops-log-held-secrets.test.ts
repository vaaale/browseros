// git-ops.log holds no secret BOS holds — the value, under any key (004
// FR-005a, applied to the git log as to the central one).
//
//   npm run test:unit -- tests/gitops/git-ops-log-held-secrets.test.ts
//
// The reproduction. GitLogger (src/lib/gitops/logging.ts) wrote its FILE
// record through `redactSecrets(record)` — the name and URL rules only — so a
// git remote's token that a failing git command echoed into its message went
// into git-ops.log as it was:
//
//   gitLogger().error({ op: "push", error: { code: "AUTH", message: `remote: invalid token ${token}` } })
//
// Only the copy it forwards to central logging (warn and above) was redacted
// with the held values, by the log's RedactingLogSink. The file record now goes
// through the same values.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { gitLogger } from "../../src/lib/gitops/logging";
import { setRemoteToken } from "../../src/lib/gitops/git-credential-helper";
import { _resetSecretValuesForTests } from "../../src/lib/config/secret-values";
import { _resetKeyCache } from "../../src/lib/integrations/secrets/keyfile";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("git-ops-log-held-secrets");
  _resetKeyCache();
});
test.afterEach(async () => {
  _resetSecretValuesForTests();
  _resetKeyCache();
  await env.cleanup();
});

test("a git remote's token in an error message is redacted in the file record", async () => {
  const token = "glpat-fixture-gitops-0001";
  await setRemoteToken("origin", token);
  gitLogger().error({ op: "fixture.push", remote: "origin", error: { code: "AUTH", message: `remote: HTTP Basic: Access denied for ${token}` } });
  gitLogger().debug({ op: "fixture.fetch", remote: "origin", error: { code: "X", message: `token ${token} rejected` } });
  await gitLogger().flush();
  const log = readFileSync(join(env.dir, "logs", "git-ops.log"), "utf8");
  expect(log).toContain("fixture.push");
  expect(log).toContain("fixture.fetch");
  expect(log).not.toContain(token);
  expect(log).toContain("Access denied for [redacted]");
});
