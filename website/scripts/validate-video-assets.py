"""Validate website demo video assets before Hugo builds and publishes them."""

from __future__ import annotations

import sys
from pathlib import Path

VIDEOS_DIR = Path(__file__).resolve().parent.parent / "assets" / "videos"
ALLOWED_VIDEO_EXTENSIONS = frozenset({".mp4", ".webm"})
GIT_LFS_POINTER_PREFIX = b"version https://git-lfs.github.com/spec/v1"
MAX_CLOUDFLARE_PAGES_FILE_BYTES = 25 * 1024 * 1024
SOFT_WARNING_FILE_BYTES = 10 * 1024 * 1024


def validate_video_directory(videos_dir: Path = VIDEOS_DIR) -> tuple[list[str], list[str], int]:
    """Return ``(errors, warnings, checked_count)`` for files under ``videos_dir``."""
    if not videos_dir.exists():
        return [], [], 0

    errors: list[str] = []
    warnings: list[str] = []
    checked = 0

    for path in sorted(p for p in videos_dir.rglob("*") if p.is_file()):
        rel = path.relative_to(videos_dir.parent).as_posix()
        suffix = path.suffix.lower()
        if suffix not in ALLOWED_VIDEO_EXTENSIONS:
            allowed = ", ".join(sorted(ALLOWED_VIDEO_EXTENSIONS))
            errors.append(
                f"{rel}: unsupported video asset extension {suffix or '(none)'} (allowed: {allowed})"
            )
            continue

        checked += 1
        size = path.stat().st_size
        if size == 0:
            errors.append(f"{rel}: video file is empty (0 bytes)")
            continue

        with path.open("rb") as handle:
            header = handle.read(len(GIT_LFS_POINTER_PREFIX))
        if header == GIT_LFS_POINTER_PREFIX:
            errors.append(
                f"{rel}: file is an unpulled Git LFS pointer; run 'git lfs pull' before building"
            )
            continue

        if size > MAX_CLOUDFLARE_PAGES_FILE_BYTES:
            limit_mib = MAX_CLOUDFLARE_PAGES_FILE_BYTES / (1024 * 1024)
            actual_mib = size / (1024 * 1024)
            errors.append(
                f"{rel}: file size {actual_mib:.2f} MiB exceeds the Cloudflare Pages limit of {limit_mib:.0f} MiB"
            )
        elif size > SOFT_WARNING_FILE_BYTES:
            actual_mib = size / (1024 * 1024)
            warnings.append(
                f"{rel}: file size is {actual_mib:.2f} MiB; consider tighter H.264 compression for faster page playback"
            )

    return errors, warnings, checked


def main() -> int:
    """Validate all checked-in demo video assets under ``website/assets/videos``."""
    errors, warnings, checked = validate_video_directory()
    if checked == 0 and not errors:
        print(f"No video assets found under {VIDEOS_DIR}; nothing to validate.")
        return 0

    for warning in warnings:
        print(f"Warning: {warning}", file=sys.stderr)

    if errors:
        print("Video asset validation failed:", file=sys.stderr)
        for error in errors:
            print(f"  - {error}", file=sys.stderr)
        return 1

    print(f"Validated {checked} video asset(s) under {VIDEOS_DIR}.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
