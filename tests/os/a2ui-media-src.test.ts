// A2UI media from the user's files (Workflows US24, FR-106; design §34.6).
//
//   npm run test:unit -- tests/os/a2ui-media-src.test.ts
//
// The catalog's Image/Video/AudioPlayer set `src={url}` as given, so a surface
// showing a render at `/Videos/shot-01.mp4` asked BOS's own origin for that
// path and got a 404 — the bytes live behind /api/fs/raw.

import { test, expect } from "@playwright/test";
import { mediaSrc } from "../../src/lib/a2ui/media-src";

test("a VFS path is loaded from the VFS", () => {
  expect(mediaSrc("/Videos/film/shot 01.mp4")).toBe("/api/fs/raw?path=%2FVideos%2Ffilm%2Fshot%2001.mp4");
  expect(mediaSrc("/Pictures/a.png")).toBe("/api/fs/raw?path=%2FPictures%2Fa.png");
});

test("URLs, BOS routes and protocol-relative URLs are left alone", () => {
  for (const url of ["https://example.com/a.png", "data:image/png;base64,AAAA", "/api/fs/raw?path=%2Fa.png", "/_next/static/x.png", "//cdn.example.com/a.png", "blob:http://bos/1"]) {
    expect(mediaSrc(url)).toBe(url);
  }
});

test("nothing stays nothing", () => {
  expect(mediaSrc(undefined)).toBeUndefined();
  expect(mediaSrc("")).toBe("");
});
