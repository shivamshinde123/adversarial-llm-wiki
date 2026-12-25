"""Lint command — health checks for compiled wikis.

Collects structural integrity issues across both sides and reports a concise
pass/fail summary through a ``Reporter``. Intended for CLI/CI use; returns a
boolean for exit code control. Lint makes no LLM or network calls.
"""

from __future__ import annotations

import json
import logging
import re
from pathlib import Path
from typing import NamedTuple

from adversarial_wiki.reporting import Reporter, resolve_reporter
from adversarial_wiki.utils import slugify

logger = logging.getLogger(__name__)

# Fields required in every auto-mode article's frontmatter
_AUTO_REQUIRED_FIELDS = ("mode:", "compiled:")


class LintIssue(NamedTuple):
    """One lint finding: the text the CLI prints, and the page it is about.

    Attributes:
        message: The issue description, exactly as ``adversarial-wiki lint``
            prints it after ``  - ``.
        page: File name of the existing wiki page (in the side's wiki folder)
            the issue was found in or is about, such as ``index.md`` or
            ``remote-tools.md``; ``None`` when the issue is about the folder,
            a missing file or ``sources.json``.
    """

    message: str
    page: str | None = None


def run_lint(topic: str, topic_dir, *, reporter: Reporter | None = None) -> bool:
    """Run integrity checks on the compiled wikis for a topic.

    Checks both pro and con sides for:
      - wiki directory existence and non-emptiness
      - index.md presence
      - orphaned concept pages (not referenced in index.md)
      - broken [[wiki-links]] in any page
      - sources.json integrity (auto mode only)
      - frontmatter validity (auto mode only)

    Args:
        topic: Topic name.
        topic_dir: Path to the topic root directory.
        reporter: Receives the report lines as ``log`` events; defaults to
            the console.

    Returns:
        True if all checks pass, False if any issues found.
    """
    reporter = resolve_reporter(reporter)
    all_passed = True

    for side, issues in lint_topic(topic_dir).items():
        _print_report(side, issues, reporter=reporter)
        if issues:
            all_passed = False

    return all_passed


def lint_topic(topic_dir) -> dict[str, list[str]]:
    """Run the :func:`run_lint` checks and return the issues without reporting.

    Args:
        topic_dir: Path to the topic root directory.

    Returns:
        ``{"pro": [...], "con": [...]}``: the issue descriptions for each
        side, in the order ``run_lint`` reports them. An empty list means
        that side passed.
    """
    return {
        side: [issue.message for issue in issues]
        for side, issues in lint_topic_details(topic_dir).items()
    }


def lint_topic_details(topic_dir) -> dict[str, list[LintIssue]]:
    """Like :func:`lint_topic`, with the page each issue refers to.

    Args:
        topic_dir: Path to the topic root directory.

    Returns:
        ``{"pro": [LintIssue, ...], "con": [...]}`` in the order ``run_lint``
        reports them; each ``message`` is the text ``lint_topic`` returns.
    """
    topic_dir = Path(topic_dir)
    results: dict[str, list[LintIssue]] = {}
    for side in ("pro", "con"):
        issues = _lint_side_details(side, topic_dir / "wiki" / side)
        logger.info("lint side=%s issues=%d", side, len(issues))
        results[side] = issues
    return results


# ---------------------------------------------------------------------------
# Per-side checks
# ---------------------------------------------------------------------------

def _lint_side(side: str, wiki_dir: Path) -> list[str]:
    """Run all checks for one wiki side. Returns a list of issue descriptions."""
    return [issue.message for issue in _lint_side_details(side, wiki_dir)]


def _lint_side_details(side: str, wiki_dir: Path) -> list[LintIssue]:
    """Run all checks for one wiki side. Returns the issues with their pages."""
    issues: list[LintIssue] = []

    # 1. Directory existence
    if not wiki_dir.exists():
        issues.append(LintIssue(f"wiki/{side}/ does not exist"))
        return issues

    concept_pages = _get_concept_pages(wiki_dir)

    # 2. Non-empty
    if not concept_pages:
        issues.append(LintIssue(f"wiki/{side}/ has no concept pages"))
        return issues

    valid_stems = {p.stem for p in concept_pages}

    # 3. index.md existence
    index_path = wiki_dir / "index.md"
    if not index_path.exists():
        issues.append(LintIssue("index.md is missing"))
    else:
        index_content = index_path.read_text(encoding="utf-8")

        # 4. Orphaned pages (concept page not referenced in index.md)
        for page in concept_pages:
            if not _stem_referenced(page.stem, index_content):
                issues.append(LintIssue(f"Orphaned page: {page.name} (not referenced in index.md)", page.name))

        # 5. Broken links in index.md
        issues.extend(_broken_link_issues(index_path, valid_stems))

    # 6. Broken links in concept pages
    for page in concept_pages:
        issues.extend(_broken_link_issues(page, valid_stems))

    # 7. Auto-mode checks (sources.json present → auto mode)
    sources_json_path = wiki_dir / "sources.json"
    if sources_json_path.exists():
        issues.extend(_sources_json_issues(sources_json_path, wiki_dir))
        issues.extend(_frontmatter_issues(concept_pages))

    return issues


# ---------------------------------------------------------------------------
# Individual checkers
# ---------------------------------------------------------------------------

def _get_concept_pages(wiki_dir: Path) -> list[Path]:
    """Return all concept page paths in wiki_dir, excluding index.md and log.md."""
    return [
        p for p in sorted(wiki_dir.glob("*.md"))
        if p.name not in ("index.md", "log.md")
    ]


def _stem_referenced(stem: str, text: str) -> bool:
    """True if the page stem appears in text as a wiki-link or standalone reference.

    A "standalone" reference means the stem is not part of a longer word or
    hyphenated compound, e.g. ``cost`` in ``cost-benefit`` is NOT a reference.
    """
    return f"[[{stem}]]" in text or bool(
        re.search(r'\b' + re.escape(stem) + r'(?![-\w])', text)
    )


def _check_broken_links(page: Path, valid_stems: set[str]) -> list[str]:
    """Find [[wiki-links]] in page that don't resolve to any concept page."""
    return [issue.message for issue in _broken_link_issues(page, valid_stems)]


def _broken_link_issues(page: Path, valid_stems: set[str]) -> list[LintIssue]:
    """:func:`_check_broken_links`, with ``page`` as each issue's page."""
    issues: list[LintIssue] = []
    try:
        content = page.read_text(encoding="utf-8")
    except OSError:
        return [LintIssue(f"Could not read {page.name}", page.name)]

    for match in re.finditer(r'\[\[([^\]]+)\]\]', content):
        link = match.group(1)
        if link not in valid_stems and slugify(link) not in valid_stems:
            issues.append(LintIssue(f"Broken link in {page.name}: [[{link}]]", page.name))

    return issues


def _check_sources_json(sources_json_path: Path, wiki_dir: Path) -> list[str]:
    """Verify sources.json is valid and all used_in entries point to real files."""
    return [issue.message for issue in _sources_json_issues(sources_json_path, wiki_dir)]


def _sources_json_issues(sources_json_path: Path, wiki_dir: Path) -> list[LintIssue]:
    """:func:`_check_sources_json`; these issues have no page to point to."""
    issues: list[LintIssue] = []
    try:
        data = json.loads(sources_json_path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return [LintIssue("sources.json is malformed or unreadable")]

    for record in data.get("sources", []):
        for filename in record.get("used_in", []):
            if not (wiki_dir / filename).exists():
                # The page it names is missing, so there is no page to point to.
                issues.append(LintIssue(f"sources.json: used_in '{filename}' does not exist"))

    return issues


def _check_frontmatter(concept_pages: list[Path]) -> list[str]:
    """Verify each auto-mode article has required frontmatter fields."""
    return [issue.message for issue in _frontmatter_issues(concept_pages)]


def _frontmatter_issues(concept_pages: list[Path]) -> list[LintIssue]:
    """:func:`_check_frontmatter`, with the article as each issue's page."""
    issues: list[LintIssue] = []
    for page in concept_pages:
        try:
            content = page.read_text(encoding="utf-8")
        except OSError:
            continue
        if not content.startswith("---"):
            issues.append(LintIssue(f"{page.name}: missing frontmatter", page.name))
            continue
        # Scope the check to the frontmatter block only (between the two "---" fences)
        end = content.find("\n---", 3)
        frontmatter_block = content[: end + 4] if end != -1 else content
        for field in _AUTO_REQUIRED_FIELDS:
            if field not in frontmatter_block:
                issues.append(LintIssue(f"{page.name}: frontmatter missing '{field.rstrip(':')}'", page.name))
    return issues


# ---------------------------------------------------------------------------
# Report printing
# ---------------------------------------------------------------------------

def _print_report(side: str, issues: list[str], *, reporter: Reporter | None = None) -> None:
    """Report pass/fail for one wiki side as ``log`` lines.

    Args:
        side: 'pro' or 'con'.
        issues: List of issue description strings. Empty means all checks passed.
        reporter: Receives the lines; defaults to the console (stdout).
    """
    reporter = resolve_reporter(reporter)
    if not issues:
        reporter.log(f"[{side}] PASSED — no issues found.")
    else:
        reporter.log(f"[{side}] FAILED — {len(issues)} issue(s) found:")
        for issue in issues:
            reporter.log(f"  - {issue}")
