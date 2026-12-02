// A failed response, as a message a person can act on — not a page of HTML
// (found by 057 T059: Build Studio's banner showed the whole of Next's 404
// page for a route that did not exist).
//
//   npm run test:unit -- tests/apps/response-error.test.ts

import { test, expect } from "@playwright/test";
import { responseError } from "../../src/lib/http/response-error";

const res = (status: number, body: string, contentType: string) => new Response(body, { status, statusText: "", headers: { "content-type": contentType } });

test("the server's own error", async () => {
  expect(await responseError(res(409, JSON.stringify({ error: "already installed" }), "application/json"))).toBe("already installed");
});

test("a plain-text body", async () => {
  expect(await responseError(res(502, "upstream refused\n", "text/plain"))).toBe("upstream refused");
});

test("an HTML page is named by its status, not pasted", async () => {
  const page = "<!DOCTYPE html><html><head><title>404: This page could not be found.</title></head><body>…</body></html>";
  expect(await responseError(res(404, page, "text/html; charset=utf-8"))).toBe("HTTP 404 (the server answered with a web page, not an API response)");
});

test("an empty body is named by its status", async () => {
  expect(await responseError(res(503, "", "text/plain"))).toBe("HTTP 503");
});
