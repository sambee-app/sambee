"""Unit tests for website demo video asset validation."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from test_docs_routes import load_script


class ValidateVideoAssetsTests(unittest.TestCase):
    def setUp(self) -> None:
        self.validator = load_script("validate-video-assets")

    def test_accepts_valid_mp4_within_limit(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            videos_dir = Path(tmp) / "videos"
            videos_dir.mkdir()
            (videos_dir / "demo.mp4").write_bytes(b"\x00\x00\x00\x20ftypisom" + b"\x00" * 1024)

            errors, warnings, checked = self.validator.validate_video_directory(videos_dir)

            self.assertEqual(errors, [])
            self.assertEqual(warnings, [])
            self.assertEqual(checked, 1)

    def test_rejects_unpulled_git_lfs_pointer(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            videos_dir = Path(tmp) / "videos"
            videos_dir.mkdir()
            (videos_dir / "demo.mp4").write_text(
                "version https://git-lfs.github.com/spec/v1\n"
                "oid sha256:0000000000000000000000000000000000000000000000000000000000000000\n"
                "size 2320451\n",
                encoding="utf-8",
            )

            errors, _, checked = self.validator.validate_video_directory(videos_dir)

            self.assertEqual(checked, 1)
            self.assertEqual(len(errors), 1)
            self.assertIn("Git LFS pointer", errors[0])

    def test_rejects_unsupported_extension_and_empty_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            videos_dir = Path(tmp) / "videos"
            videos_dir.mkdir()
            (videos_dir / "notes.txt").write_text("not a video", encoding="utf-8")
            (videos_dir / "empty.mp4").write_bytes(b"")

            errors, _, checked = self.validator.validate_video_directory(videos_dir)

            self.assertEqual(checked, 1)
            self.assertEqual(len(errors), 2)
            self.assertTrue(any("unsupported video asset extension" in err for err in errors))
            self.assertTrue(any("empty" in err for err in errors))

    def test_rejects_file_over_cloudflare_pages_limit(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            videos_dir = Path(tmp) / "videos"
            videos_dir.mkdir()
            oversized = videos_dir / "too-big.mp4"
            with oversized.open("wb") as handle:
                handle.write(b"\x00\x00\x00\x20ftypisom")
                handle.truncate(self.validator.MAX_CLOUDFLARE_PAGES_FILE_BYTES + 1)

            errors, _, checked = self.validator.validate_video_directory(videos_dir)

            self.assertEqual(checked, 1)
            self.assertEqual(len(errors), 1)
            self.assertIn("Cloudflare Pages limit", errors[0])


if __name__ == "__main__":
    unittest.main()
