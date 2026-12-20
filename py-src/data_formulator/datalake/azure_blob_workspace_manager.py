# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""
AzureBlobWorkspaceManager — manages multiple workspaces per user on Azure Blob Storage.

Extends WorkspaceManager, overriding storage operations to use Azure Blob
instead of the local filesystem. Same interface, different backend.

Layout (blob prefixes):
    <datalake_root>/users/<safe_id>/workspaces/<workspace_id>/
      workspace_meta.json
      workspace.yaml
      session_state.json
      data/
        <table>.parquet
"""

import json
import logging
import shutil
import time
from datetime import datetime, timezone
from typing import Optional, TYPE_CHECKING

from data_formulator.datalake.workspace_manager import (
    WorkspaceManager,
    SESSION_STATE_FILENAME,
    WORKSPACE_META_FILENAME,
    SessionConflictError,
    _session_source_ids,
    _strip_sensitive,
    state_lock,
)

if TYPE_CHECKING:
    from azure.storage.blob import ContainerClient

logger = logging.getLogger(__name__)


class AzureBlobWorkspaceManager(WorkspaceManager):
    """
    Manages workspaces stored as blob prefixes in Azure Blob Storage.

    Inherits _safe_id, rename_workspace (raises NotImplementedError for now),
    and the method signatures from WorkspaceManager.
    """

    def __init__(
        self,
        container_client: "ContainerClient",
        workspaces_blob_prefix: str,
    ):
        """
        Args:
            container_client: Authenticated Azure ContainerClient.
            workspaces_blob_prefix: Blob prefix for this user's workspaces,
                e.g. "workspaces/users/user_123/workspaces/"
        """
        # Don't call super().__init__ — it expects a filesystem Path
        self._container = container_client
        self._blob_prefix = workspaces_blob_prefix.rstrip("/") + "/"

    @property
    def root(self):
        """Not a filesystem path — returns the blob prefix."""
        return self._blob_prefix

    # ── Blob helpers ─────────────────────────────────────────────────

    def _ws_prefix(self, workspace_id: str) -> str:
        """Blob prefix for a specific workspace."""
        safe = self._safe_id(workspace_id)
        return f"{self._blob_prefix}{safe}/"

    def _blob_name(self, workspace_id: str, filename: str) -> str:
        """Full blob name for a file within a workspace."""
        return f"{self._ws_prefix(workspace_id)}{filename}"

    def _blob_exists(self, blob_name: str) -> bool:
        from azure.core.exceptions import ResourceNotFoundError
        try:
            self._container.get_blob_client(blob_name).get_blob_properties()
            return True
        except ResourceNotFoundError:
            return False

    def _upload_blob(self, blob_name: str, data: bytes | str) -> None:
        if isinstance(data, str):
            data = data.encode("utf-8")
        self._container.get_blob_client(blob_name).upload_blob(
            data, overwrite=True
        )

    def _download_blob(self, blob_name: str) -> bytes:
        return self._container.download_blob(blob_name).readall()

    def _delete_blobs_with_prefix(self, prefix: str) -> int:
        """Delete all blobs under a prefix. Returns count deleted."""
        count = 0
        for blob in self._container.list_blobs(name_starts_with=prefix):
            self._container.delete_blob(blob.name)
            count += 1
        return count

    def _copy_blob(self, src_name: str, dest_name: str) -> None:
        """Copy one blob within the container, server-side when possible.

        Uses ``start_copy_from_url`` and waits for the copy to complete.
        Clients without server-side copy (in-memory test doubles) fall
        back to a download/upload round trip.
        """
        dest_client = self._container.get_blob_client(dest_name)
        start_copy = getattr(dest_client, "start_copy_from_url", None)
        if start_copy is None:
            self._upload_blob(dest_name, self._download_blob(src_name))
            return
        source_client = self._container.get_blob_client(src_name)
        start_copy(source_client.url)
        for _ in range(120):
            props = dest_client.get_blob_properties()
            status = getattr(getattr(props, "copy", None), "status", None)
            if status is None:
                return
            status = str(status).lower()
            if status == "success":
                return
            if status in ("failed", "aborted"):
                raise RuntimeError(
                    f"Server-side copy of blob '{src_name}' {status}"
                )
            time.sleep(0.25)
        raise RuntimeError(f"Server-side copy of blob '{src_name}' timed out")

    def _list_workspace_prefixes(self) -> list[str]:
        """List unique workspace ID prefixes under the user's workspaces root."""
        prefix_len = len(self._blob_prefix)
        seen = set()
        for blob in self._container.list_blobs(name_starts_with=self._blob_prefix):
            # Extract workspace_id from: <prefix><ws_id>/...
            rel = blob.name[prefix_len:]
            ws_id = rel.split("/")[0]
            if ws_id and ws_id not in seen:
                seen.add(ws_id)
        return sorted(seen)

    # ── WorkspaceManager overrides ───────────────────────────────────

    def _upload_meta(
        self,
        workspace_id: str,
        display_name: str,
        *,
        table_count: Optional[int] = None,
        chart_count: Optional[int] = None,
        source_ids: Optional[list[str]] = None,
        scheduled_run: Optional[dict] = None,
        state_revision: Optional[int] = None,
    ) -> None:
        """Upload a lightweight ``workspace_meta.json`` blob for fast listing.

        ``createdAt`` is preserved across uploads — only set on the first
        upload (or backfilled to the current ``updatedAt`` if missing for
        a legacy workspace).
        """
        now_iso = datetime.now(tz=timezone.utc).isoformat()
        blob_name = self._blob_name(workspace_id, WORKSPACE_META_FILENAME)

        # Preserve createdAt if the meta blob already exists.
        created_at = now_iso
        existing: dict = {}
        if self._blob_exists(blob_name):
            try:
                existing = json.loads(self._download_blob(blob_name))
                if existing.get("createdAt"):
                    created_at = existing["createdAt"]
                elif existing.get("updatedAt"):
                    # Legacy meta without createdAt — backfill from updatedAt.
                    created_at = existing["updatedAt"]
            except Exception:
                pass

        meta: dict = {
            "id": self._safe_id(workspace_id),
            "displayName": display_name,
            "createdAt": created_at,
            "updatedAt": now_iso,
        }
        if table_count is not None:
            meta["tableCount"] = table_count
        elif existing.get("tableCount") is not None:
            meta["tableCount"] = existing["tableCount"]
        if chart_count is not None:
            meta["chartCount"] = chart_count
        elif existing.get("chartCount") is not None:
            meta["chartCount"] = existing["chartCount"]
        if source_ids is not None:
            meta["sourceIds"] = source_ids
        elif isinstance(existing.get("sourceIds"), list):
            meta["sourceIds"] = existing["sourceIds"]
        if scheduled_run is not None:
            meta["scheduledRun"] = scheduled_run
        elif existing.get("scheduledRun"):
            meta["scheduledRun"] = existing["scheduledRun"]
        if existing.get("starred"):
            meta["starred"] = True
        if state_revision is not None:
            meta["stateRevision"] = state_revision
        elif isinstance(existing.get("stateRevision"), int):
            meta["stateRevision"] = existing["stateRevision"]
        self._upload_blob(blob_name, json.dumps(meta, ensure_ascii=False))

    def _ensure_meta(self, workspace_id: str) -> dict:
        """Return workspace_meta.json content, auto-creating it if missing.

        Legacy workspaces may only have ``workspace.yaml`` or
        ``session_state.json``.  This method infers a display name from
        ``session_state.json`` when possible and uploads a fresh
        ``workspace_meta.json`` so the workspace appears in
        :meth:`list_workspaces`.
        """
        meta_blob = self._blob_name(workspace_id, WORKSPACE_META_FILENAME)
        if self._blob_exists(meta_blob):
            try:
                return json.loads(self._download_blob(meta_blob))
            except Exception:
                pass

        display_name = workspace_id
        sess_blob = self._blob_name(workspace_id, SESSION_STATE_FILENAME)
        if self._blob_exists(sess_blob):
            try:
                state = json.loads(self._download_blob(sess_blob))
                aw = state.get("activeWorkspace")
                if isinstance(aw, dict) and aw.get("displayName"):
                    display_name = aw["displayName"]
            except Exception:
                pass

        self._upload_meta(workspace_id, display_name)
        safe = self._safe_id(workspace_id)
        logger.info("Auto-created workspace_meta.json for legacy workspace '%s'", safe)
        return json.loads(self._download_blob(meta_blob))

    def list_workspaces(self) -> list[dict]:
        """List all workspaces (newest first).

        Reads the lightweight ``workspace_meta.json`` blob (~150 bytes)
        per workspace.  If a workspace lacks this blob (legacy), it is
        auto-repaired via :meth:`_ensure_meta`.
        """
        workspaces = []
        for ws_id in self._list_workspace_prefixes():
            try:
                meta = self._ensure_meta(ws_id)
            except Exception:
                continue

            workspaces.append({
                "id": ws_id,
                "display_name": meta.get("displayName", ws_id),
                "created_at": meta.get("createdAt") or meta.get("updatedAt"),
                "updated_at": meta.get("updatedAt"),
                "table_count": meta.get("tableCount"),
                "scheduled_run": meta.get("scheduledRun"),
                "chart_count": meta.get("chartCount"),
                "source_ids": meta.get("sourceIds", []),
                "starred": meta.get("starred") is True,
            })

        workspaces.sort(key=lambda w: w.get("updated_at") or "", reverse=True)
        return workspaces

    def workspace_exists(self, workspace_id: str) -> bool:
        """Check if a workspace exists.

        A workspace exists if any blob exists under its prefix.
        """
        ws_prefix = self._ws_prefix(workspace_id)
        for _ in self._container.list_blobs(name_starts_with=ws_prefix):
            return True
        return False

    def get_workspace_path(self, workspace_id: str):
        """Returns the blob prefix (not a filesystem path)."""
        return self._ws_prefix(workspace_id)

    def create_workspace(self, workspace_id: str) -> str:
        """
        Create a new empty workspace by uploading an initial workspace.yaml.

        Returns the workspace blob prefix.
        If the workspace already exists, returns its prefix without error.
        """
        if self.workspace_exists(workspace_id):
            return self._ws_prefix(workspace_id)

        # Upload a minimal workspace.yaml to mark the workspace as existing
        from data_formulator.datalake.workspace_metadata import WorkspaceMetadata
        ws_meta = WorkspaceMetadata.create_new()
        import yaml
        yaml_content = yaml.safe_dump(
            ws_meta.to_dict(), default_flow_style=False, allow_unicode=True, sort_keys=False
        )
        yaml_blob = self._blob_name(workspace_id, "workspace.yaml")
        self._upload_blob(yaml_blob, yaml_content)

        self._upload_meta(workspace_id, "Untitled Session")

        safe = self._safe_id(workspace_id)
        logger.info(f"Created Azure workspace '{safe}' at {self._ws_prefix(workspace_id)}")
        return self._ws_prefix(workspace_id)

    def open_workspace(self, workspace_id: str, identity_id: str):
        """Open a workspace and return an AzureBlobWorkspace (or cached variant)."""
        if not self.workspace_exists(workspace_id):
            raise ValueError(f"Workspace '{workspace_id}' does not exist")

        from data_formulator.datalake.azure_blob_workspace import AzureBlobWorkspace
        return AzureBlobWorkspace(
            identity_id,
            self._container,
            blob_prefix=self._ws_prefix(workspace_id),
        )

    def create_and_open_workspace(self, workspace_id: str, identity_id: str):
        """Create a new workspace and return an open workspace instance."""
        self.create_workspace(workspace_id)
        return self.open_workspace(workspace_id, identity_id)

    def delete_workspace(self, workspace_id: str) -> bool:
        """Delete all blobs under the workspace prefix."""
        ws_prefix = self._ws_prefix(workspace_id)
        count = self._delete_blobs_with_prefix(ws_prefix)
        if count > 0:
            from data_formulator.datalake.azure_blob_workspace import (
                get_azure_workspace_scratch_path,
            )

            scratch_path = get_azure_workspace_scratch_path(
                ws_prefix,
                self._safe_id(workspace_id),
            )
            shutil.rmtree(scratch_path, ignore_errors=True)
            logger.info(f"Deleted Azure workspace '{workspace_id}' ({count} blobs)")
            return True
        return False

    def move_workspaces_from(self, source_root) -> list[str]:
        """Copy all workspaces from another manager's root into this one.

        *source_root* is the source manager's root: for a blob source, its
        blob prefix string (see :attr:`root`). Mirrors the local manager's
        copy-then-delete semantics and merge rule:

        - New workspaces are copied blob by blob (server-side copy).
        - Existing workspaces are merged (see :meth:`_merge_workspace_blobs`).
        - Source removal is best-effort; a failed delete is logged and the
          leftover blobs can be removed later by ``delete_all_workspaces``
          on the source manager.

        Returns the list of workspace IDs that were copied/merged.
        """
        source_prefix = str(source_root).rstrip("/") + "/"
        moved: list[str] = []
        if source_prefix == self._blob_prefix:
            return moved

        source_ids: list[str] = []
        seen: set[str] = set()
        for blob in self._container.list_blobs(name_starts_with=source_prefix):
            rel = blob.name[len(source_prefix):]
            ws_id = rel.split("/")[0]
            if ws_id and ws_id not in seen:
                seen.add(ws_id)
                source_ids.append(ws_id)

        for ws_id in source_ids:
            src_prefix = f"{source_prefix}{ws_id}/"
            dest_prefix = self._ws_prefix(ws_id)
            if self.workspace_exists(ws_id):
                self._merge_workspace_blobs(src_prefix, dest_prefix)
                logger.info("Merged workspace '%s' from %s", ws_id, source_prefix)
            else:
                for blob in list(self._container.list_blobs(name_starts_with=src_prefix)):
                    rel = blob.name[len(src_prefix):]
                    self._copy_blob(blob.name, f"{dest_prefix}{rel}")
                logger.info("Copied workspace '%s' from %s", ws_id, source_prefix)

            # Ensure the destination has workspace_meta.json (source may be legacy)
            self._ensure_meta(ws_id)
            moved.append(ws_id)

            # Best-effort source removal, mirroring the local manager.
            try:
                self._delete_blobs_with_prefix(src_prefix)
            except Exception as exc:
                logger.warning(
                    "Could not remove source workspace '%s' (will retry later): %s",
                    ws_id, exc,
                )

        return moved

    def _merge_workspace_blobs(self, src_prefix: str, dest_prefix: str) -> None:
        """Merge blobs from the *src_prefix* workspace into *dest_prefix*.

        Mirrors ``WorkspaceManager._merge_workspace``: data files are copied
        only when missing at the destination, ``workspace.yaml`` tables are
        merged by name, ``workspace_meta.json`` is copied only when missing,
        and every other file (notably ``session_state.json``) stays as the
        destination's version.
        """
        for blob in list(self._container.list_blobs(name_starts_with=src_prefix)):
            rel = blob.name[len(src_prefix):]
            dest_name = f"{dest_prefix}{rel}"
            if rel.startswith("data/"):
                if not self._blob_exists(dest_name):
                    self._copy_blob(blob.name, dest_name)
            elif rel == "workspace.yaml":
                if self._blob_exists(dest_name):
                    try:
                        import yaml
                        src_meta = yaml.safe_load(self._download_blob(blob.name)) or {}
                        dest_meta = yaml.safe_load(self._download_blob(dest_name)) or {}
                        src_tables = src_meta.get("tables", {})
                        dest_tables = dest_meta.get("tables", {})
                        for name, entry in src_tables.items():
                            if name not in dest_tables:
                                dest_tables[name] = entry
                        dest_meta["tables"] = dest_tables
                        self._upload_blob(
                            dest_name,
                            yaml.dump(dest_meta, allow_unicode=True, default_flow_style=False),
                        )
                    except Exception as exc:
                        logger.warning("Failed to merge workspace.yaml: %s", exc)
                else:
                    self._copy_blob(blob.name, dest_name)
            elif rel == WORKSPACE_META_FILENAME:
                if not self._blob_exists(dest_name):
                    self._copy_blob(blob.name, dest_name)

    def delete_all_workspaces(self) -> int:
        """Delete every workspace under this manager's blob prefix.

        Returns the number of workspace entries deleted, matching the
        local manager's count semantics.
        """
        seen: set[str] = set()
        for blob in list(self._container.list_blobs(name_starts_with=self._blob_prefix)):
            rel = blob.name[len(self._blob_prefix):]
            top = rel.split("/")[0]
            if top:
                seen.add(top)
            self._container.delete_blob(blob.name)
        for ws_id in sorted(seen):
            logger.info("Deleted workspace entry '%s' during cleanup", ws_id)
        return len(seen)

    def rename_workspace(self, old_id: str, new_id: str):
        """Rename not supported for Azure Blob (no atomic rename for prefixes)."""
        raise NotImplementedError(
            "Workspace rename is not supported on Azure Blob Storage. "
            "Use display name changes instead."
        )

    def update_display_name(self, workspace_id: str, display_name: str) -> None:
        """Update only the displayName in workspace_meta.json blob."""
        meta_blob = self._blob_name(workspace_id, WORKSPACE_META_FILENAME)
        if self._blob_exists(meta_blob):
            try:
                meta = json.loads(self._download_blob(meta_blob))
            except Exception:
                meta = {}
        else:
            meta = {}
        meta["displayName"] = display_name
        meta["updatedAt"] = datetime.now(tz=timezone.utc).isoformat()
        meta.setdefault("id", self._safe_id(workspace_id))
        self._upload_blob(meta_blob, json.dumps(meta, ensure_ascii=False))

    def set_starred(self, workspace_id: str, starred: bool) -> None:
        """Star or unstar a workspace without touching ``updatedAt``."""
        meta = dict(self._ensure_meta(workspace_id))
        if starred:
            meta["starred"] = True
        else:
            meta.pop("starred", None)
        meta_blob = self._blob_name(workspace_id, WORKSPACE_META_FILENAME)
        self._upload_blob(meta_blob, json.dumps(meta, ensure_ascii=False))

    # ── Session state persistence ────────────────────────────────────

    def state_revision(self, workspace_id: str) -> int:
        meta_blob = self._blob_name(workspace_id, WORKSPACE_META_FILENAME)
        if not self._blob_exists(meta_blob):
            return 0
        try:
            revision = json.loads(self._download_blob(meta_blob)).get("stateRevision", 0)
        except Exception:  # noqa: BLE001
            return 0
        return revision if isinstance(revision, int) else 0

    def save_session_state(self, workspace_id: str, state: dict, base_revision: Optional[int] = None) -> int:
        """Save frontend state to session_state.json blob and return its new revision.

        Also updates the lightweight ``workspace_meta.json`` blob used by
        :meth:`list_workspaces`. A save based on an older revision than the stored one raises
        :class:`SessionConflictError` (checked per server process; blob storage has no cross-process lock).
        """
        if not self.workspace_exists(workspace_id):
            raise ValueError(f"Workspace '{workspace_id}' does not exist")

        with state_lock(self._blob_name(workspace_id, SESSION_STATE_FILENAME)):
            current = self.state_revision(workspace_id)
            if base_revision is not None and base_revision < current:
                raise SessionConflictError(current)
            self._write_session_state_blob(workspace_id, state, current + 1)
        return current + 1

    def _write_session_state_blob(self, workspace_id: str, state: dict, revision: int) -> None:
        clean_state = _strip_sensitive(state)
        blob_name = self._blob_name(workspace_id, SESSION_STATE_FILENAME)
        self._upload_blob(
            blob_name,
            json.dumps(clean_state, default=str, ensure_ascii=False),
        )

        aw = clean_state.get("activeWorkspace")
        dn = aw["displayName"] if isinstance(aw, dict) and aw.get("displayName") else workspace_id
        tables = clean_state.get("inputTables")
        if not isinstance(tables, list):
            tables = clean_state.get("tables")
        tc = len(tables) if isinstance(tables, list) else None
        charts = clean_state.get("charts")
        cc = len(charts) if isinstance(charts, list) else None
        self._upload_meta(
            workspace_id,
            dn,
            table_count=tc,
            chart_count=cc,
            source_ids=_session_source_ids(clean_state),
            scheduled_run=aw.get("scheduledRun") if isinstance(aw, dict) else None,
            state_revision=revision,
        )

        logger.debug(f"Saved session state to blob {blob_name}")

    def load_session_state(self, workspace_id: str) -> Optional[dict]:
        """Load frontend state from session_state.json blob."""
        blob_name = self._blob_name(workspace_id, SESSION_STATE_FILENAME)
        if not self._blob_exists(blob_name):
            return None
        return json.loads(self._download_blob(blob_name))
