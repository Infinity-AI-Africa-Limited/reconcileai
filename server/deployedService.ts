/**
 * Where a process may act on its database by itself: start a timer, a poll or
 * a boot-time write that nobody asked for in a request.
 *
 * Holding production's credentials proves nothing about where a process runs.
 * A developer's `.env` holds the production DATABASE_URL (CLAUDE.md §12), and a
 * Railway PR or staging environment copies production's variables,
 * DATABASE_URL included. A timer gated only on credentials would act on
 * production data from a laptop's dev server, or from a PR's unmerged code.
 *
 * So each rule here is an allow-list. Enumerate what is provably safe and
 * refuse the rest, because a list of dangerous places can always be re-spelled
 * (§12). There is no override, and nothing runs under test. Three rules, from
 * the narrowest:
 *
 * - `deployedProductionService`: the platform's own work (the Shopify and
 *   SHOPLINE connectors, the demo tenants). A bank's on-premise install has no
 *   Shopify store or demo tenant, and egress there is blocked anyway.
 * - `deployedProductionServiceOrOnPremise`: work that IS the product, which a
 *   bank's own install needs too (scheduled reconciliations, SFTP and bucket
 *   ingestion, SLA alerts, governed-workflow deadlines).
 * - `databaseOwnedHere`: first-boot defaults (global resolution templates, the
 *   guest demo tenant), which a developer's own local database needs as well.
 *
 * Provably the deployed service means BOTH:
 *   - NODE_ENV=production, set by `pnpm start` and never by `pnpm dev`;
 *   - RAILWAY_ENVIRONMENT_NAME=production, injected by Railway at runtime and
 *     by nothing on a developer machine. The name, not the variable's presence.
 *
 * First written for the demo timeline roll, whose review found the laptop case.
 * Moving production off Railway's `production` environment turns off every
 * timer gated here, by design: each logs why it did not start.
 */
import { classifyDatabaseTarget } from "./dbTarget";

export type DeployedServiceCheck = { deployed: true } | { deployed: false; reason: string };

function railwayEnvironment(env: NodeJS.ProcessEnv): string | undefined {
  return env.RAILWAY_ENVIRONMENT_NAME ?? env.RAILWAY_ENVIRONMENT;
}

/** The same reading of DEPLOYMENT_MODE as the app's own (server/_core/env.ts, egress.ts). */
function onPremiseMode(env: NodeJS.ProcessEnv): boolean {
  return (env.DEPLOYMENT_MODE ?? "cloud").toLowerCase() === "on_premise";
}

function serviceVariables(env: NodeJS.ProcessEnv): string {
  return `NODE_ENV=${env.NODE_ENV ?? "unset"}, RAILWAY_ENVIRONMENT_NAME=${railwayEnvironment(env) ?? "unset"}`;
}

function isTheProductionService(env: NodeJS.ProcessEnv): boolean {
  return env.NODE_ENV === "production" && railwayEnvironment(env) === "production";
}

/**
 * The deployed production service, and nowhere else: never under test, never
 * on premise (a bank's own install asked for no timer of ours).
 */
export function deployedProductionService(env: NodeJS.ProcessEnv): DeployedServiceCheck {
  if (env.VITEST) return { deployed: false, reason: "under test" };
  if (onPremiseMode(env)) return { deployed: false, reason: "on-premise deployment" };
  if (!isTheProductionService(env)) {
    return {
      deployed: false,
      reason: `not the deployed production service (${serviceVariables(env)}); both must be "production"`,
    };
  }
  return { deployed: true };
}

/**
 * The deployed production service, or a bank's on-premise install: where a
 * loop that is part of the product may run by itself, each against its own
 * database.
 *
 * An on-premise install is DEPLOYMENT_MODE=on_premise running the built server
 * (NODE_ENV=production). The on-premise image and both compose files set both
 * (deploy/on-prem/), and on_premise mode refuses to boot without its own
 * signing key, tenant encryption key and audit immutability mode
 * (server/_core/egress.ts). `pnpm dev` sets NODE_ENV=development, so naming the
 * mode in a laptop's `.env` is not enough to start these loops there.
 *
 * Everything else is refused, a Railway PR or staging environment included
 * even when it holds a database of its own: nothing in its variables tells its
 * own database from production's, which it copies.
 */
export function deployedProductionServiceOrOnPremise(env: NodeJS.ProcessEnv): DeployedServiceCheck {
  if (env.VITEST) return { deployed: false, reason: "under test" };
  if (onPremiseMode(env)) {
    if (env.NODE_ENV === "production") return { deployed: true };
    return {
      deployed: false,
      reason: `on-premise mode, but not the built server (NODE_ENV=${env.NODE_ENV ?? "unset"}); an on-premise install runs with NODE_ENV=production`,
    };
  }
  if (isTheProductionService(env)) return { deployed: true };
  return {
    deployed: false,
    reason: `not the deployed production service (${serviceVariables(env)}; both must be "production") and not an on-premise install`,
  };
}

export type DatabaseOwnerCheck = { owned: true } | { owned: false; reason: string };

/**
 * Whether this process's database is provably its own, so that it may write
 * its first-boot defaults into it by itself.
 *
 * A boot-time seed writes into whatever DATABASE_URL names, from whatever code
 * the process runs. Insert-only is not harmless there: a global default
 * template is shown to every tenant, so a branch's new or renamed template
 * would appear in production for every tenant, and an older branch would
 * re-insert a name production has since retired.
 *
 * Provably its own:
 *   - in the deployed production service or an on-premise install
 *     (`deployedProductionServiceOrOnPremise`);
 *   - when DATABASE_URL names this machine: loopback or host.docker.internal
 *     only, the same fail-closed list that guards `db:push` (server/dbTarget.ts).
 *     A developer's own MySQL, which needs the defaults as much as production.
 *
 * A database reached through a tunnel on loopback would pass; setting one up is
 * a deliberate act, and the `.env` case this guards against names production's
 * host directly. Never under test.
 */
export function databaseOwnedHere(env: NodeJS.ProcessEnv): DatabaseOwnerCheck {
  const deployment = deployedProductionServiceOrOnPremise(env);
  if (deployment.deployed) return { owned: true };
  if (env.VITEST) return { owned: false, reason: deployment.reason };
  const target = classifyDatabaseTarget(env.DATABASE_URL);
  if (target.local) return { owned: true };
  // The host is not a secret (dbTarget.ts names it too); the URL carries the password.
  const where = target.host ? `host ${target.host}` : `DATABASE_URL ${target.reason}`;
  return { owned: false, reason: `${deployment.reason}, and its database is not on this machine (${where})` };
}
