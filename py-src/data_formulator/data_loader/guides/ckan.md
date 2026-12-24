**Example**

url: `https://data.boston.gov` · dataset: `cityscore`

**Find the portal URL**

CKAN runs open-data portals such as `https://data.gov.au/data` (Australia), `https://open.canada.ca/data` (Canada), `https://data.boston.gov` (Boston), `https://data.wprdc.org` (Pittsburgh) and `https://data.stadt-zuerich.ch` (Zürich). Use the address of the portal's home page. Some portals serve CKAN under a path such as `/data`; keep it. A pasted dataset page is cut back to the portal address.

**API token (optional)**

Published datasets load without a token. A token is needed only for private datasets, or on portals that require a login for data access: sign in to the portal, open your user page, choose **API Tokens**, create a token and paste it. The token is sent only to the portal, never to sites that its resources link to.

**Narrow the catalog (optional)**

Large portals list their 2,000 most recently updated datasets; search to find others. Enter an organization's URL name (`city-of-boston`) to list only its datasets, or a dataset's URL name to open just that dataset.

**Data**

Each dataset lists the resources the app can read: tables in the portal's DataStore, and CSV, TSV, Excel, JSON and Parquet files. A resource is addressed by its id, with the portal's resource name as its title. Column names are the DataStore's field names; labels and notes appear in the column descriptions. Excel files load their first sheet.

**Limits**

On DataStore tables, filters, grouping, aggregates, ordering and row limits run on the portal when it allows SQL search, so results cover the whole table. Other portals filter by equality on the portal and compute the rest in the app over at most 500,000 matching rows. Many DataStore tables store every column as text; sum and average need a numeric column. Files are downloaded once per connection, up to 512 MB each.

<!-- agent-notes -->

**Query behavior**

The catalog comes from `package_search` on `<url>/api/3/action/` (newest first, or the search text as a query), limited to the organization when one is set; a pinned dataset comes from `package_show`. DataStore columns and the row count come from `datastore_search` with `limit=0`.

On a DataStore table a structured query compiles to one PostgreSQL SELECT for `datastore_search_sql`: column selection, filters, `group_by`, aggregates (`count`, `count_distinct`, `sum`, `avg`, `min`, `max`), ordering and the row limit, paging with `OFFSET` at 10,000 rows per request (or the portal's smaller cap) in a stable order. Results are exact. When the portal does not offer SQL search, `EQ` and `IN` filters, ordering and the limit go to `datastore_search`, and other filters, grouping and aggregates run in DuckDB over every matching row; more than 500,000 matching rows is refused, so add `EQ` or `IN` filters first. `sum` and `avg` need a numeric column type.

File resources are downloaded once per connection and queried in DuckDB; a UI preview of a CSV or TSV reads only its first megabyte. Native SQL text is not accepted. Requests that the portal throttles (429) or cannot serve (503) are retried with its `Retry-After` delay before the load fails.
