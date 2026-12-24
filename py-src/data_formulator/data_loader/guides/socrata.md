**Example**

domain: `data.cityofnewyork.us` · dataset_id: `erm2-nwe9`

**Find the domain**

Socrata (Tyler Data & Insights) runs open-data portals such as `data.cityofnewyork.us` (New York City), `data.cityofchicago.org` (Chicago), `data.seattle.gov` (Seattle), `data.ny.gov` (New York State) and `data.cdc.gov` (CDC). The domain is the host in the address bar of the portal's catalog page, without `https://` and without a path.

**App token (optional)**

Published datasets load without a token. A token raises the request quota: sign in to any Socrata portal, open your profile menu, choose **Developer Settings**, then **Create New App Token**, and paste the token. One token works on every Socrata portal, and access stays read-only.

**Data**

Each published dataset is listed by its four-by-four id, for example `erm2-nwe9`, with the portal's display name in the dataset description. Column names are the dataset's API field names (`created_date`, `borough`); the portal's human labels appear in the column descriptions. Dates load as timestamps, and `point` or `location` columns load as `latitude, longitude` text.

**Limits**

Filters, grouping, aggregates, ordering and row limits run on the portal, so results cover the whole dataset. Grouping a very large dataset can time out; filter first, for example to a date range. Without an app token, many requests in a row can be throttled; wait and retry, or add a token.

<!-- agent-notes -->

**Query behavior**

The catalog comes from the portal's own catalog API (`https://<domain>/api/catalog/v1`), limited to the portal's own published datasets. Column names and types come from the dataset metadata endpoint (`/api/views/<id>.json`).

A structured query compiles to one SoQL request: column selection (`$select`), filters (`$where`), `group_by` (`$group`), aggregates (`count`, `count_distinct`, `sum`, `avg`, `min`, `max`), ordering (`$order`) and the row limit, paging with `$offset` at 20,000 rows per request in a stable order. Results are exact. `ILIKE` matches text containing the value, ignoring case; `sum` and `avg` need number columns. Native SoQL text is not accepted.

Row totals are not requested from the portal, so previews report the row count as unknown rather than zero. Requests that the portal throttles (429) or cannot run (503, which Socrata also returns when a query times out or a function does not fit a column's type) are retried with its `Retry-After` delay before the load fails.
