/**
 * Whether this process is the deployed production service: the only place a
 * timer may act on production data by itself.
 *
 * Holding production's credentials proves nothing about where a process runs.
 * A developer's `.env` holds the production DATABASE_URL (CLAUDE.md §12), and a
 * Railway PR or staging environment copies production's variables,
 * DATABASE_URL included. A timer gated only on credentials would act on
 * production data from a laptop's dev server, or from a PR's unmerged code.
 *
 * So this is an allow-list. Enumerate what is provably safe and refuse the
 * rest, because a list of dangerous places can always be re-spelled (§12).
 * Provably the deployed service means BOTH:
 *   - NODE_ENV=production, set by `pnpm start` and never by `pnpm dev`;
 *   - RAILWAY_ENVIRONMENT_NAME=production, injected by Railway at runtime and
 *     by nothing on a developer machine. The name, not the variable's presence.
 *
 * Never under test, and never on premise: a bank's own install asked for no
 * timer of ours. There is no override.
 *
 * First written for the demo timeline roll, whose review found the laptop case.
 * Moving production off Railway's `production` environment turns off every
 * timer gated here, by design: each logs why it did not start.
 */
export type DeployedServiceCheck = { deployed: true } | { deployed: false; reason: string };

export function deployedProductionService(env: NodeJS.ProcessEnv): DeployedServiceCheck {
  if (env.VITEST) return { deployed: false, reason: "under test" };
  if ((env.DEPLOYMENT_MODE ?? "cloud").toLowerCase() === "on_premise") {
    return { deployed: false, reason: "on-premise deployment" };
  }
  const railwayEnv = env.RAILWAY_ENVIRONMENT_NAME ?? env.RAILWAY_ENVIRONMENT;
  if (env.NODE_ENV !== "production" || railwayEnv !== "production") {
    return {
      deployed: false,
      reason:
        `not the deployed production service (NODE_ENV=${env.NODE_ENV ?? "unset"}, ` +
        `RAILWAY_ENVIRONMENT_NAME=${railwayEnv ?? "unset"}); both must be "production"`,
    };
  }
  return { deployed: true };
}
