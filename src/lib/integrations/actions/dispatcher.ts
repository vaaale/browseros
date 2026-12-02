// Adapter → assistant-tool naming, shared by the server tool registry
// (src/lib/assistant/tools/server/integrations.ts) and the capabilities
// registry. Framework-free (no react, no server-only), so client-side
// tool-metadata reads stay free of Node/Google APIs. The adapter call itself
// is `invokeAdapterMethodDirect` (./invoke-server.ts), server-only.
//
// One tool per adapter method. Naming convention (see docs/dev/integrations.md
// and capabilities-registry.ts):
//
//   <serviceId>_<object>_<verb>   (snake_case)
//   e.g. gmail_messages_list, drive_files_list, calendar_events_create
//
// The integration id (e.g. `gsuite`) is deliberately NOT included in the
// action name — service ids (gmail, drive, calendar, contacts, …) are unique
// across BOS's registered integrations and the shorter name reads better in
// LLM tool listings.
//
// The `<object>_<verb>` tail is the adapter method's descriptor id (see the
// GmailMethodName / DriveMethodName / CalendarMethodName / ContactsMethodName
// unions in each adapter's `*-methods.ts`).
//
// Scope gating is done in TWO places:
//   - Tool visibility: the capabilities registry's allowlist/deferred gating
//     means the LLM only sees tools it's allowed to use.
//   - Server: every invoke checks scopes via ServiceAdapter.withScope
//     (tool visibility is presentation, not authorization).

/**
 * Build the assistant tool name for an adapter method. Kept in one place so
 * the tool registry, the capabilities registry, and the invoke route agree.
 *
 * The integrationId argument is accepted for callsite documentation (which
 * integration this action belongs to) but intentionally not embedded in the
 * name — service ids are already unique across integrations.
 */
export function actionNameFor(
  _integrationId: string,
  serviceId: string,
  method: string,
): string {
  return `${serviceId}_${method}`;
}
