"""Checks for the GitHub Pages website in ``site/`` and its publish workflow.

The site is static HTML and CSS with no build step. These tests keep it free of
third-party loads (fonts, scripts, trackers, CDN assets), check that every local
reference exists, that the content the site promises is there, that its colour
pairs meet WCAG AA, and that the publish workflow can only fast-forward the
``gh-pages`` branch. Nothing here reaches the network.
"""

from __future__ import annotations

import re
from html.parser import HTMLParser
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parent.parent
SITE = REPO / "site"
HTML = (SITE / "index.html").read_text(encoding="utf-8")
CSS = (SITE / "styles.css").read_text(encoding="utf-8")
WORKFLOW = (REPO / ".github" / "workflows" / "pages.yml").read_text(encoding="utf-8")

RELEASE = "https://github.com/shivamshinde123/adversarial-llm-wiki/releases/latest"
INSTALLER = f"{RELEASE}/download/adversarial-wiki-win-x64-unsigned-setup.exe"
SCREENSHOT = "assets/adversarial-wiki-split-screen.png"
STYLE_REF = "https://styles.refero.design/style/031056ff-7af1-46db-8daa-115f731c5d26"


class _Collector(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.tags: list[tuple[str, dict[str, str | None]]] = []
        self.ids: set[str] = set()

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        self.tags.append((tag, attributes))
        if attributes.get("id"):
            self.ids.add(attributes["id"])


def _parsed() -> _Collector:
    collector = _Collector()
    collector.feed(HTML)
    return collector


def _is_external(url: str) -> bool:
    return bool(re.match(r"^[a-z][a-z0-9+.-]*:|^//", url, re.IGNORECASE))


def test_loads_nothing_from_other_sites():
    page = _parsed()
    assert not [t for t, _ in page.tags if t in {"script", "iframe", "object", "embed", "base"}]
    for tag, attrs in page.tags:
        assert "style" not in attrs, f"inline style on <{tag}>"
        assert not any(name.startswith("on") for name in attrs), f"event handler on <{tag}>"
        if tag in {"img", "source", "audio", "video", "link"}:
            for name in ("src", "srcset", "href"):
                value = attrs.get(name)
                assert value is None or not _is_external(value), f"<{tag} {name}={value}> loads from another site"
    # The page's own policy blocks anything else.
    assert re.search(r"Content-Security-Policy\" content=\"default-src 'none'; style-src 'self'; img-src 'self'", HTML)
    assert not re.search(r"@import|@font-face|url\(", CSS), "the stylesheet must not load fonts or images"


def test_local_references_exist():
    screenshot_block = re.search(r"<!-- screenshot:start -->(.*?)<!-- screenshot:end -->", HTML, re.S)
    assert screenshot_block, "the publish workflow needs the screenshot markers"
    for tag, attrs in _parsed().tags:
        for name in ("src", "href"):
            value = attrs.get(name)
            if not value or _is_external(value) or value.startswith("#") or value == "./":
                continue
            if value == SCREENSHOT:
                # Added at publish time from the latest-build release; only inside the removable block.
                assert value in screenshot_block.group(1)
                continue
            assert (SITE / value).exists(), f"<{tag} {name}={value}> does not exist in site/"


def test_in_page_anchors_exist():
    page = _parsed()
    for _, attrs in page.tags:
        href = attrs.get("href") or ""
        if href.startswith("#"):
            assert href[1:] in page.ids, f"no element with id {href[1:]}"


def test_content():
    page = _parsed()
    assert {"main", "what", "how", "download", "key", "cli"} <= page.ids
    hrefs = [attrs.get("href") for _, attrs in page.tags if attrs.get("href")]
    assert hrefs.count(INSTALLER) == 2
    # Every download button says the installer is unsigned.
    for match in re.finditer(re.escape(f'href="{INSTALLER}"') + r">(.*?)</a>", HTML, re.S):
        assert "unsigned" in match.group(1)
    assert "The installer is not code-signed" in HTML
    assert "Get-FileHash -Algorithm SHA256 .\\adversarial-wiki-win-x64-unsigned-setup.exe" in HTML
    assert "does not update itself" in HTML
    for text in ("OpenRouter", "openrouter.ai/keys", "<strong>Settings</strong>", "encrypted", "<strong>Test key</strong>",
                 "hidden assumption", "Check for issues", "adversarial-wiki compile", "MIT license"):
        assert text in HTML, text
    assert "https://github.com/shivamshinde123/adversarial-llm-wiki" in hrefs
    assert STYLE_REF in hrefs
    assert "no affiliation" in HTML


def _tokens() -> dict[str, str]:
    root = re.search(r":root\s*{(.*?)}", CSS, re.S)
    assert root
    return dict(re.findall(r"--([\w-]+):\s*(#[0-9a-fA-F]{6})", root.group(1)))


def _luminance(hex_colour: str) -> float:
    channels = [int(hex_colour[i:i + 2], 16) / 255 for i in (1, 3, 5)]
    linear = [c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4 for c in channels]
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]


def _contrast(a: str, b: str) -> float:
    la, lb = sorted((_luminance(a), _luminance(b)), reverse=True)
    return (la + 0.05) / (lb + 0.05)


def test_style_tokens():
    tokens = _tokens()
    assert tokens["canvas"].lower() == "#fdfcfc"
    assert tokens["surface"].lower() == "#f5f3f1"
    assert tokens["hairline"].lower() == "#ebe8e4"
    assert tokens["side-a"].lower() == "#f2f3f5"
    assert tokens["side-b"].lower() == "#e3dad0"
    assert "--radius-pill: 9999px" in CSS
    assert re.search(r"--radius-card: 2[0-4]px", CSS)
    assert re.search(r"\.display,\s*\.display-2\s*{[^}]*font-weight: 300;[^}]*letter-spacing: -0\.02em", CSS)
    assert "box-shadow" not in CSS


@pytest.mark.parametrize(
    ("foreground", "background", "minimum"),
    [
        ("ink", "canvas", 4.5),
        ("text", "canvas", 4.5),
        ("text", "surface", 4.5),
        ("muted", "canvas", 4.5),
        ("muted", "surface", 4.5),
        ("canvas", "ink", 4.5),  # primary button label
        ("ink", "side-a", 4.5),
        ("ink", "side-b", 4.5),
        ("side-a-ink", "side-a", 4.5),
        ("side-b-ink", "side-b", 4.5),
        ("focus", "canvas", 3.0),  # focus ring, non-text
        ("focus", "surface", 3.0),
        ("focus", "side-b", 3.0),
    ],
)
def test_contrast(foreground, background, minimum):
    tokens = _tokens()
    assert _contrast(tokens[foreground], tokens[background]) >= minimum


def test_accessibility_and_motion():
    assert ":focus-visible" in CSS
    assert 'class="skip" href="#main"' in HTML
    assert '<html lang="en">' in HTML
    for _, attrs in _parsed().tags:
        if "src" in attrs and attrs.get("src", "").endswith(".png"):
            assert len(attrs.get("alt") or "") > 40
    # Transitions and smooth scrolling exist only when the reader has not asked for reduced motion.
    motion = CSS.index("@media (prefers-reduced-motion: no-preference)")
    assert "transition" not in CSS[:motion] and "scroll-behavior" not in CSS[:motion]
    # The halves stack on narrow screens.
    assert re.search(r"@media \(max-width: 640px\)\s*{[^@]*\.halves\s*{\s*grid-template-columns: minmax\(0, 1fr\);", CSS)


def test_favicons():
    """The app icon (issue #63): an SVG favicon, an .ico fallback and an Apple touch icon,
    all in site/ so the publish step, which copies site/ as it is, serves them."""
    icons = {
        (attrs.get("rel"), attrs.get("href"), attrs.get("type"))
        for tag, attrs in _parsed().tags
        if tag == "link" and attrs.get("rel") in {"icon", "apple-touch-icon"}
    }
    assert icons == {
        ("icon", "favicon.svg", "image/svg+xml"),
        ("icon", "favicon.ico", None),
        ("apple-touch-icon", "apple-touch-icon.png", None),
    }
    assert (SITE / "favicon.svg").read_bytes() == (REPO / "desktop" / "assets" / "icon" / "icon.svg").read_bytes()
    assert (SITE / "favicon.ico").read_bytes()[:4] == b"\x00\x00\x01\x00"
    assert (SITE / "apple-touch-icon.png").read_bytes()[:8] == b"\x89PNG\r\n\x1a\n"
    assert "cp -R site _site" in WORKFLOW


def test_publish_workflow_only_fast_forwards_gh_pages():
    assert re.search(r"^permissions:\n  contents: read$", WORKFLOW, re.M)
    assert WORKFLOW.count("contents: write") == 1
    publish = WORKFLOW[WORKFLOW.index("\n  publish:"):]
    assert "contents: write" in publish
    assert "if: github.event_name != 'pull_request' && github.ref == 'refs/heads/master'" in publish
    assert "git push origin HEAD:gh-pages" in publish
    assert not re.search(r"--force|push -f|\+HEAD|git push[^\n]*master", WORKFLOW)
    for action in re.findall(r"uses: (\S+)", WORKFLOW):
        assert re.fullmatch(r"[\w.-]+/[\w.-]+@[0-9a-f]{40}", action), action
    # Pull requests build the site but never publish it; the screenshot comes from the release.
    assert "pull_request:\n    branches: [master]" in WORKFLOW
    assert "gh release download latest-build" in WORKFLOW
    assert "secrets." not in WORKFLOW
