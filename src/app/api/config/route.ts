import { NextRequest, NextResponse } from "next/server";
import { listConfigSchemas, getRegistration } from "@/lib/config/registry";
import { logger } from "@/lib/logging";
import { coerceMapField } from "@/lib/config/map-field";
import { isBlankSecret, maskConfigValues } from "@/lib/config/mask";
import type { ConfigField, ConfigSchemaView } from "@/lib/config/types";

export const dynamic = "force-dynamic";

function coerce(fields: ConfigField[], input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    if (!(f.key in input)) continue;
    const v = input[f.key];
    if (f.secret && isBlankSecret(v)) continue; // a blank secret keeps the stored one
    if (f.type === "number") {
      const n = Number(v);
      if (!Number.isNaN(n) && v !== "") out[f.key] = n;
    } else if (f.type === "boolean") {
      out[f.key] = !!v;
    } else if (f.type === "map") {
      out[f.key] = coerceMapField(f.key, v);
    } else {
      out[f.key] = v;
    }
  }
  return out;
}

export async function GET() {
  const schemas: ConfigSchemaView[] = [];
  for (const schema of listConfigSchemas()) {
    // A plugin schema without a resolvable registration means the plugin
    // was unregistered between listConfigSchemas() and now (or is otherwise
    // stale). Skip rather than 500 the whole Settings page.
    const reg = getRegistration(schema.namespace);
    if (!reg) continue;
    let raw: Record<string, unknown>;
    try {
      raw = await reg.load();
    } catch (err) {
      // One namespace whose settings cannot be read must not take the whole
      // Settings window down with it: the failure travels with that schema and
      // its tab shows it, while every other namespace loads normally.
      const loadError = (err as Error).message;
      logger().error("config.api", `could not load settings namespace ${schema.namespace}`, undefined, { error: loadError });
      schemas.push({ ...schema, values: {}, secretsSet: {}, loadError });
      continue;
    }
    schemas.push({ ...schema, ...maskConfigValues(schema.fields, raw) });
  }
  return NextResponse.json({ schemas });
}

export async function PATCH(req: NextRequest) {
  try {
    const body = await req.json();
    const namespace = String(body.namespace ?? "");
    const reg = getRegistration(namespace);
    if (!reg) return NextResponse.json({ error: `Unknown config namespace: ${namespace}` }, { status: 400 });
    const patch = coerce(reg.schema.fields, (body.values ?? {}) as Record<string, unknown>);
    await reg.save(patch);
    const raw = await reg.load();
    return NextResponse.json({ namespace, ...maskConfigValues(reg.schema.fields, raw) });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
