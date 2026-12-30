export const CI_MAX_WORKERS = 4;
export const CI_WORKER_MEMORY_BYTES = 2 * 1024 ** 3;
export const CI_RESERVED_MEMORY_BYTES = 2 * 1024 ** 3;
export const CI_BROWSER_ENGINES = ["chromium", "firefox"];
export const CI_BROWSER_WIDTHS = [1543, 390];
export const CI_PRODUCTION_SCENARIOS = ["real workers", "native contracts", "edit and save", "cancel and reopen"];
export const CI_MARKDOWN_PRINT_MODES = ["light", "dark"];
export const CI_SOURCE_EDITORS = ["Text", "Markdown"];
export const CI_WORKSPACE_COPY_CASE = "copies the originating workspace after signing in to a new browser tab";
export const CI_SCROLL_REFRESH_CASES = [
  "keeps the active destination row in view on copy with notification completing first",
  "keeps the active destination row in view on copy without notification",
  "keeps the active destination row in view on move without notification",
  "keeps a clipped top row in place when rows above it are inserted and deleted",
  "keeps the active row above the compact selection dock",
  "retires the in-flight End scroll even when refresh needs no write",
];
export const CI_DEVELOPMENT_SCENARIO = "normalizes and renders entity text without DOM globals in the worker";
/** Tag of the tests that measure times. Other tests must not run at the same time. */
export const PERFORMANCE_TAG = "@performance";
/** The two parts of the full browser run. The value of SAMBEE_E2E_FULL selects one. */
export const FULL_BROWSER_PASSES = ["functional", "speed"];
/** Environment variables that change what the browser tests measure. They need runs of their own. */
export const BROWSER_DIAGNOSTIC_MODES = [
  "SAMBEE_E2E_BUDGETS",
  "SAMBEE_E2E_MEMORY",
  "SAMBEE_E2E_TRACE",
  "SAMBEE_E2E_RETAINED",
  "SAMBEE_E2E_HTTP_CACHE",
];
export const LOCAL_BROWSER_WORKERS = 4;
/** Two workers leave CPU time for the browsers and the dev server on a GitHub computer with four CPUs. */
export const HOSTED_BROWSER_WORKERS = 2;
const CI_DEVELOPMENT_SCENARIOS = ["renders small notes without starting a normalization worker", CI_DEVELOPMENT_SCENARIO];

export function markdownPrintCaseTitle(mode) {
  return `Markdown print links in ${mode} mode`;
}

export function sourceEditorScrollCaseTitle(editor, width) {
  return `${editor} editor follows the caret horizontally at ${width}px`;
}

export function ciWorkerCount(cpuCount, memoryBytes) {
  if (!Number.isFinite(cpuCount) || cpuCount < 1 || !Number.isFinite(memoryBytes) || memoryBytes < 1) {
    throw new Error("CI worker selection requires positive CPU and memory measurements");
  }
  const memoryWorkers = Math.max(1, Math.floor((memoryBytes - CI_RESERVED_MEMORY_BYTES) / CI_WORKER_MEMORY_BYTES));
  return Math.min(CI_MAX_WORKERS, Math.floor(cpuCount), memoryWorkers);
}

export function expectedBrowserCases(mode) {
  if (mode !== "production" && mode !== "development") throw new Error(`Unknown browser CI mode: ${mode}`);
  const titles =
    mode === "production"
      ? [
          ...CI_MARKDOWN_PRINT_MODES.map(markdownPrintCaseTitle),
          ...CI_PRODUCTION_SCENARIOS.flatMap((scenario) => CI_BROWSER_WIDTHS.map((width) => `CI ${scenario} at ${width}px`)),
          ...CI_SOURCE_EDITORS.flatMap((editor) => CI_BROWSER_WIDTHS.map((width) => sourceEditorScrollCaseTitle(editor, width))),
          CI_WORKSPACE_COPY_CASE,
          ...CI_SCROLL_REFRESH_CASES,
        ]
      : CI_DEVELOPMENT_SCENARIOS;
  return CI_BROWSER_ENGINES.flatMap((engine) => titles.map((title) => `${engine}: ${title}`));
}

export function validateBrowserCases(mode, cases) {
  const missing = new Set(expectedBrowserCases(mode));
  const errors = [];
  for (const result of cases) {
    const identity = `${result.engine}: ${result.title}`;
    if (!missing.delete(identity)) errors.push(`Unexpected or duplicate browser case: ${identity}`);
    if (result.status !== "passed" || result.attempts !== 1) {
      errors.push(`Browser case must pass once without skips/retries: ${identity} (${result.status}, ${result.attempts} attempts)`);
    }
  }
  for (const identity of missing) errors.push(`Missing browser case: ${identity}`);
  return errors;
}

export function fullBrowserReportDirectory(pass) {
  if (!FULL_BROWSER_PASSES.includes(pass)) {
    throw new Error(`Unknown SAMBEE_E2E_FULL value: ${pass}. Use one of: ${FULL_BROWSER_PASSES.join(", ")}`);
  }
  return `test-results/full/${pass}`;
}

/** Counts the results in a Playwright JSON report. Each entry in `errors` makes the full browser run fail. */
export function summarizeFullBrowserReport(report) {
  const { expected: passed, unexpected: failed, skipped, flaky } = report.stats;
  const unstable = [];
  const visit = (suite, parents) => {
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests) {
        if (test.status === "flaky") unstable.push(`${test.projectName}: ${[...parents, spec.title].join(" › ")}`);
      }
    }
    for (const child of suite.suites ?? []) visit(child, [...parents, child.title]);
  };
  for (const suite of report.suites) visit(suite, [suite.title]);
  const errors = [];
  if (failed > 0) errors.push(`${failed} tests failed`);
  if (skipped > 0) errors.push(`${skipped} tests were skipped or did not run. The full browser run must include every test`);
  if (passed + flaky === 0) errors.push("No test passed");
  for (const error of report.errors ?? []) errors.push(`Playwright error: ${error.message ?? "no details"}`);
  return { passed, failed, skipped, unstable, errors };
}
