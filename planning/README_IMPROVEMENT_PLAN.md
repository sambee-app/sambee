# README Improvement Plan

## Purpose

This document analyzes the current [README.md](../README.md) and proposes a new structure and complete draft to improve conversion on GitHub.

For a self-hosted open-source workspace like Sambee, README conversion means turning first-time repository visitors into:

- **Evaluators** who run the Docker container on a live SMB share in under 5 minutes.
- **Decision-makers** (IT admins and team leads) who recognize their use case, confirm security and governance fit, and click through to the website or documentation.
- **Community members** who star, watch, or bookmark the repository after seeing clear product proof.

The proposal takes its positioning, proof points, and visual assets directly from the website homepage ([homepage.yaml](../website/data/homepage.yaml)) and the use-cases page ([use_cases.yaml](../website/data/use_cases.yaml)).

---

## Analysis of the Current State

The current [README.md](../README.md) is 81 lines of plain text. Compared with the website, it has seven major conversion gaps:

### 1. No Visual Proof Above or Below the Fold
- The README has no logo, no badges, and no screenshots.
- GitHub visitors judge a browser workspace in seconds. A text-only README hides Sambee's UI quality, dual-pane layout, tabs, `Ctrl+K` quick navigation, and combined SMB + local-drive switcher.
- The repository already tracks high-contrast light and dark UI screenshots ([sambee-screenshot.png](../website/assets/images/home/sambee-screenshot.png), [sambee-screenshot-dark.png](../website/assets/images/home/sambee-screenshot-dark.png)), the Companion app-picker screenshot ([companion-screenshot.png](../website/assets/images/home/companion-screenshot.png)), and the brand icon ([icon.svg](../images/icon/icon.svg)).

### 2. No Copy-Pasteable Quick Start
- The current README mentions Docker in one sentence near the bottom (`Free & Open Source`) with no `docker-compose.yml`, no image name (`ghcr.io/sambee-app/sambee:stable`), and no first-login command.
- Both the homepage hero (`Deploy with Docker`) and the use-cases page (`Run a 5-Minute Pilot`) treat immediate Docker deployment as the primary call to action.

### 3. Weak Call-to-Action Hierarchy
- The top of the README has one vague link (`See the website for details.`).
- High-intent links are missing: **Quick Start**, **Use Cases**, **Deploy with Docker**, **Supported File Formats**, **What's New**, and **Releases**.

### 4. Core Differentiators and Objection-Busters Are Missing
- The opening paragraph describes what Sambee is, but omits the strongest website hooks:
  - **Zero migration, zero syncing, zero proprietary database, zero cloud relay.**
  - **No open-core paywall and no SSO tax**: OIDC single sign-on, IdP group-to-role mapping, Kerberos, and SMB3 encryption are included in the free MIT release.
  - **Supply-chain trust**: single Docker container, Cosign signatures, and published SBOMs.

### 5. Major v3.x and v4.0 Features Are Absent
The current README reads like an early-release outline and omits capabilities that differentiate Sambee from generic web file browsers:
- **Identity & security**: OIDC SSO (Keycloak, Authentik, Authelia, Microsoft Entra ID, OneLogin), IdP group-to-role mapping, optional passwordless OIDC-only sign-in, Kerberos, SMB2/SMB3 signing and encryption.
- **Navigation & productivity**: persistent tabs, dual-pane mode, `Ctrl+K` quick jump, `/` live search, keyboard-first controls, and reliable >4 GiB streaming copy/move between SMB shares and local drives.
- **Format coverage**: on-the-fly conversion for `HEIC`, `JXL`, `AVIF`, `WEBP`, `PSD`, `AI`, `EPS`, `TIFF`; full-text PDF search; virtual ZIP browsing (inspect and preview files inside ZIP archives without extracting).
- **Automatic Background Sync (v4.0)**: native desktop edits sync back to the SMB share automatically with file locking and conflict handling.
- **Zero-install mobile access**: phone and tablet browser access with touch controls and native OS sharing—no mobile app or MDM rollout.
- **Localization & themes**: 12 UI languages and light/dark/custom themes.

### 6. Fragmented Structure Does Not Guide Visitors
- Headings break into short 1–2 sentence `###` subsections (`Browser-Based File Manager` -> `Works on PCs, Phones, and Tablets` -> `Supports SMB Shares and Local Drives`).
- Visitors cannot quickly scan by persona (self-hoster / NAS user vs. IT admin / organization) or scan supported file formats in a table.

### 7. Missing Expectation-Setting Details
- The README mentions Sambee Companion without stating that it is **optional** for browser-only SMB access, requires **HTTPS** (or `http://localhost`), and currently supports **Windows 11 (x64)**.
- It does not explain clearly how SMB permissions work on shared vs. private connections. Honest boundaries build technical trust and prevent avoidable support issues.

---

## Cues Taken From the Website

| Website Source | Website Element | GitHub README Adaptation |
| --- | --- | --- |
| [homepage.yaml](../website/data/homepage.yaml) `hero` | "SMB and local files, in your browser" + "no migration, syncing, or cloud required" + `Deploy with Docker` CTA | Centered hero header with icon, headline, objection-busting subtitle, compact badge strip, and action link bar (`Quick Start`, `Website`, `Use Cases`, `Docs`, `What's New`). |
| [homepage.yaml](../website/data/homepage.yaml) `ui_screenshot` | Light and dark UI screenshots | GitHub-native `<picture>` block that shows `sambee-screenshot-dark.png` in dark mode and `sambee-screenshot.png` in light mode automatically. |
| [homepage.yaml](../website/data/homepage.yaml) `problem_value` + [use_cases.yaml](../website/data/use_cases.yaml) `drivers` | 3 value pillars (existing storage, browser + mobile + desktop apps, SSO & sovereignty) | 3-pillar **Why Sambee** summary right below the screenshot. |
| [use_cases.yaml](../website/data/use_cases.yaml) `use_cases` | 4 organizational and practical scenarios | **Use Cases** section with 4 concise blocks linking directly to `sambee.net/use-cases/#...` anchors. |
| [use_cases.yaml](../website/data/use_cases.yaml) `test_drive` | 5-minute pilot `docker-compose.yml` + safety assurances | **Quick Start (5-Minute Docker Pilot)** section with copy-pasteable Compose file, `./data` setup, initial password command, and read-only test tip. |
| [homepage.yaml](../website/data/homepage.yaml) `features` + `preview_support` | Feature groups + 6 format categories | Scannable **Features at a Glance** list + 6-row **Viewers & Editors** format table linking to `supported-file-formats`. |
| [homepage.yaml](../website/data/homepage.yaml) `companion` | Optional desktop bridge + screenshot + deployment note | Dedicated **Sambee Companion** section with compact `companion-screenshot.png`, Background Sync summary, and explicit Windows 11 x64 + HTTPS note. |
| [use_cases.yaml](../website/data/use_cases.yaml) `data-sovereignty` + `faq` | OIDC SSO, Kerberos, SMB3, Cosign/SBOM, honest permission boundaries | **Security, Identity & Governance** section that reassures IT evaluators without overclaiming per-user AD/NTFS impersonation. |

---

## Proposed README Conversion Funnel

The proposed README moves a visitor through five clear stages:

1. **Instant clarity & visual proof (Top 1.5 screens)** — Logo, headline, value proposition, restrained badges, navigation links, and theme-aware UI screenshot.
2. **Self-qualification (Why Sambee + Use Cases)** — Visitors immediately see if Sambee matches their situation (NAS modernization, mobile access, browser workstyle, or digital sovereignty).
3. **Low-friction action (Quick Start)** — Copy-pasteable single-container Docker Compose pilot before the long feature details, so ready visitors can deploy immediately.
4. **Technical verification (Features, Format Table, Companion, Security & Governance)** — Scannable answers to the top technical questions (supported formats, native editing, OIDC, SMB permissions, supply-chain security).
5. **Next steps & project hygiene (Documentation, Comparisons, Issues, Contributing, License, Trademark)** — Preserves all existing community and legal notices while adding clear documentation entry points.

### Messaging Guardrails (Aligned With Website Plans)
- **Be exact about SMB permissions**: State that shared SMB connections use one configured SMB account with Sambee roles/read-only controls, while users can add private connections with their own SMB credentials, and the SMB server enforces NTFS/POSIX permissions for the connection's SMB account. Do not imply automatic per-user AD/NTFS impersonation from OIDC sign-in on a shared connection.
- **State Companion limits honestly**: Browser access works on desktop and mobile with no client install; Sambee Companion is optional and currently supports Windows 11 (x64) over HTTPS (or `http://localhost`).
- **Keep tone calm and factual**: Use ASD-STE100 and avoid hype or superlatives.

---

## Complete Proposed `README.md` Draft

```markdown
<p align="center">
  <a href="https://sambee.net/">
    <img src="images/icon/icon.svg" alt="Sambee logo" width="64" height="64">
  </a>
</p>

<h1 align="center">Sambee</h1>

<p align="center">
  <strong>SMB and local files, in your browser.</strong><br>
  Turn existing SMB shares, NAS systems, and local drives into a modern, self-hosted workspace—no migration, syncing, cloud relay, or open-core paywalls.
</p>

<p align="center">
  <a href="https://github.com/sambee-app/sambee/releases/latest"><img src="https://img.shields.io/github/v/release/sambee-app/sambee?label=release" alt="Latest release"></a>
  <a href="https://github.com/sambee-app/sambee/pkgs/container/sambee"><img src="https://img.shields.io/badge/docker-ghcr.io-2496ED?logo=docker&logoColor=white" alt="Docker image on GHCR"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green" alt="MIT License"></a>
</p>

<p align="center">
  <a href="#quick-start-5-minute-docker-pilot"><strong>Quick Start</strong></a> ·
  <a href="https://sambee.net/">Website</a> ·
  <a href="https://sambee.net/use-cases/">Use Cases</a> ·
  <a href="https://sambee.net/docs/">Documentation</a> ·
  <a href="https://sambee.net/docs/release-info/news-and-changes/whats-new/">What's New</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="website/assets/images/home/sambee-screenshot-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="website/assets/images/home/sambee-screenshot.png">
    <img src="website/assets/images/home/sambee-screenshot.png" alt="Sambee browser workspace showing dual-pane browsing, tabs, Quick Navigation (Ctrl+K), SMB shares, and local drives">
  </picture>
</p>

## Why Sambee

- **Use the storage you already have.** Connect directly to Windows file servers, NAS devices, Samba shares (SMB2/SMB3), and local drives. No file import, sync database, or proprietary storage format.
- **Browser speed, mobile reach, desktop power.** Browse and preview files from PCs, phones, and tablets without installing a mobile app. Open files in installed desktop apps (Word, Excel, Photoshop, LibreOffice) with automatic Background Sync.
- **Full digital sovereignty under MIT.** Run one Docker container inside your own network. OIDC single sign-on, identity-provider role mapping, Kerberos, and SMB3 encryption are included with zero paid tiers.

## Use Cases

- **[Modernize existing storage](https://sambee.net/use-cases/#existing-storage)** — Put a fast web workspace on Windows file servers, NAS devices, and Samba shares without migrating files or rebuilding folder structures.
- **[Mobile access to NAS & file shares](https://sambee.net/use-cases/#mobile-access)** — Preview `HEIC`, `PSD`, `TIFF`, `AVIF`, `JXL`, PDFs, and ZIP archives from iOS and Android browsers with zero mobile app or MDM rollout.
- **[Browser-based workstyle](https://sambee.net/use-cases/#browser-workstyle)** — Replace traditional file managers with persistent tabs, dual-pane mode, `Ctrl+K` quick jump, inline Markdown/code editors, and `Ctrl+Enter` native desktop handoff.
- **[Stay in control of your data](https://sambee.net/use-cases/#data-sovereignty)** — Keep all files on-premises with OIDC SSO, Kerberos, SMB3 encryption, Cosign-signed container images, and published SBOMs.

## Quick Start (5-Minute Docker Pilot)

You can evaluate Sambee on an existing SMB share without changing files or permissions. Start with read-only SMB credentials if you want to test navigation and viewers safely first.

1. Create a deployment directory and persistent data folder owned by UID/GID `1000`:

   ```bash
   mkdir -p sambee/data
   cd sambee
   chown -R 1000:1000 ./data
   ```

2. Create `docker-compose.yml` (see also [docker-compose.example.yml](docker-compose.example.yml)):

   ```yaml
   services:
     sambee:
       image: ghcr.io/sambee-app/sambee:stable
       restart: unless-stopped
       volumes:
         - ./data:/app/data
       ports:
         - 8000:8000
   ```

3. Start Sambee and read the generated first-time `admin` password from the logs:

   ```bash
   docker compose up -d
   docker compose logs sambee --tail 100 | grep -A 5 "FIRST-TIME SETUP"
   ```

4. Open `http://localhost:8000` and sign in as `admin`.

For production use and Companion pairing, place Sambee behind an HTTPS reverse proxy. See the full [Deploy Sambee with Docker](https://sambee.net/docs/admin-guide/installation-and-deployment/deploy-sambee-with-docker/) and [Reverse Proxy](https://sambee.net/docs/admin-guide/network-and-reverse-proxy/put-sambee-behind-a-reverse-proxy/) guides.

## Features at a Glance

- **Fast navigation & search:** Single-pane and dual-pane layouts, persistent tabs, keyboard-first controls, instant folder/file jump (`Ctrl+K`), and live search (`/`) across shares and ZIP archives.
- **Everyday & large-file operations:** Rename, delete, upload, download, and reliable streaming copy/move for files larger than 4 GiB between SMB shares and local drives.
- **Virtual ZIP archives:** Browse inside ZIP files like regular folders and preview individual files without extracting the archive first.
- **Rich in-browser editing:** Rendered Markdown viewer with WYSIWYG table editing and clean PDF printing, plus a CodeMirror text and code editor with syntax highlighting and search & replace.
- **Mobile-ready UX:** Touch navigation, multi-file selection, on-the-fly conversion of heavy formats, and native OS share-sheet integration.
- **Customizable & localized:** Light, dark, and custom themes, plus UI translations in 12 languages and built-in System Health monitoring.

### Viewers & Editors

Sambee previews and edits a wide range of formats directly in the browser, converting non-web formats on demand:

| Category | Formats | Capabilities |
| --- | --- | --- |
| Classic images | `JPG`, `PNG`, `GIF`, `SVG`, `BMP`, `ICO` | Fast keyboard and touch swiping |
| Modern images | `HEIC`, `JXL`, `AVIF`, `WEBP` | On-the-fly browser conversion |
| Professional graphics | `PSD`, `AI`, `EPS`, `TIFF` | In-browser preview without desktop software |
| Documents | `PDF`, `MD` | Full-text PDF search; rendered Markdown + WYSIWYG table editing |
| Config & code | `YAML`, `JSON`, `TOML`, `INI`, `XML`, `JS/TS`, `HTML`, `CSS`, `PY`, `SH`, and more | CodeMirror editor with syntax highlighting |
| Archives | `ZIP` | Virtual folder browsing, inline preview, create & extract |

See the full [Supported File Formats](https://sambee.net/docs/user-guide/reference/supported-file-formats/) reference.

## Sambee Companion (Optional Desktop Extension)

Browser-only SMB access requires no client software. Install **Sambee Companion** on your desktop when you want to:

- Browse **local drives** side by side with SMB shares.
- Open any file in its **installed desktop app** (`Ctrl+Enter` for Word, Excel, Photoshop, LibreOffice, CAD tools, and more) with **automatic Background Sync** back to the original SMB share, file locking, and conflict handling.

<p align="center">
  <img src="website/assets/images/home/companion-screenshot.png" alt="Sambee Companion application picker showing Excel, LibreOffice Calc, and Visual Studio Code for an .xlsx file" width="420">
</p>

> **Platform note:** Sambee Companion is optional and currently supports **Windows 11 (x64)**. Pairing requires HTTPS (or `http://localhost` for local testing). See [Install and Pair the Companion App](https://sambee.net/docs/user-guide/use-local-drives-and-desktop-apps/install-and-pair-the-companion-app/).

## Security, Identity & Governance

- **Enterprise authentication included:** Connect OIDC identity providers (including Keycloak, Authentik, Authelia, Microsoft Entra ID, and OneLogin), map IdP groups to Administrator, Editor, or Viewer roles, and transition to passwordless OIDC-only sign-in when ready.
- **Honest SMB permission model:** Administrators can define shared SMB connections (using a configured SMB account with Sambee role and read-only controls), and users can add private connections with their own SMB credentials. The SMB server always enforces Windows NTFS or Linux/POSIX permissions for the connection's SMB account.
- **Protocol & session security:** Supports Kerberos authentication, SMB signing, SMB3 encryption, and revocable server-side sessions.
- **Auditable supply chain:** Single Docker container, MIT open-source license, Cosign-signed container releases, and published SBOMs—no external cloud relay or telemetry.

See the [Architecture Overview](https://sambee.net/docs/admin-guide/overview-and-planning/architecture-overview/) and [Authentication Overview](https://sambee.net/docs/admin-guide/authentication/authentication-overview/).

## Documentation

- [User guide](https://sambee.net/docs/user-guide/) — browsing, viewers, Markdown/code editing, and Sambee Companion
- [Admin guide](https://sambee.net/docs/admin-guide/) — Docker deployment, reverse proxy, OIDC SSO, SMB settings, and operations
- [Developer guide](https://sambee.net/docs/developer-guide/) — architecture, local setup, testing, and release workflows
- [System requirements](https://sambee.net/docs/release-info/system-requirements/requirements/) & [What's new](https://sambee.net/docs/release-info/news-and-changes/whats-new/)

Evaluating alternatives? See how Sambee compares as a [Filestash alternative](https://sambee.net/filestash-alternative/) or [MyWorkDrive alternative](https://sambee.net/myworkdrive-alternative/).

## Reporting Issues

Use the GitHub issue forms for bug reports and feature requests.

- Search for an existing issue first.
- Include logs and environment details for Companion, SMB, deployment, or browser-specific problems.
- Check the troubleshooting and support reference docs before filing environment-specific bugs.

## Contributing

Contributions are welcome. Read the [contribution guidelines](CONTRIBUTING.md) for the development, validation, documentation, and pull-request workflow. All project participation is subject to the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

[MIT](LICENSE)

## Trademark Notice

Sambee and the Sambee logo are trademarks of Helge Klein and are not licensed under the MIT License. See [TRADEMARKS.md](TRADEMARKS.md).
```

> **Link note:** If Option 4, Level A below is applied, update the three links above to `.github/CONTRIBUTING.md`, `.github/CODE_OF_CONDUCT.md`, and `.github/TRADEMARKS.md`.

---

## Reducing Above-the-Fold File-Table Height (Option 4, Level A)

GitHub always renders the repository file table above `README.md` on `https://github.com/sambee-app/sambee`. There is no setting to hide or move it.

Today, the repository root contains **35 tracked entries** (~1,350–1,400 px, or 1.5–2 desktop screen heights) before `README.md` appears.

### Complementary Zero-Risk GitHub Levers
Before moving files, apply three zero-risk improvements:
- **Use `#readme` on controlled outbound links:** Link to `https://github.com/sambee-app/sambee#readme` from announcements, social posts, and non-developer channels (or send non-developers to `https://sambee.net/` first).
- **Add an organization profile (`sambee-app/.github`):** Publish an evergreen front-door `profile/README.md` so `https://github.com/sambee-app` opens directly on a visual overview and project directory with no file table above it (see the dedicated section below).
- **Tune the GitHub About sidebar:** Keep a sharp 1-sentence description, the `https://sambee.net` website link, clean discovery topics, and visible **Releases** and **Packages** boxes next to the top of the file table.

### Option 4, Level A: Root-Directory Cleanup Plan

Level A removes **11–12 non-essential engineering, policy, and metadata entries** from the repository root while keeping all core monorepo folders (`backend/`, `companion/`, `frontend/`, `images/`, `localization/`, `scripts/`, `shared/`, `website/`), Docker entry points (`Dockerfile`, `.dockerignore`, `docker-compose.example.yml`, `config.example.toml`), and required root files (`README.md`, `LICENSE`, `VERSION`, `AGENTS.md`, `biome.json`, `.devcontainer/`, `.editorconfig`, `.gitattributes`, `.github/`, `.gitignore`, `.vscode/`) untouched.

This reduces the root file table from **35 entries to 23 entries** (or **24 entries** if `documentation_planning/` stays at the root), removing roughly **420–456 px** (~31–34%) of vertical clutter.

| Current Root Path | Proposed Target Path | Verified Impacted Files & Notes | Risk / Effort |
| --- | --- | --- | --- |
| `CODE_OF_CONDUCT.md` | `.github/CODE_OF_CONDUCT.md` | GitHub detects `.github/CODE_OF_CONDUCT.md` automatically. Update links in `README.md`, `CONTRIBUTING.md`, and `.dockerignore`. | Very low |
| `CONTRIBUTING.md` | `.github/CONTRIBUTING.md` | GitHub detects `.github/CONTRIBUTING.md` automatically. Update links in `README.md`, `.github/ISSUE_TEMPLATE/config.yml`, and `.dockerignore`. | Very low |
| `TRADEMARKS.md` | `.github/TRADEMARKS.md` | Update link in `README.md` and `.dockerignore`. Keep `LICENSE` at root for clear license detection. | Very low |
| `TODO.md` | `documentation_planning/TODO.md` (or `.github/planning/TODO.md`) | No code or workflow references. | Very low |
| `documentation_planning/` *(optional)* | `.github/planning/` *(or keep at root)* | Optional. Moving it saves 1 more root row, but changes the established planning-folder convention (`documentation_planning/`). | Very low (convention change) |
| `tools/` (`tools/trivy/Dockerfile`) | `.github/trivy/Dockerfile` | `tools/` currently contains only `trivy/Dockerfile`. Update `.github/scripts/resolve_trivy_image.sh`, `.github/dependabot.yml`, and active developer security docs. | Low |
| `.trivyignore.yaml` | `.github/trivy/.trivyignore.yaml` | Co-locate with the Trivy Dockerfile. Update `.github/workflows/docker-image-security-scan.yml`, `.github/workflows/docker-image-preview-publish.yml`, and active security docs. | Low |
| `imagemagick-policy.xml` | `backend/imagemagick-policy.xml` | Update `COPY` path in `Dockerfile` and active image-conversion developer docs. | Low |
| `.githooks/` | `scripts/githooks/` | Update `scripts/setup-git-hooks`, `.devcontainer/post-create`, and active local-development setup docs (`core.hooksPath`). Also add a `core.hooksPath` auto-migration guard in `.devcontainer/post-start` so existing devcontainers switch from `.githooks` to `scripts/githooks` automatically on next start. | Low |
| `website-meta/` (`docs-reports/`) | `website/meta/` | Update `website/scripts/docs_editor/report.py`, `website/tests/test_docs_report.py`, `scripts/update-docs-derived-artifacts.py`, `scripts/ci_change_detector.py`, and active website-dev-guide docs. Confirm Hugo ignores `website/meta/` cleanly. | Low–Medium |
| `archive-contract/` | `shared/archive-contract/` | Aligns with existing contracts in `shared/` (`cross-backend-transfer`, `directory-index`, `filesystem-search`). Update `Dockerfile`, `.gitattributes`, `scripts/ci_change_detector.py`, `scripts/check-archive-v2-cutover`, Companion Rust files (`handlers.rs`, `archive.rs`, `archive_sessions.rs`), and backend archive tests (~11 test files). | Medium |
| `archive_testdata/` | `shared/archive_testdata/` | Co-locate with `shared/archive-contract/`. Update `generate_v2.py` and the referencing backend/Companion archive test paths. | Medium |

### Phased Rollout for Level A
Keep the README upgrade and path refactors in separate, independently verifiable steps:

1. **Step 1 — README rewrite only:** Ship the improved `README.md` immediately with zero path-change risk.
2. **Step 2 — Low-risk root cleanup (9 entries):** Move `CODE_OF_CONDUCT.md`, `CONTRIBUTING.md`, `TRADEMARKS.md`, `TODO.md`, `tools/trivy/`, `.trivyignore.yaml`, `imagemagick-policy.xml`, `.githooks/` (and optionally `documentation_planning/`), plus update `README.md` links, `Dockerfile`, Trivy workflows, and `scripts/setup-git-hooks`.
3. **Step 3 — Moderate-risk contract/report moves (3 entries):** Move `website-meta/` into `website/meta/` and move `archive-contract/` + `archive_testdata/` into `shared/`, then run full backend, Companion, website, and Docker validation.
4. **Documentation updates:** Update `repository-tour` and affected developer-guide pages only in the active docs version (following the `docs-update` workflow). Do not modify archived historical docs versions (`0.7`–`3.0`).

---

## GitHub Organization Profile (`sambee-app/.github`)

The `sambee-app` GitHub organization currently contains two public repositories (`sambee-app/sambee` and `sambee-app/sambee-companion`) and no `.github` profile repository.

To avoid duplicating `README.md` and creating parallel maintenance work, each public surface gets a distinct job:

| Surface | Primary Visitor | Primary Job | Maintenance Cadence |
| --- | --- | --- | --- |
| **`sambee.net`** | Non-developers, IT leaders, evaluators | Full product story, use cases, interactive diagrams, comparisons, versioned docs | Updated with marketing & docs |
| **`github.com/sambee-app`** (Org Profile) | Visitors landing on the org (no file table above the fold) | **20-second front door & router:** what Sambee stands for, one visual proof, and clear links to the right repo, package, or website page | **Evergreen** (rarely needs edits) |
| **`github.com/sambee-app/sambee`** (`README.md`) | Self-hosters, sysadmins, developers | **Hands-on evaluation & setup:** Docker Compose Quick Start, feature & format tables, Companion details, SMB permission model, contributing | Updated as major features ship |

### Design Rules for the Organization Profile
- **Keep it short (~45–55 lines) and evergreen:** Omit `docker-compose.yml`, format matrices, long feature lists, version numbers, and language counts.
- **Show the product immediately:** Use the theme-aware `<picture>` screenshot above the fold with zero file table in the way.
- **State project principles, not feature bullets:** Focus on storage ownership, full MIT open source with no SSO tax, and verifiable self-hosted supply chain.
- **Clarify the two-repository ecosystem:** Explain cleanly how `sambee-app/sambee`, `sambee-app/sambee-companion`, `ghcr.io/sambee-app/sambee`, and `sambee.net` fit together.

### Proposed Draft (`sambee-app/.github/profile/README.md`)

```markdown
<p align="center">
  <a href="https://sambee.net/">
    <img src="https://raw.githubusercontent.com/sambee-app/sambee/main/images/icon/icon.svg" alt="Sambee logo" width="64" height="64">
  </a>
</p>

<h1 align="center">Sambee</h1>

<p align="center">
  <strong>Turn existing SMB shares and local drives into a modern, self-hosted browser workspace.</strong><br>
  Free and open-source software built for organizations and individuals who want to keep control of their storage.
</p>

<p align="center">
  <a href="https://sambee.net/"><strong>Website</strong></a> ·
  <a href="https://sambee.net/use-cases/">Use Cases</a> ·
  <a href="https://sambee.net/docs/admin-guide/installation-and-deployment/deploy-sambee-with-docker/">Deploy with Docker</a> ·
  <a href="https://sambee.net/docs/">Documentation</a> ·
  <a href="https://github.com/sambee-app/sambee#readme">Main Repository</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://media.githubusercontent.com/media/sambee-app/sambee/main/website/assets/images/home/sambee-screenshot-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://media.githubusercontent.com/media/sambee-app/sambee/main/website/assets/images/home/sambee-screenshot.png">
    <img src="https://media.githubusercontent.com/media/sambee-app/sambee/main/website/assets/images/home/sambee-screenshot.png" alt="Sambee browser workspace showing SMB shares and local drives side by side">
  </picture>
</p>

## What We Build Around

- **Keep the storage you already run.** Sambee connects directly to live SMB2/SMB3 shares and local drives—no data migration, sync database, or external cloud relay.
- **Full open source, zero open-core paywalls.** Every capability—including OIDC single sign-on, Kerberos, SMB3 encryption, and native desktop app integration—ships in one MIT-licensed release.
- **Built for verification and control.** Single Docker container, Cosign-signed releases, published SBOMs, and no telemetry.

## Start Here

| If you want to… | Go to |
| --- | --- |
| Evaluate Sambee for your organization or NAS | [sambee.net](https://sambee.net/) · [Use Cases](https://sambee.net/use-cases/) |
| Run Sambee with Docker, inspect code, or open an issue | [sambee-app/sambee](https://github.com/sambee-app/sambee#readme) · [Container Image (GHCR)](https://github.com/sambee-app/sambee/pkgs/container/sambee) |
| Download the optional desktop app for local drives & native editing | [sambee-app/sambee-companion](https://github.com/sambee-app/sambee-companion/releases) |
| Read User, Admin, or Developer documentation | [sambee.net/docs](https://sambee.net/docs/) |
```

### Setup Steps for the Required Public Repository (`sambee-app/.github`)
1. Open `https://github.com/organizations/sambee-app/repositories/new` as an organization owner.
2. Set **Repository name** to `.github` (exact name, including the leading dot).
3. Set visibility to **Public** (GitHub shows the public organization profile only when `sambee-app/.github` is public).
4. Set a short description (for example, `Public organization profile for Sambee`) and create the repository on the default branch (`main`).
5. Create the file at the exact path `profile/README.md` (not at the root `README.md`) and paste the approved draft.
6. Optionally disable unused features in `sambee-app/.github` **Settings → General** (Issues, Projects, Wiki, Discussions) so all user issues stay in `sambee-app/sambee`.
7. Optionally protect `main` so only maintainers can edit the public org profile.
8. Open `https://github.com/sambee-app` in both GitHub light mode and dark mode to verify the logo, `<picture>` theme switch, links, and pinned repositories (`sambee` and `sambee-companion`).

---

## Risks, Complexity, and Trade-Offs

Review these items before implementing the new README and Level A cleanup:

1. **Coupling to website image paths and Git LFS (`website/assets/images/home/...`)**
   - *Benefit:* Reusing tracked website screenshots avoids duplicating ~550 KB of PNG binaries and keeps the README visually aligned with the homepage.
   - *Risk:* `website/assets/images/**` is tracked in **Git LFS** (see `.gitattributes`). Moving or renaming those files breaks images in both `README.md` and `sambee-app/.github`. Also, GitHub serves LFS images through `media.githubusercontent.com` (cached by GitHub Camo), which counts cache misses against the repository's Git LFS bandwidth quota.
   - *Mitigation:* Keep those canonical paths stable. Inside `sambee-app/sambee/README.md`, relative paths resolve through GitHub's LFS redirect automatically; external references (such as `sambee-app/.github` or Docker Hub) must use `https://media.githubusercontent.com/media/sambee-app/sambee/main/...` instead of `raw.githubusercontent.com` (which returns the plain-text LFS pointer). If Git LFS bandwidth ever becomes a concern, store non-LFS copies under `images/` or serve them from `sambee.net`.
2. **Dark/light `<picture>` fallback in non-GitHub Markdown viewers**
   - GitHub renders `<picture>` with `prefers-color-scheme` reliably, but some IDE previewers and third-party mirrors ignore `<source>` tags. Keeping the `<img src="...">` attribute set to the light screenshot ensures a clean fallback everywhere.
3. **Third-party badge dependency (`img.shields.io`)**
   - *Risk:* External badge services can occasionally time out or rate-limit, and too many badges look cluttered.
   - *Mitigation:* The draft uses only three concise badges (Release, GHCR Docker, MIT). If you want zero third-party image requests, replace them with plain-text links or a native GitHub Actions badge.
4. **Length vs. scannability**
   - The draft grows `README.md` from 81 lines to ~160 lines. This is still compact for a self-hosted project, and every section uses short bullets or tables. If you want an even shorter README, the **Viewers & Editors** table or **Companion** screenshot can be wrapped in `<details>` blocks.
5. **Claim drift over time**
   - Two specific facts can change in future releases: **12 languages** and **Windows 11 (x64)** for Sambee Companion. Update `README.md` alongside `website/data/use_cases.yaml` and `requirements/index.md` whenever those change.
6. **Level A expectation check (height reduction vs. above-the-fold)**
   - Reducing root entries from 35 to 23–24 cuts ~1/3 of the file-table height and makes the repository look much cleaner. However, 23 rows (~875–920 px) still push `README.md` near or below the fold on typical laptop screens. Level A improves clutter and scrolling distance, while `#readme` links, the **About** sidebar, and an org profile handle first-screen visibility.
7. **Level A CI, Docker, and local-hook blast radius**
   - Moving `archive-contract/`, `archive_testdata/`, `imagemagick-policy.xml`, `.trivyignore.yaml`, `tools/trivy/`, and `website-meta/` touches `Dockerfile`, security/build workflows, `scripts/ci_change_detector.py`, Companion Rust code, and backend/website tests.
   - New and rebuilt devcontainers configure `scripts/githooks` automatically via `.devcontainer/post-create`, and adding a guard in `.devcontainer/post-start` migrates existing devcontainers automatically on next start. Only existing non-devcontainer host clones need to re-run `scripts/setup-git-hooks` once so `git config core.hooksPath` points to `scripts/githooks`.
8. **Cross-repo image URLs in `sambee-app/.github`**
   - `images/icon/icon.svg` is a regular Git object (`raw.githubusercontent.com`), while `website/assets/images/home/*.png` are Git LFS objects and must use `https://media.githubusercontent.com/media/sambee-app/sambee/main/...`. Moving or renaming either path in `sambee-app/sambee` will break the org profile images.

---

## Decisions to Confirm Before Implementing

1. **Quick Start position:** Keep **Quick Start** right after **Use Cases** (as drafted), or move it even higher (immediately after **Why Sambee**)?

A: fine as planned now

2. **Badges:** Keep the 3 `shields.io` badges (Release, GHCR, MIT), add a CI status badge, or omit badges completely?

A: yes

3. **Companion screenshot:** Keep `companion-screenshot.png` visible inline (`width="420"`), or tuck it inside a collapsible `<details>` block to keep vertical height tighter?

A: Keep it visible

4. **Comparison links:** Keep the single-line link to the `Filestash alternative` and `MyWorkDrive alternative` pages under **Documentation**, or keep comparison pages on the website only?

A: keep comparision pages on the website only

5. **Planning folder (`documentation_planning/`):** Keep `documentation_planning/` at the repository root (24 root entries after Level A), or move it to `.github/planning/` (23 root entries) and update the planning-folder convention?

A:
- Rename `documentation_planning/` to `planning/` but leave it in the root
- Update the planning folder convention

6. **Level A scope:** Run all three rollout steps (README + Step 2 low-risk moves + Step 3 `website-meta` & `archive-*` moves), or stop after Step 2 to avoid touching archive tests and Companion Rust paths?

A: run all three rollout steps

---

## Optional Phase 2 Enhancements (Higher Effort)

These are **not** required for the initial README upgrade, but can lift conversion further later:

- **Public demo CTA:** Once the public demo from [DEMO_ENVIRONMENT_PLAN.md](./DEMO_ENVIRONMENT_PLAN.md) is live, add a primary **Try Live Demo** link in the hero link bar.
- **Short animated workflow clip (10–15 s):** A compact GitHub-hosted WebM/MP4 or GIF showing `Ctrl+K` quick jump, dual-pane browsing, PSD/PDF preview, and native desktop Background Sync would show speed that static images cannot convey (requires capture and periodic re-recording).
- **Mobile screenshot pair:** Adding a phone-width screenshot next to the desktop screenshot would reinforce the mobile NAS/share access use case visually.

---

## Implementation Checklist (When Approved)

### Step 1 — README Update
1. Apply the approved draft to [README.md](../README.md).
2. Verify all relative file links (`images/icon/icon.svg`, `website/assets/images/home/*.png`, `docker-compose.example.yml`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `LICENSE`, `TRADEMARKS.md`) resolve cleanly.
3. Verify all `https://sambee.net/...` links match live routes in the built website.
4. Preview rendered light and dark mode on GitHub (or VS Code Markdown preview) to check image widths and spacing.

### Step 2 — Level A Low-Risk Root Cleanup
5. Move `CODE_OF_CONDUCT.md`, `CONTRIBUTING.md`, and `TRADEMARKS.md` into `.github/` and update links in `README.md`, `.github/ISSUE_TEMPLATE/config.yml`, and `.dockerignore`.
6. Move `TODO.md` into `documentation_planning/` (or `.github/planning/` if moving `documentation_planning/`).
7. Move `tools/trivy/Dockerfile` and `.trivyignore.yaml` into `.github/trivy/`, update `.github/scripts/resolve_trivy_image.sh`, `.github/dependabot.yml`, and Trivy workflows.
8. Move `imagemagick-policy.xml` to `backend/imagemagick-policy.xml` and update `Dockerfile`.
9. Move `.githooks/` to `scripts/githooks/`, update `scripts/setup-git-hooks` and `.devcontainer/post-create`, and add an automatic `.githooks` → `scripts/githooks` `core.hooksPath` migration check to `.devcontainer/post-start`.
10. Verify Docker build, Trivy script/workflow syntax, and hook setup script.

### Step 3 — Level A Contract & Report Moves
11. Move `website-meta/` to `website/meta/`, update report scripts/tests and `scripts/ci_change_detector.py`, and run website tests (`pytest website/tests/`).
12. Move `archive-contract/` and `archive_testdata/` into `shared/`, update `Dockerfile`, `.gitattributes`, `scripts/ci_change_detector.py`, `scripts/check-archive-v2-cutover`, Companion Rust references, and backend tests.
13. Run backend archive + change-detector tests, Companion tests (`cargo test`), and active-version developer docs updates (`repository-tour` and affected pages).

### Step 4 — GitHub Organization Profile (`sambee-app/.github`)
14. Create the public `sambee-app/.github` repository and commit `profile/README.md`.
15. Disable Issues/Wiki/Projects on `sambee-app/.github` so community reports stay in `sambee-app/sambee`, and pin `sambee` and `sambee-companion` on `https://github.com/sambee-app`.
16. Verify `https://github.com/sambee-app` in both GitHub light and dark themes.
