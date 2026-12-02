import "server-only";
import { isSameOriginRequest } from "@/lib/http/same-origin";
import { pluginServedAppPath } from "@/lib/apps/store";

// Who a plugin route answers (057 G-7, design §3.10 "Server: the plugin route").
//
// BOS's own pages, and callers that are not a browser. A no-CORS "simple"
// request from another site reaches a handler even though its response is
// unreadable, so without this any page on the web could make an installed
// plugin act on the user's BOS.
//
// One exception: the files of a plugin-served app. That app runs in an
// OPAQUE-origin frame (a marketplace app, 028) — its page is loaded by BOS's
// page, but every script, style and image it then loads comes from an opaque
// origin and so arrives cross-site. Those are its app's static files, served
// to it as /apps/<id>/ serves every other opaque app's; a GET under the path
// the item declares for them (`appUrl`) is served. Nothing else is: not another
// method there, not a route beside it.

export const CROSS_SITE_REFUSAL = "Plugin routes answer BOS's own pages, not another site.";

/** Why this caller is refused, or null when it may be served. */
export async function pluginRouteRefusal(req: Request, pluginId: string, method: string, routePath: string): Promise<string | null> {
  if (isSameOriginRequest(req)) return null;
  if (method === "GET") {
    const appPath = await pluginServedAppPath(pluginId);
    if (appPath && (routePath === appPath || routePath.startsWith(`${appPath}/`))) return null;
  }
  return CROSS_SITE_REFUSAL;
}
