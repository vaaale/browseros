import { NextRequest, NextResponse } from "next/server";
import {
  getPluginsForSettings,
  savePluginSettings,
  setPluginOrder,
  ensureDefaultPlugins,
  PluginSettingsRefusedError,
} from "@/lib/plugins/settings";
import { readJsonBody } from "@/lib/http/json-body";
import { logger } from "@/lib/logging";

// Register the built-in plugins at module load so the Settings UI sees them
// without waiting for a run to start.
import "@/plugins/builtins";

export const dynamic = "force-dynamic";

// Settings → Hooks. A thin delegate: the body is read and its types checked
// here (057 G-3 — a malformed body or a wrong type is the caller's 400, not a
// 500); everything else is src/lib/plugins/settings.ts.

const bad = (error: string) => NextResponse.json({ error }, { status: 400 });

function failed(what: string, err: unknown) {
  if (err instanceof PluginSettingsRefusedError) return bad(err.message);
  logger().error("plugins.api", `${what} failed`, err);
  return NextResponse.json({ error: (err as Error).message }, { status: 500 });
}

export async function GET() {
  try {
    await ensureDefaultPlugins();
    return NextResponse.json(await getPluginsForSettings());
  } catch (err) {
    return failed("GET /api/plugins", err);
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export async function PATCH(req: NextRequest) {
  const parsed = await readJsonBody(req);
  if (!parsed.ok) return bad(parsed.error);
  const body = parsed.body;
  if (!isObject(body)) return bad("the body must be a JSON object");
  const { pluginId, active, config, order } = body;
  if (typeof pluginId !== "string" || !pluginId) return bad("pluginId must be a non-empty string");
  if (active !== undefined && typeof active !== "boolean") return bad("active must be true or false");
  if (order !== undefined && !(typeof order === "number" && Number.isSafeInteger(order) && order >= 0)) {
    return bad("order must be a position: an integer, 0 or more");
  }
  if (config !== undefined && !isObject(config)) return bad("config must be a JSON object");
  try {
    await savePluginSettings(pluginId, { active, config, order });
    return NextResponse.json({ ok: true });
  } catch (err) {
    return failed("PATCH /api/plugins", err);
  }
}

export async function PUT(req: NextRequest) {
  const parsed = await readJsonBody(req);
  if (!parsed.ok) return bad(parsed.error);
  const orderedIds = isObject(parsed.body) ? parsed.body.orderedIds : undefined;
  if (!Array.isArray(orderedIds) || !orderedIds.every((id) => typeof id === "string")) {
    return bad("orderedIds must be a list of hook set ids");
  }
  try {
    await setPluginOrder(orderedIds);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return failed("PUT /api/plugins", err);
  }
}
