# Grimalkin's one image. Both processes run it and differ only by PCL_ROLE:
#
#   PCL_ROLE=mcp     the MCP service; listens on $PORT (8080 if unset)
#   PCL_ROLE=worker  the scheduler; no port, applies migrations when it starts
#
#   docker build -t grimalkin --build-arg GIT_COMMIT="$(git rev-parse HEAD)" .
#
# GIT_COMMIT is optional: /healthz reports it. Settings come from the
# environment (see .env.example); none are baked in. See docs/SELF-HOSTING.md.

FROM node:22-slim AS build
WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
RUN pnpm build && pnpm prune --prod

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
# Owned by root and only read at runtime, so the process cannot rewrite its own
# code. package.json is needed for "type": "module".
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY drizzle ./drizzle
USER node
EXPOSE 8080
ARG GIT_COMMIT
ENV GIT_COMMIT=${GIT_COMMIT}
CMD ["node", "dist/main.js"]
