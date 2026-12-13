import { defineConfig } from "vitest/config";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
/** Isolated finite tests only. No dotenv, application bootstrap, DB, provider calls or production env directory. */
export default defineConfig({
  root,
  envDir: path.resolve(import.meta.dirname, ".shopify-test-empty-env"),
  resolve: {
    alias: {
      "@shared": path.resolve(root, "shared"),
      "@": path.resolve(root, "client/src"),
    },
  },
  test: {
    environment: "node",
    maxWorkers: 1,
    minWorkers: 1,
    include: ["server/connectors/shopify/legal*.test.ts"],
  },
});
