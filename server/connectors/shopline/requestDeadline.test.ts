/**
 * The SHOPLINE request deadline against real sockets and Node's own fetch.
 *
 * apiRequestBounds.test.ts drives the deadline with fake timers and a stubbed
 * fetch, which cannot show what Node's fetch does when the deadline aborts it.
 * withShoplineDeadline tells its own timeout from anything else by the abort
 * reason fetch rejects with. So this file checks, against a local server, that
 * fetch rejects with that very reason both before the headers and while the
 * body is read, and that a caller's own abort is not taken for a timeout.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ShoplineRequestTimeoutError, withShoplineDeadline } from "./requestDeadline";

const DEADLINE_MS = 300;

let server: http.Server;
let origin: string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    switch (req.url) {
      case "/silent":
        return; // Accepts the request and never answers.
      case "/stalled":
        res.writeHead(200, { "Content-Type": "application/json" });
        res.write('{"orders":[');
        return; // The headers and the start of the body, then nothing more.
      default:
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"orders":[]}');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Read a path's whole JSON body under the deadline, as the API client does. */
const read = (path: string, callerSignal?: AbortSignal) =>
  withShoplineDeadline({ endpoint: path, timeoutMs: DEADLINE_MS, signal: callerSignal }, async (signal) => {
    const response = await fetch(`${origin}${path}`, { signal });
    return (await response.json()) as unknown;
  });

/** How long a request took to fail, and what it failed with. */
async function failure(request: Promise<unknown>): Promise<{ error: unknown; elapsedMs: number }> {
  const started = performance.now();
  try {
    await request;
  } catch (error) {
    return { error, elapsedMs: performance.now() - started };
  }
  throw new Error("the request was expected to fail");
}

describe("when the server never sends its headers", () => {
  it("should abandon the request at the deadline", async () => {
    const { error, elapsedMs } = await failure(read("/silent"));

    expect(error).toBeInstanceOf(ShoplineRequestTimeoutError);
    expect(error).toMatchObject({ endpoint: "/silent", timeoutMs: DEADLINE_MS });
    expect(elapsedMs).toBeGreaterThanOrEqual(DEADLINE_MS - 10);
  });
});

describe("when the server sends its headers and stalls in the body", () => {
  it("should abandon the request at the deadline, while the body is read", async () => {
    const { error, elapsedMs } = await failure(read("/stalled"));

    expect(error).toBeInstanceOf(ShoplineRequestTimeoutError);
    expect(elapsedMs).toBeGreaterThanOrEqual(DEADLINE_MS - 10);
  });
});

describe("when the caller aborts before the deadline", () => {
  it("should end with the caller's reason, not a timeout", async () => {
    const caller = new AbortController();
    const reason = new Error("the caller gave up");
    setTimeout(() => caller.abort(reason), 50);

    const { error } = await failure(read("/silent", caller.signal));

    expect(error).toBe(reason);
  });
});

describe("when the caller passes a signal that never aborts", () => {
  it("should still abandon the request at the deadline", async () => {
    const { error } = await failure(read("/silent", new AbortController().signal));

    expect(error).toBeInstanceOf(ShoplineRequestTimeoutError);
  });
});

describe("when the server answers in time", () => {
  it("should return the answer", async () => {
    await expect(read("/answered")).resolves.toEqual({ orders: [] });
  });
});
