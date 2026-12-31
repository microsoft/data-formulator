# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""Local sandbox -- executes Python code in a persistent warm subprocess.

The script runs with the workspace directory as its working directory
so user scripts access files via e.g. ``pd.read_csv("sample.csv")``.
"""

import atexit
from contextvars import ContextVar
import logging
import os
import signal
import sys
import threading
import time
import traceback
import warnings
from multiprocessing import Pipe, Process
from sys import addaudithook

import pandas as pd

from .base import Sandbox

logger = logging.getLogger(__name__)
execution_cancellation = ContextVar("sandbox_execution_cancellation", default=None)


def _error_message(err: BaseException, code: str) -> str:
    """The error code raised, for the model. One without a message (a bare ``assert``) names the line that raised
    it in ``code``; frames are walked without reading files, which the worker's audit hooks may forbid."""
    text = str(err)
    if not text.strip():
        lines = code.splitlines()
        lineno = next((line for frame, line in reversed(list(traceback.walk_tb(err.__traceback__)))
                       if frame.f_code.co_filename == "<string>"), None)
        if lineno and 0 < lineno <= len(lines):
            text = f"raised at line {lineno}: {lines[lineno - 1].strip()[:300]}"
    return f"Error: {type(err).__name__} - {text}"


# ---------------------------------------------------------------------------
# Persistent warm worker
# ---------------------------------------------------------------------------

def _warm_worker_loop(conn, allow_network=False, announce_ready=False):
    """Long-lived child process that pre-imports heavy libraries then
    waits for code to execute.

    ``allow_network`` relaxes only the audit hooks' network blocks; it is set
    for OS-confined workers whose sandbox already denies loopback and local
    sockets (see :mod:`.confinement`). ``announce_ready`` sends a
    ``{"status": "ready"}`` handshake once the worker can accept code.

    Protocol (over *conn*):
        Host -> worker:  (code, allowed_objects, workspace_path)           — fresh namespace
                     or  (code, allowed_objects, workspace_path, True)     — persistent namespace
                     or  "__clear_ns__"                                    — reset persistent namespace
                     or  None                                              — terminate
        Worker -> host:   {"status": "ok", "allowed_objects": {...}}
                      or {"status": "error", "error_message": "..."}
    """
    warnings.filterwarnings("ignore")

    # Scrub sensitive environment variables before accepting any code.
    # Legitimate sandbox code (pandas/numpy transforms) never needs these.
    # The prefixes cover ambient cloud identities: App Service / Container Apps
    # managed identity (IDENTITY_*, MSI_*) and Azure/AWS/GCP SDK settings.
    _SENSITIVE_PATTERNS = ("KEY", "SECRET", "TOKEN", "PASSWORD", "CREDENTIAL", "CONNECTION_STRING")
    _SENSITIVE_PREFIXES = ("IDENTITY_", "MSI_", "AZURE_", "AWS_", "GOOGLE_", "GCP_", "ARM_")
    for _key in list(os.environ):
        _upper = _key.upper()
        if any(p in _upper for p in _SENSITIVE_PATTERNS) or _upper.startswith(_SENSITIVE_PREFIXES):
            del os.environ[_key]

    # Mutable containers the audit hook reads: the workspace directory code may
    # read, and its scratch/ folder, the one place code may write
    # (design-docs/73). Set before each exec(), cleared after. When None, only
    # library/runtime reads (and the worker's own temp folder) are permitted.
    _allowed_workspace = [None]
    _allowed_scratch = [None]

    # Build a set of directories that should always be readable
    # (Python stdlib, site-packages, etc.) so that library imports
    # (e.g. pyarrow.parquet) are not blocked during code execution.
    import site as _site, sys as _sys, sysconfig as _sysconfig
    _allowed_lib_prefixes = set()
    for _p in (
        *_site.getsitepackages(),
        _site.getusersitepackages(),
        _sysconfig.get_path("stdlib"),
        _sysconfig.get_path("purelib"),
        _sysconfig.get_path("platlib"),
        getattr(_sys, "_MEIPASS", None),
        # Import directories handed over by the server (e.g. App Service's Oryx virtualenv).
        *os.environ.get("PYTHONPATH", "").split(os.pathsep),
        # The system time zone database, which pandas, dateutil and zoneinfo read for tz-aware data.
        "/usr/share/zoneinfo", "/usr/lib/zoneinfo", "/private/var/db/timezone",
    ):
        if _p:
            _rp = os.path.realpath(_p)
            if not _rp.endswith(os.sep):
                _rp += os.sep
            _allowed_lib_prefixes.add(_rp)
    _allowed_lib_prefixes = tuple(_allowed_lib_prefixes)  # tuple for fast startswith()

    # PyInstaller serves bundled pure-Python modules from the app executable itself.
    _allowed_runtime_files = frozenset({os.path.realpath(_sys.executable)})

    # A temp folder of the worker's own, for libraries that write temporary
    # files (tempfile, caches). Inside an OS-confined worker it lies in the
    # worker's private write directory, which the host removes on exit.
    import tempfile as _tempfile
    try:
        _private_tmp = os.path.realpath(_tempfile.mkdtemp(prefix="df-py-"))
        _tempfile.tempdir = _private_tmp
        os.environ["TMPDIR"] = _private_tmp
        _private_tmp += os.sep
    except OSError:
        _private_tmp = None

    def _writable(resolved):
        return ((_allowed_scratch[0] is not None and resolved.startswith(_allowed_scratch[0]))
                or (_private_tmp is not None and resolved.startswith(_private_tmp)))

    # Pre-import heavy libraries BEFORE audit hooks so that libraries
    # needing ctypes/dlopen (e.g., scipy/sklearn -> BLAS) can load freely.
    # These stay in sys.modules for the lifetime of the worker.
    try:
        import numpy  # noqa: F401
        import pandas  # noqa: F401
        import duckdb  # noqa: F401
    except ImportError:
        pass
    try:
        # pandas defers these until read_parquet() is actually called, which
        # would otherwise import them while the audit hook is active.
        import pyarrow  # noqa: F401
        import pyarrow.parquet  # noqa: F401
        import pyarrow.dataset  # noqa: F401
    except ImportError:
        pass
    try:
        import scipy  # noqa: F401
        from sklearn import (  # noqa: F401
            linear_model, cluster, tree, ensemble,
            svm, neighbors, decomposition, preprocessing,
        )
    except ImportError:
        pass

    # Cached imports skip the import audit event. Older CPython versions also
    # emit no audit event from the native fork_exec entry point itself.
    def _forbid_process_creation(*args, **kwargs):
        raise OSError("process creation forbidden in sandbox")

    for _module_name, _attribute in (
        ("_posixsubprocess", "fork_exec"),
        ("subprocess", "_fork_exec"),
    ):
        _module = _sys.modules.get(_module_name)
        if _module is not None and hasattr(_module, _attribute):
            setattr(_module, _attribute, _forbid_process_creation)

    _write_open_flags = (
        os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND
        | (getattr(os, "O_TMPFILE", 0) & ~getattr(os, "O_DIRECTORY", 0))
    )

    # Install audit hooks once -- they persist for the process lifetime.
    def block_mischief(event, arg):
        if type(event) != str:
            raise RuntimeError("bad audit event")
        if event == "open":
            path, mode, flags = arg
            # os.open() supplies mode=None; the flags must be checked even
            # when a string mode is present.
            writing = (type(flags) is not int or flags & _write_open_flags
                       or (mode is not None and (type(mode) is not str or mode not in ("r", "rb"))))
            if type(flags) is not int or (mode is not None and type(mode) is not str):
                raise OSError("file write forbidden")
            if not isinstance(path, (str, bytes)):
                raise OSError("file write forbidden" if writing else "file read via an unverified descriptor forbidden")
            path = os.fsdecode(path)
            # The audit event omits dir_fd. A relative low-level open could
            # refer to a different directory than the worker's cwd.
            if mode is None and not os.path.isabs(path):
                raise OSError("file read requires an absolute path for low-level opens")
            resolved = os.path.realpath(path)
            if writing:
                if not _writable(resolved):
                    raise OSError(f"file write forbidden: {path} (code writes only to scratch/; save outputs "
                                  "with create_data or create_file)")
            elif (not (_allowed_workspace[0] is not None
                       and resolved.startswith(_allowed_workspace[0]))
                    and not resolved.startswith(_allowed_lib_prefixes)
                    and resolved not in _allowed_runtime_files):
                raise OSError(f"file read outside workspace forbidden: {path}")
        # Renames and removals stay inside the writable folders (os.replace audits as os.rename).
        if event in ("os.remove", "os.rmdir", "os.rename"):
            paths, dir_fds = (arg[:2], arg[2:]) if event == "os.rename" else (arg[:1], arg[1:])
            # dir_fd is None or AT_FDCWD (negative) unless code passed a real descriptor.
            if (all(fd is None or (type(fd) is int and fd < 0) for fd in dir_fds)
                    and all(isinstance(p, (str, bytes)) and _writable(os.path.realpath(os.fsdecode(p)))
                            for p in paths)):
                return
        # Block dangerous filesystem / process operations
        _blocked_prefixes = ("subprocess", "_posixsubprocess", "shutil", "winreg", "webbrowser")
        if event.split(".")[0] in _blocked_prefixes:
            raise IOError("potentially dangerous, filesystem-accessing functions forbidden")
        # Block dangerous os operations (process execution, signals,
        # environment manipulation).  We intentionally do NOT add "os"
        # to _blocked_prefixes because libraries like pandas/numpy rely
        # on safe os.* audit events (os.listdir, os.scandir, os.stat)
        # that share the same prefix.
        _blocked_os_events = frozenset({
            "os.system", "os.exec", "os.spawn", "os.fork",
            "os.kill", "os.killpg", "os.startfile",
            "os.putenv", "os.unsetenv",
            # Destructive filesystem changes (writes are already denied at open).
            "os.remove", "os.rmdir", "os.rename", "os.symlink", "os.link",
            "os.truncate", "os.chmod", "os.chown", "os.chflags",
            "os.setxattr", "os.removexattr",
        })
        if (event in _blocked_os_events
                or event.startswith(("os.exec", "os.spawn", "os.posix_spawn", "os.fork"))):
            raise IOError("dangerous os operation forbidden in sandbox")
        if event == "_winapi.CreateProcess":
            raise IOError("process creation forbidden in sandbox")
        # Block network access — code should only transform data, not
        # make outbound connections (prevents data exfiltration). An OS-confined
        # worker may reach the internet; its sandbox denies loopback and sockets.
        if not allow_network and event in ("socket.connect", "socket.bind", "socket.sendto",
                                           "socket.sendmsg", "socket.getaddrinfo"):
            raise IOError("network access forbidden in sandbox")
        # Block ctypes / dynamic library loading (could bypass audit hooks)
        if event in ("ctypes.dlopen", "ctypes.dlsym", "ctypes.set_errno"):
            raise IOError("ctypes access forbidden in sandbox")
        # Block import of dangerous modules (allow re-import of ctypes
        # since scipy/sklearn pre-loaded it for BLAS access).
        if event == "import" and type(arg[0]) == str:
            _blocked_modules = (
                "subprocess", "_posixsubprocess", "shutil", "ctypes",
                "multiprocessing", "signal", "resource",
            )
            if not allow_network:
                _blocked_modules += ("socket", "http", "urllib", "requests")
            mod_name = arg[0].split(".")[0]
            if mod_name in _blocked_modules:
                if mod_name == "ctypes" and "ctypes" in _sys.modules:
                    pass
                else:
                    raise ImportError(f"import of '{mod_name}' is forbidden in sandbox")

    addaudithook(block_mischief)
    del block_mischief

    # Persistent namespace for SandboxSession (None when not active).
    _persistent_ns = None

    if announce_ready:
        conn.send({"status": "ready"})

    while True:
        try:
            msg = conn.recv()
        except (EOFError, OSError):
            break

        if msg is None:
            break

        # "__clear_ns__" resets the persistent namespace.
        if msg == "__clear_ns__":
            _persistent_ns = None
            conn.send({"status": "ok"})
            continue

        # Unpack: 3-tuple (legacy) or 4-tuple (with persist flag).
        if len(msg) == 4:
            code, allowed_objects, workspace_path, persist = msg
        else:
            code, allowed_objects, workspace_path = msg
            persist = False

        # Resolve the workspace path once so the audit hook can compare
        # against a canonical absolute prefix (with trailing separator).
        if workspace_path:
            _ws = os.path.realpath(workspace_path)
            if not _ws.endswith(os.sep):
                _ws += os.sep
            _allowed_workspace[0] = _ws
            _allowed_scratch[0] = os.path.join(os.path.realpath(os.path.join(workspace_path, "scratch")), "")
        else:
            _allowed_workspace[0] = None
            _allowed_scratch[0] = None

        # Change working directory to workspace before executing user
        # code.  Done here (not via a code preamble) so that ``import os``
        # is never injected into the exec namespace.
        if workspace_path:
            os.chdir(workspace_path)

        # Build or reuse namespace.
        if persist and _persistent_ns is not None:
            # Merge output-variable placeholders into the existing namespace
            # so the capture wrapper can write to them.
            _persistent_ns.update(allowed_objects)
            namespace = _persistent_ns
        else:
            namespace = {**allowed_objects}
            if persist:
                _persistent_ns = namespace

        try:
            # Refresh signatures verify provenance, not safety. Audit hooks are
            # defense in depth, not containment for arbitrary Python/native code.
            exec(code, namespace)  # nosec  # codeql[py/code-injection]
        except KeyboardInterrupt:
            captured = namespace.get("_captured")
            conn.send({"status": "interrupted", "error_message": "Python execution interrupted by user.",
                       "stdout": captured.getvalue()[-8000:] if hasattr(captured, "getvalue") else ""})
            conn.close()
            return
        except Exception as err:
            conn.send({"status": "error", "error_message": _error_message(err, code)})
            _allowed_workspace[0] = _allowed_scratch[0] = None
            continue

        _allowed_workspace[0] = _allowed_scratch[0] = None

        result_objs = {k: namespace[k] for k in allowed_objects}
        response_msg = {"status": "ok", "allowed_objects": result_objs}

        # Collect DataFrame variable names for diagnostics.
        try:
            _df_names = [
                k for k, v in namespace.items()
                if isinstance(v, pandas.DataFrame)
                and not k.startswith('_') and k not in allowed_objects
            ]
            response_msg["df_names"] = _df_names
        except Exception:
            pass

        conn.send(response_msg)

    if _private_tmp is not None:
        for _dir, _subdirs, _names in os.walk(_private_tmp, topdown=False):
            for _name in _names:
                try:
                    os.remove(os.path.join(_dir, _name))
                except OSError:
                    pass
            try:
                os.rmdir(_dir)
            except OSError:
                pass
    conn.close()


class DuplexConnection:
    """A two-pipe stand-in for ``multiprocessing.Pipe()``'s duplex connection.

    Confined workers are started through ``sandbox-exec``/``bwrap`` rather than
    ``multiprocessing``, and talk to the host over two inherited pipes.
    """

    def __init__(self, reader, writer):
        self._reader = reader
        self._writer = writer

    def send(self, obj):
        self._writer.send(obj)

    def recv(self):
        return self._reader.recv()

    def poll(self, timeout=0.0):
        return self._reader.poll(timeout)

    def close(self):
        for connection in (self._reader, self._writer):
            try:
                connection.close()
            except OSError:
                pass


class _ConfinedProcess:
    """``multiprocessing.Process``-like handle for a worker started under the OS sandbox."""

    def __init__(self, popen, write_dir: str):
        self._popen = popen
        self._write_dir = write_dir

    @property
    def pid(self):
        return self._popen.pid

    @property
    def exitcode(self):
        return self._popen.poll()

    def is_alive(self) -> bool:
        return self._popen.poll() is None

    def terminate(self):
        if self.is_alive():
            self._popen.terminate()

    def kill(self):
        if self.is_alive():
            self._popen.kill()

    def join(self, timeout=None):
        import subprocess
        try:
            self._popen.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            return
        import shutil
        shutil.rmtree(self._write_dir, ignore_errors=True)


def _os_sandbox_required() -> bool:
    """``DF_REQUIRE_OS_SANDBOX``: refuse to run code rather than fall back to audit hooks only."""
    return os.environ.get("DF_REQUIRE_OS_SANDBOX", "").strip().lower() in ("1", "true", "yes", "on")


def _can_start_clean_worker() -> bool:
    """A fresh ``python -I`` worker needs an interpreter executable (not a frozen
    app) and inherited pipe descriptors (POSIX)."""
    return os.name == "posix" and not getattr(sys, "frozen", False)


def _spawn_confined(kind: str | None, key: str) -> tuple[_ConfinedProcess, DuplexConnection]:
    """Start a warm worker (under the OS sandbox unless *kind* is ``None``) and wait for its ready handshake."""
    import subprocess
    import tempfile
    from multiprocessing.connection import Connection
    from . import confinement

    write_dir = tempfile.mkdtemp(prefix="df-pyworker-")
    to_child_read, to_child_write = os.pipe()
    to_host_read, to_host_write = os.pipe()
    command = confinement.confined_worker_command(kind, key, write_dir, to_child_read, to_host_write)
    try:
        popen = subprocess.Popen(
            command, cwd=write_dir, env=confinement.worker_environment(os.path.realpath(write_dir)),
            stdin=subprocess.DEVNULL, pass_fds=(to_child_read, to_host_write), start_new_session=True,
        )
    finally:
        os.close(to_child_read)
        os.close(to_host_write)
    conn = DuplexConnection(Connection(to_host_read, writable=False), Connection(to_child_write, readable=False))
    proc = _ConfinedProcess(popen, write_dir)
    try:
        ready = conn.poll(timeout=_WarmWorkerPool.READY_TIMEOUT) and conn.recv()
    except (EOFError, OSError):
        ready = None
    if not (isinstance(ready, dict) and ready.get("status") == "ready"):
        proc.kill()
        proc.join(timeout=2)
        conn.close()
        raise OSError(f"confined Python worker did not start (exit code {proc.exitcode})")
    return proc, conn


class _PendingWorker:
    """A worker being started in the background by :meth:`_WarmWorkerPool.prewarm`."""

    def __init__(self):
        self.done = threading.Event()
        self.pair: tuple[object, object] | None = None


class _WarmWorkerPool:
    """Pool of persistent child processes with pre-imported libraries.

    Workers are started once and reuse the same process for multiple
    calls, avoiding the ~600ms pandas/numpy import overhead each time.
    A simple LIFO stack ensures thread-safe checkout/return.

    Where the OS sandbox is available (:mod:`.confinement`), a worker can read
    only the workspaces it was started for, so workers are pooled by
    :func:`~.confinement.worker_key` (Data Formulator's workspaces share one
    key) and only the most recently used keys keep warm workers.
    """

    READY_TIMEOUT = 60
    MAX_WORKSPACES = 3
    REAP_INTERVAL = 30

    def __init__(self, size: int = 2):
        self._size = size
        self._lock = threading.Lock()
        self._available: dict[object, list[tuple[object, object]]] = {}
        self._recent: list[object] = []
        self._all: list[tuple[object, object]] = []
        self._closed = False
        self._confinement_failed = False
        self._keys: dict[int, object] = {}
        self._pending: dict[object, list[_PendingWorker]] = {}
        # id(proc) -> (idle since, returned after use); see _reap_locked.
        self._idle: dict[int, tuple[float, bool]] = {}
        self._reaper: threading.Thread | None = None
        atexit.register(self.shutdown)

    @staticmethod
    def _idle_limits() -> tuple[float, int | None]:
        """(seconds an idle worker is kept, most used workers kept idle per process).

        An isolated worker is a separate interpreter (~200 MB with pandas, NumPy,
        DuckDB, scikit-learn). On a multi-user server each gunicorn process has its
        own pool and a visitor's next request rarely returns to the same process, so
        idle workers are kept briefly; sessions prewarm theirs during the model call.
        """
        from data_formulator.auth.identity import is_local_mode
        local = is_local_mode()
        configured = os.environ.get("DF_SANDBOX_IDLE_SECONDS", "").strip()
        try:
            ttl = float(configured) if configured else (600.0 if local else 120.0)
        except ValueError:
            ttl = 600.0 if local else 120.0
        return ttl, None if local else 2

    def _mark_idle_locked(self, pair, used: bool) -> None:
        self._idle[id(pair[0])] = (time.monotonic(), used)

    def _reap_locked(self) -> list[tuple[object, object]]:
        """Remove idle workers past the idle limit, then used ones beyond the per-process cap."""
        ttl, cap = self._idle_limits()
        now = time.monotonic()
        stale: list[tuple[object, object]] = []
        used: list[tuple[float, object, tuple[object, object]]] = []
        for key, pairs in list(self._available.items()):
            for pair in list(pairs):
                since, was_used = self._idle.get(id(pair[0]), (now, True))
                if now - since >= ttl:
                    pairs.remove(pair)
                    stale.append(pair)
                elif was_used:
                    used.append((since, key, pair))
        if cap is not None and len(used) > cap:
            for _, key, pair in sorted(used, key=lambda entry: entry[0])[:len(used) - cap]:
                self._available[key].remove(pair)
                stale.append(pair)
        for pair in stale:
            self._idle.pop(id(pair[0]), None)
        return stale

    def _ensure_reaper(self) -> None:
        with self._lock:
            if self._reaper is not None or self._closed:
                return
            self._reaper = threading.Thread(target=self._reap_loop, daemon=True, name="sandbox-reaper")
        self._reaper.start()

    def _reap_loop(self) -> None:
        while True:
            time.sleep(self.REAP_INTERVAL)
            with self._lock:
                if self._closed:
                    return
                stale = self._reap_locked()
            for proc, conn in stale:
                self.discard(proc, conn)

    def _confinement(self) -> str | None:
        from .confinement import confinement_kind
        return None if self._confinement_failed else confinement_kind()

    def _key(self, workspace_path: str | None):
        if self._confinement() is None:
            return None
        from .confinement import worker_key
        return worker_key(workspace_path)

    def _spawn(self, workspace_path: str | None = None) -> tuple[object, object]:
        kind = self._confinement()
        if kind is not None:
            try:
                return _spawn_confined(kind, self._key(workspace_path))
            except Exception as exc:
                if _os_sandbox_required():
                    raise RuntimeError(f"The Python sandbox requires OS isolation, which failed to start: {exc}") from exc
                self._confinement_failed = True
                logger.warning(
                    "OS confinement for the Python sandbox is unavailable (%s); "
                    "falling back to the audit-hook sandbox without OS isolation.", exc,
                )
        if _os_sandbox_required():
            raise RuntimeError("The Python sandbox requires OS isolation (DF_REQUIRE_OS_SANDBOX), "
                               "which is unavailable on this server.")
        if _can_start_clean_worker():
            # A fresh interpreter with a minimal environment: unlike a forked
            # child it holds none of the server's memory (secret keys, model
            # credentials, other users' data) or environment.
            try:
                return _spawn_confined(None, "")
            except Exception as exc:
                logger.warning("Could not start a clean Python sandbox worker (%s); "
                               "using a worker started from the server process.", exc)
        parent_conn, child_conn = Pipe()
        p = Process(target=_warm_worker_loop, args=(child_conn,), daemon=True)
        p.start()
        return p, parent_conn

    def _touch(self, key) -> list[tuple[object, object]]:
        """Mark *key* most recently used; return the idle workers of keys that fell out (lock held)."""
        if key in self._recent:
            self._recent.remove(key)
        self._recent.append(key)
        evicted = self._recent[:-self.MAX_WORKSPACES]
        self._recent = self._recent[-self.MAX_WORKSPACES:]
        return [pair for old in evicted for pair in self._available.pop(old, [])]

    def _register(self, pair, workspace_path: str | None) -> None:
        with self._lock:
            self._all.append(pair)
            self._keys[id(pair[0])] = self._key(workspace_path)
        self._ensure_reaper()

    def prewarm(self, workspace_path: str | None = None, count: int | None = None) -> None:
        """Start workers for *workspace_path* in the background until *count* (default: the pool size)
        are idle or starting, so that a later :meth:`acquire` does not wait for a cold start
        (seconds: the worker imports pandas, numpy, scikit-learn, ... before it is ready)."""
        key = self._key(workspace_path)
        with self._lock:
            if self._closed:
                return
            stale = self._touch(key)
            idle = sum(1 for proc, _ in self._available.get(key, []) if proc.is_alive())
            starting = self._pending.setdefault(key, [])
            wanted = self._size if count is None else count
            new = [_PendingWorker() for _ in range(max(wanted - idle - len(starting), 0))]
            starting.extend(new)
        for proc, conn in stale:
            self.discard(proc, conn)
        for pending in new:
            threading.Thread(target=self._fill, args=(pending, key, workspace_path), daemon=True,
                             name="sandbox-prewarm").start()

    def _fill(self, pending: "_PendingWorker", key, workspace_path: str | None) -> None:
        try:
            pair = self._spawn(workspace_path)
        except Exception as exc:
            # An acquire waiting on this worker starts its own and surfaces the error.
            logger.warning("Prewarming a Python sandbox worker failed: %s", exc)
            pair = None
        if pair is not None:
            self._register(pair, workspace_path)
        stale = None
        with self._lock:
            starting = self._pending.get(key, [])
            if pending in starting:
                # Not claimed by an acquire: keep it idle for the next one.
                starting.remove(pending)
                if pair is not None:
                    if self._closed or key not in self._recent:
                        stale = pair
                    else:
                        self._available.setdefault(key, []).append(pair)
                        self._mark_idle_locked(pair, used=False)
            pending.pair = pair
            pending.done.set()
        if stale is not None:
            self.discard(*stale)

    def acquire(self, workspace_path: str | None = None) -> tuple[object, object]:
        """Get a warm worker (process, conn) for *workspace_path*: an idle one, else one already
        starting (see :meth:`prewarm`), else a new one."""
        key = self._key(workspace_path)
        with self._lock:
            stale = self._touch(key) + self._reap_locked()
            available = self._available.setdefault(key, [])
            pair = pending = None
            while available:
                proc, conn = available.pop()
                self._idle.pop(id(proc), None)
                if proc.is_alive():
                    pair = (proc, conn)
                    break
                # Dead worker -- discard and try next
            if pair is None and self._pending.get(key):
                pending = self._pending[key].pop(0)
        for proc, conn in stale:
            self.discard(proc, conn)
        if pair is not None:
            return pair
        if pending is not None:
            pending.done.wait()
            if pending.pair is not None and pending.pair[0].is_alive():
                return pending.pair
        # No available workers -- spawn a new one (up to pool size is advisory)
        pair = self._spawn(workspace_path)
        self._register(pair, workspace_path)
        return pair

    def release(self, proc, conn) -> None:
        """Return a worker to the pool for reuse."""
        stale: list[tuple[object, object]] = []
        kept = False
        with self._lock:
            key = self._keys.get(id(proc))
            if not self._closed and proc.is_alive() and key in self._recent:
                self._available.setdefault(key, []).append((proc, conn))
                self._mark_idle_locked((proc, conn), used=True)
                kept = True
                stale = self._reap_locked()  # may include this worker if over the cap
        for pair in stale:
            self.discard(*pair)
        if not kept:
            self.discard(proc, conn)

    def discard(self, proc, conn) -> None:
        """Discard a broken worker (don't put it back)."""
        with self._lock:
            self._keys.pop(id(proc), None)
            self._idle.pop(id(proc), None)
            self._all = [pair for pair in self._all if pair[0] is not proc]
        try:
            conn.send(None)
        except Exception:
            pass
        try:
            proc.terminate()
        except Exception:
            pass
        try:
            proc.join(timeout=0)
        except Exception:
            pass

    def shutdown(self) -> None:
        with self._lock:
            self._closed = True
            all_workers = list(self._all)
            self._available.clear()
            self._all.clear()

        for proc, conn in all_workers:
            try:
                conn.send(None)
            except Exception:
                pass
            try:
                proc.join(timeout=2)
            except Exception:
                pass
            if proc.is_alive():
                proc.terminate()


# Module-level pool -- shared by all LocalSandbox instances using subprocess mode.
_worker_pool = _WarmWorkerPool(size=2)


class SandboxSession:
    """A session that keeps the Python namespace alive across multiple executions.

    Use as a context manager inside an agent turn so that consecutive
    ``explore()`` / ``execute_python()`` calls share variables (like a
    Jupyter kernel).  The namespace is cleared and the worker returned to
    the pool on ``close()`` / ``__exit__``.
    """

    EXECUTION_TIMEOUT = int(os.environ.get("DF_SANDBOX_TIMEOUT", "120"))

    def __init__(self, workspace_path: str | None = None):
        # Confined workers can read only the workspace they were started for.
        # The worker is acquired on first use; with a workspace it starts now in
        # the background, so opening a session never waits for a cold start.
        self._proc = self._conn = None
        self._closed = False
        self._workspace_path = workspace_path
        if workspace_path is not None:
            _worker_pool.prewarm(workspace_path, count=1)

    # -- public API --------------------------------------------------------

    def execute(self, code: str, allowed_objects: dict, workspace_path: str | None = None) -> dict:
        """Run *code* with namespace persisted between calls.

        Returns the same dict contract as ``_warm_worker_loop``:
        ``{"status": "ok", "allowed_objects": {...}}`` or
        ``{"status": "error", "error_message": "..."}``.
        """
        if self._closed:
            return {"status": "error", "error_message": "Session is closed"}
        if self._conn is None:
            self._proc, self._conn = _worker_pool.acquire(workspace_path or self._workspace_path)
        try:
            self._conn.send((code, {**allowed_objects}, workspace_path, True))
            if self._conn.poll(timeout=self.EXECUTION_TIMEOUT):
                return self._conn.recv()
            # Timed out — kill and discard the worker
            _worker_pool.discard(self._proc, self._conn)
            self._closed = True
            return {
                "status": "error",
                "error_message": f"Code execution timed out after {self.EXECUTION_TIMEOUT}s",
            }
        except Exception as e:
            exit_code = self._proc.exitcode
            _worker_pool.discard(self._proc, self._conn)
            self._closed = True
            return {
                "status": "error",
                "error_message": (
                    f"Worker communication failed: {type(e).__name__}: {e} "
                    f"(worker exit code: {exit_code})"
                ),
            }

    def close(self):
        """Clear the persistent namespace and return the worker to the pool."""
        if self._closed:
            return
        self._closed = True
        if self._conn is None:
            return
        try:
            self._conn.send("__clear_ns__")
            if self._conn.poll(timeout=5):
                self._conn.recv()
                _worker_pool.release(self._proc, self._conn)
            else:
                # Ack didn't arrive in time -- worker may still be busy or
                # the pipe has stale data.  Discard rather than returning a
                # contaminated worker to the pool (otherwise the next
                # session's recv() would pick up the leftover ack).
                _worker_pool.discard(self._proc, self._conn)
        except Exception:
            _worker_pool.discard(self._proc, self._conn)

    # -- cross-turn namespace save/restore ---------------------------------

    def save_namespace(self, save_dir, workspace_path: str | None = None):
        """Serialize user DataFrames and scalars from the persistent namespace
        to *save_dir* so they can be restored in a future session.

        DataFrames are saved as parquet files (by the **host** process, since
        the worker's audit hooks forbid file writes).  Scalars are stored in
        a JSON manifest alongside the list of saved DataFrame names.
        """
        import json as _json
        from pathlib import Path
        save_dir = Path(save_dir)

        collect_code = (
            "import pandas as _pd\n"
            "_user_dfs = {}\n"
            "_user_scalars = {}\n"
            "for _k, _v in dict(globals()).items():\n"
            "    if _k.startswith('_') or _k == '__builtins__':\n"
            "        continue\n"
            "    if isinstance(_v, _pd.DataFrame):\n"
            "        _user_dfs[_k] = _v\n"
            "    elif isinstance(_v, (int, float, str, bool)):\n"
            "        _user_scalars[_k] = _v\n"
            "_pack = {'dataframes': _user_dfs, 'scalars': _user_scalars}\n"
        )
        result = self.execute(collect_code, {"_pack": None}, workspace_path)
        if result.get("status") != "ok":
            logger.warning("save_namespace: collect failed: %s", result.get("error_message"))
            return False

        pack = result["allowed_objects"].get("_pack")
        if not pack or not isinstance(pack, dict):
            return False

        dfs = pack.get("dataframes", {})
        scalars = pack.get("scalars", {})
        if not dfs and not scalars:
            return False

        save_dir.mkdir(parents=True, exist_ok=True)
        manifest = {"dataframes": [], "scalars": scalars}
        for name, df in dfs.items():
            if isinstance(df, pd.DataFrame):
                df.to_parquet(save_dir / f"{name}.parquet", index=False)
                manifest["dataframes"].append(name)

        (save_dir / "_manifest.json").write_text(
            _json.dumps(manifest, ensure_ascii=False), encoding="utf-8"
        )
        logger.info("[SandboxSession] Saved namespace: %d DataFrames, %d scalars to %s",
                     len(manifest["dataframes"]), len(scalars), save_dir)
        return True

    @staticmethod
    def restore_namespace(session, save_dir, workspace_path: str | None = None):
        """Restore previously saved DataFrames and scalars into *session*.

        Returns True if restoration succeeded, False if nothing to restore.
        This is a static helper so it can be called right after creating a
        new session (the save_dir comes from the previous turn's save).
        """
        import json as _json
        from pathlib import Path
        save_dir = Path(save_dir)
        manifest_path = save_dir / "_manifest.json"
        if not manifest_path.exists():
            return False

        manifest = _json.loads(manifest_path.read_text(encoding="utf-8"))
        df_names = manifest.get("dataframes", [])
        scalars = manifest.get("scalars", {})
        if not df_names and not scalars:
            return False

        lines = ["import pandas as pd"]
        for name in df_names:
            parquet_path = (save_dir / f"{name}.parquet").resolve().as_posix()
            lines.append(f'{name} = pd.read_parquet(r"{parquet_path}")')
        for name, value in scalars.items():
            lines.append(f"{name} = {repr(value)}")
        lines.append("_pack = None")

        restore_code = "\n".join(lines)
        result = session.execute(restore_code, {"_pack": None}, workspace_path)
        if result.get("status") != "ok":
            logger.warning("restore_namespace failed: %s", result.get("error_message"))
            return False

        logger.info("[SandboxSession] Restored namespace: %d DataFrames, %d scalars from %s",
                     len(df_names), len(scalars), save_dir)
        return True

    # -- context manager ---------------------------------------------------

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()


class LocalSandbox(Sandbox):
    """Execute Python code in a persistent warm subprocess.

    Uses a pool of pre-warmed child processes with pandas/numpy/duckdb
    already imported, giving ~1 ms execution overhead per call.
    Audit hooks in the child block file writes and dangerous operations, and
    on macOS/Linux the child also runs under the OS sandbox (:mod:`.confinement`).
    """

    # ------------------------------------------------------------------
    # Public interface
    # ------------------------------------------------------------------

    def run_python_code(
        self,
        code: str,
        workspace,
        output_variable: str,
    ) -> dict:
        """Execute *code* and return the result DataFrame.

        The script runs with the workspace directory as its working
        directory so scripts access data files via e.g.
        ``pd.read_csv("sample.csv")``.

        Returns
        -------
        dict
            ``{'status': 'ok', 'content': DataFrame}``  on success, or
            ``{'status': 'error', 'content': str}``    on failure.
        """
        with workspace.local_dir() as local_path:
            workspace_path = os.path.abspath(str(local_path))
            # Debug: list files in workspace directory before execution
            try:
                ws_files = os.listdir(workspace_path)
                logger.info(f"[LocalSandbox] workspace_path={workspace_path}")
                logger.info(f"[LocalSandbox] files in workspace ({len(ws_files)}): {ws_files}")
            except Exception as e:
                logger.warning(f"[LocalSandbox] failed to list workspace dir: {e}")
            try:
                allowed_objects = {output_variable: None}
                from .session_imports import with_session_imports
                code = with_session_imports(code, workspace, workspace_path)
                result = self._run_in_warm_subprocess(code, allowed_objects, workspace_path)

                if result["status"] == "ok":
                    output_df = result["allowed_objects"][output_variable]
                    if not isinstance(output_df, pd.DataFrame):
                        df_names = result.get("df_names", [])
                        return {
                            "status": "error",
                            "content": (
                                f'Output variable "{output_variable}" is not a '
                                f"DataFrame (type: {type(output_df).__name__}). "
                                f"Available DataFrame variables in code: "
                                f"{df_names if df_names else 'none'}. "
                                f"This usually means the JSON spec's "
                                f"output_variable does not match the variable "
                                f"name actually used in the Python code."
                            ),
                            "df_names": df_names,
                        }
                    return {"status": "ok", "content": output_df}
                else:
                    # Normalise: the warm-subprocess protocol uses
                    # "error_message" but the public sandbox API uses "content".
                    return {
                        "status": "error",
                        "content": result.get("error_message", result.get("content", "Unknown error")),
                    }

            except Exception as e:
                return {
                    "status": "error",
                    "content": f"Error during execution setup: {type(e).__name__} - {e}",
                }

    # ------------------------------------------------------------------
    # Warm subprocess execution (persistent worker pool)
    # ------------------------------------------------------------------

    # Maximum wall-clock time for a single code execution (seconds).
    EXECUTION_TIMEOUT = int(os.environ.get("DF_SANDBOX_TIMEOUT", "120"))

    @staticmethod
    def _run_in_warm_subprocess(code, allowed_objects, workspace_path=None):
        """Send code to a warm worker from the pool, return the result."""
        cancel = execution_cancellation.get()
        if cancel is not None and cancel.is_set():
            return {"status": "interrupted", "error_message": "Interrupted before Python execution.", "stdout": ""}
        proc, conn = _worker_pool.acquire(workspace_path)
        try:
            conn.send((code, {**allowed_objects}, workspace_path))
            deadline = time.monotonic() + LocalSandbox.EXECUTION_TIMEOUT
            while not conn.poll(timeout=0.05):
                if cancel is not None and cancel.is_set():
                    result = {"status": "interrupted", "error_message": "Python execution interrupted by user.", "stdout": ""}
                    try:
                        if os.name != "nt":
                            os.kill(proc.pid, signal.SIGINT)
                            if conn.poll(timeout=0.75):
                                result.update(conn.recv())
                                result["status"] = "interrupted"
                    except (OSError, EOFError):
                        pass
                    finally:
                        _worker_pool.discard(proc, conn)
                        proc.join(timeout=0.5)
                        if proc.is_alive():
                            proc.kill()
                            proc.join()
                        conn.close()
                    return result
                if time.monotonic() >= deadline:
                    break
            else:
                result = conn.recv()
                _worker_pool.release(proc, conn)
                return result
            if time.monotonic() >= deadline:
                _worker_pool.discard(proc, conn)
                return {
                    "status": "error",
                    "content": (
                        f"Code execution timed out after "
                        f"{LocalSandbox.EXECUTION_TIMEOUT}s"
                    ),
                }
        except Exception as e:
            exit_code = proc.exitcode
            _worker_pool.discard(proc, conn)
            return {
                "status": "error",
                "content": (
                    f"Worker communication failed: {type(e).__name__}: {e} "
                    f"(worker exit code: {exit_code})"
                ),
            }
