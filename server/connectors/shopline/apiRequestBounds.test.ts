/**
 * Every SHOPLINE request ends in bounded time, however SHOPLINE answers.
 *
 * The poll, the daily batch and the webhook reconciler each run as one chain on
 * the server, and a run that does not finish holds its chain until it does
 * (CLAUDE.md §2B.7). Two gaps let one request hold a run for as long as
 * SHOPLINE liked:
 * - The wait after a 429 was `parseInt(Retry-After) * 1000 * 2^n`, uncapped. A
 *   `Retry-After` of 300 meant waits of 5, 10 and 20 minutes; an HTTP-date
 *   parsed as NaN, a wait of about a millisecond.
 * - No attempt had a deadline unless a guard gave it one, and only webhook
 *   registration did. Node's fetch waits 300 seconds for the headers, then 300
 *   seconds between chunks of the body, with no limit on the whole.
 *
 * Fake timers drive the waits and the deadlines; `fetch` is stubbed and
 * answers with real Response objects. requestDeadline.test.ts proves the
 * deadline against real sockets.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { errorSummary } from "../../errorText";
import {
  fetchOrders,
  registerWebhook,
  SHOPLINE_MAX_RETRY_WAIT_MS,
  ShoplineApiError,
  type ShoplineAttemptGuard,
} from "./apiClient";
import { exchangeCodeForToken, refreshAccessToken } from "./auth";
import { resetShoplineRequestSlotsForTest, SHOPLINE_REQUEST_INTERVAL_MS } from "./rateLimiter";
import { SHOPLINE_REQUEST_TIMEOUT_MS, ShoplineRequestTimeoutError } from "./requestDeadline";

const api = { storeHandle: "bounds-test", accessToken: "token" };
const recentOrders = { createdAtMin: "2026-12-01T00:00:00Z" };

/** When each request was sent, by the fake clock. */
let sentAt: number[];
/** How SHOPLINE answers the nth request sent (counting from 0). */
let answer: (nth: number, signal: AbortSignal) => Promise<Response>;

const noOrders = () => Response.json({ orders: [] });

const tooManyRequests = (retryAfter?: string) =>
  new Response(JSON.stringify({ errors: "Too many requests" }), {
    status: 429,
    headers: retryAfter === undefined ? {} : { "Retry-After": retryAfter },
  });

/** A request SHOPLINE accepts and never answers: it ends only when the client abandons it. */
const neverAnswered = (signal: AbortSignal) =>
  new Promise<Response>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });

/** The headers and the start of the body, then nothing more, as fetch's body stream behaves on abort. */
const stalledBody = (signal: AbortSignal) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"orders":['));
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
      },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );

/** The gaps between consecutive requests, in milliseconds. */
const gaps = () => sentAt.slice(1).map((at, i) => at - sentAt[i]!);

/**
 * Track a request while fake time runs: whether it has settled, and its value
 * or error, without leaving a rejection unhandled in the meantime.
 */
function track(request: Promise<unknown>) {
  let settled = false;
  const outcome = request.then(
    (value) => {
      settled = true;
      return value;
    },
    (error: unknown) => {
      settled = true;
      return error;
    },
  );
  return { settled: () => settled, outcome };
}

beforeEach(() => {
  vi.useFakeTimers();
  resetShoplineRequestSlotsForTest();
  sentAt = [];
  answer = async () => noOrders();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: string | URL, init: RequestInit = {}) => {
      const nth = sentAt.length;
      sentAt.push(Date.now());
      return answer(nth, init.signal!);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("when SHOPLINE answers 429 with a Retry-After longer than the cap", () => {
  it.each(["300", "86400"])("should wait no longer than the cap before each retry (Retry-After: %s)", async (retryAfter) => {
    answer = async () => tooManyRequests(retryAfter);

    const request = track(fetchOrders(api, recentOrders));
    await vi.runAllTimersAsync();

    const error = await request.outcome;
    expect(error).toBeInstanceOf(ShoplineApiError);
    expect((error as ShoplineApiError).status).toBe(429);
    expect(gaps()).toEqual([SHOPLINE_MAX_RETRY_WAIT_MS, SHOPLINE_MAX_RETRY_WAIT_MS, SHOPLINE_MAX_RETRY_WAIT_MS]);
  });
});

describe("when SHOPLINE answers 429 with a Retry-After that is not a number of seconds", () => {
  it.each([
    ["an HTTP-date", "Wed, 09 Dec 2026 07:28:00 GMT"],
    ["negative", "-5"],
    ["a fraction", "1.5"],
    ["text", "soon"],
    ["empty", ""],
    ["missing", undefined],
  ])("should wait the default 2 seconds when it is %s", async (_label, retryAfter) => {
    answer = async (nth) => (nth === 0 ? tooManyRequests(retryAfter) : noOrders());

    const request = track(fetchOrders(api, recentOrders));
    await vi.runAllTimersAsync();

    expect(await request.outcome).toEqual({ data: [], nextPageInfo: null });
    expect(gaps()).toEqual([2_000]);
  });
});

describe("when SHOPLINE answers 429 with a short Retry-After every time", () => {
  it("should double the wait for each retry, then report the 429 after the third", async () => {
    answer = async () => tooManyRequests("1");

    const request = track(fetchOrders(api, recentOrders));
    await vi.runAllTimersAsync();

    const error = await request.outcome;
    expect(error).toBeInstanceOf(ShoplineApiError);
    expect((error as ShoplineApiError).message).toMatch(/^SHOPLINE API 429 on \/orders\.json /);
    expect(gaps()).toEqual([1_000, 2_000, 4_000]);
  });
});

describe("when SHOPLINE answers 429 with Retry-After: 0", () => {
  it("should retry as soon as the store's request interval allows", async () => {
    answer = async (nth) => (nth === 0 ? tooManyRequests("0") : noOrders());

    const request = track(fetchOrders(api, recentOrders));
    await vi.runAllTimersAsync();

    expect(await request.outcome).toEqual({ data: [], nextPageInfo: null });
    expect(gaps()).toEqual([SHOPLINE_REQUEST_INTERVAL_MS]);
  });
});

describe("when SHOPLINE accepts a request and never answers", () => {
  it("should abandon it at the deadline, name the endpoint, and not retry it", async () => {
    answer = async (_nth, signal) => neverAnswered(signal);

    const request = track(fetchOrders(api, recentOrders));
    await vi.advanceTimersByTimeAsync(SHOPLINE_REQUEST_TIMEOUT_MS - 1);
    expect(request.settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(request.settled()).toBe(true);

    const error = await request.outcome;
    expect(error).toBeInstanceOf(ShoplineRequestTimeoutError);
    // Not a ShoplineApiError: it is no answer from SHOPLINE, which may still act on the request.
    expect(error).not.toBeInstanceOf(ShoplineApiError);
    expect(error).toMatchObject({ endpoint: "/orders.json", timeoutMs: SHOPLINE_REQUEST_TIMEOUT_MS });
    // A failed sync stores errorSummary(error) in sl_connector_stores.lastSyncError.
    expect(errorSummary(error)).toBe(
      `SHOPLINE API timeout on /orders.json: no complete answer within ${SHOPLINE_REQUEST_TIMEOUT_MS} ms`,
    );
    await vi.runAllTimersAsync();
    expect(sentAt).toHaveLength(1);
  });
});

describe("when SHOPLINE sends the headers and stalls in the body", () => {
  it("should abandon the request at the same deadline", async () => {
    answer = async (_nth, signal) => stalledBody(signal);

    const request = track(fetchOrders(api, recentOrders));
    await vi.advanceTimersByTimeAsync(SHOPLINE_REQUEST_TIMEOUT_MS - 1);
    expect(request.settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(await request.outcome).toBeInstanceOf(ShoplineRequestTimeoutError);
    expect(sentAt).toHaveLength(1);
  });
});

describe("when SHOPLINE answers in time", () => {
  it("should leave no deadline running once the request has its answer", async () => {
    await expect(fetchOrders(api, recentOrders)).resolves.toEqual({ data: [], nextPageInfo: null });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("when a guard sets its own limit on each attempt", () => {
  const guard = (attemptTimeoutMs: number): ShoplineAttemptGuard => ({
    beforeAttempt: async () => {},
    attemptTimeoutMs,
  });
  const register = (attemptTimeoutMs: number) =>
    registerWebhook(api, "orders/paid", "https://app.example.test/api/webhooks/shopline", guard(attemptTimeoutMs));

  it("should abandon an attempt at the guard's limit when it is shorter than the deadline", async () => {
    answer = async (_nth, signal) => neverAnswered(signal);

    const request = track(register(5_000));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(request.settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(await request.outcome).toMatchObject({ name: "ShoplineRequestTimeoutError", endpoint: "/webhooks.json", timeoutMs: 5_000 });
  });

  it("should still abandon an attempt at the deadline when the guard's limit is longer", async () => {
    answer = async (_nth, signal) => neverAnswered(signal);

    const request = track(register(60_000));
    await vi.advanceTimersByTimeAsync(SHOPLINE_REQUEST_TIMEOUT_MS - 1);
    expect(request.settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(await request.outcome).toMatchObject({
      name: "ShoplineRequestTimeoutError",
      timeoutMs: SHOPLINE_REQUEST_TIMEOUT_MS,
    });
  });
});

describe("when SHOPLINE never answers a token request", () => {
  it("should abandon creating a token at the deadline", async () => {
    answer = async (_nth, signal) => neverAnswered(signal);

    const request = track(exchangeCodeForToken("bounds-test", "code"));
    await vi.advanceTimersByTimeAsync(SHOPLINE_REQUEST_TIMEOUT_MS - 1);
    expect(request.settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(await request.outcome).toMatchObject({
      name: "ShoplineRequestTimeoutError",
      endpoint: "/admin/oauth/token/create",
    });
  });

  it("should abandon a refresh at the deadline, without trying the fallback body", async () => {
    answer = async (_nth, signal) => neverAnswered(signal);

    const request = track(refreshAccessToken("bounds-test", "token"));
    await vi.advanceTimersByTimeAsync(SHOPLINE_REQUEST_TIMEOUT_MS - 1);
    expect(request.settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(await request.outcome).toMatchObject({
      name: "ShoplineRequestTimeoutError",
      endpoint: "/admin/oauth/token/refresh",
    });
    await vi.runAllTimersAsync();
    expect(sentAt).toHaveLength(1);
  });
});
