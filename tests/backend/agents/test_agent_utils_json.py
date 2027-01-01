"""Tests for finding the JSON in a model's answer."""

from __future__ import annotations

import pytest

from data_formulator.agents.agent_utils import extract_json_objects


pytestmark = [pytest.mark.backend]


@pytest.mark.parametrize("text, expected", [
    # Brackets inside strings don't open or close anything
    ('{"questions": ["What does } close?"], "n": 1}', [{"questions": ["What does } close?"], "n": 1}]),
    ('{"pattern": "{"} and {"a": 1}', [{"pattern": "{"}, {"a": 1}]),
    ('Sure:\n```json\n["[0, 10)", "[10, 20)"]\n```', [["[0, 10)", "[10, 20)"]]),
    (r'{"code": "s = \"}\"", "n": 1}', [{"code": 's = "}"', "n": 1}]),
    # Neither do those in comments
    ('{"a": 1, // {x\n "b": 2}', [{"a": 1, "b": 2}]),
    # Intervals in the prose around the JSON
    ('Ages in [0, 18) come first.\n{"sorted_values": ["child", "adult"]}', [{"sorted_values": ["child", "adult"]}]),
    ('{"a": 1}\nThis uses [0, 10), [10, 20).\n{"b": 2}', [{"a": 1}, {"b": 2}]),
])
def test_brackets_outside_the_structure(text: str, expected: list) -> None:
    assert extract_json_objects(text) == expected


@pytest.mark.parametrize("text, expected", [
    ("no json", []),
    ('{"a": {"b": [1, {"c": 2}]}} then [1, 2]', [{"a": {"b": [1, {"c": 2}]}}, [1, 2]]),
    ("{not json} [1, 2,]", [[1, 2]]),
    # A JSON object that was cut off gives nothing, not its parts
    ('{"a": [1, 2], "b": {"c": 1}', []),
    ('[{"a": 1}, {"b": ', []),
])
def test_other_answers(text: str, expected: list) -> None:
    assert extract_json_objects(text) == expected
