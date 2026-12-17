"""How a workflow's runs carry on from one another (design-docs/79).

- ``carry`` (a workflow field) names files the runs keep up to date, such as an app or a runbook. A run in a
  session without them starts with copies from the workflow's latest completed run.
- ``continue_session`` (a schedule field) makes a scheduled run work in the previous scheduled run's session when
  that run completed, until the session holds ``max_runs_per_session`` runs.

The latest completed run of each workflow is kept in a small index in the user's home (per scope), written when a
run completes, whether it ran by hand or on a schedule.
"""

from __future__ import annotations

import json
import logging
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from filelock import FileLock

from data_formulator.workflows.instances import DEFAULT_MAX_RUNS_PER_SESSION

logger = logging.getLogger(__name__)
INDEX = "workflow_last_runs.json"


def _index_path(identity: str) -> Path:
    from data_formulator.datalake.workspace import get_user_home
    return Path(get_user_home(identity)) / INDEX


def _read(path: Path) -> dict[str, Any]:
    try:
        index = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return index if isinstance(index, dict) else {}


def record_completed_run(identity: str, workflow_path: str, workspace_id: str, run_id: str) -> None:
    """Remember the workflow's latest completed run: the session ``carry`` copies from."""
    path = _index_path(identity)
    # Hosted deployments keep the durable copy in the workspace backend;
    # hydrate before the read-modify-write (no-op for local storage).
    from data_formulator.datalake.user_home_sync import ensure_user_home_hydrated, sync_user_home_file

    ensure_user_home_hydrated(path.parent)
    path.parent.mkdir(parents=True, exist_ok=True)
    with FileLock(str(path) + ".lock"):
        index = _read(path)
        index[workflow_path] = {"workspace_id": workspace_id, "run_id": run_id,
                                "completed_at": datetime.now(timezone.utc).isoformat()}
        temporary = path.with_suffix(".tmp")
        temporary.write_text(json.dumps(index, ensure_ascii=False), encoding="utf-8")
        temporary.replace(path)
        # An upload failure raises OSError; the route caller already
        # treats a failed index write as a warning, and the sync failure
        # lands in the same handling.
        sync_user_home_file(path.parent, INDEX)


def last_completed_run(identity: str, workflow_path: str) -> dict[str, Any] | None:
    path = _index_path(identity)
    from data_formulator.datalake.user_home_sync import ensure_user_home_hydrated

    ensure_user_home_hydrated(path.parent)
    entry = _read(path).get(workflow_path)
    return entry if isinstance(entry, dict) and isinstance(entry.get("workspace_id"), str) else None


def carry_files(manager: Any, identity: str, workspace: Any, workspace_id: str, workflow: dict,
                workflow_path: str | None) -> dict[str, Any] | None:
    """Copy the workflow's ``carry`` files this session lacks from its latest completed run's session. Returns what
    was copied and from where (None when nothing was), for the run to know; copies are the agent's to edit."""
    from data_formulator.sandbox.session_imports import sign_helper

    paths = workflow.get("carry") or []
    source = last_completed_run(identity, workflow_path) if paths and workflow_path else None
    if not source or source["workspace_id"] == workspace_id or not manager.workspace_exists(source["workspace_id"]):
        return None
    metadata = workspace.get_metadata()
    present = set(metadata.files) if metadata else set()
    missing = [path for path in paths if path.removeprefix("files/") not in present]
    if not missing:
        return None
    origin = manager.open_workspace(source["workspace_id"], identity)
    copied = []
    for path in missing:
        name = path.removeprefix("files/")
        try:
            metadata, content = origin.read_workspace_file(name)
            workspace.save_workspace_file(content, name, metadata.media_type, display_name=metadata.display_name,
                                          agent_managed=True, code_signature=sign_helper(name, content))
            copied.append(path)
        except (FileNotFoundError, ValueError, OSError):
            logger.warning("Could not carry %s from session %s", path, source["workspace_id"], exc_info=True)
    return {"files": copied, "from_session": source["workspace_id"], "from_run": source.get("run_id")} \
        if copied else None


def session_runs(workspace: Any) -> int:
    """How many workflow runs a session holds."""
    try:
        directory = workspace.confined_internal.resolve("workflow_runs")
    except ValueError:
        return 0
    return sum(1 for path in directory.glob("*.json") if not path.is_symlink()) if directory.exists() else 0


def continued_session(store: Any, manager: Any, identity: str, schedule: dict, occurrence: dict) -> str | None:
    """The session a scheduled run continues, or None to start a new one: the previous scheduled run's, when the
    schedule continues sessions, that run completed (a run that failed or needs attention may have left its session
    half done), the session still exists, and it has room for another run."""
    config = schedule["config"]
    if not config.get("continue_session"):
        return None
    previous = store.previous_run(schedule["id"], occurrence["scheduled_for"])
    if not previous or previous["status"] != "completed" or not manager.workspace_exists(previous["session"]):
        return None
    limit = config.get("max_runs_per_session", DEFAULT_MAX_RUNS_PER_SESSION)
    if session_runs(manager.open_workspace(previous["session"], identity)) >= limit:
        return None
    return previous["session"]


def continuity_note(state: dict) -> str:
    """What the run is told about the session it starts in."""
    continuity = state.get("continuity") or {}
    lines = []
    if continuity.get("continues_session"):
        lines.append(f"This run continues a session that holds this workflow's {continuity.get('earlier_runs', 0)} "
                     "earlier run(s): their tables, files, charts and reports are here. Build on them: update the "
                     "workflow's maintained files and tables in place and add today's results, rather than recreating "
                     "what exists. Earlier runs' checks and evidence do not carry over; verify this run's work.")
    if continuity.get("carried"):
        files = ", ".join(continuity["carried"]["files"])
        lines.append(f"Carried from this workflow's latest completed run: {files}. They are yours to update in place "
                     "(read them first); recreate them only if they no longer fit.")
    return "\n".join(lines)
