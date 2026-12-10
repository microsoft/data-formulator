from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from data_formulator.analyst.skills.base import SkillContext
from data_formulator.analyst.skills import build_registry

pytestmark = pytest.mark.backend


def _skill():
    skill = build_registry().get_skill("configure")
    assert skill is not None
    return skill


class _Loader:
    DISPLAY_NAME = "PostgreSQL"
    DESCRIPTION = "Query PostgreSQL databases."

    @staticmethod
    def auth_mode():
        return "credentials"

    @staticmethod
    def auth_paths():
        return []

    @staticmethod
    def auth_instructions():
        return "Enter database credentials."

    @staticmethod
    def list_params():
        return [
            {"name": "host", "required": True, "tier": "connection"},
            {"name": "password", "required": True, "tier": "auth", "sensitive": True},
        ]


class _LocalFolderLoader(_Loader):
    DISPLAY_NAME = "Local Folder"
    DESCRIPTION = "Browse files in a local directory."


def _context() -> SkillContext:
    return SkillContext(client=None, workspace=SimpleNamespace(), payload={})


def test_one_call_lists_connectors_and_describes_the_named_type() -> None:
    skill = _skill()
    ctx = _context()

    class _S3(_Loader):
        DISPLAY_NAME = "Amazon S3"

    with (
        patch.dict("data_formulator.data_loader.DATA_LOADERS", {"postgresql": _Loader, "s3": _S3}, clear=True),
        patch.dict("data_formulator.data_loader.DISABLED_LOADERS", {}, clear=True),
    ):
        def list_(**args):
            return json.loads(skill.handle_tool("list_connectors", args, ctx).text)
        listed = list_()
        described = list_(source_type="postgres")

        assert listed["connectors"][0]["type"] == "postgresql" and "connector" not in listed
        assert "files/<name>.connection.json" in listed["next_action"]
        # A loose name finds the type; its fields come with the list.
        assert described["connector"]["type"] == "postgresql" and described["connector"]["params"][1]["sensitive"] is True
        assert "Write files/<name>.connection.json now" in described["connector"]["next_action"]
        assert described["connectors"] == [{"type": "postgresql", "name": "PostgreSQL"}, {"type": "s3", "name": "Amazon S3"}]
        assert list_(source_type="Amazon S3")["connector"]["type"] == "s3"
        unknown = list_(source_type="oracle")
        assert "connector" not in unknown and "No connector type matches 'oracle'" in unknown["note"]


def test_local_folder_is_available_when_registered() -> None:
    skill = _skill()
    ctx = _context()
    with (
        patch.dict("data_formulator.data_loader.DATA_LOADERS", {"local_folder": _LocalFolderLoader}, clear=True),
        patch.dict("data_formulator.data_loader.DISABLED_LOADERS", {}, clear=True),
    ):
        listed = json.loads(skill.handle_tool("list_connectors", {}, ctx).text)

    assert [connector["type"] for connector in listed["connectors"]] == ["local_folder"]
