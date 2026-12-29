from __future__ import annotations

import logging
import json
import os
import threading
from concurrent.futures import CancelledError, Future, ThreadPoolExecutor
from contextvars import copy_context
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from uuid import uuid4

from filelock import FileLock, Timeout
from flask import copy_current_request_context, has_request_context

from data_formulator.datalake.catalog_cache import (
    CatalogSnapshot,
    inspection_fresh,
    load_catalog_snapshot,
    record_catalog_refresh_failure,
    save_catalog,
    update_table_metadata,
)
from data_formulator.data_loader.external_data_loader import CatalogCachePolicy
from data_formulator.parallel_reads import loader_read
from data_formulator.datalake.naming import safe_source_id
from data_formulator.security.path_safety import ConfinedDir

logger = logging.getLogger(__name__)

_REFRESH_EXECUTOR = ThreadPoolExecutor(max_workers=4, thread_name_prefix="catalog-refresh")
_REFRESH_LOCK = threading.Lock()
_REFRESHING: dict[tuple[str, str], threading.Event] = {}
_INSPECTIONS: dict[tuple[str, str, str], Future] = {}


def list_namespace(loader, table_filter: str | None = None):
    """Legacy loaders expose only list_tables."""
    with loader_read(loader) as reader:
        listing = reader.list_namespace if hasattr(type(reader), "list_namespace") else reader.list_tables
        tables = listing(table_filter=table_filter) if table_filter else listing()
        if hasattr(reader, "ensure_table_keys"):
            reader.ensure_table_keys(tables)
    return tables


def inspect_catalog_table(root: Path, source_id: str, table: dict[str, Any], ttl: int | None,
                          *, force: bool = False, loader=None) -> dict[str, Any]:
    """Share concurrent inspections of the same table, never a different scope or identity."""
    if not force and inspection_fresh(table, ttl):
        return table
    table_key = table.get("table_key") or table["name"]
    key = (str(Path(root).resolve()), source_id, table_key)
    with _REFRESH_LOCK:
        pending = _INSPECTIONS.get(key)
        if pending is None:
            future = _INSPECTIONS[key] = Future()
    if pending is not None:
        return pending.result(timeout=_RESYNC_WAIT_SECONDS)
    try:
        if loader is None:
            from data_formulator.data_connector import resolve_live_loader
            loader = resolve_live_loader(source_id)
        with loader_read(loader) as reader:
            if hasattr(type(reader), "inspect_tables"):
                updates = reader.inspect_tables({**table, "table_key": table_key})
            else:
                updates = {table_key: reader.get_metadata(table.get("path") or [table["name"]])}
        changed = update_table_metadata(root, source_id, updates)
        if table_key not in changed:
            raise ValueError("No complete schema could be verified for this table in the current catalog.")
        future.set_result(changed[table_key])
        return changed[table_key]
    except BaseException as exc:
        future.set_exception(exc)
        raise
    finally:
        with _REFRESH_LOCK:
            del _INSPECTIONS[key]


def catalog_refreshing(root: Path | str, source_id: str) -> bool:
    key = (str(Path(root).resolve()), source_id)
    with _REFRESH_LOCK:
        return key in _REFRESHING


def _finish_refresh(key: tuple[str, str]) -> None:
    with _REFRESH_LOCK:
        _REFRESHING.pop(key).set()


def _discovery_paths(root: Path | str, source_id: str) -> tuple[Path, Path]:
    jail = ConfinedDir(Path(root) / "catalog_discovery", mkdir=True)
    name = safe_source_id(source_id)
    return jail.resolve(f"{name}.json"), jail.resolve(f"{name}.lock")


def _write_discovery(path: Path, state: dict[str, Any]) -> None:
    temporary = path.with_suffix(f".{uuid4().hex}.tmp")
    try:
        temporary.write_text(json.dumps(state), encoding="utf-8")
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def catalog_discovery_status(root: Path | str, source_id: str) -> dict[str, Any]:
    path, lock_path = _discovery_paths(root, source_id)
    try:
        state = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {"status": "idle"}
    if state.get("status") == "running":
        try:
            with FileLock(lock_path, timeout=0):
                return {"status": "interrupted", "message": "Discovery was interrupted. Retry to continue."}
        except Timeout:
            pass
    return state


def cancel_catalog_discovery(root: Path | str, source_id: str) -> None:
    path, _ = _discovery_paths(root, source_id)
    with FileLock(path.with_suffix(".state.lock"), timeout=10):
        _write_discovery(path, {"status": "cancelled", "message": "Discovery cancelled."})


def start_catalog_discovery(root: Path | str, source_id: str, loader: Any) -> dict[str, Any]:
    path, lock_path = _discovery_paths(root, source_id)
    lock = FileLock(lock_path, timeout=0, thread_local=False)
    try:
        lock.acquire()
    except Timeout:
        return {"status": "running", "message": "Discovering tables and files..."}
    state = {"status": "running", "message": "Discovering tables and files..."}
    try:
        with FileLock(path.with_suffix(".state.lock"), timeout=10):
            _write_discovery(path, state)

        def run() -> None:
            previous_callback = getattr(loader, "progress_callback", None)
            def check_cancelled() -> None:
                if json.loads(path.read_text(encoding="utf-8")).get("status") == "cancelled":
                    raise CancelledError()

            def progress(message: str) -> None:
                with FileLock(path.with_suffix(".state.lock"), timeout=10):
                    check_cancelled()
                    _write_discovery(path, {"status": "running", "message": message})

            try:
                check_cancelled()
                loader.progress_callback = progress
                tables = list_namespace(loader)
                with FileLock(path.with_suffix(".state.lock"), timeout=10):
                    check_cancelled()
                    save_catalog(root, source_id, tables, refresh_kind="listing", strict=True)
                    from data_formulator.datalake.catalog_cache import _load_catalog_raw
                    if _load_catalog_raw(root, source_id) is None:
                        raise OSError("Catalog could not be saved")
                    _write_discovery(path, {"status": "complete", "message": ""})
            except CancelledError:
                pass
            except Exception as exc:
                from data_formulator.data_loader.connector_errors import classify_connector_error
                error = classify_connector_error(exc, operation="catalog").to_error_dict()
                with FileLock(path.with_suffix(".state.lock"), timeout=10):
                    if json.loads(path.read_text(encoding="utf-8")).get("status") != "cancelled":
                        _write_discovery(path, {"status": "failed", "message": error["message"], "error": error})
                logger.debug("Catalog discovery failed for %s", source_id, exc_info=True)
            finally:
                loader.progress_callback = previous_callback
                lock.release()

        task = copy_current_request_context(run) if has_request_context() else run
        _REFRESH_EXECUTOR.submit(task)
    except Exception:
        lock.release()
        raise
    return state


def _retry_allowed(snapshot: CatalogSnapshot, policy: CatalogCachePolicy) -> bool:
    if not snapshot.last_refresh_error or not snapshot.last_refresh_attempt_at:
        return True
    try:
        attempted_at = datetime.fromisoformat(
            snapshot.last_refresh_attempt_at.replace("Z", "+00:00")
        )
        if attempted_at.tzinfo is None:
            attempted_at = attempted_at.replace(tzinfo=timezone.utc)
        elapsed = (datetime.now(timezone.utc) - attempted_at).total_seconds()
        return elapsed >= max(0, policy.minimum_retry_seconds)
    except ValueError:
        return True


def _refresh_catalog(
    workspace_root: Path,
    source_id: str,
    loader: Any,
    policy: CatalogCachePolicy,
) -> None:
    try:
        if loader is None:
            from data_formulator.data_connector import resolve_live_loader
            loader = resolve_live_loader(source_id)
        tables = list_namespace(loader)
        save_catalog(workspace_root, source_id, tables, refresh_kind="listing", strict=True)
    except Exception as exc:
        record_catalog_refresh_failure(workspace_root, source_id, str(exc))
        logger.debug("Automatic catalog refresh failed for %s", source_id, exc_info=True)


def _complete_refresh(
    key: tuple[str, str],
    workspace_root: Path,
    source_id: str,
    loader: Any,
    policy: CatalogCachePolicy,
) -> None:
    try:
        _refresh_catalog(workspace_root, source_id, loader, policy)
    finally:
        _finish_refresh(key)


def ensure_catalog_freshness(
    workspace_root: Path | str,
    source_id: str,
    *,
    reconnect_if_stale: bool = False,
    cached_only: bool = False,
    wait: bool = False,
) -> CatalogSnapshot | None:
    """Targeted discovery waits for a listing. Opportunistic revalidation never blocks a query."""
    from data_formulator.data_connector import resolve_catalog_refresh_target

    root = Path(workspace_root)
    try:
        loader_class, loader = resolve_catalog_refresh_target(source_id)
    except Exception:
        return load_catalog_snapshot(
            root,
            source_id,
            listing_ttl_seconds=None,
            metadata_ttl_seconds=None,
        )

    if hasattr(loader_class, "catalog_cache_policy"):
        policy = loader_class.catalog_cache_policy()
        # A free listing is built in memory (the built-in samples), so it is
        # re-listed on every read: a cached copy would outlive config changes.
        if policy.refresh_cost == "free" and loader is not None and not cached_only:
            _refresh_catalog(root, source_id, loader, policy)
            return load_catalog_snapshot(
                root,
                source_id,
                listing_ttl_seconds=policy.listing_ttl_seconds,
                metadata_ttl_seconds=policy.metadata_ttl_seconds,
            )
    else:
        policy = CatalogCachePolicy(
            refresh_cost="free",
            automatic_refresh="always",
            automatic_refresh_kind="full",
        )
    snapshot = load_catalog_snapshot(
        root,
        source_id,
        listing_ttl_seconds=policy.listing_ttl_seconds,
        metadata_ttl_seconds=policy.metadata_ttl_seconds,
    )
    if (policy.automatic_refresh == "never" and (snapshot is not None or not wait)) or (cached_only and snapshot is None):
        return snapshot
    if loader is None and not (reconnect_if_stale and snapshot is not None):
        return snapshot
    if snapshot is not None:
        if snapshot.listing_freshness == "fresh" or not _retry_allowed(snapshot, policy):
            return snapshot

    key = (str(root.resolve()), source_id)
    with _REFRESH_LOCK:
        running = _REFRESHING.get(key)
        if running is None:
            _REFRESHING[key] = threading.Event()

    if running is not None and not wait:
        return snapshot
    if wait or snapshot is None:
        if running is None:
            _complete_refresh(key, root, source_id, loader, policy)
        elif not running.wait(_RESYNC_WAIT_SECONDS):
            raise TimeoutError("Catalog listing is still refreshing.")
        return load_catalog_snapshot(
            root,
            source_id,
            listing_ttl_seconds=policy.listing_ttl_seconds,
            metadata_ttl_seconds=policy.metadata_ttl_seconds,
        )

    # Reconnection needs the requesting identity and space, including scheduled runs.
    task = copy_context().run
    try:
        _REFRESH_EXECUTOR.submit(task, _complete_refresh, key, root, source_id, loader, policy)
    except RuntimeError:
        _finish_refresh(key)
        raise
    return snapshot


def revalidate_after_read(workspace: Any, source_id: str) -> None:
    """A direct query can bypass catalog browsing. Never block its result on initial indexing."""
    home = getattr(workspace, "user_home", None)
    if home:
        try:
            ensure_catalog_freshness(home, source_id, cached_only=True)
        except (OSError, RuntimeError) as exc:
            logger.warning("Could not schedule catalog refresh for %s: %s", source_id, exc)


_RESYNC_LIST_LIMIT = 20
_RESYNC_WAIT_SECONDS = 10


def resync_catalog(workspace_root: Path | str, source_id: str, loader: Any = None) -> dict[str, Any]:
    """Explicitly verify one namespace, bypassing TTL without inspecting every table."""
    from data_formulator.datalake.catalog_cache import _load_catalog_raw

    root = Path(workspace_root)
    previous = _load_catalog_raw(root, source_id) or {}
    key = (str(root.resolve()), source_id)
    with _REFRESH_LOCK:
        running = _REFRESHING.get(key)
        if running is None:
            _REFRESHING[key] = threading.Event()
    if running is not None:
        if not running.wait(_RESYNC_WAIT_SECONDS):
            return {"source_id": source_id, "refreshed": False, "refreshing": True,
                    "note": "Refresh still running. Check sources:// later for the updated index."}
        latest = _load_catalog_raw(root, source_id)
        if not latest or latest.get("refresh_status") == "failed":
            return {"source_id": source_id, "refreshed": False, "error": "Catalog refresh failed."}
        partial = latest.get("refresh_status") == "partial"
        return {"source_id": source_id, "tables": len(latest["tables"]), "partial": partial,
                "refreshed": not partial and latest.get("listing_refreshed_at") != previous.get("listing_refreshed_at"),
                "indexed_at": latest.get("listing_refreshed_at"), "refresh_kind": latest.get("refresh_kind")}
    try:
        if loader is None:
            from data_formulator.data_connector import resolve_live_loader
            loader = resolve_live_loader(source_id)
        try:
            tables = list_namespace(loader)
            save_catalog(root, source_id, tables, refresh_kind="listing", strict=True)
        except Exception as exc:
            record_catalog_refresh_failure(root, source_id, str(exc))
            raise
    finally:
        _finish_refresh(key)

    def names(items: list[dict[str, Any]]) -> dict[str, str]:
        return {str(item.get("table_key") or item.get("name")): "/".join(map(str, item.get("path") or []))
                or str(item.get("name")) for item in items}

    before, after = names(previous.get("tables") or []), names(tables)
    added = [after[key] for key in after if key not in before]
    removed = [before[key] for key in before if key not in after]
    latest = _load_catalog_raw(root, source_id) or {}
    result: dict[str, Any] = {"source_id": source_id, "tables": len(tables), "refreshed": True,
                              "indexed_at": latest.get("listing_refreshed_at")}
    if latest.get("refresh_status") == "partial":
        result.update(refreshed=False, partial=True, note="Incomplete listing; unlisted tables were retained.")
        removed = []
    for label, items in (("added", added), ("removed", removed)):
        result[label] = items[:_RESYNC_LIST_LIMIT]
        if len(items) > _RESYNC_LIST_LIMIT:
            result[f"{label}_more"] = len(items) - _RESYNC_LIST_LIMIT
    return result
