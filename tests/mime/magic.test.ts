// 086 ADR-1: the magic (content) rules — the freedesktop shared-mime-info spec's
// own cases: offset, range, mask, nesting (AND under a parent, OR among siblings),
// priority, word size, and restriction to candidates.
//
//   npm run test:unit -- tests/mime/magic.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { endianness } from "os";
import { matchMagic, parseMagic } from "../../src/lib/mime/magic";
import { magicFile, type MagicSectionSpec } from "./_fixture";

const sections = (spec: MagicSectionSpec[]) => parseMagic(magicFile(spec));
const bytes = (s: string) => Buffer.from(s, "latin1");

test("a value at an offset matches, and only there", () => {
  const s = sections([{ priority: 50, mime: "x/a", entries: [{ offset: 2, value: "AB" }] }]);
  expect(matchMagic(s, bytes("..AB.."))).toBe("x/a");
  expect(matchMagic(s, bytes("AB...."))).toBeNull();
  expect(matchMagic(s, bytes("..A"))).toBeNull(); // shorter than offset + length
});

test("a range lets the value start anywhere from offset to offset + range", () => {
  const s = sections([{ priority: 50, mime: "x/a", entries: [{ offset: 0, value: "<TS", range: 8 }] }]);
  expect(matchMagic(s, bytes("      <TS"))).toBe("x/a"); // starts at 6
  expect(matchMagic(s, bytes("         <TS"))).toBeNull(); // starts at 9
});

test("a mask compares only the bits it selects", () => {
  const s = sections([{ priority: 50, mime: "x/a", entries: [{ offset: 0, value: Buffer.from([0xa0]), mask: Buffer.from([0xf0]) }] }]);
  expect(matchMagic(s, Buffer.from([0xa5]))).toBe("x/a");
  expect(matchMagic(s, Buffer.from([0xb5]))).toBeNull();
});

test("an indented entry must ALSO match under its parent; top-level entries of a section are alternatives", () => {
  const s = sections([
    {
      priority: 50,
      mime: "x/nested",
      entries: [
        { offset: 0, value: "A" },
        { indent: 1, offset: 1, value: "B" },
        { offset: 0, value: "Z" }, // a second alternative
      ],
    },
  ]);
  expect(matchMagic(s, bytes("AB"))).toBe("x/nested");
  expect(matchMagic(s, bytes("AC"))).toBeNull(); // parent matched, child did not
  expect(matchMagic(s, bytes("Z"))).toBe("x/nested"); // the alternative, no child needed
});

test("the highest priority wins; equal priorities keep the file's order", () => {
  const s = sections([
    { priority: 40, mime: "x/low", entries: [{ offset: 0, value: "A" }] },
    { priority: 80, mime: "x/high", entries: [{ offset: 0, value: "A" }] },
    { priority: 80, mime: "x/later", entries: [{ offset: 0, value: "A" }] },
  ]);
  expect(matchMagic(s, bytes("A"))).toBe("x/high");
});

test("restricted to candidates, only those sections can win", () => {
  const s = sections([
    { priority: 80, mime: "x/high", entries: [{ offset: 0, value: "A" }] },
    { priority: 40, mime: "x/low", entries: [{ offset: 0, value: "A" }] },
  ]);
  expect(matchMagic(s, bytes("A"), ["x/low"])).toBe("x/low");
  expect(matchMagic(s, bytes("A"), ["x/none"])).toBeNull();
});

test("a word size compares in the host's byte order (the value is stored big-endian)", () => {
  const s = sections([{ priority: 50, mime: "x/w", entries: [{ offset: 0, value: Buffer.from([0x12, 0x34]), wordSize: 2 }] }]);
  const onDisk = endianness() === "LE" ? Buffer.from([0x34, 0x12]) : Buffer.from([0x12, 0x34]);
  expect(matchMagic(s, onDisk)).toBe("x/w");
});

test("a header that is not MIME-Magic is refused", () => {
  expect(() => parseMagic(Buffer.from("not a magic file"))).toThrow(/MIME-Magic/);
});
