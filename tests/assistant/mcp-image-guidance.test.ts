import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { assistantTools } from "../../src/lib/assistant/registry";

// The model has to be TOLD that an inline image is the way to show a picture,
// because the alternative looks like it works and does not.
//
// REPRODUCTION, after the attachment plumbing shipped and was deployed: the
// agent re-ran the same ComfyUI task and still ended on a markdown URL. It had
// called the one tool that could have returned the image —
//
//     mcp_tool_call{server: "comfy-mcp", tool: "fetch_outputs",
//                   args: {prompt_id: "…", out_dir: "…", url_only: true}}
//
// — and asked for `url_only: true`, the exact opposite of that tool's
// `inline_images: true`. Nothing in its context connected "show the user an
// image" to "ask the tool for the bytes": the fix was reachable only by
// guessing, and the model guessed the way it already had.
//
// This pins the one sentence that closes that gap. It reads as a test of
// wording, and it is: the wording IS the mechanism here — the model's choice of
// argument is the only thing standing between a working image and another
// broken markdown URL. Deleting the line as noise is the regression.
//
//   npm run test:unit -- tests/assistant/mcp-image-guidance.test.ts

test.describe("mcp_tool_call tells the model how an image reaches the chat", () => {
  test("the description points at a tool's own inline-image option", () => {
    const description = assistantTools().mcp_tool_call?.description ?? "";
    expect(description.toLowerCase()).toContain("inline");
    expect(description.toLowerCase()).toContain("image");
  });

  test("it says a URL is not a way to show an image", () => {
    // The failure mode is specifically that the model believes a markdown URL
    // renders. Naming the losing option is what overrides a belief; describing
    // only the winning one leaves the belief intact.
    const description = assistantTools().mcp_tool_call?.description.toLowerCase() ?? "";
    expect(description).toContain("url");
  });
});
