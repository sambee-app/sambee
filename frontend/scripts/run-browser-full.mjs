/**
 * Runs every browser test: first the functional tests in parallel, then the speed tests one at a time.
 * Production tests use the build in dist/. All other tests use the dev server.
 * Speed tests record their times, but do not check limits. Arguments go to Playwright, for example --project=firefox.
 */
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { FULL_BROWSER_PASSES, fullBrowserReportDirectory, summarizeFullBrowserReport } from "./ci-test-policy.mjs";
import { FRONTEND_DIRECTORY, runPlaywright } from "./run-playwright.mjs";

function summarizePass(pass, status, reportPath) {
  let summary;
  try {
    summary = summarizeFullBrowserReport(JSON.parse(readFileSync(reportPath, "utf8")));
  } catch (error) {
    return { lines: [`- **${pass}:** no usable report (${error.message}). See the Playwright output.`], failed: true };
  }
  const { passed, failed, skipped, unstable, errors } = summary;
  if (status !== 0 && errors.length === 0) errors.push(`Playwright stopped with exit code ${status}`);
  return {
    lines: [
      `- **${pass}:** ${passed} passed, ${failed} failed, ${skipped} skipped, ${unstable.length} unstable`,
      ...errors.map((error) => `  - Error: ${error}`),
      ...unstable.map((title) => `  - Unstable, passed only when repeated: ${title}`),
    ],
    failed: errors.length > 0,
  };
}

function main() {
  if (!existsSync(resolve(FRONTEND_DIRECTORY, "dist/index.html"))) {
    console.error("The production build is missing. Run npm run build:assets in frontend/, then start this command again.");
    return 1;
  }
  const results = FULL_BROWSER_PASSES.map((pass) => {
    const directory = resolve(FRONTEND_DIRECTORY, fullBrowserReportDirectory(pass));
    // An old report must not hide that this run made none.
    rmSync(directory, { recursive: true, force: true });
    const status = runPlaywright(`${pass} browser tests`, process.argv.slice(2), {
      SAMBEE_E2E_FULL: pass,
      SAMBEE_E2E_PRODUCTION: "1",
      SAMBEE_E2E_DEVELOPMENT: "1",
    });
    return summarizePass(pass, status, resolve(directory, "report.json"));
  });
  const summary = ["### Full browser run", "", ...results.flatMap(({ lines }) => lines), ""].join("\n");
  console.log(`\n${summary}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  return results.some(({ failed }) => failed) ? 1 : 0;
}

process.exitCode = main();
