# MyWorkDrive Alternative Page Plan

## Purpose

This document defines the strategy, positioning, comparison points, layout reuse, complete draft content, and implementation checklist for the `/myworkdrive-alternative/` page on `sambee.net`.

The page targets IT administrators and technical decision-makers who evaluate MyWorkDrive (or currently run it) to provide VPN-free remote access to SMB file shares, and who want a lighter, self-hosted, open-source alternative without per-user fees or Windows Server/IIS overhead.

---

## Target Audience

### Primary Audience (High Fit for Sambee)
- **Small and mid-sized IT teams** (especially under 20 users, where MyWorkDrive's 20-user Starter minimum creates an immediate cost floor) that want browser and mobile access to existing Windows file servers, NAS devices, or Samba shares.
- **Linux- and Docker-first teams** that do not want to deploy, license, patch, and dedicate a Windows Server running IIS solely as a file gateway.
- **Organizations using OIDC or Microsoft Entra ID** (including Keycloak, Authentik, Authelia, Okta, OneLogin, and Entra ID) without wanting to join an internet-facing gateway to Active Directory or configure Kerberos Constrained Delegation (KCD).
- **Teams with mixed or visual file workloads** (PDFs, Markdown, code, `PSD`, `TIFF`, `HEIC`, `AVIF`, `JXL`, ZIP archives, and large desktop files >4 GiB) that want a faster browser workspace and zero-install mobile viewing.
- **Sovereignty- and budget-conscious organizations** (public sector, education, nonprofits, engineering teams, self-hosters) that require auditable MIT open source with no per-seat subscription or feature tiers.

### Non-Target Audience (Explicitly Disqualify in the Decision Guide)
- Organizations that require **automatic per-user Active Directory + NTFS impersonation** across one shared gateway entry for hundreds of users (MyWorkDrive Active Directory mode with SAML + KCD).
- Teams whose workflows strictly require a **mapped virtual drive letter** (`Z:` in Windows File Explorer or macOS Finder).
- Organizations that require **in-browser Microsoft 365 / Office Online / OnlyOffice co-authoring**.
- Compliance-driven deployments that require **built-in DLP** (watermarks, download/print/clipboard blocking), **external public share links / Entra B2B guest access**, **Syslog/SIEM file-access audit trails**, or **device approval**.
- Organizations that need one gateway across **SharePoint, OneDrive, S3, Azure Blob, and NFS** in addition to SMB.

---

## Positioning & Messaging Strategy

### Core Angle
**"The lightweight, MIT open-source MyWorkDrive alternative for SMB shares and local drives."**

Sambee and MyWorkDrive share the same foundation: leave files on existing SMB storage, avoid cloud migration, and avoid sync databases. From that shared baseline, the two products make opposite architectural choices:

- **MyWorkDrive** is a commercial, proprietary Windows Server/IIS gateway tightly integrated with Windows Active Directory, mapped drives, Microsoft 365 online editing, and enterprise DLP/external sharing.
- **Sambee** is a free, MIT-licensed, single-container Docker workspace focused on fast browser file management, zero-install mobile previews, local-drive access, and native desktop editing with automatic Background Sync—with OIDC SSO, Kerberos, and SMB3 encryption included at no cost.

### Messaging Rules (Non-Negotiable)
1. **Be precise about SMB credentials and NTFS permissions.**
   - Do **not** imply that Sambee performs automatic per-user AD/NTFS impersonation from an OIDC sign-in on a shared connection.
   - State accurately how Sambee works: administrators can configure shared SMB connections (using one configured SMB account plus Sambee roles/read-only mode), and individual users can configure private SMB connections with their own SMB credentials. The SMB server always enforces NTFS/POSIX permissions for the connection's configured SMB account.
   - Note fairly that MyWorkDrive's **Entra ID mode** also accesses Windows file shares via a service account rather than per-user NTFS impersonation, while MyWorkDrive's **Active Directory mode** provides automatic per-user impersonation (requiring a domain-joined Windows server and Kerberos delegation for SSO).
2. **State Companion platform limits honestly.**
   - Browser access works on desktop and mobile (Chrome, Firefox, Safari) with no client installation.
   - Sambee Companion (required for local drives and automatic SMB native desktop editing) currently supports **Windows 11 x64**.
3. **Avoid fragile hardcoded competitor pricing.**
   - Competitor prices can change without notice. Prefer durable structural contrasts (for example, "per-user subscription with seat minimums and paid tiers" vs. "MIT open source with no seat fees or paid editions") instead of pinning exact dollar figures that could go stale.
4. **No outbound links to `myworkdrive.com`.**
   - Follow the same contract enforced for Filestash in [test_marketing_pages.py](../website/tests/test_marketing_pages.py): do not link outbound to the competitor's domain.
5. **Use ASD-STE100 and factual, calm technical language.**
   - Avoid hype or attacks. Let clear architectural differences and honest trade-offs build trust.

---

## Main Comparison Points: Pros & Cons

### Where Sambee Has the Advantage (Pros)

| Area | Sambee | MyWorkDrive |
|---|---|---|
| **License & Cost** | MIT open source; free for personal and commercial use; no seat minimum or feature paywalls. | Proprietary commercial subscription; per-user annual pricing with a 20-user Starter minimum; enterprise controls gated to higher tiers. |
| **Server Stack & Operations** | Single Linux Docker container behind your existing reverse proxy; web-based admin UI; signed images (Cosign) + published SBOM. | Dedicated Windows Server (2016–2025) + IIS + .NET/C++; cannot share server with other IIS/.NET/Exchange roles; no Linux or Docker server; admin panel restricted to local server desktop (`127.0.0.1:8358`). |
| **Active Directory Attack Surface** | No domain join required on the gateway; no Kerberos Constrained Delegation (protocol transition) required on an internet-facing server. | AD mode with SAML SSO requires a domain-joined Windows server trusted for Constrained Delegation (`Use any authentication protocol` to `cifs`). |
| **Browser Workspace UX** | Dual-pane file manager, persistent folder tabs, `Ctrl+K` quick directory jump, live search, live SMB folder change updates, virtual ZIP browsing, WYSIWYG Markdown tables, CodeMirror text/code editor. | Traditional web file manager; Windows Search/dtSearch available in AD mode only (not available in Entra ID mode). |
| **Rich Previews & Mobile** | On-the-fly previews for `PSD`, `AI`, `EPS`, `TIFF`, `HEIC`, `JXL`, `AVIF`, and searchable PDFs in any mobile or desktop browser—zero mobile app to install or manage. | Requires iOS/Android mobile apps for full mobile experience (or mini mobile web view); downloaded mobile files do not sync back. |
| **Heavy / Design Desktop Files** | Companion on Windows 11 x64 opens any installed app (Word, Excel, Photoshop, LibreOffice), streams transfers >4 GiB over WebSocket, and automatically syncs saves back in the background with content-hash conflict detection. | Mapped-drive client docs explicitly state that opening/editing design files, databases, programs, and very large files is not supported. |
| **Unified SMB + Local Drives** | Browse local workstation drives side by side with SMB shares in one dual-pane browser workspace (with Companion). | Remote storage gateway only; does not unify local workstation drive management in the browser UI. |

### Where MyWorkDrive Has the Advantage (Cons / Trade-offs)

| Area | MyWorkDrive | Sambee |
|---|---|---|
| **Automatic Per-User AD/NTFS Pass-Through** | In AD mode, admins publish one share and MyWorkDrive impersonates each signed-in AD user automatically (including via KCD for SAML SSO). | Admin shared connections use one configured SMB account; per-user SMB identities require each user to configure a private connection with their own SMB credentials. |
| **Mapped Virtual Drive Letter** | Native mapped-drive clients for Windows (x64) and macOS (`Z:` in Explorer / Finder). | Browser workspace + desktop app launch via Companion; no virtual drive letter mount. |
| **In-Browser Office Co-Authoring** | Supports Microsoft 365 / Office Online Server / OnlyOffice web editing and co-authoring. | Uses installed desktop apps on Windows (via Companion) for Office files; built-in browser editors handle Markdown, code, and plain text. |
| **DLP & Compliance Controls** | Enterprise DLP (watermarks, download/print/clipboard blocking, view-only), device approval, and Syslog/SIEM file-access audit trails. | Focuses on transport, session, and supply-chain security (OIDC, Kerberos, SMB signing/SMB3 encryption, revocable sessions, Cosign/SBOM); no DLP, DRM, or SIEM file-access audit suite. |
| **External Guest / Public Sharing** | Password-protected/expiring public links and native Entra B2B guest access. | Authenticated users (or trusted-perimeter mode) only; no anonymous public share links. |
| **Multi-Protocol Cloud Gateways** | Connects to SharePoint, OneDrive, Azure Files/Blob, S3, and NFS in addition to SMB. | Focused strictly on SMB2/SMB3 shares and local drives. |
| **Built-In Tunneling** | Optional Cloud Web Connector (Cloudflare Tunnel on `*.myworkdrive.net`) with no inbound port setup. | Self-hosted behind your own reverse proxy or tunnel (for example Caddy, Traefik, Nginx, or your own Cloudflare Tunnel). |
| **macOS Desktop Native Editing** | Mapped drive available on macOS 12+ (for supported file types). | Browser access works on macOS; Companion native desktop save-back is currently Windows 11 x64 only. |

---

## Layout & Component Reuse (Zero New Elements)

This page reuses the exact comparison page architecture already built for `/filestash-alternative/`. Do **not** add new Hugo layouts, partials, CSS classes, diagrams, comparison matrices, or screenshots.

### Layout Pipeline
- **Content file:** `website/content/myworkdrive-alternative/index.md` (mirroring [website/content/filestash-alternative/index.md](../website/content/filestash-alternative/index.md))
  - `layout = "comparison"` → renders [website/themes/sambee/layouts/_default/comparison.html](../website/themes/sambee/layouts/_default/comparison.html)
  - `data_key = "myworkdrive_alternative"` → loads `website/data/myworkdrive_alternative.yaml`
- **Data file:** `website/data/myworkdrive_alternative.yaml` (mirroring [website/data/filestash_alternative.yaml](../website/data/filestash_alternative.yaml))

### Exact Section-by-Section Element Reuse

| Order | Partial | Data Key | Section ID | Purpose |
|---|---|---|---|---|
| Head | `partials/marketing/faq-jsonld.html` | `faq.items` | — | Emits `FAQPage` JSON-LD matching visible FAQ items. |
| 1 | `partials/marketing/hero-split.html` | `hero` | — | Kicker, `<h1>` title, lead paragraph, 1 primary anchor CTA (`hero-try-sambee` → `#test-drive`). No `drivers` grid. |
| 2 | `partials/marketing/subnav.html` | `subnav` | — | 4 sticky anchor links: `Best Fit`, `Why Teams Switch`, `5-Min Test Drive`, `FAQ`. |
| 3 | `partials/marketing/fit-split.html` | `fit` | `fit` | 2 qualification cards: `Switch to Sambee if you want...` (4 bullets) vs. `Keep MyWorkDrive if you need...` (4 bullets). |
| 4 | `partials/marketing/chapter-list.html` | `pillars` | `pillars` | 4 architectural difference chapters (`eyebrow`, `title`, `lead`, 3 `points` each) inside `.ledger-shell.ledger-section`. |
| 5 | `partials/marketing/test-drive.html` | `test_drive` | `test-drive` | Evaluation copy, 3 assurances, 2 CTAs (`Deployment Guide` + `View on GitHub`), and `docker-compose.yml` code panel. |
| 6 | `partials/marketing/faq.html` | `faq` | `faq` | Narrow-measure `<details>`/`<summary>` technical FAQ with 6 questions and plain-text-clean answers. |

---

## Detailed Page Specification

### 1. Content File (`website/content/myworkdrive-alternative/index.md`)

```toml
+++
title = "MyWorkDrive Alternative for SMB Shares & Local Drives"
description = "Replace heavy Windows/IIS file gateways with Sambee, a free MIT open-source Docker workspace for SMB shares and local drives with OIDC SSO and native desktop editing."
layout = "comparison"
data_key = "myworkdrive_alternative"
+++
```

*(Note: Do not append `| Sambee` to `title`; the base layout adds it automatically to produce `MyWorkDrive Alternative for SMB Shares & Local Drives | Sambee`.)*

### 2. Data File (`website/data/myworkdrive_alternative.yaml`)

```yaml
hero:
  enabled: true
  kicker: SAMBEE VS. MYWORKDRIVE
  title: "Sambee: The Open-Source MyWorkDrive Alternative for SMB Shares"
  lead: >-
    Give your team fast browser and mobile access to existing SMB shares—without a dedicated Windows Server, IIS, or per-user subscription fees. Sambee runs in one Linux Docker container, keeps your files where they live, and is 100% free under the MIT license.
  ctas:
    - id: hero-try-sambee
      label: Try Sambee
      kind: primary
      target:
        type: anchor
        id: test-drive

subnav:
  enabled: true
  aria_label: Comparison sections
  items:
    - id: subnav-fit
      label: Best Fit
      target:
        type: anchor
        id: fit
    - id: subnav-pillars
      label: Why Teams Switch
      target:
        type: anchor
        id: pillars
    - id: subnav-test-drive
      label: 5-Min Test Drive
      target:
        type: anchor
        id: test-drive
    - id: subnav-faq
      label: FAQ
      target:
        type: anchor
        id: faq

fit:
  enabled: true
  id: fit
  eyebrow: DECISION GUIDE
  title: Choose the Right Tool for Your Infrastructure
  intro: >-
    Both MyWorkDrive and Sambee provide VPN-free access to existing SMB shares without data migration. Their architecture, licensing, and client workflows differ sharply.
  sambee:
    title: Switch to Sambee if you want...
    items:
      - "**Single-container Linux Docker deployment** behind your own reverse proxy—no dedicated Windows Server, IIS, or desktop-only admin console."
      - "**MIT open source with zero seat minimums**, including OIDC single sign-on, Kerberos, SMB3 encryption, and Cosign-signed container images."
      - "**A modern browser workspace for desktop and mobile**, with dual panes, persistent tabs, `Ctrl+K` quick jump, virtual ZIP browsing, and zero mobile apps to install."
      - "**Native desktop editing for heavy files** on Windows 11 with automatic Background Sync and streaming transfers above 4 GiB, plus local drives side by side."
  competitor:
    title: Keep MyWorkDrive if you need...
    items:
      - "**Automatic per-user Active Directory and NTFS impersonation** on a single shared file server connection (MyWorkDrive AD mode with Kerberos delegation)."
      - "**Mapped virtual drive letters** (`Z:`) inside Windows File Explorer or macOS Finder."
      - "**In-browser Microsoft 365, Office Online, or OnlyOffice** editing and simultaneous co-authoring."
      - "**Enterprise DLP, external guest sharing, or cloud gateways**, including watermarking, public links, Entra B2B guests, Syslog audit trails, or SharePoint/S3/Azure Blob access."

pillars:
  enabled: true
  id: pillars
  eyebrow: ARCHITECTURAL DIFFERENCES
  title: Four Reasons Teams Switch to Sambee
  intro: How Sambee's container architecture, open license, and browser-first workflow reduce cost and operational complexity.
  chapters:
    - eyebrow: DEPLOYMENT & OPERATIONS
      title: One Linux Container. No Dedicated Windows Server.
      lead: Deploy Sambee in minutes on existing Linux or Docker hosts without maintaining an IIS gateway.
      points:
        - "**Single Docker container**: Run Sambee behind your existing reverse proxy (such as Caddy, Traefik, or Nginx) without a dedicated Windows Server license or IIS maintenance."
        - "**Web-based administration**: Manage connections, OIDC authentication, SMB policy, and System Health from your browser—not only from a local Windows server desktop."
        - "**Zero migration, live storage**: Connect directly to Windows file servers, NAS devices, and Samba shares over SMB2/SMB3 with live folder change updates."
    - eyebrow: LICENSING & IDENTITY
      title: MIT Open Source. No Seat Minimums or SSO Paywalls.
      lead: Run the full release for 5 users or 500 without annual per-user subscriptions.
      points:
        - "**No seat minimums**: Small teams, schools, nonprofits, and departments get full access without buying unused seats."
        - "**OIDC single sign-on included**: Connect Microsoft Entra ID, Keycloak, Authentik, Authelia, Okta, or OneLogin and map IdP groups to Administrator, Editor, and Viewer roles."
        - "**Clear credential control**: Configure admin-managed shared SMB connections or let individual users add private connections with their own SMB credentials."
    - eyebrow: SECURITY & SOVEREIGNTY
      title: Smaller Attack Surface. Verifiable Open Code.
      lead: Keep full control over your perimeter and supply chain without joining a public gateway to Active Directory.
      points:
        - "**No AD delegation on the gateway**: Avoid exposing a domain-joined Windows/IIS server trusted for Kerberos Constrained Delegation on the internet."
        - "**End-to-end SMB protection**: Enforce Kerberos authentication, mandatory SMB message signing, SMB3 encryption, and revocable server-side sessions."
        - "**Auditable supply chain**: Inspect the MIT source code, verify container images with Cosign signatures, and review published software bills of materials (SBOMs)."
    - eyebrow: DESKTOP & MOBILE WORKFLOWS
      title: Fast Browser Workspace. Native Apps for Heavy Files.
      lead: Handle daily file work in any browser and open large or specialized files in installed Windows desktop apps.
      points:
        - "**Zero-client mobile access**: Browse shares, swipe through `HEIC`, `PSD`, `TIFF`, and `AVIF` images, search inside PDFs, and inspect ZIP archives from any phone or tablet browser."
        - "**Built for daily speed**: Use dual panes, persistent folder tabs, `Ctrl+K` directory jump, live search, WYSIWYG Markdown tables, and a CodeMirror text/code editor."
        - "**Background Sync for native editing**: With Sambee Companion on Windows 11, open Word, Excel, LibreOffice, or Photoshop files directly from SMB shares; saves sync back automatically with conflict checks and >4 GiB streaming support."

test_drive:
  enabled: true
  id: test-drive
  eyebrow: 5-MINUTE EVALUATION
  title: Test Sambee Beside MyWorkDrive
  body: >-
    Sambee connects directly to the files already on your SMB server. Keep MyWorkDrive running, start Sambee in Docker on an available port such as 8000, and compare both interfaces on the same share.
  assurances:
    - Connect to an existing Windows file server or NAS share without changing NTFS or share permissions.
    - No file import, sync database, Windows Server VM, or Active Directory schema change is required.
    - Start safely with read-only SMB credentials or a read-only Sambee connection to evaluate browsing and previews first.
  ctas:
    - id: test-drive-deploy-guide
      label: Deployment Guide
      kind: primary
      target:
        type: docs
        book: admin-guide
        section: installation-and-deployment
        page: deploy-sambee-with-docker
    - id: test-drive-github
      label: View on GitHub
      kind: secondary
      href: https://github.com/sambee-app/sambee
  code_filename: docker-compose.yml
  code_lang: yaml
  code: |
    services:
      sambee:
        image: ghcr.io/sambee-app/sambee:stable
        restart: unless-stopped
        volumes:
          - ./data:/app/data
        ports:
          - 8000:8000

faq:
  enabled: true
  id: faq
  eyebrow: TECHNICAL FAQ
  title: Common Questions from MyWorkDrive Evaluators
  items:
    - question: Does Sambee require a Windows Server or Active Directory domain join?
      answer: >-
        No. Sambee runs as a single Linux Docker container behind your reverse proxy and connects to Windows file servers, NAS devices, and Samba shares over SMB2 or SMB3. You do not need IIS, a dedicated Windows Server license, or a domain-joined gateway.

    - question: How does Sambee handle Windows NTFS permissions compared to MyWorkDrive?
      answer: >-
        Sambee always connects to the SMB server using the credentials configured on each connection, so the file server enforces NTFS or POSIX permissions for that account. Administrators can publish shared connections for all users (with Sambee roles and optional read-only mode), and individual users can add private connections with their own SMB credentials. Unlike MyWorkDrive Active Directory mode, Sambee does not automatically impersonate each signed-in user through Kerberos delegation on a single shared connection.

    - question: Can Sambee replace MyWorkDrive's mapped network drive client?
      answer: >-
        Sambee does not mount a virtual drive letter in Windows File Explorer or macOS Finder. Instead, it gives users a fast dual-pane browser workspace on any operating system, plus optional Sambee Companion on Windows 11 to browse local drives and open SMB files in installed desktop applications with automatic Background Sync. If your users must work through a mapped drive letter, MyWorkDrive is a better fit.

    - question: How do users edit Office or design files without Microsoft 365 Online?
      answer: >-
        On Windows 11 desktops, pair Sambee Companion and press Ctrl+Enter to open a file from an SMB share in its installed desktop app, such as Microsoft Word, Excel, LibreOffice, or Adobe Photoshop. Companion tracks edits automatically in the background, locks the file during save-back, checks content hashes for conflicts, and streams large files back to the share. Built-in browser editors handle Markdown, code, and plain text on any OS.

    - question: Does Sambee support public share links, Entra B2B guests, or DLP watermarks?
      answer: >-
        No. Sambee is designed for authenticated access to internal SMB shares and local drives. It does not include anonymous public share links, Entra B2B guest portals, watermarking, or download/print-blocking DLP. Keep MyWorkDrive if external guest sharing or DLP controls are mandatory.

    - question: Is OIDC single sign-on really free in Sambee, including with Microsoft Entra ID?
      answer: >-
        Yes. Sambee is licensed under the MIT license with no seat minimums, annual subscriptions, or paid feature tiers. OIDC single sign-on (including Entra ID, Keycloak, Authentik, Authelia, Okta, and OneLogin), identity-provider group role mapping, Kerberos, and SMB3 encryption are included for personal and commercial use.
```

*(Note on FAQ #4: avoid backticks around `Ctrl+Enter` if you want zero extra formatting tags, or verify `test_faq_json_ld_matches_visible_questions_and_answers` — `filestash_alternative.yaml` uses `` `Ctrl+Enter` `` and passes because `faq-jsonld.html` runs `markdownify | plainify | htmlUnescape` while the test strips `<[^>]+>` from visible HTML. Both plain `Ctrl+Enter` and `` `Ctrl+Enter` `` pass the test.)*

---

## Repository Integration Checklist

When implementing this plan, update these files and nothing else outside this scope:

1. **Create content page:** `website/content/myworkdrive-alternative/index.md`
2. **Create data file:** `website/data/myworkdrive_alternative.yaml`
3. **Add footer comparison link:** [website/config/_default/params.toml](../website/config/_default/params.toml)
   ```toml
   [[footer.comparisons]]
   label = "MyWorkDrive Alternative"
   url = "/myworkdrive-alternative/"
   ```
4. **Register CTA markers:** [website/scripts/validate-homepage-ctas.py](../website/scripts/validate-homepage-ctas.py)
   - Add `EXPECTED_MYWORKDRIVE_MARKETING_LINKS` (exact same 7 marker IDs as `EXPECTED_FILESTASH_MARKETING_LINKS`).
   - Add a `PageLinkSpec` for `myworkdrive-alternative` pointing to `myworkdrive-alternative/index.html`.
5. **Add automated build contract tests:** [website/tests/test_marketing_pages.py](../website/tests/test_marketing_pages.py)
   - Add `MyWorkDriveAlternativeBuildTests` mirroring `FilestashAlternativeBuildTests`:
     - Exact `<title>` (`MyWorkDrive Alternative for SMB Shares & Local Drives | Sambee`) and canonical URL (`https://sambee.net/myworkdrive-alternative/`), with no `| Sambee | Sambee`.
     - Sitemap inclusion and Pagefind indexing (`page_kind:site`, `data-pagefind-body`).
     - `FAQPage` JSON-LD matches visible FAQ questions and answers (6 items).
     - All 7 `data-marketing-link` anchors and button classes resolve correctly.
     - `#test-drive` renders `docker-compose.yml` with `ghcr.io/sambee-app/sambee:stable`.
     - Section IDs are exactly `["fit", "pillars", "test-drive", "faq"]`, 4 `.marketing-pillar` articles inside `.ledger-shell.ledger-section`, zero body `<img>` elements, and **no outbound `href` to `myworkdrive.com`**.
     - Zero stacked semantic typography utilities and CTA validator passes.
6. **Update website developer documentation** (follow the `docs-update` skill):
   - Update [website/content/docs/3.0/website-dev-guide/docs-platform/website-and-docs-architecture-overview/index.md](../website/content/docs/3.0/website-dev-guide/docs-platform/website-and-docs-architecture-overview/index.md) (or create the 4.0 override if appropriate per the `docs-update` workflow) to list `myworkdrive-alternative/` and `myworkdrive_alternative.yaml` alongside `filestash-alternative/`.

---

## Validation Commands

Run from `website/` after implementation:

```bash
python3 -m unittest tests/test_marketing_pages.py
```

And visually verify in a local Hugo dev server that:
- All 6 sections render inside `.ledger-shell` / `.ledger-section` with 1px side borders and proper light/dark theme contrast.
- Sticky subnav anchors scroll cleanly to `#fit`, `#pillars`, `#test-drive`, and `#faq`.
- Footer displays both `Filestash Alternative` and `MyWorkDrive Alternative` cleanly on desktop and mobile widths.

---

## Risks & Review Points Before Implementation

1. **SMB credentials / NTFS framing:** Verify that the wording in Fit, Pillar 2, and FAQ #2 matches your preferred tone for explaining shared vs. private SMB connections (without confusing readers or overselling AD impersonation).
2. **Footer growth:** Adding a second `[[footer.comparisons]]` item works cleanly with the current footer nav (`aria-label="Comparisons"`). If you add more comparison pages later, check mobile footer wrapping.
3. **Ongoing accuracy:** Review the page whenever Sambee adds macOS/Linux Companion support, external sharing, or per-user AD/Kerberos delegation—or if MyWorkDrive ships a Linux/Docker server—so the "Keep MyWorkDrive if..." list stays accurate.
