# ---- build stage: has python3/make/g++ for native modules ----
FROM node:20-bookworm-slim AS build

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev

# ---- runtime stage: slim, no toolchain ----
FROM node:20-bookworm-slim

WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY package.json server.js ./
COPY public ./public

ENV DATA_DIR=/data
ENV PORT=8090
VOLUME /data
EXPOSE 8090

CMD ["node", "server.js"]
