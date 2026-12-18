FROM node:24-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY .npmrc package.json package-lock.json ./
RUN npm ci --omit=dev

COPY config ./config
COPY public ./public
COPY src ./src

# The app runs as the image's unprivileged user. A new named volume takes over /data's owner.
RUN mkdir -p /data && chown node:node /data
USER node

ENV NODE_ENV=production \
  HOST=0.0.0.0 \
  PORT=4317 \
  APP_DATA_DIR=/data

EXPOSE 4317

VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4317) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "--env-file-if-exists=.env", "src/main.ts", "serve"]
