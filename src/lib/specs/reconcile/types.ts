// Spec reconciliation's shapes (093) — framework-free: the version bar reads them too.
import type { ReportCounts } from "./report";

/** A repository the branch couples, as base works it out (repos.ts). */
export interface ReconcileRepo {
  id: string;
  /** Its main checkout. */
  root: string;
  /** The branch of the main checkout, or `HEAD` when detached. */
  base: string;
  /** The immutable commit the branch was compared with. */
  baseCommit: string;
  /** The commit `refs/heads/<branch>` names there. */
  head: string;
}

export interface ReconcileState {
  branch: string;
  /** The base and feature commits it reconciled: one run per key. */
  key: string;
  repos: ReconcileRepo[];
  state: "reconciling" | "reconciled" | "failed";
  startedAt: number;
  finishedAt?: number;
  counts?: ReportCounts;
  error?: string;
  runId?: string;
}
