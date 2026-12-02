import { basename, lookupKeys, extensionsOf, type FileAnswer, type FileKeyKind, type KeyCandidates } from "@/os/associations";

// 086, Settings → Associations (mockup screens 1–2): what each row says, what the Add
// form offers, what "Check a file" explains. The framework-free half of the tab —
// the components only draw it, so the wording is pinned by
// tests/components/associations-model.test.ts.

const OCTET = "application/octet-stream";

/** The nearest type a type is a kind of — `text/plain` for markdown. */
const nearestParent = (ancestors: string[]): string | undefined => ancestors.find((a) => a !== OCTET);

export function describeKey(c: KeyCandidates): string {
  if (c.kind === "family") return `A MIME family — every ${c.key.split("/")[0]} type`;
  if (c.kind === "type") {
    const parent = nearestParent(c.types[0]?.ancestors ?? []);
    return parent ? `A MIME type — a kind of ${parent}` : "A MIME type";
  }
  if (c.types.length === 0) return `An extension — no file type is known for *${c.key}`;
  const what = c.types.map((t) => {
    const parent = nearestParent(t.ancestors);
    return parent ? `${t.mime}, a kind of ${parent}` : t.mime;
  });
  return `An extension — files named *${c.key} are ${what.join(" or ")}`;
}

export interface RowOption {
  appId: string;
  label: string;
  /** The association's own app, when it can no longer be chosen. */
  unavailable?: boolean;
}

export interface RowModel {
  key: string;
  kind: FileKeyKind;
  appId: string;
  options: RowOption[];
  appsText: string;
  /** Why this association is skipped, or null. */
  problem: string | null;
}

export function rowModel(key: string, appId: string, c: KeyCandidates): RowModel {
  const options: RowOption[] = c.apps.map((a) => ({ appId: a.appId, label: a.label }));
  let problem: string | null = null;
  if (!options.some((o) => o.appId === appId)) {
    // Kept in the select, marked: the row must not silently show another app.
    options.unshift({ appId, label: `${appId} (cannot open this)`, unavailable: true });
    problem = `${appId} is not installed, or no longer declares this, so this association is skipped — files open in the Files app until you pick another app or remove it.`;
  }
  const n = c.apps.length;
  return { key, kind: c.kind, appId, options, appsText: `${n} ${n === 1 ? "app" : "apps"} can handle it`, problem };
}

const RANK: Record<FileKeyKind, number> = { extension: 0, type: 1, family: 2 };
const kindOfKey = (k: string): FileKeyKind => (k.startsWith(".") ? "extension" : k.endsWith("/*") ? "family" : "type");

/** Rows in the order Open looks a file's keys up: extensions, types, families. */
export function keyOrder(keys: string[]): string[] {
  return [...keys].sort((a, b) => RANK[kindOfKey(a)] - RANK[kindOfKey(b)] || a.localeCompare(b));
}

export interface AddFormModel {
  key: string | null;
  /** What the typed key is (or why it is not one). */
  hint: string | null;
  options: { appId: string; label: string }[];
  /** The key is fine and no installed app declared it. */
  noApps: boolean;
  canAdd: boolean;
}

export function addFormModel(keyText: string, c: KeyCandidates | null, error: Error | null): AddFormModel {
  const none: AddFormModel = { key: null, hint: null, options: [], noApps: false, canAdd: false };
  if (!keyText.trim()) return none;
  if (error) return { ...none, hint: error.message };
  if (!c) return none;
  const hint = describeKey(c);
  if (c.apps.length === 0) return { key: c.key, hint, options: [], noApps: true, canAdd: false };
  return { key: c.key, hint, options: c.apps.map((a) => ({ appId: a.appId, label: `${a.label} — via ${a.via}` })), noApps: false, canAdd: true };
}

export interface CheckFileModel {
  chips: { k: string; v: string }[];
  openUses: string;
  canOpen: { appId: string; label: string; via: string }[];
  /** The keys an association for this file could be made under (what Open looks up). */
  associateKeys: string[];
  notes: string[];
}

const listOr = (xs: string[]): string => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} or ${xs[xs.length - 1]}`);

export function checkFileModel(a: FileAnswer): CheckFileModel {
  const parents = a.ancestors.filter((x) => x !== OCTET);
  const fromName = a.source === "name";
  const chips = [
    { k: "type", v: a.mime },
    ...(parents.length ? [{ k: "parents", v: parents.join(" → ") }] : []),
    { k: "from", v: fromName ? (extensionsOf(a.path).length ? "extension" : "name") : "its content" },
  ];
  const keys = lookupKeys({ name: basename(a.path), mime: a.mime, ancestors: a.ancestors });
  const openUses = a.open
    ? `${a.open.label} — from your ${a.open.key} association`
    : `Files — its ${a.mime.startsWith("image/") ? "image preview" : "text editor"}, as nothing is set for ${listOr(keys)}`;
  const notes = [...a.skipped.map((s) => `${s.key} → ${s.message}`), ...(a.configError ? [`Your associations could not be read: ${a.configError}`] : [])];
  return { chips, openUses, canOpen: a.capable.map((c) => ({ appId: c.appId, label: c.label, via: c.via })), associateKeys: keys, notes };
}
