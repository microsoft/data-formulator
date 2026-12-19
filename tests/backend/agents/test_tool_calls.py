from __future__ import annotations

import json

from data_formulator.agents.tool_calls import exception_text, prepare_tool_arguments

SCHEMA = {"type": "object", "properties": {
    "path": {"type": "string"},
    "code": {"type": "string"},
    "replacements": {"type": "array", "items": {"type": "object"}},
    "acquisition": {"type": "object"},
}}


def test_an_array_or_object_sent_as_json_text_is_used_as_that_value():
    replacements = [{"old_text": "a", "new_text": "b"}]
    args, problem = prepare_tool_arguments(json.dumps({
        "path": "files/app.app.jsx", "replacements": json.dumps(replacements),
        "acquisition": json.dumps({"source": "API", "scope": "today"}),
        "code": '{"looks": "like json"}',
    }), SCHEMA)
    assert problem is None
    assert args["replacements"] == replacements and args["acquisition"] == {"source": "API", "scope": "today"}
    # Text parameters stay text, whatever they look like.
    assert args["code"] == '{"looks": "like json"}'


def test_text_that_does_not_parse_as_the_declared_type_is_refused_with_where_it_broke():
    garbled = '[{"new_text">  const padding = 24;'
    _, problem = prepare_tool_arguments(json.dumps({"path": "files/a.app.jsx", "replacements": garbled}), SCHEMA)
    assert "`replacements` must be an array" in problem and '{"new_text">' in problem and "Nothing ran" in problem
    _, problem = prepare_tool_arguments(json.dumps({"acquisition": '["not", "an object"]'}), SCHEMA)
    assert "`acquisition` must be an object, not text" in problem


def test_tool_call_markup_inside_an_argument_is_refused():
    leaked = '{"source": "API", "scope": "today"}\n<parameter name="code">\nimport pandas as pd'
    _, problem = prepare_tool_arguments(json.dumps({"acquisition": leaked, "path": "x"}), SCHEMA)
    assert "`acquisition`" in problem and "markup" in problem and "lost" in problem
    _, problem = prepare_tool_arguments(json.dumps({"code": "x = 1</parameter>"}), SCHEMA)
    assert "`code` contains tool-call markup" in problem
    # Ordinary markup in an app or report is not a garbled call.
    args, problem = prepare_tool_arguments(json.dumps({"code": '<Box name="x"><input name="q"/></Box>'}), SCHEMA)
    assert problem is None and args["code"].startswith("<Box")


def test_arguments_that_are_not_a_json_object_are_refused():
    assert "not valid JSON" in prepare_tool_arguments('{"path": "x",', SCHEMA)[1]
    assert "must be a JSON object" in prepare_tool_arguments("[1]", SCHEMA)[1]
    assert prepare_tool_arguments("", SCHEMA) == ({}, None)


def test_exceptions_whose_message_is_only_a_key_or_path_are_named():
    assert exception_text(KeyError("country_code")) == "KeyError: 'country_code'"
    assert exception_text(FileNotFoundError("raw.json")) == "FileNotFoundError: raw.json"
    assert exception_text(AssertionError()) == "AssertionError"
    assert exception_text(ValueError("table_name is required")) == "table_name is required"
