import { NextRequest, NextResponse } from "next/server";
import { matchRoute, isPluginRegistered } from "@/lib/bos-plugins/route-registry";
import type { PluginRouteContext } from "@/lib/bos-plugins/types";
import { pluginRouteRefusal } from "@/lib/bos-plugins/route-caller";
import { logger } from "@/lib/logging";
import { installedItemOrigin } from "@/system/items/installed";
import { itemPageHeaders } from "@/os/app-sandbox";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// /api/plugin/<pluginId>/<path> — an installed plugin's own routes.
//
// For BOS's own pages (057 G-7) — who may call is decided in
// src/lib/bos-plugins/route-caller.ts. A consequence: a plugin route cannot be a
// cross-site navigation's target — an OAuth redirect comes back through
// /api/integrations/oauth, as integrations' already do. An opaque-origin app
// reaches its own plugin through the parent frame (plugin-broker.ts), which is
// same-origin.
//
// What a handler logs goes to BOS's logger under `bos-plugin.<id>`.
//
// A third-party item's every answer carries the opaque-origin sandbox as a CSP
// (`itemPageHeaders`): a plugin-served app's page — or any HTML its plugin
// answers — opened outside BOS's window must not run at BOS's origin.

/** The handler's response with the item's page headers set. A handler may
 *  return a Response whose headers are immutable (one it fetched), so the
 *  headers are copied rather than set in place. */
async function withItemPageHeaders(pluginId: string, res: Response): Promise<Response> {
  const extra = Object.entries(itemPageHeaders(await installedItemOrigin(pluginId)));
  if (extra.length === 0) return res;
  const headers = new Headers(res.headers);
  for (const [name, value] of extra) headers.set(name, value);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function buildHandler(method: string) {
  return async function handler(
    req: NextRequest,
    { params }: { params: Promise<{ pluginId: string; path: string[] }> },
  ) {
    const { pluginId, path: pathSegments } = await params;
    const path = "/" + pathSegments.join("/");
    const refusal = await pluginRouteRefusal(req, pluginId, method, path);
    if (refusal) return NextResponse.json({ error: refusal }, { status: 403 });

    if (!isPluginRegistered(pluginId)) {
      return NextResponse.json(
        { error: `Plugin '${pluginId}' is not installed or active.` },
        { status: 404 },
      );
    }

    const routeHandler = matchRoute(pluginId, method, path);
    if (!routeHandler) {
      return NextResponse.json(
        { error: `No handler for ${method} ${path} in plugin '${pluginId}'.` },
        { status: 404 },
      );
    }

    const component = `bos-plugin.${pluginId}`;
    const ctx: PluginRouteContext = {
      pluginId,
      log: {
        info: (msg) => logger().info(component, msg),
        warn: (msg) => logger().warn(component, msg),
        error: (msg) => logger().error(component, msg),
      },
    };

    let res: Response;
    try {
      res = await routeHandler(req, ctx);
    } catch (err) {
      // The handler's own failure: logged with its cause, answered with it.
      logger().error(component, `route ${method} ${path} failed`, err);
      return NextResponse.json({ error: (err as Error).message }, { status: 500 });
    }
    return withItemPageHeaders(pluginId, res);
  };
}

export const GET = buildHandler("GET");
export const POST = buildHandler("POST");
export const PUT = buildHandler("PUT");
export const DELETE = buildHandler("DELETE");
export const PATCH = buildHandler("PATCH");
