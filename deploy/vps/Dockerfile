# Backend Lina X para a VPS (Dokploy).
# O Railway NÃO usa este arquivo (railway.toml fixa o Nixpacks).
# No Dokploy: Build Type = Dockerfile, Dockerfile Path = deploy/vps/Dockerfile,
# Docker Context Path = . (raiz do repositório). Porta do container: 3001.

FROM node:20-bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/* && corepack enable
WORKDIR /app
COPY backend/package.json backend/pnpm-lock.yaml backend/pnpm-workspace.yaml ./
COPY backend/prisma ./prisma
RUN NODE_ENV=development pnpm install --frozen-lockfile
COPY backend/ ./
RUN pnpm run build && pnpm prune --prod

FROM node:20-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates tzdata \
 && rm -rf /var/lib/apt/lists/*
# TZ fica em UTC de propósito: o código de datas (dateUtils, crons sem timezone) assume UTC, como no Railway.
ENV NODE_ENV=production PORT=3001 TZ=UTC
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/prisma ./prisma
USER node
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]
