import { defineConfig, devices } from '@playwright/test';

// E2E runs the real queue page (Custom UI) and the real resolvers over the in-memory Jira double
// (`npm run preview`). It is NOT a Jira site: it proves the UI flow, not live-site behaviour.
const PORT = Number(process.env.E2E_PORT ?? 4321);

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false, // one preview server holds one seeded storm; tests that fold it run in order
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  timeout: 90_000,
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'npm run preview',
    url: `http://127.0.0.1:${PORT}/`,
    env: { PREVIEW_PORT: String(PORT) },
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
