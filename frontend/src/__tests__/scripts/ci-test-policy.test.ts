// @vitest-environment node

import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { API } from "typescript/sync";
import { describe, expect, it } from "vitest";
import {
  ciWorkerCount,
  expectedBrowserCases,
  type FullBrowserReport,
  fullBrowserReportDirectory,
  summarizeFullBrowserReport,
  validateBrowserCases,
} from "../../../scripts/ci-test-policy.mjs";

describe("CI resource and browser policy", () => {
  it.each([
    [4, 16, 4],
    [2, 8, 2],
    [12, 31, 4],
    [8, 6, 2],
    [1, 1, 1],
  ])("caps %s CPUs and %s GiB at %s workers", (cpus, gib, expected) => {
    expect(ciWorkerCount(cpus, gib * 1024 ** 3)).toBe(expected);
  });

  it.each([
    [0, 8],
    [2, 0],
    [NaN, 8],
    [2, Infinity],
  ])("rejects invalid resources", (cpus, memory) => {
    expect(() => ciWorkerCount(cpus, memory)).toThrow("positive CPU and memory");
  });

  it("requires both inline and worker normalization in each development engine", () => {
    expect(expectedBrowserCases("development")).toEqual([
      "chromium: renders small notes without starting a normalization worker",
      "chromium: normalizes and renders entity text without DOM globals in the worker",
      "firefox: renders small notes without starting a normalization worker",
      "firefox: normalizes and renders entity text without DOM globals in the worker",
    ]);
  });

  it("requires light and dark Markdown print-link checks in each production engine", () => {
    expect(expectedBrowserCases("production").filter((identity) => identity.includes("Markdown print links"))).toEqual([
      "chromium: Markdown print links in light mode",
      "chromium: Markdown print links in dark mode",
      "firefox: Markdown print links in light mode",
      "firefox: Markdown print links in dark mode",
    ]);
  });

  for (const mode of ["production", "development"] as const) {
    const passing = () =>
      expectedBrowserCases(mode).map((identity) => {
        const [engine, title] = identity.split(": ");
        return { engine, title, status: "passed", attempts: 1 };
      });
    it(`requires the complete ${mode} browser matrix`, () => {
      expect(passing()).toHaveLength(mode === "production" ? 42 : 4);
      expect(validateBrowserCases(mode, passing())).toEqual([]);
      expect(validateBrowserCases(mode, passing().slice(1))).not.toEqual([]);
      expect(validateBrowserCases(mode, [...passing(), passing()[0]!])).not.toEqual([]);
      expect(validateBrowserCases(mode, [...passing(), { ...passing()[0]!, title: "Unknown case" }])).not.toEqual([]);
    });
    it.each(["skipped", "failed", "timedOut", "interrupted"])(`rejects ${mode} %s results`, (status) => {
      const cases = passing();
      cases[0]!.status = status;
      expect(validateBrowserCases(mode, cases)).not.toEqual([]);
    });
    it(`rejects ${mode} retry-only success`, () => {
      const cases = passing();
      cases[0]!.attempts = 2;
      expect(validateBrowserCases(mode, cases)).not.toEqual([]);
    });
  }
  it("rejects unknown modes", () => expect(() => expectedBrowserCases("diagnostic")).toThrow("Unknown"));
});

describe("full browser run", () => {
  const report = (stats: Partial<FullBrowserReport["stats"]>): FullBrowserReport => ({
    stats: { expected: 0, unexpected: 0, skipped: 0, flaky: 0, ...stats },
    suites: [],
  });

  it("keeps the reports of both parts separate and rejects unknown parts", () => {
    expect(fullBrowserReportDirectory("functional")).not.toBe(fullBrowserReportDirectory("speed"));
    expect(() => fullBrowserReportDirectory("fast")).toThrow("Use one of: functional, speed");
  });

  it("accepts a run in which every test passed", () => {
    expect(summarizeFullBrowserReport(report({ expected: 2 }))).toEqual({ passed: 2, failed: 0, skipped: 0, unstable: [], errors: [] });
  });

  it.each([
    ["failed", { expected: 2, unexpected: 1 }, "1 tests failed"],
    ["skipped", { expected: 2, skipped: 1 }, "1 tests were skipped"],
    ["missing", {}, "No test passed"],
  ])("rejects a run with %s tests", (_label, stats, message) => {
    expect(summarizeFullBrowserReport(report(stats)).errors.join()).toContain(message);
  });

  it("rejects a run with an error outside the tests", () => {
    const { errors } = summarizeFullBrowserReport({ ...report({ expected: 1 }), errors: [{ message: "The dev server stopped" }] });
    expect(errors).toEqual(["Playwright error: The dev server stopped"]);
  });

  it("names tests that passed only when repeated, without an error", () => {
    const summary = summarizeFullBrowserReport({
      ...report({ expected: 1, flaky: 1 }),
      suites: [
        {
          title: "viewer.spec.ts",
          suites: [
            {
              title: "toolbar",
              specs: [
                { title: "stays in place", tests: [{ projectName: "firefox", status: "flaky" }] },
                { title: "keeps the focus", tests: [{ projectName: "firefox", status: "expected" }] },
              ],
            },
          ],
        },
      ],
    });
    expect(summary.unstable).toEqual(["firefox: viewer.spec.ts › toolbar › stays in place"]);
    expect(summary.errors).toEqual([]);
  });
});

describe("required frontend type correctness", () => {
  const root = process.cwd();
  const e2eProject = "tsconfig.e2e.json";
  const requiredProjectTypes = {
    "tsconfig.app.json": ["vite/client"],
    "tsconfig.test.json": ["vite/client", "vitest/globals", "@testing-library/jest-dom/vitest", "node"],
    [e2eProject]: ["node", "vite/client"],
    "tsconfig.node.json": ["node"],
  };

  function expectTypeScriptCoverage(directory: string, checkedFiles: ReadonlySet<string>) {
    const sourceFiles = readdirSync(resolve(root, directory), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
      .map((entry) => resolve(entry.parentPath, entry.name));
    expect(sourceFiles.length, directory).toBeGreaterThan(0);
    expect(
      sourceFiles.filter((file) => !checkedFiles.has(file)),
      `Unchecked files in ${directory}`
    ).toEqual([]);
  }

  it("requires the real solution check before producing normal build assets", () => {
    const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
    expect(manifest.scripts.typecheck).toBe("tsc -b --noEmit");
    expect(manifest.scripts.build).toBe("npm run typecheck && npm run build:assets");
    const solution = JSON.parse(readFileSync(resolve(root, "tsconfig.json"), "utf8"));
    const requiredReferences = Object.keys(requiredProjectTypes).map((path) => ({ path: `./${path}` }));
    expect(solution.references).toEqual(expect.arrayContaining(requiredReferences));
  });

  it("uses the real check in the local test runner and VS Code task", () => {
    const runner = readFileSync(resolve(root, "../scripts/test"), "utf8");
    expect(runner).toContain('run_check "TypeScript type check passed" "TypeScript type check failed" npm run typecheck');
    const tasks = JSON.parse(readFileSync(resolve(root, "../.vscode/tasks.json"), "utf8"));
    expect(tasks.tasks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: "Frontend: Type Check + Lint",
          command: expect.stringMatching(/^npm run typecheck 2>&1 && /),
        }),
      ])
    );
  });

  it("preserves strict options and covers application, unit test, browser test, and config files", () => {
    const compiler = new API();
    try {
      const strictOptions = [
        "strict",
        "noUnusedLocals",
        "noUnusedParameters",
        "noUncheckedIndexedAccess",
        "noFallthroughCasesInSwitch",
      ] as const;
      const checkedFiles = new Set<string>();
      for (const [name, types] of Object.entries(requiredProjectTypes)) {
        const project = compiler.parseConfigFile(resolve(root, name));
        for (const option of strictOptions) expect(project.options[option], `${name}: ${option}`).toBe(true);
        expect(project.options["noCheck"], name).not.toBe(true);
        expect(project.options["types"], name).toEqual(types);
        if (name === e2eProject) {
          const e2eFiles = new Set(project.fileNames);
          expectTypeScriptCoverage("e2e", e2eFiles);
          expect(e2eFiles).toContain(resolve(root, "playwright.config.ts"));
        } else {
          expect(project.options["noPropertyAccessFromIndexSignature"], name).toBe(true);
          for (const file of project.fileNames) checkedFiles.add(file);
        }
      }
      expectTypeScriptCoverage("src", checkedFiles);
      expect(checkedFiles).toContain(resolve(root, "vite.config.ts"));
      expect(checkedFiles).toContain(resolve(root, "vitest.config.ts"));
    } finally {
      compiler.close();
    }
  });
});
