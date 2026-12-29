# Trino

Use the Trino connector to browse catalogs, schemas, and tables exposed by a Trino coordinator.

## Connection fields

- **Host**: coordinator hostname or URL.
- **Port**: `443` for HTTPS (the default) or `8080` for HTTP.
- **User**: Trino session username.
- **Password**: optional. When supplied, the connector uses Trino Basic authentication.
- **Catalog / Schema**: optional scope filters. Leave them blank to browse all accessible catalogs and schemas.
- **HTTP scheme**: `https` by default. Basic authentication requires HTTPS; the Trino client rejects sending credentials over plain HTTP.
- **Verify**: keep enabled to verify the coordinator's TLS certificate.
- **TLS CA path**: optionally provide a local CA certificate path for a private or self-signed certificate.
- **Request timeout**: HTTP request timeout in seconds.

## Permissions

Use a Trino account with `SELECT` access to the catalogs, schemas, and tables you want to import. The connector only issues read queries for catalog discovery, metadata, imports, and agent probes. It does not create, alter, or drop source objects.

The connector reads table and column metadata from Trino's `system.jdbc.tables` and `system.jdbc.columns` tables. Make sure the Trino `system` connector is available to the session. Catalogs that restrict JDBC metadata visibility may not appear in discovery.

## Troubleshooting

- Confirm the coordinator is reachable from the Data Formulator host and that the port and HTTP scheme match the server configuration.
- If password authentication fails, use HTTPS and verify that the account is allowed to authenticate with Basic authentication.
- For a private CA, set **TLS CA path** instead of disabling certificate verification.
- If a catalog is missing, check the user's `SHOW CATALOGS`, `SHOW SCHEMAS`, and `SELECT` permissions in the Trino CLI.
