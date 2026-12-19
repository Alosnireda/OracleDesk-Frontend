import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/** Offline backend contract tests against the committed snapshot (e2e/api-contract). */
export default defineConfig({
  resolve: {
    alias: { "@": fileURLToPath(new URL("./", import.meta.url)) },
  },
  test: {
    environment: "node",
    include: ["e2e/api-contract/**/*.contract.test.ts"],
    testTimeout: 10_000,
  },
});
