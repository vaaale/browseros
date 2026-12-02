// Reproduction (security, S8): every user's Bastion session token was
// forwarded into their own container.
//
//   npm run test:unit -- tests/bastion/proxy-strips-bastion-cookies.test.ts
//
// bastion/src/proxy.ts handed each request to http-proxy-middleware with its
// headers untouched, so the browser's `Cookie` header — `bos_session`, the
// Bastion's own session JWT — arrived inside the user's container, where item
// plugins, services and the agent's run_command all run. The admin's session
// is the worst case: on the Bastion it unlocks `/admin/*`, which drives the
// Docker socket (every user's container and data). Code in the admin's
// container could read the token off any request and replay it against the
// Bastion. The WebSocket path (attachUpgrade → dispatchUpgrade) forwarded the
// raw Cookie header the same way.
//
// The contract: what the Bastion forwards to a container carries none of the
// Bastion's own cookies (bos_session, oidc_state — BASTION_COOKIES), over HTTP
// and over an upgrade alike; BOS's own cookies (bos_pin, an app's) pass.
// A second test holds the list to the code: every cookie the Bastion sets is
// one it strips.

import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { startGateway, makeConfig, request, upgrade } from "./_gateway";
import { BASTION_COOKIES } from "../../bastion/src/bastion-cookies";

test("an HTTP request reaches the container without the Bastion's cookies, BOS's own cookies intact", async () => {
  const cfg = makeConfig();
  // An admin's session — the one whose cookie unlocks /admin/* on the Bastion.
  const gw = await startGateway(cfg, ["alice"], ["alice"]);
  try {
    const token = gw.session("alice");
    const res = await request(gw, {
      path: "/api/fs?op=list&path=/",
      headers: { cookie: `bos_pin=bos/feature-x; bos_session=${token}; oidc_state=abc123; theme=dark`, "x-bos-username": "mallory" },
    });
    expect(res.status).toBe(200);
    expect(gw.seen).toHaveLength(1);
    // Asserted by the Bastion in the same place, replacing the client's.
    expect(gw.seen[0].headers["x-bos-username"]).toBe("alice");
    const cookie = String(gw.seen[0].headers.cookie ?? "");
    expect(cookie).not.toContain("bos_session");
    expect(cookie).not.toContain(token);
    expect(cookie).not.toContain("oidc_state");
    expect(cookie).toBe("bos_pin=bos/feature-x; theme=dark");
  } finally {
    await gw.close();
  }
});

test("a request whose only cookie is the session reaches the container with no Cookie header at all", async () => {
  const cfg = makeConfig();
  const gw = await startGateway(cfg, ["alice"]);
  try {
    const res = await request(gw, { path: "/", headers: { cookie: `bos_session=${gw.session("alice")}` } });
    expect(res.status).toBe(200);
    expect(gw.seen[0].headers.cookie).toBeUndefined();
  } finally {
    await gw.close();
  }
});

test("a WebSocket upgrade reaches the container without the Bastion's cookies", async () => {
  const cfg = makeConfig();
  const gw = await startGateway(cfg, ["alice"]);
  try {
    const token = gw.session("alice");
    const status = await upgrade(gw, {
      path: "/__supervisor/services/terminal/ws",
      headers: { cookie: `bos_session=${token}; bos_pin=bos/feature-x` },
    });
    expect(status).toContain("101");
    const seen = gw.seen.find((s) => s.upgrade);
    expect(seen).toBeDefined();
    expect(String(seen!.headers.cookie ?? "")).toBe("bos_pin=bos/feature-x");
  } finally {
    await gw.close();
  }
});

// Every cookie name the Bastion's own code sets or clears must be one it
// strips — so a cookie added later (a PKCE verifier, a CSRF token) cannot leak
// into containers by being forgotten here.
test("every cookie the Bastion sets is in BASTION_COOKIES", () => {
  const root = path.join(__dirname, "..", "..", "bastion", "src");
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|cjs|js)$/.test(name)) files.push(full);
    }
  };
  walk(root);
  const named = new Set<string>();
  const patterns = [
    /\.(?:cookie|clearCookie)\(\s*["'`]([^"'`]+)["'`]/g, // res.cookie("x", …) / res.clearCookie("x")
    /COOKIE(?:_NAME)?\s*=\s*["'`]([^"'`]+)["'`]/g, // const COOKIE_NAME = "x"
  ];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const re of patterns) for (const m of text.matchAll(re)) named.add(m[1]);
  }
  expect(named.size).toBeGreaterThan(0);
  for (const name of named) expect(BASTION_COOKIES, `cookie "${name}" is set by the Bastion`).toContain(name);
});
