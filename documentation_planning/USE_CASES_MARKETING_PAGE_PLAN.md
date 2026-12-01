# Use Cases Marketing Page Plan

## Purpose

This plan defines the marketing strategy, text copy, visual schematics, and technical implementation for the new **Use Cases** page (`/use-cases/`) on `sambee.net`. It also defines the new header navigation entry and the homepage summary section that links visitors to `/use-cases/`.

## Marketing Research and Positioning

### Market Problem

Organizations that store operational files on SMB shares, NAS systems, Windows file servers, and workstation drives face three competing pressures:

1. **Pressure to innovate without disruption:** Leadership wants modern digital workflows, fast search, and rich browser previews. However, migrating terabytes of files into proprietary cloud platforms or sync-and-share databases takes months, duplicates storage costs, and breaks existing NTFS or POSIX file permissions.
1. **Demand for a modern workplace:** Employees work across desktops, laptops, tablets, and phones. Legacy network drive mappings require VPNs on remote devices, fail on mobile, and offer poor navigation across deep folder trees. Conversely, browser-only cloud suites cut users off from installed desktop tools such as Microsoft Word, Excel, LibreOffice, and Adobe Photoshop, or force IT teams to operate heavy WOPI servers.
1. **Mandate for digital sovereignty:** Data protection laws (such as GDPR, NIS2, and DORA), extraterritorial cloud access risks, SaaS price increases, and intellectual-property rules push organizations to keep full control over data residency, user identity, and software supply chains. Even many self-hosted tools erode sovereignty with "open-core" paywalls that lock OIDC single sign-on, Kerberos, or role mapping behind commercial subscriptions.

### Positioning Thesis

Sambee resolves all three pressures at the interface layer:

- **Innovate on existing infrastructure:** Put a fast web workspace in front of existing SMB2/SMB3 shares and local drives in minutes. Do not move files, rebuild permissions, or maintain a synced blob database.
- **Deliver a complete modern workplace:** Give every device instant browser navigation, live search, multi-tab workflows, dual-pane file management, and rich previews. Add the optional Sambee Companion on desktops to bring local workstation drives into the same workspace and open files directly in installed native applications.
- **Keep full digital sovereignty:** Run a single MIT-licensed Docker container inside your own network perimeter. Enforce your own OIDC identity provider, Kerberos authentication, SMB3 encryption, and share permissions, backed by Cosign-signed container images and published software bills of materials (SBOMs).

### Target Personas

| Persona | Primary Priority | Key Proof Points Needed |
|---|---|---|
| **CIO / Head of IT / Digital Workplace Lead** | Workplace modernization, fast rollout, low total cost, digital sovereignty | Zero data migration, free OIDC SSO, MIT license without seat fees, browser + mobile + native app continuity |
| **Infrastructure / Storage / Security Architect** | Protocol integrity, defense in depth, low operational overhead | Direct SMB2/SMB3 access, Kerberos and SMB3 encryption, existing Windows/POSIX ACL enforcement, single Docker container, Cosign + SBOM |
| **Department / Team Lead (Engineering, Media, Operations, Public Sector)** | Daily team speed across office, field, and remote work | `Ctrl+K` folder jump, `/` live search, mobile PSD/HEIC/PDF/ZIP inspection, dual-pane transfers across SMB shares and local drives, native desktop app save-back |

### Strategic Mapping to the Four Use Cases

The three organizational drivers map directly to the four required sections from `TODO.md`:

| Section | Core Use Case | Primary Strategic Driver | Storage Coverage |
|---|---|---|---|
| **01** | Modern frontend for your existing storage | Innovate without migration | SMB shares + local drives |
| **02** | Mobile access to NAS & file server data | Modern workplace mobility | SMB shares / NAS / Windows file servers |
| **03** | Enables a browser-based workstyle | Modern workplace productivity | SMB shares + local drives (unified tabs, dual-pane, native editing) |
| **04** | Stay in control of your data | Digital sovereignty & governance | Self-hosted SMB infrastructure + local workstation control |

---

## Visual Architecture and Design System Rules

### Layout Shell and Page Family Alignment

`/use-cases/` belongs to the non-docs marketing page family (`partials/marketing/*` and `assets/css/marketing.css`):

- Every top-level band uses `.shell-section.ledger-shell` (`max-width: 1131px` at `lg`, `1px` vertical left/right borders, all background colors and horizontal dividers contained inside the shell).
- Typography uses the shared token and utility system (`type-hero`, `type-section-title`, `type-title-xl`, `type-title-md`, `type-title-md-tight`, `type-copy`, `type-label-eyebrow`, `type-label-eyebrow-strong`, `type-label-sm`, `type-label-xs`, `type-list-item-title`) with **one semantic `type-*` utility per HTML element**.
- Colors use `@theme` CSS custom properties (`--color-clr-*` and `--color-clr-darkmode-*`) so every section and schematic adapts automatically to light and dark mode.

### Distinct Visual Identity (No Homepage Clone, No Screenshots)

To keep `/use-cases/` visually distinct from both the homepage (`/`) and the comparison page (`/filestash-alternative/`):

- **Do not repeat** the homepage's 3-column problem cards, 6-card benefit grid, 10-group numbered feature ledger, or 6-box format matrix.
- **Do not use any raster screenshots** (`<img>` count in `<main>` must be `0`).
- **Use an "Architectural Dossier" rhythm:**
  1. An open editorial hero followed by a 3-column **Strategic Drivers Strip** inside the top band.
  1. A sticky section sub-navigation bar (`partials/marketing/subnav.html`).
  1. Four **12-column Use Case Showcases** that alternate surface tone (`page` vs. `low`) and alternate desktop column order (copy left / schematic right on sections 01 and 03; schematic left / copy right on sections 02 and 04; copy first on mobile).
  1. Each Use Case Showcase pairs benefit-driven copy and a compact **"Where Teams Use This"** context bar with a **bespoke HTML/CSS/SVG schematic panel** built from ledger borders, Space Grotesk technical labels, Material Symbols Outlined icons, and clean inline SVG connectors.
  1. A **5-Minute Pilot** evaluation band reusing `partials/marketing/test-drive.html` with `docker-compose.yml`.
  1. A narrow-measure **FAQ** band reusing `partials/marketing/faq.html` with `FAQPage` JSON-LD structured data.

---

## Proposed Page Copy and Graphical Elements (`/use-cases/`)

### Metadata (`website/content/use-cases/index.md`)

- **Route:** `/use-cases/`
- **Page `title`:** `Use Cases: Modern Workplace & Digital Sovereignty for Your Storage`
  *(Rendered `<title>`: `Use Cases: Modern Workplace & Digital Sovereignty for Your Storage | Sambee`)*
- **Meta `description`:** `Turn existing SMB shares, NAS systems, and local drives into a modern browser workspace. Innovate without data migration, support mobile teams, and keep full digital sovereignty.`
- **Front matter:** `layout = "use-cases"`, `data_key = "use_cases"`

---

### Band 1: Hero + Strategic Drivers Strip

#### Proposed Copy

- **Kicker:** `SAMBEE FOR ORGANIZATIONS`
- **H1 Title:** `Modernize How Your Organization Works With Files—Keep Full Sovereignty Over Your Storage`
- **Lead:**
  `Give every team fast browser access, mobile previews, and native desktop editing on the SMB shares, NAS systems, and local drives you already run. Deliver a modern workplace today without cloud lock-in, data migration, or open-core paywalls.`
- **CTAs:**
  - Primary (`id: hero-start-pilot`, `kind: primary`): `Run a 5-Minute Pilot` → `#get-started`
  - Secondary (`id: hero-architecture`, `kind: secondary`): `Architecture Overview` → `/docs/admin-guide/overview-and-planning/architecture-overview/`

#### Graphical Element: Strategic Drivers Strip (Below Hero CTAs)

A 3-column horizontal architectural strip inside `.ledger-shell`, separated from the hero copy by a `1px` soft top rule, using Material Symbols Outlined and technical index markers:

1. **`01 // INNOVATION` (`bolt`) — Upgrade the interface, keep the storage**
   `Modernize daily file work in minutes instead of funding a multi-month cloud migration.`
1. **`02 // MODERN WORKPLACE` (`devices`) — Browser speed, mobile reach, desktop power**
   `Work from any browser on desktop or mobile, and open files in native desktop apps when needed.`
1. **`03 // DIGITAL SOVEREIGNTY` (`shield_lock`) — Your network, your identity, MIT open source**
   `Self-host in one Docker container with OIDC SSO, Kerberos, SMB3 encryption, and zero vendor lock-in.`

---

### Band 2: Sticky Section Navigation (`subnav`)

- **`aria_label`:** `Use case sections`
- **Items (`data-marketing-link`):**
  - `subnav-existing-storage`: `Existing Storage` → `#existing-storage`
  - `subnav-mobile-access`: `Mobile Access` → `#mobile-access`
  - `subnav-browser-workstyle`: `Browser Workstyle` → `#browser-workstyle`
  - `subnav-data-sovereignty`: `Data Sovereignty` → `#data-sovereignty`
  - `subnav-get-started`: `5-Min Pilot` → `#get-started`
  - `subnav-faq`: `FAQ` → `#faq`

---

### Band 3 (Use Case 01): Modern Frontend for Your Existing Storage

- **Section ID:** `existing-storage`
- **Surface:** `marketing-band--low` (`bg-clr-surface-low`)
- **Desktop Layout:** 7 columns copy (left) / 5 columns schematic (right)

#### Proposed Copy

- **Eyebrow:** `01 // PRAGMATIC INNOVATION`
- **H2 Title:** `A Modern Frontend for Your Existing Storage`
- **Lead:**
  `Your Windows file servers, enterprise NAS systems, Samba shares, and workstation drives already hold terabytes of structured work. Sambee turns them into a responsive workspace immediately—without moving data into a cloud silo or duplicating files into a sync database.`
- **Key Points:**
  - **`Zero migration, zero proprietary store`**: Connect directly to live SMB2/SMB3 shares and local drives. Every file and folder stays in its native directory structure on your hardware.
  - **`Existing permissions stay authoritative`**: Sambee honors your Windows NTFS and Linux/POSIX share permissions as they stand, so you never rebuild access control lists in a second database.
  - **`Instant search and rich in-browser viewing`**: Navigate deep hierarchies with `Ctrl+K`, run live file searches across shares and ZIP archives with `/`, and inspect PDFs, Markdown, code, and professional graphics (`PSD`, `TIFF`, `HEIC`, `AI`) right in the browser.
  - **`Unified SMB and local drive workspace`**: Pair the optional Sambee Companion on desktops to browse local workstation drives right beside network shares.
- **Where Teams Use This:** `Windows File Server Modernization` · `Enterprise NAS Portals` · `Engineering & Research Shares`
- **Supporting Docs Link (`id: uc-storage-formats`):** `See supported file formats →` (`/docs/user-guide/reference/supported-file-formats/`)

#### Graphical Element 01: "Zero-Migration Protocol Layer" Schematic

A vertical 3-tier architectural blueprint card (`role="group"`, `aria-label="Zero-migration architecture diagram"`):

- **Header bar:** `ARCH_01 // ZERO-MIGRATION LAYER`
- **Top tier (Highlighted surface with primary top rule):** **Sambee Browser Workspace** — chips for `Quick Jump (Ctrl+K)`, `Live Search (/)`, `Rich Viewers`, `Dual-Pane`.
- **Middle connector (Inline SVG bidirectional vertical arrows + badge):** **Direct Protocol Access** — `No data import · No blob database · Live folder updates`.
- **Bottom tier (Two equal peer boxes side by side):**
  - Box A (`dns` icon): **SMB2 / SMB3 Shares** (`Windows Server · NAS · Samba · Native ACLs`)
  - Box B (`hard_drive` icon): **Local Drives** (`Workstation Volumes via Companion`)
- **Footer contrast note (Muted strikethrough callout):** `Eliminates: Cloud upload delays, sync conflicts, and duplicate storage costs.`

---

### Band 4 (Use Case 02): Mobile Access to NAS & File Server Data

- **Section ID:** `mobile-access`
- **Surface:** Default page surface (`bg-clr-surface-page`)
- **Desktop Layout:** 5 columns schematic (left) / 7 columns copy (right) *(stacks copy-first on mobile via CSS order)*

#### Proposed Copy

- **Eyebrow:** `02 // FIELD & EXECUTIVE MOBILITY`
- **H2 Title:** `Mobile Access to NAS & File Server Data`
- **Lead:**
  `Work does not stop when people step away from a desk. Give field engineers, creative reviewers, shop-floor teams, and traveling executives clean mobile access to internal SMB shares from any phone or tablet browser—with zero mobile app to deploy or manage.`
- **Key Points:**
  - **`No mobile client or MDM app rollout`**: Users sign in through their mobile browser over your reverse proxy or VPN. Nothing is installed on iOS or Android devices.
  - **`View heavy formats browsers cannot open alone`**: Sambee converts `HEIC`, `PSD`, `TIFF`, `AVIF`, and `JXL` on the fly for fast touch swiping, and provides full-text search inside PDFs without downloading raw gigabyte files first.
  - **`Peek inside ZIP archives on the go`**: Open ZIP files like regular folders, preview single documents or photos inside, and download only the file you need over mobile connections.
  - **`Touch-first controls and native mobile sharing`**: Dedicated mobile navigation, multi-file touch selection, and native OS share-sheet integration make phone and tablet access feel purpose-built.
- **Where Teams Use This:** `Job-Site & Shop-Floor Reviews` · `Creative Asset Sign-Off` · `Executive Travel Access`
- **Supporting Docs Link (`id: uc-mobile-docs`):** `Learn about mobile navigation →` (`/docs/user-guide/find-and-browse-files/mobile-navigation/`)

#### Graphical Element 02: "Server-Side Mobile Inspection Pipeline" Schematic

A 3-stage pipeline schematic (`role="group"`, `aria-label="Mobile file inspection pipeline diagram"`):

- **Header bar:** `FLOW_02 // ZERO-CLIENT MOBILE PIPELINE`
- **Stage 1 (Source card):** **NAS / SMB File Share** — file badges: `layout.psd`, `inspection.heic`, `bundle.zip`, `contract.pdf`.
- **Stage 2 (Inline SVG directional flow arrow + processing node):** **Sambee Container** — `On-demand preview rendering & virtual ZIP reading`.
- **Stage 3 (Geometric mobile & tablet blueprint frame — vector wireframe, not a screenshot):** **Phone & Tablet Browser** — 2x2 capability tiles with Material Symbols:
  - `swipe` `Fast Image Swiping`
  - `manage_search` `In-PDF Search`
  - `folder_zip` `Virtual ZIP Browse`
  - `ios_share` `Native OS Share`
- **Footer badge:** `0 Apps to Install on Mobile · Raw Source Files Stay on the Share`

---

### Band 5 (Use Case 03): Enables a Browser-Based Workstyle

- **Section ID:** `browser-workstyle`
- **Surface:** `marketing-band--low` (`bg-clr-surface-low`)
- **Desktop Layout:** 7 columns copy (left) / 5 columns schematic (right)

#### Proposed Copy

- **Eyebrow:** `03 // MODERN WORKPLACE PRODUCTIVITY`
- **H2 Title:** `Enables a Browser-Based Workstyle`
- **Lead:**
  `Standardize daily file work in the browser across Windows, macOS, and Linux—without sacrificing power-user speed or installed desktop applications. Sambee combines keyboard-driven navigation, persistent tabs, inline editors, and native desktop app handoff in one workspace.`
- **Key Points:**
  - **`Multi-tab, dual-pane workspace`**: Keep frequent project folders open in persistent tabs that survive browser restarts, and compare or move files side by side across SMB shares and local drives in dual-pane mode.
  - **`Built-in Markdown and code editing`**: Update documentation with WYSIWYG Markdown table editing, print rendered Markdown cleanly to PDF, and edit configuration or source files in CodeMirror with syntax highlighting.
  - **`Keyboard-first speed`**: Jump to recent files or indexed folders on SMB shares and local drives via `Ctrl+K`, switch views, select ranges, and use full browser back/forward history across folders and viewers.
  - **`Native desktop editing when browser tools are not enough`**: Press `Ctrl+Enter` with Sambee Companion to open Word spreadsheets, presentations, CAD files, or Photoshop artwork in installed desktop apps—with file locking, conflict checks, and save-back to the original location.
- **Where Teams Use This:** `Cross-Platform Engineering Teams` · `Hybrid & Hot-Desk Workplaces` · `Technical Documentation & Operations`
- **Supporting Docs Link (`id: uc-desktop-editing-docs`):** `See how native desktop editing works →` (`/docs/user-guide/use-local-drives-and-desktop-apps/edit-files-in-desktop-apps/`)

#### Graphical Element 03: "Unified Browser & Desktop Continuity" Blueprint

A structured workspace schematic (`role="group"`, `aria-label="Browser workspace and native app continuity diagram"`):

- **Header bar:** `WORK_03 // WORKSPACE CONTINUITY MAP`
- **Top rail (Simulated abstract tab & command bar):**
  - Tabs: `[ \\nas\projects ]` `[ Local D:\work ]` `[ + ]`
  - Quick Bar pills: `Ctrl+K Navigate` · `/ Search`
- **Center split (Abstract dual-pane schematic with transfer arrow):**
  - Left block: **SMB Share Pane** (`\\corp\specs`)
  - Center icon (`sync_alt`): `Copy / Move`
  - Right block: **Local Drive Pane** (`C:\Users\dev`)
- **Bottom forked workflow tracks (Inline SVG branch):**
  - **Track A — Stay in Browser:** `Markdown WYSIWYG · CodeMirror · PDF & Image Viewers`
  - **Track B — Open via Companion (`Ctrl+Enter`):** `Word · Excel · LibreOffice · Photoshop → Save Back to Share`

---

### Band 6 (Use Case 04): Stay in Control of Your Data

- **Section ID:** `data-sovereignty`
- **Surface:** Default page surface (`bg-clr-surface-page`)
- **Desktop Layout:** 5 columns schematic (left) / 7 columns copy (right) *(stacks copy-first on mobile)*

#### Proposed Copy

- **Eyebrow:** `04 // DIGITAL SOVEREIGNTY & GOVERNANCE`
- **H2 Title:** `Stay in Control of Your Data`
- **Lead:**
  `True digital sovereignty means owning where your files live, how identities are verified, and what code runs on your servers. Sambee runs entirely inside your infrastructure with enterprise authentication and supply-chain verification included in the free MIT release.`
- **Key Points:**
  - **`100% self-hosted data residency`**: Deploy Sambee as a single Docker container behind your reverse proxy. Files remain on your on-premises servers and local drives—no external cloud relay, vendor telemetry, or third-party data processor.
  - **`Enterprise identity without an SSO tax`**: Integrate Keycloak, Authentik, Authelia, OneLogin, or Microsoft Entra via OpenID Connect (OIDC), map IdP groups to Administrator, Editor, and Viewer roles, and roll out passwordless sign-in at your own pace.
  - **`End-to-end protocol and session security`**: Authenticate to shares with Kerberos, enforce SMB signing and SMB3 encryption, manage revocable server-side sessions, and monitor container and storage status from the System Health view.
  - **`Auditable MIT open source`**: Inspect every line of code under the MIT license, verify container authenticity with Cosign signatures, and audit dependencies with published SBOMs—with zero paid tiers or license servers.
- **Where Teams Use This:** `Regulated Industries (NIS2 / GDPR)` · `Public Sector & Education` · `R&D & Intellectual Property Vaults`
- **Supporting Docs Link (`id: uc-auth-docs`):** `Explore authentication & OIDC setup →` (`/docs/admin-guide/authentication/authentication-overview/`)

#### Graphical Element 04: "Sovereign Infrastructure Perimeter" Diagram

A defense-in-depth boundary schematic (`role="group"`, `aria-label="Digital sovereignty perimeter and security stack diagram"`):

- **Outer perimeter frame (`2px` strong border with corner lock label):** `YOUR NETWORK PERIMETER // ZERO EXTERNAL CLOUD`
- **Four stacked horizontal governance layers inside the perimeter:**
  1. **`IDENTITY` (`badge`):** `OIDC Single Sign-On · IdP Group Roles · Staged Passwordless Rollout`
  1. **`TRANSPORT & ACCESS` (`encrypted`):** `Reverse Proxy TLS · Kerberos · SMB Signing & SMB3 Encryption · Native ACLs`
  1. **`RUNTIME` (`deployed_code`):** `Single Docker Container · Revocable Server Sessions · System Health Monitor`
  1. **`SUPPLY CHAIN & LICENSE` (`verified`):** `MIT Open Source · Cosign Signed Images · Published SBOM · No Paywalls`

---

### Band 7: 5-Minute Non-Disruptive Pilot (`get-started`)

Reuses `partials/marketing/test-drive.html` on `marketing-band--low`.

#### Proposed Copy

- **Eyebrow:** `5-MINUTE ORGANIZATIONAL PILOT`
- **H2 Title:** `Validate Sambee on a Live Share Today`
- **Body:**
  `You do not need a migration project or a storage freeze to evaluate Sambee. Start the single Docker container on an internal host, connect an existing SMB share, and test browser, mobile, and Companion workflows side by side with your current setup.`
- **Assurances:**
  - `Connects to existing Windows file servers, NAS devices, and Samba shares without altering permissions.`
  - `Start safely with read-only credentials to test navigation, live search, and browser viewers.`
  - `Full MIT-licensed release—OIDC SSO, Kerberos, SMB3 encryption, and multi-language UI (12 languages) included.`
- **CTAs:**
  - Primary (`id: pilot-deploy-guide`, `kind: primary`): `Deploy with Docker` → `/docs/admin-guide/installation-and-deployment/deploy-sambee-with-docker/`
  - Secondary (`id: pilot-github`, `kind: secondary`): `View on GitHub` → `https://github.com/sambee-app/sambee`
- **Code Panel:** `docker-compose.yml` (`ghcr.io/sambee-app/sambee:stable`, identical verified snippet as `/filestash-alternative/`).

---

### Band 8: Organizational & Technical FAQ (`faq`)

Reuses `partials/marketing/faq.html` (`marketing-band--last`, `marketing-frame--narrow`) and emits `FAQPage` JSON-LD in `<head>`.

#### Proposed Questions and Answers

1. **Can we roll out Sambee without migrating files or changing share permissions?**
   `Yes. Sambee connects directly to your existing SMB2 and SMB3 shares—and to local workstation drives through Sambee Companion. Your folder trees, file formats, and Windows NTFS or Linux/POSIX permissions remain untouched.`
1. **How does Sambee support digital sovereignty and compliance requirements?**
   `Sambee runs as a single self-hosted Docker container inside your own network. It does not route files, metadata, or telemetry through external cloud services. The entire codebase uses the MIT open-source license, and official container releases include Cosign signatures and software bills of materials (SBOMs).`
1. **Do employees need to install software on phones, tablets, or laptops?**
   `No client installation is needed to browse, search, preview, or edit text and Markdown files on SMB shares from desktop or mobile browsers. Install the optional Sambee Companion on Windows, macOS, or Linux desktops only when users want to browse local drives or open files in installed desktop applications.`
1. **How does native desktop editing avoid Collabora or OnlyOffice server complexity?**
   `Instead of running a separate document-rendering cluster, Sambee Companion hands the file to the application already installed on the user's desktop—such as Microsoft Word, Excel, LibreOffice, or Adobe Photoshop. Sambee locks the file on the share, checks for conflicts, and saves changes back to the original share.`
1. **Can international teams use Sambee in their own language?**
   `Yes. Both the Sambee web workspace and Sambee Companion include translations for 12 languages—including English, German, French, Spanish, Dutch, Italian, Polish, Portuguese, Swedish, Chinese (Simplified), Japanese, and Korean—with per-user language and regional locale settings.`
1. **Are OIDC single sign-on, Kerberos, or role mapping paid enterprise add-ons?**
   `No. Every capability in Sambee is free for commercial, public-sector, and personal use under the MIT license. OIDC authentication, identity-provider group mapping, Kerberos, and SMB3 encryption are included out of the box.`

---

## Homepage and Header Integration

### 1. Header Navigation (`website/config/_default/menus.en.toml`)

Add **Use Cases** to `site.Menus.main` before `Documentation` and `GitHub`. Because `partials/essentials/header.html` renders `site.Menus.main` across the homepage and the rest of `sambee.net`, the link appears in the homepage header and highlights automatically as `.active` when the user visits `/use-cases/`:

```toml
[[main]]
name = "Use Cases"
pageRef = "/use-cases"
url = "/use-cases/"
weight = 1

[[main]]
name = "Documentation"
url = "/docs/"
weight = 2

[[main]]
name = "GitHub"
identifier = "github"
weight = 3
```

### 2. Homepage Summary Section (`website/data/homepage.yaml` + `partials/home/use-cases-summary.html`)

#### Placement Rationale

Insert the new short summary section **between `benefits` ("Why Sambee / Benefits") and `features` ("What Sambee Does / Features")** in `website/themes/sambee/layouts/home.html`:

- Visitors first see what Sambee is (`hero`, `problem_value`, `ui_screenshot`) and why it matters (`benefits`).
- Right before the deep 10-group `features` specification ledger, decision-makers get a concise scenario bridge (**"See what you can do with Sambee"**) that links both to `/use-cases/` as a whole and directly to each of the four use-case anchors.
- Using `bg-clr-surface-low` visually separates `benefits` (`surface-low` cards -> hover `page`) from `features` (`surface-page`).

#### Homepage Section Design & Copy (`homepage.yaml` -> `use_cases`)

A compact two-part ledger band (`partials/home/use-cases-summary.html`):

- **Header row (left intro + right primary/secondary CTA button):**
  - **Eyebrow:** `Use Cases`
  - **H2 Title:** `See what you can do with Sambee`
  - **Intro copy:** `Modernize existing file servers, support mobile teams, and move daily work to the browser—without giving up control of your data.`
  - **CTA (`id: use-cases-primary`, `kind: secondary` or `primary`):** `Explore Use Cases` → `/use-cases/` (`data-homepage-link="use-cases-primary"`)
- **4-Column Compact Scenario Strip (2x2 on `sm`/`md`, 4 columns on `lg`, each card linking to `/use-cases/#<anchor>`):**
  1. `icon: dns` · **Modernize existing storage** — `Put a fast web workspace on SMB shares and local drives without migration.` → `/use-cases/#existing-storage` (`data-homepage-link="use-cases-storage"`)
  1. `icon: smartphone` · **Mobile NAS & share access** — `Preview PSDs, HEIC photos, PDFs, and ZIPs from phones and tablets.` → `/use-cases/#mobile-access` (`data-homepage-link="use-cases-mobile"`)
  1. `icon: web` · **Browser-based workstyle** — `Use tabs, dual panes, inline editors, and native desktop app handoff.` → `/use-cases/#browser-workstyle` (`data-homepage-link="use-cases-workstyle"`)
  1. `icon: shield_lock` · **Stay in control of data** — `Self-host with OIDC SSO, Kerberos, SMB3 encryption, and MIT open source.` → `/use-cases/#data-sovereignty` (`data-homepage-link="use-cases-sovereignty"`)

---

## Technical Implementation Steps

### Step 1: Content Bundle, Structured Data, and Menu Configuration

1. Create `website/content/use-cases/index.md` with `title`, `description`, `layout = "use-cases"`, and `data_key = "use_cases"`.
1. Create `website/data/use_cases.yaml` containing the structured copy for `hero`, `drivers`, `subnav`, `sections` (the 4 use cases with diagram keys), `test_drive`, and `faq`.
1. Update `website/config/_default/menus.en.toml` to add `Use Cases` (`weight = 1`) and shift `Documentation` (`weight = 2`) and `GitHub` (`weight = 3`).
1. Add the `use_cases` summary block to `website/data/homepage.yaml`.

### Step 2: Hugo Layouts, Partials, and Non-Screenshot Schematics

1. Extract the `FAQPage` JSON-LD generator from `website/themes/sambee/layouts/_default/comparison.html` into `website/themes/sambee/layouts/partials/marketing/faq-jsonld.html` and call it from both `comparison.html` and the new `website/themes/sambee/layouts/_default/use-cases.html` (DRY principle).
1. Create `website/themes/sambee/layouts/_default/use-cases.html` rendering `.marketing-shell[data-pagefind-body]` with:
   - `partials/marketing/hero-drivers.html` (or extending `hero-split.html` to optionally render `hero.drivers` when configured, avoiding duplicate hero markup)
   - `partials/marketing/subnav.html`
   - `partials/marketing/use-case-band.html` (iterating the 4 use-case sections and dispatching `diagram` to dedicated schematic partials)
   - `partials/marketing/diagrams/zero-migration-layer.html`
   - `partials/marketing/diagrams/mobile-inspection-pipeline.html`
   - `partials/marketing/diagrams/workspace-continuity-map.html`
   - `partials/marketing/diagrams/sovereignty-perimeter.html`
   - `partials/marketing/test-drive.html`
   - `partials/marketing/faq.html`
1. Create `website/themes/sambee/layouts/partials/home/use-cases-summary.html` and wire it into `website/themes/sambee/layouts/home.html` between `home/benefits.html` and `home/features.html`.

### Step 3: Theme CSS (`marketing.css` and `homepage.css`)

1. Add component-local layout and schematic styles to `website/themes/sambee/assets/css/marketing.css`:
   - `.marketing-drivers-grid` (3-column architectural strip below hero copy).
   - `.marketing-use-case-grid` (12-column responsive layout with `.marketing-use-case-grid--reverse` swapping visual column order at `lg` while keeping copy first on mobile).
   - `.marketing-context-strip` (subtle ledger tag row for "Where Teams Use This").
   - `.marketing-diagram` family (`.marketing-diagram-card`, `.marketing-diagram-header`, `.marketing-diagram-node`, `.marketing-diagram-connector`, `.marketing-diagram-perimeter`) using only `@theme` CSS color variables and single `type-*` classes per text element.
1. Add `.home-use-cases-*` styles to `website/themes/sambee/assets/css/homepage.css` for the compact 4-card homepage summary band.

### Step 4: Build Validation, Tests, and Developer Documentation

1. Update `website/scripts/validate-homepage-ctas.py`:
   - Add the new homepage link IDs (`use-cases-primary`, `use-cases-storage`, `use-cases-mobile`, `use-cases-workstyle`, `use-cases-sovereignty`) to `EXPECTED_LINKS`.
   - Note that `validate_href` currently strips `#anchor` on cross-page links (`path_only = href.split("#", 1)[0]`). Enhance `validate-homepage-ctas.py` so cross-page `#anchor` targets (such as `/use-cases/#mobile-access`) also verify that the target HTML file contains `id="mobile-access"`.
   - Add `EXPECTED_USE_CASES_MARKETING_LINKS` and a `PageLinkSpec` entry for `use-cases/index.html`.
1. Extend `website/tests/test_marketing_pages.py`:
   - Share the one-time Hugo production build in `setUpClass` across both `FilestashAlternativeBuildTests` and a new `UseCasesPageBuildTests` class so test runtime stays fast.
   - Assert `<title>`, canonical URL (`https://sambee.net/use-cases/`), sitemap inclusion, Pagefind `page_kind:site` indexing, `FAQPage` JSON-LD parity, zero `<img>` elements in `<body>` (`body_images == []`), zero stacked `type-*` utilities (`stacked_type_elements == []`), all four section IDs inside `.ledger-shell`, header nav link presence, homepage summary links, and passing `validate_site_ctas()`.
1. Update `website/content/docs/3.0/website-dev-guide/docs-platform/website-and-docs-architecture-overview/index.md` (following the `docs-update` skill) to document `content/use-cases/`, `data/use_cases.yaml`, and `layouts/_default/use-cases.html` alongside comparison pages in the marketing page family.

---

## Complexity, Risk, and Effort Assessment

Overall implementation effort is **moderate** (self-contained within `website/`, no backend, frontend app, or Companion code changes, and zero new npm/Python dependencies). Review these specific areas before implementation:

1. **Responsive HTML/CSS/SVG Schematics (Moderate Complexity — Highest Effort Area):**
   - *Risk:* Fixed-width SVG diagrams often become tiny on `375px` mobile screens or overflow `.ledger-shell` on intermediate tablet widths (`768px–1023px`), and hardcoded SVG hex fills break dark mode.
   - *Mitigation:* Build node boxes and labels as responsive HTML/CSS Grid cards using `@theme` tokens and standard `type-*` classes, and restrict inline `<svg>` elements to small `currentColor` directional connectors (`arrows`, `fork lines`). Test at `375px`, `768px`, `1024px`, and `1280px` in both light and dark themes.
1. **Cross-Page Anchor Validation in `validate-homepage-ctas.py` (Low Complexity, High Value):**
   - *Risk:* If a section ID in `use_cases.yaml` changes later, homepage deep links (`/use-cases/#existing-storage`) would silently pass path-only validation unless cross-page anchor checking is added.
   - *Mitigation:* Add cross-page target anchor parsing in `validate-homepage-ctas.py` with unit tests in `test_marketing_pages.py`.
1. **Typography Utility Guardrail (`stacked_type_elements`):**
   - *Risk:* Schematic labels can tempt authors to combine two `type-*` utilities on one node, which fails `test_marketing_pages.py` and violates the typography architecture.
   - *Mitigation:* Enforce one `type-*` class per element across all new partials and schematics, and validate with `python3 -m unittest discover -s website/tests` plus `cd website && npm run build`.

---

## Verification Checklist (For Implementation Phase)

1. Run `python3 -m unittest discover -s website/tests` from `/workspace` and verify zero failures or warnings.
1. Run `cd website && npm run build` to execute the full production pipeline (`themeGenerator`, `validate-docs-content`, `materialize-inherited-docs`, `hugo --minify`, `generate-managed-redirects`, `pagefind`, `validate-homepage-ctas`, and `validate-docs-output`).
1. Visually inspect `/`, `/use-cases/`, and `/filestash-alternative/` in light and dark modes across mobile and desktop viewports to confirm `.ledger-shell` alignment, header active states, sticky subnav scroll margins, and schematic legibility.
