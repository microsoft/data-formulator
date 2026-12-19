# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""Install the UIS space (``unesco``) into the spaces folder; see ../README.md.

Downloads the UIS Bulk Data Download Service zips and background PDFs (each dataset from its
latest release, see RELEASES), turns them into one Data Formulator session per dataset (starter)
in profile.yaml, then one session per example analysis (story): its dataset plus the story's
seed from stories/<id>/ (a question, its answer, tables, and map or app; see make_stories.py).
It installs those sessions with profile.yaml, the front-page images (assets/) and the UN world boundaries its maps
draw (profile ``boundaries``; ../../un_boundaries.py) into
``<spaces dir>/unesco/`` (default ``DF_SPACES_DIR``, ``~/.data_formulator/site-content``). No AI
models are involved.

Data Formulator runs ``install()`` when a local user installs the space from its page; from a
checkout, run this file:

    uv run python py-src/data_formulator/spaces/shipped/unesco/build.py                  # everything
    uv run python py-src/data_formulator/spaces/shipped/unesco/build.py --only culture   # rebuild one dataset
    uv run python py-src/data_formulator/spaces/shipped/unesco/build.py --spaces-dir /srv/df-spaces
"""

from __future__ import annotations

import argparse
import os
import re
import shutil
import sys
import tempfile
import urllib.request
import zipfile
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Callable

import duckdb
import pyarrow as pa
import yaml

from data_formulator.datalake.workspace_manager import WorkspaceManager
from data_formulator.spaces import spaces_dir, un_boundaries
from data_formulator.spaces.builder import (InstallError, build_stories, dataset_state, finish, folder_source,
                                           save_session)

HERE = Path(__file__).resolve().parent
SPACE_ID = "unesco"
PROFILE = HERE / "profile.yaml"
# Front-page images, laid out as the profile names them (relative to the release folder).
ASSETS = HERE / "assets"
# Story seeds: stories/<story id>/state.json, the parquet files of its tables and files/ (its map or app).
STORIES = HERE / "stories"
# ISO 3166-1 alpha-3 → numeric, the country ids of the world map Flint draws choropleths on.
ISO_NUMERIC = HERE / "iso3166_numeric.csv"
# The SDG 4 framework, snapshot from the UIS Data Browser by make_sdg4_framework.py: its 39 indicators in order,
# and each series' SDG 4 indicator, main-series flag and name (the bulk label file leaves many unnamed).
SDG4_FRAMEWORK = HERE / "sdg4_framework.csv"
SDG4_SERIES = HERE / "sdg4_series.csv"
BASE_URL = "https://download.uis.unesco.org/bdds/"

# Bulk dataset code -> (table prefix, display name, display name of its `<prefix>_indicators` table).
# The indicators table lists every indicator, so its name says it is the whole catalog, not a query result.
DATASETS = {
    "SDG": ("sdg4", "Education: Sustainable Development Goal 4 (SDG 4) global and thematic indicators",
            "All SDG 4 education indicators (catalog)"),
    "OPRI": ("opri", "Education: other policy-relevant indicators (OPRI)", "All OPRI education indicators (catalog)"),
    "SCN-SDG": ("rd_sdg", "Science: Sustainable Development Goal 9.5 (SDG 9.5) research and development",
                "All SDG 9.5 R&D indicators (catalog)"),
    "SCN-OPRI": ("rd_opri", "Science: other policy-relevant R&D indicators", "All other R&D indicators (catalog)"),
    "SDG11": ("sdg11", "Culture: Sustainable Development Goal 11.4 (SDG 11.4) expenditure on cultural and natural "
              "heritage", "All SDG 11.4 heritage indicators (catalog)"),
    "DEM": ("dem", "Demographic and socio-economic indicators", "All demographic indicators (catalog)"),
}
# Table name -> the name the app shows for it (tables not listed show their name).
DISPLAY_NAMES = {f"{prefix}_indicators": catalog for prefix, _, catalog in DATASETS.values()} | {
    "sdg4_framework": "SDG 4 indicators: the official list (framework)"}

# Bulk dataset code -> the UIS release folder it is downloaded from (<BASE_URL><release>/<code>.zip). UIS updates
# datasets on their own schedules: one not in a newer release keeps its last one.
RELEASES = {"SDG": "202611", "OPRI": "202611", "DEM": "202611",
            "SCN-SDG": "202602", "SCN-OPRI": "202602", "SDG11": "202602"}

# Background notes: local name -> (release folder, download name)
DOCS = {
    "education-background.pdf": ("202611", "UIS-Data-Release-Background-Doc-EN-Nov-2026.pdf"),
    "science-background.pdf": ("202602", "UIS-RD-Database-Background-Information SDG 9.5-EN-Feb-2026.pdf"),
    "culture-background.pdf": ("202602", "UIS-CLT-Database-Background-Information SDG 11.4.1-EN-Feb-2026.pdf"),
}
MONTHS = ("January", "February", "March", "April", "May", "June", "July", "August", "September", "October",
          "November", "December")

# Starter id -> bulk datasets and background notes it carries (DEM is added to every starter)
STARTERS = {
    "education-sdg4": (["SDG"], ["education-background.pdf"]),
    "education-opri": (["OPRI"], ["education-background.pdf"]),
    "science": (["SCN-SDG", "SCN-OPRI"], ["science-background.pdf"]),
    "culture": (["SDG11"], ["culture-background.pdf"]),
}

FLAGS = """\
Every value row carries two UIS flags (empty when not applicable):

- `magnitude` describes the nature of the value:
  - `NIL`: the value is 0 and means nil.
  - `NA`: the value is 0 but the data point is not applicable to that country; exclude it from averages.
  - `SUPP`: suppressed at the country's request; the value is empty.
  - `LOWREL`: numeric but of low reliability; flag it when you use it.
  - `INCLUDED`: empty; the data is included in another data point.
  - `INCLUDES`: numeric and includes data from another data point.
- `qualifier` describes who produced the value:
  - `NAT_EST`: national estimate.
  - `UIS_EST`: estimate produced by the UNESCO Institute for Statistics.
"""


def raw_path(raw: Path, name: str) -> Path:
    """Where a download is cached: ``<raw>/<release>/<name>``, so a new release never reuses an older file."""
    release = DOCS[name][0] if name in DOCS else RELEASES[name.removesuffix(".zip")]
    return raw / release / name


def release_name(release: str) -> str:
    """A release folder as people say it: ``202611`` -> ``November 2026``."""
    return f"{MONTHS[int(release[4:]) - 1]} {release[:4]}"


def starter_release(starter_id: str) -> str:
    """The release a dataset's values come from (its own bulk datasets, not the shared demographic one)."""
    codes, _ = STARTERS[starter_id]
    return release_name(max(RELEASES[code] for code in codes))


def _cached_is_current(path: Path, url: str) -> bool:
    """Whether the cached download is still the file UIS serves: UIS sometimes replaces a release's files in place
    (the November 2026 SDG.zip, to complete its labels). Kept when UIS cannot be reached."""
    try:
        with urllib.request.urlopen(urllib.request.Request(url, method="HEAD"), timeout=60) as response:
            size, modified = response.headers.get("Content-Length"), response.headers.get("Last-Modified")
    except OSError:
        return True
    stat = path.stat()
    if size and int(size) != stat.st_size:
        return False
    return not modified or parsedate_to_datetime(modified).timestamp() <= stat.st_mtime


def download(raw: Path) -> None:
    targets = {f"{code}.zip": (release, f"{code}.zip") for code, release in RELEASES.items()} | DOCS
    for local, (release, remote) in targets.items():
        path = raw_path(raw, local)
        url = f"{BASE_URL}{release}/{urllib.request.quote(remote)}"
        if path.exists() and _cached_is_current(path, url):
            continue
        path.parent.mkdir(parents=True, exist_ok=True)
        _log(f"downloading {url}")
        partial = path.with_name(path.name + ".part")
        with urllib.request.urlopen(url) as response, open(partial, "wb") as out:
            shutil.copyfileobj(response, out)
            modified = response.headers.get("Last-Modified")
        partial.replace(path)
        # Dated as UIS dates it, so a later replacement is newer than the cached copy.
        if modified:
            stamp = parsedate_to_datetime(modified).timestamp()
            os.utime(path, (stamp, stamp))


def extract(raw: Path, work: Path, code: str) -> Path:
    target = work / code
    if not target.exists():
        with zipfile.ZipFile(raw_path(raw, f"{code}.zip")) as archive:
            archive.extractall(target)
    return target


def csv(folder: Path, code: str, part: str) -> Path | None:
    path = folder / f"{code}_{part}.csv"
    return path if path.is_file() else None


def readme(folder: Path) -> Path | None:
    return next(iter(sorted(folder.glob("*README*.md"))), None)


def read_csv(path: Path) -> str:
    return f"read_csv('{path.as_posix()}', header=true, all_varchar=true)"


def write_table(con, workspace, name: str, sql: str, description: str) -> int:
    table: pa.Table = con.sql(sql).arrow()
    if hasattr(table, "read_all"):
        table = table.read_all()
    meta = workspace.write_parquet_from_arrow(table, name)
    meta.description = description
    workspace.add_table_metadata(meta)
    return table.num_rows


def dataset_tables(con, workspace, folder: Path, code: str) -> list[tuple[str, int, str]]:
    prefix, title, _ = DATASETS[code]
    country = csv(folder, code, "COUNTRY")
    label = csv(folder, code, "LABEL")
    national = csv(folder, code, "DATA_NATIONAL")
    regional = csv(folder, code, "DATA_REGIONAL")
    metadata = csv(folder, code, "METADATA")
    written = []

    con.execute(f"create or replace temp view labels as select trim(indicator_id) as indicator_id, "
                f"trim(indicator_label_en) as indicator from {read_csv(label)}")
    con.execute(f"create or replace temp view national as select trim(indicator_id) as indicator_id, country_id, "
                f"try_cast(year as integer) as year, try_cast(value as double) as value, "
                f"nullif(trim(magnitude), '') as magnitude, nullif(trim(qualifier), '') as qualifier "
                f"from {read_csv(national)}")

    name = f"{prefix}_indicators"
    sdg4 = code == "SDG"
    description = (f"{title}: the full indicator catalog, one row per indicator with its label and national coverage "
                   f"(countries with data, first and last year, number of values). Search `indicator` "
                   f"to find indicator_id values for {prefix}_national"
                   + (f" and {prefix}_regional." if regional else ".")
                   + (" sdg_indicator is the SDG 4 indicator a series belongs to (4.1.1, ...; parity indices are "
                      "4.5.1), and main_series marks an indicator's main series, not its breakdowns by sex, "
                      "location, wealth and so on (see sdg4_framework)." if sdg4 else ""))
    # Every series with a label or data: UIS's label file does not name every series it has data for, so the
    # SDG 4 framework snapshot names the rest.
    if sdg4:
        con.execute(f"create or replace temp view series as select indicator_id, name, "
                    f"nullif(sdg_indicator, '') as sdg_indicator, main_series = 'true' as main_series "
                    f"from {read_csv(SDG4_SERIES)}")
    else:
        con.execute("create or replace temp view series as select null::varchar as indicator_id, "
                    "null::varchar as name where false")
    rows = write_table(con, workspace, name, f"""
        with ids as (select indicator_id from labels union select indicator_id from national),
             stats as (select indicator_id, count(distinct country_id) as countries, min(year) as first_year,
                              max(year) as last_year, count(value) as value_count
                       from national group by all)
        select i.indicator_id, coalesce(l.indicator, s.name, i.indicator_id) as indicator,
               {"s.sdg_indicator, coalesce(s.main_series, false) as main_series," if sdg4 else ""}
               coalesce(t.countries, 0) as countries, t.first_year, t.last_year,
               coalesce(t.value_count, 0) as value_count
        from ids i left join labels l using (indicator_id) left join series s using (indicator_id)
             left join stats t using (indicator_id)
        order by i.indicator_id""", description)
    written.append((name, rows, description))

    if sdg4:
        name = "sdg4_framework"
        description = ("The 39 SDG 4 global and thematic indicators in UIS's order, from the UIS Data Browser's SDG 4 "
                       "monitoring framework: sdg_indicator (4.1.1, ...), target and target_name, indicator_name, "
                       "UIS's description, and main_series, the indicator's main series with national data "
                       "(indicator_id values, comma-separated; 4.5.1, parity indices, has none: its series are the "
                       "parity indices of the others). countries and last_year cover all its series. Find an "
                       "indicator's series in sdg4_indicators by sdg_indicator, not by matching labels.")
        rows = write_table(con, workspace, name, f"""
            with data as (select s.sdg_indicator, s.indicator_id, s.main_series, n.country_id, n.year
                          from series s join national n using (indicator_id))
            select f.sdg_indicator, f.target, f.target_name, f.indicator_name, f.description,
                   string_agg(distinct d.indicator_id, ', ' order by d.indicator_id)
                       filter (where d.main_series) as main_series,
                   count(distinct d.country_id) as countries, max(d.year) as last_year
            from {read_csv(SDG4_FRAMEWORK)} f left join data d using (sdg_indicator)
            group by all order by f.sdg_indicator""", description)
        written.append((name, rows, description))

    name = f"{prefix}_national"
    description = (f"{title}: national values, one row per indicator_id, country and year. Join "
                   f"{prefix}_indicators on indicator_id for the label. magnitude and qualifier are UIS "
                   f"data flags (see the data guide).")
    rows = write_table(con, workspace, name, f"""
        select n.indicator_id, n.country_id, c.country_name_en as country, n.year, n.value,
               n.magnitude, n.qualifier
        from national n left join {read_csv(country)} c using (country_id)
        order by n.indicator_id, n.country_id, n.year""", description)
    written.append((name, rows, description))

    if regional:
        name = f"{prefix}_regional"
        description = (f"{title}: UIS regional and global aggregates, one row per indicator_id, region "
                       f"and year. region_group is the regional classification (SDG, WB income groups, "
                       f"UIS, ...). Prefer these official aggregates over averaging national values.")
        rows = write_table(con, workspace, name, f"""
            select trim(indicator_id) as indicator_id,
                   trim(split_part(region_id, ':', 1)) as region_group, region_id as region,
                   try_cast(year as integer) as year, try_cast(value as double) as value,
                   nullif(trim(magnitude), '') as magnitude, nullif(trim(qualifier), '') as qualifier
            from {read_csv(regional)} order by 1, 3, 4""", description)
        written.append((name, rows, description))

    if metadata:
        name = f"{prefix}_sources"
        description = (f"{title}: source notes per data point (indicator_id, country_id, year). A data "
                       f"point can have several rows; type tells what the note is (for example data "
                       f"source or data status).")
        rows = write_table(con, workspace, name, f"""
            select trim(indicator_id) as indicator_id, country_id, try_cast(year as integer) as year,
                   type, metadata as note
            from {read_csv(metadata)} order by 1, 2, 3""", description)
        written.append((name, rows, description))
    return written


def shared_tables(con, workspace, folders: dict[str, Path]) -> list[tuple[str, int, str]]:
    written = []
    countries = next(path for code, folder in folders.items() if (path := csv(folder, code, "COUNTRY")))
    description = ("UIS countries and territories: country_id (ISO 3166-1 alpha-3), the key for a world map, "
                   "English name, and map_id (ISO 3166-1 numeric), kept for older Choropleth charts.")
    rows = write_table(con, workspace, "countries", f"""
        select c.country_id, c.country_name_en as country, m.map_id
        from {read_csv(countries)} c left join read_csv_auto('{ISO_NUMERIC.as_posix()}') m using (country_id)
        order by 2""", description)
    written.append(("countries", rows, description))

    regions = next((path for code, folder in folders.items() if (path := csv(folder, code, "REGION"))), None)
    if regions:
        description = ("Membership of countries in regional groupings: region (as in the *_regional "
                       "tables), its region_group (SDG, WB, UNICEF, ...), country_id and country.")
        rows = write_table(con, workspace, "region_members", f"""
            select trim(split_part(region_id, ':', 1)) as region_group, region_id as region,
                   country_id, country_name_en as country
            from {read_csv(regions)} order by 1, 2, 4""", description)
        written.append(("region_members", rows, description))
    return written


def pdf_markdown(path: Path, title: str) -> str:
    from pypdf import PdfReader

    pages = []
    for number, page in enumerate(PdfReader(str(path)).pages, start=1):
        text = re.sub(r"[ \t]+\n", "\n", page.extract_text() or "")
        text = re.sub(r"\n{3,}", "\n\n", text).strip()
        if text:
            pages.append(f"## Page {number}\n\n{text}")
    return f"# {title}\n\nText extracted from the UIS PDF; page numbers follow the original.\n\n" + "\n\n".join(pages)


def data_guide(starter: dict, profile: dict, tables: list[tuple[str, int, str]], files: list[str]) -> str:
    regional = any(name.endswith("_regional") for name, _, _ in tables)
    framework = any(name == "sdg4_framework" for name, _, _ in tables)
    steps = [
        "Find the indicator first: search the `*_indicators` table's `indicator` label (case-insensitive, "
        "several words) and check `countries`, `first_year`, `last_year` and `value_count` before choosing one. "
        "Labels name the breakdown (both sexes, female, male, GPIA for the adjusted gender parity index, "
        "location, wealth quintile) and the unit.",
        *(["For SDG 4 indicator numbers (4.1.1, 4.c.2, ...), use `sdg4_framework` (the 39 indicators in order, with "
           "UIS's description and main series) and `sdg4_indicators.sdg_indicator`; never match labels to indicator "
           "numbers. `main_series` marks an indicator's main series (its breakdowns by sex, location, wealth and so "
           "on are not). Several indicators have more than one main series (4.1.2: primary, lower and upper "
           "secondary; 4.1.1: reading and mathematics at three stages), and UIS has no headline series among them: "
           "one cannot stand for the others. For the latest year with data, take the latest across all of an "
           "indicator's main series. For values, show each main series in its own column unless the question "
           "names one. 4.5.1 (parity indices) has no main series: its series "
           "are the parity indices of the other indicators."] if framework else []),
        "Filter the large `*_national`" + (" and `*_regional`" if regional else "") + " tables by indicator_id "
        "(and country or year) in SQL before loading anything into Python; some have millions of rows.",
        *(["Use the `*_regional` tables for regional and world figures; they are the official UIS aggregates."]
          if regional else ["There are no official regional aggregates here; say so if you aggregate national "
                            "values, and state which countries are included."]),
        "Coverage is sparse: when comparing countries, say which year each value is from (for example the "
        "latest year available since a cut-off).",
        "For a world map, use the map skill (`write_map`) with a choropleth keyed by `country_id` (ISO 3166-1 "
        "alpha-3, `keyType: iso3`); keep the country name in the table for the tooltip.",
        "Labels ending \"(modelled data)\" (indicator_id with `MOD`) are UIS modelled estimates, often beside an "
        "observed series: say which one you used, and call modelled values \"modelled estimates\" in the chart or "
        "map subtitle and in the answer.",
        "Cite the year range and \"UIS, {release} release\" with each result, with the indicator_id code(s) "
        "used in that source line (for example \"Source: UIS, {release} release; indicator CR.MOD.3\"). Keep "
        "titles and axis labels in plain words, and table and column names to your code.".format(
            release=starter_release(starter["id"])),
    ]
    lines = [
        f"# Data guide: {starter['title']}",
        "",
        f"Source: {profile['attribution'].strip()}",
        "",
        "## Tables",
        "",
        *[f"- `{name}` ({rows:,} rows): {description}" for name, rows, description in tables],
        "",
        "## How to answer questions",
        "",
        *[f"{number}. {step}" for number, step in enumerate(steps, start=1)],
        "",
        "## Data flags",
        "",
        FLAGS,
        "## Documents",
        "",
        *[f"- `{name}`" for name in files],
        "",
        "Use the README for the file structure and the background notes for methodology, data sources and "
        "country-specific notes (search them for a country or indicator name).",
        "",
    ]
    return "\n".join(lines)


def build_starter(starter: dict, profile: dict, raw: Path, work: Path, out: Path) -> Path:
    codes, docs = STARTERS[starter["id"]]
    codes = [*codes, "DEM"]
    folders = {code: extract(raw, work, code) for code in codes}
    manager = WorkspaceManager(work / "sessions")
    workspace = manager.create_and_open_workspace(starter["id"], "local:site-builder")
    con = duckdb.connect()

    tables = []
    for code in codes:
        tables += dataset_tables(con, workspace, folders[code], code)
    tables += shared_tables(con, workspace, folders)

    files = []
    for code in codes:
        if (path := readme(folders[code])):
            name = f"docs/{code} README.md"
            workspace.save_workspace_file(path.read_bytes(), name, "text/markdown")
            files.append(name)
    for doc in docs:
        path = raw_path(raw, doc)
        if path.is_file():
            name = f"docs/{doc.removesuffix('.pdf')}.md"
            title = (doc.removesuffix(".pdf").replace("-", " ").capitalize()
                     + f" (UIS, {release_name(DOCS[doc][0])})")
            workspace.save_workspace_file(pdf_markdown(path, title).encode("utf-8"), name, "text/markdown")
            files.append(name)
        else:
            _log(f"  skipping missing {doc}")
    guide = data_guide(starter, profile, tables, files)
    workspace.save_workspace_file(guide.encode("utf-8"), "UIS data guide.md", "text/markdown")

    # Its tables are the space's data folder (sources), as if loaded from it, so they refresh from it.
    connector_id, source_table = folder_source(profile, SPACE_ID, starter["id"])
    state = dataset_state(workspace, starter, [name for name, _, _ in tables], connector_id=connector_id,
                          source_table=source_table, loader_type="LocalFolderDataLoader", display_names=DISPLAY_NAMES)
    target = save_session(workspace, state, out / starter["file"])
    for name, rows, _ in tables:
        _log(f"  {name}: {rows:,} rows")
    return target


DEFAULT_RAW = Path.home() / ".cache" / "data-formulator" / "uis-raw"
_log: Callable[[str], None] = print


def install(root: Path | None = None, raw: Path | None = None, *, only: list[str] | None = None,
            rebuild: bool = False, download_missing: bool = True, log: Callable[[str], None] = print) -> Path:
    """Build and install the space into ``<spaces>/unesco/``; returns that folder.

    Dataset sessions already built are kept unless ``rebuild`` or ``only`` asks for them; story
    sessions are always assembled again. ``log`` receives one line per step.
    """
    global _log
    _log = log
    try:
        profile = yaml.safe_load(PROFILE.read_text(encoding="utf-8"))
        space = (root or spaces_dir()).expanduser() / SPACE_ID
        content = space / str(profile["release"])
        raw = raw or DEFAULT_RAW
        unknown = set(only or []) - {starter["id"] for starter in profile["starters"]}
        if unknown:
            raise InstallError(f"unknown datasets: {', '.join(sorted(unknown))}")
        starters = [starter for starter in profile["starters"] if not only or starter["id"] in only]
        todo = [starter for starter in starters if rebuild or only or not (content / starter["file"]).is_file()]

        if todo and download_missing:
            try:
                download(raw)
            except OSError as exc:
                raise InstallError(f"could not download the UIS data: {exc}") from exc
        with tempfile.TemporaryDirectory(prefix="uis-build-") as tmp:
            for starter in todo:
                log(f"building {starter['id']}")
                target = build_starter(starter, profile, raw, Path(tmp), content)
                log(f"  -> {target.name} ({target.stat().st_size / 2**20:.1f} MB)")
        for starter in starters:
            if starter not in todo:
                log(f"{starter['id']}: already built")

        with tempfile.TemporaryDirectory(prefix="uis-stories-") as tmp:
            build_stories(HERE, profile, starters, Path(tmp), content, log)
        install_boundaries(profile, content, download=download_missing, refresh=rebuild)
        return finish(HERE, profile, space, log=log)
    finally:
        _log = print


def install_boundaries(profile: dict, content: Path, *, download: bool = True, refresh: bool = False) -> None:
    """The UN world boundaries the space's maps draw (profile ``boundaries``; see spaces/un_boundaries.py),
    downloaded once; ``refresh`` downloads them again, keeping the installed copy if the UN cannot be reached."""
    target = content / profile["boundaries"]["file"]
    if (target.is_file() and not refresh) or not download:
        return
    _log(f"downloading the UN world boundaries ({un_boundaries.SERVICE})")
    try:
        un_boundaries.write(target)
    except (OSError, ValueError) as exc:
        if not target.is_file():
            raise InstallError(f"could not download the UN world boundaries: {exc}") from exc
        _log(f"  keeping the installed boundaries: {exc}")
        return
    _log(f"  -> {target.relative_to(content)} ({target.stat().st_size / 2**20:.1f} MB)")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--spaces-dir", type=Path, help="where to install (default: DF_SPACES_DIR)")
    parser.add_argument("--raw", type=Path, default=DEFAULT_RAW,
                        help="cache for the UIS downloads (default: ~/.cache/data-formulator/uis-raw)")
    parser.add_argument("--no-download", action="store_true", help="use only UIS files already in --raw")
    parser.add_argument("--only", nargs="*", help="build only these datasets (starter ids)")
    parser.add_argument("--rebuild", action="store_true", help="rebuild dataset sessions that already exist")
    args = parser.parse_args()
    try:
        install(args.spaces_dir, args.raw, only=args.only, rebuild=args.rebuild, download_missing=not args.no_download)
    except InstallError as exc:
        sys.exit(f"unesco: {exc}")


if __name__ == "__main__":
    main()
