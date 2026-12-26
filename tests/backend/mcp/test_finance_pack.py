"""The Finance tool pack: SEC company figures and filings, FRED series and Twelve Data prices.

Offline: the SEC, FRED and Twelve Data are a mock transport.
"""

from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest

from data_formulator.tool_packs.finance import server

pytestmark = [pytest.mark.backend]

TICKERS = {"0": {"cik_str": 789019, "ticker": "MSFT", "title": "MICROSOFT CORP"},
           "1": {"cik_str": 1067983, "ticker": "BRK-B", "title": "BERKSHIRE HATHAWAY INC"},
           "2": {"cik_str": 1, "ticker": "MSFTX", "title": "MICRO SOFTWARE HOLDINGS"}}


def fact(start, end, val, form="10-K", filed="2026-07-30"):
    return {**({"start": start} if start else {}), "end": end, "val": val, "form": form, "filed": filed}


FACTS = {"entityName": "MICROSOFT CORP", "facts": {"us-gaap": {
    # Revenue moved concepts: both count, and a restated period keeps its latest filing.
    "Revenues": {"units": {"USD": [fact("2023-07-01", "2024-06-30", 200, filed="2024-07-30")]}},
    "RevenueFromContractWithCustomerExcludingAssessedTax": {"units": {"USD": [
        fact("2023-07-01", "2024-06-30", 245, filed="2025-07-30"),
        fact("2024-07-01", "2025-06-30", 280),
        fact("2024-07-01", "2024-09-30", 65, "10-Q"), fact("2024-10-01", "2024-12-31", 70, "10-Q"),
        fact("2025-01-01", "2025-03-31", 70, "10-Q"),
        fact("2024-07-01", "2024-12-31", 135, "10-Q")]}},  # a half year: neither annual nor quarterly
    "Assets": {"units": {"USD": [fact(None, "2025-06-30", 600), fact(None, "2025-03-31", 590, "10-Q")]}},
    "EarningsPerShareDiluted": {"units": {"USD/shares": [fact("2024-07-01", "2025-06-30", 12.5)]}}}}}


TOTAL, CONTRACT = "Revenues", "RevenueFromContractWithCustomerExcludingAssessedTax"


def company(name, *filings):
    """Company facts from (accession, form, filed, [(concept, start, end, value in millions)])."""
    concepts: dict = {}
    for accn, form, filed, values in filings:
        for concept, start, end, val in values:
            concepts.setdefault(concept, {"units": {"USD": []}})["units"]["USD"].append(
                {**fact(start, end, val, form, filed), "accn": accn})
    return {"entityName": name, "facts": {"us-gaap": concepts}}


# Real figures, in millions of dollars, from the SEC's company facts; each filing has only the concepts tested here.
YEAR = ("2024-01-01", "2024-12-31")
Q1, Q2, Q3 = ("2024-01-01", "2024-03-31"), ("2024-04-01", "2024-06-30"), ("2024-07-01", "2024-09-30")
REAL = {
    # Contract revenue is a small part: premiums and investment income are the rest.
    1099219: company("MetLife, Inc.", ("0001099219-26-000013", "10-K", "2026-02-19", [
        (TOTAL, *YEAR, 70986), (CONTRACT, *YEAR, 2245), ("OperatingIncomeLoss", *YEAR, 5996)])),
    # Its income statement has total revenues of 10,503, less than the contract revenue it reports.
    107263: company("WILLIAMS COMPANIES, INC.", ("0000107263-26-000006", "10-K", "2026-02-24", [
        (TOTAL, *YEAR, 10503), (CONTRACT, *YEAR, 12632), ("OperatingIncomeLoss", *YEAR, 3339), ("CostsAndExpenses", *YEAR, 7164)])),
    # "Revenues" is one segment's (Hybrid Cloud) here, not the total.
    1002047: company("NetApp, Inc.", ("0001193125-26-259683", "10-K", "2026-06-05", [
        (TOTAL, "2024-04-27", "2025-04-25", 5907), (CONTRACT, "2024-04-27", "2025-04-25", 6572),
        ("GrossProfit", "2024-04-27", "2025-04-25", 4613), ("CostOfGoodsAndServicesSold", "2024-04-27", "2025-04-25", 1959)])),
    # "Revenues" is a small part, and nothing in the filing adds up to either.
    934612: company("BURLINGTON NORTHERN SANTA FE, LLC", ("0000934612-26-000004", "10-K", "2026-03-02", [
        (TOTAL, *YEAR, 91), (CONTRACT, *YEAR, 23437), ("OperatingIncomeLoss", *YEAR, 7472)])),
    # A calendar-year company whose two concepts agree.
    101829: company("RTX CORPORATION",
                    ("0000101829-24-000012", "10-Q", "2024-04-23", [(TOTAL, *Q1, 19305), (CONTRACT, *Q1, 19305)]),
                    ("0000101829-24-000027", "10-Q", "2024-07-25", [(TOTAL, *Q2, 19721), (CONTRACT, *Q2, 19721)]),
                    ("0000101829-24-000038", "10-Q", "2024-10-22", [(TOTAL, *Q3, 20089), (CONTRACT, *Q3, 20089)]),
                    ("0000101829-25-000005", "10-K", "2025-02-03", [(TOTAL, *YEAR, 80738), (CONTRACT, *YEAR, 80738)])),
    # The next year's 10-Qs repeat only contract revenue.
    1032208: company("SEMPRA",
                     ("0001032208-24-000015", "10-Q", "2024-05-07", [(TOTAL, *Q1, 3640), (CONTRACT, *Q1, 3697)]),
                     ("0001032208-24-000026", "10-Q", "2024-08-06", [(TOTAL, *Q2, 3011), (CONTRACT, *Q2, 2484)]),
                     ("0001032208-24-000046", "10-Q", "2024-11-06", [(TOTAL, *Q3, 2776), (CONTRACT, *Q3, 2569)]),
                     ("0001032208-25-000012", "10-K", "2025-02-25", [(TOTAL, *YEAR, 13185), (CONTRACT, *YEAR, 11818)]),
                     ("0001032208-25-000027", "10-Q", "2025-05-08", [(CONTRACT, *Q1, 3697)]),
                     ("0001032208-25-000048", "10-Q", "2025-08-07", [(CONTRACT, *Q2, 2484)]),
                     ("0001032208-25-000065", "10-Q", "2025-11-05", [(CONTRACT, *Q3, 2569)])),
    # Restated without Family Dollar: the year with both concepts, the quarter with contract revenue alone.
    935703: company("DOLLAR TREE, INC.",
                    ("0000935703-23-000016", "10-K", "2023-03-10", [
                        (TOTAL, "2022-01-30", "2023-01-28", 28331.7), (CONTRACT, "2022-01-30", "2023-01-28", 28318.2)]),
                    ("0000935703-23-000031", "10-Q", "2023-05-25", [
                        (TOTAL, "2023-01-29", "2023-04-29", 7323.8), (CONTRACT, "2023-01-29", "2023-04-29", 7319.5)]),
                    ("0000935703-25-000015", "10-K", "2025-03-26", [
                        (TOTAL, "2022-01-30", "2023-01-28", 15411.5), (CONTRACT, "2022-01-30", "2023-01-28", 15405.7),
                        (CONTRACT, "2023-01-29", "2023-04-29", 3931.7)])),
    # 52- or 53-week years: these end on the last Saturday of September, and the Sunday nearest the end of December.
    320193: company("Apple Inc.",
                    ("0000320193-24-000006", "10-Q", "2024-02-02", [(CONTRACT, "2022-09-25", "2022-12-31", 117154),
                                                                    (CONTRACT, "2023-10-01", "2023-12-30", 119575)]),
                    ("0000320193-24-000069", "10-Q", "2024-05-03", [(CONTRACT, "2023-01-01", "2023-04-01", 94836)]),
                    ("0000320193-24-000081", "10-Q", "2024-08-02", [(CONTRACT, "2023-04-02", "2023-07-01", 81797)]),
                    ("0000320193-24-000123", "10-K", "2024-11-01", [(CONTRACT, "2022-09-25", "2023-09-30", 383285)])),
    # 2021 and 2022 were restated without Kenvue.
    200406: company("Johnson & Johnson",
                    ("0000200406-23-000016", "10-K", "2023-02-16", [(CONTRACT, "2021-01-04", "2022-01-02", 93775),
                                                                    (CONTRACT, "2022-01-03", "2023-01-01", 94943)]),
                    ("0000200406-24-000013", "10-K", "2024-02-16", [(CONTRACT, "2021-01-04", "2022-01-02", 78740),
                                                                    (CONTRACT, "2022-01-03", "2023-01-01", 79990),
                                                                    (CONTRACT, "2023-01-02", "2023-12-31", 85159)])),
    # A third concept, for finance and insurance commissions, in the same filing.
    1144980: company("ASBURY AUTOMOTIVE GROUP INC", ("0001144980-21-000102", "10-Q", "2021-04-27", [
        (TOTAL, "2021-01-01", "2021-03-31", 2192.9), (CONTRACT, "2021-01-01", "2021-03-31", 2192.9),
        ("RevenueFromContractWithCustomerIncludingAssessedTax", "2021-01-01", "2021-03-31", 262.0)])),
}


def sources(requests: list[httpx.Request]):
    def handle(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        url = request.url
        if url.path == "/files/company_tickers.json":
            return httpx.Response(200, json=TICKERS)
        if url.path == "/api/xbrl/companyfacts/CIK0000789019.json":
            return httpx.Response(200, json=FACTS)
        if url.path.startswith("/api/xbrl/companyfacts/CIK"):
            return httpx.Response(200, json=REAL[int(url.path[-15:-5])])
        if url.path == "/submissions/CIK0000789019.json":
            return httpx.Response(200, json={"name": "MICROSOFT CORP", "tickers": ["MSFT"], "fiscalYearEnd": "0630",
                                             "sicDescription": "Services-Prepackaged Software", "filings": {"recent": {
                "form": ["8-K", "10-K", "10-K/A", "10-Q"], "filingDate": ["2026-10-30", "2026-07-30", "2026-08-02", "2026-04-29"],
                "reportDate": ["", "2026-06-30", "2026-06-30", "2026-03-31"],
                "accessionNumber": ["0001-26-1", "0001-26-2", "0001-26-3", "0001-26-4"],
                "primaryDocument": ["a.htm", "msft-10k.htm", "b.htm", "c.htm"], "primaryDocDescription": ["8-K", "10-K", "", "10-Q"]}}})
        if url.path == "/graph/fredgraph.csv":
            series = url.params["id"]
            if series == "NOPE":
                return httpx.Response(404, text="<html>Error</html>")
            return httpx.Response(200, text=f"observation_date,{series}\n2026-08-01,4.1\n2026-09-01,.\n")
        if url.path == "/fred/series/search":
            return httpx.Response(200, json={"seriess": [{"id": "CPIAUCSL", "title": "CPI", "units": "Index", "frequency": "Monthly",
                                                          "observation_start": "1947-01-01", "observation_end": "2026-09-01",
                                                          "popularity": 95}]})
        if url.path == "/fred/series":
            return httpx.Response(200, json={"seriess": [{"title": "Unemployment Rate", "units": "Percent", "frequency": "Monthly"}]})
        if url.path == "/time_series":
            if url.params["symbol"] == "ZZZZ":
                return httpx.Response(200, json={"code": 400, "message": "symbol not found", "status": "error"})
            return httpx.Response(200, json={"meta": {"symbol": url.params["symbol"], "exchange": "NASDAQ", "currency": "USD"},
                                             "values": [{"datetime": "2026-10-27", "open": "1", "high": "2", "low": "0.5",
                                                         "close": "1.5", "volume": "100"}], "status": "ok"})
        return httpx.Response(404)
    return handle


@pytest.fixture
def finance(monkeypatch, tmp_path):
    def install(**keys):
        requests: list[httpx.Request] = []
        client = server.Client(tmp_path, transport=httpx.MockTransport(sources(requests)), **{"email": "me@example.com", **keys})
        monkeypatch.setattr(server, "_client", client)
        monkeypatch.setattr(server, "SEC_INTERVAL", 0)
        return requests
    return install


def test_finds_companies_by_ticker_or_name(finance):
    requests = finance()
    assert [item["ticker"] for item in server.find_company("msft")["companies"]] == ["MSFT", "MSFTX"]
    assert server.find_company("brk.b")["companies"][0]["cik"] == 1067983
    assert server.find_company("berkshire")["companies"][0]["ticker"] == "BRK-B"
    # The SEC gets the contact email it asks for.
    assert "me@example.com" in requests[0].headers["user-agent"]


def test_reported_figures_annual_and_quarterly(finance):
    finance()
    annual = server.company_financials("Microsoft", metrics=["revenue", "total_assets", "eps_diluted", "rd_expense"])
    revenue = [(row["year"], row["value"], row["concept"]) for row in annual["rows"] if row["metric"] == "revenue"]
    assert revenue == [(2024, 245, "RevenueFromContractWithCustomerExcludingAssessedTax"),
                       (2025, 280, "RevenueFromContractWithCustomerExcludingAssessedTax")]
    assert [(row["period_end"], row["value"]) for row in annual["rows"] if row["metric"] == "total_assets"] == [("2025-06-30", 600)]
    assert [row["unit"] for row in annual["rows"] if row["metric"] == "eps_diluted"] == ["USD/shares"]
    assert annual["missing"] == ["rd_expense"] and annual["ticker"] == "MSFT"

    quarterly = server.company_financials("MSFT", metrics=["revenue"], period="quarterly")
    rows = [(row["quarter"], row["value"], row["derived"]) for row in quarterly["rows"]]
    # The fiscal year's fourth quarter is the year minus its first three.
    assert rows == [("2024Q3", 65, False), ("2024Q4", 70, False), ("2025Q1", 70, False), ("2025Q2", 75, True)]
    with pytest.raises(server.FinanceError, match="Unknown metric 'profit'"):
        server.company_financials("MSFT", metrics=["profit"])
    with pytest.raises(server.FinanceError, match="No company filing with the SEC matches"):
        server.company_financials("Nonexistent Widgets")


def revenue(cik, period="annual"):
    found = server.company_financials(str(cik), metrics=["revenue"], period=period)
    return [(row.get("quarter") or row["year"], row["value"]) for row in found["rows"]], found


@pytest.mark.parametrize("cik, year, value, concept, other", [
    (1099219, 2024, 70986, TOTAL, 2245),
    (107263, 2024, 10503, TOTAL, 12632),  # 3,339 operating income + 7,164 costs
    (1002047, 2025, 6572, CONTRACT, 5907),  # 4,613 gross profit + 1,959 cost of sales
    (934612, 2024, 23437, CONTRACT, 91),
])
def test_revenue_is_the_total_when_a_filing_reports_two_figures(finance, cik, year, value, concept, other):
    finance()
    rows, found = revenue(cik)
    assert rows == [(year, value)] and found["rows"][0]["concept"] == concept
    # The user can be told about the other one.
    [note] = found["notes"]
    assert all(str(part) in note for part in (year, value, other))


def test_revenue_that_agrees_or_has_one_concept_is_as_before(finance):
    finance()
    rows, found = revenue(101829, "quarterly")
    assert rows == [("2024Q1", 19305), ("2024Q2", 19721), ("2024Q3", 20089), ("2024Q4", 21623)] and found["notes"] == []
    assert revenue(101829)[0] == [(2024, 80738)]
    assert revenue(1144980, "quarterly")[0] == [("2021Q1", 2192.9)]
    assert server.company_financials("MSFT")["notes"] == []


def test_restated_revenue_replaces_the_total_but_a_repeated_part_does_not(finance):
    finance()
    assert revenue(935703)[0] == [(2023, 15411.5)]
    assert revenue(935703, "quarterly")[0] == [("2023Q2", 3931.7)]
    # Q1 to Q3 keep the figures of the 10-Qs that had both. The fourth quarter is the total less three totals
    # (13,185 - 3,640 - 3,011 - 2,776), although Q1's row has contract revenue, the larger.
    assert revenue(1032208, "quarterly")[0] == [("2024Q1", 3697), ("2024Q2", 3011), ("2024Q3", 2776), ("2024Q4", 3758)]


def test_no_fourth_quarter_from_two_kinds_of_revenue(finance, monkeypatch):
    finance()
    # Sempra's quarters if only contract revenue had been filed in them, and only the total for the year.
    filings = [("a", "10-Q", "2024-05-07", [(CONTRACT, *Q1, 3697)]), ("b", "10-Q", "2024-08-06", [(CONTRACT, *Q2, 2484)]),
               ("c", "10-Q", "2024-11-06", [(CONTRACT, *Q3, 2569)])]
    both = ("d", "10-K", "2025-02-25", [(TOTAL, *YEAR, 13185), (CONTRACT, *YEAR, 11818)])
    monkeypatch.setitem(REAL, 1032208, company("SEMPRA", *filings, both))
    assert revenue(1032208, "quarterly")[0][-1] == ("2024Q4", 3068)  # 11,818 - 3,697 - 2,484 - 2,569
    # With a total alone in one quarter, neither concept covers the year.
    filings[1] = ("b", "10-Q", "2024-08-06", [(TOTAL, *Q2, 3011)])
    monkeypatch.setitem(REAL, 1032208, company("SEMPRA", *filings, both))
    server._client._cache = server.DiskCache(None)
    assert [quarter for quarter, _ in revenue(1032208, "quarterly")[0]] == ["2024Q1", "2024Q2", "2024Q3"]


OLDER = "SalesRevenueNet"


@pytest.mark.parametrize("year, quarters, fourth", [
    ([(TOTAL, 400)], [CONTRACT] * 3, []),  # no filing has both, so nothing says how they differ
    ([(CONTRACT, 400)], [TOTAL] * 3, []),
    ([(TOTAL, 400), (CONTRACT, 400)], [CONTRACT, TOTAL, CONTRACT], []),  # one concept or the other in each quarter
    ([(TOTAL, 400), (CONTRACT, 400)], [CONTRACT] * 3, [("2024Q4", 370)]),
    ([(TOTAL, 400)], [TOTAL] * 3, [("2024Q4", 370)]),
    ([(CONTRACT, 400)], [OLDER] * 3, [("2024Q4", 370)]),  # a company that moved to another concept, as before
    ([(TOTAL, 400), (CONTRACT, 300)], [OLDER] * 3, []),  # which of the two the quarters go with is unknown
])
def test_a_fourth_quarter_needs_the_year_and_quarters_in_one_kind_of_revenue(finance, monkeypatch, year, quarters, fourth):
    finance()
    monkeypatch.setitem(REAL, 1, company(
        "MADE UP", *[(f"q{number}", "10-Q", filed, [(concept, *quarter, 10)]) for number, (concept, quarter, filed) in
                     enumerate(zip(quarters, (Q1, Q2, Q3), ("2024-05-07", "2024-08-06", "2024-11-06")))],
        ("y", "10-K", "2025-02-25", [(concept, *YEAR, value) for concept, value in year])))
    assert revenue(1, "quarterly")[0] == [("2024Q1", 10), ("2024Q2", 10), ("2024Q3", 10), *fourth]


@pytest.mark.parametrize("later, value, filed", [
    ([(TOTAL, 100)], 100, "2025-02-01"),  # an unchanged repeat: the filing with both stands
    ([(TOTAL, 120)], 120, "2025-05-01"),
    ([(TOTAL, 120), (TOTAL, 100)], 100, "2025-08-01"),  # restated, and restated back
    ([(TOTAL, 120), (TOTAL, 100), (TOTAL, 100)], 100, "2025-11-01"),
    ([(TOTAL, 100), (TOTAL, 120)], 120, "2025-08-01"),
    ([(TOTAL, 120), (CONTRACT, 60)], 120, "2025-05-01"),  # the part is still a repeat
])
def test_a_figure_that_returns_after_a_restatement_is_not_a_repeat(finance, monkeypatch, later, value, filed):
    finance()
    dates = ("2025-05-01", "2025-08-01", "2025-11-01")
    filings = [("first", "10-K", "2025-02-01", [(TOTAL, *YEAR, 100), (CONTRACT, *YEAR, 60)])] + [
        (f"later{day}", "10-K/A", day, [(concept, *YEAR, val)]) for day, (concept, val) in zip(dates, later)]
    # Whatever order the SEC lists them in.
    for order in (filings, filings[::-1]):
        monkeypatch.setitem(REAL, 1, company("MADE UP", *order))
        server._client._cache = server.DiskCache(None)
        [row] = revenue(1)[1]["rows"]
        assert (row["value"], row["filed"]) == (value, filed)


def test_52_and_53_week_years_line_up_with_calendar_quarters_and_years(finance):
    finance()
    # Apple's quarters end on Dec 31, Apr 1, Jul 1, Sep 30 and Dec 30.
    assert revenue(320193, "quarterly")[0] == [("2022Q4", 117154), ("2023Q1", 94836), ("2023Q2", 81797), ("2023Q3", 89498),
                                               ("2023Q4", 119575)]
    # Johnson & Johnson's years end on Jan 2, 2022, Jan 1, 2023 and Dec 31, 2023.
    rows, found = revenue(200406)
    assert found["notes"] == []  # It reports only contract revenue.
    assert rows == [(2021, 78740), (2022, 79990), (2023, 85159)] and found["rows"][1]["period_end"] == "2023-01-01"
    # `years` counts the same years: the last two are 2022 and 2023.
    last = server.company_financials("200406", metrics=["revenue"], years=2)["rows"]
    assert [row["year"] for row in last] == [2022, 2023]
    # Others keep theirs, whatever month their quarters end in.
    ends = {"2024-01-31": "2024Q1", "2024-03-31": "2024Q1", "2024-05-04": "2024Q2", "2024-12-31": "2024Q4"}
    assert {end: server._quarter(server._label_day(end, "revenue")) for end in ends} == ends


def test_balances_take_the_period_s_label_and_share_counts_their_own_date(finance, monkeypatch):
    finance()
    balance = {"start": None, "form": "10-Q", "filed": "2023-05-05"}
    monkeypatch.setattr(server, "_facts", lambda cik: {"facts": {
        "us-gaap": {"Assets": {"units": {"USD": [{**balance, "end": "2023-04-01", "val": 332160}]}}},
        "dei": {"EntityCommonStockSharesOutstanding": {"units": {"shares": [{**balance, "end": "2023-04-05", "val": 1}]}}}}})
    rows = server.company_financials("320193", metrics=["total_assets", "shares_outstanding"], period="quarterly")["rows"]
    assert [(row["metric"], row["quarter"]) for row in rows] == [("total_assets", "2023Q1"), ("shares_outstanding", "2023Q2")]


def test_filings_with_links(finance):
    finance()
    found = server.list_filings("MSFT", form="10-k")
    assert [item["form"] for item in found["filings"]] == ["10-K", "10-K/A"] and found["fiscal_year_end"] == "0630"
    assert found["filings"][0]["url"] == "https://www.sec.gov/Archives/edgar/data/789019/0001262/msft-10k.htm"
    assert len(server.list_filings("MSFT", form="any", limit=2)["filings"]) == 2


def test_economic_series_need_no_key_but_search_does(finance):
    requests = finance()
    found = server.economic_series(["unrate"], start="2026-08-01")
    assert found["rows"] == [{"series": "UNRATE", "date": "2026-08-01", "value": 4.1}, {"series": "UNRATE", "date": "2026-09-01", "value": None}]
    assert requests[-1].url.params["cosd"] == "2026-08-01"
    with pytest.raises(server.FinanceError, match="FRED has no series 'NOPE'"):
        server.economic_series(["NOPE"])
    with pytest.raises(server.FinanceError, match="YYYY-MM-DD"):
        server.economic_series(["UNRATE"], start="August")
    with pytest.raises(server.FinanceError, match="needs a free FRED API key"):
        server.search_economic_series("cpi")


def test_with_keys_search_series_and_stock_prices(finance, tmp_path):
    requests = finance(fred_key="fredsecret", twelve_data_key="tdsecret")
    assert server.search_economic_series("cpi")["series"][0]["series"] == "CPIAUCSL"
    assert server.economic_series(["UNRATE"])["series"][0]["title"] == "Unemployment Rate"
    prices = server.stock_prices(["aapl", "AAPL", "msft"], start="2026-10-01")
    assert [row["symbol"] for row in prices["rows"]] == ["AAPL", "MSFT"] and prices["rows"][0]["close"] == 1.5
    assert requests[-1].url.params["start_date"] == "2026-10-01" and requests[-1].url.params["apikey"] == "tdsecret"
    # Keys go in the request, never in the cache.
    assert not any(secret in path.read_text() for path in tmp_path.glob("*.json") for secret in ("fredsecret", "tdsecret"))
    with pytest.raises(server.FinanceError, match="no prices for ZZZZ"):
        server.stock_prices(["ZZZZ"])


def test_stock_prices_and_sec_need_their_settings(finance):
    finance(email="")
    with pytest.raises(server.FinanceError, match="free Twelve Data API key"):
        server.stock_prices(["AAPL"])
    with pytest.raises(server.FinanceError, match="contact email"):
        server.find_company("MSFT")
