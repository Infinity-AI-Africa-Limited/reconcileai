/**
 * Every /api/scheduled/* route sits behind ONE authentication check, the
 * scheduler gate in server/_core/index.ts:
 *
 *   app.all("/api/scheduled/*", asyncHandler(requireSyncAuthorization(syncAuthorized)))
 *
 * Before it, four scheduled routes trusted a Manus platform header that any
 * caller can send, or checked nothing at all. Two halves here, because neither
 * proves the whole alone:
 *
 *  - BEHAVIOUR, over real HTTP: that exact gate, in front of a stand-in for
 *    every scheduled route index.ts registers. The routes are read from its
 *    source, so a new one is covered without editing this file.
 *  - WIRING, read as syntax: index.ts mounts the gate once, before every
 *    scheduled route, and no other server file registers one. `startServer()`
 *    cannot be booted in a unit test, so the wiring is pinned the way
 *    storageUploadGate and dbSessionGate pin theirs. Source order is
 *    registration order here because every route in index.ts is registered in
 *    one straight run through `startServer()`.
 */
import { once } from "node:events";
import fs from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import express from "express";
import ts from "typescript";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { asyncHandler } from "./_core/asyncHandler";
import { authorizeSyncRequest, requireSyncAuthorization } from "./_core/syncAuth";

const SERVER = __dirname;
const INDEX = path.join(SERVER, "_core", "index.ts");
const GATE_PATH = "/api/scheduled/*";
const ROUTE_METHODS = new Set(["get", "post", "put", "patch", "delete", "all", "use", "head", "options"]);

type Registration = { receiver: string; method: string; path: string; pos: number; handler: string };

/** Every `<x>.<method>("<path>", …)` route registration in a file, read as syntax. */
function registrations(file: string, text: string): Registration[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
  const found: Registration[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const [first, second] = node.arguments;
      if (ROUTE_METHODS.has(node.expression.name.text) && first && ts.isStringLiteralLike(first)) {
        found.push({
          receiver: node.expression.expression.getText(source),
          method: node.expression.name.text,
          path: first.text,
          pos: node.getStart(source),
          handler: second?.getText(source) ?? "",
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Express matches routes case-insensitively, so a scheduled path is one in any case. */
const isScheduled = (routePath: string) => routePath.toLowerCase().startsWith("/api/scheduled");

function serverSources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : serverSources(full);
    return /\.ts$/.test(entry.name) && !/\.(test|spec)\.ts$/.test(entry.name) && !entry.name.endsWith(".testkit.ts")
      ? [full]
      : [];
  });
}

const indexText = fs.readFileSync(INDEX, "utf8");
const indexRegistrations = registrations(INDEX, indexText);
const GATES = indexRegistrations.filter((r) => r.path === GATE_PATH);
const SCHEDULED_ROUTES = indexRegistrations.filter((r) => isScheduled(r.path) && r.path !== GATE_PATH);
const ROUTE_CASES = SCHEDULED_ROUTES.map((r) => ({
  method: r.method === "all" || r.method === "use" ? "POST" : r.method.toUpperCase(),
  path: r.path,
}));

// ── The behaviour, over real HTTP ────────────────────────────────────────────

const SECRET = "scheduler-gate-test-secret";
const VERIFIED_OIDC = "verified-oidc-token";

/**
 * The authorizer index.ts builds (`syncAuthorized`), minus ENV and the network:
 * the same authorizeSyncRequest, with the secret and the OIDC verifier injected.
 */
async function syncAuthorizedForTest(req: express.Request): Promise<boolean> {
  const bearer = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "") || null;
  const outcome = await authorizeSyncRequest(
    { bearerToken: bearer, secretHeader: req.headers["x-sync-secret"] as string | undefined },
    {
      expectedSecret: SECRET,
      verifyOidc: async (token) =>
        token === VERIFIED_OIDC
          ? { ok: true as const, repository: "owner/repo" }
          : { ok: false as const, reason: "invalid_signature" },
    },
  );
  return outcome.ok;
}

let authorize: (req: express.Request) => Promise<boolean> = syncAuthorizedForTest;
const reached: string[] = [];
let server: Server;
let base = "";

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  // Mounted exactly as index.ts mounts it.
  app.all(GATE_PATH, asyncHandler(requireSyncAuthorization((req) => authorize(req))));
  for (const route of SCHEDULED_ROUTES) {
    // A stand-in for the real handler: all that matters is whether it ran.
    app[route.method as "post"](route.path, (req: express.Request, res: express.Response) => {
      reached.push(`${req.method} ${req.path}`);
      res.status(200).json({ ok: true });
    });
  }
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  reached.length = 0;
  authorize = syncAuthorizedForTest;
});

async function call(method: string, urlPath: string, headers: Record<string, string> = {}): Promise<number> {
  const response = await fetch(base + urlPath, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: method === "GET" || method === "HEAD" ? undefined : "{}",
  });
  await response.arrayBuffer();
  return response.status;
}

describe("when the scheduler gate stands in front of the scheduled routes", () => {
  it("should find every scheduled route index.ts registers", () => {
    expect(SCHEDULED_ROUTES.map((r) => r.path)).toEqual(
      expect.arrayContaining([
        // Once trusted a header anyone can send, or nothing.
        "/api/scheduled/weeklyAssessmentDigest",
        "/api/scheduled/weeklyChannelReport",
        "/api/scheduled/channelThresholdCheck",
        "/api/scheduled/s3CsvCleanup",
        // Already authenticated, each by its own call, before the gate.
        "/api/scheduled/woodcoreConnectorSync",
        "/api/scheduled/shoplineSyncCycle",
        "/api/scheduled/shoplineDailyBatch",
        "/api/scheduled/shoplineWebhookReconciler",
      ]),
    );
  });

  describe.each(ROUTE_CASES)("for $method $path", ({ method, path: routePath }) => {
    it("should refuse a request with no credential before the route runs", async () => {
      expect(await call(method, routePath)).toBe(403);
      expect(reached).toEqual([]);
    });

    it("should refuse the Manus cron task header on its own", async () => {
      expect(await call(method, routePath, { "x-manus-cron-task-uid": "any-task-id" })).toBe(403);
      expect(reached).toEqual([]);
    });

    it("should refuse a shared secret that does not match", async () => {
      expect(await call(method, routePath, { "x-sync-secret": `${SECRET}-wrong` })).toBe(403);
      expect(reached).toEqual([]);
    });

    it("should refuse a bearer token that fails verification", async () => {
      expect(await call(method, routePath, { authorization: "Bearer forged-token" })).toBe(403);
      expect(reached).toEqual([]);
    });

    it("should let a matching shared secret through to the route", async () => {
      expect(await call(method, routePath, { "x-sync-secret": SECRET })).toBe(200);
      expect(reached).toEqual([`${method} ${routePath}`]);
    });

    it("should let a verified OIDC token through to the route", async () => {
      expect(await call(method, routePath, { authorization: `Bearer ${VERIFIED_OIDC}` })).toBe(200);
      expect(reached).toEqual([`${method} ${routePath}`]);
    });
  });

  describe("when the path is spelled in another case", () => {
    it("should still refuse it, because the route behind it matches in any case", async () => {
      const shouted = "/API/Scheduled/weeklyAssessmentDigest";
      expect(await call("POST", shouted)).toBe(403);
      expect(reached).toEqual([]);
      // The positive control: the route really does answer this spelling, so a
      // gate that compared the path itself, case-sensitively, would be bypassed.
      expect(await call("POST", shouted, { "x-sync-secret": SECRET })).toBe(200);
      expect(reached).toHaveLength(1);
    });
  });

  describe("when the method is not the route's", () => {
    it("should still refuse an unauthenticated caller", async () => {
      expect(await call("GET", "/api/scheduled/weeklyAssessmentDigest")).toBe(403);
      expect(reached).toEqual([]);
    });
  });

  describe("when no route exists at the path", () => {
    it("should refuse rather than reveal which scheduled routes exist", async () => {
      expect(await call("POST", "/api/scheduled/noSuchJob")).toBe(403);
    });
  });

  describe("when the authorizer itself throws", () => {
    it.each([
      "/api/scheduled/weeklyAssessmentDigest",
      // Express routes this spelling to the same handler, so it must get the same answer.
      "/API/Scheduled/weeklyAssessmentDigest",
    ])("should fail closed at %s: no route runs, and the scheduler is told to retry", async (urlPath) => {
      const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
      authorize = async () => {
        throw new Error("verifier unavailable");
      };
      try {
        expect(await call("POST", urlPath, { "x-sync-secret": SECRET })).toBe(503);
        expect(reached).toEqual([]);
      } finally {
        quiet.mockRestore();
      }
    });
  });
});

// ── The wiring, read as syntax ───────────────────────────────────────────────

describe("when server/_core/index.ts registers its routes", () => {
  it("should mount the gate exactly once, in front of syncAuthorized", () => {
    expect(GATES.map((g) => `${g.receiver}.${g.method} ${g.handler}`)).toEqual([
      "app.all asyncHandler(requireSyncAuthorization(syncAuthorized))",
    ]);
  });

  it("should register every scheduled route after the gate", () => {
    const [gate] = GATES;
    expect(SCHEDULED_ROUTES.filter((r) => r.pos < gate.pos).map((r) => r.path)).toEqual([]);
  });

  it("should never answer a failure with the request's own headers", () => {
    // The legacy handlers echoed the cron header back in their 500 bodies.
    expect(indexText).not.toMatch(/context:\s*\{[^}]*req\.headers/);
  });
});

describe("when any other server file registers a route", () => {
  it("should not register a scheduled one, so the ordering check above sees them all", () => {
    const elsewhere = serverSources(SERVER)
      .filter((file) => file !== INDEX)
      .flatMap((file) =>
        registrations(file, fs.readFileSync(file, "utf8"))
          .filter((r) => isScheduled(r.path))
          .map((r) => `${path.relative(SERVER, file)}: ${r.receiver}.${r.method}("${r.path}")`),
      );
    expect(elsewhere).toEqual([]);
  });
});
