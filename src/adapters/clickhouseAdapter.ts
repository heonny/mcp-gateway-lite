import { createClient } from "@clickhouse/client";
import { z } from "zod";

import type { AdapterInstance, ClickHouseAdapterConfig, QueryLimits, ToolExecutionContext } from "../types.js";
import { limitRows, toToolContent } from "./resultLimit.js";
import { validateReadOnlySql } from "./sqlGuards.js";

const healthCheckTimeoutMs = 5000;

type QuerySettings = Record<string, string | number>;

// A ClickHouse account whose profile already sets readonly rejects the settings it may not change:
// readonly=1 rejects every setting, readonly=2 rejects only `readonly` itself.
function settingsFor(accountReadonly: number, limits: QueryLimits): QuerySettings {
  if (accountReadonly === 1) {
    return {};
  }

  const limitSettings: QuerySettings = {
    max_execution_time: Math.ceil(limits.timeoutMs / 1000),
    // One row over the cap is how a truncated result is told apart from a full one.
    max_result_rows: String(limits.maxRows + 1),
    result_overflow_mode: "break",
  };
  return accountReadonly === 2 ? limitSettings : { readonly: "1", ...limitSettings };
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

export function createClickHouseAdapter(name: string, config: ClickHouseAdapterConfig, limits: QueryLimits): AdapterInstance {
  const clientOptions: {
    url: string;
    database: string;
    request_timeout: number;
    username?: string;
    password?: string;
  } = {
    url: `${config.protocol ?? "http"}://${config.host}:${config.port}`,
    database: config.database,
    // Slightly above the server-side limit so the server's own timeout error reaches the caller first.
    request_timeout: limits.timeoutMs + 1000,
  };
  const username = process.env[config.userEnv];
  const password = process.env[config.passwordEnv];
  if (username) {
    clientOptions.username = username;
  }
  if (password) {
    clientOptions.password = password;
  }
  const client = createClient(clientOptions);

  let accountReadonly: Promise<number> | undefined;
  const resolveAccountReadonly = (): Promise<number> => {
    accountReadonly ??= client
      .query({ query: "SELECT getSetting('readonly') AS readonly", format: "JSONEachRow" })
      .then((resultSet) => resultSet.json<{ readonly?: number | string }>())
      .then((rows) => Number(rows[0]?.readonly))
      .catch((error: unknown) => {
        accountReadonly = undefined;
        throw error;
      });
    return accountReadonly;
  };

  return {
    name,
    type: config.type,
    path: config.path,
    registerTools(server, context) {
      server.tool(
        "query",
        "Execute a read-only SQL query against ClickHouse.",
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
            const resultSet = await client.query({
              query: sql,
              format: "JSONEachRow",
              clickhouse_settings: settingsFor(await resolveAccountReadonly(), limits),
            });
            const { rows, truncated } = limitRows(await resultSet.json<Record<string, unknown>>(), limits.maxRows);
            recordAudit(context, sql, "ok", Date.now() - startedAt, rows.length);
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
        const resultSet = await client.query({
          query: "SELECT currentDatabase() AS database, currentUser() AS user",
          format: "JSONEachRow",
          abort_signal: AbortSignal.timeout(healthCheckTimeoutMs),
        });
        const rows = await resultSet.json<Record<string, unknown>>();
        return {
          ok: true,
          latencyMs: Date.now() - startedAt,
          details: rows[0] ?? { database: config.database },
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
      await client.close();
    },
  };
}
