import type { ConfigEnv, Plugin, UserConfig } from "vite";

/** Explicit sandbox opt-in only; never infer safety from missing credentials. */
export function publicUiPreviewEnabled(
  config: UserConfig,
  env: ConfigEnv,
  optIn: string | undefined,
  nodeEnv: string | undefined,
): boolean {
  return optIn === "1" && env.command === "serve" &&
    env.mode === "development" && !env.isPreview &&
    nodeEnv === "development" && !config.server?.middlewareMode;
}

/** No imports of application routers, authentication, database or boot jobs. */
export function publicUiPreviewPlugin(): Plugin {
  let enabled = false;
  return {
    name: "reconcileai-public-ui-preview",
    apply: "serve",
    config(config, env) {
      enabled = publicUiPreviewEnabled(config, env,
        process.env.RECONCILEAI_PUBLIC_UI_PREVIEW, process.env.NODE_ENV);
      return { define: { __PUBLIC_UI_PREVIEW__: JSON.stringify(enabled) } };
    },
    configResolved(config) {
      if (enabled && (config.command !== "serve" || config.mode !== "development" ||
        config.isProduction || config.server.middlewareMode)) {
        throw new Error("Public UI preview cannot run in this server configuration.");
      }
    },
    async configureServer(server) {
      if (!enabled) return;
      // Build only this isolated signed-out router, after the gate is checked.
      const [{ initTRPC }, { createHTTPHandler }, { default: superjson }] =
        await Promise.all([
          import("@trpc/server"),
          import("@trpc/server/adapters/standalone"),
          import("superjson"),
        ]);
      const t = initTRPC.create({ transformer: superjson, isDev: false });
      const me = t.procedure.input((value: unknown) => {
        if (value !== undefined) throw new Error("Preview session query accepts no input.");
        return undefined;
      }).query(() => null);
      const router = t.router({ auth: t.router({ me }) });
      const handleTrpc = createHTTPHandler({
        router,
        basePath: "/api/trpc/",
        maxBodySize: 64 * 1024,
        createContext: () => ({}),
      });
      // Register directly: a returned configureServer hook runs AFTER SPA fallback.
      server.middlewares.use((req, res, next) => {
        const pathname = new URL(req.url ?? "/", "http://preview.invalid").pathname;
        if (pathname !== "/api" && !pathname.startsWith("/api/")) return next();
        res.setHeader("Cache-Control", "no-store");
        if (pathname.startsWith("/api/trpc/")) {
          handleTrpc(req, res);
          return;
        }
        res.statusCode = 503;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ error: {
          code: "PREVIEW_API_UNAVAILABLE",
          message: "Backend unavailable in public-UI preview.",
        } }));
      });
    },
  };
}
