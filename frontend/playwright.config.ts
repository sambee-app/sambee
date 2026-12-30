import { defineConfig, devices, type PlaywrightTestConfig, type ReporterDescription } from "@playwright/test";
import {
  BROWSER_DIAGNOSTIC_MODES,
  fullBrowserReportDirectory,
  HOSTED_BROWSER_WORKERS,
  LOCAL_BROWSER_WORKERS,
  PERFORMANCE_TAG,
} from "./scripts/ci-test-policy.mjs";

const frontendE2ePort = 4173;
const productionProof = process.env.SAMBEE_E2E_PRODUCTION === "1";
const correctnessCI = process.env.SAMBEE_E2E_CI === "1";
/** One part of the full run (see scripts/run-browser-full.mjs). It tests the production build and the dev server together. */
const fullPass = process.env.SAMBEE_E2E_FULL;
const fullReportDirectory = fullPass ? fullBrowserReportDirectory(fullPass) : undefined;
const ciMode = productionProof ? "production" : "development";
const existingAppProof = productionProof || process.env.SAMBEE_E2E_DEVELOPMENT === "1";
const baseURL = existingAppProof ? "http://localhost:3000" : `http://127.0.0.1:${frontendE2ePort}`;

const diagnosticMode = BROWSER_DIAGNOSTIC_MODES.some((name) => process.env[name] === "1");

if ((correctnessCI || fullPass) && diagnosticMode) {
  throw new Error("Run browser correctness separately from diagnostic and alternate-renderer modes");
}
if (fullPass && (correctnessCI || !productionProof || process.env.SAMBEE_E2E_DEVELOPMENT !== "1")) {
  throw new Error(
    "Start the full browser run with npm run test:browser:full. It needs the production and development tests, without CI mode"
  );
}

function workerCount(): number {
  // Parallel tests change the measured times.
  if (correctnessCI || fullPass === "speed" || diagnosticMode) return 1;
  return process.env.CI ? HOSTED_BROWSER_WORKERS : LOCAL_BROWSER_WORKERS;
}

function reporters(): ReporterDescription[] | undefined {
  if (correctnessCI) {
    return [["list"], ["json", { outputFile: `test-results/ci/${ciMode}.json` }], ["./scripts/ci-browser-reporter.mjs", { mode: ciMode }]];
  }
  if (!fullReportDirectory) return undefined;
  return [
    ["list"],
    ["json", { outputFile: `${fullReportDirectory}/report.json` }],
    ["html", { outputFolder: `${fullReportDirectory}/html`, open: "never" }],
  ];
}

function testFilter(): Pick<PlaywrightTestConfig, "grep" | "grepInvert"> {
  if (correctnessCI) return { grep: productionProof ? /production CI correctness/ : /development Markdown worker/ };
  if (fullPass === "speed") return { grep: new RegExp(PERFORMANCE_TAG) };
  if (fullPass) return { grepInvert: new RegExp(PERFORMANCE_TAG) };
  return {};
}

function artifactDirectory(): string {
  if (correctnessCI) return `test-results/ci/${ciMode}-artifacts`;
  return fullReportDirectory ? `${fullReportDirectory}/artifacts` : "test-results";
}

export default defineConfig({
  testDir: "./e2e",
  timeout: correctnessCI || fullPass ? 30_000 : 15_000,
  // GitHub computers are slower. Times are measured in the browser, so this does not change them.
  expect: fullPass ? { timeout: 15_000 } : undefined,
  fullyParallel: !correctnessCI,
  workers: workerCount(),
  retries: correctnessCI ? 0 : process.env.CI ? 1 : 0,
  forbidOnly: correctnessCI || !!process.env.CI,
  ...testFilter(),
  outputDir: artifactDirectory(),
  reporter: reporters(),
  use: {
    baseURL,
    trace: correctnessCI ? "retain-on-failure" : "on-first-retry",
    screenshot: correctnessCI || fullPass ? "only-on-failure" : "off",
  },
  webServer:
    fullPass || (correctnessCI && !productionProof)
      ? {
          command: "npm run dev -- --host localhost --port 3000 --strictPort",
          url: baseURL,
          reuseExistingServer: !process.env.CI,
          timeout: 120_000,
        }
      : existingAppProof
        ? undefined
        : {
            command: `npm run dev -- --host 127.0.0.1 --port ${frontendE2ePort}`,
            url: baseURL,
            reuseExistingServer: true,
            timeout: 120_000,
          },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "firefox",
      use: { ...devices["Desktop Firefox"] },
    },
  ],
});
