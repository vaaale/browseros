import { test, expect } from "@playwright/test";
import { toolImagesFor } from "../../src/components/agent/v2/ToolCardSummary";
import type { ToolCardData } from "../../src/components/agent/v2/ToolCallCard";
import { attachmentSrc } from "../../src/lib/assistant/messages";
import type { Attachment } from "../../src/lib/assistant/messages";

// An image a tool produced belongs to the assistant's MESSAGE — the same
// surface an MCP app and a user's own image attachment already render on — not
// to the tool card's Output section.
//
// This is not a style preference. OutputSection renders `{open && children}`
// and every collapse flag defaults to closed (ToolCardSectionState.ts), so an
// image parked there is never mounted; see tests/components/mcp-app-placement.
// test.ts for the same bug costing an MCP app its `resources/read`.
//
// REPRODUCTION, before the fix: MessageListV2 rendered `m.attachments` only
// under `if (m.role === "user")`. BOS could carry an image on a tool result all
// the way to the model (Attachment, agent-loop.ts:442, model-turn.ts) and had
// no way at all to show it to the user — uploads in, nothing out. In
// production (c-mupoih5bb8bz) the agent fell back to emitting markdown image
// URLs, which is the one surface that cannot work: rehype-sanitize's default
// schema allows only http/https in `img src`, so its data: fallback was
// stripped to a bare <img> too.
//
// That the element reaches the DOM is a rendered-DOM fact and belongs to the
// browser suite; this file pins WHICH SURFACE owns the image, and what src it
// is given.
//
//   npm run test:unit -- tests/components/tool-result-images.test.ts

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function image(vfsPath?: string): Attachment {
  return { type: "image", mimeType: "image/png", data: PNG, ...(vfsPath ? { vfsPath } : {}) };
}

function card(callId: string, attachments?: Attachment[]): ToolCardData {
  return {
    callId,
    name: "mcp_tool_call",
    args: "{}",
    status: "done",
    result: "[1 image returned]",
    ...(attachments ? { attachments } : {}),
  };
}

test.describe("a tool-produced image belongs to the message", () => {
  test("the message's images are collected from its tool calls", () => {
    const images = toolImagesFor([card("a"), card("b", [image("/Attachments/abc.png")])]);
    expect(images).toHaveLength(1);
    expect(images[0].callId).toBe("b");
    expect(images[0].attachment.vfsPath).toBe("/Attachments/abc.png");
  });

  test("several images in one turn are kept in call order", () => {
    const images = toolImagesFor([
      card("a", [image("/Attachments/1.png")]),
      card("b"),
      card("c", [image("/Attachments/2.png"), image("/Attachments/3.png")]),
    ]);
    expect(images.map((i) => i.attachment.vfsPath)).toEqual([
      "/Attachments/1.png",
      "/Attachments/2.png",
      "/Attachments/3.png",
    ]);
  });

  test("a turn with no image yields nothing to render", () => {
    expect(toolImagesFor([card("a"), card("b")])).toEqual([]);
  });

  test("a non-image attachment is not drawn as an image", () => {
    const pdf: Attachment = { type: "file", mimeType: "application/pdf", data: "JVBERi0=" };
    expect(toolImagesFor([card("a", [pdf])])).toEqual([]);
  });

  test("a persisted image is served from its VFS path, not as a data URI", () => {
    // Same-origin, browser-cacheable, and it keeps a 1.7 MB render out of the
    // DOM as a ~2.3 MB base64 string on every re-render.
    expect(attachmentSrc(image("/Attachments/abc.png"))).toBe(
      "/api/fs/raw?path=%2FAttachments%2Fabc.png",
    );
  });

  test("an image that was never persisted still renders inline", () => {
    // Transcripts written before this change, and the live stream event, carry
    // bytes with no path. Falling back is what keeps old chats intact.
    expect(attachmentSrc(image())).toBe(`data:image/png;base64,${PNG}`);
  });

  test("a path with characters that need escaping survives the round trip", () => {
    expect(attachmentSrc({ type: "image", mimeType: "image/png", vfsPath: "/Attachments/a b&c.png", data: "" })).toBe(
      "/api/fs/raw?path=%2FAttachments%2Fa%20b%26c.png",
    );
  });
});
