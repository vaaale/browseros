// 086: `web_view` classifies a target as image / video / audio from the MIME type
// the ONE resolver gives its file NAME — it keeps no list of extensions. Framework-
// free, with the lookup injected (the browser asks GET /api/mime).
//
//   npm run test:unit -- tests/apps/media-classify.test.ts

import { test, expect } from "@playwright/test";
import { classifyMediaTarget, mediaTargetLabel, mediaTypeFromMime } from "../../src/lib/apps/media";

const TYPES: Record<string, string> = { mp4: "video/mp4", png: "image/png", mp3: "audio/mpeg", html: "text/html", pdf: "application/pdf" };
/** A lookup that records each batch it is asked, answering by extension. */
function lookup() {
  const asked: string[][] = [];
  return {
    asked,
    fn: async (names: string[]) => {
      asked.push(names);
      return names.map((n) => TYPES[n.slice(n.lastIndexOf(".") + 1).toLowerCase()] ?? null);
    },
  };
}

test("a MIME type is media by its family — image, video, audio", () => {
  expect(mediaTypeFromMime("image/png")).toBe("image");
  expect(mediaTypeFromMime("Video/MP4")).toBe("video");
  expect(mediaTypeFromMime("audio/mpeg")).toBe("audio");
  expect(mediaTypeFromMime("text/html")).toBeNull();
});

test("a VFS path and the raw-file route are classified by the file's name", async () => {
  const l = lookup();
  expect(await classifyMediaTarget("/api/fs/raw?path=/Videos/clip.mp4", l.fn)).toBe("video");
  expect(await classifyMediaTarget("/Pictures/chart.png", l.fn)).toBe("image");
  expect(await classifyMediaTarget("https://x.example/a/song.mp3", l.fn)).toBe("audio");
  expect(l.asked[0]).toEqual(["clip.mp4"]);
});

test("a data URI is classified by its own MIME prefix, without asking", async () => {
  const l = lookup();
  expect(await classifyMediaTarget("data:image/png;base64,AAAA", l.fn)).toBe("image");
  expect(await classifyMediaTarget("data:text/html,<p>", l.fn)).toBeNull();
  expect(l.asked).toEqual([]);
});

test("a virtual endpoint whose pathname says nothing is classified by the filename in its query", async () => {
  const l = lookup();
  expect(await classifyMediaTarget("http://comfy.lan/view?filename=clip.mp4&subfolder=video&type=output", l.fn)).toBe("video");
  expect(await classifyMediaTarget("http://comfy.lan/view?f=clip.mp4", l.fn)).toBe("video");
});

test("a target that is not media — a document, an unknown name, a bare folder — is null", async () => {
  const l = lookup();
  expect(await classifyMediaTarget("/mockups/file.html", l.fn)).toBeNull();
  expect(await classifyMediaTarget("/docs/manual.pdf", l.fn)).toBeNull();
  expect(await classifyMediaTarget("https://example.com/", l.fn)).toBeNull();
  expect(await classifyMediaTarget("https://example.com/?redirect=/home", l.fn)).toBeNull();
  expect(await classifyMediaTarget("", l.fn)).toBeNull();
});

test("names are asked in ONE batch, pathname first", async () => {
  const l = lookup();
  await classifyMediaTarget("http://h/view.cgi?filename=clip.mp4&x=other.png", l.fn);
  expect(l.asked).toHaveLength(1);
  expect(l.asked[0][0]).toBe("view.cgi");
});

test("a failed lookup is the caller's failure, not 'not media'", async () => {
  await expect(classifyMediaTarget("/a/clip.mp4", async () => Promise.reject(new Error("mime lookup failed")))).rejects.toThrow(/mime lookup failed/);
});

test("labels: the file's name, from the path, the raw route or a virtual endpoint's query; a data URI by its type", () => {
  expect(mediaTargetLabel("/Pictures/chart.png")).toBe("chart.png");
  expect(mediaTargetLabel("/api/fs/raw?path=/Videos/clip.mp4")).toBe("clip.mp4");
  expect(mediaTargetLabel("http://comfy.lan/view?filename=clip.mp4&type=output")).toBe("clip.mp4");
  expect(mediaTargetLabel("data:image/png;base64,AAAA")).toBe("data:image/png");
  expect(mediaTargetLabel("https://example.com/")).toBe("https://example.com/");
});
