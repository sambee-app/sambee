+++
title = "CI Workflows and Repository Automation"
+++

Use this page to understand the GitHub Actions workflows contributors hit most often and to keep the workflow list grouped predictably in the GitHub UI.

## Naming Convention

GitHub lists workflows by the top-level `name` field.

Sambee groups workflow display names by operational purpose using `Area: Subject`.

Current workflow groups are:

- `CI`.
- `Release`.
- `Deploy`.
- `Security`.
- `Maintenance`.
- `Admin`.

Keep new names short, stable, and grouped by what the workflow does rather than by how it is triggered.

## Workflow Map

| Display name | File | Role |
|---|---|---|
| `CI: Test` | `.github/workflows/test.yml` | Runs the main backend, frontend, and companion validation suites. |
| `CI: Lint` | `.github/workflows/lint.yml` | Runs repository lint and formatting checks across backend, frontend, and companion. |
| `CI: Nightly Browser Tests` | `.github/workflows/browser-nightly.yml` | Runs every browser test in Chromium and Firefox each night. |
| `CI: Check Backend Lockfiles` | `.github/workflows/check-backend-lockfiles.yml` | Verifies that committed backend lockfiles still match the reviewed requirement sources. |
| `CI: Validate Docker Image` | `.github/workflows/docker-image-validate.yml` | Builds and smoke-tests the production container image on pull requests, pushes, and manual runs. |
| `Release: Publish Docker Image` | `.github/workflows/docker-image-publish.yml` | Promotes an existing preview candidate onto release tags and the `stable` or `beta` channel, then signs the digest. |
| `Release: Create Docker Image` | `.github/workflows/docker-image-preview-publish.yml` | Builds, validates, publishes, and signs a new preview image, forcing a fresh Debian package-layer rebuild for that run before moving the `test` channel tag. |
| `Maintenance: Backfill Docker Release Tags` | `.github/workflows/docker-image-backfill.yml` | Reattaches release tags and release-channel aliases to an already published candidate digest for an existing release. |
| `Maintenance: Clean Up Docker Package Versions` | `.github/workflows/docker-image-cleanup.yml` | Removes unprotected SHA-tagged preview GHCR package versions, prunes stale signature artifacts, and deletes unreferenced untagged package versions while preserving release-tagged and channel-protected versions including `test`. |
| `Maintenance: Clean Up Actions Caches` | `.github/workflows/cleanup-actions-caches.yml` | Removes closed-PR caches and superseded known cache keys without disabling warm caches for active builds. |
| `Maintenance: Signal Closed PR Cache Cleanup` | `.github/workflows/signal-closed-pr-cache-cleanup.yml` | Triggers cache cleanup after a pull request closes without granting the pull request write access. |
| `Maintenance: Update Companion Tauri` | `.github/workflows/update-companion-tauri.yml` | Updates the Companion's Tauri npm packages and Rust crates together on one branch and opens an issue with a link to create the pull request. |
| `Release: Build Companion Artifact` | `.github/workflows/build-companion.yml` | Builds companion release artifacts for a new unique version or prerelease candidate in the public distribution repository. |
| `Verify Companion Build` | `.github/workflows/verify-companion-build.yml` | Builds an unsigned Windows installer for affected pull requests and runs a recovery smoke test against the packaged executable. |
| `Release: Promote Companion Release` | `.github/workflows/promote-companion-release.yml` | Moves an existing companion release onto one or more update channels. |
| `Deploy: Website` | `.github/workflows/website-deploy.yml` | Builds the website and deploys `website/public/` to Cloudflare Pages. |
| `Security: Dependency Audit` | `.github/workflows/dependency-security.yml` | Runs scheduled and manual dependency vulnerability audits. |
| `Security: Docker Image Scan` | `.github/workflows/docker-image-security-scan.yml` | Builds the current main image, forces a fresh Debian package-layer rebuild for that run, and scans it for newly disclosed vulnerabilities. |
| `Admin: Sync Labels` | `.github/workflows/sync-labels.yml` | Synchronizes repository labels from `.github/labels.yml` without deleting unmanaged labels. |

GitHub also shows repository-level features such as `Dependabot updates` and `Dependency graph`.

Those are not repository workflows, so their display names are not controlled by these YAML files.

## CI: Test

`CI: Test` is the main validation workflow for pushes to `main`, pull requests against `main`, and manual dispatch.

It first detects which top-level product areas changed, then fans out only the relevant jobs for:

- backend
- frontend, including Chromium and Firefox browser correctness
- companion
- website documentation

Manual dispatch runs all areas. Changes to shared frontend CI infrastructure also select frontend validation.

The workflow ends with a single gate job so branch protection can depend on one stable required check instead of a changing set of per-area jobs. Require `CI: Test / test-gate` in the repository's branch protection or ruleset. Browser correctness doesn't wait for Docker image creation.

In the backend job, regular tests run under `pytest-xdist` for throughput, while `@performance` tests run in a separate serial pass so wall-clock assertions are not distorted by parallel worker contention.

Backend pytest runs treat unexpected warnings as errors, including resource-cleanup warnings. The shared policy in `backend/pyproject.toml` applies to both local and CI runs, and warning summaries aren't suppressed. Tests that deliberately trigger a warning must assert it with `pytest.warns(...)`, matching the warning category and message. Fix application warnings rather than ignoring them. Unavoidable dependency exceptions must be narrowly scoped and documented; the current exception covers Starlette's TestClient reference to AnyIO's deprecated `BlockingPortal` alias. Remove that exception when the dependency no longer needs it.

The `frontend-tests` matrix runs Vitest in parallel shards. The `changes` job reads `frontend/ci-shards.json`, checks that each index from 1 through the total occurs exactly once, and passes the matrix to GitHub Actions. With `fail-fast: false`, the other shards continue if one fails. Each shard logs its file count and duration and uploads a JSON report.

The `backend-test` Docker target copies the same matrix file to its repository path so release reuse tests can read it. Changes to the matrix or its loader select both backend and frontend validation.

The `frontend-checks` job runs in parallel with the shards. It checks version metadata and Tauri version alignment, checks TypeScript, and builds production assets with `npm run build:assets`. The asset command does not repeat the TypeScript check. The job then installs Playwright Chromium and Firefox with their Linux dependencies and runs `npm run test:browser:ci`. Both engines run on frontend pull requests, pushes, and manual dispatch.

The browser command requires exactly 42 production cases, 21 in each engine. Six scenarios run at desktop and narrow widths. Two cases check Markdown print-link formatting in light and dark modes, six check scroll positions in the file browser, and one checks that a new browser tab copies the open Sambee tabs. The width scenarios check real normalization and syntax workers, entity decoding, native selection, focus, heading links, search, regex replacement with undo and redo, exact saved content, and cleanup when a file closes and opens again. They also check that the Text and Markdown editors scroll horizontally to keep the caret visible when wrapping is off. Two development cases per engine exercise Vite's dependency-resolution path. Browser APIs and workers are real; backend responses are mocked at `http://localhost:3000/browse/smb/demo`. This isn't full-stack SMB E2E or evidence of physical printing, browser-menu Find, hardware IME, or assistive-technology behavior.

The correctness reporter rejects missing, duplicate, skipped, failed, and retried cases. Browser cases run with one worker and no retries. Reports and retained failure traces/screenshots are uploaded for seven days. Timing budgets, profiling, heap measurements, alternate renderers, and repeated cache/performance matrices remain separate opt-in diagnostics. [`CI: Nightly Browser Tests`](#ci-nightly-browser-tests) runs the browser tests that aren't part of this selection.

`npm run typecheck` runs `tsc -b --noEmit` across the application, unit tests, Playwright tests, and Node configuration projects. Application code uses browser types. Unit tests add Vitest and Node types. The Playwright project uses Node and browser types because its tests run in Node and also evaluate code in the browser. The projects check nulls, indexed access, and unused code. The library declarations describe available APIs but do not provide runtime polyfills.

Type correctness is mandatory in routine CI, release fallback, ordinary `npm run build`, `./scripts/test`, and the VS Code frontend validation task. The old root `tsc --noEmit` command checked no input files and mustn't be used as a substitute. Regression tests protect required command wiring, strict options, separate environments, and complete source coverage. Unit and browser correctness remain independent required gates.

When CI selects the frontend or runs on manual dispatch, `test-gate` requires success from both `frontend-checks` and the combined `frontend-tests` matrix result. A failed or cancelled shard prevents the matrix from passing. The frontend jobs can skip only when CI doesn't select the frontend. Superseded pull-request test and lint runs are cancelled; this policy doesn't cancel main-branch runs.

Release reuse requires a completed, successful `main` push run for the exact source commit. The run must contain exactly the shard jobs in the committed matrix, with no missing, extra, or duplicate names. Each shard job and its `Run Vitest shard` step must succeed. The `frontend-checks` job and its `Verify frontend type correctness` and `Run browser correctness contracts` steps must also succeed. If the evidence is incomplete, including for older runs with a single `frontend` job, the release runs its own frontend checks.

The current companion test job does not call `./scripts/test`.
It runs explicit steps for Node install, companion TypeScript type checking, and the archive topology conformance script, including Rust tests, formatting, and Clippy.
That means the local Windows GNU cross-check in `./scripts/test` does not currently run in `CI: Test`.

### Caching Model

The test workflow uses layered caching to reduce repeated setup work while keeping dependency inputs explicit.

Current cache layers include:

- GitHub Actions BuildKit caching for the `backend-test` Docker target, with dependency layers before source copies.
- `actions/setup-node` npm download caching for frontend and companion jobs.
- Rust build caching for `companion/src-tauri`.

Frontend jobs use clean `npm ci --prefer-offline` installs; they don't cache `node_modules` or Playwright browser downloads. The mypy cache inside the disposable backend test container isn't persisted separately.

Vitest file parallelism is capped at four workers and further limited by the runner's available CPUs and RAM, reserving 2 GiB plus 2 GiB per worker. The CI command logs the actual resources and selected cap. Standard public Ubuntu runners currently provide 4 vCPUs/16 GB RAM; private runners provide 2 vCPUs/8 GB RAM. Local measurements on a larger machine aren't Actions performance guarantees.

Treat those cache keys as reviewed dependency inputs, not as disposable generated noise.

When dependency manifests or lockfiles change, commit the corresponding lockfile updates in the same pull request so cache invalidation and dependency review stay aligned.

### Cache Retention

`Maintenance: Clean Up Actions Caches` runs after cache-producing workflows finish and daily as a fallback. When a pull request closes, an unprivileged signal workflow runs first; its completion triggers the same cleanup. A manual run defaults to a dry run; select **Delete eligible caches** to apply the policy. Its run summary lists selected entries and the amount of storage reclaimed. The cleanup reads only trusted code from `main`, and does not run pull-request code with cache-deletion permissions.

The policy keeps the newest known cache family on `main` and each open pull request. It removes superseded Rust and website cache keys, and deletes all caches for a closed pull request after its builds finish. It skips refs with active builds and leaves unrecognized keys, including individual BuildKit blobs on active refs, alone. GitHub's normal expiration still applies to those unclassified entries. The job deletes caches by ID so a pull request's copy cannot inadvertently delete an identically keyed cache on `main`.

Cleanup retries temporary GitHub API read failures up to twice. If a required read still fails, the job stops before it deletes any caches. Check the failed request in the job log and run cleanup again when the API is available.

Review the dry-run report before changing cache-family rules. If active caches alone approach the repository storage limit, raise the limit or accept more cache misses: deleting their newest copies would make CI slower. Cleanup happens after cache uploads, so it cannot prevent a full repository from evicting caches during an upload.

### Local Parity

For fast local iteration, use `./scripts/test`.

When you want a closer CI-style pass, run the per-subsystem checks from [Test Strategy Overview](../test-strategy-overview/) and keep lockfile-driven installs intact.

For frontend work, that usually means:

- `cd frontend && npm run test` for the default Vitest suite
- `cd frontend && npm run test:ci` for runner-aware Vitest concurrency
- `cd frontend && npm run typecheck` for the complete strict compiler check
- `cd frontend && npm run build` followed by `npm run test:browser:ci` for the exact production/development browser contract
- `cd frontend && npm run build` followed by `npm run test:browser:full` for the same browser tests as the nightly run. Add `-- --project=firefox` to use only one browser.
- `cd frontend && npm run test:e2e:install -- --with-deps` to install the matching browsers and Linux dependencies

`./scripts/test` now includes a local companion Windows GNU target compatibility check.
That check is intentionally a local validation aid, not part of the current `CI: Test` workflow contract.

## CI: Nightly Browser Tests

Pull requests run only a small selection of the browser tests, so that they get a quick answer. `CI: Nightly Browser Tests` runs all of them on `main` each night, with one job for Chromium and one for Firefox. You can also start it manually. It isn't a required check.

A pull request starts this workflow only if it changes the workflow, the Playwright configuration, or the scripts that start the run. This gives such a change a trial run before the merge.

Each job builds the production frontend and runs `npm run test:browser:full` in two parts:

1. The functional tests run in parallel, with two workers on GitHub.
2. The speed tests run one at a time, because parallel tests change the measured times.

Production tests use the build in `dist/`. All other tests use the Vite dev server. No test needs a running backend.

The speed tests record their times, but don't check limits: computers on GitHub vary too much. Compare the recorded times, or [check the limits locally](../../frontend-architecture/viewer-architecture-and-preview-contracts/#single-renderer-acceptance).

A run fails if a test fails twice or is skipped. A test that passes only when it's repeated is listed as unstable in the run summary, but doesn't fail the run. Find the cause of a test that is listed often.

Reports are available for 14 days, also for successful runs. They contain the recorded times. Failed tests add screenshots, and traces of the repeated attempt.

## CI: Lint

`CI: Lint` applies the same change-detection pattern, then runs the repository's static checks for only the affected areas.

Current coverage includes:

- backend Ruff checks and formatting validation.
- frontend Biome validation.
- companion Biome validation. The companion job in `CI: Test` runs Clippy and Rustfmt.

Ruff's executable-script rules (`EXE`) also check Python files throughout the repository, including `.github/`. Any Python-file change selects backend lint, as do changes to the lint workflow or `scripts/test`. These checks fail CI and `./scripts/test` on errors; they aren't advisory. A script with a shebang must be executable. Files invoked explicitly through Python, and imported modules, don't need a shebang.

The lint workflow does not run the local companion Windows GNU cross-check either.

The workflow also ends with one gate job so branch protection can depend on a stable result.

## Verify Companion Build

For pull requests that change packaging inputs, this workflow runs native Windows tests, builds an unsigned NSIS installer, and runs a recovery smoke test against the packaged executable. A new revision cancels earlier verification for the same pull request. Manual verification runs independently.

The package build produces the frontend assets before the native tests run. The package and tests use the same Windows target, Tauri custom protocol, and release profile. Verification uses less Rust optimization, more parallel code generation, and panic unwinding so Cargo can reuse dependencies between the package and the test harnesses. Because the packaged executable also unwinds, the smoke test does not verify the `panic = "abort"` behavior of shipping builds. Tests that need debug assertions do not run on Windows.

The Windows job runs the library tests once, with `recovery-verification` enabled. It saves the test log and requires the recovery test to pass. Windows CI does not run the library tests without this feature. The Linux `companion` job in `CI: Test` still runs them without it.

The Windows Rust dependency cache is separate from Linux and release caches. These settings do not change signed release builds.

## Runner Distro Policy

All Ubuntu x64 host jobs use `ubuntu-latest`, following GitHub's managed OS migrations and runner-image updates. Native ARM64 image matrices use `ubuntu-26.04-arm`; GitHub doesn't currently document an `ubuntu-latest-arm` label. Windows and macOS coverage remains on its own platform runners.

Host runner choice doesn't replace production-runtime validation. Debian-family checks still include the backend test container and the release `validate-tests` container.

The backend job builds the `backend-test` Docker target, which inherits the same runtime base as production. It runs mypy and the backend test suites inside that target, including when a Python image or other runtime input changes. The release validation job uses the pinned Debian-based Python container because `scripts/install-system-deps` requires distro-provided ImageMagick 7, while the default Ubuntu GitHub-hosted runner image still resolves `imagemagick` to ImageMagick 6.

The release container doesn't include the command-line tools that the repository script tests need. The `Install backend test tools` step installs them when the release can't reuse the backend results from `CI: Test`. When you add a tool to the `backend-test` target, add it to this step too; a regression test checks that both lists match. Keep the package list in the workflow file: a release run can check out an older reserved build source, which wouldn't contain a new installation script.

The release `validate-tests` job sets `HOME=/root` only on the Playwright installation and browser test commands. This gives Firefox a home that the container user owns and leaves the host Docker client on the runner's home. The job uploads browser reports after the browser checks pass or fail, but not if those checks were skipped.

## Shared Runtime Targets

The root `Dockerfile` defines a shared `runtime-base` target. Production and the VS Code dev container both inherit that target, so they use the same pinned Python image and shared runtime package-installation policy.

Before building targets, Docker validation confirms that every Python image reference in the Dockerfile uses the same tag and digest. This keeps the native wheel-builder aligned with the shared runtime when Dependabot updates the Python image.

`CI: Validate Docker Image` builds and reports the following values for the production target on each supported image platform and for the devcontainer target on Linux AMD64:

- Python version.
- `sqlite3` module version.
- Debian `libsqlite3-0` package version.

The workflow passes a unique APT refresh key to each build, which intentionally refreshes Debian packages instead of reusing an older cached upgrade layer. The reported versions are evidence of the resolved native runtime; they are not required to match across images built at different times.

Current jobs that intentionally remain on `ubuntu-latest` include:

- change-detection, label-sync, and website deployment workflows
- pure Python lint, lockfile freshness, and dependency-audit workflows
- frontend-only and companion-only validation workflows
- Docker build, smoke-test, and vulnerability-scan workflows, where the distro-sensitive logic runs inside the built image rather than on the host runner

When adding or changing a workflow, treat runner distro as part of the test contract whenever a job installs OS packages or validates native behavior.

## CI: Check Backend Lockfiles

`CI: Check Backend Lockfiles` protects the reviewed Python dependency workflow.

It runs `scripts/refresh-backend-lockfiles --check` on pushes, pull requests, and manual runs that touch backend requirement inputs, generated lockfiles, or the refresh script itself.

Use this as the fast failure signal when requirement files and generated lockfiles drift apart.

For the broader dependency-update workflow, use [Dependency Update Workflow](../../release-and-versioning/dependency-update-workflow/).

## Admin: Sync Labels

`Admin: Sync Labels` keeps repository labels aligned with `.github/labels.yml`.

It is intentionally conservative.

- Dependabot-related labels should stay declared in `.github/labels.yml`.
- The workflow uses `skip-delete: true`, so labels not declared there are left alone.

That keeps automation-owned labels deterministic without forcing the repository to delete every manually created label.

## Related Workflow Docs

Use the more specific pages for the workflows that have dedicated operational guidance:

- [Dependency Security and Dependabot](../../security/dependency-security-and-dependabot/)
- [Docker Release Overview](../../release-and-versioning/docker-release-overview/)
- [Companion Release Overview](../../release-and-versioning/companion-release-overview/)
- [Set Up Cloudflare Pages Publishing](../../../website-dev-guide/setup-and-operations/set-up-cloudflare-pages-publishing/)
