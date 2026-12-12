FROM node:24-bookworm-slim AS base
WORKDIR /app
RUN node -e "const [major, minor] = process.versions.node.split('.').map(Number); require('node:assert').ok(major > 24 || (major === 24 && minor >= 17), 'Node 24.17 or newer is required')"

FROM base AS build
COPY package.json package-lock.json ./
RUN npm ci --include=optional
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --include=optional

FROM base AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -m 0700 -o node -g node /app/data
ENV NODE_ENV=production
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY scripts/docker-entrypoint.sh ./
USER node
HEALTHCHECK CMD ["test", "!", "-e", "/tmp/bridge-fatal"]
CMD ["sh", "docker-entrypoint.sh"]
