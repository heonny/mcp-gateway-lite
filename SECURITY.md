# Security Policy

## Supported Use

`mcp-gateway-lite` is intended to expose read-only MCP endpoints for trusted internal systems.

Before deploying it:

- Place it behind network controls or a reverse proxy.
- Use a strong bearer token and rotate it regularly.
- Scope backend credentials to the minimum read-only permissions required. Never give the gateway a superuser account.
- Upgrade to 0.2.0 or later. Earlier versions accept unauthenticated requests on percent-encoded paths.
- Keep query audit logging at `redacted` or `minimal` unless you explicitly need full text logging.

## Reporting a Vulnerability

Please do not open a public issue for security-sensitive reports.

Send vulnerability reports to the maintainer through a private channel first. Include:

- affected version or commit
- reproduction steps
- impact assessment
- suggested mitigation if available

The maintainer should acknowledge the report, confirm severity, and coordinate a fix before public disclosure.

## What the Gateway Enforces

- Postgres: each query runs in a `READ ONLY` transaction with `statement_timeout`, over the extended protocol, and is rolled back.
- ClickHouse: each query runs with `readonly=1`, `max_execution_time` and `max_result_rows`. An account whose profile sets `readonly=1` gets no limits from the gateway, because it refuses setting changes; set them in the profile.
- Redis: only allowlisted read commands. A call that exceeds the timeout fails for the caller, but Redis keeps running the command.

Not enforced by the gateway, so the backend account must restrict it: functions with side effects that a read-only transaction still allows (`pg_terminate_backend`, `pg_sleep`, advisory locks, server file access for superusers), and which tables the account can read. Postgres results are cut to `maxResultRows` after the server returns them, so a very large result still uses gateway memory; set a container memory limit.

## Hardening Notes

- Do not store bearer tokens or backend passwords in YAML files committed to git.
- Prefer separate read-only credentials for Postgres, Redis, and ClickHouse.
- Review exposed routes such as `/health` and `/metrics` before enabling public access.
- Set `security.allowedHosts` to the hostnames clients use, which blocks DNS rebinding. Include the host your container healthcheck and metrics scraper use, such as `127.0.0.1`.
- Validate reverse proxy and TLS settings in the deployment environment.
