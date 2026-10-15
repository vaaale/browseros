import { NextRequest, NextResponse } from "next/server";
import {
  appStorageFile,
  appStorageKeys,
  getAppStorageItem,
  readAppStorage,
  removeAppStorageItem,
  setAppStorageItem,
} from "@/lib/apps/app-storage";

// Per-app persistent key/value store (028) backing the SDK `storage` capability
// and the localStorage shim. Validation and dispatch only — the store itself
// (and the per-app serialization that keeps two concurrent writes from erasing
// each other) lives in @/lib/apps/app-storage.
export const dynamic = "force-dynamic";

/** Full snapshot for an app — used by the localStorage shim's synchronous hydrate. */
export async function GET(req: NextRequest) {
  const file = appStorageFile(new URL(req.url).searchParams.get("app") ?? "");
  if (!file) return NextResponse.json({ error: "invalid app id" }, { status: 400 });
  try {
    return NextResponse.json({ data: await readAppStorage(file) });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}

export async function POST(req: NextRequest) {
  let body: { app?: string; op?: string; key?: unknown; value?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const file = appStorageFile(body.app ?? "");
  if (!file) return NextResponse.json({ error: "invalid app id" }, { status: 400 });

  try {
    switch (body.op) {
      case "get":
        return NextResponse.json({ result: await getAppStorageItem(file, String(body.key)) });
      case "keys":
        return NextResponse.json({ result: await appStorageKeys(file) });
      case "set":
        await setAppStorageItem(file, String(body.key), String(body.value ?? ""));
        return NextResponse.json({ result: { ok: true } });
      case "remove":
        await removeAppStorageItem(file, String(body.key));
        return NextResponse.json({ result: { ok: true } });
      default:
        return NextResponse.json({ error: `unknown op: ${body.op}` }, { status: 400 });
    }
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
