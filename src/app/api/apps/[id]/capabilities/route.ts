import { NextRequest, NextResponse } from "next/server";
import { readApp, readDeclaredCapabilities, setAppCapabilities } from "@/lib/apps/store";
import { APP_CAPABILITIES, DECLARATION_GATED_CAPABILITIES, type AppCapability } from "@/os/types";
import { readJsonBody } from "@/lib/http/json-body";

export const dynamic = "force-dynamic";

/** Derived from the one list in `@/os/types`, never re-typed here: PUT drops
 *  every capability not in this set, so a copy that falls behind the union does
 *  not reject the grant — it quietly takes the capability away. That is how
 *  `storage` came to be revoked from an app the moment any other capability was
 *  toggled (tests/apps/app-capabilities-route.test.ts). */
const VALID_CAPS = new Set<AppCapability>(APP_CAPABILITIES);

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  const app = await readApp(id);
  if (!app) return NextResponse.json({ error: "App not found" }, { status: 404 });
  // `declared` is what the app's manifest ASKS for; `capabilities` is what BOS
  // has GRANTED. Settings needs both to render a declaration-gated row only
  // where it's relevant (ADR-6).
  return NextResponse.json({
    id,
    capabilities: app.capabilities ?? [],
    declared: await readDeclaredCapabilities(id),
  });
}

export async function PUT(req: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  const parsed = await readJsonBody<{ capabilities?: unknown }>(req);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const body = parsed.body;
  if (!Array.isArray(body?.capabilities)) {
    return NextResponse.json({ error: "capabilities must be an array" }, { status: 400 });
  }
  const requested = (body.capabilities as string[]).filter((c): c is AppCapability =>
    VALID_CAPS.has(c as AppCapability),
  );

  const declared = new Set(await readDeclaredCapabilities(id));
  // DECLARATION-GATED capabilities (040 ADR-6): enforced here — not only in the
  // Settings UI — so a direct API call can't bypass it.
  const rejected = requested.filter((c) => DECLARATION_GATED_CAPABILITIES.has(c) && !declared.has(c));
  const caps = requested.filter((c) => !rejected.includes(c));

  const manifest = await setAppCapabilities(id, caps);
  if (!manifest) return NextResponse.json({ error: "App not found" }, { status: 404 });
  if (rejected.length > 0) {
    return NextResponse.json({
      app: manifest,
      rejected,
      warning:
        `Not granted: ${rejected.join(", ")} — this app's app.json does not declare ` +
        `${rejected.length > 1 ? "these capabilities" : "this capability"}.`,
    });
  }
  return NextResponse.json({ app: manifest });
}
