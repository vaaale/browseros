// The capability route's own allowlist had drifted from the AppCapability
// union: `VALID_CAPS` in src/app/api/apps/[id]/capabilities/route.ts listed six
// of the eight, omitting "storage" (and "services:read" alongside it in spirit —
// that one is there). PUT filters the request through that set:
//
//     const requested = (body.capabilities as string[]).filter((c) =>
//       VALID_CAPS.has(c as AppCapability));
//
// so granting ONE new capability to an app in Settings silently REVOKED its
// storage grant — the UI sends the whole desired set, storage fell out of it,
// and `writeCapabilities` persisted the smaller list. For the Agentic Text
// Editor (per-app KV holds its open documents, its settings and its custom-style
// registry) turning on "assistant" would have dropped the registry's only
// durable home, which `services/bos.ts` reports as a degraded grant and silently
// falls back to localStorage for.
//
// Driven through the route handler, because the failure is IN the handler's
// validation — a store-level test would have passed throughout.
//   npm run test:unit -- tests/apps/app-capabilities-route.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "fs";
import { useTestDataDir } from "../services/_test-env";
import { GET, PUT } from "../../src/app/api/apps/[id]/capabilities/route";
import type { AppCapability } from "../../src/os/types";

/** Every capability the type system admits — the set the route must accept. */
const ALL_CAPABILITIES: AppCapability[] = [
  "fs:read",
  "fs:write",
  "settings:read",
  "notify",
  "window:title",
  "storage",
  "services:read",
  "assistant",
];

/** Install an item the only way an install is recorded: one `system/<id>`
 *  symlink to the item directory (035-install-by-symlink). */
function installApp(dataDir: string, id: string, manifest: Record<string, unknown>): string {
  const itemPath = join(dataDir, "user-apps", "items", id);
  mkdirSync(join(itemPath, "app"), { recursive: true });
  writeFileSync(join(itemPath, "app", "app.json"), JSON.stringify({ id, name: id, ...manifest }, null, 2));
  mkdirSync(join(dataDir, "system"), { recursive: true });
  symlinkSync(itemPath, join(dataDir, "system", id));
  return itemPath;
}

function grantFile(dataDir: string, id: string): AppCapability[] {
  const raw = readFileSync(join(dataDir, "system", "config", id, "capabilities.json"), "utf8");
  return (JSON.parse(raw) as { capabilities: AppCapability[] }).capabilities;
}

function put(id: string, capabilities: string[]) {
  return PUT(
    new Request(`http://t/api/apps/${id}/capabilities`, {
      method: "PUT",
      body: JSON.stringify({ capabilities }),
    }) as never,
    { params: Promise.resolve({ id }) },
  );
}

test("granting a capability does not revoke the app's storage grant", async () => {
  const { dir, cleanup } = useTestDataDir("caps-storage");
  try {
    installApp(dir, "editor", { entry: "src/main.tsx", capabilities: ["assistant"] });

    // What the Settings toggle sends: the app's current grants plus the new one.
    const res = await put("editor", ["fs:read", "fs:write", "storage", "window:title", "notify", "assistant"]);
    expect(res.status).toBe(200);

    const stored = grantFile(dir, "editor");
    expect(stored, "storage must survive a grant edit").toContain("storage");
    expect(stored).toContain("assistant");
    expect(stored.length).toBe(6);
  } finally {
    cleanup();
  }
});

test("every capability in the AppCapability union is grantable", async () => {
  const { dir, cleanup } = useTestDataDir("caps-union");
  try {
    // Declared, so the declaration-gated ones are not rejected on that ground.
    installApp(dir, "everything", { entry: "src/main.tsx", capabilities: ALL_CAPABILITIES });

    const res = await put("everything", ALL_CAPABILITIES);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rejected?: string[] };
    expect(body.rejected ?? []).toEqual([]);

    // A capability the route drops is one a user can never turn on — and the
    // UI gives no sign, because the PUT succeeds.
    expect(grantFile(dir, "everything").sort()).toEqual([...ALL_CAPABILITIES].sort());
  } finally {
    cleanup();
  }
});

test("an undeclared assistant grant is still refused, and reported", async () => {
  const { dir, cleanup } = useTestDataDir("caps-gate");
  try {
    installApp(dir, "quiet", { entry: "src/main.tsx" });

    const res = await put("quiet", ["storage", "assistant"]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rejected?: string[]; warning?: string };
    expect(body.rejected, "the declaration gate is the point — it must still hold").toEqual(["assistant"]);
    expect(body.warning).toContain("assistant");
    expect(grantFile(dir, "quiet")).toEqual(["storage"]);
  } finally {
    cleanup();
  }
});

test("GET reports granted and declared separately", async () => {
  const { dir, cleanup } = useTestDataDir("caps-get");
  try {
    installApp(dir, "reader", { entry: "src/main.tsx", capabilities: ["assistant", "storage"] });
    await put("reader", ["storage"]);

    const res = await GET(new Request("http://t/api/apps/reader/capabilities") as never, {
      params: Promise.resolve({ id: "reader" }),
    });
    const body = (await res.json()) as { capabilities: string[]; declared: string[] };
    expect(body.capabilities).toEqual(["storage"]);
    expect(body.declared.sort()).toEqual(["assistant", "storage"]);
  } finally {
    cleanup();
  }
});
