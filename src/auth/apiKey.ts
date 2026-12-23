import { createHash, timingSafeEqual } from "node:crypto";

import type { FastifyReply, FastifyRequest } from "fastify";

export interface ApiKeyAuthenticator {
  enabled: boolean;
  protectMetrics: boolean;
  protectHealth: boolean;
  isAuthorized: (request: FastifyRequest) => boolean;
  authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
}

function extractBearerToken(request: FastifyRequest): string | null {
  const authHeader = request.headers.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    return authHeader.slice("Bearer ".length).trim();
  }

  return null;
}

// timingSafeEqual needs equal-length inputs, and hashing first keeps the token length out of the timing.
function tokensMatch(provided: string, expected: string): boolean {
  const providedDigest = createHash("sha256").update(provided).digest();
  const expectedDigest = createHash("sha256").update(expected).digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

export function createApiKeyAuthenticator(options: {
  enabled: boolean;
  protectMetrics: boolean;
  protectHealth: boolean;
  token: string | null;
}): ApiKeyAuthenticator {
  const isAuthorized = (request: FastifyRequest): boolean => {
    if (!options.enabled) {
      return true;
    }

    const providedToken = extractBearerToken(request);
    return Boolean(providedToken && options.token && tokensMatch(providedToken, options.token));
  };

  return {
    enabled: options.enabled,
    protectMetrics: options.protectMetrics,
    protectHealth: options.protectHealth,
    isAuthorized,
    async authenticate(request, reply) {
      if (!isAuthorized(request)) {
        await reply.code(401).send({
          error: "Unauthorized",
          message: "A valid bearer token is required.",
        });
      }
    },
  };
}
