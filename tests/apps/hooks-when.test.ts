// When a hook last failed, as Settings → Hooks says it (spec 057 design §3.11
// screen 1: "today 14:02:11").
//
//   npm run test:unit -- tests/apps/hooks-when.test.ts

import { test, expect } from "@playwright/test";
import { formatWhen } from "../../src/components/apps/settings/hooks/when";

const at = (y: number, mo: number, d: number, h: number, mi: number, s: number) => new Date(y, mo - 1, d, h, mi, s).getTime();

test("today is 'today' and the time to the second", () => {
  expect(formatWhen(at(2026, 10, 18, 14, 2, 11), at(2026, 10, 18, 21, 0, 0))).toBe("today 14:02:11");
});

test("yesterday is 'yesterday'", () => {
  expect(formatWhen(at(2026, 10, 17, 9, 5, 0), at(2026, 10, 18, 8, 0, 0))).toBe("yesterday 09:05:00");
});

test("earlier is the date", () => {
  expect(formatWhen(at(2026, 9, 3, 23, 59, 59), at(2026, 10, 18, 8, 0, 0))).toBe("2026-09-03 23:59:59");
});
