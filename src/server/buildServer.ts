import { randomUUID } from "node:crypto";
import { STATUS_CODES } from "node:http";

import rateLimit from "@fastify/rate-limit";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import Fastify, { LogController, type FastifyError, type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";

import { createApiKeyAuthenticator } from "../auth/apiKey.js";
import { loadBearerToken } from "../config/loadConfig.js";
import { writeQueryAudit } from "../logging/queryAudit.js";
import type { MetricsRegistry } from "../metrics/registry.js";
import type { AdapterInstance, AdapterHealthStatus, AppConfig, RequestAudit, ToolExecutionContext } from "../types.js";
import { buildRoutePath, normalizeRouteSegment } from "../utils/paths.js";
import { packageVersion } from "../version.js";

export interface BuildServerOptions {
  config: AppConfig;
  adapters: AdapterInstance[];
  metrics: MetricsRegistry;
}

interface HealthResponse {
  ok: boolean;
  service: {
    name: string;
    endpoint: string;
  };
  adapters: Record<string, AdapterHealthStatus | Pick<AdapterHealthStatus, "ok">>;
}

function hostnameOf(hostHeader: string): string {
  return hostHeader.replace(/:\d+$/u, "");
}

function isHostAllowed(hostHeader: string | undefined, allowedHosts: string[]): boolean {
  if (allowedHosts.length === 0) {
    return true;
  }
  if (!hostHeader) {
    return false;
  }

  const host = hostHeader.toLowerCase();
  return allowedHosts.some((allowed) => {
    const candidate = allowed.toLowerCase();
    return candidate === host || candidate === hostnameOf(host);
  });
}

function summarizeHealth(health: HealthResponse): HealthResponse {
  return {
    ...health,
    adapters: Object.fromEntries(
      Object.entries(health.adapters).map(([name, status]) => [name, { ok: status.ok }]),
    ),
  };
}

async function collectHealth(
  endpoint: string,
  adapters: AdapterInstance[],
  metrics: MetricsRegistry,
): Promise<HealthResponse> {
  const statuses = await Promise.all(
    adapters.map(async (adapter) => {
      const status = await adapter.healthCheck();
      metrics.adapterHealthGauge.set({ adapter: adapter.name }, status.ok ? 1 : 0);
      return [adapter.name, status] as const;
    }),
  );

  const adapterMap = Object.fromEntries(statuses);
  const ok = statuses.every(([, status]) => status.ok);

  return {
    ok,
    service: {
      name: "mcp-gateway-lite",
      endpoint: `/${normalizeRouteSegment(endpoint)}`,
    },
    adapters: adapterMap,
  };
}

export async function buildServer({ config, adapters, metrics }: BuildServerOptions): Promise<FastifyInstance> {
  const app: FastifyInstance = Fastify({
    logger: {
      level: "info",
    },
    bodyLimit: parseBodyLimit(config.server.requestBodyLimit),
    requestTimeout: config.server.requestTimeoutMs,
    logController: new LogController({ disableRequestLogging: true }),
    genReqId: () => randomUUID(),
  });

  if (config.security.rateLimit.enabled) {
    await app.register(rateLimit, {
      global: true,
      max: config.security.rateLimit.maxRequests,
      timeWindow: config.security.rateLimit.windowMs,
    });
  }

  const authenticator = createApiKeyAuthenticator({
    enabled: config.auth.enabled,
    protectMetrics: config.auth.protectMetrics,
    protectHealth: config.auth.protectHealth,
    token: loadBearerToken(config),
  });

  // Auth is attached per route. Comparing request.url against route prefixes let
  // percent-encoded paths such as /%6dcp/<adapter> reach a handler unauthenticated,
  // because the router decodes the path before matching.
  const requireAuth = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    await authenticator.authenticate(request, reply);
  };

  app.addHook("onRequest", async (request, reply) => {
    if (!isHostAllowed(request.headers.host, config.security.allowedHosts)) {
      await reply.code(403).send({ error: "Forbidden", message: "Host is not allowed." });
      return;
    }

    // Only browsers send Origin, so an unlisted one means a cross-site or DNS-rebinding page.
    const origin = request.headers.origin;
    if (origin !== undefined && !config.security.allowedOrigins.includes(origin)) {
      await reply.code(403).send({ error: "Forbidden", message: "Origin is not allowed." });
    }
  });

  app.addHook("onResponse", async (request, reply) => {
    metrics.httpRequestsTotal.inc({
      method: request.method,
      route: request.routeOptions.url ?? request.url.split("?")[0] ?? "unknown",
      status_code: String(reply.statusCode),
    });
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    const statusCode = error.statusCode ?? 500;
    if (statusCode >= 400 && statusCode < 500) {
      void reply.code(statusCode).send({
        error: STATUS_CODES[statusCode] ?? "Bad Request",
        message: error.message,
      });
      return;
    }

    request.log.error({ err: error }, "request failed");
    void reply.code(500).send({
      error: "Internal Server Error",
      message: "The request could not be processed.",
    });
  });

  app.get(
    config.observability.healthPath,
    config.auth.protectHealth ? { onRequest: requireAuth } : {},
    async (request, reply) => {
      const health = await collectHealth(config.server.endpoint, adapters, metrics);
      // Adapter details carry backend users, addresses and error text, so only an authenticated caller gets them.
      const body = authenticator.isAuthorized(request) ? health : summarizeHealth(health);
      await reply.code(health.ok ? 200 : 503).send(body);
    },
  );

  app.get(
    config.observability.metricsPath,
    config.auth.protectMetrics ? { onRequest: requireAuth } : {},
    async (_request, reply) => {
      if (!config.observability.metricsEnabled) {
        await reply.code(404).send({ error: "Metrics disabled" });
        return;
      }

      reply.header("Content-Type", metrics.registry.contentType);
      await reply.send(await metrics.registry.metrics());
    },
  );

  for (const adapter of adapters) {
    const routePath = buildRoutePath(config.server.endpoint, adapter.path);
    app.post(routePath, { onRequest: requireAuth }, async (request, reply) => {
      const server = new McpServer({
        name: `mcp-gateway-lite-${adapter.name}`,
        version: packageVersion,
      });

      const context: ToolExecutionContext = {
        logger: request.log,
        adapterName: adapter.name,
        queryLogLevel: config.security.queryLogLevel,
        recordToolCall: (audit: RequestAudit) => {
          metrics.adapterToolCallsTotal.inc({
            adapter: adapter.name,
            tool: audit.tool,
            status: audit.status,
          });
          metrics.adapterRequestDurationMs.observe(
            {
              adapter: adapter.name,
              tool: audit.tool,
              status: audit.status,
            },
            audit.durationMs,
          );
          writeQueryAudit(request.log, adapter.name, config.security.queryLogLevel, audit);
        },
      };

      adapter.registerTools(server, context);

      const transport = new StreamableHTTPServerTransport({});

      await server.connect(transport);
      await transport.handleRequest(request.raw, reply.raw, request.body);
      return reply;
    });
  }

  app.setNotFoundHandler(async (_request, reply) => {
    await reply.code(404).send({ error: "Not Found" });
  });

  app.addHook("onClose", async () => {
    await Promise.all(adapters.map(async (adapter) => adapter.close()));
  });

  return app;
}

function parseBodyLimit(value: string): number {
  const match = value.match(/^(\d+)(b|kb|mb)$/iu);
  if (!match) {
    throw new Error(`Unsupported requestBodyLimit '${value}'. Use values like 1mb or 512kb.`);
  }

  const amount = Number(match[1]);
  const unit = match[2];
  if (!unit) {
    throw new Error(`Unsupported requestBodyLimit '${value}'.`);
  }
  switch (unit) {
    case "b":
      return amount;
    case "kb":
      return amount * 1024;
    case "mb":
      return amount * 1024 * 1024;
    default:
      throw new Error(`Unsupported requestBodyLimit unit '${unit}'.`);
  }
}
