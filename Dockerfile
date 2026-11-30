FROM node:22-bookworm-slim@sha256:d20a7b8b4184bf74fe77499b5460a3d69e582bc733d50287e40c3fe791764851 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

FROM node:22-bookworm-slim@sha256:d20a7b8b4184bf74fe77499b5460a3d69e582bc733d50287e40c3fe791764851
ARG REVISION
LABEL org.opencontainers.image.source="https://github.com/Ravenger2709/Boxhead" \
      org.opencontainers.image.revision="$REVISION" \
      org.opencontainers.image.title="Boxhead 2Play Online"
ENV NODE_ENV=production HOST=0.0.0.0 PORT=18777
WORKDIR /app
COPY --from=build /app/dist /app/dist
USER node
EXPOSE 18777
ENTRYPOINT ["node", "dist/original-server/index.mjs"]
