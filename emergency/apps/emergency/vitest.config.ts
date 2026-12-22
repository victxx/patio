import { defineConfig } from "vitest/config";

// e2e/ holds the opt-in live Playwright rehearsal, not unit tests.
export default defineConfig({
  test: { include: ["src/**/*.test.ts"] },
});
