// App Target: which kind of thing a unit builds, checked against where its
// work lands (089). Framework-free — Build Studio draws the answer, and
// reconciliation reports it — so the one comparison lives here.
//
// The value is the line every BOS flavor writes into its requirements file,
// `**App Target**: <value>`; `bos-domain`'s target references define the four
// values. A unit is checked against two things, home first so a reader sees one
// disagreement at a time:
//   - its HOME: an app's own spec store holds that app's work; BOS's spec stores
//     hold BOS's (core or a built-in app). Any other store is a registered
//     repository's or a marketplace's, and App Target is not its business.
//   - its BRANCH: a branch scoped to BOS core changes BOS's source; one scoped to
//     a marketplace item changes that item.

export const APP_TARGETS = ["bos-core", "builtin-app", "marketplace-item", "project"] as const;
export type AppTarget = (typeof APP_TARGETS)[number];

/** The value of a `**App Target**: <value>` line. Undefined for no line, `n/a`,
 *  an unfilled template line (`[bos-core | …]`) or a value that is none of the four. */
export function appTargetOf(text: string): AppTarget | undefined {
  const m = /^\*\*App Target\*\*:[ \t]*([A-Za-z-]+)/im.exec(text);
  const value = m?.[1].toLowerCase();
  return (APP_TARGETS as readonly string[]).includes(value ?? "") ? (value as AppTarget) : undefined;
}

export interface AppTargetPlace {
  home: { kind: "item"; itemId: string } | { kind: "bos"; store: string } | { kind: "other" };
  /** The branch the unit is viewed on, with its scope — structural, because
   *  branch-scope.ts is server-only and this module is not. */
  branch?: { name: string; scope: { kind: "bos-core" } | { kind: "marketplace-item"; itemId?: string } | { kind: "repository" } };
}

export interface AppTargetMismatch {
  /** Fits a pill. */
  short: string;
  /** Names both sides and what to do. */
  why: string;
}

const isBos = (t: AppTarget) => t === "bos-core" || t === "builtin-app";

export function appTargetMismatch(target: AppTarget, place: AppTargetPlace): AppTargetMismatch | undefined {
  return homeMismatch(target, place.home) ?? (place.branch ? branchMismatch(target, place.home, place.branch) : undefined);
}

function homeMismatch(target: AppTarget, home: AppTargetPlace["home"]): AppTargetMismatch | undefined {
  if (home.kind === "bos" && !isBos(target)) {
    return {
      short: `App Target: ${target} ≠ ${home.store}`,
      why:
        target === "project"
          ? `App Target says project, but this spec is in ${home.store}, which holds BOS's own specs. A registered repository's specs live in that repository; or the App Target should be bos-core or builtin-app.`
          : `App Target says marketplace-item, but this spec is in ${home.store}, which holds BOS's own specs. An app's spec lives in the app (New app in a marketplace); or the App Target should be bos-core or builtin-app.`,
    };
  }
  if (home.kind === "item" && target !== "marketplace-item") {
    return {
      short: `App Target: ${target} ≠ app ${home.itemId}`,
      why: `App Target says ${target}, but this spec belongs to the app ${home.itemId}, whose specs describe that app. Correct the App Target to marketplace-item, or specify the change in user-specs if it changes BOS itself.`,
    };
  }
  return undefined;
}

function branchMismatch(
  target: AppTarget,
  home: AppTargetPlace["home"],
  branch: NonNullable<AppTargetPlace["branch"]>,
): AppTargetMismatch | undefined {
  const { scope, name } = branch;
  if (scope.kind === "bos-core" && target === "marketplace-item") {
    return {
      short: "App Target: marketplace-item ≠ BOS branch",
      why: `App Target says marketplace-item, but ${name} is a branch for BOS's own source: no marketplace is branched with it. Start the work on a branch for the app, or correct the App Target.`,
    };
  }
  if (scope.kind === "marketplace-item" && isBos(target)) {
    const forApp = scope.itemId ? `the app ${scope.itemId}` : "a marketplace app";
    return {
      short: `App Target: ${target} ≠ branch for ${scope.itemId ?? "an app"}`,
      why: `App Target says ${target}, but ${name} is a branch for ${forApp}: BOS's source is not what it changes. Start the work on a BOS branch, or correct the App Target.`,
    };
  }
  if (scope.kind === "marketplace-item" && scope.itemId && home.kind === "item" && home.itemId !== scope.itemId) {
    return {
      short: `Branch is for ${scope.itemId}, not ${home.itemId}`,
      why: `This spec belongs to the app ${home.itemId}, but ${name} is a branch for the app ${scope.itemId}. Work on ${home.itemId} on a branch made for it.`,
    };
  }
  return undefined;
}
