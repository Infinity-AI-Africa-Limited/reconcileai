import path from "node:path";
import { defineConfig } from "vitest/config";
export default defineConfig({ envDir: path.resolve(import.meta.dirname, ".shopify-test-empty-env"), test: { environment: "node", include: ["tools/screenedJsonFile.test.ts", "tools/shopifyGateEvidence.test.ts", "scripts/check-shopify-gate-evidence.test.ts"], minWorkers: 1, maxWorkers: 1 } });
