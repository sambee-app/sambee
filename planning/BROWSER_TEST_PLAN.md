# Browser Test Plan

## Purpose

1. **Stage 1, nightly run:** run all browser tests each night in Chromium and Firefox. Today, CI runs only 46 cases.
2. **Stage 2, split of the test file:** divide [markdown-viewer.spec.ts](../frontend/e2e/markdown-viewer.spec.ts) (5,588 lines, 260 tests) into files by topic.

The product code does not change. Pull requests do not become slower, except those that change the nightly run itself.

Status: stage 1 is implemented. The first trial run on GitHub failed; section 1.8 shows the causes and corrections. The next trial run must confirm them. Stage 2 is postponed; the user decides later if it is necessary. Line numbers refer to commit `9ec9cead`.

## Measurements

All values are from one run on the development computer (12 cores) on 2026-12-30.

| Run | Result |
|---|---|
| All tests in one combined run, production build and dev server together, one worker for each browser | 572 cases, none skipped. 570 pass. The 2 failures are the known D9 speed limit in Firefox (1,526 ms and 1,597 ms, limit 1,500 ms). |
| Time of that run | 18 min. The sum of the test times is 13.5 min for Chromium and 17.4 min for Firefox. |
| Chromium without a backend | All 286 tests pass. GitHub also has no backend. |
| The 236 functional Chromium tests, four workers, each test on its own | 2.9 min, no failures |
| The 50 speed tests in Chromium | 3.8 min in total |

Not measured: Firefox with parallel tests, Firefox without a backend, and any run on GitHub.

### Effect on the proposal

| Finding | Change |
|---|---|
| Playwright can run tests of the same file in parallel (`fullyParallel`). | The shorter run time does not need the split. It moves to stage 1. The only benefit of stage 2 is a clearer file structure. |
| Playwright supports tags. The backend already marks its speed tests with `performance`. | The speed tests get the tag `@performance`. They do not need a second configuration file. |
| GitHub can start a workflow manually only after the file is on `main`. | A pull request that changes the nightly run also starts it. This makes the trial run possible before the merge. |
| The dev container has only the DejaVu and URW fonts. On GitHub, Playwright also installs the Liberation fonts and others. | The screenshot test will probably fail on GitHub. The test must not depend on the fonts. |

## Decisions

| Topic | Decision |
|---|---|
| Speed limits | Tests check a limit only with `SAMBEE_E2E_BUDGETS=1`. This now includes the syntax readiness test (D9). The tests always measure and record the times. |
| Retries | The nightly run repeats a failed test one time. A test that passes only then is listed as unstable in the run summary, but does not fail the run. |
| Parallel tests | Four workers locally, two on GitHub. Speed tests always run one at a time. |
| Required check | The nightly run is not a required check for pull requests. `CI: Test` stays as it is. |
| Branch | `Browser-tests-run-nightly`. `Markdown-bases` with the latest test fixes and screenshots is merged. |

## Stage 1: Nightly Run

### 1.1 Speed tests

In [markdown-viewer.spec.ts](../frontend/e2e/markdown-viewer.spec.ts):

- Add `{ tag: "@performance" }` in six places. The test names do not change.

  | Line | Tests | Number |
  |---|---|---|
  | 2721 | production syntax readiness | 10 |
  | 3172 | production syntax publication, only the fixture tests | 10 |
  | 4115 | production prose table responsiveness | 4 |
  | 4258 | production source typing | 4 |
  | 4658 | production source responsiveness and dense expansion | 8 |
  | 4829 | production large table editing | 14 |

- In the readiness test, check `budget.status` only with `SAMBEE_E2E_BUDGETS=1`.
- In the same test, replace the fixed `enforced: true` in the attachment with the real state. The report check then continues to reject a report that was made without limits.
- Keep the checks for missing and invalid times. They always apply.

### 1.2 Playwright configuration

In [playwright.config.ts](../frontend/playwright.config.ts), add the mode `SAMBEE_E2E_FULL`. Its value is `functional` or `speed` and selects one part of the run:

- Start the dev server on port 3000, also when the production build is under test.
- Use a test timeout of 30 s, as in the CI mode, and an `expect` timeout of 15 s. GitHub computers are slower than this one.
- Save the HTML and JSON reports, screenshots, and traces in `test-results/full/`.
- Stop with a clear message if this mode is combined with the CI, speed limit, memory, trace, or HTTP cache mode.

For all modes except the CI mode, set `fullyParallel: true` and four workers. Use one worker in the speed, limit, and diagnostic runs. The CI mode keeps one worker, no retries, and its check of the 46 cases.

Put the new numbers as named constants in [ci-test-policy.mjs](../frontend/scripts/ci-test-policy.mjs).

### 1.3 Command

Add `npm run test:browser:full` with the new script `frontend/scripts/run-browser-full.mjs`. The script does these steps:

1. Stop if `dist/index.html` does not exist, and tell the user to run `npm run build:assets`.
2. Run the functional tests in parallel (all tests without the tag `@performance`).
3. Run the speed tests with one worker (tag `@performance`), also if step 2 failed.
4. Fail if a test failed or was skipped. In this mode, a skipped test shows an error in the setup.
5. Print the number of tests and the unstable tests, and write them to the GitHub run summary.

Move the common start code of [run-browser-ci.mjs](../frontend/scripts/run-browser-ci.mjs) into a small shared module. Do not copy it.

### 1.4 Selection test without stored screenshots

The first version loaded a fixed font. This was not sufficient, because text rendering also differs between computers. The test now hides the text and checks the pixels of the selection: correct color, no gaps, and correct start and end. The four reference screenshots are deleted.

### 1.5 Workflow

Add `.github/workflows/browser-nightly.yml` with the name `CI: Nightly Browser Tests`:

- **Start:** each night at 02:07 UTC, manually, and for pull requests that change this workflow, the Playwright configuration, or the scripts of 1.3
- **Jobs:** one for Chromium and one for Firefox, with `fail-fast: false` and a limit of 60 minutes
- **Steps:** the same as in `frontend-checks` of [test.yml](../.github/workflows/test.yml): checkout, Node 24, `npm ci`, `build:assets`, and browser installation. Then run `npm run test:browser:full -- --project=<browser>`.
- **Reports:** upload `test-results/full/` for 14 days after each run, also after a success. The recorded times are then available. Traces exist only for repeated tests.
- **Safety:** `contents: read` only, the same pinned actions as in the other workflows, and cancellation of older runs of the same pull request

### 1.6 Documentation

Use the `docs-update` skill. All changes are for version 5.0.

- **CI Workflows and Repository Automation:** add the workflow and its local command. Also correct the old number of production cases: the page says 28, but the check requires 42.
- **Test Strategy Overview:** this page is inherited from 3.0. Copy it to 5.0, and add the full run and the `@performance` tag.
- **Viewer Architecture and Preview Contracts:** say that the readiness test checks its limits only with `SAMBEE_E2E_BUDGETS=1`.

### 1.7 Tests

- Unit tests, type check, and lint
- `npm run test:browser:ci`: 46 cases as before
- `npm run test:browser:full`: 572 cases in both browsers, none failed or skipped
- The readiness test in Firefox with and without `SAMBEE_E2E_BUDGETS=1`. The attachment must show the correct state.
- One trial run on GitHub through the pull request

**Stage 1 is complete when** the trial run on GitHub passes in both browsers, or each remaining failure has a known cause and a decision from the user.

### 1.8 First trial run on GitHub

In Chromium, 34 of the 236 functional tests failed, for three different reasons:

| Tests | Cause | Correction |
|---|---|---|
| 32 syntax theme tests | They read the file `GIT_COMMIT`. Git ignores this file, so a new checkout does not have it. | The tests report an unknown commit, which the app does not compare. |
| 1 table search test | The editor removes its screen reader message after 200 ms. A slow computer looks too late. | The test records all messages. |
| 1 selection test | The stored screenshot depends on the text rendering of the computer. | See 1.4. |

Local runs on a slow configuration then found two more unstable tests:

- The ZIP download of a selection pressed Ctrl+A before the file list was loaded. The test now waits for the files.
- The syntax theme test failed if one step took more than 300 ms. The viewer then checks the file for changes, and it read the full file again because the test server reported no file version. The test server now reports the version, as the real server does.

The Firefox job also failed. Its log was not available for this analysis.

## Stage 2: Split of the Test File

Start only when stage 1 is stable and no other open branch changes the file.

### 2.1 Rules

- Move code only. Do not change, rename, or format tests in the same step.
- Keep the names of all `describe` groups. The CI mode, the report check, and the documented commands find tests by these names.
- Make the split in one commit of its own, so that `git blame` and reviews can ignore it.

### 2.2 Shared code in `frontend/e2e/support/`

| File | Content |
|---|---|
| `viewer-api.ts` | Mock server, its types, and the demo data |
| `production-assets.ts` | `serveProductionAssets`, `createCacheableViewerProxy`, and `readUploadedFile`. Also remove the copy of `serveProductionAssets` from [file-browser-scroll-refresh.spec.ts](../frontend/e2e/file-browser-scroll-refresh.spec.ts). |
| `viewer-actions.ts` | Open the viewer, start editing, use viewer commands, and read the scroll position and cursor |
| `workloads.ts` | Document sizes and fixtures that several files use |

Code that only one test file uses goes into that file.

### 2.3 Test files

| File | Content | Tests |
|---|---|---|
| `viewer-toolbar.spec.ts` | Toolbar, phone layout, search rows, loading of settings | 13 |
| `source-editors.spec.ts` | Text editor, scroll past the end | 17 |
| `syntax-colors.spec.ts` | Correct colors, nested failures, theme identity | 46 |
| `syntax-theme-dialog.spec.ts` | Theme dialog | 24 |
| `find-and-replace.spec.ts` | Regex containment, parity, lifecycle, feedback | 24 |
| `upload-download.spec.ts` | Uploads and downloads | 30 |
| `edit-sessions.spec.ts` | Edit locks and reload | 3 |
| `markdown-editor.spec.ts` | Table editing, selection | 13 |
| `native-output.spec.ts` | Printing, native selection, viewer contracts, loading cancellation | 21 |
| `browser-contracts.spec.ts` | CI cases and development worker | 17 |
| `test-support.spec.ts` | Tests of the mock server and proxy | 2 |
| `syntax-speed.spec.ts` | Readiness and publication | 20 |
| `source-editor-speed.spec.ts` | Typing, responsiveness, dense expansion | 12 |
| `table-and-prose-speed.spec.ts` | Prose and table loading, table editing | 18 |
| **Total** | | **260** |

These details break easily:

- Paths such as `../dist/` and `../src/` need one more level in `support/`.
- The viewer architecture page names the old file. Correct the reference.

### 2.4 Proof that nothing is lost

1. Before the split, save the list of all tests with group, name, tag, and browser.
2. After the split, make the list again. Without the file names, both lists must be identical: 572 entries.
3. Compare the sorted lines of the old file with those of all new files. Only imports, exports, paths, and the removed copy can differ.
4. Run the unit tests, the type check, `test:browser:ci`, and `test:browser:full`.

**Stage 2 is complete when** all four steps pass and one nightly run on GitHub passes.

## Risks and Effort

| Risk | Level | Action |
|---|---|---|
| Tests fail only on GitHub because its computers are slower | Medium | Longer timeouts, two workers, one retry. The trial run shows what remains. |
| Parallel tests show timing problems in Firefox | Low to medium | Find the cause in the test. If necessary, let only that group run in sequence. |
| A slower viewer stays unnoticed, because the nightly run checks no limits | Accepted | Compare the recorded times, or run the speed tests with `SAMBEE_E2E_BUDGETS=1` before a release. |
| The split causes merge conflicts | Medium | No open branch may change the file. Many old remote branches differ from `main` there. They look merged, but this is not verified. |
| The diff of stage 2 is very large | Accepted | Review the proof in 2.4, not each line. |

The parts with the most uncertainty are the first runs on GitHub. All other parts are simple.

Effort for Claude, mostly test runs: about 30 minutes for stage 1 and 30 minutes for stage 2. Trial runs on GitHub are not included. Each can take 15 to 30 minutes. This is an estimate.

## Not in Scope

- More browser tests in pull requests
- Automatic alarms for slower times
- The report check for `publication` rejects the output of its documented command, because that command also selects the native contract test. This error exists today and needs a separate fix.
