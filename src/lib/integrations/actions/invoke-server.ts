import "server-only";
import "@/lib/integrations"; // side-effect: register manifests + adapters
import { getService } from "@/lib/integrations/registry";
import { getAdapterEntry, getAdapterMethod } from "@/lib/integrations/actions/adapter-registry";
import { IntegrationNotFoundError } from "@/lib/integrations/errors";

// THE adapter-method invoke: service → adapter → method lookup, then the call.
// Two callers, one lookup:
//   - the assistant's integration tools (src/lib/assistant/tools/server/
//     integrations.ts), in-process — a scheduled run has no request context,
//     so it must not go over HTTP;
//   - POST /api/integrations/[id]/services/[serviceId]/invoke, which items
//     call over HTTP (e.g. the knowledge-base service) and which maps the
//     errors thrown here to status codes.
// A lookup miss is an IntegrationNotFoundError; adapter failures are the
// adapter's own IntegrationError subclasses, carrying the `.code`/`.scope`/
// `.integrationId` both callers read.
export async function invokeAdapterMethodDirect(input: {
  integrationId: string;
  serviceId: string;
  method: string;
  args: Record<string, unknown>;
}): Promise<unknown> {
  const where = { integrationId: input.integrationId };
  const svc = getService(input.integrationId, input.serviceId);
  if (!svc) throw new IntegrationNotFoundError("unknown_service", `Unknown service: ${input.integrationId}/${input.serviceId}`, where);

  const entry = getAdapterEntry(input.integrationId, input.serviceId);
  if (!entry) throw new IntegrationNotFoundError("no_adapter", `No adapter registered for ${input.integrationId}/${input.serviceId}`, where);

  const meta = getAdapterMethod(input.integrationId, input.serviceId, input.method);
  if (!meta) throw new IntegrationNotFoundError("unknown_method", `Unknown method: ${input.method}`, where);

  const adapter = entry.createAdapter();
  return meta.invoke(adapter, input.args);
}
