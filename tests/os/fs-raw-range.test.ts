// /api/fs/raw honours a byte Range (Workflows US24, FR-107; design §34.7).
//
//   npm run test:unit -- tests/os/fs-raw-range.test.ts
//
// serveVfsFile answered every request 200 with the whole file and no
// Accept-Ranges, so a <video> could not seek: scrubbing a reviewed render
// restarted the download, and Chrome refuses to seek at all in a response it
// cannot range.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { GET } from "../../src/app/api/fs/raw/route";

let env: ReturnType<typeof useTestDataDir>;
const BYTES = "0123456789abcdefghij"; // 20 bytes
test.beforeEach(() => {
  env = useTestDataDir("fs-raw-range");
  mkdirSync(join(env.dir, "vfs", "Videos"), { recursive: true });
  writeFileSync(join(env.dir, "vfs", "Videos", "clip.mp4"), BYTES);
});
test.afterEach(() => env.cleanup());

const get = (range?: string) =>
  GET(new NextRequest(`http://bos/api/fs/raw?path=${encodeURIComponent("/Videos/clip.mp4")}`, range ? { headers: { range } } : {}));

test("no Range: the whole file, 200, and ranges are advertised", async () => {
  const res = await get();
  expect(res.status).toBe(200);
  expect(res.headers.get("accept-ranges")).toBe("bytes");
  expect(res.headers.get("content-length")).toBe("20");
  expect(res.headers.get("content-type")).toBe("video/mp4");
  expect(await res.text()).toBe(BYTES);
});

for (const [range, start, end] of [["bytes=2-5", 2, 5], ["bytes=15-", 15, 19], ["bytes=-4", 16, 19], ["bytes=10-99", 10, 19]] as const) {
  test(`${range}: 206 with that slice`, async () => {
    const res = await get(range);
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe(`bytes ${start}-${end}/20`);
    expect(res.headers.get("content-length")).toBe(String(end - start + 1));
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(res.headers.get("content-type")).toBe("video/mp4");
    expect(await res.text()).toBe(BYTES.slice(start, end + 1));
  });
}

test("a range starting past the end: 416, naming the size", async () => {
  const res = await get("bytes=20-30");
  expect(res.status).toBe(416);
  expect(res.headers.get("content-range")).toBe("bytes */20");
});

test("several ranges, or a header it cannot read: the whole file, 200", async () => {
  for (const range of ["bytes=0-1,4-5", "items=0-1", "bytes=5-2", "bytes=x-y"]) {
    const res = await get(range);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(BYTES);
  }
});

test("a missing file is still 404", async () => {
  const res = await GET(new NextRequest(`http://bos/api/fs/raw?path=${encodeURIComponent("/Videos/nope.mp4")}`, { headers: { range: "bytes=0-1" } }));
  expect(res.status).toBe(404);
});
