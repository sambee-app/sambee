# Demo Video Integration Plan

## Purpose

This plan describes how to integrate the 20-second Sambee 4.0 native-editing demo video across `sambee.net` and the GitHub repository, and how to add a simple, reusable video pipeline for future short feature demos.

### Approved Placements

1. `sambee.net` homepage — **Companion** section (`Extend Sambee to the local desktop`)
2. GitHub `README.md` — **Sambee Companion (Optional Desktop Extension)** section
3. Version 4.0 User Guide — **Edit Files in Desktop Apps**
4. Version 4.0 Release Notes — **What's New** on `sambee.net` and the GitHub `v4.0` Release page

## Media Hosting Decision

### Question: Should we host videos on Git LFS only and play directly from there?

**Short answer:** Store the source `.mp4` files in Git LFS, **but play them from `sambee.net` (Cloudflare Pages), not directly from GitHub's Git LFS URL (`media.githubusercontent.com`)**. For GitHub `README.md` and Release notes, upload the `.mp4` once via GitHub's web editor (`github.com/user-attachments/assets/...`).

### Why this split is the simplest and cleanest setup

| Target | Where the video lives | Where browsers play it from | Why |
| --- | --- | --- | --- |
| `sambee.net` (homepage + docs) | Tracked in Git LFS under `website/assets/videos/` | Served from `https://sambee.net/videos/...` via Cloudflare Pages | Same-origin, HTTP/2 CDN edge caching, `Accept-Ranges: bytes` seeking, zero third-party tracking, and visitor playback uses **zero** GitHub LFS bandwidth quota. |
| GitHub (`README.md` + Releases) | Uploaded once through GitHub's web UI | Served inline from `https://github.com/user-attachments/assets/...` | GitHub's Markdown sanitizer strips `<video>` tags pointing to repo or LFS URLs. Only GitHub user-attachment URLs render a native inline video player. |

### Why not play directly from Git LFS (`media.githubusercontent.com`)?

1. **GitHub LFS bandwidth quota:** Every website visitor who plays the video would consume your monthly GitHub LFS bandwidth cap. If that cap is exceeded, GitHub blocks LFS downloads across the repository, including CI builds in `.github/workflows/website-deploy.yml`.
2. **Not a streaming CDN:** `media.githubusercontent.com` adds redirects and is built for raw Git file retrieval, not web video playback or consistent byte-range seeking.
3. **Broken in GitHub Markdown:** GitHub does not render inline players for `media.githubusercontent.com` video URLs in `README.md`.

### Size and Scale Limits

- Your current 20-second clip (`sambee-native-editing.mp4`) is **2.32 MB** (`2,320,451` bytes).
- Cloudflare Pages enforces a **25 MiB per-file limit**. Short 15–30 second clips at 2–5 MB fit easily with a large safety margin.
- `.github/workflows/website-deploy.yml` already caches `.git/lfs`, so CI builds do not re-download unchanged LFS objects on every run.
- This setup scales cleanly to roughly **20–50 short clips** with zero extra infrastructure. If the video library grows much larger later (or needs files over 25 MiB), moving playback to Cloudflare R2 (`media.sambee.net`) only requires changing URL resolution inside one shared Hugo partial.

## Manual Steps Summary (Owner: Helge)

Every step that requires your manual action is also tagged **`[MANUAL]`** in the phased plan below:

1. **[MANUAL] Provide the source MP4 file** (`native-editing-background-sync.mp4`), or confirm whether the agent may download the copy currently published at `https://helgeklein.com/videos/2026/12/sambee-native-editing.mp4`.

A: you may download

2. **[MANUAL] Decide playback defaults** before implementation:
   - Click-to-play with a poster frame (`preload="metadata"`, recommended default) vs. muted autoplay (`autoplay muted playsinline`).
   - Whether to extract a poster PNG frame from the video (for example, showing the PSD preview and Affinity window side by side) or supply a custom poster image.

A:

- Click to play with poster frame, as recommended
- I placed a poster image in the root of this repo (`sambee-native-editing - poster, thumbnail.png`). Move it away from there.

3. **[MANUAL] Upload the MP4 to GitHub** via the GitHub web editor (for example, by dragging the `.mp4` into the GitHub `v4.0` release editor or a draft README edit) to generate the `https://github.com/user-attachments/assets/<uuid>` URL, and share or paste that URL for `README.md`.

A: https://github.com/user-attachments/assets/39611116-b4b7-46ef-acb2-875cdfacaa7f

4. **[MANUAL] Update the GitHub `v4.0` Release notes** (and optional GitHub Discussions announcement) with the uploaded video URL.

A: done

5. **[MANUAL] Visually inspect the local preview** (`npm --prefix website run dev`) across desktop, mobile, light mode, and dark mode, especially the redesigned homepage Companion layout.
6. **[MANUAL] Commit and push** the changes, then verify live playback on `https://sambee.net`, GitHub `README.md`, and the GitHub `v4.0` Release page.

## Target Asset Structure and Encoding Rules

### File Locations

```text
website/assets/videos/native-editing-background-sync.mp4
website/assets/images/videos/native-editing-background-sync-poster.png
website/assets/images/videos/generated/native-editing-background-sync-poster_*w.webp
```

Why `website/assets/videos/` instead of `website/static/videos/`:

- Hugo resolves files in `website/assets/videos/` with `resources.Get` and applies `fingerprint`, so every built URL is cache-busted (matching `website/assets/images/`).
- Because URLs are fingerprinted, `website/static/_headers` can safely set `Cache-Control: public, max-age=31536000, immutable` on `/videos/*` without stale-cache risk if a video is replaced later.
- Hugo fails the build immediately (`errorf`) if a page references a missing video path.
- `website/scripts/validate-webp-assets.py` scans only `website/assets/images/`, so storing `.mp4` files in `website/assets/videos/` avoids false validation errors while poster PNGs under `website/assets/images/videos/` automatically reuse the existing WebP generation and validation workflow.

### Recommended Video Encoding Standard (For This Clip and Future Clips)

- **Container & codec:** MP4 (`H.264` / `avc1`, `yuv420p` pixel format for broad Safari/Firefox/Chrome compatibility)
- **Web optimization:** `moov` atom moved to the start of the file (`ffmpeg -movflags +faststart`) for immediate startup and scrubbing
- **Audio:** Omit audio track (`-an`) for silent UI clips to reduce file size
- **Target size:** 1–5 MiB for 15–30 second clips; **hard limit < 25 MiB** (Cloudflare Pages limit)

## Reusable Hugo Component Architecture

To keep marketing pages and docs pages DRY and make future videos effortless to add:

### 1. Shared Partial: `website/themes/sambee/layouts/partials/components/demo-video.html`

Inputs:

- `Src` *(required)* — path relative to `website/assets/`, e.g. `videos/native-editing-background-sync.mp4`
- `Poster` *(optional)* — path relative to `website/assets/`, e.g. `images/videos/native-editing-background-sync-poster.png` (resolved to a fingerprinted WebP derivative from `generated/`, reusing the same lookup logic as `responsive-image.html`)
- `Caption` *(optional)* — short explanatory text rendered in `<figcaption>`
- `Title` / `AriaLabel` *(optional)* — accessible label for the `<video>` element
- `Autoplay` *(optional, default `false`)* — when `true`, adds `autoplay muted loop` and `preload="auto"`; when `false`, uses `controls playsinline preload="metadata"`
- `Class` *(optional)* — extra container class for layout-specific framing (for example, homepage vs. docs article)

Defensive checks inside the partial:

- Call `errorf` if `Src` is missing or `resources.Get` returns nil.
- Call `errorf` if `Poster` is supplied but its generated WebP derivative is missing.
- Always render `controls` and `playsinline` so playback works on iOS Safari and desktop browsers alike.

### 2. Shared Docs Shortcode: `website/themes/sambee/layouts/shortcodes/video.html`

A thin wrapper around `partials/components/demo-video.html` so docs authors write only:

```markdown
{{</* video
  src="videos/native-editing-background-sync.mp4"
  poster="images/videos/native-editing-background-sync-poster.png"
  caption="Real-time demo: preview a PSD in Sambee, edit and save in Affinity, and watch Background Sync update the share automatically."
*/>}}
```

## Detailed Implementation Phases

### Phase 1: Media Storage, Git LFS, and Headers

1. **`[AGENT]` Update `.gitattributes`:**
   Add Git LFS tracking for video assets:
   ```gitattributes
   website/assets/videos/** filter=lfs diff=lfs merge=lfs -text
   ```
   *(Note: `.github/workflows/website-deploy.yml` keys its `.git/lfs` cache on `hashFiles('.gitattributes')`, so updating `.gitattributes` refreshes the CI LFS cache automatically.)*

2. **`[AGENT]` Update `website/static/_headers`:**
   Add long-lived immutable caching for fingerprinted videos:
   ```text
   /videos/*
     Cache-Control: public, max-age=31536000, immutable
   ```

3. **`[MANUAL]` Add the source MP4 file:**
   Place the finalized video at `website/assets/videos/native-editing-background-sync.mp4` (or authorize the agent to fetch `https://helgeklein.com/videos/2026/12/sambee-native-editing.mp4` and verify its `faststart` layout and codecs).

4. **`[MANUAL]` Approve or supply the poster image:**
   Either supply a custom 16:9 PNG at `website/assets/images/videos/native-editing-background-sync-poster.png` or approve a frame extracted from the video.

5. **`[AGENT]` Generate WebP derivatives for the poster image:**
   Run `npm --prefix website run images:generate` and verify outputs under `website/assets/images/videos/generated/`.

### Phase 2: Reusable Hugo Video Partial, Shortcode, Styling, and Validation

1. **`[AGENT]` Create `website/themes/sambee/layouts/partials/components/demo-video.html`:**
   Implement fingerprinted MP4 resolution, optional fingerprinted WebP poster resolution, accessible labels, and `<figure>` / `<figcaption>` markup.

2. **`[AGENT]` Create `website/themes/sambee/layouts/shortcodes/video.html`:**
   Pass shortcode parameters (`src`, `poster`, `caption`, `title`, `autoplay`) directly to `components/demo-video.html`.

3. **`[AGENT]` Style the video component:**
   - Add `.demo-video`, `.demo-video__frame`, `.demo-video__player`, and `.demo-video__caption` styles in `website/themes/sambee/assets/css/content.css` (or `shared.css` so both docs and homepage share one definition).
   - Use existing Sambee theme border and surface tokens (`clr-rule-soft`, `clr-surface-low`, dark-mode equivalents), `aspect-video` sizing to prevent layout shift, and clean spacing.

4. **`[AGENT]` Add automated video asset validation:**
   Add `website/scripts/validate-video-assets.py` (invoked by `website/scripts/build-website.py` and covered by `website/tests/`):
   - Fail if any file under `website/assets/videos/` is an unpulled Git LFS pointer (starts with `version https://git-lfs.github.com/spec/v1`).
   - Fail if any video file exceeds Cloudflare Pages' 25 MiB limit (26,214,400 bytes), or warn above a configurable soft ceiling (for example, 10 MiB).
   - Fail if an unexpected non-video extension is placed in `website/assets/videos/`.
   - Add a build output test in `website/tests/test_marketing_pages.py` or `website/tests/test_website_build.py` verifying that the built homepage and 4.0 docs pages emit `<video>` elements with fingerprinted `/videos/` paths that exist in the built output directory.

### Phase 3: Placement 1 — Homepage Companion Section (`sambee.net`)

1. **`[AGENT]` Update `website/data/homepage.yaml`:**
   Under `companion:`, add a `preview_video` block alongside (or replacing) `preview_image`:
   ```yaml
   preview_video:
     src: videos/native-editing-background-sync.mp4
     poster: images/videos/native-editing-background-sync-poster.png
     title: Real-time demo of Sambee native desktop editing with Background Sync
     caption: >-
       Real-time demo: preview a PSD in Sambee, edit and save in Affinity, and
       watch Background Sync update the share automatically.
   ```
   Also refresh the Companion copy bullets in `homepage.yaml` if needed so they reflect Background Sync clearly (for example, `"sync saved changes back automatically"`).

2. **`[AGENT]` Update `website/themes/sambee/layouts/partials/home/companion.html` and `website/themes/sambee/assets/css/homepage.css`:**
   - **Important layout adjustment:** Currently `.home-companion` uses a 3:2 two-column split (`lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]`) designed for the tall, narrow `companion-screenshot.png` dialog (~388px wide). A 16:9 widescreen desktop recording squeezed into 388px becomes ~388×218px and hard to read.
   - Add a video-aware layout modifier (`.home-companion--video`) when `preview_video` is configured:
     - Keep the Companion text, bullets, and primary CTA cleanly arranged in the upper band of `.home-companion`.
     - Render the 16:9 video showcase in a full-width panel directly below it inside the same `.shell-section.ledger-shell.ledger-section.home-companion` container, separated by a 1px horizontal rule and staying strictly inside the 1131px ledger shell borders.
   - Keep the `preview_image` fallback path intact in `companion.html` when `preview_video` is not set.
   - Keep `website/assets/images/home/companion-screenshot.png` until Phase 5 confirms nothing else references it (currently `README.md` uses it).

### Phase 4: Placements 3 & 4 — Version 4.0 Documentation and Website Dev Guide

1. **`[AGENT]` Embed the video in `website/content/docs/4.0/user-guide/use-local-drives-and-desktop-apps/edit-files-in-desktop-apps/index.md`:**
   Add the `{{< video ... >}}` shortcode near the top of the page (right below the intro paragraph, before `## Requirements`) so visitors arriving from `/use-cases/`, `What's New`, or search see the real-time workflow immediately.

2. **`[AGENT]` Embed the video in `website/content/docs/4.0/release-info/news-and-changes/whats-new/index.md`:**
   Add the `{{< video ... >}}` shortcode under `## Automatic Background Sync for Desktop Apps`, right after the opening paragraph and before the bullet list.

3. **`[AGENT]` Update Website Dev Guide documentation (earliest applicable version `0.7` so inheritance propagates to `4.0`):**
   - `website/content/docs/0.7/website-dev-guide/authoring-and-tooling/docs-shortcodes/index.md`: Document the new `video` shortcode, its parameters, and an example.
   - `website/content/docs/0.7/website-dev-guide/site-systems/media-publishing-workflow/index.md`: Document `website/assets/videos/`, Git LFS tracking, encoding standards, the 25 MiB Cloudflare Pages file limit, and optional poster images under `website/assets/images/videos/`.

4. **`[AGENT]` Refresh derived docs artifacts:**
   Run `python3 scripts/update-docs-derived-artifacts.py` to update `website/meta/docs-reports/docs-structure-report.html`.

### Phase 5: Placements 2 & 4 (GitHub) — `README.md` and `v4.0` Release Notes

1. **`[MANUAL]` Upload the MP4 to GitHub to obtain a user-attachment URL:**
   - Open GitHub in your browser (for example, edit the `v4.0` release draft or open a temporary preview box in an issue/PR without submitting).
   - Drag and drop `native-editing-background-sync.mp4` into the Markdown editor.
   - Wait for GitHub to finish uploading and copy the resulting URL (`https://github.com/user-attachments/assets/<uuid>`).

2. **`[MANUAL]` (or `[AGENT]` after you paste the URL) Update `README.md`:**
   - Under `## Sambee Companion (Optional Desktop Extension)`, replace the static `companion-screenshot.png` `<p align="center">...</p>` block with the GitHub user-attachment video URL on its own line (so GitHub renders its native inline player), preceded or followed by a concise caption:
     > *Real-time 20-second demo: preview a PSD in Sambee, edit and save in Affinity, and watch Background Sync update the share automatically.*
   - While updating that section, update the platform note on line 119 from `Windows 11 (x64)` to `Windows 11 (x64 and ARM64)` so it matches version 4.0.

3. **`[MANUAL]` Update the GitHub `v4.0` Release notes (and optional Discussion):**
   - Paste the same `https://github.com/user-attachments/assets/<uuid>` URL under the Background Sync highlight in the GitHub `v4.0` Release page.
   - Optionally include it in a pinned GitHub Discussions announcement for 4.0.

### Phase 6: Verification and Deployment

1. **`[AGENT]` Run automated checks:**
   - `npm --prefix website run images:validate`
   - `python3 website/scripts/validate-video-assets.py`
   - `npm --prefix website run docs:validate`
   - `python3 website/scripts/docs-report.py --check`
   - `npm --prefix website run build:deploy`
   - `python3 -m unittest discover -s website/tests`

2. **`[MANUAL]` Visual and browser review:**
   - Run `npm --prefix website run dev` and inspect:
     - Homepage Companion section on desktop (>=1024px) and mobile (<768px), in both light and dark themes
     - `4.0` **What's New** page
     - `4.0` **Edit Files in Desktop Apps** page
   - Confirm video playback, scrubbing/seeking, fullscreen toggle, and poster display in Chromium and Firefox (and Safari/mobile if available).

3. **`[MANUAL]` Commit, push, and verify production:**
   - Confirm `git lfs status` shows the `.mp4` and poster image tracked as LFS pointers before committing.
   - Commit and push to `main`, wait for `.github/workflows/website-deploy.yml` to succeed, and verify:
     - Video plays smoothly on `https://sambee.net/`, `https://sambee.net/docs/release-info/news-and-changes/whats-new/`, and `https://sambee.net/docs/user-guide/use-local-drives-and-desktop-apps/edit-files-in-desktop-apps/`
     - Inline video player renders properly on the GitHub repository `README.md` and `v4.0` Release page.

## Risks, Complexity, and Trade-Offs

1. **Homepage Companion layout redesign (Moderate visual complexity):**
   Moving the Companion preview from a narrow side-by-side portrait image (`~388px`) to a full-width stacked 16:9 video panel changes the vertical rhythm of the homepage. Keep the stacked panel cleanly framed inside `.ledger-shell` and review visually on desktop and mobile before shipping.
2. **Accidental deployment of an unpulled Git LFS pointer (High impact if unchecked, low effort to prevent):**
   If Hugo runs in an environment where `git lfs pull` did not run, `resources.Get` would happily fingerprint and publish the 130-byte LFS text pointer as an `.mp4`. Adding `validate-video-assets.py` to `build-website.py` eliminates this risk completely.
3. **Cloudflare Pages 25 MiB per-file limit & Git LFS quota (Low risk now, monitor as library grows):**
   At ~2.3 MB per 20-second clip, you have ample headroom. The validator enforces the 25 MiB limit automatically. If you later publish longer videos or dozens of clips totaling hundreds of MB, migrate storage to Cloudflare R2 and update only `components/demo-video.html`.
4. **Click-to-play vs. muted autoplay (UX trade-off):**
   Click-to-play (`preload="metadata"` + poster) saves 2.3 MB per homepage load, respects `prefers-reduced-motion`, and avoids the clip already being halfway through when a visitor scrolls down to the Companion section. If you prefer muted autoplay on a specific page, the `autoplay="true"` parameter supports it without template changes.
5. **Two upload targets when adding a video (`sambee.net` vs. GitHub):**
   Videos shown only on `sambee.net` need only Git LFS (`website/assets/videos/`). Only videos also embedded in GitHub `README.md` or Release notes require the extra 10-second drag-and-drop upload in GitHub's UI.

## Repeatable Workflow for Future Short Videos

Once this plan is implemented, adding a new 20-second demo video to any docs page takes four quick steps:

1. Save the `+faststart` H.264 `.mp4` to `website/assets/videos/<slug>.mp4` (and optional poster PNG to `website/assets/images/videos/<slug>-poster.png`).
2. Run `npm --prefix website run images:generate` (if a poster was added).
3. Embed `{{< video src="videos/<slug>.mp4" poster="images/videos/<slug>-poster.png" caption="..." >}}` in the target Markdown page.
4. Run `npm --prefix website run build:deploy` (or commit and let pre-commit + CI validate).
