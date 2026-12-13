import { defineConfig } from "vitest/config";
import path from "node:path";

/** Source-only suite: no .env loading, app bootstrap or service fixture. Run env -i. */
export default defineConfig({
  root: path.resolve(import.meta.dirname, ".."),
  envDir: path.resolve(import.meta.dirname, ".shopify-test-empty-env"),
  resolve: { alias: {
    "@": path.resolve(import.meta.dirname, "../client/src"),
    "@shared": path.resolve(import.meta.dirname, "../shared"),
    "@assets": path.resolve(import.meta.dirname, "../attached_assets"),
  } },
  test: {
    environment: "node",
    include: [
      "server/connectors/shopify/privacyFulfillment.test.ts",
      "server/connectors/shopify/privacyDeadlineContract.test.ts",
      "server/connectors/shopify/privacyCompletion.test.ts",
      "server/connectors/shopify/privacyDeadlines.test.ts",
      "server/connectors/shopify/uninstallTime.test.ts",
      "server/connectors/shopify/privacyQueue.test.ts",
      "server/connectors/shopify/customerRedaction.test.ts",
      "server/connectors/shopify/privacySelectors.test.ts",
      "server/connectors/shopify/privacySuppression.test.ts",
      "server/connectors/shopify/evidenceRetention.test.ts",
      "server/connectors/shopify/shopRedaction.test.ts",
      "tools/shopifyPrivacyDisposition.test.ts",
    ],
    maxWorkers: 1,
    minWorkers: 1,
  },
});
