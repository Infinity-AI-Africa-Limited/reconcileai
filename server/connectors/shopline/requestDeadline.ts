/**
 * The deadline every request to SHOPLINE runs under.
 *
 * Without one, a request SHOPLINE accepts and never answers waits on Node's
 * fetch defaults: 300 seconds for the headers, then 300 seconds between any two
 * chunks of the body, with no limit on the body as a whole. The poll, the daily
 * batch and the webhook reconciler each run as one chain on the server
 * (CLAUDE.md §2B.7), and a run that does not finish holds its chain until it
 * does. The poll's 60-second budget is checked between steps, never during a
 * request.
 *
 * So each attempt is abandoned SHOPLINE_REQUEST_TIMEOUT_MS after it is sent,
 * whether it is waiting for the headers or for the rest of the body.
 *
 * This module imports nothing from the connector on purpose. Several tests
 * replace `./apiClient` with a factory, so a helper exported from there would
 * be missing from the replacement in any module that also needed it.
 */

/** How long one attempt may take, its whole body included, before it is abandoned. */
export const SHOPLINE_REQUEST_TIMEOUT_MS = 30_000;

/**
 * An attempt that had no complete answer within its deadline.
 *
 * It is never a ShoplineApiError: SHOPLINE may still act on a request it did
 * not answer, so this is not a definite answer (webhookSubscriptions.ts leaves
 * its lease to lapse on one).
 */
export class ShoplineRequestTimeoutError extends Error {
  constructor(
    /** The path, without its query string. */
    readonly endpoint: string,
    readonly timeoutMs: number,
    options?: ErrorOptions,
  ) {
    super(`SHOPLINE API timeout on ${endpoint}: no complete answer within ${timeoutMs} ms`, options);
    this.name = "ShoplineRequestTimeoutError";
  }
}

/**
 * Run one attempt under a deadline, composed with the caller's own signal.
 *
 * `send` gets the signal to pass to fetch, and must finish reading the body
 * before it resolves: the deadline covers only what happens before then.
 *
 * The deadline is a timer this function owns, not `AbortSignal.timeout`, so
 * it is cleared when the attempt ends and tests can drive it with fake timers.
 * An abort by the caller keeps the caller's reason; only this deadline's own
 * reason becomes a ShoplineRequestTimeoutError.
 */
export async function withShoplineDeadline<T>(
  request: { endpoint: string; timeoutMs: number; signal?: AbortSignal | null },
  send: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const deadline = new AbortController();
  const expired = new DOMException(`no complete answer within ${request.timeoutMs} ms`, "TimeoutError");
  const timer = setTimeout(() => deadline.abort(expired), request.timeoutMs);
  try {
    return await send(request.signal ? AbortSignal.any([request.signal, deadline.signal]) : deadline.signal);
  } catch (err) {
    // fetch rejects with the abort reason itself, before the headers and while
    // the body is read, so identity tells this deadline from anything else.
    if (err === expired || (err instanceof Error && err.cause === expired)) {
      throw new ShoplineRequestTimeoutError(request.endpoint, request.timeoutMs, { cause: err });
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
