// Side-effect module: registers the GitLab manifest with the integrations
// registry at import time. The parent barrel `src/lib/integrations/index.ts`
// imports this file so any consumer of the barrel triggers registration.
//
// Adapter self-registration follows the GSuite/Telegram pattern: the adapter
// file calls `registerAdapter(...)` at module load and is imported here, which
// is what breaks the registry ↔ adapter circular dependency.
//
// The WEBHOOK HANDLER is registered elsewhere — `webhooks/registry.ts` holds a
// static map the receiver route reads. Two registries, two registrations
// (ADR-8); see `adapters/webhooks-adapter.ts` for why both are needed.

import { registerIntegration } from "../../registry";
import { GITLAB_MANIFEST } from "./manifest";

registerIntegration(GITLAB_MANIFEST);

import "./adapters/webhooks-adapter";

export { GITLAB_MANIFEST, GITLAB_WEBHOOKS_SERVICE, GITLAB_WEBHOOKS_SERVICE_ID } from "./manifest";
