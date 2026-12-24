+++
title = "Docs Shortcodes"
+++

Use this page when you need a docs-only Hugo shortcode in published documentation content.

## Current Shortcodes

The website currently exposes two docs shortcodes for normal content authors:

- `admonition`: render a styled callout block for notes, tips, warnings, and similar emphasis
- `video`: embed a self-hosted demo video from `website/assets/videos/` with optional poster image and caption

## Admonition Shortcode

Use the `admonition` shortcode for highlighted callout content inside a docs page.

Basic form:

```md
{{</* admonition type="info" title="Info" */>}}
This is an informational callout.
{{</* /admonition */>}}
```

The body is rendered as normal Markdown, so links, emphasis, lists, and other inline formatting work inside the block.

### Supported Types

The shortcode supports these `type` values:

- `note`
- `tip`
- `info`
- `warning`
- `danger`

If `type` is omitted or invalid, it defaults to `note`.

### Title Behavior

The `title` parameter is optional.

- If you provide a non-empty title, the admonition renders a title line.
- If you omit `title`, no title line is rendered.

### Examples

#### Note Callout

```md
{{</* admonition type="note" */>}}
This is a note without a title.
{{</* /admonition */>}}
```

{{< admonition type="note" >}}
This is a note without a title.
{{< /admonition >}}

#### Tip Callout

```md
{{</* admonition type="tip" title="Tip" */>}}
Keep admonitions rare so they still mean something when readers encounter them.
{{</* /admonition */>}}
```

{{< admonition type="tip" title="Tip" >}}
Keep admonitions rare so they still mean something when readers encounter them.
{{< /admonition >}}

#### Informational Callout

```md
{{</* admonition type="info" title="Background" */>}}
The docs editor updates both the content tree and the docs navigation data.
{{</* /admonition */>}}
```

{{< admonition type="info" title="Background" >}}
The docs editor updates both the content tree and the docs navigation data.
{{< /admonition >}}

#### Warning Callout

```md
{{</* admonition type="warning" title="Do Not Edit Marker Files" */>}}
Do not add front matter or body content to `inherit.md` or `_inherit.md` files.
{{</* /admonition */>}}
```

{{< admonition type="warning" title="Do Not Edit Marker Files" >}}
Do not add front matter or body content to `inherit.md` or `_inherit.md` files.
{{< /admonition >}}

#### Danger Callout

```md
{{</* admonition type="danger" title="Destructive Change" */>}}
Deleting or renaming docs structure manually can desynchronize navigation and inherited versions.
{{</* /admonition */>}}
```

{{< admonition type="danger" title="Destructive Change" >}}
Deleting or renaming docs structure manually can desynchronize navigation and inherited versions.
{{< /admonition >}}

### Implementation Reference

The shortcode implementations live in:

- `themes/sambee/layouts/shortcodes/admonition.html`
- `themes/sambee/layouts/shortcodes/video.html` (wrapper around `themes/sambee/layouts/partials/components/demo-video.html`)

The styling for rendered admonition variants lives in `themes/sambee/assets/css/content.css`, and shared demo video styling lives in `themes/sambee/assets/css/shared.css`.

## Video Shortcode

Use the `video` shortcode to embed a short self-hosted MP4 or WebM demo from `website/assets/videos/`.

Basic form:

```md
{{</* video
  src="videos/native-editing-background-sync.mp4"
  poster="images/videos/native-editing-background-sync-poster.png"
  title="Real-time demo of Sambee native desktop editing with Background Sync"
  caption="Real-time demo: preview a PSD in Sambee, edit and save in Affinity, and watch Background Sync update the share automatically."
*/>}}
```

### Supported Parameters

- `src` (required): path relative to `website/assets/` pointing to an `.mp4` or `.webm` file under `videos/`
- `poster` (optional): path relative to `website/assets/` pointing to a raster poster image under `images/` (resolved to its generated fingerprinted WebP derivative)
- `caption` (optional): short explanatory text rendered below the player
- `title` or `aria_label` (optional): accessible label for the `<video>` element
- `autoplay` (optional, default `false`): set to `"true"` for muted looping autoplay; omit for click-to-play with `preload="metadata"`

Hugo fingerprints both the video and poster URLs and fails the build if either asset or its generated WebP poster derivative is missing. See [Media Publishing Workflow](../../site-systems/media-publishing-workflow/) for Git LFS tracking, encoding standards, and file-size limits.
