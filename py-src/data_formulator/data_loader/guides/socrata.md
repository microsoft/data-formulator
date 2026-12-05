**Example**

domain: `data.cityofnewyork.us` · dataset_id: `erm2-nwe9`

**Find the domain**

Socrata powers open-data portals such as `data.cityofnewyork.us` (New York City), `data.seattle.gov`, `data.chicago.gov` and `catalog.data.gov`. The domain is the host in the address bar of the portal's catalog page, without `https://` and without a path.

**App token (optional)**

Published datasets load without a token. A token raises the request quota: sign in to the portal, open your profile menu, choose **Developer Settings**, then **Create New App Token**, and paste the token. Access stays read-only.

**Data**

Each published dataset is listed by its four-by-four id, for example `erm2-nwe9`, with the portal's display name in the dataset description. Column names are the dataset's API field names (`created_date`, `borough`); the portal's human labels appear in the column descriptions. Dates load as timestamps, and `point` or `location` columns load as `latitude, longitude` text.

**Limits**

Filters, ordering and row limits run on the portal. Grouping and aggregates run in the app over at most 200,000 filtered rows, so filter first. Without an app token a large dataset can be throttled; wait and retry, or add a token.

<!-- agent-notes -->

**Query behavior**

The catalog comes from the Socrata discovery API (`api.us.socrata.com/api/catalog/v1`) scoped to the connected domain, so only published datasets appear. Column names and types come from the dataset metadata endpoint (`/api/views/<id>.json`).

Structured queries push column selection (`$select`), filters (`$where`), ordering (`$order`) and the row limit to the portal, paging with `$offset` at 20,000 rows per request. Filters use the source-agnostic operator vocabulary and are compiled to SoQL; `ILIKE` becomes `lower(<column>) LIKE` because SoQL `LIKE` is case-sensitive. Grouping and aggregates are computed locally in DuckDB over the filtered rows and fail rather than silently widen when more than 200,000 rows match. Probes over more than 100,000 matching rows are reported as approximate.

Row totals are not requested from the portal, so previews report the row count as unknown rather than zero. Requests that the portal throttles (429 or 503) are retried with its `Retry-After` delay before the load fails.
