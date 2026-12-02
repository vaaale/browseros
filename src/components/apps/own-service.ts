// `services:read` reaches the app's OWN item's service — the rule the `plugin`
// capability follows for an item's plugin (plugin-broker.ts, `assertOwnItem`).
// An installed item's service id is its item id, as its app's id is, so "own"
// is one comparison. The app id is the PARENT's (IframeApp's `appId`), never a
// value the frame sends.

/** The service id a `services:*` call names, when it is the app's own. */
export function ownServiceId(method: string, params: Record<string, unknown>, appId: string): string {
  const id = typeof params.id === "string" ? params.id.trim() : "";
  if (!id) throw new Error(`${method}: a service id is required`);
  if (id !== appId) throw new Error(`app "${appId}" may reach only its own service, not "${id}"`);
  return id;
}
