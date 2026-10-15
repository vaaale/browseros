// 039-log-viewer-card (T002, FR-008): the stable row key that keeps an expanded
// <details> open across the log viewers' 4-second poll.
//
// Reproduction the helper exists for: both log surfaces rendered rows with
// `key={i}` while re-sorting newest-first every poll, so a new record arriving
// at the top shifted every index — React reused DOM nodes for *different*
// records and any open <details> snapped shut. The key must therefore depend
// only on the record's content, never on its position in the array.
//
//   npm run test:unit -- tests/logging/log-row-id.test.ts

import { test, expect } from "@playwright/test";
import { logRowId } from "../../src/components/logging/logRowId";
import type { LogRecord } from "../../src/lib/logging/models/log-models";

const base: LogRecord = {
  ts: 1717051928412,
  level: "error",
  stream: "supervisor",
  component: "supervisor/build",
  msg: "preview build failed — npm run build exited 1",
};

test.describe("FR-008 — stable record id", () => {
  test("is deterministic for the same record content", () => {
    expect(logRowId(base)).toBe(logRowId({ ...base }));
  });

  test("survives a re-fetch: a fresh object parsed from the same JSON keys the same", () => {
    const refetched = JSON.parse(JSON.stringify(base)) as LogRecord;
    expect(logRowId(refetched)).toBe(logRowId(base));
  });

  test("does not depend on the record's position — two records keep distinct ids after a re-sort", () => {
    const older: LogRecord = { ...base, ts: base.ts - 1000, msg: "older line" };
    const list = [base, older];
    const resorted = [{ ...older }, { ...base }, { ...base, ts: base.ts + 1, msg: "brand new" }];
    const before = list.map(logRowId);
    const after = resorted.map(logRowId);
    // The two original records still carry their original ids, at new positions.
    expect(after).toContain(before[0]);
    expect(after).toContain(before[1]);
    expect(new Set(after).size).toBe(3);
  });

  test("distinguishes records that differ in ts, stream, component or msg", () => {
    const ids = new Set([
      logRowId(base),
      logRowId({ ...base, ts: base.ts + 1 }),
      logRowId({ ...base, stream: "backend" }),
      logRowId({ ...base, component: "other" }),
      logRowId({ ...base, msg: "different message" }),
    ]);
    expect(ids.size).toBe(5);
  });

  test("distinguishes two same-millisecond records whose messages differ after 40 chars", () => {
    const prefix = "x".repeat(40);
    const a = { ...base, msg: `${prefix}-alpha` };
    const b = { ...base, msg: `${prefix}-beta` };
    expect(logRowId(a)).not.toBe(logRowId(b));
  });

  test("does not throw on a record whose msg is missing at runtime", () => {
    const partial = { ...base, msg: undefined } as unknown as LogRecord;
    expect(typeof logRowId(partial)).toBe("string");
  });
});
