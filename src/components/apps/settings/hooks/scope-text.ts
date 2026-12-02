import type { PluginStatus } from "@/lib/plugins/types";
import type { RunKind } from "@/lib/assistant/hooks";

// Where a hook set applies, in words (057 design §3.11 screens 1–2). Pure, so
// the list row and the detail can never describe one set two ways
// (tests/apps/hooks-scope-text.test.ts).

export interface ScopeText {
  /** The list row's line: "Role Play's own · Chat, Named". */
  line: string;
  /** The detail's "Conversations" chips: "BOS's own", "<Item>'s own", "Any". */
  conversations: string[];
  /** The detail's "Runs" chips: "Chat", "Named delegation", … */
  runs: string[];
  /** The sentence under the chips: what it never reaches, or the reason a
   *  built-in gives. */
  note: string;
}

const RUN_LABEL: Record<RunKind, { chip: string; short: string }> = {
  chat: { chip: "Chat", short: "Chat" },
  "named-delegation": { chip: "Named delegation", short: "Named" },
  "ephemeral-delegation": { chip: "Ephemeral delegation", short: "Ephemeral" },
  "surface-delegation": { chip: "Surface delegation", short: "Surface" },
  headless: { chip: "Headless", short: "Headless" },
};
const ALL_RUN_KINDS = Object.keys(RUN_LABEL) as RunKind[];
const DELEGATIONS: Partial<Record<RunKind, string>> = {
  "named-delegation": "named",
  "ephemeral-delegation": "ephemeral",
  "surface-delegation": "surface",
};

/** "a", "a or b", "a, b or c". */
function orList(words: string[]): string {
  return words.length <= 1 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} or ${words[words.length - 1]}`;
}

/** "in a", "in a, or in b", "in a, in b, or in c". */
function inList(places: string[]): string {
  const ins = places.map((p) => `in ${p}`);
  return ins.length <= 1 ? (ins[0] ?? "") : `${ins.slice(0, -1).join(", ")}, or ${ins[ins.length - 1]}`;
}

export function scopeText(p: PluginStatus): ScopeText {
  const isItem = p.source.kind === "item";
  if (p.hookPoints.length === 0) {
    return {
      line: "No run hooks · settings and background work only",
      conversations: [],
      runs: [],
      note: "It has no run hooks: switching it on or off starts or stops its settings and background work.",
    };
  }

  const { owners, runKinds, reason } = p.scope;
  const nameOf = (itemId: string) => p.ownerNames[itemId] ?? itemId;
  const ownerChips = owners === "any" ? ["Any"] : owners.map((o) => (o === "bos" ? "BOS's own" : `${nameOf(o.item)}'s own`));
  const ownerLine = owners === "any" ? "Any conversation" : owners.map((o) => (o === "bos" ? "BOS" : `${nameOf(o.item)}'s own`)).join(", ");
  const kinds = ALL_RUN_KINDS.filter((k) => runKinds.includes(k));

  const never: string[] = [];
  if (owners !== "any") {
    const bos = owners.includes("bos");
    const items = owners.some((o) => o !== "bos");
    if (!bos) never.push("BOS's own conversations");
    never.push(items ? "another item's" : "an item's conversations");
  }
  const missing = ALL_RUN_KINDS.filter((k) => !runKinds.includes(k));
  if (missing.includes("chat")) never.push("chat");
  const delegations = missing.flatMap((k) => (DELEGATIONS[k] ? [DELEGATIONS[k]!] : []));
  if (delegations.length) never.push(`${orList(delegations)} delegations`);
  if (missing.includes("headless")) never.push("headless runs");

  const reach = never.length ? `Never runs ${inList(never)}.` : "Runs in every conversation and every kind of run.";
  const note = isItem
    ? `Declared by the item. ${reach} Switch the set on or off with its badge in the list.`
    : (reason ?? `Built into BOS. ${reach}`);

  return {
    line: `${ownerLine} · ${kinds.map((k) => RUN_LABEL[k].short).join(", ")}`,
    conversations: ownerChips,
    runs: kinds.map((k) => RUN_LABEL[k].chip),
    note,
  };
}

/** A declared budget in words, for the Prepares chip (067 §4.3): "up to 5 min",
 *  "up to 45 s". */
export function budgetText(ms: number): string {
  const totalSec = ms / 1000;
  if (totalSec < 60) return `up to ${Number.isInteger(totalSec) ? totalSec : Number(totalSec.toFixed(1))} s`;
  const min = Math.floor(totalSec / 60);
  const sec = Math.round(totalSec - min * 60);
  return sec ? `up to ${min} min ${sec} s` : `up to ${min} min`;
}
