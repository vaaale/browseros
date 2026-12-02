export type WizardStep = 1 | 2 | 3 | 4 | 5 | 6;

/** One of the user's own marketplaces to add during setup (071): cloned from a
 *  URL, or created empty. `id` is its folder name, fixed for its life. */
export interface MarketplaceEntry {
  mode: "clone" | "create";
  url: string;
  branch: string;
  id: string;
}

export interface Step4Values {
  bosSource: { url: string; branch: string };
  bosSpecs: { url: string; branch: string };
  /** Zero or more — none is a valid answer: nothing is created for the user. */
  marketplaces: MarketplaceEntry[];
}

export interface MarketplaceRow {
  name: string;
  url: string;
  checked: boolean;
}

export type OperationStatus = "pending" | "running" | "ok" | "failed";

export interface SetupOperation {
  id: string;
  label: string;
  status: OperationStatus;
  error?: string;
}
