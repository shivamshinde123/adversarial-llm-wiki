"""The desktop app's topic-name check must match the core's (issue #28).

``desktop/test/fixtures/topic-names.json`` lists names with the result the
core gives for each. This test keeps that file in step with the core, and
``desktop/test/topics-contract.test.ts`` checks the desktop validator
against the same file, so the New topic dialog rejects exactly what the
helper rejects, with the same message.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from adversarial_wiki import server
from adversarial_wiki.errors import InvalidTopicName

FIXTURE = Path(__file__).resolve().parent.parent / "desktop" / "test" / "fixtures" / "topic-names.json"
CASES = json.loads(FIXTURE.read_text(encoding="utf-8"))["cases"]


def test_fixture_covers_reserved_and_invalid_names():
    invalid = [c for c in CASES if not c["valid"]]
    assert any("reserved by Windows" in c["message"] for c in invalid)
    assert len(invalid) >= 30 and len(CASES) - len(invalid) >= 5


@pytest.mark.parametrize("case", CASES, ids=lambda c: repr(c["input"])[:40])
def test_core_gives_the_fixture_result(case):
    # The helper checks topics.create's name with server._topic: length first, then the core rules.
    if case["valid"]:
        assert server._topic({"topic": case["input"]}) == case["name"]
    else:
        with pytest.raises(InvalidTopicName) as caught:
            server._topic({"topic": case["input"]})
        assert str(caught.value) == case["message"]
