import type { AppManifest } from "@/os/types";

// Workflows US24 (FR-102): the window BOS shows an A2UI surface in when an
// installed app asks (`__bos.surface.open`). Opened only that way — never from
// the Dock — so it is hidden, and one window per surface.
const manifest: AppManifest = {
  id: "surface",
  name: "Surface",
  icon: "PanelsTopLeft",
  defaultWidth: 760,
  defaultHeight: 640,
  order: 57,
  builtin: true,
  hidden: true,
};

export default manifest;
