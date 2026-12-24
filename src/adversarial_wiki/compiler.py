"""Wiki compilation engine.

Transforms raw sources into a structured per‑side wiki (articles + index + log),
using the LLM to extract concepts and write article bodies. Public API is
`compile_wiki()`; helpers remain module‑private.

Compiles are atomic per side: :func:`compile_wiki` builds the new wiki in a
staging directory and swaps it in only on success, under the per-topic lock
(see ``fsops`` and ``locking``).

Progress is reported through a ``Reporter`` (``progress`` events only, so the
CLI output is unchanged) and a ``CancelToken`` is checked before every LLM
call.

Prompt size limit (kept deliberately, not fixed here): prompts only see the
first ``_SOURCE_CHAR_LIMIT`` characters of the combined sources
(``_CONTRADICTION_CHAR_LIMIT`` for contradiction flagging). Sources beyond
that point do not reach the model.
"""

from __future__ import annotations

import json
import logging
import re
from datetime import date
from pathlib import Path

from adversarial_wiki import llm
from adversarial_wiki.fsops import staged_dir
from adversarial_wiki.locking import topic_lock
from adversarial_wiki.reporting import (
    CancelToken,
    Reporter,
    checkpoint,
    resolve_reporter,
)
from adversarial_wiki.utils import extract_json, slugify

logger = logging.getLogger(__name__)

# Truncation limits for the combined source text sent to the model. These
# preserve the original behaviour; raising them changes prompts and cost.
_SOURCE_CHAR_LIMIT = 12000
_CONTRADICTION_CHAR_LIMIT = 10000

# Number of top-level steps compile_wiki reports progress for.
_COMPILE_STEPS = 5


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------

def compile_wiki(
    topic: str,
    side: str,
    sources: list[tuple[str, str]],
    topic_dir: Path,
    mode: str = "manual",
    source_records: list[dict] | None = None,
    *,
    reporter: Reporter | None = None,
    cancel: CancelToken | None = None,
) -> None:
    """Compile source content into a structured wiki for one side.

    The new wiki is built in ``wiki/<side>.staging/`` and replaces
    ``wiki/<side>/`` only once every step has succeeded, so a failed or
    cancelled compile leaves the previous wiki untouched and pages from
    earlier compiles do not linger. The per-topic lock is held throughout.

    Args:
        topic: Topic name.
        side: 'pro' or 'con'.
        sources: List of (filename, content) tuples from source documents.
        topic_dir: Path to the topic root directory.
        mode: 'manual' or 'auto' — controls article frontmatter content.
        source_records: In auto mode, list of source dicts with url/title/retrieved
            fields used to populate per-article frontmatter.
        reporter: Receives ``progress`` events ("compile" steps 1-5 and
            "articles" i of n); defaults to the console, which prints none.
        cancel: Checked before every LLM call.

    Raises:
        Cancelled: If ``cancel`` is set before an LLM call.
        TopicLocked: If another process is compiling this topic.
        WikiSwapError: If the new wiki could not replace the old one.
    """
    reporter = resolve_reporter(reporter)
    with (
        topic_lock(topic_dir, reporter=reporter),
        staged_dir(topic_dir / "wiki" / side) as staging,
    ):
        build_wiki(
            topic, side, sources, staging, mode=mode, source_records=source_records,
            reporter=reporter, cancel=cancel,
        )


def build_wiki(
    topic: str,
    side: str,
    sources: list[tuple[str, str]],
    wiki_dir: Path,
    mode: str = "manual",
    source_records: list[dict] | None = None,
    *,
    reporter: Reporter | None = None,
    cancel: CancelToken | None = None,
) -> None:
    """Write one side's wiki into ``wiki_dir`` (no locking, no staging).

    This is the body of :func:`compile_wiki`; callers that add files of
    their own before the swap (auto research writes ``sources.json``) call
    it inside :func:`adversarial_wiki.fsops.staged_dir` while holding
    :func:`adversarial_wiki.locking.topic_lock`.
    """
    reporter = resolve_reporter(reporter)
    wiki_dir.mkdir(parents=True, exist_ok=True)

    combined = _combine_sources(sources)
    logger.info("[%s] %s sources combined (chars=%d)", side, len(sources), len(combined))

    # Step 1: extract concept names
    reporter.progress("compile", 1, _COMPILE_STEPS, side=side)
    raw_concepts = _extract_concepts(topic, side, combined, cancel=cancel)
    logger.debug("[%s] extracted %d raw concepts", side, len(raw_concepts))

    # Filter out concepts with empty slugs; deduplicate slugs
    concepts: list[tuple[str, str]] = []  # (concept_name, slug)
    seen_slugs: set[str] = set()
    for concept in raw_concepts:
        s = slugify(concept)
        if not s or s in seen_slugs:
            continue
        seen_slugs.add(s)
        concepts.append((concept, s))

    # Step 2: write one article per concept
    reporter.progress("compile", 2, _COMPILE_STEPS, side=side)
    written: list[tuple[str, str, str]] = []  # (slug, concept_name, summary)
    for i, (concept, slug) in enumerate(concepts, start=1):
        summary = _write_article(
            topic, side, concept, slug, combined, wiki_dir,
            mode=mode, source_records=source_records, cancel=cancel,
        )
        written.append((slug, concept, summary))
        reporter.progress("articles", i, len(concepts), side=side)
        logger.debug("[%s] wrote article '%s'", side, slug)

    # Step 3: write index.md
    reporter.progress("compile", 3, _COMPILE_STEPS, side=side)
    _write_index(topic, side, written, wiki_dir)
    logger.info("[%s] index.md written (%d articles)", side, len(written))

    # Step 4: write log.md — Fix 9: log actual files written, not raw concept count
    reporter.progress("compile", 4, _COMPILE_STEPS, side=side)
    _write_log(topic, side, sources, written, wiki_dir)

    # Step 5: flag contradictions within this side
    reporter.progress("compile", 5, _COMPILE_STEPS, side=side)
    _flag_contradictions(topic, side, combined, written, wiki_dir, cancel=cancel)
    logger.info("[%s] compilation complete", side)


# ---------------------------------------------------------------------------
# Step 1 — Concept extraction
# ---------------------------------------------------------------------------

def _extract_concepts(
    topic: str,
    side: str,
    combined: str,
    *,
    cancel: CancelToken | None = None,
) -> list[str]:
    """Ask the LLM to identify the major concepts/entities in the sources."""
    system = (
        "You are a knowledge base architect. Your job is to identify the major "
        "concepts, claims, entities, and arguments present in a set of sources "
        "about a topic. You will return ONLY a JSON array of concept names — "
        "short, noun-phrase titles suitable for wiki article headings. "
        "Each concept should be distinct and worth its own article. "
        "Aim for 5-15 concepts depending on source depth. "
        "Return ONLY valid JSON, nothing else."
    )
    user = (
        f"Topic: {topic}\n"
        f"Perspective: {side}\n\n"
        # Only the first _SOURCE_CHAR_LIMIT chars reach the model (see module docstring).
        f"Sources:\n{combined[:_SOURCE_CHAR_LIMIT]}\n\n"
        "Return a JSON array of concept names. Example:\n"
        '["Productivity Gains", "Work-Life Balance", "Remote Collaboration Tools"]'
    )
    checkpoint(cancel)
    response = llm.call(system, user, max_tokens=1024, cancel=cancel)
    try:
        concepts = json.loads(extract_json(response))
        if isinstance(concepts, list):
            return [str(c).strip() for c in concepts if str(c).strip()]
    except (json.JSONDecodeError, ValueError):
        pass
    # Fallback: parse line by line
    return [line.strip('- "\'').strip() for line in response.splitlines() if line.strip()]


# ---------------------------------------------------------------------------
# Step 2 — Article writing
# ---------------------------------------------------------------------------

def _write_article(
    topic: str,
    side: str,
    concept: str,
    slug: str,
    combined: str,
    wiki_dir: Path,
    mode: str = "manual",
    source_records: list[dict] | None = None,
    *,
    cancel: CancelToken | None = None,
) -> str:
    """Write a single wiki article and return its summary."""
    system = (
        "You are writing a wiki article for one side of a structured debate knowledge base. "
        "Write a thorough, well-structured article about the given concept as it relates "
        "to the perspective of your side. "
        "Requirements:\n"
        "- Use markdown with ## subheadings\n"
        "- Cross-reference related concepts using [[Concept Name]] wiki-link syntax\n"
        "- Ground every claim in the provided sources\n"
        "- If sources within this side contradict each other on this concept, "
        "  add a > **Contradiction:** note inline\n"
        "- Do NOT include a top-level # heading (the filename is the title)\n"
        "- End with a ## Summary section: exactly 2-3 sentences summarising the article"
    )
    user = (
        f"Topic: {topic}\n"
        f"Perspective: {side}\n"
        f"Concept to write about: {concept}\n\n"
        # Only the first _SOURCE_CHAR_LIMIT chars reach the model (see module docstring).
        f"Sources:\n{combined[:_SOURCE_CHAR_LIMIT]}"
    )
    checkpoint(cancel)
    article_body = llm.call(system, user, cancel=cancel)

    # Fix 4: only include URLs that actually appear in this article's body,
    # not all source URLs — gives accurate per-article attribution
    alias = json.dumps(concept)
    frontmatter_lines = [
        "---",
        "aliases:",
        f"  - {alias}",
        f"compiled: {date.today()}",
        f"mode: {mode}",
    ]
    if mode == "auto" and source_records:
        cited_urls = [r["url"] for r in source_records if r["url"] in article_body]
        if cited_urls:
            frontmatter_lines.append("sources:")
            for url in cited_urls:
                frontmatter_lines.append(f"  - {url}")
    frontmatter_lines.append("---")
    frontmatter = "\n".join(frontmatter_lines)

    path = wiki_dir / f"{slug}.md"
    path.write_text(
        f"{frontmatter}\n# {concept}\n\n{article_body}\n",
        encoding="utf-8",
    )

    return _extract_summary(article_body, concept)


# ---------------------------------------------------------------------------
# Step 3 — Index
# ---------------------------------------------------------------------------

def _write_index(
    topic: str,
    side: str,
    written: list[tuple[str, str, str]],
    wiki_dir: Path,
) -> None:
    """Write index.md with a 2-3 sentence summary entry per article."""
    lines = [
        f"# {topic} — {side.capitalize()} Wiki Index\n",
        f"*Compiled: {date.today()}*\n",
        "",
    ]
    for slug, concept, summary in written:
        lines.append(f"## [[{slug}]]\n")
        lines.append(f"{summary}\n")

    (wiki_dir / "index.md").write_text("\n".join(lines), encoding="utf-8")


# ---------------------------------------------------------------------------
# Step 4 — Log
# ---------------------------------------------------------------------------

def _write_log(
    topic: str,
    side: str,
    sources: list[tuple[str, str]],
    written: list[tuple[str, str, str]],
    wiki_dir: Path,
) -> None:
    """Write log.md recording what was compiled and when."""
    lines = [
        f"# Compilation Log — {topic} ({side})\n",
        f"**Date:** {date.today()}",
        f"**Sources processed:** {len(sources)}",
        f"**Articles written:** {len(written)}",  # Fix 9: actual files written
        "",
        "## Sources",
    ]
    for name, _ in sources:
        lines.append(f"- {name}")
    lines += [
        "",
        "## Articles",
    ]
    for slug, concept, _ in written:
        lines.append(f"- {concept} → `{slug}.md`")  # Fix 9: include filename for traceability

    (wiki_dir / "log.md").write_text("\n".join(lines), encoding="utf-8")


# ---------------------------------------------------------------------------
# Step 5 — Contradiction flagging
# ---------------------------------------------------------------------------

def _flag_contradictions(
    topic: str,
    side: str,
    combined: str,
    written: list[tuple[str, str, str]],
    wiki_dir: Path,
    *,
    cancel: CancelToken | None = None,
) -> None:
    """Ask LLM to identify contradictions within this side's sources and annotate articles."""
    system = (
        "You are reviewing a set of sources that all support the same perspective. "
        "Identify any factual contradictions — cases where two sources within this "
        "same perspective make incompatible claims. "
        "Return ONLY a JSON array of objects with keys: "
        '"concept" (which article it belongs to), "note" (one sentence describing the contradiction). '
        "If there are no contradictions, return an empty array []."
    )
    user = (
        f"Topic: {topic}\nPerspective: {side}\n\n"
        # Only the first _CONTRADICTION_CHAR_LIMIT chars reach the model.
        f"Sources:\n{combined[:_CONTRADICTION_CHAR_LIMIT]}"
    )
    checkpoint(cancel)
    response = llm.call(system, user, max_tokens=1024, cancel=cancel)

    try:
        flags = json.loads(extract_json(response))
    except (json.JSONDecodeError, ValueError):
        return

    if not isinstance(flags, list):
        return

    slug_map = {slug: (wiki_dir / f"{slug}.md") for slug, _, _ in written}

    for flag in flags:
        concept = flag.get("concept", "")
        note = flag.get("note", "")
        if not concept or not note:
            continue
        slug = slugify(concept)
        article_path = slug_map.get(slug)
        if article_path and article_path.exists():
            content = article_path.read_text(encoding="utf-8")
            contradiction_block = f"\n> **Contradiction:** {note}\n"
            if "## Summary" in content:
                content = content.replace("## Summary", f"{contradiction_block}\n## Summary", 1)
            else:
                content += contradiction_block
            article_path.write_text(content, encoding="utf-8")


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _combine_sources(sources: list[tuple[str, str]]) -> str:
    parts = []
    for name, content in sources:
        parts.append(f"=== Source: {name} ===\n\n{content}")
    return "\n\n---\n\n".join(parts)



def _extract_summary(article_body: str, concept: str) -> str:
    """Extract the ## Summary section from an article, or generate a fallback."""
    match = re.search(r"## Summary\s*\n+(.*?)(?:\n##|\Z)", article_body, re.DOTALL | re.IGNORECASE)
    if match:
        summary = match.group(1).strip()
        sentences = re.split(r"(?<=[.!?])\s+", summary)
        return " ".join(sentences[:3])
    for para in article_body.split("\n\n"):
        para = para.strip().lstrip("#").strip()
        if para and not para.startswith(">"):
            sentences = re.split(r"(?<=[.!?])\s+", para)
            return " ".join(sentences[:2])
    return f"Article about {concept}."
