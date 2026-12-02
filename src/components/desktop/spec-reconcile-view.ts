import type { ReconcileState } from "@/lib/specs/reconcile/types";

// What the version bar's Specs item shows (093) — framework-free, so it is
// tested without a DOM. The four states are the approved mockup's.

export type PillTone = "sky" | "amber" | "red";

export interface SpecsItemView {
  kind: "reconciling" | "clean" | "findings" | "failed";
  /** The tooltip: what it means, in words. */
  title: string;
  /** One per kind of finding that has any: spec updates, questions, code findings. */
  pills: Array<{ count: number; tone: PillTone }>;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The head the reconciliation is about: BOS's own source's, shortened. */
function headOf(s: ReconcileState): string {
  return (s.repos.find((r) => r.id === "bos") ?? s.repos[0])?.head.slice(0, 7) ?? "";
}

export function specsItemView(s: ReconcileState | null | undefined): SpecsItemView | undefined {
  if (!s) return undefined;
  if (s.state === "reconciling") {
    return { kind: "reconciling", title: `Spec reconciliation of ${s.branch} @ ${headOf(s)} is running on base`, pills: [] };
  }
  if (s.state === "failed") {
    return { kind: "failed", title: `Spec reconciliation failed: ${s.error ?? "no reason recorded"}. Click to see it and run it again.`, pills: [] };
  }
  const c = s.counts ?? { specUpdates: 0, agreed: 0, questions: 0, codeFindings: 0 };
  const pills = (
    [
      { count: c.specUpdates, tone: "sky" },
      { count: c.questions, tone: "amber" },
      { count: c.codeFindings, tone: "red" },
    ] as const
  ).filter((p) => p.count > 0).map((p) => ({ ...p }));
  if (!pills.length) {
    return { kind: "clean", title: `Specs reconciled: the branch does nothing its specs do not say (${headOf(s)})`, pills };
  }
  const words = [
    plural(c.specUpdates, "spec update", "spec updates"),
    plural(c.questions, "question", "questions"),
    plural(c.codeFindings, "code finding", "code findings"),
  ].join(" · ");
  return { kind: "findings", title: `${words} — click for the report`, pills };
}
