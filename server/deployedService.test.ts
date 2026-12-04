/**
 * The allow-list for timers that act on production data by themselves
 * (deployedService.ts). Pure: every environment is a plain object.
 */
import { describe, expect, it } from "vitest";
import { deployedProductionService } from "./deployedService";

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
