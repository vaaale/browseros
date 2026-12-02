import { NextResponse } from "next/server";
import { marketplaceChoices, marketplaceOfItem, getWritableMarketplace } from "@/lib/marketplace/writable";
import { getBranchScope, normalizeItemId } from "@/lib/specs/branch-scope";

export const dynamic = "force-dynamic";

/** What the branch card needs to ask — or not ask — which marketplace (071,
 *  FR-031; mockup screen 1):
 *   - `marketplaces`: the ones a new app can be created in;
 *   - `home` (with `?item=`): where that item already lives, or null — an
 *     existing item's marketplace is stated, never asked;
 *   - `branchMarketplace` (with `?branch=`): the marketplace that branch is tied
 *     to, or null. */
export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const item = q.get("item");
  const branch = q.get("branch");
  const brief = (m: { id: string; label: string } | null) => (m ? { id: m.id, label: m.label } : null);
  let branchMarketplace: { id: string; label: string } | null = null;
  if (branch) {
    const scope = await getBranchScope(branch);
    if (scope?.kind === "marketplace-item") branchMarketplace = brief(await getWritableMarketplace(scope.marketplaceId));
  }
  return NextResponse.json({
    marketplaces: await marketplaceChoices(),
    ...(item ? { home: brief(await marketplaceOfItem(normalizeItemId(item))) } : {}),
    ...(branch ? { branchMarketplace } : {}),
  });
}
