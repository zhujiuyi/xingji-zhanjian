FROM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY client/package.json client/package.json
COPY server/package.json server/package.json
COPY shared/package.json shared/package.json
COPY tools/package.json tools/package.json
RUN npm ci --no-audit --no-fund --registry=https://registry.npmjs.org --replace-registry-host=always

FROM deps AS build
COPY . .
RUN npm run build:config && XJ_NO_INSPECT=1 npm run import:assets && npm run build -w client && npm run build:server

# 生产运行阶段复用同一 Node 精简底包，但仅安装 pg / ws / hash-wasm 三个极小运行依赖，彻底剥离 200+ MB 开发依赖
FROM node:24-bookworm-slim AS game-deps
WORKDIR /app
RUN printf '{"name":"xj-game-runtime","private":true,"type":"module","dependencies":{"hash-wasm":"^4.13.0","pg":"^8.23.1","ws":"^8.18.0"}}\n' > package.json \
 && npm install --omit=dev --no-audit --no-fund --registry=https://registry.npmjs.org \
 && rm -rf /root/.npm

FROM game-deps AS game
WORKDIR /app
ENV NODE_ENV=production XJ_REPO_ROOT=/app
COPY --from=build /app/server/dist ./dist
COPY --from=build /app/server/migrations ./server/migrations
COPY --from=build /app/config/starMap ./config/starMap
USER node
EXPOSE 3001
CMD ["node", "dist/main.mjs"]

FROM nginx:stable-alpine AS web
COPY deploy/nginx.conf /etc/nginx/templates/default.conf.template
COPY --from=build /app/client/dist /usr/share/nginx/html
