/**
 * What ReconcileAI records about a SHOPLINE grant's scopes, and how it may describe them.
 *
 * A scope we asked for is not a scope we were granted. Until 30 November 2026 the
 * tRPC OAuth callback stored the REQUESTED list whenever SHOPLINE's token response
 * left `scope` out, and the public review page (`/shopline-review`) called whatever
 * was stored "Granted read-only scopes". So a grant SHOPLINE never described could
 * be shown to a reviewer as confirmed.
 *
 * The rules now:
 *   - a grant is recorded with the scopes SHOPLINE reported for it, or as unknown
 *     (null) when it reported none: `scopesToRecord`;
 *   - the requested list (`SHOPLINE_REQUIRED_SCOPES`) is used only to ASK for
 *     scopes, in the authorize URL; `server/shoplineScopes.test.ts` fails CI if
 *     server code reaches for it anywhere else;
 *   - the page says "Recorded OAuth scopes", and calls them read-only only when
 *     every one is in the read-only set ReconcileAI requests:
 *     `compareWithRequestedScopes`.
 *
 * Rows written before the fix may still hold the requested list. Nothing can tell
 * those apart from a grant SHOPLINE reported identically, which is why the label
 * says "recorded" rather than "granted".
 */
import { SHOPLINE_REQUIRED_SCOPES } from "./shoplineConstants";

/** Splits a reported or stored list: comma- or space-separated, trimmed, no blanks or repeats. */
function scopeList(value: string): string[] {
  return [...new Set(value.split(/[\s,]+/).filter(Boolean))];
}

/**
 * The scopes to store for a grant: what SHOPLINE reported in the token response,
 * normalised to a comma-separated list, or null when it reported none.
 * Never the requested list: a scope asked for is not a scope granted.
 */
export function scopesToRecord(reported: unknown): string | null {
  if (typeof reported !== "string") return null;
  const scopes = scopeList(reported);
  return scopes.length > 0 ? scopes.join(",") : null;
}

/** A stored scope list as an array, or null when nothing was reported for the grant. */
export function recordedScopes(stored: string | null | undefined): string[] | null {
  if (typeof stored !== "string") return null;
  const scopes = scopeList(stored);
  return scopes.length > 0 ? scopes : null;
}

export type RecordedScopesVerdict =
  | { kind: "not_reported" }
  | { kind: "within_requested"; scopes: string[] }
  | { kind: "beyond_requested"; scopes: string[]; unrequested: string[] };

/**
 * Compares the recorded scopes with the read-only set ReconcileAI requests. Only
 * `within_requested` may be described as read-only; `beyond_requested` names the
 * scopes ReconcileAI never asked for.
 */
export function compareWithRequestedScopes(scopes: readonly string[] | null): RecordedScopesVerdict {
  if (scopes === null || scopes.length === 0) return { kind: "not_reported" };
  const requested = new Set<string>(SHOPLINE_REQUIRED_SCOPES);
  const unrequested = scopes.filter((scope) => !requested.has(scope));
  return unrequested.length === 0
    ? { kind: "within_requested", scopes: [...scopes] }
    : { kind: "beyond_requested", scopes: [...scopes], unrequested };
}
