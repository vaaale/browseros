import { expect, test } from "@playwright/test";
import { NextRequest } from "next/server";
import { GET } from "../../src/app/api/media-proxy/route";
import { _setNetworkForTests } from "../../src/lib/ssrf/fetch-public";
import { startServer } from "./_servers";

const request = (src: string, site = "same-origin") =>
  GET(new NextRequest(`http://bos/api/media-proxy?scope=chat&src=${encodeURIComponent(src)}`, {
    headers: { "sec-fetch-site": site, cookie: "bos=fixture", authorization: "Bearer fixture" },
  }));

test("chat auto-loading cannot reach a private host or redirect to one", async () => {
  const server = await startServer("127.0.0.1", (req, res) => {
    if (req.url === "/redirect") {
      res.writeHead(302, { location: "http://127.0.0.1/private" }).end();
      return;
    }
    res.writeHead(200, { "content-type": "image/png" }).end("image fixture");
  });
  const restore = _setNetworkForTests({
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    dial: () => ({ host: "127.0.0.1", port: server.port }),
  });
  try {
    expect((await request(`http://127.0.0.1:${server.port}/private`)).status).toBe(403);
    expect((await request("http://images.example/redirect")).status).toBe(403);
    expect(server.hits).toEqual(["/redirect"]);
  } finally {
    restore();
    await server.close();
  }
});

test("chat images are inert, do not forward credentials, and refuse SVG, video and cross-site callers", async () => {
  const received: { cookie?: string; authorization?: string }[] = [];
  const server = await startServer("127.0.0.1", (req, res) => {
    received.push(req.headers);
    const type = req.url === "/svg" ? "image/svg+xml" : req.url === "/video" ? "video/mp4" : "image/png";
    res.writeHead(200, { "content-type": type, "set-cookie": "upstream=fixture" }).end("image fixture");
  });
  const restore = _setNetworkForTests({
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    dial: () => ({ host: "127.0.0.1", port: server.port }),
  });
  try {
    expect((await request("http://images.example/img", "cross-site")).status).toBe(403);
    expect(server.hits).toEqual([]);
    const image = await request("http://images.example/img");
    expect(image.status).toBe(200);
    expect(image.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(image.headers.get("x-content-type-options")).toBe("nosniff");
    expect(image.headers.get("set-cookie")).toBeNull();
    expect(await image.text()).toBe("image fixture");
    expect(received[0].cookie).toBeUndefined();
    expect(received[0].authorization).toBeUndefined();
    expect((await request("http://images.example/svg")).status).toBe(415);
    expect((await request("http://images.example/video")).status).toBe(415);
  } finally {
    restore();
    await server.close();
  }
});
