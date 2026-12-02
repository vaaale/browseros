// Ids of the built-in plugins, in the order they are first switched on.
// Side-effect free: importing it registers nothing (src/plugins/builtins.ts
// does that), so the plugin settings can read the list without loading them.
export const BUILTIN_PLUGIN_IDS = ["bos-compaction", "bos-memory", "bos-self-heal"] as const;
