// Reading a route's JSON request body — one policy for every route.
//
// A body that is not valid JSON is the CLIENT's error: a 400 that says why. A
// body that cannot be read at all (already consumed, the stream failed) is not
// "invalid JSON" — it propagates, and the route answers 500. A bare
// `catch { return 400 }` around `req.json()` reported both as the first.

export type JsonBodyResult<T> = { ok: true; body: T } | { ok: false; error: string };

export async function readJsonBody<T = unknown>(req: Request): Promise<JsonBodyResult<T>> {
  try {
    return { ok: true, body: (await req.json()) as T };
  } catch (err) {
    if (err instanceof SyntaxError) return { ok: false, error: `invalid JSON body: ${err.message}` };
    throw err;
  }
}
