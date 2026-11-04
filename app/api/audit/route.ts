import { NextResponse, type NextRequest } from "next/server";
import { requireUser } from "@/lib/apiAuth";
import { createClient } from "@/lib/supabase/server";
import { audit, clientIp, type AuditEvent } from "@/lib/auditLog";

/**
 * Records client-side exports — PNG and PDF are produced in the browser, so
 * they have no server round trip of their own and would otherwise leave no
 * trace at all.
 */
export async function POST(request: NextRequest) {
  const auth = await requireUser(request);
  if ("error" in auth) return auth.error;

  let body: Partial<AuditEvent>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const allowed: AuditEvent["action"][] = [
    "export_png",
    "export_pdf",
    "view_map",
    "site_opened",
  ];
  if (!body.action || !allowed.includes(body.action as AuditEvent["action"])) {
    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  }

  const supabase = await createClient();
  const { data } = await supabase.auth.getUser();

  audit({
    action: body.action as AuditEvent["action"],
    // Taken from the session, never from the request body, so it can't be forged.
    account: data.user?.email ?? "unknown",
    ip: clientIp(request.headers),
    lat: typeof body.lat === "number" ? body.lat : undefined,
    lon: typeof body.lon === "number" ? body.lon : undefined,
    gridRef: body.gridRef ?? null,
    jobRef: typeof body.jobRef === "string" ? body.jobRef.slice(0, 60) : undefined,
    query: typeof body.query === "string" ? body.query.slice(0, 160) : undefined,
  });

  return new NextResponse(null, { status: 204 });
}
