import { mkdtemp, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { createAdapters } from "../src/adapters/index.js";
import { isEntrypoint, parseConfigPath } from "../src/main.js";
import type { AppConfig } from "../src/types.js";

describe("createAdapters", () => {
  it("creates enabled adapters only", () => {
    process.env.POSTGRES_USER = "user";
    process.env.POSTGRES_PASSWORD = "pass";
    process.env.CLICKHOUSE_USER = "user";
    process.env.CLICKHOUSE_PASSWORD = "pass";

    const config: AppConfig = {
      server: {
        host: "0.0.0.0",
        port: 8610,
        endpoint: "mcp",
        requestBodyLimit: "1mb",
        requestTimeoutMs: 10000,
      },
      auth: {
        enabled: false,
        tokenEnv: "MCP_BEARER_TOKEN",
        protectMetrics: false,
        protectHealth: false,
      },
      security: {
        queryLogLevel: "redacted",
        queryTimeoutMs: 30000,
        maxResultRows: 10000,
        allowedHosts: [],
        allowedOrigins: [],
        rateLimit: {
          enabled: false,
          windowMs: 60000,
          maxRequests: 10,
        },
      },
      observability: {
        metricsEnabled: true,
        healthPath: "/health",
        metricsPath: "/metrics",
      },
      adapters: {
        postgres: {
          type: "postgres",
          enabled: true,
          path: "postgres",
          host: "localhost",
          port: 5432,
          database: "app",
          userEnv: "POSTGRES_USER",
          passwordEnv: "POSTGRES_PASSWORD",
        },
        clickhouse: {
          type: "clickhouse",
          enabled: true,
          path: "clickhouse",
          host: "localhost",
          port: 8123,
          database: "default",
          userEnv: "CLICKHOUSE_USER",
          passwordEnv: "CLICKHOUSE_PASSWORD",
          protocol: "http",
        },
        redis: {
          type: "redis",
          enabled: false,
          path: "redis",
          host: "localhost",
          port: 6379,
          db: 0,
        },
      },
    };

    const adapters = createAdapters(config);
    expect(adapters).toHaveLength(2);
    expect(adapters.map((adapter) => adapter.name)).toEqual(["postgres", "clickhouse"]);
  });
});

describe("parseConfigPath", () => {
  it("uses explicit --config when provided", () => {
    expect(parseConfigPath(["--config", "/tmp/config.yml"])).toBe("/tmp/config.yml");
  });

  it("falls back to project config.yml", () => {
    const result = parseConfigPath([]);
    expect(result.endsWith("/config.yml")).toBe(true);
  });
});

describe("isEntrypoint", () => {
  it("recognizes the script when it is started through the symlink npm creates for a bin", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "mcp-gateway-lite-bin-"));
    const script = path.join(dir, "main.js");
    const link = path.join(dir, "mcp-gateway-lite");
    await writeFile(script, "");
    await symlink(script, link);
    const moduleUrl = pathToFileURL(script).href;

    expect(isEntrypoint(link, moduleUrl)).toBe(true);
    expect(isEntrypoint(script, moduleUrl)).toBe(true);
  });

  it("stays false when the module is imported by another script", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "mcp-gateway-lite-bin-"));
    const script = path.join(dir, "main.js");
    const other = path.join(dir, "other.js");
    await writeFile(script, "");
    await writeFile(other, "");

    expect(isEntrypoint(other, pathToFileURL(script).href)).toBe(false);
    expect(isEntrypoint(path.join(dir, "missing.js"), pathToFileURL(script).href)).toBe(false);
    expect(isEntrypoint(undefined, pathToFileURL(script).href)).toBe(false);
  });
});
