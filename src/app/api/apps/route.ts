import { NextRequest, NextResponse } from "next/server";
import { listInstalledApps, installItem } from "@/lib/apps/store";
import { uninstallItem, purgeItem } from "@/system/items/uninstall";
import { getConversationActiveFeatureBranch } from "@/lib/agent/conversations-server";
import { decodeJsonItemFiles, type ItemFiles } from "@/lib/apps/item-files";

export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json({ apps: await listInstalledApps() });
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    if (!body.name) return NextResponse.json({ error: "name is required" }, { status: 400 });

    // Accept a full item-root-relative files map (multi-facet: app/, services/,
    // config/, ...) — a string value is text, { "base64": "…" } is bytes — or a
    // convenience single html string (wrapped as the app facet).
    const files: ItemFiles =
      body.files != null
        ? decodeJsonItemFiles(body.files)
        : body.html
          ? { "app/index.html": String(body.html) }
          : {};
    const entry = typeof body.entry === "string" && body.entry.trim() ? body.entry.trim() : undefined;

    // Pass the icon through only if the caller DECLARED one. Substituting
    // pickIcon() here made every install look like it declared an icon, so the
    // guess was persisted into app.json and shadowed the item's catalog entry
    // from then on. The guess is applied at read time instead (readApp).
    const icon = body.icon ? String(body.icon) : undefined;
    // Authoring an app through this endpoint is always branch work, so the
    // branch is always required and the install always drafts. `draft` used to
    // be read from the request body, which made the branch requirement
    // client-optional: any caller could send `draft:false` and install straight
    // onto the live root, defeating the gate. It is not a client decision.
    //
    // The branch is resolved from the conversation SERVER-side — a
    // client-supplied branch name is never trusted, matching the rule that
    // branch selection is not a tool parameter.
    const branch = await getConversationActiveFeatureBranch(String(body.conversationId ?? ""));
    if (!branch) {
      return NextResponse.json(
        { error: "Installing an app needs an active feature branch — call dev_branch_request to set one up, then retry." },
        { status: 400 },
      );
    }
    const result = await installItem({ name: String(body.name), icon, files, entry }, { draft: true, branch });
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}

// Uninstall by default — the ONE uninstall (057 FR-005c): plugin, hook sets,
// service, consent and link; ?purge=1 also deletes an owned item's files.
// Returns the remaining apps and any warnings — problems that did not stop the
// uninstall but the user must hear about (055 D-5).
export async function DELETE(req: NextRequest) {
  const url = new URL(req.url);
  const id = url.searchParams.get("id");
  if (!id) return NextResponse.json({ error: "id query param required" }, { status: 400 });
  const flag = (name: string) => url.searchParams.get(name) === "1" || url.searchParams.get(name) === "true";
  const purge = flag("purge");
  const deleteData = flag("deleteData");
  try {
    const result = purge ? await purgeItem(id, { deleteData }) : await uninstallItem(id, { deleteData });
    return NextResponse.json({ apps: await listInstalledApps(), ...result });
  } catch (err) {
    // e.g. purging an item whose service is still installed
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}

// Uninstall is final under 035 — an uninstalled app is gone, and reinstalling
// is a Marketplace action. There is no restore endpoint.
