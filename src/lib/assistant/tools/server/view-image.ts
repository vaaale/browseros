import "server-only";
import type { AssistantTool, ToolExecuteResult } from "../../tools";
import { serverTool, parallel, schema, p } from "./util";
import * as vfs from "@/os/vfs";
import { getMimeDatabase } from "@/lib/mime/database";
import { mimeForName } from "@/lib/mime/resolve";

// Lets an agent actually SEE an image (real visual understanding), rather
// than only reading file bytes as text — the multimodal counterpart to
// file_to_markdown for document formats. Used by the OKF ingest sub-agent for
// image sources (040-okf-knowledge-base), but generally useful wherever an
// agent needs to reason about an image's actual content.

const SUPPORTED_IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const MAX_BYTES = 5 * 1024 * 1024;

/**
 * What the file's BYTES say it is, independent of its name — or null when they
 * are not a supported image at all.
 *
 * An attachment is a one-way door: once image bytes enter the transcript they
 * are replayed on every subsequent model turn, so a provider that rejects them
 * (`400 Failed to load image or audio file`) fails not just this turn but every
 * retry — the whole run, with no path back. A tool error is recoverable; an
 * attachment is not. That asymmetry is why this check belongs here, before the
 * bytes become one, and why trusting the extension is not enough: the file that
 * triggered the real failure was a text-corrupted PNG that still ended in
 * `.png`.
 */
export function sniffImageMime(buf: Buffer): string | null {
  const startsWith = (...sig: number[]) =>
    buf.length >= sig.length && sig.every((byte, i) => buf[i] === byte);
  if (startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (startsWith(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (startsWith(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (buf.length >= 12 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") {
    return "image/webp";
  }
  return null;
}

export function viewImageTools(): Record<string, AssistantTool> {
  return {
    // Pure VFS read — several images can be pulled in at once (e.g. reviewing
    // a set of screenshots). Note this is why view_image exists as its own tool
    // rather than folding image support into video_keyframes: the latter is
    // run_command-backed and must stay sequential.
    view_image: parallel(serverTool(
      "view_image",
      "View an image at a VFS path so you can actually reason about its visual content (not just read bytes as text). Returns the image to you directly as a vision content block. Supports PNG/JPEG/GIF/WebP, up to 5MB.",
      schema({ path: p.str("VFS path to the image, e.g. /workspace/photo.jpg.") }, ["path"]),
      async (input): Promise<string | ToolExecuteResult> => {
        const path = String(input.path ?? "").trim();
        if (!path) return "Error: view_image: path is required.";
        const mimeType = mimeForName(await getMimeDatabase(), path) ?? "application/octet-stream";
        if (!SUPPORTED_IMAGE_MIME.has(mimeType)) {
          return `Error: view_image: unsupported or non-image file type (${mimeType}) — supported: ${[...SUPPORTED_IMAGE_MIME].join(", ")}.`;
        }
        let buf: Buffer;
        try {
          buf = await vfs.readBuffer(path);
        } catch (err) {
          return `Error: view_image: could not read ${path}: ${err instanceof Error ? err.message : String(err)}`;
        }
        if (buf.length > MAX_BYTES) {
          return `Error: view_image: ${path} is ${buf.length} bytes, over the ${MAX_BYTES}-byte limit.`;
        }
        // Trust the bytes over the name, and refuse rather than attach what the
        // provider will reject (see sniffImageMime).
        const actualMime = sniffImageMime(buf);
        if (!actualMime) {
          return (
            `Error: view_image: ${path} is not a readable image — its first bytes match no supported image format ` +
            `(${[...SUPPORTED_IMAGE_MIME].join(", ")}), so it cannot be viewed. A download that saved the image as ` +
            `text is the usual cause: re-download it with web_fetch({url, output_path}), and if it still fails, ` +
            `carry on without this image's interpretation rather than retrying.`
          );
        }
        return {
          text: `Viewing image: ${path}`,
          attachments: [{ type: "image", mimeType: actualMime, data: buf.toString("base64"), vfsPath: path }],
        };
      },
    )),
  };
}
