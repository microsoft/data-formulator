from __future__ import annotations

import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import UUID, uuid4, uuid5
from zoneinfo import ZoneInfo

from apscheduler.triggers.base import BaseTrigger
from apscheduler.triggers.combining import OrTrigger
from apscheduler.triggers.cron import CronTrigger
from apscheduler.triggers.interval import IntervalTrigger
from jsonschema import Draft202012Validator

from data_formulator.workflows.instances import RETIRED_SCHEDULE_KEYS, SCHEDULE_SCHEMA, validate_schedule_window


# The fields of a workflow's ``schedule:`` block that set when it runs; changing them moves the next run.
TIMING = ("time", "weekdays", "timezone", "every", "unit", "start_time", "end_time", "day_of_month")


def _minutes(clock: str) -> int:
    hour, minute = map(int, clock.split(":"))
    return hour * 60 + minute


def schedule_trigger(config: dict) -> BaseTrigger:
    """The trigger for a workflow's ``schedule:`` block (or an index row's config, which adds ``workflow`` and
    ``site``)."""
    block = {key: value for key, value in config.items() if key not in ("workflow", "site", *RETIRED_SCHEDULE_KEYS)}
    error = next(Draft202012Validator(SCHEDULE_SCHEMA).iter_errors(block), None)
    if error:
        raise ValueError(error.message)
    validate_schedule_window(config)
    try:
        zone = ZoneInfo(config["timezone"])
    except (KeyError, ValueError) as exc:
        raise ValueError("Choose a valid IANA timezone.") from exc
    days = ",".join(str(int(day)) for day in config.get("weekdays", range(7)))
    if "every" not in config:
        hour, minute = divmod(_minutes(config["time"]), 60)
        return CronTrigger(hour=hour, minute=minute, day=config.get("day_of_month", "*"),
                           day_of_week=days, timezone=zone)

    step = int(config["every"]) * (60 if config["unit"] == "hours" else 1)
    # An unrestricted period like five hours must not restart at midnight.
    if "start_time" not in config and len(config.get("weekdays", range(7))) == 7 and 1440 % step:
        return IntervalTrigger(minutes=step, start_date=datetime(2000, 1, 1, tzinfo=zone), timezone=zone)
    start = _minutes(config.get("start_time", "00:00"))
    end = _minutes(config.get("end_time", "23:59"))
    # Group hours with identical minutes. A single cron expression would cross-multiply
    # hours and minutes, e.g. 09:15, 10:45 would also run at 09:45 and 10:15.
    hours_by_minutes: dict[tuple[int, ...], list[int]] = {}
    for hour in range(start // 60, end // 60 + 1):
        base = hour * 60
        first = max(start - base, (start - base) % step)
        minutes = tuple(range(first, min(60, end - base + 1), step))
        if minutes:
            hours_by_minutes.setdefault(minutes, []).append(hour)
    triggers = [CronTrigger(hour=",".join(map(str, hours)), minute=",".join(map(str, minutes)),
                            day_of_week=days, timezone=zone) for minutes, hours in hours_by_minutes.items()]
    return triggers[0] if len(triggers) == 1 else OrTrigger(triggers)


def next_occurrence(config: dict, after: datetime) -> str:
    if after.tzinfo is None:
        raise ValueError("Scheduling requires an aware timestamp.")
    result = schedule_trigger(config).get_next_fire_time(None, after.astimezone(timezone.utc) + timedelta(microseconds=1))
    if result is None:
        raise ValueError("No future occurrence.")
    return result.astimezone(timezone.utc).isoformat()


# A run found late (the computer was asleep, or the app closed) still runs if it is at most this late; otherwise it is
# recorded as missed, and the user can run it from its workflow.
CATCH_UP_WINDOW = timedelta(hours=12)


def latest_occurrence(config: dict, since: str, now: datetime) -> str:
    """The last occurrence at or before ``now``, counting from ``since`` (itself an occurrence)."""
    # After a long shutdown a minute schedule may have thousands of missed runs.
    # Find the last due slot without replaying them all under the database lock.
    trigger = schedule_trigger(config)
    latest = datetime.fromisoformat(since)
    upper = now.astimezone(timezone.utc)
    while upper - latest >= timedelta(seconds=1):
        probe = latest + (upper - latest) / 2
        following = trigger.get_next_fire_time(None, probe)
        if following is not None and following <= now:
            latest = following.astimezone(timezone.utc)
        else:
            upper = probe
    return latest.isoformat()


def _same_timing(left: dict, right: dict) -> bool:
    return all(sorted(left.get(key) or []) == sorted(right.get(key) or []) if key == "weekdays"
               else left.get(key) == right.get(key) for key in TIMING)


def session_of(occurrence: dict) -> str:
    """The session an occurrence ran in: its own ``scheduled-<id>``, unless it continued an earlier one."""
    return occurrence.get("session") or "scheduled-" + occurrence["id"]


class ScheduleStore:
    """The scheduler's index of workflow schedules, and their run history.

    A workflow's ``schedule:`` block is the definition. Each row mirrors one workflow's block, keyed by
    (owner, space, workflow path); ``site`` is ``""`` for the standard app. A row whose block was removed stays,
    unscheduled, while it has runs, so those runs stay listed with the workflow.
    """

    def __init__(self, home: Path):
        self.root = Path(home) / "scheduling"
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.path = self.root / "schedules.sqlite3"
        if self.root.is_symlink() or self.path.is_symlink():
            raise ValueError("Schedule storage cannot be a symlink.")
        with self.connection() as connection:
            connection.executescript("""
                CREATE TABLE IF NOT EXISTS schedules (
                    id TEXT PRIMARY KEY, owner TEXT NOT NULL, config TEXT NOT NULL,
                    next_at TEXT NOT NULL, enabled INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS occurrences (
                    id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL, scheduled_for TEXT NOT NULL,
                    status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
                    retry_at TEXT, message TEXT NOT NULL DEFAULT '',
                    UNIQUE(schedule_id, scheduled_for)
                );
                CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            """)
            columns = {row["name"] for row in connection.execute("PRAGMA table_info(schedules)")}
            if "workflow" not in columns:
                # Schedules made before they lived in workflow files: their space and workflow were in the config.
                connection.execute("ALTER TABLE schedules ADD COLUMN site TEXT NOT NULL DEFAULT ''")
                connection.execute("ALTER TABLE schedules ADD COLUMN workflow TEXT NOT NULL DEFAULT ''")
                connection.execute("ALTER TABLE schedules ADD COLUMN scheduled INTEGER NOT NULL DEFAULT 1")
                connection.execute("UPDATE schedules SET site = COALESCE(json_extract(config, '$.site'), ''), "
                                   "workflow = COALESCE(json_extract(config, '$.workflow'), '')")
            if "session" not in {row["name"] for row in connection.execute("PRAGMA table_info(occurrences)")}:
                # The session a run worked in; NULL is its own `scheduled-<id>` (design-docs/79).
                connection.execute("ALTER TABLE occurrences ADD COLUMN session TEXT")

    @contextmanager
    def connection(self):
        connection = sqlite3.connect(self.path, timeout=10)
        connection.row_factory = sqlite3.Row
        try:
            with connection:
                yield connection
        finally:
            connection.close()

    @staticmethod
    def decode(row) -> dict:
        return {**dict(row), "config": json.loads(row["config"]), "enabled": bool(row["enabled"]),
                "scheduled": bool(row["scheduled"])}

    def get(self, identifier: str) -> dict:
        with self.connection() as connection:
            row = connection.execute("SELECT * FROM schedules WHERE id = ?", (identifier,)).fetchone()
            if row is None:
                raise ValueError("Schedule not found.")
            return self.decode(row)

    def find(self, owner: str, site: str | None, workflow: str) -> dict | None:
        with self.connection() as connection:
            row = connection.execute("SELECT * FROM schedules WHERE owner = ? AND site = ? AND workflow = ? ORDER BY rowid LIMIT 1",
                                     (owner, site or "", workflow)).fetchone()
            return self.decode(row) if row else None

    def list(self, owner: str, site: str | None = None) -> list[dict]:
        """The owner's rows in one scope (the standard app when ``site`` is None)."""
        with self.connection() as connection:
            return [self.decode(row) for row in connection.execute(
                "SELECT * FROM schedules WHERE owner = ? AND site = ? ORDER BY next_at", (owner, site or ""))]

    def scopes(self) -> list[tuple[str, str | None]]:
        """Every (owner, space) with a row."""
        with self.connection() as connection:
            return [(row["owner"], row["site"] or None) for row in
                    connection.execute("SELECT DISTINCT owner, site FROM schedules")]

    def sync(self, owner: str, site: str | None, workflow: str, schedule: dict | None, *,
             now: datetime | None = None) -> dict | None:
        """Make the workflow's row match its ``schedule:`` block (None: the file has none)."""
        now = now or datetime.now(timezone.utc)
        site = site or ""
        config = None
        if schedule is not None:
            config = {**schedule, "workflow": workflow, **({"site": site} if site else {})}
            schedule_trigger(config)
        with self.connection() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute("SELECT * FROM schedules WHERE owner = ? AND site = ? AND workflow = ? ORDER BY rowid LIMIT 1",
                                     (owner, site, workflow)).fetchone()
            if config is None:
                if row is None:
                    return None
                if connection.execute("SELECT 1 FROM occurrences WHERE schedule_id = ?", (row["id"],)).fetchone():
                    connection.execute("UPDATE schedules SET scheduled = 0, enabled = 0 WHERE id = ?", (row["id"],))
                else:
                    connection.execute("DELETE FROM schedules WHERE id = ?", (row["id"],))
                    return None
            else:
                enabled = bool(config.get("enabled", True))
                if row is None:
                    identifier = uuid4().hex
                    connection.execute("INSERT INTO schedules (id, owner, config, next_at, enabled, site, workflow, scheduled) "
                                       "VALUES (?, ?, ?, ?, ?, ?, ?, 1)",
                                       (identifier, owner, json.dumps(config), next_occurrence(config, now), int(enabled), site, workflow))
                    row = {"id": identifier}
                else:
                    was_running = bool(row["enabled"]) and bool(row["scheduled"])
                    keep = was_running and _same_timing(json.loads(row["config"]), config)
                    connection.execute("UPDATE schedules SET config = ?, next_at = ?, enabled = ?, scheduled = 1 WHERE id = ?",
                                       (json.dumps(config), row["next_at"] if keep else next_occurrence(config, now),
                                        int(enabled), row["id"]))
            return self.decode(connection.execute("SELECT * FROM schedules WHERE id = ?", (row["id"],)).fetchone())

    def rebuild(self, owner: str, site: str | None, schedules: dict[str, dict | None], *, now: datetime | None = None):
        """Sync every workflow in one scope (its path -> its block, or None); rows of workflows not listed are
        unscheduled. A block that no longer validates leaves the workflow unscheduled."""
        for row in self.list(owner, site):
            if row["workflow"] not in schedules:
                self.sync(owner, site, row["workflow"], None, now=now)
        for workflow, schedule in schedules.items():
            try:
                self.sync(owner, site, workflow, schedule, now=now)
            except ValueError:
                self.sync(owner, site, workflow, None, now=now)

    def remove(self, owner: str, site: str | None, workflow: str) -> list[str]:
        """Forget a deleted workflow's row and run history; return its occurrence ids (its run sessions are
        ``scheduled-<id>``)."""
        with self.connection() as connection:
            connection.execute("BEGIN IMMEDIATE")
            rows = [row["id"] for row in connection.execute(
                "SELECT id FROM schedules WHERE owner = ? AND site = ? AND workflow = ?", (owner, site or "", workflow))]
            occurrences = []
            for identifier in rows:
                occurrences += [row["id"] for row in connection.execute(
                    "SELECT id FROM occurrences WHERE schedule_id = ?", (identifier,))]
                connection.execute("DELETE FROM occurrences WHERE schedule_id = ?", (identifier,))
                connection.execute("DELETE FROM schedules WHERE id = ?", (identifier,))
            return occurrences

    def history(self, identifier: str) -> list[dict]:
        with self.connection() as connection:
            return [{**dict(row), "session": session_of(dict(row))} for row in connection.execute(
                "SELECT * FROM occurrences WHERE schedule_id = ? ORDER BY scheduled_for DESC LIMIT 50",
                (identifier,))]

    def set_session(self, identifier: str, session: str):
        with self.connection() as connection:
            connection.execute("UPDATE occurrences SET session = ? WHERE id = ?", (session, identifier))

    def session_of(self, identifier: str) -> str:
        with self.connection() as connection:
            row = connection.execute("SELECT * FROM occurrences WHERE id = ?", (identifier,)).fetchone()
            return session_of(dict(row)) if row else "scheduled-" + identifier

    def previous_run(self, schedule_id: str, before: str) -> dict | None:
        """The schedule's last run before ``before`` that ran (not missed or skipped), with its session."""
        with self.connection() as connection:
            row = connection.execute(
                "SELECT * FROM occurrences WHERE schedule_id = ? AND scheduled_for < ? "
                "AND status NOT IN ('missed', 'skipped') ORDER BY scheduled_for DESC LIMIT 1",
                (schedule_id, before)).fetchone()
            return {**dict(row), "session": session_of(dict(row))} if row else None

    def claim_due(self, now: datetime) -> list[dict]:
        timestamp = now.astimezone(timezone.utc).isoformat()
        claimed = []
        with self.connection() as connection:
            connection.execute("BEGIN IMMEDIATE")
            for row in connection.execute("SELECT * FROM schedules WHERE enabled = 1 AND scheduled = 1 AND next_at <= ?",
                                          (timestamp,)).fetchall():
                schedule = self.decode(row)
                config = schedule["config"]
                active = connection.execute("SELECT 1 FROM occurrences WHERE schedule_id = ? AND status IN ('running', 'retry')",
                                            (row["id"],)).fetchone()
                # Found late, only the latest due occurrence is considered: it runs, or is missed if too late.
                latest = latest_occurrence(config, row["next_at"], now)
                occurrence_status = "skipped" if active else "missed" if now - datetime.fromisoformat(latest) > CATCH_UP_WINDOW else "running"
                identifier = uuid5(UUID(row["id"]), latest).hex
                inserted = connection.execute("INSERT OR IGNORE INTO occurrences (id, schedule_id, scheduled_for, status, message) VALUES (?, ?, ?, ?, ?)",
                                   (identifier, row["id"], latest, occurrence_status, "Overlapping run" if active else ""))
                connection.execute("UPDATE schedules SET next_at = ? WHERE id = ?", (next_occurrence(config, now), row["id"]))
                if occurrence_status != "skipped":
                    # A schedule keeps only its latest missed run, until anything runs: older misses are moot.
                    connection.execute("DELETE FROM occurrences WHERE schedule_id = ? AND status = 'missed' AND scheduled_for < ?", (row["id"], latest))
                if occurrence_status == "running" and inserted.rowcount:
                    claimed.append({"id": identifier, "schedule_id": row["id"], "scheduled_for": latest, "attempts": 0})
            for row in connection.execute("""SELECT occurrences.* FROM occurrences JOIN schedules ON schedules.id=occurrences.schedule_id
                    WHERE status='retry' AND retry_at <= ? AND schedules.enabled=1""", (timestamp,)).fetchall():
                connection.execute("UPDATE occurrences SET status='running' WHERE id=?", (row["id"],))
                claimed.append(dict(row))
        return claimed

    def finish(self, occurrence: dict, status: str, message: str = "", *, retry_at: str | None = None):
        if status not in {"completed", "needs_attention", "retry", "failed", "skipped"}:
            raise ValueError("Invalid occurrence status.")
        with self.connection() as connection:
            connection.execute("UPDATE occurrences SET status=?, message=?, attempts=attempts+1, retry_at=? WHERE id=?",
                               (status, message, retry_at, occurrence["id"]))

    def recover(self):
        with self.connection() as connection:
            connection.execute("UPDATE occurrences SET status='needs_attention', message='Backend stopped; inspect partial outputs before resuming.' WHERE status='running'")

    def clear_missed(self, owner: str, site: str | None, workflow: str):
        """Drop the workflow's missed run (it was run by hand)."""
        with self.connection() as connection:
            connection.execute("DELETE FROM occurrences WHERE status = 'missed' AND schedule_id IN "
                               "(SELECT id FROM schedules WHERE owner = ? AND site = ? AND workflow = ?)", (owner, site or "", workflow))

    def run_missed(self, owner: str, site: str | None, identifier: str, now: datetime | None = None):
        """Queue the owner's missed run to start now; the dispatcher picks it up within a tick."""
        timestamp = (now or datetime.now(timezone.utc)).astimezone(timezone.utc).isoformat()
        with self.connection() as connection:
            if not connection.execute("UPDATE occurrences SET status = 'retry', retry_at = ?, attempts = 0 WHERE id = ? AND status = 'missed' "
                                      "AND schedule_id IN (SELECT id FROM schedules WHERE owner = ? AND site = ? AND enabled = 1 AND scheduled = 1)",
                                      (timestamp, identifier, owner, site or "")).rowcount:
                raise ValueError("Missed run not found.")

    def resolve(self, identifier: str):
        """Mark a needs-attention occurrence completed after its run was resumed in the session."""
        with self.connection() as connection:
            connection.execute("UPDATE occurrences SET status='completed', message='Completed after resuming in the session.' "
                               "WHERE id=? AND status='needs_attention'", (identifier,))

    def forget(self, identifier: str):
        """Drop a finished occurrence whose session was deleted; active runs are kept."""
        with self.connection() as connection:
            connection.execute("DELETE FROM occurrences WHERE id=? AND status NOT IN ('running', 'retry')", (identifier,))

    def forget_session(self, session: str):
        """Drop the finished occurrences that ran in a deleted session; active runs are kept."""
        with self.connection() as connection:
            connection.execute("DELETE FROM occurrences WHERE status NOT IN ('running', 'retry') AND "
                               "(session = ? OR (session IS NULL AND 'scheduled-' || id = ?))", (session, session))

    # Moving schedules from rows into workflow files, once (scheduler.migrate_to_files).

    def moved_to_files(self) -> bool:
        with self.connection() as connection:
            return connection.execute("SELECT 1 FROM meta WHERE key = 'files'").fetchone() is not None

    def mark_moved_to_files(self):
        with self.connection() as connection:
            connection.execute("INSERT OR IGNORE INTO meta VALUES ('files', 'yes')")

    def all_rows(self) -> list[dict]:
        with self.connection() as connection:
            return [self.decode(row) for row in connection.execute("SELECT * FROM schedules ORDER BY next_at")]

    def retarget(self, identifier: str, workflow: str, *, scheduled: bool = True):
        """Point a row at another workflow file (a copy made for it); unscheduled rows stop running."""
        with self.connection() as connection:
            row = connection.execute("SELECT config FROM schedules WHERE id = ?", (identifier,)).fetchone()
            config = {**json.loads(row["config"]), "workflow": workflow}
            connection.execute("UPDATE schedules SET workflow = ?, config = ?, scheduled = ?, enabled = enabled * ? WHERE id = ?",
                               (workflow, json.dumps(config), int(scheduled), int(scheduled), identifier))
