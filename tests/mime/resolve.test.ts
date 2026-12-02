// 086 ADR-1: resolving a file's type — name first, content only when the name
// cannot decide, `text/plain` for text that matches nothing.
//
//   npm run test:unit -- tests/mime/resolve.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { loadMimeDatabase, type MimeDatabase } from "../../src/lib/mime/database";
import { candidatesForName, mimeForName, resolveMime } from "../../src/lib/mime/resolve";
import { BASIC, makeMimeDb } from "./_fixture";

let fx: ReturnType<typeof makeMimeDb>;
let db: MimeDatabase;
test.beforeEach(async () => {
  fx = makeMimeDb(BASIC);
  db = await loadMimeDatabase(fx.dir);
});
test.afterEach(() => fx.remove());

/** A `readHead` that records whether it was asked, and serves `content`. */
function head(content: Buffer | string) {
  const calls: string[] = [];
  const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  return { calls, readHead: async (path: string, n: number) => (calls.push(path), buf.subarray(0, n)) };
}
const resolve = (path: string, content: Buffer | string = "") => {
  const h = head(content);
  return resolveMime(db, path, { readHead: h.readHead }).then((r) => ({ ...r, read: h.calls.length > 0 }));
};

test("a name with one candidate is that type, from the name, without reading the file", async () => {
  const r = await resolve("/Documents/notes.md", "# anything, even <binary>\0");
  expect(r).toMatchObject({ mime: "text/markdown", source: "name", read: false });
  expect(r.ancestors).toEqual(["text/plain", "application/octet-stream"]);
});

test("a literal file name beats any extension rule", async () => {
  expect((await resolve("/p/Makefile")).mime).toBe("text/x-makefile");
  expect((await resolve("/p/README")).mime).toBe("text/x-readme");
});

test("the longest matching suffix wins: .tar.gz over .gz", async () => {
  expect((await resolve("/a/x.tar.gz")).mime).toBe("application/x-compressed-tar");
  expect((await resolve("/a/x.gz")).mime).toBe("application/gzip");
});

test("a glob with a character class or ? is a pattern, not a suffix", async () => {
  // Found by the real database (*.so.[0-9]*): the pattern characters have to survive compilation.
  expect((await resolve("/lib/libx.so.1")).mime).toBe("application/x-sharedlib");
  expect((await resolve("/lib/libx.so.12.3")).mime).toBe("application/x-sharedlib");
  expect((await resolve("/lib/libx.so.a", "text")).mime).toBe("text/plain"); // [0-9] is not "a"
  expect((await resolve("/v/app.log.1")).mime).toBe("text/x-log");
});

test("globs are case-insensitive unless flagged case-sensitive", async () => {
  expect((await resolve("/a/X.TXT")).mime).toBe("text/plain");
  expect((await resolve("/a/x.cs", "int x;")).mime).toBe("text/plain"); // *.CS is case-sensitive: no match, text content
  expect((await resolve("/a/X.CS")).mime).toBe("application/x-cs");
});

test("an extension two types share is decided by the file's content, among those types", async () => {
  expect(await resolve("/a/de.ts", '<!DOCTYPE TS><TS version="2.1"></TS>')).toMatchObject({ mime: "text/vnd.trolltech.linguist", source: "content" });
  const ts = Buffer.alloc(400);
  ts[0] = 0x47;
  ts[188] = 0x47;
  expect(await resolve("/a/clip.ts", ts)).toMatchObject({ mime: "video/mp2t", source: "content" });
});

test("a shared extension whose content matches neither is text: the candidate that is a text type", async () => {
  // A TypeScript file is wrong for both rules; it is still text, and the type that
  // reaches text/plain is the one that makes the editor available (ADR-1 §3.4).
  const r = await resolve("/src/app.ts", "export const a = 1;\n");
  expect(r.mime).toBe("text/vnd.trolltech.linguist");
  expect(r.ancestors).toContain("text/plain");
});

test("no extension: the content's magic decides", async () => {
  expect(await resolve("/a/picture", Buffer.from("\x89PNG\r\n\x1a\nrest", "latin1"))).toMatchObject({ mime: "image/png", source: "content", read: true });
});

test("no extension, text with no magic: text/plain; a dotfile is such a name", async () => {
  expect(await resolve("/a/notes", "hello\n")).toMatchObject({ mime: "text/plain", source: "content" });
  expect((await resolve("/home/.bashrc", "export A=1\n")).mime).toBe("text/plain");
});

test("an empty file with no known name is text/plain — a new file is for typing in", async () => {
  expect((await resolve("/a/untitled", "")).mime).toBe("text/plain");
});

test("binary (a NUL byte, or bytes that are not UTF-8) is application/octet-stream", async () => {
  expect(await resolve("/a/blob", Buffer.from([1, 2, 0, 3]))).toMatchObject({ mime: "application/octet-stream", source: "fallback", ancestors: [] });
  expect((await resolve("/a/blob2", Buffer.from([0xff, 0xfe, 0xfa, 0x41]))).mime).toBe("application/octet-stream");
});

test("a multi-byte character cut by the end of the head is still text", async () => {
  // The head is 16 KiB; 16384 is not a multiple of 3, so this one is cut mid-character.
  expect((await resolve("/a/long", "€".repeat(10000))).mime).toBe("text/plain");
});

test("an unknown extension is typed by its content, like no extension", async () => {
  expect((await resolve("/a/data.zzz", "plain words")).mime).toBe("text/plain");
  expect((await resolve("/a/data.zzz", Buffer.from([0, 1, 2]))).mime).toBe("application/octet-stream");
});

test("a failure to read the head is the caller's failure, not 'octet-stream'", async () => {
  const boom = resolveMime(db, "/a/notes", {
    readHead: async () => {
      throw new Error("EIO: disk on fire");
    },
  });
  await expect(boom).rejects.toThrow(/EIO/);
});

test("by name alone (listings, serving): the candidates, and one answer that never reads", () => {
  expect(candidatesForName(db, "x.ts")).toEqual(expect.arrayContaining(["text/vnd.trolltech.linguist", "video/mp2t"]));
  expect(mimeForName(db, "x.ts")).toBe("text/vnd.trolltech.linguist"); // a text descendant first
  expect(mimeForName(db, "x.png")).toBe("image/png");
  expect(mimeForName(db, "x.zzz")).toBeNull();
  expect(mimeForName(db, "x.md")).toBe("text/markdown");
});
