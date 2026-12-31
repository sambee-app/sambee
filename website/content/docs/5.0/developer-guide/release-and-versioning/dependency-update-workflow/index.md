+++
title = "Dependency Update Workflow"
+++

Use this page for routine dependency updates and dependency-related release preparation. Use [Product Versioning](../product-versioning/) when changing the Sambee version, and [Release Checklist](../release-checklist/) when preparing a complete product release.

## Dependency Update Rules

Routine install behavior and actual dependency changes are different workflows.

- use `npm ci` for routine installs in `frontend/` and `companion/`
- use the hashed backend lockfiles for routine Python installs
- do not hand-edit generated lockfile details when the repository already provides a regeneration workflow
- accept Dependabot updates to backend requirements and pip-compile lockfiles when CI validation passes

### Frontend Install Freshness

`./scripts/test` checks frontend dependency freshness before generating test
fixtures or running backend tests. It stops if the install stamp is missing or
doesn't match the current `frontend/package.json` and
`frontend/package-lock.json`. It doesn't install dependencies automatically or
require network access for the check.

The dev server tasks and `./scripts/dev-start` do install stale packages, also when
you change the branch while they're running. See
[Branch Changes](../../local-development-workflow/set-up-the-development-environment/#branch-changes).

`npm run dev` and `npm start` only run the check and stop if it fails. They don't
install packages because Playwright also uses `npm run dev`, and an install would
replace the packages of the running tests.

To restore the frontend environment manually, run this from the repository root:

```bash
cd frontend && npm ci
```

The install lifecycle clears any previous stamp before setup and writes a SHA-256
hash to `frontend/node_modules/.dependencies.sha256` only after the existing
postinstall setup succeeds. The stamp is local to the installed environment and
isn't committed. If your stamp predates this change to the hash, run `npm ci`
once before running the test suite or `npm run dev`. Installations using `--ignore-scripts`
won't create the stamp.

To check the environment separately, run:

```bash
cd frontend && npm run check:dependencies
```

The hash covers the JSON contents of both files except for the app's own version.
A release bump alone doesn't require a fresh install. Changes to dependency
versions still invalidate the stamp. The check doesn't detect damage to installed
packages. If a package is missing despite a matching stamp, run `npm ci` again.

### Biome Version Alignment

`npm run lint` in `frontend/` and `companion/` checks the Biome version before
linting source files. Neither project checks the frontend install stamp for lint.
Each check requires an exact `@biomejs/biome` pin that
matches the lockfile and installed package. Both checks also require matching
pins and lockfile versions in both projects, and matching schemas in the
repository-root, frontend, and companion configurations. They don't require the
other project's installed dependencies.

To run the checks separately from the repository root:

```bash
npm --prefix frontend run check:biome
npm --prefix companion run check:biome
```

Keep both projects on the same Biome version because they share configuration.
Dependabot doesn't update `@biomejs/biome` in either project. Separate npm updates
can change a package version without migrating shared configurations. Update
Biome manually, including security fixes, through this procedure:

1. Set the same exact Biome version in both projects with

	```bash
	npm --prefix frontend install --save-dev --save-exact @biomejs/biome@<version>
	npm --prefix companion install --save-dev --save-exact @biomejs/biome@<version>
	```

1. From the repository root, run the installed frontend binary:

	```bash
	frontend/node_modules/.bin/biome migrate --write
	```

1. Review migration requirements for `frontend/biome.json` and
	`companion/biome.json`. Apply required setting changes and update their
	schemas to the same version. Biome migrates the root configuration but
	doesn't rewrite these non-root configurations. An explicit non-root
	`--config-path` is rejected.
1. Run both `check:biome` commands above and both projects' `npm run lint`.
1. Include both package manifests, both lockfiles, and all three configurations
	in the same change.

If only the installed version is stale, run `npm ci` in the affected project.
If committed pins, locks, or schemas differ, repair them through the coordinated
procedure; `npm ci` cannot fix that mismatch. The checks don't install
dependencies or change configuration files. Dependency security audits still
apply to manually maintained Biome versions.

### Backend Dependency Updates

For routine Dependabot backend dependency-update pull requests:

- review the direct requirement and generated lockfile changes
- do not rerun the backend lockfile refresh script only to satisfy CI
- validate with backend tests and type checking

CI verifies that direct source pins match both generated lockfiles. It also
runs pip with `--dry-run --ignore-installed --require-hashes` for each lockfile.
This checks transitive compatibility and hashes without using installed packages
or changing committed versions. The backend test image and production Docker
image validate actual hash-enforced installations.

Dependabot doesn't update `pydantic`, `pydantic-core`, or `pydantic-settings`.
Update this package family manually. Pydantic requires an exact core version;
the previous core-only ignore rule still allowed Pydantic updates to leave an
incompatible core pin in both lockfiles. Grouping packages alone doesn't ensure
that generated locks contain compatible transitive versions.

For a Pydantic update or a broken dependency-update pull request:

1. Review and update the direct pins in `backend/requirements.txt` as needed.
1. Run `scripts/refresh-backend-lockfiles --keep-existing` from the repository root.
1. Review both generated locks. The resolver keeps existing versions where
	compatible and changes dependencies required by the source pins.
1. Run backend tests and type checking before merging. Don't force a core pin or
	edit its hashes manually.

Security findings for this package family need a manual update through the same
procedure. The ignore rules don't replace dependency security audits.

For manual backend dependency changes or an intentional full transitive refresh:

- update `requirements.txt` and `requirements-dev.txt` first
- regenerate `requirements.lock.txt` and `requirements-dev.lock.txt` through `scripts/refresh-backend-lockfiles`
- treat resolver conflicts as real compatibility constraints instead of forcing transitive pins by hand
- avoid hand-editing lockfile hashes except as a last resort

Use `scripts/refresh-backend-lockfiles --check` when you deliberately want to
compare the committed locks with a new clean dependency resolution. It is an
optional maintenance check, not a required step for routine Dependabot pull
requests. Add `--keep-existing` to check resolution while keeping compatible
committed versions. This command compares generated file content; it isn't a
replacement for the CI pip resolution checks.

### Companion Tauri Updates

`Maintenance: Update Companion Tauri` checks for new Tauri versions each Monday. To check at another time, run the workflow manually. If it finds new versions, it opens the issue **Companion: Tauri update ready**.

To apply the update:

1. Check the version list in the issue and the Tauri release notes.
1. Select **Open the pull request** in the issue, then create the pull request. CI starts by itself, and the merge closes the issue.
1. If the new versions need code changes, add commits to the `automation/companion-tauri` branch.
1. Merge after CI passes, including `Verify Companion Build`.

The workflow only resolves versions; it doesn't compile the Companion. If a local build changes files in `companion/src-tauri/gen/schemas/`, commit them to the same branch.

#### How the Branch Is Refreshed

Until you merge, each run updates the branch if newer versions are available or if the branch conflicts with `main`. To repair a conflict immediately, run the workflow manually. If the pull request is already open, select **Approve workflows to run** after a refresh, because GitHub doesn't start CI by itself for changes that a workflow pushes.

The workflow never overwrites your commits. As soon as the branch contains one, the workflow stops refreshing it and shows a warning in its run. This includes the merge commit that GitHub's **Update branch** button creates, so use that button only when you're ready to merge. To get newer versions after that, merge the pull request or delete the branch, then run the workflow again.

#### Update Tauri Locally

To make the same update locally, run this from the repository root:

```bash
python3 scripts/update_companion_tauri.py
```

The script updates the npm packages and crates, moves exact pins such as `tauri-plugin-dialog`, and checks version alignment. It stays within the current major version. Upgrade to a new Tauri major version manually.

If the workflow or the script reports that versions don't align, one side of a Tauri release is probably not published yet. Try again later.

### Container Build Pip

`backend/build-tools/requirements.txt` pins the build-time pip version and its
wheel SHA-256 hash. Keep this file separate from the application lockfiles.
Dependabot checks this directory each week and can update the version and hashes
in one pull request. Don't copy the pin or download checksum into the Dockerfile.

Before Python dependency downloads, `scripts/bootstrap-build-pip.py` fetches the
pinned wheel through Python's standard-library HTTPS client and the system CA
store. It checks the wheel against the committed hashes, then runs that wheel
directly to install pip offline. The old pip isn't used for the download or
upgrade. The shared runtime, native `pyvips` wheel builder, and backend-test
virtual environment all use this bootstrap step.

The production target installs the application dependencies, runs `pip check`,
then uninstalls pip and removes Python's separate `ensurepip` bootstrap copy.
The test, beta, and stable channels use this same production image. They can't
install packages with pip at runtime; change the dependency inputs and rebuild
the image instead. Development and backend-test targets keep pip.

The upgrade and cleanup steps are cached before application source is copied.
Uncached builds need a pip download, but application-only builds can reuse the
dependency layer. Files from the base image can remain in older image layers,
even after they're removed from the final filesystem.

For build-pip updates:

- Run `backend/.venv/bin/python -m pytest backend/tests/test_bootstrap_build_pip_script.py`.
- Validate startup and the absence of pip, its launchers and metadata, and `ensurepip` in both production image architectures.
- Run the container vulnerability scan. A pip release can still include vulnerable bundled libraries; a version update alone doesn't prove that all findings are fixed.

### High-Risk Dependency Areas

Some ecosystems are intentionally treated as coordinated manual changes rather than casual bumps.

- high-risk frontend packages such as React, Vite, TypeScript, and MUI
- major Companion upgrades, including a new Tauri major version
- backend packages with higher behavioral risk such as `smbprotocol` and `pyvips`

Additional contributor rules in those areas:

- keep companion Tauri JavaScript packages and Rust crates on matching major.minor versions
- validate companion Tauri alignment with `scripts/check_tauri_version_alignment.py` when those dependencies move
- review Dependabot proposals for the shared Python runtime base as container-runtime changes
- confirm Docker target validation reports the expected Python and SQLite versions before merging a Python runtime update
- expect Debian packages to refresh during cache-busted image builds; do not hand-pin individual APT packages unless reproducibility requirements change
- prefer committed scripts and lockfiles over one-off installers or floating `npx` downloads

## Dependency Security Audits

The Companion Rust audit checks the locked build graph across all targets and
features before it ignores the `chrono` unmaintained advisory
([RUSTSEC-2026-0543](https://rustsec.org/advisories/RUSTSEC-2026-0543.html)).
`serde_with` lists `chrono` as an optional dependency in the lockfile, but
Companion does not build it. The check fails if `chrono` becomes active.
Remove the exception when `chrono` no longer appears in the lockfile.

The audit workflow and Dependabot configuration now live in the Developer Guide security section.

Use [Dependency Security and Dependabot](../../security/dependency-security-and-dependabot/) for:

- Dependabot grouping and ignore rules
- scheduled dependency audit coverage

Use [Container Image Security and Artifact Integrity](../../security/container-image-security-and-artifact-integrity/) for:

- container-image vulnerability scanning
- Trivy suppression policy
- image signing, SBOM, and provenance controls

Keep this page focused on dependency inputs, generated lockfiles, and dependency-specific validation.

## Validation Expectations

At minimum, run the checks for the subsystem whose release-sensitive files changed.

Common examples:

```bash
cd backend && pytest -v
cd backend && mypy app
cd frontend && npm run typecheck && npm run lint
cd companion && npx tsc --noEmit && npm run lint
```

Choose the relevant subset based on the dependencies that changed.
