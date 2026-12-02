// REPRODUCTION — /api/media-proxy let a link run an attacker's script at BOS's
// origin, and let any web page make BOS fetch from the LAN
// (apps/003-web-view FR-017, SC-006):
//   npm run test:unit -- tests/net/media-proxy-sandbox.test.ts
//
// The route re-serves EXTERNAL media for Web View (an http:// ComfyUI box on an
// HTTPS BOS page) and relayed whatever the upstream said it was:
//
//     const type = upstream.headers.get("content-type");
//     if (type) headers.set("Content-Type", type);
//     …
//     return new NextResponse(upstream.body, { status: upstream.status, headers });
//
// with no CSP and no nosniff. So `/api/media-proxy?src=https://evil.example/x.html`
// (or an SVG) opened from a link was the attacker's page AT BOS'S ORIGIN — every
// /api route, the user's session. And it served any caller: a cross-site `<img>`
// on any web page made a BOS without the Bastion fetch any LAN URL it named.
//
// The fix answers only image (not SVG), video and audio, always inert
// (`default-src 'none'; sandbox`, nosniff), and only to BOS's own pages
// (`isSameOriginRequest`) — refused BEFORE the upstream is asked. The LAN reach
// itself stays (Alex, 2026-11-29): it is what the route is for. Web View's
// `<img>`/`<video>` are elements of BOS's own page, so their requests are
// `Sec-Fetch-Site: same-origin`.

import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { GET } from "../../src/app/api/media-proxy/route";
import { startServer, type LoopbackServer } from "./_servers";

let lan: LoopbackServer;
const BYTES = "0123456789";

test.beforeEach(async () => {
  lan = await startServer("127.0.0.1", (req, res) => {
    const type = decodeURIComponent((req.url ?? "/").slice(1).split("?")[0]);
    const headers: Record<string, string> = type === "none" ? {} : { "content-type": type };
    if (req.headers.range === "bytes=2-5") {
      res.writeHead(206, { ...headers, "content-range": "bytes 2-5/10", "accept-ranges": "bytes" });
      res.end(BYTES.slice(2, 6));
      return;
    }
    res.writeHead(200, headers);
    res.end(type.includes("html") || type.includes("svg") ? "<script>parent.fetch('/api/fs')</script>" : BYTES);
  });
});
test.afterEach(() => lan.close());

const media = (type: string, headers: Record<string, string> = { "sec-fetch-site": "same-origin" }) =>
  GET(new NextRequest(`http://bos/api/media-proxy?src=${encodeURIComponent(`http://127.0.0.1:${lan.port}/${encodeURIComponent(type)}`)}`, { headers }));

const INERT = "default-src 'none'; sandbox";

for (const type of ["image/png", "image/webp", "video/mp4", "audio/mpeg", "IMAGE/JPEG; charset=binary"]) {
  test(`${type} is relayed, inert and not sniffable`, async () => {
    const res = await media(type);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(type);
    expect(res.headers.get("content-security-policy")).toBe(INERT);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res.text()).toBe(BYTES);
  });
}

test("a byte range of a video is still relayed (seeking), inert", async () => {
  const res = await media("video/mp4", { "sec-fetch-site": "same-origin", range: "bytes=2-5" });
  expect(res.status).toBe(206);
  expect(res.headers.get("content-range")).toBe("bytes 2-5/10");
  expect(res.headers.get("content-security-policy")).toBe(INERT);
  expect(await res.text()).toBe(BYTES.slice(2, 6));
});

for (const type of ["text/html", "text/html; charset=utf-8", "image/svg+xml", "Image/SVG+XML; charset=utf-8", "application/xhtml+xml", "text/plain", "application/octet-stream"]) {
  test(`${type} is refused 415, naming the type — the page is never served`, async () => {
    const res = await media(type);
    expect(res.status).toBe(415);
    const body = await res.text();
    expect(body).toContain(type);
    expect(body).not.toContain("<script>");
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });
}

test("an upstream that names no type is refused 415", async () => {
  const res = await media("none");
  expect(res.status).toBe(415);
  expect(await res.text()).toContain("no Content-Type");
});

for (const site of ["cross-site", "same-site"]) {
  test(`a ${site} caller is refused 403 before BOS asks the upstream anything`, async () => {
    const res = await media("image/png", { "sec-fetch-site": site });
    expect(res.status).toBe(403);
    expect(lan.hits).toEqual([]);
  });
}

test("BOS's own page, a typed address and a non-browser caller are served", async () => {
  for (const headers of [{ "sec-fetch-site": "same-origin" }, { "sec-fetch-site": "none" }, {}]) {
    const res = await media("image/png", headers);
    expect(res.status).toBe(200);
  }
});
