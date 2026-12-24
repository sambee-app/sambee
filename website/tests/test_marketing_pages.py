"""Built-output and CTA validation tests for standalone marketing comparison pages."""

from __future__ import annotations

import importlib.util
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET
from html import unescape
from html.parser import HTMLParser
from pathlib import Path

WEBSITE_DIR = Path(__file__).resolve().parent.parent
CTA_VALIDATOR_PATH = WEBSITE_DIR / "scripts" / "validate-homepage-ctas.py"
BUILD_TIMEOUT = 120

SEMANTIC_TYPE_UTILITIES = frozenset(
    {
        "type-section-title",
        "type-copy",
        "type-label-sm",
        "type-label-strong",
        "type-label-eyebrow",
        "type-label-eyebrow-strong",
        "type-label-xs",
        "type-list-item-label",
        "type-list-item-title",
        "type-docs-nav",
        "type-hero",
        "type-title-xl",
        "type-hero-subtitle",
        "type-title-md",
        "type-title-md-tight",
        "type-title-sm-tight",
        "type-list-index",
    }
)


def load_cta_validator():
    """Load validate-homepage-ctas.py for direct unit testing."""
    spec = importlib.util.spec_from_file_location(
        "validate_homepage_ctas", CTA_VALIDATOR_PATH
    )
    if spec is None or spec.loader is None:
        raise RuntimeError("Cannot load validate-homepage-ctas.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


CTA_VALIDATOR = load_cta_validator()


class MarketingHTMLInspector(HTMLParser):
    """Collect document metadata, JSON-LD scripts, CTA classes, and typography classes."""

    def __init__(self) -> None:
        super().__init__()
        self._in_head = False
        self._in_title = False
        self._in_json_ld = False
        self._title_parts: list[str] = []
        self._current_json_ld: list[str] = []
        self.json_ld_blocks: list[str] = []
        self.canonicals: list[str] = []
        self.pagefind_filters: list[str] = []
        self.body_ignored = False
        self.has_marketing_pagefind_body = False
        self.marketing_links: dict[str, dict[str, str]] = {}
        self.stacked_type_elements: list[tuple[str, list[str]]] = []
        self.nav_labels: dict[str, str] = {}
        self.body_images: list[str] = []
        self.section_ids: list[str] = []

    @property
    def title(self) -> str:
        return "".join(self._title_parts).strip()

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attr_map = {name: value or "" for name, value in attrs}
        classes = set(attr_map.get("class", "").split())

        matched_types = sorted(classes & SEMANTIC_TYPE_UTILITIES)
        if len(matched_types) > 1:
            self.stacked_type_elements.append((tag, matched_types))

        if tag == "head":
            self._in_head = True

        if tag == "title" and self._in_head:
            self._in_title = True

        if tag == "script" and attr_map.get("type") == "application/ld+json":
            self._in_json_ld = True
            self._current_json_ld = []

        if tag == "link" and attr_map.get("rel") == "canonical":
            self.canonicals.append(attr_map.get("href", ""))

        if tag == "meta" and "data-pagefind-filter" in attr_map:
            self.pagefind_filters.append(attr_map["data-pagefind-filter"])

        if tag == "body" and "data-pagefind-ignore" in attr_map:
            self.body_ignored = True

        if tag == "img" and not self._in_head:
            self.body_images.append(attr_map.get("src", ""))

        if tag == "section" and attr_map.get("id"):
            self.section_ids.append(attr_map["id"])

        if "marketing-shell" in classes and "data-pagefind-body" in attr_map:
            self.has_marketing_pagefind_body = True

        if tag == "nav" and attr_map.get("class"):
            for cls in classes:
                if cls.startswith("site-footer-"):
                    self.nav_labels[cls] = attr_map.get("aria-label", "")

        if tag == "a" and attr_map.get("data-marketing-link"):
            self.marketing_links[attr_map["data-marketing-link"]] = {
                "href": attr_map.get("href", ""),
                "class": attr_map.get("class", ""),
            }

    def handle_endtag(self, tag: str) -> None:
        if tag == "head":
            self._in_head = False
        if tag == "title":
            self._in_title = False
        if tag == "script" and self._in_json_ld:
            self._in_json_ld = False
            self.json_ld_blocks.append("".join(self._current_json_ld).strip())

    def handle_data(self, data: str) -> None:
        if self._in_title:
            self._title_parts.append(data)
        if self._in_json_ld:
            self._current_json_ld.append(data)


_SHARED_BUILD_TEMPDIR: tempfile.TemporaryDirectory[str] | None = None
_SHARED_BUILD_DIR: Path | None = None


def get_shared_production_build() -> Path:
    """Build the Hugo site once per test module run and return the output directory."""
    global _SHARED_BUILD_TEMPDIR, _SHARED_BUILD_DIR
    if _SHARED_BUILD_DIR is not None:
        return _SHARED_BUILD_DIR

    tempdir = tempfile.TemporaryDirectory()
    build_dir = Path(tempdir.name) / "public"
    build_env = os.environ.copy()
    node_bin = WEBSITE_DIR / "node_modules" / ".bin"
    build_env["PATH"] = os.pathsep.join(
        [str(node_bin), build_env.get("PATH", "")]
    ).rstrip(os.pathsep)
    commands = [
        ["python3", "scripts/materialize-inherited-docs.py"],
        [
            "hugo",
            "--source",
            ".",
            "--environment",
            "production",
            "--destination",
            str(build_dir),
            "--baseURL",
            "https://sambee.net/",
        ],
    ]
    for command in commands:
        result = subprocess.run(
            command,
            cwd=WEBSITE_DIR,
            capture_output=True,
            text=True,
            timeout=BUILD_TIMEOUT,
            check=False,
            env=build_env,
        )
        if result.returncode != 0:
            tempdir.cleanup()
            raise AssertionError(
                f"Command {command!r} failed:\n{result.stdout}\n{result.stderr}"
            )

    _SHARED_BUILD_TEMPDIR = tempdir
    _SHARED_BUILD_DIR = build_dir
    return build_dir


def tearDownModule() -> None:
    global _SHARED_BUILD_TEMPDIR, _SHARED_BUILD_DIR
    if _SHARED_BUILD_TEMPDIR is not None:
        _SHARED_BUILD_TEMPDIR.cleanup()
        _SHARED_BUILD_TEMPDIR = None
        _SHARED_BUILD_DIR = None


class ComparisonPageBuildContractMixin:
    """Shared architectural contract tests for standalone comparison pages."""

    page_slug: str
    expected_title: str
    forbidden_competitor_href_regex: str
    build_dir: Path
    page_html: str
    inspector: MarketingHTMLInspector

    @classmethod
    def setUpClass(cls) -> None:
        cls.build_dir = get_shared_production_build()
        page_path = cls.build_dir / cls.page_slug / "index.html"
        if not page_path.is_file():
            raise AssertionError(f"Expected built page at {page_path}")

        cls.page_html = page_path.read_text(encoding="utf-8")
        cls.inspector = MarketingHTMLInspector()
        cls.inspector.feed(cls.page_html)

    def test_title_and_canonical_metadata_have_no_duplicate_brand_suffix(self) -> None:
        self.assertEqual(self.inspector.title, self.expected_title)
        self.assertNotIn("| Sambee | Sambee", self.page_html)
        self.assertEqual(
            self.inspector.canonicals,
            [f"https://sambee.net/{self.page_slug}/"],
        )

    def test_sitemap_and_pagefind_indexing_include_comparison_page(self) -> None:
        self.assertFalse(self.inspector.body_ignored)
        self.assertTrue(self.inspector.has_marketing_pagefind_body)
        self.assertIn("page_kind:site", self.inspector.pagefind_filters)

        sitemap = ET.parse(self.build_dir / "sitemap.xml")
        locs = {
            element.text
            for element in sitemap.findall(
                ".//{http://www.sitemaps.org/schemas/sitemap/0.9}loc"
            )
        }
        self.assertIn(f"https://sambee.net/{self.page_slug}/", locs)

    def test_faq_json_ld_matches_visible_questions_and_answers(self) -> None:
        self.assertEqual(len(self.inspector.json_ld_blocks), 1)
        payload = json.loads(self.inspector.json_ld_blocks[0])
        self.assertIsInstance(payload, dict)
        self.assertEqual(payload["@context"], "https://schema.org")
        self.assertEqual(payload["@type"], "FAQPage")
        entities = payload["mainEntity"]
        visible_items = re.findall(
            r'class="marketing-faq-question">([^<]+)</span>.*?'
            r'class="marketing-faq-answer-inner [^"]*">(.*?)</div>',
            self.page_html,
            re.S,
        )
        self.assertTrue(visible_items)
        self.assertEqual(len(entities), len(visible_items))
        for entity in entities:
            self.assertEqual(entity["@type"], "Question")
            self.assertTrue(entity["name"])
            answer = entity["acceptedAnswer"]
            self.assertEqual(answer["@type"], "Answer")
            self.assertTrue(answer["text"])
            self.assertIsNone(re.search(r"<[a-zA-Z][^>]*>", answer["text"]))
        self.assertEqual(
            [
                (entity["name"], entity["acceptedAnswer"]["text"])
                for entity in entities
            ],
            [
                (unescape(question), unescape(re.sub(r"<[^>]+>", "", answer)).strip())
                for question, answer in visible_items
            ],
        )

    def test_trial_and_section_links(self) -> None:
        links = self.inspector.marketing_links
        for marker, href in {
            "hero-try-sambee": "#test-drive",
            "subnav-fit": "#fit",
            "subnav-pillars": "#pillars",
            "subnav-test-drive": "#test-drive",
            "subnav-faq": "#faq",
            "test-drive-deploy-guide": (
                "/docs/admin-guide/installation-and-deployment/deploy-sambee-with-docker/"
            ),
            "test-drive-github": "https://github.com/sambee-app/sambee",
        }.items():
            with self.subTest(marker=marker):
                self.assertEqual(links[marker]["href"], href)
        for marker in ("hero-try-sambee", "test-drive-deploy-guide"):
            self.assertIn("btn-bg-secondary", links[marker]["class"].split())
        self.assertIn("btn-outline-secondary", links["test-drive-github"]["class"].split())

    def test_evaluation_renders_compose_example(self) -> None:
        section = re.search(
            r'<section id="test-drive" class="[^"]+">(.*?)</section>',
            self.page_html,
            re.S,
        )
        self.assertIsNotNone(section)
        body = section.group(1)
        self.assertIn("5-MINUTE EVALUATION", body)
        self.assertIn("docker-compose.yml", body)
        self.assertIn('data-lang="yaml"', body)
        self.assertIn("ghcr.io/sambee-app/sambee:stable", body)

    def test_buyer_guide_replaces_matrix_and_topology(self) -> None:
        sections = self.inspector.section_ids
        self.assertEqual(
            [section for section in sections if section in {"fit", "pillars", "test-drive", "faq"}],
            ["fit", "pillars", "test-drive", "faq"],
        )
        self.assertTrue({"comparison", "architecture", "workflow"}.isdisjoint(sections))
        self.assertNotIn("subnav-workflow", self.inspector.marketing_links)
        self.assertIn("marketing-band", self.page_html)
        self.assertIn("marketing-frame", self.page_html)
        self.assertEqual(self.inspector.body_images, [])
        self.assertIn("ledger-shell", self.page_html)
        for marker in ("marketing-scorecard", "marketing-matrix", "marketing-arch"):
            self.assertNotIn(marker, self.page_html)
        self.assertNotRegex(self.page_html, self.forbidden_competitor_href_regex)

    def test_architectural_differences_renders_four_chapters_inside_the_shell(self) -> None:
        section = re.search(
            r'<section id="pillars" class="([^"]+)">(.*?)</section>',
            self.page_html,
            re.S,
        )
        self.assertIsNotNone(section)
        classes, body = section.groups()
        self.assertIn("ledger-shell", classes.split())
        self.assertIn("ledger-section", classes.split())
        self.assertIn("ARCHITECTURAL DIFFERENCES", body)
        self.assertEqual(len(re.findall(r'<article class="marketing-pillar">', body)), 4)

    def test_single_semantic_type_utility_per_element_and_footer_nav(self) -> None:
        self.assertEqual(self.inspector.stacked_type_elements, [])
        self.assertEqual(
            self.inspector.nav_labels.get("site-footer-product"), "Product"
        )
        self.assertEqual(
            self.inspector.nav_labels.get("site-footer-docs"), "Documentation"
        )
        self.assertEqual(
            self.inspector.nav_labels.get("site-footer-compare"), "Comparisons"
        )
        self.assertEqual(
            self.inspector.nav_labels.get("site-footer-legal"), "Legal links"
        )
        self.assertIn("site-footer-directory-band", self.page_html)
        self.assertIn('href="/filestash-alternative/"', self.page_html)
        self.assertIn('href="/myworkdrive-alternative/"', self.page_html)
        self.assertRegex(
            self.page_html,
            r'GitHub</a>\s*</li>\s*<li class="nav-item">\s*'
            r'<a class="nav-link" href="/docs/release-info/news-and-changes/whats-new/">What&#39;s New</a>',
        )
        product_nav = re.search(
            r'<nav class="site-footer-column site-footer-product"[^>]*>(.*?)</nav>',
            self.page_html,
            re.DOTALL,
        )
        docs_nav = re.search(
            r'<nav class="site-footer-column site-footer-docs"[^>]*>(.*?)</nav>',
            self.page_html,
            re.DOTALL,
        )
        self.assertIsNotNone(product_nav)
        self.assertIsNotNone(docs_nav)
        self.assertIn(
            'href="/docs/release-info/news-and-changes/whats-new/"',
            product_nav.group(1),
        )
        self.assertNotIn('href="/"', product_nav.group(1))
        self.assertNotIn(
            'href="/docs/release-info/news-and-changes/whats-new/"',
            docs_nav.group(1),
        )

    def test_cta_validator_passes_on_production_build(self) -> None:
        errors, _ = CTA_VALIDATOR.validate_site_ctas(self.build_dir)
        self.assertEqual(errors, [])


class FilestashAlternativeBuildTests(
    ComparisonPageBuildContractMixin, unittest.TestCase
):
    """Verify the built /filestash-alternative/ page against architectural contracts."""

    page_slug = "filestash-alternative"
    expected_title = "Filestash Alternative for SMB Shares & Local Drives | Sambee"
    forbidden_competitor_href_regex = r'href="https?://[^"/]*filestash\.app[/"]'


class MyWorkDriveAlternativeBuildTests(
    ComparisonPageBuildContractMixin, unittest.TestCase
):
    """Verify the built /myworkdrive-alternative/ page against architectural contracts."""

    page_slug = "myworkdrive-alternative"
    expected_title = "MyWorkDrive Alternative for SMB Shares & Local Drives | Sambee"
    forbidden_competitor_href_regex = r'href="https?://[^"/]*myworkdrive\.com[/"]'


class UseCasesPageBuildTests(unittest.TestCase):
    """Verify the built /use-cases/ page, homepage summary section, and header link."""

    build_dir: Path
    page_html: str
    home_html: str
    inspector: MarketingHTMLInspector
    home_inspector: MarketingHTMLInspector

    @classmethod
    def setUpClass(cls) -> None:
        cls.build_dir = get_shared_production_build()
        page_path = cls.build_dir / "use-cases" / "index.html"
        home_path = cls.build_dir / "index.html"
        if not page_path.is_file():
            raise AssertionError(f"Expected built page at {page_path}")
        if not home_path.is_file():
            raise AssertionError(f"Expected built homepage at {home_path}")

        cls.page_html = page_path.read_text(encoding="utf-8")
        cls.home_html = home_path.read_text(encoding="utf-8")
        cls.inspector = MarketingHTMLInspector()
        cls.inspector.feed(cls.page_html)
        cls.home_inspector = MarketingHTMLInspector()
        cls.home_inspector.feed(cls.home_html)

    def test_title_and_canonical_metadata(self) -> None:
        self.assertEqual(
            self.inspector.title,
            "Use Cases: Modern Workplace & Digital Sovereignty for Your Storage | Sambee",
        )
        self.assertNotIn("| Sambee | Sambee", self.page_html)
        self.assertEqual(
            self.inspector.canonicals,
            ["https://sambee.net/use-cases/"],
        )

    def test_sitemap_and_pagefind_indexing_include_use_cases_page(self) -> None:
        self.assertFalse(self.inspector.body_ignored)
        self.assertTrue(self.inspector.has_marketing_pagefind_body)
        self.assertIn("page_kind:site", self.inspector.pagefind_filters)

        sitemap = ET.parse(self.build_dir / "sitemap.xml")
        locs = {
            element.text
            for element in sitemap.findall(
                ".//{http://www.sitemaps.org/schemas/sitemap/0.9}loc"
            )
        }
        self.assertIn("https://sambee.net/use-cases/", locs)

    def test_faq_json_ld_matches_visible_questions_and_answers(self) -> None:
        self.assertEqual(len(self.inspector.json_ld_blocks), 1)
        payload = json.loads(self.inspector.json_ld_blocks[0])
        self.assertEqual(payload["@context"], "https://schema.org")
        self.assertEqual(payload["@type"], "FAQPage")
        entities = payload["mainEntity"]
        visible_items = re.findall(
            r'class="marketing-faq-question">([^<]+)</span>.*?'
            r'class="marketing-faq-answer-inner [^"]*">(.*?)</div>',
            self.page_html,
            re.S,
        )
        self.assertEqual(len(entities), 6)
        self.assertEqual(len(entities), len(visible_items))
        self.assertEqual(
            [
                (entity["name"], entity["acceptedAnswer"]["text"])
                for entity in entities
            ],
            [
                (unescape(question), unescape(re.sub(r"<[^>]+>", "", answer)).strip())
                for question, answer in visible_items
            ],
        )

    def test_renders_four_use_case_sections_and_schematics_without_screenshots(self) -> None:
        self.assertEqual(self.inspector.body_images, [])
        self.assertEqual(
            self.inspector.section_ids,
            [
                "existing-storage",
                "mobile-access",
                "browser-workstyle",
                "data-sovereignty",
                "get-started",
                "faq",
            ],
        )
        self.assertEqual(
            len(re.findall(r'<figure class="marketing-diagram"', self.page_html)),
            4,
        )
        self.assertEqual(
            len(re.findall(r'<article class="marketing-driver-card">', self.page_html)),
            3,
        )
        for section_id in (
            "existing-storage",
            "mobile-access",
            "browser-workstyle",
            "data-sovereignty",
        ):
            match = re.search(
                rf'<section id="{section_id}" class="([^"]+)">(.*?)</section>',
                self.page_html,
                re.S,
            )
            self.assertIsNotNone(match)
            classes, section_body = match.groups()
            self.assertIn("ledger-shell", classes.split())
            self.assertIn("ledger-section", classes.split())
            self.assertIn("marketing-band", classes.split())
            self.assertNotIn("marketing-band--use-case", classes.split())
            self.assertRegex(
                section_body,
                r'</div>\s*<div class="marketing-context-strip">',
            )
        self.assertIn("ledger-subnav", self.page_html)
        self.assertIn("ledger-section", self.home_html)
        self.assertNotIn("home-section\"", self.home_html)
        self.assertNotIn("home-section ", self.home_html)

    def test_single_semantic_type_utility_per_element_on_use_cases_and_home(self) -> None:
        self.assertEqual(self.inspector.stacked_type_elements, [])
        self.assertEqual(self.home_inspector.stacked_type_elements, [])

    def test_header_nav_and_homepage_summary_link_to_use_cases(self) -> None:
        self.assertRegex(
            self.home_html,
            r'<a class="nav-link" href="/use-cases/">Use Cases</a>',
        )
        self.assertRegex(
            self.page_html,
            r'<a class="nav-link active" href="/use-cases/">Use Cases</a>',
        )
        self.assertIn("See what you can do with Sambee", self.home_html)
        for marker, expected_href in {
            "use-cases-primary": "/use-cases/",
            "use-cases-storage": "/use-cases/#existing-storage",
            "use-cases-mobile": "/use-cases/#mobile-access",
            "use-cases-workstyle": "/use-cases/#browser-workstyle",
            "use-cases-sovereignty": "/use-cases/#data-sovereignty",
        }.items():
            with self.subTest(marker=marker):
                self.assertIn(
                    f'href="{expected_href}" data-homepage-link="{marker}"',
                    self.home_html,
                )


class MarketingCTAValidatorUnitTests(unittest.TestCase):
    """Test error reporting for broken anchors, duplicate markers, and missing pages."""

    def test_reports_missing_anchor_and_duplicate_marker(self) -> None:
        with tempfile.TemporaryDirectory() as tempdir:
            site_root = Path(tempdir)
            page_dir = site_root / "filestash-alternative"
            page_dir.mkdir(parents=True)
            (page_dir / "index.html").write_text(
                """<!DOCTYPE html>
<html><body>
  <section id="fit"></section>
  <a data-marketing-link="subnav-fit" href="#fit">Fit</a>
  <a data-marketing-link="subnav-fit" href="#fit">Duplicate</a>
  <a data-marketing-link="subnav-matrix" href="#missing-section">Matrix</a>
</body></html>""",
                encoding="utf-8",
            )
            spec = CTA_VALIDATOR.PageLinkSpec(
                label="filestash-alternative",
                relative_html_path="filestash-alternative/index.html",
                marker_attribute="data-marketing-link",
                expected_links=frozenset(
                    {"subnav-fit", "subnav-matrix", "hero-deploy-docker"}
                ),
            )
            errors = CTA_VALIDATOR.validate_page_spec(site_root, spec)
            self.assertTrue(
                any("duplicate data-marketing-link" in err for err in errors),
                errors,
            )
            self.assertTrue(
                any("missing required link marker" in err for err in errors),
                errors,
            )
            self.assertTrue(
                any("missing in-page anchor #missing-section" in err for err in errors),
                errors,
            )

    def test_validates_cross_page_anchor_targets(self) -> None:
        with tempfile.TemporaryDirectory() as tempdir:
            site_root = Path(tempdir)
            (site_root / "index.html").write_text(
                """<!DOCTYPE html>
<html><body>
  <a data-homepage-link="ok-anchor" href="/use-cases/#existing-storage">OK</a>
  <a data-homepage-link="bad-anchor" href="/use-cases/#missing-anchor">Broken</a>
</body></html>""",
                encoding="utf-8",
            )
            use_cases_dir = site_root / "use-cases"
            use_cases_dir.mkdir(parents=True)
            (use_cases_dir / "index.html").write_text(
                """<!DOCTYPE html>
<html><body>
  <section id="existing-storage"></section>
</body></html>""",
                encoding="utf-8",
            )
            spec = CTA_VALIDATOR.PageLinkSpec(
                label="homepage",
                relative_html_path="index.html",
                marker_attribute="data-homepage-link",
                expected_links=frozenset({"ok-anchor", "bad-anchor"}),
            )
            errors = CTA_VALIDATOR.validate_page_spec(site_root, spec)
            self.assertEqual(
                errors,
                [
                    "homepage: bad-anchor: missing target anchor #missing-anchor in /use-cases/#missing-anchor"
                ],
            )


class VideoMarkupInspector(HTMLParser):
    """Collect rendered <video> and <source> attributes from built HTML."""

    def __init__(self) -> None:
        super().__init__()
        self.videos: list[dict[str, str | None]] = []
        self.sources: list[dict[str, str | None]] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag == "video":
            self.videos.append(dict(attrs))
        elif tag == "source":
            self.sources.append(dict(attrs))


class DemoVideoBuildTests(unittest.TestCase):
    """Verify the demo video renders with fingerprinted MP4 and WebP poster assets."""

    build_dir: Path

    @classmethod
    def setUpClass(cls) -> None:
        cls.build_dir = get_shared_production_build()

    def assert_page_embeds_demo_video(self, relative_html_path: str) -> None:
        page_path = self.build_dir / relative_html_path
        self.assertTrue(page_path.is_file(), f"Missing built page: {page_path}")
        inspector = VideoMarkupInspector()
        inspector.feed(page_path.read_text(encoding="utf-8"))

        self.assertGreaterEqual(len(inspector.videos), 1, f"No <video> in {relative_html_path}")
        video = inspector.videos[0]
        self.assertIn("controls", video)
        self.assertIn("playsinline", video)
        self.assertEqual(video.get("preload"), "metadata")
        self.assertNotIn("autoplay", video)

        poster = video.get("poster") or ""
        self.assertTrue(
            poster.startswith("/images/videos/generated/") and poster.endswith(".webp"),
            f"Unexpected poster URL in {relative_html_path}: {poster!r}",
        )
        self.assertTrue(
            (self.build_dir / poster.lstrip("/")).is_file(),
            f"Poster file missing from build output: {poster}",
        )

        mp4_sources = [
            source for source in inspector.sources if source.get("type") == "video/mp4"
        ]
        self.assertGreaterEqual(len(mp4_sources), 1, f"No MP4 <source> in {relative_html_path}")
        video_src = mp4_sources[0].get("src") or ""
        self.assertRegex(
            video_src,
            r"^/videos/native-editing-background-sync\.[0-9a-f]+\.mp4$",
        )
        self.assertTrue(
            (self.build_dir / video_src.lstrip("/")).is_file(),
            f"Video file missing from build output: {video_src}",
        )

    def test_homepage_and_v4_docs_embed_fingerprinted_demo_video(self) -> None:
        for relative_path in (
            "index.html",
            "docs/release-info/news-and-changes/whats-new/index.html",
            "docs/user-guide/use-local-drives-and-desktop-apps/edit-files-in-desktop-apps/index.html",
            "docs/4.0/release-info/news-and-changes/whats-new/index.html",
            "docs/4.0/user-guide/use-local-drives-and-desktop-apps/edit-files-in-desktop-apps/index.html",
        ):
            with self.subTest(page=relative_path):
                self.assert_page_embeds_demo_video(relative_path)


if __name__ == "__main__":
    unittest.main()
