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
    <source media="(prefers-color-scheme: dark)" srcset="https://media.githubusercontent.com/media/sambee-app/sambee/main/website/assets/images/home/sambee-screenshot-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://media.githubusercontent.com/media/sambee-app/sambee/main/website/assets/images/home/sambee-screenshot.png">
    <img src="https://media.githubusercontent.com/media/sambee-app/sambee/main/website/assets/images/home/sambee-screenshot.png" alt="Sambee browser workspace showing dual-pane browsing, tabs, Quick Navigation (Ctrl+K), SMB shares, and local drives">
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
  <img src="https://media.githubusercontent.com/media/sambee-app/sambee/main/website/assets/images/home/companion-screenshot.png" alt="Sambee Companion application picker showing Excel, LibreOffice Calc, and Visual Studio Code for an .xlsx file" width="420">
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

## Reporting Issues

Use the GitHub issue forms for bug reports and feature requests.

- Search for an existing issue first.
- Include logs and environment details for Companion, SMB, deployment, or browser-specific problems.
- Check the troubleshooting and support reference docs before filing environment-specific bugs.

## Contributing

Contributions are welcome. Read the [contribution guidelines](.github/CONTRIBUTING.md) for the development, validation, documentation, and pull-request workflow. All project participation is subject to the [Code of Conduct](.github/CODE_OF_CONDUCT.md).

## License

[MIT](LICENSE)

## Trademark Notice

Sambee and the Sambee logo are trademarks of Helge Klein and are not licensed under the MIT License. See [TRADEMARKS.md](.github/TRADEMARKS.md).
