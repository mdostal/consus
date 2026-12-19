import { defineConfig, devices } from "@playwright/test";
import { CORE_PORT, OPERATOR_TOKEN, PANTHEON_PORT, PORT } from "./e2e/ports";

// PANT-965: browser checks against the built app. `npm run test:e2e` builds
// first; e2e/server.mjs starts the server with a fixture repo. A second
// server runs under the Pantheon configuration (operator token set, relays to
// a stand-in core-api) for pantheon-auth.spec.ts, the "pantheon" project.
const PANTHEON_SPEC = /pantheon-auth\.spec\.ts$/;

export default defineConfig({
  testDir: "e2e",
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: "retain-on-failure",
  },
  // Firefox too (PANT-960): in some containers headless Chromium's renderer
  // crashes on the main app view, on unmodified dev as well, so
  // `--project=firefox` is the fallback there.
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] }, testIgnore: PANTHEON_SPEC },
    { name: "firefox", use: { ...devices["Desktop Firefox"] }, testIgnore: PANTHEON_SPEC },
    {
      name: "pantheon",
      use: { ...devices["Desktop Chrome"], baseURL: `http://127.0.0.1:${PANTHEON_PORT}` },
      testMatch: PANTHEON_SPEC,
    },
  ],
  webServer: [
    {
      command: "node e2e/server.mjs",
      url: `http://127.0.0.1:${PORT}/health`,
      reuseExistingServer: false,
      env: { E2E_PORT: String(PORT) },
      timeout: 60_000,
    },
    {
      command: "node e2e/server.mjs",
      url: `http://127.0.0.1:${PANTHEON_PORT}/health`,
      reuseExistingServer: false,
      env: {
        E2E_MODE: "pantheon",
        E2E_PORT: String(PANTHEON_PORT),
        E2E_CORE_PORT: String(CORE_PORT),
        E2E_OPERATOR_TOKEN: OPERATOR_TOKEN,
      },
      timeout: 60_000,
    },
  ],
});
