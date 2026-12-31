from __future__ import annotations

from pathlib import Path

import pytest

from data_formulator.analyst.session_sources import CatalogTable, Sources
from data_formulator.analyst.skills.base import SkillContext
from data_formulator.analyst.skills.workspace.skill import WorkspaceSkill
from data_formulator.datalake.workspace import Workspace

pytestmark = [pytest.mark.backend]


@pytest.fixture
def context(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> SkillContext:
    tables = [CatalogTable("pg", ["public", "orders"], {"name": "orders", "table_key": "public.orders"}),
              CatalogTable("pg", ["public", "customers"], {"name": "customers", "table_key": "public.customers"})]
    monkeypatch.setattr(Sources, "source_ids", lambda self, connected=False: ["pg"])
    monkeypatch.setattr(Sources, "catalog", lambda self, source_id: tables if source_id == "pg" else [])
    monkeypatch.setattr(Sources, "display_name", lambda self, source_id: "Sales DB" if source_id == "pg" else None)
    return SkillContext(client=None, workspace=Workspace("test-user", root_dir=tmp_path), payload={})


def _run(generator):
    events = []
    try:
        while True:
            events.append(next(generator))
    except StopIteration as stop:
        return events, stop.value


def test_show_source_puts_the_source_in_the_conversation_and_the_run_goes_on(context: SkillContext) -> None:
    events, observation = _run(WorkspaceSkill().handle_action("show_source", {"path": "sources://pg/"}, context))

    assert events == [{"type": "source_shown", "source": {"source_id": "pg", "name": "Sales DB", "table_count": 2}}]
    assert observation and "Sales DB" in observation and not observation.startswith("[ERROR]")


def test_show_source_opens_at_a_table(context: SkillContext) -> None:
    events, observation = _run(WorkspaceSkill().handle_action("show_source", {"path": "sources://pg/public/orders"}, context))

    source = events[0]["source"]
    assert source["table_path"] == ["public", "orders"] and source["table_name"] == "orders"
    assert "at orders" in observation


def test_show_source_opens_a_folder_at_its_source(context: SkillContext) -> None:
    events, observation = _run(WorkspaceSkill().handle_action("show_source", {"path": "sources://pg/public/"}, context))

    assert "table_path" not in events[0]["source"]
    assert "not a table" in observation


@pytest.mark.parametrize("path", ["", "sources://", "files/sales.csv", "sources://missing/"])
def test_show_source_refuses_what_is_not_a_connected_source(context: SkillContext, path: str) -> None:
    events, observation = _run(WorkspaceSkill().handle_action("show_source", {"path": path}, context))

    assert events[0]["type"] == "error"
    assert observation.startswith("[ERROR]")
