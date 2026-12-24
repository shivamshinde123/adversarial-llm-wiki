"""Debate engine — three-call pipeline with smart retrieval.

Coordinates retrieval of relevant wiki articles from both sides, runs the
three LLM calls (pro argues, con argues, assumption surfacer), writes the
structured output, and optionally runs an interactive clarifying-questions
loop.

Console output goes through a ``Reporter`` and answers for the clarifying
loop come from an ``ask`` callable, so the engine never touches the terminal
itself. A ``CancelToken`` is checked before every LLM call and before each
prompt for answers.

Session API (for front ends that run a debate over several user turns, such
as the desktop app):

- :func:`start_debate` runs the three-call debate, writes ``output.md`` and
  a ``state.json`` beside it, and returns a :class:`DebateSession`.
- :func:`answer_round` loads that state (after a restart too), runs one
  clarifying round, appends it to ``output.md`` and updates ``state.json``.
- :func:`load_debate` reads a debate's state without changing anything.

``run_debate`` (the CLI) is ``start_debate`` followed by the interactive
loop, which takes each round through the same code as ``answer_round``.

Nothing is ever overwritten: asking a question whose folder already exists
creates ``debates/<slug>-2/`` (then ``-3`` and so on) instead of replacing
the earlier debate, and rounds are only ever appended to ``output.md``.
"""

from __future__ import annotations

import json
import logging
import os
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from pathlib import Path

from adversarial_wiki import llm
from adversarial_wiki.errors import DebateNotFound, DebateStateError, WikiError
from adversarial_wiki.fsops import atomic_write_text
from adversarial_wiki.locking import file_lock
from adversarial_wiki.reporting import (
    AskFn,
    CancelToken,
    Reporter,
    checkpoint,
    resolve_ask,
    resolve_reporter,
)
from adversarial_wiki.utils import slugify

logger = logging.getLogger(__name__)

_MAX_ROUNDS = 10  # safety cap on clarifying questions loop

#: Name of the resumable-state file written next to each ``output.md``.
STATE_FILENAME = "state.json"
#: Version of the ``state.json`` layout; bumped on incompatible changes.
STATE_VERSION = 1
# Lock held while a round is taken, so two callers never append at once.
_ROUND_LOCK_FILENAME = ".round.lock"
# Used as the folder name when a question has no letters or digits.
_EMPTY_SLUG_FALLBACK = "debate"


def _now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


@dataclass
class DebateSession:
    """In-memory view of one debate and its clarifying rounds.

    ``rounds`` holds one dict per answered round, in order:
    ``{"round": 2, "answer": "...", "questions": "..."}``. Rounds are
    numbered from 2 because the initial debate is round 1, matching the
    ``## Round N`` headings in ``output.md``.
    """

    topic: str
    question: str
    debate_dir: Path
    pro_argument: str
    con_argument: str
    assumptions: str
    pro_articles: list[tuple[str, str]]
    con_articles: list[tuple[str, str]]
    rounds: list[dict] = field(default_factory=list)
    max_rounds: int = _MAX_ROUNDS
    created: str = field(default_factory=_now)
    updated: str = field(default_factory=_now)
    #: False for the stateless loop used by direct ``_clarifying_loop`` calls.
    persist: bool = True
    #: Overrides ``debate_dir / "output.md"`` for the stateless loop.
    output_file: Path | None = None

    @property
    def debate_id(self) -> str:
        """Folder name under ``debates/``; pass it to :func:`answer_round`."""
        return self.debate_dir.name

    @property
    def output_path(self) -> Path:
        return self.output_file if self.output_file is not None else self.debate_dir / "output.md"

    @property
    def state_path(self) -> Path:
        return self.debate_dir / STATE_FILENAME

    @property
    def answers(self) -> list[str]:
        return [r["answer"] for r in self.rounds]

    @property
    def next_round(self) -> int:
        """Number of the round the next answer starts (2 for the first)."""
        return len(self.rounds) + 2

    @property
    def rounds_remaining(self) -> int:
        return max(self.max_rounds - len(self.rounds), 0)

    @property
    def status(self) -> str:
        """``"open"`` while rounds remain, ``"complete"`` at the round cap."""
        return "open" if self.rounds_remaining else "complete"

    @property
    def latest_questions(self) -> str:
        """The questions the user should answer next.

        The assumption surfacer's output after the initial debate, then the
        newest round's follow-up questions.
        """
        return self.rounds[-1]["questions"] if self.rounds else self.assumptions

    def to_state(self, pending: dict | None = None) -> dict:
        """Return the JSON-serialisable ``state.json`` content."""
        return {
            "version": STATE_VERSION,
            "topic": self.topic,
            "question": self.question,
            "debate_id": self.debate_id,
            "created": self.created,
            "updated": self.updated,
            "status": self.status,
            "max_rounds": self.max_rounds,
            "pro_argument": self.pro_argument,
            "con_argument": self.con_argument,
            "assumptions": self.assumptions,
            # Article text is stored so a resumed debate sends the model the
            # same context even if the wiki has been recompiled since.
            "pro_articles": [{"slug": s, "content": c} for s, c in self.pro_articles],
            "con_articles": [{"slug": s, "content": c} for s, c in self.con_articles],
            "rounds": list(self.rounds),
            "pending_append": pending,
        }

    @classmethod
    def from_state(cls, data: dict, debate_dir: Path) -> DebateSession:
        """Build a session from parsed ``state.json`` content.

        Raises:
            DebateStateError: If the content is not a state this version
                can resume.
        """
        try:
            if data.get("version") != STATE_VERSION:
                raise DebateStateError(
                    f"{debate_dir / STATE_FILENAME} has unsupported version "
                    f"{data.get('version')!r}; this version reads version {STATE_VERSION}."
                )
            rounds = [
                {"round": int(r["round"]), "answer": str(r["answer"]), "questions": str(r["questions"])}
                for r in data["rounds"]
            ]
            return cls(
                topic=str(data["topic"]),
                question=str(data["question"]),
                debate_dir=debate_dir,
                pro_argument=str(data["pro_argument"]),
                con_argument=str(data["con_argument"]),
                assumptions=str(data["assumptions"]),
                pro_articles=[(str(a["slug"]), str(a["content"])) for a in data["pro_articles"]],
                con_articles=[(str(a["slug"]), str(a["content"])) for a in data["con_articles"]],
                rounds=rounds,
                max_rounds=int(data["max_rounds"]),
                created=str(data["created"]),
                updated=str(data["updated"]),
            )
        except (KeyError, TypeError, ValueError, AttributeError) as exc:
            raise DebateStateError(
                f"{debate_dir / STATE_FILENAME} is damaged and cannot be resumed ({exc!r})."
            ) from exc


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------

def run_debate(
    topic: str,
    question: str,
    topic_dir: Path,
    *,
    reporter: Reporter | None = None,
    cancel: CancelToken | None = None,
    ask: AskFn | None = None,
) -> Path:
    """Run the full debate pipeline for a question against a compiled topic.

    Steps:
      1. Smart retrieval: read index.md from both sides, identify relevant articles
      2. Call 1 — Pro argues: strongest pro argument, grounded in wiki/pro articles
      3. Call 2 — Con argues: strongest con argument, grounded in wiki/con articles
      4. Call 3 — Hidden assumption surfacer: finds underlying assumptions, generates
         3 clarifying questions
      5. Save structured output to debates/[question-slug]/output.md (a new
         ``-2``, ``-3``... folder if that question was asked before) with a
         resumable state.json beside it
      6. Clarifying questions loop: user answers questions, LLM generates 3 deeper
         follow-ups each round; appended to output.md until user types stop/exit

    Steps 1-5 are :func:`start_debate`; each round of step 6 goes through
    the same code as :func:`answer_round`.

    Args:
        topic: Topic name.
        question: The user's question.
        topic_dir: Path to the topic root directory.
        reporter: Receives stage, progress and log events; defaults to the
            console.
        cancel: Checked before every LLM call and before each answer prompt.
        ask: Answer source for the clarifying loop, called as
            ``ask(prompt, default)``. Defaults to the reporter's ``ask``
            method; when neither exists the loop is skipped.

    Returns:
        Path to the saved ``output.md``.

    Raises:
        Cancelled: If ``cancel`` is set at a checkpoint. Rounds already
            appended to ``output.md`` are kept.
    """
    reporter = resolve_reporter(reporter)
    session = start_debate(topic, question, topic_dir, reporter=reporter, cancel=cancel)
    _clarifying_loop(
        session.topic, session.question, session.pro_argument, session.con_argument,
        session.pro_articles, session.con_articles, session.output_path,
        reporter=reporter, cancel=cancel, ask=ask, session=session,
    )
    return session.output_path


def start_debate(
    topic: str,
    question: str,
    topic_dir: Path,
    *,
    reporter: Reporter | None = None,
    cancel: CancelToken | None = None,
) -> DebateSession:
    """Run the three-call debate and save it, ready for clarifying rounds.

    Writes ``debates/<id>/output.md`` (same format as always) and
    ``debates/<id>/state.json``. ``<id>`` is the question's slug, or the
    slug with ``-2``, ``-3``... appended when that folder already exists,
    so an earlier debate of the same question is never overwritten.

    Emits the same reporter events the CLI has always printed, ending with
    the debate display. Nothing is written if the debate is cancelled or an
    LLM call fails.

    Returns:
        The new session; its ``debate_id`` identifies it to
        :func:`answer_round`, and ``latest_questions`` holds the three
        clarifying questions.

    Raises:
        Cancelled: If ``cancel`` is set before an LLM call.
    """
    reporter = resolve_reporter(reporter)
    wiki_pro = topic_dir / "wiki" / "pro"
    wiki_con = topic_dir / "wiki" / "con"

    # Step 1: smart retrieval
    reporter.stage("retrieve", "Identifying relevant articles...")
    pro_articles = _retrieve_articles(question, wiki_pro, "pro", cancel=cancel)
    con_articles = _retrieve_articles(question, wiki_con, "con", cancel=cancel)

    reporter.stage(
        "retrieved",
        f"Loaded {len(pro_articles)} pro article(s), {len(con_articles)} con article(s).",
    )
    logger.info("retrieved pro=%d con=%d", len(pro_articles), len(con_articles))

    # Step 2: pro argues
    reporter.stage("argue_pro", "[Call 1/3] Pro side arguing...")
    reporter.progress("debate", 1, 3)
    pro_argument = _argue(topic, question, "pro", pro_articles, cancel=cancel)
    logger.debug("pro argument chars=%d", len(pro_argument))

    # Step 3: con argues
    reporter.stage("argue_con", "[Call 2/3] Con side arguing...")
    reporter.progress("debate", 2, 3)
    con_argument = _argue(topic, question, "con", con_articles, cancel=cancel)
    logger.debug("con argument chars=%d", len(con_argument))

    # Step 4: hidden assumption surfacer
    reporter.stage("assumptions", "[Call 3/3] Surfacing hidden assumptions...")
    reporter.progress("debate", 3, 3)
    assumptions = _surface_assumptions(topic, question, pro_argument, con_argument, cancel=cancel)
    logger.debug("assumptions chars=%d", len(assumptions))

    # Step 5: save output and the resumable state beside it
    output_path = _save_output(question, pro_argument, con_argument, assumptions, topic_dir, pro_articles, con_articles)
    session = DebateSession(
        topic=topic,
        question=question,
        debate_dir=output_path.parent,
        pro_argument=pro_argument,
        con_argument=con_argument,
        assumptions=assumptions,
        pro_articles=pro_articles,
        con_articles=con_articles,
        max_rounds=_MAX_ROUNDS,
    )
    _write_state(session)
    reporter.log("")
    reporter.log(f"Debate saved to: {output_path}")
    logger.info("output saved: %s", output_path)
    reporter.log("")
    reporter.log("=" * 60)
    reporter.log(_format_for_display(question, pro_argument, con_argument, assumptions))
    return session


def answer_round(
    topic: str,
    debate_id: str,
    answer: str,
    topic_dir: Path,
    *,
    reporter: Reporter | None = None,
    cancel: CancelToken | None = None,
) -> DebateSession:
    """Take one clarifying round of a saved debate, after a restart too.

    Loads ``debates/<debate_id>/state.json``, generates three follow-up
    questions from the wiki articles and every answer so far plus
    ``answer``, appends the round to ``output.md`` exactly as the CLI does
    and saves the new state. A per-debate lock stops two callers taking a
    round of the same debate at once. Nothing is written if the call is
    cancelled or the LLM call fails.

    Args:
        topic: Topic name (used in messages; prompts use the name stored
            when the debate started).
        debate_id: ``DebateSession.debate_id`` from :func:`start_debate` or
            :func:`load_debate`.
        answer: The user's answers to the latest questions, as free text.
        topic_dir: Path to the topic root directory.
        reporter: Receives the same events the CLI prints for a round.
        cancel: Checked before the LLM call.

    Returns:
        The updated session; ``latest_questions`` holds the new questions.

    Raises:
        DebateNotFound: If the debate does not exist.
        DebateStateError: If it has no usable ``state.json`` (for example a
            debate saved by an older version), the round cap is reached, or
            ``answer`` is blank.
        Cancelled: If ``cancel`` is set before the LLM call.
    """
    reporter = resolve_reporter(reporter)
    if not isinstance(answer, str) or not answer.strip():
        raise DebateStateError("The answer is empty; type an answer to the questions.")
    debate_dir = _debate_dir(topic, topic_dir, debate_id)
    with _round_lock(debate_dir, reporter=reporter):
        session = _load_and_recover(topic, debate_dir)
        if not session.rounds_remaining:
            raise DebateStateError(
                f"Debate '{debate_id}' has reached the limit of {session.max_rounds} "
                "clarifying rounds; ask a new question to keep going."
            )
        _take_round(session, answer, reporter=reporter, cancel=cancel)
    return session


def load_debate(topic: str, debate_id: str, topic_dir: Path) -> DebateSession:
    """Return a saved debate's session without changing any file.

    Raises:
        DebateNotFound: If the debate does not exist.
        DebateStateError: If it has no usable ``state.json``.
    """
    debate_dir = _debate_dir(topic, topic_dir, debate_id)
    # A pending append (a crash mid-round) is already counted in the
    # session's rounds; the next answer_round finishes writing it to
    # output.md. Reading never repairs, so this stays side-effect free.
    session, _pending = _read_state(topic, debate_dir)
    return session


# ---------------------------------------------------------------------------
# Step 1 — Smart retrieval
# ---------------------------------------------------------------------------

_FALLBACK_ARTICLE_LIMIT = 10


def _retrieve_articles(
    question: str,
    wiki_dir: Path,
    side: str,
    *,
    cancel: CancelToken | None = None,
) -> list[tuple[str, str]]:
    """Two-step retrieval: read index.md first, then only relevant articles.

    Loads only LLM-identified articles; falls back to at most
    _FALLBACK_ARTICLE_LIMIT articles when retrieval returns nothing.
    """
    index_path = wiki_dir / "index.md"
    if not index_path.exists():
        return []

    index_content = index_path.read_text(encoding="utf-8")

    # Pre-compute valid stems to guard against path traversal in LLM output
    valid_stems = {
        p.stem for p in wiki_dir.glob("*.md")
        if p.name not in ("index.md", "log.md")
    }

    # Ask LLM which articles are relevant based on index summaries
    system = (
        "You are a retrieval assistant for a wiki knowledge base. "
        "Given a user question and a wiki index (which contains article titles and summaries), "
        "identify which articles are relevant to answering the question. "
        "Return ONLY a JSON array of article filenames (without the .md extension). "
        "Be selective — only include articles that are genuinely relevant. "
        "Return ONLY valid JSON, nothing else."
    )
    user = (
        f"Question: {question}\n\n"
        f"Wiki index ({side} side):\n{index_content}\n\n"
        "Return a JSON array of relevant article slugs. "
        'Example: ["productivity", "work-life-balance"]'
    )
    checkpoint(cancel)
    response = llm.call(system, user, max_tokens=512, cancel=cancel)

    slugs = _parse_slug_list(response)

    # Load only identified articles that exist in the wiki (defense-in-depth)
    articles: list[tuple[str, str]] = []
    for slug in slugs:
        if slug not in valid_stems:
            continue
        article_path = wiki_dir / f"{slug}.md"
        content = article_path.read_text(encoding="utf-8")
        articles.append((slug, content))

    # Fallback: if retrieval returned nothing, load up to the cap
    if not articles:
        for md_file in sorted(wiki_dir.glob("*.md"))[:_FALLBACK_ARTICLE_LIMIT]:
            if md_file.name not in ("index.md", "log.md"):
                articles.append((md_file.stem, md_file.read_text(encoding="utf-8")))

    return articles


# ---------------------------------------------------------------------------
# Step 2 & 3 — Argue
# ---------------------------------------------------------------------------

def _argue(
    topic: str,
    question: str,
    side: str,
    articles: list[tuple[str, str]],
    *,
    cancel: CancelToken | None = None,
) -> str:
    """Generate the strongest argument for one side grounded in its wiki articles."""
    articles_text = _format_articles(articles)

    system = (
        f"You are arguing the {side} perspective in a structured debate. "
        "Your argument must be grounded strictly in the provided wiki articles — "
        "do not introduce outside information. "
        "Make the strongest possible case for your side. "
        "Cite specific wiki articles by name using [[article-name]] syntax. "
        "Structure your argument with clear paragraphs. "
        "Be direct and substantive — no preamble."
    )
    user = (
        f"Topic: {topic}\n"
        f"Question: {question}\n\n"
        f"Your wiki articles ({side} perspective):\n{articles_text}"
    )
    checkpoint(cancel)
    return llm.call(system, user, cancel=cancel)


# ---------------------------------------------------------------------------
# Step 4 — Hidden assumption surfacer
# ---------------------------------------------------------------------------

def _surface_assumptions(
    topic: str,
    question: str,
    pro_argument: str,
    con_argument: str,
    *,
    cancel: CancelToken | None = None,
) -> str:
    """Find hidden assumptions in both arguments and generate clarifying questions."""
    system = (
        "You are an epistemics analyst examining a structured debate. "
        "Your job is NOT to pick a winner. "
        "Your job is to find the underlying assumption each side is making "
        "that the other side is not explicitly challenging. "
        "Then generate 3 clarifying questions the user should answer before making a decision. "
        "The questions should be progressively more targeted to the user's specific situation. "
        "Structure your output EXACTLY as:\n\n"
        "### Wiki A assumes:\n[one paragraph describing the core assumption]\n\n"
        "### Wiki B assumes:\n[one paragraph describing the core assumption]\n\n"
        "## Before You Decide, Answer These\n"
        "1. [question]\n"
        "2. [question]\n"
        "3. [question]"
    )
    user = (
        f"Topic: {topic}\n"
        f"Question: {question}\n\n"
        f"## Wiki A (Pro) Argues:\n{pro_argument}\n\n"
        f"## Wiki B (Con) Argues:\n{con_argument}"
    )
    checkpoint(cancel)
    return llm.call(system, user, cancel=cancel)


# ---------------------------------------------------------------------------
# Step 5 — Output formatting and saving
# ---------------------------------------------------------------------------

def _save_output(
    question: str,
    pro_argument: str,
    con_argument: str,
    assumptions: str,
    topic_dir: Path,
    pro_articles: list[tuple[str, str]] | None = None,
    con_articles: list[tuple[str, str]] | None = None,
) -> Path:
    """Format and save the debate output to a new debates/<id>/output.md.

    ``<id>`` is the question slug, suffixed ``-2``, ``-3``... when a folder
    of that name exists, so an earlier debate is never overwritten.
    """
    debate_dir = _create_debate_dir(topic_dir, question)
    output_path = debate_dir / "output.md"

    content = _format_output_md(question, pro_argument, con_argument, assumptions, pro_articles, con_articles)
    # Text mode, like the write_text call this replaces, so output.md bytes
    # (including Windows line endings) are unchanged; "x" never overwrites.
    with output_path.open("x", encoding="utf-8") as f:
        f.write(content)
    return output_path


def _create_debate_dir(topic_dir: Path, question: str) -> Path:
    """Create and return a new, empty folder for a debate of ``question``.

    Tries ``<slug>``, then ``<slug>-2``, ``<slug>-3``... and claims the
    first that does not exist with an exclusive ``mkdir``, so two debates
    started at the same moment never share a folder.
    """
    base = slugify(question) or _EMPTY_SLUG_FALLBACK
    debates = topic_dir / "debates"
    debates.mkdir(parents=True, exist_ok=True)
    n = 1
    while True:
        candidate = debates / (base if n == 1 else f"{base}-{n}")
        try:
            candidate.mkdir()
        except FileExistsError:
            n += 1
            continue
        if n > 1:
            logger.info("debate folder %s exists; using %s", base, candidate.name)
        return candidate


def _format_output_md(
    question: str,
    pro_argument: str,
    con_argument: str,
    assumptions: str,
    pro_articles: list[tuple[str, str]] | None = None,
    con_articles: list[tuple[str, str]] | None = None,
) -> str:
    sources_section = _format_sources(pro_articles or [], con_articles or [])
    return (
        f"# Question\n\n{question}\n\n"
        f"*Generated: {date.today()}*\n\n"
        "---\n\n"
        f"## Wiki A Argues\n\n{pro_argument}\n\n"
        "---\n\n"
        f"## Wiki B Argues\n\n{con_argument}\n\n"
        "---\n\n"
        f"## Hidden Assumptions\n\n{assumptions}\n\n"
        "---\n\n"
        f"## Sources\n\n{sources_section}"
    )


def _format_for_display(
    question: str,
    pro_argument: str,
    con_argument: str,
    assumptions: str,
) -> str:
    """Compact terminal display of the debate result."""
    sep = "-" * 60
    return (
        f"QUESTION: {question}\n\n"
        f"{sep}\nWIKI A ARGUES\n{sep}\n{pro_argument}\n\n"
        f"{sep}\nWIKI B ARGUES\n{sep}\n{con_argument}\n\n"
        f"{sep}\nHIDDEN ASSUMPTIONS & CLARIFYING QUESTIONS\n{sep}\n{assumptions}\n"
    )


# ---------------------------------------------------------------------------
# Step 6 — Clarifying questions loop
# ---------------------------------------------------------------------------

def _clarifying_loop(
    topic: str,
    question: str,
    pro_argument: str,
    con_argument: str,
    pro_articles: list[tuple[str, str]],
    con_articles: list[tuple[str, str]],
    output_path: Path,
    *,
    reporter: Reporter | None = None,
    cancel: CancelToken | None = None,
    ask: AskFn | None = None,
    session: DebateSession | None = None,
) -> None:
    """Interactive loop: user answers questions, LLM generates deeper follow-ups.

    Each round is appended to output_path. Nothing is ever overwritten.
    Type 'stop' or 'exit' to quit. Answers come from ``ask`` (or the
    reporter's ``ask`` method); without either the loop is skipped.

    With ``session`` (from :func:`start_debate`), every round goes through
    the same code as :func:`answer_round` and is saved to ``state.json``, so
    the debate can be resumed later. Without it the loop keeps its state in
    memory only.
    """
    reporter = resolve_reporter(reporter)
    ask = resolve_ask(reporter, ask)
    if ask is None:
        logger.debug("no answer source; skipping clarifying loop")
        return

    if session is None:
        session = DebateSession(
            topic=topic,
            question=question,
            debate_dir=output_path.parent,
            pro_argument=pro_argument,
            con_argument=con_argument,
            assumptions="",
            pro_articles=pro_articles,
            con_articles=con_articles,
            max_rounds=_MAX_ROUNDS,
            persist=False,
            output_file=output_path,
        )

    reporter.log("")
    reporter.log("Answer the clarifying questions above, or type 'stop' to finish.")

    while session.rounds_remaining:  # rounds 2..11 → 10 iterations max
        checkpoint(cancel)
        user_input = ask("Your answers (press Enter or type 'stop' to finish)", "stop")
        if user_input.strip().lower() in ("stop", "exit"):
            break

        if session.persist:
            with _round_lock(session.debate_dir, reporter=reporter):
                _take_round(session, user_input, reporter=reporter, cancel=cancel)
        else:
            _take_round(session, user_input, reporter=reporter, cancel=cancel)


def _take_round(
    session: DebateSession,
    answer: str,
    *,
    reporter: Reporter,
    cancel: CancelToken | None,
) -> str:
    """Run one clarifying round: generate questions, append, save state.

    Shared by the CLI loop and :func:`answer_round`; the reporter events
    are the lines the CLI has always printed for a round.
    """
    round_num = session.next_round
    reporter.log("")
    reporter.stage("followup", f"[Round {round_num}] Generating follow-up questions...")
    new_questions = _generate_followup_questions(
        session.topic, session.question, session.pro_argument, session.con_argument,
        session.pro_articles, session.con_articles, [*session.answers, answer], cancel=cancel,
    )

    round_text = _format_round(round_num, answer, new_questions)
    _commit_round(session, {"round": round_num, "answer": answer, "questions": new_questions}, round_text)

    reporter.log("")
    reporter.log("=" * 60)
    reporter.log(new_questions)
    return new_questions


def _generate_followup_questions(
    topic: str,
    question: str,
    pro_argument: str,
    con_argument: str,
    pro_articles: list[tuple[str, str]],
    con_articles: list[tuple[str, str]],
    all_answers: list[str],
    *,
    cancel: CancelToken | None = None,
) -> str:
    """Generate 3 follow-up questions grounded in wiki knowledge and user answers so far.

    Note: passes full wiki articles + all prior answers every round. Context grows
    linearly with round count and article count — acceptable for typical wikis but
    could approach token limits for very large topics in late rounds.
    """
    articles_text = (
        "### Wiki A (Pro) Articles\n" + _format_articles(pro_articles) +
        "\n\n### Wiki B (Con) Articles\n" + _format_articles(con_articles)
    )
    answers_text = "\n\n".join(
        f"Round {i + 1} answers:\n{ans}" for i, ans in enumerate(all_answers)
    )
    system = (
        "You are an epistemics analyst deepening a structured debate. "
        "The user has answered some clarifying questions. "
        "Generate exactly 3 new follow-up questions grounded in the wiki knowledge "
        "and informed by the user's answers so far. "
        "Questions must be progressively more targeted to the user's specific situation. "
        "Do not repeat questions the user has already answered. "
        "Structure your output EXACTLY as:\n\n"
        "### New Questions Based On Your Answers\n"
        "1. [question]\n"
        "2. [question]\n"
        "3. [question]"
    )
    user = (
        f"Topic: {topic}\n"
        f"Original question: {question}\n\n"
        f"## Debate Summary\n"
        f"### Pro argues:\n{pro_argument}\n\n"
        f"### Con argues:\n{con_argument}\n\n"
        f"## Wiki Articles\n{articles_text}\n\n"
        f"## User Answers So Far\n{answers_text}"
    )
    checkpoint(cancel)
    return llm.call(system, user, cancel=cancel)


def _format_round(round_num: int, user_answers: str, new_questions: str) -> str:
    """Format one round as a markdown section to append to output.md."""
    return (
        f"\n---\n\n"
        f"## Round {round_num}\n\n"
        f"### Your Answers\n\n{user_answers}\n\n"
        f"{new_questions}\n"
    )


def _append_round(output_path: Path, round_text: str) -> None:
    """Append a formatted round to the output file."""
    with output_path.open("a", encoding="utf-8") as f:
        f.write(round_text)


# ---------------------------------------------------------------------------
# Session state (state.json) and crash-safe round appends
# ---------------------------------------------------------------------------

def _disk_bytes(text: str) -> bytes:
    """Bytes a text-mode UTF-8 write of ``text`` puts on disk on this OS."""
    return text.replace("\n", os.linesep).encode("utf-8")


def _commit_round(session: DebateSession, record: dict, round_text: str) -> None:
    """Record a round in ``state.json`` and append it to ``output.md``.

    Order for a persisted session: (1) save state with the round and a
    ``pending_append`` naming the bytes to append and the offset they start
    at, (2) append to ``output.md``, (3) save state without the pending
    marker. A crash after (1) is repaired by the next :func:`answer_round`,
    which finishes the append exactly once. A failure in (1) leaves both
    files as they were.
    """
    if not session.persist:
        _append_round(session.output_path, round_text)
        session.rounds.append(record)
        return

    pending = {"offset": session.output_path.stat().st_size, "text": round_text}
    previous_updated = session.updated
    session.rounds.append(record)
    session.updated = _now()
    try:
        _write_state(session, pending)
    except BaseException:
        session.rounds.pop()
        session.updated = previous_updated
        raise
    _apply_pending(session.output_path, pending)
    _write_state(session)


def _apply_pending(output_path: Path, pending: dict) -> None:
    """Make sure ``pending["text"]`` appears once at ``pending["offset"]``.

    Idempotent: does nothing if the bytes are already there, finishes a
    partial append, and otherwise appends at the end. Never truncates.
    """
    data = _disk_bytes(pending["text"])
    offset = pending["offset"]
    with output_path.open("r+b") as f:
        size = f.seek(0, os.SEEK_END)
        if size >= offset:
            f.seek(offset)
            tail = f.read(len(data))
            if tail == data:
                return
            if size == offset + len(tail) and data.startswith(tail):
                f.write(data[len(tail):])
                return
        f.seek(0, os.SEEK_END)
        f.write(data)


def _write_state(session: DebateSession, pending: dict | None = None) -> None:
    text = json.dumps(session.to_state(pending), indent=2, ensure_ascii=False) + "\n"
    atomic_write_text(session.state_path, text)


def _read_state(topic: str, debate_dir: Path) -> tuple[DebateSession, dict | None]:
    """Parse ``state.json``; return the session and any pending append."""
    state_path = debate_dir / STATE_FILENAME
    if not state_path.is_file():
        raise DebateStateError(
            f"Debate '{debate_dir.name}' of topic '{topic}' has no {STATE_FILENAME}, so it "
            "cannot be resumed (it was probably saved by an older version). "
            "Its output.md is unchanged; ask the question again to start a new debate."
        )
    try:
        data = json.loads(state_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise DebateStateError(f"{state_path} is damaged and cannot be resumed ({exc}).") from exc
    if not isinstance(data, dict):
        raise DebateStateError(f"{state_path} is damaged and cannot be resumed.")
    session = DebateSession.from_state(data, debate_dir)
    pending = data.get("pending_append")
    if pending is not None and not (
        isinstance(pending, dict)
        and isinstance(pending.get("offset"), int)
        and isinstance(pending.get("text"), str)
    ):
        raise DebateStateError(f"{state_path} is damaged and cannot be resumed.")
    return session, pending


def _load_and_recover(topic: str, debate_dir: Path) -> DebateSession:
    """Load a debate's state and finish an append a crash interrupted."""
    session, pending = _read_state(topic, debate_dir)
    if not session.output_path.is_file():
        raise DebateStateError(
            f"{session.output_path} is missing, so debate '{debate_dir.name}' cannot be resumed."
        )
    if pending is not None:
        logger.warning("finishing an interrupted round append in %s", session.output_path)
        _apply_pending(session.output_path, pending)
        _write_state(session)
    return session


def _debate_dir(topic: str, topic_dir: Path, debate_id: str) -> Path:
    """Validate ``debate_id`` and return its existing folder.

    Raises:
        DebateNotFound: If the id is not a plain folder name or the folder
            has no ``output.md``.
    """
    valid = (
        isinstance(debate_id, str)
        and debate_id == debate_id.strip()
        and debate_id not in ("", ".", "..")
        and not any(ch in debate_id for ch in "/\\:\0")
        and Path(debate_id).name == debate_id
    )
    if not valid:
        raise DebateNotFound(f"'{debate_id}' is not a valid debate id.")
    debate_dir = topic_dir / "debates" / debate_id
    if not (debate_dir / "output.md").is_file():
        raise DebateNotFound(f"Debate '{debate_id}' not found for topic '{topic}'.")
    return debate_dir


@contextmanager
def _round_lock(debate_dir: Path, *, reporter: Reporter | None = None) -> Iterator[Path]:
    """Hold the per-debate lock while a round is generated and saved."""
    def busy(path: Path, holder: str) -> WikiError:
        return DebateStateError(
            f"Debate '{debate_dir.name}' is already taking a round ({holder}). "
            "Wait for it to finish, then try again. "
            f"If nothing is running, delete {path} and try again."
        )

    with file_lock(
        debate_dir / _ROUND_LOCK_FILENAME, busy=busy, label=f"debate '{debate_dir.name}'",
        purpose="debate round", reporter=reporter,
    ) as path:
        yield path


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _parse_slug_list(response: str) -> list[str]:
    """Parse a JSON array of slugs from an LLM response.

    Strips the .md extension if present and discards any slug that contains
    path separators or '..' to prevent path traversal via LLM-returned values.
    """
    import json
    import re
    from adversarial_wiki.utils import extract_json
    try:
        parsed = json.loads(extract_json(response))
        if isinstance(parsed, list):
            slugs = []
            for s in parsed:
                slug = str(s).strip().removesuffix(".md")
                # Reject slugs with path separators or parent-directory components
                if slug and not re.search(r'[/\\]|\.\.', slug):
                    slugs.append(slug)
            return slugs
    except (json.JSONDecodeError, ValueError):
        pass
    return []


def _format_sources(
    pro_articles: list[tuple[str, str]],
    con_articles: list[tuple[str, str]],
) -> str:
    """Format a sources section listing the wiki articles consulted on each side."""
    def _bullet_list(articles: list[tuple[str, str]]) -> str:
        return "\n".join(f"- [[{slug}]]" for slug, _ in articles) or "*none*"

    return (
        f"### Wiki A (Pro)\n{_bullet_list(pro_articles)}\n\n"
        f"### Wiki B (Con)\n{_bullet_list(con_articles)}\n"
    )


def _format_articles(articles: list[tuple[str, str]]) -> str:
    parts = []
    for slug, content in articles:
        parts.append(f"=== Article: {slug} ===\n\n{content}")
    return "\n\n---\n\n".join(parts)
