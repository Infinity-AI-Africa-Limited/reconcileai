/**
 * What ReconcileAI may record and say about a SHOPLINE grant's scopes
 * (shared/shoplineScopes.ts). A scope asked for is not a scope granted: until
 * 30 November 2026 one OAuth callback stored the requested list whenever
 * SHOPLINE's token response left `scope` out, and the public review page called
 * whatever was stored "Granted read-only scopes".
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SHOPLINE_REQUIRED_SCOPES } from "../shared/shoplineConstants";
import { compareWithRequestedScopes, recordedScopes, scopesToRecord } from "../shared/shoplineScopes";
import { scopesForReconnection } from "./connectors/shopline/onboarding";

describe("when SHOPLINE's token response is recorded", () => {
  it("should record the scopes SHOPLINE reported, comma-separated, trimmed and without repeats", () => {
    expect(scopesToRecord(" read_orders, read_payment ,read_orders")).toBe("read_orders,read_payment");
    expect(scopesToRecord("read_orders read_payment")).toBe("read_orders,read_payment");
  });

  it("should record unknown, never the requested list, when SHOPLINE reports none", () => {
    for (const reported of [undefined, null, "", "   ", " , ", 42, ["read_orders"]]) {
      expect(scopesToRecord(reported)).toBeNull();
    }
  });
});

describe("when a stored scope list is read back", () => {
  it("should return the recorded scopes", () => {
    expect(recordedScopes("read_orders,read_payment")).toEqual(["read_orders", "read_payment"]);
  });

  it("should return null for a grant with nothing reported, rather than an empty list", () => {
    for (const stored of [null, undefined, "", " , "]) {
      expect(recordedScopes(stored)).toBeNull();
    }
  });
});

describe("when the recorded scopes are compared with what ReconcileAI requests", () => {
  it("should call them within the requested read-only set only when every one is in it", () => {
    expect(compareWithRequestedScopes(["read_orders", "read_payment"])).toEqual({
      kind: "within_requested",
      scopes: ["read_orders", "read_payment"],
    });
    expect(compareWithRequestedScopes([...SHOPLINE_REQUIRED_SCOPES]).kind).toBe("within_requested");
  });

  it("should name every scope ReconcileAI never asked for", () => {
    expect(compareWithRequestedScopes(["read_orders", "write_orders", "read_customers"])).toEqual({
      kind: "beyond_requested",
      scopes: ["read_orders", "write_orders", "read_customers"],
      unrequested: ["write_orders", "read_customers"],
    });
  });

  it("should say nothing was reported when the list is unknown or empty", () => {
    expect(compareWithRequestedScopes(null)).toEqual({ kind: "not_reported" });
    expect(compareWithRequestedScopes([])).toEqual({ kind: "not_reported" });
  });

  it("should only ever request read scopes, since the page calls the requested set read-only", () => {
    expect(SHOPLINE_REQUIRED_SCOPES.every((scope) => scope.startsWith("read_"))).toBe(true);
  });
});

describe("when a store reconnects", () => {
  it("should record the new grant's reported scopes in place of the previous grant's", () => {
    expect(scopesForReconnection("read_orders,read_payment", "read_orders")).toBe("read_orders,read_payment");
  });

  it("should record unknown when SHOPLINE reported nothing for the new grant", () => {
    expect(scopesForReconnection(null, "read_orders,read_payment")).toBeNull();
  });

  it("should leave the record as it was only when the caller passes no report at all", () => {
    expect(scopesForReconnection(undefined, "read_orders")).toBe("read_orders");
  });
});

describe("when server code uses the requested scope list", () => {
  const ROOT = path.resolve(__dirname, "..");
  /** The one legitimate use: asking SHOPLINE for these scopes in the authorize URL. */
  const ASKS_FOR_SCOPES = new Set(["server/connectors/shopline/auth.ts"]);

  function sourceFiles(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(full);
      return /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [full] : [];
    });
  }

  const uses = sourceFiles(path.join(ROOT, "server")).flatMap((file) =>
    fs
      .readFileSync(file, "utf8")
      .split("\n")
      .flatMap((line, index) =>
        line.includes("SHOPLINE_REQUIRED_SCOPES") && !/^\s*(\*|\/\/)/.test(line)
          ? [{ file: path.relative(ROOT, file), line: index + 1 }]
          : [],
      ),
  );

  it("should find the authorize URL's use, so the scan below is not vacuous", () => {
    expect(uses.some((use) => use.file === "server/connectors/shopline/auth.ts")).toBe(true);
  });

  it("should use it only to ask for scopes, never to record or describe a grant", () => {
    const offenders = uses.filter((use) => !ASKS_FOR_SCOPES.has(use.file)).map((use) => `${use.file}:${use.line}`);
    expect(offenders, "Record what SHOPLINE reported (scopesToRecord); the requested list is not a grant.").toEqual([]);
  });
});
