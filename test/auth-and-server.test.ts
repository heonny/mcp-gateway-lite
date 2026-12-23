import { afterEach, describe, expect, it, vi } from "vitest";

import { createMetricsRegistry } from "../src/metrics/registry.js";
import { buildServer } from "../src/server/buildServer.js";
import { makeConfig } from "./fixtures/config.js";
import { createFakeAdapter } from "./helpers/fakeAdapter.js";

describe("buildServer", () => {
  afterEach(() => {
    delete process.env.MCP_BEARER_TOKEN;
  });

  it("protects mcp routes with bearer tokens", async () => {
    process.env.MCP_BEARER_TOKEN = "secret-token";
    const config = makeConfig();
    const app = await buildServer({
      config,
      adapters: [createFakeAdapter()],
      metrics: createMetricsRegistry(),
    });

    const unauthorized = await app.inject({
      method: "POST",
      url: "/mcp/fake",
      payload: {},
    });
    expect(unauthorized.statusCode).toBe(401);

    const health = await app.inject({
      method: "GET",
      url: "/health",
    });
    expect(health.statusCode).toBe(200);

    await app.close();
  });

  it("serves metrics and health with adapter status", async () => {
    process.env.MCP_BEARER_TOKEN = "secret-token";
    const config = makeConfig();
    const metrics = createMetricsRegistry();
    const app = await buildServer({
      config,
      adapters: [createFakeAdapter({ name: "postgres", path: "postgres" })],
      metrics,
    });

    const health = await app.inject({ method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toMatchObject({
      ok: true,
      adapters: {
        postgres: {
          ok: true,
        },
      },
    });

    const metricsUnauthorized = await app.inject({
      method: "GET",
      url: "/metrics",
    });
    expect(metricsUnauthorized.statusCode).toBe(401);

    const metricsAuthorized = await app.inject({
      method: "GET",
      url: "/metrics",
      headers: { authorization: "Bearer secret-token" },
    });
    expect(metricsAuthorized.statusCode).toBe(200);
    expect(metricsAuthorized.body).toContain("mcp_gateway_http_requests_total");

    await app.close();
  });

  it("returns degraded health and can disable metrics", async () => {
    process.env.MCP_BEARER_TOKEN = "secret-token";
    const config = makeConfig();
    config.observability.metricsEnabled = false;
    const app = await buildServer({
      config,
      adapters: [createFakeAdapter({ health: { ok: false, latencyMs: 9, error: "down" } })],
      metrics: createMetricsRegistry(),
    });

    const health = await app.inject({ method: "GET", url: "/health" });
    expect(health.statusCode).toBe(503);
    expect(health.json()).toMatchObject({
      ok: false,
      adapters: {
        fake: {
          ok: false,
        },
      },
    });

    const metrics = await app.inject({
      method: "GET",
      url: "/metrics",
      headers: { authorization: "Bearer secret-token" },
    });
    expect(metrics.statusCode).toBe(404);

    await app.close();
  });

  it("can protect health endpoint and rejects invalid body limit config", async () => {
    process.env.MCP_BEARER_TOKEN = "secret-token";
    const protectedConfig = makeConfig();
    protectedConfig.auth.protectHealth = true;

    const protectedApp = await buildServer({
      config: protectedConfig,
      adapters: [createFakeAdapter()],
      metrics: createMetricsRegistry(),
    });

    const unauthorizedHealth = await protectedApp.inject({
      method: "GET",
      url: "/health",
    });
    expect(unauthorizedHealth.statusCode).toBe(401);
    await protectedApp.close();

    const invalidConfig = makeConfig();
    invalidConfig.server.requestBodyLimit = "7gb";
    await expect(
      buildServer({
        config: invalidConfig,
        adapters: [createFakeAdapter()],
        metrics: createMetricsRegistry(),
      }),
    ).rejects.toThrow("Unsupported requestBodyLimit");
  });

  it.each([
    ["POST", "/%6dcp/fake"],
    ["POST", "/mcp/%66ake"],
    ["GET", "/%6detrics"],
    ["GET", "/%68ealth"],
  ] as const)("requires a token for the percent-encoded path %s %s", async (method, url) => {
    process.env.MCP_BEARER_TOKEN = "secret-token";
    const config = makeConfig();
    config.auth.protectHealth = true;
    const app = await buildServer({ config, adapters: [createFakeAdapter()], metrics: createMetricsRegistry() });

    const response = await app.inject({ method, url, ...(method === "POST" ? { payload: {} } : {}) });
    expect(response.statusCode).toBe(401);

    await app.close();
  });

  it("serves tool calls to authenticated clients", async () => {
    process.env.MCP_BEARER_TOKEN = "secret-token";
    const app = await buildServer({
      config: makeConfig(),
      adapters: [createFakeAdapter()],
      metrics: createMetricsRegistry(),
    });

    const response = await app.inject({
      method: "POST",
      url: "/mcp/fake",
      headers: {
        authorization: "Bearer secret-token",
        accept: "application/json, text/event-stream",
      },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "query", arguments: {} } },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('[{\\"ok\\":true}]');

    await app.close();
  });

  it("returns adapter details on health only to authenticated callers", async () => {
    process.env.MCP_BEARER_TOKEN = "secret-token";
    const app = await buildServer({
      config: makeConfig(),
      adapters: [
        createFakeAdapter({
          health: { ok: false, latencyMs: 9, error: "connect ECONNREFUSED 10.0.0.5:5432", details: { user_name: "app" } },
        }),
      ],
      metrics: createMetricsRegistry(),
    });

    const anonymous = await app.inject({ method: "GET", url: "/health" });
    expect(anonymous.statusCode).toBe(503);
    expect(anonymous.json()).toEqual({
      ok: false,
      service: { name: "mcp-gateway-lite", endpoint: "/mcp" },
      adapters: { fake: { ok: false } },
    });

    const authenticated = await app.inject({
      method: "GET",
      url: "/health",
      headers: { authorization: "Bearer secret-token" },
    });
    expect(authenticated.json()).toMatchObject({
      adapters: { fake: { error: "connect ECONNREFUSED 10.0.0.5:5432", details: { user_name: "app" } } },
    });

    await app.close();
  });

  it("rejects requests that carry an unlisted Origin", async () => {
    process.env.MCP_BEARER_TOKEN = "secret-token";
    const config = makeConfig();
    config.security.allowedOrigins = ["https://console.example"];
    const app = await buildServer({ config, adapters: [createFakeAdapter()], metrics: createMetricsRegistry() });

    const crossSite = await app.inject({
      method: "GET",
      url: "/health",
      headers: { origin: "http://evil.example" },
    });
    expect(crossSite.statusCode).toBe(403);

    const listed = await app.inject({
      method: "GET",
      url: "/health",
      headers: { origin: "https://console.example" },
    });
    expect(listed.statusCode).toBe(200);

    await app.close();
  });

  it("checks the Host header only when allowedHosts is set", async () => {
    process.env.MCP_BEARER_TOKEN = "secret-token";
    const open = await buildServer({
      config: makeConfig(),
      adapters: [createFakeAdapter()],
      metrics: createMetricsRegistry(),
    });
    const anyHost = await open.inject({ method: "GET", url: "/health", headers: { host: "evil.example" } });
    expect(anyHost.statusCode).toBe(200);
    await open.close();

    const config = makeConfig();
    config.security.allowedHosts = ["gateway.example", "127.0.0.1:8610"];
    const restricted = await buildServer({ config, adapters: [createFakeAdapter()], metrics: createMetricsRegistry() });
    const statusFor = async (host: string) =>
      (await restricted.inject({ method: "GET", url: "/health", headers: { host } })).statusCode;

    expect(await statusFor("evil.example")).toBe(403);
    expect(await statusFor("gateway.example")).toBe(200);
    expect(await statusFor("Gateway.Example:8610")).toBe(200);
    expect(await statusFor("127.0.0.1:8610")).toBe(200);
    expect(await statusFor("127.0.0.1:9999")).toBe(403);

    await restricted.close();
  });

  it("names client errors correctly and hides server error text", async () => {
    process.env.MCP_BEARER_TOKEN = "secret-token";
    const failing = createFakeAdapter();
    failing.healthCheck = () => Promise.reject(new Error("pool exploded at 10.0.0.5"));
    const app = await buildServer({ config: makeConfig(), adapters: [failing], metrics: createMetricsRegistry() });

    const malformed = await app.inject({
      method: "POST",
      url: "/mcp/fake",
      headers: { authorization: "Bearer secret-token", "content-type": "application/json" },
      payload: "{bad json",
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json()).toMatchObject({ error: "Bad Request" });

    const crashed = await app.inject({ method: "GET", url: "/health" });
    expect(crashed.statusCode).toBe(500);
    expect(crashed.body).not.toContain("10.0.0.5");

    await app.close();
  });

  it("closes adapters on shutdown", async () => {
    process.env.MCP_BEARER_TOKEN = "secret-token";
    const onClose = vi.fn();
    const app = await buildServer({
      config: makeConfig(),
      adapters: [createFakeAdapter({ onClose })],
      metrics: createMetricsRegistry(),
    });

    await app.close();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
