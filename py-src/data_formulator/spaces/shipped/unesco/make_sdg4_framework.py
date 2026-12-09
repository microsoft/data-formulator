"""Snapshot the SDG 4 framework from the UIS Data Browser into sdg4_framework.csv and sdg4_series.csv (maintainers).

The bulk SDG download names its series (SDG_LABEL.csv) but neither links them to SDG 4 indicator numbers
(4.1.1, ...) nor names every series it has data for. The UIS Data Browser does both, from two files it loads
from UIS's API for a data version:

- ``frameworks/UIS-SDG4Monitoring/definition-en.json``: the SDG 4 targets and indicators, in order, with UIS's
  short name and description of each;
- ``indicators/indicator-definitions-en.json``: every series, with its name, whether it is an indicator's main
  series or one of its breakdowns (sex, location, wealth, ...), and the framework items it belongs to.

This writes, beside it:

- ``sdg4_framework.csv``: one row per SDG 4 indicator: sdg_indicator, target, target_name, indicator_name,
  description;
- ``sdg4_series.csv``: one row per series in the SDG 4 framework: indicator_id, name, sdg_indicator,
  main_series.

build.py reads them, so installs do not depend on these files staying where they are. Run it again with each
new UIS education release (see README.md):

    uv run python py-src/data_formulator/spaces/shipped/unesco/make_sdg4_framework.py [--version <UIS version>]
"""

from __future__ import annotations

import argparse
import csv
import json
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
API = "https://api.uis.unesco.org/api"
FRAMEWORK_ID = "UIS-SDG4Monitoring"
# UIS ids its framework items "i4.1.1" (indicators) and "t4.1" (targets); one is "i.4.5.1".
PARITY = "4.5.1"
# Indicators the framework leaves without a name or description: the official UN SDG indicator wording.
MISSING = {
    "4.3.1": ("Participation in education and training",
              "Participation rate of youth and adults in formal and non-formal education and training in the "
              "previous 12 months, by sex"),
}


def fetch(url: str):
    with urllib.request.urlopen(url, timeout=120) as response:
        return json.load(response)


def item_code(item_id: str | None, kind: str) -> str | None:
    """``i4.1.1`` -> ``4.1.1`` for kind ``i`` (indicators), ``t4.1`` -> ``4.1`` for ``t``; None for other items."""
    code = (item_id or "").removeprefix(kind).lstrip(".")
    return code if (item_id or "").startswith(kind) and code.startswith("4.") else None


def framework_rows(framework: dict) -> list[dict[str, str]]:
    rows = []
    for target in framework["items"]:
        target_code = item_code(target["id"], "t")
        for item in target.get("children") or []:
            if target_code and (code := item_code(item["id"], "i")):
                name, description = MISSING.get(code, ("", ""))
                rows.append({"sdg_indicator": code, "target": target_code, "target_name": target.get("subTitle") or "",
                             "indicator_name": (item.get("subTitle") or "").strip() or name,
                             "description": " ".join((item.get("description") or "").split()) or description})
    return rows


def series_rows(definitions: list[dict]) -> list[dict[str, str]]:
    rows = {}
    for group in definitions:
        for main in group.get("mainIndicators") or []:
            for series in [main, *(main.get("subIndicators") or [])]:
                tags = [tag for tag in series.get("frameworkTags") or [] if tag.get("frameworkId") == FRAMEWORK_ID]
                if not tags:
                    continue
                # Also in the framework: government spending (SDG 1.a.2), kept for its name with no SDG 4 indicator.
                codes = {code for tag in tags if (code := item_code(tag.get("level2"), "i"))}
                # A parity index of another indicator's series is tagged with both: it belongs to that indicator.
                code = min(codes - {PARITY}) if codes - {PARITY} else (PARITY if codes else "")
                rows[series["id"]] = {"indicator_id": series["id"], "name": " ".join(series["name"].split()),
                                      "sdg_indicator": code, "main_series": str(series is main and bool(code)).lower()}
    return [rows[key] for key in sorted(rows)]


def write(path: Path, rows: list[dict[str, str]]) -> None:
    with open(path, "w", newline="", encoding="utf-8") as out:
        writer = csv.DictWriter(out, fieldnames=list(rows[0]))
        writer.writeheader()
        writer.writerows(rows)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--version", help="UIS data version (default: the current one)")
    args = parser.parse_args()
    version = args.version or fetch(f"{API}/public/versions/default")["version"]
    resources = f"{API}/data-browser/resources/{version}"
    framework = framework_rows(fetch(f"{resources}/frameworks/{FRAMEWORK_ID}/definition-en.json"))
    series = series_rows(fetch(f"{resources}/indicators/indicator-definitions-en.json"))
    write(HERE / "sdg4_framework.csv", framework)
    write(HERE / "sdg4_series.csv", series)
    covered = {row["sdg_indicator"] for row in series if row["sdg_indicator"]}
    print(f"UIS version {version}: {len(framework)} SDG 4 indicators, {len(series)} series; "
          f"indicators without series: {sorted({row['sdg_indicator'] for row in framework} - covered) or 'none'}")


if __name__ == "__main__":
    main()
