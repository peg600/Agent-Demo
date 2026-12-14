FROM node:24.18.0-bookworm-slim@sha256:6f7b03f7c2c8e2e784dcf9295400527b9b1270fd37b7e9a7285cf83b6951452d AS manifests
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/agent-runtime/package.json packages/agent-runtime/package.json

FROM manifests AS build
RUN --mount=type=cache,id=gard-pnpm,target=/app/.local/pnpm-store pnpm install --frozen-lockfile
COPY tsconfig.base.json ./
COPY packages/contracts/tsconfig.json packages/contracts/
COPY packages/contracts/src packages/contracts/src
COPY packages/agent-runtime/tsconfig*.json packages/agent-runtime/
COPY packages/agent-runtime/src packages/agent-runtime/src
COPY apps/api/tsconfig*.json apps/api/
COPY apps/api/src apps/api/src
RUN pnpm --filter @gard/api... build

FROM manifests AS production-deps
RUN --mount=type=cache,id=gard-pnpm,target=/app/.local/pnpm-store pnpm --filter @gard/api... install --prod --frozen-lockfile

FROM node:24.18.0-bookworm-slim@sha256:6f7b03f7c2c8e2e784dcf9295400527b9b1270fd37b7e9a7285cf83b6951452d
WORKDIR /app
ENV NODE_ENV=production
COPY --from=production-deps /app/node_modules ./node_modules
COPY --from=production-deps /app/apps/api ./apps/api
COPY --from=production-deps /app/packages/contracts ./packages/contracts
COPY --from=production-deps /app/packages/agent-runtime ./packages/agent-runtime
COPY --from=build /app/apps/api/dist ./apps/api/dist
COPY --from=build /app/packages/contracts/dist ./packages/contracts/dist
COPY --from=build /app/packages/agent-runtime/dist ./packages/agent-runtime/dist
COPY apps/api/drizzle ./apps/api/drizzle
COPY infra/app/migrate.mjs ./apps/api/migrate.mjs
USER node
CMD ["node", "apps/api/dist/server.js"]
