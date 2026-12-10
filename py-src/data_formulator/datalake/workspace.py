# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""
Workspace management for the Data Lake.

Each user has a workspace directory identified by their identity_id.
The workspace contains all their data files (uploaded and ingested)
plus a workspace.yaml metadata file.
"""

import io
import hashlib
import json
import os
import re
import shutil
import logging
import tempfile
import threading
import time
import uuid
import zipfile
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import Any, Callable, Optional

import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq

from data_formulator.datalake.workspace_metadata import (
    WorkspaceMetadata,
    WorkspaceLock,
    TableMetadata,
    WorkspaceFileMetadata,
    MemorySource,
    WorkspaceMemoryMetadata,
    load_metadata,
    save_metadata,
    update_metadata,
    metadata_exists,
)
from data_formulator.datalake.parquet_utils import (
    safe_data_filename,
    sanitize_table_name,
    arrow_app_type,
    get_arrow_column_info,
    written_column_info,
    compute_arrow_table_hash,
    compute_dataframe_hash,
    sanitize_dataframe_for_arrow,
    DEFAULT_COMPRESSION,
)
from data_formulator.security.path_safety import ConfinedDir
from data_formulator.datalake.workspace_migrations import (
    INTERNAL_DIR, SCRATCH_INTERNALS, SCRATCH_LEFTOVERS, run_workspace_migrations,
)
from data_formulator.datalake.text_edit import TextEditConflictError, apply_text_patch
from werkzeug.utils import secure_filename

logger = logging.getLogger(__name__)


def get_data_formulator_home() -> Path:
    """
    Get the Data Formulator home directory.

    Resolution order:
    1. Flask app.config['CLI_ARGS']['data_dir'] (set via --data-dir CLI flag)
    2. DATA_FORMULATOR_HOME environment variable
    3. Default: ~/.data_formulator
    """
    # Try Flask app config first (set by --data-dir CLI arg)
    try:
        from flask import current_app
        data_dir = current_app.config.get('CLI_ARGS', {}).get('data_dir')
        if data_dir:
            return Path(data_dir)
    except (RuntimeError, ImportError):
        pass

    env_home = os.getenv("DATA_FORMULATOR_HOME")
    if env_home:
        return Path(env_home)

    return Path.home() / ".data_formulator"


def get_default_workspace_root() -> Path:
    """
    Get the default workspace root directory.

    Returns DATA_FORMULATOR_HOME / "workspaces".
    """
    return get_data_formulator_home() / "workspaces"


def get_user_home(identity_id: str) -> Path:
    """Return the per-user home directory: DATA_FORMULATOR_HOME/users/<safe_id>/.

    Shared helper used by workspace_factory, data_connector, and any
    code that needs per-user storage paths. Requests for a site (see
    ``data_formulator.spaces``) use DATA_FORMULATOR_HOME/sites/<site>/users/<safe_id>/.
    """
    from data_formulator.spaces import space_scope

    safe_id = sanitize_identity_dirname(identity_id)
    return space_scope(get_data_formulator_home()) / "users" / safe_id


def sanitize_identity_dirname(identity_id: str) -> str:
    """Sanitize identity_id for use as a directory name.

    Uses ``secure_filename`` to produce a safe single-component name.
    Raises ``ValueError`` if the result is empty or too long.
    """
    if len(identity_id) > 256:
        raise ValueError("identity_id too long")
    result = secure_filename(identity_id)
    if not result:
        raise ValueError("identity_id sanitized to empty string")
    return result


def _sanitize_identity_id(identity_id: str) -> str:
    """Backward-compatible alias for identity directory sanitization."""
    return sanitize_identity_dirname(identity_id)


# LRU-evicted size cap for the per-workspace scratch dir (agent intermediates:
# execute_python DataFrames, fetch_url payloads, uploads). See Workspace.prune_scratch.
# Default; overridable per server start via --scratch-max-size-mb (CLI_ARGS['scratch_max_bytes']).
SCRATCH_MAX_BYTES = 1 * 1024 * 1024 * 1024  # 1 GiB
WORKSPACE_TEXT_MEMORY_MAX_CHARS = 100_000
# Bounds on a session archive being imported (uncompressed); sessions arrive from other people
# through downloads and wormhole transfers (design-docs/71).
MAX_SESSION_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024  # 2 GiB
MAX_SESSION_ARCHIVE_ENTRIES = 20_000


def run_sql_over_parquet_file(path: Path | str, sql: str) -> pd.DataFrame:
    """Run *sql* with ``{parquet}`` bound to one parquet file, in a DuckDB
    connection that can read only that file.

    The SQL is shaped by request parameters, so the connection denies every
    other file, extensions, and configuration changes.
    """
    import duckdb

    if "{parquet}" not in sql:
        raise ValueError("SQL must contain {parquet} placeholder")
    path = str(path)
    # replace(), not format(): column names and filter literals may contain braces.
    full_sql = sql.replace("{parquet}", "read_parquet('" + path.replace("'", "''") + "')")
    conn = duckdb.connect(":memory:")
    try:
        conn.execute("SET allowed_paths = ?", [[path]])
        conn.execute("SET enable_external_access = false")
        conn.execute("SET lock_configuration = true")
        return conn.execute(full_sql).fetchdf()
    finally:
        conn.close()


def _configured_scratch_max_bytes() -> int:
    """Total scratch cap from the server's CLI_ARGS, falling back to the default."""
    try:
        from flask import current_app, has_app_context
        if has_app_context():
            from data_formulator.configuration import effective_limit
            return effective_limit('scratch_max_bytes')
    except Exception:
        pass
    return SCRATCH_MAX_BYTES


def cleanup_stale_temp_files(workspace_path: Path, max_age_hours: int = 24) -> int:
    """
    Remove stale temporary files from workspace directory.

    This handles crash recovery by cleaning up temp files (.temp_*.parquet) that
    were not properly deleted due to server crashes or unexpected shutdowns.

    Args:
        workspace_path: Path to the workspace directory
        max_age_hours: Remove temp files older than this many hours (default: 24)

    Returns:
        Number of files cleaned up
    """
    if not workspace_path.exists():
        return 0

    cleaned_count = 0
    current_time = time.time()
    max_age_seconds = max_age_hours * 3600

    try:
        for file_path in workspace_path.glob('.temp_*.parquet'):
            try:
                # Check file age using modification time
                file_age = current_time - file_path.stat().st_mtime

                if file_age > max_age_seconds:
                    file_path.unlink(missing_ok=True)
                    cleaned_count += 1
                    logger.info(
                        f"Cleaned up stale temp file: {file_path.name} "
                        f"(age: {file_age / 3600:.1f} hours)"
                    )
            except Exception as e:
                logger.warning(f"Failed to clean temp file {file_path}: {e}")
    except Exception as e:
        logger.warning(f"Error during temp file cleanup in {workspace_path}: {e}")

    if cleaned_count > 0:
        logger.info(f"Cleaned up {cleaned_count} stale temp file(s) from {workspace_path}")

    return cleaned_count



MAX_WORKSPACE_FILE_DEPTH = 4


def workspace_file_path(name: str) -> str:
    """A workspace file name, which may sit in folders (``notes/plan.md``); raises ``ValueError``.

    Each ``/``-separated segment is a safe file or folder name (``.write-`` is reserved for
    atomic writes); at most ``MAX_WORKSPACE_FILE_DEPTH`` segments.
    """
    if not isinstance(name, str) or not name or "\\" in name or len(name) > 255:
        raise ValueError(f"Invalid file name: {name!r}")
    segments = name.split("/")
    if len(segments) > MAX_WORKSPACE_FILE_DEPTH:
        raise ValueError(f"Invalid file name: {name!r} (at most {MAX_WORKSPACE_FILE_DEPTH} levels of folders)")
    for segment in segments:
        if (not segment or segment != segment.strip() or segment in (".", "..") or segment.startswith(".write-")
                or any(ord(character) < 32 or ord(character) == 127 for character in segment)):
            raise ValueError(f"Invalid file name: {name!r}")
    return name


def _session_archive_segment(segment: str) -> str:
    """One path component from a session ZIP: kept if it is a safe workspace name, else sanitized."""
    try:
        workspace_file_path(segment)
        if "/" not in segment and not any(character in segment for character in '<>:"|?*'):
            return segment
    except ValueError:
        pass
    return secure_filename(segment)


def _is_internal_archive_path(parts: list[str]) -> bool:
    """Whether an imported archive entry would land in the app's own state: ``_internal/`` or what older
    versions kept in ``scratch/``. An archive never carries these (exports leave them out), so a session
    cannot bring in another session's agent history or run records."""
    if parts[0] == INTERNAL_DIR:
        return True
    return parts[0] == "scratch" and len(parts) > 1 and (parts[1] in SCRATCH_INTERNALS or parts[1] in SCRATCH_LEFTOVERS)


def agent_file_path_error(name: Any) -> str | None:
    """Why the agent cannot create a workspace file at ``name``, or None: visible names, folders allowed."""
    message = "filename must be a visible file name, optionally in folders (notes/plan.md)"
    try:
        workspace_file_path(name)
    except ValueError:
        return message
    if (len(name.encode("utf-8")) > 255 or any(segment.startswith((".", "_")) for segment in name.split("/"))
            or name.split("/")[0] == "data_operations"):
        return message
    # Folders that would read as the workspace roots they repeat (design-docs/74).
    if name.split("/")[0] == "scratch":
        return ("files/scratch/ would be confused with scratch/: a temporary file's path is scratch/<name>; "
                "otherwise choose another folder under files/")
    if name.split("/")[0] == "files":
        return "files/files/ repeats the root: the path is files/<name>"
    return None


class Workspace:
    """
    Manages a user's workspace directory in the Data Lake.
    
    The workspace contains:
    - workspace.yaml: Metadata file tracking all data sources
    - Data files: User uploaded files (CSV, Excel, etc.) and parquet files from data loaders
    
    All files are stored in a single flat directory per user.
    """
    
    def __init__(self, identity_id: str, root_dir: Optional[str | Path] = None, *, workspace_path: Optional[str | Path] = None):
        """
        Initialize a workspace for a user.
        
        Args:
            identity_id: Unique identifier for the user (e.g., "user:123" or "browser:abc")
            root_dir: Root directory for all workspaces. If None, uses default.
                      Ignored if workspace_path is provided.
            workspace_path: Direct path to the workspace directory. When provided,
                           root_dir and identity_id-based path resolution are skipped.
                           Used by WorkspaceManager for multi-workspace support.
        """
        if not identity_id:
            raise ValueError("identity_id cannot be empty")
        
        # Sanitize identity_id for filesystem safety
        self._identity_id = identity_id
        self._safe_id = self._sanitize_identity_id(identity_id)
        
        if workspace_path is not None:
            # Direct path mode (used by WorkspaceManager)
            self._path = Path(workspace_path)
            self._root = self._path.parent
        else:
            # Legacy mode: root_dir / sanitized_identity_id
            if root_dir is None:
                self._root = get_default_workspace_root()
            else:
                self._root = Path(root_dir)
            self._path = self._root / self._safe_id

            # Verify the constructed path hasn't escaped the root directory
            root_jail = ConfinedDir(self._root, mkdir=False)
            try:
                root_jail.resolve(self._safe_id)
            except ValueError:
                raise ValueError(
                    "Path traversal detected: workspace path escapes root directory"
                )

        # Ensure workspace directory exists
        self._path.mkdir(parents=True, exist_ok=True)

        # ConfinedDir jails for sub-directories — single source of truth for
        # all callers that need path-safe access (agents, routes, etc.).
        self._confined_root = ConfinedDir(self._path, mkdir=False)
        self._confined_data = ConfinedDir(self._path / "data")
        self._confined_files = ConfinedDir(self._path / "files")
        self._confined_memory = ConfinedDir(self._path / "memory")
        self._confined_scratch = ConfinedDir(self._path / "scratch")
        self._confined_internal = ConfinedDir(self._path / INTERNAL_DIR)
        self._memory_lock = threading.RLock()

        # Initialize metadata if it doesn't exist
        if not metadata_exists(self._path):
            self._init_metadata()

        # --- in-memory metadata cache ----------------------------------------
        # Avoids re-reading and re-parsing workspace.yaml on every method call.
        # Invalidated automatically by save_metadata() and cleanup().
        self._metadata_cache: Optional[WorkspaceMetadata] = None

        # Clean up any stale temp files from previous crashes (older than 24 hours)
        # This is safe because active temp files are always created fresh and
        # cleaned up within minutes of their creation
        cleanup_stale_temp_files(self._path, max_age_hours=24)
        run_workspace_migrations(self)

        logger.debug(f"Initialized workspace at {self._path}")
    
    @staticmethod
    def _sanitize_identity_id(identity_id: str) -> str:
        """Sanitize identity_id for use as a directory name.
        
        Delegates to module-level :func:`_sanitize_identity_id`.
        """
        return _sanitize_identity_id(identity_id)
    
    @property
    def identity_id(self) -> str:
        """Identity that owns this workspace."""
        return self._identity_id

    @property
    def user_home(self) -> Path:
        """Per-user home directory (parent of workspaces, catalog_cache, etc.)."""
        return get_user_home(self._identity_id)

    @property
    def confined_root(self) -> ConfinedDir:
        """ConfinedDir jail for the workspace root directory."""
        return self._confined_root

    @property
    def confined_data(self) -> ConfinedDir:
        """ConfinedDir jail for the ``data/`` sub-directory."""
        return self._confined_data

    @property
    def confined_scratch(self) -> ConfinedDir:
        """ConfinedDir jail for the ``scratch/`` sub-directory."""
        return self._confined_scratch

    @property
    def confined_internal(self) -> ConfinedDir:
        """ConfinedDir jail for ``_internal/``: the app's own state for this session (history, runs, locks)."""
        return self._confined_internal

    def prune_scratch(self, max_bytes: Optional[int] = None) -> int:
        """Cap the scratch directory's total size via LRU eviction.

        Scratch accumulates agent intermediates (execute_python DataFrames,
        fetch_url payloads, uploads) and is otherwise only cleared when the
        workspace is deleted. When the total exceeds ``max_bytes``, the
        least-recently-used files are removed (by most-recent access/modify
        time) until back under the cap. Confined to ``scratch/`` — never
        touches committed ``data/``.

        ``max_bytes`` defaults to the server's configured scratch cap
        (``--scratch-max-size-mb`` / ``CLI_ARGS['scratch_max_bytes']``), then
        to ``SCRATCH_MAX_BYTES``.

        Returns the number of bytes freed.
        """
        if max_bytes is None:
            max_bytes = _configured_scratch_max_bytes()
        scratch = self.confined_scratch.root
        if not scratch.exists():
            return 0
        try:
            entries: list[tuple[float, int, Path]] = []
            total = 0
            for f in scratch.rglob("*"):
                if not f.is_file():
                    continue
                try:
                    st = f.stat()
                except OSError:
                    continue
                # "last used" = newest of access/modify time, so a file that was
                # re-read (read_file) counts as recently used, not just written.
                entries.append((max(st.st_atime, st.st_mtime), st.st_size, f))
                total += st.st_size
            if total <= max_bytes:
                return 0
            entries.sort(key=lambda e: e[0])  # oldest last-used first
            freed = 0
            for _last_used, size, f in entries:
                if total - freed <= max_bytes:
                    break
                try:
                    f.unlink()
                    freed += size
                except OSError as e:
                    logger.warning(f"prune_scratch: could not remove {f}: {e}")
            if freed:
                logger.info(
                    f"prune_scratch: evicted {freed / 1e6:.1f} MB from scratch "
                    f"(LRU; cap {max_bytes / 1e6:.0f} MB)"
                )
            return freed
        except Exception as e:
            logger.warning(f"prune_scratch failed for {scratch}: {e}")
            return 0

    def _init_metadata(self) -> None:
        """Initialize a new workspace with empty metadata."""
        metadata = WorkspaceMetadata.create_new()
        save_metadata(self._path, metadata)
        logger.info(f"Initialized new workspace metadata at {self._path}")
    
    def get_file_path(self, filename: str) -> Path:
        """
        Get the full path for a data file in the workspace.

        Files are stored under the ``data/`` subdirectory of the workspace.

        Uses :func:`safe_data_filename` for Unicode-safe sanitisation:
        extracts the basename to prevent path traversal while preserving
        non-ASCII characters (Chinese, Japanese, etc.).

        Args:
            filename: Name of the file
            
        Returns:
            Full path to the file under data/
        """
        basename = safe_data_filename(filename)
        try:
            return self._confined_data.resolve(basename)
        except ValueError:
            raise ValueError(f"Path traversal detected: {filename!r}")
    
    def file_exists(self, filename: str) -> bool:
        """
        Check if a file exists in the workspace.
        
        Args:
            filename: Name of the file
            
        Returns:
            True if file exists, False otherwise
        """
        return self.get_file_path(filename).exists()

    def _write_workspace_file(self, filename: str, content: bytes) -> None:
        target = self._confined_files.resolve(filename, mkdir_parents=True)
        temporary = target.parent / f".write-{uuid.uuid4().hex}"
        try:
            temporary.write_bytes(content)
            temporary.replace(target)
        finally:
            temporary.unlink(missing_ok=True)

    def _read_workspace_file(self, filename: str) -> bytes:
        return self._confined_files.resolve(filename).read_bytes()

    def repair_legacy_file_names(self) -> int:
        """Move files back to the names their metadata records.

        Session imports used to sanitize every path component (``DEM README.md``
        became ``DEM_README.md`` on disk) while the metadata kept the original
        name, so those files could not be opened. Returns how many were moved.
        """
        repaired = 0
        try:
            files = list(self.get_metadata().files.values())
        except Exception:
            return 0
        for workspace_file in files:
            legacy_name = "/".join(secure_filename(part) for part in workspace_file.filename.split("/"))
            if legacy_name == workspace_file.filename:
                continue
            try:
                expected = self._confined_files.resolve(workspace_file.filename)
                legacy = self._confined_files.resolve(legacy_name)
            except ValueError:
                continue
            if expected.exists() or not legacy.is_file():
                continue
            expected.parent.mkdir(parents=True, exist_ok=True)
            legacy.rename(expected)
            self._remove_empty_file_folders(legacy.parent)
            repaired += 1
        if repaired:
            logger.info("Restored %d workspace file name(s) changed by an earlier session import", repaired)
        return repaired

    def _delete_workspace_file(self, filename: str) -> None:
        path = self._confined_files.resolve(filename)
        if path.exists():
            path.unlink()
        self._remove_empty_file_folders(path.parent)

    def _rename_workspace_file(self, filename: str, new_filename: str) -> None:
        source = self._confined_files.resolve(filename)
        target = self._confined_files.resolve(new_filename, mkdir_parents=True)
        if target.exists() and not source.samefile(target):
            raise ValueError("A file with this name already exists")
        source.rename(target)
        self._remove_empty_file_folders(source.parent)

    def _remove_empty_file_folders(self, folder: Path) -> None:
        """A folder goes with its last file."""
        root = self._confined_files.root.resolve()
        folder = folder.resolve()
        while folder != root and folder.is_relative_to(root):
            try:
                folder.rmdir()
            except OSError:
                return
            folder = folder.parent

    def save_workspace_file(
        self,
        content: bytes,
        filename: str,
        media_type: str | None = None,
        *,
        display_name: str | None = None,
        agent_managed: bool = False,
        expected_content_hash: str | None = None,
        code_signature: str | None = None,
    ) -> WorkspaceFileMetadata:
        """Persist a workspace file, guarding agent edits against ownership and hash conflicts."""
        import hashlib
        saved = []

        def add(metadata):
            safe_name = workspace_file_path(filename)
            existing = metadata.files.get(safe_name)
            if expected_content_hash is not None:
                if not agent_managed:
                    raise ValueError("Hash-checked binary edits require agent_managed")
                if existing is None:
                    raise FileNotFoundError(safe_name)
                if existing.origin != "agent" or existing.edit_policy != "agent_editable":
                    raise ValueError("This workspace file is protected; create a copy instead")
                if hashlib.sha256(self._read_workspace_file(existing.filename)).hexdigest() != expected_content_hash:
                    raise TextEditConflictError("File changed; read it again before editing")
            elif existing is not None:
                if agent_managed:
                    raise ValueError("A file with this name already exists; use edit_file")
                stem, suffix = os.path.splitext(safe_name)
                counter = 2
                while f"{stem}_{counter}{suffix}" in metadata.files:
                    counter += 1
                safe_name = f"{stem}_{counter}{suffix}"
            workspace_file = WorkspaceFileMetadata(
                name=safe_name, filename=safe_name,
                created_at=existing.created_at if expected_content_hash is not None else datetime.now(timezone.utc),
                content_hash=hashlib.sha256(content).hexdigest(),
                file_size=len(content), media_type=media_type,
                display_name=display_name if display_name is not None else (
                    existing.display_name if expected_content_hash is not None else None),
                origin="agent" if agent_managed else None,
                edit_policy="agent_editable" if agent_managed else None,
                code_signature=code_signature,
            )
            self._write_workspace_file(safe_name, content)
            metadata.add_file(workspace_file)
            saved.append(workspace_file)

        self._atomic_update_metadata(add)
        return saved[0]

    def save_workspace_text_file(
        self, name: str, content: str, expected_hash: str | None = None,
    ) -> WorkspaceFileMetadata:
        import hashlib

        try:
            workspace_file_path(name)
        except ValueError:
            raise ValueError("Invalid filename") from None
        encoded = content.encode("utf-8")
        if len(encoded) > 2_000_000 or "\x00" in content:
            raise ValueError("Text files must be UTF-8 text under 2 MB")
        result = []

        def update(metadata):
            existing = metadata.files.get(name)
            if expected_hash is None and existing is not None:
                raise ValueError("A file with this name already exists")
            if expected_hash is not None:
                if existing is None:
                    raise ValueError("File no longer exists")
                current_content = self._read_workspace_file(existing.filename)
                if hashlib.sha256(current_content).hexdigest() != expected_hash:
                    raise ValueError("File changed since it was opened. Reopen it before saving.")
                current_content.decode("utf-8")
            workspace_file = WorkspaceFileMetadata(
                name=name, filename=name,
                created_at=existing.created_at if existing else datetime.now(timezone.utc),
                content_hash=hashlib.sha256(encoded).hexdigest(),
                file_size=len(encoded), media_type="text/plain",
                display_name=existing.display_name if existing else None,
                origin=existing.origin if existing else None,
                edit_policy=existing.edit_policy if existing else None,
            )
            self._write_workspace_file(name, encoded)
            metadata.add_file(workspace_file)
            result.append(workspace_file)

        self._atomic_update_metadata(update)
        return result[0]

    def rename_workspace_file(self, name: str, new_name: str) -> WorkspaceFileMetadata:
        try:
            workspace_file_path(new_name)
        except ValueError:
            raise ValueError("Invalid filename") from None
        result = []

        def update(metadata):
            existing = metadata.files.get(name)
            if existing is None:
                raise FileNotFoundError(name)
            if new_name == name:
                result.append(existing)
                return
            if new_name in metadata.files:
                raise ValueError("A file with this name already exists")
            renamed = WorkspaceFileMetadata(
                name=new_name, filename=new_name, created_at=existing.created_at,
                content_hash=existing.content_hash, file_size=existing.file_size,
                media_type=existing.media_type,
                display_name=existing.display_name,
                origin=existing.origin,
                edit_policy=existing.edit_policy,
                code_signature=existing.code_signature,
            )
            self._rename_workspace_file(existing.filename, new_name)
            metadata.remove_file(name)
            metadata.add_file(renamed)
            result.append(renamed)

        self._atomic_update_metadata(update)
        return result[0]

    def list_workspace_files(self) -> list[WorkspaceFileMetadata]:
        return list(self.get_metadata().files.values())

    def read_workspace_file(self, name: str) -> tuple[WorkspaceFileMetadata, bytes]:
        workspace_file = self.get_metadata().files.get(name)
        if workspace_file is None:
            raise FileNotFoundError(name)
        return workspace_file, self._read_workspace_file(workspace_file.filename)

    def delete_workspace_file(self, name: str) -> bool:
        workspace_file = self.get_metadata().files.get(name)
        if workspace_file is None:
            return False
        self._delete_workspace_file(workspace_file.filename)
        removed = [False]
        self._atomic_update_metadata(
            lambda metadata: removed.__setitem__(0, metadata.remove_file(name))
        )
        return removed[0]

    def _write_memory_file(self, filename: str, content: bytes) -> None:
        self._confined_memory.write(filename, content)

    def _read_memory_file(self, filename: str) -> bytes:
        return self._confined_memory.resolve(filename).read_bytes()

    def _delete_memory_file(self, filename: str) -> None:
        path = self._confined_memory.resolve(filename)
        if path.exists():
            path.unlink()

    def list_memory(self) -> list[WorkspaceMemoryMetadata]:
        """List agent-maintained workspace memories in stable display order."""
        return sorted(
            self.get_metadata().memory.values(),
            key=lambda item: (item.name.casefold(), item.id),
        )

    def get_memory_metadata(self, memory_ref: str) -> WorkspaceMemoryMetadata | None:
        """Resolve workspace memory by stable ID or display name."""
        memory = self.get_metadata().memory
        if memory_ref in memory:
            return memory[memory_ref]
        matches = [item for item in memory.values() if item.name == memory_ref]
        if len(matches) > 1:
            raise ValueError(f"Memory name is ambiguous: {memory_ref}")
        return matches[0] if matches else None

    def write_memory_table(
        self,
        df: pd.DataFrame,
        name: str,
        *,
        sources: list[MemorySource] | None = None,
        description: str | None = None,
        memory_id: str | None = None,
        compression: str = DEFAULT_COMPRESSION,
    ) -> WorkspaceMemoryMetadata:
        """Create or refresh a durable tabular memory."""
        safe_name = sanitize_table_name(name)
        existing = self.get_memory_metadata(memory_id) if memory_id else None
        if memory_id and existing is None:
            raise FileNotFoundError(f"Memory not found: {memory_id}")
        if existing is not None and existing.kind != "table":
            raise ValueError(f"Memory is not tabular: {memory_id}")

        stable_id = existing.id if existing else f"memory-{uuid.uuid4().hex}"
        filename = existing.filename if existing else f"{safe_name}--{stable_id[7:19]}.parquet"
        arrow_table = pa.Table.from_pandas(sanitize_dataframe_for_arrow(df))
        buffer = io.BytesIO()
        pq.write_table(arrow_table, buffer, compression=compression)
        content = buffer.getvalue()
        now = datetime.now(timezone.utc)
        memory = WorkspaceMemoryMetadata(
            id=stable_id,
            name=safe_name,
            kind="table",
            filename=filename,
            media_type="application/vnd.apache.parquet",
            created_at=existing.created_at if existing else now,
            updated_at=now,
            content_hash=compute_arrow_table_hash(arrow_table),
            file_size=len(content),
            description=description if description is not None else getattr(existing, "description", None),
            sources=list(sources) if sources is not None else list(getattr(existing, "sources", [])),
            row_count=arrow_table.num_rows,
            columns=get_arrow_column_info(arrow_table),
        )
        self._write_memory_file(filename, content)
        self._atomic_update_metadata(lambda metadata: metadata.add_memory(memory))
        return memory

    def read_memory_table_as_df(self, memory_ref: str) -> pd.DataFrame:
        """Read a tabular memory by stable ID or display name."""
        memory = self.get_memory_metadata(memory_ref)
        if memory is None:
            raise FileNotFoundError(f"Memory not found: {memory_ref}")
        if memory.kind != "table":
            raise ValueError(f"Memory is not tabular: {memory_ref}")
        return pd.read_parquet(io.BytesIO(self._read_memory_file(memory.filename)))

    def write_memory_text(
        self,
        content: str,
        name: str,
        *,
        sources: list[MemorySource] | None = None,
        description: str | None = None,
        memory_id: str | None = None,
    ) -> WorkspaceMemoryMetadata:
        """Create or replace a durable Markdown memory."""
        with self._memory_lock:
            return self._write_memory_text(
                content,
                name,
                sources=sources,
                description=description,
                memory_id=memory_id,
            )

    def _write_memory_text(
        self,
        content: str,
        name: str,
        *,
        sources: list[MemorySource] | None = None,
        description: str | None = None,
        memory_id: str | None = None,
    ) -> WorkspaceMemoryMetadata:
        if not isinstance(content, str):
            raise ValueError("Text memory content must be a string")
        if len(content) > WORKSPACE_TEXT_MEMORY_MAX_CHARS:
            raise ValueError(
                f"Text memory exceeds {WORKSPACE_TEXT_MEMORY_MAX_CHARS} characters"
            )
        safe_name = sanitize_table_name(name)
        existing = self.get_memory_metadata(memory_id) if memory_id else None
        if memory_id and existing is None:
            raise FileNotFoundError(f"Memory not found: {memory_id}")
        if existing is not None and existing.kind != "text":
            raise ValueError(f"Memory is not text: {memory_id}")

        stable_id = existing.id if existing else f"memory-{uuid.uuid4().hex}"
        filename = existing.filename if existing else f"{safe_name}--{stable_id[7:19]}.md"
        encoded = content.encode("utf-8")
        now = datetime.now(timezone.utc)
        memory = WorkspaceMemoryMetadata(
            id=stable_id,
            name=safe_name,
            kind="text",
            filename=filename,
            media_type="text/markdown",
            created_at=existing.created_at if existing else now,
            updated_at=now,
            content_hash=hashlib.sha256(encoded).hexdigest(),
            file_size=len(encoded),
            description=description if description is not None else getattr(existing, "description", None),
            sources=list(sources) if sources is not None else list(getattr(existing, "sources", [])),
        )
        self._write_memory_file(filename, encoded)
        self._atomic_update_metadata(lambda metadata: metadata.add_memory(memory))
        return memory

    def read_memory_text(self, memory_ref: str) -> str:
        """Read a Markdown memory by stable ID or display name."""
        memory = self.get_memory_metadata(memory_ref)
        if memory is None:
            raise FileNotFoundError(f"Memory not found: {memory_ref}")
        if memory.kind != "text":
            raise ValueError(f"Memory is not text: {memory_ref}")
        return self._read_memory_file(memory.filename).decode("utf-8")

    def patch_memory_text(
        self,
        memory_ref: str,
        *,
        expected_content_hash: str,
        replacements: list[dict[str, Any]] | None = None,
        append_text: str | None = None,
    ) -> WorkspaceMemoryMetadata:
        """Patch text memory with optimistic concurrency and exact replacements."""
        with self._memory_lock:
            return self._patch_memory_text(
                memory_ref,
                expected_content_hash=expected_content_hash,
                replacements=replacements,
                append_text=append_text,
            )

    def _patch_memory_text(
        self,
        memory_ref: str,
        *,
        expected_content_hash: str,
        replacements: list[dict[str, Any]] | None = None,
        append_text: str | None = None,
    ) -> WorkspaceMemoryMetadata:
        memory = self.get_memory_metadata(memory_ref)
        if memory is None:
            raise FileNotFoundError(f"Memory not found: {memory_ref}")
        if memory.kind != "text":
            raise ValueError(f"Memory is not text: {memory_ref}")
        try:
            content = apply_text_patch(
                self.read_memory_text(memory.id),
                expected_content_hash=expected_content_hash,
                replacements=replacements,
                append_text=append_text,
                max_chars=WORKSPACE_TEXT_MEMORY_MAX_CHARS,
            )
        except TextEditConflictError as exc:
            raise ValueError("Memory changed while patching") from exc

        return self.write_memory_text(
            content,
            memory.name,
            sources=memory.sources,
            description=memory.description,
            memory_id=memory.id,
        )

    def rename_memory(self, memory_ref: str, name: str) -> WorkspaceMemoryMetadata:
        """Rename a memory without changing its stable identity or file."""
        memory = self.get_memory_metadata(memory_ref)
        if memory is None:
            raise FileNotFoundError(f"Memory not found: {memory_ref}")
        memory.name = sanitize_table_name(name)
        memory.updated_at = datetime.now(timezone.utc)
        self._atomic_update_metadata(lambda metadata: metadata.add_memory(memory))
        return memory

    def delete_memory(self, memory_ref: str) -> bool:
        """Delete a workspace memory and its physical artifact."""
        memory = self.get_memory_metadata(memory_ref)
        if memory is None:
            return False
        self._delete_memory_file(memory.filename)
        removed = [False]
        self._atomic_update_metadata(
            lambda metadata: removed.__setitem__(0, metadata.remove_memory(memory.id))
        )
        return removed[0]

    def migrate_legacy_memory(self) -> list[str]:
        """Move legacy memory into ordinary workspace files under ``memory/`` (design-docs/65).

        Nothing writes memory any more; the agent reads files. A text memory becomes
        ``memory/<name>.md`` with its description and sources as a front-matter header; a
        table memory becomes ``memory/<name>.parquet`` with ``memory/<name>.md`` beside it
        when it has a description or sources. Returns the new file names.
        """
        try:
            memories = self.list_memory()
        except Exception:
            return []
        moved: list[str] = []
        taken = set(self.get_metadata().files)
        for memory in memories:
            suffix = ".parquet" if memory.kind == "table" else ".md"
            stem = f"memory/{memory.name}"
            name, number = f"{stem}{suffix}", 2
            while name in taken or (suffix == ".parquet" and f"{name[:-len(suffix)]}.md" in taken):
                name, number = f"{stem}_{number}{suffix}", number + 1
            try:
                content = self._read_memory_file(memory.filename)
            except (OSError, ValueError, FileNotFoundError):
                continue
            header = [f"description: {json.dumps(memory.description, ensure_ascii=False)}"] if memory.description else []
            if memory.sources:
                header.append("sources:")
                header += [f"  - {json.dumps(source.name, ensure_ascii=False)} ({source.input_id})"
                           for source in memory.sources]
            if memory.kind == "table":
                self.save_workspace_file(content, name, memory.media_type, display_name=memory.name)
                if header:
                    note = name[:-len(".parquet")] + ".md"
                    self.save_workspace_file(
                        ("---\n" + "\n".join(header) + f"\n---\n\nNotes for {name}.\n").encode("utf-8"),
                        note, "text/markdown", display_name=f"{memory.name} notes")
                    taken.add(note)
            else:
                text = content.decode("utf-8", errors="replace")
                if header:
                    text = "---\n" + "\n".join(header) + "\n---\n\n" + text
                self.save_workspace_file(text.encode("utf-8"), name, "text/markdown", display_name=memory.name)
            taken.add(name)
            self.delete_memory(memory.id)
            moved.append(name)
        return moved

    def local_workspace_file(self, name: str) -> Path | None:
        """A local path to a workspace file for streaming reads, or None when it has none."""
        workspace_file = self.get_metadata().files.get(name)
        if workspace_file is None:
            return None
        try:
            path = self._confined_files.resolve(workspace_file.filename)
        except ValueError:
            return None
        return path if path.is_file() else None
    
    
    def delete_table(self, table_name: str) -> bool:
        """
        Delete a table by name (removes both file and metadata).
        
        Args:
            table_name: Name of the table to delete
            
        Returns:
            True if table was deleted, False if it didn't exist
        """
        metadata = self.get_metadata()
        table = metadata.get_table(table_name)
        
        if table is None:
            return False
        
        file_path = self.get_file_path(table.filename)
        if file_path.exists():
            file_path.unlink()
        
        removed = [False]

        def _remove(m: WorkspaceMetadata) -> None:
            removed[0] = m.remove_table(table_name)

        self._atomic_update_metadata(_remove)
        
        logger.info(f"Deleted table {table_name} from workspace {self._safe_id}")
        return removed[0]

    # ── Metadata helpers ─────────────────────────────────────────────

    def _atomic_update_metadata(
        self,
        updater: "Callable[[WorkspaceMetadata], None]",
    ) -> WorkspaceMetadata:
        """Atomically read → update → write workspace metadata.

        Uses :func:`update_metadata` which holds a **single** file lock
        across the entire read-modify-write cycle, preventing lost updates
        when multiple requests modify metadata concurrently.

        Subclasses (e.g. Azure Blob) should override this to provide
        their own concurrency control.
        """
        self._metadata_cache = update_metadata(self._path, updater)
        return self._metadata_cache

    def get_metadata(self) -> WorkspaceMetadata:
        if self._metadata_cache is not None:
            return self._metadata_cache
        self._metadata_cache = load_metadata(self._path)
        return self._metadata_cache
    
    def save_metadata(self, metadata: WorkspaceMetadata) -> None:
        save_metadata(self._path, metadata)
        self._metadata_cache = metadata

    def invalidate_metadata_cache(self) -> None:
        """Force the next get_metadata() to re-read from disk."""
        self._metadata_cache = None
    
    def add_table_metadata(self, table: TableMetadata) -> None:
        """Atomically add or update a table entry in workspace metadata."""
        self._atomic_update_metadata(lambda m: m.add_table(table))

    def get_table_metadata(self, table_name: str) -> Optional[TableMetadata]:
        """Look up table metadata, falling back to sanitized name."""
        ws_metadata = self.get_metadata()
        result = ws_metadata.get_table(table_name)
        if result is None:
            result = ws_metadata.get_table(sanitize_table_name(table_name))
        return result
    
    def list_tables(self) -> list[str]:
        metadata = self.get_metadata()
        return metadata.list_tables()
    
    def get_fresh_name(self, name: str) -> str:
        """
        Generate a unique table name that doesn't conflict with existing tables.
        
        Sanitizes the input name, then checks if it already exists in the workspace.
        If it does, appends an incrementing numeric suffix (_2, _3, ...) until
        a unique name is found.
        
        Args:
            name: Desired table name (will be sanitized)
            
        Returns:
            A sanitized, unique table name safe for use in write_parquet etc.
        """
        base = sanitize_table_name(name)
        existing = set(self.list_tables())
        
        if base not in existing:
            return base
        
        # Try incrementing suffixes
        counter = 2
        while f"{base}_{counter}" in existing:
            counter += 1
        return f"{base}_{counter}"
    
    def delete_tables_by_source_file(self, source_filename: str) -> list[str]:
        """Delete all tables whose source filename matches.

        Matches against both ``source_file`` (upload origin) and
        ``filename`` (physical file), so this works whether the table
        was stored as-is or converted to parquet.

        Atomically removes the metadata entries, then deletes the
        physical files.  Used when re-uploading a file so that sheets
        removed in the new version don't linger as orphans.

        Returns:
            Names of the deleted tables.
        """
        safe_filename = safe_data_filename(source_filename)
        deleted: list[str] = []
        files_to_delete: list[str] = []

        def _cleanup(metadata: WorkspaceMetadata) -> None:
            for name, table in list(metadata.tables.items()):
                if table.source_file == safe_filename or table.filename == safe_filename:
                    files_to_delete.append(table.filename)
                    metadata.remove_table(name)
                    deleted.append(name)

        self._atomic_update_metadata(_cleanup)

        for fname in set(files_to_delete):
            try:
                file_path = self.get_file_path(fname)
                if file_path.exists():
                    file_path.unlink()
            except Exception as e:
                logger.warning(f"Failed to delete file {fname}: {e}")
        if deleted:
            logger.info(
                f"Deleted {len(deleted)} table(s) for source file "
                f"{safe_filename}: {deleted}"
            )
        return deleted

    def cleanup(self) -> None:
        """ Remove the entire workspace directory. """
        if self._path.exists():
            shutil.rmtree(self._path)
            logger.info(f"Cleaned up workspace {self._safe_id}")
        self._metadata_cache = None

    def get_relative_data_file_path(self, table_name: str) -> str:
        """
        Get the filename for a table, suitable for use in generated code.

        Returns just the filename (e.g. "sales_data.parquet").  The sandbox
        ensures the script runs with the workspace as its working directory,
        so ``pd.read_parquet("sales_data.parquet")`` works directly.

        Args:
            table_name: Name of the table in the workspace

        Returns:
            Filename string that can be used in read_parquet() / read_csv() etc.

        Raises:
            FileNotFoundError: If the table doesn't exist
        """
        metadata = self.get_table_metadata(table_name)
        if metadata is None:
            raise FileNotFoundError(f"Table not found: {table_name}")
        return f"data/{metadata.filename}"

    def read_data_as_df(self, table_name: str) -> pd.DataFrame:
        """
        Read a table from the workspace as a pandas DataFrame.

        Automatically selects the appropriate reader based on the file's type
        (stored in metadata). Supports parquet, csv, excel, json, and txt.
        Falls back to sanitized table name if the original name is not found.

        Args:
            table_name: Name of the table in the workspace

        Returns:
            pandas DataFrame with the table data

        Raises:
            FileNotFoundError: If the table or file doesn't exist
            ValueError: If the file type is not supported for DataFrame reading
        """
        metadata = self.get_table_metadata(table_name)
        if metadata is None:
            raise FileNotFoundError(f"Table not found: {table_name}")

        file_path = self.get_file_path(metadata.filename)
        if not file_path.exists():
            raise FileNotFoundError(f"File not found: {file_path}")

        file_type = metadata.file_type

        if file_type == "parquet":
            return pd.read_parquet(file_path)
        elif file_type == "csv":
            return pd.read_csv(file_path)
        elif file_type == "excel":
            return pd.read_excel(file_path)
        elif file_type == "json":
            return pd.read_json(file_path)
        elif file_type == "txt":
            return pd.read_csv(file_path, sep="\t")
        else:
            raise ValueError(
                f"Unsupported file type '{file_type}' for table '{table_name}'. "
                f"Supported types: parquet, csv, excel, json, txt."
            )

    # ------------------------------------------------------------------
    # Parquet management
    # ------------------------------------------------------------------

    def upload_file(self, content: bytes, filename: str) -> None:
        self._confined_data.write(safe_data_filename(filename), content)

    def add_parquet_from_arrow(self, table: pa.Table, name: str) -> TableMetadata:
        buffer = io.BytesIO()
        pq.write_table(table, buffer, compression=DEFAULT_COMPRESSION)
        content = buffer.getvalue()
        saved = []

        def add(metadata):
            base = sanitize_table_name(name)
            candidate = base
            counter = 2
            while candidate in metadata.tables or self.file_exists(f"{candidate}.parquet"):
                candidate = f"{base}_{counter}"
                counter += 1
            now = datetime.now(timezone.utc)
            item = TableMetadata(
                name=candidate, filename=f"{candidate}.parquet", file_type="parquet",
                source_type="data_loader", created_at=now, last_synced=now,
                content_hash=compute_arrow_table_hash(table), file_size=len(content),
                row_count=table.num_rows, columns=get_arrow_column_info(table),
            )
            self.upload_file(content, item.filename)
            metadata.add_table(item)
            saved.append(item)

        self._atomic_update_metadata(add)
        return saved[0]

    def resolve_scratch_file(self, name: str) -> Path:
        parts = Path(name).parts
        if (not parts or Path(name).is_absolute() or "\\" in name
                or parts[0] == "data_operations"
                or any(part.startswith((".", "_")) for part in parts)):
            raise ValueError("Not a visible temporary file")
        path = self.confined_scratch.resolve(name)
        if not path.is_file():
            raise FileNotFoundError(name)
        return path

    def save_scratch_file(
        self, name: str, content: bytes, *, expected_content_hash: str | None = None,
        display_name: str | None = None,
    ) -> None:
        with WorkspaceLock(self.confined_internal.root):
            path = self.confined_scratch.resolve(name)
            if expected_content_hash is None:
                path.parent.mkdir(parents=True, exist_ok=True)
                try:
                    with path.open("xb") as output:
                        output.write(content)
                except FileExistsError as exc:
                    raise ValueError(f"scratch/{name} already exists; revise it with edit_file") from exc
            else:
                path = self.resolve_scratch_file(name)
                with path.open("rb") as source:
                    current_hash = hashlib.file_digest(source, "sha256").hexdigest()
                if current_hash != expected_content_hash:
                    raise TextEditConflictError("Scratch file changed; read it again before editing")
                display_name = display_name or self.get_scratch_display_name(name)
                temporary = self.confined_scratch.resolve(f".edit-{uuid.uuid4().hex}")
                try:
                    with temporary.open("xb") as output:
                        output.write(content)
                    temporary.replace(path)
                finally:
                    temporary.unlink(missing_ok=True)
            if display_name is not None:
                self.set_scratch_display_name(name, display_name)

    def set_scratch_display_name(self, name: str, display_name: str) -> None:
        path = self.resolve_scratch_file(name)
        stat = path.stat()
        key = hashlib.sha256(name.encode("utf-8")).hexdigest()
        self.confined_internal.write(f"display_names/{key}.json", json.dumps({
            "display_name": display_name,
            "mtime_ns": stat.st_mtime_ns,
            "file_size": stat.st_size,
        }, ensure_ascii=False).encode("utf-8"))

    def get_scratch_display_name(self, name: str) -> str | None:
        try:
            stat = self.resolve_scratch_file(name).stat()
            key = hashlib.sha256(name.encode("utf-8")).hexdigest()
            metadata = json.loads(self.confined_internal.read_text(f"display_names/{key}.json"))
            if not isinstance(metadata, dict):
                return None
            display_name = metadata.get("display_name")
            if (metadata.get("mtime_ns") == stat.st_mtime_ns
                    and metadata.get("file_size") == stat.st_size
                    and isinstance(display_name, str) and display_name.strip()
                    and len(display_name) <= 80
                    and not any(ord(character) < 32 or ord(character) == 127 for character in display_name)):
                return display_name
        except (OSError, ValueError):
            pass
        return None

    def list_scratch_files(self) -> list[str]:
        names = []
        for path in self.confined_scratch.rglob("*"):
            name = path.relative_to(self.confined_scratch.root).as_posix()
            try:
                self.resolve_scratch_file(name)
            except (ValueError, OSError):
                continue
            names.append(f"scratch/{name}")
        return sorted(names)

    def save_agent_data(
        self, df: pd.DataFrame, table_name: str, *, input_sources: list[dict],
        expected_content_hash: str | None = None, display_name: str | None = None,
        acquisition: dict[str, str] | None = None,
    ) -> TableMetadata:
        if acquisition is not None:
            if (not isinstance(acquisition, dict)
                    or set(acquisition) - {"source", "scope", "query", "limitations"}
                    or any(not isinstance(acquisition.get(key), str) or not acquisition[key].strip()
                           for key in ("source", "scope"))
                    or any(not isinstance(value, str) or not value.strip() or len(value) > 8000
                           for value in acquisition.values())):
                raise ValueError("acquisition requires non-empty source and scope; optional query and limitations must be text under 8000 characters")
            if not input_sources or any(source.get("kind") != "file" for source in input_sources):
                raise ValueError("Acquired data must declare the actual acquired file inputs: save what was fetched "
                                 "under scratch/ (run_terminal: curl -o scratch/name.json URL), read it in code, and "
                                 "list it in input_sources as {kind: file, id: scratch/name.json}. If you wrote the "
                                 "values yourself rather than reading them from fetched files, leave out acquisition")
        safe_name = sanitize_table_name(table_name)
        if not table_name or safe_name != table_name:
            raise ValueError("table_name must be a valid workspace table identifier")
        if not isinstance(df, pd.DataFrame) or not len(df.columns):
            raise ValueError("Data must be a DataFrame with at least one column")
        if not df.columns.is_unique or any(not isinstance(column, str) or not column for column in df.columns):
            raise ValueError("Data columns must have unique non-empty string names")
        buffer = io.BytesIO()
        arrow_table = pa.Table.from_pandas(sanitize_dataframe_for_arrow(df), preserve_index=False)
        pq.write_table(arrow_table, buffer, compression=DEFAULT_COMPRESSION)
        content = buffer.getvalue()
        if len(content) > 128 * 1024 * 1024:
            raise ValueError("Data outputs must be under 128 MB")
        now = datetime.now(timezone.utc)
        filename = f"{safe_name}-{uuid.uuid4().hex}.parquet"
        result = TableMetadata(
            name=safe_name, source_type="data_loader", filename=filename, file_type="parquet",
            created_at=now, last_synced=now, content_hash=compute_dataframe_hash(df),
            file_size=len(content), row_count=len(df), columns=get_arrow_column_info(arrow_table),
            original_name=display_name or safe_name, origin="agent",
            role="source" if acquisition is not None or not input_sources else "derived",
            edit_policy="agent_editable", input_sources=input_sources,
            import_options={"acquisition": {**acquisition, "acquired_at": now.isoformat()}} if acquisition is not None else None,
        )

        def commit(metadata: WorkspaceMetadata) -> None:
            existing = metadata.get_table(safe_name)
            if expected_content_hash is None:
                if existing is not None:
                    raise ValueError("Table already exists; use update_data")
            else:
                if existing is None:
                    raise ValueError("Table does not exist")
                if existing.origin != "agent" or existing.edit_policy != "agent_editable":
                    raise ValueError("This table is protected; create a derived copy instead")
                if existing.content_hash != expected_content_hash:
                    raise TextEditConflictError("Table changed; read it again before updating")
                result.created_at = existing.created_at
                result.original_name = display_name or existing.original_name
            if len(input_sources) == 1 and input_sources[0].get("kind") == "data":
                source = input_sources[0]
                parent = metadata.get_table(source.get("table_name", ""))
                if (parent is not None and not parent.stale and parent.content_hash
                        and parent.content_hash == source.get("content_hash")
                        and len(parent.input_sources or []) <= 1):
                    origin = parent.imported_from or (parent.import_options or {}).get("data_operation")
                    if isinstance(origin, dict) and origin.get("lineage_verified") is not False and all(
                        isinstance(origin.get(key), str) and origin[key].strip()
                        for key in ("source_id", "table_key")
                    ):
                        result.imported_from = {key: origin[key] for key in ("source_id", "table_key")}
            self.upload_file(content, filename)
            metadata.add_table(result)
            changed = {safe_name}
            while True:
                dependents = {name for name, table in metadata.tables.items()
                              if name not in changed and any(
                                  source.get("kind") == "data" and source.get("table_name") in changed
                                  for source in table.input_sources or [])}
                if not dependents:
                    break
                for name in dependents:
                    metadata.tables[name].stale = True
                changed.update(dependents)

        self._atomic_update_metadata(commit)
        return result

    def write_parquet_from_arrow(
        self,
        table: pa.Table,
        table_name: str,
        compression: str = DEFAULT_COMPRESSION,
        source_info: Optional[dict[str, Any]] = None,
    ) -> TableMetadata:
        """
        Write a PyArrow Table directly to parquet.

        This is the preferred path because it avoids pandas conversion.
        """
        safe_name = sanitize_table_name(table_name)
        filename = f"{safe_name}.parquet"

        # Overwrite existing file if present
        metadata = self.get_metadata()
        if safe_name in metadata.tables:
            old_file = self.get_file_path(metadata.tables[safe_name].filename)
            if old_file.exists():
                old_file.unlink()

        file_path = self.get_file_path(filename)
        pq.write_table(table, file_path, compression=compression)

        now = datetime.now(timezone.utc)
        table_metadata = TableMetadata(
            name=safe_name,
            source_type="data_loader",
            filename=filename,
            file_type="parquet",
            created_at=now,
            content_hash=compute_arrow_table_hash(table),
            file_size=file_path.stat().st_size,
            row_count=table.num_rows,
            columns=get_arrow_column_info(table),
            last_synced=now,
        )

        if source_info:
            table_metadata.loader_type = source_info.get('loader_type')
            table_metadata.loader_params = source_info.get('loader_params')
            table_metadata.source_table = source_info.get('source_table')
            table_metadata.source_query = source_info.get('source_query')
            table_metadata.import_options = source_info.get('import_options')

        self.add_table_metadata(table_metadata)
        logger.info(
            f"Wrote parquet {filename}: {table.num_rows} rows, "
            f"{table.num_columns} cols ({table_metadata.file_size} bytes) [Arrow]"
        )

        return table_metadata

    def write_parquet(
        self,
        df: pd.DataFrame,
        table_name: str,
        compression: str = DEFAULT_COMPRESSION,
        source_info: Optional[dict[str, Any]] = None,
    ) -> TableMetadata:
        """Write a pandas DataFrame to parquet."""
        safe_name = sanitize_table_name(table_name)
        filename = f"{safe_name}.parquet"

        metadata = self.get_metadata()
        if safe_name in metadata.tables:
            old_file = self.get_file_path(metadata.tables[safe_name].filename)
            if old_file.exists():
                old_file.unlink()

        file_path = self.get_file_path(filename)
        # Sanitize DataFrame to handle mixed types in object columns
        sanitized_df = sanitize_dataframe_for_arrow(df)
        arrow_table = pa.Table.from_pandas(sanitized_df)
        pq.write_table(arrow_table, file_path, compression=compression)

        now = datetime.now(timezone.utc)
        table_metadata = TableMetadata(
            name=safe_name,
            source_type="data_loader",
            filename=filename,
            file_type="parquet",
            created_at=now,
            content_hash=compute_dataframe_hash(df),
            file_size=file_path.stat().st_size,
            row_count=len(df),
            columns=written_column_info(arrow_table, df),
            last_synced=now,
        )

        if source_info:
            table_metadata.loader_type = source_info.get('loader_type')
            table_metadata.loader_params = source_info.get('loader_params')
            table_metadata.source_table = source_info.get('source_table')
            table_metadata.source_query = source_info.get('source_query')
            table_metadata.import_options = source_info.get('import_options')

        self.add_table_metadata(table_metadata)
        logger.info(
            f"Wrote parquet {filename}: {len(df)} rows, "
            f"{len(df.columns)} cols ({table_metadata.file_size} bytes)"
        )

        return table_metadata

    def get_parquet_schema(self, table_name: str) -> dict:
        """Get schema information for a parquet table without reading all data."""
        meta = self.get_table_metadata(table_name)
        if meta is None:
            raise FileNotFoundError(f"Table not found: {table_name}")
        if meta.file_type != "parquet":
            raise ValueError(f"Table {table_name} is not a parquet file")
        path = self.get_file_path(meta.filename)
        if not path.exists():
            raise FileNotFoundError(f"Parquet file not found: {path}")

        pf = pq.ParquetFile(path)
        schema = pf.schema_arrow
        return {
            "table_name": table_name,
            "filename": meta.filename,
            "num_rows": pf.metadata.num_rows,
            "num_columns": len(schema),
            "columns": [
                {"name": f.name, "type": str(f.type), "nullable": f.nullable}
                for f in schema
            ],
            "created_at": meta.created_at.isoformat(),
            "last_synced": meta.last_synced.isoformat() if meta.last_synced else None,
        }

    def get_parquet_path(self, table_name: str) -> Path:
        """Return the resolved filesystem path of the parquet file for *table_name*."""
        meta = self.get_table_metadata(table_name)
        if meta is None:
            raise FileNotFoundError(f"Table not found: {table_name}")
        if meta.file_type != "parquet":
            raise ValueError(f"Table {table_name} is not a parquet file")
        path = self.get_file_path(meta.filename)
        if not path.exists():
            raise FileNotFoundError(f"Parquet file not found: {path}")
        return path.resolve()

    def local_parquet_file(self, table_name: str) -> Path:
        """A local filesystem path to *table_name*'s parquet file, for DuckDB to read."""
        return self.get_parquet_path(table_name)

    def column_app_types(self, table_name: str) -> dict[str, str]:
        """Each column's App Type label, read from the parquet file's schema: the data as stored, whatever wrote it
        and whenever (labels saved in the metadata can be stale). Empty for non-parquet tables or an unreadable file."""
        meta = self.get_table_metadata(table_name)
        if meta is None or meta.file_type != "parquet":
            return {}
        try:
            schema = pq.read_schema(self.local_parquet_file(table_name))
        except Exception as exc:
            logger.warning("Could not read the parquet schema of %s", table_name, exc_info=exc)
            return {}
        return {field.name: arrow_app_type(field.type) for field in schema}

    def run_parquet_sql(self, table_name: str, sql: str) -> pd.DataFrame:
        """
        Run a DuckDB SQL query against a parquet table.

        The *sql* string must contain a ``{parquet}`` placeholder which will
        be replaced with ``read_parquet('<path>')``.
        Example:  ``SELECT * FROM {parquet} AS t LIMIT 10``

        This gives efficient column-pruned / row-group-skipped reads on
        large parquet files without loading the full table into memory.
        """
        if "{parquet}" not in sql:
            raise ValueError("SQL must contain {parquet} placeholder")
        return run_sql_over_parquet_file(self.get_parquet_path(table_name), sql)

    def refresh_parquet_from_arrow(
        self,
        table_name: str,
        table: pa.Table,
        compression: str = DEFAULT_COMPRESSION,
    ) -> tuple[TableMetadata, bool]:
        """
        Refresh a parquet table with new Arrow data.

        Returns ``(new_metadata, data_changed)``.
        """
        old_meta = self.get_table_metadata(table_name)
        if old_meta is None:
            raise FileNotFoundError(f"Table not found: {table_name}")

        new_hash = compute_arrow_table_hash(table)
        if old_meta.content_hash == new_hash:
            old_meta.last_synced = datetime.now(timezone.utc)
            self.add_table_metadata(old_meta)
            logger.info(f"Table {table_name} unchanged (hash: {new_hash[:8]}…)")
            return old_meta, False

        source_info = {
            'loader_type': old_meta.loader_type,
            'loader_params': old_meta.loader_params,
            'source_table': old_meta.source_table,
            'source_query': old_meta.source_query,
            'import_options': old_meta.import_options,
        }
        new_meta = self.write_parquet_from_arrow(
            table=table,
            table_name=table_name,
            compression=compression,
            source_info=source_info,
        )
        logger.info(f"Refreshed {table_name}: {old_meta.row_count} → {new_meta.row_count} rows")
        return new_meta, True

    def refresh_parquet(
        self,
        table_name: str,
        df: pd.DataFrame,
        compression: str = DEFAULT_COMPRESSION,
    ) -> tuple[TableMetadata, bool]:
        """Refresh a parquet table with new DataFrame data."""
        return self.refresh_parquet_from_arrow(
            table_name, pa.Table.from_pandas(df), compression
        )

    @contextmanager
    def local_dir(self):
        """Context manager yielding a local directory containing workspace files.

        For local workspaces this simply yields ``self._path``.
        Subclasses (e.g. Azure Blob) override this to download files to a
        temporary directory that is cleaned up on exit.

        Usage::

            with workspace.local_dir() as wd:
                subprocess.run(["python", "script.py"], cwd=wd)
        """
        yield self._path

    def save_workspace_snapshot(self, dst: Path) -> None:
        """Copy all workspace files (including metadata) to *dst* directory.

        Used by session save / export to capture the full workspace state.
        """
        if self._path.exists() and any(self._path.iterdir()):
            dst.mkdir(parents=True, exist_ok=True)
            shutil.copytree(self._path, dst, dirs_exist_ok=True)

    def restore_workspace_snapshot(self, src: Path) -> None:
        """Replace all workspace files with the contents of *src* directory.

        Used by session load / import to restore a previously saved workspace.
        """
        if self._path.exists():
            shutil.rmtree(self._path)
        self._path.mkdir(parents=True, exist_ok=True)
        if src.exists():
            shutil.copytree(src, self._path, dirs_exist_ok=True)
        # The metadata on disk was replaced (as AzureBlobWorkspace does).
        self._metadata_cache = None

    # ------------------------------------------------------------------
    # Export / Import
    # ------------------------------------------------------------------

    def export_session_zip(self, state: dict) -> io.BytesIO:
        """Export ``state`` + the workspace's shareable files as a zip.

        Files are filtered by :func:`~data_formulator.datalake.session_archive.is_shared_workspace_file`
        (design-docs/71); callers sharing a saved state clean it with ``build_session_archive``.
        """
        from data_formulator.datalake.session_archive import is_shared_workspace_file

        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("state.json", json.dumps(state, default=str, ensure_ascii=False))
            with tempfile.TemporaryDirectory(prefix="df_session_export_") as tmp_dir:
                ws_snap = Path(tmp_dir) / "workspace"
                self.save_workspace_snapshot(ws_snap)
                if ws_snap.exists():
                    for ws_file in sorted(ws_snap.rglob("*")):
                        relative = PurePosixPath(*ws_file.relative_to(ws_snap).parts)
                        if ws_file.is_file() and is_shared_workspace_file(relative, ws_file):
                            zf.write(ws_file, f"workspace/{relative}")
        buf.seek(0)
        return buf

    def import_session_zip(self, zip_data: io.BytesIO) -> dict:
        """Import a zip.  Restores workspace, returns state dict.

        Raises ``ValueError`` on invalid zip / missing state.json.
        """
        with zipfile.ZipFile(zip_data, "r") as zf:
            if "state.json" not in zf.namelist():
                raise ValueError("Invalid session file: missing state.json")
            entries = zf.infolist()
            if (len(entries) > MAX_SESSION_ARCHIVE_ENTRIES
                    or sum(entry.file_size for entry in entries) > MAX_SESSION_ARCHIVE_BYTES):
                raise ValueError("Session file is too large to import")

            state = json.loads(zf.read("state.json"))

            workspace_entries = [
                n for n in zf.namelist()
                if n.startswith("workspace/") and not n.endswith("/")
            ]
            if workspace_entries:
                with tempfile.TemporaryDirectory(prefix="df_session_import_") as tmp_dir:
                    ws_tmp = Path(tmp_dir) / "workspace"
                    ws_tmp.mkdir(parents=True, exist_ok=True)
                    for entry in workspace_entries:
                        rel = entry[len("workspace/"):]
                        if not rel:
                            continue
                        # Keep each component's name when it is already a safe
                        # file name — workspace files may contain spaces, and
                        # renaming them would orphan their metadata entries —
                        # and sanitize anything else. Together with the
                        # containment check below this guards against zip-slip.
                        parts = [_session_archive_segment(p) for p in rel.split("/")]
                        parts = [p for p in parts if p]
                        if not parts or _is_internal_archive_path(parts):
                            continue
                        dest = ws_tmp.joinpath(*parts)
                        if not dest.resolve().is_relative_to(ws_tmp.resolve()):
                            continue
                        dest.parent.mkdir(parents=True, exist_ok=True)
                        dest.write_bytes(zf.read(entry))
                    self.restore_workspace_snapshot(ws_tmp)

        return state

    def __repr__(self) -> str:
        return f"Workspace(identity_id={self._identity_id!r}, path={self._path!r})"


class WorkspaceWithTempData:
    """
    A Workspace wrapper with an in-memory metadata overlay for temporary tables.

    Delegates **all** attribute and method access to the wrapped workspace
    via ``__getattr__``, ensuring the correct backend-specific implementations
    (e.g. ``AzureBlobWorkspace.read_data_as_df``, ``local_dir``, etc.) are
    always used.

    Does **not** inherit from :class:`Workspace` — this is intentional so
    that Python's MRO cannot short-circuit to base-class implementations
    and skip subclass overrides on the wrapped workspace.

    Used as a context manager:

    .. code-block:: python

        with WorkspaceWithTempData(workspace, temp_data) as ws:
            ws.read_data_as_df("my_temp_table")  # works

    On enter:
      - Writes each temp table into the workspace via the workspace's own
        ``write_parquet`` method (works for local *and* blob backends).
      - Overrides ``get_table_metadata`` / ``list_tables`` to resolve temp
        tables from a fast in-memory dict, without touching ``workspace.yaml``.

    On exit:
      - Deletes the temp parquet files via the workspace's own
        ``delete_table`` / file deletion methods.

    The original ``Workspace`` is never mutated (metadata is overlaid).
    Nesting is supported: inner overlays delegate to outer overlays.
    """

    def __init__(self, workspace: Workspace, temp_data: Optional[list[dict[str, Any]]] = None):
        # Do NOT call Workspace.__init__ — we delegate everything to _base.
        # We also do NOT copy __dict__; instead __getattr__ proxies to _base.
        object.__setattr__(self, '_base', workspace)
        object.__setattr__(self, '_temp_data', temp_data if temp_data else None)
        object.__setattr__(self, '_temp_table_names', [])
        object.__setattr__(self, '_overlay', {})

    # ---- proxy everything else to the real workspace -----------------------

    def __getattr__(self, name: str) -> Any:
        """Delegate attribute access to the wrapped workspace."""
        return getattr(self._base, name)

    # ---- metadata overrides ------------------------------------------------

    def get_table_metadata(self, table_name: str) -> Optional[TableMetadata]:
        result = self._overlay.get(table_name)
        if result is None:
            result = self._overlay.get(sanitize_table_name(table_name))
        if result is not None:
            return result
        return self._base.get_table_metadata(table_name)

    def list_tables(self) -> list[str]:
        names = self._base.list_tables()
        for name in self._overlay:
            if name not in names:
                names.append(name)
        return names

    def read_data_as_df(self, table_name: str) -> pd.DataFrame:
        """Read a table — temp overlay first, then delegate to base."""
        safe = sanitize_table_name(table_name)
        if table_name in self._overlay or safe in self._overlay:
            # Temp table was written via base workspace; delegate read to it
            return self._base.read_data_as_df(safe)
        return self._base.read_data_as_df(table_name)

    # ---- context manager ---------------------------------------------------

    def __enter__(self) -> "WorkspaceWithTempData":
        if not self._temp_data:
            logger.debug("[WorkspaceWithTempData] no temp data to mount")
            return self

        logger.debug(f"[WorkspaceWithTempData] mounting {len(self._temp_data)} temp table(s)")
        for item in self._temp_data:
            base_name = item.get("name", "table")
            safe_name = sanitize_table_name(base_name)

            rows = item.get("rows", [])
            df = pd.DataFrame(rows) if rows else pd.DataFrame()

            # Write through the base workspace (handles local *and* blob)
            self._base.write_parquet(df, safe_name)

            # Build an overlay entry so get_table_metadata resolves without
            # touching the real workspace.yaml.
            meta = self._base.get_table_metadata(safe_name)
            if meta is not None:
                self._overlay[safe_name] = meta

            self._temp_table_names.append(safe_name)
            logger.debug(
                f"[WorkspaceWithTempData] mounted temp table '{base_name}' -> '{safe_name}' "
                f"({len(df)} rows, file={safe_name}.parquet)"
            )

        # Debug: list all files in workspace after mounting
        try:
            ws_path = self._base._path
            ws_files = [f for f in os.listdir(ws_path) if not f.startswith('.')]
            logger.debug(f"[WorkspaceWithTempData] workspace files after mount: {ws_files}")
        except Exception as e:
            logger.debug(f"[WorkspaceWithTempData] could not list workspace files: {e}")

        return self

    def __exit__(self, exc_type: Any, exc_val: Any, exc_tb: Any) -> None:
        logger.debug(f"[WorkspaceWithTempData] cleaning up {len(self._temp_table_names)} temp table(s): {self._temp_table_names}")
        for name in self._temp_table_names:
            try:
                self._base.delete_table(name)
            except Exception as e:
                logger.warning(f"Failed to remove temp table {name}: {e}")

        self._temp_table_names.clear()
        self._overlay.clear()