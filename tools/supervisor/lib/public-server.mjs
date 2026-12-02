// The Supervisor's PUBLIC server — the container's one port, and so its front
// door. Every request and WebSocket upgrade that reaches BOS from outside the
// process comes through here: a service's own traffic
// (/__supervisor/services/<id>), the control surface (/__supervisor/*), and
// everything else, proxied to the pinned version (base or a preview).
import http from "node:http";
import { handleControl, pinnedVersion, proxyTo, forwardUpgrade, proxyServiceHttp, proxyServiceUpgrade } from "./control.mjs";

/** @param {(req: http.IncomingMessage) => null | { status: number, error: string }} admit
 *    the front door (front-door.mjs), asked before anything else. */
export function createPublicServer(admit) {
  const server = http.createServer((req, res) => {
    const refused = admit(req);
    if (refused) {
      res.writeHead(refused.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: refused.error }));
      return;
    }
    const url = new URL(req.url, "http://localhost");
    // A service's own plain-HTTP traffic, at /__supervisor/services/<id>(/...)
    // — checked before the generic /__supervisor/* control-route branch
    // below, since this shares the same prefix.
    const svcMatch = url.pathname.match(/^\/__supervisor\/services\/([a-zA-Z0-9._-]+)(\/.*)?$/);
    if (svcMatch) {
      const subPath = (svcMatch[2] || "/") + url.search;
      void proxyServiceHttp(svcMatch[1], subPath, req, res);
      return;
    }
    if (url.pathname === "/__supervisor" || url.pathname.startsWith("/__supervisor/")) {
      const sub = url.pathname === "/__supervisor" ? "" : url.pathname.slice("/__supervisor/".length);
      void handleControl(req, res, sub);
      return;
    }
    const port = pinnedVersion(req)?.port;
    if (!port) { res.writeHead(502, { "Content-Type": "text/plain" }); res.end("No base version"); return; }
    proxyTo(port, req, res);
  });

  // Proxy WebSocket upgrades: a service's own socket (e.g. Terminal's shell
  // socket, at /__supervisor/services/<id>/ws) takes priority; everything
  // else (e.g. next dev's HMR socket) forwards to the pinned version as before.
  server.on("upgrade", (req, clientSocket, head) => {
    const refused = admit(req);
    if (refused) {
      // A declined upgrade is answered with a normal status (RFC 6455 §4.2.2).
      clientSocket.end(`HTTP/1.1 ${refused.status} ${http.STATUS_CODES[refused.status]}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n${JSON.stringify({ error: refused.error })}`);
      return;
    }
    const url = new URL(req.url, "http://localhost");
    const svcMatch = url.pathname.match(/^\/__supervisor\/services\/([a-zA-Z0-9._-]+)\/ws$/);
    if (svcMatch) {
      void proxyServiceUpgrade(svcMatch[1], req, clientSocket, head);
      return;
    }
    const port = pinnedVersion(req)?.port;
    if (!port) return clientSocket.destroy();
    forwardUpgrade(port, req, clientSocket, head);
  });

  return server;
}
