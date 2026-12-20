import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type ViteDevServer, type ConfigEnv } from "vite";
import { createTRPCUntypedClient, httpBatchLink } from "@trpc/client";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import superjson from "superjson";
import { publicUiPreviewEnabled, publicUiPreviewPlugin } from "./publicUiPreview";

const env: ConfigEnv = { command: "serve", mode: "development", isPreview: false };
const servers: ViteDevServer[] = [];
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.close()));
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  vi.unstubAllEnvs();
});

async function preview() {
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("RECONCILEAI_PUBLIC_UI_PREVIEW", "1");
  const root = await mkdtemp(path.join(tmpdir(), "reconcileai-preview-test-"));
  roots.push(root);
  await writeFile(path.join(root, "index.html"), "<!doctype html><html><body>Public UI fixture</body></html>\n");
  const server = await createServer({
    configFile: false, envFile: false, root, mode: "development", logLevel: "silent",
    plugins: [publicUiPreviewPlugin()], define: { __PUBLIC_UI_PREVIEW__: "false" },
    server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
  });
  servers.push(server);
  await server.listen();
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("No test listener");
  return { origin: `http://127.0.0.1:${address.port}`, server };
}

describe("when explicitly enabling the isolated public UI preview", () => {
  it("should require every development-only gate and exclude Express middleware mode", () => {
    expect(publicUiPreviewEnabled({}, env, "1", "development")).toBe(true);
    expect(publicUiPreviewEnabled({}, env, undefined, "development")).toBe(false);
    expect(publicUiPreviewEnabled({}, env, "1", "production")).toBe(false);
    expect(publicUiPreviewEnabled({}, { ...env, command: "build" }, "1", "development")).toBe(false);
    expect(publicUiPreviewEnabled({}, { ...env, mode: "production" }, "1", "development")).toBe(false);
    expect(publicUiPreviewEnabled({}, { ...env, isPreview: true }, "1", "development")).toBe(false);
    expect(publicUiPreviewEnabled({ server: { middlewareMode: true } }, env, "1", "development")).toBe(false);
  });

  it("should return single and batch auth.me JSON before the SPA fallback", async () => {
    const { origin, server } = await preview();
    expect(server.config.define?.__PUBLIC_UI_PREVIEW__).toBe("true");
    for (const suffix of ["", "?batch=1"]) {
      const response = await fetch(`${origin}/api/trpc/auth.me${suffix}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = await response.json();
      expect((Array.isArray(body) ? body[0] : body).result.data.json).toBeNull();
    }
  });

  it("should satisfy the same SuperJSON httpBatchLink used by the real homepage", async () => {
    const { origin } = await preview();
    const client = createTRPCUntypedClient({ links: [httpBatchLink({ url: `${origin}/api/trpc`, transformer: superjson })] });
    await expect(client.query("auth.me")).resolves.toBeNull();
    await expect(client.query("transactions.list")).rejects.toMatchObject({ data: { code: "NOT_FOUND" } });
    await expect(client.mutation("auth.guestLogin")).rejects.toMatchObject({ data: { code: "NOT_FOUND" } });
  });

  it("should preserve JSON for mixed batches, wrong methods and malformed input", async () => {
    const { origin } = await preview();
    const mixed = await fetch(`${origin}/api/trpc/auth.me,transactions.list?batch=1`);
    const batch = await mixed.json();
    expect(batch[0].result.data.json).toBeNull();
    expect(batch[1].error.json.data.code).toBe("NOT_FOUND");
    for (const [suffix, init] of [
      ["auth.me", { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"json":null}' }],
      ["auth.me?input=not-json", undefined],
    ] as const) {
      const response = await fetch(`${origin}/api/trpc/${suffix}`, init);
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(await response.json()).toHaveProperty("error");
    }
  });

  it("should close other API paths without capturing a similarly named UI route", async () => {
    const { origin } = await preview();
    for (const apiPath of ["/api", "/api/trpc", "/api/health", "/api/magic-login?token=synthetic-test"]) {
      const response = await fetch(`${origin}${apiPath}`, { redirect: "manual" });
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: { code: "PREVIEW_API_UNAVAILABLE", message: "Backend unavailable in public-UI preview." } });
    }
    const ui = await fetch(`${origin}/api-ingestion`);
    expect(ui.status).toBe(200);
    expect(ui.headers.get("content-type")).toContain("text/html");
  });

  it("should leave the flag false and not activate in Express middleware mode", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("RECONCILEAI_PUBLIC_UI_PREVIEW", "1");
    const server = await createServer({ configFile: false, envFile: false, mode: "development", logLevel: "silent",
      plugins: [publicUiPreviewPlugin()], define: { __PUBLIC_UI_PREVIEW__: "false" },
      server: { middlewareMode: true, hmr: false, watch: null } });
    servers.push(server);
    expect(server.config.define?.__PUBLIC_UI_PREVIEW__).toBe("false");
  });
});
