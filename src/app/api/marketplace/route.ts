import { NextRequest, NextResponse } from "next/server";
import { ItemOriginRefusedError, ItemCodeChangeConsentError } from "@/system/items/origin-opt-in";
import { uninstallItem } from "@/system/items/uninstall";
import { readJsonBody } from "@/lib/http/json-body";
import {
  listCatalog,
  addMarketplace,
  removeMarketplace,
  syncMarketplace,
  adoptSpec,
  installSkill,
  installMarketplaceItem,
} from "@/lib/marketplace/client";
import { listInstalledItems } from "@/system/items/installed";
import { requestBranch } from "@/lib/specs/request-branch";

// Marketplace API (028). GET lists registered marketplaces + their items; POST
// carries an `op` (add / remove / sync / adopt-spec). All heavy lifting +
// validation lives in the client; this is a thin, error-safe boundary.
export const dynamic = "force-dynamic";

/** Ids of every installed item, from the one shared scanner (035) — the only
 *  answer to "is this installed" that works for a facet with no registry of its
 *  own, such as a plugin. */
async function listInstalledItemIds(): Promise<string[]> {
  return (await listInstalledItems()).filter((i) => !i.broken).map((i) => i.id);
}

export async function GET() {
  // installedItemIds travels ALONGSIDE the catalog rather than as a flag on each
  // item: MarketplaceItem is the manifest's own schema and gets serialized back to
  // disk, so runtime state must never be attached to it.
  const [marketplaces, installedItemIds] = await Promise.all([listCatalog(), listInstalledItemIds()]);
  return NextResponse.json({ marketplaces, installedItemIds });
}

interface MarketplaceOpBody {
  op?: string;
  url?: string;
  id?: string;
  itemId?: string;
  modules?: string[];
  /** adopt-spec: the conversation whose active feature branch the fork is written on. */
  conversationId?: string;
  /** The user's consent to run an item's server code (057 FR-005a). */
  trust?: unknown;
  commit?: unknown;
  /** Uninstall: also delete the item's data (057 FR-013). */
  deleteData?: unknown;
}

export async function POST(req: NextRequest) {
  const bodyResult = await readJsonBody<MarketplaceOpBody>(req);
  if (!bodyResult.ok) return NextResponse.json({ error: bodyResult.error }, { status: 400 });
  const body: MarketplaceOpBody = bodyResult.body;
  try {
    switch (body.op) {
      case "add":
        if (!body.url) return NextResponse.json({ error: "url is required" }, { status: 400 });
        return NextResponse.json({ marketplace: await addMarketplace(body.url) });
      case "remove":
        if (!body.id) return NextResponse.json({ error: "id is required" }, { status: 400 });
        await removeMarketplace(body.id);
        return NextResponse.json({ ok: true });
      case "sync":
        if (!body.id) return NextResponse.json({ error: "id is required" }, { status: 400 });
        return NextResponse.json({ ok: true, ...(await syncMarketplace(body.id, { trust: body.trust === true, commit: body.commit })) });
      case "adopt-spec":
        if (!body.id || !body.itemId) {
          return NextResponse.json({ error: "id and itemId are required" }, { status: 400 });
        }
        // The fork is a new item in one of the user's marketplaces, written on the active
        // feature branch of the caller's CONVERSATION, resolved here — never a branch the
        // request names (005 FR-012) — like any other spec write (adoptSpec refuses without one).
        return NextResponse.json({
          adopted: await adoptSpec(body.id, body.itemId, { branch: await requestBranch(body.conversationId) }),
        });
      case "install-item":
        if (!body.id || !body.itemId) {
          return NextResponse.json({ error: "id and itemId are required" }, { status: 400 });
        }
        // 048 FR-006: `modules` is the user's module selection for a method
        // pack. Absent for every other item kind.
        return NextResponse.json({
          installed: await installMarketplaceItem(body.id, body.itemId, {
            modules: Array.isArray(body.modules) ? body.modules : undefined,
            trust: body.trust === true,
            commit: body.commit,
          }),
        });
      case "install-skill":
        if (!body.id || !body.itemId) {
          return NextResponse.json({ error: "id and itemId are required" }, { status: 400 });
        }
        return NextResponse.json({ installed: await installSkill(body.id, body.itemId) });
      case "uninstall-item":
        if (!body.itemId) return NextResponse.json({ error: "itemId is required" }, { status: 400 });
        return NextResponse.json({ ok: true, ...(await uninstallItem(body.itemId, { deleteData: body.deleteData === true })) });
      default:
        return NextResponse.json({ error: `unknown op: ${body.op}` }, { status: 400 });
    }
  } catch (err) {
    // A refusal for lack of consent is a question, not a failure: the
    // Marketplace shows its consent dialog and repeats the request with
    // `trust: true` (057 FR-005a). The server is the only place that decides.
    // An install's question also lists the capabilities a third-party app
    // declares, which the answer grants (035).
    if (err instanceof ItemCodeChangeConsentError) {
      return NextResponse.json({ error: err.message, code: err.code, marketplaceId: err.marketplaceId, items: err.items, commit: err.commit }, { status: 409 });
    }
    if (err instanceof ItemOriginRefusedError) {
      return NextResponse.json(
        { error: err.message, code: err.code, itemId: err.itemId, itemName: err.itemName, marketplaceId: err.marketplaceId, ships: err.ships, uses: err.uses, capabilities: err.capabilities, commit: err.commit },
        { status: 409 },
      );
    }
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
