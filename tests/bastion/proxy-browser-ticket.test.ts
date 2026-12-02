import { test, expect } from "@playwright/test";
import { startGateway, makeConfig, request } from "./_gateway";
import { useSessions } from "./_sessions";
import { authenticateProxyTicket, authenticateToken, endAllSessions, mintProxyTicket } from "../../bastion/src/sessions";

test("a Browser navigation gets a proxy ticket for cookie-free resource requests", async () => {
  const gateway = await startGateway(makeConfig(), ["alice"], ["alice"]);
  try {
    const session = gateway.session("alice");
    const navigation = await request(gateway, {
      path: "/api/proxy/https/example.test/docs/index.html",
      headers: { cookie: `bos_session=${session}`, accept: "text/html" },
    });
    expect(navigation.status).toBe(302);
    const location = String(navigation.headers.location);
    expect(location).toMatch(/^\/api\/proxy\/_ticket\/[^/]+\/https\/example\.test\/docs\/index\.html$/);
    expect(location).not.toContain(session);
    expect(navigation.headers["cache-control"]).toBe("no-store");
    expect(navigation.headers["referrer-policy"]).toBe("no-referrer");

    const stylesheet = new URL("./site.css?theme=dark", new URL(location, "http://bos.test"));
    const assetPath = stylesheet.pathname + stylesheet.search;
    expect((await request(gateway, { path: assetPath, headers: { origin: "null" } })).status).toBe(200);
    expect(gateway.seen[0]).toMatchObject({
      url: "/api/proxy/https/example.test/docs/site.css?theme=dark",
      headers: { "x-bos-username": "alice" },
    });
    expect(gateway.seen[0].headers["x-bos-auth-role"]).toBeUndefined();
    expect(gateway.seen[0].headers["x-bos-auth-scope"]).not.toBe("session");

    expect((await request(gateway, { path: assetPath, method: "POST" })).status).toBe(403);
    const ticket = location.split("/")[4];
    expect((await request(gateway, { path: assetPath.replace(ticket, "invalid") })).status).toBe(401);
    expect((await request(gateway, { path: "/api/fs", headers: { cookie: `bos_session=${ticket}` } })).status).toBe(401);
    expect(gateway.seen).toHaveLength(1);
  } finally {
    await gateway.close();
  }
});

test("the proxy ticket expires independently of the session and is revoked on sign-out", async () => {
  let clock = Date.UTC(2026, 10, 30);
  const sessions = await useSessions(makeConfig(), { alice: false }, () => clock);
  try {
    const token = sessions.tokenFor("alice");
    const session = (await authenticateToken(token))!;
    const ticket = mintProxyTicket(session);
    expect(await authenticateProxyTicket(ticket)).toBe("alice");
    clock += 5 * 60 * 1000;
    expect(await authenticateProxyTicket(ticket)).toBeNull();
    expect(await authenticateToken(token)).not.toBeNull();

    const freshTicket = mintProxyTicket(session);
    expect(await authenticateProxyTicket(freshTicket)).toBe("alice");
    endAllSessions("alice");
    expect(await authenticateProxyTicket(freshTicket)).toBeNull();
  } finally {
    await sessions.cleanup();
  }
});
