# Bug Findings (`dev` @ `62056273`)

Audit date: 2026-12-15
Branch: `dev` (`62056273`), as copied at `c29e74e8`
Status: validated and expanded 2026-12-15. No code fixes are included; this document is the bug hunt record.

## How to read this document

- Findings 1–6 are the original audit. They were re-verified line by line against the code; where verification changed the picture, the finding says so in place.
- Findings 7–23 were found in the 2026-12-15 validation pass, which also audited the loaders, routes, auth, and frontend areas the original pass did not cover.
- Confidence labels: **Confirmed in code** means the code path was read and the defect is present as written. **Runtime-checked** means a local check reproduced the behavior. **Plausible** means the interpolation / configuration is confirmed but the end-to-end effect needs a live service to prove; no stronger claim is made.
- The appendix lists areas that were checked and cleared, so they are not re-reported.

## Summary

| # | Severity | Area | Finding | Confidence |
|---|----------|------|---------|------------|
| 1 | High | Connectors | SSRF / cloud metadata bypass via host params, redirects, Socrata token | Confirmed in code |
| 2 | High | Google loaders | Unconfined `credentials_path` in multi-user mode | Confirmed in code |
| 3 | Medium | Socrata | `dataset_id` over-scan, no validation, SoQL `nan`/`inf`, domain parsing | Confirmed in code |
| 4 | Medium | Frontend | `MapView` `useRealOverflow` recreates `ResizeObserver` every render | Confirmed in code |
| 5 | Low–Medium | CKAN | Unescaped quotes in Solr `fq` (sort half cleared on review) | Partially fixed |
| 6 | Low | Test infra | Frontend tests fail on Node 25+/26 (`localStorage` / jsdom) | Fixed (runtime-verified on Node v26.13.0) |
| 7 | High | LLM config | `api_base` SSRF to loopback / private network in default open mode | Issue drafted (not filed) |
| 8 | High | Azure Blob | `connection_string` embeds an unchecked Blob endpoint | Fixed locally |
| 9 | High | Athena | `aws_profile` selects server-side `~/.aws` credentials, no local-mode gate | Fixed locally |
| 10 | Medium | Cube / Superset | Redirect-following defeats the initial host check | Fixed locally |
| 11 | Medium | MySQL | Raw `source_table` interpolated into `FROM` | Fixed locally |
| 12 | Medium | MSSQL | Connection-string injection via `;` in parameters | Fixed locally |
| 13 | Medium | Routes | `POST /api/tables/open-workspace` not gated by `is_local_mode()` | Fixed locally |
| 14 | Medium | Auth | Self-asserted anonymous identity; session migration needs no proof of ownership | Escalated as issue draft |
| 15 | Medium | Frontend | Per-render layout work beyond `MapView` (extends #4) | Fixed locally |
| 16 | Low–Medium | CI | CI never runs the frontend unit tests | Fixed locally |
| 17 | Low–Medium | Kusto | Table name unescaped in `['…']` | Fixed locally |
| 18 | Low–Medium | Cosmos DB | TLS verification disabled by substring match on the endpoint | Fixed locally |
| 19 | Low–Medium | Frontend | Unguarded `localStorage` cluster in production code (extends #6) | Fixed locally |
| 20 | Low | Auth | Flask session cookie has no `Secure` flag | Fixed locally |
| 21 | Low | Snowflake | `account` parameter unvalidated | Fixed locally |
| 22 | Low | Dataverse | Residual redirect gap after the origin pre-check | Fixed locally |
| 23 | Low | Infra | Version drift and small frontend / test-infra items | Partially fixed locally |
| 24 | Medium | Infra | Dockerfile omits `vite-plugins/`, so the documented Docker build fails | Runtime-checked |
| 25 | Medium–High | Security | Redirect credential forwarding ignores the effective port in `safe_http` | Runtime-checked |

---

## 1. High (Security): SSRF / Cloud Metadata Protection Bypass in Data Connectors

### Locations

- `py-src/data_formulator/data_connector.py` (lines 459–472)
- `py-src/data_formulator/data_loader/socrata_data_loader.py` (lines 124, 147–155)
- `py-src/data_formulator/data_loader/ckan_data_loader.py` (lines 195–202)
- `py-src/data_formulator/data_loader/databricks_data_loader.py` (line 52)
- `py-src/data_formulator/data_loader/kusto_data_loader.py` (line 142)

### Details

1. `_reject_metadata_hosts()` only checks `_HOST_PARAMS = ("host", "server", "endpoint", "url", "api_url")`. Connectors that name their host parameter differently — `domain` (Socrata), `server_hostname` (Databricks), and `kusto_cluster` (Kusto) — bypass cloud-metadata SSRF checks.
2. `CkanDataLoader._action()` and `SocrataDataLoader._request()` call `self._session.get(...)` with the default `allow_redirects=True` (unlike `CkanDataLoader._open()` at lines 700–718, which disables automatic redirects and re-runs `reject_cloud_metadata_host()` on each hop). A `302` redirect to `http://169.254.169.254/...` bypasses the initial host check.
3. `SocrataDataLoader` sets `X-App-Token` on `self._session.headers`, so the token is sent across cross-origin redirects.

Validation notes (2026-12-15):

- The check is enforced only at `data_connector.py:729` and `:1291`.
- Token leakage is specific to Socrata's custom header. `requests` strips an `Authorization` header on a cross-host redirect, so the Cube and Superset cases in finding 10 are SSRF only, not token leakage.
- The same redirect pattern in other loaders is finding 10; a host check bypass through a parameter that embeds a host is finding 8.
- Socrata's own domain normalizer does enforce https, no port, no path, and no credentials; it does not block a metadata IP, which is why this finding stands for Socrata.

### Suggested Fix

- Add `"domain"`, `"server_hostname"`, and `"kusto_cluster"` (or let loaders declare their host parameters via a class attribute) to `_reject_metadata_hosts()`.
- Follow redirects manually with `allow_redirects=False` and call `reject_cloud_metadata_host()` on each redirect target in `CkanDataLoader._action()` and `SocrataDataLoader._request()`.
- Send `X-App-Token` only on same-origin requests in `SocrataDataLoader`.

---

## 2. High (Security): Unconfined `credentials_path` File Access in Multi-User (`--managed`) Mode

### Locations

- `py-src/data_formulator/data_loader/google_analytics_data_loader.py` (lines 103–105)
- `py-src/data_formulator/data_loader/bigquery_data_loader.py` (lines 65–66)
- `py-src/data_formulator/data_loader/search_console_data_loader.py` (lines 137–139)
- Compare with `py-src/data_formulator/data_connector.py` (line 1220)

### Details

In non-local / multi-user mode (`not is_local_mode()`), `local_folder` is blocked so remote users cannot read arbitrary server filesystem paths. However, all three Google connectors still accept a user-supplied `credentials_path` and pass it directly to `service_account.Credentials.from_service_account_file(...)` without checking `is_local_mode()` or confining the path. In a hosted deployment, an authenticated user can reference any service-account JSON file accessible to the server process or probe local file existence.

See also finding 9, which is the same defect class in the Athena loader by a different mechanism.

### Suggested Fix

- Disable or hide `credentials_path` when `not is_local_mode()`, or accept pasted/uploaded service-account JSON stored in the per-user credential vault (`from_service_account_info(...)`) instead of a server-side filesystem path.

---

## 3. Medium (Functional): Socrata `dataset_id` Connections Over-Scan Catalog, Fail Past 5,000 Datasets, and Skip Validation

### Locations

- `py-src/data_formulator/data_loader/socrata_data_loader.py` (lines 38, 50–67, 91–97, 214, 230–259)

### Details

1. When `dataset_id` is configured, `list_tables()` does not fetch that dataset directly; it paginates `/api/catalog/v1` up to `_CATALOG_MAX_DATASETS` (5,000 datasets / 10 API calls) and filters client-side. On portals with more than 5,000 datasets, a valid `dataset_id` beyond offset 5,000 causes `list_tables()` to return `[]`.
2. `test_connection()` only calls `_catalog_page(0, 1)` and never validates `self.dataset_id` (unlike `CkanDataLoader.test_connection()`), so invalid or nonexistent dataset IDs pass connection testing.
3. `_soql_literal()` accepts non-finite floats (`nan`, `inf`) for numeric columns and emits invalid `nan`/`inf` into SoQL.
4. `normalize_portal_domain()` silently drops `?query` and `#fragment` despite its docstring stating they are rejected.

### Suggested Fix

- When `self.dataset_id` is set, validate it directly in `test_connection()` via `self._dataset(self.dataset_id)` and return that single dataset from `list_tables()`.
- Reject non-finite values with `math.isfinite()` in `_soql_literal()`.
- Reject `parsed.query` and `parsed.fragment` in `normalize_portal_domain()`.

---

## 4. Medium (Frontend Performance): `MapView` `useRealOverflow` Recreates `ResizeObserver` on Every Render

### Location

- `src/maps/MapView.tsx` (lines 102–113)

### Details

`useRealOverflow` calls `useEffect(() => { ... })` with no dependency array. Every re-render of `MapView` disconnects the existing `ResizeObserver`, allocates a new one, re-observes the element and all of its children, and triggers a synchronous layout read (`scrollHeight` / `clientHeight`).

Cleanup does exist, so this is observer churn and layout thrash, not a leak. Two more instances of the same pattern, and a heavier per-render layout effect, are finding 15.

### Suggested Fix

- Add an appropriate dependency array (or use a callback ref + `MutationObserver` if child list changes must be tracked) so the `ResizeObserver` is not torn down and recreated on every render.

---

## 5. Low–Medium (Functional): CKAN `datastore_search` Fallback Unescaped Quotes in `sort` and Solr `fq`

### Locations

- `py-src/data_formulator/data_loader/ckan_data_loader.py` (lines 268, 645–646)

### Details

1. In `_query_search()`, `sort` formats column names as `f'"{item["column"]}" ...'` without escaping embedded `"` characters (unlike `_query_sql()`, which uses `probe_utils.quote_ident`).
2. In `_search_params()`, `self.organization` is interpolated directly into `fq=organization:"{self.organization}"` without escaping quotes or Solr metacharacters.

### Suggested Fix

- Use `probe_utils.quote_ident(item["column"], probe_utils.POSTGRES)` for `sort` identifiers in `_query_search()`.
- Validate or escape `self.organization` before interpolating into the Solr `fq` parameter.

### Resolution (2026-12-15, adversarial review)

- **`fq` half: fixed.** `_search_params()` now routes the organization value through `_solr_phrase()`, which backslash-escapes `\` and `"`; inside a Solr quoted phrase those are the only special characters, so nothing can break out of the phrase, and legitimate slugs are byte-identical to before.
- **`sort` half: not a defect; the suggested fix would have broken it.** `datastore_search` sort is not SQL. CKAN's backend parses each clause with `_parse_sort_clause` (verified in CKAN master, `ckanext/datastore/backend/__init__.py`): it strips exactly one pair of surrounding quotes, rejects any field not in the resource's known fields, and only then re-quotes the validated field server-side via `identifier()`. The original verbatim interpolation is the format that parser expects, and server-side field validation closes the injection path. Applying `quote_ident` doubling made a column named `we"ird` arrive as `we""ird` after the strip and fail validation. The client code now carries a comment recording this, and a test pins the wire format.
- Residual, pre-existing and unchanged: a column name containing a comma corrupts the server-side clause split (CKAN splits sort on commas before parsing); the failure mode is a rejected request, not injection. The `q` parameter in `_search_params` passes the user's catalog search string to Solr verbatim by design and is intentionally out of scope.

---

## 6. Low (Test Infrastructure): Frontend Unit Tests Fail on Node 25+/26+ Due to `localStorage` / `jsdom` Conflict

### Locations

- `vitest.config.ts` (lines 20–22)
- Triggered in `src/app/dfSlice.tsx` (line 578) and tests under `tests/frontend/unit/`

### Details

As originally reported: running `npm test` on Node `v26.13.0` fails tests with `TypeError: Cannot read properties of undefined (reading 'clear'|'getItem'|'setItem'|'removeItem')` because Node's built-in `globalThis.localStorage` conflicts with Vitest's `jsdom` environment when `--localstorage-file` is not configured.

Validation notes (2026-12-15), which narrow this finding:

1. Proven by code: `vitest.config.ts` uses the `jsdom` environment with `setupFiles: ['./tests/frontend/setup.ts']`, and `tests/frontend/setup.ts` (lines 1–6) contains no storage shim. No `--localstorage-file`, `--no-experimental-webstorage`, or `environmentOptions` setting exists anywhere in the repo. `src/app/dfSlice.tsx:578` is an unguarded import-time `localStorage.getItem(...)` that contradicts the same file's guarded pattern at lines 1609–1613, 1627, and 2890. All four error verbs occur unguarded in tests, for example `localStorage.clear()` in `AuthButton.test.tsx:66` and `MapView.test.tsx:51`.
2. Not proven by code: the exact attribution to Node's built-in Web Storage versus Vitest/jsdom global-population internals. That ordering lives in those packages, and `node_modules` was not present during validation. The mechanism is plausible; the attribution is not established.
3. The original "39 tests" count does not reconcile. `vitest.config.ts` includes 137 test files; about 50 files reference `dfSlice` (roughly 628 test blocks, only about 6 mock it away), so an import-time throw at `dfSlice.tsx:578` would fail about 44 unmocked files at collection, as failed suites. "39" is plausible as failed files or as a partial run, but as written it is not derivable from the code.
4. Mitigating context: Node 25/26 is outside the supported range. CI pins Node 22 (`.github/workflows/python-build.yml`, `desktop-build.yml`) and the README requires Node 22.12+. This is a forward-compatibility break, not a failure on the pinned toolchain.
5. The production-code side of the same root cause is wider than this finding: see finding 19. A `setup.ts` shim fixes the test side and all of finding 19's test exposure; fixing only `dfSlice.tsx:578` would not.

### Suggested Fix

- Configure a clean `localStorage` shim in `tests/frontend/setup.ts` or pass `--no-experimental-webstorage` / upgrade Vitest/jsdom to a version that isolates Node's Web Storage API.
- Guard the import-time access at `src/app/dfSlice.tsx:578` the way the same file already guards its other `localStorage` accesses.
- Pin the supported Node range (`engines` / `.nvmrc`) so the forward-compatibility gap is explicit; see finding 23.

### Resolution (2026-12-16, adversarial review)

Fixed and runtime-verified on Node v26.13.0 (the reported version): the failure reproduced verbatim before the fix (`TypeError` at `dfSlice.tsx:578` during collection) and the suite runs after it. `tests/frontend/setup.ts` now probes the ambient storage and, when it is missing or unusable, installs an in-memory `MemoryStorage`; `dfSlice.tsx` reads the stored model id through a guarded helper matching the file's existing pattern. Two corrections to the original framing, both from the review: (1) the mechanism is that Vitest does not populate the storage globals from the jsdom window in this version, so on Node 25+ the global test code sees is Node's own unusable one — there is no jsdom storage to restore, and the in-memory implementation is the operative path; (2) `MemoryStorage` stores entries out-of-band and exposes them through a proxy, because repo code enumerates cache keys with `Object.keys(localStorage)` (`liveDataPick.ts`) and entry names must not collide with Storage members. The Node-range pin stays with finding 23, which owns it. Closing this finding does not close finding 19: the production-code cluster of unguarded storage accesses remains open there; the shim only restores the test side to the status quo the pinned toolchain always had.

---

## 7. High (Security): LLM `api_base` SSRF to Loopback / Private Network in Default "Open Mode"

### Locations

- `py-src/data_formulator/security/url_allowlist.py` (lines 63–71, 136–155)
- `py-src/data_formulator/routes/agents.py` (lines 281–283)
- `py-src/data_formulator/routes/configurations.py` (lines 313–314)

### Details

1. `_is_metadata_address()` only blocks cloud metadata and link-local addresses. Private and loopback addresses are allowed, and the module docstring states this is by design, so local model servers stay reachable.
2. `validate_api_base()` returns without any check when `DF_ALLOWED_API_BASES` is not set. Open mode is the default, and user-supplied model `api_base` / `endpoint` values are validated only through that function.
3. Runtime-checked with `DF_ALLOWED_API_BASES` unset: `127.0.0.1:8080`, `10.0.0.5:9000`, `192.168.1.1`, `[::1]`, and `localhost:5567` were all allowed; only `169.254.169.254` was rejected.
4. Safe for a single-user local deployment. In a hosted / multi-user deployment that does not opt into enforce mode, an authenticated user can point the server's LLM client at loopback or private-network services.

### Suggested Fix

- In non-local / multi-user mode (`not is_local_mode()`), require enforce mode, or block loopback and private-network `api_base` values by default, in the same way cloud metadata addresses are always blocked.
- Keep open mode available for local single-user deployments, where reaching a local model server is an intended use.

### Disposition (2026-12-16)

Issue-first, per the audit gate: private-network reachability is a deliberate design decision for local model servers, so this goes to the maintainers as an issue rather than a unilateral code change. Draft prepared and adversarially reviewed (verdict Conditional, all conditions applied): `data-formulator-issue-draft-7-api-base-ssrf.md` in the working files. Review corrections folded in: the user-reachable call site is `routes/agents.py` only (the `configurations.py` site is administrator-gated); exposure is profile-dependent (non-managed hosted is exposed by default; a fresh managed install disables user models until an administrator enables them); reflection is an oracle plus error text, with full reflection only against LLM-shaped internal endpoints; the proposal discloses the `is_local_mode()` edges it inherits and the enforce-mode migration cost for internal-gateway deployments, and offers an explicit hosted opt-in (`DF_ALLOW_PRIVATE_API_BASES`) as an acceptable alternative shape. Not filed anywhere yet.

---

## 8. High (Security): Azure Blob `connection_string` Embeds an Unchecked Blob Endpoint

### Locations

- `py-src/data_formulator/data_loader/azure_blob_data_loader.py` (lines 34, 109–113, 136–137, 150–151)
- Compare with `py-src/data_formulator/data_connector.py` (line 459)

### Details

1. The separate `endpoint` parameter is strictly validated in this loader (https, no port), and `endpoint` is also covered by `_HOST_PARAMS`.
2. `connection_string` is not in `_HOST_PARAMS`, is never parsed for a host, and is passed verbatim to `AzureFileSystem.from_connection_string()` / `BlobServiceClient.from_connection_string()`.
3. A connection string carrying `BlobEndpoint=http://169.254.169.254/` (or any internal HTTP service) therefore reaches the Azure client without ever passing `reject_cloud_metadata_host()`.

### Suggested Fix

- Parse the connection string before use, extract its `BlobEndpoint` (and any other endpoint components), and run `reject_cloud_metadata_host()` on each one.
- Alternatively, disable the `connection_string` parameter in non-local / multi-user mode, as with finding 2.

### Resolution (2026-12-16)

Fixed per the first suggestion. `_validate_connection_string_endpoints()` in `azure_blob_data_loader.py` parses the connection string in `__init__` (before any client is built from it) and runs `reject_cloud_metadata_host()` on every endpoint component present, primary and secondary, plus the blob endpoint derived from DefaultEndpointsProtocol / AccountName / EndpointSuffix when no usable BlobEndpoint is present. The PR #1 completeness test's exemption note for `connection_string` now credits this loader-side check. Adversarial review verdict was Blocked on one real bypass, since fixed and pinned by regression tests: a present-but-empty `BlobEndpoint=` suppressed the derived-endpoint check in the first version, while the Azure SDK treats empty as absent and derives, and a suffix carrying userinfo (`evil@169.254.169.254`) makes the derived host the metadata address. Scope stays metadata-only, matching finding 1: loopback and private endpoints (Azurite, private-link blob hosts) keep working, and whether hosted deployments should accept user-supplied storage credentials at all remains finding 2's product question, not this fix. 78 tests pass across the loader and connector-metadata suites.

---

## 9. High (Security): Athena `aws_profile` Selects Server-Side `~/.aws` Credentials With No Local-Mode Gate

### Locations

- `py-src/data_formulator/data_loader/athena_data_loader.py` (lines 68, 155–163)
- Compare with `py-src/data_formulator/data_connector.py` (lines 1218–1222)

### Details

1. The loader accepts a user-supplied `aws_profile` and passes it directly to `boto3.Session(profile_name=self.aws_profile)`, which resolves profiles from the server process's `~/.aws/credentials` and `~/.aws/config`, including SSO profiles.
2. There is no `is_local_mode()` check. `data_connector.py` only hides / gates `local_folder` in non-local mode; no equivalent gate exists for this parameter.
3. Same defect class as finding 2, by a different mechanism: in a hosted / multi-user (`--managed`) deployment, a remote user can use, or probe for the existence of, any AWS profile configured for the server process. Which profiles exist is deployment-dependent.

### Suggested Fix

- Disable or hide `aws_profile` when `not is_local_mode()`, or restrict it to an allowlist of profiles configured by the server operator.
- In managed mode, prefer credentials issued for the individual user (for example via the per-user credential vault) over server-side shared profiles.

### Resolution (2026-12-16)

Fixed per the first suggestion, mirroring finding 2's gate: `reject_aws_profile_in_hosted_mode()` in `external_data_loader.py` refuses a non-empty `aws_profile` when `not is_local_mode()`, and `AthenaDataLoader.__init__` calls it before anything else. Adversarial review confirmed Athena is the only loader where a user parameter names an entry in the server's own credential store (tree-wide sweep; the S3 loader's ambient default chain and Azure Blob's `credential_chain` selector grant no identity a user could not already invoke and stay as-is). Disclosures: the gate's advice names per-user credentials or local mode only, because this loader has no default-credential-chain fallback (with neither a profile nor explicit keys it requires the keys). Migration effect, same as finding 2: a hosted deployment with saved Athena connectors that use `aws_profile` will fail construction on reconnect, and the auto-reconnect path clears the stored credentials after retries; operator-configured shared connectors are not exempt. Local mode is untouched. 3 new tests pass.

---

## 10. Medium (Security): Redirect-Following Defeats the Initial Host Check in Cube and Superset

### Locations

- `py-src/data_formulator/data_loader/cube_data_loader.py` (lines 111–122)
- `py-src/data_formulator/data_loader/superset_client.py` (throughout; for example lines 39–46, 163–168)
- `py-src/data_formulator/data_loader/superset_auth_bridge.py` (lines 26–35)
- `py-src/data_formulator/data_loader/superset_data_loader.py` (lines 142–143)

### Details

1. Cube: the session request is made with default redirect handling and no per-hop host check. `api_url` is in `_HOST_PARAMS`, so only the first hop is checked.
2. Superset: all client calls use default redirects, and the login POST in `superset_auth_bridge.py` can replay method and body on a 307/308 redirect. `url` is in `_HOST_PARAMS`, so again only the first hop is checked.
3. This extends finding 1, item 2, to two more loaders. It is SSRF only: `requests` strips `Authorization` headers on a cross-host redirect, so no token leakage is claimed here.
4. Secondary: `superset_data_loader.py:142–143` silently downgrades a scheme-less URL to `http://`, which would send credentials over HTTP.

### Suggested Fix

- Apply the same manual-redirect pattern as `CkanDataLoader._open()`: `allow_redirects=False`, and `reject_cloud_metadata_host()` on each redirect target.
- Default a scheme-less Superset URL to `https://`, or reject it.

### Resolution (2026-12-16)

Fixed. `safe_http.py` gains `request_following_safe_redirects()`, a general-method sibling of finding 1's GET helper: per-hop scheme and metadata checks, credential headers sent only to the issuing host on the original scheme, requests-compatible conversion for the methods the loaders use (301/302 POST to GET with body and content headers dropped, 303 likewise except HEAD, 307/308 replay), and the same 5-redirect cap. Cube's API token moved from a session header to a per-request credential header; all nine Superset client calls and all four auth-bridge calls route through it; a scheme-less Superset URL now defaults to `https://`. Disclosures from the adversarial review: credentials carried in a request BODY (the bridge's login username/password, the SSO token in the exchange body) still replay on 307/308 to whatever non-metadata host the configured Superset server names, which is parity with `requests` and with the pre-fix behavior, and the finding's no-leakage rationale only ever covered headers (the exchange secret header did leak cross-host before, because `requests` strips only `Authorization`; it is now a gated credential header). One divergence from `requests` is documented in the helper: non-POST methods keep their body across 301/302, where `requests` would convert them; no caller sends them. Follow-up observation, not fixed here: Dataverse's `_request` follows redirects the same old way, but its hosts are suffix-allowlisted by its normalizer, and Power BI's likewise against a constant host, so neither is the arbitrary-host case this finding targeted. 172 tests pass across the affected suites.

---

## 11. Medium (Security): MySQL `fetch_data_as_arrow` Interpolates Raw `source_table` Into `FROM`

### Locations

- `py-src/data_formulator/data_loader/mysql_data_loader.py` (lines 124, 198–204)
- Contrast with the same file at lines 236–245

### Details

1. `base_query = f"SELECT {col_list} FROM {source_table}"`. In the dotted branch the table name is unquoted; in the no-dot branch it is backticked without escaping embedded backticks.
2. The same file's structured path uses `probe_utils.quote_ident(..., MYSQL)`, and the PostgreSQL, MSSQL, ClickHouse, and Snowflake loaders all quote identifiers. This path is the outlier.
3. A caller-supplied dotted value (for example a JOIN chain) executes with the connection's credentials via `cur.execute`. There is no pinned-database confinement, unlike Snowflake and ClickHouse.
4. This is a read-scope expansion. Exact payload shapes need a live MySQL check.

### Suggested Fix

- Quote each dotted segment with `probe_utils.quote_ident(..., MYSQL)`, as the structured path in the same file already does, and confine the table to the connection's database where the other loaders do.

### Resolution (2026-12-16)

Fixed, with one deliberate deviation from the suggested fix. Each dotted segment of `source_table` is now quoted with `probe_utils.quote_ident(..., MYSQL)`, exactly as `_structured_target` in the same file does, and the plain branch is quoted the same way; a JOIN chain, an embedded backtick, extra dots, and statement separators all stay inside one quoted identifier or are rejected (10 tests). The confinement half of the suggestion was NOT adopted, on evidence assembled in the adversarial review: the same file's structured path already accepts dotted cross-database names, the loader's `database` parameter is optional by design ("leave empty to browse all databases"), the PostgreSQL loader documents cross-database fetch as a feature, and Snowflake, cited as the confining contrast, pins only its catalog, not its fetch path; MSSQL is the only peer that confines by construction. Cross-database reads bounded by the MySQL credential's grants are therefore treated as intended behavior, not as part of this defect. Two residuals in the same call chain were found by the review and fixed in the same change: `_safe_select_list` interpolated the schema/table into a string literal through `_esc_str`, which does not escape backslashes, so under MySQL's default sql_mode a trailing backslash could escape the closing quote (the MySQL call sites now escape backslashes first; `_esc_str` itself is unchanged because the same pattern is safe in PostgreSQL's standard-conforming strings); and the column names `_safe_select_list` reads back from `information_schema` were interpolated into the select list with raw backticks and are now backtick-doubled. Noted and left, at lower severity: `search_catalog`'s `_esc_str`'d LIKE pattern shares the backslash caveat and does not escape LIKE wildcards (cosmetic). One fail-closed behavior change: whitespace-padded dotted names (" db.tbl ") now error instead of resolving, because the segments are quoted verbatim after stripping backticks only; no in-repo caller pads names.

---

## 12. Medium (Security): MSSQL Connection-String Injection via `;` in Any Parameter

### Locations

- `py-src/data_formulator/data_loader/mssql_data_loader.py` (lines 26–102, 177–182, 192)

### Details

1. The ODBC connection string is built by interpolation: `SERVER=…;DATABASE=…;Encrypt=…;TrustServerCertificate=…;UID=…;PWD=…`, from free string parameters, with no validation for `;` in any of them.
2. A value such as `database = "master;Encrypt=no;TrustServerCertificate=yes"` could, under typical last-wins ODBC parsing, downgrade TLS or disable certificate validation.
3. Confidence: the interpolation is confirmed in code; the override effect depends on driver parsing and needs a live check.

### Suggested Fix

- Reject `;` (and other connection-string delimiters) in every parameter that is interpolated into the connection string, or build the connection with a structured API / proper escaping instead of string interpolation.

### Resolution (2026-12-16)

Fixed, and the verification changed the finding's stated effect. Every interpolated parameter (`server`, `database`, `user`, `encrypt`, `trust_server_certificate`) now rejects `;`, `{`, and `}` before any connection attempt; the port is int-parsed, range-checked, and interpolated as the parsed integer; the password, which may legitimately contain delimiters, is brace-quoted when it contains one (`{...}` with `}` doubled), and plain passwords pass through byte-identical (pinned by a test). The brace-quoting rule was verified against the installed driver's own code rather than assumed from ODBC convention: mssql-python 1.19.0's `connection_string_parser._parse_braced_value` and its builder's `_escape_value` implement exactly this escaping. The same source check corrected the finding's headline: that parser raises on duplicate keywords, so the literal last-wins TLS downgrade described above does not occur on this driver; the demonstrated risks were smuggling allowlisted keys the loader never sets (for example `Failover_Partner`, `APP`) and duplicate-key connection breakage, both of which the rejection blocks. Known limitation, accepted: a database whose name legally contains `;`, `{`, or `}` can no longer be connected to through this loader; brace-quoting `DATABASE` the same way as the password is the noted future remedy if such a database ever matters. A sibling sweep found no other loader building a connection string by interpolation (MySQL, PostgreSQL, Snowflake, and Databricks all pass keyword arguments). 10 new tests; 43 pass across the affected suites.

---

## 13. Medium (Security): `POST /api/tables/open-workspace` Is Not Gated by `is_local_mode()`

### Locations

- `py-src/data_formulator/routes/tables.py` (lines 469–490)
- Contrast with `py-src/data_formulator/routes/logs.py` (line 48) and `py-src/data_formulator/routes/model_endpoints.py` (lines 77–78)

### Details

1. The route checks only that `workspace_backend == 'local'`, which is the default and is also true for anonymous hosted deployments.
2. It then runs `subprocess.Popen(["open" / "explorer" / "xdg-open", home_path])` on the server and returns the server's absolute home path in the response.
3. No identity or local-mode gate is applied, unlike the comparable routes in `logs.py`, `model_endpoints.py`, and `browser.py`, which are gated correctly.

### Suggested Fix

- Gate the route with `is_local_mode()`, as the comparable routes already do, and do not return the server's absolute home path to a remote caller.

### Resolution (2026-12-16)

Fixed. The route now raises `ACCESS_DENIED` unless `is_local_mode()`, before the backend check and before any filesystem or subprocess work; `ACCESS_DENIED` is one of the three codes this app's error contract maps to a real HTTP status (403). Two recorded decisions from the adversarial review. First, the route still returns the home path in local mode: the caller there is the machine's owner and the path is the feature's confirmation, so the suggested fix's second half is taken as "no remote caller receives it", which the gate now guarantees, rather than removing the return. (The frontend constant for this endpoint currently has no call site in `src/`.) Second, a systemic residual, not specific to this route: `is_local_mode()` is also true when an operator sets `DF_SINGLE_USER=1` on a non-loopback host, a mode whose startup warning states that every client that can reach the server acts as the local user; a local-mode instance behind a reverse proxy inherits the same exposure at every `is_local_mode()` gate in the app (logs, model endpoints, browser, connector dialogs), so it is recorded here once for the whole class rather than fixed route by route. A sweep of the routes package found no other ungated subprocess or home-path disclosure. 3 new tests.

---

## 14. Medium (Security): Self-Asserted Anonymous Identity; Session Migration Needs No Proof of Ownership

### Locations

- `py-src/data_formulator/auth/identity.py` (lines 146–147, 235–244)
- `py-src/data_formulator/routes/sessions.py` (lines 568–606, 608–633)
- `py-src/data_formulator/app.py` (line 414)

### Details

1. `ALLOW_ANONYMOUS` defaults to `"true"`. An anonymous identity is `browser:<X-Identity-Id header>` with no other credential, so the UUID is a bearer identifier: whoever presents it is that identity.
2. `/migrate` and `/cleanup-anonymous` check only that the target identity is `user:*` and that the source string starts with `browser:`. Any authenticated user who learns a victim's UUID can move-and-delete, or delete outright, all of that victim's workspaces.
3. There is no global authentication `before_request` in `app.py` that would add a second check; the only `before_request` present is the scheduler's.

### Suggested Fix

- Require proof of control of the source identity before migration or cleanup (for example a credential issued with that identity, not the identifier alone), and consider defaulting `ALLOW_ANONYMOUS` off for hosted deployments.

### Disposition (2026-12-16)

Escalated as an issue draft, not fixed locally: the remedy is an auth-design decision (a server-issued proof token for anonymous identities, most plausibly reusing the HMAC facility in `security/code_signing.py`), and anonymous mode is a deliberate, documented profile (DEVELOPMENT.md Profile 4), so the trade-off belongs to the maintainers. Draft: `data-formulator-issue-draft-14-anonymous-migration.md`, adversarially reviewed before filing; filing is Fabio's call. The review widened the scope in two ways that the draft now carries: the session list endpoint (`GET /api/sessions/list?source_identity=`) shares the same two prefix checks in read-only form and the migration dialog depends on it, and both POST handlers log the full source identity at INFO level, writing the bearer value to the deployment's logs. One adjacent observation was flagged but explicitly NOT verified and is not part of the issue: `migrate`/`cleanup`/`list` pass `source_id` to `get_workspace_manager()` after only a `startswith` check, without `_validate_identity_value`; whether the workspace manager sanitizes it as a path component needs its own check before anyone relies on it either way.

---

## 15. Medium (Frontend Performance): Per-Render Layout Work Beyond `MapView`

### Locations

- `src/views/DataThread.tsx` (lines 3234–3268)
- `src/maps/MapView.tsx` (lines 343–355)
- `src/views/SessionMenu.tsx` (lines 43–51)

### Details

1. `DataThread.tsx` has a `useLayoutEffect` with no dependency array that runs two full `querySelectorAll` sweeps, with `getComputedStyle` and `offsetHeight` per entry, on every render, including during streaming updates. Its set-state is guarded so it converges; the measurement cost does not.
2. The `ResizeObserver` pattern from finding 4 occurs in two more places: legend sizing in `MapView.tsx:343–355` and `SessionMenu.tsx:43–51` (the latter a `useLayoutEffect`, also with no dependencies).
3. Cleanup exists in all three places. This is churn and layout thrash, not a leak.

### Suggested Fix

- Give these effects dependency arrays scoped to the inputs they actually measure, or move the measurement behind a callback ref / observer that is installed once per element.

### Resolution (2026-12-16)

Fixed, with the DataThread scope stated precisely. SessionMenu: the effect now depends on `[activeWorkspace]`, the workspace whose name it measures; the observer covers size changes between switches. (One accepted cosmetic edge: a late font load that changes the name's scrollWidth without resizing its box or changing the workspace no longer refreshes the overflow fade until the next switch or resize; the old per-render effect covered that incidentally.) MapView legend sizing: the observer is now installed once per element and held in a ref; the effect still runs per render but no-ops unless the legend element changes, is expanded, or disappears, and a mount-only cleanup disconnects on unmount. DataThread: deliberately NOT given a dependency array, and the improvement is narrower than this finding's wording. Entry heights can change for reasons outside the component's inputs, and the design re-measures whenever no run is active; that behavior is retained. What changed is the order of the skip checks in both measurement loops (verified outcome-identical across the full truth table in the adversarial review): already-measured entries and known flow blocks are now skipped before the `offsetHeight` read that forces layout, so during streaming renders with a stable layout signature the sweeps no longer force a reflow per entry. The two `querySelectorAll` traversals, the shelf read, and full re-measurement on idle renders remain, by design. tsc clean; 91 frontend tests pass across the MapView, SessionMenu, and thread suites.

---

## 16. Low–Medium (Test Infrastructure): CI Never Runs the Frontend Unit Tests

### Locations

- `.github/workflows/python-build.yml` (lines 29–32)
- `.github/workflows/desktop-build.yml` (line 58)
- `package.json` (`"test": "vitest run"`)

### Details

1. No workflow invokes `vitest`, `npm test`, or `yarn test`. `python-build.yml` runs only `yarn install` and `yarn build`; `desktop-build.yml` runs only three backend pytest files.
2. A regression like finding 6, or any other frontend unit-test failure, would therefore not be caught in CI on any Node version, including the pinned Node 22.

### Suggested Fix

- Add a CI step that runs the frontend unit tests on the pinned Node version.

### Resolution (2026-12-16)

Fixed. `python-build.yml` now runs `yarn test` (the repo's `vitest run` script, Yarn Classic) after the frontend build, on the workflow's pinned Node 22. Scope, stated honestly: the workflow triggers only on `main`, like the rest of the project's CI, so pull requests against upstream's active `dev` branch still get no CI coverage; extending the triggers is a one-line maintainer-workflow decision this fix does not make. Two consequences were chosen consciously: the step sits inside the single `build` job, so a frontend test failure also gates the Python artifact and the `[deploy]` publish path (coherent, since the shipped artifact embeds the built frontend), and the first CI run of the suite is unverified; the suite is green locally on Node 26 with finding 6's storage shim, which is a no-op on the pinned Node 22 toolchain, but the first GitHub-hosted run should be observed before merges start assuming it is green.

---

## 17. Low–Medium (Security): Kusto Table Name Unescaped in `['…']`

### Locations

- `py-src/data_formulator/data_loader/kusto_data_loader.py` (lines 414, 955)
- Contrast with the same file at lines 576–582

### Details

Table names are interpolated into KQL as `['{table}']` at two call sites without escaping, while the loader's own `_kql_ident` (used for columns) escapes correctly. A table name containing `']` could break out of the identifier. Confidence: plausible; needs a live Kusto check.

### Suggested Fix

- Route table names through `_kql_ident`, as columns already are.

### Resolution (2026-12-16)

Fixed. Both raw sites (the fetch pipeline's leading segment and `get_metadata`'s `.show table ... schema as json`) now route the table name through `_kql_ident`, the escaper columns and the probe compiler already used; a sweep confirms no other table or database name is interpolated into KQL anywhere in `py-src`. Output is byte-identical for every name Kusto actually permits. The realistic exposure was never a stored table name (the breakout characters are not legal in Kusto entity names) but an attacker- or agent-controlled `source_table`/path string parsed as KQL syntax; this is defense in depth at that boundary. One caveat, inherited from this finding: the escaper's `\'` handling inside `['…']` is not specified in Microsoft's published entity-name reference and has not been verified against a live cluster or the Kusto.Language parser, so the escaping is the codebase's established convention rather than a proven close; a live-cluster check remains the open verification item. 56 Kusto tests pass, including new tests pinning both sites and plain-name byte identity.

---

## 18. Low–Medium (Security): Cosmos DB Disables TLS Verification by Substring Match

### Locations

- `py-src/data_formulator/data_loader/cosmosdb_data_loader.py` (lines 62–67)

### Details

`connection_verify` is set to `False` when `"localhost" in self.endpoint`, matched against the whole URL string rather than the parsed hostname. An endpoint such as `https://localhost.attacker.example/` qualifies, disabling TLS verification for a remote host. Exploitation also needs a man-in-the-middle position, which is why this is not rated higher.

### Suggested Fix

- Parse the endpoint and compare its hostname exactly (`localhost`, `127.0.0.1`, `::1`) before disabling verification, if the local-emulator case must be supported at all.

### Resolution (2026-12-16)

Fixed. The endpoint is parsed with `urlparse` and verification is disabled only when the parsed hostname is exactly `localhost`, `127.0.0.1`, or `::1`; every remote lookalike (suffix domains, path or userinfo tricks, trailing dot, scheme-less input) keeps verification on, failing closed. The loopback exception itself stays: the local emulator is a deliberately supported flow (the connector's default endpoint, its auth guide, and the project's own integration harness all use it). A sibling sweep found no other implicit TLS downgrade: the OIDC provider's `CERT_NONE` is an operator-set environment opt-out with verification on by default, and ClickHouse exposes an explicit user-facing parameter defaulting to verify. 11 tests pin the gate, including the case-folded `LOCALHOST` form the parser normalizes.

---

## 19. Low–Medium (Functional): Unguarded `localStorage` Cluster in Production Code

### Locations

- `src/app/App.tsx` (lines 1300–1301, 1377–1380, 1391)
- `src/app/AuthButton.tsx` (lines 69–70)
- `src/app/IdentityMigrationDialog.tsx` (line 80)
- `src/views/DataSourceSidebar.tsx` (lines 201–205, 213, 237)
- `src/components/ConnectedSourceOverview.tsx` (lines 84–87, 96)
- `src/views/DataThread.tsx` (lines 2742–2743, 2752)

### Details

1. Most of the codebase guards `localStorage` access (`src/app/identity.ts:52–66`, `dfSlice.tsx:1609–1613`, and others). The locations above do not, which makes them outliers rather than a house style.
2. The most consequential is `App.tsx`: a throw in the auth-init IIFE means `setAuthChecked(true)` at line 1391 is never reached, so authentication can hang instead of failing visibly. In `IdentityMigrationDialog.tsx:80` a throw happens before the purge / redirect step.
3. This is the production-code counterpart of finding 6: the same environments that break the tests (storage unavailable or replaced) break these paths at runtime.

### Suggested Fix

- Route these accesses through the existing guarded helper in `src/app/identity.ts`, or wrap them the way `dfSlice.tsx` already wraps its own.

### Resolution (2026-12-16)

Fixed. `src/app/identity.ts` gained three guarded accessors (`safeStorageGet/Set/Remove`, try/catch, reads return null on failure), and all 18 unguarded call sites across the six listed files now route through them; a sweep of the rest of `src/` found every other direct storage access already guarded. The auth-init flow can no longer hang on a storage throw (the persist step and the initial reads are guarded, so `setAuthChecked(true)` is always reached), sign-out and migration completion no longer strand on the purge/redirect steps, and behavior with working storage is unchanged. A new test pins the guard property itself (storage stubbed to throw on every operation). Follow-up observation, not fixed here: `src/app/oidcConfig.ts` hands `window.localStorage` to oidc-client-ts's `WebStorageStateStore`; that is library-mediated rather than a direct call site, and wrapping it is a design choice for a separate change.

---

## 20. Low (Security): Flask Session Cookie Has No `Secure` Flag

### Locations

- `py-src/data_formulator/app.py` (lines 50, 55–56)
- `py-src/data_formulator/auth/token_store.py` (lines 91, 130–150)
- `py-src/data_formulator/auth/providers/oidc.py` (lines 305–308)

### Details

The session cookie is configured with `HttpOnly` and `SameSite=Lax` only. The session backs SSO and service-token flows, so in an HTTPS deployment without `Secure`, the cookie can also be sent over a plain HTTP request to the same host. This is a deployment-dependent hardening gap, not a standalone vulnerability.

### Suggested Fix

- Set `Secure` on the session cookie when the deployment is served over HTTPS (or unconditionally, with a documented local-HTTP exception).

### Resolution (2026-12-16)

Fixed. `SESSION_COOKIE_SECURE` now defaults to on, with a documented opt-out (`DF_SESSION_COOKIE_SECURE=false`) for deployments genuinely served over plain HTTP; the variable is documented in `.env.template` and in DEVELOPMENT.md's container-sharing paragraph, the one documented setup the new default affects. The flag reaches the emitted cookie through both the flask-session server-side backend and the plain cookie-session fallback, and a sweep confirms the session cookie is the only cookie the app sets, so the coverage is complete. Local browser flows are unaffected (localhost is a trustworthy origin for Secure cookies); the desktop shell's webview handling of a Secure cookie from 127.0.0.1 is unverified, though desktop local mode does not depend on the session cookie for its identity. Config-level tests pin the default and the opt-out.

---

## 21. Low (Security): Snowflake `account` Parameter Unvalidated

### Locations

- `py-src/data_formulator/data_loader/snowflake_data_loader.py` (lines 119, 138–144)

### Details

`account` is passed to the connector without normalization, unlike `database` and `schema` in the same loader, which are normalized. Whether an attacker-controlled `account` value can redirect the connection cannot be determined from this repository, so no SSRF claim is made. Recorded so the inconsistency is visible and can be closed with a live check.

### Suggested Fix

- Validate `account` against the expected Snowflake account format, as `database` and `schema` are already validated.

### Resolution (2026-12-16)

Fixed, with the premise corrected. `database` and `schema` are not validated; they are normalized by `_normalize_ident` and made safe by double-quoting at emission. `account` cannot be protected that way: it is not a SQL identifier but a value the connector builds a host from, so an allowlist is the only available mechanism. The constructor now rejects any account that is not dot-separated alphanumeric segments (hyphens and underscores allowed inside segments), which covers the documented forms (org-account, bare locator, locator with region and cloud segments, privatelink), plus a specific rejection of values ending in `.snowflakecomputing.com`, the common paste-the-hostname mistake (the bare string `snowflakecomputing.com` without a leading label still passes the shape check and simply fails to connect). The check runs in the loader's only connection path, before connecting. Consistent with this finding's restraint, no SSRF claim is made or closed: the validation guarantees the value can only ever become a subdomain chain under Snowflake's own domain. 21 tests pass in the loader's suite, 13 of them new.

---

## 22. Low (Security): Dataverse Residual Redirect Gap

### Locations

- `py-src/data_formulator/data_loader/dataverse_data_loader.py` (lines 449–455)

### Details

Requests pre-check the URL against the environment origin, then follow redirects with no per-hop re-check, which is the same shape as findings 1 and 10. Impact is limited here: the environment host is suffix-allowlisted (see the appendix), and `Authorization` headers are stripped on a cross-host redirect. Confidence: plausible, and limited.

### Suggested Fix

- Apply the manual-redirect pattern from finding 10 for consistency, even though the residual risk is low.

### Resolution (2026-12-16)

Fixed. `_request` now goes through `request_following_safe_redirects` (the finding 10 helper), so every redirect hop is metadata-checked before it is requested, and the bearer token travels as a credential header re-attached only on the environment's own host and scheme. Scope, stated precisely: redirect hops are metadata-checked and credential-gated but not origin-confined; a hop to another non-metadata host is followed without credentials, which is parity with the previous `requests` behavior and with the finding 10 pattern. A same-host https-to-http downgrade is likewise followed without the token (never sent in plaintext) and fails as an ordinary authorization error. Reviewed and deliberately out of scope: `discover_environment_auth` already disables redirects, and `refresh_delegated_token` keeps default redirect handling against a login host validated during discovery, a different trust boundary; neither is changed here. A new test proves a redirect to a metadata address raises before any second request is issued; the 16-test Dataverse suite passes.

---

## 23. Low (Infrastructure): Version Drift and Small Items

### Locations and details

1. No `engines`, `packageManager`, or `.nvmrc` in `package.json`, which is the enabling condition for finding 6. `@types/node` is `^20.14.10` (line 136) while CI runs Node 22.
2. Python version drift: `.python-version` says 3.11, CI uses 3.12, and `pyproject.toml` (line 12) requires `>=3.11`.
3. `pytest.ini` (lines 2–4) lists `tests/frontend` as a test path, but no Python tests live there; the entry is dead.
4. `src/views/DataThread.tsx:2760–2770` writes `localStorage` inside a state updater, in a no-dependency effect, under `StrictMode` (`src/index.tsx:27`), so the write can run more than once and during render-phase bookkeeping.
5. Unmemoised work: `DataThread.tsx:3288–3303` is O(entries × nodes × charts) per render, and `MapView.tsx:1573` does similar unmemoised work. Plausible performance cost; needs a runtime profile to size.
6. `MapView.tsx:770–774`: the `onDrawn` callback is allocated and invoked on every render.

### Suggested Fix

- Pin the Node and Python ranges in the repo (`engines` / `.nvmrc`, one Python version story), remove the dead `pytest.ini` entry, and memoise or move the per-render work listed above.

### Resolution (2026-12-16)

Item-by-item dispositions. (1) Node: `package.json` gains `engines: node >=22.12` (matching the README's stated requirement) and a `.nvmrc` pinning 22, agreeing with both CI workflows and the Dockerfile frontend stage. Two parts deliberately not done: `@types/node` stays at `^20` because `package.json` and `yarn.lock` must move together for CI's frozen-lockfile install and a lockfile regeneration is out of proportion for a types-only lag, and no `packageManager` field is added (Yarn Classic is in use; `engines` plus `.nvmrc` carry the pin). (2) Python: `.python-version` moves to 3.12, matching CI; `pyproject.toml`'s `>=3.11` stays as the library floor. The Dockerfile runtime stage remains on `python:3.11-slim`, legal under that floor; the dev/CI drift this item flagged is closed, the Docker base image is unchanged. (3) The dead `tests/frontend` entry is removed from `pytest.ini`; no Python tests or collection behavior depended on it. (4) DataThread: the thread-breaks storage write moved out of the state updater; the merge effect now builds on a latest-state ref that the workspace-load effect updates earlier in the same effect pass, so a workspace switch cannot merge on the previous workspace's state, and the write no longer runs inside render-phase bookkeeping. (5) The unmemoised per-render work is NOT changed and remains open: the finding itself rates it plausible and unsized without a runtime profile, and memoising either site blind carries stale-cache risk. (6) The MapView `onDrawn` item is cleared on review, not fixed: its only consumer, `MapSnapshot`, uses each invocation to reset a settle-debounce timer and captures only after invocations stop, so the per-render call is the settle mechanism itself.

---

## 24. Medium (Infrastructure): Dockerfile Omits `vite-plugins/`, Breaking the Documented Docker Build

### Locations and details

- `Dockerfile` (frontend-builder stage, lines 12–18): the stage copies `package.json`, `yarn.lock`, `index.html`, `tsconfig.json`, `vite.config.ts`, `eslint.config.js`, `public`, and `src`, but not `vite-plugins/`.
- `vite.config.ts:4` imports `./vite-plugins/dfReactRuntime`, so `yarn build` inside the image fails while loading the Vite config: `Could not resolve "./vite-plugins/dfReactRuntime"`. The documented Docker path (README Option 3, `docker compose up --build`) therefore cannot build from a clean checkout.
- Local `npm run build` is unaffected because it runs in the full source tree, which is how the omission survives ordinary development.
- Runtime-checked 2026-12-15: an Azure Container Registry cloud build of this tree failed at the frontend stage with exactly that error, and succeeded end to end (7m51s) after adding the missing copy line.

### Suggested Fix

- Add `COPY vite-plugins ./vite-plugins` to the frontend-builder stage, alongside the other config copies.

---

## Post-Sweep Queue

- **flint-chart 1.0.1 to 1.2.1 upgrade** (Fabio's decision, 2026-12-16: after this sweep). Spike verdict PARTIAL: installs, type-checks, and builds clean; the only breakage is the choropleth layer in `src/app/chartMaps.ts`, written against the pre-1.1 map model (4 tests in `chartMaps.test.ts`, proven upgrade-caused by control run). Includes the one-line `set-annotation` to `annotate-text` migration. Full report: `~/workspace/your_files/data-formulator-flint-1.2.1-spike-2026-12-16.md`; spike worktree preserved at `~/workspace/projects/df-flint-spike`.

## 25. Medium–High (Security): Redirect Credential Forwarding Ignores the Effective Port in `safe_http`

### Locations

- `py-src/data_formulator/data_loader/safe_http.py` (the credential predicate in both `get_following_safe_redirects` and `request_following_safe_redirects`, in every variant of the helper)

### Details

Reported by the GitHub Copilot reviewer on the upstream PR series (on #548 and the stacked PRs carrying the helper), 2026-12-16. The helper's credential predicate compared only scheme and hostname when deciding whether credential headers (`Authorization`, API tokens) travel to a redirect hop; the effective port was never part of the comparison, and the helper's API could not even represent one (callers pass `credential_host` as a bare hostname). A redirect to a different service on the same host at another port (explicit-to-different-explicit, explicit-to-default, or default-to-explicit) therefore carried the credential across an origin boundary, contradicting the module's own "a cross-origin redirect never carries them" statement.

Proven by adversarial verification, 2026-12-17: a stub transport recorded the `Authorization` header on every mismatched-port hop, for both helpers and every helper variant, and a real `requests` session against two local servers on different ports delivered the bearer <redacted> to the second server. Withholding still worked for the cases the existing tests covered (cross-host, https-to-http downgrade). Adjacent checks cleared: the metadata guard is not port-blind in a harmful way (it judges the resolved address, which a port does not change, and metadata addresses on explicit ports are rejected), and the `api_base` allowlist matches the full URL string, port included, when the pattern names it. Session cookies also cross ports, but that is the `requests` cookie jar's domain scoping, not this helper's predicate, and is not part of this finding. Severity is deployment-dependent: exploitation needs a genuinely different trust boundary on the same host at another port, or an open redirect that can choose one.

### Resolution (2026-12-17)

Fixed in the helper itself: `safe_http` now computes the credential origin's effective port once from the initial URL (the explicit port, else 443 for https / 80 for http) and requires scheme, hostname, and effective port to match on every hop; an unparseable port yields no effective port and credentials are never attached (fail closed). No caller changes were needed: every caller derives `credential_host` from the same configured base URL the helper starts from. Regression tests pin the full port matrix for both helpers (the mismatched-port and unparseable-port cases fail against the unfixed helper; the same-port and default-port-equivalence cases still forward), alongside the existing cross-host and downgrade controls. The fix is applied to every branch in this series that carries the helper as a follow-up commit.

## Appendix: Checked and Cleared

These areas were audited in the 2026-12-15 pass and no finding is made. They are recorded so the checks are not repeated and so a reader can see the audit's scope.

- **Dataverse `environment_url`**: suffix-allowlisted in its own normalizer (`dataverse_data_loader.py:40, 80–90`), so it is not a fourth host-parameter bypass for finding 1. Its residual redirect gap is finding 22.
- **Azure Blob `endpoint` and `account_name`**: strictly validated (see finding 8 for the `connection_string` exception).
- **PowerBI `workspace`**: fixed API base, GUID addressing thereafter.
- **Search Console `site_url`**: quoted into the request path and must be in the caller's verified site list (`search_console_data_loader.py:170–175, 215`).
- **Google Analytics `property_id`**: digits-only validation.
- **S3 and the remaining Athena parameters**, other than finding 9.
- **BigQuery `source_table`**: resolved through `client.get_table` before use.
- **`local_folder`**: jailed by `ConfinedDir` and hidden in non-local mode.
- **`sample_datasets`**: operator-configured URLs only, not user-supplied.
- **Demo-stream routes**: outbound URLs are hard-coded, not user-supplied.
- **Backend generally**: no `pickle` / `marshal` / unsafe `yaml.load` (all `safe_load`), no `shell=True` or `os.system`, workspace / share / theme paths confined via `security/path_safety.py` (`ConfinedDir`), session-import zip-slip defended (`datalake/workspace.py:1709–1760`), `accounts/fetch.py` hardened (https-only, manual redirects, `resolves_publicly()`), secret logging redacted by `security/log_sanitizer.py` (runtime-checked), CORS non-wildcard by default.
- **Frontend generally**: exactly one `dangerouslySetInnerHTML` (`TerminalApprovalDialog.tsx:141`, Prism-encoded), no unsafe `innerHTML` assignments, all 36 observer sites and all intervals have cleanup, and there are no `sessionStorage` uses.
