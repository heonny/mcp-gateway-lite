# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Fixed

- `/health` and Redis tool calls no longer hang while Redis is unreachable or connected but not answering. Commands are rejected instead of queued for reconnection, requests wait for the initial connection until at most 5 seconds after startup, and health commands time out after 5 seconds.

## [0.2.0] - 2026-12-23

Upgrade from 0.1.x: every earlier version lets unauthenticated requests through (first item below).

### Security

- Fixed an authentication bypass. A percent-encoded path such as `/%6dcp/<adapter>` or `/%6detrics` reached its handler without a bearer token, because the check compared the raw URL while the router matched the decoded path. Authentication is now attached to each route.
- Postgres queries run in a `READ ONLY` transaction over the extended protocol and are always rolled back. Data-modifying CTEs, `SELECT INTO`, `EXPLAIN ANALYZE` on a write and `nextval()` passed the keyword guard before. Session settings changed by one request no longer stay on the pooled connection.
- ClickHouse queries run with `readonly=1`, so the server rejects `SETTINGS` overrides and anything that is not a read. Accounts whose profile already sets `readonly` keep working: the gateway sends only the settings such an account may change.
- `/health` returns per-adapter details (backend user, address, port, error text) only to authenticated callers.
- Requests with an `Origin` header are rejected unless listed in `security.allowedOrigins`, and `security.allowedHosts` can restrict the `Host` header.
- Bearer tokens are compared in constant time.
- 5xx responses no longer include the internal error message, and 4xx responses carry their own status text instead of `Internal Server Error`.
- Audit logs below `full` no longer include backend error text, which can quote row values.
- Refreshed dependencies within their declared ranges to clear 68 production advisories reported by `pnpm audit --prod`, mostly in `hono`, `@hono/node-server` and the `express` tree pulled in by `@modelcontextprotocol/sdk`, plus `fast-uri` under `fastify`. `hono` is now 4.13.18 and `@hono/node-server` 2.1.8, a major version the SDK declares support for.

### Fixed

- The installed `mcp-gateway-lite` command and `npx mcp-gateway-lite` exited without starting the server. npm links the bin as a symlink and the entrypoint check compared it with the real file path.

### Added

- `security.queryTimeoutMs` (default 30000) cancels long Postgres and ClickHouse queries on the server and fails a long Redis call for the caller.
- `security.maxResultRows` (default 10000) caps returned rows, or the top-level elements of a Redis array reply; a truncated response says so.
- `security.allowedHosts` and `security.allowedOrigins`.

### Changed

- The SQL guard accepts leading comments, parentheses, `VALUES` and semicolons inside literals. Multi-statement input is rejected by the database instead of by a `;` search.
- The ClickHouse client timeout follows `security.queryTimeoutMs` instead of a fixed 5 seconds.
- The MCP server version reported to clients comes from `package.json`.
- The build compiles with TypeScript 7.1. The `typescript` name is aliased to `@typescript/typescript6` because typescript-eslint 8 still needs the TypeScript 6 API.
- Updated to pnpm 12 and the latest dependency releases. Agent skills shipped inside `@clickhouse/client` are denied in `pnpm-workspace.yaml`.
- CI actions are pinned to commit SHAs, the workflow token is read-only, and CI fails on a production advisory.

## [0.1.1] - 2026-04-06

### Added

- Published `mcp-gateway-lite` to npm.
- Added CLI execution support via `mcp-gateway-lite` and `npx mcp-gateway-lite`.
- Added Codecov upload to GitHub Actions CI.
- Added `README.en.md` for English documentation.
- Added `CONTRIBUTING.md` and `SECURITY.md` for open-source collaboration.

### Changed

- Reworked the main README for open-source release and npm distribution.
- Switched the default README language to Korean with a linked English version.
- Updated package metadata for public distribution, including repository links and keywords.
- Added packaging checks with `prepack`, `pack:check`, and `publish:check`.
- Updated Docker startup to use `node dist/main.js`.

### Removed

- Removed tracked local `config.yml` from the repository.

## [0.1.0] - 2026-04-06

### Added

- Initial public release of `mcp-gateway-lite`.
- Streamable HTTP MCP gateway for Postgres, Redis, and ClickHouse.
- Shared bearer token authentication, rate limiting, structured audit logging, health checks, and Prometheus metrics.
- Read-only SQL guards for Postgres and ClickHouse.
- Allowlist-based read-only Redis command guards.
- Dockerfile, docker-compose example, and Vitest-based test coverage.
