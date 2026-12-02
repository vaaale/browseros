import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { dataDir } from "@/os/data-dir";
import { writeFileAtomic } from "@/os/atomic-write";
import { readJsonFile } from "@/os/json-file";
import { orAbsent } from "@/os/path-exists";
import { encodeBranchDir } from "@/lib/specs/feature-id";
import type { ReconcileState } from "./types";

export type { ReconcileRepo, ReconcileState } from "./types";

// A branch's spec reconciliation (093), in BOS's data — a report ABOUT a
// branch, not intent: it is never promoted, and goes with the branch.
//
//   data/reconcile/<encoded branch>/state.json     what the version bar reads
//   data/reconcile/<encoded branch>/reconcile.md   the report

const dirOf = (branch: string) => path.join(dataDir(), "reconcile", encodeBranchDir(branch));

export async function readReconcileState(branch: string): Promise<ReconcileState | undefined> {
  return (await readJsonFile(path.join(dirOf(branch), "state.json"))) as ReconcileState | undefined;
}

export async function writeReconcileState(s: ReconcileState): Promise<void> {
  await writeFileAtomic(path.join(dirOf(s.branch), "state.json"), JSON.stringify(s, null, 2) + "\n");
}

export async function readReconcileReport(branch: string): Promise<string | undefined> {
  return orAbsent(fs.readFile(path.join(dirOf(branch), "reconcile.md"), "utf8"));
}

export async function writeReconcileReport(branch: string, text: string): Promise<void> {
  await writeFileAtomic(path.join(dirOf(branch), "reconcile.md"), text);
}
