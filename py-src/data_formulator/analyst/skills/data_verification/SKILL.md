---
name: data_verification
description: Verify a data transformation with deterministic checks (row counts, duplicates, nulls, totals) and report only what was actually checked.
when_to_use: >-
  After deriving, cleaning, joining, aggregating or filtering a table the user
  will rely on; when a result's size or values look surprising; or when the user
  asks whether a transformation is correct.
always_on: false
tools:
  - verify_transform
actions: []
---

# Data verification

A transformation is not done when the code runs; it is done when cheap
deterministic checks confirm the result is the one intended. The checks are
arithmetic, not judgment: row counts, duplicates, nulls, totals. Run them in
the same flow as the work — they add seconds, not turns.

## Two ways to check

**In the same Python call (preferred).** When `execute_python_script` or a
`visualize` transform builds a result from a frame you still hold, append the
quick-check block below to that same script, passing the input frame, the
result frame, the join keys and any total columns. It prints the report into
the same output you already read — no extra call.

```python
def quick_check(before, after, join_keys=None, total_columns=None):
    # Every check is guarded the way the verify_transform helper guards
    # it: anything that cannot be computed prints "not checked" for that
    # item instead of raising — this block is appended to a working
    # script, and a failed check must never kill a valid transform.
    import math

    import pandas as pd

    def _column(frame, name):
        # A duplicated label makes frame[name] a DataFrame, not a Series.
        if list(frame.columns).count(name) > 1:
            return None
        return frame[name]

    lines = [f"rows: {len(before):,} -> {len(after):,} ({len(after) - len(before):+,})"]
    shared = [c for c in dict.fromkeys(before.columns) if c in after.columns]
    changed = {}
    for c in shared:
        b, a = _column(before, c), _column(after, c)
        if b is None or a is None:
            continue
        delta = int(a.isna().sum()) - int(b.isna().sum())
        if delta != 0:
            changed[c] = delta
    lines.append("net null-count change: " + (", ".join(f"{c} {n:+,}" for c, n in sorted(changed.items())) or "none (net figure only)"))
    lines.append(f"duplicate rows: {int(before.duplicated().sum()):,} -> {int(after.duplicated().sum()):,}")
    for keys in ([list(join_keys)] if join_keys else []):
        if any(k not in before.columns or k not in after.columns for k in keys):
            lines.append(f"join keys {keys}: not checked (a join key is missing from one of the tables)")
            continue
        if any(list(before.columns).count(k) > 1 or list(after.columns).count(k) > 1 for k in keys):
            lines.append(f"join keys {keys}: not checked (a join key label is duplicated in one of the tables)")
            continue
        b = int(before.duplicated(subset=keys, keep=False).sum())
        a = int(after.duplicated(subset=keys, keep=False).sum())
        mb = int(before.groupby(keys, dropna=False).size().max()) if len(before) else 0
        ma = int(after.groupby(keys, dropna=False).size().max()) if len(after) else 0
        fanout = a > b or ma > mb
        lines.append(f"join keys {keys}: rows in duplicated keys {b:,} -> {a:,}; max multiplicity {mb} -> {ma}" + (" — possible fan-out" if fanout else ""))
    for c in (total_columns or []):
        label = f"total {c}: "
        if c not in before.columns:
            lines.append(label + "not checked (missing from the before table)")
            continue
        if c not in after.columns:
            lines.append(label + "not checked (missing from the after table)")
            continue
        b, a = _column(before, c), _column(after, c)
        if b is None or a is None:
            lines.append(label + "not checked (duplicated column label in one of the tables)")
            continue
        if not (pd.api.types.is_numeric_dtype(b) and pd.api.types.is_numeric_dtype(a)):
            lines.append(label + "not checked (not numeric in both tables)")
            continue
        if pd.api.types.is_complex_dtype(b) or pd.api.types.is_complex_dtype(a):
            lines.append(label + "not checked (complex values cannot be reconciled as a total)")
            continue
        if not int(b.count()) or not int(a.count()):
            lines.append(label + "not checked (no numeric observations in one of the tables)")
            continue
        sb, sa = float(b.sum(skipna=True)), float(a.sum(skipna=True))
        if not (math.isfinite(sb) and math.isfinite(sa)):
            lines.append(label + "not checked (non-finite total)")
            continue
        diff = sa - sb
        rel = abs(diff) / abs(sb) if sb else (0.0 if diff == 0 else math.inf)
        ok = abs(diff) <= 1e-6 or rel <= 1e-6
        lines.append(label + f"{sb:,.2f} -> {sa:,.2f} " + ("(reconciles)" if ok else "(DOES NOT RECONCILE)"))
    print("\n".join(lines))
```

**After the fact.** When the input and the result already exist as session
tables, call `verify_transform(before_table, after_table, join_keys,
total_columns)`. It runs the full check set (also column and type changes)
in the sandbox and returns the same kind of report.

## Reading the report

- **Rows.** A filter explains a drop, a join explains growth up to the
  match rate. Growth you cannot explain is the finding.
- **Join keys / fan-out.** Fan-out is flagged when the after table puts
  more rows in duplicated keys than the before table had, or repeats some
  key more times than any key was repeated before (maximum multiplicity).
  Either signal means the other side of the join had duplicates and every
  measure downstream is inflated. Fix the join (deduplicate the other
  side, or aggregate first) — do not present the result as correct.
- **Net null-count change.** This is a net figure for the whole column:
  the after null count minus the before null count. A rise is real — the
  column gained that many nulls overall (unmatched keys from a join,
  values that did not parse in a cast). But a net figure cannot prove
  that no row gained a null: rows are not tracked, so rows that gained
  nulls can be offset by dropped rows that carried nulls, and the column
  can show zero or negative change while individual rows did gain nulls.
  When it matters which rows gained nulls, compare per key, not per
  column. Name the count, not just the column.
- **Duplicate rows.** Counted with pandas semantics: rows whose missing
  values sit in the same positions count as duplicates of each other.
- **Totals.** A sum that should survive an aggregation or filter but does
  not reconcile means rows were dropped, duplicated, or revalued. Find out
  which before answering from the table. A total reconciles when the sums
  differ by at most 1e-6 absolutely or 1e-6 relatively — the absolute
  floor keeps float noise from failing tiny totals, which also means a
  large relative change in a near-zero total reconciles by design; eyeball
  near-zero totals yourself. A total with no numeric observations, a
  non-finite sum, or a complex column is reported not checked, never
  reconciled.
- A check that comes back **not checked** (missing or non-numeric column)
  was not verified — say so; do not round it up to "verified".

## Reporting and honesty

- Quote only numbers a check actually printed. Never invent a column,
  value, unit, or total, and never infer a full-population figure from a
  preview sample.
- In your reply, one line carries the outcome: what was checked and the
  headline numbers, e.g. "Verified: 1,000 → 1,000 rows after the left
  join on `customer_id` (no fan-out); `amount` totals reconcile; the net
  null count for `region` rose by 12 (the unmatched rows)."
- If a check fails, say so plainly and fix the transformation or disclose
  the discrepancy — never bury a failed check under a confident summary.
- If the checks could not run (table not materialized, code error), say
  the result is **not verified**. Claiming verification that did not happen
  is worse than skipping it.

## Worked example

Joining `orders` (1,000 rows) to `customers` on `customer_id`, where one
account — which has 12 orders — is listed twice in `customers` (two
head-office rows):

```
rows: 1,000 -> 1,012 (+12)
join keys ['customer_id']: rows in duplicated keys 12 -> 24; max multiplicity 12 -> 24 — possible fan-out
total amount: 152,340.50 -> 154,102.00 (DOES NOT RECONCILE)
```

The account's 12 orders already shared the key in `orders` (hence 12, not
0, before the join); each then matched both `customers` rows, so those 12
orders were duplicated — 12 extra rows, and their amounts (1,761.50 in
total) counted twice. The right move is to deduplicate `customers` (or
aggregate it to one row per `customer_id`), re-run, and only then answer —
reporting "1,000 → 1,000 rows; totals reconcile" once the re-check passes.
