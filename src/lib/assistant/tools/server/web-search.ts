import "server-only";
import type { AssistantTool } from "../../tools";
import { serverTool, parallel, schema, p } from "./util";
import { webSearch, isNativeWebSearchAvailable, webFetch, isNativeWebFetchAvailable, type WebSearchInput } from "@/lib/agent/web-search";
import { fetchResource, type FetchedResource } from "@/lib/net";
import * as vfs from "@/os/vfs";

// Web tools (ported from WebSearchActions.tsx): native provider web search and
// a readable-text URL fetch. The old client computed `webSearchAvailable` from
// /api/agent/provider and disabled the action; server-side the same check runs
// per call and unavailability is reported in-band.

/**
 * `output_path` — write the fetched content straight to the VFS and return only
 * a receipt (040-okf-knowledge-base FR-024).
 *
 * This is what makes "ingest a URL without the document passing through the
 * model" actually possible. Without it, every acquisition tool returns content
 * as a tool-result string, so the ONLY way to persist it is for the model to
 * re-emit the whole document as output tokens — the exact cost the ingest
 * redesign exists to avoid. With a path, downstream tools (okf_add_raw_source's
 * `sourcePath`, file_read, …) reference the bytes instead of re-transcribing
 * them.
 */
export function isWritableVfsPath(p: string): boolean {
  return p.startsWith("/") && !p.split("/").includes("..");
}

export async function writeFetched(outputPath: string, url: string, content: string): Promise<string> {
  await vfs.writeText(outputPath, content);
  return (
    `Fetched ${url} → wrote ${content.length} characters to ${outputPath}. ` +
    `The content is deliberately NOT included here. Reference it by path (e.g. pass it as sourcePath, ` +
    `or file_read it) rather than asking for it again.`
  );
}

/**
 * The same receipt for a binary resource — an image, a video, a PDF — whose
 * bytes are written verbatim.
 *
 * This is the asset half of FR-024/ADR-008: the ingest agent downloads a
 * chapter's images with `output_path` and then interprets them with
 * `view_image`. Routing those bytes through a string first replaced every
 * non-UTF-8 byte with U+FFFD and destroyed the file at download time, which the
 * provider only reported one turn later, as a fatal `400 Failed to load image
 * or audio file` on the whole run.
 */
export async function writeFetchedBytes(
  outputPath: string,
  url: string,
  bytes: Buffer,
  contentType: string,
): Promise<string> {
  await vfs.writeBuffer(outputPath, bytes);
  return (
    `Fetched ${url} → wrote ${bytes.length} bytes${contentType ? ` of ${contentType}` : ""} to ${outputPath}. ` +
    `The content is binary and deliberately NOT included here. Reference it by path (e.g. pass it as sourcePath, ` +
    `or view_image it) rather than asking for it again.`
  );
}

export function webSearchTools(): Record<string, AssistantTool> {
  return {
    // Both are stateless network reads against the provider API — safe to run
    // several at once, and the case where concurrency pays off most (a turn
    // that fans out across several sources).
    web_search: parallel(serverTool(
      "web_search",
      "Search the web with Anthropic native web search. Use for current facts, recent events, or source-backed answers. Always cite source URLs from the results.",
      schema(
        {
          query: p.str("Search query, 2-1000 characters."),
          allowed_domains: p.strArr("Optional domain allowlist, e.g. ['example.com']. Do not combine with blocked_domains."),
          blocked_domains: p.strArr("Optional domain blocklist, e.g. ['example.com']. Do not combine with allowed_domains."),
        },
        ["query"],
      ),
      async (input, ctx) => {
        if (!(await isNativeWebSearchAvailable())) {
          return "Error: web_search: not available for the current provider — native web search needs an Anthropic or OpenAI provider with an API key (Settings → AI Provider). Answer from your own knowledge or ask the user to switch providers.";
        }
        const result = await webSearch(input as unknown as WebSearchInput, ctx.runId);
        const lines = [`Web search results for: ${result.query}`];
        if (result.text) lines.push("", result.text);
        if (result.hits.length) {
          lines.push("", "Sources:");
          result.hits.forEach((hit, index) => {
            lines.push(`${index + 1}. ${hit.title || hit.url} - ${hit.url}${hit.page_age ? ` (${hit.page_age})` : ""}`);
          });
        }
        lines.push("", "When answering, cite the relevant source URLs explicitly.");
        return lines.join("\n");
      },
    )),

    web_fetch: parallel(serverTool(
      "web_fetch",
      "Fetch a specific URL and return its readable content as markdown, with links preserved. Use for a single known URL when web_search's summaries are not enough.\n\n" +
        "Set output_path when you do not need to READ the page yourself — e.g. archiving it, or handing it to another tool. The content is written straight to that VFS path and only a short confirmation comes back, so a long document never enters your context and you never have to retype it to store it.\n\n" +
        "This is also how you download a binary asset — an image, a video, a PDF: its bytes are stored verbatim at output_path, ready for view_image or video_keyframes. A binary URL fetched WITHOUT output_path is an error, since there is nothing readable to return.",
      schema(
        {
          url: p.str("Absolute URL to fetch (http/https)."),
          output_path: p.str(
            "Optional VFS path to write the content to (e.g. /workspace/article.md). When set, the content is NOT returned — you get a confirmation with the path and size instead.",
          ),
        },
        ["url"],
      ),
      async (input, ctx) => {
        const url = String(input.url ?? "").trim();
        if (!url) return "Error: web_fetch: url is required — provide an absolute http(s) URL.";
        const outputPath = String(input.output_path ?? "").trim();
        if (outputPath && !isWritableVfsPath(outputPath)) {
          return "Error: web_fetch: output_path must be an absolute VFS path with no '..' segments (e.g. /workspace/article.md).";
        }
        const deliver = async (resource: FetchedResource): Promise<string> => {
          if (resource.kind === "binary") {
            // Bytes can only be delivered to a path. Returning them in-band
            // would mean stringifying them, which is the corruption this tool
            // now exists to avoid — so say what to do instead.
            if (!outputPath) {
              return (
                `Error: web_fetch: ${url} is binary (${resource.contentType || "unknown type"}, ${resource.bytes.length} bytes), ` +
                `not readable text. Set output_path to save it, then interpret it with view_image (image) or ` +
                `video_keyframes (video).`
              );
            }
            return writeFetchedBytes(outputPath, url, resource.bytes, resource.contentType);
          }
          return outputPath ? writeFetched(outputPath, url, resource.text) : resource.text;
        };

        // Prefer the provider's own web-fetch server tool where one exists
        // (Anthropic): it does the extraction upstream and returns cleaner
        // output than any local converter. Everywhere else — a self-hosted or
        // OpenAI-compatible endpoint — fetch and convert locally rather than
        // failing. This tool worked on every provider before native support
        // was added, and taking that away from non-Anthropic users would be a
        // straight downgrade for them.
        if (await isNativeWebFetchAvailable()) {
          try {
            const native = await webFetch(url, ctx.runId);
            return await deliver({ kind: "text", contentType: "text/markdown", text: native.content });
          } catch (err) {
            // The native tool can decline for reasons the local path doesn't
            // share (most often: the URL never appeared earlier in the
            // conversation, which it requires). Fall through rather than
            // surface a provider-specific rule as a dead end.
            const detail = err instanceof Error ? err.message : String(err);
            try {
              return await deliver(await fetchResource(url));
            } catch (fallbackErr) {
              const fallbackDetail = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
              return `Error: web_fetch: ${detail} (direct fetch also failed: ${fallbackDetail})`;
            }
          }
        }

        try {
          return await deliver(await fetchResource(url));
        } catch (err) {
          return `Error: web_fetch: ${err instanceof Error ? err.message : String(err)}`;
        }
      },
    )),
  };
}
