"""Auto research agent.

Searches the web (DuckDuckGo via `ddgs`), fetches full text with
`trafilatura`, and passes sources to the compiler to build per‑side wikis.

Status lines and warnings go through a ``Reporter``; a ``CancelToken`` is
checked before every LLM call, search query and URL fetch.
"""

from __future__ import annotations

import json
import logging
import re
from datetime import date
from pathlib import Path

from adversarial_wiki import llm
from adversarial_wiki.compiler import build_wiki
from adversarial_wiki.fsops import staged_dir
from adversarial_wiki.locking import topic_lock
from adversarial_wiki.reporting import (
    CancelToken,
    Reporter,
    checkpoint,
    resolve_reporter,
)
from adversarial_wiki.sources import import_trafilatura
from adversarial_wiki.utils import extract_json

logger = logging.getLogger(__name__)

#: ``run_research`` outcome: the side's wiki was rebuilt.
SIDE_COMPILED = "compiled"
#: ``run_research`` outcome: every search query returned nothing.
SIDE_NO_SEARCH_RESULTS = "no_search_results"
#: ``run_research`` outcome: results were found but none could be fetched.
SIDE_NO_CONTENT = "no_content"


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------

def run_research(
    topic: str,
    pro_stance: str | None,
    con_stance: str | None,
    topic_dir: Path,
    *,
    reporter: Reporter | None = None,
    cancel: CancelToken | None = None,
) -> dict[str, str]:
    """Search the web for both stances and compile wikis directly.

    Three steps per side:
      1. Generate search queries via LLM
      2. Search DuckDuckGo to get URLs + snippets
      3. Fetch full content via trafilatura, feed to compiler

    Sources are tracked in YAML frontmatter per article (handled by compiler)
    and in a central sources.json per side.

    Args:
        topic: Topic name.
        pro_stance: Optional custom pro stance description.
        con_stance: Optional custom con stance description.
        topic_dir: Path to the topic root directory.
        reporter: Receives stage, progress and warning events; defaults to
            the console.
        cancel: Checked before every LLM call, search query and URL fetch.

    Each side's articles and ``sources.json`` are built in a staging
    directory and replace ``wiki/<side>/`` only when both are written. The
    per-topic lock is held for the whole run.

    Returns:
        The outcome for each side, keyed ``"pro"`` and ``"con"``: one of
        :data:`SIDE_COMPILED`, :data:`SIDE_NO_SEARCH_RESULTS` (the search
        returned nothing, so that side's wiki was left as it was) or
        :data:`SIDE_NO_CONTENT` (no result could be fetched). The CLI
        ignores it; the desktop helper reports it.

    Raises:
        Cancelled: If ``cancel`` is set at a checkpoint.
        TopicLocked: If another process is compiling this topic.
    """
    reporter = resolve_reporter(reporter)
    with topic_lock(topic_dir, reporter=reporter):
        return _run_research(
            topic, pro_stance, con_stance, topic_dir, reporter=reporter, cancel=cancel,
        )


def _run_research(
    topic: str,
    pro_stance: str | None,
    con_stance: str | None,
    topic_dir: Path,
    *,
    reporter: Reporter,
    cancel: CancelToken | None,
) -> dict[str, str]:
    """Body of :func:`run_research`, run while holding the topic lock."""
    outcomes: dict[str, str] = {}
    pro_desc = pro_stance or f"arguments in favour of {topic}"
    con_desc = con_stance or f"arguments against {topic}"

    for side, stance_desc in [("pro", pro_desc), ("con", con_desc)]:
        reporter.stage("queries", "Generating search queries...", side=side)
        queries = _generate_queries(topic, side, stance_desc, cancel=cancel)
        logger.info("[%s] generated %d queries", side, len(queries))
        reporter.stage("search", f"Searching: {', '.join(queries)}", side=side)

        search_results = _search(queries, reporter=reporter, cancel=cancel)
        logger.info("[%s] search returned %d results", side, len(search_results))
        if not search_results:
            reporter.warning("no search results found.", side=side)
            outcomes[side] = SIDE_NO_SEARCH_RESULTS
            continue

        reporter.stage("fetch", f"Fetching {len(search_results)} sources...", side=side)
        sources, source_records = _fetch_sources(
            search_results, reporter=reporter, cancel=cancel, side=side,
        )
        logger.info("[%s] fetched %d sources", side, len(sources))

        if not sources:
            reporter.warning("could not fetch any source content.", side=side)
            outcomes[side] = SIDE_NO_CONTENT
            continue

        reporter.stage("compile", f"Compiling wiki from {len(sources)} source(s)...", side=side)
        # Articles and sources.json are built together in a staging directory
        # and replace wiki/<side>/ only when both are written.
        with staged_dir(topic_dir / "wiki" / side) as staging:
            build_wiki(
                topic, side, sources, staging, mode="auto", source_records=source_records,
                reporter=reporter, cancel=cancel,
            )
            _write_sources_json(topic, side, source_records, topic_dir, wiki_dir=staging)
        reporter.stage("done", "Done.", side=side)
        outcomes[side] = SIDE_COMPILED
    return outcomes


# ---------------------------------------------------------------------------
# Step 1 — Query generation
# ---------------------------------------------------------------------------

def _generate_queries(
    topic: str,
    side: str,
    stance_desc: str,
    *,
    cancel: CancelToken | None = None,
) -> list[str]:
    """Ask LLM to generate 3-5 diverse search queries for this stance.

    Falls back to a single generic query if the LLM returns invalid JSON or
    an empty list — ensuring we always have something to search with.

    Args:
        topic: Topic name.
        side: 'pro' or 'con' perspective label.
        stance_desc: Human-readable stance description (used in the prompt).
        cancel: Checked before the LLM call.

    Returns:
        List of 1-5 search query strings.
    """
    system = (
        "You generate web search queries to research a specific perspective on a topic. "
        "Return ONLY a JSON array of 3-5 search query strings. "
        "Queries should be varied — some factual, some citing studies, some recent. "
        "Return ONLY valid JSON, nothing else."
    )
    user = (
        f"Topic: {topic}\n"
        f"Perspective to research: {stance_desc}\n\n"
        'Return a JSON array of search queries. Example: ["query one", "query two", "query three"]'
    )
    checkpoint(cancel)
    response = llm.call(system, user, max_tokens=512, cancel=cancel)
    try:
        queries = json.loads(extract_json(response))
        if isinstance(queries, list):
            # Cap at 5 and strip whitespace; guard against empty list after filtering
            cleaned = [str(q).strip() for q in queries if str(q).strip()][:5]
            if cleaned:
                logger.debug("[%s] generated queries: %s", side, cleaned)
                return cleaned
    except (json.JSONDecodeError, ValueError):
        logger.warning("[%s] could not parse query list, using fallback", side)
    # Fallback: one generic query combining topic and stance
    return [f"{topic} {stance_desc}"]


# ---------------------------------------------------------------------------
# Step 2 — Web search via DuckDuckGo
# ---------------------------------------------------------------------------

def _search(
    queries: list[str],
    *,
    reporter: Reporter | None = None,
    cancel: CancelToken | None = None,
) -> list[dict]:
    """Run each query against DuckDuckGo and return deduplicated results.

    Uses a single DDGS session for all queries (more efficient than
    opening a new connection per query). URLs are deduplicated globally
    across all queries so the same page isn't fetched twice.

    Args:
        queries: List of search query strings.
        reporter: Receives per-query failure warnings; defaults to the console.
        cancel: Checked before each search query.

    Returns:
        List of result dicts with keys: url, title, snippet, query.
    """
    from ddgs import DDGS

    reporter = resolve_reporter(reporter)
    checkpoint(cancel)

    seen_urls: set[str] = set()
    results: list[dict] = []

    with DDGS() as ddgs:
        for query in queries:
            checkpoint(cancel)
            logger.debug("Searching: %r", query)
            try:
                for r in ddgs.text(query, max_results=5) or []:
                    url = r.get("href", "")
                    if url and url not in seen_urls:
                        seen_urls.add(url)
                        results.append({
                            "url": url,
                            "title": r.get("title", ""),
                            "snippet": r.get("body", ""),
                            "query": query,
                        })
            except Exception as e:
                reporter.warning(f"search failed for '{query}': {e}")
                logger.warning("Search failed for %r: %s", query, e)

    logger.debug("Search complete: %d unique URLs across %d queries", len(results), len(queries))
    return results


# ---------------------------------------------------------------------------
# Step 3 — Fetch full content
# ---------------------------------------------------------------------------

def _fetch_sources(
    search_results: list[dict],
    *,
    reporter: Reporter | None = None,
    cancel: CancelToken | None = None,
    side: str | None = None,
) -> tuple[list[tuple[str, str]], list[dict]]:
    """Fetch full text for each search result via trafilatura.

    Per-URL failures are warned and skipped — a partial result set is
    better than aborting the entire compilation.

    Args:
        search_results: List of result dicts from `_search`.
        reporter: Receives per-URL warnings and fetch progress; defaults to
            the console.
        cancel: Checked before each URL fetch.
        side: Side label attached to progress events.

    Returns:
        sources: List of (filename, content) tuples ready for the compiler.
        source_records: Enriched dicts for sources.json with url/title/retrieved.
    """
    trafilatura = import_trafilatura()

    reporter = resolve_reporter(reporter)
    sources: list[tuple[str, str]] = []
    source_records: list[dict] = []

    total = len(search_results)
    for i, result in enumerate(search_results, start=1):
        checkpoint(cancel)
        reporter.progress("fetch", i, total, side=side)
        url = result["url"]
        logger.debug("Fetching %s", url)
        try:
            downloaded = trafilatura.fetch_url(url)
            if not downloaded:
                reporter.warning(f"could not fetch {url}")
                logger.warning("Could not fetch %s", url)
                continue
            text = trafilatura.extract(downloaded)
            if not text or not text.strip():
                reporter.warning(f"no content extracted from {url}")
                logger.warning("No content extracted from %s", url)
                continue

            filename = _url_to_filename(url)
            # Prepend source metadata so the LLM can cite the URL in articles
            content = f"[Source: {url}]\n[Title: {result['title']}]\n\n{text}"
            sources.append((filename, content))
            source_records.append({
                "url": url,
                "title": result["title"],
                "retrieved": str(date.today()),
                "used_in": [],  # populated later by _write_sources_json
            })
            logger.debug("Fetched %d chars from %s", len(text), url)
        except Exception as e:
            reporter.warning(f"error fetching {url}: {e}")
            logger.warning("Error fetching %s: %s", url, e)

    return sources, source_records


# ---------------------------------------------------------------------------
# sources.json
# ---------------------------------------------------------------------------

def _write_sources_json(
    topic: str,
    side: str,
    source_records: list[dict],
    topic_dir: Path,
    *,
    wiki_dir: Path | None = None,
) -> None:
    """Write sources.json to wiki/{side}/ with full source attribution.

    Scans all article files to populate the `used_in` field for each source
    record (i.e. which articles cite that URL). This must be called *after*
    `compile_wiki` so the article files already exist.

    Args:
        topic: Topic name.
        side: 'pro' or 'con'.
        source_records: List of source dicts (url, title, retrieved, used_in).
        topic_dir: Topic root directory.
        wiki_dir: Directory to write into instead of ``wiki/<side>`` (the
            staging directory during a compile).
    """
    if wiki_dir is None:
        wiki_dir = topic_dir / "wiki" / side
    wiki_dir.mkdir(parents=True, exist_ok=True)

    # Populate used_in by scanning articles for each URL
    for record in source_records:
        record["used_in"] = _find_articles_using_url(record["url"], wiki_dir)

    data = {
        "topic": topic,
        "side": side,
        "compiled": str(date.today()),
        "mode": "auto",
        "sources": source_records,
    }
    path = wiki_dir / "sources.json"
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
    logger.debug("Wrote sources.json with %d records to %s", len(source_records), path)


def _find_articles_using_url(url: str, wiki_dir: Path) -> list[str]:
    """Scan article files to find which ones reference this URL."""
    used_in = []
    for md_file in wiki_dir.glob("*.md"):
        if md_file.name in ("index.md", "log.md"):
            continue
        try:
            content = md_file.read_text(encoding="utf-8")
            if url in content:
                used_in.append(md_file.name)
        except Exception:
            pass
    return used_in


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _url_to_filename(url: str) -> str:
    """Convert a URL to a short readable filename."""
    name = re.sub(r"^https?://(www\.)?", "", url)
    name = re.sub(r"[^\w.-]", "-", name)
    name = re.sub(r"-+", "-", name).strip("-")
    return f"{name[:60]}.txt"
