// The spec reconciliation report's shape (093) — framework-free, so the version
// bar draws what the server counted by the same rule.
//
// The Architect Reviewer replies with the report itself:
//
//   ## Spec updates      each `### [agreed] …` or `### [needs you] …`
//   ## Questions         each `### …`
//   ## Code findings     each `### …`
//
// A finding is a `###` heading under its section. The shape is code, not the
// prompt's wording: the prompt states it, and this reads it.

export const REPORT_SECTIONS = {
  specUpdates: "Spec updates",
  questions: "Questions",
  codeFindings: "Code findings",
} as const;

/** A spec update's heading begins with one of these. */
export const AGREED = "[agreed]";
export const NEEDS_YOU = "[needs you]";

export interface ReportCounts {
  specUpdates: number;
  /** Of `specUpdates`, those that trace to a decision recorded on the branch. */
  agreed: number;
  questions: number;
  codeFindings: number;
}

export type ParsedReport = { ok: true; counts: ReportCounts } | { ok: false; error: string };

export function parseReport(text: string): ParsedReport {
  const counts: ReportCounts = { specUpdates: 0, agreed: 0, questions: 0, codeFindings: 0 };
  const titles = Object.entries(REPORT_SECTIONS) as Array<[keyof typeof REPORT_SECTIONS, string]>;
  let section: keyof typeof REPORT_SECTIONS | undefined;
  const bodies = new Map<keyof typeof REPORT_SECTIONS, string[]>();
  for (const line of text.split("\n")) {
    const h2 = line.match(/^##\s+(.+?)\s*$/);
    if (h2) {
      section = titles.find(([, title]) => title.toLowerCase() === h2[1].toLowerCase())?.[0];
      if (section && !bodies.has(section)) bodies.set(section, []);
      continue;
    }
    if (!section) continue;
    if (line.trim()) bodies.get(section)!.push(line.trim());
    const h3 = line.match(/^###\s+(.+?)\s*$/);
    if (!h3) continue;
    counts[section]++;
    if (section === "specUpdates" && h3[1].toLowerCase().startsWith(AGREED)) counts.agreed++;
  }
  const missing = titles.filter(([id]) => !bodies.has(id)).map(([, title]) => title);
  if (missing.length) {
    return {
      ok: false,
      error: `the report did not follow the format: missing sections (${missing.join(", ")})`,
    };
  }
  for (const [id, title] of titles) {
    if (counts[id] === 0 && bodies.get(id)!.join("\n") !== "None.") {
      return { ok: false, error: `the report did not follow the format: ${title} must list findings with ### headings or say None.` };
    }
  }
  return { ok: true, counts };
}

/** The total a reconciled branch has none of. */
export function findingCount(c: ReportCounts): number {
  return c.specUpdates + c.questions + c.codeFindings;
}
