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
  "plugin",
  "voice",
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
    await cleanup();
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
    await cleanup();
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
    await cleanup();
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
    await cleanup();
  }
});

// ── The `plugin` capability, and declaration gating declared once (spec 057
// FR-019, FR-021; design §3.10, §8 row 31) ───────────────────────────────────
// `plugin` lets an app call its OWN item's plugin and hear its events — a trust
// grant like `assistant`, so it is declaration-gated the same way. The gating
// was a policy written twice: the route's DECLARATION_GATED and AppsTab's
// `requiresDeclaration` flags.

import { readdirSync, statSync } from "fs";
import { relative } from "path";

test("the plugin capability is refused unless the app declares it, and granted when it does", async () => {
  const { dir, cleanup } = useTestDataDir("caps-plugin");
  try {
    installApp(dir, "quiet", { entry: "src/main.tsx" });
    const refused = (await (await put("quiet", ["storage", "plugin"])).json()) as { rejected?: string[] };
    expect(refused.rejected).toEqual(["plugin"]);
    expect(grantFile(dir, "quiet")).toEqual(["storage"]);

    installApp(dir, "role-play", { entry: "src/main.tsx", capabilities: ["plugin"] });
    const granted = (await (await put("role-play", ["plugin"])).json()) as { rejected?: string[] };
    expect(granted.rejected).toBeUndefined();
    expect(grantFile(dir, "role-play")).toEqual(["plugin"]);
  } finally {
    await cleanup();
  }
});

// ── The `voice` capability (spec 061 FR-006, C-3) ────────────────────────────
// Speech is heard by everyone in the room, so — like `assistant` and `plugin` —
// only an app whose app.json says it speaks can be granted it.

test("the voice capability is refused unless the app declares it, and granted when it does", async () => {
  const { dir, cleanup } = useTestDataDir("caps-voice");
  try {
    installApp(dir, "quiet", { entry: "src/main.tsx" });
    const refused = (await (await put("quiet", ["storage", "voice"])).json()) as { rejected?: string[] };
    expect(refused.rejected).toEqual(["voice"]);
    expect(grantFile(dir, "quiet")).toEqual(["storage"]);

    installApp(dir, "role-play", { entry: "src/main.tsx", capabilities: ["assistant", "voice"] });
    const granted = (await (await put("role-play", ["assistant", "voice"])).json()) as { rejected?: string[] };
    expect(granted.rejected).toBeUndefined();
    expect(grantFile(dir, "role-play").sort()).toEqual(["assistant", "voice"]);
  } finally {
    await cleanup();
  }
});

test("a body that is not JSON is a 400 that says so", async () => {
  const { dir, cleanup } = useTestDataDir("caps-bad-body");
  try {
    installApp(dir, "editor", { entry: "src/main.tsx" });
    const res = await PUT(new Request("http://t/api/apps/editor/capabilities", { method: "PUT", body: "{not json" }) as never, {
      params: Promise.resolve({ id: "editor" }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/JSON/);
  } finally {
    await cleanup();
  }
});

test("which capabilities need a declaration is stated once, beside the capability list", () => {
  const SRC = join(__dirname, "..", "..", "src");
  const walk = (d: string): string[] =>
    readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : /\.(ts|tsx)$/.test(n) ? [join(d, n)] : []));
  const copies = walk(SRC)
    .filter((f) => /requiresDeclaration|DECLARATION_GATED\b|DECLARATION_GATED_CAPABILITIES\s*[:=]/.test(readFileSync(f, "utf8")))
    .map((f) => relative(SRC, f).split("\\").join("/"));
  expect(copies).toEqual(["os/types.ts"]);
});
