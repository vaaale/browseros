import { execFileSync } from "child_process";
import { existsSync, mkdirSync, readdirSync } from "fs";
import { join } from "path";
import type { APIRequestContext, APIResponse } from "@playwright/test";

export async function installMarketplaceFixture(request: APIRequestContext, id: string, itemId: string): Promise<APIResponse> {
  const data = { op: "install-item", id, itemId };
  const asked = await request.post("/api/marketplace", { data });
  if (asked.status() !== 409) return asked;
  const { code, commit } = await asked.json();
  if (code !== "plugin-consent-required" || typeof commit !== "string") return asked;
  return request.post("/api/marketplace", { data: { ...data, trust: true, commit } });
}

// The user's own marketplace an e2e fixture writes its items into (071: every
// own item lives in one, under `<dataDir>/user-marketplaces/<id>/`).
//
// The rig's own marketplace when it has one — the FIRST, by id, so every spec
// agrees on which. Only a data dir with none gets `e2e-own`: adding a second
// marketplace to one that already has a marketplace would make every "new app"
// flow in the suite ask which, and turn unrelated specs into picker tests.

const E2E_MARKETPLACE = "e2e-own";

export function e2eMarketplace(dataDir: string): { id: string; root: string } {
  const base = join(dataDir, "user-marketplaces");
  const existing = existsSync(base)
    ? readdirSync(base, { withFileTypes: true })
        .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && existsSync(join(base, e.name, ".git")))
        .map((e) => e.name)
        .sort()
    : [];
  const id = existing[0] ?? E2E_MARKETPLACE;
  const root = join(base, id);
  if (!existing.length) {
    mkdirSync(root, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
    execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@local", "commit", "-q", "--allow-empty", "-m", "e2e marketplace"], { cwd: root });
  }
  return { id, root };
}
