// The built-in plugins — listed ONCE (057 fact 8). Importing this module
// registers each with the plugin registry (their init modules call
// registerPlugin at load). instrumentation.ts, the Settings and runs routes and
// ensureDefaultPlugins all use this list; before it, the list was written four
// times and two routes had dropped self-heal from theirs.

import "@/plugins/compaction/init";
import "@/plugins/memory/init";
import "@/plugins/self-heal/init";

export { BUILTIN_PLUGIN_IDS } from "./builtin-ids";
