import type { AdapterInstance, AppConfig, QueryLimits } from "../types.js";
import { createClickHouseAdapter } from "./clickhouseAdapter.js";
import { createPostgresAdapter } from "./postgresAdapter.js";
import { createRedisAdapter } from "./redisAdapter.js";

export function createAdapters(config: AppConfig): AdapterInstance[] {
  const limits: QueryLimits = {
    timeoutMs: config.security.queryTimeoutMs,
    maxRows: config.security.maxResultRows,
  };

  return Object.entries(config.adapters)
    .filter(([, adapter]) => adapter.enabled)
    .map(([name, adapter]) => {
      switch (adapter.type) {
        case "postgres":
          return createPostgresAdapter(name, adapter, limits);
        case "redis":
          return createRedisAdapter(name, adapter, limits);
        case "clickhouse":
          return createClickHouseAdapter(name, adapter, limits);
      }
    });
}
