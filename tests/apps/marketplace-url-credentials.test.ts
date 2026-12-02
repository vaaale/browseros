// A marketplace URL may not carry credentials.
//
// REPRODUCTION (read on `claude`, 2026-11-29): the URL allow-list is
//
//     if (/^https:\/\/[^\s]+$/i.test(u)) return u;
//
// so `https://alice:<token>@host/repo.git` was accepted, cloned, stored in plain
// text in `data/config/marketplaces.json` (`url`), logged at debug ("cloning
// marketplace", { url }) and sent to every browser by GET /api/marketplace. A URL
// with userinfo is now refused before anything runs, saying why, without
// repeating the secret: private marketplaces come later, through git-remotes.
//
// Through POST /api/marketplace, the Marketplace app's "Add marketplace by git
// URL". The host is a closed loopback port, so the unfixed code's clone fails
// at once instead of reaching the network.
//
//   npm run test:unit -- tests/apps/marketplace-url-credentials.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, readdirSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { POST } from "../../src/app/api/marketplace/route";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("marketplace-url-credentials");
});
test.afterEach(async () => {
  await env.cleanup();
});

for (const url of [
  "https://alice:s3cr3t-token@127.0.0.1:9/acme/market.git",
  "https://s3cr3t-token@127.0.0.1:9/acme/market.git",
  "http://alice:s3cr3t-token@127.0.0.1:9/acme/market.git",
]) {
  test(`${url.split("@")[0].replace("s3cr3t-token", "<token>")}@… is refused, saying why, without repeating the secret`, async () => {
    const res = await POST(new NextRequest("http://bos.test/api/marketplace", { method: "POST", body: JSON.stringify({ op: "add", url }) }));
    const body = (await res.json()) as { error?: string };

    expect(res.status).toBe(400);
    expect(body.error).toMatch(/credentials/);
    expect(body.error).not.toContain("s3cr3t-token");
    expect(existsSync(join(env.dir, "config", "marketplaces.json"))).toBe(false);
    expect(existsSync(join(env.dir, "marketplace")) ? readdirSync(join(env.dir, "marketplace")) : []).toEqual([]);
  });
}
