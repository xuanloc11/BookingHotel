import { defineConfig, devices } from "@playwright/test";

const production = process.env.E2E_SERVER_MODE === "production";

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  timeout: 120_000,
  expect: { timeout: 30_000 },
  use: {
    baseURL: process.env.E2E_BASE_URL || "http://127.0.0.1:3000",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: process.env.E2E_BASE_URL ? undefined : {
    command: `npm run ${production ? "start" : "dev"} -- --hostname 127.0.0.1`,
    url: "http://127.0.0.1:3000/login/",
    reuseExistingServer: !process.env.CI && !production,
    timeout: 120_000,
    env: { NEXT_DIST_DIR: production ? ".next" : ".next-e2e" },
  },
});
