from __future__ import annotations

import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

from data_formulator.datalake.catalog_cache import (
    load_catalog,
    record_catalog_refresh_failure,
    save_catalog,
)
from data_formulator.datalake.catalog_refresh import (
    ensure_catalog_freshness, start_catalog_discovery, catalog_discovery_status, inspect_catalog_table,
)
from data_formulator.data_loader.external_data_loader import CatalogCachePolicy

pytestmark = [pytest.mark.backend, pytest.mark.plugin]


class _LoaderClass:
    policy = CatalogCachePolicy(
        listing_ttl_seconds=0,
        metadata_ttl_seconds=0,
        refresh_cost="cheap",
        automatic_refresh="while_connected",
        minimum_retry_seconds=300,
    )

    @classmethod
    def catalog_cache_policy(cls) -> CatalogCachePolicy:
        return cls.policy


def test_inspection_clocks_survive_rename_and_partial_bulk_results(tmp_path, monkeypatch):
    from datetime import datetime, timedelta, timezone
    from data_formulator.datalake import catalog_cache

    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    monkeypatch.setattr(catalog_cache, "_utc_now", lambda: now)
    rows = [{"name": name, "table_key": name} for name in ("a", "b", "c")]
    save_catalog(tmp_path, "src", rows, refresh_kind="listing")

    class Loader:
        calls = []

        def inspect_tables(self, item):
            self.calls.append(item["table_key"])
            return {"a": {"columns": [{"name": "id"}]}, "b": {"columns": [{"name": "value"}]},
                    "c": {"columns": [{"name": "hint"}], "source_metadata_status": "partial"}}

    loader = Loader()
    inspect_catalog_table(tmp_path, "src", rows[0], 60, loader=loader)
    now += timedelta(seconds=40)
    save_catalog(tmp_path, "src", [rows[0], {"name": "renamed", "table_key": "b"}, rows[2]], refresh_kind="listing")
    _, b, c = load_catalog(tmp_path, "src")
    assert b["name"] == "renamed" and "inspected_at" not in c
    assert inspect_catalog_table(tmp_path, "src", b, 60, loader=loader)["metadata"]["columns"] == [{"name": "value"}]
    assert loader.calls == ["a"]
    now += timedelta(seconds=20)
    inspect_catalog_table(tmp_path, "src", b, 60, loader=loader)
    assert loader.calls == ["a", "b"]
    with pytest.raises(ValueError, match="complete schema"):
        inspect_catalog_table(tmp_path, "src", c, 60, loader=loader)
    assert "inspected_at" not in load_catalog(tmp_path, "src")[2]


def test_concurrent_inspections_share_one_fetch_and_do_not_resurrect_removed_tables(tmp_path):
    from threading import Event
    from data_formulator.datalake import catalog_refresh

    rows = [{"name": key, "table_key": key} for key in ("a", "b")]
    save_catalog(tmp_path, "src", rows)
    started, joined, release = Event(), Event(), Event()
    loader = MagicMock()

    def detail(path):
        started.set()
        assert release.wait(5)
        return {"columns": [{"name": "id"}]}

    loader.get_metadata.side_effect = detail
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(inspect_catalog_table, tmp_path, "src", rows[0], 30, loader=loader)
        try:
            assert started.wait(3)
            pending = catalog_refresh._INSPECTIONS[(str(tmp_path.resolve()), "src", "a")]
            original = pending.result

            def wait(timeout):
                joined.set()
                return original(timeout)

            with patch.object(pending, "result", wait):
                other = pool.submit(inspect_catalog_table, tmp_path, "src", rows[0], 30, loader=loader)
                assert joined.wait(3)
                save_catalog(tmp_path, "src", rows[1:], refresh_kind="listing")
        finally:
            release.set()
        for result in (first, other):
            with pytest.raises(ValueError):
                result.result(timeout=3)
    loader.get_metadata.assert_called_once_with(["a"])
    assert load_catalog(tmp_path, "src") == rows[1:]


def test_listing_and_table_inspection_share_a_mutable_loader_exclusively(tmp_path):
    from threading import Event
    from data_formulator.datalake.catalog_refresh import list_namespace

    started, inspecting, release = Event(), Event(), Event()
    row = {"name": "orders", "table_key": "orders"}
    save_catalog(tmp_path, "src", [row])

    class Loader:
        def list_tables(self):
            started.set()
            assert release.wait(3)
            return [row]

        def get_metadata(self, path):
            inspecting.set()
            return {"columns": [{"name": "id"}]}

    loader = Loader()
    with ThreadPoolExecutor(max_workers=2) as pool:
        listing = pool.submit(list_namespace, loader)
        assert started.wait(3)
        inspection = pool.submit(inspect_catalog_table, tmp_path, "src", row, 60, loader=loader)
        try:
            assert not inspecting.wait(0.1)
        finally:
            release.set()
        assert listing.result() == [row]
        assert inspection.result()["metadata"]["columns"] == [{"name": "id"}]


def test_discovery_runs_outside_request_and_deduplicates(tmp_path):
    loader = MagicMock()
    loader.list_tables.return_value = []
    with patch("data_formulator.datalake.catalog_refresh._REFRESH_EXECUTOR.submit") as submit:
        assert start_catalog_discovery(tmp_path, "src", loader)["status"] == "running"
        assert start_catalog_discovery(tmp_path, "src", loader)["status"] == "running"
        submit.assert_called_once()
        loader.list_tables.assert_not_called()
        assert catalog_discovery_status(tmp_path, "src")["status"] == "running"
        submit.call_args.args[0]()
    assert catalog_discovery_status(tmp_path, "src")["status"] == "complete"
    assert load_catalog(tmp_path, "src") == []


def test_discovery_failure_preserves_cache_and_can_retry(tmp_path):
    save_catalog(tmp_path, "src", [{"name": "cached"}])
    loader = MagicMock()
    loader.list_tables.side_effect = TimeoutError("timed out")
    with patch("data_formulator.datalake.catalog_refresh._REFRESH_EXECUTOR.submit", side_effect=lambda task: task()):
        start_catalog_discovery(tmp_path, "src", loader)
        assert catalog_discovery_status(tmp_path, "src")["status"] == "failed"
        assert load_catalog(tmp_path, "src") == [{"name": "cached"}]
        loader.list_tables.side_effect = None
        loader.list_tables.return_value = [{"name": "fresh"}]
        start_catalog_discovery(tmp_path, "src", loader)
    assert catalog_discovery_status(tmp_path, "src")["status"] == "complete"


def test_discovery_releases_lock_from_worker_thread(tmp_path):
    loader = MagicMock()
    loader.list_tables.return_value = []
    with ThreadPoolExecutor(max_workers=1) as executor, \
         patch("data_formulator.datalake.catalog_refresh._REFRESH_EXECUTOR.submit", wraps=executor.submit) as submit:
        start_catalog_discovery(tmp_path, "src", loader)
    assert catalog_discovery_status(tmp_path, "src")["status"] == "complete"
    from filelock import FileLock
    with FileLock(tmp_path / "catalog_discovery" / "src.lock", timeout=0):
        pass
    submit.assert_called_once()


def test_discovery_status_is_user_scoped_and_detects_worker_exit(tmp_path):
    from data_formulator.datalake.catalog_refresh import _discovery_paths, _write_discovery
    path, _ = _discovery_paths(tmp_path / "alice", "src")
    _write_discovery(path, {"status": "running", "message": "Alice's private catalog"})
    assert catalog_discovery_status(tmp_path / "alice", "src")["status"] == "interrupted"
    assert catalog_discovery_status(tmp_path / "bob", "src") == {"status": "idle"}


def test_cancelled_discovery_does_not_recreate_deleted_cache(tmp_path):
    from data_formulator.datalake.catalog_refresh import cancel_catalog_discovery
    from data_formulator.datalake.catalog_cache import _load_catalog_raw
    loader = MagicMock()
    def listing():
        cancel_catalog_discovery(tmp_path, "src")
        return [{"name": "must-not-save"}]
    loader.list_tables.side_effect = listing
    with patch("data_formulator.datalake.catalog_refresh._REFRESH_EXECUTOR.submit", side_effect=lambda task: task()):
        start_catalog_discovery(tmp_path, "src", loader)
    assert catalog_discovery_status(tmp_path, "src")["status"] == "cancelled"
    assert _load_catalog_raw(tmp_path, "src") is None


def _make_stale(tmp_path: Path, source_id: str) -> None:
    path = tmp_path / "catalog_cache" / f"{source_id}.json"
    raw = json.loads(path.read_text(encoding="utf-8"))
    raw["listing_refreshed_at"] = "2020-01-01T00:00:00Z"
    raw["metadata_refreshed_at"] = "2020-01-01T00:00:00Z"
    path.write_text(json.dumps(raw), encoding="utf-8")


def test_disconnected_source_serves_stale_without_refresh(tmp_path: Path) -> None:
    save_catalog(tmp_path, "src", [{"name": "stale"}])
    _make_stale(tmp_path, "src")

    with patch(
        "data_formulator.data_connector.resolve_catalog_refresh_target",
        return_value=(_LoaderClass, None),
    ):
        snapshot = ensure_catalog_freshness(tmp_path, "src")

    assert snapshot is not None
    assert snapshot.listing_freshness == "stale"
    assert snapshot.tables == [{"name": "stale"}]


def test_targeted_read_reconnects_in_background_when_only_listing_expired(tmp_path, monkeypatch):
    monkeypatch.setattr(_LoaderClass, "policy", CatalogCachePolicy(
        automatic_refresh="while_connected", automatic_refresh_kind="full"))
    save_catalog(tmp_path, "src", [{"name": "old"}])
    path = tmp_path / "catalog_cache" / "src.json"
    raw = json.loads(path.read_text())
    raw["listing_refreshed_at"] = "2020-01-01T00:00:00Z"
    path.write_text(json.dumps(raw))
    with (
        patch("data_formulator.data_connector.resolve_catalog_refresh_target", return_value=(_LoaderClass, None)),
        patch("data_formulator.data_connector.resolve_live_loader") as reconnect,
        patch("data_formulator.datalake.catalog_refresh._REFRESH_EXECUTOR.submit") as submit,
    ):
        reconnect.return_value.list_tables.return_value = [{"name": "new"}]
        snapshot = ensure_catalog_freshness(tmp_path, "src", reconnect_if_stale=True)
        assert snapshot.metadata_freshness == "fresh" and snapshot.tables == [{"name": "old"}]
        reconnect.assert_not_called()
        task, *args = submit.call_args.args
        task(*args)
        assert ensure_catalog_freshness(tmp_path, "src", reconnect_if_stale=True).tables == [{"name": "new"}]
        reconnect.assert_called_once_with("src")
        submit.assert_called_once()


def test_agent_can_check_or_join_an_inflight_refresh(tmp_path, monkeypatch):
    from threading import Event
    from data_formulator.datalake import catalog_refresh
    from data_formulator.analyst.session_sources import Sources
    from data_formulator.analyst.skills.workspace.data_loading import WorkspaceDataLoading

    src = "src"
    save_catalog(tmp_path, src, [{"name": "old"}])
    _make_stale(tmp_path, src)
    workspace = MagicMock(user_home=tmp_path)
    ctx = MagicMock(workspace=workspace)
    started, release = Event(), Event()

    def listing():
        started.set()
        assert release.wait(5)
        return [{"name": "new"}]

    loader = MagicMock()
    loader.list_tables.side_effect = listing
    with (
        patch("data_formulator.data_connector.resolve_catalog_refresh_target", return_value=(_LoaderClass, loader)),
        patch("data_formulator.data_connector.list_available_connector_ids", return_value=[src]),
        patch("data_formulator.data_connector.connector_is_available", return_value=True),
        patch("data_formulator.data_connector.resolve_live_loader") as reconnect,
        ThreadPoolExecutor(max_workers=2) as pool,
    ):
        try:
            sources = Sources(workspace)
            browse = pool.submit(sources.list, "sources://src/")
            assert started.wait(3)
            assert not browse.done()
            assert Sources(workspace).list("sources://")[0]["refreshing"]
            assert not catalog_refresh.catalog_refreshing(tmp_path / "other", src)
            with monkeypatch.context() as short:
                short.setattr(catalog_refresh, "_RESYNC_WAIT_SECONDS", 0)
                assert WorkspaceDataLoading._refresh_catalog(src, ctx)["refreshing"]
            waiting = Event()
            original = catalog_refresh._REFRESHING[(str(tmp_path.resolve()), src)].wait

            def wait(timeout):
                waiting.set()
                return original(timeout)

            monkeypatch.setattr(catalog_refresh._REFRESHING[(str(tmp_path.resolve()), src)], "wait", wait)
            joined = pool.submit(WorkspaceDataLoading._refresh_catalog, src, ctx)
            assert waiting.wait(3)
        finally:
            release.set()
        assert browse.result(timeout=3)[0]["path"] == "sources://src/new"
        assert joined.result(timeout=3)["refreshed"]
        result = Sources(workspace).list("sources://")[0]
        assert not result["refreshing"] and result["top_level"] == ["new"]
        reconnect.assert_not_called()
        loader.list_tables.assert_called_once()


def test_missing_connected_source_refreshes_synchronously(tmp_path: Path) -> None:
    loader = MagicMock()
    loader.list_tables.return_value = [{"name": "fresh"}]

    with patch(
        "data_formulator.data_connector.resolve_catalog_refresh_target",
        return_value=(_LoaderClass, loader),
    ):
        snapshot = ensure_catalog_freshness(tmp_path, "src")

    assert snapshot is not None
    assert snapshot.tables == [{"name": "fresh"}]
    loader.list_tables.assert_called_once_with()


def test_direct_read_only_revalidates_an_expired_existing_catalog(tmp_path):
    from data_formulator.datalake.catalog_refresh import revalidate_after_read

    loader = MagicMock()
    workspace = MagicMock(user_home=tmp_path)
    with (
        patch("data_formulator.data_connector.resolve_catalog_refresh_target", return_value=(_LoaderClass, loader)),
        patch("data_formulator.datalake.catalog_refresh._REFRESH_EXECUTOR.submit") as submit,
    ):
        revalidate_after_read(workspace, "src")
        loader.list_tables.assert_not_called()
        save_catalog(tmp_path, "src", [{"name": "old"}])
        _make_stale(tmp_path, "src")
        revalidate_after_read(workspace, "src")
        submit.assert_called_once()
        task, *args = submit.call_args.args
        loader.list_tables.return_value = [{"name": "new"}]
        task(*args)
        assert load_catalog(tmp_path, "src") == [{"name": "new"}]


def test_stale_refresh_is_deduplicated_and_serves_stale(tmp_path: Path) -> None:
    save_catalog(tmp_path, "src", [{"name": "stale"}])
    _make_stale(tmp_path, "src")
    loader = MagicMock()

    with (
        patch(
            "data_formulator.data_connector.resolve_catalog_refresh_target",
            return_value=(_LoaderClass, loader),
        ),
        patch("data_formulator.datalake.catalog_refresh._REFRESH_EXECUTOR.submit") as submit,
    ):
        first = ensure_catalog_freshness(tmp_path, "src")
        second = ensure_catalog_freshness(tmp_path, "src")

    assert first is not None and second is not None
    assert first.tables == second.tables == [{"name": "stale"}]
    submit.assert_called_once()


def test_recent_failure_suppresses_retry_and_preserves_tables(tmp_path: Path) -> None:
    save_catalog(tmp_path, "src", [{"name": "stale"}])
    _make_stale(tmp_path, "src")
    record_catalog_refresh_failure(tmp_path, "src", "timeout")

    with (
        patch(
            "data_formulator.data_connector.resolve_catalog_refresh_target",
            return_value=(_LoaderClass, MagicMock()),
        ),
        patch("data_formulator.datalake.catalog_refresh._REFRESH_EXECUTOR.submit") as submit,
    ):
        snapshot = ensure_catalog_freshness(tmp_path, "src")

    assert snapshot is not None
    assert snapshot.last_refresh_error == "timeout"
    assert load_catalog(tmp_path, "src") == [{"name": "stale"}]
    submit.assert_not_called()

def _dataset(dataset_id: int, name: str, folder: str = "All Datasets") -> dict:
    return {"name": f"{dataset_id}:{name}", "table_key": f"{dataset_id}:{name}", "path": [folder, name],
            "metadata": {"dataset_id": dataset_id}}


def test_table_outcomes_drop_missing_flag_unreadable_and_clear_on_success(tmp_path: Path) -> None:
    from data_formulator.datalake.catalog_cache import note_table_outcome

    save_catalog(tmp_path, "superset", [_dataset(2, "products"), _dataset(4, "returns"),
                                        _dataset(4, "returns", "Sales dashboard")])

    assert note_table_outcome(tmp_path, "superset", "4", table_state="missing") == 2
    assert note_table_outcome(tmp_path, "superset", "2:products", table_state="unreadable", reason="no such table") == 1
    [products] = load_catalog(tmp_path, "superset")
    assert products["metadata"]["read_error"]["message"] == "no such table"

    assert note_table_outcome(tmp_path, "superset", "2") == 1
    assert note_table_outcome(tmp_path, "superset", "2") == 0
    assert "read_error" not in load_catalog(tmp_path, "superset")[0]["metadata"]


def test_resync_reports_changes_and_bypasses_namespace_ttl(tmp_path: Path) -> None:
    from data_formulator.datalake.catalog_refresh import resync_catalog

    save_catalog(tmp_path, "superset", [_dataset(2, "products"), _dataset(4, "returns")], refresh_kind="listing")
    loader = MagicMock()
    loader.list_tables.return_value = [_dataset(2, "products"), _dataset(5, "refunds")]

    result = resync_catalog(tmp_path, "superset", loader)

    assert result["refreshed"] and result["tables"] == 2
    assert result["added"] == ["All Datasets/refunds"] and result["removed"] == ["All Datasets/returns"]
    assert [table["table_key"] for table in load_catalog(tmp_path, "superset")] == ["2:products", "5:refunds"]
    assert resync_catalog(tmp_path, "superset", loader)["refreshed"] is True
    assert loader.list_tables.call_count == 2
    loader.sync_catalog_metadata.assert_not_called()


def test_partial_listing_cannot_remove_unseen_tables(tmp_path):
    from data_formulator.data_loader.external_data_loader import PartialListing
    from data_formulator.datalake.catalog_refresh import resync_catalog

    save_catalog(tmp_path, "src", [{"name": "old"}])
    loader = MagicMock()
    loader.list_tables.return_value = PartialListing([{"name": "new"}])
    result = resync_catalog(tmp_path, "src", loader)
    assert result["partial"] and not result["refreshed"] and not result["removed"]
    assert {item["name"] for item in load_catalog(tmp_path, "src")} == {"new", "old"}


def test_builtin_samples_relist_over_a_fresh_cache(tmp_path: Path) -> None:
    from data_formulator.data_loader.sample_datasets_loader import SampleDatasetsLoader

    # A cache written before a dataset was dropped from the config must not keep showing it.
    save_catalog(tmp_path, "sample_datasets", [{"name": "Disasters", "table_key": "Disasters", "path": ["Disasters"]}])
    with patch(
        "data_formulator.data_connector.resolve_catalog_refresh_target",
        return_value=(SampleDatasetsLoader, SampleDatasetsLoader()),
    ):
        snapshot = ensure_catalog_freshness(tmp_path, "sample_datasets")

    names = {table["name"] for table in snapshot.tables}
    assert "Disasters" not in names
    assert "Space launches/launches" in names
