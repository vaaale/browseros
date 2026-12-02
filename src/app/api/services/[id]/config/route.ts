import { NextRequest, NextResponse } from "next/server";
import { serviceRegistry } from "@/core/service/ServiceRegistry";
import { patchServiceConfig, readServiceConfig } from "@/core/service/service-config";
import { supervisorEnabled } from "@/lib/devharness/supervisor";
import { readJsonBody } from "@/lib/http/json-body";
import { logger } from "@/lib/logging";

export const dynamic = "force-dynamic";

// A thin delegate over src/core/service/service-config.ts: the service's config
// files with its declared secrets masked, and the runtime state. A damaged file
// is a 500 naming it.

// GET — every <name>.json config file in the service's config directory
// (excluding runtime.json, which is manager-owned) plus the runtime state.
export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  try {
    const def = serviceRegistry().getService(id);
    if (!def) return NextResponse.json({ error: "unknown or not-installed service" }, { status: 404 });

    const { configFiles, runtime } = await readServiceConfig(def);

    // A service's own port generally isn't reachable directly once BOS is
    // deployed behind a reverse proxy (only the Supervisor's public port is
    // exposed/TLS-terminated there) — see docs/dev/apps/services.md §11. Under
    // the Supervisor, tell the client to connect through its already-exposed
    // port instead (tools/supervisor/supervisor.mjs's proxyServiceUpgrade for
    // WebSocket traffic, proxyServiceHttp for everything else — e.g. a WebDAV
    // service's PROPFIND/MKCOL/COPY/MOVE, which a Next.js route handler can't
    // express). Both are absent under plain `npm run dev` (no Supervisor in
    // front), where direct host:port access already works fine.
    const wsPath = supervisorEnabled() ? `/__supervisor/services/${id}/ws` : null;
    const httpPath = supervisorEnabled() ? `/__supervisor/services/${id}/` : null;

    return NextResponse.json({
      configFiles,
      runtime,
      // Always writable (035 FR-004): config is BOS-owned state under
      // dataDir()/system/config/<id>/, seeded from the item's defaults — never the
      // item's own folder. The old "read-only when from a marketplace" rule existed
      // because installing used to COPY the item into the user's marketplace, so a marketplace
      // item's config sat in a read-only clone. Nothing is copied now. Kept in the
      // response so the client contract is unchanged.
      readOnly: false,
      configSchema: def.manifest.configSchema ?? null,
      secretFields: def.manifest.secretFields ?? [],
      wsPath,
      httpPath,
    });
  } catch (err) {
    logger().error("services.api", `GET /api/services/${id}/config failed`, err);
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}

// PATCH { file: string, patch: Record<string, unknown> } — auto-save: merges
// `patch` into <configDirPath>/<file>.json directly, no Save button (FR-032).
export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const parsed = await readJsonBody(req);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const { file, patch } = (parsed.body ?? {}) as { file?: string; patch?: Record<string, unknown> };
  try {
    const def = serviceRegistry().getService(id);
    if (!def) return NextResponse.json({ error: "unknown or not-installed service" }, { status: 404 });

    if (!file || !/^[a-zA-Z0-9._-]+$/.test(file) || file === "runtime") {
      return NextResponse.json({ error: "invalid or reserved config file name" }, { status: 400 });
    }
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      return NextResponse.json({ error: "patch object is required" }, { status: 400 });
    }

    const { values, secretsSet } = await patchServiceConfig(def, file, patch);
    return NextResponse.json({ ok: true, values, secretsSet });
  } catch (err) {
    logger().error("services.api", `PATCH /api/services/${id}/config failed`, err);
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}
