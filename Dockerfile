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
RUN npm run build:config && npm run import:assets && npm run build -w client

FROM deps AS game
COPY --from=build /app/shared ./shared
COPY --from=build /app/server ./server
COPY --from=build /app/tools ./tools
COPY --from=build /app/config ./config
COPY --from=build /app/tsconfig.base.json ./
USER node
EXPOSE 3001
CMD ["node","--import","tsx","server/src/main.ts"]

FROM nginx:stable-alpine AS web
COPY deploy/nginx.conf /etc/nginx/templates/default.conf.template
COPY --from=build /app/client/dist /usr/share/nginx/html
