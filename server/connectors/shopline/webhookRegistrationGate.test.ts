/**
 * Only `ensureShoplineWebhooks` (webhookSubscriptions.ts) registers a SHOPLINE
 * webhook subscription. It lists the store's subscriptions first, registers
 * only the required topics missing from them, and holds the store's lease
 * while it does, so two checks at once cannot both register one topic
 * (webhookSubscriptionLease.db.test.ts). Its two callers register at this
 * app's receiver: APP_URL + SHOPLINE_WEBHOOK_PATH, the path routes.ts serves.
 *
 * Until December 2026 a tRPC procedure, `shoplineConnector.registerWebhooks`,
 * called the raw `registerWebhook` itself:
 * - at an address built from a URL its caller supplied;
 * - at a path nothing served (/api/shopline/webhook);
 * - without the lease, and for the order topics only.
 * Each subscription it created would have failed every delivery until SHOPLINE
 * deleted it. Until then its topic counted as present, so the reconciler would
 * not have restored it. Nothing in the client called it.
 *
 * So, read as syntax (an identifier in an import, a call or a property access
 * counts; a comment or a string does not):
 * - `registerWebhook` is named only where it is defined and in the leased helper;
 * - `ensureShoplineWebhooks` is named only where it is defined and by its two
 *   callers, the install and the webhook reconciler;
 * - SHOPLINE's subscription endpoint, `webhooks.json`, is written in a string
 *   only in the API client, so nothing reaches it around both.
 * The scanner is tested on those forms first, then run over the server and
 * scripts/. Each list says why a file is on it.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";
import { SHOPLINE_WEBHOOK_PATH } from "../../../shared/shoplineConstants";

const ROOT = path.resolve(__dirname, "../../..");

/** The raw registration: one POST to SHOPLINE, no listing, no lease. */
const RAW = "registerWebhook";
const RAW_ALLOWED: Record<string, string> = {
  "server/connectors/shopline/apiClient.ts": "Defines it.",
  "server/connectors/shopline/webhookSubscriptions.ts":
    "ensureShoplineWebhooks: lists first, registers only the required topics missing, under the store's lease.",
};

/** The leased helper. */
const LEASED = "ensureShoplineWebhooks";
const LEASED_ALLOWED: Record<string, string> = {
  "server/connectors/shopline/webhookSubscriptions.ts": "Defines it.",
  "server/connectors/shopline/routes.ts":
    "The install: registers at APP_URL + SHOPLINE_WEBHOOK_PATH, the receiver this same file serves.",
  "server/connectors/shopline/scheduledSync.ts":
    "The webhook reconciler: registers at APP_URL + SHOPLINE_WEBHOOK_PATH, from server configuration only.",
};

/** SHOPLINE's subscription endpoint (list, create, update, delete). */
const ENDPOINT = "webhooks.json";
const ENDPOINT_ALLOWED: Record<string, string> = {
  "server/connectors/shopline/apiClient.ts": "listWebhooks and registerWebhook.",
};

function sourceOf(file: string, text: string): ts.SourceFile {
  return ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
}

/** Lines in `text` that name `name` as code. */
function identifierLines(file: string, text: string, name: string): number[] {
  const source = sourceOf(file, text);
  const lines: number[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node) && node.text === name) {
      lines.push(source.getLineAndCharacterOfPosition(node.getStart()).line + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return lines;
}

/** Lines in `text` where a string or a template's text holds SHOPLINE's subscription endpoint. */
function endpointLines(file: string, text: string): number[] {
  const source = sourceOf(file, text);
  const lines: number[] = [];
  const visit = (node: ts.Node) => {
    const literal =
      ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node);
    if (literal && node.text.includes(ENDPOINT)) {
      lines.push(source.getLineAndCharacterOfPosition(node.getStart()).line + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return lines;
}

/** Every source file under `dir`, as a path from the repository root, tests and testkits left out. */
function sources(dir: string): string[] {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const relative = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sources(relative);
    const code = /\.(ts|mts|cts|js|mjs|cjs)$/.test(entry.name);
    const test = /\.(test|spec)\.[cm]?[jt]s$/.test(entry.name) || /\.testkit\.[cm]?[jt]s$/.test(entry.name);
    return code && !test ? [relative] : [];
  });
}

const SCANNED = [...sources("server"), ...sources("scripts")];
const read = (relative: string) => fs.readFileSync(path.join(ROOT, relative), "utf8");

/** `file:line` for each use outside `allowed`. */
function offenders(allowed: Record<string, string>, lines: (file: string, text: string) => number[]): string[] {
  return SCANNED.filter((relative) => !(relative in allowed)).flatMap((relative) =>
    lines(relative, read(relative)).map((line) => `${relative}:${line}`),
  );
}

/** Listed files that no longer exist, or no longer use what they are listed for. */
function stale(allowed: Record<string, string>, lines: (file: string, text: string) => number[]): string[] {
  return Object.keys(allowed).filter((relative) => {
    const full = path.join(ROOT, relative);
    return !fs.existsSync(full) || lines(relative, read(relative)).length === 0;
  });
}

describe("when the scanner reads a file", () => {
  it.each([
    ["a named import", 'import { registerWebhook } from "./apiClient";'],
    ["a renamed import", 'import { registerWebhook as add } from "./apiClient";\nawait add(api, "orders/paid", url);'],
    ["a dynamic import", 'const { registerWebhook } = await import("./apiClient");'],
    ["a namespace call", 'import * as client from "./apiClient";\nawait client.registerWebhook(api, "orders/paid", url);'],
    ["a require", 'const { registerWebhook } = require("./apiClient");'],
  ])("should find the raw registration named in %s", (_label, text) => {
    expect(identifierLines("fixture.ts", text, RAW).length).toBeGreaterThan(0);
  });

  it("should not mistake a longer name for it", () => {
    const text = "const registerWebhooks = 1;\nasync function registerWebhooksForStore() {}";
    expect(identifierLines("fixture.ts", text, RAW)).toEqual([]);
  });

  it("should ignore a mention in a comment or a string", () => {
    const text = '// registerWebhook is not called here\nconst name = "registerWebhook";';
    expect(identifierLines("fixture.ts", text, RAW)).toEqual([]);
  });

  it.each([
    ["a string", 'await shoplineRequest(api, "POST", "/webhooks.json", body);'],
    ["a template", "await shoplineRequest(api, `POST`, `/webhooks.json`, body);"],
    ["a template with values", "await fetch(`https://${handle}.myshopline.com/admin/openapi/${version}/webhooks.json`);"],
    ["the middle of a template", "await fetch(`${base}/${version}/webhooks.json?topic=${topic}`);"],
  ])("should find the subscription endpoint written in %s", (_label, text) => {
    expect(endpointLines("fixture.ts", text)).toHaveLength(1);
  });

  it("should ignore the endpoint named in a comment", () => {
    expect(endpointLines("fixture.ts", "// GET /webhooks.json lists them\nconst x = 1;")).toEqual([]);
  });

  it("should read a script written in plain JavaScript", () => {
    const text = 'import { registerWebhook } from "../server/connectors/shopline/apiClient.ts";';
    expect(identifierLines("fixture.mjs", text, RAW)).toHaveLength(1);
  });
});

describe("when code registers a SHOPLINE webhook subscription", () => {
  it("should scan the server and scripts/", () => {
    expect(SCANNED).toContain("server/connectors/shopline/apiClient.ts");
    expect(SCANNED.some((relative) => relative.startsWith("scripts/"))).toBe(true);
  });

  it("should name the raw registration only where it is defined and in the leased helper", () => {
    expect(offenders(RAW_ALLOWED, (file, text) => identifierLines(file, text, RAW))).toEqual([]);
  });

  it("should call the leased helper only from the install and the webhook reconciler", () => {
    expect(offenders(LEASED_ALLOWED, (file, text) => identifierLines(file, text, LEASED))).toEqual([]);
  });

  it("should write SHOPLINE's subscription endpoint only in the API client", () => {
    expect(offenders(ENDPOINT_ALLOWED, endpointLines)).toEqual([]);
  });

  it("should list only files that exist and still do what they are listed for", () => {
    expect([
      ...stale(RAW_ALLOWED, (file, text) => identifierLines(file, text, RAW)),
      ...stale(LEASED_ALLOWED, (file, text) => identifierLines(file, text, LEASED)),
      ...stale(ENDPOINT_ALLOWED, endpointLines),
    ]).toEqual([]);
  });
});

/** The slice of an Express router this test reads. */
interface RouterStack {
  stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }>;
}

describe("when SHOPLINE delivers to the address subscriptions are registered at", () => {
  // The router's first import transforms its whole dependency graph: seconds
  // on a cold runner, at vitest's 5s per-test limit. Paid once, outside any test.
  let router: RouterStack;
  beforeAll(async () => {
    const { createShoplineRouter } = await import("./routes");
    router = createShoplineRouter() as unknown as RouterStack;
  }, 60_000);

  it("should be served: the receiver is a POST route at SHOPLINE_WEBHOOK_PATH", () => {
    const receivers = router.stack.filter((layer) => layer.route?.path === SHOPLINE_WEBHOOK_PATH);
    expect(receivers.map((layer) => layer.route?.methods)).toEqual([{ post: true }]);
  });

  it("should not be the path the removed procedure registered at, which nothing serves", () => {
    expect(SHOPLINE_WEBHOOK_PATH).not.toBe("/api/shopline/webhook");
    expect(router.stack.some((layer) => layer.route?.path === "/api/shopline/webhook")).toBe(false);
  });
});
