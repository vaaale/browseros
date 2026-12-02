// The branch card's DECISIONS (071, FR-031; mockup screen 1) — framework-free,
// so the unit suite can pin them (tests/components/branch-card-model.test.ts);
// FeatureBranchCard (ElicitationCards.tsx) renders what this returns.
//
// The card asks "which marketplace?" ONLY when it is genuinely ambiguous: a
// new app, more than one marketplace of the user's, none determined. An
// existing app's marketplace is where it lives — stated, never asked. With
// exactly one there is nothing to choose; with none there is nowhere to go.

/** What the server says (GET /api/marketplace/writable). */
export interface MarketplaceContext {
  marketplaces: Array<{ id: string; label: string; itemCount: number }>;
  home?: { id: string; label: string } | null;
  branchMarketplace?: { id: string; label: string } | null;
}

export interface BranchCardModel {
  /** loading: an item card waiting for the marketplaces; no-marketplace: an
   *  app with nowhere to go; ready: everything else. */
  state: "loading" | "no-marketplace" | "ready";
  /** Show the "Create it in" picker. */
  asking: boolean;
  /** The marketplace to SEND — only when the user picked one: an existing
   *  app's and a lone marketplace are the server's to resolve. */
  marketplaceId?: string;
  willBranch: string;
  canCreate: boolean;
}

export function branchCardModel(input: {
  scope: string;
  scopeId: string;
  /** The card's current pick (pre-selected from what the agent named). */
  picked: string;
  named: string;
  ctx: MarketplaceContext | null;
}): BranchCardModel {
  const { scope, scopeId, picked, ctx } = input;
  const forItem = scopeId ? ` (for "${scopeId}")` : "";
  if (scope === "bos-core") return { state: "ready", asking: false, willBranch: "BrowserOS's source and user-specs", canCreate: true };
  if (scope === "repository") return { state: "ready", asking: false, willBranch: `the "${scopeId}" repository only`, canCreate: true };
  if (scope !== "marketplace-item") {
    return { state: "ready", asking: false, willBranch: "BrowserOS's own repositories — the assistant declared no scope", canCreate: true };
  }

  if (!ctx) return { state: "loading", asking: false, willBranch: `BrowserOS's source and one of your marketplaces${forItem}`, canCreate: false };
  if (ctx.home) {
    return { state: "ready", asking: false, willBranch: `BrowserOS's source and ${ctx.home.label}, where "${scopeId}" lives`, canCreate: true };
  }
  const choices = ctx.marketplaces;
  if (choices.length === 0) return { state: "no-marketplace", asking: false, willBranch: "", canCreate: false };
  if (choices.length === 1) {
    return { state: "ready", asking: false, willBranch: `BrowserOS's source and ${choices[0].label}${forItem}`, canCreate: true };
  }
  const chosen = choices.find((m) => m.id === picked);
  return {
    state: "ready",
    asking: true,
    ...(chosen ? { marketplaceId: chosen.id } : {}),
    willBranch: `BrowserOS's source and ${chosen ? chosen.label : "the marketplace you choose"}${forItem}`,
    canCreate: !!chosen,
  };
}
