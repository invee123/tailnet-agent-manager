# Linux container image for a hub that can sit next to a local model runtime.
# macOS uses deploy/launchd; a Linux host can also use deploy/systemd.
FROM node:24-slim AS builder

WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/tsconfig.json ./packages/shared/
COPY packages/backend/package.json packages/backend/tsconfig.json ./packages/backend/
COPY packages/frontend/package.json packages/frontend/tsconfig.json ./packages/frontend/
COPY packages/mcp/package.json packages/mcp/tsconfig.json ./packages/mcp/

RUN npm ci

COPY packages/shared/src ./packages/shared/src
COPY packages/backend/src ./packages/backend/src
COPY packages/frontend/index.html packages/frontend/vite.config.ts ./packages/frontend/
COPY packages/frontend/public ./packages/frontend/public
COPY packages/frontend/src ./packages/frontend/src
COPY packages/mcp/src ./packages/mcp/src

RUN npm run build && npm prune --omit=dev

FROM node:24-slim AS runtime

ENV NODE_ENV=production
WORKDIR /app

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/package.json ./packages/shared/
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/packages/backend/package.json ./packages/backend/
COPY --from=builder /app/packages/backend/dist ./packages/backend/dist
COPY --from=builder /app/packages/frontend/dist ./packages/frontend/dist

RUN mkdir -p /var/log/tailnet-console && chown -R node:node /var/log/tailnet-console
USER node

EXPOSE 8420
CMD ["node", "packages/backend/dist/index.js"]
