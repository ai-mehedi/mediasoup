# docker build -t partyrtc-server .
FROM node:24-bookworm-slim AS build
# Toolchain only used if no prebuilt mediasoup-worker exists for this CPU/OS.
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-pip build-essential \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY dashboard ./dashboard
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim
ENV NODE_ENV=production DATA_DIR=/data
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/dashboard/index.html /app/dashboard/style.css ./dashboard/
COPY --from=build /app/dashboard/dist ./dashboard/dist
COPY test-client ./test-client
COPY package.json ./
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
CMD ["node", "dist/index.js"]
