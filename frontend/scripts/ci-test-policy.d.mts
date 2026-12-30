export const CI_MAX_WORKERS: number;
export const CI_WORKER_MEMORY_BYTES: number;
export const CI_RESERVED_MEMORY_BYTES: number;
export const CI_BROWSER_ENGINES: readonly string[];
export const CI_BROWSER_WIDTHS: readonly number[];
export const CI_PRODUCTION_SCENARIOS: readonly string[];
export const CI_MARKDOWN_PRINT_MODES: readonly ["light", "dark"];
export const CI_SOURCE_EDITORS: readonly ["Text", "Markdown"];
export const CI_WORKSPACE_COPY_CASE: string;
export const CI_SCROLL_REFRESH_CASES: readonly string[];
export const CI_DEVELOPMENT_SCENARIO: string;
export const PERFORMANCE_TAG: "@performance";
export const FULL_BROWSER_PASSES: readonly ["functional", "speed"];
export const BROWSER_DIAGNOSTIC_MODES: readonly string[];
export const LOCAL_BROWSER_WORKERS: number;
export const HOSTED_BROWSER_WORKERS: number;

export interface BrowserCase {
  engine: string | undefined;
  title: string | undefined;
  status: string | undefined;
  attempts: number;
}

export function ciWorkerCount(cpuCount: number, memoryBytes: number): number;
export function markdownPrintCaseTitle(mode: (typeof CI_MARKDOWN_PRINT_MODES)[number]): string;
export function sourceEditorScrollCaseTitle(editor: (typeof CI_SOURCE_EDITORS)[number], width: number): string;
export function expectedBrowserCases(mode: string): string[];
export function validateBrowserCases(mode: string, cases: readonly BrowserCase[]): string[];

export interface FullBrowserReportSuite {
  title: string;
  suites?: readonly FullBrowserReportSuite[];
  specs?: readonly { title: string; tests: readonly { projectName: string; status: string }[] }[];
}

export interface FullBrowserReport {
  stats: { expected: number; unexpected: number; skipped: number; flaky: number };
  suites: readonly FullBrowserReportSuite[];
  errors?: readonly { message?: string }[];
}

export function fullBrowserReportDirectory(pass: string): string;
export function summarizeFullBrowserReport(report: FullBrowserReport): {
  passed: number;
  failed: number;
  skipped: number;
  unstable: string[];
  errors: string[];
};
