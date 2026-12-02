import { mediaTypeFromMime, type MediaType } from "@/lib/apps/media";

/** What the viewer was opened to show, when it is media; null for a document.
 *
 *  Launched by the `web_view` tool it is TOLD: `params.mode` and `params.src`.
 *  Launched as a file handler (086) it is given the file's type (`params.mime`,
 *  declared with paramShape `mime: true`) and its raw URL (`params.url`), and works
 *  the mode out itself — so declaring it for `video/*` takes no tool and no core
 *  code. What the tool said wins. Media with nothing to show is not a media launch. */
export function viewerModeOf(params: Record<string, unknown> | undefined): { mode: MediaType; src: string } | null {
  const told = typeof params?.mode === "string" ? mediaTypeFromMime(`${params.mode}/`) : null;
  const src = typeof params?.src === "string" ? params.src : "";
  if (told) return src ? { mode: told, src } : null;
  const fromType = typeof params?.mime === "string" ? mediaTypeFromMime(params.mime) : null;
  const url = typeof params?.url === "string" ? params.url : "";
  return fromType && url ? { mode: fromType, src: url } : null;
}
