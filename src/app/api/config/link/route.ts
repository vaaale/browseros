import { NextRequest, NextResponse } from "next/server";
import { checkSettingsLink, SettingsLinkRefusedError } from "@/lib/config/settings-link";
import { readJsonBody } from "@/lib/http/json-body";

export const dynamic = "force-dynamic";

// POST /api/config/link — may Settings be opened at this page? (068 ADR-9.)
// A thin delegate: the body is the app's `settings.open` params, verbatim, and
// `checkSettingsLink` is the one judge. Answers the normalized link, or the
// refusal by name.
export async function POST(req: NextRequest) {
  const parsed = await readJsonBody(req);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  try {
    return NextResponse.json({ link: await checkSettingsLink(parsed.body) });
  } catch (err) {
    if (err instanceof SettingsLinkRefusedError) {
      return NextResponse.json({ error: err.message, name: err.name }, { status: err.status });
    }
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}
