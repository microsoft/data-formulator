# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""Deterministic before/after checks for a data transformation.

Pure pandas/numpy: ``compare_frames`` profiles two frames and diffs them
(row counts, column and type changes, net null-count changes, exact duplicate
rows, duplicated join keys, totals reconciliation), and ``format_report``
renders the diff as a compact, stable text report.

This module is deliberately self-contained (pandas, numpy and the standard
library only, no ``data_formulator`` imports): the ``data_verification``
skill's ``verify_transform`` tool inlines this source into the sandbox
script it runs, so the exact code unit-tested here is the code that checks
the agent's tables. Keep it free of ``from __future__`` imports — inlined
mid-script, one would be a syntax error.
"""

import numpy as np
import pandas as pd

# A totals pair reconciles when the sums differ by no more than this
# much in EITHER sense: an absolute difference of _REL_TOL (a floor, so
# near-zero totals are not failed by float summation noise) OR a
# relative difference of _REL_TOL (float summation order differs across
# groupbys; anything larger on both scales is a real discrepancy, not
# rounding). The floor means a large relative change in a tiny total
# still reconciles — by design; see SKILL.md.
_REL_TOL = 1e-6
# Cap any single list in the rendered report so the report stays a
# one-glance summary even for wide tables.
_MAX_LISTED = 8


def profile_frame(df):
    """Profile one frame: row count, per-column dtype/nulls, duplicate rows.

    Duplicate rows follow pandas ``duplicated`` semantics: rows whose
    missing values sit in the same positions count as duplicates of each
    other. A column whose label appears more than once cannot be
    profiled individually (``df[name]`` would return a DataFrame, not a
    Series), so it is marked ``duplicated_label`` and left to the caller
    to surface as not checked rather than crashing or borrowing one
    copy's numbers.

    Known limitation: profile keys are ``str(name)``, so two distinct
    columns whose labels stringify alike (``1`` and ``"1"``) collide
    into a single entry below. Not handled — the report format has no
    way to tell them apart either.
    """
    columns = {}
    labels = list(df.columns)
    for position, name in enumerate(labels):
        key = str(name)
        if labels.count(name) > 1:
            columns[key] = {
                "dtype": "duplicated label",
                "nulls": 0,
                "duplicated_label": True,
            }
            continue
        series = df.iloc[:, position]
        columns[key] = {
            "dtype": str(series.dtype),
            "nulls": int(series.isna().sum()),
        }
    return {
        "rows": int(len(df)),
        "columns": columns,
        "duplicate_rows": int(df.duplicated().sum()),
    }


def _key_stats(df, keys):
    """Duplication statistics for a join-key column set in one frame."""
    present = [k for k in keys if k in df.columns]
    if len(present) != len(keys) or not keys:
        return None
    key_frame = df[list(keys)]
    duplicated_rows = int(key_frame.duplicated(keep=False).sum())
    if len(key_frame):
        max_multiplicity = int(
            key_frame.groupby(list(keys), dropna=False).size().max()
        )
    else:
        max_multiplicity = 0
    return {
        "rows_in_duplicated_keys": duplicated_rows,
        "distinct_keys": int(len(key_frame.drop_duplicates())),
        "max_multiplicity": max_multiplicity,
    }


def _total_check(before, after, column):
    """Reconcile one numeric column's sum across the two frames.

    Anything that would make the comparison meaningless is reported as
    not checked instead of being forced into a verdict: a duplicated
    column label, a complex dtype (whose "sum" is not a real total),
    a side with no numeric observations at all (an all-null column sums
    to 0.0 and would false-reconcile), or a non-finite sum (an infinity
    or overflow makes the difference NaN and would false-alarm).
    """
    if column not in before.columns:
        return {"status": "not_checked", "reason": "missing from the before table"}
    if column not in after.columns:
        return {"status": "not_checked", "reason": "missing from the after table"}
    if list(before.columns).count(column) > 1 or list(after.columns).count(column) > 1:
        return {
            "status": "not_checked",
            "reason": "duplicated column label in one of the tables",
        }
    series_before = before[column]
    series_after = after[column]
    if not (
        pd.api.types.is_numeric_dtype(series_before)
        and pd.api.types.is_numeric_dtype(series_after)
    ):
        return {"status": "not_checked", "reason": "not numeric in both tables"}
    if pd.api.types.is_complex_dtype(series_before) or pd.api.types.is_complex_dtype(
        series_after
    ):
        return {
            "status": "not_checked",
            "reason": "complex values cannot be reconciled as a total",
        }
    observations_before = int(series_before.count())
    observations_after = int(series_after.count())
    if not observations_before or not observations_after:
        return {
            "status": "not_checked",
            "reason": "no numeric observations in one of the tables",
        }
    sum_before = float(series_before.sum(skipna=True))
    sum_after = float(series_after.sum(skipna=True))
    if not (np.isfinite(sum_before) and np.isfinite(sum_after)):
        return {"status": "not_checked", "reason": "non-finite total"}
    diff = sum_after - sum_before
    scale = abs(sum_before)
    rel = abs(diff) / scale if scale else (0.0 if diff == 0 else np.inf)
    return {
        "status": "ok",
        "sum_before": sum_before,
        "sum_after": sum_after,
        "diff": diff,
        "rel_diff": float(rel),
        "observations_before": observations_before,
        "observations_after": observations_after,
        "reconciles": bool(abs(diff) <= _REL_TOL or rel <= _REL_TOL),
    }


def compare_frames(before, after, join_keys=None, total_columns=None):
    """Diff ``after`` against ``before`` and return the report dict.

    ``join_keys``: columns the transformation joined on — duplicated keys
    are reported for both frames so a fan-out (the after frame repeating
    keys the before frame held once) is visible. ``total_columns``:
    numeric columns whose sums must survive the transformation (an
    aggregation that partitions the source, a filter that should not drop
    value); each is reconciled or reported as not checked, with the reason.
    """
    prof_before = profile_frame(before)
    prof_after = profile_frame(after)
    cols_before = prof_before["columns"]
    cols_after = prof_after["columns"]
    shared = sorted(set(cols_before) & set(cols_after))
    duplicated_labels = sorted(
        name
        for name in set(cols_before) | set(cols_after)
        if cols_before.get(name, {}).get("duplicated_label")
        or cols_after.get(name, {}).get("duplicated_label")
    )
    checkable = [name for name in shared if name not in duplicated_labels]

    # Net change only: the after count minus the before count, signed.
    # Rows are not tracked, so this cannot attribute nulls to rows — a
    # column can show no net change while individual rows gained nulls
    # that dropped null-carrying rows offset. See SKILL.md.
    null_count_change = {}
    for name in checkable:
        delta = cols_after[name]["nulls"] - cols_before[name]["nulls"]
        if delta != 0:
            null_count_change[name] = delta
    new_column_nulls = {
        name: cols_after[name]["nulls"]
        for name in sorted(set(cols_after) - set(cols_before))
        if cols_after[name]["nulls"] > 0
        and not cols_after[name].get("duplicated_label")
    }
    dtype_changes = {
        name: (cols_before[name]["dtype"], cols_after[name]["dtype"])
        for name in checkable
        if cols_before[name]["dtype"] != cols_after[name]["dtype"]
    }

    report = {
        "rows_before": prof_before["rows"],
        "rows_after": prof_after["rows"],
        "row_delta": prof_after["rows"] - prof_before["rows"],
        "columns_added": sorted(set(cols_after) - set(cols_before)),
        "columns_removed": sorted(set(cols_before) - set(cols_after)),
        "dtype_changes": dtype_changes,
        "null_count_change": null_count_change,
        "new_column_nulls": new_column_nulls,
        "duplicated_labels": duplicated_labels,
        "duplicate_rows_before": prof_before["duplicate_rows"],
        "duplicate_rows_after": prof_after["duplicate_rows"],
        "join_keys": None,
        "totals": {},
    }
    if join_keys:
        if any(
            list(before.columns).count(k) > 1 or list(after.columns).count(k) > 1
            for k in join_keys
        ):
            stats_before = stats_after = None
            duplicated_key_label = True
        else:
            stats_before = _key_stats(before, list(join_keys))
            stats_after = _key_stats(after, list(join_keys))
            duplicated_key_label = False
        if duplicated_key_label:
            report["join_keys"] = {
                "keys": [str(k) for k in join_keys],
                "status": "not_checked",
                "reason": "a join key label is duplicated in one of the tables",
            }
        elif stats_before is None or stats_after is None:
            report["join_keys"] = {
                "keys": [str(k) for k in join_keys],
                "status": "not_checked",
                "reason": "a join key is missing from one of the tables",
            }
        else:
            report["join_keys"] = {
                "keys": [str(k) for k in join_keys],
                "status": "ok",
                "before": stats_before,
                "after": stats_after,
                # Fan-out is either signal: more rows sitting in
                # duplicated keys, or some key repeated more times
                # than any key was before (a pure multiplicity rise
                # can hide behind an unchanged duplicated-row count
                # when another key's duplicates disappear).
                "fanout": bool(
                    stats_after["rows_in_duplicated_keys"]
                    > stats_before["rows_in_duplicated_keys"]
                    or stats_after["max_multiplicity"]
                    > stats_before["max_multiplicity"]
                ),
            }
    for column in total_columns or []:
        report["totals"][str(column)] = _total_check(before, after, column)
    return report


def _listed(names):
    names = list(names)
    if len(names) <= _MAX_LISTED:
        return ", ".join(names) if names else "none"
    return ", ".join(names[:_MAX_LISTED]) + f", +{len(names) - _MAX_LISTED} more"


def _fmt_number(value):
    return f"{value:,.2f}"


def format_report(report, before_name="before", after_name="after"):
    """Render a ``compare_frames`` report as compact, deterministic text."""
    lines = [f"Transform check — {before_name} → {after_name}"]
    lines.append(
        f"rows: {report['rows_before']:,} → {report['rows_after']:,} "
        f"({report['row_delta']:+,})"
    )
    type_changes = report["dtype_changes"]
    type_text = (
        ", ".join(
            f"{name} {old} → {new}"
            for name, (old, new) in sorted(type_changes.items())
        )
        if type_changes
        else "none"
    )
    lines.append(
        f"columns: added [{_listed(report['columns_added'])}]; "
        f"removed [{_listed(report['columns_removed'])}]; "
        f"type changes: {type_text}"
    )
    changes = report["null_count_change"]
    if changes:
        lines.append(
            "net null-count change: "
            + ", ".join(
                f"{name} {count:+,}" for name, count in sorted(changes.items())
            )
        )
    else:
        lines.append(
            "net null-count change: none in shared columns (net figure "
            "only — offsetting gains and drops would not show)"
        )
    if report["duplicated_labels"]:
        lines.append(
            "columns with duplicated labels (not checked): "
            + _listed(report["duplicated_labels"])
        )
    if report["new_column_nulls"]:
        lines.append(
            "new columns with nulls: "
            + ", ".join(
                f"{name} {count:,}"
                for name, count in sorted(report["new_column_nulls"].items())
            )
        )
    lines.append(
        f"duplicate rows: {report['duplicate_rows_before']:,} → "
        f"{report['duplicate_rows_after']:,}"
    )
    keys = report["join_keys"]
    if keys is not None:
        label = ", ".join(keys["keys"])
        if keys["status"] != "ok":
            lines.append(f"join keys [{label}]: not checked ({keys['reason']})")
        else:
            line = (
                f"join keys [{label}]: rows in duplicated keys "
                f"{keys['before']['rows_in_duplicated_keys']:,} → "
                f"{keys['after']['rows_in_duplicated_keys']:,}; "
                f"max multiplicity {keys['before']['max_multiplicity']} → "
                f"{keys['after']['max_multiplicity']}"
            )
            if keys["fanout"]:
                line += (
                    " — possible fan-out: the after table repeats keys "
                    "the before table held fewer times"
                )
            lines.append(line)
    for column, total in report["totals"].items():
        if total["status"] != "ok":
            lines.append(f"total {column}: not checked ({total['reason']})")
        elif total["reconciles"]:
            lines.append(
                f"total {column}: {_fmt_number(total['sum_before'])} → "
                f"{_fmt_number(total['sum_after'])} — reconciles"
            )
        else:
            lines.append(
                f"total {column}: {_fmt_number(total['sum_before'])} → "
                f"{_fmt_number(total['sum_after'])} "
                f"({total['diff']:+,.2f}) — DOES NOT RECONCILE"
            )
    return "\n".join(lines)
