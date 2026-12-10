import { defineConfig } from "vitest/config";
import base from "./vitest.config";

// Use a fresh process with env -i as documented. This config additionally refuses
// automatic .env loading. SQL tests run only on the private socket or a DATABASE_URL
// that names a loopback host (docs/execution/REVIEW_AND_ACTIVATION.md).
export default defineConfig({
  ...base,
  envDir: false,
  test: {
    ...base.test,
    include: [
      "server/execution/**/*.test.ts",
      "server/routers/execution.test.ts",
      "client/src/lib/executionPresentation.test.ts",
      "client/src/lib/navItems.test.ts",
      "client/src/lib/routeAccess.test.ts",
      "server/dbSessionGate.test.ts",
      "server/dbTestImportRatchet.test.ts",
      "server/readOnlyTransactionRatchet.test.ts",
      "server/duplicateKeyDetection.test.ts",
      "server/maintenance/detachedWorkRatchet.test.ts",
      "tools/hookOrder.test.ts",
    ],
  },
});
