/**
 * Export audit trail.
 *
 * Written to the server's structured logs rather than a database table, which
 * means it needs no migration and — more importantly — the user cannot reach
 * it. Anything stored in their own session or metadata could in principle be
 * edited by them; a server log cannot.
 *
 * Read these in Vercel under the project's Logs tab, filtering on TMDMAP_AUDIT.
 */

export type AuditEvent = {
  action: "export_dxf" | "export_png" | "export_pdf" | "view_map" | "search" | "site_opened";
  account: string;
  ip?: string;
  lat?: number;
  lon?: number;
  gridRef?: string | null;
  jobRef?: string;
  detail?: string;
  /** The term searched for. Every site a map was taken of began with one. */
  query?: string;
};

export function audit(event: AuditEvent): void {
  // Single line, machine-greppable, no secrets.
  const row = {
    tag: "TMDMAP_AUDIT",
    at: new Date().toISOString(),
    ...event,
  };
  console.log(JSON.stringify(row));
}

/** Pulls the caller's IP from the proxy headers, as far as they can be trusted. */
export function clientIp(headers: Headers): string {
  return (
    headers.get("x-forwarded-for")?.split(",")[0].trim() ??
    headers.get("x-real-ip") ??
    "unknown"
  );
}
