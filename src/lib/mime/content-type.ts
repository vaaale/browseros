import "server-only";
import { ancestorsOf, getMimeDatabase } from "./database";
import { mimeForName } from "./resolve";

// 086: the Content-Type BOS serves for a file. One place for what a name is told
// to the browser — the raw-file route (which also looks at content), the installed
// apps' assets and a service's config page use the same rules, so they cannot type
// one file two ways.

/** `mime` as sent: a kind of text/plain (which every text/* type is) is UTF-8. */
export function withCharset(mime: string, ancestors: string[]): string {
  return mime === "text/plain" || ancestors.includes("text/plain") ? `${mime}; charset=utf-8` : mime;
}

/** The Content-Type for a NAME alone — nothing is opened. A name no rule knows is
 *  application/octet-stream, which the browser downloads rather than renders. */
export async function contentTypeForName(name: string): Promise<string> {
  const db = await getMimeDatabase();
  const mime = mimeForName(db, name);
  return mime ? withCharset(mime, ancestorsOf(db, mime)) : "application/octet-stream";
}
