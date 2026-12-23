import { Pool, type QueryConfig, type QueryResult } from "pg";
import { z } from "zod";

import type { AdapterInstance, PostgresAdapterConfig, QueryLimits, ToolExecutionContext } from "../types.js";
import { limitRows, toToolContent } from "./resultLimit.js";
import { validateReadOnlySql } from "./sqlGuards.js";

// The transaction makes the server reject writes, and ROLLBACK discards any session setting the
// statement changed, so settings do not carry over to the next request on the pooled connection.
// Session-level advisory locks are not released by ROLLBACK. The extended protocol makes the
// server reject more than one statement per call.
async function runReadOnly(pool: Pool, sql: string, timeoutMs: number): Promise<QueryResult> {
  const client = await pool.connect();
  let rollbackError: Error | undefined;
  try {
    await client.query("BEGIN TRANSACTION READ ONLY");
    await client.query(`SET LOCAL statement_timeout = ${Math.trunc(timeoutMs)}`);
    const statement: QueryConfig & { queryMode: "extended" } = { text: sql, queryMode: "extended" };
    return await client.query(statement);
  } finally {
    try {
      await client.query("ROLLBACK");
    } catch (error) {
      rollbackError = error instanceof Error ? error : new Error(String(error));
    }
    // A connection that could not roll back may still hold the transaction, so it is destroyed instead of reused.
    client.release(rollbackError);
  }
}

function buildConnectionString(config: PostgresAdapterConfig): string {
  const url = new URL("postgresql://placeholder");
  url.hostname = config.host;
  url.port = String(config.port);
  url.pathname = `/${config.database}`;
  url.username = process.env[config.userEnv] ?? "";
  url.password = process.env[config.passwordEnv] ?? "";
  return url.toString();
}

function recordAudit(
  context: ToolExecutionContext,
  sql: string,
  status: "ok" | "error" | "blocked",
  durationMs: number,
  resultCount?: number,
  errorMessage?: string,
): void {
  const audit = {
    tool: "query",
    text: sql,
    status,
    durationMs,
  } as const;
  context.recordToolCall({
    ...audit,
    ...(typeof resultCount === "number" ? { resultCount } : {}),
    ...(errorMessage ? { errorMessage } : {}),
  });
}

export function createPostgresAdapter(name: string, config: PostgresAdapterConfig, limits: QueryLimits): AdapterInstance {
  const pool = new Pool({
    connectionString: buildConnectionString(config),
    ssl: config.ssl ? { rejectUnauthorized: false } : false,
    max: 5,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
  });
  pool.on("error", (err: Error) => {
    process.stderr.write(`[postgres:${name}] ${err.message}\n`);
  });

  return {
    name,
    type: config.type,
    path: config.path,
    registerTools(server, context) {
      server.tool(
        "query",
        "Execute a read-only SQL query against PostgreSQL.",
        { sql: z.string().min(1) },
        async ({ sql }) => {
          const startedAt = Date.now();
          try {
            validateReadOnlySql(sql);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            recordAudit(context, sql, "blocked", Date.now() - startedAt, undefined, message);
            return {
              content: [{ type: "text", text: message }],
              isError: true,
            };
          }

          try {
            const result = await runReadOnly(pool, sql, limits.timeoutMs);
            const { rows, truncated } = limitRows(result.rows as unknown[], limits.maxRows);
            recordAudit(context, sql, "ok", Date.now() - startedAt, result.rowCount ?? result.rows.length);
            return {
              content: toToolContent(JSON.stringify(rows, null, 2), truncated, limits.maxRows),
            };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            recordAudit(context, sql, "error", Date.now() - startedAt, undefined, message);
            return {
              content: [{ type: "text", text: `Query failed: ${message}` }],
              isError: true,
            };
          }
        },
      );
    },
    async healthCheck() {
      const startedAt = Date.now();
      try {
        const result = await pool.query(
          "select current_database() as database, current_user as user_name, inet_server_addr() as host, inet_server_port() as port",
        );
        return {
          ok: true,
          latencyMs: Date.now() - startedAt,
          details: result.rows[0] as Record<string, unknown>,
        };
      } catch (error) {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
    async close() {
      await pool.end();
    },
  };
}
