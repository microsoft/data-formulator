"""Bounded, context-preserving fan-out for independent reads."""
from __future__ import annotations

from collections import deque
from collections.abc import Callable, Iterator, Sequence
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import contextmanager
from contextvars import ContextVar, copy_context
from copy import copy
from threading import Lock, RLock
from typing import Any
from weakref import WeakValueDictionary

from data_formulator.data_loader.query_runtime import check_cancelled

MAX_READ_WORKERS = 4
_in_worker = ContextVar("in_read_worker", default=False)
_locks = WeakValueDictionary()
_guard = Lock()


@contextmanager
def loader_read(loader: Any):
    """Only file loaders with per-call connections opt into copying their per-read state."""
    if getattr(type(loader), "INDEPENDENT_FILE_READS", False) is True:
        yield copy(loader)
        return
    with _guard:
        lock = _locks.setdefault(id(loader), RLock())
    with lock:
        check_cancelled()
        yield loader


def submit_read[T](pool: ThreadPoolExecutor, fn: Callable[..., T], *args: Any) -> Future[T]:
    def run() -> T:
        _in_worker.set(True)
        check_cancelled()
        return fn(*args)

    return pool.submit(copy_context().run, run)


def ordered_reads[T, R](fn: Callable[[T], R], items: Sequence[T]) -> Iterator[R]:
    """Keep a sliding window so large results don't accumulate behind a slow first item."""
    if len(items) < 2 or _in_worker.get():
        for item in items:
            check_cancelled()
            yield fn(item)
        return
    with ThreadPoolExecutor(max_workers=MAX_READ_WORKERS, thread_name_prefix="batch-read") as pool:
        pending: deque[Future[R]] = deque()
        for item in items:
            pending.append(submit_read(pool, fn, item))
            if len(pending) == MAX_READ_WORKERS:
                yield pending.popleft().result()
        while pending:
            yield pending.popleft().result()
