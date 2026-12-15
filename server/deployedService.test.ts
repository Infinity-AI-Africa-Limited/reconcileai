/**
 * The allow-lists for work that acts on a database by itself
 * (deployedService.ts). Pure: every environment is a plain object.
 */
import { describe, expect, it } from "vitest";
import { databaseOwnedHere, deployedProductionService, deployedProductionServiceOrOnPremise } from "./deployedService";

const PROD = { NODE_ENV: "production", RAILWAY_ENVIRONMENT_NAME: "production" };

describe("when the process is the deployed production service", () => {
  it("should say so", () => {
    expect(deployedProductionService(PROD)).toEqual({ deployed: true });
    // Railway's older name for the same variable.
    expect(deployedProductionService({ NODE_ENV: "production", RAILWAY_ENVIRONMENT: "production" }).deployed).toBe(true);
  });
});

describe("when the process runs on a developer's machine, whose .env may name production", () => {
  it("should refuse, and say why", () => {
    for (const env of [
      { NODE_ENV: "development" }, // `pnpm dev`
      {},
      { NODE_ENV: "production" }, // `pnpm start` on a laptop: production mode, but not Railway
      { NODE_ENV: "development", RAILWAY_ENVIRONMENT_NAME: "production" }, // `railway run pnpm dev`
    ]) {
      const check = deployedProductionService(env);
      expect(check.deployed, JSON.stringify(env)).toBe(false);
      if (!check.deployed) expect(check.reason).toContain("not the deployed production service");
    }
  });
});

describe("when the process runs in a Railway PR or staging environment, which copies production's DATABASE_URL", () => {
  it("should refuse every name but production's own", () => {
    for (const name of ["staging", "pr-248", "Production ", "PRODUCTION", ""]) {
      expect(deployedProductionService({ NODE_ENV: "production", RAILWAY_ENVIRONMENT_NAME: name }).deployed, name).toBe(false);
    }
  });
});

describe("when the process runs under test or on premise", () => {
  it("should refuse, even with production's variables", () => {
    expect(deployedProductionService({ ...PROD, VITEST: "true" })).toEqual({ deployed: false, reason: "under test" });
    for (const mode of ["on_premise", "ON_PREMISE"]) {
      expect(deployedProductionService({ ...PROD, DEPLOYMENT_MODE: mode })).toEqual({
        deployed: false,
        reason: "on-premise deployment",
      });
    }
  });
});

// ─── The product's own loops: the deployed service or a bank's install ──────

const ON_PREMISE = { NODE_ENV: "production", DEPLOYMENT_MODE: "on_premise" };

describe("when a loop that is part of the product asks where it may run", () => {
  it("should run in the deployed production service", () => {
    expect(deployedProductionServiceOrOnPremise(PROD)).toEqual({ deployed: true });
  });

  it("should run in an on-premise install, which runs the built server against its own database", () => {
    expect(deployedProductionServiceOrOnPremise(ON_PREMISE)).toEqual({ deployed: true });
    expect(deployedProductionServiceOrOnPremise({ ...ON_PREMISE, DEPLOYMENT_MODE: "ON_PREMISE" })).toEqual({ deployed: true });
  });

  it("should refuse on-premise mode named in a dev server's .env, which is not the built server", () => {
    const check = deployedProductionServiceOrOnPremise({ ...ON_PREMISE, NODE_ENV: "development" });
    expect(check.deployed).toBe(false);
    if (!check.deployed) expect(check.reason).toContain("not the built server (NODE_ENV=development)");
  });

  it("should refuse a developer's machine and a Railway PR or staging environment, and say why", () => {
    for (const env of [
      { NODE_ENV: "development" },
      { NODE_ENV: "production" },
      { NODE_ENV: "development", RAILWAY_ENVIRONMENT_NAME: "production" },
      { NODE_ENV: "production", RAILWAY_ENVIRONMENT_NAME: "pr-251" },
      { NODE_ENV: "production", RAILWAY_ENVIRONMENT_NAME: "staging" },
    ]) {
      const check = deployedProductionServiceOrOnPremise(env);
      expect(check.deployed, JSON.stringify(env)).toBe(false);
      if (!check.deployed) {
        expect(check.reason).toContain("not the deployed production service");
        expect(check.reason).toContain("not an on-premise install");
      }
    }
  });

  it("should refuse under test, even with production's or an install's variables", () => {
    expect(deployedProductionServiceOrOnPremise({ ...PROD, VITEST: "true" })).toEqual({ deployed: false, reason: "under test" });
    expect(deployedProductionServiceOrOnPremise({ ...ON_PREMISE, VITEST: "true" })).toEqual({ deployed: false, reason: "under test" });
  });
});

// ─── First-boot defaults: where the database is provably this process's own ─

const PRODUCTION_DB = "mysql://user:synthetic-password@gateway02.us-east-1.prod.aws.tidbcloud.com:4000/reconcileai";

describe("when a first-boot seed asks whether this process's database is its own", () => {
  it("should say so in the deployed production service and an on-premise install, whatever the host", () => {
    expect(databaseOwnedHere({ ...PROD, DATABASE_URL: PRODUCTION_DB })).toEqual({ owned: true });
    // The on-premise stack's bundled MySQL is `db`, which nothing else proves local.
    expect(databaseOwnedHere({ ...ON_PREMISE, DATABASE_URL: "mysql://root:x@db:3306/reconcileai" })).toEqual({ owned: true });
  });

  it("should say so for a database on this machine, which a developer's own server needs seeded", () => {
    for (const host of ["127.0.0.1", "localhost", "[::1]", "host.docker.internal"]) {
      expect(databaseOwnedHere({ NODE_ENV: "development", DATABASE_URL: `mysql://root:root@${host}:3306/dev` }), host).toEqual({ owned: true });
    }
  });

  it("should refuse a developer's server whose .env names production's database, and name the host", () => {
    const check = databaseOwnedHere({ NODE_ENV: "development", DATABASE_URL: PRODUCTION_DB });
    expect(check.owned).toBe(false);
    if (!check.owned) {
      expect(check.reason).toContain("not the deployed production service");
      expect(check.reason).toContain("host gateway02.us-east-1.prod.aws.tidbcloud.com");
      expect(check.reason, "the URL carries the password").not.toContain("synthetic-password");
    }
  });

  it("should refuse a Railway PR or staging environment, even one with a database of its own", () => {
    for (const host of ["mysql.railway.internal", "db", "mysql", PRODUCTION_DB]) {
      const url = host.startsWith("mysql://") ? host : `mysql://root:x@${host}:3306/reconcileai`;
      expect(databaseOwnedHere({ NODE_ENV: "production", RAILWAY_ENVIRONMENT_NAME: "pr-251", DATABASE_URL: url }).owned, host).toBe(false);
    }
  });

  it("should refuse when no database is named", () => {
    const check = databaseOwnedHere({ NODE_ENV: "development" });
    expect(check.owned).toBe(false);
    if (!check.owned) expect(check.reason).toContain("DATABASE_URL unset");
  });

  it("should refuse under test, even against a database on this machine", () => {
    expect(databaseOwnedHere({ NODE_ENV: "test", VITEST: "true", DATABASE_URL: "mysql://root:root@127.0.0.1:3306/reconcileai_test" })).toEqual({
      owned: false,
      reason: "under test",
    });
  });
});
