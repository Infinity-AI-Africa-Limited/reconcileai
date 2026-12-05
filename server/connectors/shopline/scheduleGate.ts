/**
 * What the server's SHOPLINE schedules (the poll, the daily batch and the
 * webhook reconciler) need beyond being the deployed production service: the
 * SHOPLINE app's credentials. Without them no store can have installed, and
 * every sync would fail refreshing its token.
 */
import { ENV } from "../../_core/env";

/** Why no SHOPLINE schedule can run in this deployment, or null. */
export function shoplineScheduleUnavailable(): string | null {
  return ENV.shoplineAppKey && ENV.shoplineAppSecret ? null : "the SHOPLINE app credentials are not configured";
}
