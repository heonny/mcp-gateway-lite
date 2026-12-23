FROM node:26-alpine AS build
WORKDIR /app

# node:26 images no longer bundle corepack. Keep in sync with packageManager in package.json.
RUN npm install -g pnpm@12.30.1

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --ignore-scripts

COPY . .
RUN pnpm build
RUN pnpm prune --prod

FROM node:26-alpine
WORKDIR /app

# The node image can lag behind Alpine's security fixes: on 2026-12-23 it still shipped a
# busybox with four CVEs that the Alpine repository had already patched.
RUN apk upgrade --no-cache

# The runtime only runs node, and the healthcheck uses node's fetch. The bundled npm
# carried every HIGH trivy finding in this image (2026-11-20), so it is removed.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

COPY --from=build /app/package.json /app/pnpm-lock.yaml ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/config.example.yml ./config.example.yml

USER node

EXPOSE 8610

CMD ["node", "dist/main.js", "--config", "/app/config.yml"]
