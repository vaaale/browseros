import type { AppManifest } from "@/os/types";

const manifest: AppManifest = {
  id: "html-viewer",
  name: "HTML Preview",
  icon: "Code2",
  defaultWidth: 900,
  defaultHeight: 640,
  builtin: true,
  hidden: true,
  // Declared here rather than special-cased in the Files app: "open an .html file
  // as a rendered preview" falls out of the generic associations (086). `url: "raw"`
  // hands this component the file's bytes URL, which its <iframe src> (or native
  // element) already knows how to show; `mime: true` hands it the file's type.
  // It renders what a browser can show inline: a document, and an image, a video or
  // an audio file in a native element (./mode.ts works the mode out from the type).
  // Not application/pdf: Chrome refuses its PDF viewer inside a sandboxed frame, and
  // this frame has to stay sandboxed (a previewed page must not reach BOS).
  fileHandlers: ["text/html", "image/*", "video/*", "audio/*"].map((type) => ({
    type,
    capabilities: ["render" as const],
    label: "Web View",
    paramShape: { url: "raw" as const, title: "basename" as const, mime: true as const },
  })),
};

export default manifest;
