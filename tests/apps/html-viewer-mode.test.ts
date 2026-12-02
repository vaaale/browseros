// 086: how the html-viewer decides what it was opened with. Launched by `web_view`
// it is TOLD (`params.mode` + `params.src`); launched as a file handler it is given
// the file's type (`params.mime`, from paramShape `mime: true`) and its raw URL, and
// works the mode out itself — so registering it for video/* needs no tool.
//
//   npm run test:unit -- tests/apps/html-viewer-mode.test.ts

import { test, expect } from "@playwright/test";
import { viewerModeOf } from "../../src/apps/html-viewer/mode";

test("told by web_view: the mode and the src it gave", () => {
  expect(viewerModeOf({ mode: "video", src: "/api/fs/raw?path=/a.mp4" })).toEqual({ mode: "video", src: "/api/fs/raw?path=/a.mp4" });
});

test("as a file handler: the type decides, and the raw URL is the source", () => {
  expect(viewerModeOf({ mime: "image/png", url: "/api/fs/raw/Pictures/a.png", path: "/Pictures/a.png", action: "open" })).toEqual({ mode: "image", src: "/api/fs/raw/Pictures/a.png" });
  expect(viewerModeOf({ mime: "video/mp4", url: "/api/fs/raw/a.mp4" })?.mode).toBe("video");
  expect(viewerModeOf({ mime: "audio/mpeg", url: "/api/fs/raw/a.mp3" })?.mode).toBe("audio");
});

test("a document is not media: html and anything else render in the document frame", () => {
  expect(viewerModeOf({ mime: "text/html", url: "/api/fs/raw/a.html" })).toBeNull();
  expect(viewerModeOf({ url: "/api/fs/raw/a.html" })).toBeNull();
  expect(viewerModeOf({ html: "<p>x</p>" })).toBeNull();
  expect(viewerModeOf(undefined)).toBeNull();
});

test("media with nothing to show is not a media launch", () => {
  expect(viewerModeOf({ mode: "image" })).toBeNull();
  expect(viewerModeOf({ mime: "image/png" })).toBeNull();
});

test("what web_view said wins over a type", () => {
  expect(viewerModeOf({ mode: "image", src: "/x.png", mime: "video/mp4", url: "/y.mp4" })).toEqual({ mode: "image", src: "/x.png" });
});
