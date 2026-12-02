// BOS Plugin SDK — import as "#bos-plugin-sdk" from plugin code, for TYPES.
//
// Types only (057 FR-002). An item's plugin gets its SDK as the argument of its
// factory (`module.exports = (sdk) => …`): that SDK is bound to the item and
// records every registration in the item's ledger, which BOS releases on
// uninstall. This module used to re-export the raw register functions, which
// let a plugin register under any id and outside its ledger — nothing would
// ever have released it.

export type {
  BosPluginContext,
  BosPluginModule,
  PluginRouteContext,
  RouteMethod,
  RouteHandler,
  SettingsPanelRegistration,
  VoiceEnginePlugin,
  EngineCapabilities,
  SpeechStream,
  SpeechStreamFormat,
  SpeechStreamRequest,
  PluginUse,
} from "@/lib/bos-plugins/types";
export type { EmbeddingResult, ItemEmbeddings } from "@/lib/bos-plugins/item-embeddings";

/** How a plugin tells `sdk.embeddings`' failures apart — by `err.name`, since
 *  CommonJS plugin code cannot `instanceof` BOS's classes (065).
 *  `EmbeddingsRequestError` also carries `kind`, `status` and `batch`. */
export type EmbeddingsErrorName = "EmbeddingsNotConfiguredError" | "EmbeddingsRequestError" | "ItemUseRefusedError";
export type { ItemSdk, ItemToolDeclaration, ItemToolHandler } from "@/lib/bos-plugins/sdk";
// 074: a method pack's upstream source (`sdk.registerMethodSource`); its
// optional members' shapes: setup (075), map (076), topology/people (077) and
// customize (078), which refuses an edit by throwing an Error with this name.
export type { MethodSource, MethodSourceContext, SetupQuestion, SetupAnswers } from "@/lib/specs/method/sources";
export type {
  MethodMap,
  MethodMapNode,
  MethodTopology,
  TopologyStep,
  TopologySpawn,
  CustomisationPoint,
  MethodPerson,
  CustomiseEdit,
  CustomiseScope,
  CustomiseResult,
} from "@/lib/specs/method/types";
export type CustomiseErrorName = "CustomiseRefused";
export type { UpstreamFetch } from "@/lib/specs/method/upstream-fetch";
/** MCP for items (062): `sdk.mcp`, called as one of the item's own agents. */
export type { ItemMcp, McpProgress, McpCallResult, McpErrorName } from "@/lib/bos-plugins/item-mcp";
/** What an item tool's handler is told about its call (062). */
export type { ItemToolContext } from "@/lib/agent/tool-bridge";

/** What every hook is told about its run (`ctx`): its ids, the hook sets
 *  serving it (`sets`) and its stop (`signal`) — 067. */
export type { RunContext } from "@/lib/plugins/types";
export type { PrepareTurnContext } from "@/lib/assistant/hooks";
/** Why a run failed, as fields — `run_finished.failure` (067 FR-004). */
export type { RunFailure, HookRunFailure } from "@/lib/assistant/run-events";

/** How an engine tells BOS a voice is gone from its server — by `err.name`,
 *  since CommonJS plugin code cannot `instanceof` BOS's classes (067 FR-008).
 *  Throw `Object.assign(new Error(<your server's words>), { name:
 *  "VoiceNotFoundError", voiceId })` from `speak`; BOS answers it as a voice
 *  failure naming the voice. An older BOS reports it as the plain error it is. */
export type VoiceEngineErrorName = "VoiceNotFoundError";
