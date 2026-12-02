import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/lib/http/json-body";
import { appStorage } from "@/lib/apps/app-storage";

// Per-app persistent key/value store (028) backing the SDK `storage` capability
// and the localStorage shim. Validation and dispatch only — the store itself
// (and the per-app serialization that keeps two concurrent writes from erasing
// each other) lives in @/lib/apps/app-storage.
export const dynamic = "force-dynamic";

/** Full snapshot for an app — used by the localStorage shim's synchronous hydrate. */
export async function GET(req: NextRequest) {
  const store = appStorage(new URL(req.url).searchParams.get("app") ?? "");
  if (!store) return NextResponse.json({ error: "invalid app id" }, { status: 400 });
  try {
    return NextResponse.json({ data: await store.read() });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}

export async function POST(req: NextRequest) {
  const bodyResult = await readJsonBody<{ app?: string; op?: string; key?: unknown; value?: unknown }>(req);
  if (!bodyResult.ok) return NextResponse.json({ error: bodyResult.error }, { status: 400 });
  const body: { app?: string; op?: string; key?: unknown; value?: unknown } = bodyResult.body;
  const store = appStorage(body.app ?? "");
  if (!store) return NextResponse.json({ error: "invalid app id" }, { status: 400 });

  try {
    switch (body.op) {
      case "get":
        return NextResponse.json({ result: await store.get(String(body.key)) });
      case "keys":
        return NextResponse.json({ result: await store.keys() });
      case "set":
        await store.set(String(body.key), String(body.value ?? ""));
        return NextResponse.json({ result: { ok: true } });
      case "remove":
        await store.remove(String(body.key));
        return NextResponse.json({ result: { ok: true } });
      default:
        return NextResponse.json({ error: `unknown op: ${body.op}` }, { status: 400 });
    }
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
