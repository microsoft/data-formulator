from __future__ import annotations

import io
import hashlib
import json
import zipfile
from pathlib import Path

import pandas as pd
import pytest
from pypdf import PdfWriter

from data_formulator.analyst.agent import AnalystAgent
from data_formulator.analyst.session_layer import SessionLayer
from data_formulator.analyst.skills import build_registry
from data_formulator.analyst.skills.base import SkillContext
from data_formulator.analyst.skills.workspace.skill import WorkspaceSkill
from data_formulator.analyst.workspace_inputs import (
    WorkspaceInputEngine,
    build_workspace_input_manifest,
    build_workspace_input_preview,
)
from data_formulator.datalake.file_manager import save_uploaded_file
from data_formulator.datalake.text_edit import TextEditConflictError
from data_formulator.datalake.workspace import Workspace
from data_formulator.datalake.workspace_metadata import MemorySource


pytestmark = [pytest.mark.backend]


def test_agent_workspace_file_storage_preserves_ownership_and_guards_edits(tmp_path, monkeypatch):
    workspace = Workspace("test-user", root_dir=tmp_path)
    created = workspace.save_workspace_file(b"first", "notes.md", "text/markdown",
                                            agent_managed=True, display_name="Notes")
    with pytest.raises(ValueError, match="already exists"):
        workspace.save_workspace_file(b"collision", "notes.md", agent_managed=True)
    updated = workspace.save_workspace_file(b"second", "notes.md", "text/markdown",
                                            agent_managed=True, expected_content_hash=created.content_hash)
    write_bytes = Path.write_bytes

    def interrupted_write(path, content):
        write_bytes(path, b"partial")
        raise OSError("interrupted write")

    with monkeypatch.context() as patched:
        patched.setattr(Path, "write_bytes", interrupted_write)
        with pytest.raises(OSError, match="interrupted"):
            workspace.save_workspace_file(b"replacement", "notes.md", agent_managed=True,
                                          expected_content_hash=updated.content_hash)
    assert workspace.read_workspace_file("notes.md")[1] == b"second"
    assert workspace.read_workspace_file("notes.md")[0].content_hash == updated.content_hash
    with pytest.raises(ValueError, match="changed"):
        workspace.save_workspace_file(b"stale", "notes.md", agent_managed=True,
                                      expected_content_hash=created.content_hash)
    protected = workspace.save_workspace_file(b"original", "source.txt")
    with pytest.raises(ValueError, match="protected"):
        workspace.save_workspace_file(b"overwrite", "source.txt", agent_managed=True,
                                      expected_content_hash=protected.content_hash)
    workspace.save_workspace_text_file("notes.md", "user revision", updated.content_hash)
    workspace.rename_workspace_file("notes.md", "renamed.md")
    restored, content = Workspace("test-user", root_dir=tmp_path).read_workspace_file("renamed.md")
    assert content == b"user revision"
    assert restored.origin == "agent"
    assert restored.edit_policy == "agent_editable"
    assert restored.display_name == "Notes"
    assert workspace.list_scratch_files() == []
    skill = WorkspaceSkill()
    context = SkillContext(client=None, workspace=workspace)
    output = json.loads(skill.handle_tool("create_file", {
        "filename": "generated.md", "content": "First", "display_name": "Generated Notes",
    }, context).text)
    assert output["path"] == "files/generated.md"
    assert output["temporary"] is False
    revised = json.loads(skill.handle_tool("edit_file", {
        "path": output["path"], "expected_content_hash": output["content_hash"], "append_text": " revision",
    }, context).text)
    assert workspace.read_workspace_file("generated.md")[1] == b"First revision"
    assert revised["display_name"] == "Generated Notes"
    assert any(item.display_name == "generated.md" for item in context.payload["workspace_inputs"].files)
    assert workspace.list_scratch_files() == []


def test_agent_data_create_update_and_protected_sources(tmp_path):
    registry = build_registry()
    assert {"create_data", "update_data", "create_file", "edit_file"} <= set(registry.metas["workspace"].tool_names)
    workspace = Workspace("test-user", root_dir=tmp_path)
    skill = WorkspaceSkill()
    ctx = SkillContext(client=None, workspace=workspace)
    created = json.loads(skill.handle_tool("create_data", {
        "table_name": "measurements", "rows": [{"value": 1}], "input_sources": [],
    }, ctx).text)
    assert created["table_name"] == "measurements"
    assert workspace.read_data_as_df("measurements")["value"].tolist() == [1]
    with pytest.raises(ValueError, match="exists"):
        skill.handle_tool("create_data", {
            "table_name": "measurements", "rows": [{"value": 2}], "input_sources": [],
        }, ctx)
    updated = json.loads(skill.handle_tool("update_data", {
        "table_name": "measurements", "rows": [{"value": 3}], "input_sources": [],
        "expected_content_hash": created["content_hash"],
    }, ctx).text)
    assert updated["table_name"] == created["table_name"]
    assert workspace.read_data_as_df("measurements")["value"].tolist() == [3]
    assert workspace.get_table_metadata("measurements").content_hash == updated["content_hash"]
    assert ctx.payload["workspace_inputs"].data[0].display_name == "measurements"
    # A table made in the run is readable by path before the session shows it.
    ctx.payload["session_layer"] = SessionLayer({}, workspace)
    read = json.loads(skill.handle_tool("read_file", {"files": [{"path": "session://tables/measurements",
                                                                  "rows": "1-5"}]}, ctx).text)["files"][0]
    assert read["total_rows"] == 1 and "| 1 | 3 |" in read["content"]
    with pytest.raises(ValueError, match="changed"):
        skill.handle_tool("update_data", {
            "table_name": "measurements", "rows": [{"value": 4}], "input_sources": [],
            "expected_content_hash": created["content_hash"],
        }, ctx)
    workspace.write_parquet(pd.DataFrame({"value": [9]}), "uploaded")
    with pytest.raises(ValueError, match="protected"):
        skill.handle_tool("update_data", {
            "table_name": "uploaded", "rows": [{"value": 0}], "input_sources": [],
            "expected_content_hash": workspace.get_table_metadata("uploaded").content_hash,
        }, ctx)
    assert workspace.read_data_as_df("uploaded")["value"].tolist() == [9]


def test_update_data_refuses_a_hash_from_before_an_edit_to_any_row(tmp_path):
    workspace = Workspace("test-user", root_dir=tmp_path)
    prices = pd.DataFrame({"id": range(1000), "price": [10.0] * 1000})
    read = workspace.save_agent_data(prices, "prices", input_sources=[])
    edited = prices.copy()
    edited.loc[100, "price"] = 99.0
    saved = workspace.save_agent_data(edited, "prices", input_sources=[], expected_content_hash=read.content_hash)
    assert saved.content_hash != read.content_hash

    with pytest.raises(TextEditConflictError, match="changed"):
        workspace.save_agent_data(
            prices.assign(currency="USD"), "prices", input_sources=[], expected_content_hash=read.content_hash)
    assert workspace.read_data_as_df("prices")["price"][100] == 99.0


def test_agent_data_returns_the_semantic_types_it_was_given_for_its_columns(tmp_path):
    workspace = Workspace("test-user", root_dir=tmp_path)
    ctx = SkillContext(client=None, workspace=workspace)
    created = json.loads(WorkspaceSkill().handle_tool("create_data", {
        "table_name": "students", "rows": [{"country": "Austria", "year": 2022, "students": 92054}], "input_sources": [],
        "field_metadata": {"year": "Year", "students": {"semantic_type": "Count"}, "gone": "Year"},
    }, ctx).text)
    # Only the table's own columns, as given; the app applies them to the new table at once.
    assert created["field_metadata"] == {"year": "Year", "students": {"semantic_type": "Count"}}
    plain = json.loads(WorkspaceSkill().handle_tool("create_data", {
        "table_name": "plain", "rows": [{"value": 1}], "input_sources": [],
    }, ctx).text)
    assert "field_metadata" not in plain


@pytest.mark.parametrize("acquisition", [
    "not an object",
    {},
    {"source": "source.csv"},
    {"source": " ", "scope": "All records"},
    {"source": "source.csv", "scope": "All records", "query": 42},
    {"source": "source.csv", "scope": "All records", "acquired_at": "yesterday"},
    {"source": "source.csv", "scope": "All records", "limitations": "x" * 8001},
], ids=["not-object", "empty", "missing-scope", "blank-source", "invalid-query", "spoofed-time", "oversized"])
def test_agent_acquisition_metadata_is_validated_before_registration(tmp_path, acquisition):
    workspace = Workspace("test-user", root_dir=tmp_path)
    workspace.save_scratch_file("source.csv", b"value\n1\n")
    skill = WorkspaceSkill()
    context = SkillContext(client=None, workspace=workspace)
    with pytest.raises(ValueError, match="acquisition requires"):
        skill.handle_tool("create_data", {
            "table_name": "acquired", "rows": [{"value": 1}], "acquisition": acquisition,
            "input_sources": [{"id": "scratch/source.csv", "kind": "file"}],
        }, context)
    assert workspace.list_tables() == []


@pytest.mark.parametrize("use_data_input", [False, True])
def test_agent_acquisition_requires_file_inputs(tmp_path, use_data_input):
    workspace = Workspace("test-user", root_dir=tmp_path)
    workspace.write_parquet(pd.DataFrame({"value": [1]}), "existing")
    skill = WorkspaceSkill()
    context = SkillContext(client=None, workspace=workspace, payload={"input_tables": [{"name": "existing"}]})
    with pytest.raises(ValueError, match="actual acquired file inputs"):
        skill.handle_tool("create_data", {
            "table_name": "acquired", "rows": [{"value": 1}],
            "acquisition": {"source": "source.csv", "scope": "All records"},
            "input_sources": [{"id": "existing", "kind": "data"}] if use_data_input else [],
        }, context)
    assert workspace.list_tables() == ["existing"]


def test_agent_acquisition_refresh_preserves_metadata_and_checks_hash(tmp_path):
    workspace = Workspace("test-user", root_dir=tmp_path)
    workspace.save_scratch_file("source.csv", b"value\n1\n")
    skill = WorkspaceSkill()
    context = SkillContext(client=None, workspace=workspace)
    arguments = {
        "table_name": "acquired", "rows": [{"value": 1}],
        "acquisition": {"source": "source.csv", "scope": "First snapshot"},
        "input_sources": [{"id": "scratch/source.csv", "kind": "file"}],
    }
    created = json.loads(skill.handle_tool("create_data", arguments, context).text)
    assert context.payload["workspace_inputs"].data[0].source.locator["acquisition"] == created["acquisition"]
    workspace.save_scratch_file("source_v2.csv", b"value\n2\n")
    replacement = {**arguments, "rows": [{"value": 2}], "expected_content_hash": created["content_hash"],
                   "input_sources": [{"id": "scratch/source_v2.csv", "kind": "file"}],
                   "acquisition": {"source": "source.csv", "scope": "Second snapshot"}}
    with pytest.raises(ValueError, match="acquisition requires"):
        skill.handle_tool("update_data", {**replacement, "acquisition": {}}, context)
    assert workspace.get_table_metadata("acquired").content_hash == created["content_hash"]
    updated = json.loads(skill.handle_tool("update_data", replacement, context).text)
    assert updated["role"] == "source"
    assert updated["acquisition"]["scope"] == "Second snapshot"
    assert updated["input_sources"][0]["content_hash"] != created["input_sources"][0]["content_hash"]
    with pytest.raises(ValueError, match="changed"):
        skill.handle_tool("update_data", replacement, context)
    restored = Workspace("test-user", root_dir=tmp_path).get_table_metadata("acquired")
    assert restored.import_options["acquisition"] == updated["acquisition"]
    assert workspace.read_data_as_df("acquired")["value"].tolist() == [2]
    changed = json.loads(skill.handle_tool("update_data", {
        "table_name": "acquired", "expected_content_hash": updated["content_hash"],
        "rows": [{"value": 4}], "input_sources": [{"id": "scratch/source_v2.csv", "kind": "file"}],
    }, context).text)
    assert changed["role"] == "derived"
    assert "acquisition" not in changed
    assert workspace.get_table_metadata("acquired").import_options is None


@pytest.mark.slow
@pytest.mark.parametrize("assignment", ["output_variable", "frame"])
def test_acquired_data_code_saves_its_last_variable_when_output_variable_is_left_out(tmp_path, assignment):
    workspace = Workspace("test-user", root_dir=tmp_path)
    workspace.save_scratch_file("quotes.json", json.dumps([{"symbol": "^DJI", "change_pct": -1.1}]).encode())
    skill = WorkspaceSkill()
    ctx = SkillContext(client=None, workspace=workspace, runtime=_agent(workspace))
    skill.handle_tool("create_data", {
        "table_name": "quotes", "input_sources": [{"id": "scratch/quotes.json", "kind": "file"}],
        "acquisition": {"source": "Yahoo Finance chart API", "scope": "Major US indices today"},
        "code": f"import json\nimport pandas as pd\n{assignment} = pd.DataFrame(json.load(open('scratch/quotes.json')))",
    }, ctx)
    assert workspace.read_data_as_df("quotes")["symbol"].tolist() == ["^DJI"]


def test_every_write_names_its_full_path_and_a_scratch_file_is_cited_by_it(tmp_path):
    workspace = Workspace("test-user", root_dir=tmp_path)
    skill = WorkspaceSkill()
    ctx = SkillContext(client=None, workspace=workspace)
    written = json.loads(skill.handle_tool("create_file", {"path": "scratch/raw/quotes.json", "content": '[{"v": 1}]'}, ctx).text)
    assert written["path"] == "scratch/raw/quotes.json" and written["temporary"] is True
    assert workspace.resolve_scratch_file("raw/quotes.json").read_bytes() == b'[{"v": 1}]'
    assert not workspace.get_metadata().files
    # It is cited and acquired from by that same path.
    created = json.loads(skill.handle_tool("create_data", {
        "table_name": "quotes", "rows": [{"v": 1}], "input_sources": [{"id": "scratch/raw/quotes.json", "kind": "file"}],
        "acquisition": {"source": "Quotes API", "scope": "Today"},
    }, ctx).text)
    assert created["input_sources"][0]["id"] == "scratch/raw/quotes.json"
    # And revised in place with edit_file.
    edited = json.loads(skill.handle_tool("edit_file", {"path": "scratch/raw/quotes.json", "content": "[]",
                                                        "expected_content_hash": written["content_hash"]}, ctx).text)
    assert edited["path"] == "scratch/raw/quotes.json" and workspace.resolve_scratch_file("raw/quotes.json").read_bytes() == b"[]"
    # files/ paths and older bare filenames make the same durable file.
    assert json.loads(skill.handle_tool("create_file", {"path": "files/notes.md", "content": "a"}, ctx).text)["path"] == "files/notes.md"
    assert json.loads(skill.handle_tool("create_file", {"filename": "plan.md", "content": "b"}, ctx).text)["path"] == "files/plan.md"
    for path, message in (("files/scratch/x.json", "confused with scratch/"), ("files/files/x.md", "repeats the root")):
        with pytest.raises(ValueError, match=message):
            skill.handle_tool("create_file", {"path": path, "content": "x"}, ctx)
    with pytest.raises(ValueError, match="scratch/gone.json does not exist"):
        skill.handle_tool("create_data", {
            "table_name": "gone", "rows": [{"value": 1}], "input_sources": [{"id": "scratch/gone.json", "kind": "file"}],
        }, ctx)


@pytest.mark.slow
def test_agent_data_python_provenance_staleness_and_failed_update(tmp_path):
    workspace = Workspace("test-user", root_dir=tmp_path)
    skill = WorkspaceSkill()
    ctx = SkillContext(client=None, workspace=workspace, runtime=_agent(workspace))
    created = json.loads(skill.handle_tool("create_data", {
        "table_name": "measurements", "rows": [{"value": 2}], "input_sources": [],
    }, ctx).text)
    source = ctx.payload["workspace_inputs"].data[0]
    workspace.save_scratch_file("factor.txt", b"2")
    derived = json.loads(skill.handle_tool("create_data", {
        "table_name": "doubled", "input_sources": [{"id": source.id, "kind": "data"},
                                                      {"id": "scratch/factor.txt", "kind": "file"}],
        "code": f"import pandas as pd\nresult = pd.read_parquet({created['path']!r})\nresult['value'] *= int(open('scratch/factor.txt').read())",
        "output_variable": "result",
    }, ctx).text)
    assert workspace.read_data_as_df("doubled")["value"].tolist() == [4]
    assert workspace.get_table_metadata("doubled").role == "derived"
    assert derived["input_sources"][0]["content_hash"] == created["content_hash"]
    assert derived["input_sources"][1]["content_hash"] == hashlib.sha256(b"2").hexdigest()
    original_file = workspace.get_table_metadata("measurements").filename
    with pytest.raises(ValueError):
        skill.handle_tool("update_data", {
            "table_name": "measurements", "expected_content_hash": created["content_hash"],
            "input_sources": [], "code": "result = 'not a table'", "output_variable": "result",
        }, ctx)
    assert workspace.get_table_metadata("measurements").filename == original_file
    assert workspace.read_data_as_df("measurements")["value"].tolist() == [2]
    skill.handle_tool("update_data", {
        "table_name": "measurements", "expected_content_hash": created["content_hash"],
        "rows": [{"value": 3}], "input_sources": [],
    }, ctx)
    assert workspace.get_table_metadata("doubled").stale
    assert workspace.read_data_as_df("doubled")["value"].tolist() == [4]
    restored = Workspace("test-user", root_dir=tmp_path).get_table_metadata("measurements")
    assert restored.origin == "agent"
    assert restored.edit_policy == "agent_editable"


def test_agent_data_can_be_computed_from_a_derived_table_outside_the_scoped_inputs(tmp_path):
    workspace = Workspace("test-user", root_dir=tmp_path)
    workspace.write_parquet(pd.DataFrame({"value": [1, 2]}), "d_result_5")
    skill = WorkspaceSkill()
    ctx = SkillContext(client=None, workspace=workspace, runtime=_agent(workspace), payload={"input_tables": []})
    created = json.loads(skill.handle_tool("create_data", {
        "table_name": "tripled", "input_sources": [{"id": "session://tables/d_result_5", "kind": "data"}],
        "code": "import pandas as pd\nresult = pd.read_parquet('data/d_result_5.parquet')\nresult['value'] *= 3",
        "output_variable": "result",
    }, ctx).text)
    assert workspace.read_data_as_df("tripled")["value"].tolist() == [3, 6]
    assert created["input_sources"][0]["table_name"] == "d_result_5"
    assert created["input_sources"][0]["content_hash"] == workspace.get_table_metadata("d_result_5").content_hash


def test_agent_data_persists_verified_single_source_identity(tmp_path, monkeypatch):
    from flask import Flask
    from data_formulator.routes.tables import tables_bp

    workspace = Workspace("test-user", root_dir=tmp_path)
    origin = {"source_id": "adx:trips", "table_key": "Trips"}
    workspace.write_parquet(pd.DataFrame({"value": [1]}), "trips", source_info={
        "loader_type": "TestLoader", "loader_params": {}, "source_table": "Trips",
        "import_options": {"data_operation": origin},
    })
    skill = WorkspaceSkill()
    ctx = SkillContext(client=None, workspace=workspace, payload={"input_tables": [{"name": "trips"}]})
    source = build_workspace_input_manifest(ctx.payload["input_tables"], [], workspace).data[0]
    skill.handle_tool("create_data", {"table_name": "hourly", "rows": [{"value": 2}],
        "input_sources": [{"id": source.id, "kind": "data"}]}, ctx)
    hourly = workspace.get_table_metadata("hourly")
    assert hourly.imported_from == origin
    assert Workspace("test-user", root_dir=tmp_path).get_table_metadata("hourly").imported_from == origin
    frame = pd.DataFrame({"value": [3]})
    source_input = {"id": f"data:{hourly.content_hash}:hourly", "kind": "data",
                    "table_name": "hourly", "content_hash": hourly.content_hash}
    summary = workspace.save_agent_data(frame, "summary", input_sources=[source_input])
    assert summary.imported_from == origin
    app = Flask(__name__)
    app.register_blueprint(tables_bp)
    monkeypatch.setattr("data_formulator.routes.tables._get_workspace", lambda: workspace)
    with app.test_client() as client:
        response = client.get("/api/tables/list-tables")
    assert response.status_code == 200
    listed = next(table for table in response.get_json()["data"]["tables"] if table["name"] == "summary")
    assert listed["imported_from"] == origin
    assert listed["source_metadata"] is None
    joined = workspace.save_agent_data(frame, "joined", input_sources=[source_input, {"kind": "file", "id": "notes"}])
    assert joined.imported_from is None
    for name, inputs in [("missing", [{**source_input, "table_name": "missing"}]),
                         ("changed", [{**source_input, "content_hash": "old"}]),
                         ("unversioned", [{**source_input, "content_hash": None}])]:
        assert workspace.save_agent_data(frame, name, input_sources=inputs).imported_from is None
    updated = workspace.save_agent_data(frame, "hourly", input_sources=[], expected_content_hash=hourly.content_hash)
    assert updated.imported_from is None
    assert workspace.get_table_metadata("summary").imported_from == origin
    assert workspace.get_table_metadata("summary").stale
    stale = workspace.save_agent_data(frame, "stale_copy", input_sources=[{
        "kind": "data", "table_name": "summary", "content_hash": summary.content_hash,
    }])
    assert stale.imported_from is None


def test_create_file_is_create_only_and_listed_as_input(tmp_path):
    workspace = Workspace("test-user", root_dir=tmp_path)
    workspace.save_workspace_file(b"original", "source.md", "text/markdown")
    skill = WorkspaceSkill()
    ctx = SkillContext(client=None, workspace=workspace)
    result = json.loads(skill.handle_tool("create_file", {
        "filename": "summary.md", "content": "# Summary", "display_name": "  UNESCO Education  ",
    }, ctx).text)
    assert result["path"] == "files/summary.md"
    assert result["url"] == "/api/workspace/files/summary.md"
    assert result["display_name"] == "UNESCO Education"
    assert Workspace("test-user", root_dir=tmp_path).read_workspace_file("summary.md")[0].display_name == "UNESCO Education"
    assert workspace.list_scratch_files() == []
    assert workspace.read_workspace_file("summary.md")[1] == b"# Summary"
    assert workspace.read_workspace_file("source.md")[1] == b"original"
    listed = json.loads(skill.handle_tool("list_files", {"path": "files/summary.md"}, ctx).text)
    item = listed["files"][0]
    assert item["path"] == result["path"]
    assert item["name"] == "UNESCO Education"
    assert item["editable"] is True and item["kind"] == "text"
    read = json.loads(skill.handle_tool("read_file", {"files": [{"path": item["path"]}]}, ctx).text)["files"][0]
    assert read["content"] == "# Summary" and read["content_hash"] == result["content_hash"]
    assert "## files/summary.md" in skill.handle_tool("search", {"query": "Summary"}, ctx).text
    with pytest.raises(ValueError, match="already exists"):
        skill.handle_tool("create_file", {"filename": "summary.md", "content": "overwrite"}, ctx)
    assert workspace.read_workspace_file("summary.md")[1] == b"# Summary"
    for filename in ("../escape.md", "/absolute.md", "sub//file.md", "sub\\file.md", "_internal.md", ".hidden", "data_operations", "sub/_x.md"):
        with pytest.raises(ValueError):
            skill.handle_tool("create_file", {"filename": filename, "content": "bad"}, ctx)
    with pytest.raises(ValueError, match="2 MB"):
        skill.handle_tool("create_file", {"filename": "large.md", "content": "x" * 2_000_001}, ctx)
    for display_name in ("", "   ", "x" * 81, "two\nlines", 42):
        with pytest.raises(ValueError, match="display_name"):
            skill.handle_tool("create_file", {
                "filename": "invalid.md", "content": "bad", "display_name": display_name,
            }, ctx)
    assert "invalid.md" not in workspace.get_metadata().files


def test_obsolete_write_tools_are_not_available(tmp_path):
    workspace = Workspace("test-user", root_dir=tmp_path)
    workspace.save_workspace_file(b"original", "summary.md", "text/markdown")
    workspace.confined_scratch.write("summary.md", b"# Generated")
    workspace.set_scratch_display_name("summary.md", "Education Summary")
    ctx = SkillContext(client=None, workspace=workspace)
    for name in ("create_temp_file", "add_to_workspace", "manage_workspace_memory", "create_scratch_file", "edit_scratch_file"):
        result = WorkspaceSkill().handle_tool(name, {
            "path": "scratch/summary.md", "filename": "new.md", "content": "changed",
            "action": "save", "kind": "text", "name": "new", "description": "notes",
        }, ctx)
        assert "has no tool" in result.text
    assert [item.name for item in workspace.list_workspace_files()] == ["summary.md"]
    assert workspace.list_memory() == []
    assert workspace.read_workspace_file("summary.md")[1] == b"original"
    assert workspace.confined_scratch.read_text("summary.md") == "# Generated"


@pytest.mark.slow
def test_python_artifact_combines_user_source_and_prior_scratch(tmp_path):
    workspace = Workspace("test-user", root_dir=tmp_path)
    workspace.write_parquet(pd.DataFrame({"value": [2, 3]}), "source")
    workspace.confined_scratch.write("factor.txt", b"4")
    ctx = SkillContext(client=None, workspace=workspace, runtime=_agent(workspace))
    result = json.loads(WorkspaceSkill().handle_tool("create_file", {
        "filename": "computed.parquet",
        "code": "import pandas as pd\nresult = pd.read_parquet('data/source.parquet')\n"
                "result['value'] *= int(open('scratch/factor.txt').read())",
        "output_variable": "result",
    }, ctx).text)
    assert result["path"] == "files/computed.parquet"
    assert pd.read_parquet(io.BytesIO(workspace.read_workspace_file("computed.parquet")[1]))["value"].tolist() == [8, 12]
    assert workspace.read_data_as_df("source")["value"].tolist() == [2, 3]
    revised = json.loads(WorkspaceSkill().handle_tool("edit_file", {
        "path": result["path"], "expected_content_hash": result["content_hash"],
        "code": "import pandas as pd\nresult = pd.read_parquet('files/computed.parquet')\nresult['value'] += 1",
        "output_variable": "result",
    }, ctx).text)
    computed = ctx.runtime.run_explore_code(
        f"import pandas as pd\nprint(pd.read_parquet({revised['path']!r})['value'].sum())", [],
    )
    assert computed["status"] == "ok"
    assert computed["stdout"].strip() == "22"
    assert workspace.read_data_as_df("source")["value"].tolist() == [2, 3]
    assert ctx.payload.get("input_tables", []) == []


def test_file_edits_do_not_register_or_overwrite_sources(tmp_path):
    registry = build_registry()
    assert "add_to_workspace" not in registry.metas["workspace"].tool_names
    schema = next(tool["function"] for tool in registry.tools_for(["workspace"])
                  if tool["function"]["name"] == "create_file")
    assert "code" in schema["parameters"]["properties"]
    workspace = Workspace("test-user", root_dir=tmp_path)
    workspace.write_parquet(pd.DataFrame({"value": [1]}), "computed")
    original = pd.DataFrame({"value": [8, 12]}).to_parquet(index=False)
    workspace.save_workspace_file(original, "computed.parquet", agent_managed=True)
    ctx = SkillContext(client=None, workspace=workspace, payload={"input_tables": []})
    skill = WorkspaceSkill()
    result = json.loads(skill.handle_tool("edit_file", {
        "path": "files/computed.parquet", "expected_content_hash": hashlib.sha256(original).hexdigest(),
        "content": original,
    }, ctx).text)
    assert result["path"] == "files/computed.parquet"
    assert workspace.read_data_as_df("computed")["value"].tolist() == [1]
    assert workspace.get_table_metadata("computed_2") is None
    assert ctx.payload["input_tables"] == []
    ctx.payload["session_layer"] = SessionLayer({}, workspace)
    listed = json.loads(skill.handle_tool("list_files", {}, ctx).text)["files"]
    assert not any("computed_2" in item["path"] for item in listed)
    workspace.confined_scratch.write("nested/prior.txt", b"prior")
    workspace.confined_scratch.write("_explore_ns/private.txt", b"private")
    items = json.loads(skill.handle_tool("list_files", {"path": "scratch/"}, ctx).text)["files"]
    assert {item["path"] for item in items} == {"scratch/nested/prior.txt"}
    for path in ("data/computed.parquet", "scratch/../data/computed.parquet", "scratch/_explore_ns/private.txt"):
        with pytest.raises(ValueError):
            skill.handle_tool("edit_file", {
                "path": path, "expected_content_hash": result["content_hash"], "content": "bad",
            }, ctx)


def _docx(text: str) -> bytes:
    document_xml = f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:body>
</w:document>""".encode()
    content = io.BytesIO()
    with zipfile.ZipFile(content, "w") as archive:
        archive.writestr("word/document.xml", document_xml)
    return content.getvalue()


def _agent(workspace: Workspace) -> AnalystAgent:
    agent = AnalystAgent(client=None, workspace=workspace)
    agent._build_system_prompt = lambda *args, **kwargs: "SYS"
    return agent


def test_workspace_input_manifest_normalizes_scoped_data_and_files(tmp_path: Path) -> None:
    workspace = Workspace("test-user", root_dir=tmp_path)
    saved_file = workspace.save_workspace_file(
        b"# Dataset notes", "README.md", "text/markdown",
    )

    manifest = build_workspace_input_manifest(
        [{"name": "orders"}], workspace.list_workspace_files(),
    )

    assert [(item.kind, item.display_name) for item in manifest.inputs] == [
        ("data", "orders"),
        ("file", "README.md"),
    ]
    assert manifest.data[0].id == "data:orders"
    assert manifest.files[0].id == f"file:{saved_file.content_hash}:README.md"
    assert manifest.has_analysis_capability is True


def test_workspace_input_manifest_uses_only_run_scoped_data(tmp_path: Path) -> None:
    workspace = Workspace("test-user", root_dir=tmp_path)

    manifest = build_workspace_input_manifest(
        [{"name": "selected"}, {"name": ""}], workspace.list_workspace_files(),
    )

    assert [item.display_name for item in manifest.data] == ["selected"]


def test_table_memory_is_a_reusable_data_input_with_provenance(tmp_path: Path) -> None:
    workspace = Workspace("test-user", root_dir=tmp_path)
    saved_file = workspace.save_workspace_file(
        b"%PDF current report", "report.pdf", "application/pdf",
    )
    source_id = f"file:{saved_file.content_hash}:report.pdf"
    memory = workspace.write_memory_table(
        pd.DataFrame({"region": ["east", "west"], "revenue": [10, 20]}),
        "quarterly revenue",
        sources=[MemorySource(
            input_id=source_id,
            name="report.pdf",
            content_hash=saved_file.content_hash,
            media_type="application/pdf",
            locator={"page": 2},
        )],
    )

    engine = WorkspaceInputEngine(workspace, [])
    item = engine.manifest.data[0]
    listed = json.loads(engine.list_items())["inputs"][0]
    preview = json.loads(engine.read_item(item.id, limit=1))

    assert item.origin == "memory"
    assert item.memory_id == memory.id
    assert item.path == f"memory/{memory.filename}"
    assert listed["adapter"]["name"] == "memory-table"
    assert listed["sources"] == [{
        "name": "report.pdf",
        "input_id": source_id,
        "media_type": "application/pdf",
        "content_hash": saved_file.content_hash,
        "locator": {"page": 2},
    }]
    assert preview["rows"] == [{"region": "east", "revenue": 10}]


def test_stale_table_memory_is_not_an_analysis_input(tmp_path: Path) -> None:
    workspace = Workspace("test-user", root_dir=tmp_path)
    original = workspace.save_workspace_file(
        b"%PDF original", "report.pdf", "application/pdf",
    )
    memory = workspace.write_memory_table(
        pd.DataFrame({"value": [1]}),
        "report values",
        sources=[MemorySource(
            input_id=f"file:{original.content_hash}:report.pdf",
            name="report.pdf",
            content_hash=original.content_hash,
            media_type="application/pdf",
        )],
    )
    assert any(item.memory_id == memory.id for item in WorkspaceInputEngine(workspace, []).manifest.data)

    workspace.delete_workspace_file("report.pdf")
    workspace.save_workspace_file(b"%PDF revised", "report.pdf", "application/pdf")

    assert all(item.memory_id != memory.id for item in WorkspaceInputEngine(workspace, []).manifest.data)
    assert workspace.get_memory_metadata(memory.id) is not None


def test_text_memory_is_readable_and_searchable_workspace_item(tmp_path: Path) -> None:
    workspace = Workspace("test-user", root_dir=tmp_path)
    memory = workspace.write_memory_text(
        "# Customer notes\n\nRenewal owner: Casey\n",
        "customer notes",
        description="Remembered account context.",
    )
    engine = WorkspaceInputEngine(workspace, [])
    item = next(item for item in engine.manifest.files if item.memory_id == memory.id)

    assert item.origin == "memory"
    assert item.path == f"memory/{memory.filename}"
    assert engine.read_item(item.id, locator={"line": 3}).endswith("Renewal owner: Casey")
    assert json.loads(engine.search_items("Casey", input_ids=[item.id]))["matches"] == [{
        "input_id": item.id,
        "locator": {"line": 3},
        "text": "Renewal owner: Casey",
    }]


def test_workspace_input_preview_is_bounded(tmp_path: Path) -> None:
    workspace = Workspace("test-user", root_dir=tmp_path)
    workspace.save_workspace_file(b"abcdefghij", "notes.txt", "text/plain")
    manifest = build_workspace_input_manifest(
        [{"name": "orders"}], workspace.list_workspace_files(),
    )

    preview = build_workspace_input_preview(
        manifest, workspace, budget_chars=4, max_file_chars=10,
    )

    assert preview.selected[0].content == "abcd"
    assert preview.selected[0].truncated is True


def test_unsupported_file_stays_visible_without_preview(tmp_path: Path) -> None:
    workspace = Workspace("test-user", root_dir=tmp_path)
    workspace.save_workspace_file(b"\x00\x01", "archive.bin", "application/octet-stream")
    manifest = build_workspace_input_manifest([], workspace.list_workspace_files())

    preview = build_workspace_input_preview(manifest, workspace)

    assert manifest.files[0].capabilities == ("python",)
    assert preview.selected == ()
    assert preview.omitted_input_ids == (manifest.files[0].id,)


def test_external_table_reference_is_session_context_not_file_or_computation_data(tmp_path: Path) -> None:
    workspace = Workspace("test-user", root_dir=tmp_path)
    reference = {
        "kind": "external-table-reference", "id": "external:adx:events-key",
        "connectorId": "adx", "tableKey": "events-key",
        "sourceTable": {"id": "events", "name": "events"},
        "displayName": "Events", "capturedAt": "2026-09-18T12:00:00Z",
        "summary": {"rowCount": 19521849, "columns": [{"name": "timestamp", "type": "datetime"}],
                "sampleRows": [{"timestamp": "2026-09-18"}], "sampleTruncated": False},
    }
    manifest = build_workspace_input_manifest([], workspace.list_workspace_files(), workspace)
    # The session layer shows the reference as its own file; it is not a workspace input.
    from data_formulator.analyst.session_layer import SessionLayer
    layer = SessionLayer({"externalTableReferences": [reference],
                          "focusedId": {"type": "external-table", "referenceId": reference["id"]}}, workspace)
    view = json.loads(layer.view(f"session://references/{reference['id']}")["content"])

    assert not manifest.data
    assert not manifest.files
    assert view["tableKey"] == "events-key" and view["summary"]["columns"][0]["name"] == "timestamp"
    assert view["summary"]["sampleRows"] == reference["summary"]["sampleRows"]
    assert "query_capabilities" in view
    assert f"Focus: `session://references/{reference['id']}` is on the canvas" in layer.index()
    guidance = (Path(__file__).resolve().parents[3] / "py-src/data_formulator/analyst/skills/workspace/SKILL.md").read_text()
    assert "use its `connectorId` as `source_id`" in guidance and "not a Python input" in guidance
    context = SkillContext(client=None, workspace=workspace,
                           payload={"external_references": [reference], "session_layer": layer})
    skill = WorkspaceSkill()
    path = f"session://references/{reference['id']}"
    listed = json.loads(skill.handle_tool("list_files", {"path": "session://references/"}, context).text)
    assert [item["path"] for item in listed["files"]] == [path]
    assert listed["files"][0]["kind"] == "reference" and listed["files"][0]["name"] == "Events"
    read = json.loads(skill.handle_tool("read_file", {"files": [{"path": path}]}, context).text)["files"][0]
    assert json.loads(read["content"])["connectorId"] == "adx" and read["name"] == "Events"

    workspace.save_workspace_file(b"timestamp notes", "notes.txt", "text/plain")
    searched = skill.handle_tool("search", {"query": "TIMESTAMP"}, context).text
    assert f"## {path}" in searched and "cached metadata only" in searched and "probe_data" in searched
    assert "## files/notes.txt" in searched
    only_files = skill.handle_tool("search", {"query": "timestamp", "path": ["files/"]}, context).text
    assert "session://references" not in only_files and "## files/notes.txt" in only_files
    missing = skill.handle_tool("search", {"query": "unknown value", "path": ["session://references/"]}, context).text
    assert missing.startswith("No matches")


def test_external_reference_view_bounds_large_ui_samples() -> None:
    reference = {
        "kind": "external-table-reference", "id": "external:test:reviews",
        "connectorId": "test", "tableKey": "reviews", "displayName": "Reviews",
        "summary": {"columns": [{"name": "review", "type": "string"}],
                    "sampleRows": [{"review": f"review {index}"} for index in range(50)]},
    }
    from data_formulator.analyst.session_layer import SessionLayer
    view = json.loads(SessionLayer({"externalTableReferences": [reference]}).view(
        f"session://references/{reference['id']}")["content"])
    assert len(view["summary"]["sampleRows"]) == 5
    assert view["summary"]["cachedSampleRowCount"] == 50
    assert len(reference["summary"]["sampleRows"]) == 50


def test_file_only_workspace_is_an_analysis_input(tmp_path: Path) -> None:
    workspace = Workspace("test-user", root_dir=tmp_path)
    workspace.save_workspace_file(b"# Dataset notes", "README.md", "text/markdown")
    workspace_files = workspace.list_workspace_files()
    agent = _agent(workspace)

    from data_formulator.analyst.session_layer import SessionLayer
    agent._run_payload = {"session_layer": SessionLayer({"focusedId": {"type": "file", "fileName": "README.md"}}, workspace)}
    messages = agent._build_initial_messages("Summarize the notes")
    user_content = messages[1]["content"]

    manifest = build_workspace_input_manifest([], workspace_files, workspace)
    assert agent._initial_loaded_skills(manifest) == {"meta"}
    assert "- `files/README.md`" in user_content
    # The file on the canvas is shown as the file it is, and the question comes last.
    assert "[ON THE CANVAS] `files/README.md`" in user_content and "# Dataset notes" in user_content
    assert user_content.index("[SESSION INDEX]") < user_content.index("[ON THE CANVAS]") < user_content.index("[USER QUESTION]")
    assert user_content.rstrip().endswith("Summarize the notes")


def test_read_file_and_search_read_word_documents(tmp_path: Path) -> None:
    workspace = Workspace("test-user", root_dir=tmp_path)
    workspace.save_workspace_file(
        _docx("Turn one Turn two"), "transcript.docx",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    )
    context = SkillContext(client=None, workspace=workspace)

    read = json.loads(WorkspaceSkill().handle_tool(
        "read_file", {"files": [{"path": "files/transcript.docx"}]}, context).text)["files"][0]
    assert read["content"] == "Turn one Turn two"
    found = WorkspaceSkill().handle_tool("search", {"query": "turn two"}, context).text
    assert "## files/transcript.docx" in found and "line 1: Turn one Turn two" in found


def test_workspace_registry_exposes_one_path_based_file_tool_set() -> None:
    tools = build_registry().tools_for(["meta"])
    tool_names = {tool["function"]["name"] for tool in tools}

    assert {"list_files", "read_file", "search"} <= tool_names
    assert not {"list_workspace_items", "read_workspace_item", "search_workspace_items", "search_files",
                "inspect_source_data"} & tool_names
    assert {"create_file", "edit_file"} <= tool_names
    assert not {"create_scratch_file", "edit_scratch_file"} & tool_names
    edit_schema = next(
        tool["function"]["parameters"]
        for tool in tools
        if tool["function"]["name"] == "edit_file"
    )
    assert edit_schema["required"] == ["path", "expected_content_hash"]
    assert {"content", "code", "replacements", "append_text"} <= edit_schema["properties"].keys()
    read_schema = next(tool["function"]["parameters"] for tool in tools if tool["function"]["name"] == "read_file")
    assert read_schema["required"] == ["files"]
    assert set(read_schema["properties"]["files"]["items"]["properties"]) == {
        "path", "offset", "limit", "rows", "columns", "sheet", "pages"}


def test_workspace_list_read_and_search_use_paths(tmp_path: Path) -> None:
    workspace = Workspace("test-user", root_dir=tmp_path)
    workspace.write_parquet(pd.DataFrame({"code": ["A1", "B2"], "label": ["Apples", "Needle bundles"]}), "orders")
    workspace.save_workspace_file(b"alpha\nneedle value\nomega", "notes.txt", "text/plain")
    context = SkillContext(client=None, workspace=workspace,
                           payload={"input_tables": [{"name": "orders"}], "session_layer": SessionLayer({}, workspace)})
    workspace_skill = WorkspaceSkill()

    listed = {item["path"]: item for item in json.loads(
        workspace_skill.handle_tool("list_files", {}, context).text)["files"]}
    assert listed["session://tables/orders"]["kind"] == "table"
    assert listed["session://tables/orders"]["detail"] == "2 rows × 2 columns"
    assert listed["files/notes.txt"]["kind"] == "text"

    read = json.loads(workspace_skill.handle_tool("read_file", {"files": [
        {"path": "files/notes.txt", "offset": 2, "limit": 1},
        {"path": "session://tables/orders", "rows": "2", "columns": ["code"]},
    ]}, context).text)["files"]
    assert read[0]["content"] == "needle value\n"
    assert read[1]["content"] == "| row | code |\n| 2 | B2 |"

    searched = workspace_skill.handle_tool("search", {"query": "needle"}, context).text
    assert "## session://tables/orders" in searched and "| 2 | B2 | Needle bundles |" in searched
    assert "## files/notes.txt" in searched and "- line 2: needle value" in searched
    # The table section comes first, and only the files when asked.
    assert searched.index("session://tables/orders") < searched.index("notes.txt")
    files_only = workspace_skill.handle_tool("search", {"query": "needle", "path": ["files/"]}, context).text
    assert "session://tables/orders" not in files_only


def test_edit_file_patches_replaces_and_rejects_stale_writes(tmp_path):
    workspace = Workspace("test-user", root_dir=tmp_path)
    protected = workspace.save_workspace_file(b"Protected", "source.md")
    ctx = SkillContext(client=None, workspace=workspace)
    skill = WorkspaceSkill()
    created = json.loads(skill.handle_tool("create_file", {
        "filename": "notes.md", "content": "Owner: Casey\n", "display_name": "Team Notes",
    }, ctx).text)
    patched = json.loads(skill.handle_tool("edit_file", {
        "path": created["path"], "expected_content_hash": created["content_hash"],
        "replacements": [{"old_text": "Casey", "new_text": "Morgan"}], "append_text": "Ready\n",
    }, ctx).text)
    assert workspace.read_workspace_file("notes.md")[1] == b"Owner: Morgan\nReady\n"
    assert patched["display_name"] == "Team Notes"
    assert patched["content_hash"] != created["content_hash"]
    with pytest.raises(ValueError, match="changed"):
        skill.handle_tool("edit_file", {
            "path": created["path"], "expected_content_hash": created["content_hash"], "content": "stale",
        }, ctx)
    replaced = json.loads(skill.handle_tool("edit_file", {
        "path": created["path"], "expected_content_hash": patched["content_hash"],
        "content": "Revised", "display_name": "Revised Notes",
    }, ctx).text)
    assert replaced["display_name"] == "Revised Notes"
    assert workspace.read_workspace_file("notes.md")[1] == b"Revised"
    assert workspace.read_workspace_file("source.md")[1] == b"Protected"
    assert ctx.payload.get("scratch_files", []) == []
    with pytest.raises(ValueError, match="protected"):
        skill.handle_tool("edit_file", {"path": "files/source.md", "expected_content_hash": protected.content_hash,
                                      "content": "overwrite"}, ctx)
    for path in ("files/../notes.md", "scratch/../files/notes.md", "scratch/_private.txt", "files/missing.md"):
        with pytest.raises((ValueError, FileNotFoundError)):
            skill.handle_tool("edit_file", {
                "path": path, "expected_content_hash": replaced["content_hash"], "content": "bad",
            }, ctx)


def test_list_files_shows_visible_scratch_files_from_storage(tmp_path: Path) -> None:
    context = SkillContext(client=None, workspace=Workspace("test-user", root_dir=tmp_path))

    context.workspace.confined_scratch.write("report.pdf", b"report")
    context.workspace.confined_scratch.write("sales.csv", b"sales")
    context.workspace.confined_scratch.write("_internal/report.pdf", b"private")
    listed = json.loads(WorkspaceSkill().handle_tool("list_files", {"path": "scratch/*report*"}, context).text)

    assert listed == {"path": "scratch/*report*", "count": 1,
                      "files": [{"path": "scratch/report.pdf", "kind": "PDF", "size": 6}]}
    everything = json.loads(WorkspaceSkill().handle_tool("list_files", {"path": "scratch/"}, context).text)
    assert {item["path"] for item in everything["files"]} == {"scratch/report.pdf", "scratch/sales.csv"}


@pytest.mark.slow
def test_file_binary_edits_recheck_hash_after_computation(tmp_path: Path) -> None:
    workspace = Workspace("test-user", root_dir=tmp_path)
    context = SkillContext(client=None, workspace=workspace, runtime=_agent(workspace))
    skill = WorkspaceSkill()
    saved = json.loads(skill.handle_tool("create_file", {
        "filename": "report.bin", "code": "result = bytes([0, 1, 255])", "output_variable": "result",
    }, context).text)
    assert workspace.read_workspace_file("report.bin")[1] == bytes([0, 1, 255])
    arguments = {"path": saved["path"], "expected_content_hash": saved["content_hash"], "output_variable": "result"}
    with pytest.raises(ValueError):
        skill.handle_tool("edit_file", {**arguments, "code": "raise ValueError('failed')"}, context)
    assert workspace.read_workspace_file("report.bin")[1] == bytes([0, 1, 255])
    revised = json.loads(skill.handle_tool("edit_file", {
        **arguments, "code": "result = bytes([0, 2, 254])",
    }, context).text)
    assert workspace.read_workspace_file("report.bin")[1] == bytes([0, 2, 254])

    class ConcurrentRuntime:
        def run_explore_code(self, *args, **kwargs):
            workspace.save_workspace_file(b"concurrent", "report.bin", agent_managed=True,
                                          expected_content_hash=revised["content_hash"])
            return {"status": "ok", "output": b"stale output"}

    context.runtime = ConcurrentRuntime()
    with pytest.raises(ValueError, match="changed"):
        skill.handle_tool("edit_file", {
            **arguments, "expected_content_hash": revised["content_hash"], "code": "result = b'stale output'",
        }, context)
    assert workspace.read_workspace_file("report.bin")[1] == b"concurrent"
    assert workspace.list_scratch_files() == []


def test_file_text_edits_preserve_bytes_and_reject_invalid_patches(tmp_path: Path) -> None:
    workspace = Workspace("test-user", root_dir=tmp_path)
    context = SkillContext(client=None, workspace=workspace)
    skill = WorkspaceSkill()
    saved = json.loads(skill.handle_tool("create_file", {
        "filename": "notes.txt", "content": "Owner: Casey\r\nOwner: Casey\r\n",
    }, context).text)
    arguments = {"path": saved["path"], "expected_content_hash": saved["content_hash"]}
    for changes in ({}, {"content": "bad", "append_text": "bad"}, {"content": None},
                    {"replacements": [{"old_text": "missing", "new_text": "bad"}]},
                    {"replacements": [{"old_text": "Casey", "new_text": "Morgan"}]}):
        with pytest.raises(ValueError):
            skill.handle_tool("edit_file", {**arguments, **changes}, context)
        assert workspace.read_workspace_file("notes.txt")[1] == b"Owner: Casey\r\nOwner: Casey\r\n"
    revised = json.loads(skill.handle_tool("edit_file", {
        **arguments, "replacements": [{"old_text": "Casey", "new_text": "Morgan", "replace_all": True}],
        "append_text": "Status: active\r\n",
    }, context).text)
    content = workspace.read_workspace_file("notes.txt")[1]
    assert content == b"Owner: Morgan\r\nOwner: Morgan\r\nStatus: active\r\n"
    assert revised["content_hash"] == hashlib.sha256(content).hexdigest()


def test_read_file_warns_about_parameters_that_do_not_fit(tmp_path: Path) -> None:
    workspace = Workspace("test-user", root_dir=tmp_path)
    workspace.save_workspace_file(b"notes", "notes.txt", "text/plain")
    context = SkillContext(client=None, workspace=workspace)

    read = json.loads(WorkspaceSkill().handle_tool("read_file", {"files": [
        {"path": "files/notes.txt", "rows": "1-3", "options": {"dtype": "str"}},
    ]}, context).text)["files"][0]

    assert read["content"] == "notes"
    assert read["warning"].startswith("Ignored rows, options: this is a text file")


def test_processed_data_uses_versioned_id_and_source_metadata(tmp_path: Path) -> None:
    workspace = Workspace("test-user", root_dir=tmp_path)
    metadata = save_uploaded_file(
        workspace,
        b"city,value\nSeattle,1\nPortland,2\n",
        "cities.csv",
    )

    manifest = build_workspace_input_manifest(
        [{"name": metadata.name}],
        workspace.list_workspace_files(),
        workspace,
    )

    data_input = manifest.data[0]
    assert data_input.id == f"data:{metadata.content_hash}:{metadata.name}"
    assert data_input.source is not None
    assert data_input.source.name == metadata.filename
    assert data_input.source.content_hash == metadata.content_hash


def test_stale_file_id_reports_current_version(tmp_path: Path) -> None:
    workspace = Workspace("test-user", root_dir=tmp_path)
    original = workspace.save_workspace_file(b"old", "notes.txt", "text/plain")
    old_id = f"file:{original.content_hash}:notes.txt"
    workspace.delete_workspace_file("notes.txt")
    replacement = workspace.save_workspace_file(b"new", "notes.txt", "text/plain")
    engine = WorkspaceInputEngine(workspace, [])

    with pytest.raises(ValueError, match=f"current input ID: file:{replacement.content_hash}:notes.txt"):
        engine.read_item(old_id)


def test_file_adapter_rejects_replacement_after_engine_creation(tmp_path: Path) -> None:
    workspace = Workspace("test-user", root_dir=tmp_path)
    original = workspace.save_workspace_file(b"old", "notes.txt", "text/plain")
    engine = WorkspaceInputEngine(workspace, [])
    workspace.delete_workspace_file("notes.txt")
    workspace.save_workspace_file(b"new", "notes.txt", "text/plain")

    with pytest.raises(ValueError, match="Input changed while reading"):
        engine.read_item(f"file:{original.content_hash}:notes.txt")


def test_file_input_id_encodes_unusual_name(tmp_path: Path) -> None:
    workspace = Workspace("test-user", root_dir=tmp_path)
    saved_file = workspace.save_workspace_file(b"value", "notes #1.txt", "text/plain")

    file_input = WorkspaceInputEngine(workspace, []).manifest.files[0]

    assert file_input.id == f"file:{saved_file.content_hash}:notes%20%231.txt"
    assert WorkspaceInputEngine(workspace, []).read_item(file_input.id).endswith("value")


def test_data_adapter_reads_pages_and_searches_rows(tmp_path: Path) -> None:
    workspace = Workspace("test-user", root_dir=tmp_path)
    metadata = workspace.write_parquet(
        pd.DataFrame({
            "city": ["Seattle", "Portland", "Boston"],
            "value": [10, 20, 30],
        }),
        "cities",
    )
    engine = WorkspaceInputEngine(workspace, [{"name": metadata.name}])
    data_id = engine.manifest.data[0].id

    page = json.loads(engine.read_item(
        data_id,
        locator={"row": 2},
        options={"columns": ["city"]},
        limit=1,
    ))
    assert page["rows"] == [{"city": "Portland"}]
    assert page["next_locator"] == {"row": 3}

    search = json.loads(engine.search_items(
        "Boston",
        input_ids=[data_id],
    ))
    assert search == {
        "matches": [{
            "input_id": data_id,
            "locator": {"row": 3},
            "columns": ["city"],
            "text": "city=Boston",
        }],
        "count": 1,
        "errors": [],
    }


def test_search_rejects_unknown_input_ids(tmp_path: Path) -> None:
    engine = WorkspaceInputEngine(Workspace("test-user", root_dir=tmp_path), [])

    with pytest.raises(ValueError, match="Input not found"):
        engine.search_items("needle", input_ids=["file:missing:notes.txt"])


def test_spreadsheet_adapter_reads_and_searches_sheets(tmp_path: Path) -> None:
    workbook = io.BytesIO()
    with pd.ExcelWriter(workbook, engine="openpyxl") as writer:
        pd.DataFrame({"city": ["Seattle", "Boston"], "value": [10, 20]}).to_excel(
            writer,
            sheet_name="Summary",
            index=False,
        )
        pd.DataFrame({"note": ["ordinary", "needle value"]}).to_excel(
            writer,
            sheet_name="Notes",
            index=False,
        )

    workspace = Workspace("test-user", root_dir=tmp_path)
    saved_file = workspace.save_workspace_file(
        workbook.getvalue(),
        "report.xlsx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    )
    engine = WorkspaceInputEngine(workspace, [])
    file_id = f"file:{saved_file.content_hash}:report.xlsx"

    listed = json.loads(engine.list_items())
    assert listed["inputs"][0]["adapter"] == {
        "name": "spreadsheet",
        "locator_fields": ["sheet", "row"],
        "option_fields": ["columns"],
    }
    page = json.loads(engine.read_item(
        file_id,
        locator={"sheet": "Summary", "row": 2},
        options={"columns": ["city"]},
        limit=1,
    ))
    assert page["rows"] == [{"city": "Boston"}]
    assert page["sheet_names"] == ["Summary", "Notes"]

    search = json.loads(engine.search_items("needle", input_ids=[file_id]))
    assert search["matches"] == [{
        "input_id": file_id,
        "locator": {"sheet": "Notes", "row": 2},
        "columns": ["note"],
        "text": "note=needle value",
    }]


def test_pdf_adapter_exposes_page_reads_and_eager_preview(tmp_path: Path) -> None:
    pdf = io.BytesIO()
    writer = PdfWriter()
    writer.add_blank_page(width=72, height=72)
    writer.add_blank_page(width=72, height=72)
    writer.write(pdf)

    workspace = Workspace("test-user", root_dir=tmp_path)
    saved_file = workspace.save_workspace_file(
        pdf.getvalue(),
        "notes.pdf",
        "application/pdf",
    )
    engine = WorkspaceInputEngine(workspace, [])
    file_id = f"file:{saved_file.content_hash}:notes.pdf"

    listed = json.loads(engine.list_items())
    assert listed["inputs"][0]["adapter"] == {
        "name": "pdf",
        "locator_fields": ["page"],
        "option_fields": [],
    }
    page = json.loads(engine.read_item(
        file_id,
        locator={"page": 1},
        limit=1,
    ))
    assert page["page_count"] == 2
    assert page["pages"] == [{"page": 1, "text": ""}]
    assert page["next_locator"] == {"page": 2}

    preview = build_workspace_input_preview(engine.manifest, workspace)
    assert preview.selected[0].preview_format == "structured"
    assert json.loads(preview.selected[0].content)["page_count"] == 2

def test_index_lists_connected_sources_for_discovery(monkeypatch):
    import data_formulator.data_connector as data_connector
    from data_formulator.analyst.session_layer import SessionLayer

    monkeypatch.setattr(data_connector, "list_available_connector_ids", lambda *, connect: ["powerbi:sales", "kusto:logs"])
    assert "Catalogs under sources:// (search covers them; list_files sources:// to browse): powerbi:sales, kusto:logs" in SessionLayer({}).index()
