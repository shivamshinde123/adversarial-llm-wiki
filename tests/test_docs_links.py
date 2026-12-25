"""Link check for the project's Markdown documentation (issue #33).

Every relative link in the top-level docs, ``docs/`` and ``desktop/`` must
point at a file or folder in the repository, and every ``#anchor`` must name a
heading in its target, using GitHub's heading-anchor rules. External links are
not fetched: tests never reach the network.
"""

from __future__ import annotations

import re
from pathlib import Path
from urllib.parse import unquote

import pytest

REPO = Path(__file__).resolve().parent.parent

DOCS = sorted(
    [
        REPO / "README.md",
        REPO / "CLAUDE.md",
        REPO / "AGENTS.md",
        *(REPO / "docs").glob("*.md"),
        *(REPO / "desktop").glob("*.md"),
    ]
)

_FENCE = re.compile(r"^\s*(```|~~~)")
_HEADING = re.compile(r"^(#{1,6})\s+(.*?)\s*#*\s*$")
# [text](target) or ![alt](target); the target ends at whitespace or ")".
_LINK = re.compile(r"!?\[(?:[^\[\]]|\[[^\[\]]*\])*\]\(\s*<?([^)\s>]+)>?(?:\s+\"[^\"]*\")?\s*\)")
_INLINE_CODE = re.compile(r"`[^`]*`")


def _prose_lines(path: Path) -> list[str]:
    """The file's lines outside fenced code blocks."""
    lines: list[str] = []
    fenced = False
    for line in path.read_text(encoding="utf-8").splitlines():
        if _FENCE.match(line):
            fenced = not fenced
            continue
        if not fenced:
            lines.append(line)
    return lines


def _slug(heading: str) -> str:
    """GitHub's anchor for a heading's text."""
    text = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", heading)  # [text](url) -> text
    text = text.replace("`", "").strip().lower()
    text = re.sub(r"[^\w\- ]", "", text)
    return text.replace(" ", "-")


def _anchors(path: Path) -> set[str]:
    """Every heading anchor in a Markdown file, with GitHub's -1, -2 suffixes."""
    seen: dict[str, int] = {}
    anchors: set[str] = set()
    for line in _prose_lines(path):
        match = _HEADING.match(line)
        if not match:
            continue
        slug = _slug(match.group(2))
        count = seen.get(slug, 0)
        anchors.add(slug if count == 0 else f"{slug}-{count}")
        seen[slug] = count + 1
    return anchors


def _links(path: Path) -> list[str]:
    links: list[str] = []
    for line in _prose_lines(path):
        links.extend(_LINK.findall(_INLINE_CODE.sub("", line)))
    return links


def test_slug_rules():
    assert _slug("Step 1 — Compile") == "step-1--compile"
    assert _slug("`compile`") == "compile"
    assert _slug("Desktop app (Windows)") == "desktop-app-windows"
    assert _slug("Wiki A (Pro)") == "wiki-a-pro"


def test_docs_are_found():
    names = {p.relative_to(REPO).as_posix() for p in DOCS}
    assert {"README.md", "docs/architecture.md", "docs/sidecar-protocol.md", "desktop/README.md"} <= names


@pytest.mark.parametrize("doc", DOCS, ids=lambda p: p.relative_to(REPO).as_posix())
def test_relative_links_resolve(doc: Path):
    broken: list[str] = []
    for target in _links(doc):
        if re.match(r"^[a-z][a-z0-9+.-]*:", target, re.IGNORECASE):
            continue  # http:, https:, mailto: and other external links
        file_part, _, anchor = target.partition("#")
        dest = doc if file_part == "" else (doc.parent / unquote(file_part)).resolve()
        if not dest.exists():
            broken.append(f"{target}: no such file")
            continue
        try:
            dest.relative_to(REPO)
        except ValueError:
            broken.append(f"{target}: outside the repository")
            continue
        if anchor and dest.suffix == ".md" and unquote(anchor).lower() not in _anchors(dest):
            broken.append(f"{target}: no heading #{anchor}")
    assert not broken, f"{doc.relative_to(REPO)} has broken links:\n" + "\n".join(broken)
