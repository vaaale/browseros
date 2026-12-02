import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/lib/http/json-body";
import { invokeAdapterMethodDirect } from "@/lib/integrations/actions/invoke-server";
import {
  IntegrationAuthError,
  IntegrationConfigError,
  IntegrationError,
  IntegrationNotFoundError,
  IntegrationScopeError,
} from "@/lib/integrations/errors";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface InvokeBody {
  method?: string;
  args?: Record<string, unknown>;
}

// POST /api/integrations/[id]/services/[serviceId]/invoke
//
// Invoke one adapter method over HTTP — the API items use (e.g. the
// knowledge-base service). A thin delegate: it validates the body, calls the
// one invoke (`invokeAdapterMethodDirect`, which the assistant's integration
// tools call in-process), and maps the IntegrationError subclasses to
// structured `{ error: { code, … } }` payloads:
//   unknown service / adapter / method → 404, scope → 403, auth → 401,
//   config → 400, any other IntegrationError → 500.
// Scope + auth checks live in the adapter's `withScope`, so every caller gets
// them — tool visibility in the assistant is presentation, not authorization.
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; serviceId: string }> },
) {
  const { id, serviceId } = await params;

  const bodyResult = await readJsonBody<InvokeBody>(req);
  if (!bodyResult.ok) return NextResponse.json({ error: { code: "bad_request", message: bodyResult.error } }, { status: 400 });
  const body: InvokeBody = bodyResult.body;
  const methodName = body.method;
  if (!methodName || typeof methodName !== "string") {
    return NextResponse.json(
      { error: { code: "bad_request", message: "missing `method` in request body" } },
      { status: 400 },
    );
  }
  const args = (body.args ?? {}) as Record<string, unknown>;

  try {
    const result = await invokeAdapterMethodDirect({ integrationId: id, serviceId, method: methodName, args });
    return NextResponse.json({ result });
  } catch (err) {
    if (err instanceof IntegrationNotFoundError) {
      return NextResponse.json({ error: { code: err.code, message: err.message } }, { status: 404 });
    }
    if (err instanceof IntegrationScopeError) {
      return NextResponse.json(
        {
          error: {
            code: err.code,
            message: err.message,
            scope: err.scope,
            integrationId: err.integrationId,
          },
        },
        { status: 403 },
      );
    }
    if (err instanceof IntegrationAuthError) {
      return NextResponse.json(
        { error: { code: err.code, message: err.message, integrationId: err.integrationId } },
        { status: 401 },
      );
    }
    if (err instanceof IntegrationConfigError) {
      return NextResponse.json(
        { error: { code: err.code, message: err.message, integrationId: err.integrationId } },
        { status: 400 },
      );
    }
    if (err instanceof IntegrationError) {
      return NextResponse.json(
        { error: { code: err.code, message: err.message, integrationId: err.integrationId } },
        { status: 500 },
      );
    }
    return NextResponse.json(
      { error: { code: "internal", message: (err as Error).message ?? "internal error" } },
      { status: 500 },
    );
  }
}
